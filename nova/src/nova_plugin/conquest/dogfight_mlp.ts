import { Angle } from 'nova_ecs/datatypes/angle';
import { MovementPhysics, MovementState } from 'nova_ecs/plugins/movement_plugin';
import { GameDataInterface } from 'novadatainterface/GameDataInterface';
import { WeaponData, ammoOutfitIds } from 'novadatainterface/WeaponData';
import { wrappedDelta } from '../ai_steering';
import {
    MEGA_SAFE_RADIUS,
    MEGA_STAR_CORONA_RADIUS,
} from '../mega_system_layout';
import { OutfitsState } from '../outfit_plugin';
import { WeaponsState } from '../weapons_state';
import { classifyWeaponOrdnanceTier, weaponRange } from '../npc_fighter_ai';
import rawDogfightWeights from './dogfight_mlp_weights.json';

/**
 * Pure-TypeScript, zero-allocation Float32Array MLP for `ffa_mega` Micro-Dogfighting (v2).
 *
 * Network shape: `54 -> 80 (tanh) -> 48 (tanh) -> 6` (8,582 params, ~34 KB JSON).
 * Evaluated at 20 Hz staggered (1/3 of active dogfighting bots per 60 Hz tick):
 * ~0.16 ms/tick for 60 concurrent ships on 1 vCPU.
 *
 * Observation layout (54 floats, all ego-centric in ship nose frame: +x right, +y forward):
 *  0.. 7  Self kinematics & status (egoVx/maxV, egoVy/maxV, speed/maxV, shield, armor, secAmmoRatio, primReady, secReady)
 *  8..15  Self ship & weapon capabilities (maxVel/250, accel/250, turnRate/4.2, hasForwardGun, hasTurret, hasBeam, primRange/1200, primShotSpd/1200)
 * 16..27  Primary opponent (dirX, dirY, dist/1200, relVx/400, relVy/400, leadDirX, leadDirY, sinRelH, cosRelH, oppShield, oppArmor, relCombatRating)
 * 28..33  2nd nearest FFA threat (rel2X/1200, rel2Y/1200, rel2Vx/400, rel2Vy/400, opp2AimingAtMe, opp2HpRatio)
 * 34..48  Top 3 incoming hostile projectiles by TCA (3 x 5: px/500, py/500, pvx/800, pvy/800, urgencyOrGuided)
 * 49..53  Mega-System hazards (starDirX, starDirY, starDanger, perimDanger, headingIntoHazard)
 *
 * Action layout (6 floats):
 *  0: turn [-1, 1]
 *  1: thrust [0, 1] (>= 0.5 accelerates)
 *  2: brake [0, 1] (>= 0.5 && thrust === 0 retro-brakes)
 *  3: fire_primary [0, 1]
 *  4: fire_secondary [0, 1]
 *  5: disengage_signal [0, 1]
 */
export const DOGFIGHT_OBS_DIM = 54;
export const DOGFIGHT_HIDDEN1 = 80;
export const DOGFIGHT_HIDDEN2 = 48;
export const DOGFIGHT_ACT_DIM = 6;

export interface DogfightMlpWeightsJson {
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
        winRateVsFollowAi?: number;
        gunWinRateVsFollowAi?: number;
        ffaWinRate?: number;
        retailWinRateVsFollowAi?: number;
    };
}

export interface DogfightMlpRuntime {
    readonly trained: boolean;
    readonly obsDim: number;
    readonly h1: number;
    readonly h2: number;
    readonly actDim: number;
    readonly w1: Float32Array;
    readonly b1: Float32Array;
    readonly w2: Float32Array;
    readonly b2: Float32Array;
    readonly w3: Float32Array;
    readonly b3: Float32Array;
}

function decodeWeightArray(values: readonly number[], scale?: number): Float32Array {
    const out = new Float32Array(values.length);
    const s = scale ?? 1;
    for (let i = 0; i < values.length; i++) {
        out[i] = values[i]! * s;
    }
    return out;
}

export function loadDogfightWeights(
    json: DogfightMlpWeightsJson,
): DogfightMlpRuntime | undefined {
    if (
        !json
        || !json.trained
        || json.obsDim !== DOGFIGHT_OBS_DIM
        || json.hidden1 !== DOGFIGHT_HIDDEN1
        || json.hidden2 !== DOGFIGHT_HIDDEN2
        || json.actDim !== DOGFIGHT_ACT_DIM
        || json.w1.length !== DOGFIGHT_HIDDEN1 * DOGFIGHT_OBS_DIM
        || json.b1.length !== DOGFIGHT_HIDDEN1
        || json.w2.length !== DOGFIGHT_HIDDEN2 * DOGFIGHT_HIDDEN1
        || json.b2.length !== DOGFIGHT_HIDDEN2
        || json.w3.length !== DOGFIGHT_ACT_DIM * DOGFIGHT_HIDDEN2
        || json.b3.length !== DOGFIGHT_ACT_DIM
    ) {
        return undefined;
    }
    return {
        trained: true,
        obsDim: json.obsDim,
        h1: json.hidden1,
        h2: json.hidden2,
        actDim: json.actDim,
        w1: decodeWeightArray(json.w1, json.scaleW1),
        b1: decodeWeightArray(json.b1),
        w2: decodeWeightArray(json.w2, json.scaleW2),
        b2: decodeWeightArray(json.b2),
        w3: decodeWeightArray(json.w3, json.scaleW3),
        b3: decodeWeightArray(json.b3),
    };
}

let activeWeights: DogfightMlpRuntime | undefined = loadDogfightWeights(
    rawDogfightWeights as unknown as DogfightMlpWeightsJson,
);

export function setDogfightWeights(weights: DogfightMlpRuntime | undefined): void {
    activeWeights = weights;
}

export function getDogfightWeights(): DogfightMlpRuntime | undefined {
    return activeWeights;
}

export function hasTrainedDogfightWeights(): boolean {
    return Boolean(activeWeights?.trained);
}

// Pre-allocated zero-GC scratch buffers (single-threaded JS execution)
const SCRATCH_H1 = new Float32Array(DOGFIGHT_HIDDEN1);
const SCRATCH_H2 = new Float32Array(DOGFIGHT_HIDDEN2);
export const SCRATCH_DOGFIGHT_OBS = new Float32Array(DOGFIGHT_OBS_DIM);
export const SCRATCH_DOGFIGHT_ACT = new Float32Array(DOGFIGHT_ACT_DIM);

function fastSigmoid(x: number): number {
    if (x >= 12) return 1;
    if (x <= -12) return 0;
    return 1 / (1 + Math.exp(-x));
}

function clamp(v: number, lo: number, hi: number): number {
    return v < lo ? lo : v > hi ? hi : v;
}

/**
 * Zero-allocation pure-JS `Float32Array` forward pass:
 * `54 -> 80 (tanh) -> 48 (tanh) -> 6`.
 */
export function evalDogfightPolicy(
    obs: Float32Array,
    outActions: Float32Array,
    weights: DogfightMlpRuntime | undefined = activeWeights,
): boolean {
    if (!weights) return false;
    const { w1, b1, w2, b2, w3, b3 } = weights;

    for (let i = 0; i < DOGFIGHT_HIDDEN1; i++) {
        let s0 = b1[i]!;
        let s1 = 0;
        let s2 = 0;
        let s3 = 0;
        const off = i * DOGFIGHT_OBS_DIM;
        let j = 0;
        for (; j <= DOGFIGHT_OBS_DIM - 4; j += 4) {
            s0 += w1[off + j]! * obs[j]!;
            s1 += w1[off + j + 1]! * obs[j + 1]!;
            s2 += w1[off + j + 2]! * obs[j + 2]!;
            s3 += w1[off + j + 3]! * obs[j + 3]!;
        }
        let sum = s0 + s1 + s2 + s3;
        for (; j < DOGFIGHT_OBS_DIM; j++) {
            sum += w1[off + j]! * obs[j]!;
        }
        SCRATCH_H1[i] = Math.tanh(sum);
    }

    for (let i = 0; i < DOGFIGHT_HIDDEN2; i++) {
        let s0 = b2[i]!;
        let s1 = 0;
        let s2 = 0;
        let s3 = 0;
        const off = i * DOGFIGHT_HIDDEN1;
        for (let j = 0; j < DOGFIGHT_HIDDEN1; j += 4) {
            s0 += w2[off + j]! * SCRATCH_H1[j]!;
            s1 += w2[off + j + 1]! * SCRATCH_H1[j + 1]!;
            s2 += w2[off + j + 2]! * SCRATCH_H1[j + 2]!;
            s3 += w2[off + j + 3]! * SCRATCH_H1[j + 3]!;
        }
        SCRATCH_H2[i] = Math.tanh(s0 + s1 + s2 + s3);
    }

    for (let i = 0; i < DOGFIGHT_ACT_DIM; i++) {
        let s0 = b3[i]!;
        let s1 = 0;
        let s2 = 0;
        let s3 = 0;
        const off = i * DOGFIGHT_HIDDEN2;
        for (let j = 0; j < DOGFIGHT_HIDDEN2; j += 4) {
            s0 += w3[off + j]! * SCRATCH_H2[j]!;
            s1 += w3[off + j + 1]! * SCRATCH_H2[j + 1]!;
            s2 += w3[off + j + 2]! * SCRATCH_H2[j + 2]!;
            s3 += w3[off + j + 3]! * SCRATCH_H2[j + 3]!;
        }
        const sum = s0 + s1 + s2 + s3;
        outActions[i] = i === 0 ? Math.tanh(sum) : fastSigmoid(sum);
    }
    return true;
}

export interface DogfightThreatSnapshot {
    x: number;
    y: number;
    vx: number;
    vy: number;
    rotationRad: number;
    shieldRatio: number;
    armorRatio: number;
    hpRatio: number;
    combatRating: number;
}

export interface ShipWeaponCapabilities {
    hasForwardGun: number;
    hasTurret: number;
    hasBeam: number;
    primaryRange: number;
    primaryShotSpeed: number;
    secAmmoRatio: number;
}

export const SCRATCH_WEAPON_CAPS: ShipWeaponCapabilities = {
    hasForwardGun: 1,
    hasTurret: 0,
    hasBeam: 0,
    primaryRange: 650,
    primaryShotSpeed: 850,
    secAmmoRatio: 0,
};

/**
 * Extracts normalized weapon capability flags & ballistics directly from a ship's
 * live `WeaponsState` + `GameDataInterface` (zero heap allocations).
 */
export function extractShipWeaponCapabilities(
    weapons: WeaponsState | undefined,
    gameData: GameDataInterface,
    out: ShipWeaponCapabilities = SCRATCH_WEAPON_CAPS,
    outfits?: OutfitsState,
): ShipWeaponCapabilities {
    let hasForwardGun = 0;
    let hasTurret = 0;
    let hasBeam = 0;
    let primRange = 0;
    let primSpeed = 0;
    let maxRangeAny = 0;
    let anySpeed = 850;
    let secAmmoTotal = 0;
    let hasSecondary = false;

    if (weapons) {
        for (const [wId, wState] of weapons) {
            if (wState.count <= 0) continue;
            const wData = gameData.data.Weapon.getCached(wId);
            if (!wData || wData.type === 'BayWeaponData') continue;
            const guidance = 'guidance' in wData ? wData.guidance : undefined;
            if (guidance === 'pointDefense' || guidance === 'pointDefenseBeam') continue;

            const tier = classifyWeaponOrdnanceTier(wData);
            const r = weaponRange(wData) ?? 600;
            if (r > maxRangeAny) maxRangeAny = r;

            if (tier !== 'primary') {
                hasSecondary = true;
                const aIds = ammoOutfitIds(wData.ammoType);
                if (aIds.length > 0 && outfits) {
                    for (let k = 0; k < aIds.length; k++) {
                        secAmmoTotal += Math.max(0, outfits.get(aIds[k]!)?.count ?? 0);
                    }
                } else {
                    secAmmoTotal += 6 * wState.count;
                }
                continue;
            }

            if (wData.type === 'BeamWeaponData') {
                hasBeam = 1;
                if (wData.guidance === 'beamTurret') hasTurret = 1;
                else hasForwardGun = 1;
                if (r > primRange) {
                    primRange = r;
                    primSpeed = 1_200; // instant-hit beam
                }
            } else if (wData.type === 'ProjectileWeaponData') {
                const spd = wData.physics?.speed || wData.shotSpeed || 820;
                anySpeed = spd;
                if (wData.guidance === 'turret') {
                    hasTurret = 1;
                } else {
                    hasForwardGun = 1;
                }
                if (wData.guidance !== 'turret' && r > primRange) {
                    primRange = r;
                    primSpeed = spd;
                } else if (primRange === 0 && r > 0) {
                    primRange = r;
                    primSpeed = spd;
                }
            }
        }
    }

    out.hasForwardGun = hasForwardGun;
    out.hasTurret = hasTurret;
    out.hasBeam = hasBeam;
    out.primaryRange = primRange > 0 ? primRange : (maxRangeAny > 0 ? maxRangeAny : 650);
    out.primaryShotSpeed = primSpeed > 0 ? primSpeed : anySpeed;
    out.secAmmoRatio = hasSecondary ? clamp(secAmmoTotal / 12, 0, 1) : 0;
    return out;
}

export interface DogfightObsInput {
    selfX: number;
    selfY: number;
    selfVx: number;
    selfVy: number;
    selfRotationRad: number;
    selfMaxVelocity: number;
    selfAccel: number;
    selfTurnRate: number;
    selfShieldRatio: number;
    selfArmorRatio: number;
    secAmmoRatio: number;
    primaryReady: number;
    secondaryReady: number;
    selfCombatRating: number;
    hasForwardGun: number;
    hasTurret: number;
    hasBeam: number;
    primaryRange: number;
    primaryShotSpeed: number;
    primaryTarget: DogfightThreatSnapshot;
    secondThreat?: DogfightThreatSnapshot;
    projCount: number;
    projX0: number; projY0: number; projVx0: number; projVy0: number; projUrg0: number;
    projX1: number; projY1: number; projVx1: number; projVy1: number; projUrg1: number;
    projX2: number; projY2: number; projVx2: number; projVy2: number; projUrg2: number;
}

/**
 * First-order intercept lead vector in ego coordinates (`+x` right, `+y` forward).
 */
function computeLeadEgoDir(
    relX: number,
    relY: number,
    relVx: number,
    relVy: number,
    shotSpeed: number,
    isBeam: boolean,
): [number, number] {
    const dist = Math.hypot(relX, relY);
    if (dist <= 1e-4) return [0, 1];
    if (isBeam || shotSpeed <= 10) {
        return [relX / dist, relY / dist];
    }
    const a = relVx * relVx + relVy * relVy - shotSpeed * shotSpeed;
    const b = 2 * (relX * relVx + relY * relVy);
    const c = relX * relX + relY * relY;
    let t = -1;
    if (Math.abs(a) < 1e-4) {
        if (Math.abs(b) > 1e-4) t = -c / b;
    } else {
        const disc = b * b - 4 * a * c;
        if (disc >= 0) {
            const sq = Math.sqrt(disc);
            const t1 = (-b - sq) / (2 * a);
            const t2 = (-b + sq) / (2 * a);
            if (t1 > 0 && t2 > 0) t = Math.min(t1, t2);
            else if (t1 > 0) t = t1;
            else if (t2 > 0) t = t2;
        }
    }
    if (t > 0 && t < 3.0) {
        const lx = relX + relVx * t;
        const ly = relY + relVy * t;
        const lLen = Math.hypot(lx, ly);
        if (lLen > 1e-4) return [lx / lLen, ly / lLen];
    }
    return [relX / dist, relY / dist];
}

/**
 * Builds the 54-float ego-centric observation vector in the ship's own nose frame.
 * NovaJS angle convention: `theta = 0` points North `(0, -1)`.
 *   forward = `(sin(theta), -cos(theta))` -> `+y_ego`
 *   right   = `(cos(theta),  sin(theta))` -> `+x_ego`
 */
export function buildDogfightObservation(
    input: DogfightObsInput,
    outObs: Float32Array = SCRATCH_DOGFIGHT_OBS,
): Float32Array {
    const theta = input.selfRotationRad;
    const sinT = Math.sin(theta);
    const cosT = Math.cos(theta);
    const maxV = Math.max(25, input.selfMaxVelocity);
    const invMaxV = 1 / maxV;

    // 1. Self kinematics & status (0..7)
    const egoVx = input.selfVx * cosT + input.selfVy * sinT;
    const egoVy = input.selfVx * sinT - input.selfVy * cosT;
    const speed = Math.hypot(input.selfVx, input.selfVy);
    outObs[0] = clamp(egoVx * invMaxV, -1, 1);
    outObs[1] = clamp(egoVy * invMaxV, -1, 1);
    outObs[2] = clamp(speed * invMaxV, 0, 1);
    outObs[3] = clamp(input.selfShieldRatio, 0, 1);
    outObs[4] = clamp(input.selfArmorRatio, 0, 1);
    outObs[5] = clamp(input.secAmmoRatio, 0, 1);
    outObs[6] = clamp(input.primaryReady, 0, 1);
    outObs[7] = clamp(input.secondaryReady, 0, 1);

    // 2. Self ship & weapon capabilities (8..15)
    outObs[8] = clamp(input.selfMaxVelocity / 250, 0, 1.5);
    outObs[9] = clamp(input.selfAccel / 250, 0, 1.5);
    outObs[10] = clamp(input.selfTurnRate / 4.2, 0, 1.5);
    outObs[11] = clamp(input.hasForwardGun, 0, 1);
    outObs[12] = clamp(input.hasTurret, 0, 1);
    outObs[13] = clamp(input.hasBeam, 0, 1);
    outObs[14] = clamp(input.primaryRange / 1_200, 0, 1.5);
    outObs[15] = clamp(input.primaryShotSpeed / 1_200, 0, 1.5);

    // 3. Primary opponent relative state + exact lead bearing (16..27)
    const tgt = input.primaryTarget;
    const dx = wrappedDelta(input.selfX, tgt.x);
    const dy = wrappedDelta(input.selfY, tgt.y);
    const dist = Math.hypot(dx, dy);
    const relX = dx * cosT + dy * sinT;
    const relY = dx * sinT - dy * cosT;
    const invDist = dist > 1e-4 ? 1 / dist : 0;
    const dvx = tgt.vx - input.selfVx;
    const dvy = tgt.vy - input.selfVy;
    const relVx = dvx * cosT + dvy * sinT;
    const relVy = dvx * sinT - dvy * cosT;
    const [leadX, leadY] = computeLeadEgoDir(
        relX,
        relY,
        relVx,
        relVy,
        input.primaryShotSpeed,
        input.hasBeam > 0.5 && input.hasForwardGun > 0.5 && input.primaryShotSpeed >= 1_150,
    );
    const relHeading = tgt.rotationRad - theta;
    const selfRating = Math.max(1, input.selfCombatRating);
    const oppRating = Math.max(1, tgt.combatRating);
    const relRating = clamp(Math.log2(selfRating / oppRating) * 0.5, -1, 1);

    outObs[16] = dist > 1e-4 ? clamp(relX * invDist, -1, 1) : 0;
    outObs[17] = dist > 1e-4 ? clamp(relY * invDist, -1, 1) : 1;
    outObs[18] = clamp(dist / 1_200, 0, 1.5);
    outObs[19] = clamp(relVx / 400, -1, 1);
    outObs[20] = clamp(relVy / 400, -1, 1);
    outObs[21] = clamp(leadX, -1, 1);
    outObs[22] = clamp(leadY, -1, 1);
    outObs[23] = Math.sin(relHeading);
    outObs[24] = Math.cos(relHeading);
    outObs[25] = clamp(tgt.shieldRatio, 0, 1);
    outObs[26] = clamp(tgt.armorRatio, 0, 1);
    outObs[27] = relRating;

    // 4. Second nearest FFA threat (28..33)
    const t2 = input.secondThreat;
    if (t2) {
        const dx2 = wrappedDelta(input.selfX, t2.x);
        const dy2 = wrappedDelta(input.selfY, t2.y);
        const dist2 = Math.hypot(dx2, dy2);
        const r2x = dx2 * cosT + dy2 * sinT;
        const r2y = dx2 * sinT - dy2 * cosT;
        const dv2x = t2.vx - input.selfVx;
        const dv2y = t2.vy - input.selfVy;
        const r2vx = dv2x * cosT + dv2y * sinT;
        const r2vy = dv2x * sinT - dv2y * cosT;
        let aimingAtMe = 0;
        if (dist2 > 1e-4) {
            const toSelfUx = -dx2 / dist2;
            const toSelfUy = -dy2 / dist2;
            const opp2FwdX = Math.sin(t2.rotationRad);
            const opp2FwdY = -Math.cos(t2.rotationRad);
            aimingAtMe = clamp(opp2FwdX * toSelfUx + opp2FwdY * toSelfUy, -1, 1);
        }
        outObs[28] = clamp(r2x / 1_200, -1, 1);
        outObs[29] = clamp(r2y / 1_200, -1, 1);
        outObs[30] = clamp(r2vx / 400, -1, 1);
        outObs[31] = clamp(r2vy / 400, -1, 1);
        outObs[32] = aimingAtMe;
        outObs[33] = clamp(t2.hpRatio, 0, 1);
    } else {
        outObs[28] = 0; outObs[29] = 0; outObs[30] = 0;
        outObs[31] = 0; outObs[32] = 0; outObs[33] = 0;
    }

    // 5. Top 3 closest incoming hostile projectiles by TCA (34..48 = 3 x 5)
    const writeProj = (slot: number, px: number, py: number, pvx: number, pvy: number, urg: number) => {
        const base = 34 + slot * 5;
        const pdx = wrappedDelta(input.selfX, px);
        const pdy = wrappedDelta(input.selfY, py);
        const pdvx = pvx - input.selfVx;
        const pdvy = pvy - input.selfVy;
        outObs[base] = clamp((pdx * cosT + pdy * sinT) / 500, -1, 1);
        outObs[base + 1] = clamp((pdx * sinT - pdy * cosT) / 500, -1, 1);
        outObs[base + 2] = clamp((pdvx * cosT + pdvy * sinT) / 800, -1, 1);
        outObs[base + 3] = clamp((pdvx * sinT - pdvy * cosT) / 800, -1, 1);
        outObs[base + 4] = clamp(urg, 0, 1);
    };

    if (input.projCount >= 1) {
        writeProj(0, input.projX0, input.projY0, input.projVx0, input.projVy0, input.projUrg0);
    } else {
        outObs[34] = 0; outObs[35] = 0; outObs[36] = 0; outObs[37] = 0; outObs[38] = 0;
    }
    if (input.projCount >= 2) {
        writeProj(1, input.projX1, input.projY1, input.projVx1, input.projVy1, input.projUrg1);
    } else {
        outObs[39] = 0; outObs[40] = 0; outObs[41] = 0; outObs[42] = 0; outObs[43] = 0;
    }
    if (input.projCount >= 3) {
        writeProj(2, input.projX2, input.projY2, input.projVx2, input.projVy2, input.projUrg2);
    } else {
        outObs[44] = 0; outObs[45] = 0; outObs[46] = 0; outObs[47] = 0; outObs[48] = 0;
    }

    // 6. Mega-System environmental hazards (49..53)
    const distFromOrigin = Math.hypot(input.selfX, input.selfY);
    let starDirX = 0;
    let starDirY = 1;
    if (distFromOrigin > 1e-4) {
        const toStarX = -input.selfX / distFromOrigin;
        const toStarY = -input.selfY / distFromOrigin;
        starDirX = clamp(toStarX * cosT + toStarY * sinT, -1, 1);
        starDirY = clamp(toStarX * sinT - toStarY * cosT, -1, 1);
    }
    const starDanger = clamp((950 - distFromOrigin) / (950 - MEGA_STAR_CORONA_RADIUS), 0, 1);
    const perimDanger = clamp((distFromOrigin - 3_400) / (MEGA_SAFE_RADIUS - 3_400), 0, 1);
    const headingIntoHazard = clamp(starDirY * starDanger + (-starDirY) * perimDanger, -1, 1);

    outObs[49] = starDirX;
    outObs[50] = starDirY;
    outObs[51] = starDanger;
    outObs[52] = perimDanger;
    outObs[53] = headingIntoHazard;

    return outObs;
}

/**
 * Applies the 6 continuous/probability outputs from `evalDogfightPolicy` onto
 * a NovaJS ship's `MovementState`.
 */
export function applyDogfightFlightAction(
    movement: MovementState,
    physics: MovementPhysics,
    actions: Float32Array,
): void {
    const turn = clamp(actions[0]!, -1, 1);
    const thrust = actions[1]! >= 0.5 ? 1 : 0;
    const brake = actions[2]! >= 0.5 && thrust === 0;

    if (brake) {
        movement.turnTo = null;
        movement.turnBack = true;
        const speedSq = movement.velocity.x * movement.velocity.x
            + movement.velocity.y * movement.velocity.y;
        if (speedSq > 25) {
            const speed = Math.sqrt(speedSq);
            const noseX = Math.sin(movement.rotation.angle);
            const noseY = -Math.cos(movement.rotation.angle);
            const dotRetro = -(noseX * movement.velocity.x + noseY * movement.velocity.y) / speed;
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
    if (physics.turnRate <= 0) {
        movement.turning = 0;
    }
}

export function applyDogfightWeaponAction(
    weapons: WeaponsState | undefined,
    gameData: GameDataInterface,
    targetUuid: string | undefined,
    targetDistance: number,
    actions: Float32Array,
): void {
    if (!weapons) return;
    const firePrimary = actions[3]! >= 0.5;
    const fireSecondary = actions[4]! >= 0.5;
    for (const [wId, wState] of weapons) {
        if (wState.count <= 0) {
            if (wState.firing) wState.firing = false;
            continue;
        }
        const wData: WeaponData | undefined = gameData.data.Weapon.getCached(wId);
        if (!wData) continue;
        if (wState.target !== targetUuid) {
            wState.target = targetUuid;
        }
        if (wData.type === 'BayWeaponData') {
            // Launch bay fighters whenever engaged within 1,800u
            wState.firing = Boolean(targetUuid && targetDistance <= 1_800);
            continue;
        }
        const guidance = 'guidance' in wData ? wData.guidance : undefined;
        if (guidance === 'pointDefense' || guidance === 'pointDefenseBeam') {
            wState.firing = true;
            continue;
        }
        const range = weaponRange(wData);
        const inRange = range === undefined || targetDistance <= range * 1.05;
        const tier = classifyWeaponOrdnanceTier(wData);
        const wantFire = tier === 'primary' ? firePrimary : fireSecondary;
        const nextFiring = Boolean(targetUuid && inRange && wantFire);
        if (wState.firing !== nextFiring) {
            wState.firing = nextFiring;
        }
    }
}

export interface CachedDogfightActionState {
    lastEvalMs: number;
    actions: Float32Array;
    disengageSignal: number;
}

const dogfightCacheByEntity = new WeakMap<object, CachedDogfightActionState>();

export function getOrCreateDogfightCache(entity: object): CachedDogfightActionState {
    let entry = dogfightCacheByEntity.get(entity);
    if (!entry) {
        entry = {
            lastEvalMs: -Infinity,
            actions: new Float32Array(DOGFIGHT_ACT_DIM),
            disengageSignal: 0,
        };
        dogfightCacheByEntity.set(entity, entry);
    }
    return entry;
}

export function headingAngleFromTurnDelta(currentAngle: number, turnDelta: number): Angle {
    return new Angle(currentAngle + turnDelta);
}
