import { GameDataInterface } from 'novadatainterface/GameDataInterface';
import { OutfitData } from 'novadatainterface/OutfitData';
import { ShipData } from 'novadatainterface/ShipData';
import { effectiveArenaOutfitPrice } from '../conquest_cargo';
import rawMacroWeights from './macro_policy_mlp_weights.json';
import rawMacroV3Weights from './macro_policy_v3_weights.json';

export const MACRO_MODE_V2_OBS_DIM = 38;
export const MACRO_MODE_V2_H1 = 64;
export const MACRO_MODE_V2_H2 = 32;

export const MACRO_MODE_OBS_DIM = 44;
export const MACRO_MODE_V9_OBS_DIM = 48;
export const MACRO_MODE_RES_H = 64;
export const MACRO_MODE_H1 = MACRO_MODE_V2_H1;
export const MACRO_MODE_H2 = MACRO_MODE_V2_H2;
export const MACRO_MODE_ACT_DIM = 7;

export const DOCK_WAIT_V2_OBS_DIM = 10;
export const DOCK_WAIT_OBS_DIM = 12;
export const DOCK_WAIT_H1 = 32;

export const SHOPPER_V2_FEAT_DIM = 16;
export const SHOPPER_V2_H1 = 32;
export const SHOPPER_FEAT_DIM = 18;
export const SHOPPER_V3_H1 = 40;
export const SHOPPER_H1 = SHOPPER_V2_H1;

export const enum MacroModeAction {
    MINE_SAFE = 0,
    MINE_RICH = 1,
    SCOOP_LOOT = 2,
    HARVEST_PLANET = 3,
    HAUL_DOCK = 4,
    ATTACK_OPPORTUNITY = 5,
    RETREAT_DOCK = 6,
}

export interface MacroPolicyWeightsJson {
    version: number;
    trained: boolean;
    arch?: 'mlp_tanh' | 'res_silu_rmsnorm';
    mode: {
        obsDim: number;
        h1: number;
        h2: number;
        actDim: number;
        w1: number[] | string; b1: number[];
        w2: number[] | string; b2: number[];
        w3: number[] | string; b3: number[];
        wSkip?: number[] | string;
        scaleW1?: number; scaleW2?: number; scaleW3?: number; scaleWskip?: number;
    };
    dock: {
        obsDim: number;
        h1: number;
        w1: number[] | string; b1: number[];
        w2: number[] | string; b2: number[];
        scaleW1?: number; scaleW2?: number;
    };
    shopper: {
        featDim: number;
        h1: number;
        w1: number[] | string; b1: number[];
        w2: number[] | string; b2: number[];
        scaleW1?: number; scaleW2?: number;
    };
    meta?: Record<string, unknown>;
}

export interface MacroPolicyRuntime {
    readonly version: number;
    readonly arch: 'mlp_tanh' | 'res_silu_rmsnorm';
    readonly trained: boolean;
    readonly modeObsDim: number;
    readonly dockObsDim: number;
    readonly shopFeatDim: number;
    readonly shopH1: number;
    readonly modeW1: Float32Array; readonly modeB1: Float32Array;
    readonly modeW2: Float32Array; readonly modeB2: Float32Array;
    readonly modeW3: Float32Array; readonly modeB3: Float32Array;
    readonly modeWSkip?: Float32Array;
    readonly dockW1: Float32Array; readonly dockB1: Float32Array;
    readonly dockW2: Float32Array; readonly dockB2: Float32Array;
    readonly shopW1: Float32Array; readonly shopB1: Float32Array;
    readonly shopW2: Float32Array; readonly shopB2: Float32Array;
}

const P_B64_LUT = new Int16Array(128).fill(-1);
{
    const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';
    for (let i = 0; i < alphabet.length; i++) P_B64_LUT[alphabet.charCodeAt(i)] = i;
}

function decodeMacroBase64Int8(b64: string, scale: number): Float32Array {
    let pad = 0;
    if (b64.endsWith('==')) pad = 2;
    else if (b64.endsWith('=')) pad = 1;
    const nBytes = ((b64.length * 3) >>> 2) - pad;
    const out = new Float32Array(nBytes);
    let o = 0;
    for (let i = 0; i < b64.length; i += 4) {
        const c0 = P_B64_LUT[b64.charCodeAt(i)]!;
        const c1 = P_B64_LUT[b64.charCodeAt(i + 1)]!;
        const c2 = i + 2 < b64.length && b64.charCodeAt(i + 2) !== 61 ? P_B64_LUT[b64.charCodeAt(i + 2)]! : 0;
        const c3 = i + 3 < b64.length && b64.charCodeAt(i + 3) !== 61 ? P_B64_LUT[b64.charCodeAt(i + 3)]! : 0;
        const triple = (c0 << 18) | (c1 << 12) | (c2 << 6) | c3;
        if (o < nBytes) { const b = (triple >>> 16) & 0xff; out[o++] = (b > 127 ? b - 256 : b) * scale; }
        if (o < nBytes) { const b = (triple >>> 8) & 0xff; out[o++] = (b > 127 ? b - 256 : b) * scale; }
        if (o < nBytes) { const b = triple & 0xff; out[o++] = (b > 127 ? b - 256 : b) * scale; }
    }
    return out;
}

function decodeArr(values: readonly number[] | string, scale?: number): Float32Array {
    const s = scale ?? 1;
    if (typeof values === 'string') return decodeMacroBase64Int8(values, s);
    const out = new Float32Array(values.length);
    for (let i = 0; i < values.length; i++) {
        out[i] = values[i]! * s;
    }
    return out;
}

function macroWeightLen(values: readonly number[] | string | undefined): number {
    if (!values) return 0;
    if (typeof values === 'string') {
        let pad = 0;
        if (values.endsWith('==')) pad = 2;
        else if (values.endsWith('=')) pad = 1;
        return ((values.length * 3) >>> 2) - pad;
    }
    return values.length;
}

export function loadMacroPolicyWeights(
    json: MacroPolicyWeightsJson,
): MacroPolicyRuntime | undefined {
    if (!json || !json.trained) return undefined;
    const { mode, dock, shopper } = json;
    if (!mode || !dock || !shopper) return undefined;

    // v3/v9 Residual + RMSNorm + SiLU + LinearSkip (supports 44-float v3-v8 and 48-float v9 Market-Arbitrage!)
    const modeObsDim = mode.obsDim;
    if (
        json.arch === 'res_silu_rmsnorm'
        && (modeObsDim === MACRO_MODE_OBS_DIM || modeObsDim === MACRO_MODE_V9_OBS_DIM)
        && mode.h1 === MACRO_MODE_RES_H
        && mode.h2 === MACRO_MODE_RES_H
        && mode.actDim === MACRO_MODE_ACT_DIM
        && macroWeightLen(mode.w1) === MACRO_MODE_RES_H * modeObsDim
        && mode.b1.length === MACRO_MODE_RES_H
        && macroWeightLen(mode.w2) === MACRO_MODE_RES_H * MACRO_MODE_RES_H
        && mode.b2.length === MACRO_MODE_RES_H
        && macroWeightLen(mode.w3) === MACRO_MODE_ACT_DIM * MACRO_MODE_RES_H
        && mode.b3.length === MACRO_MODE_ACT_DIM
        && mode.wSkip && macroWeightLen(mode.wSkip) === MACRO_MODE_ACT_DIM * modeObsDim
        && dock.obsDim === DOCK_WAIT_OBS_DIM
        && dock.h1 === DOCK_WAIT_H1
        && macroWeightLen(dock.w1) === DOCK_WAIT_H1 * DOCK_WAIT_OBS_DIM
        && dock.b1.length === DOCK_WAIT_H1
        && macroWeightLen(dock.w2) === DOCK_WAIT_H1
        && dock.b2.length === 1
        && shopper.featDim === SHOPPER_FEAT_DIM
        && shopper.h1 === SHOPPER_V3_H1
        && macroWeightLen(shopper.w1) === SHOPPER_V3_H1 * SHOPPER_FEAT_DIM
        && shopper.b1.length === SHOPPER_V3_H1
        && macroWeightLen(shopper.w2) === SHOPPER_V3_H1
        && shopper.b2.length === 1
    ) {
        return {
            version: json.version || (modeObsDim === MACRO_MODE_V9_OBS_DIM ? 9 : 3),
            arch: 'res_silu_rmsnorm',
            trained: true,
            modeObsDim,
            dockObsDim: DOCK_WAIT_OBS_DIM,
            shopFeatDim: SHOPPER_FEAT_DIM,
            shopH1: SHOPPER_V3_H1,
            modeW1: decodeArr(mode.w1, mode.scaleW1),
            modeB1: decodeArr(mode.b1),
            modeW2: decodeArr(mode.w2, mode.scaleW2),
            modeB2: decodeArr(mode.b2),
            modeW3: decodeArr(mode.w3, mode.scaleW3),
            modeB3: decodeArr(mode.b3),
            modeWSkip: decodeArr(mode.wSkip, mode.scaleWskip),
            dockW1: decodeArr(dock.w1, dock.scaleW1),
            dockB1: decodeArr(dock.b1),
            dockW2: decodeArr(dock.w2, dock.scaleW2),
            dockB2: decodeArr(dock.b2),
            shopW1: decodeArr(shopper.w1, shopper.scaleW1),
            shopB1: decodeArr(shopper.b1),
            shopW2: decodeArr(shopper.w2, shopper.scaleW2),
            shopB2: decodeArr(shopper.b2),
        };
    }

    // Legacy v2 tanh MLP
    if (
        mode.obsDim === MACRO_MODE_V2_OBS_DIM
        && mode.h1 === MACRO_MODE_V2_H1
        && mode.h2 === MACRO_MODE_V2_H2
        && mode.actDim === MACRO_MODE_ACT_DIM
        && mode.w1.length === MACRO_MODE_V2_H1 * MACRO_MODE_V2_OBS_DIM
        && mode.b1.length === MACRO_MODE_V2_H1
        && mode.w2.length === MACRO_MODE_V2_H2 * MACRO_MODE_V2_H1
        && mode.b2.length === MACRO_MODE_V2_H2
        && mode.w3.length === MACRO_MODE_ACT_DIM * MACRO_MODE_V2_H2
        && mode.b3.length === MACRO_MODE_ACT_DIM
        && dock.obsDim === DOCK_WAIT_V2_OBS_DIM
        && dock.h1 === DOCK_WAIT_H1
        && dock.w1.length === DOCK_WAIT_H1 * DOCK_WAIT_V2_OBS_DIM
        && dock.b1.length === DOCK_WAIT_H1
        && dock.w2.length === DOCK_WAIT_H1
        && dock.b2.length === 1
        && shopper.featDim === SHOPPER_V2_FEAT_DIM
        && shopper.h1 === SHOPPER_V2_H1
        && shopper.w1.length === SHOPPER_V2_H1 * SHOPPER_V2_FEAT_DIM
        && shopper.b1.length === SHOPPER_V2_H1
        && shopper.w2.length === SHOPPER_V2_H1
        && shopper.b2.length === 1
    ) {
        return {
            version: json.version || 2,
            arch: 'mlp_tanh',
            trained: true,
            modeObsDim: MACRO_MODE_V2_OBS_DIM,
            dockObsDim: DOCK_WAIT_V2_OBS_DIM,
            shopFeatDim: SHOPPER_V2_FEAT_DIM,
            shopH1: SHOPPER_V2_H1,
            modeW1: decodeArr(mode.w1, mode.scaleW1),
            modeB1: decodeArr(mode.b1),
            modeW2: decodeArr(mode.w2, mode.scaleW2),
            modeB2: decodeArr(mode.b2),
            modeW3: decodeArr(mode.w3, mode.scaleW3),
            modeB3: decodeArr(mode.b3),
            dockW1: decodeArr(dock.w1, dock.scaleW1),
            dockB1: decodeArr(dock.b1),
            dockW2: decodeArr(dock.w2, dock.scaleW2),
            dockB2: decodeArr(dock.b2),
            shopW1: decodeArr(shopper.w1, shopper.scaleW1),
            shopB1: decodeArr(shopper.b1),
            shopW2: decodeArr(shopper.w2, shopper.scaleW2),
            shopB2: decodeArr(shopper.b2),
        };
    }
    return undefined;
}

export interface MacroTrainingHook {
    onModeDecision?: (
        botId: string | undefined,
        obs: Float32Array,
        validMask: number,
        logits: Float32Array,
    ) => MacroModeAction;
    onDockDecision?: (
        botId: string | undefined,
        dockObs: Float32Array,
        logit: number,
    ) => number;
    onShopDecision?: (
        botId: string | undefined,
        candidateFeats: Float32Array[],
        scores: number[],
    ) => number;
}

let macroTrainingHook: MacroTrainingHook | undefined;

export function setMacroTrainingHook(hook: MacroTrainingHook | undefined): void {
    macroTrainingHook = hook;
}

let activeMacroWeights: MacroPolicyRuntime | undefined = loadMacroPolicyWeights(
    rawMacroWeights as unknown as MacroPolicyWeightsJson,
);
let v3MacroWeights: MacroPolicyRuntime | undefined = loadMacroPolicyWeights(
    rawMacroV3Weights as unknown as MacroPolicyWeightsJson,
);

export function setMacroPolicyWeights(weights: MacroPolicyRuntime | undefined): void {
    activeMacroWeights = weights;
}

export function setMacroV3Weights(weights: MacroPolicyRuntime | undefined): void {
    v3MacroWeights = weights;
}

export function getMacroPolicyWeights(): MacroPolicyRuntime | undefined {
    return activeMacroWeights;
}

export function getMacroV3Weights(): MacroPolicyRuntime | undefined {
    return v3MacroWeights;
}

export function hasTrainedMacroPolicyWeights(): boolean {
    return Boolean(activeMacroWeights?.trained);
}

export function hasTrainedMacroV3Weights(): boolean {
    return Boolean(v3MacroWeights?.trained);
}

const SCRATCH_MODE_H1 = new Float32Array(MACRO_MODE_RES_H);
const SCRATCH_MODE_H2 = new Float32Array(MACRO_MODE_RES_H);
const SCRATCH_MODE_LOGITS = new Float32Array(MACRO_MODE_ACT_DIM);
const SCRATCH_DOCK_H1 = new Float32Array(DOCK_WAIT_H1);
const SCRATCH_SHOP_H1 = new Float32Array(SHOPPER_V3_H1);

export const SCRATCH_MACRO_OBS = new Float32Array(MACRO_MODE_OBS_DIM);
export const SCRATCH_MACRO_V9_OBS = new Float32Array(MACRO_MODE_V9_OBS_DIM);
export const SCRATCH_DOCK_OBS = new Float32Array(DOCK_WAIT_OBS_DIM);
export const SCRATCH_SHOP_FEAT = new Float32Array(SHOPPER_FEAT_DIM);

function clamp(v: number, lo: number, hi: number): number {
    return v < lo ? lo : v > hi ? hi : v;
}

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

export function evalMacroModePolicy(
    obs: Float32Array,
    validMask = 0x7f,
    weights: MacroPolicyRuntime | undefined = activeMacroWeights,
    botId?: string,
): MacroModeAction | -1 {
    if (!weights) return -1;
    const { modeW1, modeB1, modeW2, modeB2, modeW3, modeB3 } = weights;

    let bestAct = MacroModeAction.MINE_SAFE;
    let bestLogit = -Infinity;

    if (weights.arch === 'res_silu_rmsnorm') {
        const H = MACRO_MODE_RES_H;
        const D = weights.modeObsDim;
        if (obs.length < D) return -1;
        for (let i = 0; i < H; i++) {
            let s0 = modeB1[i]!;
            let s1 = 0;
            let s2 = 0;
            let s3 = 0;
            const off = i * D;
            for (let j = 0; j < D; j += 4) {
                s0 += modeW1[off + j]! * obs[j]!;
                s1 += modeW1[off + j + 1]! * obs[j + 1]!;
                s2 += modeW1[off + j + 2]! * obs[j + 2]!;
                s3 += modeW1[off + j + 3]! * obs[j + 3]!;
            }
            SCRATCH_MODE_H1[i] = s0 + s1 + s2 + s3;
        }
        rmsNormSiLUInPlace(SCRATCH_MODE_H1, H);
        for (let i = 0; i < H; i++) {
            let s0 = modeB2[i]!;
            let s1 = 0;
            let s2 = 0;
            let s3 = 0;
            const off = i * H;
            for (let j = 0; j < H; j += 4) {
                s0 += modeW2[off + j]! * SCRATCH_MODE_H1[j]!;
                s1 += modeW2[off + j + 1]! * SCRATCH_MODE_H1[j + 1]!;
                s2 += modeW2[off + j + 2]! * SCRATCH_MODE_H1[j + 2]!;
                s3 += modeW2[off + j + 3]! * SCRATCH_MODE_H1[j + 3]!;
            }
            SCRATCH_MODE_H2[i] = s0 + s1 + s2 + s3;
        }
        rmsNormSiLUInPlace(SCRATCH_MODE_H2, H);
        for (let i = 0; i < H; i++) {
            SCRATCH_MODE_H2[i] = SCRATCH_MODE_H1[i]! + SCRATCH_MODE_H2[i]!;
        }
        const wSk = weights.modeWSkip!;
        for (let i = 0; i < MACRO_MODE_ACT_DIM; i++) {
            let s0 = modeB3[i]!;
            let s1 = 0;
            let s2 = 0;
            let s3 = 0;
            const offH = i * H;
            for (let j = 0; j < H; j += 4) {
                s0 += modeW3[offH + j]! * SCRATCH_MODE_H2[j]!;
                s1 += modeW3[offH + j + 1]! * SCRATCH_MODE_H2[j + 1]!;
                s2 += modeW3[offH + j + 2]! * SCRATCH_MODE_H2[j + 2]!;
                s3 += modeW3[offH + j + 3]! * SCRATCH_MODE_H2[j + 3]!;
            }
            const offX = i * D;
            for (let j = 0; j < D; j += 4) {
                s0 += wSk[offX + j]! * obs[j]!;
                s1 += wSk[offX + j + 1]! * obs[j + 1]!;
                s2 += wSk[offX + j + 2]! * obs[j + 2]!;
                s3 += wSk[offX + j + 3]! * obs[j + 3]!;
            }
            const sum = s0 + s1 + s2 + s3;
            SCRATCH_MODE_LOGITS[i] = sum;
            if (((validMask >>> i) & 1) !== 0 && sum > bestLogit) {
                bestLogit = sum;
                bestAct = i as MacroModeAction;
            }
        }
    } else {
        for (let i = 0; i < MACRO_MODE_V2_H1; i++) {
            let s0 = modeB1[i]!;
            let s1 = 0;
            let s2 = 0;
            let s3 = 0;
            const off = i * MACRO_MODE_V2_OBS_DIM;
            let j = 0;
            for (; j <= MACRO_MODE_V2_OBS_DIM - 4; j += 4) {
                s0 += modeW1[off + j]! * obs[j]!;
                s1 += modeW1[off + j + 1]! * obs[j + 1]!;
                s2 += modeW1[off + j + 2]! * obs[j + 2]!;
                s3 += modeW1[off + j + 3]! * obs[j + 3]!;
            }
            let sum = s0 + s1 + s2 + s3;
            for (; j < MACRO_MODE_V2_OBS_DIM; j++) {
                sum += modeW1[off + j]! * obs[j]!;
            }
            SCRATCH_MODE_H1[i] = Math.tanh(sum);
        }
        for (let i = 0; i < MACRO_MODE_V2_H2; i++) {
            let s0 = modeB2[i]!;
            let s1 = 0;
            let s2 = 0;
            let s3 = 0;
            const off = i * MACRO_MODE_V2_H1;
            for (let j = 0; j < MACRO_MODE_V2_H1; j += 4) {
                s0 += modeW2[off + j]! * SCRATCH_MODE_H1[j]!;
                s1 += modeW2[off + j + 1]! * SCRATCH_MODE_H1[j + 1]!;
                s2 += modeW2[off + j + 2]! * SCRATCH_MODE_H1[j + 2]!;
                s3 += modeW2[off + j + 3]! * SCRATCH_MODE_H1[j + 3]!;
            }
            SCRATCH_MODE_H2[i] = Math.tanh(s0 + s1 + s2 + s3);
        }
        for (let i = 0; i < MACRO_MODE_ACT_DIM; i++) {
            let sum = modeB3[i]!;
            const off = i * MACRO_MODE_V2_H2;
            for (let j = 0; j < MACRO_MODE_V2_H2; j++) {
                sum += modeW3[off + j]! * SCRATCH_MODE_H2[j]!;
            }
            SCRATCH_MODE_LOGITS[i] = sum;
            if (((validMask >>> i) & 1) !== 0 && sum > bestLogit) {
                bestLogit = sum;
                bestAct = i as MacroModeAction;
            }
        }
    }
    if (macroTrainingHook?.onModeDecision) {
        return macroTrainingHook.onModeDecision(botId, obs, validMask, SCRATCH_MODE_LOGITS);
    }
    return bestAct;
}

export function evalDockUndockPolicy(
    dockObs: Float32Array,
    weights: MacroPolicyRuntime | undefined = activeMacroWeights,
    botId?: string,
): number {
    if (!weights) return -1;
    const { dockW1, dockB1, dockW2, dockB2, dockObsDim, arch } = weights;
    const useSiLU = arch === 'res_silu_rmsnorm';
    for (let i = 0; i < DOCK_WAIT_H1; i++) {
        let sum = dockB1[i]!;
        const off = i * dockObsDim;
        for (let j = 0; j < dockObsDim; j++) {
            sum += dockW1[off + j]! * dockObs[j]!;
        }
        SCRATCH_DOCK_H1[i] = useSiLU ? fastSiLU(sum) : Math.tanh(sum);
    }
    let out = dockB2[0]!;
    for (let j = 0; j < DOCK_WAIT_H1; j++) {
        out += dockW2[j]! * SCRATCH_DOCK_H1[j]!;
    }
    if (macroTrainingHook?.onDockDecision) {
        return macroTrainingHook.onDockDecision(botId, dockObs, out);
    }
    return fastSigmoid(out);
}

export function scorePurchaseCandidate(
    feat: Float32Array,
    weights: MacroPolicyRuntime | undefined = activeMacroWeights,
): number {
    if (!weights) return 0;
    const { shopW1, shopB1, shopW2, shopB2, shopFeatDim, shopH1, arch } = weights;
    const useSiLU = arch === 'res_silu_rmsnorm';
    for (let i = 0; i < shopH1; i++) {
        let sum = shopB1[i]!;
        const off = i * shopFeatDim;
        for (let j = 0; j < shopFeatDim; j++) {
            sum += shopW1[off + j]! * feat[j]!;
        }
        SCRATCH_SHOP_H1[i] = useSiLU ? fastSiLU(sum) : Math.tanh(sum);
    }
    let score = shopB2[0]!;
    for (let j = 0; j < shopH1; j++) {
        score += shopW2[j]! * SCRATCH_SHOP_H1[j]!;
    }
    return score;
}

export interface ShopCandidateContext {
    tier: number;
    credits: number;
    nextHullCost: number;
    curMaxHp: number;
    curDps: number;
    curSpeed: number;
    curTurnRate: number;
    curCargoCap: number;
    matchTimeRemainingNorm?: number;
    creditsPerMinNorm?: number;
}

export function fillSaveCreditsFeatures(
    ctx: ShopCandidateContext,
    out: Float32Array = SCRATCH_SHOP_FEAT,
): Float32Array {
    out.fill(0);
    out[0] = 1; // isSaveAction
    out[3] = Number.isFinite(ctx.nextHullCost) && ctx.nextHullCost > 0
        ? clamp(ctx.credits / ctx.nextHullCost, 0, 1)
        : 0;
    out[12] = clamp(ctx.tier / 7, 0, 1);
    out[14] = clamp(ctx.matchTimeRemainingNorm ?? 0.5, 0, 1);
    out[15] = clamp(ctx.creditsPerMinNorm ?? 0.3, 0, 1);
    if (out.length >= SHOPPER_FEAT_DIM) {
        out[16] = 0;
        out[17] = 1; // keeping 100% credit buffer when saving
    }
    return out;
}

const shipDataDpsCache = new WeakMap<GameDataInterface, WeakMap<ShipData, number>>();

export function estimateShipDataDps(
    shipData: ShipData | undefined,
    gameData: GameDataInterface,
): number {
    if (!shipData) return 0;
    let perGd = shipDataDpsCache.get(gameData);
    if (!perGd) {
        perGd = new WeakMap<ShipData, number>();
        shipDataDpsCache.set(gameData, perGd);
    }
    const cached = perGd.get(shipData);
    if (cached !== undefined) return cached;
    let dps = 0;
    for (const [outfitId, oCount] of Object.entries(shipData.outfits ?? {})) {
        if (oCount <= 0) continue;
        const outfit = gameData.data.Outfit.getCached?.(outfitId);
        if (!outfit?.weapons) continue;
        for (const [wId, wCount] of Object.entries(outfit.weapons)) {
            if (wCount <= 0) continue;
            const w = gameData.data.Weapon.getCached?.(wId);
            if (!w) continue;
            if (w.type === 'BayWeaponData') {
                dps += 65 * wCount * oCount;
                continue;
            }
            const dmg = (w.damage?.shield ?? 0) + (w.damage?.armor ?? 0);
            const reloadSec = Math.max(0.08, (w.reload || 500) / 1_000);
            dps += (dmg / reloadSec) * wCount * oCount;
        }
    }
    perGd.set(shipData, dps);
    return dps;
}

export function estimateOutfitDpsDelta(
    outfit: OutfitData,
    gameData: GameDataInterface,
): number {
    if (!outfit.weapons) return 0;
    let dps = 0;
    for (const [wId, wCount] of Object.entries(outfit.weapons)) {
        if (wCount <= 0) continue;
        const w = gameData.data.Weapon.getCached?.(wId);
        if (!w) continue;
        if (w.type === 'BayWeaponData') {
            // Fighter bays add sustained escort DPS (e.g. Viper/Firebird/Phoenix/Manta bays)
            dps += 65 * wCount;
            continue;
        }
        const dmg = (w.damage?.shield ?? 0) + (w.damage?.armor ?? 0);
        const reloadSec = Math.max(0.08, (w.reload || 500) / 1_000);
        dps += (dmg / reloadSec) * wCount;
    }
    return dps;
}

export function fillHullUpgradeFeatures(
    ctx: ShopCandidateContext,
    nextShip: ShipData | undefined,
    gameData: GameDataInterface,
    out: Float32Array = SCRATCH_SHOP_FEAT,
): Float32Array {
    out.fill(0);
    const nextHp = nextShip
        ? (nextShip.physics.shield + nextShip.physics.armor)
        : ctx.curMaxHp * 1.45;
    const nextDps = nextShip ? estimateShipDataDps(nextShip, gameData) : ctx.curDps * 1.45;
    const nextSpeed = nextShip?.physics.speed ?? ctx.curSpeed;
    const nextTurn = nextShip?.physics.turnRate ?? ctx.curTurnRate;
    const nextRegen = nextShip
        ? (nextShip.physics.shieldRecharge + nextShip.physics.armorRecharge)
        : 5;
    const nextCargo = nextShip?.cargoCapacity ?? (ctx.curCargoCap + 6);

    out[1] = 1; // isHullUpgrade
    out[2] = clamp(ctx.nextHullCost / Math.max(1, ctx.credits), 0, 1);
    out[3] = 1;
    // Signed HP/DPS/Cargo deltas so dropping from an armed warship into an unarmed freighter emits negative deltaDps!
    out[4] = clamp((nextHp - ctx.curMaxHp) / Math.max(50, ctx.curMaxHp), -2, 2) * 0.5;
    out[5] = clamp((nextDps - ctx.curDps) / Math.max(10, ctx.curDps), -2, 2) * 0.5;
    out[6] = clamp((nextSpeed - ctx.curSpeed) / Math.max(100, ctx.curSpeed), -0.5, 1);
    out[7] = clamp((nextTurn - ctx.curTurnRate) / Math.max(1, ctx.curTurnRate), -0.5, 1);
    out[8] = clamp(nextRegen / Math.max(5, ctx.curMaxHp * 0.05), 0, 1);
    out[11] = clamp((nextCargo - ctx.curCargoCap) / Math.max(10, ctx.curCargoCap), -1, 1);
    out[12] = clamp(ctx.tier / 7, 0, 1);
    out[14] = clamp(ctx.matchTimeRemainingNorm ?? 0.5, 0, 1);
    out[15] = clamp(ctx.creditsPerMinNorm ?? 0.3, 0, 1);
    if (out.length >= SHOPPER_FEAT_DIM) {
        out[16] = 0;
        out[17] = clamp((ctx.credits - ctx.nextHullCost) / Math.max(10_000, ctx.credits), 0, 1);
    }
    return out;
}

export function fillOutfitPurchaseFeatures(
    ctx: ShopCandidateContext,
    outfit: OutfitData,
    ownedCount: number,
    gameData: GameDataInterface,
    out: Float32Array = SCRATCH_SHOP_FEAT,
): Float32Array {
    out.fill(0);
    const price = Math.max(1, effectiveArenaOutfitPrice(outfit, true) || 25_000);
    const phys = outfit.physics ?? {};
    const deltaHp = (phys.shield ?? 0) + (phys.armor ?? 0);
    const deltaDps = estimateOutfitDpsDelta(outfit, gameData);
    const deltaSpeed = (phys.speed ?? 0) + (phys.acceleration ?? 0) * 0.35;
    const deltaTurn = phys.turnRate ?? 0;
    const deltaRegen = (phys.shieldRecharge ?? 0)
        + (phys.armorRecharge ?? 0)
        + (phys.energyRecharge ?? 0) * 0.25
        + (outfit.repairSystem ? 8 : 0);
    const isTractor = Boolean(outfit.cargoScoop || outfit.id === 'conquest:mining_tractor');
    const isMining = Boolean(
        outfit.id === 'conquest:seismic_drill'
        || outfit.id === 'nova:270'
        || outfit.cargoScoop,
    );
    const deltaCargo = phys.freeCargo ?? 0;
    const maxAllowed = Math.max(1, outfit.max || 1);

    out[2] = clamp(price / Math.max(1, ctx.credits), 0, 1);
    out[3] = Number.isFinite(ctx.nextHullCost) && ctx.nextHullCost > 0
        ? clamp(price / ctx.nextHullCost, 0, 2) * 0.5
        : 0.25;
    out[4] = clamp(deltaHp / Math.max(50, ctx.curMaxHp), -2, 2) * 0.5;
    out[5] = clamp(deltaDps / Math.max(10, ctx.curDps), -2, 2) * 0.5;
    out[6] = clamp(deltaSpeed / Math.max(100, ctx.curSpeed), -0.5, 1);
    out[7] = clamp(deltaTurn / Math.max(1, ctx.curTurnRate), -0.5, 1);
    out[8] = clamp(deltaRegen / Math.max(5, ctx.curMaxHp * 0.05), 0, 1);
    out[9] = isTractor ? 1 : 0;
    out[10] = isMining ? 1 : 0;
    out[11] = clamp(deltaCargo / Math.max(10, ctx.curCargoCap), -1, 1);
    out[12] = clamp(ctx.tier / 7, 0, 1);
    out[13] = clamp(ownedCount / maxAllowed, 0, 1);
    out[14] = clamp(ctx.matchTimeRemainingNorm ?? 0.5, 0, 1);
    out[15] = clamp(ctx.creditsPerMinNorm ?? 0.3, 0, 1);
    if (out.length >= SHOPPER_FEAT_DIM) {
        const addsFreeMass = (phys.freeMass ?? 0) < 0;
        const isReactorOrRepair = (phys.energyRecharge ?? 0) > 0 || Boolean(outfit.repairSystem);
        const isTuningOrIon = outfit.id === 'nova:262' || outfit.id === 'nova:198'
            || outfit.id === 'nova:199' || outfit.id === 'nova:200';
        const isUtility = Boolean(
            outfit.id.includes('scanner')
            || outfit.id.includes('radar')
            || addsFreeMass
            || isReactorOrRepair
            || isTuningOrIon,
        );
        out[16] = isUtility ? 1 : 0;
        out[17] = clamp((ctx.credits - price) / Math.max(10_000, ctx.credits), 0, 1);
    }
    return out;
}

/**
 * Selects the best affordable purchase (`'save'`, `'hull'`, or an outfit ID)
 * using the universal stat-delta neural scorer. Works on ANY future outfit or
 * weapon catalog automatically!
 */
export function chooseNeuralDockPurchase(params: {
    ctx: ShopCandidateContext;
    canUpgradeHull: boolean;
    nextShip: ShipData | undefined;
    availableOutfits: ReadonlyArray<{ outfit: OutfitData; ownedCount: number }>;
    gameData: GameDataInterface;
    weights?: MacroPolicyRuntime;
    botId?: string;
}): { kind: 'save' } | { kind: 'hull' } | { kind: 'outfit'; outfit: OutfitData } {
    const {
        ctx,
        canUpgradeHull,
        nextShip,
        availableOutfits,
        gameData,
        weights = activeMacroWeights,
        botId,
    } = params;

    if (macroTrainingHook?.onShopDecision) {
        const candidates: Array<{ kind: 'save' } | { kind: 'hull' } | { kind: 'outfit'; outfit: OutfitData }> = [];
        const feats: Float32Array[] = [];
        const scores: number[] = [];

        const fSave = new Float32Array(SHOPPER_FEAT_DIM);
        fillSaveCreditsFeatures(ctx, fSave);
        candidates.push({ kind: 'save' });
        feats.push(fSave);
        scores.push(scorePurchaseCandidate(fSave, weights));

        if (canUpgradeHull && ctx.credits >= ctx.nextHullCost) {
            const fHull = new Float32Array(SHOPPER_FEAT_DIM);
            fillHullUpgradeFeatures(ctx, nextShip, gameData, fHull);
            candidates.push({ kind: 'hull' });
            feats.push(fHull);
            scores.push(scorePurchaseCandidate(fHull, weights));
        }

        for (let i = 0; i < availableOutfits.length; i++) {
            const entry = availableOutfits[i]!;
            const price = Math.max(1_000, effectiveArenaOutfitPrice(entry.outfit, true) || 25_000);
            const maxAllowed = Math.max(1, entry.outfit.max || 1);
            if (entry.ownedCount >= maxAllowed || ctx.credits < price) {
                continue;
            }
            const fOut = new Float32Array(SHOPPER_FEAT_DIM);
            fillOutfitPurchaseFeatures(ctx, entry.outfit, entry.ownedCount, gameData, fOut);
            candidates.push({ kind: 'outfit', outfit: entry.outfit });
            feats.push(fOut);
            scores.push(scorePurchaseCandidate(fOut, weights));
        }

        const picked = macroTrainingHook.onShopDecision(botId, feats, scores);
        return candidates[Math.max(0, Math.min(candidates.length - 1, picked))] ?? { kind: 'save' };
    }

    let bestKind: 'save' | 'hull' | 'outfit' = 'save';
    let bestOutfit: OutfitData | undefined;
    fillSaveCreditsFeatures(ctx, SCRATCH_SHOP_FEAT);
    let bestScore = scorePurchaseCandidate(SCRATCH_SHOP_FEAT, weights);

    if (canUpgradeHull && ctx.credits >= ctx.nextHullCost) {
        fillHullUpgradeFeatures(ctx, nextShip, gameData, SCRATCH_SHOP_FEAT);
        const s = scorePurchaseCandidate(SCRATCH_SHOP_FEAT, weights);
        if (s > bestScore) {
            bestScore = s;
            bestKind = 'hull';
        }
    }

    for (let i = 0; i < availableOutfits.length; i++) {
        const entry = availableOutfits[i]!;
        const price = Math.max(1_000, effectiveArenaOutfitPrice(entry.outfit, true) || 25_000);
        const maxAllowed = Math.max(1, entry.outfit.max || 1);
        if (entry.ownedCount >= maxAllowed || ctx.credits < price) {
            continue;
        }
        fillOutfitPurchaseFeatures(ctx, entry.outfit, entry.ownedCount, gameData, SCRATCH_SHOP_FEAT);
        const s = scorePurchaseCandidate(SCRATCH_SHOP_FEAT, weights);
        if (s > bestScore) {
            bestScore = s;
            bestKind = 'outfit';
            bestOutfit = entry.outfit;
        }
    }

    if (bestKind === 'outfit' && bestOutfit) {
        return { kind: 'outfit', outfit: bestOutfit };
    }
    if (bestKind === 'hull') {
        return { kind: 'hull' };
    }
    return { kind: 'save' };
}

/** Per-bot cached 2 Hz macro decision state (zero heap churn). */
export interface CachedMacroState {
    lastEvalMs: number;
    action: MacroModeAction;
}

const macroCacheByEntity = new WeakMap<object, CachedMacroState>();

export function getOrCreateMacroCache(entity: object): CachedMacroState {
    let entry = macroCacheByEntity.get(entity);
    if (!entry) {
        entry = {
            lastEvalMs: -Infinity,
            action: MacroModeAction.MINE_SAFE,
        };
        macroCacheByEntity.set(entity, entry);
    }
    return entry;
}
