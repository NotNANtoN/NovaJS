import 'jasmine';
import * as SAT from 'sat';
import { getDefaultGovtData } from 'novadatainterface/GovtData';
import { getDefaultJunkData } from 'novadatainterface/JunkData';
import { getDefaultOutfitData } from 'novadatainterface/OutfitData';
import { getDefaultPlanetData } from 'novadatainterface/PlanetData';
import { getDefaultShipData } from 'novadatainterface/ShipData';
import {
    getDefaultBayWeaponData,
    getDefaultBeamAnimation,
    getDefaultBeamWeaponData,
    getDefaultProjectileWeaponData,
} from 'novadatainterface/WeaponData';
import { MockGameData } from 'novadatainterface/MockGameData';
import { AsyncSystemResource } from 'nova_ecs/async_system';
import { Angle } from 'nova_ecs/datatypes/angle';
import { BOUNDARY, Position } from 'nova_ecs/datatypes/position';
import { Vector } from 'nova_ecs/datatypes/vector';
import { Entity } from 'nova_ecs/entity';
import { DeltaPlugin } from 'nova_ecs/plugins/delta_plugin';
import {
    MovementPhysicsComponent,
    MovementPlugin,
    MovementStateComponent,
    MovementType,
} from 'nova_ecs/plugins/movement_plugin';
import { MultiplayerData } from 'nova_ecs/plugins/multiplayer_plugin';
import { TimeResource } from 'nova_ecs/plugins/time_plugin';
import { World } from 'nova_ecs/world';
import {
    ArenaProtectionStateResource,
    createArenaProtectionState,
    markArenaShipSpawned,
} from './arena_protection_component';
import { BayPlugin } from './bay_plugin';
import { BeamDataComponent, BeamPlugin, BeamStateComponent } from './beam_plugin';
import { BoardingNoticeComponent } from './boarding_notice';
import {
    CloakDeviceComponent,
    CloakingPlugin,
    CloakStateComponent,
} from './cloaking_plugin';
import { CollisionVulnerabilityComponent } from './collision_interaction';
import {
    CompositeHull,
    HitboxHullComponent,
    HurtboxHullComponent,
    CollisionsPlugin,
} from './collisions_plugin';
import {
    CONQUEST_FRONTIER_SYSTEM,
    CONQUEST_SOL_SYSTEM,
    ConquestBotComponent,
    FEDERATION_GOVT,
} from './conquest_config';
import { resolveConquestSystemPlanets } from './conquest/runtime';
import {
    DamagedEvent,
    DeathPlugin,
    DisabledComponent,
} from './death_plugin';
import { DisabledPlugin } from './disabled_plugin';
import {
    DemandTributeRequestComponent,
    DominationOutcomeComponent,
    DominationPlugin,
    MercyOutcomeComponent,
    MercyRequestComponent,
} from './domination_plugin';
import { EntityBudgetResource, createEntityBudget } from './entity_budget';
import {
    EscortOrderComponent,
    EscortPlugin,
    EscortRosterComponent,
    HiredEscortComponent,
} from './escort_plugin';
import { ExternalImpulseComponent, ExternalImpulsePlugin } from './external_impulse';
import { CONTINUOUS_BEAM_MIN_RELOAD_MS, resolveEffectiveReloadMs } from './fire_cadence';
import { FireWeaponPlugin, WeaponEntries } from './fire_weapon_plugin';
import { GameDataResource } from './game_data_resource';
import { ArmorComponent, ShieldComponent } from './health_plugin';
import {
    JumpPlugin,
    JumpRefusedEvent,
    JumpRouteComponent,
    JumpStateComponent,
    NpcJumpLifecycleSystem,
} from './jump_plugin';
import { LandingStateComponent } from './landing_state';
import { AlienGuardianComponent, MegaSystemPlugin } from './mega_system_plugin';
import {
    ChooseRandomTargetComponent,
    GovtComponent,
    NpcAIComponent,
    NpcCombatRoleComponent,
} from './npc_components';
import { createProvocationState, ProvocationResource } from './npc_hostility';
import { NpcPlugin } from './npc_plugin';
import { OutfitsStateComponent } from './outfit_plugin';
import { PlanetDataComponent } from './planet_plugin';
import { PlatformResource } from './platform_plugin';
import { PlayerShipSelector } from './player_ship_plugin';
import { createInitialPlayerState, PlayerStateComponent } from './player_state';
import { ProjectileCollisionSystem, ProjectilePlugin } from './projectile_plugin';
import { ProjectileDataComponent } from './projectile_data';
import { RealmModeResource } from './realm';
import { initiateShipJump } from './ship_actions';
import { ShipComponent, ShipDataComponent, ShipPlugin, ShipStatFloorComponent } from './ship_plugin';
import { Stat } from './stat';
import { SystemIdResource } from './system_id_resource';
import { TargetComponent } from './target_component';
import { NpcWeaponAmmoComponent, WeaponPlugin } from './weapon_plugin';
import { WeaponsStateComponent } from './weapons_state';
import { CreateTime } from './create_time';
import { CollisionEvent } from './collision_interaction';

function movAt(x: number, y: number, vx = 0, vy = 0, rot = 0) {
    return {
        position: new Position(x, y),
        velocity: new Vector(vx, vy),
        rotation: new Angle(rot),
        accelerating: 0,
        turning: 0,
        turnBack: false,
    };
}

describe('Track 1 gameplay, combat, AI, and mega-system regression fixes', () => {
    it('restores MovementPhysics after a disabled ship is repaired (Item 2)', async () => {
        const world = new World('disabled-restore-test');
        world.resources.set(TimeResource, { time: 0, delta_ms: 100, delta_s: 0.1, frame: 0 });
        world.resources.set(PlatformResource, 'node');
        await world.addPlugin(DeltaPlugin);
        await world.addPlugin(MovementPlugin);
        await world.addPlugin(DeathPlugin);
        await world.addPlugin(DisabledPlugin);

        const ship = new Entity('ship')
            .addComponent(ShipComponent, { id: 'nova:128' })
            .addComponent(ShipDataComponent, { ...getDefaultShipData(), deathDelay: 1 })
            .addComponent(MultiplayerData, { owner: 'server' })
            .addComponent(ArmorComponent, new Stat({ current: 40, max: 100, recharge: 0 }))
            .addComponent(MovementStateComponent, movAt(0, 0, 10, 0, 0))
            .addComponent(MovementPhysicsComponent, {
                acceleration: 150,
                maxVelocity: 300,
                movementType: MovementType.INERTIALESS,
                turnRate: 3.5,
            });
        world.entities.set('ship', ship);

        world.emitNow(DamagedEvent, {
            damage: { shield: 0, armor: 15, ionization: 0, ionizationColor: 0, passThroughShield: 1, knockback: 0 },
            damager: 'attacker',
        }, ['ship']);
        expect(ship.components.get(DisabledComponent)).toBeTrue();
        expect(ship.components.get(MovementPhysicsComponent)!.acceleration).toBe(0);
        expect(ship.components.get(MovementPhysicsComponent)!.turnRate).toBe(0);

        // Repair the hull to full armor -> physics must be restored completely!
        ship.components.get(ArmorComponent)!.current = 100;
        world.step();

        expect(ship.components.has(DisabledComponent)).toBeFalse();
        const restored = ship.components.get(MovementPhysicsComponent)!;
        expect(restored.acceleration).toBe(150);
        expect(restored.turnRate).toBe(3.5);
        expect(restored.movementType).toBe(MovementType.INERTIALESS);

        // Ship can actually accelerate again on the next step.
        const mov = ship.components.get(MovementStateComponent)!;
        mov.accelerating = 1;
        world.step();
        expect(mov.velocity.length).toBeGreaterThan(10);
    });

    it('clamps continuous 0ms-reload beams consistently via resolveEffectiveReloadMs (Item 3)', () => {
        expect(resolveEffectiveReloadMs({ type: 'BeamWeaponData', reload: 0, shotDuration: 1000 / 30 }))
            .toBeCloseTo(CONTINUOUS_BEAM_MIN_RELOAD_MS, 5);
        expect(resolveEffectiveReloadMs({ type: 'BeamWeaponData', reload: 0, shotDuration: 200 }))
            .toBe(200);
        expect(resolveEffectiveReloadMs({ type: 'BeamWeaponData', reload: 0, shotDuration: 0 }))
            .toBeCloseTo(CONTINUOUS_BEAM_MIN_RELOAD_MS, 5);
        expect(resolveEffectiveReloadMs({ type: 'BeamWeaponData', reload: 150, shotDuration: 33 }))
            .toBe(150);
        expect(resolveEffectiveReloadMs({ type: 'ProjectileWeaponData', reload: 0, shotDuration: 33 }))
            .toBe(0);
    });

    it('preserves Alien Guardian boss shield/armor floors across async ShipPhysicsProvider (Item 4)', async () => {
        const gameData = new MockGameData();
        const weakAlienHull = {
            ...getDefaultShipData(),
            id: 'nova:168',
            name: 'Wraith Adult',
            physics: {
                ...getDefaultShipData().physics,
                shield: 300,
                armor: 200,
                shieldRecharge: 5,
                armorRecharge: 1,
            },
            outfits: {},
        };
        gameData.data.Ship.map.set('nova:168', weakAlienHull);

        const world = new World('guardian-floor-test');
        world.resources.set(GameDataResource, gameData);
        world.resources.set(PlatformResource, 'node');
        await world.addPlugin(DeltaPlugin);
        await world.addPlugin(ShipPlugin);

        const guardian = new Entity('guardian')
            .addComponent(ShipComponent, { id: 'nova:168' })
            .addComponent(ShipStatFloorComponent, {
                shield: 1_800,
                armor: 1_200,
                shieldRecharge: 18,
                armorRecharge: 4,
            });
        world.entities.set('guardian', guardian);

        for (let i = 0; i < 4; i++) {
            world.step();
            await world.resources.get(AsyncSystemResource)?.done;
        }

        expect(guardian.components.get(ShieldComponent)!.max).toBeGreaterThanOrEqual(1_800);
        expect(guardian.components.get(ArmorComponent)!.max).toBeGreaterThanOrEqual(1_200);
        expect(guardian.components.get(ShieldComponent)!.recharge).toBeGreaterThanOrEqual(18);
        expect(guardian.components.get(ArmorComponent)!.recharge).toBeGreaterThanOrEqual(4);
    });

    it('routes ffa_mega solar gravity for human players through authorExternalImpulse (Item 4)', async () => {
        const world = new World('mega-gravity-impulse-test');
        world.resources.set(GameDataResource, new MockGameData());
        world.resources.set(PlatformResource, 'node');
        world.resources.set(RealmModeResource, 'ffa_mega');
        world.resources.set(TimeResource, { time: 1_000, delta_ms: 16, delta_s: 0.016, frame: 1 });
        world.resources.set(EntityBudgetResource, createEntityBudget('modern'));
        await world.addPlugin(DeltaPlugin);
        await world.addPlugin(ExternalImpulsePlugin);
        await world.addPlugin(MegaSystemPlugin);

        const state = createInitialPlayerState();
        state.gameMode = 'ffa_mega';
        // Place human player inside 850u solar gravity zone (at x = 500, y = 0).
        const player = new Entity('player')
            .addComponent(ShipComponent, { id: 'nova:128' })
            .addComponent(PlayerStateComponent, state)
            .addComponent(MultiplayerData, { owner: 'peer-1' })
            .addComponent(MovementStateComponent, movAt(500, 0, 0, 0, 0));
        world.entities.set('player', player);

        world.step();

        const ext = player.components.get(ExternalImpulseComponent);
        expect(ext).toBeDefined();
        expect(ext!.impulses.length).toBe(1);
        expect(ext!.impulses[0]!.owner).toBe('peer-1');
        // Pulls inward toward (0, 0), so x impulse is negative.
        expect(ext!.impulses[0]!.x).toBeLessThan(0);
    });

    it('rejects ffa_mega, disabled, and landing jumps and returns fresh arrays from resolveConquestSystemPlanets (Item 5)', async () => {
        const gameData = new MockGameData();
        const planetA = new Entity('pA');
        const planetB = new Entity('pB');
        const list1 = resolveConquestSystemPlanets(gameData, CONQUEST_SOL_SYSTEM, [
            [planetA.uuid, movAt(100, 0), { id: 'nova:128', name: 'Earth', inhabited: true, canLand: true }],
        ]);
        const list2 = resolveConquestSystemPlanets(gameData, CONQUEST_SOL_SYSTEM, [
            [planetB.uuid, movAt(900, 0), { id: 'nova:129', name: 'Mars', inhabited: true, canLand: true }],
        ]);
        expect(list1).not.toBe(list2);
        expect(list1[0]!.id).toBe('nova:128');
        expect(list2[0]!.id).toBe('nova:129');

        // initiateShipJump rejects ffa_mega, DisabledComponent, and LandingStateComponent.
        const ship = new Entity('bot');
        expect(initiateShipJump(ship, CONQUEST_SOL_SYSTEM, CONQUEST_FRONTIER_SYSTEM, 1_000, false, 'ffa_mega'))
            .toBeFalse();
        expect(ship.components.has(JumpStateComponent)).toBeFalse();

        ship.components.set(DisabledComponent, true);
        expect(initiateShipJump(ship, CONQUEST_SOL_SYSTEM, CONQUEST_FRONTIER_SYSTEM, 1_000)).toBeFalse();
        ship.components.delete(DisabledComponent);

        ship.components.set(LandingStateComponent, {
            phase: 'descending' as const,
            planetId: 'nova:128',
            planetUuid: 'pA',
            planetX: 0,
            planetY: 0,
            startX: 50,
            startY: 0,
            elapsedMs: 0,
            durationMs: 1_000,
            startedAt: 1_000,
        });
        expect(initiateShipJump(ship, CONQUEST_SOL_SYSTEM, CONQUEST_FRONTIER_SYSTEM, 1_000)).toBeFalse();
        ship.components.delete(LandingStateComponent);

        // NpcJumpLifecycleSystem cancels any jump in ffa_mega.
        const world = new World('mega-bot-jump-cancel');
        world.resources.set(PlatformResource, 'node');
        world.resources.set(RealmModeResource, 'ffa_mega');
        world.resources.set(TimeResource, { time: 2_000, delta_ms: 16, delta_s: 0.016, frame: 1 });
        world.addSystem(NpcJumpLifecycleSystem);

        const bot = new Entity('bot')
            .addComponent(NpcAIComponent, undefined)
            .addComponent(MultiplayerData, { owner: 'server' })
            .addComponent(MovementStateComponent, movAt(5_000, 0))
            .addComponent(MovementPhysicsComponent, {
                acceleration: 100,
                maxVelocity: 200,
                turnRate: 2,
                movementType: MovementType.INERTIAL,
            })
            .addComponent(JumpStateComponent, {
                from: CONQUEST_SOL_SYSTEM,
                to: CONQUEST_FRONTIER_SYSTEM,
                phase: 'departing',
                phaseStartedAt: 1_000,
                transitionAt: 2_000,
                requiresAdjacency: false,
            });
        world.entities.set('bot', bot);
        world.step();

        expect(bot.components.has(JumpStateComponent)).toBeFalse();
        expect(world.entities.has('bot')).toBeTrue();
    });

    it('prevents escorts from shooting Conquest teammates, defends against hostile humans, honors formation mode, and wraps leash (Item 6)', async () => {
        const world = new World('escort-fixes-test');
        world.resources.set(PlatformResource, 'node');
        world.resources.set(GameDataResource, new MockGameData());
        const time = { time: 1_000, delta_ms: 16, delta_s: 0.016, frame: 1 };
        world.resources.set(TimeResource, time);
        await world.addPlugin(DeltaPlugin);
        await world.addPlugin(EscortPlugin);

        const ownerState = createInitialPlayerState();
        ownerState.gameMode = 'conquest';
        ownerState.conquestFaction = 'federation';
        ownerState.escorts = [{ id: 'c1', shipId: 'nova:128', dailyPay: 0 }];

        const allyState = createInitialPlayerState();
        allyState.gameMode = 'conquest';
        allyState.conquestFaction = 'federation';

        const enemyHumanState = createInitialPlayerState();
        enemyHumanState.gameMode = 'conquest';
        enemyHumanState.conquestFaction = 'auroran';

        // Put owner near +BOUNDARY and hostile human near -BOUNDARY (wrapped distance = 100u!)
        const owner = new Entity('owner')
            .addComponent(ShipComponent, { id: 'nova:141' })
            .addComponent(PlayerStateComponent, ownerState)
            .addComponent(EscortRosterComponent, {
                contracts: [{ id: 'c1', shipId: 'nova:128', dailyPay: 0 }],
            })
            .addComponent(TargetComponent, { target: 'ally-human' })
            .addComponent(MovementStateComponent, movAt(BOUNDARY - 50, 0))
            .addComponent(MultiplayerData, { owner: 'peer-owner' });

        const escort = new Entity('escort')
            .addComponent(ShipComponent, { id: 'nova:128' })
            .addComponent(HiredEscortComponent, { ownerUuid: 'owner', contractId: 'c1', slot: 0 })
            .addComponent(TargetComponent, { target: undefined })
            .addComponent(MovementStateComponent, movAt(BOUNDARY - 70, 0))
            .addComponent(MultiplayerData, { owner: 'server' });

        const allyHuman = new Entity('ally-human')
            .addComponent(ShipComponent, { id: 'nova:141' })
            .addComponent(PlayerStateComponent, allyState)
            .addComponent(TargetComponent, { target: undefined })
            .addComponent(MovementStateComponent, movAt(BOUNDARY - 120, 0))
            .addComponent(MultiplayerData, { owner: 'peer-ally' });

        const enemyHuman = new Entity('enemy-human')
            .addComponent(ShipComponent, { id: 'nova:141' })
            .addComponent(PlayerStateComponent, enemyHumanState)
            .addComponent(TargetComponent, { target: 'owner' })
            .addComponent(MovementStateComponent, movAt(-BOUNDARY + 50, 0))
            .addComponent(MultiplayerData, { owner: 'peer-enemy' });

        world.entities.set('owner', owner);
        world.entities.set('escort', escort);
        world.entities.set('ally-human', allyHuman);
        world.entities.set('enemy-human', enemyHuman);

        // 1. Escort must NOT target same-faction human teammate; instead it engages hostile human across wrapped boundary!
        world.step();
        expect(escort.components.get(TargetComponent)?.target).toBe('enemy-human');

        // 2. Switching to 'formation' mode clears target and holds strict formation.
        owner.components.set(EscortOrderComponent, { mode: 'formation', sequence: 1, formationShape: 'wedge' });
        time.time += 500;
        world.step();
        expect(escort.components.get(TargetComponent)?.target).toBeUndefined();
    });

    it('only replenishes BayWeaponData in BayCarrierReplenishSystem, not NPC missiles (Item 7)', async () => {
        const gameData = new MockGameData();
        const bayWeapon = { ...getDefaultBayWeaponData(), id: 'bay:1', shipID: 'nova:128', shotSpeed: 100 };
        const missileWeapon = { ...getDefaultProjectileWeaponData(), id: 'msl:1' };
        gameData.data.Weapon.map.set('bay:1', bayWeapon);
        gameData.data.Weapon.map.set('msl:1', missileWeapon);

        const world = new World('bay-replenish-filter-test');
        const time = { time: 0, delta_ms: 16, delta_s: 0.016, frame: 0 };
        world.resources.set(TimeResource, time);
        world.resources.set(PlatformResource, 'node');
        world.resources.set(GameDataResource, gameData);
        world.resources.set(EntityBudgetResource, createEntityBudget('modern'));
        await world.addPlugin(DeltaPlugin);
        await world.addPlugin(FireWeaponPlugin);
        await world.addPlugin(ProjectilePlugin);
        await world.addPlugin(BayPlugin);
        await world.addPlugin(WeaponPlugin);

        const entries = world.resources.get(WeaponEntries)!;
        await entries.get('bay:1');
        await entries.get('msl:1');

        const carrier = new Entity('carrier')
            .addComponent(WeaponsStateComponent, new Map([
                ['bay:1', { count: 1, firing: false }],
                ['msl:1', { count: 1, firing: false }],
            ]))
            .addComponent(NpcWeaponAmmoComponent, new Map([
                ['bay:1', 1],
                ['msl:1', 1],
            ]));
        world.entities.set('carrier', carrier);

        // First tick initializes timestamp; second tick 15s later replenishes bay ONLY.
        world.step();
        time.time = 15_000;
        world.step();

        const ammo = carrier.components.get(NpcWeaponAmmoComponent)!;
        expect(ammo.get('bay:1')).toBe(2);
        expect(ammo.get('msl:1')).toBe(1);
    });

    it('blocks KnockbackSystem on arena-protected ships, allows unowned projectile hits, and clips point-blank circular beams to 0 (Item 7)', async () => {
        // 1. Knockback blocked by arena protection
        const world = new World('knockback-prot-test');
        world.resources.set(PlatformResource, 'node');
        world.resources.set(TimeResource, { time: 1_000, delta_ms: 16, delta_s: 0.016, frame: 1 });
        const protState = createArenaProtectionState();
        world.resources.set(ArenaProtectionStateResource, protState);
        await world.addPlugin(DeltaPlugin);
        await world.addPlugin(DeathPlugin);

        const attackerState = createInitialPlayerState();
        attackerState.gameMode = 'ffa';
        attackerState.kills = 10;
        const attacker = new Entity('attacker')
            .addComponent(ShipComponent, { id: 'nova:143' })
            .addComponent(PlayerStateComponent, attackerState)
            .addComponent(MovementStateComponent, movAt(0, 0, 0, 0, 0))
            .addComponent(MultiplayerData, { owner: 'p1' });

        const newbieState = createInitialPlayerState();
        newbieState.gameMode = 'ffa';
        const newbie = new Entity('newbie')
            .addComponent(ShipComponent, { id: 'nova:128' })
            .addComponent(PlayerStateComponent, newbieState)
            .addComponent(MovementStateComponent, movAt(100, 0, 0, 0, 0))
            .addComponent(MovementPhysicsComponent, {
                acceleration: 50,
                maxVelocity: 200,
                turnRate: 2,
                movementType: MovementType.INERTIAL,
            })
            .addComponent(ShieldComponent, new Stat({ current: 100, max: 100, recharge: 0 }))
            .addComponent(MultiplayerData, { owner: 'p2' });
        world.entities.set('attacker', attacker);
        world.entities.set('newbie', newbie);
        markArenaShipSpawned(protState, 'newbie', 500);

        world.emitNow(DamagedEvent, {
            damage: { shield: 20, armor: 0, ionization: 0, ionizationColor: 0, passThroughShield: 0, knockback: 50 },
            damager: 'attacker',
        }, ['newbie']);
        expect(newbie.components.has(ExternalImpulseComponent)).toBeFalse();
        expect(newbie.components.get(MovementStateComponent)!.velocity.length).toBe(0);

        // 2. Unowned projectile collides with unowned target
        const projWorld = new World('unowned-proj-test');
        projWorld.resources.set(TimeResource, { time: 1_000, delta_ms: 16, delta_s: 0.016, frame: 1 });
        projWorld.resources.set(GameDataResource, new MockGameData());
        projWorld.resources.set(EntityBudgetResource, createEntityBudget('modern'));
        await projWorld.addPlugin(DeltaPlugin);
        await projWorld.addPlugin(FireWeaponPlugin);
        projWorld.addSystem(ProjectileCollisionSystem);

        let damageReceived = 0;
        projWorld.events.get(DamagedEvent).subscribe(() => { damageReceived++; });
        const unownedProj = new Entity('proj')
            .addComponent(ProjectileDataComponent, {
                ...getDefaultProjectileWeaponData(),
                proxSafety: 0,
            })
            .addComponent(CreateTime, 0)
            .addComponent(MovementStateComponent, movAt(0, 0));
        const unownedTarget = new Entity('rock')
            .addComponent(MovementStateComponent, movAt(0, 0));
        projWorld.entities.set('proj', unownedProj);
        projWorld.entities.set('rock', unownedTarget);
        projWorld.emitNow(CollisionEvent, { other: 'rock', initiator: true }, ['proj']);
        expect(damageReceived).toBe(1);

        // 3. Point-blank circle beam clip -> length 0
        const beamWorld = new World('beam-pointblank-test');
        beamWorld.resources.set(TimeResource, { time: 1_000, delta_ms: 16, delta_s: 0.016, frame: 1 });
        beamWorld.resources.set(GameDataResource, new MockGameData());
        beamWorld.resources.set(EntityBudgetResource, createEntityBudget('modern'));
        await beamWorld.addPlugin(DeltaPlugin);
        await beamWorld.addPlugin(CollisionsPlugin);
        await beamWorld.addPlugin(FireWeaponPlugin);
        await beamWorld.addPlugin(BeamPlugin);

        const beamPoly = new SAT.Polygon(new SAT.Vector(0, 0), [
            new SAT.Vector(-4, 0),
            new SAT.Vector(-4, -300),
            new SAT.Vector(4, -300),
            new SAT.Vector(4, 0),
        ]);
        const beamHull = new CompositeHull([beamPoly]);
        const beam = new Entity('beam')
            .addComponent(BeamDataComponent, {
                ...getDefaultBeamWeaponData(),
                shotDuration: 1_000,
                beamAnimation: {
                    ...getDefaultBeamAnimation(),
                    length: 300,
                    width: 8,
                    beamColor: 0xff0000,
                    coronaColor: 0xff0000,
                    coronaFalloff: 1,
                },
            })
            .addComponent(BeamStateComponent, { inaccuracy: 0, length: 300 })
            .addComponent(MovementStateComponent, movAt(0, 0, 0, 0, 0))
            .addComponent(HurtboxHullComponent, beamHull)
            .addComponent(CreateTime, 1_000);

        const circleHull = new CompositeHull([new SAT.Circle(new SAT.Vector(0, 0), 40)]);
        const target = new Entity('target')
            .addComponent(MovementStateComponent, movAt(0, 0))
            .addComponent(HitboxHullComponent, circleHull)
            .addComponent(CollisionVulnerabilityComponent, { vulnerableTo: new Set(['normal']) });
        beamWorld.entities.set('beam', beam);
        beamWorld.entities.set('target', target);

        beamWorld.step();
        expect(beam.components.get(BeamStateComponent)!.length).toBe(0);
    });

    it('cancels browser player hyperjump on replicated HP drop, restricts cloak drain to server, and guards Domination/Mercy (Item 7)', async () => {
        // 1. Browser jump cancellation on replicated HP drop
        const jumpWorld = new World('browser-jump-hp-cancel');
        const gameData = new MockGameData();
        jumpWorld.resources.set(GameDataResource, gameData);
        jumpWorld.resources.set(SystemIdResource, 'nova:130');
        jumpWorld.resources.set(PlatformResource, 'browser');
        const time = { time: 1_000, delta_ms: 16, delta_s: 0.016, frame: 1 };
        jumpWorld.resources.set(TimeResource, time);
        await jumpWorld.addPlugin(DeltaPlugin);
        await jumpWorld.addPlugin(JumpPlugin);

        const refusals: string[] = [];
        jumpWorld.events.get(JumpRefusedEvent).subscribe(r => refusals.push(r.reason));

        const player = new Entity('player')
            .addComponent(PlayerShipSelector, undefined)
            .addComponent(JumpRouteComponent, { route: ['nova:129'] })
            .addComponent(JumpStateComponent, {
                from: 'nova:130',
                to: 'nova:129',
                phase: 'braking',
                phaseStartedAt: 1_000,
                transitionAt: 5_000,
                requiresAdjacency: false,
                createdAt: 1_000,
            })
            .addComponent(MovementStateComponent, movAt(1_500, 0))
            .addComponent(MovementPhysicsComponent, {
                acceleration: 100,
                maxVelocity: 200,
                turnRate: 2,
                movementType: MovementType.INERTIAL,
            })
            .addComponent(ShieldComponent, new Stat({ current: 100, max: 100, recharge: 0 }))
            .addComponent(ArmorComponent, new Stat({ current: 100, max: 100, recharge: 0 }));
        jumpWorld.entities.set('player', player);

        jumpWorld.step();
        expect(player.components.has(JumpStateComponent)).toBeTrue();

        // Replicated shield drops on browser -> cancels jump!
        player.components.get(ShieldComponent)!.current = 75;
        time.time = 1_050;
        jumpWorld.step();
        expect(player.components.has(JumpStateComponent)).toBeFalse();
        expect(refusals).toContain('damage');

        // 2. CloakEnergyDrainSystem skipped on browser; CloakDeviceProvider is change-driven
        const cloakWorld = new World('cloak-browser-test');
        const cloakGd = new MockGameData();
        cloakGd.data.Outfit.map.set('cloak:1', { ...getDefaultOutfitData(), id: 'cloak:1', cloak: true });
        cloakWorld.resources.set(GameDataResource, cloakGd);
        cloakWorld.resources.set(PlatformResource, 'browser');
        cloakWorld.resources.set(TimeResource, { time: 1_000, delta_ms: 1_000, delta_s: 1, frame: 1 });
        await cloakWorld.addPlugin(DeltaPlugin);
        await cloakWorld.addPlugin(CloakingPlugin);

        const cState = createInitialPlayerState();
        cState.fuel = 50;
        const cShip = new Entity('cship')
            .addComponent(OutfitsStateComponent, new Map([['cloak:1', { count: 1 }]]))
            .addComponent(CloakStateComponent, { cloaked: true, transitionStartedAt: 0, alpha: 0.12 })
            .addComponent(PlayerStateComponent, cState);
        cloakWorld.entities.set('cship', cShip);
        cloakWorld.step();
        expect(cShip.components.get(CloakDeviceComponent)?.canCloak).toBeTrue();
        expect(cState.fuel).toBe(50);

        // Removing cloak outfit triggers change-driven update to canCloak = false
        cShip.components.set(OutfitsStateComponent, new Map());
        cloakWorld.step();
        expect(cShip.components.get(CloakDeviceComponent)?.canCloak).toBeFalse();

        // 3. Domination rejects arena mode; Mercy rejects ConquestBot & AlienGuardian
        const domWorld = new World('dom-guards-test');
        domWorld.resources.set(GameDataResource, new MockGameData());
        domWorld.resources.set(PlatformResource, 'node');
        domWorld.resources.set(TimeResource, { time: 1_000, delta_ms: 16, delta_s: 0.016, frame: 1 });
        domWorld.resources.set(ProvocationResource, createProvocationState());
        await domWorld.addPlugin(DeltaPlugin);
        await domWorld.addPlugin(DominationPlugin);

        const arenaState = createInitialPlayerState();
        arenaState.gameMode = 'ffa_mega';
        arenaState.kills = 50;
        const arenaPlayer = new Entity('p')
            .addComponent(MultiplayerData, { owner: 'peer-1' })
            .addComponent(PlayerStateComponent, arenaState)
            .addComponent(DemandTributeRequestComponent, { planetId: 'nova:128', planetUuid: 'planet-1', sequence: 1 });
        const botNpc = new Entity('bot-npc')
            .addComponent(NpcAIComponent, undefined)
            .addComponent(ConquestBotComponent, {
                callsign: 'Bot',
                factionGovt: FEDERATION_GOVT,
                homeSystem: CONQUEST_SOL_SYSTEM,
                tier: 2,
                gatheredCredits: 0,
                mode: 'attack',
                lastModeSwitchAt: 0,
                upgradePending: false,
            })
            .addComponent(TargetComponent, { target: 'p' });
        const guardianNpc = new Entity('guardian-npc')
            .addComponent(NpcAIComponent, undefined)
            .addComponent(AlienGuardianComponent, { tier: 8, bountyCredits: 100_000, callsign: 'Wraith' })
            .addComponent(TargetComponent, { target: 'p' });
        domWorld.entities.set('p', arenaPlayer);
        domWorld.entities.set('bot-npc', botNpc);
        domWorld.entities.set('guardian-npc', guardianNpc);
        domWorld.entities.set('planet-1', new Entity('Earth').addComponent(PlanetDataComponent, getDefaultPlanetData()));

        domWorld.step();
        await domWorld.resources.get(AsyncSystemResource)?.done;
        expect(arenaPlayer.components.get(DominationOutcomeComponent)?.status).toBe('rejected');

        arenaPlayer.components.set(MercyRequestComponent, { target: 'bot-npc', sequence: 1, kind: 'bribe' });
        domWorld.step();
        expect(arenaPlayer.components.get(MercyOutcomeComponent)?.accepted).toBeFalse();
        expect(arenaPlayer.components.get(MercyOutcomeComponent)?.reason).toBe('invalid-target');

        arenaPlayer.components.set(MercyRequestComponent, { target: 'guardian-npc', sequence: 2, kind: 'mercy' });
        domWorld.step();
        expect(arenaPlayer.components.get(MercyOutcomeComponent)?.accepted).toBeFalse();
        expect(arenaPlayer.components.get(MercyOutcomeComponent)?.reason).toBe('invalid-target');
    });

    it('enforces ScanFine customs in Story Co-op and skips Arena modes (Item 8)', async () => {
        const gameData = new MockGameData();
        const fedGovt = {
            ...getDefaultGovtData(),
            id: 'nova:128',
            name: 'Federation',
            scanFine: 2_500,
            scanMask: 0x0001,
            crimeTolerance: 20,
            penalties: { smuggling: 10, disabling: 10, boarding: 10, killing: 50, shooting: 0 },
        };
        const contrabandJunk = {
            ...getDefaultJunkData(),
            id: 'junk:1',
            name: 'Illegal Narcotics',
            lcName: 'illegal narcotics',
            scanMask: 0x0001,
        };
        gameData.data.Govt.map.set('nova:128', fedGovt as never);
        gameData.data.Junk.map.set('junk:1', contrabandJunk);
        // Populate Junk cache via get()
        await gameData.data.Junk.get('junk:1');

        const world = new World('customs-scan-test');
        const time = { time: 1_000, delta_ms: 16, delta_s: 0.016, frame: 1 };
        world.resources.set(TimeResource, time);
        world.resources.set(PlatformResource, 'node');
        world.resources.set(GameDataResource, gameData);
        await world.addPlugin(DeltaPlugin);
        await world.addPlugin(NpcPlugin);

        const playerState = createInitialPlayerState();
        playerState.gameMode = 'story';
        playerState.credits = 10_000;
        playerState.holds = [{ commodity: 'Illegal Narcotics', tons: 5, isMissionCargo: false }];
        const player = new Entity('player')
            .addComponent(ShipComponent, { id: 'nova:128' })
            .addComponent(PlayerStateComponent, playerState)
            .addComponent(MovementStateComponent, movAt(100, 0))
            .addComponent(MultiplayerData, { owner: 'peer-1' });

        const patrol = new Entity('patrol')
            .addComponent(ShipComponent, { id: 'nova:142' })
            .addComponent(NpcAIComponent, undefined)
            .addComponent(NpcCombatRoleComponent, 'military')
            .addComponent(GovtComponent, { id: 128 })
            .addComponent(ChooseRandomTargetComponent, { interval: 5_000 })
            .addComponent(TargetComponent, { target: undefined })
            .addComponent(MovementStateComponent, movAt(200, 0))
            .addComponent(MultiplayerData, { owner: 'server' });

        world.entities.set('player', player);
        world.entities.set('patrol', patrol);

        // First step primes Govt cache; second step after 600ms executes customs scan!
        world.step();
        await new Promise(resolve => setTimeout(resolve, 0));
        time.time = 1_600;
        world.step();

        expect(playerState.credits).toBe(7_500);
        expect(playerState.holds.length).toBe(0);
        expect(playerState.legalRecords?.['nova:128']).toBe(-10);
        expect(player.components.get(BoardingNoticeComponent)?.text).toContain('CUSTOMS SCAN');

        // In Arena mode, customs scan must NOT fine players.
        world.resources.set(RealmModeResource, 'ffa_mega');
        playerState.credits = 10_000;
        playerState.holds = [{ commodity: 'Illegal Narcotics', tons: 5, isMissionCargo: false }];
        time.time = 40_000;
        world.step();
        expect(playerState.credits).toBe(10_000);
        expect(playerState.holds.length).toBe(1);
    });

    it('never flags EV Nova 0x0100 Require-gated outfits or scanMask=0 governments, and persists confiscation across client sync', async () => {
        const {
            CombatAuthority,
            CombatAuthorityComponent,
            copyCombatResources,
            mergeCombatPlayerState,
        } = await import('./combat_resources');
        const { ServerReconciliationResource, ServerReconciliationStore } = await import('./server_reconciliation');
        const { detectPlayerContraband } = await import('./npc_plugin');
        const { OutfitsStateComponent } = await import('./outfit_plugin');
        const { getDefaultOutfitData } = await import('novadatainterface/OutfitData');

        const gameData = new MockGameData();
        const fedGovt = {
            ...getDefaultGovtData(),
            id: 'nova:128',
            name: 'Federation',
            scanFine: 2_500,
            scanMask: 0x0001,
            crimeTolerance: 20,
            penalties: { smuggling: 10, disabling: 10, boarding: 10, killing: 50, shooting: 0 },
        };
        const zeroMaskGovt = {
            ...fedGovt,
            id: 'nova:129',
            scanMask: 0,
        };
        const licenseOutfit = {
            ...getDefaultOutfitData(),
            id: 'nova:300',
            name: 'Federation License',
            flags: 0x0100, // EV Nova "Don't show unless Require bits met" — NOT illegal!
        };
        const contrabandJunk = {
            ...getDefaultJunkData(),
            id: 'junk:1',
            name: 'Illegal Narcotics',
            lcName: 'illegal narcotics',
            scanMask: 0x0001,
        };
        gameData.data.Govt.map.set('nova:128', fedGovt as never);
        gameData.data.Outfit.map.set('nova:300', licenseOutfit as never);
        gameData.data.Junk.map.set('junk:1', contrabandJunk);
        await gameData.data.Outfit.get('nova:300');
        await gameData.data.Junk.get('junk:1');

        const outfits = new Map([['nova:300', { count: 1 }]]);
        const cleanState = createInitialPlayerState();
        cleanState.holds = [{ commodity: 'Illegal Narcotics', tons: 5, isMissionCargo: false }];

        // 1. Outfit with flags 0x0100 is NOT flagged; govt with scanMask 0 flags NOTHING.
        const zeroMaskResult = detectPlayerContraband(cleanState, outfits, zeroMaskGovt as never, gameData);
        expect(zeroMaskResult.hasContraband).toBeFalse();
        expect(zeroMaskResult.illegalOutfits).toEqual([]);
        expect(zeroMaskResult.illegalHolds).toEqual([]);

        const outfitOnlyState = createInitialPlayerState();
        const outfitCheck = detectPlayerContraband(outfitOnlyState, outfits, fedGovt as never, gameData);
        expect(outfitCheck.hasContraband).toBeFalse();
        expect(outfitCheck.illegalOutfits).toEqual([]);

        // 2. Round-trip with CombatAuthority + ServerReconciliation: confiscation, fine, and legalRecords survive owning-client sync!
        const world = new World('customs-sync-test');
        const time = { time: 1_000, delta_ms: 16, delta_s: 0.016, frame: 1 };
        const reconciliation = new ServerReconciliationStore();
        world.resources.set(TimeResource, time);
        world.resources.set(PlatformResource, 'node');
        world.resources.set(GameDataResource, gameData);
        world.resources.set(ServerReconciliationResource, reconciliation);
        await world.addPlugin(DeltaPlugin);
        await world.addPlugin(NpcPlugin);

        const preScanState = createInitialPlayerState();
        preScanState.gameMode = 'story';
        preScanState.credits = 10_000;
        preScanState.holds = [{ commodity: 'Illegal Narcotics', tons: 5, isMissionCargo: false }];
        const authority = new CombatAuthority(
            { reconciliation, persist: () => undefined } as never,
            'pilot-token',
            {
                revision: 1,
                shipId: 'nova:128',
                fuel: 300,
                ammo: {},
            },
            { ...preScanState, holds: preScanState.holds.map(h => ({ ...h })) },
        );
        const staleClientCopy = {
            ...preScanState,
            holds: preScanState.holds.map(h => ({ ...h })),
            legalRecords: {},
            combatResources: copyCombatResources(authority.balance),
        };
        const player = new Entity('player')
            .addComponent(ShipComponent, { id: 'nova:128' })
            .addComponent(PlayerStateComponent, preScanState)
            .addComponent(OutfitsStateComponent, outfits)
            .addComponent(CombatAuthorityComponent, authority)
            .addComponent(MovementStateComponent, movAt(100, 0))
            .addComponent(MultiplayerData, { owner: 'peer-1' });
        const patrol = new Entity('patrol')
            .addComponent(ShipComponent, { id: 'nova:142' })
            .addComponent(NpcAIComponent, undefined)
            .addComponent(NpcCombatRoleComponent, 'military')
            .addComponent(GovtComponent, { id: 128 })
            .addComponent(ChooseRandomTargetComponent, { interval: 5_000 })
            .addComponent(TargetComponent, { target: undefined })
            .addComponent(MovementStateComponent, movAt(200, 0))
            .addComponent(MultiplayerData, { owner: 'server' });

        world.entities.set('player', player);
        world.entities.set('patrol', patrol);
        world.step();
        await new Promise(resolve => setTimeout(resolve, 0));
        time.time = 1_600;
        world.step();

        // Simulate stale owning-client sync packet arriving right after the customs scan!
        const merged = mergeCombatPlayerState(
            player.components.get(PlayerStateComponent)!,
            staleClientCopy,
            {
                localEntity: player,
                owner: 'peer-1',
                source: 'peer-1',
                localUuid: 'server',
                localIsAdmin: true,
                peerIsAdmin: false,
                world,
            },
        );
        expect(merged.credits).toBe(7_500);
        expect(merged.holds).toEqual([]);
        expect(merged.legalRecords?.['nova:128']).toBe(-10);
        expect(reconciliation.takePlayerStateEcho('peer-1')).toBeTrue();
    });
});
