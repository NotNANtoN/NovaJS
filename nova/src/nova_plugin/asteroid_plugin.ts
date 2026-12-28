import type { ShipData } from 'novadatainterface/ShipData';
import * as t from 'io-ts';
import { Entities, UUID, GetEntity, Emit } from 'nova_ecs/arg_types';
import { SoundEvent } from './sound_event';
import { CollisionSystem, HitboxHullComponent, Hull } from './collisions_plugin';
import { PlayerDeathComponent } from './damage_events';
import {
    AsteroidComponent,
    AsteroidDataComponent,
    AsteroidType,
    computeAsteroidMaxArmor,
    computeFragmentKinematics,
    computeOreKinematics,
    LastAsteroidImpactComponent,
    rollArenaAsteroidCargo,
} from './asteroid_physics';
export { AsteroidComponent, AsteroidDataComponent, AsteroidType };
import { DestructionStartedComponent } from './destruction_state';
import { ShipComponent, ShipDataComponent } from './ship_plugin';
import { BoardingNoticeComponent } from './boarding_notice';
import { OutfitsStateComponent } from './outfit_plugin';
import { ShieldComponent } from './health_plugin';
import { Component } from 'nova_ecs/component';
import { Angle } from 'nova_ecs/datatypes/angle';
import { BOUNDARY, Position } from 'nova_ecs/datatypes/position';
import { Vector } from 'nova_ecs/datatypes/vector';
import { Entity } from 'nova_ecs/entity';
import { Optional } from 'nova_ecs/optional';
import { Plugin } from 'nova_ecs/plugin';
import { DeltaResource } from 'nova_ecs/plugins/delta_plugin';
import {
    MovementPhysicsComponent,
    MovementStateComponent,
    MovementSystem,
    MovementType,
    RemoteMovementPresentationSystem,
} from 'nova_ecs/plugins/movement_plugin';
import { MultiplayerData, MultiplayerPhase } from 'nova_ecs/plugins/multiplayer_plugin';
import { TimeResource } from 'nova_ecs/plugins/time_plugin';
import { Provide } from 'nova_ecs/provide';
import { ProvideAsync } from 'nova_ecs/provide_async';
import { Query } from 'nova_ecs/query';
import { System } from 'nova_ecs/system';
import { Resource } from 'nova_ecs/resource';
import { v4 as uuid } from 'uuid';
import { AnimationComponent } from './animation_plugin';
import { CollisionVulnerabilityComponent } from './collision_interaction';
import {
    EntityBudget,
    EntityBudgetResource,
    EntityBudgetTag,
    reserveEntity,
} from './entity_budget';
import { GameDataResource } from './game_data_resource';
import { ArmorComponent } from './health_plugin';
import { PlatformResource } from './platform_plugin';
import {
    allocateCargo,
    cargoTons,
    getFreeSpace,
    PlayerStateComponent,
} from './player_state';
import { Stat } from './stat';
import { ExternalImpulsePlugin } from './external_impulse';
import { CombatAuthorityComponent, noteServerHolds } from './combat_resources';
import {
    computeConquestTractorStats,
    CONQUEST_ORE_SCATTER_DELAY_MS,
    isArenaMode,
} from './conquest_config';
import {
    ConquestCargoRarity,
    ConquestCargoRarityCodec,
    conquestCargoRarity,
} from './conquest_cargo';
import { isArenaRealmMode, isFfaMegaRealmMode, RealmModeResource } from './realm';
import { ServerReconciliationResource } from './server_reconciliation';
import { SystemIdResource } from './system_id_resource';
import { VELLOS_MATTER_SIEVE_ID } from './vellos_disciplines';

/** Drift speed of a freshly spawned asteroid, in engine units per second. */
const ASTEROID_DRIFT_SPEED = 90;
/** Radius of the belt around the system centre. */
const ASTEROID_BELT_RADIUS = 4_000;
/**
 * Asteroids spawned per point of a system's density field. Modern fields double
 * classic density to fill wide resolutions nicely while respecting system scale.
 */
const ASTEROIDS_PER_DENSITY = 3.2;
/** Per-system asteroid limit for modern viewports. */
export const MAX_ASTEROIDS_PER_SYSTEM = 48;
/** Radians per second an asteroid tumbles. */
const ASTEROID_MAX_SPIN = 0.6;
/** Ore floats slower than the rock it came from. */
const ORE_DRIFT_SPEED = 18;
/** Minimum hull-contact pickup radius for tiny craft. */
export const MIN_ORE_PICKUP_RADIUS = 14;
/** Maximum hull-contact pickup radius for capital carriers. */
export const MAX_ORE_PICKUP_RADIUS = 80;
/** Default shuttle-scale pickup radius when hull & shipData are unavailable. */
export const DEFAULT_ORE_PICKUP_RADIUS = 22;
/** Magnetic scoop tractor attraction radius (Story mode). */
const ORE_MAGNET_RADIUS = 180;
/** Magnetic tractor acceleration rate (Story mode). */
const ORE_MAGNET_ACCEL = 160;
/** Minimum interval between repeated "Cargo hold full" notices per collector. */
const FULL_HOLD_NOTICE_COOLDOWN_MS = 2_500;
/** Ore is spread over at most this many chunks. */
const MAX_ORE_CHUNKS = 4;
/** Soft cap on simultaneous floating OreComponent entities per star system. */
export const MAX_ACTIVE_ORE_ENTITIES = 56;
/** Distance around any living human player within which floating ore is protected from soft-cap eviction. */
export const ORE_PLAYER_PROTECTION_RADIUS = 1_650;
/** Extreme hard ceiling on floating ore entities to keep memory bounded even if all loot clusters near players. */
export const MAX_HARD_ORE_ENTITIES = 96;

const ORE_RARITY_EVICTION_RANK: Readonly<Record<ConquestCargoRarity, number>> = {
    common: 0,
    industrial: 1,
    rare: 2,
    jackpot: 3,
};

interface OrePickupRuntimeState {
    readonly lastFullHoldNoticeByOwner: Map<string, number>;
}

const OrePickupRuntimeResource = new Resource<OrePickupRuntimeState>('OrePickupRuntime');

/**
 * Computes a ship's hull-contact ore pickup radius from its collision hull
 * bounding box or ShipData fallback, clamped to `[14, 80]` engine units so a
 * Shuttle scoops right at its ~18–22u hull edge while a Carrier scoops at its
 * ~65–80u hull edge.
 */
export function computeHullPickupRadius(
    hull?: Hull,
    shipData?: Pick<ShipData, 'physics' | 'length'>,
): number {
    if (hull) {
        const bbox = hull.bbox;
        const halfW = (bbox.maxX - bbox.minX) * 0.5;
        const halfH = (bbox.maxY - bbox.minY) * 0.5;
        if (
            Number.isFinite(halfW)
            && Number.isFinite(halfH)
            && halfW >= 0
            && halfH >= 0
            && (halfW > 0 || halfH > 0)
        ) {
            const hullRadius = (halfW + halfH) * 0.5;
            return Math.max(
                MIN_ORE_PICKUP_RADIUS,
                Math.min(MAX_ORE_PICKUP_RADIUS, Math.round(hullRadius + 6)),
            );
        }
    }
    if (shipData) {
        const mass = shipData.physics?.mass;
        if (typeof mass === 'number' && Number.isFinite(mass) && mass > 0) {
            const estimated = 12 + Math.sqrt(mass) * 2.3;
            return Math.max(
                MIN_ORE_PICKUP_RADIUS,
                Math.min(MAX_ORE_PICKUP_RADIUS, Math.round(estimated)),
            );
        }
    }
    return DEFAULT_ORE_PICKUP_RADIUS;
}

export function computeShipPickupRadius(entity: Entity): number {
    const hull = entity.components.get(HitboxHullComponent);
    const shipData = entity.components.get(ShipDataComponent);
    return computeHullPickupRadius(hull, shipData);
}

interface EvictableOreEntry {
    uuid: string;
    spawnedAt: number;
    rarityRank: number;
    minDistSq: number;
}

const ORE_WORLD_PERIOD = BOUNDARY * 2;

export function enforceOreEntityCap(
    entities: Map<string, Entity>,
    incomingCount = 1,
    maxActive = MAX_ACTIVE_ORE_ENTITIES,
    budget?: EntityBudget,
    hardMaxActive = Math.max(maxActive, MAX_HARD_ORE_ENTITIES),
): void {
    const playerPositions: Array<{ x: number; y: number }> = [];
    const oreEntities: Array<{ uuid: string; ore: OreType; pos?: { x: number; y: number } }> = [];

    for (const [id, ent] of entities) {
        const ore = ent.components.get(OreComponent);
        if (ore) {
            const mov = ent.components.get(MovementStateComponent);
            oreEntities.push({ uuid: id, ore, pos: mov?.position });
            continue;
        }
        if (!ent.components.has(PlayerStateComponent)) {
            continue;
        }
        const mp = ent.components.get(MultiplayerData);
        if (mp && mp.owner === 'server') {
            continue;
        }
        if (
            ent.components.has(DestructionStartedComponent)
            || ent.components.has(PlayerDeathComponent)
            || (ent.components.get(ArmorComponent)?.current ?? 1) <= 0
        ) {
            continue;
        }
        const mov = ent.components.get(MovementStateComponent);
        if (mov) {
            playerPositions.push({ x: mov.position.x, y: mov.position.y });
        }
    }

    let effectiveMaxActive = maxActive;
    let effectiveHardMaxActive = hardMaxActive;
    if (budget) {
        const budgetLimit = budget.limit('asteroid');
        if (Number.isFinite(budgetLimit)) {
            let budgetedOreCount = 0;
            for (let i = 0; i < oreEntities.length; i++) {
                const ent = entities.get(oreEntities[i]!.uuid);
                if (ent?.components.get(EntityBudgetTag)?.kind === 'asteroid') {
                    budgetedOreCount++;
                }
            }
            const nonOreBudgetUsed = Math.max(0, budget.active('asteroid') - budgetedOreCount);
            const oreBudgetHeadroom = Math.max(0, budgetLimit - nonOreBudgetUsed);
            effectiveMaxActive = Math.min(effectiveMaxActive, oreBudgetHeadroom);
            effectiveHardMaxActive = Math.min(effectiveHardMaxActive, oreBudgetHeadroom);
        }
    }

    const softExcess = oreEntities.length + incomingCount - effectiveMaxActive;
    if (softExcess <= 0) {
        return;
    }

    const protectionRadiusSq = ORE_PLAYER_PROTECTION_RADIUS * ORE_PLAYER_PROTECTION_RADIUS;
    const offscreenOres: EvictableOreEntry[] = [];
    const nearOres: EvictableOreEntry[] = [];

    for (let i = 0; i < oreEntities.length; i++) {
        const item = oreEntities[i]!;
        let minDistSq = Infinity;
        if (item.pos && playerPositions.length > 0) {
            for (let p = 0; p < playerPositions.length; p++) {
                const pp = playerPositions[p]!;
                let dx = item.pos.x - pp.x;
                let dy = item.pos.y - pp.y;
                if (dx >= BOUNDARY) dx -= ORE_WORLD_PERIOD;
                else if (dx < -BOUNDARY) dx += ORE_WORLD_PERIOD;
                if (dy >= BOUNDARY) dy -= ORE_WORLD_PERIOD;
                else if (dy < -BOUNDARY) dy += ORE_WORLD_PERIOD;
                const dSq = dx * dx + dy * dy;
                if (dSq < minDistSq) {
                    minDistSq = dSq;
                }
            }
        }
        const rarity = item.ore.rarity ?? conquestCargoRarity(item.ore.commodity);
        const entry: EvictableOreEntry = {
            uuid: item.uuid,
            spawnedAt: item.ore.spawnedAt ?? 0,
            rarityRank: ORE_RARITY_EVICTION_RANK[rarity] ?? 0,
            minDistSq,
        };
        if (minDistSq > protectionRadiusSq) {
            offscreenOres.push(entry);
        } else {
            nearOres.push(entry);
        }
    }

    const evictOre = (oreUuid: string) => {
        const ent = entities.get(oreUuid);
        if (budget && ent) {
            const tag = ent.components.get(EntityBudgetTag);
            if (tag) {
                budget.release(tag.kind);
                ent.components.delete(EntityBudgetTag);
            }
        }
        entities.delete(oreUuid);
    };

    // Evict off-screen / far-from-players chunks first:
    // 1. Lowest rarity first (common -> industrial -> rare -> jackpot)
    // 2. Oldest spawnedAt first
    // 3. Farthest from any player first
    offscreenOres.sort((a, b) =>
        (a.rarityRank - b.rarityRank)
        || (a.spawnedAt - b.spawnedAt)
        || (b.minDistSq - a.minDistSq),
    );
    const evictedOffscreen = Math.min(softExcess, offscreenOres.length);
    for (let i = 0; i < evictedOffscreen; i++) {
        evictOre(offscreenOres[i]!.uuid);
    }

    // Never evict near-player loot unless the extreme hard emergency ceiling
    // (or classic entity budget ceiling) is exceeded.
    const remainingAfterSoft = oreEntities.length - evictedOffscreen;
    const hardExcess = remainingAfterSoft + incomingCount - effectiveHardMaxActive;
    if (hardExcess > 0 && nearOres.length > 0) {
        nearOres.sort((a, b) =>
            (b.minDistSq - a.minDistSq)
            || (a.rarityRank - b.rarityRank)
            || (a.spawnedAt - b.spawnedAt),
        );
        const evictedNear = Math.min(hardExcess, nearOres.length);
        for (let i = 0; i < evictedNear; i++) {
            evictOre(nearOres[i]!.uuid);
        }
    }
}

export const OreType = t.intersection([
    t.type({
        /** The asteroid this came from, used to look up the ore artwork. */
        asteroidId: t.string,
        commodity: t.string,
        tons: t.number,
        spin: t.number,
    }),
    t.partial({
        /** Server timestamp when spawned; lets chunks scatter before pickup. */
        spawnedAt: t.number,
        /** Visual & economic rarity tier for floating cargo pickups. */
        rarity: ConquestCargoRarityCodec,
        /** Planet ID preserved across jettison/re-scoop so origin rules cannot be laundered. */
        originPlanetId: t.string,
        /** Star system ID preserved across jettison/re-scoop. */
        originSystemId: t.string,
    }),
]);
export type OreType = t.TypeOf<typeof OreType>;
export const OreComponent = new Component<OreType>('Ore');

function randomDrift(speed: number): Vector {
    const direction = Math.random() * 2 * Math.PI;
    const magnitude = speed * (0.25 + 0.75 * Math.random());
    return new Vector(
        Math.cos(direction) * magnitude, Math.sin(direction) * magnitude);
}

function randomSpin(max: number): number {
    return (Math.random() * 2 - 1) * max;
}

/**
 * How many rocks a system keeps around the player. A system with any density
 * at all keeps at least one, so a sparse field is still a field.
 */
export function asteroidCountForDensity(density: number): number {
    if (!Number.isFinite(density) || density <= 0) {
        return 0;
    }
    // Retail densities (1..10) scale linearly at ASTEROIDS_PER_DENSITY (up to 32).
    // Conquest pocket densities (> 10, e.g. Sol=15, Frontier=20) scale smoothly
    // above 32 into the per-system headroom up to MAX_ASTEROIDS_PER_SYSTEM (48).
    const count = density <= 10
        ? Math.round(density * ASTEROIDS_PER_DENSITY)
        : Math.round(10 * ASTEROIDS_PER_DENSITY + (density - 10) * 1.6);
    return Math.min(MAX_ASTEROIDS_PER_SYSTEM, Math.max(1, count));
}

/**
 * Splits an asteroid's yield into a few floating chunks, the way retail
 * scatters ore around a destroyed rock.
 */
export function oreChunkTons(quantity: number): number[] {
    const total = Math.max(0, Math.floor(quantity));
    if (total === 0) {
        return [];
    }
    const chunks = Math.min(MAX_ORE_CHUNKS, total);
    const base = Math.floor(total / chunks);
    const remainder = total % chunks;
    return Array.from({ length: chunks }, (_value, index) =>
        base + (index < remainder ? 1 : 0));
}

export interface MakeAsteroidOptions {
    commodity?: string;
    rarity?: ConquestCargoRarity;
    isFragment?: boolean;
}

export function makeAsteroid(
    asteroidId: string,
    position: Position,
    velocity = randomDrift(ASTEROID_DRIFT_SPEED),
    isComet = false,
    isSwarm = false,
    options?: MakeAsteroidOptions,
): Entity {
    const asteroid = new Entity(isComet ? `comet ${asteroidId}` : `asteroid ${asteroidId}`);
    asteroid.components.set(AsteroidComponent, {
        id: asteroidId,
        spin: randomSpin(isComet ? ASTEROID_MAX_SPIN * 1.8 : ASTEROID_MAX_SPIN),
        ...(isComet ? { isComet: true } : {}),
        ...(isSwarm ? { isSwarm: true } : {}),
        ...(options?.commodity !== undefined ? { commodity: options.commodity } : {}),
        ...(options?.rarity !== undefined ? { rarity: options.rarity } : {}),
        ...(options?.isFragment ? { isFragment: true } : {}),
    });
    asteroid.components.set(MovementStateComponent, {
        accelerating: 0,
        position,
        rotation: new Angle(Math.random() * 2 * Math.PI),
        turnBack: false,
        turning: 0,
        velocity,
    });
    return asteroid;
}

export function makeOre(
    asteroidId: string,
    commodity: string,
    tons: number,
    position: Position,
    velocity = randomDrift(ORE_DRIFT_SPEED),
    spawnedAt?: number,
    rarity?: ConquestCargoRarity,
    originPlanetId?: string,
    originSystemId?: string,
): Entity {
    const resolvedRarity = rarity ?? conquestCargoRarity(commodity);
    const ore = new Entity(`ore ${commodity}`);
    ore.components.set(OreComponent, {
        asteroidId,
        commodity,
        tons,
        spin: randomSpin(ASTEROID_MAX_SPIN * 2),
        rarity: resolvedRarity,
        ...(spawnedAt !== undefined ? { spawnedAt } : {}),
        ...(originPlanetId !== undefined ? { originPlanetId } : {}),
        ...(originSystemId !== undefined ? { originSystemId } : {}),
    });
    ore.components.set(MovementStateComponent, {
        accelerating: 0,
        position,
        rotation: new Angle(Math.random() * 2 * Math.PI),
        turnBack: false,
        turning: 0,
        velocity,
    });
    return ore;
}

const AsteroidDataProvider = ProvideAsync({
    name: 'AsteroidDataProvider',
    provided: AsteroidDataComponent,
    update: [AsteroidComponent],
    args: [AsteroidComponent, GameDataResource] as const,
    factory: async (asteroid, gameData) => {
        const asteroids = gameData.data.Asteroid;
        if (!asteroids) {
            throw new Error('Game data does not provide asteroids');
        }
        return asteroids.get(asteroid.id);
    },
});

const AsteroidAnimationProvider = Provide({
    name: 'AsteroidAnimationProvider',
    provided: AnimationComponent,
    update: [AsteroidDataComponent],
    args: [AsteroidDataComponent] as const,
    factory: data => data.animation,
});

const AsteroidVulnerabilityProvider = Provide({
    name: 'AsteroidVulnerabilityProvider',
    provided: CollisionVulnerabilityComponent,
    args: [AsteroidComponent] as const,
    factory: () => ({ vulnerableTo: new Set(['normal']) }),
});

const AsteroidArenaPlayersQuery = new Query([
    PlayerStateComponent,
] as const, 'AsteroidArenaPlayers');

const AsteroidArmorProvider = Provide({
    name: 'AsteroidArmorProvider',
    provided: ArmorComponent,
    after: [AsteroidDataProvider],
    update: [AsteroidDataComponent, AsteroidComponent],
    args: [
        AsteroidComponent,
        AsteroidDataComponent,
        Optional(ArmorComponent),
        Optional(RealmModeResource),
        Optional(PlatformResource),
        AsteroidArenaPlayersQuery,
    ] as const,
    factory: (asteroid, data, armor, realmMode, platform, arenaPlayers) => {
        if (platform === 'browser' && armor && armor.max > 0) {
            return armor;
        }
        const inArena = isArenaRealmMode(realmMode)
            || asteroid.rarity !== undefined
            || Boolean(asteroid.isComet)
            || Boolean(asteroid.isSwarm)
            || arenaPlayers.some(([pState]) => isArenaMode(pState));
        const effectiveRealmMode = realmMode ?? (inArena ? 'conquest' : undefined);
        const maxArmor = computeAsteroidMaxArmor(data, asteroid, effectiveRealmMode);
        if (armor) {
            const nextCurrent = Math.max(0, Math.min(maxArmor, armor.current));
            if (armor.max !== maxArmor || armor.current !== nextCurrent) {
                armor.max = maxArmor;
                armor.current = nextCurrent;
                armor.lastSent = 0;
            }
            return armor;
        }
        return new Stat({
            current: maxArmor,
            max: maxArmor,
            min: 0,
            // Rock does not heal.
            recharge: 0,
        });
    },
});

const AsteroidMovementPhysicsProvider = Provide({
    name: 'AsteroidMovementPhysicsProvider',
    provided: MovementPhysicsComponent,
    args: [AsteroidComponent] as const,
    factory: (asteroid) => ({
        acceleration: 0,
        maxVelocity: asteroid.isComet ? 240 : asteroid.isSwarm ? 200 : ASTEROID_DRIFT_SPEED,
        movementType: MovementType.INERTIAL,
        turnRate: Math.abs(asteroid.spin),
    }),
});

const OreDataProvider = ProvideAsync({
    name: 'OreDataProvider',
    provided: AsteroidDataComponent,
    update: [OreComponent],
    args: [OreComponent, GameDataResource] as const,
    factory: async (ore, gameData) => {
        const asteroids = gameData.data.Asteroid;
        if (!asteroids) {
            throw new Error('Game data does not provide asteroids');
        }
        return asteroids.get(ore.asteroidId);
    },
});

const OreAnimationProvider = Provide({
    name: 'OreAnimationProvider',
    provided: AnimationComponent,
    update: [AsteroidDataComponent, OreComponent],
    args: [AsteroidDataComponent, OreComponent] as const,
    factory: data => data.yieldAnimation,
});

const OreMovementPhysicsProvider = Provide({
    name: 'OreMovementPhysicsProvider',
    provided: MovementPhysicsComponent,
    args: [OreComponent] as const,
    factory: (ore) => ({
        acceleration: 0,
        maxVelocity: 220,
        movementType: MovementType.INERTIAL,
        turnRate: Math.abs(ore.spin),
    }),
});

function tumble(
    spinning: { spin: number },
    movement: { rotation: Angle },
    time: { delta_s: number },
    multiplayer: { owner: string },
    platform: string,
) {
    if (platform === 'node' && multiplayer.owner !== 'server') {
        return;
    }
    movement.rotation = movement.rotation.add(spinning.spin * time.delta_s);
}

export const AsteroidTumbleSystem = new System({
    name: 'AsteroidTumbleSystem',
    after: [RemoteMovementPresentationSystem, MovementSystem],
    args: [AsteroidComponent, MovementStateComponent, TimeResource,
        MultiplayerData, PlatformResource] as const,
    step: tumble,
});

export const OreTumbleSystem = new System({
    name: 'OreTumbleSystem',
    after: [RemoteMovementPresentationSystem, MovementSystem],
    args: [OreComponent, MovementStateComponent, TimeResource,
        MultiplayerData, PlatformResource] as const,
    step: tumble,
});

export const CargoScoopOutfitComponent =
    new Component<{ enabled: boolean }>('CargoScoopOutfitComponent');

export const CargoScoopOutfitProvider = ProvideAsync({
    name: 'CargoScoopOutfitProvider',
    provided: CargoScoopOutfitComponent,
    update: [OutfitsStateComponent],
    args: [OutfitsStateComponent, GameDataResource] as const,
    async factory(outfits, gameData) {
        for (const [id, state] of outfits) {
            if (state.count <= 0) {
                continue;
            }
            try {
                const outfit = await gameData.data.Outfit.get(id);
                if (outfit.cargoScoop) {
                    return { enabled: true };
                }
            } catch {
                continue;
            }
        }
        return { enabled: false };
    },
});

const OreCollectorsQuery = new Query([
    MovementStateComponent,
    PlayerStateComponent,
    Optional(CargoScoopOutfitComponent),
    GetEntity,
    Optional(ShieldComponent),
    MultiplayerData,
    Optional(DestructionStartedComponent),
    Optional(PlayerDeathComponent),
    Optional(ArmorComponent),
] as const, 'OreCollectors');

const AsteroidDestroyedSystem = new System({
    name: 'AsteroidDestroyedSystem',
    after: [CollisionSystem],
    before: [MultiplayerPhase],
    args: [AsteroidComponent, AsteroidDataComponent, ArmorComponent,
        MovementStateComponent, UUID, Entities, MultiplayerData,
        PlatformResource, EntityBudgetResource, TimeResource,
        OreCollectorsQuery, Optional(SystemIdResource), Optional(RealmModeResource),
        Optional(LastAsteroidImpactComponent)] as const,
    step(asteroid, data, armor, movement, selfUuid, entities, multiplayer,
        platform, budget, time, collectors, systemId, realmMode, lastImpact) {
        if (platform !== 'node' || multiplayer.owner !== 'server') {
            return;
        }
        // Armour is inspected directly rather than through a death event,
        // because asteroids are not ships and take no part in the death
        // plugin's explosion and respawn sequence.
        if (armor.current > 0 || !entities.has(selfUuid)) {
            return;
        }

        const conquestActive = isArenaRealmMode(realmMode)
            || collectors.some(([, pState]) => isArenaMode(pState));

        let activeAsteroids = 0;
        for (const ent of entities.values()) {
            if (ent.components.has(AsteroidComponent)) {
                activeAsteroids++;
            }
        }
        const isComet = Boolean(asteroid.isComet);
        const isSwarm = Boolean(asteroid.isSwarm);
        const isMega = isFfaMegaRealmMode(realmMode);

        let commodity: string | undefined;
        let rarity: ConquestCargoRarity | undefined;
        if (conquestActive) {
            if (asteroid.commodity !== undefined) {
                commodity = asteroid.commodity;
                rarity = asteroid.rarity ?? conquestCargoRarity(asteroid.commodity);
            } else {
                const rolled = rollArenaAsteroidCargo({
                    rawYieldCommodity: data.yield.commodity,
                    systemId,
                    isMega,
                    isComet,
                    isSwarm,
                    position: movement.position,
                });
                commodity = rolled.commodity;
                rarity = rolled.rarity;
            }
        } else {
            commodity = asteroid.commodity ?? (isComet ? 'Superconducting Lattice' : data.yield.commodity);
            rarity = asteroid.rarity;
        }

        const maxFragments = isComet || isSwarm || activeAsteroids >= (isMega ? 44 : 24)
            ? 0
            : data.fragmentCount;
        const fragmentKinematics = maxFragments > 0 && data.fragments.length > 0
            ? computeFragmentKinematics({
                parentPosition: movement.position,
                parentVelocity: movement.velocity,
                count: maxFragments,
                lastImpact,
                isComet,
                applyOffset: conquestActive,
            })
            : [];
        for (let index = 0; index < fragmentKinematics.length; index++) {
            const fragmentId = data.fragments[index % data.fragments.length];
            if (!fragmentId) {
                break;
            }
            const kinematics = fragmentKinematics[index]!;
            const fragment = makeAsteroid(
                fragmentId,
                kinematics.position,
                kinematics.velocity,
                false,
                false,
                {
                    ...(conquestActive && commodity !== undefined ? { commodity, rarity } : {}),
                    isFragment: true,
                },
            );
            if (!reserveEntity(budget, fragment, 'asteroid')) {
                break;
            }
            fragment.components.set(MultiplayerData, { owner: 'server' });
            entities.set(uuid(), fragment);
        }

        const baseYield = data.yield.quantity > 0
            ? data.yield.quantity
            : (conquestActive ? 3 : 0);
        const yieldQty = isComet ? Math.max(5, Math.round(baseYield * 1.6)) : baseYield;
        if (commodity && yieldQty > 0) {
            const chunks = oreChunkTons(yieldQty);
            enforceOreEntityCap(entities, chunks.length, MAX_ACTIVE_ORE_ENTITIES, budget);
            const oreKinematics = computeOreKinematics({
                parentPosition: movement.position,
                parentVelocity: movement.velocity,
                count: chunks.length,
                lastImpact,
                isComet,
                applyOffset: conquestActive,
            });
            for (let idx = 0; idx < chunks.length; idx++) {
                const tons = chunks[idx]!;
                const kinematics = oreKinematics[idx]!;
                const ore = conquestActive
                    ? makeOre(
                        asteroid.id,
                        commodity,
                        tons,
                        kinematics.position,
                        kinematics.velocity,
                        time.time,
                        rarity,
                    )
                    : makeOre(
                        asteroid.id,
                        commodity,
                        tons,
                        kinematics.position,
                        kinematics.velocity,
                    );
                if (!reserveEntity(budget, ore, 'asteroid')) {
                    break;
                }
                ore.components.set(MultiplayerData, { owner: 'server' });
                entities.set(uuid(), ore);
            }
        }

        // The budget for this entity is released by the delete handler.
        entities.delete(selfUuid);
    },
});

const OrePickupSystem = new System({
    name: 'OrePickupSystem',
    args: [OreComponent, MovementStateComponent, UUID, Entities,
        OreCollectorsQuery, MultiplayerData, PlatformResource, Emit,
        TimeResource, Optional(ServerReconciliationResource),
        Optional(OrePickupRuntimeResource)] as const,
    step(ore, movement, selfUuid, entities, collectors, multiplayer, platform, emit,
        time, reconciliation, runtime) {
        if (platform !== 'node' || multiplayer.owner !== 'server') {
            return;
        }
        // Let newly shattered ore chunks burst outward before being scooped
        if (ore.spawnedAt !== undefined
            && time.time - ore.spawnedAt < CONQUEST_ORE_SCATTER_DELAY_MS) {
            return;
        }
        const dt = Math.min(0.05, Math.max(0.008, time.delta_s || 0.016));
        for (const [
            collectorMovement,
            playerState,
            cargoScoop,
            collectorEntity,
            shield,
            collectorMp,
            destructionStarted,
            playerDeath,
            armor,
        ] of collectors) {
            if (destructionStarted || playerDeath || (armor && armor.current <= 0)) {
                continue;
            }
            const conquest = isArenaMode(playerState);
            const hasScoopOutfit = Boolean(cargoScoop && cargoScoop.enabled);
            const collectorAuthority = collectorEntity.components.get(CombatAuthorityComponent);
            const tractorCount = (conquest && collectorAuthority && !collectorAuthority.retired)
                ? ((collectorAuthority.installedOutfits.get('conquest:mining_tractor') ?? 0)
                    + (collectorAuthority.installedOutfits.get(VELLOS_MATTER_SIEVE_ID) ?? 0))
                : ((collectorEntity.components.get(OutfitsStateComponent)?.get('conquest:mining_tractor')?.count ?? 0)
                    + (collectorEntity.components.get(OutfitsStateComponent)?.get(VELLOS_MATTER_SIEVE_ID)?.count ?? 0));
            const tractorStats = conquest
                ? computeConquestTractorStats(tractorCount, hasScoopOutfit)
                : { radius: ORE_MAGNET_RADIUS, accel: ORE_MAGNET_ACCEL };
            const pickupRadius = computeShipPickupRadius(collectorEntity);
            const magnetRadius = Math.max(pickupRadius + 20, tractorStats.radius);
            const magnetAccel = tractorStats.accel;

            const delta = collectorMovement.position.subtract(movement.position);
            const distance = delta.length;
            if (distance > magnetRadius) {
                continue;
            }

            const freeSpace = getFreeSpace(playerState);

            // Magnetic scoop tractor field pulls ore smoothly into the ship hull,
            // ramping up radial pull and damping tangential velocity so chunks snap
            // cleanly onto contact instead of orbiting around a small hull radius.
            if (distance > pickupRadius) {
                const canPull = freeSpace > 0 && (conquest || hasScoopOutfit);
                if (canPull && distance > 0) {
                    const dir = delta.normalize();
                    const span = Math.max(1, magnetRadius - pickupRadius);
                    const closeness = 1 - Math.max(0, Math.min(1, (distance - pickupRadius) / span));
                    const radialAccel = magnetAccel * (1 + closeness * 2.2);
                    const relVel = movement.velocity.subtract(collectorMovement.velocity);
                    const radialSpeed = relVel.x * dir.x + relVel.y * dir.y;
                    const tangX = relVel.x - dir.x * radialSpeed;
                    const tangY = relVel.y - dir.y * radialSpeed;
                    const tangDamp = Math.min(0.45, (0.08 + closeness * 0.28) * (dt / 0.016));
                    const nextRelX = relVel.x - tangX * tangDamp + dir.x * (radialAccel * dt);
                    const nextRelY = relVel.y - tangY * tangDamp + dir.y * (radialAccel * dt);
                    const maxRelSpeed = conquest ? 240 : 140;
                    const nextRelLen = Math.hypot(nextRelX, nextRelY);
                    const scale = nextRelLen > maxRelSpeed ? maxRelSpeed / nextRelLen : 1;
                    movement.velocity = new Vector(
                        collectorMovement.velocity.x + nextRelX * scale,
                        collectorMovement.velocity.y + nextRelY * scale,
                    );
                }
                continue;
            }

            // Retail EV Nova Story rule: collecting floating ore requires a Cargo/Mining Scoop (ModType 31).
            // Without a scoop, the chunk impacts shields/hull and bounces off.
            if (!conquest && cargoScoop && !cargoScoop.enabled) {
                if (shield && shield.current > 0) {
                    shield.current = Math.max(0, shield.current - 5);
                }
                return;
            }

            const room = Math.min(ore.tons, freeSpace);
            if (room <= 0) {
                if (conquest) {
                    const lastNotified = runtime?.lastFullHoldNoticeByOwner.get(collectorMp.owner) ?? -Infinity;
                    if (time.time - lastNotified >= FULL_HOLD_NOTICE_COOLDOWN_MS) {
                        runtime?.lastFullHoldNoticeByOwner.set(collectorMp.owner, time.time);
                        collectorEntity.components.set(BoardingNoticeComponent, {
                            text: 'Cargo hold full — land at a planet to sell',
                        });
                    }
                }
                // A full hold leaves the ore floating so it can be collected after selling.
                continue;
            }

            allocateCargo(playerState, {
                commodity: ore.commodity,
                tons: room,
                isMissionCargo: false,
                ...(ore.originPlanetId !== undefined ? { originPlanetId: ore.originPlanetId } : {}),
                ...(ore.originSystemId !== undefined ? { originSystemId: ore.originSystemId } : {}),
            });
            const authority = collectorEntity.components.get(CombatAuthorityComponent);
            noteServerHolds(collectorMp.owner, playerState.holds, reconciliation, authority);
            authority?.project(collectorEntity);

            const usedAfter = cargoTons(playerState);
            const remainingFree = getFreeSpace(playerState);
            const noticeText = conquest
                ? (remainingFree <= 0
                    ? `Scooped ${room}t ${ore.commodity} — Cargo hold full — land at a planet to sell`
                    : `Scooped ${room}t ${ore.commodity} (${usedAfter}/${playerState.cargoCapacity}t cargo)`)
                : `Scooped ${room}t ${ore.commodity}.`;
            collectorEntity.components.set(BoardingNoticeComponent, {
                text: noticeText,
            });
            SoundEvent.emit(emit, {
                id: 'nova:150',
                position: collectorMovement.position,
            });

            if (room >= ore.tons) {
                entities.delete(selfUuid);
            } else {
                ore.tons -= room;
            }
            return;
        }
    },
});

export const AsteroidPlugin: Plugin = {
    name: 'AsteroidPlugin',
    build(world) {
        world.addPlugin(ExternalImpulsePlugin);
        world.resources.set(OrePickupRuntimeResource, {
            lastFullHoldNoticeByOwner: new Map(),
        });
        const deltaMaker = world.resources.get(DeltaResource);
        if (!deltaMaker) {
            throw new Error('Expected delta maker resource to exist');
        }
        world.addComponent(AsteroidComponent);
        world.addComponent(AsteroidDataComponent);
        world.addComponent(LastAsteroidImpactComponent);
        world.addComponent(OreComponent);
        world.addComponent(CargoScoopOutfitComponent);
        world.addComponent(HitboxHullComponent);
        world.addComponent(ShipComponent);
        world.addComponent(ShipDataComponent);
        world.addComponent(ShieldComponent);
        world.addComponent(ArmorComponent);

        deltaMaker.addComponent(AsteroidComponent, {
            componentType: AsteroidType,
        });
        deltaMaker.addComponent(OreComponent, {
            componentType: OreType,
        });

        world.addSystem(AsteroidDataProvider);
        world.addSystem(AsteroidAnimationProvider);
        world.addSystem(AsteroidVulnerabilityProvider);
        world.addSystem(AsteroidArmorProvider);
        world.addSystem(AsteroidMovementPhysicsProvider);
        world.addSystem(OreDataProvider);
        world.addSystem(OreAnimationProvider);
        world.addSystem(OreMovementPhysicsProvider);
        world.addSystem(AsteroidTumbleSystem);
        world.addSystem(OreTumbleSystem);
        world.addSystem(AsteroidDestroyedSystem);
        world.addSystem(CargoScoopOutfitProvider);
        world.addSystem(OrePickupSystem);
    },
    async remove(world) {
        await world.removePlugin(ExternalImpulsePlugin);
        world.removeSystem(AsteroidDataProvider);
        world.removeSystem(AsteroidAnimationProvider);
        world.removeSystem(AsteroidVulnerabilityProvider);
        world.removeSystem(AsteroidArmorProvider);
        world.removeSystem(AsteroidMovementPhysicsProvider);
        world.removeSystem(OreDataProvider);
        world.removeSystem(OreAnimationProvider);
        world.removeSystem(OreMovementPhysicsProvider);
        world.removeSystem(AsteroidTumbleSystem);
        world.removeSystem(OreTumbleSystem);
        world.removeSystem(AsteroidDestroyedSystem);
        world.removeSystem(CargoScoopOutfitProvider);
        world.removeSystem(OrePickupSystem);
        world.resources.delete(OrePickupRuntimeResource);
    },
};

export const ASTEROID_BELT_RADIUS_UNITS = ASTEROID_BELT_RADIUS;
