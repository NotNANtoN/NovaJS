import 'jasmine';
import { getDefaultAsteroidData } from 'novadatainterface/AsteroidData';
import { Angle } from 'nova_ecs/datatypes/angle';
import { Position } from 'nova_ecs/datatypes/position';
import { Vector } from 'nova_ecs/datatypes/vector';
import { Entity } from 'nova_ecs/entity';
import { DeltaPlugin } from 'nova_ecs/plugins/delta_plugin';
import { MovementStateComponent } from 'nova_ecs/plugins/movement_plugin';
import { MultiplayerData } from 'nova_ecs/plugins/multiplayer_plugin';
import { TimeResource } from 'nova_ecs/plugins/time_plugin';
import { SingletonComponent, World } from 'nova_ecs/world';
import {
    AsteroidComponent,
    asteroidCountForDensity,
    AsteroidPlugin,
    enforceOreEntityCap,
    makeAsteroid,
    makeOre,
    MAX_ACTIVE_ORE_ENTITIES,
    MAX_HARD_ORE_ENTITIES,
    ORE_PLAYER_PROTECTION_RADIUS,
    OreComponent,
    oreChunkTons,
    CargoScoopOutfitComponent,
} from './asteroid_plugin';
import {
    ASTEROID_CULL_RADIUS,
    ASTEROID_ORE_THROTTLE_MIN_TARGET,
    ASTEROID_ORE_THROTTLE_THRESHOLD,
    ASTEROID_SPAWN_MAX_RADIUS,
    ASTEROID_SPAWN_MIN_RADIUS,
    AsteroidSpawnPlugin,
    effectiveAsteroidTargetForOreCount,
    isBeyondCull,
    ringPosition,
} from './asteroid_spawn_plugin';
import { createEntityBudget, EntityBudgetResource } from './entity_budget';
import { GameDataResource } from './game_data_resource';
import { ArmorComponent, ShieldComponent } from './health_plugin';
import { DeathPlugin, PlayerDeathComponent } from './death_plugin';
import { DestructionStartedComponent } from './destruction_state';
import { ShipComponent, ShipDataComponent } from './ship_plugin';
import { HitboxHullComponent, CompositeHull, UpdateHitboxHullSystem } from './collisions_plugin';
import * as SAT from 'sat';
import { Stat } from './stat';
import { PlatformResource } from './platform_plugin';
import { createInitialPlayerState, PlayerStateComponent } from './player_state';
import { SystemIdResource } from './system_id_resource';
import { ExternalImpulseComponent } from './external_impulse';

const BIG_ASTEROID = {
    ...getDefaultAsteroidData(),
    id: 'nova:131',
    name: 'Metal Huge',
    strength: 300,
    prevalence: 25,
    yield: { commodity: 'metal', quantity: 16 },
    fragments: ['nova:130'],
    fragmentCount: 2,
};

const SMALL_ASTEROID = {
    ...getDefaultAsteroidData(),
    id: 'nova:130',
    name: 'Metal Big',
    strength: 175,
    prevalence: 50,
    yield: { commodity: 'metal', quantity: 12 },
};

function makeGameData(density: number) {
    const asteroids = new Map([
        [BIG_ASTEROID.id, BIG_ASTEROID],
        [SMALL_ASTEROID.id, SMALL_ASTEROID],
    ]);
    return {
        ids: Promise.resolve({ Asteroid: [...asteroids.keys()] }),
        data: {
            System: { get: async () => ({ asteroidDensity: density }) },
            Asteroid: {
                get: async (id: string) => {
                    const data = asteroids.get(id);
                    if (!data) {
                        throw new Error(`no asteroid ${id}`);
                    }
                    return data;
                },
            },
        },
    };
}

async function makeWorld(density: number) {
    const world = new World('asteroid-test');
    world.resources.set(GameDataResource, makeGameData(density) as never);
    world.resources.set(SystemIdResource, 'nova:test');
    world.resources.set(TimeResource, {
        time: 0, delta_ms: 1000 / 60, delta_s: 1 / 60, frame: 0,
    });
    world.resources.set(EntityBudgetResource, createEntityBudget('modern'));
    world.resources.set(PlatformResource, 'node');
    await world.addPlugin(DeltaPlugin);
    await world.addPlugin(AsteroidPlugin);
    await world.addPlugin(AsteroidSpawnPlugin);
    return world;
}

/** Steps the world enough times for asynchronous providers to settle. */
async function settle(world: World, steps = 20) {
    for (let step = 0; step < steps; step++) {
        world.step();
        await Promise.resolve();
    }
}

function asteroidCount(world: World): number {
    return [...world.entities.values()]
        .filter(entity => entity.components.has(AsteroidComponent)).length;
}

function ores(world: World) {
    return [...world.entities.values()]
        .map(entity => entity.components.get(OreComponent))
        .filter(ore => ore !== undefined);
}

function playerAt(position: Position, cargoCapacity: number) {
    const playerState = createInitialPlayerState();
    playerState.cargoCapacity = cargoCapacity;
    return new Entity()
        .addComponent(PlayerStateComponent, playerState)
        .addComponent(MultiplayerData, { owner: 'player' })
        .addComponent(MovementStateComponent, {
            accelerating: 0,
            position,
            rotation: new Angle(0),
            turnBack: false,
            turning: 0,
            velocity: new Vector(0, 0),
        });
}

function heldTons(world: World, commodity: string): number {
    // Player state is mutated through an Immer draft, so it has to be read
    // back from the entity rather than from the object handed to the world.
    const state = world.entities.get('player')!
        .components.get(PlayerStateComponent)!;
    return state.holds
        .filter(hold => hold.commodity === commodity)
        .reduce((total, hold) => total + hold.tons, 0);
}

describe('asteroids', () => {
    it('scales the belt with the system density', () => {
        expect(asteroidCountForDensity(0)).toBe(0);
        expect(asteroidCountForDensity(2)).toBe(6);
        // Retail density 10 keeps the standard 32-rock belt.
        expect(asteroidCountForDensity(10)).toBe(32);
        // Conquest densities (> 10) scale above retail so Frontier (20) is richer than Sol (15).
        expect(asteroidCountForDensity(15)).toBeGreaterThan(asteroidCountForDensity(10));
        expect(asteroidCountForDensity(20)).toBeGreaterThan(asteroidCountForDensity(15));
        // Anything larger is clamped at MAX_ASTEROIDS_PER_SYSTEM (48).
        expect(asteroidCountForDensity(100)).toBe(48);
    });

    it('keeps a rock in the thinnest field', () => {
        expect(asteroidCountForDensity(0.1)).toBe(1);
    });

    it('splits a yield into whole ton chunks', () => {
        expect(oreChunkTons(0)).toEqual([]);
        expect(oreChunkTons(2)).toEqual([1, 1]);
        expect(oreChunkTons(16)).toEqual([4, 4, 4, 4]);
        expect(oreChunkTons(6)).toEqual([2, 2, 1, 1]);
        expect(oreChunkTons(6).reduce((a, b) => a + b, 0)).toBe(6);
    });

    it('populates a belt in a system with asteroids', async () => {
        const world = await makeWorld(3);
        await settle(world);
        expect(asteroidCount(world)).toBe(asteroidCountForDensity(3));
    });

    it('places new rocks in a ring just outside the view', () => {
        const centre = { x: 500, y: -200 };
        for (let attempt = 0; attempt < 50; attempt++) {
            const spot = ringPosition(centre);
            const distance = Math.hypot(spot.x - centre.x, spot.y - centre.y);
            expect(distance).toBeGreaterThanOrEqual(
                ASTEROID_SPAWN_MIN_RADIUS - 1);
            expect(distance).toBeLessThanOrEqual(
                ASTEROID_SPAWN_MAX_RADIUS + 1);
        }
    });

    it('culls only rocks that fell far behind the pilot', () => {
        const centre = { x: 0, y: 0 };
        expect(isBeyondCull({ x: 0, y: 0 }, centre)).toBeFalse();
        expect(isBeyondCull(
            { x: ASTEROID_CULL_RADIUS - 1, y: 0 }, centre)).toBeFalse();
        expect(isBeyondCull(
            { x: ASTEROID_CULL_RADIUS + 1, y: 0 }, centre)).toBeTrue();
    });

    it('spawns the field within reach of the pilot', async () => {
        const world = await makeWorld(4);
        world.entities.set(
            'pilot', playerAt(new Position(0, 0), 100));
        await settle(world);
        const positions = [...world.entities.values()]
            .filter(entity => entity.components.has(AsteroidComponent))
            .map(entity =>
                entity.components.get(MovementStateComponent)!.position);
        expect(positions.length).toBeGreaterThan(0);
        for (const spot of positions) {
            expect(Math.hypot(spot.x, spot.y))
                .toBeLessThanOrEqual(ASTEROID_CULL_RADIUS);
        }
    });

    it('leaves systems without asteroids empty', async () => {
        const world = await makeWorld(0);
        await settle(world);
        expect(asteroidCount(world)).toBe(0);
    });

    it('tumbles asteroids so their sprite frame advances', async () => {
        const world = await makeWorld(1);
        await settle(world);
        const asteroid = [...world.entities.values()]
            .find(entity => entity.components.has(AsteroidComponent))!;
        asteroid.components.set(AsteroidComponent, {
            id: BIG_ASTEROID.id, spin: 1,
        });
        const movement = asteroid.components.get(MovementStateComponent)!;
        movement.rotation = new Angle(0);
        await settle(world, 5);
        expect(asteroid.components.get(MovementStateComponent)!.rotation.angle)
            .toBeGreaterThan(0);
    });

    it('breaks into fragments and ore when destroyed', async () => {
        const world = await makeWorld(0);
        const asteroid = makeAsteroid(
            BIG_ASTEROID.id, new Position(0, 0), new Vector(0, 0));
        asteroid.components.set(MultiplayerData, { owner: 'server' });
        world.entities.set('rock', asteroid);
        await settle(world);

        asteroid.components.get(ArmorComponent)!.current = 0;
        await settle(world, 5);

        expect(world.entities.has('rock')).toBeFalse();
        expect(asteroidCount(world)).toBe(BIG_ASTEROID.fragmentCount);
        const collected = ores(world);
        expect(collected.length).toBeGreaterThan(0);
        expect(collected.reduce((total, ore) => total + ore!.tons, 0))
            .toBe(BIG_ASTEROID.yield.quantity);
        expect(collected.every(ore => ore!.commodity === 'metal')).toBeTrue();
    });

    it('gives fragments and ore plain, unshared positions', async () => {
        const world = await makeWorld(0);
        const asteroid = makeAsteroid(
            BIG_ASTEROID.id, new Position(120, -40), new Vector(0, 0));
        asteroid.components.set(MultiplayerData, { owner: 'server' });
        world.entities.set('rock', asteroid);
        await settle(world);

        asteroid.components.get(ArmorComponent)!.current = 0;
        await settle(world, 5);

        const spawned = [...world.entities.values()].filter(entity =>
            entity.components.has(AsteroidComponent)
            || entity.components.has(OreComponent));
        expect(spawned.length).toBeGreaterThan(1);

        const positions = spawned.map(entity =>
            entity.components.get(MovementStateComponent)!.position);
        for (const position of positions) {
            // A leaked Immer draft is revoked once the spawning step ends, and
            // any later read of it - such as the multiplayer serializer's -
            // throws. Reading it here is what reproduces that crash.
            expect(() => JSON.stringify(position)).not.toThrow();
            expect(position.x).toBe(120);
            expect(position.y).toBe(-40);
        }
        // Each entity drifts on its own, so they must not share one instance.
        expect(new Set(positions).size).toBe(positions.length);
    });

    it('scoops ore into a nearby ship\'s hold', async () => {
        const world = await makeWorld(0);
        const asteroid = makeAsteroid(
            SMALL_ASTEROID.id, new Position(0, 0), new Vector(0, 0));
        asteroid.components.set(MultiplayerData, { owner: 'server' });
        world.entities.set('rock', asteroid);

        world.addComponent(PlayerStateComponent);
        world.entities.set('player', playerAt(new Position(0, 0), 100));
        await settle(world);

        asteroid.components.get(ArmorComponent)!.current = 0;
        await settle(world, 10);

        expect(heldTons(world, 'metal')).toBe(SMALL_ASTEROID.yield.quantity);
        expect(ores(world).length).toBe(0);
    });

    it('leaves ore floating when the hold is full', async () => {
        const world = await makeWorld(0);
        const asteroid = makeAsteroid(
            SMALL_ASTEROID.id, new Position(0, 0), new Vector(0, 0));
        asteroid.components.set(MultiplayerData, { owner: 'server' });
        world.entities.set('rock', asteroid);

        world.addComponent(PlayerStateComponent);
        world.entities.set('player', playerAt(new Position(0, 0), 4));
        await settle(world);

        asteroid.components.get(ArmorComponent)!.current = 0;
        await settle(world, 10);

        expect(heldTons(world, 'metal')).toBe(4);
        expect(ores(world).length).toBeGreaterThan(0);
    });

    it('does not scoop ore for a distant ship', async () => {
        const world = await makeWorld(0);
        const asteroid = makeAsteroid(
            SMALL_ASTEROID.id, new Position(0, 0), new Vector(0, 0));
        asteroid.components.set(MultiplayerData, { owner: 'server' });
        world.entities.set('rock', asteroid);

        world.addComponent(PlayerStateComponent);
        world.entities.set('player', playerAt(new Position(5_000, 0), 100));
        await settle(world);

        asteroid.components.get(ArmorComponent)!.current = 0;
        await settle(world, 10);

        expect(heldTons(world, 'metal')).toBe(0);
        expect(ores(world).length).toBeGreaterThan(0);
    });

    it('bounces ore and damages shields when ship has no cargo scoop installed', async () => {
        const world = await makeWorld(0);
        const asteroid = makeAsteroid(
            SMALL_ASTEROID.id, new Position(0, 0), new Vector(0, 0));
        asteroid.components.set(MultiplayerData, { owner: 'server' });
        world.entities.set('rock', asteroid);

        world.addComponent(PlayerStateComponent);
        const player = playerAt(new Position(0, 0), 100);
        player.components.set(CargoScoopOutfitComponent, { enabled: false });
        player.components.set(ShieldComponent, new Stat({ current: 50, max: 100, recharge: 0 }));
        world.entities.set('player', player);
        await settle(world);

        asteroid.components.get(ArmorComponent)!.current = 0;
        await settle(world, 10);

        expect(heldTons(world, 'metal')).toBe(0);
        expect(ores(world).length).toBeGreaterThan(0);
        expect(player.components.get(ShieldComponent)!.current).toBeLessThan(50);
    });

    it('collects ore when ship has an active cargo scoop outfit', async () => {
        const world = await makeWorld(0);
        const asteroid = makeAsteroid(
            SMALL_ASTEROID.id, new Position(0, 0), new Vector(0, 0));
        asteroid.components.set(MultiplayerData, { owner: 'server' });
        world.entities.set('rock', asteroid);

        world.addComponent(PlayerStateComponent);
        const player = playerAt(new Position(0, 0), 100);
        player.components.set(CargoScoopOutfitComponent, { enabled: true });
        world.entities.set('player', player);
        await settle(world);

        asteroid.components.get(ArmorComponent)!.current = 0;
        await settle(world, 10);

        expect(heldTons(world, 'metal')).toBe(SMALL_ASTEROID.yield.quantity);
        expect(ores(world).length).toBe(0);
    });

    it('allows ships to navigate through asteroid belts without collision damage', async () => {
        const world = await makeWorld(0);
        const asteroid = makeAsteroid(
            SMALL_ASTEROID.id, new Position(0, 0), new Vector(0, 0));
        asteroid.components.set(MultiplayerData, { owner: 'server' });
        world.entities.set('rock', asteroid);
        await settle(world);

        const ship = new Entity('ship')
            .addComponent(ShipComponent, { id: 'nova:128' })
            .addComponent(ShipDataComponent, { physics: { mass: 120 } } as never)
            .addComponent(MovementStateComponent, {
                accelerating: 0,
                position: new Position(5, 5),
                rotation: new Angle(0),
                turnBack: false,
                turning: 0,
                velocity: new Vector(120, 0),
            })
            .addComponent(ShieldComponent, new Stat({ current: 100, max: 100, recharge: 0 }))
            .addComponent(ArmorComponent, new Stat({ current: 100, max: 100, recharge: 0 }));

        world.entities.set('ship', ship);
        world.step();

        expect(ship.components.get(ShieldComponent)!.current).toBe(100);
        expect(ship.components.get(ArmorComponent)!.current).toBe(100);
        expect(ship.components.get(MovementStateComponent)!.velocity.x).toBe(120);
    });

    it('does not permanently disable Conquest pocket asteroid spawning before a Conquest player arrives', async () => {
        const { CONQUEST_FRONTIER_SYSTEM, CONQUEST_FRONTIER_ASTEROID_DENSITY } =
            await import('./conquest_config');
        const world = await makeWorld(0);
        world.resources.set(SystemIdResource, CONQUEST_FRONTIER_SYSTEM);

        // Step before any Conquest player is present (retail asteroidDensity = 0)
        await settle(world, 10);
        expect(asteroidCount(world)).toBe(0);

        // Now a Conquest player enters Frontier
        const conquestPlayer = playerAt(new Position(0, 0), 20);
        conquestPlayer.components.get(PlayerStateComponent)!.gameMode = 'conquest';
        world.entities.set('conquest-pilot', conquestPlayer);

        await settle(world, 25);
        expect(asteroidCount(world)).toBe(
            asteroidCountForDensity(CONQUEST_FRONTIER_ASTEROID_DENSITY),
        );

        // Once full, AsteroidSpawnSystem must skip scheduling async work instead of spinning at 60 Hz.
        const { AsteroidSpawnSystem } = await import('./asteroid_spawn_plugin');
        const { AsyncSystemResource } = await import('nova_ecs/async_system');
        const asyncData = world.resources.get(AsyncSystemResource)!;
        const singletonKey = world.singletonEntity.name ?? 'singleton';
        const statusBefore = asyncData.systems.get(AsteroidSpawnSystem.name).get(singletonKey);
        const promiseBefore = statusBefore?.promise;
        world.step();
        await asyncData.done;
        const statusAfter = asyncData.systems.get(AsteroidSpawnSystem.name).get(singletonKey);
        expect(statusAfter?.promise).toBe(promiseBefore);
    });

    it('keeps floating ore chunks indefinitely without timed disappearance (after 25s and 120s)', async () => {
        const world = await makeWorld(0);
        const time = world.resources.get(TimeResource)!;
        time.time = 1_000;

        const chunk = makeOre(
            'nova:130',
            'Salvage Core',
            3,
            new Position(500, 0),
            new Vector(0, 0),
            time.time,
            'jackpot',
        );
        chunk.components.set(MultiplayerData, { owner: 'server' });
        world.entities.set('ore-persist', chunk);

        // Advance well past legacy 25s timer and past 120s
        time.time = 30_000;
        await settle(world, 5);
        expect(world.entities.has('ore-persist')).toBeTrue();

        time.time = 125_000;
        await settle(world, 5);
        expect(world.entities.has('ore-persist')).toBeTrue();
        expect(ores(world).length).toBe(1);
    });

    it('protects ore within ORE_PLAYER_PROTECTION_RADIUS of any human player and evicts off-screen low-rarity/oldest ore first', () => {
        const entities = new Map<string, Entity>();
        const player = playerAt(new Position(0, 0), 40);
        entities.set('human-player', player);

        // Add 4 near-player common chunks (within protection radius)
        for (let i = 0; i < 4; i++) {
            const nearOre = makeOre(
                'nova:130',
                'Metal',
                1,
                new Position(200 + i * 50, 0),
                new Vector(0, 0),
                10 + i,
                'common',
            );
            entities.set(`near-${i}`, nearOre);
        }

        // Add 4 off-screen chunks with mixed rarities & timestamps
        entities.set(
            'far-common-old',
            makeOre('nova:130', 'Metal', 1, new Position(ORE_PLAYER_PROTECTION_RADIUS + 400, 0), new Vector(0, 0), 100, 'common'),
        );
        entities.set(
            'far-common-new',
            makeOre('nova:130', 'Metal', 1, new Position(ORE_PLAYER_PROTECTION_RADIUS + 900, 0), new Vector(0, 0), 200, 'common'),
        );
        entities.set(
            'far-rare',
            makeOre('nova:130', 'Luxury Goods', 1, new Position(ORE_PLAYER_PROTECTION_RADIUS + 500, 0), new Vector(0, 0), 50, 'rare'),
        );
        entities.set(
            'far-jackpot',
            makeOre('nova:130', 'Salvage Core', 1, new Position(ORE_PLAYER_PROTECTION_RADIUS + 600, 0), new Vector(0, 0), 25, 'jackpot'),
        );

        // With 8 active ores + 2 incoming and soft cap = 8: excess = 2.
        // Must evict far-common-old and far-common-new (lowest rarity first), keeping rare/jackpot & all near-player ores!
        enforceOreEntityCap(entities, 2, 8, undefined, 96);
        expect(entities.has('far-common-old')).toBeFalse();
        expect(entities.has('far-common-new')).toBeFalse();
        expect(entities.has('far-rare')).toBeTrue();
        expect(entities.has('far-jackpot')).toBeTrue();
        for (let i = 0; i < 4; i++) {
            expect(entities.has(`near-${i}`)).toBeTrue();
        }

        // Even if soft excess exceeds remaining off-screen chunks (6 remaining + 4 incoming vs cap 6 -> excess 4),
        // only the 2 remaining off-screen chunks are evicted; all 4 near-player chunks remain untouched!
        enforceOreEntityCap(entities, 4, 6, undefined, 96);
        expect(entities.has('far-rare')).toBeFalse();
        expect(entities.has('far-jackpot')).toBeFalse();
        for (let i = 0; i < 4; i++) {
            expect(entities.has(`near-${i}`)).toBeTrue();
        }
    });

    it('wraps player-to-ore proximity across ±BOUNDARY so seam-adjacent loot is protected', () => {
        const entities = new Map<string, Entity>();
        // Player near +BOUNDARY (+9_900), protected ore across the wrap seam at -9_950 (wrapped dist = 150u!)
        entities.set('seam-player', playerAt(new Position(9_900, 0), 40));
        entities.set(
            'seam-near-ore',
            makeOre('nova:130', 'Metal', 1, new Position(-9_950, 0), new Vector(0, 0), 1, 'common'),
        );
        entities.set(
            'truly-far-ore',
            makeOre('nova:130', 'Metal', 1, new Position(0, 0), new Vector(0, 0), 2, 'common'),
        );

        enforceOreEntityCap(entities, 1, 2, undefined, 96);
        expect(entities.has('seam-near-ore')).toBeTrue();
        expect(entities.has('truly-far-ore')).toBeFalse();
    });

    it('clamps cap to classic asteroid budget headroom and frees slots immediately so new ore drops never starve', async () => {
        const { reserveEntity } = await import('./entity_budget');
        const budget = createEntityBudget('classic'); // asteroid limit = 64
        const entities = new Map<string, Entity>();

        // Fill 60 slots with asteroids and 4 slots with ores (total 64/64 used).
        for (let i = 0; i < 60; i++) {
            const rock = makeAsteroid('nova:130', new Position(4_000 + i, 0), new Vector(0, 0));
            expect(reserveEntity(budget, rock, 'asteroid')).toBeTrue();
            entities.set(`rock-${i}`, rock);
        }
        for (let i = 0; i < 4; i++) {
            const ore = makeOre('nova:130', 'Metal', 1, new Position(5_000 + i, 0), new Vector(0, 0), 10 + i, 'common');
            expect(reserveEntity(budget, ore, 'asteroid')).toBeTrue();
            entities.set(`ore-${i}`, ore);
        }
        expect(budget.active('asteroid')).toBe(64);

        // Incoming 2 ore chunks: headroom = 64 - 60 = 4, so 2 oldest ores are evicted & budget freed immediately!
        enforceOreEntityCap(entities, 2, MAX_ACTIVE_ORE_ENTITIES, budget);
        expect(budget.active('asteroid')).toBe(62);
        const freshOre = makeOre('nova:130', 'Salvage Core', 2, new Position(0, 0), new Vector(0, 0), 500, 'jackpot');
        expect(reserveEntity(budget, freshOre, 'asteroid')).toBeTrue();
    });

    it('enforces the emergency hard ceiling only when total near-player ore exceeds MAX_HARD_ORE_ENTITIES, evicting farthest first', () => {
        expect(MAX_ACTIVE_ORE_ENTITIES).toBe(56);
        expect(MAX_HARD_ORE_ENTITIES).toBe(96);

        const entities = new Map<string, Entity>();
        entities.set('human-player', playerAt(new Position(0, 0), 40));

        entities.set('near-close', makeOre('nova:130', 'Metal', 1, new Position(100, 0), new Vector(0, 0), 1, 'common'));
        entities.set('near-mid', makeOre('nova:130', 'Metal', 1, new Position(600, 0), new Vector(0, 0), 2, 'common'));
        entities.set('near-edge', makeOre('nova:130', 'Metal', 1, new Position(1_500, 0), new Vector(0, 0), 3, 'common'));

        // Soft cap = 2, hard cap = 3, incoming = 1 -> 3 + 1 - 3 = 1 hard eviction (evicts farthest near-edge).
        enforceOreEntityCap(entities, 1, 2, undefined, 3);
        expect(entities.has('near-edge')).toBeFalse();
        expect(entities.has('near-close')).toBeTrue();
        expect(entities.has('near-mid')).toBeTrue();
    });

    it('throttles ambient asteroid spawns when many floating ore chunks are present', async () => {
        expect(effectiveAsteroidTargetForOreCount(20, ASTEROID_ORE_THROTTLE_THRESHOLD)).toBe(20);
        expect(effectiveAsteroidTargetForOreCount(20, ASTEROID_ORE_THROTTLE_THRESHOLD + 20)).toBe(10);
        expect(effectiveAsteroidTargetForOreCount(20, 200)).toBe(ASTEROID_ORE_THROTTLE_MIN_TARGET);
        expect(effectiveAsteroidTargetForOreCount(2, 100)).toBe(2);

        const world = await makeWorld(6); // baseTarget = asteroidCountForDensity(6) = 19
        const baseTarget = asteroidCountForDensity(6);
        const oreCount = ASTEROID_ORE_THROTTLE_THRESHOLD + 16; // 32 ores -> reduction = 8 -> target = 11
        for (let i = 0; i < oreCount; i++) {
            const ore = makeOre('nova:130', 'Metal', 1, new Position(400 + i * 10, 0), new Vector(0, 0), 100);
            ore.components.set(MultiplayerData, { owner: 'server' });
            world.entities.set(`ore-${i}`, ore);
        }

        await settle(world, 25);
        expect(asteroidCount(world)).toBe(effectiveAsteroidTargetForOreCount(baseTarget, oreCount));
        expect(asteroidCount(world)).toBeLessThan(baseTarget);
    });
});
