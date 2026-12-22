import { MovementPhysics, MovementState } from 'nova_ecs/plugins/movement_plugin';
import { GameDataInterface } from 'novadatainterface/GameDataInterface';
import { wrappedDelta } from '../ai_steering';
import {
    MEGA_SAFE_RADIUS,
    MEGA_STAR_CORONA_RADIUS,
} from '../mega_system_layout';
import { WeaponsState } from '../weapons_state';
import { weaponRange } from '../npc_fighter_ai';
import rawMinerWeights from './miner_mlp_weights.json';

/**
 * Pure-TypeScript, zero-allocation Float32Array MLP for `ffa_mega` Micro-Mining & Ore Scooping (v2).
 *
 * Network shape: `36 -> 64 (tanh) -> 32 (tanh) -> 4` (4,580 params, ~19 KB JSON).
 *
 * Observation layout (36 floats, ego-centric nose frame):
 *  0.. 5  Self kinematics & cargo (egoVx/maxV, egoVy/maxV, speed/maxV, cargoFreeRatio, magnetRad/400, primReady)
 *  6.. 9  Self mining capabilities (maxVel/250, turnRate/4.2, hasTurret, primRange/1000)
 * 10..15  Primary target asteroid (dirX, dirY, dist/900, relVx/250, relVy/250, astHpRatio)
 * 16..18  2nd nearest asteroid lookahead (dir2X, dir2Y, dist2/1200)
 * 19..28  Top 2 floating ore chunks (2 x 5: x/650, y/650, vx/250, vy/250, valSignedReady)
 * 29..31  Nearest hostile/rival ship (threatX/1000, threatY/1000, threatRelRating)
 * 32..35  Mega-System hazards (starDirX, starDirY, starDanger, perimDanger)
 */
export const MINER_OBS_DIM = 36;
export const MINER_HIDDEN1 = 64;
export const MINER_HIDDEN2 = 32;
export const MINER_ACT_DIM = 4;

export interface MinerMlpWeightsJson {
    version: number;
    trained: boolean;
    obsDim: number;
    hidden1: number;
    hidden2: number;
    actDim: number;
    scaleW1?: number;
    scaleW2?: number;
    scaleW3?: number;
    w1: number[];
    b1: number[];
    w2: number[];
    b2: number[];
    w3: number[];
    b3: number[];
    meta?: {
        steps?: number;
        meanOrePerMin?: number;
        meanRocksPerMin?: number;
    };
}

export interface MinerMlpRuntime {
    readonly trained: boolean;
    readonly w1: Float32Array;
    readonly b1: Float32Array;
    readonly w2: Float32Array;
    readonly b2: Float32Array;
    readonly w3: Float32Array;
    readonly b3: Float32Array;
}

function decodeArr(values: readonly number[], scale?: number): Float32Array {
    const out = new Float32Array(values.length);
    const s = scale ?? 1;
    for (let i = 0; i < values.length; i++) {
        out[i] = values[i]! * s;
    }
    return out;
}

export function loadMinerWeights(json: MinerMlpWeightsJson): MinerMlpRuntime | undefined {
    if (
        !json
        || !json.trained
        || json.obsDim !== MINER_OBS_DIM
        || json.hidden1 !== MINER_HIDDEN1
        || json.hidden2 !== MINER_HIDDEN2
        || json.actDim !== MINER_ACT_DIM
        || json.w1.length !== MINER_HIDDEN1 * MINER_OBS_DIM
        || json.b1.length !== MINER_HIDDEN1
        || json.w2.length !== MINER_HIDDEN2 * MINER_HIDDEN1
        || json.b2.length !== MINER_HIDDEN2
        || json.w3.length !== MINER_ACT_DIM * MINER_HIDDEN2
        || json.b3.length !== MINER_ACT_DIM
    ) {
        return undefined;
    }
    return {
        trained: true,
        w1: decodeArr(json.w1, json.scaleW1),
        b1: decodeArr(json.b1),
        w2: decodeArr(json.w2, json.scaleW2),
        b2: decodeArr(json.b2),
        w3: decodeArr(json.w3, json.scaleW3),
        b3: decodeArr(json.b3),
    };
}

let activeMinerWeights: MinerMlpRuntime | undefined = loadMinerWeights(
    rawMinerWeights as unknown as MinerMlpWeightsJson,
);

export function setMinerWeights(weights: MinerMlpRuntime | undefined): void {
    activeMinerWeights = weights;
}

export function hasTrainedMinerWeights(): boolean {
    return Boolean(activeMinerWeights?.trained);
}

const SCRATCH_M_H1 = new Float32Array(MINER_HIDDEN1);
const SCRATCH_M_H2 = new Float32Array(MINER_HIDDEN2);
export const SCRATCH_MINER_OBS = new Float32Array(MINER_OBS_DIM);
export const SCRATCH_MINER_ACT = new Float32Array(MINER_ACT_DIM);

function fastSigmoid(x: number): number {
    if (x >= 12) return 1;
    if (x <= -12) return 0;
    return 1 / (1 + Math.exp(-x));
}

function clamp(v: number, lo: number, hi: number): number {
    return v < lo ? lo : v > hi ? hi : v;
}

export function evalMinerPolicy(
    obs: Float32Array,
    outActions: Float32Array,
    weights: MinerMlpRuntime | undefined = activeMinerWeights,
): boolean {
    if (!weights) return false;
    const { w1, b1, w2, b2, w3, b3 } = weights;

    for (let i = 0; i < MINER_HIDDEN1; i++) {
        let s0 = b1[i]!;
        let s1 = 0;
        let s2 = 0;
        let s3 = 0;
        const off = i * MINER_OBS_DIM;
        for (let j = 0; j < MINER_OBS_DIM; j += 4) {
            s0 += w1[off + j]! * obs[j]!;
            s1 += w1[off + j + 1]! * obs[j + 1]!;
            s2 += w1[off + j + 2]! * obs[j + 2]!;
            s3 += w1[off + j + 3]! * obs[j + 3]!;
        }
        SCRATCH_M_H1[i] = Math.tanh(s0 + s1 + s2 + s3);
    }

    for (let i = 0; i < MINER_HIDDEN2; i++) {
        let s0 = b2[i]!;
        let s1 = 0;
        let s2 = 0;
        let s3 = 0;
        const off = i * MINER_HIDDEN1;
        for (let j = 0; j < MINER_HIDDEN1; j += 4) {
            s0 += w2[off + j]! * SCRATCH_M_H1[j]!;
            s1 += w2[off + j + 1]! * SCRATCH_M_H1[j + 1]!;
            s2 += w2[off + j + 2]! * SCRATCH_M_H1[j + 2]!;
            s3 += w2[off + j + 3]! * SCRATCH_M_H1[j + 3]!;
        }
        SCRATCH_M_H2[i] = Math.tanh(s0 + s1 + s2 + s3);
    }

    for (let i = 0; i < MINER_ACT_DIM; i++) {
        let s0 = b3[i]!;
        let s1 = 0;
        let s2 = 0;
        let s3 = 0;
        const off = i * MINER_HIDDEN2;
        for (let j = 0; j < MINER_HIDDEN2; j += 4) {
            s0 += w3[off + j]! * SCRATCH_M_H2[j]!;
            s1 += w3[off + j + 1]! * SCRATCH_M_H2[j + 1]!;
            s2 += w3[off + j + 2]! * SCRATCH_M_H2[j + 2]!;
            s3 += w3[off + j + 3]! * SCRATCH_M_H2[j + 3]!;
        }
        const sum = s0 + s1 + s2 + s3;
        outActions[i] = i === 0 ? Math.tanh(sum) : fastSigmoid(sum);
    }
    return true;
}

export interface MinerObsInput {
    selfX: number;
    selfY: number;
    selfVx: number;
    selfVy: number;
    selfRotationRad: number;
    selfMaxVelocity: number;
    selfTurnRate: number;
    cargoFreeRatio: number;
    magnetRadius: number;
    primaryReady: number;
    hasTurret: number;
    primaryRange: number;
    hasAsteroid: boolean;
    astX: number; astY: number; astVx: number; astVy: number; astHpRatio: number;
    hasAsteroid2: boolean;
    ast2X: number; ast2Y: number;
    oreCount: number;
    oreX0: number; oreY0: number; oreVx0: number; oreVy0: number; oreVal0: number;
    oreX1: number; oreY1: number; oreVx1: number; oreVy1: number; oreVal1: number;
    hasThreat: boolean;
    threatX: number; threatY: number; threatRelRating: number;
}

export function buildMinerObservation(
    input: MinerObsInput,
    outObs: Float32Array = SCRATCH_MINER_OBS,
): Float32Array {
    const theta = input.selfRotationRad;
    const sinT = Math.sin(theta);
    const cosT = Math.cos(theta);
    const invMaxV = 1 / Math.max(25, input.selfMaxVelocity);

    // 1. Self state (0..5)
    outObs[0] = clamp((input.selfVx * cosT + input.selfVy * sinT) * invMaxV, -1, 1);
    outObs[1] = clamp((input.selfVx * sinT - input.selfVy * cosT) * invMaxV, -1, 1);
    outObs[2] = clamp(Math.hypot(input.selfVx, input.selfVy) * invMaxV, 0, 1);
    outObs[3] = clamp(input.cargoFreeRatio, 0, 1);
    outObs[4] = clamp(input.magnetRadius / 400, 0, 1);
    outObs[5] = clamp(input.primaryReady, 0, 1);

    // 2. Self mining capabilities (6..9)
    outObs[6] = clamp(input.selfMaxVelocity / 250, 0, 1.5);
    outObs[7] = clamp(input.selfTurnRate / 4.2, 0, 1.5);
    outObs[8] = clamp(input.hasTurret, 0, 1);
    outObs[9] = clamp(input.primaryRange / 1_000, 0, 1.5);

    // 3. Target Asteroid (10..15)
    if (input.hasAsteroid) {
        const dx = wrappedDelta(input.selfX, input.astX);
        const dy = wrappedDelta(input.selfY, input.astY);
        const dist = Math.hypot(dx, dy);
        const invDist = dist > 1e-4 ? 1 / dist : 0;
        const dvx = input.astVx - input.selfVx;
        const dvy = input.astVy - input.selfVy;
        outObs[10] = dist > 1e-4 ? clamp((dx * cosT + dy * sinT) * invDist, -1, 1) : 0;
        outObs[11] = dist > 1e-4 ? clamp((dx * sinT - dy * cosT) * invDist, -1, 1) : 1;
        outObs[12] = clamp(dist / 900, 0, 1.5);
        outObs[13] = clamp((dvx * cosT + dvy * sinT) / 250, -1, 1);
        outObs[14] = clamp((dvx * sinT - dvy * cosT) / 250, -1, 1);
        outObs[15] = clamp(input.astHpRatio, 0, 1);
    } else {
        outObs[10] = 0; outObs[11] = 0; outObs[12] = 1;
        outObs[13] = 0; outObs[14] = 0; outObs[15] = 0;
    }

    // 4. 2nd nearest asteroid lookahead (16..18)
    if (input.hasAsteroid2) {
        const dx2 = wrappedDelta(input.selfX, input.ast2X);
        const dy2 = wrappedDelta(input.selfY, input.ast2Y);
        const dist2 = Math.hypot(dx2, dy2);
        const inv2 = dist2 > 1e-4 ? 1 / dist2 : 0;
        outObs[16] = dist2 > 1e-4 ? clamp((dx2 * cosT + dy2 * sinT) * inv2, -1, 1) : 0;
        outObs[17] = dist2 > 1e-4 ? clamp((dx2 * sinT - dy2 * cosT) * inv2, -1, 1) : 1;
        outObs[18] = clamp(dist2 / 1_200, 0, 1.5);
    } else {
        outObs[16] = 0; outObs[17] = 0; outObs[18] = 1;
    }

    // 5. Top 2 floating ore chunks (19..28)
    if (input.oreCount >= 1) {
        const dx = wrappedDelta(input.selfX, input.oreX0);
        const dy = wrappedDelta(input.selfY, input.oreY0);
        const dvx = input.oreVx0 - input.selfVx;
        const dvy = input.oreVy0 - input.selfVy;
        outObs[19] = clamp((dx * cosT + dy * sinT) / 650, -1, 1);
        outObs[20] = clamp((dx * sinT - dy * cosT) / 650, -1, 1);
        outObs[21] = clamp((dvx * cosT + dvy * sinT) / 250, -1, 1);
        outObs[22] = clamp((dvx * sinT - dvy * cosT) / 250, -1, 1);
        outObs[23] = clamp(input.oreVal0, -1, 1);
    } else {
        outObs[19] = 0; outObs[20] = 0; outObs[21] = 0; outObs[22] = 0; outObs[23] = 0;
    }

    if (input.oreCount >= 2) {
        const dx = wrappedDelta(input.selfX, input.oreX1);
        const dy = wrappedDelta(input.selfY, input.oreY1);
        const dvx = input.oreVx1 - input.selfVx;
        const dvy = input.oreVy1 - input.selfVy;
        outObs[24] = clamp((dx * cosT + dy * sinT) / 650, -1, 1);
        outObs[25] = clamp((dx * sinT - dy * cosT) / 650, -1, 1);
        outObs[26] = clamp((dvx * cosT + dvy * sinT) / 250, -1, 1);
        outObs[27] = clamp((dvx * sinT - dvy * cosT) / 250, -1, 1);
        outObs[28] = clamp(input.oreVal1, -1, 1);
    } else {
        outObs[24] = 0; outObs[25] = 0; outObs[26] = 0; outObs[27] = 0; outObs[28] = 0;
    }

    // 6. Nearest rival/threat ship (29..31)
    if (input.hasThreat) {
        const dx = wrappedDelta(input.selfX, input.threatX);
        const dy = wrappedDelta(input.selfY, input.threatY);
        outObs[29] = clamp((dx * cosT + dy * sinT) / 1_000, -1, 1);
        outObs[30] = clamp((dx * sinT - dy * cosT) / 1_000, -1, 1);
        outObs[31] = clamp(input.threatRelRating, -1, 1);
    } else {
        outObs[29] = 0; outObs[30] = 0; outObs[31] = 0;
    }

    // 7. Mega-System hazards (32..35)
    const rOrig = Math.hypot(input.selfX, input.selfY);
    if (rOrig > 1e-4) {
        const ux = -input.selfX / rOrig;
        const uy = -input.selfY / rOrig;
        outObs[32] = clamp(ux * cosT + uy * sinT, -1, 1);
        outObs[33] = clamp(ux * sinT - uy * cosT, -1, 1);
    } else {
        outObs[32] = 0;
        outObs[33] = 1;
    }
    outObs[34] = clamp((950 - rOrig) / (950 - MEGA_STAR_CORONA_RADIUS), 0, 1);
    outObs[35] = clamp((rOrig - 3_400) / (MEGA_SAFE_RADIUS - 3_400), 0, 1);
    return outObs;
}

export function applyMinerActionToShip(
    movement: MovementState,
    physics: MovementPhysics | undefined,
    weapons: WeaponsState | undefined,
    gameData: GameDataInterface,
    asteroidUuid: string | undefined,
    asteroidDist: number,
    actions: Float32Array,
): void {
    const turn = clamp(actions[0]!, -1, 1);
    const thrust = actions[1]! >= 0.5 ? 1 : 0;
    const brake = actions[2]! >= 0.5 && thrust === 0;
    const wantFire = actions[3]! >= 0.5;

    if (brake) {
        movement.turnTo = null;
        movement.turnBack = true;
        const spSq = movement.velocity.x * movement.velocity.x + movement.velocity.y * movement.velocity.y;
        if (spSq > 25) {
            const sp = Math.sqrt(spSq);
            const nx = Math.sin(movement.rotation.angle);
            const ny = -Math.cos(movement.rotation.angle);
            const dotRetro = -(nx * movement.velocity.x + ny * movement.velocity.y) / sp;
            movement.accelerating = dotRetro > 0.7 ? 1 : 0;
        } else {
            movement.accelerating = 0;
        }
    } else {
        movement.turnBack = false;
        movement.turnTo = null;
        movement.turning = Math.abs(turn) < 0.03 ? 0 : turn;
        movement.accelerating = thrust;
    }
    if (physics && physics.turnRate <= 0) {
        movement.turning = 0;
    }

    if (weapons) {
        for (const [wId, w] of weapons) {
            const wData = gameData.data.Weapon.getCached(wId);
            if (wData && wData.type === 'BayWeaponData') {
                if (w.firing) w.firing = false;
                continue;
            }
            const usesAmmo = Boolean(
                wData && wData.ammoType !== 'unlimited' && wData.ammoType[0] !== 'energy',
            );
            const range = wData ? (weaponRange(wData) ?? 450) : 450;
            if (w.target !== asteroidUuid) w.target = asteroidUuid;
            const nextFiring = Boolean(
                asteroidUuid && wantFire && !usesAmmo && asteroidDist <= Math.max(300, range * 1.02),
            );
            if (w.firing !== nextFiring) w.firing = nextFiring;
        }
    }
}

export interface CachedMinerActionState {
    lastEvalMs: number;
    actions: Float32Array;
}

const minerCacheByEntity = new WeakMap<object, CachedMinerActionState>();

export function getOrCreateMinerCache(entity: object): CachedMinerActionState {
    let entry = minerCacheByEntity.get(entity);
    if (!entry) {
        entry = {
            lastEvalMs: -Infinity,
            actions: new Float32Array(MINER_ACT_DIM),
        };
        minerCacheByEntity.set(entity, entry);
    }
    return entry;
}
