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
import { W1A1SimdArena, W1A1SimdLayerHandle } from './bitnet_simd_wasm';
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

// v5 DeepSets + Active-Memory GRU constants (169-float flat observation packet)
export const V5_CORE_DIM = 41;
export const V5_MAX_PROJS = 12;
export const V5_PROJ_DIM = 7;
export const V5_PROJ_H = 20;
export const V5_PROJ_OUT = 12;
export const V5_MAX_THREATS = 6;
export const V5_THR_DIM = 7;
export const V5_THR_H = 16;
export const V5_THR_OUT = 12;
export const V5_TRUNK_IN = V5_CORE_DIM + 2 * V5_PROJ_OUT + 2 * V5_THR_OUT; // 89
export const V5_PROJ_COUNT_OFF = V5_CORE_DIM; // 41
export const V5_PROJ_DATA_OFF = V5_PROJ_COUNT_OFF + 1; // 42
export const V5_THR_COUNT_OFF = V5_PROJ_DATA_OFF + V5_MAX_PROJS * V5_PROJ_DIM; // 126
export const V5_THR_DATA_OFF = V5_THR_COUNT_OFF + 1; // 127
export const V5_OBS_DIM = V5_THR_DATA_OFF + V5_MAX_THREATS * V5_THR_DIM; // 169

// v7 Dual-Head Attention-DeepSets + 28-unit GRU (1.75x memory, ~27.3 KB < 30 KB!)
export const V7_PROJ_H = 16;
export const V7_PROJ_OUT = 12;
export const V7_PROJ_HEADS = 2;
export const V7_THR_H = 14;
export const V7_THR_OUT = 12;
export const V7_RES_H = 56;
export const V7_GRU_H = 28;
export const V7_TRUNK_IN = V5_CORE_DIM + (1 + V7_PROJ_HEADS) * V7_PROJ_OUT + 2 * V7_THR_OUT; // 101

// Legacy alias exports kept for tests & tools
export const DOGFIGHT_HIDDEN1 = DOGFIGHT_V2_H1;
export const DOGFIGHT_HIDDEN2 = DOGFIGHT_V2_H2;

export type DogfightArch =
    | 'mlp_tanh'
    | 'res_silu_rmsnorm'
    | 'res_gru_silu'
    | 'deepsets_gru_v5'
    | 'attn_gru_v6'
    | 'dual_attn_gru28_v7'
    | 'bitnet_w1a1_v1'
    | 'bitnet_w158_v1';

export interface DogfightMlpWeightsJson {
    version: number;
    trained: boolean;
    arch?: DogfightArch;
    obsDim: number;
    coreDim?: number;
    maxProjs?: number;
    projDim?: number;
    projH?: number;
    projOut?: number;
    maxThreats?: number;
    thrDim?: number;
    thrH?: number;
    thrOut?: number;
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
    scaleP1?: number;
    scaleP2?: number;
    scaleT1?: number;
    scaleT2?: number;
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
    p1?: number[] | string;
    pb1?: number[];
    p2?: number[] | string;
    pb2?: number[];
    pa?: number[];
    pab?: number | number[];
    t1?: number[] | string;
    tb1?: number[];
    t2?: number[] | string;
    tb2?: number[];
    ta?: number[];
    tab?: number;
    w1Bin?: string;
    w1Alpha?: number[];
    w2Bin?: string;
    w2Alpha?: number[];
    wGBin?: string;
    wGAlpha?: number[];
    wGiBin?: string;
    wGiAlpha?: number[];
    w2bBin?: string;
    w2bAlpha?: number[];
    b2b?: number[];
    wGOut?: string | number[];
    scaleWGOut?: number;
    centeredNorm?: boolean;
    w1Tern?: string;
    w2Tern?: string;
    wGTern?: string;
    meta?: Record<string, unknown>;
}

export interface TernarySparseMatrix {
    readonly rows: number;
    readonly posOff: Int32Array;
    readonly posIdx: Int16Array;
    readonly negOff: Int32Array;
    readonly negIdx: Int16Array;
}

export interface DogfightMlpRuntime {
    readonly version: number;
    readonly arch: DogfightArch;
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
    readonly p1?: Float32Array;
    readonly pb1?: Float32Array;
    readonly p2?: Float32Array;
    readonly pb2?: Float32Array;
    readonly pa?: Float32Array;
    readonly pab?: number;
    readonly pabVec?: Float32Array;
    readonly t1?: Float32Array;
    readonly tb1?: Float32Array;
    readonly t2?: Float32Array;
    readonly tb2?: Float32Array;
    readonly ta?: Float32Array;
    readonly tab?: number;
    readonly w1Bin?: Int32Array;
    readonly w1Alpha?: Float32Array;
    readonly w2Bin?: Int32Array;
    readonly w2Alpha?: Float32Array;
    readonly wGBin?: Int32Array;
    readonly wGAlpha?: Float32Array;
    readonly wGiBin?: Int32Array;
    readonly wGiAlpha?: Float32Array;
    readonly w2bBin?: Int32Array;
    readonly w2bAlpha?: Float32Array;
    readonly b2b?: Float32Array;
    readonly wGOut?: Float32Array;
    readonly centeredNorm?: boolean;
    readonly simdArena?: W1A1SimdArena;
    readonly simdW1?: W1A1SimdLayerHandle;
    readonly simdW2?: W1A1SimdLayerHandle;
    readonly simdWG?: W1A1SimdLayerHandle;
    readonly simdWGi?: W1A1SimdLayerHandle;
    readonly simdW2b?: W1A1SimdLayerHandle;
    readonly w1Tern?: TernarySparseMatrix;
    readonly w2Tern?: TernarySparseMatrix;
    readonly wGTern?: TernarySparseMatrix;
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

function decodeBase64Int32LE(b64: string): Int32Array {
    let pad = 0;
    if (b64.endsWith('==')) pad = 2;
    else if (b64.endsWith('=')) pad = 1;
    const nBytes = ((b64.length * 3) >>> 2) - pad;
    const bytes = new Uint8Array(nBytes);
    let o = 0;
    for (let i = 0; i < b64.length; i += 4) {
        const c0 = B64_LUT[b64.charCodeAt(i)]!;
        const c1 = B64_LUT[b64.charCodeAt(i + 1)]!;
        const c2 = i + 2 < b64.length && b64.charCodeAt(i + 2) !== 61 ? B64_LUT[b64.charCodeAt(i + 2)]! : 0;
        const c3 = i + 3 < b64.length && b64.charCodeAt(i + 3) !== 61 ? B64_LUT[b64.charCodeAt(i + 3)]! : 0;
        const triple = (c0 << 18) | (c1 << 12) | (c2 << 6) | c3;
        if (o < nBytes) bytes[o++] = (triple >>> 16) & 0xff;
        if (o < nBytes) bytes[o++] = (triple >>> 8) & 0xff;
        if (o < nBytes) bytes[o++] = triple & 0xff;
    }
    return new Int32Array(bytes.buffer, 0, nBytes >>> 2);
}

function decodeBase64TernarySparse(b64: string, rows: number, cols: number): TernarySparseMatrix {
    let pad = 0;
    if (b64.endsWith('==')) pad = 2;
    else if (b64.endsWith('=')) pad = 1;
    const nBytes = ((b64.length * 3) >>> 2) - pad;
    const bytes = new Uint8Array(nBytes);
    let o = 0;
    for (let i = 0; i < b64.length; i += 4) {
        const c0 = B64_LUT[b64.charCodeAt(i)]!;
        const c1 = B64_LUT[b64.charCodeAt(i + 1)]!;
        const c2 = i + 2 < b64.length && b64.charCodeAt(i + 2) !== 61 ? B64_LUT[b64.charCodeAt(i + 2)]! : 0;
        const c3 = i + 3 < b64.length && b64.charCodeAt(i + 3) !== 61 ? B64_LUT[b64.charCodeAt(i + 3)]! : 0;
        const triple = (c0 << 18) | (c1 << 12) | (c2 << 6) | c3;
        if (o < nBytes) bytes[o++] = (triple >>> 16) & 0xff;
        if (o < nBytes) bytes[o++] = (triple >>> 8) & 0xff;
        if (o < nBytes) bytes[o++] = triple & 0xff;
    }
    const total = rows * cols;
    let posTotal = 0;
    let negTotal = 0;
    for (let k = 0; k < total; k++) {
        const code = (bytes[k >>> 2]! >>> ((k & 3) << 1)) & 3;
        if (code === 1) posTotal++;
        else if (code === 2) negTotal++;
    }
    const posOff = new Int32Array(rows + 1);
    const negOff = new Int32Array(rows + 1);
    const posIdx = new Int16Array(posTotal);
    const negIdx = new Int16Array(negTotal);
    let pCur = 0;
    let nCur = 0;
    let idx = 0;
    for (let r = 0; r < rows; r++) {
        posOff[r] = pCur;
        negOff[r] = nCur;
        for (let c = 0; c < cols; c++, idx++) {
            const code = (bytes[idx >>> 2]! >>> ((idx & 3) << 1)) & 3;
            if (code === 1) posIdx[pCur++] = c;
            else if (code === 2) negIdx[nCur++] = c;
        }
    }
    posOff[rows] = pCur;
    negOff[rows] = nCur;
    return { rows, posOff, posIdx, negOff, negIdx };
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
    // Pure-BitNet W1A1 Binary XNOR+Popcount (`bitnet_w1a1_v1`: 2x-wide trunk, 4.73x faster JS matvec!)
    if (
        json.arch === 'bitnet_w1a1_v1'
        && json.obsDim === V5_OBS_DIM
        && (json.gruDim ?? V7_GRU_H) === V7_GRU_H
        && json.p1 && weightLen(json.p1) === V7_PROJ_H * V5_PROJ_DIM
        && json.pb1 && json.pb1.length === V7_PROJ_H
        && json.p2 && weightLen(json.p2) === V7_PROJ_OUT * V7_PROJ_H
        && json.pb2 && json.pb2.length === V7_PROJ_OUT
        && json.pa && json.pa.length === V7_PROJ_HEADS * V7_PROJ_OUT
        && Array.isArray(json.pab) && json.pab.length === V7_PROJ_HEADS
        && json.t1 && weightLen(json.t1) === V7_THR_H * V5_THR_DIM
        && json.tb1 && json.tb1.length === V7_THR_H
        && json.t2 && weightLen(json.t2) === V7_THR_OUT * V7_THR_H
        && json.tb2 && json.tb2.length === V7_THR_OUT
        && json.ta && json.ta.length === V7_THR_OUT
        && json.w1Bin && json.w1Alpha && json.w1Alpha.length === json.hidden1
        && json.b1.length === json.hidden1
        && json.w2Bin && json.w2Alpha && json.w2Alpha.length === json.hidden1
        && json.b2.length === json.hidden1
        && json.wGBin && json.wGAlpha && json.wGAlpha.length === json.hidden1
        && (
            (json.wGi && weightLen(json.wGi) === (3 * V7_GRU_H) * json.hidden1)
            || (json.wGiBin && json.wGiAlpha && json.wGiAlpha.length === 3 * V7_GRU_H)
        )
        && json.bGi && json.bGi.length === 3 * V7_GRU_H
        && json.wGh && weightLen(json.wGh) === (3 * V7_GRU_H) * V7_GRU_H
        && json.bGh && json.bGh.length === 3 * V7_GRU_H
        && weightLen(json.w3) === DOGFIGHT_ACT_DIM * json.hidden1
        && json.b3.length === DOGFIGHT_ACT_DIM
        && json.wSkip && weightLen(json.wSkip) === DOGFIGHT_ACT_DIM * V5_CORE_DIM
    ) {
        const H = json.hidden1;
        const b1 = decodeWeightArray(json.b1);
        const b2 = decodeWeightArray(json.b2);
        const bGi = decodeWeightArray(json.bGi);
        const w1Bin = decodeBase64Int32LE(json.w1Bin);
        const w1Alpha = decodeWeightArray(json.w1Alpha);
        const w2Bin = decodeBase64Int32LE(json.w2Bin);
        const w2Alpha = decodeWeightArray(json.w2Alpha);
        const wGBin = decodeBase64Int32LE(json.wGBin);
        const wGAlpha = decodeWeightArray(json.wGAlpha);
        const wGiBin = json.wGiBin ? decodeBase64Int32LE(json.wGiBin) : undefined;
        const wGiAlpha = json.wGiAlpha ? decodeWeightArray(json.wGiAlpha) : undefined;
        const w2bBin = json.w2bBin ? decodeBase64Int32LE(json.w2bBin) : undefined;
        const w2bAlpha = json.w2bAlpha ? decodeWeightArray(json.w2bAlpha) : undefined;
        const b2b = json.b2b ? decodeWeightArray(json.b2b) : undefined;
        const wGOut = json.wGOut ? decodeWeightArray(json.wGOut, json.scaleWGOut) : undefined;
        const centeredNorm = Boolean(json.centeredNorm);

        const simdArena = H <= 512 ? W1A1SimdArena.create(Math.max(192 * 1024, H * H * 2)) : undefined;
        const simdW1 = simdArena?.registerLayer(w1Bin, H, V7_TRUNK_IN, w1Alpha, b1);
        const simdW2 = simdArena?.registerLayer(w2Bin, H, H, w2Alpha, b2);
        const simdWG = simdArena?.registerLayer(wGBin, H, V7_GRU_H, wGAlpha);
        const simdWGi = (simdArena && wGiBin && wGiAlpha)
            ? simdArena.registerLayer(wGiBin, 3 * V7_GRU_H, H, wGiAlpha, bGi)
            : undefined;
        const simdW2b = (simdArena && w2bBin && w2bAlpha && b2b)
            ? simdArena.registerLayer(w2bBin, H, H, w2bAlpha, b2b)
            : undefined;

        return {
            version: json.version || 11,
            arch: 'bitnet_w1a1_v1',
            trained: true,
            obsDim: V5_OBS_DIM,
            h1: H,
            h2: H,
            gruDim: V7_GRU_H,
            actDim: DOGFIGHT_ACT_DIM,
            p1: decodeWeightArray(json.p1, json.scaleP1),
            pb1: decodeWeightArray(json.pb1),
            p2: decodeWeightArray(json.p2, json.scaleP2),
            pb2: decodeWeightArray(json.pb2),
            pa: decodeWeightArray(json.pa),
            pabVec: decodeWeightArray(json.pab),
            t1: decodeWeightArray(json.t1, json.scaleT1),
            tb1: decodeWeightArray(json.tb1),
            t2: decodeWeightArray(json.t2, json.scaleT2),
            tb2: decodeWeightArray(json.tb2),
            ta: decodeWeightArray(json.ta),
            tab: json.tab ?? 0,
            w1: new Float32Array(0),
            b1,
            w2: new Float32Array(0),
            b2,
            w3: decodeWeightArray(json.w3, json.scaleW3),
            b3: decodeWeightArray(json.b3),
            wSkip: decodeWeightArray(json.wSkip, json.scaleWskip),
            wGi: json.wGi ? decodeWeightArray(json.wGi, json.scaleWgi) : new Float32Array(0),
            bGi,
            wGh: decodeWeightArray(json.wGh, json.scaleWgh),
            bGh: decodeWeightArray(json.bGh),
            w1Bin,
            w1Alpha,
            w2Bin,
            w2Alpha,
            wGBin,
            wGAlpha,
            wGiBin,
            wGiAlpha,
            w2bBin,
            w2bAlpha,
            b2b,
            wGOut,
            centeredNorm,
            simdArena,
            simdW1,
            simdW2,
            simdWG,
            simdWGi,
            simdW2b,
        };
    }

    // Pure-BitNet 1.58-bit Ternary SparseAddSub (`bitnet_w158_v1`: {-1, 0, +1}, zero multiplies!)
    if (
        json.arch === 'bitnet_w158_v1'
        && json.obsDim === V5_OBS_DIM
        && (json.gruDim ?? V7_GRU_H) === V7_GRU_H
        && json.p1 && weightLen(json.p1) === V7_PROJ_H * V5_PROJ_DIM
        && json.pb1 && json.pb1.length === V7_PROJ_H
        && json.p2 && weightLen(json.p2) === V7_PROJ_OUT * V7_PROJ_H
        && json.pb2 && json.pb2.length === V7_PROJ_OUT
        && json.pa && json.pa.length === V7_PROJ_HEADS * V7_PROJ_OUT
        && Array.isArray(json.pab) && json.pab.length === V7_PROJ_HEADS
        && json.t1 && weightLen(json.t1) === V7_THR_H * V5_THR_DIM
        && json.tb1 && json.tb1.length === V7_THR_H
        && json.t2 && weightLen(json.t2) === V7_THR_OUT * V7_THR_H
        && json.tb2 && json.tb2.length === V7_THR_OUT
        && json.ta && json.ta.length === V7_THR_OUT
        && json.w1Tern && json.w1Alpha && json.w1Alpha.length === json.hidden1
        && json.b1.length === json.hidden1
        && json.w2Tern && json.w2Alpha && json.w2Alpha.length === json.hidden1
        && json.b2.length === json.hidden1
        && json.wGTern && json.wGAlpha && json.wGAlpha.length === json.hidden1
        && json.wGi && weightLen(json.wGi) === (3 * V7_GRU_H) * json.hidden1
        && json.bGi && json.bGi.length === 3 * V7_GRU_H
        && json.wGh && weightLen(json.wGh) === (3 * V7_GRU_H) * V7_GRU_H
        && json.bGh && json.bGh.length === 3 * V7_GRU_H
        && weightLen(json.w3) === DOGFIGHT_ACT_DIM * json.hidden1
        && json.b3.length === DOGFIGHT_ACT_DIM
        && json.wSkip && weightLen(json.wSkip) === DOGFIGHT_ACT_DIM * V5_CORE_DIM
    ) {
        const H = json.hidden1;
        return {
            version: json.version || 13,
            arch: 'bitnet_w158_v1',
            trained: true,
            obsDim: V5_OBS_DIM,
            h1: H,
            h2: H,
            gruDim: V7_GRU_H,
            actDim: DOGFIGHT_ACT_DIM,
            p1: decodeWeightArray(json.p1, json.scaleP1),
            pb1: decodeWeightArray(json.pb1),
            p2: decodeWeightArray(json.p2, json.scaleP2),
            pb2: decodeWeightArray(json.pb2),
            pa: decodeWeightArray(json.pa),
            pabVec: decodeWeightArray(json.pab),
            t1: decodeWeightArray(json.t1, json.scaleT1),
            tb1: decodeWeightArray(json.tb1),
            t2: decodeWeightArray(json.t2, json.scaleT2),
            tb2: decodeWeightArray(json.tb2),
            ta: decodeWeightArray(json.ta),
            tab: json.tab ?? 0,
            w1: new Float32Array(0),
            b1: decodeWeightArray(json.b1),
            w2: new Float32Array(0),
            b2: decodeWeightArray(json.b2),
            w3: decodeWeightArray(json.w3, json.scaleW3),
            b3: decodeWeightArray(json.b3),
            wSkip: decodeWeightArray(json.wSkip, json.scaleWskip),
            wGi: decodeWeightArray(json.wGi, json.scaleWgi),
            bGi: decodeWeightArray(json.bGi),
            wGh: decodeWeightArray(json.wGh, json.scaleWgh),
            bGh: decodeWeightArray(json.bGh),
            w1Tern: decodeBase64TernarySparse(json.w1Tern, H, V7_TRUNK_IN),
            w1Alpha: decodeWeightArray(json.w1Alpha),
            w2Tern: decodeBase64TernarySparse(json.w2Tern, H, H),
            w2Alpha: decodeWeightArray(json.w2Alpha),
            wGTern: decodeBase64TernarySparse(json.wGTern, H, V7_GRU_H),
            wGAlpha: decodeWeightArray(json.wGAlpha),
        };
    }

    // v7 Dual-Head Attention-DeepSets + 28-unit Recurrent GRU + 1xRes + LinearSkip (~27.3 KB!)
    if (
        json.arch === 'dual_attn_gru28_v7'
        && json.obsDim === V5_OBS_DIM
        && json.hidden1 === V7_RES_H
        && (json.gruDim ?? V7_GRU_H) === V7_GRU_H
        && json.p1 && weightLen(json.p1) === V7_PROJ_H * V5_PROJ_DIM
        && json.pb1 && json.pb1.length === V7_PROJ_H
        && json.p2 && weightLen(json.p2) === V7_PROJ_OUT * V7_PROJ_H
        && json.pb2 && json.pb2.length === V7_PROJ_OUT
        && json.pa && json.pa.length === V7_PROJ_HEADS * V7_PROJ_OUT
        && Array.isArray(json.pab) && json.pab.length === V7_PROJ_HEADS
        && json.t1 && weightLen(json.t1) === V7_THR_H * V5_THR_DIM
        && json.tb1 && json.tb1.length === V7_THR_H
        && json.t2 && weightLen(json.t2) === V7_THR_OUT * V7_THR_H
        && json.tb2 && json.tb2.length === V7_THR_OUT
        && json.ta && json.ta.length === V7_THR_OUT
        && weightLen(json.w1) === V7_RES_H * V7_TRUNK_IN
        && json.b1.length === V7_RES_H
        && weightLen(json.w2) === V7_RES_H * V7_RES_H
        && json.b2.length === V7_RES_H
        && weightLen(json.w3) === DOGFIGHT_ACT_DIM * V7_RES_H
        && json.b3.length === DOGFIGHT_ACT_DIM
        && json.wSkip && weightLen(json.wSkip) === DOGFIGHT_ACT_DIM * V5_CORE_DIM
        && json.wGi && weightLen(json.wGi) === (3 * V7_GRU_H) * V7_RES_H
        && json.bGi && json.bGi.length === 3 * V7_GRU_H
        && json.wGh && weightLen(json.wGh) === (3 * V7_GRU_H) * V7_GRU_H
        && json.bGh && json.bGh.length === 3 * V7_GRU_H
        && json.wG && weightLen(json.wG) === V7_RES_H * V7_GRU_H
    ) {
        return {
            version: json.version || 7,
            arch: 'dual_attn_gru28_v7',
            trained: true,
            obsDim: V5_OBS_DIM,
            h1: V7_RES_H,
            h2: V7_RES_H,
            gruDim: V7_GRU_H,
            actDim: DOGFIGHT_ACT_DIM,
            p1: decodeWeightArray(json.p1, json.scaleP1),
            pb1: decodeWeightArray(json.pb1),
            p2: decodeWeightArray(json.p2, json.scaleP2),
            pb2: decodeWeightArray(json.pb2),
            pa: decodeWeightArray(json.pa),
            pabVec: decodeWeightArray(json.pab),
            t1: decodeWeightArray(json.t1, json.scaleT1),
            tb1: decodeWeightArray(json.tb1),
            t2: decodeWeightArray(json.t2, json.scaleT2),
            tb2: decodeWeightArray(json.tb2),
            ta: decodeWeightArray(json.ta),
            tab: json.tab ?? 0,
            w1: decodeWeightArray(json.w1, json.scaleW1),
            b1: decodeWeightArray(json.b1),
            w2: decodeWeightArray(json.w2, json.scaleW2),
            b2: decodeWeightArray(json.b2),
            w3: decodeWeightArray(json.w3, json.scaleW3),
            b3: decodeWeightArray(json.b3),
            wSkip: decodeWeightArray(json.wSkip, json.scaleWskip),
            wGi: decodeWeightArray(json.wGi, json.scaleWgi),
            bGi: decodeWeightArray(json.bGi),
            wGh: decodeWeightArray(json.wGh, json.scaleWgh),
            bGh: decodeWeightArray(json.bGh),
            wG: decodeWeightArray(json.wG, json.scaleWg),
        };
    }

    // v5 DeepSets / v6 Urgency-Attention DeepSets + 16-unit Recurrent GRU + LinearSkip
    if (
        (json.arch === 'deepsets_gru_v5' || json.arch === 'attn_gru_v6')
        && json.obsDim === V5_OBS_DIM
        && json.hidden1 === DOGFIGHT_RES_H
        && json.hidden2 === DOGFIGHT_RES_H
        && (json.gruDim ?? DOGFIGHT_GRU_H) === DOGFIGHT_GRU_H
        && json.p1 && weightLen(json.p1) === V5_PROJ_H * V5_PROJ_DIM
        && json.pb1 && json.pb1.length === V5_PROJ_H
        && json.p2 && weightLen(json.p2) === V5_PROJ_OUT * V5_PROJ_H
        && json.pb2 && json.pb2.length === V5_PROJ_OUT
        && json.t1 && weightLen(json.t1) === V5_THR_H * V5_THR_DIM
        && json.tb1 && json.tb1.length === V5_THR_H
        && json.t2 && weightLen(json.t2) === V5_THR_OUT * V5_THR_H
        && json.tb2 && json.tb2.length === V5_THR_OUT
        && (json.arch !== 'attn_gru_v6' || (
            json.pa && json.pa.length === V5_PROJ_OUT
            && json.ta && json.ta.length === V5_THR_OUT
        ))
        && weightLen(json.w1) === DOGFIGHT_RES_H * V5_TRUNK_IN
        && json.b1.length === DOGFIGHT_RES_H
        && weightLen(json.w2) === DOGFIGHT_RES_H * DOGFIGHT_RES_H
        && json.b2.length === DOGFIGHT_RES_H
        && weightLen(json.w3) === DOGFIGHT_RES_H * DOGFIGHT_RES_H
        && json.b3.length === DOGFIGHT_RES_H
        && json.w4 && weightLen(json.w4) === DOGFIGHT_ACT_DIM * DOGFIGHT_RES_H
        && json.b4 && json.b4.length === DOGFIGHT_ACT_DIM
        && json.wSkip && weightLen(json.wSkip) === DOGFIGHT_ACT_DIM * V5_CORE_DIM
        && json.wGi && weightLen(json.wGi) === (3 * DOGFIGHT_GRU_H) * DOGFIGHT_RES_H
        && json.bGi && json.bGi.length === 3 * DOGFIGHT_GRU_H
        && json.wGh && weightLen(json.wGh) === (3 * DOGFIGHT_GRU_H) * DOGFIGHT_GRU_H
        && json.bGh && json.bGh.length === 3 * DOGFIGHT_GRU_H
        && json.wG && weightLen(json.wG) === DOGFIGHT_RES_H * DOGFIGHT_GRU_H
    ) {
        const isV6 = json.arch === 'attn_gru_v6';
        return {
            version: json.version || (isV6 ? 6 : 5),
            arch: json.arch,
            trained: true,
            obsDim: V5_OBS_DIM,
            h1: DOGFIGHT_RES_H,
            h2: DOGFIGHT_RES_H,
            gruDim: DOGFIGHT_GRU_H,
            actDim: DOGFIGHT_ACT_DIM,
            p1: decodeWeightArray(json.p1, json.scaleP1),
            pb1: decodeWeightArray(json.pb1),
            p2: decodeWeightArray(json.p2, json.scaleP2),
            pb2: decodeWeightArray(json.pb2),
            pa: isV6 && json.pa ? decodeWeightArray(json.pa) : undefined,
            pab: isV6 && typeof json.pab === 'number' ? json.pab : undefined,
            t1: decodeWeightArray(json.t1, json.scaleT1),
            tb1: decodeWeightArray(json.tb1),
            t2: decodeWeightArray(json.t2, json.scaleT2),
            tb2: decodeWeightArray(json.tb2),
            ta: isV6 && json.ta ? decodeWeightArray(json.ta) : undefined,
            tab: isV6 ? (json.tab ?? 0) : undefined,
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
const SCRATCH_GRU_I = new Float32Array(3 * V7_GRU_H);
const SCRATCH_GRU_H = new Float32Array(3 * V7_GRU_H);
const SCRATCH_GRU_ZERO = new Float32Array(V7_GRU_H);
const SCRATCH_V5_PROJ_H = new Float32Array(Math.max(V5_PROJ_H, V7_PROJ_H));
const SCRATCH_V5_PROJ_OUT = new Float32Array(V5_PROJ_OUT);
const SCRATCH_V6_PROJ_EMB = new Float32Array(V5_MAX_PROJS * V5_PROJ_OUT);
const SCRATCH_V6_PROJ_LOGIT = new Float32Array(V5_MAX_PROJS);
const SCRATCH_V7_PROJ_LOGIT1 = new Float32Array(V5_MAX_PROJS);
const SCRATCH_V5_THR_H = new Float32Array(Math.max(V5_THR_H, V7_THR_H));
const SCRATCH_V5_THR_OUT = new Float32Array(V5_THR_OUT);
const SCRATCH_V6_THR_EMB = new Float32Array(V5_MAX_THREATS * V5_THR_OUT);
const SCRATCH_V6_THR_LOGIT = new Float32Array(V5_MAX_THREATS);
const SCRATCH_V5_TRUNK_IN = new Float32Array(V7_TRUNK_IN);
export const SCRATCH_DOGFIGHT_OBS = new Float32Array(DOGFIGHT_OBS_DIM);
export const SCRATCH_DOGFIGHT_V5_OBS = new Float32Array(V5_OBS_DIM);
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

function centeredRmsNormSiLUInPlace(buf: Float32Array, len: number): void {
    let mean = 0;
    for (let i = 0; i < len; i++) mean += buf[i]!;
    mean /= len;
    let sq = 0;
    for (let i = 0; i < len; i++) {
        const d = buf[i]! - mean;
        buf[i] = d;
        sq += d * d;
    }
    const invRms = 1 / Math.sqrt(sq / len + 1e-5);
    for (let i = 0; i < len; i++) {
        buf[i] = fastSiLU(buf[i]! * invRms);
    }
}

/**
 * Zero-allocation pure-JS `Float32Array` forward pass for Brain 1 v5 (`deepsets_gru_v5`).
 * Flat obs packet (`V5_OBS_DIM = 169`):
 *   `[core(41), projCount(1), projs(12*7=84), thrCount(1), thrs(6*7=42)]`
 */
export function evalDogfightV5Policy(
    obs: Float32Array,
    outActions: Float32Array,
    weights: DogfightMlpRuntime,
    gruHidden?: Float32Array,
): boolean {
    const p1 = weights.p1!;
    const pb1 = weights.pb1!;
    const p2 = weights.p2!;
    const pb2 = weights.pb2!;
    const t1 = weights.t1!;
    const tb1 = weights.tb1!;
    const t2 = weights.t2!;
    const tb2 = weights.tb2!;
    const { w1, b1, w2, b2, w3, b3 } = weights;
    const w4 = weights.w4!;
    const b4 = weights.b4!;
    const wSkip = weights.wSkip!;
    const wGi = weights.wGi!;
    const bGi = weights.bGi!;
    const wGh = weights.wGh!;
    const bGh = weights.bGh!;
    const wG = weights.wG!;

    // 1. Copy core(41) into trunk input[0..40]
    for (let i = 0; i < V5_CORE_DIM; i++) {
        SCRATCH_V5_TRUNK_IN[i] = obs[i]!;
    }

    // 2. Projectile DeepSets: 7 -> 20 (SiLU) -> 12 (SiLU)
    //    v5: maxPool + sumPool/3   |   v6: maxPool + urgency-attention softmax pool
    const useAttn = weights.arch === 'attn_gru_v6';
    const pa = useAttn ? weights.pa! : undefined;
    const pab = useAttn ? (weights.pab ?? 0) : 0;
    const pMaxOff = V5_CORE_DIM;
    const pSumOff = V5_CORE_DIM + V5_PROJ_OUT;
    const pCountRaw = obs[V5_PROJ_COUNT_OFF]!;
    const pCount = pCountRaw <= 0 ? 0 : (pCountRaw >= V5_MAX_PROJS ? V5_MAX_PROJS : (pCountRaw | 0));
    if (pCount === 0) {
        for (let k = 0; k < V5_PROJ_OUT; k++) {
            SCRATCH_V5_TRUNK_IN[pMaxOff + k] = 0;
            SCRATCH_V5_TRUNK_IN[pSumOff + k] = 0;
        }
    } else {
        for (let k = 0; k < V5_PROJ_OUT; k++) {
            SCRATCH_V5_TRUNK_IN[pMaxOff + k] = -Infinity;
            SCRATCH_V5_TRUNK_IN[pSumOff + k] = 0;
        }
        let maxAL = -Infinity;
        for (let n = 0; n < pCount; n++) {
            const xOff = V5_PROJ_DATA_OFF + n * V5_PROJ_DIM;
            for (let i = 0; i < V5_PROJ_H; i++) {
                const wOff = i * V5_PROJ_DIM;
                const s = pb1[i]!
                    + p1[wOff]! * obs[xOff]!
                    + p1[wOff + 1]! * obs[xOff + 1]!
                    + p1[wOff + 2]! * obs[xOff + 2]!
                    + p1[wOff + 3]! * obs[xOff + 3]!
                    + p1[wOff + 4]! * obs[xOff + 4]!
                    + p1[wOff + 5]! * obs[xOff + 5]!
                    + p1[wOff + 6]! * obs[xOff + 6]!;
                SCRATCH_V5_PROJ_H[i] = fastSiLU(s);
            }
            const eBase = n * V5_PROJ_OUT;
            let aScore = pab;
            for (let i = 0; i < V5_PROJ_OUT; i++) {
                let s = pb2[i]!;
                const wOff = i * V5_PROJ_H;
                for (let j = 0; j < V5_PROJ_H; j += 4) {
                    s += p2[wOff + j]! * SCRATCH_V5_PROJ_H[j]!
                        + p2[wOff + j + 1]! * SCRATCH_V5_PROJ_H[j + 1]!
                        + p2[wOff + j + 2]! * SCRATCH_V5_PROJ_H[j + 2]!
                        + p2[wOff + j + 3]! * SCRATCH_V5_PROJ_H[j + 3]!;
                }
                const v = fastSiLU(s);
                SCRATCH_V5_PROJ_OUT[i] = v;
                if (v > SCRATCH_V5_TRUNK_IN[pMaxOff + i]!) {
                    SCRATCH_V5_TRUNK_IN[pMaxOff + i] = v;
                }
                if (pa) {
                    SCRATCH_V6_PROJ_EMB[eBase + i] = v;
                    aScore += pa[i]! * v;
                } else {
                    SCRATCH_V5_TRUNK_IN[pSumOff + i] = SCRATCH_V5_TRUNK_IN[pSumOff + i]! + v;
                }
            }
            if (pa) {
                SCRATCH_V6_PROJ_LOGIT[n] = aScore;
                if (aScore > maxAL) maxAL = aScore;
            }
        }
        if (pa) {
            let wSum = 0;
            for (let n = 0; n < pCount; n++) {
                const ew = Math.exp(SCRATCH_V6_PROJ_LOGIT[n]! - maxAL);
                SCRATCH_V6_PROJ_LOGIT[n] = ew;
                wSum += ew;
            }
            const invW = wSum > 1e-12 ? 1 / wSum : 1 / pCount;
            for (let n = 0; n < pCount; n++) {
                const wn = SCRATCH_V6_PROJ_LOGIT[n]! * invW;
                const eBase = n * V5_PROJ_OUT;
                for (let k = 0; k < V5_PROJ_OUT; k++) {
                    SCRATCH_V5_TRUNK_IN[pSumOff + k] = SCRATCH_V5_TRUNK_IN[pSumOff + k]! + wn * SCRATCH_V6_PROJ_EMB[eBase + k]!;
                }
            }
        } else {
            const inv3 = 1 / 3;
            for (let k = 0; k < V5_PROJ_OUT; k++) {
                SCRATCH_V5_TRUNK_IN[pSumOff + k] = SCRATCH_V5_TRUNK_IN[pSumOff + k]! * inv3;
            }
        }
    }

    // 3. Threat Ship DeepSets: 7 -> 16 (SiLU) -> 12 (SiLU)
    //    v5: maxPool + sumPool/2   |   v6: maxPool + attention softmax pool
    const ta = useAttn ? weights.ta! : undefined;
    const tab = useAttn ? (weights.tab ?? 0) : 0;
    const tMaxOff = pSumOff + V5_PROJ_OUT;
    const tSumOff = tMaxOff + V5_THR_OUT;
    const tCountRaw = obs[V5_THR_COUNT_OFF]!;
    const tCount = tCountRaw <= 0 ? 0 : (tCountRaw >= V5_MAX_THREATS ? V5_MAX_THREATS : (tCountRaw | 0));
    if (tCount === 0) {
        for (let k = 0; k < V5_THR_OUT; k++) {
            SCRATCH_V5_TRUNK_IN[tMaxOff + k] = 0;
            SCRATCH_V5_TRUNK_IN[tSumOff + k] = 0;
        }
    } else {
        for (let k = 0; k < V5_THR_OUT; k++) {
            SCRATCH_V5_TRUNK_IN[tMaxOff + k] = -Infinity;
            SCRATCH_V5_TRUNK_IN[tSumOff + k] = 0;
        }
        let maxAL = -Infinity;
        for (let n = 0; n < tCount; n++) {
            const xOff = V5_THR_DATA_OFF + n * V5_THR_DIM;
            for (let i = 0; i < V5_THR_H; i++) {
                const wOff = i * V5_THR_DIM;
                const s = tb1[i]!
                    + t1[wOff]! * obs[xOff]!
                    + t1[wOff + 1]! * obs[xOff + 1]!
                    + t1[wOff + 2]! * obs[xOff + 2]!
                    + t1[wOff + 3]! * obs[xOff + 3]!
                    + t1[wOff + 4]! * obs[xOff + 4]!
                    + t1[wOff + 5]! * obs[xOff + 5]!
                    + t1[wOff + 6]! * obs[xOff + 6]!;
                SCRATCH_V5_THR_H[i] = fastSiLU(s);
            }
            const eBase = n * V5_THR_OUT;
            let aScore = tab;
            for (let i = 0; i < V5_THR_OUT; i++) {
                let s = tb2[i]!;
                const wOff = i * V5_THR_H;
                for (let j = 0; j < V5_THR_H; j += 4) {
                    s += t2[wOff + j]! * SCRATCH_V5_THR_H[j]!
                        + t2[wOff + j + 1]! * SCRATCH_V5_THR_H[j + 1]!
                        + t2[wOff + j + 2]! * SCRATCH_V5_THR_H[j + 2]!
                        + t2[wOff + j + 3]! * SCRATCH_V5_THR_H[j + 3]!;
                }
                const v = fastSiLU(s);
                SCRATCH_V5_THR_OUT[i] = v;
                if (v > SCRATCH_V5_TRUNK_IN[tMaxOff + i]!) {
                    SCRATCH_V5_TRUNK_IN[tMaxOff + i] = v;
                }
                if (ta) {
                    SCRATCH_V6_THR_EMB[eBase + i] = v;
                    aScore += ta[i]! * v;
                } else {
                    SCRATCH_V5_TRUNK_IN[tSumOff + i] = SCRATCH_V5_TRUNK_IN[tSumOff + i]! + v;
                }
            }
            if (ta) {
                SCRATCH_V6_THR_LOGIT[n] = aScore;
                if (aScore > maxAL) maxAL = aScore;
            }
        }
        if (ta) {
            let wSum = 0;
            for (let n = 0; n < tCount; n++) {
                const ew = Math.exp(SCRATCH_V6_THR_LOGIT[n]! - maxAL);
                SCRATCH_V6_THR_LOGIT[n] = ew;
                wSum += ew;
            }
            const invW = wSum > 1e-12 ? 1 / wSum : 1 / tCount;
            for (let n = 0; n < tCount; n++) {
                const wn = SCRATCH_V6_THR_LOGIT[n]! * invW;
                const eBase = n * V5_THR_OUT;
                for (let k = 0; k < V5_THR_OUT; k++) {
                    SCRATCH_V5_TRUNK_IN[tSumOff + k] = SCRATCH_V5_TRUNK_IN[tSumOff + k]! + wn * SCRATCH_V6_THR_EMB[eBase + k]!;
                }
            }
        } else {
            for (let k = 0; k < V5_THR_OUT; k++) {
                SCRATCH_V5_TRUNK_IN[tSumOff + k] = SCRATCH_V5_TRUNK_IN[tSumOff + k]! * 0.5;
            }
        }
    }

    // 4. Trunk Layer 1: h0 = SiLU(RMSNorm(W1 * z89 + b1))
    const H = DOGFIGHT_RES_H;
    for (let i = 0; i < H; i++) {
        let s0 = b1[i]!;
        let s1 = 0;
        let s2 = 0;
        let s3 = 0;
        const off = i * V5_TRUNK_IN;
        let j = 0;
        for (; j <= V5_TRUNK_IN - 4; j += 4) {
            s0 += w1[off + j]! * SCRATCH_V5_TRUNK_IN[j]!;
            s1 += w1[off + j + 1]! * SCRATCH_V5_TRUNK_IN[j + 1]!;
            s2 += w1[off + j + 2]! * SCRATCH_V5_TRUNK_IN[j + 2]!;
            s3 += w1[off + j + 3]! * SCRATCH_V5_TRUNK_IN[j + 3]!;
        }
        let sum = s0 + s1 + s2 + s3;
        for (; j < V5_TRUNK_IN; j++) {
            sum += w1[off + j]! * SCRATCH_V5_TRUNK_IN[j]!;
        }
        SCRATCH_H1[i] = sum;
    }
    rmsNormSiLUInPlace(SCRATCH_H1, H);

    // 5. 16-unit Recurrent GRU Cell (standard PyTorch GRUCell [r, z, n] layout)
    const hIn = gruHidden ?? SCRATCH_GRU_ZERO;
    const hOut = gruHidden ?? SCRATCH_GRU_ZERO;
    const G = DOGFIGHT_GRU_H;
    const G3 = 3 * G;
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
            s += wGh[off + j]! * hIn[j]!;
        }
        SCRATCH_GRU_H[i] = s;
    }
    for (let k = 0; k < G; k++) {
        const r = fastSigmoid(SCRATCH_GRU_I[k]! + SCRATCH_GRU_H[k]!);
        const z = fastSigmoid(SCRATCH_GRU_I[G + k]! + SCRATCH_GRU_H[G + k]!);
        const n = Math.tanh(SCRATCH_GRU_I[2 * G + k]! + r * SCRATCH_GRU_H[2 * G + k]!);
        hOut[k] = (1 - z) * n + z * hIn[k]!;
    }

    // 6. Residual Block 1: h1 = h0 + SiLU(RMSNorm(W2 * h0 + b2))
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

    // 7. Residual Block 2: h2 = h1 + SiLU(RMSNorm(W3 * h1 + Wg * h_next + b3))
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
        const goff = i * G;
        for (let j = 0; j < G; j++) {
            sum += wG[goff + j]! * hOut[j]!;
        }
        SCRATCH_TMP[i] = sum;
    }
    rmsNormSiLUInPlace(SCRATCH_TMP, H);
    for (let i = 0; i < H; i++) {
        SCRATCH_H2[i] = SCRATCH_H2[i]! + SCRATCH_TMP[i]!;
    }

    // 8. Output head + direct core(41)->logit linear skip
    for (let i = 0; i < DOGFIGHT_ACT_DIM; i++) {
        let s0 = b4[i]!;
        let s1 = 0;
        let s2 = 0;
        let s3 = 0;
        const offH = i * H;
        for (let j = 0; j < H; j += 4) {
            s0 += w4[offH + j]! * SCRATCH_H2[j]!;
            s1 += w4[offH + j + 1]! * SCRATCH_H2[j + 1]!;
            s2 += w4[offH + j + 2]! * SCRATCH_H2[j + 2]!;
            s3 += w4[offH + j + 3]! * SCRATCH_H2[j + 3]!;
        }
        let sum = s0 + s1 + s2 + s3;
        const offX = i * V5_CORE_DIM;
        let j = 0;
        for (; j <= V5_CORE_DIM - 4; j += 4) {
            sum += wSkip[offX + j]! * obs[j]!
                + wSkip[offX + j + 1]! * obs[j + 1]!
                + wSkip[offX + j + 2]! * obs[j + 2]!
                + wSkip[offX + j + 3]! * obs[j + 3]!;
        }
        for (; j < V5_CORE_DIM; j++) {
            sum += wSkip[offX + j]! * obs[j]!;
        }
        outActions[i] = i === 0 ? Math.tanh(sum) : fastSigmoid(sum);
    }
    return true;
}

/**
 * Zero-allocation pure-JS `Float32Array` forward pass for Brain 1 v7 (`dual_attn_gru28_v7`).
 * Dual-head sharpened projectile attention + threat attention + 28-unit GRU + 1xRes + LinearSkip.
 */
export function evalDogfightV7Policy(
    obs: Float32Array,
    outActions: Float32Array,
    weights: DogfightMlpRuntime,
    gruHidden?: Float32Array,
): boolean {
    const p1 = weights.p1!, pb1 = weights.pb1!, p2 = weights.p2!, pb2 = weights.pb2!;
    const pa = weights.pa!, pab = weights.pabVec!;
    const t1 = weights.t1!, tb1 = weights.tb1!, t2 = weights.t2!, tb2 = weights.tb2!;
    const ta = weights.ta!, tab = weights.tab ?? 0;
    const { w1, b1, w2, b2, w3, b3 } = weights;
    const wSkip = weights.wSkip!, wGi = weights.wGi!, bGi = weights.bGi!;
    const wGh = weights.wGh!, bGh = weights.bGh!, wG = weights.wG!;

    for (let i = 0; i < V5_CORE_DIM; i++) SCRATCH_V5_TRUNK_IN[i] = obs[i]!;

    // Projectile Dual-Head Attention-DeepSets: p_max(12) + p_attn0(12) + p_attn1(12)
    const pMaxOff = V5_CORE_DIM;
    const pA0Off = pMaxOff + V7_PROJ_OUT;
    const pA1Off = pA0Off + V7_PROJ_OUT;
    const pCntRaw = obs[V5_PROJ_COUNT_OFF]!;
    const pCnt = pCntRaw <= 0 ? 0 : (pCntRaw >= V5_MAX_PROJS ? V5_MAX_PROJS : (pCntRaw | 0));
    if (pCnt === 0) {
        for (let k = 0; k < 3 * V7_PROJ_OUT; k++) SCRATCH_V5_TRUNK_IN[pMaxOff + k] = 0;
    } else {
        for (let k = 0; k < V7_PROJ_OUT; k++) {
            SCRATCH_V5_TRUNK_IN[pMaxOff + k] = -1e9;
            SCRATCH_V5_TRUNK_IN[pA0Off + k] = 0;
            SCRATCH_V5_TRUNK_IN[pA1Off + k] = 0;
        }
        let max0 = -1e9, max1 = -1e9;
        for (let n = 0; n < pCnt; n++) {
            const pBase = V5_PROJ_DATA_OFF + n * V5_PROJ_DIM;
            for (let i = 0; i < V7_PROJ_H; i++) {
                let s = pb1[i]!;
                const off = i * V5_PROJ_DIM;
                for (let j = 0; j < V5_PROJ_DIM; j++) s += p1[off + j]! * obs[pBase + j]!;
                SCRATCH_V5_PROJ_H[i] = fastSiLU(s);
            }
            let a0 = pab[0]!, a1 = pab[1]!;
            const eBase = n * V7_PROJ_OUT;
            for (let i = 0; i < V7_PROJ_OUT; i++) {
                let s = pb2[i]!;
                const off = i * V7_PROJ_H;
                for (let j = 0; j < V7_PROJ_H; j++) s += p2[off + j]! * SCRATCH_V5_PROJ_H[j]!;
                const v = fastSiLU(s);
                SCRATCH_V6_PROJ_EMB[eBase + i] = v;
                if (v > SCRATCH_V5_TRUNK_IN[pMaxOff + i]!) SCRATCH_V5_TRUNK_IN[pMaxOff + i] = v;
                a0 += pa[i]! * v;
                a1 += pa[V7_PROJ_OUT + i]! * v;
            }
            SCRATCH_V6_PROJ_LOGIT[n] = a0;
            SCRATCH_V7_PROJ_LOGIT1[n] = a1;
            if (a0 > max0) max0 = a0;
            if (a1 > max1) max1 = a1;
        }
        let wS0 = 0, wS1 = 0;
        for (let n = 0; n < pCnt; n++) {
            const e0 = Math.exp(SCRATCH_V6_PROJ_LOGIT[n]! - max0);
            const e1 = Math.exp(SCRATCH_V7_PROJ_LOGIT1[n]! - max1);
            SCRATCH_V6_PROJ_LOGIT[n] = e0;
            SCRATCH_V7_PROJ_LOGIT1[n] = e1;
            wS0 += e0;
            wS1 += e1;
        }
        const inv0 = wS0 > 1e-12 ? 1 / wS0 : 1 / pCnt;
        const inv1 = wS1 > 1e-12 ? 1 / wS1 : 1 / pCnt;
        for (let n = 0; n < pCnt; n++) {
            const w0 = SCRATCH_V6_PROJ_LOGIT[n]! * inv0;
            const w1 = SCRATCH_V7_PROJ_LOGIT1[n]! * inv1;
            const eBase = n * V7_PROJ_OUT;
            for (let k = 0; k < V7_PROJ_OUT; k++) {
                const ev = SCRATCH_V6_PROJ_EMB[eBase + k]!;
                SCRATCH_V5_TRUNK_IN[pA0Off + k] = SCRATCH_V5_TRUNK_IN[pA0Off + k]! + w0 * ev;
                SCRATCH_V5_TRUNK_IN[pA1Off + k] = SCRATCH_V5_TRUNK_IN[pA1Off + k]! + w1 * ev;
            }
        }
    }

    // Threat Attention-DeepSets: t_max(12) + t_attn(12)
    const tMaxOff = pA1Off + V7_PROJ_OUT;
    const tAOff = tMaxOff + V7_THR_OUT;
    const tCntRaw = obs[V5_THR_COUNT_OFF]!;
    const tCnt = tCntRaw <= 0 ? 0 : (tCntRaw >= V5_MAX_THREATS ? V5_MAX_THREATS : (tCntRaw | 0));
    if (tCnt === 0) {
        for (let k = 0; k < 2 * V7_THR_OUT; k++) SCRATCH_V5_TRUNK_IN[tMaxOff + k] = 0;
    } else {
        for (let k = 0; k < V7_THR_OUT; k++) {
            SCRATCH_V5_TRUNK_IN[tMaxOff + k] = -1e9;
            SCRATCH_V5_TRUNK_IN[tAOff + k] = 0;
        }
        let maxT = -1e9;
        for (let n = 0; n < tCnt; n++) {
            const tBase = V5_THR_DATA_OFF + n * V5_THR_DIM;
            for (let i = 0; i < V7_THR_H; i++) {
                let s = tb1[i]!;
                const off = i * V5_THR_DIM;
                for (let j = 0; j < V5_THR_DIM; j++) s += t1[off + j]! * obs[tBase + j]!;
                SCRATCH_V5_THR_H[i] = fastSiLU(s);
            }
            let aScore = tab;
            const eBase = n * V7_THR_OUT;
            for (let i = 0; i < V7_THR_OUT; i++) {
                let s = tb2[i]!;
                const off = i * V7_THR_H;
                for (let j = 0; j < V7_THR_H; j++) s += t2[off + j]! * SCRATCH_V5_THR_H[j]!;
                const v = fastSiLU(s);
                SCRATCH_V6_THR_EMB[eBase + i] = v;
                if (v > SCRATCH_V5_TRUNK_IN[tMaxOff + i]!) SCRATCH_V5_TRUNK_IN[tMaxOff + i] = v;
                aScore += ta[i]! * v;
            }
            SCRATCH_V6_THR_LOGIT[n] = aScore;
            if (aScore > maxT) maxT = aScore;
        }
        let wST = 0;
        for (let n = 0; n < tCnt; n++) {
            const ew = Math.exp(SCRATCH_V6_THR_LOGIT[n]! - maxT);
            SCRATCH_V6_THR_LOGIT[n] = ew;
            wST += ew;
        }
        const invT = wST > 1e-12 ? 1 / wST : 1 / tCnt;
        for (let n = 0; n < tCnt; n++) {
            const wt = SCRATCH_V6_THR_LOGIT[n]! * invT;
            const eBase = n * V7_THR_OUT;
            for (let k = 0; k < V7_THR_OUT; k++) {
                SCRATCH_V5_TRUNK_IN[tAOff + k] = SCRATCH_V5_TRUNK_IN[tAOff + k]! + wt * SCRATCH_V6_THR_EMB[eBase + k]!;
            }
        }
    }

    // Trunk layer 1 (101 -> 56, RMSNorm + SiLU)
    const H = V7_RES_H;
    for (let i = 0; i < H; i++) {
        let s0 = b1[i]!, s1 = 0, s2 = 0, s3 = 0;
        const off = i * V7_TRUNK_IN;
        let j = 0;
        for (; j <= V7_TRUNK_IN - 4; j += 4) {
            s0 += w1[off + j]! * SCRATCH_V5_TRUNK_IN[j]!;
            s1 += w1[off + j + 1]! * SCRATCH_V5_TRUNK_IN[j + 1]!;
            s2 += w1[off + j + 2]! * SCRATCH_V5_TRUNK_IN[j + 2]!;
            s3 += w1[off + j + 3]! * SCRATCH_V5_TRUNK_IN[j + 3]!;
        }
        let sum = s0 + s1 + s2 + s3;
        for (; j < V7_TRUNK_IN; j++) sum += w1[off + j]! * SCRATCH_V5_TRUNK_IN[j]!;
        SCRATCH_H1[i] = sum;
    }
    rmsNormSiLUInPlace(SCRATCH_H1, H);

    // 28-unit GRU Cell
    const hIn = gruHidden ?? SCRATCH_GRU_ZERO;
    const hOut = gruHidden ?? SCRATCH_GRU_ZERO;
    const G = V7_GRU_H;
    const G3 = 3 * G;
    for (let i = 0; i < G3; i++) {
        let s0 = bGi[i]!, s1 = 0, s2 = 0, s3 = 0;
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
        for (let j = 0; j < G; j++) s += wGh[off + j]! * hIn[j]!;
        SCRATCH_GRU_H[i] = s;
    }
    for (let k = 0; k < G; k++) {
        const r = fastSigmoid(SCRATCH_GRU_I[k]! + SCRATCH_GRU_H[k]!);
        const z = fastSigmoid(SCRATCH_GRU_I[G + k]! + SCRATCH_GRU_H[G + k]!);
        const n = Math.tanh(SCRATCH_GRU_I[2 * G + k]! + r * SCRATCH_GRU_H[2 * G + k]!);
        hOut[k] = (1 - z) * n + z * hIn[k]!;
    }

    // Unified post-GRU Residual Block: h1 = h0 + SiLU(RMSNorm(W2*h0 + Wg*h_next + b2))
    for (let i = 0; i < H; i++) {
        let s0 = b2[i]!, s1 = 0, s2 = 0, s3 = 0;
        const off = i * H;
        for (let j = 0; j < H; j += 4) {
            s0 += w2[off + j]! * SCRATCH_H1[j]!;
            s1 += w2[off + j + 1]! * SCRATCH_H1[j + 1]!;
            s2 += w2[off + j + 2]! * SCRATCH_H1[j + 2]!;
            s3 += w2[off + j + 3]! * SCRATCH_H1[j + 3]!;
        }
        let sum = s0 + s1 + s2 + s3;
        const goff = i * G;
        for (let j = 0; j < G; j++) sum += wG[goff + j]! * hOut[j]!;
        SCRATCH_TMP[i] = sum;
    }
    rmsNormSiLUInPlace(SCRATCH_TMP, H);
    for (let i = 0; i < H; i++) SCRATCH_H2[i] = SCRATCH_H1[i]! + SCRATCH_TMP[i]!;

    // Output head + direct core(41)->logit linear skip
    for (let i = 0; i < DOGFIGHT_ACT_DIM; i++) {
        let s0 = b3[i]!, s1 = 0, s2 = 0, s3 = 0;
        const offH = i * H;
        for (let j = 0; j < H; j += 4) {
            s0 += w3[offH + j]! * SCRATCH_H2[j]!;
            s1 += w3[offH + j + 1]! * SCRATCH_H2[j + 1]!;
            s2 += w3[offH + j + 2]! * SCRATCH_H2[j + 2]!;
            s3 += w3[offH + j + 3]! * SCRATCH_H2[j + 3]!;
        }
        let sum = s0 + s1 + s2 + s3;
        const offX = i * V5_CORE_DIM;
        let j = 0;
        for (; j <= V5_CORE_DIM - 4; j += 4) {
            sum += wSkip[offX + j]! * obs[j]!
                + wSkip[offX + j + 1]! * obs[j + 1]!
                + wSkip[offX + j + 2]! * obs[j + 2]!
                + wSkip[offX + j + 3]! * obs[j + 3]!;
        }
        for (; j < V5_CORE_DIM; j++) sum += wSkip[offX + j]! * obs[j]!;
        outActions[i] = i === 0 ? Math.tanh(sum) : fastSigmoid(sum);
    }
    return true;
}

const SCRATCH_W1A1_H1 = new Float32Array(512);
const SCRATCH_W1A1_H2 = new Float32Array(512);
const SCRATCH_W1A1_TMP = new Float32Array(512);
const SCRATCH_W1A1_PACK_IN = new Int32Array(16);
const SCRATCH_W1A1_PACK_G = new Int32Array(4);

function popcnt32(x: number): number {
    x = x - ((x >>> 1) & 0x55555555);
    x = (x & 0x33333333) + ((x >>> 2) & 0x33333333);
    x = (x + (x >>> 4)) & 0x0f0f0f0f;
    return Math.imul(x, 0x01010101) >>> 24;
}

function packSignBits(src: Float32Array, len: number, dst: Int32Array): number {
    const words = (len + 31) >>> 5;
    for (let w = 0; w < words; w++) {
        const base = w << 5;
        const end = Math.min(len, base + 32);
        let mask = 0;
        for (let i = base; i < end; i++) {
            if (src[i]! >= 0) mask |= 1 << (i - base);
        }
        dst[w] = mask;
    }
    return words;
}

/**
 * Zero-allocation pure-JS `W1A1 XNOR+Popcount` forward pass for Pure-BitNet (`bitnet_w1a1_v1`).
 * Runs 32 binary MACs per integer loop iteration via `popcnt32(~(w ^ x))` — zero float multiplies!
 */
export function evalDogfightBitnetW1A1Policy(
    obs: Float32Array,
    outActions: Float32Array,
    weights: DogfightMlpRuntime,
    gruHidden?: Float32Array,
): boolean {
    const p1 = weights.p1!, pb1 = weights.pb1!, p2 = weights.p2!, pb2 = weights.pb2!;
    const pa = weights.pa!, pab = weights.pabVec!;
    const t1 = weights.t1!, tb1 = weights.tb1!, t2 = weights.t2!, tb2 = weights.tb2!;
    const ta = weights.ta!, tab = weights.tab ?? 0;
    const { b1, b2, w3, b3 } = weights;
    const wSkip = weights.wSkip!, wGi = weights.wGi!, bGi = weights.bGi!;
    const wGh = weights.wGh!, bGh = weights.bGh!;
    const w1Alpha = weights.w1Alpha!, w2Alpha = weights.w2Alpha!, wGAlpha = weights.wGAlpha!;
    const H = weights.h1;
    const G = V7_GRU_H;

    for (let i = 0; i < V5_CORE_DIM; i++) SCRATCH_V5_TRUNK_IN[i] = obs[i]!;

    // Dual-head projectile attention (exact match to v7)
    const pMaxOff = V5_CORE_DIM;
    const pA0Off = pMaxOff + V7_PROJ_OUT;
    const pA1Off = pA0Off + V7_PROJ_OUT;
    const pCntRaw = obs[V5_PROJ_COUNT_OFF]!;
    const pCnt = pCntRaw <= 0 ? 0 : (pCntRaw >= V5_MAX_PROJS ? V5_MAX_PROJS : (pCntRaw | 0));
    if (pCnt === 0) {
        for (let k = 0; k < 3 * V7_PROJ_OUT; k++) SCRATCH_V5_TRUNK_IN[pMaxOff + k] = 0;
    } else {
        for (let k = 0; k < V7_PROJ_OUT; k++) {
            SCRATCH_V5_TRUNK_IN[pMaxOff + k] = -1e9;
            SCRATCH_V5_TRUNK_IN[pA0Off + k] = 0;
            SCRATCH_V5_TRUNK_IN[pA1Off + k] = 0;
        }
        let max0 = -1e9, max1 = -1e9;
        for (let n = 0; n < pCnt; n++) {
            const pBase = V5_PROJ_DATA_OFF + n * V5_PROJ_DIM;
            for (let i = 0; i < V7_PROJ_H; i++) {
                let s = pb1[i]!;
                const off = i * V5_PROJ_DIM;
                for (let j = 0; j < V5_PROJ_DIM; j++) s += p1[off + j]! * obs[pBase + j]!;
                SCRATCH_V5_PROJ_H[i] = fastSiLU(s);
            }
            let a0 = pab[0]!, a1 = pab[1]!;
            const eBase = n * V7_PROJ_OUT;
            for (let i = 0; i < V7_PROJ_OUT; i++) {
                let s = pb2[i]!;
                const off = i * V7_PROJ_H;
                for (let j = 0; j < V7_PROJ_H; j++) s += p2[off + j]! * SCRATCH_V5_PROJ_H[j]!;
                const v = fastSiLU(s);
                SCRATCH_V6_PROJ_EMB[eBase + i] = v;
                if (v > SCRATCH_V5_TRUNK_IN[pMaxOff + i]!) SCRATCH_V5_TRUNK_IN[pMaxOff + i] = v;
                a0 += pa[i]! * v;
                a1 += pa[V7_PROJ_OUT + i]! * v;
            }
            SCRATCH_V6_PROJ_LOGIT[n] = a0;
            SCRATCH_V7_PROJ_LOGIT1[n] = a1;
            if (a0 > max0) max0 = a0;
            if (a1 > max1) max1 = a1;
        }
        let wS0 = 0, wS1 = 0;
        for (let n = 0; n < pCnt; n++) {
            const e0 = Math.exp(SCRATCH_V6_PROJ_LOGIT[n]! - max0);
            const e1 = Math.exp(SCRATCH_V7_PROJ_LOGIT1[n]! - max1);
            SCRATCH_V6_PROJ_LOGIT[n] = e0;
            SCRATCH_V7_PROJ_LOGIT1[n] = e1;
            wS0 += e0; wS1 += e1;
        }
        const inv0 = wS0 > 1e-12 ? 1 / wS0 : 1 / pCnt;
        const inv1 = wS1 > 1e-12 ? 1 / wS1 : 1 / pCnt;
        for (let n = 0; n < pCnt; n++) {
            const w0 = SCRATCH_V6_PROJ_LOGIT[n]! * inv0;
            const w1 = SCRATCH_V7_PROJ_LOGIT1[n]! * inv1;
            const eBase = n * V7_PROJ_OUT;
            for (let k = 0; k < V7_PROJ_OUT; k++) {
                const ev = SCRATCH_V6_PROJ_EMB[eBase + k]!;
                SCRATCH_V5_TRUNK_IN[pA0Off + k] = SCRATCH_V5_TRUNK_IN[pA0Off + k]! + w0 * ev;
                SCRATCH_V5_TRUNK_IN[pA1Off + k] = SCRATCH_V5_TRUNK_IN[pA1Off + k]! + w1 * ev;
            }
        }
    }

    // Threat attention (exact match to v7)
    const tMaxOff = pA1Off + V7_PROJ_OUT;
    const tAOff = tMaxOff + V7_THR_OUT;
    const tCntRaw = obs[V5_THR_COUNT_OFF]!;
    const tCnt = tCntRaw <= 0 ? 0 : (tCntRaw >= V5_MAX_THREATS ? V5_MAX_THREATS : (tCntRaw | 0));
    if (tCnt === 0) {
        for (let k = 0; k < 2 * V7_THR_OUT; k++) SCRATCH_V5_TRUNK_IN[tMaxOff + k] = 0;
    } else {
        for (let k = 0; k < V7_THR_OUT; k++) {
            SCRATCH_V5_TRUNK_IN[tMaxOff + k] = -1e9;
            SCRATCH_V5_TRUNK_IN[tAOff + k] = 0;
        }
        let maxT = -1e9;
        for (let n = 0; n < tCnt; n++) {
            const tBase = V5_THR_DATA_OFF + n * V5_THR_DIM;
            for (let i = 0; i < V7_THR_H; i++) {
                let s = tb1[i]!;
                const off = i * V5_THR_DIM;
                for (let j = 0; j < V5_THR_DIM; j++) s += t1[off + j]! * obs[tBase + j]!;
                SCRATCH_V5_THR_H[i] = fastSiLU(s);
            }
            let aScore = tab;
            const eBase = n * V7_THR_OUT;
            for (let i = 0; i < V7_THR_OUT; i++) {
                let s = tb2[i]!;
                const off = i * V7_THR_H;
                for (let j = 0; j < V7_THR_H; j++) s += t2[off + j]! * SCRATCH_V5_THR_H[j]!;
                const v = fastSiLU(s);
                SCRATCH_V6_THR_EMB[eBase + i] = v;
                if (v > SCRATCH_V5_TRUNK_IN[tMaxOff + i]!) SCRATCH_V5_TRUNK_IN[tMaxOff + i] = v;
                aScore += ta[i]! * v;
            }
            SCRATCH_V6_THR_LOGIT[n] = aScore;
            if (aScore > maxT) maxT = aScore;
        }
        let wST = 0;
        for (let n = 0; n < tCnt; n++) {
            const ew = Math.exp(SCRATCH_V6_THR_LOGIT[n]! - maxT);
            SCRATCH_V6_THR_LOGIT[n] = ew;
            wST += ew;
        }
        const invT = wST > 1e-12 ? 1 / wST : 1 / tCnt;
        for (let n = 0; n < tCnt; n++) {
            const wt = SCRATCH_V6_THR_LOGIT[n]! * invT;
            const eBase = n * V7_THR_OUT;
            for (let k = 0; k < V7_THR_OUT; k++) {
                SCRATCH_V5_TRUNK_IN[tAOff + k] = SCRATCH_V5_TRUNK_IN[tAOff + k]! + wt * SCRATCH_V6_THR_EMB[eBase + k]!;
            }
        }
    }

    // 1) Pure-BitNet trunk layer 1 (WASM SIMD128 W1A1 / Pure-JS W1A1 / W1.58 Ternary SparseAddSub)
    const isTernary = weights.arch === 'bitnet_w158_v1';
    const arena = weights.simdArena;
    if (isTernary) {
        const t1M = weights.w1Tern!;
        const pOff = t1M.posOff, pIdx = t1M.posIdx, nOff = t1M.negOff, nIdx = t1M.negIdx;
        for (let i = 0; i < H; i++) {
            let s = 0;
            for (let k = pOff[i]!, pe = pOff[i + 1]!; k < pe; k++) s += SCRATCH_V5_TRUNK_IN[pIdx[k]!]!;
            for (let k = nOff[i]!, ne = nOff[i + 1]!; k < ne; k++) s -= SCRATCH_V5_TRUNK_IN[nIdx[k]!]!;
            SCRATCH_W1A1_H1[i] = s * w1Alpha[i]! + b1[i]!;
        }
    } else if (arena && weights.simdW1) {
        arena.packInputSigns(SCRATCH_V5_TRUNK_IN, V7_TRUNK_IN);
        arena.runLayer(weights.simdW1, SCRATCH_W1A1_H1, false);
    } else {
        const w1Bin = weights.w1Bin!;
        const wIn = packSignBits(SCRATCH_V5_TRUNK_IN, V7_TRUNK_IN, SCRATCH_W1A1_PACK_IN);
        const lastMaskIn = (V7_TRUNK_IN & 31) === 0 ? -1 : (1 << (V7_TRUNK_IN & 31)) - 1;
        for (let i = 0; i < H; i++) {
            let acc = 0;
            const rOff = i * wIn;
            for (let w = 0; w < wIn; w++) {
                const m = w === wIn - 1 ? lastMaskIn : -1;
                acc += popcnt32(~(w1Bin[rOff + w]! ^ SCRATCH_W1A1_PACK_IN[w]!) & m);
            }
            SCRATCH_W1A1_H1[i] = ((acc << 1) - V7_TRUNK_IN) * w1Alpha[i]! + b1[i]!;
        }
    }
    const useCentered = Boolean(weights.centeredNorm);
    if (useCentered) centeredRmsNormSiLUInPlace(SCRATCH_W1A1_H1, H);
    else rmsNormSiLUInPlace(SCRATCH_W1A1_H1, H);

    // 2) 28-unit GRU cell (H -> 28, supports both INT8 wGi and 1-bit W1A1 wGiBin!)
    const hIn = gruHidden ?? SCRATCH_GRU_ZERO;
    const hOut = gruHidden ?? SCRATCH_GRU_ZERO;
    const G3 = 3 * G;
    if (arena && weights.simdWGi) {
        arena.packInputSigns(SCRATCH_W1A1_H1, H);
        arena.runLayer(weights.simdWGi, SCRATCH_GRU_I, false);
    } else if (weights.wGiBin && weights.wGiAlpha) {
        const wGiBin = weights.wGiBin;
        const wGiAlpha = weights.wGiAlpha;
        const wH = packSignBits(SCRATCH_W1A1_H1, H, SCRATCH_W1A1_PACK_IN);
        const lastMaskH = (H & 31) === 0 ? -1 : (1 << (H & 31)) - 1;
        for (let i = 0; i < G3; i++) {
            let acc = 0;
            const rOff = i * wH;
            for (let w = 0; w < wH; w++) {
                const m = w === wH - 1 ? lastMaskH : -1;
                acc += popcnt32(~(wGiBin[rOff + w]! ^ SCRATCH_W1A1_PACK_IN[w]!) & m);
            }
            SCRATCH_GRU_I[i] = ((acc << 1) - H) * wGiAlpha[i]! + bGi[i]!;
        }
    } else {
        for (let i = 0; i < G3; i++) {
            let s = bGi[i]!;
            const off = i * H;
            for (let j = 0; j < H; j += 4) {
                s += wGi[off + j]! * SCRATCH_W1A1_H1[j]!
                    + wGi[off + j + 1]! * SCRATCH_W1A1_H1[j + 1]!
                    + wGi[off + j + 2]! * SCRATCH_W1A1_H1[j + 2]!
                    + wGi[off + j + 3]! * SCRATCH_W1A1_H1[j + 3]!;
            }
            SCRATCH_GRU_I[i] = s;
        }
    }
    for (let i = 0; i < G3; i++) {
        let s = bGh[i]!;
        const off = i * G;
        for (let j = 0; j < G; j++) s += wGh[off + j]! * hIn[j]!;
        SCRATCH_GRU_H[i] = s;
    }
    for (let k = 0; k < G; k++) {
        const r = fastSigmoid(SCRATCH_GRU_I[k]! + SCRATCH_GRU_H[k]!);
        const z = fastSigmoid(SCRATCH_GRU_I[G + k]! + SCRATCH_GRU_H[G + k]!);
        const n = Math.tanh(SCRATCH_GRU_I[2 * G + k]! + r * SCRATCH_GRU_H[2 * G + k]!);
        hOut[k] = (1 - z) * n + z * hIn[k]!;
    }

    // 3) Pure-BitNet fc2(h1) + fc_g(h_next)
    if (isTernary) {
        const t2M = weights.w2Tern!, tgM = weights.wGTern!;
        const p2O = t2M.posOff, p2I = t2M.posIdx, n2O = t2M.negOff, n2I = t2M.negIdx;
        const pgO = tgM.posOff, pgI = tgM.posIdx, ngO = tgM.negOff, ngI = tgM.negIdx;
        for (let i = 0; i < H; i++) {
            let s2 = 0;
            for (let k = p2O[i]!, pe = p2O[i + 1]!; k < pe; k++) s2 += SCRATCH_W1A1_H1[p2I[k]!]!;
            for (let k = n2O[i]!, ne = n2O[i + 1]!; k < ne; k++) s2 -= SCRATCH_W1A1_H1[n2I[k]!]!;
            let sg = 0;
            for (let k = pgO[i]!, pe = pgO[i + 1]!; k < pe; k++) sg += hOut[pgI[k]!]!;
            for (let k = ngO[i]!, ne = ngO[i + 1]!; k < ne; k++) sg -= hOut[ngI[k]!]!;
            SCRATCH_W1A1_TMP[i] = s2 * w2Alpha[i]! + b2[i]! + sg * wGAlpha[i]!;
        }
    } else if (arena && weights.simdW2 && weights.simdWG) {
        // If simdWGi already packed SCRATCH_W1A1_H1 into xView, packing again is tiny (~0.2 us) and keeps paths independent
        arena.packInputSigns(SCRATCH_W1A1_H1, H);
        arena.runLayer(weights.simdW2, SCRATCH_W1A1_TMP, false);
        arena.packInputSigns(hOut, G);
        arena.runLayer(weights.simdWG, SCRATCH_W1A1_TMP, true);
    } else {
        const w2Bin = weights.w2Bin!, wGBin = weights.wGBin!;
        const wH = packSignBits(SCRATCH_W1A1_H1, H, SCRATCH_W1A1_PACK_IN);
        const lastMaskH = (H & 31) === 0 ? -1 : (1 << (H & 31)) - 1;
        const wG = packSignBits(hOut, G, SCRATCH_W1A1_PACK_G);
        const lastMaskG = (G & 31) === 0 ? -1 : (1 << (G & 31)) - 1;
        for (let i = 0; i < H; i++) {
            let a2 = 0;
            const r2 = i * wH;
            for (let w = 0; w < wH; w++) {
                const m = w === wH - 1 ? lastMaskH : -1;
                a2 += popcnt32(~(w2Bin[r2 + w]! ^ SCRATCH_W1A1_PACK_IN[w]!) & m);
            }
            let ag = 0;
            const rg = i * wG;
            for (let w = 0; w < wG; w++) {
                const m = w === wG - 1 ? lastMaskG : -1;
                ag += popcnt32(~(wGBin[rg + w]! ^ SCRATCH_W1A1_PACK_G[w]!) & m);
            }
            SCRATCH_W1A1_TMP[i] =
                ((a2 << 1) - H) * w2Alpha[i]! + b2[i]! + ((ag << 1) - G) * wGAlpha[i]!;
        }
    }
    if (useCentered) centeredRmsNormSiLUInPlace(SCRATCH_W1A1_TMP, H);
    else rmsNormSiLUInPlace(SCRATCH_W1A1_TMP, H);
    for (let i = 0; i < H; i++) SCRATCH_W1A1_H2[i] = SCRATCH_W1A1_H1[i]! + SCRATCH_W1A1_TMP[i]!;

    // 3b) Optional 2nd 1-bit residual block (v2 Deep Balanced Pure-BitNet: h3 = h2 + norm(fc2b(h2)))
    if (weights.w2bBin && weights.w2bAlpha && weights.b2b) {
        if (arena && weights.simdW2b) {
            arena.packInputSigns(SCRATCH_W1A1_H2, H);
            arena.runLayer(weights.simdW2b, SCRATCH_W1A1_TMP, false);
        } else {
            const w2bBin = weights.w2bBin, w2bAlpha = weights.w2bAlpha, b2b = weights.b2b;
            const wH = packSignBits(SCRATCH_W1A1_H2, H, SCRATCH_W1A1_PACK_IN);
            const lastMaskH = (H & 31) === 0 ? -1 : (1 << (H & 31)) - 1;
            for (let i = 0; i < H; i++) {
                let acc = 0;
                const rOff = i * wH;
                for (let w = 0; w < wH; w++) {
                    const m = w === wH - 1 ? lastMaskH : -1;
                    acc += popcnt32(~(w2bBin[rOff + w]! ^ SCRATCH_W1A1_PACK_IN[w]!) & m);
                }
                SCRATCH_W1A1_TMP[i] = ((acc << 1) - H) * w2bAlpha[i]! + b2b[i]!;
            }
        }
        if (useCentered) centeredRmsNormSiLUInPlace(SCRATCH_W1A1_TMP, H);
        else rmsNormSiLUInPlace(SCRATCH_W1A1_TMP, H);
        for (let i = 0; i < H; i++) SCRATCH_W1A1_H2[i] = SCRATCH_W1A1_H2[i]! + SCRATCH_W1A1_TMP[i]!;
    }

    // 4) Output head + optional direct continuous GRU skip + direct core(41) skip
    const wGOut = weights.wGOut;
    for (let i = 0; i < DOGFIGHT_ACT_DIM; i++) {
        let s = b3[i]!;
        const offH = i * H;
        for (let j = 0; j < H; j += 4) {
            s += w3[offH + j]! * SCRATCH_W1A1_H2[j]!
                + w3[offH + j + 1]! * SCRATCH_W1A1_H2[j + 1]!
                + w3[offH + j + 2]! * SCRATCH_W1A1_H2[j + 2]!
                + w3[offH + j + 3]! * SCRATCH_W1A1_H2[j + 3]!;
        }
        if (wGOut) {
            const offG = i * G;
            for (let j = 0; j < G; j += 4) {
                s += wGOut[offG + j]! * hOut[j]!
                    + wGOut[offG + j + 1]! * hOut[j + 1]!
                    + wGOut[offG + j + 2]! * hOut[j + 2]!
                    + wGOut[offG + j + 3]! * hOut[j + 3]!;
            }
        }
        const offX = i * V5_CORE_DIM;
        let j = 0;
        for (; j <= V5_CORE_DIM - 4; j += 4) {
            s += wSkip[offX + j]! * obs[j]!
                + wSkip[offX + j + 1]! * obs[j + 1]!
                + wSkip[offX + j + 2]! * obs[j + 2]!
                + wSkip[offX + j + 3]! * obs[j + 3]!;
        }
        for (; j < V5_CORE_DIM; j++) s += wSkip[offX + j]! * obs[j]!;
        outActions[i] = i === 0 ? Math.tanh(s) : fastSigmoid(s);
    }
    return true;
}

/**
 * Zero-allocation pure-JS `Float32Array` forward pass (supports bitnet_w1a1_v1 XNOR+Popcnt, v7 DualAttn+GRU28, v6 Attn+GRU, v5 DeepSets+GRU, v4 ResNet+GRU, v3 ResNet, and v2 MLP).
 */
export function evalDogfightPolicy(
    obs: Float32Array,
    outActions: Float32Array,
    weights: DogfightMlpRuntime | undefined = activeWeights,
    gruHidden?: Float32Array,
): boolean {
    if (!weights) return false;
    if (weights.arch === 'bitnet_w1a1_v1' || weights.arch === 'bitnet_w158_v1') {
        return evalDogfightBitnetW1A1Policy(obs, outActions, weights, gruHidden);
    }
    if (weights.arch === 'dual_attn_gru28_v7') {
        return evalDogfightV7Policy(obs, outActions, weights, gruHidden);
    }
    if (weights.arch === 'deepsets_gru_v5' || weights.arch === 'attn_gru_v6') {
        return evalDogfightV5Policy(obs, outActions, weights, gruHidden);
    }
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

/**
 * Copies the 41-float v5 core vector (`[0..27, 49..59, 66..67]`) out of a 68-float
 * v3/v4 dogfight observation into `outV5[0..40]` and zeros the set counters/slots.
 */
export function copyDogfightCoreToV5(
    obs68: Float32Array,
    outV5: Float32Array = SCRATCH_DOGFIGHT_V5_OBS,
): Float32Array {
    for (let i = 0; i < 28; i++) outV5[i] = obs68[i]!;
    for (let i = 0; i < 11; i++) outV5[28 + i] = obs68[49 + i]!;
    outV5[39] = obs68[66]!;
    outV5[40] = obs68[67]!;
    outV5[V5_PROJ_COUNT_OFF] = 0;
    outV5[V5_THR_COUNT_OFF] = 0;
    return outV5;
}

/**
 * Writes one incoming hostile projectile into the v5 DeepSets slot `[0..11]` in ego frame:
 * `[px/600, py/600, pvx/900, pvy/900, missSign, ttiNorm, isGuided]`.
 */
export function packDogfightV5Proj(
    outV5: Float32Array,
    slot: number,
    selfX: number,
    selfY: number,
    selfVx: number,
    selfVy: number,
    cosT: number,
    sinT: number,
    px: number,
    py: number,
    pvx: number,
    pvy: number,
    isGuided: number,
    usePerpMiss = false,
): void {
    const off = V5_PROJ_DATA_OFF + slot * V5_PROJ_DIM;
    const pdx = wrappedDelta(selfX, px);
    const pdy = wrappedDelta(selfY, py);
    const pdvx = pvx - selfVx;
    const pdvy = pvy - selfVy;
    const ex = pdx * cosT + pdy * sinT;
    const ey = pdx * sinT - pdy * cosT;
    const evx = pdvx * cosT + pdvy * sinT;
    const evy = pdvx * sinT - pdvy * cosT;
    const vSq = evx * evx + evy * evy;
    const tca = vSq > 1e-3 ? clamp(-(ex * evx + ey * evy) / vSq, 0, 1.5) : 1.5;
    // v5 kept legacy ego-X missX for exact backward compatibility; v6 uses exact 360-degree signed 2D miss distance!
    const missVal = usePerpMiss
        ? (vSq > 1e-3 ? (ex * evy - ey * evx) / Math.sqrt(vSq) : ex)
        : (ex + evx * tca);
    outV5[off] = clamp(ex / 600, -1, 1);
    outV5[off + 1] = clamp(ey / 600, -1, 1);
    outV5[off + 2] = clamp(evx / 900, -1, 1);
    outV5[off + 3] = clamp(evy / 900, -1, 1);
    outV5[off + 4] = clamp(missVal / 120, -1, 1);
    outV5[off + 5] = clamp(1 - tca / 1.5, 0, 1);
    outV5[off + 6] = isGuided > 0.5 ? 1 : 0;
}

/**
 * Writes one non-primary hostile ship into the v5 DeepSets slot `[0..5]` in ego frame:
 * `[tx/1200, ty/1200, tvx/450, tvy/450, aimingAtMe, hpRatio, relRating]`.
 */
export function packDogfightV5Threat(
    outV5: Float32Array,
    slot: number,
    selfX: number,
    selfY: number,
    selfVx: number,
    selfVy: number,
    cosT: number,
    sinT: number,
    tx: number,
    ty: number,
    tvx: number,
    tvy: number,
    tRot: number,
    hpRatio: number,
    selfRating: number,
    tRating: number,
): void {
    const off = V5_THR_DATA_OFF + slot * V5_THR_DIM;
    const dx = wrappedDelta(selfX, tx);
    const dy = wrappedDelta(selfY, ty);
    const dist = Math.hypot(dx, dy);
    const rx = dx * cosT + dy * sinT;
    const ry = dx * sinT - dy * cosT;
    const dvx = tvx - selfVx;
    const dvy = tvy - selfVy;
    const rvx = dvx * cosT + dvy * sinT;
    const rvy = dvx * sinT - dvy * cosT;
    let aimingAtMe = 0;
    if (dist > 1e-4) {
        const toSelfUx = -dx / dist;
        const toSelfUy = -dy / dist;
        aimingAtMe = clamp(Math.sin(tRot) * toSelfUx - Math.cos(tRot) * toSelfUy, -1, 1);
    }
    const sr = Math.max(1, selfRating);
    const tr = Math.max(1, tRating);
    outV5[off] = clamp(rx / 1_200, -1, 1);
    outV5[off + 1] = clamp(ry / 1_200, -1, 1);
    outV5[off + 2] = clamp(rvx / 450, -1, 1);
    outV5[off + 3] = clamp(rvy / 450, -1, 1);
    outV5[off + 4] = aimingAtMe;
    outV5[off + 5] = clamp(hpRatio, 0, 1);
    outV5[off + 6] = clamp(Math.log2(sr / tr) * 0.5, -1, 1);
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
            gruHidden: new Float32Array(V7_GRU_H),
        };
        dogfightCacheByEntity.set(entity, entry);
    }
    return entry;
}

export function headingAngleFromTurnDelta(currentAngle: number, turnDelta: number): Angle {
    return new Angle(currentAngle + turnDelta);
}
