import * as t from 'io-ts';
import { Component } from 'nova_ecs/component';
import { excludeFromStateHash, replicationPolicies } from 'nova_ecs/plugins/multiplayer_plugin';
import { Resource } from 'nova_ecs/resource';
import type { SystemData } from 'novadatainterface/SystemData';
import type { PlayerState } from './player_state';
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

export const ConquestBotStateCodec = t.intersection([
    t.type({
        callsign: t.string,
        mode: t.union([
            t.literal('gather'),
            t.literal('attack'),
            t.literal('raid'),
            t.literal('retreat'),
        ]),
        factionGovt: t.number,
        homeSystem: t.string,
        tier: t.number,
        gatheredCredits: t.number,
        lastModeSwitchAt: t.number,
        upgradePending: t.boolean,
    }),
    t.partial({
        botId: t.string,
        squadId: t.string,
        squadLeaderUuid: t.string,
        garrison: t.boolean,
        archetype: ConquestBotArchetypeCodec,
        carriedCargo: t.array(t.type({
            commodity: t.string,
            tons: t.number,
        })),
        personality: ConquestBotPersonalityCodec,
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
export const CONQUEST_UPGRADED_MAGNET_RADIUS = 380;
export const CONQUEST_MAGNET_ACCEL = 220;
export const CONQUEST_ORE_SCATTER_DELAY_MS = 650;
export const CONQUEST_MIN_ASTEROID_DENSITY = 15;
export const CONQUEST_FRONTIER_ASTEROID_DENSITY = 20;
export const CONQUEST_ASTEROID_RESPAWN_MS = 2_500;
export const MAX_CONQUEST_BOTS_PER_SYSTEM = 9;
export const CONQUEST_BOT_SPAWN_INTERVAL_MS = 3_500;
export const CONQUEST_BOT_GATHER_CREDIT_RATE_PER_SEC = 1_100;
export const CONQUEST_BOT_UPGRADE_BASE_COST = 10_000;
export const CONQUEST_BOT_RAID_IDLE_MS = 4_000;
export const CONQUEST_EARLY_PEACE_DURATION_MS = 45_000;
export const CONQUEST_RETREAT_POWER_RATIO = 1.65;
export const CONQUEST_RETREAT_CRITICAL_HP_RATIO = 0.35;
export const CONQUEST_TACTICAL_AWARENESS_RADIUS = 2_200;
export const CONQUEST_TACTICAL_REASSESS_INTERVAL_MS = 200;

const SHIP_COMBAT_TIER_BY_ID: Readonly<Record<string, number>> = {
    'nova:128': 0, // Shuttle
    'nova:129': 1, // Heavy Shuttle
    'nova:136': 1, // Terrapin
    'nova:187': 1, // Fed Scout Ship
    'nova:155': 1, // Firebird
    'nova:157': 1, // Thunderhead
    'nova:144': 2, // Fed Viper
    'nova:167': 2, // Viper
    'nova:145': 2, // Fed Anaconda
    'nova:156': 2, // Phoenix
    'nova:138': 2, // Argosy
    'nova:132': 2, // Pegasus
    'nova:133': 3, // Starbridge
    'nova:135': 3, // Lightning
    'nova:165': 3, // Mod Starbridge
    'nova:139': 3, // Enterprise
    'nova:131': 3, // Leviathan
    'nova:137': 4, // Valkyrie
    'nova:142': 4, // Fed Patrol Boat
    'nova:172': 4, // RAGE Gunboat
    'nova:152': 4, // Abomination
    'nova:175': 5, // Vell-os Javelin
    'nova:140': 5, // IDA Frigate
    'nova:154': 5, // Aurora Cruiser
    'nova:174': 6, // Vell-os Arrow
    'nova:141': 6, // Fed Destroyer
    'nova:143': 7, // Fed Carrier
    'nova:153': 7, // Aurora Carrier
    'nova:173': 7, // Vell-os Dart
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

/**
 * Tactical Utility AI check: determines whether a bot should disengage and
 * retreat (either back to its home planet for repairs/cover, or back across
 * the hyperjump link if raiding a superior enemy system).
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
    } = params;

    let criticalHp = CONQUEST_RETREAT_CRITICAL_HP_RATIO;
    let powerRatio = CONQUEST_RETREAT_POWER_RATIO;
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
        criticalHp = 0.30;
        powerRatio = 1.75;
    } else if (personality === 'opportunist') {
        criticalHp = 0.42;
        powerRatio = 1.40;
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
 * Pure utility score for selecting the optimal hostile target:
 * balances proximity, target-switch hysteresis, anti-dogpile attacker
 * saturation, squad focus-fire, threat/DPS + hull-tier matchup weighting,
 * finisher bonus on damaged hulls, and bot personality priorities.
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
    isRogueTraitor?: boolean;
    isThreateningAlly?: boolean;
    personality?: ConquestBotPersonality;
}): number {
    const proximityScore = 1_200 / (Math.max(0, params.distance) + 180);
    const focusFireBonus = params.isSquadTarget ? 3.5 : 0;
    const retaliationBonus = params.isLastAttacker ? 1.25 : 0;
    const hysteresisBonus = params.isCurrentTarget ? 1.8 : 0;
    const rogueBonus = params.isRogueTraitor ? 2.2 : 0;
    const clampedHp = Math.max(0, Math.min(1, params.targetHealthRatio));
    const finisherBonus = (1 - clampedHp) * 2.2;

    // Anti-dogpile: penalize piling onto an enemy already engaged by multiple allies.
    const saturationCount = Math.max(0, Math.min(4, params.alreadyTargetedByCount ?? 0));
    const saturationPenalty = saturationCount * -1.35;

    // Threat/DPS + hull-tier matchup weighting:
    // Heavy cruisers/destroyers prioritize peer warships over harmless Shuttles;
    // light fighters prefer winnable matchups instead of solo-diving dreadnoughts.
    const tierDiff = params.targetTier - params.selfTier;
    let matchupBonus = 0;
    if (params.selfTier >= 4) {
        if (params.targetTier === 0) {
            matchupBonus = -2.2;
        } else if (params.targetTier >= 3) {
            matchupBonus = 1.6 + Math.min(0.8, (params.targetTier - 3) * 0.25);
        } else {
            matchupBonus = 0.2;
        }
    } else {
        matchupBonus = tierDiff <= 1 ? 0.85 : (tierDiff >= 3 ? -1.5 : 0);
    }

    const threatBonus = params.targetPower !== undefined && params.targetPower > 0
        ? Math.min(2.2, params.targetPower * 0.14)
        : 0;

    // Personality-specific target preference
    let personalityBonus = 0;
    if (params.personality === 'guardian' && params.isThreateningAlly) {
        personalityBonus += 1.5;
    } else if (params.isThreateningAlly) {
        personalityBonus += 0.35;
    }
    if (params.personality === 'raider' && params.targetTier <= 2) {
        personalityBonus += 1.0;
    } else if (params.personality === 'opportunist' && params.targetTier >= 3 && clampedHp < 0.35) {
        personalityBonus += 2.5;
    } else if (params.personality === 'curious' && saturationCount === 0) {
        personalityBonus += 0.6;
    }

    return proximityScore
        + focusFireBonus
        + retaliationBonus
        + hysteresisBonus
        + rogueBonus
        + finisherBonus
        + saturationPenalty
        + matchupBonus
        + threatBonus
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

/** Strictly Endless FFA Arena (`gameMode === 'ffa'`). */
export function isFfaMode(
    stateOrMode: Pick<PlayerState, 'gameMode'> | string | undefined,
): boolean {
    return extractGameMode(stateOrMode) === 'ffa';
}

/**
 * Shared 3-system arena realm (`conquest` or `ffa`):
 * corridor links, physical cargo/harvesting/auto-sell, hidden Trade Center,
 * Escape Pod hull insurance, persistent 3-room simulation, curated shipyards
 * & outfitters, Frontier asteroid scaling, and salvage piñatas.
 */
export function isArenaMode(
    stateOrMode: Pick<PlayerState, 'gameMode'> | string | undefined,
): boolean {
    const mode = extractGameMode(stateOrMode);
    return mode === 'conquest' || mode === 'ffa';
}

export function isConquestPocketSystem(systemId: string | undefined): boolean {
    return Boolean(systemId && CONQUEST_POCKET_SYSTEMS.has(systemId));
}

export function conquestLinksFor(systemId: string): readonly string[] {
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
 * - FFA Arena (`'ffa'`): spawn at Sol / Earth (`nova:130` / `nova:128`) with
 *   no team faction lock.
 * Charts all 3 corridor sectors and clears negative Federation/Auroran records.
 */
export function ensureConquestPocketState(
    state: PlayerState,
    forceFactionSpawn = false,
): void {
    if (!isArenaMode(state)) {
        return;
    }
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

    if (forceFactionSpawn || !isConquestPocketSystem(state.currentSystem)) {
        state.currentSystem = homeSystem;
        state.lastLandedSystem = homeSystem;
        state.lastLandedPlanet = homePlanet;
        state.lastLandedPosition = [0, 0];
    }
    for (const sysId of CONQUEST_CORRIDOR_SYSTEMS) {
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
 * Returns the 3-system corridor view of SystemData records when in an Arena
 * realm (`conquest` or `ffa`): `Sol (nova:130) <-> Frontier (nova:129) <-> Aurora (nova:315)`.
 * When `sectorOwners` is provided in Conquest mode, updates each system's
 * political `government` to reflect live sector control on the starmap.
 * Gracefully falls back to a 2-system `Sol <-> Aurora` link if a minimal test
 * fixture omits the Frontier system.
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
