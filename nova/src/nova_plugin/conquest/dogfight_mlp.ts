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
import rawDogfightV3Weights from './dogfight_v3_weights.json';

/**
 * Pure-TypeScript, zero-allocation Float32Array Neural Micro-Dogfighter for `ffa_mega`.
 *
 * Supports both:
 *  - **v3 (Residual + RMSNorm + SiLU + Direct Linear Skip):**
 *    `68 -> 64 (RMSNorm+SiLU) -> ResBlock(64->64) -> ResBlock(64->64) -> 6` + `LinearSkip(68->6)`
 *    (~13,336 params, ~35 KB int8 JSON, ~0.16 ms/tick for 14 active dogfighters).
 *  - **v2 (Legacy 2-layer tanh MLP, backward-compatible):**
 *    `54 -> 80 (tanh) -> 48 (tanh) -> 6`.
 *
 * Observation layout (68 floats, ego-centric nose frame: +x right, +y forward):
 *  0.. 7  Self kinematics & status (egoVx/maxV, egoVy/maxV, speed/maxV, shield, armor, secAmmoRatio, primReady, secReady)
 *  8..15  Self ship & weapon capabilities (maxVel/250, accel/250, turnRate/4.2, hasForwardGun, hasTurret, hasBeam, primRange/1200, primShotSpd/1200)
 * 16..27  Primary opponent (dirX, dirY, dist/1200, relVx/400, relVy/400, leadDirX, leadDirY, sinRelH, cosRelH, oppShield, oppArmor, relCombatRating)
 * 28..33  2nd nearest FFA threat (rel2X/1200, rel2Y/1200, rel2Vx/400, rel2Vy/400, opp2AimingAtMe, opp2HpRatio)
 * 34..48  Top 3 incoming hostile projectiles by TCA (3 x 5: px/500, py/500, pvx/800, pvy/800, urgencyOrGuided)
 * 49..53  Mega-System hazards (starDirX, starDirY, starDanger, perimDanger, headingIntoHazard)
 * 54..56  Temporal opponent kinematics (oppEgoAx/250, oppEgoAy/250, oppTurnRate/4.2)
 * 57..59  Opponent firing threat & range (oppAimingAtMe, inOppWeaponRange, closingSpeedNorm)
 * 60..65  Exact signed projectile lateral miss-vector & TTI (3 x 2: missSignK, ttiNormK)
 * 66..67  Radial hazard velocities (velTowardStarNorm, velTowardPerimNorm)
 */
export const DOGFIGHT_V2_OBS_DIM = 54;
export const DOGFIGHT_V2_H1 = 80;
export const DOGFIGHT_V2_H2 = 48;

export const DOGFIGHT_OBS_DIM = 68;
export const DOGFIGHT_RES_H = 64;
export const DOGFIGHT_GRU_H = 16;
export const DOGFIGHT_ACT_DIM = 6;

// Legacy alias exports kept for tests & tools
export const DOGFIGHT_HIDDEN1 = DOGFIGHT_V2_H1;
export const DOGFIGHT_HIDDEN2 = DOGFIGHT_V2_H2;

export interface DogfightMlpWeightsJson {
    version: number;
    trained: boolean;
    arch?: 'mlp_tanh' | 'res_silu_rmsnorm' | 'res_gru_silu';
    obsDim: number;
    hidden1: number;
    hidden2: number;
    hidden3?: number;
    gruDim?: number;
    actDim: number;
    scaleW1?: number;
    scaleW2?: number;
    scaleW3?: number;
    scaleW4?: number;
    scaleWskip?: number;
    scaleWgi?: number;
    scaleWgh?: number;
    scaleWg?: number;
    w1: number[] | string;
    b1: number[];
    w2: number[] | string;
    b2: number[];
    w3: number[] | string;
    b3: number[];
    w4?: number[] | string;
    b4?: number[];
    wSkip?: number[] | string;
    wGi?: number[] | string;
    bGi?: number[];
    wGh?: number[] | string;
    bGh?: number[];
    wG?: number[] | string;
    meta?: Record<string, unknown>;
}

export interface DogfightMlpRuntime {
    readonly version: number;
    readonly arch: 'mlp_tanh' | 'res_silu_rmsnorm' | 'res_gru_silu';
    readonly trained: boolean;
    readonly obsDim: number;
    readonly h1: number;
    readonly h2: number;
    readonly gruDim?: number;
    readonly actDim: number;
    readonly w1: Float32Array;
    readonly b1: Float32Array;
    readonly w2: Float32Array;
    readonly b2: Float32Array;
    readonly w3: Float32Array;
    readonly b3: Float32Array;
    readonly w4?: Float32Array;
    readonly b4?: Float32Array;
    readonly wSkip?: Float32Array;
    readonly wGi?: Float32Array;
    readonly bGi?: Float32Array;
    readonly wGh?: Float32Array;
    readonly bGh?: Float32Array;
    readonly wG?: Float32Array;
}

const B64_LUT = new Int16Array(128).fill(-1);
{
    const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';
    for (let i = 0; i < alphabet.length; i++) B64_LUT[alphabet.charCodeAt(i)] = i;
}

function decodeBase64Int8(b64: string, scale: number): Float32Array {
    let pad = 0;
    if (b64.endsWith('==')) pad = 2;
    else if (b64.endsWith('=')) pad = 1;
    const nBytes = ((b64.length * 3) >>> 2) - pad;
    const out = new Float32Array(nBytes);
    let o = 0;
    for (let i = 0; i < b64.length; i += 4) {
        const c0 = B64_LUT[b64.charCodeAt(i)]!;
        const c1 = B64_LUT[b64.charCodeAt(i + 1)]!;
        const c2 = i + 2 < b64.length && b64.charCodeAt(i + 2) !== 61 ? B64_LUT[b64.charCodeAt(i + 2)]! : 0;
        const c3 = i + 3 < b64.length && b64.charCodeAt(i + 3) !== 61 ? B64_LUT[b64.charCodeAt(i + 3)]! : 0;
        const triple = (c0 << 18) | (c1 << 12) | (c2 << 6) | c3;
        if (o < nBytes) { const b = (triple >>> 16) & 0xff; out[o++] = (b > 127 ? b - 256 : b) * scale; }
        if (o < nBytes) { const b = (triple >>> 8) & 0xff; out[o++] = (b > 127 ? b - 256 : b) * scale; }
        if (o < nBytes) { const b = triple & 0xff; out[o++] = (b > 127 ? b - 256 : b) * scale; }
    }
    return out;
}

function decodeWeightArray(values: readonly number[] | string, scale?: number): Float32Array {
    const s = scale ?? 1;
    if (typeof values === 'string') {
        return decodeBase64Int8(values, s);
    }
    const out = new Float32Array(values.length);
    for (let i = 0; i < values.length; i++) {
        out[i] = values[i]! * s;
    }
    return out;
}

function weightLen(values: readonly number[] | string | undefined): number {
    if (!values) return 0;
    if (typeof values === 'string') {
        let pad = 0;
        if (values.endsWith('==')) pad = 2;
        else if (values.endsWith('=')) pad = 1;
        return ((values.length * 3) >>> 2) - pad;
    }
    return values.length;
}

export function loadDogfightWeights(
    json: DogfightMlpWeightsJson,
): DogfightMlpRuntime | undefined {
    if (!json || !json.trained || json.actDim !== DOGFIGHT_ACT_DIM) {
        return undefined;
    }
    // v4 Residual + 16-unit Recurrent GRU + RMSNorm + SiLU + LinearSkip
    if (
        json.arch === 'res_gru_silu'
        && json.obsDim === DOGFIGHT_OBS_DIM
        && json.hidden1 === DOGFIGHT_RES_H
        && json.hidden2 === DOGFIGHT_RES_H
        && (json.gruDim ?? DOGFIGHT_GRU_H) === DOGFIGHT_GRU_H
        && weightLen(json.w1) === DOGFIGHT_RES_H * DOGFIGHT_OBS_DIM
        && json.b1.length === DOGFIGHT_RES_H
        && weightLen(json.w2) === DOGFIGHT_RES_H * DOGFIGHT_RES_H
        && json.b2.length === DOGFIGHT_RES_H
        && weightLen(json.w3) === DOGFIGHT_RES_H * DOGFIGHT_RES_H
        && json.b3.length === DOGFIGHT_RES_H
        && json.w4 && weightLen(json.w4) === DOGFIGHT_ACT_DIM * DOGFIGHT_RES_H
        && json.b4 && json.b4.length === DOGFIGHT_ACT_DIM
        && json.wSkip && weightLen(json.wSkip) === DOGFIGHT_ACT_DIM * DOGFIGHT_OBS_DIM
        && json.wGi && weightLen(json.wGi) === (3 * DOGFIGHT_GRU_H) * DOGFIGHT_RES_H
        && json.bGi && json.bGi.length === 3 * DOGFIGHT_GRU_H
        && json.wGh && weightLen(json.wGh) === (3 * DOGFIGHT_GRU_H) * DOGFIGHT_GRU_H
        && json.bGh && json.bGh.length === 3 * DOGFIGHT_GRU_H
        && json.wG && weightLen(json.wG) === DOGFIGHT_RES_H * DOGFIGHT_GRU_H
    ) {
        return {
            version: json.version || 4,
            arch: 'res_gru_silu',
            trained: true,
            obsDim: DOGFIGHT_OBS_DIM,
            h1: DOGFIGHT_RES_H,
            h2: DOGFIGHT_RES_H,
            gruDim: DOGFIGHT_GRU_H,
            actDim: DOGFIGHT_ACT_DIM,
            w1: decodeWeightArray(json.w1, json.scaleW1),
            b1: decodeWeightArray(json.b1),
            w2: decodeWeightArray(json.w2, json.scaleW2),
            b2: decodeWeightArray(json.b2),
            w3: decodeWeightArray(json.w3, json.scaleW3),
            b3: decodeWeightArray(json.b3),
            w4: decodeWeightArray(json.w4, json.scaleW4),
            b4: decodeWeightArray(json.b4),
            wSkip: decodeWeightArray(json.wSkip, json.scaleWskip),
            wGi: decodeWeightArray(json.wGi, json.scaleWgi),
            bGi: decodeWeightArray(json.bGi),
            wGh: decodeWeightArray(json.wGh, json.scaleWgh),
            bGh: decodeWeightArray(json.bGh),
            wG: decodeWeightArray(json.wG, json.scaleWg),
        };
    }

    // v3 Residual + RMSNorm + SiLU + LinearSkip
    if (
        json.arch === 'res_silu_rmsnorm'
        && json.obsDim === DOGFIGHT_OBS_DIM
        && json.hidden1 === DOGFIGHT_RES_H
        && json.hidden2 === DOGFIGHT_RES_H
        && weightLen(json.w1) === DOGFIGHT_RES_H * DOGFIGHT_OBS_DIM
        && json.b1.length === DOGFIGHT_RES_H
        && weightLen(json.w2) === DOGFIGHT_RES_H * DOGFIGHT_RES_H
        && json.b2.length === DOGFIGHT_RES_H
        && weightLen(json.w3) === DOGFIGHT_RES_H * DOGFIGHT_RES_H
        && json.b3.length === DOGFIGHT_RES_H
        && json.w4 && weightLen(json.w4) === DOGFIGHT_ACT_DIM * DOGFIGHT_RES_H
        && json.b4 && json.b4.length === DOGFIGHT_ACT_DIM
        && json.wSkip && weightLen(json.wSkip) === DOGFIGHT_ACT_DIM * DOGFIGHT_OBS_DIM
    ) {
        return {
            version: json.version || 3,
            arch: 'res_silu_rmsnorm',
            trained: true,
            obsDim: DOGFIGHT_OBS_DIM,
            h1: DOGFIGHT_RES_H,
            h2: DOGFIGHT_RES_H,
            actDim: DOGFIGHT_ACT_DIM,
            w1: decodeWeightArray(json.w1, json.scaleW1),
            b1: decodeWeightArray(json.b1),
            w2: decodeWeightArray(json.w2, json.scaleW2),
            b2: decodeWeightArray(json.b2),
            w3: decodeWeightArray(json.w3, json.scaleW3),
            b3: decodeWeightArray(json.b3),
            w4: decodeWeightArray(json.w4, json.scaleW4),
            b4: decodeWeightArray(json.b4),
            wSkip: decodeWeightArray(json.wSkip, json.scaleWskip),
        };
    }

    // v2 Legacy 2-layer tanh MLP (54 -> 80 -> 48 -> 6)
    if (
        json.obsDim === DOGFIGHT_V2_OBS_DIM
        && json.hidden1 === DOGFIGHT_V2_H1
        && json.hidden2 === DOGFIGHT_V2_H2
        && json.w1.length === DOGFIGHT_V2_H1 * DOGFIGHT_V2_OBS_DIM
        && json.b1.length === DOGFIGHT_V2_H1
        && json.w2.length === DOGFIGHT_V2_H2 * DOGFIGHT_V2_H1
        && json.b2.length === DOGFIGHT_V2_H2
        && json.w3.length === DOGFIGHT_ACT_DIM * DOGFIGHT_V2_H2
        && json.b3.length === DOGFIGHT_ACT_DIM
    ) {
        return {
            version: json.version || 2,
            arch: 'mlp_tanh',
            trained: true,
            obsDim: DOGFIGHT_V2_OBS_DIM,
            h1: DOGFIGHT_V2_H1,
            h2: DOGFIGHT_V2_H2,
            actDim: DOGFIGHT_ACT_DIM,
            w1: decodeWeightArray(json.w1, json.scaleW1),
            b1: decodeWeightArray(json.b1),
            w2: decodeWeightArray(json.w2, json.scaleW2),
            b2: decodeWeightArray(json.b2),
            w3: decodeWeightArray(json.w3, json.scaleW3),
            b3: decodeWeightArray(json.b3),
        };
    }
    return undefined;
}

let activeWeights: DogfightMlpRuntime | undefined = loadDogfightWeights(
    rawDogfightWeights as unknown as DogfightMlpWeightsJson,
);
const v3DogfightWeights: DogfightMlpRuntime | undefined = loadDogfightWeights(
    rawDogfightV3Weights as unknown as DogfightMlpWeightsJson,
);

export function setDogfightWeights(weights: DogfightMlpRuntime | undefined): void {
    activeWeights = weights;
}

export function getDogfightWeights(): DogfightMlpRuntime | undefined {
    return activeWeights;
}

export function getDogfightV3Weights(): DogfightMlpRuntime | undefined {
    return v3DogfightWeights;
}

export function hasTrainedDogfightWeights(): boolean {
    return Boolean(activeWeights?.trained);
}

export function hasTrainedDogfightV3Weights(): boolean {
    return Boolean(v3DogfightWeights?.trained);
}

// Pre-allocated zero-GC scratch buffers (single-threaded JS execution)
const SCRATCH_H1 = new Float32Array(Math.max(DOGFIGHT_V2_H1, DOGFIGHT_RES_H));
const SCRATCH_H2 = new Float32Array(Math.max(DOGFIGHT_V2_H2, DOGFIGHT_RES_H));
const SCRATCH_TMP = new Float32Array(DOGFIGHT_RES_H);
const SCRATCH_GRU_I = new Float32Array(3 * DOGFIGHT_GRU_H);
const SCRATCH_GRU_H = new Float32Array(3 * DOGFIGHT_GRU_H);
const SCRATCH_GRU_ZERO = new Float32Array(DOGFIGHT_GRU_H);
export const SCRATCH_DOGFIGHT_OBS = new Float32Array(DOGFIGHT_OBS_DIM);
export const SCRATCH_DOGFIGHT_ACT = new Float32Array(DOGFIGHT_ACT_DIM);

function fastSigmoid(x: number): number {
    if (x >= 12) return 1;
    if (x <= -12) return 0;
    return 1 / (1 + Math.exp(-x));
}

function fastSiLU(x: number): number {
    if (x >= 12) return x;
    if (x <= -12) return 0;
    return x / (1 + Math.exp(-x));
}

function clamp(v: number, lo: number, hi: number): number {
    return v < lo ? lo : v > hi ? hi : v;
}

function rmsNormSiLUInPlace(buf: Float32Array, len: number): void {
    let sq = 0;
    for (let i = 0; i < len; i++) {
        const v = buf[i]!;
        sq += v * v;
    }
    const invRms = 1 / Math.sqrt(sq / len + 1e-5);
    for (let i = 0; i < len; i++) {
        buf[i] = fastSiLU(buf[i]! * invRms);
    }
}

/**
 * Zero-allocation pure-JS `Float32Array` forward pass (supports v4 ResNet+GRU, v3 ResNet, and v2 MLP).
 */
export function evalDogfightPolicy(
    obs: Float32Array,
    outActions: Float32Array,
    weights: DogfightMlpRuntime | undefined = activeWeights,
    gruHidden?: Float32Array,
): boolean {
    if (!weights) return false;
    if (weights.arch === 'res_silu_rmsnorm' || weights.arch === 'res_gru_silu') {
        const { w1, b1, w2, b2, w3, b3, w4, b4, wSkip } = weights;
        const H = DOGFIGHT_RES_H;
        const D = DOGFIGHT_OBS_DIM;

        // Layer 1: h0 = SiLU(RMSNorm(W1 * obs + b1))
        for (let i = 0; i < H; i++) {
            let s0 = b1[i]!;
            let s1 = 0;
            let s2 = 0;
            let s3 = 0;
            const off = i * D;
            for (let j = 0; j < D; j += 4) {
                s0 += w1[off + j]! * obs[j]!;
                s1 += w1[off + j + 1]! * obs[j + 1]!;
                s2 += w1[off + j + 2]! * obs[j + 2]!;
                s3 += w1[off + j + 3]! * obs[j + 3]!;
            }
            SCRATCH_H1[i] = s0 + s1 + s2 + s3;
        }
        rmsNormSiLUInPlace(SCRATCH_H1, H);

        // Optional v4 16-unit Recurrent GRU Cell (standard PyTorch GRUCell [r, z, n] layout)
        const useGru = weights.arch === 'res_gru_silu';
        let hState: Float32Array = SCRATCH_GRU_ZERO;
        if (useGru) {
            hState = gruHidden ?? SCRATCH_GRU_ZERO;
            const G = DOGFIGHT_GRU_H;
            const G3 = 3 * G;
            const wGi = weights.wGi!;
            const bGi = weights.bGi!;
            const wGh = weights.wGh!;
            const bGh = weights.bGh!;
            for (let i = 0; i < G3; i++) {
                let s0 = bGi[i]!;
                let s1 = 0;
                let s2 = 0;
                let s3 = 0;
                const off = i * H;
                for (let j = 0; j < H; j += 4) {
                    s0 += wGi[off + j]! * SCRATCH_H1[j]!;
                    s1 += wGi[off + j + 1]! * SCRATCH_H1[j + 1]!;
                    s2 += wGi[off + j + 2]! * SCRATCH_H1[j + 2]!;
                    s3 += wGi[off + j + 3]! * SCRATCH_H1[j + 3]!;
                }
                SCRATCH_GRU_I[i] = s0 + s1 + s2 + s3;
            }
            for (let i = 0; i < G3; i++) {
                let s = bGh[i]!;
                const off = i * G;
                for (let j = 0; j < G; j++) {
                    s += wGh[off + j]! * hState[j]!;
                }
                SCRATCH_GRU_H[i] = s;
            }
            const outState = gruHidden ?? SCRATCH_GRU_ZERO;
            for (let k = 0; k < G; k++) {
                const r = fastSigmoid(SCRATCH_GRU_I[k]! + SCRATCH_GRU_H[k]!);
                const z = fastSigmoid(SCRATCH_GRU_I[G + k]! + SCRATCH_GRU_H[G + k]!);
                const n = Math.tanh(SCRATCH_GRU_I[2 * G + k]! + r * SCRATCH_GRU_H[2 * G + k]!);
                outState[k] = (1 - z) * n + z * hState[k]!;
            }
            hState = outState;
        }

        // Residual Block 1: h1 = h0 + SiLU(RMSNorm(W2 * h0 + b2))
        for (let i = 0; i < H; i++) {
            let s0 = b2[i]!;
            let s1 = 0;
            let s2 = 0;
            let s3 = 0;
            const off = i * H;
            for (let j = 0; j < H; j += 4) {
                s0 += w2[off + j]! * SCRATCH_H1[j]!;
                s1 += w2[off + j + 1]! * SCRATCH_H1[j + 1]!;
                s2 += w2[off + j + 2]! * SCRATCH_H1[j + 2]!;
                s3 += w2[off + j + 3]! * SCRATCH_H1[j + 3]!;
            }
            SCRATCH_TMP[i] = s0 + s1 + s2 + s3;
        }
        rmsNormSiLUInPlace(SCRATCH_TMP, H);
        for (let i = 0; i < H; i++) {
            SCRATCH_H2[i] = SCRATCH_H1[i]! + SCRATCH_TMP[i]!;
        }

        // Residual Block 2: h2 = h1 + SiLU(RMSNorm(W3 * h1 (+ Wg * h_next) + b3))
        const wG = useGru ? weights.wG! : undefined;
        for (let i = 0; i < H; i++) {
            let s0 = b3[i]!;
            let s1 = 0;
            let s2 = 0;
            let s3 = 0;
            const off = i * H;
            for (let j = 0; j < H; j += 4) {
                s0 += w3[off + j]! * SCRATCH_H2[j]!;
                s1 += w3[off + j + 1]! * SCRATCH_H2[j + 1]!;
                s2 += w3[off + j + 2]! * SCRATCH_H2[j + 2]!;
                s3 += w3[off + j + 3]! * SCRATCH_H2[j + 3]!;
            }
            let sum = s0 + s1 + s2 + s3;
            if (wG) {
                const goff = i * DOGFIGHT_GRU_H;
                for (let j = 0; j < DOGFIGHT_GRU_H; j++) {
                    sum += wG[goff + j]! * hState[j]!;
                }
            }
            SCRATCH_TMP[i] = sum;
        }
        rmsNormSiLUInPlace(SCRATCH_TMP, H);
        for (let i = 0; i < H; i++) {
            SCRATCH_H2[i] = SCRATCH_H2[i]! + SCRATCH_TMP[i]!;
        }

        // Output head + direct input->logit linear skip: z = W4 * h2 + Wskip * obs + b4
        const wOut = w4!;
        const bOut = b4!;
        const wSk = wSkip!;
        for (let i = 0; i < DOGFIGHT_ACT_DIM; i++) {
            let s0 = bOut[i]!;
            let s1 = 0;
            let s2 = 0;
            let s3 = 0;
            const offH = i * H;
            for (let j = 0; j < H; j += 4) {
                s0 += wOut[offH + j]! * SCRATCH_H2[j]!;
                s1 += wOut[offH + j + 1]! * SCRATCH_H2[j + 1]!;
                s2 += wOut[offH + j + 2]! * SCRATCH_H2[j + 2]!;
                s3 += wOut[offH + j + 3]! * SCRATCH_H2[j + 3]!;
            }
            const offX = i * D;
            for (let j = 0; j < D; j += 4) {
                s0 += wSk[offX + j]! * obs[j]!;
                s1 += wSk[offX + j + 1]! * obs[j + 1]!;
                s2 += wSk[offX + j + 2]! * obs[j + 2]!;
                s3 += wSk[offX + j + 3]! * obs[j + 3]!;
            }
            const sum = s0 + s1 + s2 + s3;
            outActions[i] = i === 0 ? Math.tanh(sum) : fastSigmoid(sum);
        }
        return true;
    }

    // Legacy v2 2-layer tanh MLP (54 -> 80 -> 48 -> 6)
    const { w1, b1, w2, b2, w3, b3 } = weights;
    for (let i = 0; i < DOGFIGHT_V2_H1; i++) {
        let s0 = b1[i]!;
        let s1 = 0;
        let s2 = 0;
        let s3 = 0;
        const off = i * DOGFIGHT_V2_OBS_DIM;
        let j = 0;
        for (; j <= DOGFIGHT_V2_OBS_DIM - 4; j += 4) {
            s0 += w1[off + j]! * obs[j]!;
            s1 += w1[off + j + 1]! * obs[j + 1]!;
            s2 += w1[off + j + 2]! * obs[j + 2]!;
            s3 += w1[off + j + 3]! * obs[j + 3]!;
        }
        let sum = s0 + s1 + s2 + s3;
        for (; j < DOGFIGHT_V2_OBS_DIM; j++) {
            sum += w1[off + j]! * obs[j]!;
        }
        SCRATCH_H1[i] = Math.tanh(sum);
    }

    for (let i = 0; i < DOGFIGHT_V2_H2; i++) {
        let s0 = b2[i]!;
        let s1 = 0;
        let s2 = 0;
        let s3 = 0;
        const off = i * DOGFIGHT_V2_H1;
        for (let j = 0; j < DOGFIGHT_V2_H1; j += 4) {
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
        const off = i * DOGFIGHT_V2_H2;
        for (let j = 0; j < DOGFIGHT_V2_H2; j += 4) {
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
    /** Optional v3 temporal derivatives (computed zero-GC from previous tick in cache). */
    ax?: number;
    ay?: number;
    turnRateRadPerSec?: number;
    estWeaponRange?: number;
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
                    primSpeed = 1_200;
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
 * Updates per-entity temporal target derivatives (ego-free world ax, ay, turnRate)
 * cleanly in-place with zero heap allocations.
 */
export function updateDogfightTemporalCache(
    cache: CachedDogfightActionState,
    targetUuid: string,
    tgtVx: number,
    tgtVy: number,
    tgtRot: number,
    nowMs: number,
    outSnap: DogfightThreatSnapshot,
): void {
    const dtSec = (nowMs - cache.prevTgtTimeMs) * 0.001;
    if (cache.prevTgtUuid === targetUuid && dtSec >= 0.025 && dtSec <= 0.35) {
        const invDt = 1 / dtSec;
        const rawAx = clamp((tgtVx - cache.prevTgtVx) * invDt, -400, 400);
        const rawAy = clamp((tgtVy - cache.prevTgtVy) * invDt, -400, 400);
        let dAng = tgtRot - cache.prevTgtRot;
        while (dAng > Math.PI) dAng -= Math.PI * 2;
        while (dAng < -Math.PI) dAng += Math.PI * 2;
        const rawTurn = clamp(dAng * invDt, -5, 5);
        // Smooth EMA (alpha = 0.5) filters 20 Hz quantization jitter
        cache.emaTgtAx = cache.emaTgtAx * 0.5 + rawAx * 0.5;
        cache.emaTgtAy = cache.emaTgtAy * 0.5 + rawAy * 0.5;
        cache.emaTgtTurn = cache.emaTgtTurn * 0.5 + rawTurn * 0.5;
    } else {
        cache.emaTgtAx = 0;
        cache.emaTgtAy = 0;
        cache.emaTgtTurn = 0;
        if (cache.prevTgtUuid !== targetUuid || dtSec > 0.65) {
            cache.gruHidden.fill(0);
        }
    }
    cache.prevTgtUuid = targetUuid;
    cache.prevTgtVx = tgtVx;
    cache.prevTgtVy = tgtVy;
    cache.prevTgtRot = tgtRot;
    cache.prevTgtTimeMs = nowMs;

    outSnap.ax = cache.emaTgtAx;
    outSnap.ay = cache.emaTgtAy;
    outSnap.turnRateRadPerSec = cache.emaTgtTurn;
}

/**
 * Builds the 68-float ego-centric + temporal observation vector in the ship's nose frame.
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
    const dirX = dist > 1e-4 ? clamp(relX * invDist, -1, 1) : 0;
    const dirY = dist > 1e-4 ? clamp(relY * invDist, -1, 1) : 1;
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

    outObs[16] = dirX;
    outObs[17] = dirY;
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

    // 5. Top 3 closest incoming hostile projectiles (34..48) + exact signed lateral miss & TTI (60..65)
    const writeProj = (slot: number, px: number, py: number, pvx: number, pvy: number, urg: number) => {
        const base = 34 + slot * 5;
        const pdx = wrappedDelta(input.selfX, px);
        const pdy = wrappedDelta(input.selfY, py);
        const pdvx = pvx - input.selfVx;
        const pdvy = pvy - input.selfVy;
        const ex = pdx * cosT + pdy * sinT;
        const ey = pdx * sinT - pdy * cosT;
        const evx = pdvx * cosT + pdvy * sinT;
        const evy = pdvx * sinT - pdvy * cosT;
        outObs[base] = clamp(ex / 500, -1, 1);
        outObs[base + 1] = clamp(ey / 500, -1, 1);
        outObs[base + 2] = clamp(evx / 800, -1, 1);
        outObs[base + 3] = clamp(evy / 800, -1, 1);
        outObs[base + 4] = clamp(urg, 0, 1);

        if (outObs.length >= DOGFIGHT_OBS_DIM) {
            const vSq = evx * evx + evy * evy;
            const tca = vSq > 1e-3 ? clamp(-(ex * evx + ey * evy) / vSq, 0, 1.5) : 1.5;
            const missX = ex + evx * tca;
            const mBase = 60 + slot * 2;
            outObs[mBase] = clamp(missX / 120, -1, 1);
            outObs[mBase + 1] = clamp(1 - tca / 1.5, 0, 1);
        }
    };

    if (input.projCount >= 1) {
        writeProj(0, input.projX0, input.projY0, input.projVx0, input.projVy0, input.projUrg0);
    } else {
        outObs[34] = 0; outObs[35] = 0; outObs[36] = 0; outObs[37] = 0; outObs[38] = 0;
        if (outObs.length >= DOGFIGHT_OBS_DIM) { outObs[60] = 0; outObs[61] = 0; }
    }
    if (input.projCount >= 2) {
        writeProj(1, input.projX1, input.projY1, input.projVx1, input.projVy1, input.projUrg1);
    } else {
        outObs[39] = 0; outObs[40] = 0; outObs[41] = 0; outObs[42] = 0; outObs[43] = 0;
        if (outObs.length >= DOGFIGHT_OBS_DIM) { outObs[62] = 0; outObs[63] = 0; }
    }
    if (input.projCount >= 3) {
        writeProj(2, input.projX2, input.projY2, input.projVx2, input.projVy2, input.projUrg2);
    } else {
        outObs[44] = 0; outObs[45] = 0; outObs[46] = 0; outObs[47] = 0; outObs[48] = 0;
        if (outObs.length >= DOGFIGHT_OBS_DIM) { outObs[64] = 0; outObs[65] = 0; }
    }

    // 6. Mega-System environmental hazards (49..53)
    const distFromOrigin = Math.hypot(input.selfX, input.selfY);
    let starDirX = 0;
    let starDirY = 1;
    let toStarX = 0;
    let toStarY = -1;
    if (distFromOrigin > 1e-4) {
        toStarX = -input.selfX / distFromOrigin;
        toStarY = -input.selfY / distFromOrigin;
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

    // 7. v3 Temporal kinematics, opponent firing threat & radial hazard velocity (54..59, 66..67)
    if (outObs.length >= DOGFIGHT_OBS_DIM) {
        const axW = tgt.ax ?? 0;
        const ayW = tgt.ay ?? 0;
        outObs[54] = clamp((axW * cosT + ayW * sinT) / 250, -1, 1);
        outObs[55] = clamp((axW * sinT - ayW * cosT) / 250, -1, 1);
        outObs[56] = clamp((tgt.turnRateRadPerSec ?? 0) / 4.2, -1, 1);

        let oppAimMe = 0;
        if (dist > 1e-4) {
            const toSelfUx = -dx * invDist;
            const toSelfUy = -dy * invDist;
            const oppFwdX = Math.sin(tgt.rotationRad);
            const oppFwdY = -Math.cos(tgt.rotationRad);
            oppAimMe = clamp(oppFwdX * toSelfUx + oppFwdY * toSelfUy, -1, 1);
        }
        const oppEstR = Math.max(450, tgt.estWeaponRange ?? 700);
        outObs[57] = oppAimMe;
        outObs[58] = clamp(1 - dist / oppEstR, 0, 1);
        outObs[59] = clamp(-(relVx * dirX + relVy * dirY) / 400, -1, 1);

        const velTowardStar = clamp((input.selfVx * toStarX + input.selfVy * toStarY) * invMaxV, -1, 1);
        outObs[66] = velTowardStar;
        outObs[67] = clamp(-velTowardStar * perimDanger, -1, 1);
    }

    return outObs;
}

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
    prevTgtUuid: string;
    prevTgtVx: number;
    prevTgtVy: number;
    prevTgtRot: number;
    prevTgtTimeMs: number;
    emaTgtAx: number;
    emaTgtAy: number;
    emaTgtTurn: number;
    gruHidden: Float32Array;
}

const dogfightCacheByEntity = new WeakMap<object, CachedDogfightActionState>();

export function getOrCreateDogfightCache(entity: object): CachedDogfightActionState {
    let entry = dogfightCacheByEntity.get(entity);
    if (!entry) {
        entry = {
            lastEvalMs: -Infinity,
            actions: new Float32Array(DOGFIGHT_ACT_DIM),
            disengageSignal: 0,
            prevTgtUuid: '',
            prevTgtVx: 0,
            prevTgtVy: 0,
            prevTgtRot: 0,
            prevTgtTimeMs: -Infinity,
            emaTgtAx: 0,
            emaTgtAy: 0,
            emaTgtTurn: 0,
            gruHidden: new Float32Array(DOGFIGHT_GRU_H),
        };
        dogfightCacheByEntity.set(entity, entry);
    }
    return entry;
}

export function headingAngleFromTurnDelta(currentAngle: number, turnDelta: number): Angle {
    return new Angle(currentAngle + turnDelta);
}
