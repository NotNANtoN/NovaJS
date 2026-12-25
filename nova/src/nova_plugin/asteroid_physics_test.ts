import 'jasmine';
import * as SAT from 'sat';
import { getDefaultAsteroidData } from 'novadatainterface/AsteroidData';
import { getDefaultShipData } from 'novadatainterface/ShipData';
import {
    getDefaultBeamWeaponData,
    getDefaultProjectileWeaponData,
    WeaponDamage,
} from 'novadatainterface/WeaponData';
import { Angle } from 'nova_ecs/datatypes/angle';
import { Position } from 'nova_ecs/datatypes/position';
import { Vector } from 'nova_ecs/datatypes/vector';
import { Entity } from 'nova_ecs/entity';
import { DeltaPlugin, DeltaResource } from 'nova_ecs/plugins/delta_plugin';
import { MockCommunicator } from 'nova_ecs/plugins/mock_communicator';
import {
    MovementPhysicsComponent,
    MovementStateComponent,
    MovementType,
} from 'nova_ecs/plugins/movement_plugin';
import { multiplayer, MultiplayerData } from 'nova_ecs/plugins/multiplayer_plugin';
import { TimeResource } from 'nova_ecs/plugins/time_plugin';
import { World } from 'nova_ecs/world';
import {
    AsteroidComponent,
    AsteroidDataComponent,
    AsteroidPlugin,
    makeAsteroid,
    OreComponent,
} from './asteroid_plugin';
import {
    computeAsteroidMass,
    computeAsteroidMaxArmor,
    computeCrackEnergy,
    computeFragmentKinematics,
    computeOreKinematics,
    LastAsteroidImpactComponent,
    rollCometAsteroidCargo,
    selectTopHalfCometTypes,
} from './asteroid_physics';
import { ASTEROID_CULL_RADIUS, AsteroidSpawnPlugin } from './asteroid_spawn_plugin';
import { BeamDataComponent, BeamPlugin, BeamStateComponent } from './beam_plugin';
import {
    BlastAsteroidMinerComponent,
    BlastDamageComponent,
    BlastPlugin,
} from './blast_plugin';
import { CollisionEvent } from './collision_interaction';
import { CompositeHull, HitboxHullComponent } from './collisions_plugin';
import { CONQUEST_SOL_SYSTEM, ConquestBotComponent } from './conquest_config';
import { ConquestSalvageDropSystem } from './conquest/salvage';
import { CreateTime } from './create_time';
import {
    applyOptimisticClientHitDamage,
    DamagedEvent,
    DeathEvent,
    DeathPlugin,
} from './death_plugin';
import { createEntityBudget, EntityBudgetResource } from './entity_budget';
import { loggedShotEntityId } from './fire_sync';
import { FireWeaponPlugin, SourceComponent } from './fire_weapon_plugin';
import { GameDataResource } from './game_data_resource';
import { ArmorComponent, HealthPlugin } from './health_plugin';
import {
    AlienGuardianComponent,
    AlienGuardianDeathSystem,
    MegaSystemPlugin,
} from './mega_system_plugin';
import { OutfitsStateComponent } from './outfit_plugin';
import { PlatformResource } from './platform_plugin';
import { createInitialPlayerState, PlayerStateComponent } from './player_state';
import { ProjectileComponent, ProjectileDataComponent } from './projectile_data';
import { RealmModeResource } from './realm';
import { ShipComponent, ShipDataComponent, ShipPhysicsComponent } from './ship_plugin';
import { Stat } from './stat';
import { SystemIdResource } from './system_id_resource';

function makeBoxHull(halfSize: number): CompositeHull {
    return new CompositeHull([
        new SAT.Box(
            new SAT.Vector(-halfSize, -halfSize),
            halfSize * 2,
            halfSize * 2,
        ).toPolygon(),
    ]);
}

function makeMulberry32(seed: number): () => number {
    let a = seed >>> 0;
    return () => {
        a = (a + 0x6D2B79F5) >>> 0;
        let t = Math.imul(a ^ (a >>> 15), 1 | a);
        t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
        return ((t ^ (t >>> 14)) >>> 0) / 4_294_967_296;
    };
}

async function makeCombatAsteroidWorld(realmMode: 'story' | 'ffa_mega' | 'conquest' = 'ffa_mega') {
    const world = new World('asteroid-physics-test');
    const bigRock = {
        ...getDefaultAsteroidData(),
        id: 'nova:131',
        name: 'Metal Huge',
        strength: 200,
        mass: 120,
        prevalence: 25,
        yield: { commodity: 'metal', quantity: 10 },
        fragments: ['nova:129'],
        fragmentCount: 3,
    };
    const medRock = {
        ...getDefaultAsteroidData(),
        id: 'nova:129',
        name: 'Metal Medium',
        strength: 100,
        mass: 60,
        prevalence: 50,
        yield: { commodity: 'metal', quantity: 6 },
        fragments: [],
        fragmentCount: 0,
    };
    const smallRock = {
        ...getDefaultAsteroidData(),
        id: 'nova:128',
        name: 'Silicate Small',
        strength: 50,
        mass: 30,
        prevalence: 50,
        yield: { commodity: 'silicates', quantity: 4 },
        fragments: [],
        fragmentCount: 0,
    };
    const asteroids = new Map([
        [bigRock.id, bigRock],
        [medRock.id, medRock],
        [smallRock.id, smallRock],
    ]);
    world.resources.set(GameDataResource, {
        ids: Promise.resolve({ Asteroid: [...asteroids.keys()] }),
        data: {
            System: { get: async () => ({ asteroidDensity: 0 }) },
            Asteroid: {
                get: async (id: string) => {
                    const data = asteroids.get(id);
                    if (!data) throw new Error(`missing asteroid ${id}`);
                    return data;
                },
            },
        },
    } as never);
    world.resources.set(SystemIdResource, CONQUEST_SOL_SYSTEM);
    world.resources.set(RealmModeResource, realmMode);
    world.resources.set(TimeResource, {
        time: 10_000, delta_ms: 16, delta_s: 0.016, frame: 0,
    });
    world.resources.set(EntityBudgetResource, createEntityBudget('modern'));
    world.resources.set(PlatformResource, 'node');
    await world.addPlugin(DeltaPlugin);
    await world.addPlugin(DeathPlugin);
    await world.addPlugin(AsteroidPlugin);
    return { world, bigRock, medRock, smallRock };
}

async function settle(world: World, steps = 12): Promise<void> {
    for (let i = 0; i < steps; i++) {
        world.step();
        await Promise.resolve();
    }
}

describe('asteroid & comet physics overhaul', () => {
    describe('mass-based knockback and velocity clamping', () => {
        it('ignores corrupted data.sizeClass and derives mass from HitboxHullComponent or roid family fallback', () => {
            const ast = { id: 'nova:128', rarity: 'common' as const };
            const size0 = { ...getDefaultAsteroidData(), mass: 40, sizeClass: 0 };
            const size2 = { ...getDefaultAsteroidData(), mass: 40, sizeClass: 2 };
            expect(computeAsteroidMass(ast, size0)).toBe(computeAsteroidMass(ast, size2));

            // Hull geometry scales mass smoothly above small-rock floor
            const smallMass = computeAsteroidMass(ast, size0, makeBoxHull(14));
            const hugeMass = computeAsteroidMass(ast, size0, makeBoxHull(42));
            expect(smallMass).toBe(95);
            expect(hugeMass).toBeGreaterThan(smallMass * 4);

            // Family fallback (128=small .. 131=huge) scales monotonically without hull
            const fam0 = computeAsteroidMass({ id: 'nova:128', rarity: 'common' }, size0);
            const fam1 = computeAsteroidMass({ id: 'nova:129', rarity: 'common' }, size0);
            const fam2 = computeAsteroidMass({ id: 'nova:130', rarity: 'common' }, size0);
            const fam3 = computeAsteroidMass({ id: 'nova:131', rarity: 'common' }, size0);
            expect(fam0).toBeLessThan(fam1);
            expect(fam1).toBeLessThan(fam2);
            expect(fam2).toBeLessThan(fam3);
        });

        it('keeps streaking comets on rails under Light Blaster fire, shoves small rocks under Railgun, and clamps extreme impacts preserving sign', async () => {
            const { world, smallRock, bigRock } = await makeCombatAsteroidWorld('ffa_mega');

            const makeProjectile = (id: string, vx: number, vy: number, rotAngle = Math.PI / 2) => new Entity(id)
                .addComponent(ProjectileComponent, { id: 'nova:shot' })
                .addComponent(MovementStateComponent, {
                    position: new Position(0, 0),
                    velocity: new Vector(vx, vy),
                    rotation: new Angle(rotAngle),
                    accelerating: 0,
                    turning: 0,
                    turnBack: false,
                });

            // 1) Streaking Rare Comet & Exotic Comet hit by Light Blaster (impact = 10) -> < 0.1 u/s per shot
            const rareComet = makeAsteroid(
                bigRock.id,
                new Position(200, 0),
                new Vector(0, 175),
                true,
                false,
                { commodity: 'Metallic Hydrogen', rarity: 'rare' },
            );
            rareComet.components.set(MultiplayerData, { owner: 'server' });
            rareComet.components.set(HitboxHullComponent, makeBoxHull(32));
            world.entities.set('rare-comet', rareComet);

            const exoticComet = makeAsteroid(
                bigRock.id,
                new Position(300, 0),
                new Vector(0, 185),
                true,
                false,
                { commodity: 'Exotic Matter', rarity: 'jackpot' },
            );
            exoticComet.components.set(MultiplayerData, { owner: 'server' });
            exoticComet.components.set(HitboxHullComponent, makeBoxHull(32));
            world.entities.set('exotic-comet', exoticComet);

            // 2) Small common rock hit by Light Blaster (impact = 10) -> < 1 u/s, Railgun (impact = 120) -> visible shove
            const smallEnt = makeAsteroid(
                smallRock.id,
                new Position(100, 0),
                new Vector(0, 0),
                false,
                false,
                { commodity: 'Silicates', rarity: 'common' },
            );
            smallEnt.components.set(MultiplayerData, { owner: 'server' });
            smallEnt.components.set(HitboxHullComponent, makeBoxHull(14));
            world.entities.set('small-rock', smallEnt);

            const swarmEnt = makeAsteroid(
                medRockId(),
                new Position(400, 0),
                new Vector(0, 140),
                false,
                true,
                { commodity: 'Refined Metal', rarity: 'industrial' },
            );
            swarmEnt.components.set(MultiplayerData, { owner: 'server' });
            world.entities.set('swarm-rock', swarmEnt);

            // Projectile flying along +X even though rotation is 0 (+Y/-Y) -> verifies velocity-preferred direction!
            world.entities.set('shot-plus-x', makeProjectile('shot-plus-x', 600, 0, 0));
            await settle(world);

            const lightBlasterDmg: WeaponDamage = {
                shield: 8,
                armor: 4,
                ionization: 0,
                ionizationColor: 0,
                passThroughShield: 0,
                knockback: 10,
            };
            const railgunDmg: WeaponDamage = {
                shield: 40,
                armor: 80,
                ionization: 0,
                ionizationColor: 0,
                passThroughShield: 0,
                knockback: 120,
            };

            // Light Blaster on streaking comets (< 0.1 u/s lateral impulse, stays on rails!)
            world.emitNow(DamagedEvent, { damage: lightBlasterDmg, damager: 'shot-plus-x' }, ['rare-comet']);
            world.emitNow(DamagedEvent, { damage: lightBlasterDmg, damager: 'shot-plus-x' }, ['exotic-comet']);
            const rareCometDv = rareComet.components.get(MovementStateComponent)!.velocity.x;
            const exoticCometDv = exoticComet.components.get(MovementStateComponent)!.velocity.x;
            expect(rareCometDv).toBeGreaterThan(0);
            expect(rareCometDv).toBeLessThan(0.1);
            expect(exoticCometDv).toBeGreaterThan(0);
            expect(exoticCometDv).toBeLessThan(0.1);
            expect(exoticCometDv).toBeLessThan(rareCometDv);
            // Direction came from projectile velocity (+X), NOT rotation (0 -> -Y)
            expect(rareComet.components.get(MovementStateComponent)!.velocity.y).toBeCloseTo(175, 6);

            // Light Blaster on small rock -> < 1 u/s
            world.emitNow(DamagedEvent, { damage: lightBlasterDmg, damager: 'shot-plus-x' }, ['small-rock']);
            const smallLightDv = smallEnt.components.get(MovementStateComponent)!.velocity.x;
            expect(smallLightDv).toBeGreaterThan(0.2);
            expect(smallLightDv).toBeLessThan(1.0);

            // 200mm Railgun (impact = 120) visibly shoves small rock while barely budging Exotic Comet
            smallEnt.components.get(MovementStateComponent)!.velocity = new Vector(0, 0);
            exoticComet.components.get(MovementStateComponent)!.velocity = new Vector(0, 185);
            world.emitNow(DamagedEvent, { damage: railgunDmg, damager: 'shot-plus-x' }, ['small-rock']);
            world.emitNow(DamagedEvent, { damage: railgunDmg, damager: 'shot-plus-x' }, ['exotic-comet']);
            const smallRailDv = smallEnt.components.get(MovementStateComponent)!.velocity.x;
            const exoticRailDv = exoticComet.components.get(MovementStateComponent)!.velocity.x;
            expect(smallRailDv).toBeGreaterThan(4);
            expect(smallRailDv).toBeLessThan(12);
            expect(exoticRailDv).toBeGreaterThan(0);
            expect(exoticRailDv).toBeLessThan(0.4);
            expect(smallRailDv).toBeGreaterThan(exoticRailDv * 15);

            // Extreme +32767 and -32767 clamp cleanly preserving sign (26 rock, 18 swarm, 10 comet)
            const extremePos: WeaponDamage = { ...lightBlasterDmg, armor: 0, shield: 0, knockback: 32767 };
            const extremeNeg: WeaponDamage = { ...lightBlasterDmg, armor: 0, shield: 0, knockback: -32767 };

            smallEnt.components.get(MovementStateComponent)!.velocity = new Vector(0, 0);
            swarmEnt.components.get(MovementStateComponent)!.velocity = new Vector(0, 0);
            exoticComet.components.get(MovementStateComponent)!.velocity = new Vector(0, 0);
            world.emitNow(DamagedEvent, { damage: extremePos, damager: 'shot-plus-x' }, ['small-rock']);
            world.emitNow(DamagedEvent, { damage: extremePos, damager: 'shot-plus-x' }, ['swarm-rock']);
            world.emitNow(DamagedEvent, { damage: extremePos, damager: 'shot-plus-x' }, ['exotic-comet']);
            expect(smallEnt.components.get(MovementStateComponent)!.velocity.x).toBeCloseTo(26, 6);
            expect(swarmEnt.components.get(MovementStateComponent)!.velocity.x).toBeCloseTo(18, 6);
            expect(exoticComet.components.get(MovementStateComponent)!.velocity.x).toBeCloseTo(10, 6);

            smallEnt.components.get(MovementStateComponent)!.velocity = new Vector(0, 0);
            swarmEnt.components.get(MovementStateComponent)!.velocity = new Vector(0, 0);
            exoticComet.components.get(MovementStateComponent)!.velocity = new Vector(0, 0);
            world.emitNow(DamagedEvent, { damage: extremeNeg, damager: 'shot-plus-x' }, ['small-rock']);
            world.emitNow(DamagedEvent, { damage: extremeNeg, damager: 'shot-plus-x' }, ['swarm-rock']);
            world.emitNow(DamagedEvent, { damage: extremeNeg, damager: 'shot-plus-x' }, ['exotic-comet']);
            expect(smallEnt.components.get(MovementStateComponent)!.velocity.x).toBeCloseTo(-26, 6);
            expect(swarmEnt.components.get(MovementStateComponent)!.velocity.x).toBeCloseTo(-18, 6);
            expect(exoticComet.components.get(MovementStateComponent)!.velocity.x).toBeCloseTo(-10, 6);

            // Stationary projectile (velocity = 0) falls back to rotation.angle (0 -> -Y)
            world.entities.set('shot-stationary-up', makeProjectile('shot-stationary-up', 0, 0, 0));
            smallEnt.components.get(MovementStateComponent)!.velocity = new Vector(0, 0);
            world.emitNow(DamagedEvent, { damage: lightBlasterDmg, damager: 'shot-stationary-up' }, ['small-rock']);
            expect(smallEnt.components.get(MovementStateComponent)!.velocity.x).toBeCloseTo(0, 6);
            expect(smallEnt.components.get(MovementStateComponent)!.velocity.y).toBeLessThan(-0.2);
            expect(smallEnt.components.get(MovementStateComponent)!.velocity.y).toBeGreaterThan(-1.0);

            function medRockId() {
                return 'nova:129';
            }
        });
    });

    describe('monotonic robustness, optimistic client damage parity, and recycle HP reset', () => {
        it('enforces strict monotonic Arena HP ordering (common < industrial < rare < jackpot < rare comet < exotic comet) and gentle Story scaling', () => {
            for (const strength of [40, 100, 175, 300]) {
                const base = { ...getDefaultAsteroidData(), strength };
                const common = computeAsteroidMaxArmor(base, { id: 'nova:130', rarity: 'common' }, 'ffa_mega');
                const industrial = computeAsteroidMaxArmor(base, { id: 'nova:130', rarity: 'industrial' }, 'ffa_mega');
                const rare = computeAsteroidMaxArmor(base, { id: 'nova:130', rarity: 'rare' }, 'ffa_mega');
                const jackpot = computeAsteroidMaxArmor(base, { id: 'nova:130', rarity: 'jackpot' }, 'ffa_mega');
                const rareComet = computeAsteroidMaxArmor(base, { id: 'nova:130', isComet: true, rarity: 'rare' }, 'ffa_mega');
                const exoticComet = computeAsteroidMaxArmor(base, { id: 'nova:130', isComet: true, rarity: 'jackpot' }, 'ffa_mega');

                expect(common).toBeGreaterThanOrEqual(95);
                expect(industrial).toBeGreaterThanOrEqual(240);
                expect(rare).toBeGreaterThanOrEqual(560);
                expect(jackpot).toBeGreaterThanOrEqual(1_100);
                expect(rareComet).toBeGreaterThanOrEqual(1_450);
                expect(exoticComet).toBeGreaterThanOrEqual(2_400);

                expect(common).toBeLessThan(industrial);
                expect(industrial).toBeLessThan(rare);
                expect(rare).toBeLessThan(jackpot);
                expect(jackpot).toBeLessThan(rareComet);
                expect(rareComet).toBeLessThan(exoticComet);

                // Split fragments stay brisker than their parent
                const rareFrag = computeAsteroidMaxArmor(
                    base,
                    { id: 'nova:129', rarity: 'rare', isFragment: true },
                    'ffa_mega',
                );
                expect(rareFrag).toBeLessThan(rare);
            }

            // Typical comet targets (~1450-1850 rare, ~2400-3200 exotic) on retail ~175-200 strength hulls
            const cometHull = { ...getDefaultAsteroidData(), strength: 180 };
            const rc = computeAsteroidMaxArmor(cometHull, { id: 'nova:131', isComet: true, rarity: 'rare' }, 'ffa_mega');
            const ec = computeAsteroidMaxArmor(cometHull, { id: 'nova:131', isComet: true, rarity: 'jackpot' }, 'ffa_mega');
            expect(rc).toBeGreaterThanOrEqual(1_450);
            expect(rc).toBeLessThanOrEqual(1_850);
            expect(ec).toBeGreaterThanOrEqual(2_400);
            expect(ec).toBeLessThanOrEqual(3_200);

            // Story mode uses gentle 1.35x base / 2.2x crystal-opal scaling
            const metalStory = { ...getDefaultAsteroidData(), name: 'Metal Big', strength: 100, yield: { commodity: 'metal', quantity: 6 } };
            const crystalStory = { ...getDefaultAsteroidData(), name: 'Crystal Big', strength: 100, yield: { commodity: 'opals', quantity: 4 } };
            expect(computeAsteroidMaxArmor(metalStory, { id: 'nova:130' }, 'story')).toBe(135);
            expect(computeAsteroidMaxArmor(crystalStory, { id: 'nova:130' }, 'story')).toBe(220);
        });

        it('matches optimistic client hit damage 100% with authoritative server DamageSystem including Arena bonus, Seismic Drill, and retail x10 asteroidMiner', async () => {
            const { world } = await makeCombatAsteroidWorld('ffa_mega');

            const makeShooter = (arena: boolean, drills: number) => {
                const state = createInitialPlayerState();
                state.gameMode = arena ? 'ffa_mega' : 'story';
                const outfits = new Map<string, { count: number }>();
                if (drills > 0) {
                    outfits.set('conquest:seismic_drill', { count: drills });
                }
                return new Entity('shooter')
                    .addComponent(PlayerStateComponent, state)
                    .addComponent(OutfitsStateComponent, outfits);
            };

            const rawDamage: WeaponDamage = {
                shield: 20,
                armor: 10,
                ionization: 0,
                ionizationColor: 0,
                passThroughShield: 0,
                knockback: 10,
            };

            const cases: Array<{ label: string; arena: boolean; drills: number; miner: boolean; expectedPerHit: number }> = [
                // Story normal: (10 + 20 * 0.65) * 1 = 23
                { label: 'story normal', arena: false, drills: 0, miner: false, expectedPerHit: 23 },
                // Arena normal: 23 * 1.5 = 34.5
                { label: 'arena normal', arena: true, drills: 0, miner: false, expectedPerHit: 34.5 },
                // Arena + 2 Seismic Drills: 23 * 1.5 * (1 + 1.5 * 2) = 138
                { label: 'arena + 2 drills', arena: true, drills: 2, miner: false, expectedPerHit: 138 },
                // Story + retail asteroidMiner (x10): 23 * 10 = 230
                { label: 'story asteroidMiner', arena: false, drills: 0, miner: true, expectedPerHit: 230 },
                // Arena + retail asteroidMiner (x10 * 1.5 = x15): 23 * 15 = 345
                { label: 'arena asteroidMiner', arena: true, drills: 0, miner: true, expectedPerHit: 345 },
            ];

            for (const c of cases) {
                const shooter = makeShooter(c.arena, c.drills);
                world.entities.set('shooter', shooter);

                // Server projectile carrying asteroidMiner flag (verifies ProjectileDataComponent fallback)
                const proj = new Entity('proj')
                    .addComponent(SourceComponent, 'shooter')
                    .addComponent(ProjectileComponent, { id: 'nova:weap' })
                    .addComponent(ProjectileDataComponent, {
                        ...getDefaultProjectileWeaponData(),
                        asteroidMiner: c.miner,
                    });
                world.entities.set('proj', proj);

                const serverRock = makeAsteroid('nova:130', new Position(0, 0), new Vector(0, 0));
                serverRock.components.set(ArmorComponent, new Stat({ current: 1_000, max: 1_000, recharge: 0 }));
                world.entities.set('server-rock', serverRock);

                const clientRock = makeAsteroid('nova:130', new Position(0, 0), new Vector(0, 0));
                clientRock.components.set(ArmorComponent, new Stat({ current: 1_000, max: 1_000, recharge: 0 }));

                // Emit through projectile entity without event-level asteroidMiner to verify fallback too
                world.emitNow(DamagedEvent, {
                    damage: rawDamage,
                    damager: 'proj',
                }, ['server-rock']);
                applyOptimisticClientHitDamage(clientRock, rawDamage, 1, shooter, c.miner);

                const serverDelta = 1_000 - serverRock.components.get(ArmorComponent)!.current;
                const clientDelta = 1_000 - clientRock.components.get(ArmorComponent)!.current;
                expect(serverDelta).withContext(`${c.label} server`).toBeCloseTo(c.expectedPerHit, 6);
                expect(clientDelta).withContext(`${c.label} client`).toBeCloseTo(c.expectedPerHit, 6);
                expect(clientDelta).withContext(`${c.label} parity`).toBeCloseTo(serverDelta, 6);
            }
        });

        it('preserves server-replicated ArmorComponent on browser clients and resets ArmorComponent + cargo on AsteroidRecycleSystem', async () => {
            // 1) Browser AsteroidArmorProvider preserves server-replicated max/current
            const { world: browserWorld, bigRock } = await makeCombatAsteroidWorld('ffa_mega');
            browserWorld.resources.set(PlatformResource, 'browser');
            const replicatedComet = makeAsteroid(
                bigRock.id,
                new Position(0, 0),
                new Vector(0, 0),
                true,
                false,
                { commodity: 'Exotic Matter', rarity: 'jackpot' },
            );
            replicatedComet.components.set(ArmorComponent, new Stat({
                current: 1_750,
                max: 2_800,
                recharge: 0,
            }));
            browserWorld.entities.set('browser-comet', replicatedComet);
            await settle(browserWorld);

            const browserArmor = replicatedComet.components.get(ArmorComponent)!;
            expect(browserArmor.max).toBe(2_800);
            expect(browserArmor.current).toBe(1_750);

            // 2) Server AsteroidRecycleSystem re-rolls commodity/rarity and resets HP to full max
            const { world: serverWorld, bigRock: srvRock } = await makeCombatAsteroidWorld('ffa_mega');
            await serverWorld.addPlugin(AsteroidSpawnPlugin);

            const damagedRock = makeAsteroid(
                srvRock.id,
                new Position(ASTEROID_CULL_RADIUS + 3_000, 0),
                new Vector(50, 0), // flying outward past cull radius (5_400 in mega)
                false,
                false,
                { commodity: 'Water Ice', rarity: 'common' },
            );
            damagedRock.components.set(MultiplayerData, { owner: 'server' });
            damagedRock.components.set(AsteroidDataComponent, srvRock);
            damagedRock.components.set(ArmorComponent, new Stat({ current: 12, max: 290, recharge: 0 }));
            damagedRock.components.set(LastAsteroidImpactComponent, {
                impact: 80,
                damage: 100,
                dirX: 1,
                dirY: 0,
                fromExplosion: false,
            });
            serverWorld.entities.set('recycle-rock', damagedRock);

            serverWorld.step();

            const recycledAst = damagedRock.components.get(AsteroidComponent)!;
            const recycledArmor = damagedRock.components.get(ArmorComponent)!;
            const expectedFull = computeAsteroidMaxArmor(srvRock, recycledAst, 'ffa_mega');
            expect(recycledAst.commodity).toBeDefined();
            expect(recycledAst.rarity).toBeDefined();
            expect(recycledArmor.max).toBe(expectedFull);
            expect(recycledArmor.current).toBe(expectedFull);
            expect(damagedRock.components.has(LastAsteroidImpactComponent)).toBeFalse();
        });
    });

    describe('fragment & ore ejection kinematics and pre-rolled drop consistency', () => {
        it('bounds Light Blaster shatter speeds (< 25 u/s fragments, < 18 u/s ores), inherits capped parent velocity, and scales with heavy finishing blows', () => {
            const lightImpact = { impact: 10, damage: 14, dirX: 1, dirY: 0, fromExplosion: false };
            const heavyImpact = { impact: 120, damage: 150, dirX: 1, dirY: 0, fromExplosion: false };
            const blastImpact = { impact: 300, damage: 300, dirX: 1, dirY: 0, fromExplosion: true };

            expect(computeCrackEnergy(lightImpact)).toBeLessThan(0.15);
            expect(computeCrackEnergy(heavyImpact)).toBe(1);
            expect(computeCrackEnergy(blastImpact)).toBe(1);

            const rng = makeMulberry32(42);
            let maxLightFrag = 0;
            let maxLightOre = 0;
            let sumLightFrag = 0;
            let sumHeavyFrag = 0;
            let sumLightOre = 0;
            let sumHeavyOre = 0;

            for (let trial = 0; trial < 30; trial++) {
                const lightFrags = computeFragmentKinematics({
                    parentPosition: { x: 0, y: 0 },
                    parentVelocity: { x: 0, y: 0 },
                    count: 4,
                    lastImpact: lightImpact,
                    applyOffset: true,
                    rng,
                });
                const heavyFrags = computeFragmentKinematics({
                    parentPosition: { x: 0, y: 0 },
                    parentVelocity: { x: 0, y: 0 },
                    count: 4,
                    lastImpact: heavyImpact,
                    applyOffset: true,
                    rng,
                });
                const lightOres = computeOreKinematics({
                    parentPosition: { x: 0, y: 0 },
                    parentVelocity: { x: 0, y: 0 },
                    count: 4,
                    lastImpact: lightImpact,
                    applyOffset: true,
                    rng,
                });
                const heavyOres = computeOreKinematics({
                    parentPosition: { x: 0, y: 0 },
                    parentVelocity: { x: 0, y: 0 },
                    count: 4,
                    lastImpact: heavyImpact,
                    applyOffset: true,
                    rng,
                });

                for (const f of lightFrags) {
                    const spd = Math.hypot(f.velocity.x, f.velocity.y);
                    const off = Math.hypot(f.position.x, f.position.y);
                    maxLightFrag = Math.max(maxLightFrag, spd);
                    sumLightFrag += spd;
                    expect(off).toBeGreaterThanOrEqual(10);
                    expect(off).toBeLessThanOrEqual(14);
                }
                for (const f of heavyFrags) {
                    const spd = Math.hypot(f.velocity.x, f.velocity.y);
                    sumHeavyFrag += spd;
                    expect(spd).toBeLessThanOrEqual(44.0001);
                }
                for (const o of lightOres) {
                    const spd = Math.hypot(o.velocity.x, o.velocity.y);
                    maxLightOre = Math.max(maxLightOre, spd);
                    sumLightOre += spd;
                }
                for (const o of heavyOres) {
                    const spd = Math.hypot(o.velocity.x, o.velocity.y);
                    sumHeavyOre += spd;
                    expect(spd).toBeLessThanOrEqual(34.0001);
                }
            }

            expect(maxLightFrag).toBeLessThan(25);
            expect(maxLightOre).toBeLessThan(18);
            expect(sumHeavyFrag).toBeGreaterThan(sumLightFrag * 1.6);
            expect(sumHeavyOre).toBeGreaterThan(sumLightOre * 1.6);

            // Fast streaking comet inherits capped parent velocity (<= 68 u/s inherited + <= 34 u/s relative)
            const cometOres = computeOreKinematics({
                parentPosition: { x: 0, y: 0 },
                parentVelocity: { x: 240, y: 0 },
                count: 4,
                lastImpact: lightImpact,
                isComet: true,
                applyOffset: true,
                rng: makeMulberry32(7),
            });
            const meanCometOreVx = cometOres.reduce((acc, o) => acc + o.velocity.x, 0) / cometOres.length;
            expect(meanCometOreVx).toBeGreaterThan(55);
            expect(meanCometOreVx).toBeLessThan(85);
            for (const o of cometOres) {
                expect(Math.hypot(o.velocity.x - 68, o.velocity.y)).toBeLessThanOrEqual(34.0001);
            }
        });

        it('drops OreComponent matching pre-rolled commodity/rarity and propagates them to split fragments with isFragment=true', async () => {
            const { world, bigRock } = await makeCombatAsteroidWorld('ffa_mega');

            const preRolledRock = makeAsteroid(
                bigRock.id,
                new Position(500, -200),
                new Vector(40, 0),
                false,
                false,
                { commodity: 'Platinum-Group Metals', rarity: 'rare' },
            );
            preRolledRock.components.set(MultiplayerData, { owner: 'server' });
            world.entities.set('pre-rolled-rock', preRolledRock);

            const finishingShot = new Entity('rail-shot')
                .addComponent(ProjectileComponent, { id: 'nova:rail' })
                .addComponent(MovementStateComponent, {
                    position: new Position(490, -200),
                    velocity: new Vector(900, 0),
                    rotation: new Angle(Math.PI / 2),
                    accelerating: 0,
                    turning: 0,
                    turnBack: false,
                });
            world.entities.set('rail-shot', finishingShot);

            await settle(world);

            // Finish off the rock via DamageSystem so LastAsteroidImpactComponent is recorded
            const lethalDmg: WeaponDamage = {
                shield: 0,
                armor: 5_000,
                ionization: 0,
                ionizationColor: 0,
                passThroughShield: 0,
                knockback: 120,
            };
            world.emitNow(DamagedEvent, { damage: lethalDmg, damager: 'rail-shot' }, ['pre-rolled-rock']);
            expect(preRolledRock.components.get(LastAsteroidImpactComponent)?.impact).toBe(120);
            expect(preRolledRock.components.get(LastAsteroidImpactComponent)?.dirX).toBeCloseTo(1, 5);

            await settle(world, 3);

            expect(world.entities.has('pre-rolled-rock')).toBeFalse();

            const spawnedFragments = [...world.entities.values()]
                .map(e => e.components.get(AsteroidComponent))
                .filter((a): a is NonNullable<typeof a> => a !== undefined);
            const spawnedOres = [...world.entities.values()]
                .map(e => e.components.get(OreComponent))
                .filter((o): o is NonNullable<typeof o> => o !== undefined);

            expect(spawnedFragments.length).toBe(bigRock.fragmentCount);
            for (const frag of spawnedFragments) {
                expect(frag.isFragment).toBeTrue();
                expect(frag.commodity).toBe('Platinum-Group Metals');
                expect(frag.rarity).toBe('rare');
            }
            expect(spawnedOres.length).toBeGreaterThan(0);
            for (const ore of spawnedOres) {
                expect(ore.commodity).toBe('Platinum-Group Metals');
                expect(ore.rarity).toBe('rare');
            }
        });

        it('selects top-half comet hulls, rolls ~65/35 rare/jackpot comets, and calms Alien Guardian and ship salvage ore scatter', async () => {
            const types = [
                { id: 'small', strength: 40, mass: 20 },
                { id: 'med', strength: 90, mass: 50 },
                { id: 'big', strength: 180, mass: 110 },
                { id: 'huge', strength: 300, mass: 180 },
            ];
            const top = selectTopHalfCometTypes(types);
            expect(top.map(t => t.id)).toEqual(['huge', 'big']);

            const rng = makeMulberry32(2026);
            let rareCount = 0;
            let jackpotCount = 0;
            for (let i = 0; i < 400; i++) {
                const roll = rollCometAsteroidCargo(rng);
                if (roll.rarity === 'rare') rareCount++;
                else if (roll.rarity === 'jackpot') jackpotCount++;
            }
            expect(rareCount / 400).toBeGreaterThan(0.55);
            expect(rareCount / 400).toBeLessThan(0.75);
            expect(jackpotCount / 400).toBeGreaterThan(0.25);
            expect(jackpotCount / 400).toBeLessThan(0.45);

            // Alien Guardian ore drops stay within 18-30 u/s
            const guardianWorld = new World('guardian-drop-speed');
            guardianWorld.resources.set(PlatformResource, 'node');
            guardianWorld.resources.set(TimeResource, { time: 5_000, delta_ms: 16, delta_s: 0.016, frame: 0 });
            guardianWorld.resources.set(EntityBudgetResource, createEntityBudget('modern'));
            guardianWorld.addSystem(AlienGuardianDeathSystem);

            const guardian = new Entity('guardian')
                .addComponent(AlienGuardianComponent, { tier: 8, bountyCredits: 150_000, callsign: 'Void Wraith' })
                .addComponent(MovementStateComponent, {
                    position: new Position(5_200, 0),
                    velocity: new Vector(0, 0),
                    rotation: new Angle(0),
                    accelerating: 0,
                    turning: 0,
                    turnBack: false,
                });
            guardianWorld.entities.set('guardian', guardian);
            guardianWorld.emitNow(DeathEvent, guardianWorld.resources.get(TimeResource)!, ['guardian']);

            const guardianOres = [...guardianWorld.entities.values()]
                .filter(e => e.components.has(OreComponent));
            expect(guardianOres.length).toBe(4);
            for (const oreEnt of guardianOres) {
                const spd = oreEnt.components.get(MovementStateComponent)!.velocity.length;
                expect(spd).toBeGreaterThanOrEqual(17.9);
                expect(spd).toBeLessThanOrEqual(30.1);
            }

            // Ship salvage drops calm scatter (14-28 u/s + capped parent ship vel)
            const salvageWorld = new World('salvage-drop-speed');
            salvageWorld.resources.set(PlatformResource, 'node');
            salvageWorld.resources.set(SystemIdResource, CONQUEST_SOL_SYSTEM);
            salvageWorld.resources.set(RealmModeResource, 'ffa_mega');
            salvageWorld.resources.set(TimeResource, { time: 5_000, delta_ms: 16, delta_s: 0.016, frame: 0 });
            salvageWorld.resources.set(EntityBudgetResource, createEntityBudget('modern'));
            salvageWorld.addSystem(ConquestSalvageDropSystem);

            const deadShip = new Entity('dead-ship')
                .addComponent(ShipComponent, { id: 'nova:144' })
                .addComponent(ShipDataComponent, { ...getDefaultShipData(), id: 'nova:144', cost: 120_000 })
                .addComponent(ConquestBotComponent, {
                    callsign: 'Test Bot',
                    mode: 'attack',
                    factionGovt: 128,
                    homeSystem: CONQUEST_SOL_SYSTEM,
                    tier: 2,
                    gatheredCredits: 0,
                    lastModeSwitchAt: 0,
                    upgradePending: false,
                    carriedCargo: [{ commodity: 'Helium-3 Isotope', tons: 6 }],
                })
                .addComponent(MovementStateComponent, {
                    position: new Position(1_000, 0),
                    velocity: new Vector(300, 0), // capped parent inheritance = 45 u/s along +X
                    rotation: new Angle(0),
                    accelerating: 0,
                    turning: 0,
                    turnBack: false,
                });
            salvageWorld.entities.set('dead-ship', deadShip);
            salvageWorld.emitNow(DeathEvent, salvageWorld.resources.get(TimeResource)!, ['dead-ship']);

            const salvageOres = [...salvageWorld.entities.values()]
                .filter(e => e.components.has(OreComponent));
            expect(salvageOres.length).toBeGreaterThanOrEqual(4);
            for (const oreEnt of salvageOres) {
                const v = oreEnt.components.get(MovementStateComponent)!.velocity;
                // Relative speed around capped inherited (45, 0) must stay in [14, 28] u/s
                const relSpeed = Math.hypot(v.x - 45, v.y);
                expect(relSpeed).toBeGreaterThanOrEqual(13.9);
                expect(relSpeed).toBeLessThanOrEqual(28.1);
            }
        });
    });

    describe('contract-boundary regressions', () => {
        it('keeps computeAsteroidMass rotation-invariant across tumble angles via CompositeHull.localBbox', () => {
            const ast = { id: 'nova:130', rarity: 'common' as const };
            const data = { ...getDefaultAsteroidData(), mass: 40 };
            const hull = makeBoxHull(28);

            hull.angle = 0;
            const massAt0 = computeAsteroidMass(ast, data, hull);
            const bboxWidthAt0 = hull.bbox.maxX - hull.bbox.minX;

            hull.angle = Math.PI / 4;
            const bboxWidthAt45 = hull.bbox.maxX - hull.bbox.minX;
            const massAt45 = computeAsteroidMass(ast, data, hull);

            expect(bboxWidthAt45).toBeGreaterThan(bboxWidthAt0 * 1.35);
            expect(massAt45).toBe(massAt0);
        });

        it('skips blow-through at zero crack energy and inverts blow-through direction on negative impact', () => {
            const zeroImpact = { impact: 0, damage: 0, dirX: 1, dirY: 0, fromExplosion: false };
            const noImpactFrags = computeFragmentKinematics({
                parentPosition: { x: 0, y: 0 },
                parentVelocity: { x: 0, y: 0 },
                count: 4,
                lastImpact: undefined,
                applyOffset: true,
                rng: makeMulberry32(12345),
            });
            const zeroEnergyFrags = computeFragmentKinematics({
                parentPosition: { x: 0, y: 0 },
                parentVelocity: { x: 0, y: 0 },
                count: 4,
                lastImpact: zeroImpact,
                applyOffset: true,
                rng: makeMulberry32(12345),
            });
            for (let i = 0; i < 4; i++) {
                expect(zeroEnergyFrags[i]!.velocity.x).toBeCloseTo(noImpactFrags[i]!.velocity.x, 8);
                expect(zeroEnergyFrags[i]!.velocity.y).toBeCloseTo(noImpactFrags[i]!.velocity.y, 8);
            }

            const posPullMeanX = (() => {
                const rng = makeMulberry32(77);
                let sum = 0;
                let n = 0;
                for (let t = 0; t < 20; t++) {
                    const ores = computeOreKinematics({
                        parentPosition: { x: 0, y: 0 },
                        parentVelocity: { x: 0, y: 0 },
                        count: 4,
                        lastImpact: { impact: 120, damage: 40, dirX: 1, dirY: 0, fromExplosion: false },
                        rng,
                    });
                    for (const o of ores) { sum += o.velocity.x; n++; }
                }
                return sum / n;
            })();
            const negPullMeanX = (() => {
                const rng = makeMulberry32(77);
                let sum = 0;
                let n = 0;
                for (let t = 0; t < 20; t++) {
                    const ores = computeOreKinematics({
                        parentPosition: { x: 0, y: 0 },
                        parentVelocity: { x: 0, y: 0 },
                        count: 4,
                        lastImpact: { impact: -120, damage: 40, dirX: 1, dirY: 0, fromExplosion: false },
                        rng,
                    });
                    for (const o of ores) { sum += o.velocity.x; n++; }
                }
                return sum / n;
            })();
            expect(posPullMeanX).toBeGreaterThan(6);
            expect(negPullMeanX).toBeLessThan(-6);
        });

        it('keeps isProjectile target damage at energyFactor=0.5 without asteroidMiner, Arena 1.5x, or seismic_drill on both server and client', async () => {
            const { world } = await makeCombatAsteroidWorld('ffa_mega');
            const arenaState = createInitialPlayerState();
            arenaState.gameMode = 'ffa_mega';
            const shooter = new Entity('pd-shooter')
                .addComponent(PlayerStateComponent, arenaState)
                .addComponent(OutfitsStateComponent, new Map([
                    ['conquest:seismic_drill', { count: 2 }],
                ]));
            world.entities.set('pd-shooter', shooter);

            const makeMissile = (name: string) => new Entity(name)
                .addComponent(ProjectileComponent, { id: 'nova:missile' })
                .addComponent(ArmorComponent, new Stat({ current: 100, max: 100, recharge: 0 }));

            const serverMissile = makeMissile('server-missile');
            const clientMissile = makeMissile('client-missile');
            world.entities.set('server-missile', serverMissile);

            const rawDamage: WeaponDamage = {
                shield: 20,
                armor: 10,
                ionization: 0,
                ionizationColor: 0,
                passThroughShield: 0,
                knockback: 0,
            };

            // Expected for projectile target: 10 + 20 * 0.5 = 20 (NOT 23, NOT *1.5, NOT *4, NOT *10!)
            world.emitNow(DamagedEvent, {
                damage: rawDamage,
                damager: 'pd-shooter',
                asteroidMiner: true,
            }, ['server-missile']);
            applyOptimisticClientHitDamage(clientMissile, rawDamage, 1, shooter, true);

            const serverApplied = 100 - serverMissile.components.get(ArmorComponent)!.current;
            const clientApplied = 100 - clientMissile.components.get(ArmorComponent)!.current;
            expect(serverApplied).toBeCloseTo(20, 6);
            expect(clientApplied).toBeCloseTo(20, 6);
        });

        it('round-trips AsteroidComponent through DeltaMaker and replicates AsteroidRecycleSystem full ArmorComponent to browser even when RealmModeResource is omitted', async () => {
            // Part A: Direct DeltaMaker.getDelta -> DeltaMaker.applyDelta wire round-trip
            const wireWorld = new World('delta-wire-test');
            wireWorld.resources.set(GameDataResource, {
                ids: Promise.resolve({ Asteroid: [] }),
                data: { Asteroid: { get: async () => getDefaultAsteroidData() } },
            } as never);
            wireWorld.resources.set(PlatformResource, 'node');
            wireWorld.resources.set(TimeResource, { time: 0, delta_ms: 16, delta_s: 0.016, frame: 0 });
            wireWorld.resources.set(EntityBudgetResource, createEntityBudget('modern'));
            await wireWorld.addPlugin(DeltaPlugin);
            await wireWorld.addPlugin(AsteroidPlugin);
            const deltaMaker = wireWorld.resources.get(DeltaResource)!;

            const plainSrc = makeAsteroid('nova:128', new Position(0, 0), new Vector(0, 0));
            const plainDelta = deltaMaker.getDelta(plainSrc)!;
            const plainDst = new Entity('plain-dst');
            deltaMaker.applyDelta(plainDst, plainDelta);
            expect(plainDst.components.get(AsteroidComponent)).toEqual(
                plainSrc.components.get(AsteroidComponent),
            );
            expect(plainDst.components.get(AsteroidComponent)?.commodity).toBeUndefined();
            expect(plainDst.components.get(AsteroidComponent)?.rarity).toBeUndefined();

            const richSrc = makeAsteroid(
                'nova:131',
                new Position(0, 0),
                new Vector(0, 0),
                true,
                true,
                { commodity: 'Exotic Matter', rarity: 'jackpot', isFragment: true },
            );
            const richDelta = deltaMaker.getDelta(richSrc)!;
            const richDst = new Entity('rich-dst');
            deltaMaker.applyDelta(richDst, richDelta);
            expect(richDst.components.get(AsteroidComponent)).toEqual(
                richSrc.components.get(AsteroidComponent),
            );
            expect(richDst.components.get(AsteroidComponent)?.commodity).toBe('Exotic Matter');
            expect(richDst.components.get(AsteroidComponent)?.rarity).toBe('jackpot');
            expect(richDst.components.get(AsteroidComponent)?.isFragment).toBeTrue();

            // Part B: Full server -> browser replication on AsteroidRecycleSystem WITHOUT RealmModeResource
            const serverComm = new MockCommunicator('server');
            const clientComm = new MockCommunicator('client');
            const peers = new Map([
                ['server', serverComm],
                ['client', clientComm],
            ]);
            serverComm.mockPeers = peers;
            clientComm.mockPeers = peers;
            serverComm.peers.current.next(new Set(peers.keys()));
            clientComm.peers.current.next(new Set(peers.keys()));

            const bigRock = {
                ...getDefaultAsteroidData(),
                id: 'nova:131',
                name: 'Metal Huge',
                strength: 200,
                mass: 120,
                prevalence: 25,
                yield: { commodity: 'metal', quantity: 10 },
            };
            const gameData = {
                ids: Promise.resolve({ Asteroid: [bigRock.id] }),
                data: {
                    System: { get: async () => ({ asteroidDensity: 0 }) },
                    Asteroid: { get: async () => bigRock },
                },
            };

            const setupNetWorld = async (name: string, platform: 'node' | 'browser', comm: MockCommunicator) => {
                const w = new World(name);
                // Deliberately OMIT RealmModeResource to verify Arena player fallback!
                w.resources.set(GameDataResource, gameData as never);
                w.resources.set(SystemIdResource, CONQUEST_SOL_SYSTEM);
                w.resources.set(PlatformResource, platform);
                w.resources.set(TimeResource, { time: 1_000, delta_ms: 16, delta_s: 0.016, frame: 0 });
                w.resources.set(EntityBudgetResource, createEntityBudget('modern'));
                await w.addPlugin(multiplayer(comm));
                await w.addPlugin(HealthPlugin);
                await w.addPlugin(AsteroidPlugin);
                if (platform === 'node') {
                    await w.addPlugin(AsteroidSpawnPlugin);
                }
                return w;
            };

            const server = await setupNetWorld('recycle-server', 'node', serverComm);
            const browser = await setupNetWorld('recycle-browser', 'browser', clientComm);

            // Add a Conquest player so hasConquest=true even without RealmModeResource
            const pState = createInitialPlayerState();
            pState.gameMode = 'conquest';
            const playerEnt = new Entity('pilot')
                .addComponent(PlayerStateComponent, pState)
                .addComponent(MultiplayerData, { owner: 'client' })
                .addComponent(MovementStateComponent, {
                    position: new Position(0, 0),
                    velocity: new Vector(0, 0),
                    rotation: new Angle(0),
                    accelerating: 0,
                    turning: 0,
                    turnBack: false,
                });
            server.entities.set('pilot', playerEnt);

            const rock = makeAsteroid(
                bigRock.id,
                new Position(500, 0),
                new Vector(0, 0),
                false,
                false,
                { commodity: 'Refined Metal', rarity: 'industrial' },
            );
            rock.components.set(MultiplayerData, { owner: 'server' });
            server.entities.set('net-rock', rock);

            for (let i = 0; i < 8; i++) {
                server.step();
                await Promise.resolve();
                browser.step();
                await Promise.resolve();
            }

            const initialArenaMax = computeAsteroidMaxArmor(
                bigRock,
                rock.components.get(AsteroidComponent)!,
                'conquest',
            );
            // Must NOT drop to Story HP (270) even without RealmModeResource!
            expect(rock.components.get(ArmorComponent)!.max).toBe(initialArenaMax);
            const browserRock = browser.entities.get('net-rock')!;
            expect(browserRock).toBeDefined();
            expect(browserRock.components.get(ArmorComponent)!.max).toBe(initialArenaMax);
            expect(browserRock.components.get(ArmorComponent)!.current).toBe(initialArenaMax);

            // Client applies local optimistic damage while server armor stays full
            applyOptimisticClientHitDamage(
                browserRock,
                { shield: 0, armor: 120, ionization: 0, ionizationColor: 0, passThroughShield: 0, knockback: 0 },
                1,
            );
            expect(browserRock.components.get(ArmorComponent)!.current).toBeLessThan(initialArenaMax);

            // Push rock past cull radius moving outward so AsteroidRecycleSystem recycles it
            const srvMov = rock.components.get(MovementStateComponent)!;
            srvMov.position = new Position(ASTEROID_CULL_RADIUS + 1_200, 0);
            srvMov.velocity = new Vector(60, 0);

            for (let i = 0; i < 8; i++) {
                server.step();
                await Promise.resolve();
                browser.step();
                await Promise.resolve();
            }

            const recycledAst = rock.components.get(AsteroidComponent)!;
            const expectedRecycledMax = computeAsteroidMaxArmor(bigRock, recycledAst, 'conquest');
            expect(rock.components.get(ArmorComponent)!.max).toBe(expectedRecycledMax);
            expect(rock.components.get(ArmorComponent)!.current).toBe(expectedRecycledMax);
            // Browser MUST receive full ArmorComponent reset (clearing stale optimistic damage!)
            expect(browserRock.components.get(AsteroidComponent)?.commodity).toBe(recycledAst.commodity);
            expect(browserRock.components.get(AsteroidComponent)?.rarity).toBe(recycledAst.rarity);
            expect(browserRock.components.get(ArmorComponent)!.max).toBe(expectedRecycledMax);
            expect(browserRock.components.get(ArmorComponent)!.current).toBe(expectedRecycledMax);
        });

        it('propagates asteroidMiner through BlastCollisionSystem and BeamCollisionSystem, keeps ship knockback uncapped, and preserves lethal LastAsteroidImpact on same-tick post-death hits', async () => {
            const { world, smallRock } = await makeCombatAsteroidWorld('story');
            await world.addPlugin(FireWeaponPlugin);
            await world.addPlugin(BlastPlugin);
            await world.addPlugin(BeamPlugin);

            // 1) BlastCollisionSystem with BlastAsteroidMinerComponent applies x10 bonus, radial knockback, and fromExplosion=true
            const blastTarget = makeAsteroid(smallRock.id, new Position(100, 0), new Vector(0, 0));
            blastTarget.components.set(MultiplayerData, { owner: 'server' });
            world.entities.set('blast-rock', blastTarget);

            const beamRock = makeAsteroid(smallRock.id, new Position(0, -100), new Vector(0, 0));
            beamRock.components.set(MultiplayerData, { owner: 'server' });
            world.entities.set('beam-rock', beamRock);

            // Settle AsteroidDataProvider, AsteroidArmorProvider, and AsteroidMovementPhysicsProvider first
            await settle(world, 4);
            blastTarget.components.set(ArmorComponent, new Stat({ current: 1_000, max: 1_000, recharge: 0 }));
            beamRock.components.set(ArmorComponent, new Stat({ current: 1_000, max: 1_000, recharge: 0 }));

            const blastEntity = new Entity('mining-blast')
                .addComponent(BlastDamageComponent, {
                    shield: 20,
                    armor: 10,
                    ionization: 0,
                    ionizationColor: 0,
                    passThroughShield: 0,
                    knockback: 32767,
                })
                .addComponent(BlastAsteroidMinerComponent, true)
                .addComponent(MovementStateComponent, {
                    position: new Position(50, 0),
                    velocity: new Vector(0, 0),
                    rotation: new Angle(0),
                    accelerating: 0,
                    turning: 0,
                    turnBack: false,
                });
            world.entities.set('mining-blast', blastEntity);

            world.emitNow(CollisionEvent, { other: 'blast-rock', initiator: true }, ['mining-blast']);
            // Story x10 mining bonus: (10 + 20 * 0.65) * 10 = 230
            expect(1_000 - blastTarget.components.get(ArmorComponent)!.current).toBeCloseTo(230, 6);
            // Radial blast knockback along +X clamped to 26 u/s for rock
            expect(blastTarget.components.get(MovementStateComponent)!.velocity.x).toBeCloseTo(26, 6);
            expect(blastTarget.components.get(LastAsteroidImpactComponent)?.fromExplosion).toBeTrue();
            expect(blastTarget.components.get(LastAsteroidImpactComponent)?.dirX).toBeCloseTo(1, 6);

            // 2) BeamCollisionSystem with asteroidMiner applies x10 bonus on both server & browser and rotation knockback on asteroid
            const beamData = {
                ...getDefaultBeamWeaponData(),
                id: 'nova:mining-beam',
                shotDuration: 1_000,
                asteroidMiner: true,
                damage: {
                    shield: 20,
                    armor: 10,
                    ionization: 0,
                    ionizationColor: 0,
                    passThroughShield: 0,
                    knockback: 120,
                },
            };

            const time = world.resources.get(TimeResource)!;
            time.time = 20_000;
            time.delta_ms = 50; // scale = 50 * 30 / 1000 = 1.5
            const beamUuid = loggedShotEntityId('beam-shooter', 1);
            const beamEntity = new Entity('mining-beam')
                .addComponent(BeamDataComponent, beamData)
                .addComponent(BeamStateComponent, { inaccuracy: 0, length: 200 })
                .addComponent(CreateTime, 20_000)
                .addComponent(MovementStateComponent, {
                    position: new Position(0, 0),
                    velocity: new Vector(0, 0),
                    rotation: new Angle(0), // pointing -Y
                    accelerating: 0,
                    turning: 0,
                    turnBack: false,
                });
            world.entities.set(beamUuid, beamEntity);

            world.emitNow(CollisionEvent, { other: 'beam-rock', initiator: true }, [beamUuid]);
            // Server: scale=1.5 * (10 + 20*0.65)*10 = 1.5 * 230 = 345
            const serverBeamDmg = 1_000 - beamRock.components.get(ArmorComponent)!.current;
            expect(serverBeamDmg).toBeCloseTo(345, 6);
            // Beam rotation knockback along -Y (angle 0)
            expect(beamRock.components.get(MovementStateComponent)!.velocity.y).toBeLessThan(-1);
            expect(beamRock.components.get(MovementStateComponent)!.velocity.x).toBeCloseTo(0, 6);

            // Browser BeamCollisionSystem optimistic damage matches server 100%
            const browserWorld = new World('beam-browser-test');
            browserWorld.resources.set(PlatformResource, 'browser');
            browserWorld.resources.set(TimeResource, { time: 20_000, delta_ms: 50, delta_s: 0.05, frame: 0 });
            browserWorld.resources.set(EntityBudgetResource, createEntityBudget('modern'));
            browserWorld.resources.set(GameDataResource, world.resources.get(GameDataResource)!);
            await browserWorld.addPlugin(DeltaPlugin);
            await browserWorld.addPlugin(FireWeaponPlugin);
            await browserWorld.addPlugin(BeamPlugin);

            const browserRock = makeAsteroid(smallRock.id, new Position(0, -100), new Vector(0, 0));
            browserRock.components.set(MultiplayerData, { owner: 'server' });
            browserRock.components.set(ArmorComponent, new Stat({ current: 1_000, max: 1_000, recharge: 0 }));
            browserWorld.entities.set('beam-rock', browserRock);
            browserWorld.entities.set(beamUuid, beamEntity);

            browserWorld.emitNow(CollisionEvent, { other: 'beam-rock', initiator: true }, [beamUuid]);
            const clientBeamDmg = 1_000 - browserRock.components.get(ArmorComponent)!.current;
            expect(clientBeamDmg).toBeCloseTo(serverBeamDmg, 6);

            // 3) Ship knockback stays uncapped (NOT clamped to 26 u/s!)
            const ship = new Entity('test-ship')
                .addComponent(ShipComponent, { id: 'nova:128' })
                .addComponent(ShipPhysicsComponent, { ...getDefaultShipData().physics, mass: 100 })
                .addComponent(MovementPhysicsComponent, {
                    acceleration: 0,
                    maxVelocity: 500,
                    turnRate: 0,
                    movementType: MovementType.INERTIAL,
                })
                .addComponent(MovementStateComponent, {
                    position: new Position(0, 0),
                    velocity: new Vector(0, 0),
                    rotation: new Angle(0),
                    accelerating: 0,
                    turning: 0,
                    turnBack: false,
                })
                .addComponent(ArmorComponent, new Stat({ current: 500, max: 500, recharge: 0 }));
            world.entities.set('test-ship', ship);

            const heavyShot = new Entity('heavy-ship-shot')
                .addComponent(ProjectileComponent, { id: 'nova:heavy' })
                .addComponent(MovementStateComponent, {
                    position: new Position(0, 0),
                    velocity: new Vector(800, 0),
                    rotation: new Angle(Math.PI / 2),
                    accelerating: 0,
                    turning: 0,
                    turnBack: false,
                });
            world.entities.set('heavy-ship-shot', heavyShot);

            world.emitNow(DamagedEvent, {
                damage: { shield: 0, armor: 10, ionization: 0, ionizationColor: 0, passThroughShield: 0, knockback: 2_000 },
                damager: 'heavy-ship-shot',
            }, ['test-ship']);
            // 2000 / 100 * 5 = 100 u/s (uncapped!)
            expect(ship.components.get(MovementStateComponent)!.velocity.x).toBeCloseTo(100, 6);

            // 4) Lethal hit followed by post-death same-tick hit preserves lethal LastAsteroidImpactComponent
            const dyingRock = makeAsteroid(smallRock.id, new Position(300, 0), new Vector(0, 0));
            dyingRock.components.set(MultiplayerData, { owner: 'server' });
            dyingRock.components.set(ArmorComponent, new Stat({ current: 50, max: 50, recharge: 0 }));
            world.entities.set('dying-rock', dyingRock);

            const strayShot = new Entity('stray-shot')
                .addComponent(ProjectileComponent, { id: 'nova:stray' })
                .addComponent(MovementStateComponent, {
                    position: new Position(310, 0),
                    velocity: new Vector(-500, 0),
                    rotation: new Angle(-Math.PI / 2),
                    accelerating: 0,
                    turning: 0,
                    turnBack: false,
                });
            world.entities.set('stray-shot', strayShot);

            // Lethal hit 1 (+X, impact 120, armor 200) drops armor to 0
            world.emitNow(DamagedEvent, {
                damage: { shield: 0, armor: 200, ionization: 0, ionizationColor: 0, passThroughShield: 0, knockback: 120 },
                damager: 'heavy-ship-shot',
            }, ['dying-rock']);
            expect(dyingRock.components.get(ArmorComponent)!.current).toBe(0);

            // Same-tick stray hit 2 (-X, impact 10, armor 5) MUST NOT overwrite lethal impact!
            world.emitNow(DamagedEvent, {
                damage: { shield: 0, armor: 5, ionization: 0, ionizationColor: 0, passThroughShield: 0, knockback: 10 },
                damager: 'stray-shot',
            }, ['dying-rock']);

            const recorded = dyingRock.components.get(LastAsteroidImpactComponent);
            expect(recorded?.impact).toBe(120);
            expect(recorded?.dirX).toBeCloseTo(1, 6);
            expect(recorded?.damage).toBeGreaterThanOrEqual(200);
        });

        it('filters prevalence=0 roid types out of MegaSystemGravityAndSwarmSystem slingshot clusters when positive-prevalence types exist', async () => {
            const world = new World('swarm-prevalence-test');
            const zeroPrev = {
                ...getDefaultAsteroidData(),
                id: 'nova:140',
                name: 'Fragment Only',
                prevalence: 0,
                strength: 500,
                mass: 300,
                yield: { commodity: 'metal', quantity: 5 },
            };
            const positivePrev = {
                ...getDefaultAsteroidData(),
                id: 'nova:141',
                name: 'Belt Rock',
                prevalence: 25,
                strength: 120,
                mass: 80,
                yield: { commodity: 'metal', quantity: 5 },
            };
            const map = new Map([
                [zeroPrev.id, zeroPrev],
                [positivePrev.id, positivePrev],
            ]);
            world.resources.set(GameDataResource, {
                ids: Promise.resolve({ Asteroid: [...map.keys()] }),
                data: {
                    Asteroid: { get: async (id: string) => map.get(id)! },
                    Ship: { get: async () => getDefaultShipData(), getCached: () => undefined },
                    Outfit: { get: async () => undefined },
                    Weapon: { get: async () => undefined },
                },
            } as never);
            world.resources.set(PlatformResource, 'node');
            world.resources.set(RealmModeResource, 'ffa_mega');
            const time = { time: 1_000, delta_ms: 16, delta_s: 0.016, frame: 0 };
            world.resources.set(TimeResource, time);
            world.resources.set(EntityBudgetResource, createEntityBudget('modern'));
            await world.addPlugin(DeltaPlugin);
            await world.addPlugin(MegaSystemPlugin);

            // Step 1 schedules nextSlingshotSwarmAt (+50s) and triggers async asteroid spec preload
            world.step();
            await new Promise(resolve => setTimeout(resolve, 10));

            // Advance past first swarm trigger
            time.time += 55_000;
            world.step();

            const spawnedAsteroids = [...world.entities.values()]
                .map(e => e.components.get(AsteroidComponent))
                .filter((a): a is NonNullable<typeof a> => a !== undefined);
            expect(spawnedAsteroids.length).toBeGreaterThanOrEqual(2);
            expect(spawnedAsteroids.every(a => a.id === positivePrev.id)).toBeTrue();
        });
    });
});
