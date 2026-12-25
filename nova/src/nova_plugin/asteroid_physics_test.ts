import 'jasmine';
import * as SAT from 'sat';
import { getDefaultAsteroidData } from 'novadatainterface/AsteroidData';
import { getDefaultShipData } from 'novadatainterface/ShipData';
import { getDefaultProjectileWeaponData, WeaponDamage } from 'novadatainterface/WeaponData';
import { Angle } from 'nova_ecs/datatypes/angle';
import { Position } from 'nova_ecs/datatypes/position';
import { Vector } from 'nova_ecs/datatypes/vector';
import { Entity } from 'nova_ecs/entity';
import { DeltaPlugin } from 'nova_ecs/plugins/delta_plugin';
import { MovementStateComponent } from 'nova_ecs/plugins/movement_plugin';
import { MultiplayerData } from 'nova_ecs/plugins/multiplayer_plugin';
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
import { CompositeHull, HitboxHullComponent } from './collisions_plugin';
import { CONQUEST_SOL_SYSTEM, ConquestBotComponent } from './conquest_config';
import { ConquestSalvageDropSystem } from './conquest/salvage';
import {
    applyOptimisticClientHitDamage,
    DamagedEvent,
    DeathEvent,
    DeathPlugin,
} from './death_plugin';
import { createEntityBudget, EntityBudgetResource } from './entity_budget';
import { GameDataResource } from './game_data_resource';
import { ArmorComponent } from './health_plugin';
import {
    AlienGuardianComponent,
    AlienGuardianDeathSystem,
} from './mega_system_plugin';
import { OutfitsStateComponent } from './outfit_plugin';
import { PlatformResource } from './platform_plugin';
import { createInitialPlayerState, PlayerStateComponent } from './player_state';
import { SourceComponent } from './fire_weapon_plugin';
import { ProjectileComponent, ProjectileDataComponent } from './projectile_data';
import { RealmModeResource } from './realm';
import { ShipComponent, ShipDataComponent } from './ship_plugin';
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
});
