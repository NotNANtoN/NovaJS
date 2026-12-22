import { GameDataInterface } from 'novadatainterface/GameDataInterface';
import { OutfitData } from 'novadatainterface/OutfitData';
import { ShipData } from 'novadatainterface/ShipData';
import rawMacroWeights from './macro_policy_mlp_weights.json';

export const MACRO_MODE_OBS_DIM = 38;
export const MACRO_MODE_H1 = 64;
export const MACRO_MODE_H2 = 32;
export const MACRO_MODE_ACT_DIM = 7;

export const DOCK_WAIT_OBS_DIM = 10;
export const DOCK_WAIT_H1 = 32;

export const SHOPPER_FEAT_DIM = 16;
export const SHOPPER_H1 = 32;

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
    mode: {
        obsDim: number;
        h1: number;
        h2: number;
        actDim: number;
        w1: number[]; b1: number[];
        w2: number[]; b2: number[];
        w3: number[]; b3: number[];
        scaleW1?: number; scaleW2?: number; scaleW3?: number;
    };
    dock: {
        obsDim: number;
        h1: number;
        w1: number[]; b1: number[];
        w2: number[]; b2: number[];
        scaleW1?: number; scaleW2?: number;
    };
    shopper: {
        featDim: number;
        h1: number;
        w1: number[]; b1: number[];
        w2: number[]; b2: number[];
        scaleW1?: number; scaleW2?: number;
    };
    meta?: {
        steps?: number;
        rlAvgMaxTier?: number;
        heurAvgMaxTier?: number;
        rlAvgNetWorth?: number;
        heurAvgNetWorth?: number;
    };
}

export interface MacroPolicyRuntime {
    readonly trained: boolean;
    readonly modeW1: Float32Array; readonly modeB1: Float32Array;
    readonly modeW2: Float32Array; readonly modeB2: Float32Array;
    readonly modeW3: Float32Array; readonly modeB3: Float32Array;
    readonly dockW1: Float32Array; readonly dockB1: Float32Array;
    readonly dockW2: Float32Array; readonly dockB2: Float32Array;
    readonly shopW1: Float32Array; readonly shopB1: Float32Array;
    readonly shopW2: Float32Array; readonly shopB2: Float32Array;
}

function decodeArr(values: readonly number[], scale?: number): Float32Array {
    const out = new Float32Array(values.length);
    const s = scale ?? 1;
    for (let i = 0; i < values.length; i++) {
        out[i] = values[i]! * s;
    }
    return out;
}

export function loadMacroPolicyWeights(
    json: MacroPolicyWeightsJson,
): MacroPolicyRuntime | undefined {
    if (!json || !json.trained) return undefined;
    const { mode, dock, shopper } = json;
    if (
        !mode || !dock || !shopper
        || mode.obsDim !== MACRO_MODE_OBS_DIM
        || mode.h1 !== MACRO_MODE_H1
        || mode.h2 !== MACRO_MODE_H2
        || mode.actDim !== MACRO_MODE_ACT_DIM
        || mode.w1.length !== MACRO_MODE_H1 * MACRO_MODE_OBS_DIM
        || mode.b1.length !== MACRO_MODE_H1
        || mode.w2.length !== MACRO_MODE_H2 * MACRO_MODE_H1
        || mode.b2.length !== MACRO_MODE_H2
        || mode.w3.length !== MACRO_MODE_ACT_DIM * MACRO_MODE_H2
        || mode.b3.length !== MACRO_MODE_ACT_DIM
        || dock.obsDim !== DOCK_WAIT_OBS_DIM
        || dock.h1 !== DOCK_WAIT_H1
        || dock.w1.length !== DOCK_WAIT_H1 * DOCK_WAIT_OBS_DIM
        || dock.b1.length !== DOCK_WAIT_H1
        || dock.w2.length !== DOCK_WAIT_H1
        || dock.b2.length !== 1
        || shopper.featDim !== SHOPPER_FEAT_DIM
        || shopper.h1 !== SHOPPER_H1
        || shopper.w1.length !== SHOPPER_H1 * SHOPPER_FEAT_DIM
        || shopper.b1.length !== SHOPPER_H1
        || shopper.w2.length !== SHOPPER_H1
        || shopper.b2.length !== 1
    ) {
        return undefined;
    }
    return {
        trained: true,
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

export function setMacroPolicyWeights(weights: MacroPolicyRuntime | undefined): void {
    activeMacroWeights = weights;
}

export function hasTrainedMacroPolicyWeights(): boolean {
    return Boolean(activeMacroWeights?.trained);
}

const SCRATCH_MODE_H1 = new Float32Array(MACRO_MODE_H1);
const SCRATCH_MODE_H2 = new Float32Array(MACRO_MODE_H2);
const SCRATCH_MODE_LOGITS = new Float32Array(MACRO_MODE_ACT_DIM);
const SCRATCH_DOCK_H1 = new Float32Array(DOCK_WAIT_H1);
const SCRATCH_SHOP_H1 = new Float32Array(SHOPPER_H1);

export const SCRATCH_MACRO_OBS = new Float32Array(MACRO_MODE_OBS_DIM);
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

/**
 * Evaluates Head A (Strategic Mode Selector): `32 -> 48 (tanh) -> 24 (tanh) -> 7`.
 * Respects `validMask` bitmask (bit `i` set means action `i` is valid).
 * Returns the chosen `MacroModeAction` or `-1` if untrained.
 */
export function evalMacroModePolicy(
    obs: Float32Array,
    validMask = 0x7f,
    weights: MacroPolicyRuntime | undefined = activeMacroWeights,
    botId?: string,
): MacroModeAction | -1 {
    if (!weights) return -1;
    const { modeW1, modeB1, modeW2, modeB2, modeW3, modeB3 } = weights;

    for (let i = 0; i < MACRO_MODE_H1; i++) {
        let s0 = modeB1[i]!;
        let s1 = 0;
        let s2 = 0;
        let s3 = 0;
        const off = i * MACRO_MODE_OBS_DIM;
        let j = 0;
        for (; j <= MACRO_MODE_OBS_DIM - 4; j += 4) {
            s0 += modeW1[off + j]! * obs[j]!;
            s1 += modeW1[off + j + 1]! * obs[j + 1]!;
            s2 += modeW1[off + j + 2]! * obs[j + 2]!;
            s3 += modeW1[off + j + 3]! * obs[j + 3]!;
        }
        let sum = s0 + s1 + s2 + s3;
        for (; j < MACRO_MODE_OBS_DIM; j++) {
            sum += modeW1[off + j]! * obs[j]!;
        }
        SCRATCH_MODE_H1[i] = Math.tanh(sum);
    }
    for (let i = 0; i < MACRO_MODE_H2; i++) {
        let s0 = modeB2[i]!;
        let s1 = 0;
        let s2 = 0;
        let s3 = 0;
        const off = i * MACRO_MODE_H1;
        for (let j = 0; j < MACRO_MODE_H1; j += 4) {
            s0 += modeW2[off + j]! * SCRATCH_MODE_H1[j]!;
            s1 += modeW2[off + j + 1]! * SCRATCH_MODE_H1[j + 1]!;
            s2 += modeW2[off + j + 2]! * SCRATCH_MODE_H1[j + 2]!;
            s3 += modeW2[off + j + 3]! * SCRATCH_MODE_H1[j + 3]!;
        }
        SCRATCH_MODE_H2[i] = Math.tanh(s0 + s1 + s2 + s3);
    }

    let bestAct = MacroModeAction.MINE_SAFE;
    let bestLogit = -Infinity;
    for (let i = 0; i < MACRO_MODE_ACT_DIM; i++) {
        let sum = modeB3[i]!;
        const off = i * MACRO_MODE_H2;
        for (let j = 0; j < MACRO_MODE_H2; j++) {
            sum += modeW3[off + j]! * SCRATCH_MODE_H2[j]!;
        }
        SCRATCH_MODE_LOGITS[i] = sum;
        if (((validMask >>> i) & 1) !== 0 && sum > bestLogit) {
            bestLogit = sum;
            bestAct = i as MacroModeAction;
        }
    }
    if (macroTrainingHook?.onModeDecision) {
        return macroTrainingHook.onModeDecision(botId, obs, validMask, SCRATCH_MODE_LOGITS);
    }
    return bestAct;
}

/**
 * Evaluates Head B (Docked Stay-vs-Undock Controller): `10 -> 32 (tanh) -> 1`.
 * Returns `undockProbability` in `[0, 1]` (`>= 0.5` means undock now, `< 0.5` means stay docked).
 * Returns `-1` if untrained.
 */
export function evalDockUndockPolicy(
    dockObs: Float32Array,
    weights: MacroPolicyRuntime | undefined = activeMacroWeights,
    botId?: string,
): number {
    if (!weights) return -1;
    const { dockW1, dockB1, dockW2, dockB2 } = weights;

    for (let i = 0; i < DOCK_WAIT_H1; i++) {
        let sum = dockB1[i]!;
        const off = i * DOCK_WAIT_OBS_DIM;
        for (let j = 0; j < DOCK_WAIT_OBS_DIM; j++) {
            sum += dockW1[off + j]! * dockObs[j]!;
        }
        SCRATCH_DOCK_H1[i] = Math.tanh(sum);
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

/**
 * Evaluates Head C (Universal Stat-Delta Purchase Scorer): `14 -> 24 (tanh) -> 1`.
 * Shared across SAVE_CREDITS, HULL_UPGRADE, and ANY outfit/weapon candidate.
 */
export function scorePurchaseCandidate(
    feat: Float32Array,
    weights: MacroPolicyRuntime | undefined = activeMacroWeights,
): number {
    if (!weights) return 0;
    const { shopW1, shopB1, shopW2, shopB2 } = weights;
    for (let i = 0; i < SHOPPER_H1; i++) {
        let sum = shopB1[i]!;
        const off = i * SHOPPER_FEAT_DIM;
        for (let j = 0; j < SHOPPER_FEAT_DIM; j++) {
            sum += shopW1[off + j]! * feat[j]!;
        }
        SCRATCH_SHOP_H1[i] = Math.tanh(sum);
    }
    let score = shopB2[0]!;
    for (let j = 0; j < SHOPPER_H1; j++) {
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
    return out;
}

export function estimateShipDataDps(
    shipData: ShipData | undefined,
    gameData: GameDataInterface,
): number {
    if (!shipData) return 0;
    let dps = 0;
    for (const [outfitId, oCount] of Object.entries(shipData.outfits ?? {})) {
        if (oCount <= 0) continue;
        const outfit = gameData.data.Outfit.getCached?.(outfitId);
        if (!outfit?.weapons) continue;
        for (const [wId, wCount] of Object.entries(outfit.weapons)) {
            const w = gameData.data.Weapon.getCached?.(wId);
            if (!w || w.type === 'BayWeaponData') continue;
            const dmg = (w.damage?.shield ?? 0) + (w.damage?.armor ?? 0);
            const reloadSec = Math.max(0.08, (w.reload || 500) / 1_000);
            dps += (dmg / reloadSec) * wCount * oCount;
        }
    }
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
        if (!w || w.type === 'BayWeaponData') continue;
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
    out[4] = clamp((nextHp - ctx.curMaxHp) / Math.max(50, ctx.curMaxHp), 0, 2) * 0.5;
    out[5] = clamp((nextDps - ctx.curDps) / Math.max(10, ctx.curDps), 0, 2) * 0.5;
    out[6] = clamp((nextSpeed - ctx.curSpeed) / Math.max(100, ctx.curSpeed), -0.5, 1);
    out[7] = clamp((nextTurn - ctx.curTurnRate) / Math.max(1, ctx.curTurnRate), -0.5, 1);
    out[8] = clamp(nextRegen / Math.max(5, ctx.curMaxHp * 0.05), 0, 1);
    out[11] = clamp((nextCargo - ctx.curCargoCap) / Math.max(10, ctx.curCargoCap), 0, 1);
    out[12] = clamp(ctx.tier / 7, 0, 1);
    out[14] = clamp(ctx.matchTimeRemainingNorm ?? 0.5, 0, 1);
    out[15] = clamp(ctx.creditsPerMinNorm ?? 0.3, 0, 1);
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
    const price = Math.max(1_000, outfit.price || 25_000);
    const phys = outfit.physics ?? {};
    const deltaHp = (phys.shield ?? 0) + (phys.armor ?? 0);
    const deltaDps = estimateOutfitDpsDelta(outfit, gameData);
    const deltaSpeed = (phys.speed ?? 0) + (phys.acceleration ?? 0) * 0.35;
    const deltaTurn = phys.turnRate ?? 0;
    const deltaRegen = (phys.shieldRecharge ?? 0) + (phys.armorRecharge ?? 0);
    const isTractor = Boolean(outfit.cargoScoop || outfit.id === 'conquest:mining_tractor');
    const isMining = Boolean(outfit.id === 'conquest:seismic_drill' || outfit.cargoScoop);
    const deltaCargo = phys.freeCargo ?? 0;
    const maxAllowed = Math.max(1, outfit.max || 1);

    out[2] = clamp(price / Math.max(1, ctx.credits), 0, 1);
    out[3] = Number.isFinite(ctx.nextHullCost) && ctx.nextHullCost > 0
        ? clamp(price / ctx.nextHullCost, 0, 2) * 0.5
        : 0.25;
    out[4] = clamp(deltaHp / Math.max(50, ctx.curMaxHp), 0, 2) * 0.5;
    out[5] = clamp(deltaDps / Math.max(10, ctx.curDps), 0, 2) * 0.5;
    out[6] = clamp(deltaSpeed / Math.max(100, ctx.curSpeed), 0, 1);
    out[7] = clamp(deltaTurn / Math.max(1, ctx.curTurnRate), 0, 1);
    out[8] = clamp(deltaRegen / Math.max(5, ctx.curMaxHp * 0.05), 0, 1);
    out[9] = isTractor ? 1 : 0;
    out[10] = isMining ? 1 : 0;
    out[11] = clamp(deltaCargo / Math.max(10, ctx.curCargoCap), 0, 1);
    out[12] = clamp(ctx.tier / 7, 0, 1);
    out[13] = clamp(ownedCount / maxAllowed, 0, 1);
    out[14] = clamp(ctx.matchTimeRemainingNorm ?? 0.5, 0, 1);
    out[15] = clamp(ctx.creditsPerMinNorm ?? 0.3, 0, 1);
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
            const price = Math.max(1_000, entry.outfit.price || 25_000);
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
        const price = Math.max(1_000, entry.outfit.price || 25_000);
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
