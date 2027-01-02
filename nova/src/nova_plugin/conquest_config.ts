import * as t from 'io-ts';
import { Component } from 'nova_ecs/component';
import type { Entity } from 'nova_ecs/entity';
import type { MovementPhysics } from 'nova_ecs/plugins/movement_plugin';
import { excludeFromStateHash, replicationPolicies } from 'nova_ecs/plugins/multiplayer_plugin';
import { Resource } from 'nova_ecs/resource';
import type { GameDataInterface } from 'novadatainterface/GameDataInterface';
import type { ShipData } from 'novadatainterface/ShipData';
import type { SystemData } from 'novadatainterface/SystemData';
import { ammoOutfitIds } from 'novadatainterface/WeaponData';
import type { OutfitsState } from './outfit_plugin';
import type { PlayerState } from './player_state';
import type { WeaponsState } from './weapons_state';
import { fnv1a32 } from '../common/hash';

/** Sol (Earth, Federation Home) */
export const CONQUEST_SOL_SYSTEM = 'nova:130';
/** Contested Frontier Sector (Alpha Centauri — Neutral battleground & rich mining belt) */
export const CONQUEST_FRONTIER_SYSTEM = 'nova:129';
/** Aurora (Auroran Empire Home) */
export const CONQUEST_AURORA_SYSTEM = 'nova:315';
/** Earth spöb in Sol */
export const CONQUEST_SOL_PLANET = 'nova:128';
/** Aurora spöb in Aurora */
export const CONQUEST_AURORA_PLANET = 'nova:382';

export const CONQUEST_CORRIDOR_SYSTEMS = [
    CONQUEST_SOL_SYSTEM,
    CONQUEST_FRONTIER_SYSTEM,
    CONQUEST_AURORA_SYSTEM,
] as const;

export const CONQUEST_POCKET_SYSTEMS = new Set<string>(CONQUEST_CORRIDOR_SYSTEMS);

export const CONQUEST_SYSTEM_POSITIONS: Readonly<Record<string, [number, number]>> = {
    [CONQUEST_SOL_SYSTEM]: [-65, 0],
    [CONQUEST_FRONTIER_SYSTEM]: [0, 0],
    [CONQUEST_AURORA_SYSTEM]: [65, 0],
};

export const CONQUEST_SYSTEM_LABELS: Readonly<Record<string, string>> = {
    [CONQUEST_SOL_SYSTEM]: 'Sol',
    [CONQUEST_FRONTIER_SYSTEM]: 'Frontier',
    [CONQUEST_AURORA_SYSTEM]: 'Aurora',
};

export const CONQUEST_CORRIDOR_LINKS: Readonly<Record<string, readonly string[]>> = {
    [CONQUEST_SOL_SYSTEM]: [CONQUEST_FRONTIER_SYSTEM],
    [CONQUEST_FRONTIER_SYSTEM]: [CONQUEST_SOL_SYSTEM, CONQUEST_AURORA_SYSTEM],
    [CONQUEST_AURORA_SYSTEM]: [CONQUEST_FRONTIER_SYSTEM],
};

export const FEDERATION_GOVT = 128;
export const AURORAN_GOVT = 129;

export const ConquestFactionCodec = t.union([
    t.literal('federation'),
    t.literal('auroran'),
]);
export type ConquestFaction = t.TypeOf<typeof ConquestFactionCodec>;

export const ConquestSectorOwnerCodec = t.union([
    t.literal('federation'),
    t.literal('auroran'),
    t.literal('neutral'),
]);
export type ConquestSectorOwner = t.TypeOf<typeof ConquestSectorOwnerCodec>;

export function normalizeConquestFaction(value: unknown): ConquestFaction {
    return value === 'auroran' ? 'auroran' : 'federation';
}

export function conquestFactionFromGovt(govt: number): ConquestFaction {
    return govt === AURORAN_GOVT ? 'auroran' : 'federation';
}

export function conquestGovtFromFaction(faction: ConquestFaction): number {
    return faction === 'auroran' ? AURORAN_GOVT : FEDERATION_GOVT;
}

export function conquestHomeSystemForFaction(
    faction: ConquestFaction | number,
): string {
    const isAuroran = faction === 'auroran' || faction === AURORAN_GOVT;
    return isAuroran ? CONQUEST_AURORA_SYSTEM : CONQUEST_SOL_SYSTEM;
}

export function conquestHomePlanetForFaction(
    faction: ConquestFaction | number,
): string {
    const isAuroran = faction === 'auroran' || faction === AURORAN_GOVT;
    return isAuroran ? CONQUEST_AURORA_PLANET : CONQUEST_SOL_PLANET;
}

export const CONQUEST_STARTING_SHIP_ID = 'nova:128'; // Shuttle

export const CONQUEST_BOT_ARCHETYPES = [
    'interceptor',
    'gunship',
    'capital',
    'striker',
] as const;

export type ConquestBotArchetype = typeof CONQUEST_BOT_ARCHETYPES[number];

export const FEDERATION_UPGRADE_TIERS = [
    'nova:128', // Tier 0: Shuttle
    'nova:187', // Tier 1: Fed Scout Ship
    'nova:144', // Tier 2: Fed Viper
    'nova:135', // Tier 3: Lightning
    'nova:145', // Tier 4: Fed Anaconda
    'nova:137', // Tier 5: Valkyrie
    'nova:142', // Tier 6: Fed Patrol Boat
    'nova:172', // Tier 7: RAGE Gunboat
    'nova:140', // Tier 8: IDA Frigate
    'nova:141', // Tier 9: Fed Destroyer
    'nova:143', // Tier 10: Fed Carrier
] as const;

export const AURORAN_UPGRADE_TIERS = [
    'nova:128', // Tier 0: Shuttle
    'nova:155', // Tier 1: Firebird
    'nova:156', // Tier 2: Phoenix
    'nova:138', // Tier 3: Argosy
    'nova:152', // Tier 4: Abomination
    'nova:154', // Tier 5: Aurora Cruiser
    'nova:153', // Tier 6: Aurora Carrier
] as const;

/**
 * Branching ship upgrade trees for Federation bots so pilots start in a Tier 0
 * Shuttle (`nova:128`) and diverge into varied hull roles rather than following
 * a single identical progression line.
 */
export const FEDERATION_ARCHETYPE_TREES: Readonly<Record<ConquestBotArchetype, readonly string[]>> = {
    interceptor: [
        'nova:128', // Tier 0: Shuttle
        'nova:187', // Tier 1: Fed Scout Ship
        'nova:144', // Tier 2: Fed Viper
        'nova:135', // Tier 3: Lightning
        'nova:137', // Tier 4: Valkyrie
        'nova:142', // Tier 5: Fed Patrol Boat
        'nova:140', // Tier 6: IDA Frigate
        'nova:141', // Tier 7: Fed Destroyer
    ],
    gunship: [
        'nova:128', // Tier 0: Shuttle
        'nova:129', // Tier 1: Heavy Shuttle
        'nova:145', // Tier 2: Fed Anaconda
        'nova:133', // Tier 3: Starbridge
        'nova:172', // Tier 4: RAGE Gunboat
        'nova:140', // Tier 5: IDA Frigate
        'nova:141', // Tier 6: Fed Destroyer
        'nova:143', // Tier 7: Fed Carrier
    ],
    capital: [
        'nova:128', // Tier 0: Shuttle
        'nova:187', // Tier 1: Fed Scout Ship
        'nova:167', // Tier 2: Viper
        'nova:142', // Tier 3: Fed Patrol Boat
        'nova:172', // Tier 4: RAGE Gunboat
        'nova:140', // Tier 5: IDA Frigate
        'nova:141', // Tier 6: Fed Destroyer
        'nova:143', // Tier 7: Fed Carrier
    ],
    striker: [
        'nova:128', // Tier 0: Shuttle
        'nova:144', // Tier 1: Fed Viper
        'nova:133', // Tier 2: Starbridge
        'nova:165', // Tier 3: Mod Starbridge
        'nova:137', // Tier 4: Valkyrie
        'nova:175', // Tier 5: Vell-os Javelin
        'nova:174', // Tier 6: Vell-os Arrow
        'nova:141', // Tier 7: Fed Destroyer
    ],
};

/**
 * Branching ship upgrade trees for Auroran Empire bots, all starting in a
 * Tier 0 Shuttle (`nova:128`) before specializing.
 */
export const AURORAN_ARCHETYPE_TREES: Readonly<Record<ConquestBotArchetype, readonly string[]>> = {
    interceptor: [
        'nova:128', // Tier 0: Shuttle
        'nova:155', // Tier 1: Firebird
        'nova:156', // Tier 2: Phoenix
        'nova:133', // Tier 3: Starbridge
        'nova:152', // Tier 4: Abomination
        'nova:154', // Tier 5: Aurora Cruiser
        'nova:153', // Tier 6: Aurora Carrier
    ],
    gunship: [
        'nova:128', // Tier 0: Shuttle
        'nova:129', // Tier 1: Heavy Shuttle
        'nova:138', // Tier 2: Argosy
        'nova:156', // Tier 3: Phoenix
        'nova:152', // Tier 4: Abomination
        'nova:154', // Tier 5: Aurora Cruiser
        'nova:153', // Tier 6: Aurora Carrier
    ],
    capital: [
        'nova:128', // Tier 0: Shuttle
        'nova:155', // Tier 1: Firebird
        'nova:138', // Tier 2: Argosy
        'nova:139', // Tier 3: Enterprise
        'nova:152', // Tier 4: Abomination
        'nova:154', // Tier 5: Aurora Cruiser
        'nova:153', // Tier 6: Aurora Carrier
    ],
    striker: [
        'nova:128', // Tier 0: Shuttle
        'nova:157', // Tier 1: Thunderhead
        'nova:155', // Tier 2: Firebird
        'nova:156', // Tier 3: Phoenix
        'nova:138', // Tier 4: Argosy
        'nova:152', // Tier 5: Abomination
        'nova:154', // Tier 6: Aurora Cruiser
    ],
};

export const ALL_CONQUEST_UPGRADE_HULLS: readonly string[] = Array.from(
    new Set<string>([
        ...FEDERATION_UPGRADE_TIERS,
        ...AURORAN_UPGRADE_TIERS,
        ...Object.values(FEDERATION_ARCHETYPE_TREES).flat(),
        ...Object.values(AURORAN_ARCHETYPE_TREES).flat(),
    ]),
);

export function pickConquestArchetype(callsign: string): ConquestBotArchetype {
    return CONQUEST_BOT_ARCHETYPES[fnv1a32(callsign) % CONQUEST_BOT_ARCHETYPES.length];
}

export function hullTiersForBot(
    factionGovt: number,
    archetype?: ConquestBotArchetype,
): readonly string[] {
    if (archetype) {
        const trees = factionGovt === AURORAN_GOVT
            ? AURORAN_ARCHETYPE_TREES
            : FEDERATION_ARCHETYPE_TREES;
        const branch = trees[archetype];
        if (branch) {
            return branch;
        }
    }
    return factionGovt === AURORAN_GOVT
        ? AURORAN_UPGRADE_TIERS
        : FEDERATION_UPGRADE_TIERS;
}

/**
 * High-tier capital defense hull tier indices in `FEDERATION_UPGRADE_TIERS`:
 * - Tier 10: Fed Carrier (`nova:143`)
 * - Tier 9: Fed Destroyer (`nova:141`)
 * - Tier 7: RAGE Gunboat (`nova:172`)
 * - Tier 6: Fed Patrol Boat (`nova:142`)
 */
export const FEDERATION_GARRISON_TIERS = [10, 9, 7, 6] as const;

/**
 * High-tier capital defense hull tier indices in `AURORAN_UPGRADE_TIERS`:
 * - Tier 6: Aurora Carrier (`nova:153`)
 * - Tier 5: Aurora Cruiser (`nova:154`)
 * - Tier 4: Abomination (`nova:152`)
 * - Tier 3: Argosy (`nova:138`)
 */
export const AURORAN_GARRISON_TIERS = [6, 5, 4, 3] as const;

export const FEDERATION_PILOT_NAMES = [
    'Capt. Vance',
    'Cmdr. Sterling',
    'Lt. Mercer',
    'Maj. Thorne',
    'Capt. Rostova',
    'Lt. Kaelen Vos',
    'Cmdr. Hale',
    'Capt. Aria Chen',
    'Maj. Dorian Webb',
    'Lt. Tessa Lin',
    'Cmdr. Cross',
    'Capt. Reyes',
    'Lt. Lindqvist',
    'Maj. Moreau',
    'Capt. Hawkes',
    'Lt. Callen',
] as const;

export const AURORAN_PILOT_NAMES = [
    "Kar'Vosh",
    "Thran'ek",
    "Drek'Nar",
    "Vael'Kor",
    "Zor'Kahn",
    "Mal'Drak",
    "Krel'Vane",
    "Syra'Keth",
    "Tor'Gath",
    "Rul'Vek",
    "Nyx'Talon",
    "Brenn'Dar",
    "Kaz'Vor",
    "Vorn'ash",
    "Jor'Tek",
    "Drak'thul",
] as const;

let fallbackCallsignCounter = 1;

export function pickUniqueConquestCallsign(
    govt: number,
    usedCallsigns: ReadonlySet<string>,
): string {
    const pool = govt === AURORAN_GOVT
        ? AURORAN_PILOT_NAMES
        : FEDERATION_PILOT_NAMES;
    const available = pool.filter(name => !usedCallsigns.has(name));
    if (available.length > 0) {
        return available[Math.floor(Math.random() * available.length)];
    }
    const base = pool[Math.floor(Math.random() * pool.length)];
    return `${base} ${++fallbackCallsignCounter}`;
}

export const CONQUEST_BOT_PERSONALITIES = [
    'curious',
    'upgrader',
    'raider',
    'guardian',
    'opportunist',
] as const;

export type ConquestBotPersonality = typeof CONQUEST_BOT_PERSONALITIES[number];

export const ConquestBotPersonalityCodec = t.union([
    t.literal('curious'),
    t.literal('upgrader'),
    t.literal('raider'),
    t.literal('guardian'),
    t.literal('opportunist'),
]);

export const CONQUEST_ROSTER_SIZE_PER_FACTION = 8;
export const CONQUEST_ROGUE_DURATION_MS = 45_000;
export const CONQUEST_FRIENDLY_FIRE_DAMAGE_FRACTION = 0.12;
export const CONQUEST_FRIENDLY_FIRE_HIT_THRESHOLD = 3;
export const CONQUEST_FRIENDLY_FIRE_WINDOW_MS = 10_000;
export const CONQUEST_REPAIR_DWELL_MS = 2_800;

/**
 * Deterministic weighted personality assignment (~10% opportunist traitor/mercenary,
 * with archetype affinity so interceptors skew curious/raider and capitals skew
 * upgrader/guardian).
 */
export function pickConquestPersonality(
    seedKey: string,
    archetype?: ConquestBotArchetype,
): ConquestBotPersonality {
    const roll = fnv1a32(`${seedKey}:personality`) % 100;
    if (roll < 10) {
        return 'opportunist';
    }
    switch (archetype) {
        case 'interceptor':
            if (roll < 45) return 'curious';
            if (roll < 75) return 'raider';
            return roll < 88 ? 'upgrader' : 'guardian';
        case 'capital':
            if (roll < 46) return 'upgrader';
            if (roll < 80) return 'guardian';
            return roll < 92 ? 'raider' : 'curious';
        case 'striker':
            if (roll < 50) return 'raider';
            if (roll < 72) return 'curious';
            return roll < 86 ? 'upgrader' : 'guardian';
        case 'gunship':
        default:
            if (roll < 36) return 'guardian';
            if (roll < 64) return 'raider';
            if (roll < 86) return 'upgrader';
            return 'curious';
    }
}

export function isBotRogue(
    bot: Pick<ConquestBotState, 'rogueUntil'> | undefined,
    now: number,
): boolean {
    return Boolean(bot?.rogueUntil !== undefined && now < bot.rogueUntil);
}

export const ConquestBotArchetypeCodec = t.union([
    t.literal('interceptor'),
    t.literal('gunship'),
    t.literal('capital'),
    t.literal('striker'),
]);

export const ConquestBotModeCodec = t.union([
    t.literal('gather'),
    t.literal('harvest'),
    t.literal('haul'),
    t.literal('attack'),
    t.literal('raid'),
    t.literal('retreat'),
    t.literal('jump_escape'),
]);
export type ConquestBotMode = t.TypeOf<typeof ConquestBotModeCodec>;

export const ConquestBotCargoEntryCodec = t.intersection([
    t.type({
        commodity: t.string,
        tons: t.number,
    }),
    t.partial({
        originPlanetId: t.string,
        originSystemId: t.string,
    }),
]);
export type ConquestBotCargoEntry = t.TypeOf<typeof ConquestBotCargoEntryCodec>;

export const ConquestBotAiModelCodec = t.union([
    t.literal('unified'),
    t.literal('v4'),
    t.literal('v3'),
    t.literal('heuristic'),
]);
export type ConquestBotAiModel = t.TypeOf<typeof ConquestBotAiModelCodec>;

/**
 * Default deterministic `ffa_mega` bot split (16 canonical bots `ffa-0..15`):
 *   - `'unified'`   (14 bots = 87.5%: ffa-0..6, 8..14 — Unified Pure-BitNet single brain `RL-UNI`)
 *   - `'heuristic'` (2 bots = 12.5%: ffa-7, ffa-15 — classic heuristic baseline bots)
 * Legacy `'v4'` and `'v3'` stacks remain selectable via explicit model overrides for tests/benchmarks.
 */
const CANONICAL_FFA_MEGA_MODELS: readonly ConquestBotAiModel[] = [
    'unified',   // ffa-0
    'unified',   // ffa-1
    'unified',   // ffa-2
    'unified',   // ffa-3
    'unified',   // ffa-4
    'unified',   // ffa-5
    'unified',   // ffa-6
    'heuristic', // ffa-7
    'unified',   // ffa-8
    'unified',   // ffa-9
    'unified',   // ffa-10
    'unified',   // ffa-11
    'unified',   // ffa-12
    'unified',   // ffa-13
    'unified',   // ffa-14
    'heuristic', // ffa-15
];

export function defaultFfaMegaBotAiModel(botId: string | undefined): ConquestBotAiModel {
    if (!botId) return 'heuristic';
    const match = /^ffa-(\d+)$/.exec(botId);
    if (!match) return 'heuristic';
    const idx = Number(match[1]);
    if (!Number.isInteger(idx) || idx < 0) return 'heuristic';
    return CANONICAL_FFA_MEGA_MODELS[idx % CANONICAL_FFA_MEGA_MODELS.length]!;
}

export const ConquestBotStateCodec = t.intersection([
    t.type({
        callsign: t.string,
        mode: ConquestBotModeCodec,
        factionGovt: t.number,
        homeSystem: t.string,
        tier: t.number,
        gatheredCredits: t.number,
        lastModeSwitchAt: t.number,
        upgradePending: t.boolean,
    }),
    t.partial({
        botId: t.string,
        shipId: t.string,
        squadId: t.string,
        squadLeaderUuid: t.string,
        garrison: t.boolean,
        archetype: ConquestBotArchetypeCodec,
        carriedCargo: t.array(ConquestBotCargoEntryCodec),
        ownedOutfits: t.record(t.string, t.number),
        soldStockOutfits: t.record(t.string, t.number),
        ammoOverrides: t.record(t.string, t.number),
        personality: ConquestBotPersonalityCodec,
        aiModel: ConquestBotAiModelCodec,
        rogueUntil: t.number,
        repairingUntil: t.number,
    }),
]);

export type ConquestBotState = t.TypeOf<typeof ConquestBotStateCodec>;

export const ConquestBotComponent =
    new Component<ConquestBotState>('ConquestBotComponent');

replicationPolicies.register(ConquestBotComponent, {
    codec: ConquestBotStateCodec,
    authority: 'server',
});
excludeFromStateHash(ConquestBotComponent.name);

export const CONQUEST_BOT_MEMORY_MAX_ENTRIES = 8;
export const CONQUEST_BOT_MEMORY_TTL_MS = 45_000;
export const CONQUEST_BOT_GRUDGE_ATTACK_TTL_MS = 45_000;
export const CONQUEST_BOT_GRUDGE_ENGAGE_TTL_MS = 35_000;
export const CONQUEST_BOT_MEMORY_REENGAGE_RADIUS = 1_200;
export const CONQUEST_ORE_HOSTILE_GUARD_RADIUS = 420;
export const CONQUEST_ORE_CHASE_TIMEOUT_MS = 4_000;
export const CONQUEST_ORE_ABANDON_COOLDOWN_MS = 6_000;

export interface BotPilotMemory {
    lastSeenX: number;
    lastSeenY: number;
    lastSeenAt: number;
    cameFromAngle: number;
    lastCombatRating: number;
    grudgeUntil: number;
    attackedMeAt: number;
}

/**
 * Non-replicated server-only AI runtime state for Conquest/FFA bots (recent
 * incoming damage telemetry, compact pilot memory, active planet/jump
 * commitments, ore chase timeout, jump backoff). Kept off `ConquestBotComponent`
 * so high-frequency server AI mutations never serialize over WebSockets.
 */
export interface ConquestBotBrain {
    harvestPlanetId?: string;
    haulPlanetId?: string;
    retreatPlanetId?: string;
    avoidPlanetId?: string;
    avoidPlanetUntil?: number;
    jumpDestination?: string;
    jumpArrivalMode?: ConquestBotMode;
    jumpRetryAfter?: number;
    landingRetryAfter?: number;
    pendingDockReason?: string;
    recentDamageAccum?: number;
    recentDamageUpdatedAt?: number;
    lastAttackerUuid?: string;
    lastAttackerRating?: number;
    lastAttackerAt?: number;
    memoryByPilotKey?: Map<string, BotPilotMemory>;
    oreChaseUuid?: string;
    oreChaseStartedAt?: number;
    ignoredOreUuid?: string;
    ignoredOreUntil?: number;
    /** Optional per-entity AI backend override ('rl' | 'heuristic') for ffa_mega. */
    aiBackend?: 'rl' | 'heuristic';
    /** Optional RL macro mode hint for asteroid ring / loot targeting. */
    rlGatherPreference?: 'safe' | 'rich' | 'scoop';
}

export const ConquestBotBrainComponent =
    new Component<ConquestBotBrain>('ConquestBotBrainComponent');
excludeFromStateHash(ConquestBotBrainComponent.name);

export function getOrCreateConquestBotBrain(entity: Entity): ConquestBotBrain {
    let brain = entity.components.get(ConquestBotBrainComponent);
    if (!brain) {
        brain = {};
        entity.components.set(ConquestBotBrainComponent, brain);
    }
    return brain;
}

export function pruneBotPilotMemory(brain: ConquestBotBrain, nowMs: number): void {
    const map = brain.memoryByPilotKey;
    if (!map || map.size === 0) {
        return;
    }
    for (const [key, entry] of map) {
        const clockRewound = nowMs < entry.lastSeenAt;
        const staleSeen = (nowMs - entry.lastSeenAt) > CONQUEST_BOT_MEMORY_TTL_MS;
        const grudgeExpired = nowMs >= entry.grudgeUntil;
        if (clockRewound || (staleSeen && grudgeExpired)) {
            map.delete(key);
        }
    }
}

export function cloneActiveBotPilotMemory(
    memory: ReadonlyMap<string, BotPilotMemory> | undefined,
    nowMs: number,
): Map<string, BotPilotMemory> | undefined {
    if (!memory || memory.size === 0) {
        return undefined;
    }
    let cloned: Map<string, BotPilotMemory> | undefined;
    for (const [key, entry] of memory) {
        const clockRewound = nowMs < entry.lastSeenAt;
        const staleSeen = (nowMs - entry.lastSeenAt) > CONQUEST_BOT_MEMORY_TTL_MS;
        const grudgeExpired = nowMs >= entry.grudgeUntil;
        if (clockRewound || (staleSeen && grudgeExpired)) {
            continue;
        }
        if (!cloned) {
            cloned = new Map();
        }
        cloned.set(key, { ...entry });
    }
    return cloned;
}

export function upsertBotPilotMemory(
    brain: ConquestBotBrain,
    pilotKey: string,
    update: {
        lastSeenX: number;
        lastSeenY: number;
        lastSeenAt: number;
        cameFromAngle: number;
        lastCombatRating: number;
        grudgeUntil?: number;
        attackedMeAt?: number;
    },
    nowMs: number,
): BotPilotMemory {
    let map = brain.memoryByPilotKey;
    if (!map) {
        map = new Map();
        brain.memoryByPilotKey = map;
    }
    let entry = map.get(pilotKey);
    if (entry) {
        entry.lastSeenX = update.lastSeenX;
        entry.lastSeenY = update.lastSeenY;
        entry.lastSeenAt = update.lastSeenAt;
        entry.cameFromAngle = update.cameFromAngle;
        entry.lastCombatRating = update.lastCombatRating;
        if (update.grudgeUntil !== undefined && update.grudgeUntil > entry.grudgeUntil) {
            entry.grudgeUntil = update.grudgeUntil;
        }
        if (update.attackedMeAt !== undefined && update.attackedMeAt > entry.attackedMeAt) {
            entry.attackedMeAt = update.attackedMeAt;
        }
        return entry;
    }
    if (map.size >= CONQUEST_BOT_MEMORY_MAX_ENTRIES) {
        pruneBotPilotMemory(brain, nowMs);
        while (map.size >= CONQUEST_BOT_MEMORY_MAX_ENTRIES) {
            let oldestKey: string | undefined;
            let oldestSeen = Infinity;
            for (const [k, v] of map) {
                if (v.lastSeenAt < oldestSeen) {
                    oldestSeen = v.lastSeenAt;
                    oldestKey = k;
                }
            }
            if (oldestKey === undefined) break;
            map.delete(oldestKey);
        }
    }
    entry = {
        lastSeenX: update.lastSeenX,
        lastSeenY: update.lastSeenY,
        lastSeenAt: update.lastSeenAt,
        cameFromAngle: update.cameFromAngle,
        lastCombatRating: update.lastCombatRating,
        grudgeUntil: update.grudgeUntil ?? -Infinity,
        attackedMeAt: update.attackedMeAt ?? -Infinity,
    };
    map.set(pilotKey, entry);
    return entry;
}

export interface ConquestBotTransfer {
    from: string;
    to: string;
    departurePosition: [number, number];
    botState: ConquestBotState;
    matchGeneration?: number;
    botResetGeneration?: number;
    retries?: number;
}

export class ConquestBotTransferQueue {
    private readonly pendingBySystem = new Map<string, ConquestBotTransfer[]>();

    enqueue(transfer: ConquestBotTransfer): void {
        let queue = this.pendingBySystem.get(transfer.to);
        if (!queue) {
            queue = [];
            this.pendingBySystem.set(transfer.to, queue);
        }
        if (queue.length < 32) {
            queue.push({
                ...transfer,
                departurePosition: [
                    transfer.departurePosition[0],
                    transfer.departurePosition[1],
                ],
                botState: { ...transfer.botState },
            });
        }
    }

    drain(systemId: string): ConquestBotTransfer[] {
        const queue = this.pendingBySystem.get(systemId);
        if (!queue || queue.length === 0) {
            return [];
        }
        this.pendingBySystem.delete(systemId);
        return queue;
    }

    clear(): void {
        this.pendingBySystem.clear();
    }
}

export const ConquestBotTransferQueueResource =
    new Resource<ConquestBotTransferQueue>('ConquestBotTransferQueueResource');

const defaultConquestBotTransferQueue = new ConquestBotTransferQueue();

export function enqueueConquestBotTransfer(
    transfer: ConquestBotTransfer,
    queue: ConquestBotTransferQueue = defaultConquestBotTransferQueue,
): void {
    queue.enqueue(transfer);
}

export function drainConquestBotTransfers(
    systemId: string,
    queue: ConquestBotTransferQueue = defaultConquestBotTransferQueue,
): ConquestBotTransfer[] {
    return queue.drain(systemId);
}

export function clearConquestBotTransfers(
    queue: ConquestBotTransferQueue = defaultConquestBotTransferQueue,
): void {
    queue.clear();
}

/**
 * Default collector pull radius in Conquest mode: small enough that shattered
 * asteroid packages scatter outward and the player flies into them to scoop,
 * while buying the Magnetic Ore Attractor (`conquest:mining_tractor`) or
 * Asteroid Scoop expands the tractor field to 380 units.
 */
export const CONQUEST_BASE_MAGNET_RADIUS = 95;
export const CONQUEST_MAX_MINING_TRACTORS = 4;
/** Stacked tractor pull radius table indexed by installed `conquest:mining_tractor` count (0..4). */
export const CONQUEST_MAGNET_RADIUS_BY_STACK = [95, 155, 205, 245, 280] as const;
/** Stacked tractor acceleration table indexed by installed `conquest:mining_tractor` count (0..4). */
export const CONQUEST_MAGNET_ACCEL_BY_STACK = [140, 165, 185, 205, 220] as const;
export const CONQUEST_UPGRADED_MAGNET_RADIUS = CONQUEST_MAGNET_RADIUS_BY_STACK[CONQUEST_MAX_MINING_TRACTORS];
export const CONQUEST_MAGNET_ACCEL = CONQUEST_MAGNET_ACCEL_BY_STACK[CONQUEST_MAX_MINING_TRACTORS];

/**
 * Compute Arena magnetic ore attractor radius and pull acceleration from
 * stacked `conquest:mining_tractor` coils (0..4) or a generic Cargo Scoop.
 */
export function computeConquestTractorStats(
    tractorCount: number,
    hasGenericScoop = false,
): { radius: number; accel: number } {
    const cleanCount = Number.isFinite(tractorCount) ? Math.max(0, Math.floor(tractorCount)) : 0;
    const effectiveStack = Math.min(
        CONQUEST_MAX_MINING_TRACTORS,
        cleanCount > 0 ? cleanCount : (hasGenericScoop ? 1 : 0),
    );
    return {
        radius: CONQUEST_MAGNET_RADIUS_BY_STACK[effectiveStack]!,
        accel: CONQUEST_MAGNET_ACCEL_BY_STACK[effectiveStack]!,
    };
}
export const CONQUEST_ORE_SCATTER_DELAY_MS = 650;
export const CONQUEST_MIN_ASTEROID_DENSITY = 15;
export const CONQUEST_FRONTIER_ASTEROID_DENSITY = 20;
export const CONQUEST_ASTEROID_RESPAWN_MS = 2_500;
export const MAX_CONQUEST_BOTS_PER_SYSTEM = 9;
export const CONQUEST_BOT_SPAWN_INTERVAL_MS = 3_500;
export const CONQUEST_BOT_UPGRADE_BASE_COST = 10_000;
export const CONQUEST_BOT_RAID_IDLE_MS = 4_000;
export const CONQUEST_EARLY_PEACE_DURATION_MS = 45_000;
export const CONQUEST_RETREAT_POWER_RATIO = 1.65;
export const CONQUEST_RETREAT_CRITICAL_HP_RATIO = 0.35;
export const CONQUEST_TACTICAL_AWARENESS_RADIUS = 2_200;
export const CONQUEST_THREAT_AWARENESS_RADIUS = 1_400;
export const CONQUEST_LOCAL_ALLY_RADIUS = 750;
export const CONQUEST_PLANET_DANGER_RADIUS = 700;
export const CONQUEST_MAX_PURSUIT_RANGE = 1_650;
export const CONQUEST_TACTICAL_REASSESS_INTERVAL_MS = 200;
export const CONQUEST_BOT_MIN_DOCK_MS = 1_200;
export const CONQUEST_JUMP_RETRY_BACKOFF_MS = 2_500;
export const CONQUEST_RECENT_DAMAGE_DECAY_TAU_MS = 2_500;

export const CONQUEST_BOT_OUTFIT_IDS = [
    'conquest:mining_tractor',
    'conquest:seismic_drill',
    'conquest:hyperthrusters',
    'conquest:hull_nanites',
    'conquest:shield_overcharger',
] as const;

const SHIP_COMBAT_TIER_BY_ID: Readonly<Record<string, number>> = {
    // Civilian / Guild / Utility
    'nova:128': 0, // Shuttle
    'nova:129': 1, // Heavy Shuttle
    'nova:136': 1, // Terrapin
    'nova:132': 2, // Pegasus
    'nova:134': 2, // Star Liner
    'nova:379': 2, // Asteroid Miner
    'nova:133': 3, // Starbridge
    'nova:135': 3, // Lightning
    'nova:165': 3, // Mod Starbridge
    'nova:131': 3, // Leviathan
    'nova:137': 4, // Valkyrie
    // Federation Military
    'nova:187': 1, // Fed Scout Ship
    'nova:144': 2, // Fed Viper
    'nova:167': 2, // Viper
    'nova:145': 2, // Fed Anaconda
    'nova:142': 4, // Fed Patrol Boat
    'nova:172': 4, // RAGE Gunboat
    'nova:140': 5, // IDA Frigate
    'nova:141': 6, // Fed Destroyer
    'nova:143': 7, // Fed Carrier
    // Vell-os Psychic (Dart 150sh -> Arrow 990sh -> Javelin 1740sh)
    'nova:173': 4, // Vell-os Dart
    'nova:174': 6, // Vell-os Arrow
    'nova:175': 7, // Vell-os Javelin
    'nova:383': 7, // Vell-os Javelin (variant)
    // Deep-Space Alien / Exotic
    'nova:168': 7, // Wraith (Adult)
    'nova:169': 5, // Wraith (Youth)
    'nova:170': 3, // Wraith (Child)
    'nova:171': 7, // Hyperioid
    'nova:176': 7, // Krypt Pod
    // Auroran Empire
    'nova:155': 1, // Firebird
    'nova:157': 1, // Thunderhead
    'nova:156': 2, // Phoenix
    'nova:138': 2, // Argosy
    'nova:139': 3, // Enterprise
    'nova:152': 4, // Abomination
    'nova:154': 5, // Aurora Cruiser
    'nova:153': 7, // Aurora Carrier
    'nova:380': 8, // Auroran Thunderforge
    // Polaris
    'nova:182': 2, // Polaris Sprite
    'nova:161': 3, // Polaris Manta
    'nova:256': 4, // Polaris Zephyr
    'nova:163': 5, // Polaris Striker
    'nova:158': 5, // Polaris Arachnid
    'nova:160': 2, // Polaris Cambrian (unarmed 0-mass bulk freighter, NOT a Tier 6 warship!)
    'nova:159': 6, // Polaris Dragon
    'nova:162': 7, // Polaris Scarab
    'nova:164': 8, // Polaris Raven
    // Pirate / Outlaw
    'nova:166': 2, // Pirate Viper
    'nova:275': 2, // Pirate Thunderhead
    'nova:150': 3, // Pirate Argosy
    'nova:148': 4, // Pirate Starbridge
    'nova:151': 4, // Pirate Enterprise
    'nova:149': 5, // Pirate Valkyrie
    'nova:146': 6, // Manticore
    'nova:147': 7, // Pirate Carrier
    'nova:378': 7, // Kestrel
    // Rebel & Wild Geese
    'nova:177': 2, // Rebel Viper
    'nova:276': 2, // Rebel Thunderhead
    'nova:191': 3, // Wild Geese Lightning
    'nova:274': 3, // Rebel Lightning
    'nova:178': 4, // Rebel Starbridge
    'nova:179': 5, // Rebel Valkyrie
    'nova:412': 5, // Rebel IDA Frigate
    'nova:181': 6, // Rebel Destroyer
    'nova:180': 7, // Rebel Dragon
};

/**
 * Fast O(1) lookup of a ship's effective combat tier from its hull ID and/or
 * Conquest bot upgrade tier.
 */
export function estimateHullCombatTier(
    shipId: string | undefined,
    botTier?: number,
): number {
    const hullTier = shipId ? (SHIP_COMBAT_TIER_BY_ID[shipId] ?? 0) : 0;
    if (botTier !== undefined) {
        return Math.max(0, botTier, hullTier);
    }
    return hullTier;
}

/**
 * Pure, zero-allocation combat power score for Lanchester force balance
 * assessment at 60 Hz. Combines hull tier scaling with structural hitpoints
 * and current shield+armor health ratio.
 */
export function evaluateShipCombatPower(
    tier: number,
    healthRatio = 1,
    totalHitpoints = 0,
): number {
    const cleanTier = Math.max(0, tier);
    const tierPower = 1 + cleanTier * 0.95 + cleanTier * cleanTier * 0.32;
    const durabilityBonus = totalHitpoints > 0
        ? Math.min(8, totalHitpoints / 400)
        : 0;
    const clampedHealth = Math.max(0.15, Math.min(1, healthRatio));
    return (tierPower + durabilityBonus) * clampedHealth;
}

export interface ShipCombatProfile {
    tier: number;
    effectiveHp: number;
    maxHp: number;
    healthRatio: number;
    estimatedDps: number;
    speed: number;
    speedAgilityFactor: number;
    combatRating: number;
}

export interface EvaluateShipCombatProfileInput {
    shipId?: string;
    botTier?: number;
    shipData?: ShipData;
    shield?: { current: number; max: number };
    armor?: { current: number; max: number };
    weapons?: WeaponsState;
    outfits?: OutfitsState;
    ownedOutfits?: Readonly<Record<string, number>>;
    soldStockOutfits?: Readonly<Record<string, number>>;
    movementPhysics?: Pick<MovementPhysics, 'maxVelocity' | 'turnRate'>;
    gameData?: GameDataInterface;
}

function tierBaselineHp(tier: number): number {
    const clean = Math.max(0, tier);
    return 70 + clean * 130 + clean * clean * 45;
}

function tierBaselineDps(tier: number): number {
    const clean = Math.max(0, tier);
    return 24 + clean * 32 + clean * clean * 14;
}

function outfitCountFromSources(
    outfitId: string,
    outfits?: OutfitsState,
    ownedOutfits?: Readonly<Record<string, number>>,
    stockOutfits?: Readonly<Record<string, number>>,
): number {
    const fromState = outfits?.get(outfitId)?.count;
    if (fromState !== undefined) {
        return Math.max(0, fromState);
    }
    const fromOwned = ownedOutfits?.[outfitId] ?? 0;
    const fromStock = stockOutfits?.[outfitId] ?? 0;
    return Math.max(0, fromOwned + fromStock);
}

/**
 * Physics-grounded Lanchester combat strength evaluator using live HP,
 * hydrated weapon DPS (with ammo checks and tier-based fallback), Conquest
 * combat outfits (`shield_overcharger`, `hull_nanites`, `hyperthrusters`),
 * and ship speed/agility.
 */
export function evaluateShipCombatProfile(
    input: EvaluateShipCombatProfileInput,
): ShipCombatProfile {
    const tier = estimateHullCombatTier(input.shipId ?? input.shipData?.id, input.botTier);
    const shieldOverchargers = outfitCountFromSources(
        'conquest:shield_overcharger',
        input.outfits,
        input.ownedOutfits,
        input.shipData?.outfits,
    );
    const hullNanites = outfitCountFromSources(
        'conquest:hull_nanites',
        input.outfits,
        input.ownedOutfits,
        input.shipData?.outfits,
    );
    const hyperthrusters = outfitCountFromSources(
        'conquest:hyperthrusters',
        input.outfits,
        input.ownedOutfits,
        input.shipData?.outfits,
    );

    const hasLiveHealth = (input.shield?.max ?? 0) + (input.armor?.max ?? 0) > 0;
    const rawMaxShield = input.shield?.max ?? input.shipData?.physics.shield ?? 0;
    const rawMaxArmor = input.armor?.max ?? input.shipData?.physics.armor ?? 0;
    let maxHp = rawMaxShield + rawMaxArmor;
    let effectiveHp = hasLiveHealth
        ? Math.max(0, input.shield?.current ?? 0) + Math.max(0, input.armor?.current ?? 0)
        : maxHp;

    if (maxHp <= 0) {
        maxHp = tierBaselineHp(tier) + shieldOverchargers * 250 + hullNanites * 220;
        effectiveHp = maxHp;
    } else if (!hasLiveHealth) {
        // ShipData base physics don't yet include ownedOutfits if live stats aren't hydrated
        maxHp += shieldOverchargers * 250 + hullNanites * 220;
        effectiveHp = maxHp;
    }
    const healthRatio = maxHp > 0 ? Math.max(0, Math.min(1, effectiveHp / maxHp)) : 1;

    // Live weapon DPS from hydrated WeaponsStateComponent (primary + turret + secondary with ammo)
    let estimatedDps = 0;
    let inspectedExplicitWeapons = false;
    if (input.weapons && input.weapons.size > 0 && input.gameData) {
        inspectedExplicitWeapons = true;
        for (const [weaponId, wState] of input.weapons) {
            if (wState.count <= 0) continue;
            const wData = input.gameData.data.Weapon.getCached?.(weaponId);
            if (!wData) continue;
            if (wData.type === 'BayWeaponData') {
                estimatedDps += wState.count * 65;
                continue;
            }
            const ammoIds = ammoOutfitIds(wData.ammoType);
            if (ammoIds.length > 0) {
                let hasAmmo = false;
                for (let i = 0; i < ammoIds.length; i++) {
                    const ammoId = ammoIds[i]!;
                    if (
                        outfitCountFromSources(
                            ammoId,
                            input.outfits,
                            input.ownedOutfits,
                            input.shipData?.outfits,
                        ) > 0
                    ) {
                        hasAmmo = true;
                        break;
                    }
                }
                if (!hasAmmo && input.outfits) {
                    continue;
                }
            }
            const dmg = Math.max(0, (wData.damage?.shield ?? 0) + (wData.damage?.armor ?? 0));
            if (dmg <= 0) continue;
            const reloadSec = Math.max(0.08, (wData.reload || 500) / 1_000);
            let roleWeight = 1.0;
            if (wData.fireGroup === 'pointDefense') {
                roleWeight = 0.2;
            } else if (
                'guidance' in wData
                && (wData.guidance === 'turret' || wData.guidance === 'beamTurret')
            ) {
                roleWeight = 1.15;
            }
            estimatedDps += (dmg / reloadSec) * wState.count * roleWeight;
        }
    } else if (input.shipData && input.gameData) {
        // Inspect stock - soldStock + owned outfits directly so unarmed hulls (Cambrian, Sprite, Leviathan) never hallucinate tierBaselineDps!
        const combinedCounts = new Map<string, number>();
        for (const [oid, cnt] of Object.entries(input.shipData.outfits ?? {})) {
            const sold = input.soldStockOutfits?.[oid] ?? 0;
            const net = Math.max(0, cnt - sold);
            if (net > 0) combinedCounts.set(oid, (combinedCounts.get(oid) ?? 0) + net);
        }
        for (const [oid, cnt] of Object.entries(input.ownedOutfits ?? {})) {
            if (cnt > 0) combinedCounts.set(oid, (combinedCounts.get(oid) ?? 0) + cnt);
        }
        // Only treat an empty outfit map as truly unarmed on real priced retail hulls (cost > 0) so synthetic tests keep baseline fallback.
        if (combinedCounts.size > 0 || (input.shipData.cost ?? 0) > 0) {
            inspectedExplicitWeapons = true;
            for (const [oid, oCount] of combinedCounts) {
                const od = input.gameData.data.Outfit.getCached?.(oid);
                if (!od?.weapons) continue;
                for (const [wId, wCount] of Object.entries(od.weapons)) {
                    if (wCount <= 0) continue;
                    const wData = input.gameData.data.Weapon.getCached?.(wId);
                    if (!wData) continue;
                    if (wData.type === 'BayWeaponData') {
                        estimatedDps += wCount * oCount * 65;
                        continue;
                    }
                    const dmg = Math.max(0, (wData.damage?.shield ?? 0) + (wData.damage?.armor ?? 0));
                    if (dmg <= 0) continue;
                    const reloadSec = Math.max(0.08, (wData.reload || 500) / 1_000);
                    let roleWeight = 1.0;
                    if (wData.fireGroup === 'pointDefense') {
                        roleWeight = 0.2;
                    } else if (
                        'guidance' in wData
                        && (wData.guidance === 'turret' || wData.guidance === 'beamTurret')
                    ) {
                        roleWeight = 1.15;
                    }
                    estimatedDps += (dmg / reloadSec) * wCount * oCount * roleWeight;
                }
            }
        }
    }
    if (estimatedDps <= 0 && !inspectedExplicitWeapons) {
        estimatedDps = tierBaselineDps(tier);
    }

    const baseSpeed = input.movementPhysics?.maxVelocity
        ?? ((input.shipData?.physics.speed ?? (280 + Math.max(0, 3 - tier) * 15))
            + Math.min(3, hyperthrusters) * 22);
    const baseTurnRate = input.movementPhysics?.turnRate
        ?? ((input.shipData?.physics.turnRate ?? 2.6) + Math.min(3, hyperthrusters) * 0.45);
    const speed = Math.max(80, baseSpeed);
    const speedAgilityFactor = 0.85
        + Math.min(0.45, speed / 1_100)
        + Math.min(0.15, Math.max(0, baseTurnRate) / 25);

    // Sustain bonus from active Conquest defense outfits (shield/armor regen in combat)
    const sustainFactor = healthRatio > 0.15 ? 1 : 0.25;
    const outfitSustainHp = (shieldOverchargers * 120 + hullNanites * 85) * sustainFactor;
    const combatRating =
        Math.sqrt(Math.max(15, effectiveHp + outfitSustainHp) * Math.max(5, estimatedDps))
        * speedAgilityFactor;

    return {
        tier,
        effectiveHp,
        maxHp,
        healthRatio,
        estimatedDps,
        speed,
        speedAgilityFactor,
        combatRating,
    };
}

/**
 * Pure exponentially-decayed incoming DPS estimator from `ConquestBotBrain`
 * damage telemetry (no per-tick mutation needed).
 */
export function computeRecentIncomingDps(
    brain: Pick<ConquestBotBrain, 'recentDamageAccum' | 'recentDamageUpdatedAt'> | undefined,
    nowMs: number,
): number {
    if (
        !brain
        || brain.recentDamageAccum === undefined
        || brain.recentDamageAccum <= 0
        || brain.recentDamageUpdatedAt === undefined
    ) {
        return 0;
    }
    const elapsedMs = Math.max(0, nowMs - brain.recentDamageUpdatedAt);
    if (elapsedMs > CONQUEST_RECENT_DAMAGE_DECAY_TAU_MS * 5) {
        return 0;
    }
    const tauSec = CONQUEST_RECENT_DAMAGE_DECAY_TAU_MS / 1_000;
    const decayed = brain.recentDamageAccum * Math.exp(-(elapsedMs / 1_000) / tauSec);
    return decayed / tauSec;
}

/**
 * Keepout distance for stronger hostile ships scaled by bot personality.
 * Shared between `assessLocalForceBalanceInto` and `shouldBotRetreat`.
 */
export function personalityThreatKeepoutDist(personality?: ConquestBotPersonality): number {
    switch (personality) {
        case 'upgrader': return 1_200;
        case 'guardian': return 850;
        case 'curious': return 1_150;
        case 'raider': return 900;
        case 'opportunist': return 1_050;
        default: return 950;
    }
}

/**
 * Minimum strength advantage (`myEffectiveRating / targetRating`) required for
 * a bot personality to initiate an offensive engagement.
 */
export function engagementMinAdvantage(personality?: ConquestBotPersonality): number {
    switch (personality) {
        case 'upgrader': return 1.25;
        case 'curious': return 1.12;
        case 'guardian': return 1.10;
        case 'opportunist': return 1.05;
        case 'raider': return 0.95;
        default: return 1.08;
    }
}

export const CONQUEST_DEEP_SPACE_SCANNER_OUTFIT = 'conquest:deep_space_scanner';
export const MEGA_MAP_LOCAL_SENSOR_RANGE = 1_800;

export interface MegaMapSensorCapability {
    readonly fullSystem: boolean;
    readonly range: number;
    readonly source: 'outfit' | 'hull' | 'local';
}

/**
 * Resolves live ship-tracking sensor range on the FFA Mega-System overview map (`M`).
 * Entry hulls (Shuttle through Tier 3 fighters) start with a 1,800u local sensor sweep;
 * buying the Deep-Space Tactical Scanner (`conquest:deep_space_scanner`) or piloting
 * a Tier 4+ warship / advanced Vell-os hull unlocks full-system live ship tracking.
 */
export function resolveMegaMapSensorCapability(
    shipId: string | undefined,
    outfits?: ReadonlyMap<string, { count: number }> | Readonly<Record<string, number>>,
): MegaMapSensorCapability {
    let hasScannerOutfit = false;
    if (outfits instanceof Map) {
        hasScannerOutfit = (outfits.get(CONQUEST_DEEP_SPACE_SCANNER_OUTFIT)?.count ?? 0) > 0;
    } else if (outfits) {
        hasScannerOutfit = ((outfits as Readonly<Record<string, number>>)[CONQUEST_DEEP_SPACE_SCANNER_OUTFIT] ?? 0) > 0;
    }
    if (hasScannerOutfit) {
        return { fullSystem: true, range: Infinity, source: 'outfit' };
    }
    if (estimateHullCombatTier(shipId) >= 4) {
        return { fullSystem: true, range: Infinity, source: 'hull' };
    }
    return { fullSystem: false, range: MEGA_MAP_LOCAL_SENSOR_RANGE, source: 'local' };
}

/**
 * Strict strength-gated winnability check: prevents bots from suiciding into
 * stronger ships or engaging in pointless Tier-0 Shuttle spawn slap-fights.
 * Includes a 14% duel-commitment hysteresis margin when `isCurrentTarget` is true
 * so bots finish active engagements instead of flickering on tiny shield ticks.
 */
export function isTargetWinnableForBot(params: {
    selfTier: number;
    myEffectiveRating: number;
    targetTier: number;
    targetRating: number;
    targetHealthRatio: number;
    distance: number;
    personality?: ConquestBotPersonality;
    isRogue?: boolean;
    isFfa?: boolean;
    isDefendingAllyOrPunishingRogue?: boolean;
    isCurrentTarget?: boolean;
}): boolean {
    const {
        selfTier,
        myEffectiveRating,
        targetTier,
        targetRating,
        targetHealthRatio,
        distance,
        personality,
        isRogue,
        isDefendingAllyOrPunishingRogue,
        isCurrentTarget,
    } = params;

    if (distance > CONQUEST_MAX_PURSUIT_RANGE) {
        return false;
    }

    const safeTargetRating = Math.max(1, targetRating);

    // No Tier-0 Shuttle spawn slap-fight: gather/harvest/upgrade first!
    // Only engage if a peer Shuttle is critically crippled (< 35% HP) or cornered at close range and clearly outmatched.
    if (selfTier === 0 && !isRogue) {
        if (targetTier > 0) {
            return false;
        }
        const crippledPeer = targetHealthRatio < 0.35
            && myEffectiveRating >= safeTargetRating * 0.95;
        const corneredWeakerPeer = distance <= 280
            && myEffectiveRating >= safeTargetRating * 1.20;
        return crippledPeer || corneredWeakerPeer;
    }

    const minAdvantage = engagementMinAdvantage(personality);
    const effectiveMinAdvantage = isCurrentTarget ? minAdvantage * 0.86 : minAdvantage;
    if (myEffectiveRating >= safeTargetRating * effectiveMinAdvantage) {
        return true;
    }
    // Finisher exception: critically crippled prey (<= 30% HP) when at least 80% of its remaining rating
    if (targetHealthRatio <= 0.30 && myEffectiveRating >= safeTargetRating * 0.80) {
        return true;
    }
    // Loyal guardians/enforcers defending allies or punishing rogue traitors at near-parity
    if (isDefendingAllyOrPunishingRogue && myEffectiveRating >= safeTargetRating * 0.90) {
        return true;
    }
    return false;
}

/**
 * Tactical Utility AI check: determines whether a bot should disengage and
 * flee/retreat (to a safe planet to dock & heal gradually, or hyperjump out
 * of a system dominated by stronger threats).
 */
export function shouldBotRetreat(params: {
    selfTier: number;
    selfHealthRatio: number;
    friendlyPower: number;
    enemyPower: number;
    maxEnemyTier: number;
    isGarrison?: boolean;
    personality?: ConquestBotPersonality;
    isFfa?: boolean;
    directThreatPower?: number;
    maxDirectThreatTier?: number;
    selfRating?: number;
    localAllyRating?: number;
    strongestThreatRating?: number;
    strongestThreatDist?: number;
    strongestThreatClosing?: boolean;
    strongestImmediateThreatRating?: number;
    strongestImmediateThreatDist?: number;
    strongestImmediateThreatClosing?: boolean;
    recentIncomingDps?: number;
    selfEffectiveHp?: number;
    lastAttackerRating?: number;
    lastAttackerAgeMs?: number;
    extraThreatKeepoutDist?: number;
}): boolean {
    const {
        selfTier,
        selfHealthRatio,
        friendlyPower,
        enemyPower,
        maxEnemyTier,
        isGarrison,
        personality,
        isFfa,
        directThreatPower,
        maxDirectThreatTier,
        selfRating,
        localAllyRating,
        strongestThreatRating,
        strongestThreatDist,
        strongestThreatClosing,
        strongestImmediateThreatRating,
        strongestImmediateThreatDist,
        strongestImmediateThreatClosing,
        recentIncomingDps,
        selfEffectiveHp,
        lastAttackerRating,
        lastAttackerAgeMs,
        extraThreatKeepoutDist = 0,
    } = params;

    let criticalHp = CONQUEST_RETREAT_CRITICAL_HP_RATIO;
    let powerRatio = CONQUEST_RETREAT_POWER_RATIO;
    const threatKeepoutDist = personalityThreatKeepoutDist(personality) + Math.max(0, extraThreatKeepoutDist);
    if (personality === 'upgrader') {
        criticalHp = 0.45;
        powerRatio = 1.35;
    } else if (personality === 'guardian') {
        criticalHp = 0.25;
        powerRatio = 2.0;
    } else if (personality === 'curious') {
        criticalHp = 0.40;
        powerRatio = 1.45;
    } else if (personality === 'raider') {
        criticalHp = 0.35;
        powerRatio = 1.75;
    } else if (personality === 'opportunist') {
        criticalHp = 0.42;
        powerRatio = 1.40;
    }

    // Physics-grounded damage & threat-aware flee rules (active whenever live ratings are supplied)
    if (selfRating !== undefined && selfRating > 0) {
        const effectiveSelf = isFfa
            ? selfRating
            : selfRating + Math.max(0, (localAllyRating ?? selfRating) - selfRating) * 0.55;

        // 1. Critical HP -> always flee to dock & repair
        if (selfHealthRatio < (isGarrison ? 0.22 : criticalHp)) {
            return true;
        }
        // 2. Recently hit (< 4s) by a stronger attacker (> 1.10x our strength) -> flee immediately!
        if (
            lastAttackerAgeMs !== undefined
            && lastAttackerAgeMs < 4_000
            && lastAttackerRating !== undefined
            && lastAttackerRating > effectiveSelf * 1.10
        ) {
            return true;
        }
        // 3. Taking lethal DPS (time-to-die < 5.0s)
        if (
            recentIncomingDps !== undefined
            && recentIncomingDps > 0
            && selfEffectiveHp !== undefined
            && selfEffectiveHp > 0
            && (selfEffectiveHp / recentIncomingDps) < 5.0
        ) {
            const maxThreat = Math.max(
                strongestImmediateThreatRating ?? 0,
                strongestThreatRating ?? 0,
            );
            const clearlyWinning = selfHealthRatio > 0.60
                && maxThreat > 0
                && maxThreat < effectiveSelf * 0.80;
            if (!clearlyWinning) {
                return true;
            }
        }
        // 4. Stronger hostile ship (> 1.20x our strength) closing or inside keepout radius.
        // Check `strongestImmediateThreat*` independently so a distant stronger ship flying
        // away can NEVER mask a closer rushing threat!
        if (!isGarrison) {
            const immediateThreatDanger = strongestImmediateThreatRating !== undefined
                && strongestImmediateThreatRating > effectiveSelf * 1.20
                && strongestImmediateThreatDist !== undefined
                && (
                    strongestImmediateThreatDist <= threatKeepoutDist
                    || (
                        strongestImmediateThreatClosing
                        && strongestImmediateThreatDist <= CONQUEST_THREAT_AWARENESS_RADIUS
                    )
                );
            const overallThreatDanger = strongestThreatRating !== undefined
                && strongestThreatRating > effectiveSelf * 1.20
                && strongestThreatDist !== undefined
                && (
                    strongestThreatDist <= threatKeepoutDist
                    || (
                        strongestThreatClosing
                        && strongestThreatDist <= CONQUEST_THREAT_AWARENESS_RADIUS
                    )
                );
            if (immediateThreatDanger || overallThreatDanger) {
                return true;
            }
        }
    }

    if (isFfa) {
        // In Endless FFA Arena every contender fights everyone else; never sum
        // third-party ships into a fake coalition enemyPower against solo friendlyPower.
        if (selfHealthRatio < criticalHp) {
            return true;
        }
        const directTier = maxDirectThreatTier ?? -1;
        const hasDirectThreat = (directThreatPower ?? 0) > 0 || directTier >= 0;
        if (!hasDirectThreat) {
            return false;
        }
        if (selfTier === 0 && directTier >= 1) {
            return true;
        }
        if (directTier >= selfTier + 2) {
            return true;
        }
        return false;
    }

    if (enemyPower <= 0) {
        return false;
    }
    if (isGarrison) {
        return selfHealthRatio < 0.22 && enemyPower > friendlyPower * 1.25;
    }
    // 1. Critical damage while any enemy threat is present
    if (selfHealthRatio < criticalHp) {
        return true;
    }
    // 2. Tier 0 Shuttles evade any military warship (Tier 1+) or when damaged (< 55% HP)
    if (selfTier === 0 && (maxEnemyTier >= 1 || selfHealthRatio < 0.55)) {
        return true;
    }
    // 3. Fragile Tier 1 Scouts confronted by a much heavier warship (2+ tiers higher)
    if (
        selfTier <= 1
        && maxEnemyTier >= selfTier + 2
        && enemyPower > friendlyPower * 1.1
    ) {
        return true;
    }
    // 4. Outmatched by superior local enemy force
    if (enemyPower > Math.max(0.5, friendlyPower) * powerRatio) {
        return true;
    }
    return false;
}

/**
 * Pure utility score for selecting the optimal winnable hostile target:
 * balances winnability advantage (`selfRating / targetRating`), low-HP
 * finishability, loot/bounty value, proximity, target-switch hysteresis,
 * anti-dogpile saturation, squad focus-fire, and personality.
 */
export function scoreEnemyTargetUtility(params: {
    distance: number;
    selfTier: number;
    targetTier: number;
    targetHealthRatio: number;
    isSquadTarget: boolean;
    isLastAttacker: boolean;
    isCurrentTarget?: boolean;
    alreadyTargetedByCount?: number;
    targetPower?: number;
    selfRating?: number;
    targetRating?: number;
    isRogueTraitor?: boolean;
    isThreateningAlly?: boolean;
    personality?: ConquestBotPersonality;
    hasGrudge?: boolean;
    cosForwardAngle?: number;
    recentlyRemembered?: boolean;
}): number {
    const proximityScore = 1_200 / (Math.max(0, params.distance) + 180);
    const focusFireBonus = params.isSquadTarget ? 3.5 : 0;
    const hysteresisBonus = params.isCurrentTarget
        ? (params.distance < 700 ? 3.4 : 2.6)
        : 0;
    const rogueBonus = params.isRogueTraitor ? 2.2 : 0;
    const clampedHp = Math.max(0, Math.min(1, params.targetHealthRatio));
    const finisherBonus = (1 - clampedHp) * 2.6;

    // Anti-dogpile: penalize piling onto an enemy already engaged by multiple allies.
    const saturationCount = Math.max(0, Math.min(4, params.alreadyTargetedByCount ?? 0));
    const saturationPenalty = saturationCount * -1.35;

    // Winnability advantage score (replaces inverted threatBonus that rewarded suiciding into dreadnoughts!)
    let winnabilityBonus = 0;
    let isStrongerEnemy = false;
    if (
        params.selfRating !== undefined
        && params.selfRating > 0
        && params.targetRating !== undefined
        && params.targetRating > 0
    ) {
        const advantageRatio = params.selfRating / params.targetRating;
        if (advantageRatio >= 1.0) {
            winnabilityBonus = Math.min(3.2, (advantageRatio - 0.85) * 1.9);
        } else {
            isStrongerEnemy = true;
            winnabilityBonus = (advantageRatio - 1.0) * 7.5;
        }
    }

    // Only grant retaliation / grudge bonus if the attacker isn't overwhelmingly stronger
    const retaliationBonus = params.isLastAttacker && !isStrongerEnemy ? 1.25 : 0;
    const grudgeBonus = params.hasGrudge && !isStrongerEnemy ? 1.6 : 0;

    // Forward-arc vision focus: bots prioritize what is immediately ahead (±65°),
    // and mildly attenuate unseen distant peripheral contacts behind them unless
    // recently remembered from a fight/sighting.
    let visionFocusBonus = 0;
    if (params.cosForwardAngle !== undefined && Number.isFinite(params.cosForwardAngle)) {
        if (params.cosForwardAngle >= 0.42) {
            const proximityWeight = 0.45
                + 0.55 * Math.max(0, 1 - Math.max(0, params.distance) / CONQUEST_MAX_PURSUIT_RANGE);
            visionFocusBonus = 0.85 * proximityWeight;
        } else if (
            params.cosForwardAngle < -0.25
            && params.distance > 450
            && !params.recentlyRemembered
            && !params.isLastAttacker
        ) {
            visionFocusBonus = -0.45;
        }
    }

    // Hull-tier & bounty weighting:
    // Heavy cruisers/destroyers prefer worthwhile peer bounties over tiny Shuttles;
    // lighter ships prefer winnable prey and strongly avoid high-tier warships.
    const tierDiff = params.targetTier - params.selfTier;
    let matchupAndBountyBonus = 0;
    if (params.selfTier >= 4) {
        if (params.targetTier === 0) {
            matchupAndBountyBonus = -2.4;
        } else if (tierDiff <= 0 && params.targetTier >= 2) {
            // Winnable mid-to-high-tier bounty
            matchupAndBountyBonus = 1.6 + Math.min(1.4, params.targetTier * 0.28);
        } else if (tierDiff === 1) {
            matchupAndBountyBonus = 0.4;
        } else {
            matchupAndBountyBonus = -2.2;
        }
    } else if (tierDiff <= 0) {
        matchupAndBountyBonus = 0.9 + Math.min(0.8, params.targetTier * 0.25);
    } else if (tierDiff === 1) {
        matchupAndBountyBonus = -0.35;
    } else {
        matchupAndBountyBonus = -2.5 * tierDiff;
    }

    // Personality-specific target preference
    let personalityBonus = 0;
    if (params.personality === 'guardian' && params.isThreateningAlly && !isStrongerEnemy) {
        personalityBonus += 1.5;
    } else if (params.isThreateningAlly && !isStrongerEnemy) {
        personalityBonus += 0.35;
    }
    if (params.personality === 'raider' && params.targetTier <= params.selfTier) {
        personalityBonus += 1.0;
    } else if (params.personality === 'opportunist' && params.targetTier >= 2 && clampedHp < 0.35) {
        personalityBonus += 2.5;
    } else if (params.personality === 'curious' && saturationCount === 0 && !isStrongerEnemy) {
        personalityBonus += 0.6;
    }

    return proximityScore
        + focusFireBonus
        + retaliationBonus
        + grudgeBonus
        + visionFocusBonus
        + hysteresisBonus
        + rogueBonus
        + finisherBonus
        + saturationPenalty
        + winnabilityBonus
        + matchupAndBountyBonus
        + personalityBonus;
}

const AURORAN_HULL_SET = new Set<string>([
    'nova:138', // Argosy
    'nova:139', // Enterprise
    'nova:152', // Abomination
    'nova:153', // Aurora Carrier
    'nova:154', // Aurora Cruiser
    'nova:155', // Firebird
    'nova:156', // Phoenix
    'nova:157', // Thunderhead
]);

/**
 * Determines which faction a player belongs to in Galactic Conquest:
 * - Respects explicit `state.conquestFaction` ('federation' | 'auroran') when set.
 * - Falls back to Auroran if flying an Auroran hull or last landed on Aurora.
 * - Otherwise defaults to Federation (`FEDERATION_GOVT = 128`).
 */
export function playerConquestFaction(
    state: Pick<PlayerState, 'lastLandedSystem' | 'lastLandedPlanet' | 'shipId' | 'conquestFaction'> | undefined,
    shipId?: string,
): number {
    if (state?.conquestFaction === 'auroran') {
        return AURORAN_GOVT;
    }
    if (state?.conquestFaction === 'federation') {
        return FEDERATION_GOVT;
    }
    const hull = shipId ?? state?.shipId ?? '';
    if (AURORAN_HULL_SET.has(hull)) {
        return AURORAN_GOVT;
    }
    if (state?.lastLandedSystem === CONQUEST_AURORA_SYSTEM) {
        return AURORAN_GOVT;
    }
    return FEDERATION_GOVT;
}

function extractGameMode(
    stateOrMode: Pick<PlayerState, 'gameMode'> | string | undefined,
): string | undefined {
    if (typeof stateOrMode === 'string') {
        return stateOrMode;
    }
    return stateOrMode?.gameMode;
}

/** Strictly Team Galactic Conquest (`gameMode === 'conquest'`). */
export function isConquestMode(
    stateOrMode: Pick<PlayerState, 'gameMode'> | string | undefined,
): boolean {
    return extractGameMode(stateOrMode) === 'conquest';
}

/** Strictly Single Star-Centered FFA Mega-System (`gameMode === 'ffa_mega'`). */
export function isFfaMegaMode(
    stateOrMode: Pick<PlayerState, 'gameMode'> | string | undefined,
): boolean {
    return extractGameMode(stateOrMode) === 'ffa_mega';
}

/** Any Endless FFA Arena (`gameMode === 'ffa'` or `'ffa_mega'`). */
export function isFfaMode(
    stateOrMode: Pick<PlayerState, 'gameMode'> | string | undefined,
): boolean {
    const mode = extractGameMode(stateOrMode);
    return mode === 'ffa' || mode === 'ffa_mega';
}

/**
 * Shared Arena realm (`conquest`, `ffa`, or `ffa_mega`):
 * physical cargo/harvesting/auto-sell, split Weapons/Upgrades spaceports,
 * Escape Pod hull insurance, persistent simulation, curated shipyards
 * & outfitters, asteroid scaling, and salvage piñatas.
 */
export function isArenaMode(
    stateOrMode: Pick<PlayerState, 'gameMode'> | string | undefined,
): boolean {
    const mode = extractGameMode(stateOrMode);
    return mode === 'conquest' || mode === 'ffa' || mode === 'ffa_mega';
}

export function isConquestPocketSystem(systemId: string | undefined): boolean {
    return Boolean(systemId && CONQUEST_POCKET_SYSTEMS.has(systemId));
}

export function conquestLinksFor(
    systemId: string,
    gameMode?: string,
): readonly string[] {
    if (gameMode === 'ffa_mega') {
        return [];
    }
    return CONQUEST_CORRIDOR_LINKS[systemId] ?? [];
}

/**
 * Returns the next single-hop Conquest corridor system along the frontline
 * (`Sol <-> Frontier <-> Aurora`) from `fromSystem` toward `targetSystem`.
 */
export function conquestNextHopToward(
    fromSystem: string,
    targetSystem: string,
): string | undefined {
    if (fromSystem === targetSystem) {
        return undefined;
    }
    const fromIdx = CONQUEST_CORRIDOR_SYSTEMS.indexOf(
        fromSystem as typeof CONQUEST_CORRIDOR_SYSTEMS[number],
    );
    const toIdx = CONQUEST_CORRIDOR_SYSTEMS.indexOf(
        targetSystem as typeof CONQUEST_CORRIDOR_SYSTEMS[number],
    );
    if (fromIdx === -1 || toIdx === -1) {
        return undefined;
    }
    return CONQUEST_CORRIDOR_SYSTEMS[fromIdx + (toIdx > fromIdx ? 1 : -1)];
}

/**
 * Picks the forward offensive jump target for a Conquest faction bot:
 * - From Homeworld -> Frontier Sector
 * - From Frontier Sector -> Rival Homeworld
 */
export function conquestRaidDestination(
    fromSystem: string,
    factionGovt: number,
): string | undefined {
    const enemyHome = factionGovt === AURORAN_GOVT
        ? CONQUEST_SOL_SYSTEM
        : CONQUEST_AURORA_SYSTEM;
    return conquestNextHopToward(fromSystem, enemyHome);
}

export function oppositeConquestSystem(
    systemId: string,
): string | undefined {
    if (systemId === CONQUEST_SOL_SYSTEM) {
        return CONQUEST_AURORA_SYSTEM;
    }
    if (systemId === CONQUEST_AURORA_SYSTEM) {
        return CONQUEST_SOL_SYSTEM;
    }
    return undefined;
}

/**
 * Normalizes a pilot's starting/current system when entering an Arena realm:
 * - Galactic Conquest (`'conquest'`): spawn at chosen faction's homeworld
 *   (`Sol` for Federation, `Aurora` for Auroran Empire).
 * - FFA Corridor (`'ffa'`): spawn at Sol / Earth (`nova:130` / `nova:128`).
 * - FFA Mega-System (`'ffa_mega'`): always keep pilot in the single Sol
 *   star-centered mega-system, spawning cleanly at Earth's orbital ring slot
 *   (outside the central star corona).
 */
export function ensureConquestPocketState(
    state: PlayerState,
    forceFactionSpawn = false,
): void {
    if (!isArenaMode(state)) {
        return;
    }
    const mega = isFfaMegaMode(state);
    let homeSystem = CONQUEST_SOL_SYSTEM;
    let homePlanet = CONQUEST_SOL_PLANET;
    if (isConquestMode(state)) {
        const resolvedGovt = playerConquestFaction(state);
        const faction = conquestFactionFromGovt(resolvedGovt);
        state.conquestFaction = faction;
        homeSystem = conquestHomeSystemForFaction(faction);
        homePlanet = conquestHomePlanetForFaction(faction);
    } else {
        delete state.conquestFaction;
    }

    const outOfRealmSystem = mega
        ? state.currentSystem !== CONQUEST_SOL_SYSTEM
        : !isConquestPocketSystem(state.currentSystem);
    if (forceFactionSpawn || outOfRealmSystem) {
        state.currentSystem = homeSystem;
        state.lastLandedSystem = homeSystem;
        state.lastLandedPlanet = homePlanet;
        state.lastLandedPosition = mega ? [1_450, 0] : [0, 0];
    } else if (
        mega
        && state.lastLandedPosition
        && Math.hypot(state.lastLandedPosition[0], state.lastLandedPosition[1]) < 450
    ) {
        // Never spawn/restore inside the central star corona at (0, 0).
        state.lastLandedPosition = [1_450, 0];
    }

    const chartedSystems = mega ? [CONQUEST_SOL_SYSTEM] : CONQUEST_CORRIDOR_SYSTEMS;
    for (const sysId of chartedSystems) {
        if (!state.exploredSystems.includes(sysId)) {
            state.exploredSystems.push(sysId);
        }
    }
    // Clear any retail criminal records against Federation/Auroran in Arena realms
    if (state.legalRecords) {
        for (const key of ['nova:128', '128', 'nova:129', '129']) {
            if ((state.legalRecords[key] ?? 0) < 0) {
                state.legalRecords[key] = 0;
            }
        }
    }
}

/**
 * Returns the active system graph for Arena realms:
 * - `ffa_mega`: single seamless star-centered Sol mega-system with `links: []`
 *   (no hyperjumping).
 * - `conquest` / `ffa`: 3-system corridor `Sol <-> Frontier <-> Aurora`.
 */
export function applyConquestPocketSystems(
    systems: readonly SystemData[],
    gameMode?: string,
    sectorOwners?: Readonly<Record<string, ConquestSectorOwner>>,
): SystemData[] {
    if (!isArenaMode(gameMode)) {
        return [...systems];
    }
    const byId = new Map<string, SystemData>();
    for (const sys of systems) {
        if (CONQUEST_POCKET_SYSTEMS.has(sys.id)) {
            byId.set(sys.id, sys);
        }
    }
    const hasSol = byId.has(CONQUEST_SOL_SYSTEM);
    if (isFfaMegaMode(gameMode)) {
        if (!hasSol) {
            return [...systems];
        }
        const sol = byId.get(CONQUEST_SOL_SYSTEM)!;
        const pos = CONQUEST_SYSTEM_POSITIONS[CONQUEST_SOL_SYSTEM] ?? sol.position;
        return [{
            ...sol,
            name: 'Sol Mega-System',
            position: [pos[0], pos[1]] as [number, number],
            links: [],
            government: -1,
        }];
    }
    const hasFrontier = byId.has(CONQUEST_FRONTIER_SYSTEM);
    const hasAurora = byId.has(CONQUEST_AURORA_SYSTEM);

    if (!hasSol || !hasAurora) {
        return [...systems];
    }

    const useThreeSystemCorridor = hasFrontier;
    const orderedIds = useThreeSystemCorridor
        ? CONQUEST_CORRIDOR_SYSTEMS
        : ([CONQUEST_SOL_SYSTEM, CONQUEST_AURORA_SYSTEM] as const);

    const isFfa = isFfaMode(gameMode);

    return orderedIds.map(id => {
        const sys = byId.get(id)!;
        const position = CONQUEST_SYSTEM_POSITIONS[id] ?? sys.position;
        const links = useThreeSystemCorridor
            ? [...(CONQUEST_CORRIDOR_LINKS[id] ?? [])]
            : [oppositeConquestSystem(id)!];
        const liveOwner = isFfa ? undefined : sectorOwners?.[id];
        let government = sys.government;
        if (isFfa) {
            government = -1;
        } else if (liveOwner === 'federation') {
            government = FEDERATION_GOVT;
        } else if (liveOwner === 'auroran') {
            government = AURORAN_GOVT;
        } else if (liveOwner === 'neutral' || id === CONQUEST_FRONTIER_SYSTEM) {
            government = -1;
        }
        return {
            ...sys,
            position: [position[0], position[1]] as [number, number],
            links,
            government,
            visBit: '',
        };
    });
}

/**
 * Ensure pocket systems in Conquest mode always have a rich asteroid belt even
 * if retail sÿst data had a low density (with extra richness in the Frontier).
 */
export function effectiveAsteroidDensity(
    systemId: string,
    retailDensity: number,
    hasConquestPlayers: boolean,
): number {
    if (hasConquestPlayers && isConquestPocketSystem(systemId)) {
        const minDensity = systemId === CONQUEST_FRONTIER_SYSTEM
            ? CONQUEST_FRONTIER_ASTEROID_DENSITY
            : CONQUEST_MIN_ASTEROID_DENSITY;
        return Math.max(minDensity, retailDensity);
    }
    return retailDensity;
}
