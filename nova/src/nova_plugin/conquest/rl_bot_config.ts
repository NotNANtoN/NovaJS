import { Entity } from 'nova_ecs/entity';
import { fnv1a32 } from '../../common/hash';
import { ConquestBotBrainComponent } from '../conquest_config';
import { ConquestRuleset } from '../conquest_match';
import { hasTrainedDogfightWeights } from './dogfight_mlp';
import { hasTrainedMacroPolicyWeights } from './macro_policy_mlp';
import { hasTrainedMinerWeights } from './miner_mlp';

export type FfaMegaRlMode = 'auto' | 'always' | 'off';
export type BotAiBackend = 'rl' | 'heuristic';

/** Default share of `ffa_mega` roster bots controlled by the trained RL agent in `'auto'` mode (25% = 4 of 16 bots). */
export const DEFAULT_FFA_MEGA_RL_FRACTION = 0.25;

function readEnvRlMode(): FfaMegaRlMode {
    const raw = typeof process !== 'undefined' ? process.env?.NOVA_FFA_MEGA_RL_MODE : undefined;
    if (raw === 'always' || raw === 'off' || raw === 'auto') {
        return raw;
    }
    return 'auto';
}

function readEnvRlFraction(): number {
    const raw = typeof process !== 'undefined' ? process.env?.NOVA_FFA_MEGA_RL_FRACTION : undefined;
    if (raw !== undefined) {
        const parsed = Number(raw);
        if (Number.isFinite(parsed)) {
            return Math.max(0, Math.min(1, parsed));
        }
    }
    return DEFAULT_FFA_MEGA_RL_FRACTION;
}

let globalFfaMegaRlMode: FfaMegaRlMode = readEnvRlMode();
let globalFfaMegaRlFraction: number = readEnvRlFraction();

/**
 * Optional per-botId backend override (used by head-to-head Arena benchmarks
 * pitting RL bots directly against heuristic bots in the exact same match!).
 */
const botIdBackendOverrides = new Map<string, BotAiBackend>();

export function setFfaMegaRlMode(mode: FfaMegaRlMode): void {
    globalFfaMegaRlMode = mode;
}

export function getFfaMegaRlMode(): FfaMegaRlMode {
    return globalFfaMegaRlMode;
}

export function setFfaMegaRlFraction(fraction: number): void {
    if (!Number.isFinite(fraction)) return;
    globalFfaMegaRlFraction = Math.max(0, Math.min(1, fraction));
}

export function getFfaMegaRlFraction(): number {
    return globalFfaMegaRlFraction;
}

export function setBotIdAiBackendOverride(botId: string, backend: BotAiBackend | undefined): void {
    if (backend === undefined) {
        botIdBackendOverrides.delete(botId);
    } else {
        botIdBackendOverrides.set(botId, backend);
    }
}

export function clearBotIdAiBackendOverrides(): void {
    botIdBackendOverrides.clear();
}

export function resolveBotAiBackend(
    entity: Entity | undefined,
    botId: string | undefined,
    realmOrRuleset: ConquestRuleset | string | undefined,
): BotAiBackend {
    if (realmOrRuleset !== 'ffa_mega') {
        return 'heuristic';
    }
    if (globalFfaMegaRlMode === 'off') {
        return 'heuristic';
    }
    if (botId !== undefined) {
        const override = botIdBackendOverrides.get(botId);
        if (override !== undefined) {
            return override;
        }
    }
    const brain = entity?.components.get(ConquestBotBrainComponent);
    if (brain?.aiBackend !== undefined) {
        return brain.aiBackend;
    }
    if (globalFfaMegaRlMode === 'always') {
        return 'rl';
    }
    // Fractional rollout in 'auto' mode: deterministic per botId so each roster bot
    // keeps one consistent AI brain across docking, shopping, mining, and combat!
    if (globalFfaMegaRlFraction <= 0) {
        return 'heuristic';
    }
    if (globalFfaMegaRlFraction >= 1) {
        return 'rl';
    }
    if (botId !== undefined) {
        const bucket = (fnv1a32(`ffa-mega-rl:${botId}`) % 1_000) / 1_000;
        return bucket < globalFfaMegaRlFraction ? 'rl' : 'heuristic';
    }
    return 'heuristic';
}

export function shouldUseRlDogfighter(
    entity: Entity | undefined,
    botId: string | undefined,
    realmOrRuleset: ConquestRuleset | string | undefined,
): boolean {
    if (!hasTrainedDogfightWeights()) return false;
    return resolveBotAiBackend(entity, botId, realmOrRuleset) === 'rl';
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
    if (!hasTrainedMacroPolicyWeights()) return false;
    return resolveBotAiBackend(entity, botId, realmOrRuleset) === 'rl';
}
