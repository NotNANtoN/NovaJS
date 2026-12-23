import { Entity } from 'nova_ecs/entity';
import { fnv1a32 } from '../../common/hash';
import {
    ConquestBotAiModel,
    ConquestBotBrainComponent,
    defaultFfaMegaBotAiModel,
} from '../conquest_config';
import { ConquestRuleset } from '../conquest_match';
import {
    DogfightMlpRuntime,
    getDogfightV3Weights,
    getDogfightWeights,
    hasTrainedDogfightV3Weights,
    hasTrainedDogfightWeights,
} from './dogfight_mlp';
import {
    getMacroPolicyWeights,
    getMacroV3Weights,
    hasTrainedMacroPolicyWeights,
    hasTrainedMacroV3Weights,
    MacroPolicyRuntime,
} from './macro_policy_mlp';
import { hasTrainedMinerWeights } from './miner_mlp';

export type FfaMegaRlMode = 'auto' | 'always' | 'off';
export type BotAiBackend = 'rl' | 'heuristic';
export type BotAiModel = ConquestBotAiModel;

/**
 * Default share of `ffa_mega` roster bots controlled by RL in `'auto'` mode when using
 * fractional hash rollout (`~2/3` = `1/3` v4-GRU + `1/3` v3 ResNet, `1/3` heuristic).
 * For canonical `ffa-0..ffa-15` IDs with default settings, `defaultFfaMegaBotAiModel`
 * assigns an exact **6 v4 / 5 v3 / 5 heuristic** split (balanced across factions).
 */
export const DEFAULT_FFA_MEGA_RL_FRACTION = 2 / 3;

function readEnvRlMode(): FfaMegaRlMode {
    const raw = typeof process !== 'undefined' ? process.env?.NOVA_FFA_MEGA_RL_MODE : undefined;
    if (raw === 'always' || raw === 'off' || raw === 'auto') {
        return raw;
    }
    return 'auto';
}

function readEnvRlFraction(): { value: number; isCustom: boolean } {
    const raw = typeof process !== 'undefined' ? process.env?.NOVA_FFA_MEGA_RL_FRACTION : undefined;
    if (raw !== undefined) {
        const parsed = Number(raw);
        if (Number.isFinite(parsed)) {
            return { value: Math.max(0, Math.min(1, parsed)), isCustom: true };
        }
    }
    return { value: DEFAULT_FFA_MEGA_RL_FRACTION, isCustom: false };
}

const initFraction = readEnvRlFraction();
let globalFfaMegaRlMode: FfaMegaRlMode = readEnvRlMode();
let globalFfaMegaRlFraction: number = initFraction.value;
let globalFfaMegaRlFractionIsCustom: boolean = initFraction.isCustom;

/**
 * Optional per-botId backend override (used by head-to-head Arena benchmarks
 * pitting RL bots directly against heuristic bots in the exact same match!).
 */
const botIdBackendOverrides = new Map<string, BotAiBackend>();
const botIdModelOverrides = new Map<string, BotAiModel>();

export function setFfaMegaRlMode(mode: FfaMegaRlMode): void {
    globalFfaMegaRlMode = mode;
}

export function getFfaMegaRlMode(): FfaMegaRlMode {
    return globalFfaMegaRlMode;
}

export function setFfaMegaRlFraction(fraction: number): void {
    if (!Number.isFinite(fraction)) return;
    globalFfaMegaRlFraction = Math.max(0, Math.min(1, fraction));
    globalFfaMegaRlFractionIsCustom = true;
}

export function resetFfaMegaRlFractionToDefault(): void {
    globalFfaMegaRlFraction = DEFAULT_FFA_MEGA_RL_FRACTION;
    globalFfaMegaRlFractionIsCustom = false;
}

export function getFfaMegaRlFraction(): number {
    return globalFfaMegaRlFraction;
}

export function setBotIdAiBackendOverride(botId: string, backend: BotAiBackend | undefined): void {
    if (backend === undefined) {
        botIdBackendOverrides.delete(botId);
        botIdModelOverrides.delete(botId);
    } else {
        botIdBackendOverrides.set(botId, backend);
        botIdModelOverrides.set(botId, backend === 'rl' ? 'v4' : 'heuristic');
    }
}

export function setBotIdAiModelOverride(botId: string, model: BotAiModel | undefined): void {
    if (model === undefined) {
        botIdModelOverrides.delete(botId);
        botIdBackendOverrides.delete(botId);
    } else {
        botIdModelOverrides.set(botId, model);
        botIdBackendOverrides.set(botId, model === 'heuristic' ? 'heuristic' : 'rl');
    }
}

export function clearBotIdAiBackendOverrides(): void {
    botIdBackendOverrides.clear();
    botIdModelOverrides.clear();
}

export function resolveBotAiModel(
    entity: Entity | undefined,
    botId: string | undefined,
    realmOrRuleset: ConquestRuleset | string | undefined,
): BotAiModel {
    if (realmOrRuleset !== 'ffa_mega') {
        return 'heuristic';
    }
    if (globalFfaMegaRlMode === 'off') {
        return 'heuristic';
    }
    if (botId !== undefined) {
        const modelOverride = botIdModelOverrides.get(botId);
        if (modelOverride !== undefined) {
            return modelOverride;
        }
        const backendOverride = botIdBackendOverrides.get(botId);
        if (backendOverride !== undefined) {
            return backendOverride === 'rl' ? 'v4' : 'heuristic';
        }
    }
    const brain = entity?.components.get(ConquestBotBrainComponent);
    if (brain?.aiBackend !== undefined) {
        return brain.aiBackend === 'rl' ? 'v4' : 'heuristic';
    }
    if (globalFfaMegaRlMode === 'always') {
        return 'v4';
    }
    if (globalFfaMegaRlFraction <= 0) {
        return 'heuristic';
    }
    if (globalFfaMegaRlFraction >= 1) {
        return 'v4';
    }
    // Exact balanced 3-way split (6 v4 / 5 v3 / 5 heuristic) for canonical ffa-0..15 IDs
    // when no custom NOVA_FFA_MEGA_RL_FRACTION override is active.
    if (!globalFfaMegaRlFractionIsCustom && botId !== undefined && /^ffa-\d+$/.test(botId)) {
        return defaultFfaMegaBotAiModel(botId);
    }
    if (botId !== undefined) {
        const bucket = (fnv1a32(`ffa-mega-rl:${botId}`) % 1_000) / 1_000;
        if (bucket >= globalFfaMegaRlFraction) {
            return 'heuristic';
        }
        // Split active RL share evenly between v4-GRU and v3 ResNet
        return bucket < globalFfaMegaRlFraction * 0.5 ? 'v4' : 'v3';
    }
    return 'heuristic';
}

export function resolveBotAiBackend(
    entity: Entity | undefined,
    botId: string | undefined,
    realmOrRuleset: ConquestRuleset | string | undefined,
): BotAiBackend {
    return resolveBotAiModel(entity, botId, realmOrRuleset) === 'heuristic'
        ? 'heuristic'
        : 'rl';
}

export function getDogfightWeightsForBot(
    entity: Entity | undefined,
    botId: string | undefined,
    realmOrRuleset: ConquestRuleset | string | undefined,
): DogfightMlpRuntime | undefined {
    const model = resolveBotAiModel(entity, botId, realmOrRuleset);
    if (model === 'v3') {
        return getDogfightV3Weights() ?? getDogfightWeights();
    }
    if (model === 'v4') {
        return getDogfightWeights();
    }
    return undefined;
}

export function getMacroWeightsForBot(
    entity: Entity | undefined,
    botId: string | undefined,
    realmOrRuleset: ConquestRuleset | string | undefined,
): MacroPolicyRuntime | undefined {
    const model = resolveBotAiModel(entity, botId, realmOrRuleset);
    if (model === 'v3') {
        return getMacroV3Weights() ?? getMacroPolicyWeights();
    }
    if (model === 'v4') {
        return getMacroPolicyWeights();
    }
    return undefined;
}

export function shouldUseRlDogfighter(
    entity: Entity | undefined,
    botId: string | undefined,
    realmOrRuleset: ConquestRuleset | string | undefined,
): boolean {
    const model = resolveBotAiModel(entity, botId, realmOrRuleset);
    if (model === 'v3') return hasTrainedDogfightV3Weights() || hasTrainedDogfightWeights();
    if (model === 'v4') return hasTrainedDogfightWeights();
    return false;
}

export function shouldUseRlMiner(
    entity: Entity | undefined,
    botId: string | undefined,
    realmOrRuleset: ConquestRuleset | string | undefined,
): boolean {
    if (!hasTrainedMinerWeights()) return false;
    return resolveBotAiBackend(entity, botId, realmOrRuleset) === 'rl';
}

export function shouldUseRlMacro(
    entity: Entity | undefined,
    botId: string | undefined,
    realmOrRuleset: ConquestRuleset | string | undefined,
): boolean {
    const model = resolveBotAiModel(entity, botId, realmOrRuleset);
    if (model === 'v3') return hasTrainedMacroV3Weights() || hasTrainedMacroPolicyWeights();
    if (model === 'v4') return hasTrainedMacroPolicyWeights();
    return false;
}
