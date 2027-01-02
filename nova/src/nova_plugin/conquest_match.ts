import * as t from 'io-ts';
import { Component } from 'nova_ecs/component';
import { excludeFromStateHash, replicationPolicies } from 'nova_ecs/plugins/multiplayer_plugin';
import { Resource } from 'nova_ecs/resource';
import type { Entity } from 'nova_ecs/entity';
import { fnv1a32 } from '../common/hash';
import {
    AURORAN_GOVT,
    AURORAN_PILOT_NAMES,
    CONQUEST_AURORA_SYSTEM,
    CONQUEST_BOT_ARCHETYPES,
    CONQUEST_BOT_MIN_DOCK_MS,
    CONQUEST_CORRIDOR_SYSTEMS,
    CONQUEST_FRONTIER_SYSTEM,
    CONQUEST_ROSTER_SIZE_PER_FACTION,
    CONQUEST_SOL_SYSTEM,
    CONQUEST_STARTING_SHIP_ID,
    CONQUEST_SYSTEM_LABELS,
    ConquestBotAiModel,
    ConquestBotAiModelCodec,
    ConquestBotArchetype,
    ConquestBotArchetypeCodec,
    ConquestBotCargoEntry,
    ConquestBotCargoEntryCodec,
    ConquestBotMode,
    ConquestBotPersonality,
    ConquestBotPersonalityCodec,
    ConquestBotState,
    ConquestFaction,
    ConquestFactionCodec,
    ConquestSectorOwner,
    ConquestSectorOwnerCodec,
    FEDERATION_GOVT,
    FEDERATION_PILOT_NAMES,
    estimateHullCombatTier,
    hullTiersForBot,
    pickConquestPersonality,
} from './conquest_config';
import { resolveArenaEscapePodTierDropShipId } from './escape_pod';
import { isVellosPersistentLicenseId } from './vellos_disciplines';
import { LANDED_REPAIR_RATE_PER_SEC } from './health_plugin';
import {
    ConquestMarketLedger,
    MarketPortSnapshot,
    MarketPortSnapshotCodec,
} from './conquest_market';

export const CONQUEST_STATE_ENTITY_UUID = 'conquest-match-state';
export const CONQUEST_TARGET_SCORE = 1_000;
export const CONQUEST_SECTOR_CAPTURE_RADIUS = 650;
export const CONQUEST_CAPTURE_RATE_PER_SHIP_PER_SEC = 8;
export const CONQUEST_MAX_CAPTURE_RATE_PER_SEC = 24;
export const CONQUEST_TICKETS_PER_SEC_PER_SECTOR = 3;
export const CONQUEST_KILL_WAR_SCORE = 15;
export const CONQUEST_HEAVY_KILL_BONUS_SCORE = 10;
export const CONQUEST_CAPTURE_WAR_SCORE = 100;
export const CONQUEST_CAPTURE_TEAM_CREDIT_BONUS = 25_000;
export const CONQUEST_VICTORY_RESET_DELAY_MS = 18_000;
export const CONQUEST_STATE_BROADCAST_INTERVAL_MS = 250;
const MAX_SCOREBOARD_PILOTS = 32;

export const ConquestSectorStateCodec = t.type({
    systemId: t.string,
    name: t.string,
    owner: ConquestSectorOwnerCodec,
    /** -100 = full Auroran control, 0 = neutral, +100 = full Federation control */
    captureProgress: t.number,
    /** Positive = Federation pushing, Negative = Auroran pushing, 0 = idle/contested */
    capturingRate: t.number,
    contested: t.boolean,
    fedShipsInZone: t.number,
    aurShipsInZone: t.number,
});
export type ConquestSectorState = t.TypeOf<typeof ConquestSectorStateCodec>;

export const ConquestPilotStatCodec = t.intersection([
    t.type({
        id: t.string,
        name: t.string,
        faction: ConquestFactionCodec,
        kills: t.number,
        captures: t.number,
        bountyEarned: t.number,
        tier: t.number,
        systemId: t.string,
        isBot: t.boolean,
    }),
    t.partial({
        aiModel: ConquestBotAiModelCodec,
        shipId: t.string,
    }),
]);
export type ConquestPilotStat = t.TypeOf<typeof ConquestPilotStatCodec>;

export const ConquestRulesetCodec = t.union([
    t.literal('conquest'),
    t.literal('ffa'),
    t.literal('ffa_mega'),
]);
export type ConquestRuleset = t.TypeOf<typeof ConquestRulesetCodec>;

export function isFfaRuleset(ruleset: ConquestRuleset | undefined): boolean {
    return ruleset === 'ffa' || ruleset === 'ffa_mega';
}

export const ConquestWorldStateCodec = t.intersection([
    t.type({
        matchNumber: t.number,
        status: t.union([t.literal('active'), t.literal('victory')]),
        targetScore: t.number,
        federationScore: t.number,
        auroranScore: t.number,
        sectors: t.array(ConquestSectorStateCodec),
        topPilots: t.array(ConquestPilotStatCodec),
        updatedAt: t.number,
    }),
    t.partial({
        ruleset: ConquestRulesetCodec,
        winner: ConquestFactionCodec,
        victoryReason: t.string,
        resetAt: t.number,
        lastAlert: t.string,
        lastAlertAt: t.number,
        marketPorts: t.array(MarketPortSnapshotCodec),
        totalContenders: t.number,
    }),
]);
export type ConquestWorldState = t.TypeOf<typeof ConquestWorldStateCodec>;

export const ConquestWorldStateComponent =
    new Component<ConquestWorldState>('ConquestWorldStateComponent');

replicationPolicies.register(ConquestWorldStateComponent, {
    codec: ConquestWorldStateCodec,
    authority: 'server',
});
excludeFromStateHash(ConquestWorldStateComponent.name);

export interface ConquestMatchOptions {
    ruleset?: ConquestRuleset;
    targetScore?: number;
    resetDelayMs?: number;
}

export interface SectorCaptureStepResult {
    flippedTo?: ConquestFaction;
    previousOwner: ConquestSectorOwner;
    neutralized: boolean;
}

export interface MatchTickResult {
    ticketTicked: boolean;
    victoryTriggered?: ConquestFaction;
    matchReset: boolean;
}

export function createInitialConquestSectors(
    ruleset: ConquestRuleset = 'conquest',
): ConquestSectorState[] {
    if (ruleset === 'ffa_mega') {
        return [{
            systemId: CONQUEST_SOL_SYSTEM,
            name: 'Sol Mega-System',
            owner: 'neutral',
            captureProgress: 0,
            capturingRate: 0,
            contested: false,
            fedShipsInZone: 0,
            aurShipsInZone: 0,
        }];
    }
    return CONQUEST_CORRIDOR_SYSTEMS.map(systemId => {
        if (isFfaRuleset(ruleset)) {
            return {
                systemId,
                name: CONQUEST_SYSTEM_LABELS[systemId] ?? systemId,
                owner: 'neutral',
                captureProgress: 0,
                capturingRate: 0,
                contested: false,
                fedShipsInZone: 0,
                aurShipsInZone: 0,
            };
        }
        const isSol = systemId === CONQUEST_SOL_SYSTEM;
        const isAurora = systemId === CONQUEST_AURORA_SYSTEM;
        return {
            systemId,
            name: CONQUEST_SYSTEM_LABELS[systemId] ?? systemId,
            owner: isSol ? 'federation' : isAurora ? 'auroran' : 'neutral',
            captureProgress: isSol ? 100 : isAurora ? -100 : 0,
            capturingRate: 0,
            contested: false,
            fedShipsInZone: 0,
            aurShipsInZone: 0,
        };
    });
}

export function createInitialConquestWorldState(
    now = 0,
    options: ConquestMatchOptions = {},
    matchNumber = 1,
): ConquestWorldState {
    const ruleset: ConquestRuleset = options.ruleset ?? 'conquest';
    return {
        ruleset,
        matchNumber,
        status: 'active',
        targetScore: options.targetScore ?? CONQUEST_TARGET_SCORE,
        federationScore: 0,
        auroranScore: 0,
        sectors: createInitialConquestSectors(ruleset),
        topPilots: [],
        totalContenders: 0,
        updatedAt: now,
    };
}

export function cloneConquestWorldState(state: ConquestWorldState): ConquestWorldState {
    return {
        ...state,
        sectors: state.sectors.map(s => ({ ...s })),
        topPilots: state.topPilots.map(p => ({ ...p })),
    };
}

/**
 * Pure orbital sector capture step.
 * - Equal forces in-zone stalemate (`contested = true`, rate = 0).
 * - Outnumbering faction pushes `captureProgress` toward +100 (Federation) or -100 (Auroran).
 * - Crossing 0 neutralizes an enemy-held sector; reaching ±100 flips ownership!
 */
export function advanceSectorCapture(
    sector: ConquestSectorState,
    fedShipsInZone: number,
    aurShipsInZone: number,
    dtSeconds: number,
): SectorCaptureStepResult {
    const previousOwner = sector.owner;
    const cleanFed = Math.max(0, Math.floor(fedShipsInZone));
    const cleanAur = Math.max(0, Math.floor(aurShipsInZone));
    const cleanDt = Math.max(0, Math.min(2, dtSeconds));

    sector.fedShipsInZone = cleanFed;
    sector.aurShipsInZone = cleanAur;
    sector.contested = cleanFed > 0 && cleanAur > 0;

    const advantage = cleanFed - cleanAur;
    if (advantage === 0) {
        sector.capturingRate = 0;
        return { previousOwner, neutralized: false };
    }

    const rawRate = advantage * CONQUEST_CAPTURE_RATE_PER_SHIP_PER_SEC;
    const clampedRate = Math.max(
        -CONQUEST_MAX_CAPTURE_RATE_PER_SEC,
        Math.min(CONQUEST_MAX_CAPTURE_RATE_PER_SEC, rawRate),
    );
    sector.capturingRate = clampedRate;

    const nextProgress = Math.max(
        -100,
        Math.min(100, sector.captureProgress + clampedRate * cleanDt),
    );
    sector.captureProgress = nextProgress;

    let flippedTo: ConquestFaction | undefined;
    let neutralized = false;

    if (nextProgress >= 100 && sector.owner !== 'federation') {
        sector.owner = 'federation';
        sector.captureProgress = 100;
        flippedTo = 'federation';
    } else if (nextProgress <= -100 && sector.owner !== 'auroran') {
        sector.owner = 'auroran';
        sector.captureProgress = -100;
        flippedTo = 'auroran';
    } else if (sector.owner === 'federation' && nextProgress <= 0) {
        sector.owner = 'neutral';
        neutralized = true;
    } else if (sector.owner === 'auroran' && nextProgress >= 0) {
        sector.owner = 'neutral';
        neutralized = true;
    }

    return { flippedTo, previousOwner, neutralized };
}

export function checkConquestVictory(
    state: ConquestWorldState,
): { winner: ConquestFaction; reason: string } | undefined {
    if (state.status !== 'active') {
        return undefined;
    }
    if (state.federationScore >= state.targetScore) {
        return {
            winner: 'federation',
            reason: `Federation reached ${state.targetScore.toLocaleString()} War Score!`,
        };
    }
    if (state.auroranScore >= state.targetScore) {
        return {
            winner: 'auroran',
            reason: `Auroran Empire reached ${state.targetScore.toLocaleString()} War Score!`,
        };
    }
    if (state.sectors.length > 0) {
        const allFed = state.sectors.every(s => s.owner === 'federation');
        if (allFed) {
            return {
                winner: 'federation',
                reason: 'Total Sector Domination — Federation controls the entire corridor!',
            };
        }
        const allAur = state.sectors.every(s => s.owner === 'auroran');
        if (allAur) {
            return {
                winner: 'auroran',
                reason: 'Total Sector Domination — Auroran Empire controls the entire corridor!',
            };
        }
    }
    return undefined;
}

export function conquestSectorOwnerMap(
    state: Pick<ConquestWorldState, 'sectors'> | undefined,
): Record<string, ConquestSectorOwner> {
    const owners: Record<string, ConquestSectorOwner> = {};
    if (!state) {
        return owners;
    }
    for (const sector of state.sectors) {
        owners[sector.systemId] = sector.owner;
    }
    return owners;
}

export function findConquestWorldState(
    entities: ReadonlyMap<string, Entity> | Iterable<Entity> | Iterable<readonly [string, Entity]>,
): ConquestWorldState | undefined {
    if ('get' in entities && typeof entities.get === 'function') {
        const direct = entities.get(CONQUEST_STATE_ENTITY_UUID)
            ?.components.get(ConquestWorldStateComponent);
        if (direct) {
            return direct;
        }
        if ('values' in entities && typeof entities.values === 'function') {
            for (const entity of entities.values()) {
                const state = entity.components.get(ConquestWorldStateComponent);
                if (state) {
                    return state;
                }
            }
            return undefined;
        }
    }
    for (const item of entities as Iterable<Entity | readonly [string, Entity]>) {
        const entity = Array.isArray(item) ? item[1] : (item as Entity);
        const state = entity.components.get(ConquestWorldStateComponent);
        if (state) {
            return state;
        }
    }
    return undefined;
}

export const CONQUEST_ROSTER_LAUNCH_STAGGER_MS = 2_200;
export const CONQUEST_BOT_RESPAWN_MIN_MS = 12_000;
export const CONQUEST_BOT_RESPAWN_RANGE_MS = 8_000;

export interface ConquestDockedBotState {
    readonly planetId: string;
    readonly planetName: string;
    readonly planetPos: [number, number];
    readonly planetRadius: number;
    readonly systemId: string;
    readonly dockedAt: number;
    dockedElapsedMs: number;
    readonly hullUpgraded: boolean;
    readonly startHealthRatio: number;
    shieldRatio: number;
    armorRatio: number;
    escapeAfterUndock: boolean;
    nextMode: ConquestBotMode;
    preferredJumpSystem?: string;
    postUndockCooldownMs?: number;
    botState: ConquestBotState;
    memoryByPilotKey?: Map<string, import('./conquest_config').BotPilotMemory>;
}

export interface ConquestRosterBot {
    readonly botId: string;
    readonly callsign: string;
    readonly faction: ConquestFaction;
    readonly factionGovt: number;
    readonly archetype: ConquestBotArchetype;
    readonly personality: ConquestBotPersonality;
    aiModel?: ConquestBotAiModel;
    readonly homeSystem: string;
    currentSystem: string;
    alive: boolean;
    spawnedInWorld: boolean;
    respawnAt: number;
    respawnRemainingMs?: number;
    kills: number;
    tier: number;
    gatheredCredits: number;
    shipId?: string;
    ownedOutfits?: Record<string, number>;
    soldStockOutfits?: Record<string, number>;
    ammoOverrides?: Record<string, number>;
    carriedCargo?: ConquestBotCargoEntry[];
    docked?: ConquestDockedBotState;
    entityUuid?: string;
    /** Last live entity UUID before docking (in-memory only, for in-flight missile kill attribution). */
    lastEntityUuid?: string;
    initialLaunchSlot?: number;
    transferredAt?: number;
    transferElapsedMs?: number;
    /** True when the bot was alive before idle hibernation or server restart and should resume with its saved tier/outfits/credits. */
    pendingResume?: boolean;
    /** True when an installed Escape Pod (`nova:188`) granted a 1-tier-lower hull replacement across its latest death. */
    escapePodInsured?: boolean;
}

export const ARENA_STATE_SCHEMA_VERSION = 1 as const;
export const CONQUEST_BOT_RESUME_STAGGER_MS = 350;

export const PersistedConquestRosterBotCodec = t.intersection([
    t.type({
        botId: t.string,
        callsign: t.string,
        faction: ConquestFactionCodec,
        factionGovt: t.number,
        archetype: ConquestBotArchetypeCodec,
        personality: ConquestBotPersonalityCodec,
        homeSystem: t.string,
        currentSystem: t.string,
        alive: t.boolean,
        kills: t.number,
        tier: t.number,
        gatheredCredits: t.number,
    }),
    t.partial({
        shipId: t.string,
        ownedOutfits: t.record(t.string, t.number),
        soldStockOutfits: t.record(t.string, t.number),
        ammoOverrides: t.record(t.string, t.number),
        carriedCargo: t.array(ConquestBotCargoEntryCodec),
        respawnRemainingMs: t.number,
    }),
]);
export type PersistedConquestRosterBot = t.TypeOf<typeof PersistedConquestRosterBotCodec>;

export const PersistedArenaRealmStateCodec = t.type({
    schemaVersion: t.literal(ARENA_STATE_SCHEMA_VERSION),
    ruleset: ConquestRulesetCodec,
    savedAt: t.number,
    matchNumber: t.number,
    federationScore: t.number,
    auroranScore: t.number,
    sectors: t.array(ConquestSectorStateCodec),
    pilotStats: t.array(ConquestPilotStatCodec),
    roster: t.array(PersistedConquestRosterBotCodec),
});
export type PersistedArenaRealmState = t.TypeOf<typeof PersistedArenaRealmStateCodec>;

export interface ArenaStateStorePort {
    readonly ready: Promise<void>;
    getRealm(realm: ConquestRuleset): PersistedArenaRealmState | undefined;
    saveRealm(realm: ConquestRuleset, state: PersistedArenaRealmState): void;
    flush(): Promise<void>;
}

export const ArenaStateStoreResource =
    new Resource<ArenaStateStorePort>('ArenaStateStoreResource');

const BALANCED_ROSTER_PERSONALITIES: readonly ConquestBotPersonality[] = [
    'raider',
    'upgrader',
    'guardian',
    'curious',
    'raider',
    'upgrader',
    'guardian',
    'opportunist',
];

function buildInitialConquestRoster(
    now: number,
    matchNumber: number,
): Map<string, ConquestRosterBot> {
    const roster = new Map<string, ConquestRosterBot>();
    const perFaction = CONQUEST_ROSTER_SIZE_PER_FACTION;

    const specs: ReadonlyArray<{
        prefix: string;
        faction: ConquestFaction;
        govt: number;
        homeSystem: string;
        names: readonly string[];
    }> = [
        {
            prefix: 'fed',
            faction: 'federation',
            govt: FEDERATION_GOVT,
            homeSystem: CONQUEST_SOL_SYSTEM,
            names: FEDERATION_PILOT_NAMES,
        },
        {
            prefix: 'aur',
            faction: 'auroran',
            govt: AURORAN_GOVT,
            homeSystem: CONQUEST_AURORA_SYSTEM,
            names: AURORAN_PILOT_NAMES,
        },
    ];

    for (const spec of specs) {
        for (let i = 0; i < perFaction; i++) {
            const nameIdx = (i + (matchNumber - 1) * 3) % spec.names.length;
            const callsign = spec.names[nameIdx]!;
            const botId = `${spec.prefix}-${i}`;
            const archetype = CONQUEST_BOT_ARCHETYPES[i % CONQUEST_BOT_ARCHETYPES.length]!;
            const personality = BALANCED_ROSTER_PERSONALITIES[i]
                ?? pickConquestPersonality(`${botId}:m${matchNumber}`, archetype);
            const staggerMs = i * CONQUEST_ROSTER_LAUNCH_STAGGER_MS;
            roster.set(botId, {
                botId,
                callsign,
                faction: spec.faction,
                factionGovt: spec.govt,
                archetype,
                personality,
                homeSystem: spec.homeSystem,
                currentSystem: spec.homeSystem,
                alive: false,
                spawnedInWorld: false,
                respawnAt: now + staggerMs,
                respawnRemainingMs: staggerMs,
                kills: 0,
                tier: 0,
                gatheredCredits: 0,
                initialLaunchSlot: i,
            });
        }
    }
    return roster;
}

function buildInitialFfaRoster(
    now: number,
    roundNumber: number,
    singleSystem = false,
): Map<string, ConquestRosterBot> {
    const roster = new Map<string, ConquestRosterBot>();
    const totalBots = CONQUEST_ROSTER_SIZE_PER_FACTION * 2;
    const ffaPersonalities: readonly ConquestBotPersonality[] = [
        'raider',
        'upgrader',
        'curious',
        'guardian',
        'opportunist',
        'upgrader',
        'raider',
        'curious',
        'raider',
        'upgrader',
        'opportunist',
        'guardian',
        'curious',
        'upgrader',
        'raider',
        'opportunist',
    ];
    // Distribute persistent FFA contenders across all 3 systems (6 Sol, 6 Aurora, 4 Frontier)
    // in corridor FFA, or all 16 inside Sol Mega-System when `singleSystem` is true,
    // mixing Federation, Auroran, and Vell-os ('striker') ship archetype trees.
    const homeSystems: readonly string[] = [
        CONQUEST_SOL_SYSTEM, CONQUEST_SOL_SYSTEM, CONQUEST_SOL_SYSTEM,
        CONQUEST_SOL_SYSTEM, CONQUEST_SOL_SYSTEM, CONQUEST_SOL_SYSTEM,
        CONQUEST_AURORA_SYSTEM, CONQUEST_AURORA_SYSTEM, CONQUEST_AURORA_SYSTEM,
        CONQUEST_AURORA_SYSTEM, CONQUEST_AURORA_SYSTEM, CONQUEST_AURORA_SYSTEM,
        CONQUEST_FRONTIER_SYSTEM, CONQUEST_FRONTIER_SYSTEM,
        CONQUEST_FRONTIER_SYSTEM, CONQUEST_FRONTIER_SYSTEM,
    ];
    const slotBySystem = new Map<string, number>();

    for (let i = 0; i < totalBots; i++) {
        const homeSystem = singleSystem
            ? CONQUEST_SOL_SYSTEM
            : (homeSystems[i] ?? CONQUEST_FRONTIER_SYSTEM);
        const useAuroran = singleSystem
            ? i % 2 === 1
            : (homeSystem === CONQUEST_AURORA_SYSTEM
                || (homeSystem === CONQUEST_FRONTIER_SYSTEM && i % 2 === 1));
        const faction: ConquestFaction = useAuroran ? 'auroran' : 'federation';
        const factionGovt = useAuroran ? AURORAN_GOVT : FEDERATION_GOVT;
        const pool = useAuroran ? AURORAN_PILOT_NAMES : FEDERATION_PILOT_NAMES;
        const poolOffset = useAuroran ? Math.floor(i / 2) : i;
        const callsign = pool[(poolOffset + (roundNumber - 1) * 3) % pool.length]!;
        const botId = `ffa-${i}`;
        const archetype = CONQUEST_BOT_ARCHETYPES[i % CONQUEST_BOT_ARCHETYPES.length]!;
        const personality = ffaPersonalities[i]
            ?? pickConquestPersonality(`${botId}:r${roundNumber}`, archetype);
        const launchSlot = slotBySystem.get(homeSystem) ?? 0;
        slotBySystem.set(homeSystem, launchSlot + 1);
        const staggerMs = singleSystem
            ? Math.floor(launchSlot / 2) * CONQUEST_ROSTER_LAUNCH_STAGGER_MS
            : launchSlot * CONQUEST_ROSTER_LAUNCH_STAGGER_MS;
        roster.set(botId, {
            botId,
            callsign,
            faction,
            factionGovt,
            archetype,
            personality,
            homeSystem,
            currentSystem: homeSystem,
            alive: false,
            spawnedInWorld: false,
            respawnAt: now + staggerMs,
            respawnRemainingMs: staggerMs,
            kills: 0,
            tier: 0,
            gatheredCredits: 0,
            initialLaunchSlot: launchSlot,
        });
    }
    return roster;
}

/**
 * Shared server-authoritative Arena match controller spanning corridor rooms
 * (`Sol`, `Frontier`, `Aurora`) or the single star-centered `Sol Mega-System`
 * in the Node process. Supports Team Galactic Conquest (`ruleset: 'conquest'`),
 * Endless FFA Corridor (`ruleset: 'ffa'`), and Star-Centered FFA Mega-System
 * (`ruleset: 'ffa_mega'`).
 */
export class ConquestMatchController {
    private state: ConquestWorldState;
    private readonly pilotStats = new Map<string, ConquestPilotStat>();
    private roster: Map<string, ConquestRosterBot>;
    private readonly ruleset: ConquestRuleset;
    private readonly resetDelayMs: number;
    private readonly targetScore: number;
    private lastTicketTickAt?: number;
    private version = 1;
    private matchGeneration = 1;
    private botResetGeneration = 1;
    private readonly anchoredLaunchSystems = new Set<string>();
    private readonly market = new ConquestMarketLedger();

    constructor(options: ConquestMatchOptions = {}, now = 0) {
        this.ruleset = options.ruleset ?? 'conquest';
        this.targetScore = options.targetScore ?? CONQUEST_TARGET_SCORE;
        this.resetDelayMs = options.resetDelayMs ?? CONQUEST_VICTORY_RESET_DELAY_MS;
        this.state = createInitialConquestWorldState(now, {
            ruleset: this.ruleset,
            targetScore: this.targetScore,
            resetDelayMs: this.resetDelayMs,
        });
        this.roster = this.buildRoster(now, 1);
    }

    private buildRoster(now: number, matchNumber: number): Map<string, ConquestRosterBot> {
        return isFfaRuleset(this.ruleset)
            ? buildInitialFfaRoster(now, matchNumber, this.ruleset === 'ffa_mega')
            : buildInitialConquestRoster(now, matchNumber);
    }

    registerMarketPort(planetId: string): void {
        this.market.registerPort(planetId);
    }

    getMarketMultiplier(planetId: string, commodity: string, now?: number): number {
        return this.market.getMultiplier(planetId, commodity, now);
    }

    recordMarketDelivery(
        planetId: string,
        commodity: string,
        tons: number,
        now: number,
        competingPortIds?: readonly string[],
    ): void {
        if (this.market.recordDelivery(planetId, commodity, tons, now, competingPortIds)) {
            this.state.updatedAt = now;
            this.version++;
        }
    }

    getMarketSnapshot(): MarketPortSnapshot[] {
        return this.market.toSnapshot();
    }

    getRuleset(): ConquestRuleset {
        return this.ruleset;
    }

    getState(): ConquestWorldState {
        return this.state;
    }

    getVersion(): number {
        return this.version;
    }

    getMatchGeneration(): number {
        return this.matchGeneration;
    }

    getBotResetGeneration(): number {
        return this.botResetGeneration;
    }

    getRoster(): ConquestRosterBot[] {
        return [...this.roster.values()];
    }

    /** Zero-allocation iterator over roster entries for 60 Hz simulation loops. */
    rosterValues(): IterableIterator<ConquestRosterBot> {
        return this.roster.values();
    }

    getRosterBot(botId: string): ConquestRosterBot | undefined {
        return this.roster.get(botId);
    }

    /**
     * Resolves a roster bot by its current `entityUuid` or just-docked
     * `lastEntityUuid` so in-flight missiles landing right after docking still
     * attribute kill & bounty credit cleanly.
     */
    findRosterBotByEntityUuid(entityUuid: string | undefined): ConquestRosterBot | undefined {
        if (!entityUuid) return undefined;
        for (const bot of this.roster.values()) {
            if (bot.entityUuid === entityUuid) {
                return bot;
            }
            if (bot.docked !== undefined && bot.lastEntityUuid === entityUuid) {
                return bot;
            }
        }
        return undefined;
    }

    /**
     * Decrements respawn/resume cooldowns (`respawnRemainingMs`) for dead bots
     * whose `homeSystem === systemId` AND hibernated/restored bots (`pendingResume`)
     * whose `currentSystem === systemId` using local room `dtSeconds`.
     */
    stepRosterRespawns(systemId: string, dtSeconds: number): void {
        const cleanDtMs = Number.isFinite(dtSeconds) && dtSeconds > 0
            ? Math.min(1, dtSeconds) * 1_000
            : 0;
        if (cleanDtMs <= 0) {
            return;
        }
        for (const bot of this.roster.values()) {
            const targetSystem = bot.pendingResume ? bot.currentSystem : bot.homeSystem;
            if (
                targetSystem === systemId
                && !bot.alive
                && !bot.spawnedInWorld
                && !bot.docked
                && bot.respawnRemainingMs !== undefined
                && bot.respawnRemainingMs > 0
            ) {
                bot.respawnRemainingMs = Math.max(0, bot.respawnRemainingMs - cleanDtMs);
            }
        }
    }

    /**
     * Claims the next hibernated or disk-restored roster bot ready to resume in
     * `systemId`, preserving its exact persisted tier, credits, outfits, cargo,
     * and kill count instead of resetting it to a Tier 0 Shuttle.
     */
    claimDueResumeLaunch(systemId: string, now: number): ConquestRosterBot | undefined {
        for (const bot of this.roster.values()) {
            if (
                !bot.pendingResume
                || bot.currentSystem !== systemId
                || bot.alive
                || bot.spawnedInWorld
                || bot.docked
            ) {
                continue;
            }
            const ready = bot.respawnRemainingMs !== undefined
                ? bot.respawnRemainingMs <= 0
                : now >= bot.respawnAt;
            if (!ready) {
                continue;
            }
            bot.alive = true;
            bot.spawnedInWorld = true;
            bot.pendingResume = false;
            bot.initialLaunchSlot = undefined;
            bot.transferredAt = undefined;
            bot.transferElapsedMs = undefined;
            bot.respawnRemainingMs = undefined;
            return bot;
        }
        return undefined;
    }

    /**
     * Claims the next roster bot ready to launch from its home planet in
     * `systemId` (either initial match launch or after death respawn cooldown).
     * Never spawns mid-space, never spawns in non-home systems, and never
     * clobbers hibernated/restored `pendingResume` bots.
     */
    claimDueHomeLaunch(systemId: string, now: number): ConquestRosterBot | undefined {
        if (!this.anchoredLaunchSystems.has(systemId)) {
            this.anchoredLaunchSystems.add(systemId);
            for (const bot of this.roster.values()) {
                if (
                    bot.homeSystem === systemId
                    && !bot.alive
                    && !bot.spawnedInWorld
                    && !bot.pendingResume
                    && bot.initialLaunchSlot !== undefined
                ) {
                    const staggerMs = bot.initialLaunchSlot * CONQUEST_ROSTER_LAUNCH_STAGGER_MS;
                    bot.respawnAt = now + staggerMs;
                    if (bot.respawnRemainingMs === undefined) {
                        bot.respawnRemainingMs = staggerMs;
                    }
                }
            }
        }
        for (const bot of this.roster.values()) {
            const ready = bot.respawnRemainingMs !== undefined
                ? bot.respawnRemainingMs <= 0
                : now >= bot.respawnAt;
            if (
                bot.homeSystem === systemId
                && !bot.alive
                && !bot.spawnedInWorld
                && !bot.docked
                && !bot.pendingResume
                && ready
            ) {
                bot.alive = true;
                bot.spawnedInWorld = true;
                bot.currentSystem = systemId;
                if (bot.escapePodInsured) {
                    bot.escapePodInsured = false;
                } else {
                    bot.tier = 0;
                    bot.gatheredCredits = 0;
                    bot.shipId = undefined;
                    // Preserve permanent Vell-os attunement licenses across respawns (matches human rule)
                    const vellosOnly: Record<string, number> = {};
                    let hasVellos = false;
                    if (bot.ownedOutfits) {
                        for (const [k, v] of Object.entries(bot.ownedOutfits)) {
                            if (isVellosPersistentLicenseId(k) && v > 0) {
                                vellosOnly[k] = v;
                                hasVellos = true;
                            }
                        }
                    }
                    bot.ownedOutfits = hasVellos ? vellosOnly : undefined;
                    bot.soldStockOutfits = undefined;
                    bot.ammoOverrides = undefined;
                }
                bot.carriedCargo = undefined;
                bot.docked = undefined;
                bot.initialLaunchSlot = undefined;
                bot.transferredAt = undefined;
                bot.transferElapsedMs = undefined;
                bot.respawnRemainingMs = undefined;
                return bot;
            }
        }
        return undefined;
    }

    markBotSpawned(botId: string, systemId: string, entityUuid: string, shipId?: string): void {
        const bot = this.roster.get(botId);
        if (!bot) return;
        bot.alive = true;
        bot.spawnedInWorld = true;
        bot.pendingResume = false;
        bot.currentSystem = systemId;
        bot.entityUuid = entityUuid;
        bot.lastEntityUuid = entityUuid;
        bot.transferredAt = undefined;
        bot.transferElapsedMs = undefined;
        bot.respawnRemainingMs = undefined;
        bot.docked = undefined;
        if (shipId !== undefined) bot.shipId = shipId;
        const stat = this.pilotStats.get(botId);
        if (stat) {
            stat.tier = estimateHullCombatTier(bot.shipId, bot.tier);
            stat.systemId = systemId;
            if (bot.shipId !== undefined) stat.shipId = bot.shipId;
            if (bot.aiModel !== undefined) stat.aiModel = bot.aiModel;
            if (this.refreshTopPilots()) {
                this.version++;
            }
        }
    }

    dockRosterBot(
        botId: string,
        entityUuid: string,
        docked: ConquestDockedBotState,
        shipId?: string,
    ): boolean {
        const bot = this.roster.get(botId);
        if (
            !bot
            || !bot.alive
            || !bot.spawnedInWorld
            || (bot.entityUuid && bot.entityUuid !== entityUuid)
        ) {
            return false;
        }
        bot.alive = true;
        bot.spawnedInWorld = false;
        bot.lastEntityUuid = entityUuid;
        bot.entityUuid = undefined;
        bot.transferredAt = undefined;
        bot.transferElapsedMs = undefined;
        bot.respawnRemainingMs = undefined;
        bot.currentSystem = docked.systemId;
        bot.tier = docked.botState.tier;
        bot.gatheredCredits = docked.botState.gatheredCredits;
        if (shipId !== undefined) bot.shipId = shipId;
        if (docked.botState.ownedOutfits) {
            bot.ownedOutfits = { ...docked.botState.ownedOutfits };
        }
        bot.soldStockOutfits = docked.botState.soldStockOutfits
            ? { ...docked.botState.soldStockOutfits }
            : undefined;
        bot.ammoOverrides = docked.botState.ammoOverrides
            ? { ...docked.botState.ammoOverrides }
            : undefined;
        bot.carriedCargo = docked.botState.carriedCargo?.map(c => ({ ...c }));
        bot.docked = docked;
        const stat = this.pilotStats.get(botId);
        if (stat) {
            stat.tier = estimateHullCombatTier(bot.shipId, bot.tier);
            stat.systemId = docked.systemId;
            if (bot.shipId !== undefined) stat.shipId = bot.shipId;
            if (this.refreshTopPilots()) {
                this.state.updatedAt = docked.dockedAt;
                this.version++;
            }
        }
        return true;
    }

    /**
     * Advances gradual repair at `LANDED_REPAIR_RATE_PER_SEC` (0.25/s) and
     * elapsed dwell (`dockedElapsedMs`) for all docked roster bots in
     * `systemId` using local room `dtSeconds`, returning those ready to undock.
     * By default, undocks once `dockedElapsedMs >= CONQUEST_BOT_MIN_DOCK_MS`
     * AND >= 98% shield & armor; an optional `shouldUndock` predicate lets RL
     * bots trade off further healing & waiting for campers to leave vs. time.
     */
    stepDockedBotRepairs(
        systemId: string,
        dtSeconds: number,
        shouldUndock?: (bot: ConquestRosterBot) => boolean,
    ): ConquestRosterBot[] {
        const ready: ConquestRosterBot[] = [];
        const cleanDt = Number.isFinite(dtSeconds) && dtSeconds > 0 ? Math.min(1, dtSeconds) : 0;
        const deltaRepair = LANDED_REPAIR_RATE_PER_SEC * cleanDt;
        const deltaMs = cleanDt * 1_000;
        for (const bot of this.roster.values()) {
            const docked = bot.docked;
            if (!bot.alive || bot.spawnedInWorld || !docked || docked.systemId !== systemId) {
                continue;
            }
            if (deltaMs > 0) {
                docked.dockedElapsedMs += deltaMs;
            }
            if (deltaRepair > 0) {
                docked.shieldRatio = Math.min(1, docked.shieldRatio + deltaRepair);
                docked.armorRatio = Math.min(1, docked.armorRatio + deltaRepair);
            }
            if (docked.dockedElapsedMs < CONQUEST_BOT_MIN_DOCK_MS) {
                continue;
            }
            const readyNow = shouldUndock
                ? shouldUndock(bot)
                : (docked.shieldRatio >= 0.98 && docked.armorRatio >= 0.98);
            if (readyNow) {
                ready.push(bot);
            }
        }
        return ready;
    }

    /**
     * Advances elapsed transfer timers ONLY for bots currently in-flight toward
     * `systemId` using local room `dtSeconds`, preventing cross-room clock skew
     * from falsely killing transferring bots while still recovering genuinely
     * stuck transfers after `timeoutMs` (default 15s).
     */
    stepTransferTimeouts(
        systemId: string,
        dtSeconds: number,
        now: number,
        timeoutMs = 15_000,
    ): void {
        const cleanDtMs = Number.isFinite(dtSeconds) && dtSeconds > 0
            ? Math.min(1, dtSeconds) * 1_000
            : 0;
        if (cleanDtMs <= 0) {
            return;
        }
        for (const bot of this.roster.values()) {
            if (
                bot.alive
                && !bot.spawnedInWorld
                && !bot.docked
                && bot.currentSystem === systemId
                && bot.transferElapsedMs !== undefined
            ) {
                bot.transferElapsedMs += cleanDtMs;
                if (bot.transferElapsedMs >= timeoutMs) {
                    this.markBotDied(bot.botId, now);
                }
            }
        }
    }

    markBotTransferred(
        botId: string | undefined,
        toSystem: string,
        tier: number,
        gatheredCredits: number,
        now?: number,
    ): void {
        if (!botId) return;
        const bot = this.roster.get(botId);
        if (!bot) return;
        bot.alive = true;
        bot.spawnedInWorld = false;
        bot.currentSystem = toSystem;
        bot.tier = tier;
        bot.gatheredCredits = gatheredCredits;
        bot.entityUuid = undefined;
        bot.docked = undefined;
        bot.transferredAt = now;
        bot.transferElapsedMs = 0;
        bot.respawnRemainingMs = undefined;
    }

    markBotArrived(
        botId: string | undefined,
        systemId: string,
        entityUuid: string,
        tier?: number,
        gatheredCredits?: number,
        ownedOutfits?: Readonly<Record<string, number>>,
    ): void {
        if (!botId) return;
        const bot = this.roster.get(botId);
        if (!bot) return;
        bot.alive = true;
        bot.spawnedInWorld = true;
        bot.pendingResume = false;
        bot.currentSystem = systemId;
        bot.entityUuid = entityUuid;
        bot.lastEntityUuid = entityUuid;
        bot.transferredAt = undefined;
        bot.transferElapsedMs = undefined;
        bot.respawnRemainingMs = undefined;
        bot.docked = undefined;
        if (tier !== undefined) bot.tier = tier;
        if (gatheredCredits !== undefined) bot.gatheredCredits = gatheredCredits;
        if (ownedOutfits) bot.ownedOutfits = { ...ownedOutfits };
        const stat = this.pilotStats.get(botId);
        if (stat) {
            stat.tier = estimateHullCombatTier(bot.shipId, bot.tier);
            stat.systemId = systemId;
            if (bot.shipId !== undefined) stat.shipId = bot.shipId;
            if (this.refreshTopPilots()) {
                this.version++;
            }
        }
    }

    markBotDied(
        botId: string | undefined,
        now: number,
        respawnCooldownMs?: number,
    ): void {
        if (!botId) return;
        const bot = this.roster.get(botId);
        if (!bot) return;
        const delayMs = respawnCooldownMs ?? (
            CONQUEST_BOT_RESPAWN_MIN_MS
            + (fnv1a32(`${botId}:${Math.floor(now)}`) % CONQUEST_BOT_RESPAWN_RANGE_MS)
        );
        bot.alive = false;
        bot.spawnedInWorld = false;
        bot.pendingResume = false;
        bot.entityUuid = undefined;
        bot.lastEntityUuid = undefined;
        bot.transferredAt = undefined;
        bot.transferElapsedMs = undefined;
        bot.docked = undefined;
        bot.carriedCargo = undefined;
        bot.currentSystem = bot.homeSystem;
        // Preserve permanent Vell-os attunement licenses across death (matches human rule)
        const vellosOnly: Record<string, number> = {};
        let hasVellos = false;
        if (bot.ownedOutfits) {
            for (const [k, v] of Object.entries(bot.ownedOutfits)) {
                if (isVellosPersistentLicenseId(k) && v > 0) {
                    vellosOnly[k] = v;
                    hasVellos = true;
                }
            }
        }
        // Arena Escape Pod Hull Insurance (`nova:188`): consume 1 Escape Pod to drop
        // strictly 1 hull tier (stock outfits, keeping credits & Vell-os licenses)
        // instead of wiping all the way back to a Tier 0 Shuttle with 0 credits.
        const podCount = bot.ownedOutfits?.['nova:188'] ?? 0;
        if (podCount > 0) {
            const tiers = hullTiersForBot(bot.factionGovt, bot.archetype);
            if (bot.shipId) {
                const droppedShipId = resolveArenaEscapePodTierDropShipId(bot.shipId, {
                    fallbackTiers: tiers,
                    fallbackTier: bot.tier,
                });
                if (droppedShipId === CONQUEST_STARTING_SHIP_ID) {
                    bot.shipId = undefined;
                    bot.tier = 0;
                } else {
                    bot.shipId = droppedShipId;
                    bot.tier = estimateHullCombatTier(droppedShipId);
                }
            } else {
                bot.tier = Math.max(0, bot.tier - 1);
            }
            bot.ownedOutfits = hasVellos ? vellosOnly : undefined;
            bot.soldStockOutfits = undefined;
            bot.ammoOverrides = undefined;
            bot.escapePodInsured = true;
        } else {
            bot.escapePodInsured = false;
            bot.shipId = undefined;
            bot.ownedOutfits = hasVellos ? vellosOnly : undefined;
            bot.soldStockOutfits = undefined;
            bot.ammoOverrides = undefined;
            bot.tier = 0;
            bot.gatheredCredits = 0;
        }
        bot.respawnAt = now + delayMs;
        bot.respawnRemainingMs = delayMs;
        const stat = this.pilotStats.get(botId);
        if (stat) {
            stat.tier = estimateHullCombatTier(bot.shipId, bot.tier);
            stat.systemId = bot.homeSystem;
            if (bot.shipId !== undefined) {
                stat.shipId = bot.shipId;
            } else if (bot.tier === 0) {
                stat.shipId = CONQUEST_STARTING_SHIP_ID;
            } else {
                delete stat.shipId;
            }
            if (this.refreshTopPilots()) {
                this.state.updatedAt = now;
                this.version++;
            }
        }
    }

    syncRosterBotProgress(
        botId: string | undefined,
        systemId: string,
        tier: number,
        gatheredCredits: number,
        entityUuid: string,
        ownedOutfits?: Readonly<Record<string, number>>,
        shipId?: string,
        carriedCargo?: readonly ConquestBotCargoEntry[],
    ): void {
        if (!botId) return;
        const bot = this.roster.get(botId);
        if (
            !bot
            || !bot.alive
            || !bot.spawnedInWorld
            || (bot.entityUuid && bot.entityUuid !== entityUuid)
        ) {
            return;
        }
        bot.currentSystem = systemId;
        bot.tier = tier;
        bot.gatheredCredits = gatheredCredits;
        bot.entityUuid = entityUuid;
        bot.lastEntityUuid = entityUuid;
        if (ownedOutfits) bot.ownedOutfits = { ...ownedOutfits };
        if (shipId !== undefined) bot.shipId = shipId;
        if (carriedCargo !== undefined) {
            bot.carriedCargo = carriedCargo.length > 0
                ? carriedCargo.map(c => ({ ...c }))
                : undefined;
        }
        const stat = this.pilotStats.get(botId);
        if (stat) {
            stat.tier = estimateHullCombatTier(bot.shipId, bot.tier);
            stat.systemId = systemId;
            if (bot.shipId !== undefined) stat.shipId = bot.shipId;
        }
    }

    /**
     * Hibernates the realm cleanly when idle (no human players connected):
     * detaches all live/docked/transferring bot entities without resetting their
     * tiers, credits, outfits, cargo, kills, or leaderboard so they immediately
     * resume when the next player joins!
     */
    hibernate(now: number): void {
        this.anchoredLaunchSystems.clear();
        let resumeSlot = 0;
        for (const bot of this.roster.values()) {
            const wasAlive = bot.alive || Boolean(bot.pendingResume);
            bot.alive = false;
            bot.spawnedInWorld = false;
            bot.entityUuid = undefined;
            bot.lastEntityUuid = undefined;
            bot.transferredAt = undefined;
            bot.transferElapsedMs = undefined;
            bot.docked = undefined;
            if (wasAlive) {
                bot.pendingResume = true;
                const staggerMs = resumeSlot * CONQUEST_BOT_RESUME_STAGGER_MS;
                resumeSlot++;
                bot.respawnAt = now + staggerMs;
                bot.respawnRemainingMs = staggerMs;
                bot.initialLaunchSlot = undefined;
            }
        }
        this.state.updatedAt = now;
        this.refreshTopPilots();
        this.version++;
    }

    /** Serializes the full persistent Arena realm snapshot for disk storage. */
    exportPersistentState(now: number): PersistedArenaRealmState {
        const roster: PersistedConquestRosterBot[] = [];
        for (const bot of this.roster.values()) {
            const isAliveOrPending = bot.alive || Boolean(bot.pendingResume);
            const entry: PersistedConquestRosterBot = {
                botId: bot.botId,
                callsign: bot.callsign,
                faction: bot.faction,
                factionGovt: bot.factionGovt,
                archetype: bot.archetype,
                personality: bot.personality,
                homeSystem: bot.homeSystem,
                currentSystem: bot.currentSystem,
                alive: isAliveOrPending,
                kills: Math.max(0, Math.floor(bot.kills)),
                tier: Math.max(0, Math.floor(bot.tier)),
                gatheredCredits: Math.max(0, Math.floor(bot.gatheredCredits)),
                ...(bot.shipId !== undefined ? { shipId: bot.shipId } : {}),
                ...(bot.ownedOutfits ? { ownedOutfits: { ...bot.ownedOutfits } } : {}),
                ...(bot.soldStockOutfits ? { soldStockOutfits: { ...bot.soldStockOutfits } } : {}),
                ...(bot.ammoOverrides ? { ammoOverrides: { ...bot.ammoOverrides } } : {}),
                ...(bot.carriedCargo && bot.carriedCargo.length > 0
                    ? { carriedCargo: bot.carriedCargo.map(c => ({ ...c })) }
                    : {}),
                ...(!isAliveOrPending && bot.respawnRemainingMs !== undefined
                    ? { respawnRemainingMs: Math.max(0, Math.round(bot.respawnRemainingMs)) }
                    : {}),
            };
            roster.push(entry);
        }
        return {
            schemaVersion: ARENA_STATE_SCHEMA_VERSION,
            ruleset: this.ruleset,
            savedAt: now,
            matchNumber: this.state.matchNumber,
            federationScore: this.state.federationScore,
            auroranScore: this.state.auroranScore,
            sectors: this.state.sectors.map(s => ({ ...s })),
            pilotStats: [...this.pilotStats.values()].map(p => ({ ...p })),
            roster,
        };
    }

    /**
     * Restores a previously persisted Arena realm snapshot from disk. Live bots
     * are marked `pendingResume = true` so they re-enter their saved system with
     * their exact tier, hull, outfits, credits, and cargo as soon as the room wakes.
     */
    restorePersistentState(snapshot: PersistedArenaRealmState, now: number): boolean {
        if (snapshot.ruleset !== this.ruleset || snapshot.roster.length === 0) {
            return false;
        }
        const restoredRoster = new Map<string, ConquestRosterBot>();
        let resumeSlot = 0;
        let freshSlot = 0;
        for (const saved of snapshot.roster) {
            const validSystem = this.ruleset === 'ffa_mega'
                ? CONQUEST_SOL_SYSTEM
                : saved.currentSystem;
            const validHome = this.ruleset === 'ffa_mega'
                ? CONQUEST_SOL_SYSTEM
                : saved.homeSystem;
            if (saved.alive) {
                const staggerMs = resumeSlot * CONQUEST_BOT_RESUME_STAGGER_MS;
                resumeSlot++;
                restoredRoster.set(saved.botId, {
                    botId: saved.botId,
                    callsign: saved.callsign,
                    faction: saved.faction,
                    factionGovt: saved.factionGovt,
                    archetype: saved.archetype,
                    personality: saved.personality,
                    homeSystem: validHome,
                    currentSystem: validSystem,
                    alive: false,
                    spawnedInWorld: false,
                    pendingResume: true,
                    respawnAt: now + staggerMs,
                    respawnRemainingMs: staggerMs,
                    kills: Math.max(0, Math.floor(saved.kills)),
                    tier: Math.max(0, Math.floor(saved.tier)),
                    gatheredCredits: Math.max(0, Math.floor(saved.gatheredCredits)),
                    ...(saved.shipId !== undefined ? { shipId: saved.shipId } : {}),
                    ...(saved.ownedOutfits ? { ownedOutfits: { ...saved.ownedOutfits } } : {}),
                    ...(saved.soldStockOutfits ? { soldStockOutfits: { ...saved.soldStockOutfits } } : {}),
                    ...(saved.ammoOverrides ? { ammoOverrides: { ...saved.ammoOverrides } } : {}),
                    ...(saved.carriedCargo && saved.carriedCargo.length > 0
                        ? { carriedCargo: saved.carriedCargo.map(c => ({ ...c })) }
                        : {}),
                });
            } else {
                const delayMs = saved.respawnRemainingMs
                    ?? (freshSlot * CONQUEST_ROSTER_LAUNCH_STAGGER_MS);
                freshSlot++;
                restoredRoster.set(saved.botId, {
                    botId: saved.botId,
                    callsign: saved.callsign,
                    faction: saved.faction,
                    factionGovt: saved.factionGovt,
                    archetype: saved.archetype,
                    personality: saved.personality,
                    homeSystem: validHome,
                    currentSystem: validHome,
                    alive: false,
                    spawnedInWorld: false,
                    pendingResume: false,
                    respawnAt: now + delayMs,
                    respawnRemainingMs: delayMs,
                    kills: Math.max(0, Math.floor(saved.kills)),
                    tier: 0,
                    gatheredCredits: 0,
                    initialLaunchSlot: freshSlot - 1,
                });
            }
        }

        this.roster = restoredRoster;
        this.anchoredLaunchSystems.clear();
        this.pilotStats.clear();
        for (const stat of snapshot.pilotStats) {
            this.pilotStats.set(stat.id, { ...stat });
        }
        // Reconcile restored roster bots & leaderboard entries so kills, tier, and shipId never drift.
        for (const rb of this.roster.values()) {
            const stat = this.pilotStats.get(rb.botId);
            if (!stat) continue;
            const reconciledKills = Math.max(rb.kills, stat.kills);
            rb.kills = reconciledKills;
            stat.kills = reconciledKills;
            if (!rb.alive && !rb.pendingResume) {
                stat.shipId = rb.shipId ?? CONQUEST_STARTING_SHIP_ID;
            } else if (!stat.shipId) {
                const backfilledShipId = rb.shipId ?? (rb.tier === 0 ? CONQUEST_STARTING_SHIP_ID : undefined);
                if (backfilledShipId !== undefined) {
                    stat.shipId = backfilledShipId;
                }
            }
            stat.tier = estimateHullCombatTier(stat.shipId ?? rb.shipId, rb.tier);
        }
        const defaultSectors = createInitialConquestSectors(this.ruleset);
        const restoredSectors = defaultSectors.map(def => {
            const match = snapshot.sectors.find(s => s.systemId === def.systemId);
            return match ? { ...match, fedShipsInZone: 0, aurShipsInZone: 0, contested: false, capturingRate: 0 } : def;
        });
        this.state = {
            ruleset: this.ruleset,
            matchNumber: Math.max(1, Math.floor(snapshot.matchNumber)),
            status: 'active',
            targetScore: this.targetScore,
            federationScore: isFfaRuleset(this.ruleset) ? 0 : Math.max(0, snapshot.federationScore),
            auroranScore: isFfaRuleset(this.ruleset) ? 0 : Math.max(0, snapshot.auroranScore),
            sectors: restoredSectors,
            topPilots: [],
            updatedAt: now,
        };
        this.lastTicketTickAt = undefined;
        this.refreshTopPilots();
        this.version++;
        return true;
    }

    getSector(systemId: string): ConquestSectorState | undefined {
        return this.state.sectors.find(s => s.systemId === systemId);
    }

    getSectorOwner(systemId: string): ConquestSectorOwner {
        return this.getSector(systemId)?.owner ?? 'neutral';
    }

    /**
     * Resets ONLY the persistent AI bot roster (bumping `botResetGeneration` so
     * all 3 live rooms cleanly despawn old bots and relaunch fresh Tier 0 bots
     * from planets without resetting human pilots or incrementing `matchNumber`).
     */
    resetBots(now: number, alertMessage = 'Admin reset arena bots.'): ConquestWorldState {
        this.botResetGeneration++;
        this.anchoredLaunchSystems.clear();
        this.roster = this.buildRoster(now, this.state.matchNumber);
        for (const [id, stat] of [...this.pilotStats]) {
            if (stat.isBot) {
                this.pilotStats.delete(id);
            }
        }
        this.state.lastAlert = alertMessage;
        this.state.lastAlertAt = now;
        this.state.updatedAt = now;
        this.refreshTopPilots();
        this.version++;
        return this.state;
    }

    resetMatch(
        now: number,
        incrementMatchNumber = true,
        alertMessage?: string,
    ): ConquestWorldState {
        const nextMatch = incrementMatchNumber ? this.state.matchNumber + 1 : 1;
        this.pilotStats.clear();
        this.lastTicketTickAt = undefined;
        this.matchGeneration++;
        this.botResetGeneration++;
        this.anchoredLaunchSystems.clear();
        this.market.reset();
        this.roster = this.buildRoster(now, nextMatch);
        this.state = createInitialConquestWorldState(
            now,
            {
                ruleset: this.ruleset,
                targetScore: this.targetScore,
                resetDelayMs: this.resetDelayMs,
            },
            nextMatch,
        );
        if (alertMessage) {
            this.state.lastAlert = alertMessage;
            this.state.lastAlertAt = now;
        } else if (incrementMatchNumber) {
            this.state.lastAlert = isFfaRuleset(this.ruleset)
                ? `Round #${nextMatch} begun — hunt whales and upgrade endlessly!`
                : `Match #${nextMatch} begun — contest the Frontier Sector!`;
            this.state.lastAlertAt = now;
        }
        this.version++;
        return this.state;
    }

    setAlert(text: string, now: number): void {
        this.state.lastAlert = text;
        this.state.lastAlertAt = now;
        this.state.updatedAt = now;
        this.version++;
    }

    addWarScore(faction: ConquestFaction, points: number, now: number): void {
        if (isFfaRuleset(this.ruleset) || this.state.status !== 'active' || points <= 0) {
            return;
        }
        if (faction === 'federation') {
            this.state.federationScore = Math.min(
                this.state.targetScore,
                Math.round(this.state.federationScore + points),
            );
        } else {
            this.state.auroranScore = Math.min(
                this.state.targetScore,
                Math.round(this.state.auroranScore + points),
            );
        }
        this.state.updatedAt = now;
        this.evaluateVictory(now);
        this.version++;
    }

    upsertPilot(pilot: {
        id: string;
        name: string;
        faction: ConquestFaction;
        tier: number;
        systemId: string;
        isBot: boolean;
        aiModel?: ConquestBotAiModel;
        shipId?: string;
    }): ConquestPilotStat {
        const rosterBot = pilot.isBot ? this.roster.get(pilot.id) : undefined;
        const aiModel = pilot.aiModel ?? rosterBot?.aiModel;
        const shipId = pilot.shipId ?? rosterBot?.shipId;
        let entry = this.pilotStats.get(pilot.id);
        if (!entry) {
            entry = {
                id: pilot.id,
                name: pilot.name,
                faction: pilot.faction,
                kills: 0,
                captures: 0,
                bountyEarned: 0,
                tier: pilot.tier,
                systemId: pilot.systemId,
                isBot: pilot.isBot,
                ...(aiModel !== undefined ? { aiModel } : {}),
                ...(shipId !== undefined ? { shipId } : {}),
            };
            this.pilotStats.set(pilot.id, entry);
        } else {
            entry.name = pilot.name;
            entry.faction = pilot.faction;
            entry.tier = pilot.tier;
            entry.systemId = pilot.systemId;
            entry.isBot = pilot.isBot;
            if (aiModel !== undefined) {
                entry.aiModel = aiModel;
            }
            if (shipId !== undefined) {
                entry.shipId = shipId;
            }
        }
        return entry;
    }

    /**
     * Immediately updates a pilot's hull/tier/system on the leaderboard (e.g.
     * human shipyard purchase, flagship swap, or death/respawn) and bumps the
     * match state version when rankings or metadata changed.
     */
    syncPilotShip(params: {
        id: string;
        name: string;
        faction: ConquestFaction;
        tier: number;
        shipId?: string;
        systemId: string;
        isBot: boolean;
        now: number;
    }): boolean {
        this.upsertPilot({
            id: params.id,
            name: params.name,
            faction: params.faction,
            tier: params.tier,
            shipId: params.shipId,
            systemId: params.systemId,
            isBot: params.isBot,
        });
        if (this.refreshTopPilots()) {
            this.state.updatedAt = params.now;
            this.version++;
            return true;
        }
        return false;
    }

    recordKill(params: {
        killerId: string;
        killerName: string;
        killerFaction: ConquestFaction;
        killerTier: number;
        killerShipId?: string;
        systemId: string;
        isBot: boolean;
        victimTier: number;
        bounty: number;
        now: number;
    }): number {
        const cleanBounty = Number.isFinite(params.bounty)
            ? Math.max(0, Math.round(params.bounty))
            : 0;
        const stat = this.upsertPilot({
            id: params.killerId,
            name: params.killerName,
            faction: params.killerFaction,
            tier: params.killerTier,
            shipId: params.killerShipId,
            systemId: params.systemId,
            isBot: params.isBot,
        });
        stat.kills += 1;
        stat.bountyEarned += cleanBounty;

        if (params.isBot) {
            const directRoster = this.roster.get(params.killerId);
            if (directRoster) {
                directRoster.kills += 1;
            } else {
                for (const rb of this.roster.values()) {
                    if (
                        rb.entityUuid === params.killerId
                        || rb.lastEntityUuid === params.killerId
                        || rb.callsign === params.killerName
                    ) {
                        rb.kills += 1;
                        break;
                    }
                }
            }
        }

        if (isFfaRuleset(this.ruleset)) {
            if (params.victimTier >= 4 || cleanBounty >= 50_000) {
                this.state.lastAlert = `WHALE DOWN! ${params.killerName} destroyed a Tier ${params.victimTier + 1} warship (+${cleanBounty.toLocaleString()} cr)!`;
                this.state.lastAlertAt = params.now;
            }
            this.state.updatedAt = params.now;
            this.refreshTopPilots();
            this.version++;
            return 0;
        }

        const warPoints = CONQUEST_KILL_WAR_SCORE
            + (params.victimTier >= 3 ? CONQUEST_HEAVY_KILL_BONUS_SCORE : 0);
        this.addWarScore(params.killerFaction, warPoints, params.now);
        this.refreshTopPilots();
        return warPoints;
    }

    stepSectorCapture(params: {
        systemId: string;
        fedShipsInZone: number;
        aurShipsInZone: number;
        capturingPilotIds: { federation: readonly string[]; auroran: readonly string[] };
        dtSeconds: number;
        now: number;
    }): SectorCaptureStepResult {
        const sector = this.getSector(params.systemId);
        if (isFfaRuleset(this.ruleset) || !sector || this.state.status !== 'active') {
            return {
                previousOwner: sector?.owner ?? 'neutral',
                neutralized: false,
            };
        }
        const prevRounded = Math.round(sector.captureProgress);
        const prevFed = sector.fedShipsInZone;
        const prevAur = sector.aurShipsInZone;

        const result = advanceSectorCapture(
            sector,
            params.fedShipsInZone,
            params.aurShipsInZone,
            params.dtSeconds,
        );

        if (result.flippedTo) {
            const label = result.flippedTo === 'federation' ? 'Federation' : 'Auroran Empire';
            const sectorLabel = sector.name;
            for (const pid of params.capturingPilotIds[result.flippedTo]) {
                const stat = this.pilotStats.get(pid);
                if (stat) {
                    stat.captures += 1;
                }
            }
            this.state.lastAlert = `${label} captured ${sectorLabel}! (+${CONQUEST_CAPTURE_WAR_SCORE} War Score)`;
            this.state.lastAlertAt = params.now;
            this.addWarScore(result.flippedTo, CONQUEST_CAPTURE_WAR_SCORE, params.now);
            this.refreshTopPilots();
        } else if (result.neutralized) {
            this.state.lastAlert = `${sector.name} Sector neutralized — now contested!`;
            this.state.lastAlertAt = params.now;
            this.state.updatedAt = params.now;
            this.version++;
        } else if (
            Math.round(sector.captureProgress) !== prevRounded
            || sector.fedShipsInZone !== prevFed
            || sector.aurShipsInZone !== prevAur
        ) {
            this.state.updatedAt = params.now;
            this.version++;
        }

        return result;
    }

    tickMatch(now: number): MatchTickResult {
        if (isFfaRuleset(this.ruleset)) {
            // Endless FFA Arena: NEVER accumulates War Score tickets and NEVER
            // triggers automatic victory or timed reset. Stays 'active' until an
            // admin explicitly invokes resetMatch / resetBots.
            if (this.lastTicketTickAt === undefined) {
                this.lastTicketTickAt = now;
                if (this.refreshTopPilots()) {
                    this.state.updatedAt = now;
                    this.version++;
                }
                return { ticketTicked: false, matchReset: false };
            }
            if (now >= this.lastTicketTickAt && (now - this.lastTicketTickAt) >= 1_000) {
                this.lastTicketTickAt = now;
                if (this.refreshTopPilots()) {
                    this.state.updatedAt = now;
                    this.version++;
                }
            }
            return { ticketTicked: false, matchReset: false };
        }

        if (this.state.status === 'victory') {
            if (this.state.resetAt !== undefined && now >= this.state.resetAt) {
                this.resetMatch(now, true);
                this.lastTicketTickAt = now;
                return { ticketTicked: false, matchReset: true };
            }
            return { ticketTicked: false, matchReset: false };
        }

        // Initialize once, and never rewind `lastTicketTickAt` when another room
        // ticks with a slightly older clock (prevents cross-room ticket explosions).
        if (this.lastTicketTickAt === undefined) {
            this.lastTicketTickAt = now;
            const victoryTriggered = this.evaluateVictory(now);
            if (victoryTriggered) {
                this.state.updatedAt = now;
                this.version++;
            }
            return { ticketTicked: false, victoryTriggered, matchReset: false };
        }
        if (now < this.lastTicketTickAt) {
            return { ticketTicked: false, matchReset: false };
        }

        const elapsedMs = now - this.lastTicketTickAt;
        if (elapsedMs < 1_000) {
            return { ticketTicked: false, matchReset: false };
        }

        const wholeSeconds = Math.min(10, Math.floor(elapsedMs / 1_000));
        this.lastTicketTickAt += wholeSeconds * 1_000;

        let fedHeld = 0;
        let aurHeld = 0;
        for (const sector of this.state.sectors) {
            if (sector.owner === 'federation') fedHeld++;
            else if (sector.owner === 'auroran') aurHeld++;
        }

        if (fedHeld > 0) {
            this.state.federationScore = Math.min(
                this.state.targetScore,
                this.state.federationScore + fedHeld * CONQUEST_TICKETS_PER_SEC_PER_SECTOR * wholeSeconds,
            );
        }
        if (aurHeld > 0) {
            this.state.auroranScore = Math.min(
                this.state.targetScore,
                this.state.auroranScore + aurHeld * CONQUEST_TICKETS_PER_SEC_PER_SECTOR * wholeSeconds,
            );
        }

        this.state.updatedAt = now;
        this.refreshTopPilots();
        const victoryTriggered = this.evaluateVictory(now);
        this.version++;

        return {
            ticketTicked: true,
            victoryTriggered,
            matchReset: false,
        };
    }

    private evaluateVictory(now: number): ConquestFaction | undefined {
        if (isFfaRuleset(this.ruleset)) {
            return undefined;
        }
        const result = checkConquestVictory(this.state);
        if (!result) {
            return undefined;
        }
        this.state.status = 'victory';
        this.state.winner = result.winner;
        this.state.victoryReason = result.reason;
        this.state.resetAt = now + this.resetDelayMs;
        this.state.lastAlert = `VICTORY: ${result.reason}`;
        this.state.lastAlertAt = now;
        this.state.updatedAt = now;
        this.refreshTopPilots();
        return result.winner;
    }

    /**
     * Recomputes `topPilots` and `totalContenders`, bumping `this.version` and
     * `this.state.updatedAt` whenever the standings changed so EVERY room sharing
     * this controller (Sol, Frontier, Aurora) observes the version increment and
     * broadcasts the updated leaderboard to its connected clients.
     */
    syncTopPilots(now: number): boolean {
        if (!this.refreshTopPilots()) {
            return false;
        }
        this.state.updatedAt = now;
        this.version++;
        return true;
    }

    refreshTopPilots(): boolean {
        const sorted = [...this.pilotStats.values()].sort((a, b) => {
            // FFA ranks by ship progression + real hull-valuation bounties (no flat +200 per T0 shuttle farm!)
            const scoreA = isFfaRuleset(this.ruleset)
                ? a.tier * 500 + Math.floor(a.bountyEarned / 500)
                : a.kills * 100 + a.captures * 250 + Math.floor(a.bountyEarned / 1000);
            const scoreB = isFfaRuleset(this.ruleset)
                ? b.tier * 500 + Math.floor(b.bountyEarned / 500)
                : b.kills * 100 + b.captures * 250 + Math.floor(b.bountyEarned / 1000);
            if (scoreB !== scoreA) return scoreB - scoreA;
            if (b.bountyEarned !== a.bountyEarned) return b.bountyEarned - a.bountyEarned;
            if (b.kills !== a.kills) return b.kills - a.kills;
            if (a.isBot !== b.isBot) return a.isBot ? 1 : -1;
            return a.name.localeCompare(b.name);
        });
        const nextTop = sorted.slice(0, MAX_SCOREBOARD_PILOTS).map(p => {
            const rosterBot = p.isBot ? this.roster.get(p.id) : undefined;
            const aiModel = rosterBot?.aiModel ?? p.aiModel;
            const shipId = p.shipId ?? rosterBot?.shipId;
            return {
                ...p,
                ...(aiModel !== undefined ? { aiModel } : {}),
                ...(shipId !== undefined ? { shipId } : {}),
            };
        });
        const totalContenders = this.pilotStats.size;
        const prev = this.state.topPilots;
        let changed = prev.length !== nextTop.length || this.state.totalContenders !== totalContenders;
        if (!changed) {
            for (let i = 0; i < nextTop.length; i++) {
                const p = prev[i]!;
                const n = nextTop[i]!;
                if (
                    p.id !== n.id
                    || p.name !== n.name
                    || p.faction !== n.faction
                    || p.isBot !== n.isBot
                    || p.tier !== n.tier
                    || p.shipId !== n.shipId
                    || p.kills !== n.kills
                    || p.captures !== n.captures
                    || p.bountyEarned !== n.bountyEarned
                    || p.systemId !== n.systemId
                    || p.aiModel !== n.aiModel
                ) {
                    changed = true;
                    break;
                }
            }
        }
        this.state.topPilots = nextTop;
        this.state.totalContenders = totalContenders;
        return changed;
    }

    toReplicatedSnapshot(): ConquestWorldState {
        const marketPorts = this.market.toSnapshot();
        return {
            ...this.state,
            ruleset: this.ruleset,
            sectors: this.state.sectors.map(s => ({
                ...s,
                captureProgress: Math.round(s.captureProgress),
                capturingRate: Math.round(s.capturingRate * 10) / 10,
            })),
            topPilots: this.state.topPilots.map(p => ({ ...p })),
            totalContenders: this.pilotStats.size,
            ...(marketPorts.length > 0 ? { marketPorts } : {}),
        };
    }
}

export const ConquestMatchControllerResource =
    new Resource<ConquestMatchController>('ConquestMatchControllerResource');

let defaultMatchController = new ConquestMatchController();

export function getConquestMatchController(): ConquestMatchController {
    return defaultMatchController;
}

export function resolveConquestMatchController(
    controller?: ConquestMatchController,
): ConquestMatchController {
    return controller ?? defaultMatchController;
}

export function resetDefaultConquestMatchController(
    options: ConquestMatchOptions = {},
    now = 0,
): ConquestMatchController {
    defaultMatchController = new ConquestMatchController(options, now);
    return defaultMatchController;
}

export function isFrontierSystem(systemId: string | undefined): boolean {
    return systemId === CONQUEST_FRONTIER_SYSTEM;
}
