import { GetWorld, UUID } from 'nova_ecs/arg_types';
import { AsyncSystem } from 'nova_ecs/async_system';
import { Position } from 'nova_ecs/datatypes/position';
import { Vector } from 'nova_ecs/datatypes/vector';
import { Optional } from 'nova_ecs/optional';
import { Plugin } from 'nova_ecs/plugin';
import { MultiplayerData } from 'nova_ecs/plugins/multiplayer_plugin';
import { TimeResource } from 'nova_ecs/plugins/time_plugin';
import { Query } from 'nova_ecs/query';
import { Resource } from 'nova_ecs/resource';
import { SingletonComponent, World } from 'nova_ecs/world';
import { v4 as uuid } from 'uuid';
import {
    AsteroidComponent,
    asteroidCountForDensity,
    AsteroidDataComponent,
    makeAsteroid,
    OreComponent,
} from './asteroid_plugin';
import {
    computeAsteroidMaxArmor,
    LastAsteroidImpactComponent,
    rollArenaAsteroidCargo,
    selectTopHalfCometTypes,
} from './asteroid_physics';
import { ArmorComponent } from './health_plugin';
import { Stat } from './stat';
import { MovementStateComponent } from 'nova_ecs/plugins/movement_plugin';
import { PlayerStateComponent } from './player_state';
import { System } from 'nova_ecs/system';
import { Entities } from 'nova_ecs/arg_types';
import { EntityBudgetResource, reserveEntity } from './entity_budget';
import { GameDataResource } from './game_data_resource';
import {
    MEGA_ASTEROID_TARGET_COUNT,
    MEGA_COMET_TARGET_COUNT,
    megaSystemCometSpawn,
    megaSystemRingAsteroidSpawn,
} from './mega_system_layout';
import { pickWeighted } from './npc_spawn_plugin';
import { isArenaRealmMode, isFfaMegaRealmMode, RealmModeResource } from './realm';
import { SystemIdResource } from './system_id_resource';
import {
    CONQUEST_ASTEROID_RESPAWN_MS,
    effectiveAsteroidDensity,
    isArenaMode,
    isConquestPocketSystem,
    isFfaMegaMode,
} from './conquest_config';

/** How often the belt is topped back up after asteroids are mined out. */
export const ASTEROID_RESPAWN_INTERVAL_MS = 20_000;

/**
 * Floating ore count above which ambient asteroid respawning gently scales back
 * so the system avoids crowding out players' persistent floating loot.
 */
export const ASTEROID_ORE_THROTTLE_THRESHOLD = 16;
/** Minimum ambient asteroid target kept even under heavy floating ore pressure. */
export const ASTEROID_ORE_THROTTLE_MIN_TARGET = 4;

/**
 * Reduces the ambient asteroid belt target smoothly when many floating ore
 * chunks already occupy the star system.
 */
export function effectiveAsteroidTargetForOreCount(
    baseTarget: number,
    oreCount: number,
): number {
    if (baseTarget <= 0) {
        return 0;
    }
    if (oreCount <= ASTEROID_ORE_THROTTLE_THRESHOLD) {
        return baseTarget;
    }
    const reduction = Math.floor((oreCount - ASTEROID_ORE_THROTTLE_THRESHOLD) * 0.5);
    const floor = Math.min(baseTarget, ASTEROID_ORE_THROTTLE_MIN_TARGET);
    return Math.max(floor, baseTarget - reduction);
}

/**
 * A field is only a field if you meet it. Retail keeps its sixteen rocks
 * around the ship rather than sprinkling them over the whole system, so they
 * drift into view constantly instead of hiding in empty space. New rocks
 * appear in a ring just outside the view and are recycled once they fall far
 * behind.
 */
export const ASTEROID_SPAWN_MIN_RADIUS = 2_100;
export const ASTEROID_SPAWN_MAX_RADIUS = 3_000;
export const ASTEROID_CULL_RADIUS = 3_600;
const ASTEROID_INBOUND_MIN_SPEED = 48;
const ASTEROID_INBOUND_MAX_SPEED = 88;

const AsteroidsQuery = new Query([AsteroidComponent] as const, 'Asteroids');
const OresQuery = new Query([OreComponent] as const, 'ActiveOres');
const AsteroidPositionsQuery = new Query([
    UUID, MovementStateComponent, AsteroidComponent,
] as const, 'AsteroidPositions');
const AsteroidFieldPlayersQuery = new Query([
    MovementStateComponent, PlayerStateComponent,
] as const, 'AsteroidFieldPlayers');

interface AsteroidSpawnType {
    id: string;
    weight: number;
    strength: number;
    mass: number;
    yieldCommodity?: string;
}

interface AsteroidSpawnState {
    initialized: boolean;
    disabled: boolean;
    awaitingConquest?: boolean;
    target: number;
    /** Asteroid ids with their relative likelihood of being picked. */
    types: AsteroidSpawnType[];
    /** Top-half strength/mass asteroid types preferred for streaking comets. */
    cometTypes: AsteroidSpawnType[];
    nextSpawnAt: number;
    spawnedInitialBelt: boolean;
}

const AsteroidSpawnStateResource =
    new Resource<AsteroidSpawnState>('AsteroidSpawnState');

/** A point in the ring well outside the viewport around a given centre. */
export function ringPosition(
    centre: { x: number, y: number },
    minRadius = ASTEROID_SPAWN_MIN_RADIUS,
    maxRadius = ASTEROID_SPAWN_MAX_RADIUS,
): Position {
    const angle = Math.random() * 2 * Math.PI;
    const radius = minRadius + Math.random() * (maxRadius - minRadius);
    return new Position(
        centre.x + Math.cos(angle) * radius,
        centre.y + Math.sin(angle) * radius);
}

/**
 * Picks an off-screen perimeter spawn position that is outside every player's
 * viewport (`>= ASTEROID_SPAWN_MIN_RADIUS` from all players) and computes a
 * velocity vector that flies inward from the outside toward the middle/belt
 * of the system so asteroids never pop into existence on-screen.
 */
export function offscreenAsteroidSpawn(
    players: ReadonlyArray<readonly [{ position: Position; velocity?: Vector }, unknown]>,
): { position: Position; velocity: Vector } {
    const primaryCentre = players[0]?.[0].position ?? new Position(0, 0);
    const minDistSq = (ASTEROID_SPAWN_MIN_RADIUS - 25) ** 2;
    let spawnPos = ringPosition(primaryCentre);
    for (let attempt = 0; attempt < 24; attempt++) {
        const anchor = attempt % 2 === 0 ? primaryCentre : new Position(0, 0);
        const candidate = ringPosition(anchor);
        // Never spawn near (0, 0) where players spawn or depart from planets
        const originDistSq = candidate.x * candidate.x + candidate.y * candidate.y;
        if (originDistSq < (ASTEROID_SPAWN_MIN_RADIUS - 200) ** 2) {
            continue;
        }
        const hiddenFromAll = players.every(([mov]) => {
            const dx = candidate.x - mov.position.x;
            const dy = candidate.y - mov.position.y;
            if (dx * dx + dy * dy < minDistSq) {
                return false;
            }
            if (mov.velocity) {
                // Also stay outside the player's 1.5-second forward path
                const futureX = mov.position.x + mov.velocity.x * 1.5;
                const futureY = mov.position.y + mov.velocity.y * 1.5;
                const fdx = candidate.x - futureX;
                const fdy = candidate.y - futureY;
                if (fdx * fdx + fdy * fdy < minDistSq) {
                    return false;
                }
            }
            return true;
        });
        if (hiddenFromAll) {
            spawnPos = candidate;
            break;
        }
    }

    // Aim inward from the outer perimeter toward a random point in the central
    // belt around the system center / player area so rocks cruise through the
    // middle and around the system from outside everyone's view.
    const targetAnchor = Math.random() < 0.7
        ? new Position(0, 0)
        : primaryCentre;
    const aimPoint = new Position(
        targetAnchor.x + (Math.random() - 0.5) * 1_300,
        targetAnchor.y + (Math.random() - 0.5) * 1_300,
    );
    const toInterior = aimPoint.subtract(spawnPos);
    const baseAngle = toInterior.lengthSquared > 1
        ? Math.atan2(toInterior.y, toInterior.x)
        : Math.atan2(-spawnPos.y, -spawnPos.x);
    const angle = baseAngle + (Math.random() - 0.5) * 0.4;
    const speed = ASTEROID_INBOUND_MIN_SPEED
        + Math.random() * (ASTEROID_INBOUND_MAX_SPEED - ASTEROID_INBOUND_MIN_SPEED);
    const velocity = new Vector(
        Math.cos(angle) * speed,
        Math.sin(angle) * speed,
    );
    return { position: spawnPos, velocity };
}

export function isBeyondCull(
    position: { x: number, y: number },
    centre: { x: number, y: number },
    cullRadius = ASTEROID_CULL_RADIUS,
): boolean {
    const dx = position.x - centre.x;
    const dy = position.y - centre.y;
    return dx * dx + dy * dy > cullRadius * cullRadius;
}

const activeWorlds = new WeakSet<World>();

export const AsteroidSpawnSystem = new AsyncSystem({
    name: 'AsteroidSpawn',
    args: [SingletonComponent, GameDataResource, SystemIdResource,
        TimeResource, AsteroidSpawnStateResource, AsteroidsQuery, OresQuery, GetWorld,
        EntityBudgetResource, AsteroidFieldPlayersQuery,
        Optional(RealmModeResource)] as const,
    exclusive: true,
    canSkipStep(_singleton, _gameData, systemId, time, state, asteroids, ores, world, _budget, players, realmMode) {
        if (!activeWorlds.has(world) || state.disabled) {
            return true;
        }
        const isMega = isFfaMegaRealmMode(realmMode)
            || players.some(([, pState]) => isFfaMegaMode(pState));
        const hasConquest = isArenaRealmMode(realmMode)
            || players.some(([, pState]) => isArenaMode(pState));
        if (!state.initialized) {
            if (state.awaitingConquest && !hasConquest) {
                return true;
            }
            return false;
        }
        const baseTarget = isMega
            ? Math.max(state.target, MEGA_ASTEROID_TARGET_COUNT)
            : (hasConquest
                ? Math.max(
                    state.target,
                    asteroidCountForDensity(effectiveAsteroidDensity(systemId, 0, true)),
                )
                : state.target);
        const effectiveTarget = effectiveAsteroidTargetForOreCount(baseTarget, ores.length);
        if (asteroids.length >= effectiveTarget) {
            return true;
        }
        return time.time < state.nextSpawnAt;
    },
    async step(_singleton, gameData, systemId, time, state, asteroids, ores, world,
        budget, players, realmMode) {
        if (!activeWorlds.has(world) || state.disabled) {
            return;
        }

        const isMega = isFfaMegaRealmMode(realmMode)
            || players.some(([, pState]) => isFfaMegaMode(pState));
        const hasConquest = isArenaRealmMode(realmMode)
            || players.some(([, pState]) => isArenaMode(pState));

        if (!state.initialized) {
            state.initialized = true;
            state.awaitingConquest = false;
            const asteroidData = gameData.data.Asteroid;
            if (!asteroidData) {
                state.disabled = true;
                return;
            }
            let density = 0;
            try {
                density = (await gameData.data.System.get(systemId))
                    .asteroidDensity;
            } catch (_error) {
                state.disabled = true;
                return;
            }
            density = effectiveAsteroidDensity(systemId, density, hasConquest);
            state.target = isMega
                ? Math.max(MEGA_ASTEROID_TARGET_COUNT, asteroidCountForDensity(density))
                : asteroidCountForDensity(density);
            if (state.target === 0) {
                if (isConquestPocketSystem(systemId) && realmMode !== 'story') {
                    // Conquest pocket room ticked before the first Conquest
                    // player arrived (or without RealmModeResource); wait for
                    // Conquest instead of permanently disabling asteroid spawning.
                    state.initialized = false;
                    state.awaitingConquest = true;
                    return;
                }
                state.disabled = true;
                return;
            }

            const ids = (await gameData.ids).Asteroid ?? [];
            const types = await Promise.all(ids.map(async id => {
                try {
                    const data = await asteroidData.get(id);
                    return {
                        id,
                        weight: data.prevalence,
                        strength: data.strength,
                        mass: data.mass,
                        yieldCommodity: data.yield.commodity,
                    };
                } catch (_error) {
                    return { id, weight: 0, strength: 0, mass: 0, yieldCommodity: undefined };
                }
            }));
            state.types = types.filter(type => type.weight > 0);
            state.cometTypes = selectTopHalfCometTypes(state.types);
            if (state.types.length === 0) {
                state.disabled = true;
                return;
            }
            state.spawnedInitialBelt = false;
            // Loading the asteroid table takes long enough that the world has
            // stepped again, which revokes the drafts this step is holding.
            // Reading `players` or `state` past this point would throw, so the
            // belt is laid on the next tick with drafts that are still live.
            return;
        }

        if (isMega) {
            if (state.target < MEGA_ASTEROID_TARGET_COUNT) {
                state.target = MEGA_ASTEROID_TARGET_COUNT;
            }
        } else if (hasConquest) {
            const conquestTarget = asteroidCountForDensity(
                effectiveAsteroidDensity(systemId, 0, true),
            );
            if (state.target < conquestTarget) {
                state.target = conquestTarget;
            }
        }
        const effectiveTarget = effectiveAsteroidTargetForOreCount(state.target, ores.length);
        if (asteroids.length >= effectiveTarget) {
            return;
        }
        if (time.time < state.nextSpawnAt) {
            return;
        }

        // Place new rocks off-screen on the outer perimeter flying inward
        // toward the middle of the system (or into the 3 concentric rings in
        // FFA Mega-System) so rocks never pop up in view.
        const isRespawn = state.spawnedInitialBelt;
        const missing = isRespawn
            ? (hasConquest ? Math.min(isMega ? 6 : 4, effectiveTarget - asteroids.length) : 1)
            : effectiveTarget - asteroids.length;
        state.spawnedInitialBelt = true;
        state.nextSpawnAt = time.time + (
            hasConquest ? CONQUEST_ASTEROID_RESPAWN_MS : ASTEROID_RESPAWN_INTERVAL_MS
        );

        let activeComets = 0;
        if (isMega) {
            for (const [ast] of asteroids) {
                if (ast.isComet) activeComets++;
            }
        }
        const cometsNeeded = isMega ? Math.max(0, MEGA_COMET_TARGET_COUNT - activeComets) : 0;

        for (let index = 0; index < missing; index++) {
            const spawnAsComet = isMega && index < cometsNeeded;
            const pool = spawnAsComet && state.cometTypes.length > 0
                ? state.cometTypes
                : state.types;
            const type = pickWeighted(pool);
            if (!type) {
                break;
            }
            const { position: spawnPos, velocity: spawnVel } = spawnAsComet
                ? megaSystemCometSpawn(players)
                : isMega
                    ? megaSystemRingAsteroidSpawn(players)
                    : offscreenAsteroidSpawn(players);
            const cargoRoll = hasConquest
                ? rollArenaAsteroidCargo({
                    rawYieldCommodity: type.yieldCommodity,
                    systemId,
                    isMega,
                    isComet: spawnAsComet,
                    isSwarm: false,
                    position: spawnPos,
                })
                : undefined;
            const asteroid = makeAsteroid(
                type.id,
                spawnPos,
                spawnVel,
                spawnAsComet,
                false,
                cargoRoll,
            );
            if (!reserveEntity(budget, asteroid, 'asteroid')) {
                break;
            }
            if (!activeWorlds.has(world)) {
                // The system was torn down while this step was awaiting.
                budget.release('asteroid');
                return;
            }
            asteroid.components.set(MultiplayerData, { owner: 'server' });
            world.entities.set(uuid(), asteroid);
        }
    },
});

/**
 * Recycle rocks that have drifted far past the outer cull boundary by spawning
 * them off-screen on the perimeter with an inward trajectory toward the middle.
 */
const AsteroidRecycleSystem = new System({
    name: 'AsteroidRecycle',
    args: [
        SingletonComponent,
        AsteroidPositionsQuery,
        AsteroidFieldPlayersQuery,
        Entities,
        Optional(RealmModeResource),
        Optional(SystemIdResource),
    ] as const,
    step(_singleton, asteroids, players, entities, realmMode, systemId) {
        const isMega = isFfaMegaRealmMode(realmMode)
            || players.some(([, pState]) => isFfaMegaMode(pState));
        const hasConquest = isArenaRealmMode(realmMode)
            || players.some(([, pState]) => isArenaMode(pState));
        const effectiveRealmMode = realmMode
            ?? (isMega ? 'ffa_mega' : (hasConquest ? 'conquest' : 'story'));
        const centre = isMega
            ? new Position(0, 0)
            : (players[0]?.[0].position ?? new Position(0, 0));
        const cullRadius = isMega ? 5_400 : ASTEROID_CULL_RADIUS;
        for (const [rockUuid, movement, asteroid] of asteroids) {
            if (!isBeyondCull(movement.position, centre, cullRadius)) {
                continue;
            }
            // Do not cull an asteroid while it is still flying inward toward the
            // system center or toward any player.
            const movingInwardToOrigin =
                movement.position.x * movement.velocity.x
                + movement.position.y * movement.velocity.y < 0;
            if (movingInwardToOrigin && !isBeyondCull(movement.position, { x: 0, y: 0 }, cullRadius * 1.25)) {
                continue;
            }
            const visibleOrApproachingPlayer = players.some(([mov]) => {
                if (!isBeyondCull(movement.position, mov.position, ASTEROID_SPAWN_MIN_RADIUS)) {
                    return true;
                }
                const relX = movement.position.x - mov.position.x;
                const relY = movement.position.y - mov.position.y;
                return relX * movement.velocity.x + relY * movement.velocity.y < 0
                    && !isBeyondCull(movement.position, mov.position, cullRadius);
            });
            if (visibleOrApproachingPlayer) {
                continue;
            }
            if (asteroid.isSwarm) {
                entities.delete(rockUuid);
                continue;
            }
            const entity = entities.get(rockUuid);
            const state = entity?.components.get(MovementStateComponent);
            if (!entity || !state) {
                continue;
            }
            const { position, velocity } = isMega
                ? (asteroid.isComet ? megaSystemCometSpawn(players) : megaSystemRingAsteroidSpawn(players))
                : offscreenAsteroidSpawn(players);
            state.position = position;
            state.velocity = velocity;
            entity.components.set(MovementStateComponent, state);

            const data = entity.components.get(AsteroidDataComponent);
            let nextAsteroid = asteroid;
            if (hasConquest) {
                const rolled = rollArenaAsteroidCargo({
                    rawYieldCommodity: data?.yield.commodity,
                    systemId,
                    isMega,
                    isComet: asteroid.isComet,
                    isSwarm: false,
                    position,
                });
                nextAsteroid = {
                    id: asteroid.id,
                    spin: asteroid.spin,
                    ...(asteroid.isComet ? { isComet: true } : {}),
                    commodity: rolled.commodity,
                    rarity: rolled.rarity,
                };
                entity.components.set(AsteroidComponent, nextAsteroid);
            } else if (asteroid.isFragment) {
                nextAsteroid = {
                    id: asteroid.id,
                    spin: asteroid.spin,
                    ...(asteroid.isComet ? { isComet: true } : {}),
                };
                entity.components.set(AsteroidComponent, nextAsteroid);
            }

            entity.components.delete(LastAsteroidImpactComponent);

            if (data) {
                const fullMaxArmor = computeAsteroidMaxArmor(data, nextAsteroid, effectiveRealmMode);
                // Replace the Stat reference unconditionally so DeltaMaker emits
                // full componentStates['Armor'] alongside AsteroidComponent and
                // clears any stale client optimistic damage on recycle.
                entity.components.set(ArmorComponent, new Stat({
                    current: fullMaxArmor,
                    max: fullMaxArmor,
                    min: 0,
                    recharge: 0,
                }));
            } else {
                // Remove stale ArmorComponent so AsteroidArmorProvider initializes
                // full HP once AsteroidDataProvider resolves.
                entity.components.delete(ArmorComponent);
            }
        }
    },
});

export const AsteroidSpawnPlugin: Plugin = {
    name: 'AsteroidSpawnPlugin',
    build(world) {
        activeWorlds.add(world);
        world.resources.set(AsteroidSpawnStateResource, {
            initialized: false,
            disabled: false,
            target: 0,
            types: [],
            cometTypes: [],
            nextSpawnAt: 0,
            spawnedInitialBelt: false,
        });
        world.addSystem(AsteroidSpawnSystem);
        world.addSystem(AsteroidRecycleSystem);
    },
    remove(world) {
        activeWorlds.delete(world);
        world.removeSystem(AsteroidSpawnSystem);
        world.removeSystem(AsteroidRecycleSystem);
        world.resources.delete(AsteroidSpawnStateResource);
    },
};
