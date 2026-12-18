import { AsteroidData } from 'novadatainterface/AsteroidData';
import * as t from 'io-ts';
import { Entities, UUID, GetEntity, Emit, EmitNow } from 'nova_ecs/arg_types';
import { DamagedEvent, PlayerDeathComponent } from './death_plugin';
import { DestructionStartedComponent } from './destruction_state';
import { SoundEvent } from './sound_event';
import { CollisionSystem, HitboxHullComponent, UpdateHitboxHullSystem } from './collisions_plugin';
import { ShipComponent, ShipDataComponent } from './ship_plugin';
import { BoardingNoticeComponent } from './boarding_notice';
import { OutfitsStateComponent } from './outfit_plugin';
import { ShieldComponent } from './health_plugin';
import { Component } from 'nova_ecs/component';
import { Angle } from 'nova_ecs/datatypes/angle';
import { Position } from 'nova_ecs/datatypes/position';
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
import { SingletonComponent } from 'nova_ecs/world';
import { v4 as uuid } from 'uuid';
import { AnimationComponent } from './animation_plugin';
import { CollisionVulnerabilityComponent } from './collision_interaction';
import { EntityBudgetResource, reserveEntity } from './entity_budget';
import { GameDataResource } from './game_data_resource';
import { ArmorComponent } from './health_plugin';
import { PlatformResource } from './platform_plugin';
import {
    allocateCargo,
    getFreeSpace,
    PlayerStateComponent,
} from './player_state';
import { Stat } from './stat';
import { authorExternalImpulse, ExternalImpulsePlugin } from './external_impulse';
import { CombatAuthorityComponent } from './combat_resources';
import {
    CONQUEST_BASE_MAGNET_RADIUS,
    CONQUEST_FRONTIER_SYSTEM,
    CONQUEST_MAGNET_ACCEL,
    CONQUEST_ORE_SCATTER_DELAY_MS,
    CONQUEST_UPGRADED_MAGNET_RADIUS,
    conquestOreCreditValue,
    isConquestMode,
} from './conquest_config';
import { advanceConquestContracts } from './conquest_contracts';
import {
    ConquestMatchControllerResource,
    resolveConquestMatchController,
} from './conquest_match';
import { SystemIdResource } from './system_id_resource';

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
/** How close a ship must be to scoop ore, in engine units. */
const ORE_PICKUP_RADIUS = 60;
/** Magnetic scoop tractor attraction radius. */
const ORE_MAGNET_RADIUS = 180;
/** Magnetic tractor acceleration rate. */
const ORE_MAGNET_ACCEL = 160;
/** Ore is spread over at most this many chunks. */
const MAX_ORE_CHUNKS = 4;
/** Maximum lifetime of floating ore/salvage chunks before they dissipate. */
export const ORE_LIFESPAN_MS = 25_000;
/** Hard cap on simultaneous floating OreComponent entities per star system. */
export const MAX_ACTIVE_ORE_ENTITIES = 24;

export function enforceOreEntityCap(
    entities: Map<string, Entity>,
    incomingCount = 1,
    maxActive = MAX_ACTIVE_ORE_ENTITIES,
): void {
    const activeOres: Array<{ uuid: string; spawnedAt: number }> = [];
    for (const [id, ent] of entities) {
        const ore = ent.components.get(OreComponent);
        if (ore) {
            activeOres.push({ uuid: id, spawnedAt: ore.spawnedAt ?? 0 });
        }
    }
    const excess = activeOres.length + incomingCount - maxActive;
    if (excess <= 0) {
        return;
    }
    activeOres.sort((a, b) => a.spawnedAt - b.spawnedAt);
    for (let i = 0; i < excess && i < activeOres.length; i++) {
        entities.delete(activeOres[i].uuid);
    }
}

export const AsteroidType = t.type({
    id: t.string,
    /** Signed tumble rate in radians per second. */
    spin: t.number,
});
export type AsteroidType = t.TypeOf<typeof AsteroidType>;
export const AsteroidComponent = new Component<AsteroidType>('Asteroid');

export const AsteroidDataComponent =
    new Component<AsteroidData>('AsteroidData');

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

export function makeAsteroid(
    asteroidId: string, position: Position,
    velocity = randomDrift(ASTEROID_DRIFT_SPEED),
): Entity {
    const asteroid = new Entity(`asteroid ${asteroidId}`);
    asteroid.components.set(AsteroidComponent, {
        id: asteroidId,
        spin: randomSpin(ASTEROID_MAX_SPIN),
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
): Entity {
    const ore = new Entity(`ore ${commodity}`);
    ore.components.set(OreComponent, {
        asteroidId,
        commodity,
        tons,
        spin: randomSpin(ASTEROID_MAX_SPIN * 2),
        ...(spawnedAt !== undefined ? { spawnedAt } : {}),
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

const AsteroidArmorProvider = Provide({
    name: 'AsteroidArmorProvider',
    provided: ArmorComponent,
    update: [AsteroidDataComponent],
    args: [AsteroidDataComponent, Optional(ArmorComponent)] as const,
    factory: (data, armor) => new Stat({
        current: armor?.current ?? data.strength,
        max: data.strength,
        min: 0,
        // Rock does not heal.
        recharge: 0,
    }),
});

const AsteroidMovementPhysicsProvider = Provide({
    name: 'AsteroidMovementPhysicsProvider',
    provided: MovementPhysicsComponent,
    args: [AsteroidComponent] as const,
    factory: (asteroid) => ({
        acceleration: 0,
        maxVelocity: ASTEROID_DRIFT_SPEED,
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
] as const, 'OreCollectors');

const AsteroidDestroyedSystem = new System({
    name: 'AsteroidDestroyedSystem',
    after: [CollisionSystem],
    before: [MultiplayerPhase],
    args: [AsteroidComponent, AsteroidDataComponent, ArmorComponent,
        MovementStateComponent, UUID, Entities, MultiplayerData,
        PlatformResource, EntityBudgetResource, TimeResource,
        OreCollectorsQuery] as const,
    step(asteroid, data, armor, movement, selfUuid, entities, multiplayer,
        platform, budget, time, collectors) {
        if (platform !== 'node' || multiplayer.owner !== 'server') {
            return;
        }
        // Armour is inspected directly rather than through a death event,
        // because asteroids are not ships and take no part in the death
        // plugin's explosion and respawn sequence.
        if (armor.current > 0 || !entities.has(selfUuid)) {
            return;
        }

        const conquestActive = collectors.some(([, pState]) => isConquestMode(pState));

        // The dying asteroid's position is an Immer draft that is revoked when
        // this step ends, so anything handed to a new entity has to be a plain
        // copy or the draft leaks into that entity and throws when the
        // multiplayer serializer next touches it. Each new entity also needs
        // its own instance, because the movement system mutates it in place.
        const origin = () => new Position(
            movement.position.x, movement.position.y);

        let activeAsteroids = 0;
        for (const ent of entities.values()) {
            if (ent.components.has(AsteroidComponent)) {
                activeAsteroids++;
            }
        }
        const maxFragments = activeAsteroids >= 24 ? 0 : data.fragmentCount;
        for (let index = 0; index < maxFragments; index++) {
            const fragmentId = data.fragments[index % data.fragments.length];
            if (!fragmentId) {
                break;
            }
            let fragment: Entity;
            if (conquestActive) {
                const angle = (index / Math.max(1, data.fragmentCount)) * Math.PI * 2
                    + (Math.random() - 0.5) * 0.5;
                const fragPos = new Position(
                    movement.position.x + Math.cos(angle) * 20,
                    movement.position.y + Math.sin(angle) * 20,
                );
                const fragVel = new Vector(
                    Math.cos(angle) * (ASTEROID_DRIFT_SPEED * 1.2),
                    Math.sin(angle) * (ASTEROID_DRIFT_SPEED * 1.2),
                );
                fragment = makeAsteroid(fragmentId, fragPos, fragVel);
            } else {
                fragment = makeAsteroid(fragmentId, origin());
            }
            if (!reserveEntity(budget, fragment, 'asteroid')) {
                break;
            }
            fragment.components.set(MultiplayerData, { owner: 'server' });
            entities.set(uuid(), fragment);
        }

        const commodity = data.yield.commodity || (conquestActive ? 'Metal' : '');
        const yieldQty = data.yield.quantity > 0
            ? data.yield.quantity
            : (conquestActive ? 3 : 0);
        if (commodity && yieldQty > 0) {
            const chunks = oreChunkTons(yieldQty);
            enforceOreEntityCap(entities, chunks.length);
            for (let idx = 0; idx < chunks.length; idx++) {
                const tons = chunks[idx];
                let ore: Entity;
                if (conquestActive) {
                    const angle = (idx / Math.max(1, chunks.length)) * Math.PI * 2
                        + (Math.random() - 0.5) * 0.6;
                    const speed = 36 + Math.random() * 28;
                    const chunkPos = new Position(
                        movement.position.x + Math.cos(angle) * 22,
                        movement.position.y + Math.sin(angle) * 22,
                    );
                    const chunkVel = new Vector(
                        Math.cos(angle) * speed,
                        Math.sin(angle) * speed,
                    );
                    ore = makeOre(
                        asteroid.id,
                        commodity,
                        tons,
                        chunkPos,
                        chunkVel,
                        time.time,
                    );
                } else {
                    ore = makeOre(asteroid.id, commodity, tons, origin());
                }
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
        TimeResource, Optional(SystemIdResource),
        Optional(ConquestMatchControllerResource)] as const,
    step(ore, movement, selfUuid, entities, collectors, multiplayer, platform, emit, time, systemId, matchControllerResource) {
        if (platform !== 'node' || multiplayer.owner !== 'server') {
            return;
        }
        if (ore.spawnedAt !== undefined && time.time - ore.spawnedAt >= ORE_LIFESPAN_MS) {
            entities.delete(selfUuid);
            return;
        }
        // Let newly shattered ore chunks burst outward before being scooped
        if (ore.spawnedAt !== undefined
            && time.time - ore.spawnedAt < CONQUEST_ORE_SCATTER_DELAY_MS) {
            return;
        }
        const inFrontier = systemId === CONQUEST_FRONTIER_SYSTEM;
        for (const [collectorMovement, playerState, cargoScoop, collectorEntity, shield] of collectors) {
            const conquest = isConquestMode(playerState);
            const hasScoopOutfit = Boolean(cargoScoop && cargoScoop.enabled);
            const magnetRadius = conquest
                ? (hasScoopOutfit ? CONQUEST_UPGRADED_MAGNET_RADIUS : CONQUEST_BASE_MAGNET_RADIUS)
                : ORE_MAGNET_RADIUS;
            const magnetAccel = conquest ? CONQUEST_MAGNET_ACCEL : ORE_MAGNET_ACCEL;

            const delta = collectorMovement.position.subtract(movement.position);
            const distance = delta.length;
            if (distance > magnetRadius) {
                continue;
            }

            // Magnetic scoop tractor field pulls ore toward the ship
            if (distance > ORE_PICKUP_RADIUS) {
                const canPull = conquest || (hasScoopOutfit && getFreeSpace(playerState) > 0);
                if (canPull) {
                    const pull = delta.normalize().scale(magnetAccel * 0.016);
                    movement.velocity = movement.velocity.add(pull);
                    const speed = movement.velocity.length;
                    const maxPullSpeed = conquest ? 180 : 120;
                    if (speed > maxPullSpeed) {
                        movement.velocity = movement.velocity.normalize().scale(maxPullSpeed);
                    }
                }
                continue;
            }

            if (conquest) {
                const creditYield = conquestOreCreditValue(
                    ore.commodity,
                    ore.tons,
                    hasScoopOutfit,
                    inFrontier,
                );
                playerState.credits = Math.max(0, (playerState.credits ?? 0) + creditYield);
                const contractCompletions = advanceConquestContracts(
                    playerState,
                    { kind: 'ore', tons: ore.tons },
                    true,
                );
                const matchController = resolveConquestMatchController(matchControllerResource);
                for (const completed of contractCompletions) {
                    matchController.addWarScore(completed.faction, completed.warScoreReward, time.time);
                }
                const authority = collectorEntity.components.get(CombatAuthorityComponent);
                if (authority && !authority.retired) {
                    authority.state.credits = playerState.credits;
                    authority.commit();
                    authority.project(collectorEntity);
                }
                const noticeText = contractCompletions.length > 0
                    ? `🏆 ${contractCompletions[0]!.title} complete! +${contractCompletions[0]!.creditReward.toLocaleString()} cr & +${contractCompletions[0]!.warScoreReward} War Score`
                    : `+${creditYield.toLocaleString()} cr collected (${ore.commodity}${inFrontier ? ' • Frontier +25%' : ''}) — Wallet: ${playerState.credits.toLocaleString()} cr`;
                collectorEntity.components.set(BoardingNoticeComponent, {
                    text: noticeText,
                });
                SoundEvent.emit(emit, {
                    id: 'nova:150',
                    position: collectorMovement.position,
                });
                entities.delete(selfUuid);
                return;
            }

            // Retail EV Nova rule: collecting floating ore requires a Cargo/Mining Scoop (ModType 31).
            // Without a scoop, the chunk impacts shields/hull and bounces off.
            if (cargoScoop && !cargoScoop.enabled) {
                if (shield && shield.current > 0) {
                    shield.current = Math.max(0, shield.current - 5);
                }
                return;
            }

            const room = Math.min(ore.tons, getFreeSpace(playerState));
            if (room <= 0) {
                // A full hold leaves the ore floating so it can be collected
                // after selling, which is how retail behaves.
                continue;
            }
            allocateCargo(playerState, {
                commodity: ore.commodity,
                tons: room,
                isMissionCargo: false,
            });

            collectorEntity.components.set(BoardingNoticeComponent, {
                text: `Scooped ${room}t ${ore.commodity}.`,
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
        const deltaMaker = world.resources.get(DeltaResource);
        if (!deltaMaker) {
            throw new Error('Expected delta maker resource to exist');
        }
        world.addComponent(AsteroidComponent);
        world.addComponent(AsteroidDataComponent);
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
    },
};

export const ASTEROID_BELT_RADIUS_UNITS = ASTEROID_BELT_RADIUS;
