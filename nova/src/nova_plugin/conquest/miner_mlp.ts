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
 * Pure-TypeScript, zero-allocation Float32Array Neural Micro-Miner & Ore Scooper for `ffa_mega`.
 *
 * Supports both:
 *  - **v3 (Residual + RMSNorm + SiLU + Direct Linear Skip):**
 *    `44 -> 64 (RMSNorm+SiLU) -> ResBlock(64->64) -> 4` + `LinearSkip(44->4)` (~7,492 params, ~20 KB JSON).
 *  - **v2 (Legacy 2-layer tanh MLP, backward-compatible):**
 *    `36 -> 64 (tanh) -> 32 (tanh) -> 4`.
 *
 * Observation layout (44 floats, ego-centric nose frame):
 *  0.. 5  Self kinematics & cargo (egoVx/maxV, egoVy/maxV, speed/maxV, cargoFreeRatio, magnetRad/400, primReady)
 *  6.. 9  Self mining capabilities (maxVel/250, turnRate/4.2, hasTurret, primRange/1000)
 * 10..15  Primary target asteroid (dirX, dirY, dist/900, relVx/250, relVy/250, astHpRatio)
 * 16..18  2nd nearest asteroid lookahead (dir2X, dir2Y, dist2/1200)
 * 19..28  Top 2 floating ore chunks (2 x 5: x/650, y/650, vx/250, vy/250, valSignedReady)
 * 29..31  Nearest hostile/rival ship (threatX/1000, threatY/1000, threatRelRating)
 * 32..35  Mega-System hazards (starDirX, starDirY, starDanger, perimDanger)
 * 36..37  Exact 1st-order intercept lead vector to drifting asteroid (astLeadDirX, astLeadDirY)
 * 38..39  2nd-asteroid chain alignment & ore0 distance (astChainCos, ore0DistNorm)
 * 40..41  Ore-to-ore scoop arc vector (oreChainX, oreChainY)
 * 42..43  Hazard & threat velocity awareness (velTowardStarNorm, threatClosingNorm)
 */
export const MINER_V2_OBS_DIM = 36;
export const MINER_V2_H1 = 64;
export const MINER_V2_H2 = 32;

export const MINER_OBS_DIM = 44;
export const MINER_RES_H = 64;
export const MINER_ACT_DIM = 4;

// v5 Attention-DeepSets over top-6 asteroids + top-6 floating ore chunks (~16 KB int8 JSON)
export const MINER_V5_MAX_ASTS = 6;
export const MINER_V5_AST_DIM = 6;
export const MINER_V5_MAX_ORES = 6;
export const MINER_V5_ORE_DIM = 6;
export const MINER_V5_SET_H = 12;
export const MINER_V5_SET_OUT = 12;
export const MINER_V5_AST_CNT_OFF = MINER_OBS_DIM; // 44
export const MINER_V5_AST_DATA_OFF = MINER_OBS_DIM + 1; // 45..80
export const MINER_V5_ORE_CNT_OFF = MINER_V5_AST_DATA_OFF + MINER_V5_MAX_ASTS * MINER_V5_AST_DIM; // 81
export const MINER_V5_ORE_DATA_OFF = MINER_V5_ORE_CNT_OFF + 1; // 82..117
export const MINER_V5_OBS_DIM = MINER_V5_ORE_DATA_OFF + MINER_V5_MAX_ORES * MINER_V5_ORE_DIM; // 118
export const MINER_V5_TRUNK_IN = MINER_OBS_DIM + 4 * MINER_V5_SET_OUT; // 92

// v7 Comet-Hunter Attention-DeepSets: adds isComet + isSwarm to each of the top-6 asteroids (6->8, +24 B!)
export const MINER_V7_AST_DIM = 8;
export const MINER_V7_ORE_CNT_OFF = MINER_V5_AST_DATA_OFF + MINER_V5_MAX_ASTS * MINER_V7_AST_DIM; // 93
export const MINER_V7_ORE_DATA_OFF = MINER_V7_ORE_CNT_OFF + 1; // 94..129
export const MINER_V7_OBS_DIM = MINER_V7_ORE_DATA_OFF + MINER_V5_MAX_ORES * MINER_V5_ORE_DIM; // 130

export const MINER_HIDDEN1 = MINER_V2_H1;
export const MINER_HIDDEN2 = MINER_V2_H2;

export interface MinerMlpWeightsJson {
    version: number;
    trained: boolean;
    arch?: 'mlp_tanh' | 'res_silu_rmsnorm' | 'attn_deepsets_miner_v5' | 'attn_deepsets_miner_v7';
    obsDim: number;
    coreDim?: number;
    hidden1: number;
    hidden2: number;
    setH?: number;
    setOut?: number;
    actDim: number;
    scaleA1?: number;
    scaleA2?: number;
    scaleO1?: number;
    scaleO2?: number;
    scaleW1?: number;
    scaleW2?: number;
    scaleW3?: number;
    scaleWskip?: number;
    a1?: number[] | string;
    ab1?: number[];
    a2?: number[] | string;
    ab2?: number[];
    aa?: number[];
    aab?: number;
    o1?: number[] | string;
    ob1?: number[];
    o2?: number[] | string;
    ob2?: number[];
    oa?: number[];
    oab?: number;
    w1: number[] | string;
    b1: number[];
    w2: number[] | string;
    b2: number[];
    w3: number[] | string;
    b3: number[];
    wSkip?: number[] | string;
    meta?: Record<string, unknown>;
}

export interface MinerMlpRuntime {
    readonly version: number;
    readonly arch: 'mlp_tanh' | 'res_silu_rmsnorm' | 'attn_deepsets_miner_v5' | 'attn_deepsets_miner_v7';
    readonly trained: boolean;
    readonly obsDim: number;
    readonly w1: Float32Array;
    readonly b1: Float32Array;
    readonly w2: Float32Array;
    readonly b2: Float32Array;
    readonly w3: Float32Array;
    readonly b3: Float32Array;
    readonly wSkip?: Float32Array;
    readonly a1?: Float32Array;
    readonly ab1?: Float32Array;
    readonly a2?: Float32Array;
    readonly ab2?: Float32Array;
    readonly aa?: Float32Array;
    readonly aab?: number;
    readonly o1?: Float32Array;
    readonly ob1?: Float32Array;
    readonly o2?: Float32Array;
    readonly ob2?: Float32Array;
    readonly oa?: Float32Array;
    readonly oab?: number;
}

const M_B64_LUT = new Int16Array(128).fill(-1);
{
    const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';
    for (let i = 0; i < alphabet.length; i++) M_B64_LUT[alphabet.charCodeAt(i)] = i;
}

function decodeMinerBase64Int8(b64: string, scale: number): Float32Array {
    let pad = 0;
    if (b64.endsWith('==')) pad = 2;
    else if (b64.endsWith('=')) pad = 1;
    const nBytes = ((b64.length * 3) >>> 2) - pad;
    const out = new Float32Array(nBytes);
    let o = 0;
    for (let i = 0; i < b64.length; i += 4) {
        const c0 = M_B64_LUT[b64.charCodeAt(i)]!;
        const c1 = M_B64_LUT[b64.charCodeAt(i + 1)]!;
        const c2 = i + 2 < b64.length && b64.charCodeAt(i + 2) !== 61 ? M_B64_LUT[b64.charCodeAt(i + 2)]! : 0;
        const c3 = i + 3 < b64.length && b64.charCodeAt(i + 3) !== 61 ? M_B64_LUT[b64.charCodeAt(i + 3)]! : 0;
        const triple = (c0 << 18) | (c1 << 12) | (c2 << 6) | c3;
        if (o < nBytes) { const b = (triple >>> 16) & 0xff; out[o++] = (b > 127 ? b - 256 : b) * scale; }
        if (o < nBytes) { const b = (triple >>> 8) & 0xff; out[o++] = (b > 127 ? b - 256 : b) * scale; }
        if (o < nBytes) { const b = triple & 0xff; out[o++] = (b > 127 ? b - 256 : b) * scale; }
    }
    return out;
}

function decodeArr(values: readonly number[] | string, scale?: number): Float32Array {
    const s = scale ?? 1;
    if (typeof values === 'string') return decodeMinerBase64Int8(values, s);
    const out = new Float32Array(values.length);
    for (let i = 0; i < values.length; i++) {
        out[i] = values[i]! * s;
    }
    return out;
}

function minerWeightLen(values: readonly number[] | string | undefined): number {
    if (!values) return 0;
    if (typeof values === 'string') {
        let pad = 0;
        if (values.endsWith('==')) pad = 2;
        else if (values.endsWith('=')) pad = 1;
        return ((values.length * 3) >>> 2) - pad;
    }
    return values.length;
}

export function loadMinerWeights(json: MinerMlpWeightsJson): MinerMlpRuntime | undefined {
    if (!json || !json.trained || json.actDim !== MINER_ACT_DIM) return undefined;
    const isV5 = json.arch === 'attn_deepsets_miner_v5' && json.obsDim === MINER_V5_OBS_DIM;
    const isV7 = json.arch === 'attn_deepsets_miner_v7' && json.obsDim === MINER_V7_OBS_DIM;
    const expAstDim = isV7 ? MINER_V7_AST_DIM : MINER_V5_AST_DIM;
    if (
        (isV5 || isV7)
        && json.hidden1 === MINER_RES_H
        && json.hidden2 === MINER_RES_H
        && json.a1 && minerWeightLen(json.a1) === MINER_V5_SET_H * expAstDim
        && json.ab1 && json.ab1.length === MINER_V5_SET_H
        && json.a2 && minerWeightLen(json.a2) === MINER_V5_SET_OUT * MINER_V5_SET_H
        && json.ab2 && json.ab2.length === MINER_V5_SET_OUT
        && json.aa && json.aa.length === MINER_V5_SET_OUT
        && json.o1 && minerWeightLen(json.o1) === MINER_V5_SET_H * MINER_V5_ORE_DIM
        && json.ob1 && json.ob1.length === MINER_V5_SET_H
        && json.o2 && minerWeightLen(json.o2) === MINER_V5_SET_OUT * MINER_V5_SET_H
        && json.ob2 && json.ob2.length === MINER_V5_SET_OUT
        && json.oa && json.oa.length === MINER_V5_SET_OUT
        && minerWeightLen(json.w1) === MINER_RES_H * MINER_V5_TRUNK_IN
        && json.b1.length === MINER_RES_H
        && minerWeightLen(json.w2) === MINER_RES_H * MINER_RES_H
        && json.b2.length === MINER_RES_H
        && minerWeightLen(json.w3) === MINER_ACT_DIM * MINER_RES_H
        && json.b3.length === MINER_ACT_DIM
        && json.wSkip && minerWeightLen(json.wSkip) === MINER_ACT_DIM * MINER_OBS_DIM
    ) {
        return {
            version: json.version || (isV7 ? 7 : 5),
            arch: isV7 ? 'attn_deepsets_miner_v7' : 'attn_deepsets_miner_v5',
            trained: true,
            obsDim: isV7 ? MINER_V7_OBS_DIM : MINER_V5_OBS_DIM,
            a1: decodeArr(json.a1, json.scaleA1),
            ab1: decodeArr(json.ab1),
            a2: decodeArr(json.a2, json.scaleA2),
            ab2: decodeArr(json.ab2),
            aa: decodeArr(json.aa),
            aab: json.aab ?? 0,
            o1: decodeArr(json.o1, json.scaleO1),
            ob1: decodeArr(json.ob1),
            o2: decodeArr(json.o2, json.scaleO2),
            ob2: decodeArr(json.ob2),
            oa: decodeArr(json.oa),
            oab: json.oab ?? 0,
            w1: decodeArr(json.w1, json.scaleW1),
            b1: decodeArr(json.b1),
            w2: decodeArr(json.w2, json.scaleW2),
            b2: decodeArr(json.b2),
            w3: decodeArr(json.w3, json.scaleW3),
            b3: decodeArr(json.b3),
            wSkip: decodeArr(json.wSkip, json.scaleWskip),
        };
    }

    if (
        json.arch === 'res_silu_rmsnorm'
        && json.obsDim === MINER_OBS_DIM
        && json.hidden1 === MINER_RES_H
        && json.hidden2 === MINER_RES_H
        && minerWeightLen(json.w1) === MINER_RES_H * MINER_OBS_DIM
        && json.b1.length === MINER_RES_H
        && minerWeightLen(json.w2) === MINER_RES_H * MINER_RES_H
        && json.b2.length === MINER_RES_H
        && minerWeightLen(json.w3) === MINER_ACT_DIM * MINER_RES_H
        && json.b3.length === MINER_ACT_DIM
        && json.wSkip && minerWeightLen(json.wSkip) === MINER_ACT_DIM * MINER_OBS_DIM
    ) {
        return {
            version: json.version || 3,
            arch: 'res_silu_rmsnorm',
            trained: true,
            obsDim: MINER_OBS_DIM,
            w1: decodeArr(json.w1, json.scaleW1),
            b1: decodeArr(json.b1),
            w2: decodeArr(json.w2, json.scaleW2),
            b2: decodeArr(json.b2),
            w3: decodeArr(json.w3, json.scaleW3),
            b3: decodeArr(json.b3),
            wSkip: decodeArr(json.wSkip, json.scaleWskip),
        };
    }

    if (
        json.obsDim === MINER_V2_OBS_DIM
        && json.hidden1 === MINER_V2_H1
        && json.hidden2 === MINER_V2_H2
        && json.w1.length === MINER_V2_H1 * MINER_V2_OBS_DIM
        && json.b1.length === MINER_V2_H1
        && json.w2.length === MINER_V2_H2 * MINER_V2_H1
        && json.b2.length === MINER_V2_H2
        && json.w3.length === MINER_ACT_DIM * MINER_V2_H2
        && json.b3.length === MINER_ACT_DIM
    ) {
        return {
            version: json.version || 2,
            arch: 'mlp_tanh',
            trained: true,
            obsDim: MINER_V2_OBS_DIM,
            w1: decodeArr(json.w1, json.scaleW1),
            b1: decodeArr(json.b1),
            w2: decodeArr(json.w2, json.scaleW2),
            b2: decodeArr(json.b2),
            w3: decodeArr(json.w3, json.scaleW3),
            b3: decodeArr(json.b3),
        };
    }
    return undefined;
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

export function getActiveMinerArch(): MinerMlpRuntime['arch'] | undefined {
    return activeMinerWeights?.arch;
}

const SCRATCH_M_H1 = new Float32Array(MINER_RES_H);
const SCRATCH_M_H2 = new Float32Array(MINER_RES_H);
const SCRATCH_MV5_SET_H = new Float32Array(MINER_V5_SET_H);
const SCRATCH_MV5_EMB = new Float32Array(Math.max(MINER_V5_MAX_ASTS, MINER_V5_MAX_ORES) * MINER_V5_SET_OUT);
const SCRATCH_MV5_LOGIT = new Float32Array(Math.max(MINER_V5_MAX_ASTS, MINER_V5_MAX_ORES));
const SCRATCH_MV5_TRUNK = new Float32Array(MINER_V5_TRUNK_IN);
export const SCRATCH_MINER_OBS = new Float32Array(MINER_OBS_DIM);
export const SCRATCH_MINER_V5_OBS = new Float32Array(MINER_V5_OBS_DIM);
export const SCRATCH_MINER_V7_OBS = new Float32Array(MINER_V7_OBS_DIM);
export const SCRATCH_MINER_ACT = new Float32Array(MINER_ACT_DIM);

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

function poolMinerV5Set(
    obs: Float32Array,
    cntOff: number,
    dataOff: number,
    maxN: number,
    featDim: number,
    w1: Float32Array,
    b1: Float32Array,
    w2: Float32Array,
    b2: Float32Array,
    wa: Float32Array,
    ba: number,
    outOff: number,
): void {
    const raw = obs[cntOff]!;
    const cnt = raw <= 0 ? 0 : (raw >= maxN ? maxN : (raw | 0));
    const maxOut = outOff;
    const attnOut = outOff + MINER_V5_SET_OUT;
    if (cnt === 0) {
        for (let k = 0; k < 2 * MINER_V5_SET_OUT; k++) SCRATCH_MV5_TRUNK[maxOut + k] = 0;
        return;
    }
    for (let k = 0; k < MINER_V5_SET_OUT; k++) {
        SCRATCH_MV5_TRUNK[maxOut + k] = -1e9;
        SCRATCH_MV5_TRUNK[attnOut + k] = 0;
    }
    let maxL = -1e9;
    for (let n = 0; n < cnt; n++) {
        const base = dataOff + n * featDim;
        for (let i = 0; i < MINER_V5_SET_H; i++) {
            let s = b1[i]!;
            const off = i * featDim;
            for (let j = 0; j < featDim; j++) s += w1[off + j]! * obs[base + j]!;
            SCRATCH_MV5_SET_H[i] = fastSiLU(s);
        }
        let aScore = ba;
        const eBase = n * MINER_V5_SET_OUT;
        for (let i = 0; i < MINER_V5_SET_OUT; i++) {
            let s = b2[i]!;
            const off = i * MINER_V5_SET_H;
            for (let j = 0; j < MINER_V5_SET_H; j++) s += w2[off + j]! * SCRATCH_MV5_SET_H[j]!;
            const v = fastSiLU(s);
            SCRATCH_MV5_EMB[eBase + i] = v;
            if (v > SCRATCH_MV5_TRUNK[maxOut + i]!) SCRATCH_MV5_TRUNK[maxOut + i] = v;
            aScore += wa[i]! * v;
        }
        SCRATCH_MV5_LOGIT[n] = aScore;
        if (aScore > maxL) maxL = aScore;
    }
    let wSum = 0;
    for (let n = 0; n < cnt; n++) {
        const ew = Math.exp(SCRATCH_MV5_LOGIT[n]! - maxL);
        SCRATCH_MV5_LOGIT[n] = ew;
        wSum += ew;
    }
    const inv = wSum > 1e-12 ? 1 / wSum : 1 / cnt;
    for (let n = 0; n < cnt; n++) {
        const wn = SCRATCH_MV5_LOGIT[n]! * inv;
        const eBase = n * MINER_V5_SET_OUT;
        for (let k = 0; k < MINER_V5_SET_OUT; k++) {
            SCRATCH_MV5_TRUNK[attnOut + k] = SCRATCH_MV5_TRUNK[attnOut + k]! + wn * SCRATCH_MV5_EMB[eBase + k]!;
        }
    }
}

export function evalMinerPolicy(
    obs: Float32Array,
    outActions: Float32Array,
    weights: MinerMlpRuntime | undefined = activeMinerWeights,
): boolean {
    if (!weights) return false;
    if (weights.arch === 'attn_deepsets_miner_v5' || weights.arch === 'attn_deepsets_miner_v7') {
        const isV7 = weights.arch === 'attn_deepsets_miner_v7';
        const astDim = isV7 ? MINER_V7_AST_DIM : MINER_V5_AST_DIM;
        const oreCntOff = isV7 ? MINER_V7_ORE_CNT_OFF : MINER_V5_ORE_CNT_OFF;
        const oreDataOff = isV7 ? MINER_V7_ORE_DATA_OFF : MINER_V5_ORE_DATA_OFF;
        const { w1, b1, w2, b2, w3, b3, wSkip } = weights;
        for (let i = 0; i < MINER_OBS_DIM; i++) SCRATCH_MV5_TRUNK[i] = obs[i]!;
        poolMinerV5Set(
            obs, MINER_V5_AST_CNT_OFF, MINER_V5_AST_DATA_OFF, MINER_V5_MAX_ASTS, astDim,
            weights.a1!, weights.ab1!, weights.a2!, weights.ab2!, weights.aa!, weights.aab ?? 0,
            MINER_OBS_DIM,
        );
        poolMinerV5Set(
            obs, oreCntOff, oreDataOff, MINER_V5_MAX_ORES, MINER_V5_ORE_DIM,
            weights.o1!, weights.ob1!, weights.o2!, weights.ob2!, weights.oa!, weights.oab ?? 0,
            MINER_OBS_DIM + 2 * MINER_V5_SET_OUT,
        );
        const H = MINER_RES_H;
        const T = MINER_V5_TRUNK_IN;
        for (let i = 0; i < H; i++) {
            let s0 = b1[i]!, s1 = 0, s2 = 0, s3 = 0;
            const off = i * T;
            for (let j = 0; j < T; j += 4) {
                s0 += w1[off + j]! * SCRATCH_MV5_TRUNK[j]!;
                s1 += w1[off + j + 1]! * SCRATCH_MV5_TRUNK[j + 1]!;
                s2 += w1[off + j + 2]! * SCRATCH_MV5_TRUNK[j + 2]!;
                s3 += w1[off + j + 3]! * SCRATCH_MV5_TRUNK[j + 3]!;
            }
            SCRATCH_M_H1[i] = s0 + s1 + s2 + s3;
        }
        rmsNormSiLUInPlace(SCRATCH_M_H1, H);
        for (let i = 0; i < H; i++) {
            let s0 = b2[i]!, s1 = 0, s2 = 0, s3 = 0;
            const off = i * H;
            for (let j = 0; j < H; j += 4) {
                s0 += w2[off + j]! * SCRATCH_M_H1[j]!;
                s1 += w2[off + j + 1]! * SCRATCH_M_H1[j + 1]!;
                s2 += w2[off + j + 2]! * SCRATCH_M_H1[j + 2]!;
                s3 += w2[off + j + 3]! * SCRATCH_M_H1[j + 3]!;
            }
            SCRATCH_M_H2[i] = s0 + s1 + s2 + s3;
        }
        rmsNormSiLUInPlace(SCRATCH_M_H2, H);
        for (let i = 0; i < H; i++) SCRATCH_M_H2[i] = SCRATCH_M_H1[i]! + SCRATCH_M_H2[i]!;
        const wSk = wSkip!;
        for (let i = 0; i < MINER_ACT_DIM; i++) {
            let s0 = b3[i]!, s1 = 0, s2 = 0, s3 = 0;
            const offH = i * H;
            for (let j = 0; j < H; j += 4) {
                s0 += w3[offH + j]! * SCRATCH_M_H2[j]!;
                s1 += w3[offH + j + 1]! * SCRATCH_M_H2[j + 1]!;
                s2 += w3[offH + j + 2]! * SCRATCH_M_H2[j + 2]!;
                s3 += w3[offH + j + 3]! * SCRATCH_M_H2[j + 3]!;
            }
            const offX = i * MINER_OBS_DIM;
            for (let j = 0; j < MINER_OBS_DIM; j += 4) {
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
    if (weights.arch === 'res_silu_rmsnorm') {
        const { w1, b1, w2, b2, w3, b3, wSkip } = weights;
        const H = MINER_RES_H;
        const D = MINER_OBS_DIM;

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
            SCRATCH_M_H1[i] = s0 + s1 + s2 + s3;
        }
        rmsNormSiLUInPlace(SCRATCH_M_H1, H);

        for (let i = 0; i < H; i++) {
            let s0 = b2[i]!;
            let s1 = 0;
            let s2 = 0;
            let s3 = 0;
            const off = i * H;
            for (let j = 0; j < H; j += 4) {
                s0 += w2[off + j]! * SCRATCH_M_H1[j]!;
                s1 += w2[off + j + 1]! * SCRATCH_M_H1[j + 1]!;
                s2 += w2[off + j + 2]! * SCRATCH_M_H1[j + 2]!;
                s3 += w2[off + j + 3]! * SCRATCH_M_H1[j + 3]!;
            }
            SCRATCH_M_H2[i] = s0 + s1 + s2 + s3;
        }
        rmsNormSiLUInPlace(SCRATCH_M_H2, H);
        for (let i = 0; i < H; i++) {
            SCRATCH_M_H2[i] = SCRATCH_M_H1[i]! + SCRATCH_M_H2[i]!;
        }

        const wSk = wSkip!;
        for (let i = 0; i < MINER_ACT_DIM; i++) {
            let s0 = b3[i]!;
            let s1 = 0;
            let s2 = 0;
            let s3 = 0;
            const offH = i * H;
            for (let j = 0; j < H; j += 4) {
                s0 += w3[offH + j]! * SCRATCH_M_H2[j]!;
                s1 += w3[offH + j + 1]! * SCRATCH_M_H2[j + 1]!;
                s2 += w3[offH + j + 2]! * SCRATCH_M_H2[j + 2]!;
                s3 += w3[offH + j + 3]! * SCRATCH_M_H2[j + 3]!;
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

    // Legacy v2 2-layer tanh MLP (36 -> 64 -> 32 -> 4)
    const { w1, b1, w2, b2, w3, b3 } = weights;
    for (let i = 0; i < MINER_V2_H1; i++) {
        let s0 = b1[i]!;
        let s1 = 0;
        let s2 = 0;
        let s3 = 0;
        const off = i * MINER_V2_OBS_DIM;
        for (let j = 0; j < MINER_V2_OBS_DIM; j += 4) {
            s0 += w1[off + j]! * obs[j]!;
            s1 += w1[off + j + 1]! * obs[j + 1]!;
            s2 += w1[off + j + 2]! * obs[j + 2]!;
            s3 += w1[off + j + 3]! * obs[j + 3]!;
        }
        SCRATCH_M_H1[i] = Math.tanh(s0 + s1 + s2 + s3);
    }

    for (let i = 0; i < MINER_V2_H2; i++) {
        let s0 = b2[i]!;
        let s1 = 0;
        let s2 = 0;
        let s3 = 0;
        const off = i * MINER_V2_H1;
        for (let j = 0; j < MINER_V2_H1; j += 4) {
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
        const off = i * MINER_V2_H2;
        for (let j = 0; j < MINER_V2_H2; j += 4) {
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
    primaryShotSpeed?: number;
    hasAsteroid: boolean;
    astX: number; astY: number; astVx: number; astVy: number; astHpRatio: number;
    hasAsteroid2: boolean;
    ast2X: number; ast2Y: number;
    oreCount: number;
    oreX0: number; oreY0: number; oreVx0: number; oreVy0: number; oreVal0: number;
    oreX1: number; oreY1: number; oreVx1: number; oreVy1: number; oreVal1: number;
    hasThreat: boolean;
    threatX: number; threatY: number; threatRelRating: number;
    threatVx?: number; threatVy?: number;
}

export function buildMinerObservation(
    input: MinerObsInput,
    outObs: Float32Array = SCRATCH_MINER_OBS,
): Float32Array {
    const theta = input.selfRotationRad;
    const sinT = Math.sin(theta);
    const cosT = Math.cos(theta);
    const maxV = Math.max(25, input.selfMaxVelocity);
    const invMaxV = 1 / maxV;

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

    // 3. Target Asteroid (10..15) + exact intercept lead (36..37)
    let astLeadX = 0;
    let astLeadY = 1;
    if (input.hasAsteroid) {
        const dx = wrappedDelta(input.selfX, input.astX);
        const dy = wrappedDelta(input.selfY, input.astY);
        const dist = Math.hypot(dx, dy);
        const invDist = dist > 1e-4 ? 1 / dist : 0;
        const dvx = input.astVx - input.selfVx;
        const dvy = input.astVy - input.selfVy;
        const rx = dx * cosT + dy * sinT;
        const ry = dx * sinT - dy * cosT;
        const rvx = dvx * cosT + dvy * sinT;
        const rvy = dvx * sinT - dvy * cosT;
        outObs[10] = dist > 1e-4 ? clamp(rx * invDist, -1, 1) : 0;
        outObs[11] = dist > 1e-4 ? clamp(ry * invDist, -1, 1) : 1;
        outObs[12] = clamp(dist / 900, 0, 1.5);
        outObs[13] = clamp(rvx / 250, -1, 1);
        outObs[14] = clamp(rvy / 250, -1, 1);
        outObs[15] = clamp(input.astHpRatio, 0, 1);

        const shotSpd = Math.max(250, input.primaryShotSpeed ?? 820);
        const tFlight = Math.min(2.0, dist / shotSpd);
        const lx = rx + rvx * tFlight;
        const ly = ry + rvy * tFlight;
        const lLen = Math.hypot(lx, ly);
        if (lLen > 1e-4) {
            astLeadX = clamp(lx / lLen, -1, 1);
            astLeadY = clamp(ly / lLen, -1, 1);
        }
    } else {
        outObs[10] = 0; outObs[11] = 0; outObs[12] = 1;
        outObs[13] = 0; outObs[14] = 0; outObs[15] = 0;
        astLeadX = 0; astLeadY = 0;
    }

    // 4. 2nd nearest asteroid lookahead (16..18)
    let ast2DirX = 0;
    let ast2DirY = 0;
    if (input.hasAsteroid2) {
        const dx2 = wrappedDelta(input.selfX, input.ast2X);
        const dy2 = wrappedDelta(input.selfY, input.ast2Y);
        const dist2 = Math.hypot(dx2, dy2);
        const inv2 = dist2 > 1e-4 ? 1 / dist2 : 0;
        ast2DirX = dist2 > 1e-4 ? clamp((dx2 * cosT + dy2 * sinT) * inv2, -1, 1) : 0;
        ast2DirY = dist2 > 1e-4 ? clamp((dx2 * sinT - dy2 * cosT) * inv2, -1, 1) : 1;
        outObs[16] = ast2DirX;
        outObs[17] = ast2DirY;
        outObs[18] = clamp(dist2 / 1_200, 0, 1.5);
    } else {
        outObs[16] = 0; outObs[17] = 0; outObs[18] = 1;
    }

    // 5. Top 2 floating ore chunks (19..28)
    let ore0Ex = 0;
    let ore0Ey = 0;
    let ore0DistNorm = 1;
    let oreChainX = 0;
    let oreChainY = 0;
    if (input.oreCount >= 1) {
        const dx = wrappedDelta(input.selfX, input.oreX0);
        const dy = wrappedDelta(input.selfY, input.oreY0);
        const dvx = input.oreVx0 - input.selfVx;
        const dvy = input.oreVy0 - input.selfVy;
        ore0Ex = dx * cosT + dy * sinT;
        ore0Ey = dx * sinT - dy * cosT;
        ore0DistNorm = clamp(Math.hypot(dx, dy) / 650, 0, 1);
        outObs[19] = clamp(ore0Ex / 650, -1, 1);
        outObs[20] = clamp(ore0Ey / 650, -1, 1);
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
        const ore1Ex = dx * cosT + dy * sinT;
        const ore1Ey = dx * sinT - dy * cosT;
        outObs[24] = clamp(ore1Ex / 650, -1, 1);
        outObs[25] = clamp(ore1Ey / 650, -1, 1);
        outObs[26] = clamp((dvx * cosT + dvy * sinT) / 250, -1, 1);
        outObs[27] = clamp((dvx * sinT - dvy * cosT) / 250, -1, 1);
        outObs[28] = clamp(input.oreVal1, -1, 1);
        const cx = ore1Ex - ore0Ex;
        const cy = ore1Ey - ore0Ey;
        const cLen = Math.hypot(cx, cy);
        if (cLen > 1e-4) {
            oreChainX = clamp(cx / cLen, -1, 1);
            oreChainY = clamp(cy / cLen, -1, 1);
        }
    } else {
        outObs[24] = 0; outObs[25] = 0; outObs[26] = 0; outObs[27] = 0; outObs[28] = 0;
    }

    // 6. Nearest rival/threat ship (29..31)
    let threatClosing = 0;
    if (input.hasThreat) {
        const dx = wrappedDelta(input.selfX, input.threatX);
        const dy = wrappedDelta(input.selfY, input.threatY);
        const tDist = Math.hypot(dx, dy);
        outObs[29] = clamp((dx * cosT + dy * sinT) / 1_000, -1, 1);
        outObs[30] = clamp((dx * sinT - dy * cosT) / 1_000, -1, 1);
        outObs[31] = clamp(input.threatRelRating, -1, 1);
        if (tDist > 1e-4 && input.threatVx !== undefined && input.threatVy !== undefined) {
            const rvx = input.threatVx - input.selfVx;
            const rvy = input.threatVy - input.selfVy;
            threatClosing = clamp(-(dx * rvx + dy * rvy) / (tDist * 250), -1, 1);
        }
    } else {
        outObs[29] = 0; outObs[30] = 0; outObs[31] = 0;
    }

    // 7. Mega-System hazards (32..35)
    const rOrig = Math.hypot(input.selfX, input.selfY);
    let toStarX = 0;
    let toStarY = -1;
    if (rOrig > 1e-4) {
        toStarX = -input.selfX / rOrig;
        toStarY = -input.selfY / rOrig;
        outObs[32] = clamp(toStarX * cosT + toStarY * sinT, -1, 1);
        outObs[33] = clamp(toStarX * sinT - toStarY * cosT, -1, 1);
    } else {
        outObs[32] = 0;
        outObs[33] = 1;
    }
    outObs[34] = clamp((950 - rOrig) / (950 - MEGA_STAR_CORONA_RADIUS), 0, 1);
    outObs[35] = clamp((rOrig - 3_400) / (MEGA_SAFE_RADIUS - 3_400), 0, 1);

    // 8. v3 Asteroid intercept lead, chain geometry & hazard velocity (36..43)
    if (outObs.length >= MINER_OBS_DIM) {
        outObs[36] = astLeadX;
        outObs[37] = astLeadY;
        outObs[38] = input.hasAsteroid2 ? ast2DirY : 0;
        outObs[39] = ore0DistNorm;
        outObs[40] = oreChainX;
        outObs[41] = oreChainY;
        outObs[42] = clamp((input.selfVx * toStarX + input.selfVy * toStarY) * invMaxV, -1, 1);
        outObs[43] = threatClosing;
    }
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
    const fire = actions[3]! >= 0.5;

    if (brake) {
        movement.turnTo = null;
        movement.turnBack = true;
        const speedSq = movement.velocity.x * movement.velocity.x
            + movement.velocity.y * movement.velocity.y;
        if (speedSq > 16) {
            const speed = Math.sqrt(speedSq);
            const noseX = Math.sin(movement.rotation.angle);
            const noseY = -Math.cos(movement.rotation.angle);
            const dotRetro = -(noseX * movement.velocity.x + noseY * movement.velocity.y) / speed;
            movement.accelerating = dotRetro > 0.65 ? 1 : 0;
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

    if (!weapons) return;
    for (const [wId, wState] of weapons) {
        if (wState.count <= 0) {
            if (wState.firing) wState.firing = false;
            continue;
        }
        const wData = gameData.data.Weapon.getCached(wId);
        if (!wData || wData.type === 'BayWeaponData') {
            if (wState.firing) wState.firing = false;
            continue;
        }
        const guidance = 'guidance' in wData ? wData.guidance : undefined;
        if (guidance === 'pointDefense' || guidance === 'pointDefenseBeam') {
            continue;
        }
        if (wData.fireGroup === 'secondary') {
            if (wState.firing) wState.firing = false;
            continue;
        }
        if (wState.target !== asteroidUuid) {
            wState.target = asteroidUuid;
        }
        const range = weaponRange(wData);
        const inRange = range === undefined || asteroidDist <= range * 1.05;
        const nextFiring = Boolean(fire && asteroidUuid && inRange);
        if (wState.firing !== nextFiring) {
            wState.firing = nextFiring;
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
