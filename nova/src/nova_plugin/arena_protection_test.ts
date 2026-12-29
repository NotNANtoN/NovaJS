import { readFileSync } from 'fs';
import { join } from 'path';
import { Position } from 'nova_ecs/datatypes/position';
import { Vector } from 'nova_ecs/datatypes/vector';
import { Angle } from 'nova_ecs/datatypes/angle';
import { Entity } from 'nova_ecs/entity';
import { MovementStateComponent } from 'nova_ecs/plugins/movement_plugin';
import { DeltaPlugin } from 'nova_ecs/plugins/delta_plugin';
import { TimeResource } from 'nova_ecs/plugins/time_plugin';
import { World } from 'nova_ecs/world';
import { Gettable } from 'novadatainterface/Gettable';
import { MockGameData } from 'novadatainterface/MockGameData';
import { getDefaultOutfitData } from 'novadatainterface/OutfitData';
import { getDefaultPlanetData } from 'novadatainterface/PlanetData';
import { getDefaultShipData } from 'novadatainterface/ShipData';
import { getDefaultSystemData } from 'novadatainterface/SystemData';
import { getDefaultBeamWeaponData, getDefaultProjectileWeaponData } from 'novadatainterface/WeaponData';
import { DefaultMap } from 'nova_ecs/utils';
import { AnimationComponent } from './animation_plugin';
import { BeamDataComponent, BeamPlugin, BeamStateComponent, BeamSystem } from './beam_plugin';
import { EntityBudgetPlugin } from './entity_budget';
import { GameDataResource } from './game_data_resource';
import { MovementPhysicsComponent, MovementType } from 'nova_ecs/plugins/movement_plugin';
import { CreateTime } from './create_time';
import {
    FireSubs,
    FireWeaponPlugin,
    getDefaultWeaponLocalState,
    OwnerComponent,
    SourceComponent,
    WeaponEntries,
    WeaponEntry,
    WeaponsComponent,
} from './fire_weapon_plugin';
import { FireIntentComponent } from './fire_sync';
import { ServerFireIntentSystem, WeaponPlugin, WeaponsSystem } from './weapon_plugin';
import {
    ARENA_PORT_AGGRO_DURATION_MS,
    ARENA_PORT_DEFENSE_DISENGAGE_RADIUS,
    ARENA_PORT_DEFENSE_ORBIT_RADIUS,
    ARENA_PORT_DEFENSE_RANGE,
    ARENA_PORT_EMP_IONIZATION,
    ARENA_PORT_EMP_WEAPON_JAM_MS,
    ARENA_SPAWN_PROTECTION_MS,
    ArenaProtectionComponent,
    ArenaProtectionPlugin,
    ArenaProtectionStateResource,
    clearPortAggroOnDock,
    countNonMissionCargoTons,
    createArenaProtectionState,
    evaluatePortDefenseOnShipAttack,
    evaluatePortDefenseOnWeaponDischarge,
    findInhabitedPortIntersectingSegment,
    isArenaShipProtected,
    isPlanetHostileToStatus,
    isShipWeaponsJammed,
    markArenaShipSpawned,
    resolveAttackerShipEntity,
    resolveEffectiveShipCombatTier,
} from './arena_protection';
import { CombatAuthority, CombatAuthorityComponent, CombatLedger } from './combat_resources';
import { AsteroidComponent } from './asteroid_plugin';
import { BoardingNoticeComponent } from './boarding_notice';
import { DamagedEvent, DeathPlugin, LastAttackerComponent, ZeroArmorEvent } from './death_plugin';
import { DestructionStartedComponent } from './destruction_state';
import { ArmorComponent, IonizationComponent, ShieldComponent } from './health_plugin';
import { applyOutfitPhysics } from './outfit_plugin';
import {
    LANDING_DESCENT_DURATION_MS,
    landingDecision,
    LandingLifecycleSystem,
    LandingResultEvent,
    landingResultMessage,
    LandingStateComponent,
    PlanetComponent,
    PlanetDataComponent,
} from './planet_plugin';
import { PlatformResource } from './platform_plugin';
import { PlayerShipSelector } from './player_ship_plugin';
import { isLiveCombatTarget } from './bay_plugin';
import { ConquestBotComponent } from './conquest_config';
import { EscortDefenseSystem, EscortOrderComponent, EscortRosterComponent } from './escort_plugin';
import { HiredEscortComponent } from './fleet_lineage';
import { TargetComponent } from './target_component';
import { MultiplayerData } from 'nova_ecs/plugins/multiplayer_plugin';
import { WeaponsStateComponent } from './weapons_state';
import { createInitialPlayerState, PlayerStateComponent, PlayerStorePort } from './player_state';
import { RealmModeResource } from './realm';
import { ShipComponent } from './ship_plugin';
import { Stat } from './stat';

function makeShipEntity(opts: {
    shipId: string;
    x: number;
    y: number;
    gameMode: 'ffa_mega' | 'story';
    shield?: number;
    armor?: number;
    kills?: number;
    nonMissionCargo?: number;
    missionCargo?: number;
}): Entity {
    const e = new Entity();
    const ps = createInitialPlayerState();
    ps.gameMode = opts.gameMode;
    ps.kills = opts.kills ?? 0;
    if (opts.nonMissionCargo) {
        ps.holds.push({ commodity: 'Helium-3', tons: opts.nonMissionCargo, isMissionCargo: false });
    }
    if (opts.missionCargo) {
        ps.holds.push({ commodity: 'Medical', tons: opts.missionCargo, isMissionCargo: true });
    }
    e.components.set(ShipComponent, { id: opts.shipId });
    e.components.set(PlayerStateComponent, ps);
    e.components.set(MovementStateComponent, {
        position: new Position(opts.x, opts.y),
        velocity: new Vector(0, 0),
        rotation: new Angle(0),
        accelerating: 0,
        turning: 0,
        turnBack: false,
    });
    e.components.set(ShieldComponent, new Stat({
        current: opts.shield ?? 200,
        max: opts.shield ?? 200,
        min: 0,
        recharge: 0,
    }));
    e.components.set(ArmorComponent, new Stat({
        current: opts.armor ?? 200,
        max: opts.armor ?? 200,
        min: 0,
        recharge: 0,
    }));
    e.components.set(IonizationComponent, new Stat({
        current: 0,
        max: 100,
        min: 0,
        recharge: 0,
    }));
    return e;
}

describe('PR #40 balance, spawn protection, port defense, and diegetic Kuiper rim', () => {
    it('caps runaway regen outfits and clamps legacy PlayerStore stacks > 2 (+48 HP/s max)', () => {
        const objectsDir = join(process.cwd(), 'nova', 'objects', 'Outfit');
        const shieldMatrix = JSON.parse(
            readFileSync(join(objectsDir, 'conquest%3Ashield_overcharger.json'), 'utf8'),
        ) as { id: string; max: number; physics: { shieldRecharge: number; shield: number } };
        const hullNanites = JSON.parse(
            readFileSync(join(objectsDir, 'conquest%3Ahull_nanites.json'), 'utf8'),
        ) as { id: string; max: number; physics: { armorRecharge: number; armor: number } };

        expect(shieldMatrix.max).toBe(2);
        expect(shieldMatrix.physics.shieldRecharge).toBe(16);
        expect(hullNanites.max).toBe(2);
        expect(hullNanites.physics.armorRecharge).toBe(8);

        // Even if a legacy PlayerStore record holds count: 4, applyOutfitPhysics clamps to max: 2!
        const computed = applyOutfitPhysics(
            {
                mass: 100, speed: 200, acceleration: 100, turnRate: 2, inertialess: false,
                shield: 100, armor: 100, ionization: 100, deionize: 10,
                shieldRecharge: 0, armorRecharge: 0,
                energy: 100, energyRecharge: 10,
                freeMass: 40, freeCargo: 10,
            },
            [
                [{ ...getDefaultOutfitData(), ...shieldMatrix, physics: { ...getDefaultOutfitData().physics, ...shieldMatrix.physics } }, 4],
                [{ ...getDefaultOutfitData(), ...hullNanites, physics: { ...getDefaultOutfitData().physics, ...hullNanites.physics } }, 4],
            ],
        );
        expect(computed.shieldRecharge + computed.armorRecharge).toBe(48);
        expect(computed.shield).toBe(100 + 2 * 250);
        expect(computed.armor).toBe(100 + 2 * 220);
    });

    it('keeps fresh spawns (45s) and clean Tier 0 Shuttles protected, does NOT auto-grant grace on undock, and fails closed for unmapped heavy hulls', () => {
        const state = createArenaProtectionState();

        // Without explicit markArenaShipSpawned (e.g. undocking / jumping / reconnecting),
        // a Tier 3 ship must NOT get free 45s invulnerability.
        expect(isArenaShipProtected(state, 'starbridge', 'nova:133', 0, 0, 1_000)).toBeFalse();

        // Explicit spawn/respawn grants 45s grace
        markArenaShipSpawned(state, 'starbridge', 1_000);
        expect(isArenaShipProtected(state, 'starbridge', 'nova:133', 2, 10, 1_000 + ARENA_SPAWN_PROTECTION_MS - 1)).toBeTrue();
        expect(isArenaShipProtected(state, 'starbridge', 'nova:133', 2, 10, 1_000 + ARENA_SPAWN_PROTECTION_MS)).toBeFalse();

        // Tier 0 Shuttle stays protected past 45s when 0 kills and 0 non-mission cargo
        expect(isArenaShipProtected(state, 'shuttle', 'nova:128', 0, 0, 100_000)).toBeTrue();
        expect(isArenaShipProtected(state, 'shuttle', 'nova:128', 0, 1, 100_000)).toBeFalse();

        // Mission cargo alone does not count as non-mission cargo
        const ps = createInitialPlayerState();
        ps.holds.push({ commodity: 'Mail', tons: 5, isMissionCargo: true });
        expect(countNonMissionCargoTons(ps)).toBe(0);

        // Unmapped heavy hull (maxHp >= 300) resolves to Tier 2+ so it cannot bypass protection
        const heavyUnmapped = makeShipEntity({ shipId: 'nova:999', x: 0, y: 0, gameMode: 'ffa_mega', shield: 200, armor: 200 });
        expect(resolveEffectiveShipCombatTier(heavyUnmapped, 'nova:999')).toBeGreaterThanOrEqual(2);
    });

    it('attributes submunitions (expired parent projectile) and bay-launched fighters to the real firing ship / Carrier', () => {
        const world = new World('nova:130');
        const carrier = makeShipEntity({ shipId: 'nova:143', x: 0, y: 0, gameMode: 'ffa_mega' });
        const fighter = makeShipEntity({ shipId: 'nova:144', x: 10, y: 0, gameMode: 'ffa_mega' });
        fighter.components.set(OwnerComponent, { owner: 'carrier' });
        const submunition = new Entity();
        submunition.components.set(SourceComponent, 'dead-parent-projectile');
        submunition.components.set(OwnerComponent, { owner: 'fighter' });

        world.entities.set('carrier', carrier);
        world.entities.set('fighter', fighter);
        world.entities.set('sub', submunition);

        const resolved = resolveAttackerShipEntity('sub', world.entities, SourceComponent, OwnerComponent);
        expect(resolved?.uuid).toBe('carrier');
        expect(resolved?.entity).toBe(carrier);
    });

    it('blocks Tier 2+ hits against protected Shuttles, allows mining & Tier 0-1 duels, and drops protection on first shot', async () => {
        const world = new World('nova:130');
        world.addPlugin(DeltaPlugin);
        world.resources.set(PlatformResource, 'node');
        world.resources.set(RealmModeResource, 'ffa_mega');
        world.resources.set(TimeResource, { time: 1_000, delta_s: 0.016, delta_ms: 16, frame: 1 });
        await world.addPlugin(ArenaProtectionPlugin);
        await world.addPlugin(DeathPlugin);

        const shuttle = makeShipEntity({ shipId: 'nova:128', x: 2_000, y: 0, gameMode: 'ffa_mega' });
        const viper = makeShipEntity({ shipId: 'nova:144', x: 2_100, y: 0, gameMode: 'ffa_mega' }); // Tier 2
        const rock = new Entity();
        rock.components.set(AsteroidComponent, { id: 'nova:128', spin: 0, isComet: false });
        rock.components.set(ArmorComponent, new Stat({ current: 100, max: 100, min: 0, recharge: 0 }));

        world.entities.set('shuttle', shuttle);
        world.entities.set('viper', viper);
        world.entities.set('rock', rock);
        world.step();

        // 1. Mining an asteroid keeps Shuttle protected
        world.emit(DamagedEvent, { damage: { shield: 0, armor: 25, ionization: 0, ionizationColor: 0, passThroughShield: 0, knockback: 0 }, damager: 'shuttle' }, ['rock']);
        world.step();
        expect(shuttle.components.get(ArenaProtectionComponent)?.spawnProtected).toBeTrue();

        // 2. Tier 2+ Viper deals 0 damage to protected Shuttle
        world.emit(DamagedEvent, { damage: { shield: 90, armor: 50, ionization: 0, ionizationColor: 0, passThroughShield: 0, knockback: 0 }, damager: 'viper' }, ['shuttle']);
        world.step();
        expect(shuttle.components.get(ShieldComponent)?.current).toBe(200);

        // 3. Shuttle fires first at Viper -> drops Shuttle protection immediately
        world.emit(DamagedEvent, { damage: { shield: 15, armor: 5, ionization: 0, ionizationColor: 0, passThroughShield: 0, knockback: 0 }, damager: 'shuttle' }, ['viper']);
        world.step();
        expect(shuttle.components.get(ArenaProtectionComponent)?.spawnProtected).toBeFalse();

        // 4. Now Viper deals full damage back
        world.emit(DamagedEvent, { damage: { shield: 90, armor: 50, ionization: 0, ionizationColor: 0, passThroughShield: 0, knockback: 0 }, damager: 'viper' }, ['shuttle']);
        world.step();
        expect(shuttle.components.get(ShieldComponent)?.current).toBe(110);
    });

    it('enforces pairwise outside-combat exemption, Conquest faction defense exemption, non-stacking 15s aggro, and 900u/dock clearing', async () => {
        const state = createArenaProtectionState();
        const ports = [{ id: 'nova:128', name: 'Earth', x: 1_450, y: 0, govt: 128 }];

        // Fight starts outside 650u between A and B
        const out = evaluatePortDefenseOnShipAttack(state, 'a', 'b', 3_000, 0, false, 1_000, ports);
        expect(out.kind).toBe('none');

        // Same opponent A pursuing B inside 650u within 10s -> exempt (no stray-missile trap!)
        const follow = evaluatePortDefenseOnShipAttack(
            state,
            'a',
            'b',
            1_450 + ARENA_PORT_DEFENSE_ORBIT_RADIUS - 100,
            0,
            false,
            5_000,
            ports,
        );
        expect(follow.kind).toBe('none');

        // Unrelated third-party ganker C attacking B inside 650u IS still penalized!
        const thirdParty = evaluatePortDefenseOnShipAttack(state, 'c', 'b', 1_500, 0, false, 5_500, ports);
        expect(thirdParty.kind).toBe('warning_emp');

        // Conquest faction defender (govt 128) attacking enemy invader (govt 129) in Earth orbit -> exempt!
        const factionDef = evaluatePortDefenseOnShipAttack(
            state,
            'fed_guard',
            'aur_raider',
            1_500,
            0,
            false,
            6_000,
            ports,
            { isConquestFactionWar: true, attackerGovt: 128, victimGovt: 129 },
        );
        expect(factionDef.kind).toBe('none');

        // Peaceful non-combat ship inside 650u -> 1st offense warning + EMP pulse
        const warn = evaluatePortDefenseOnShipAttack(state, 'aggressor', 'trader', 1_500, 0, false, 10_000, ports);
        expect(warn.kind).toBe('warning_emp');

        // Repeat offense within 20s -> triggers fixed 15s aggro
        const aggro1 = evaluatePortDefenseOnShipAttack(state, 'aggressor', 'trader2', 1_500, 0, false, 12_000, ports);
        expect(aggro1.kind).toBe('aggro');
        if (aggro1.kind === 'aggro') {
            expect(aggro1.newlyTriggered).toBeTrue();
        }
        const initialExpiry = state.portAggroByKey.get('nova:128:aggressor')?.expiresAt;
        expect(initialExpiry).toBe(12_000 + ARENA_PORT_AGGRO_DURATION_MS);

        // Attacking again while aggro is active must NOT extend the 15s timer (non-stacking!)
        const aggro2 = evaluatePortDefenseOnShipAttack(state, 'aggressor', 'trader3', 1_500, 0, false, 18_000, ports);
        expect(aggro2.kind).toBe('aggro');
        if (aggro2.kind === 'aggro') {
            expect(aggro2.newlyTriggered).toBeFalse();
        }
        expect(state.portAggroByKey.get('nova:128:aggressor')?.expiresAt).toBe(initialExpiry);

        // Docking elsewhere clears active aggro from Earth
        clearPortAggroOnDock(state, 'aggressor', 'nova:129');
        expect(state.portAggroByKey.size).toBe(0);

        // Live world test: 1st offense applies 1s EMP + yellow warning, 2nd offense locks 15s red hostility;
        // leaving 220u stops sentry shots immediately while keeping 15s hostility active until expiry!
        const world = new World('nova:130');
        world.addPlugin(DeltaPlugin);
        world.resources.set(PlatformResource, 'node');
        world.resources.set(RealmModeResource, 'ffa_mega');
        const timeRes = { time: 1_000, delta_s: 0.016, delta_ms: 16, frame: 1 };
        world.resources.set(TimeResource, timeRes);
        await world.addPlugin(ArenaProtectionPlugin);
        await world.addPlugin(DeathPlugin);

        const earth = new Entity();
        earth.components.set(PlanetComponent, { id: 'nova:128', name: 'Earth', canLand: true, inhabited: true });
        earth.components.set(MovementStateComponent, {
            position: new Position(1_450, 0), velocity: new Vector(0, 0), rotation: new Angle(0),
            accelerating: 0, turning: 0, turnBack: false,
        });
        const attacker = makeShipEntity({ shipId: 'nova:144', x: 1_500, y: 0, gameMode: 'ffa_mega', kills: 1 });
        const victim = makeShipEntity({ shipId: 'nova:144', x: 1_520, y: 0, gameMode: 'ffa_mega', kills: 1 });
        world.entities.set('earth', earth);
        world.entities.set('attacker', attacker);
        world.entities.set('victim', victim);
        world.step();

        timeRes.time = 60_000;
        world.step();
        world.emit(DamagedEvent, { damage: { shield: 10, armor: 0, ionization: 0, ionizationColor: 0, passThroughShield: 0, knockback: 0 }, damager: 'attacker' }, ['victim']);
        world.step();
        expect(attacker.components.get(IonizationComponent)?.current).toBe(ARENA_PORT_EMP_IONIZATION);
        expect(attacker.components.get(BoardingNoticeComponent)?.text).toContain('SECURITY');
        expect(attacker.components.get(ArenaProtectionComponent)?.portWarnPlanetId).toBe('nova:128');
        expect(attacker.components.get(ArenaProtectionComponent)?.portWarnSec).toBeGreaterThan(0);

        timeRes.time = 62_000;
        world.emit(DamagedEvent, { damage: { shield: 10, armor: 0, ionization: 0, ionizationColor: 0, passThroughShield: 0, knockback: 0 }, damager: 'attacker' }, ['victim']);
        world.step();
        expect(world.resources.get(ArenaProtectionStateResource)?.portAggroByKey.size).toBe(1);
        expect(attacker.components.get(ArenaProtectionComponent)?.portAggroSec).toBeGreaterThan(0);
        expect(attacker.components.get(ArenaProtectionComponent)?.portAggroPlanetIds).toEqual(['nova:128']);
        expect(attacker.components.get(ArenaProtectionComponent)?.portWarnPlanetId).toBeUndefined();
        const shieldAfterFirstLiveShot = attacker.components.get(ShieldComponent)!.current;
        expect(shieldAfterFirstLiveShot).toBeLessThan(200);

        // Moving outside 220u stops sentry shots immediately, while 15s red hostility keeps counting down
        attacker.components.get(MovementStateComponent)!.position =
            new Position(1_450 + ARENA_PORT_DEFENSE_ORBIT_RADIUS + 50, 0);
        timeRes.time = 63_000;
        world.step();
        expect(world.resources.get(ArenaProtectionStateResource)?.portAggroByKey.size).toBe(1);
        expect(attacker.components.get(ShieldComponent)!.current).toBe(shieldAfterFirstLiveShot);
        expect(isPlanetHostileToStatus(attacker.components.get(ArenaProtectionComponent), 'nova:128')).toBeTrue();

        // Re-entering 220u before 15s expiry resumes sentry fire immediately!
        attacker.components.get(MovementStateComponent)!.position = new Position(1_550, 0);
        timeRes.time = 63_600;
        world.step();
        expect(attacker.components.get(ShieldComponent)!.current).toBeLessThan(shieldAfterFirstLiveShot);

        // After 15s expires, hostility clears cleanly
        timeRes.time = 62_000 + ARENA_PORT_AGGRO_DURATION_MS + 100;
        world.step();
        expect(world.resources.get(ArenaProtectionStateResource)?.portAggroByKey.size).toBe(0);
        expect(attacker.components.get(ArenaProtectionComponent)?.portAggroPlanetIds).toBeUndefined();
    });

    it('replaces dashed ring with diegetic buoys/Kuiper motes, clones HUD TextStyles, and renders orbital sentries at 220u', () => {
        const displaySrc = readFileSync(
            join(process.cwd(), 'nova', 'src', 'display', 'mega_system_display_plugin.ts'),
            'utf8',
        );
        expect(displaySrc).not.toContain('redrawPerimeterRing');
        expect(displaySrc).toContain('buildPerimeterBuoys');
        expect(displaySrc).toContain('buildKuiperMotes');
        expect(displaySrc).toContain('PERIMETER_BUOY_COUNT = 32');
        expect(displaySrc).toContain('nearKuiperRim');

        const statusSrc = readFileSync(
            join(process.cwd(), 'nova', 'src', 'display', 'status_bar.ts'),
            'utf8',
        );
        expect(statusSrc).toContain('dimFont.clone()');
        expect(statusSrc).toContain('font.clone()');

        const beamSrc = readFileSync(
            join(process.cwd(), 'nova', 'src', 'display', 'arena_protection_display_plugin.ts'),
            'utf8',
        );
        expect(beamSrc).toContain('state.lastSeqByUuid.set(uuid, 0)');
        expect(beamSrc).toContain('PortSentryTurrets');
        expect(beamSrc).toContain('resolvePortSentryStyle');
        expect(ARENA_PORT_DEFENSE_ORBIT_RADIUS).toBe(220);
        expect(ARENA_PORT_DEFENSE_RANGE).toBe(220);
        expect(ARENA_PORT_DEFENSE_DISENGAGE_RADIUS).toBe(220);
        expect(ARENA_PORT_EMP_WEAPON_JAM_MS).toBe(1_000);
        expect(statusSrc).toContain('this.targetContainer.mask = targetMask');
        expect(statusSrc).not.toContain('this.targetRenderTexture.resize(');
        expect(statusSrc).toContain('megaCustomPlanetSubtitle');
    });

    it('shields peaceful Shuttles inside 220u, fires 1s EMP warning inside perimeter, and escalates to 15s red attack on repeat offense', async () => {
        const world = new World('nova:130');
        world.addPlugin(DeltaPlugin);
        world.resources.set(PlatformResource, 'node');
        world.resources.set(RealmModeResource, 'ffa_mega');
        const timeRes = { time: 1_000, delta_s: 0.016, delta_ms: 16, frame: 1 };
        world.resources.set(TimeResource, timeRes);
        await world.addPlugin(ArenaProtectionPlugin);
        await world.addPlugin(DeathPlugin);

        const earth = new Entity();
        earth.components.set(PlanetComponent, { id: 'nova:128', name: 'Earth', canLand: true, inhabited: true });
        earth.components.set(MovementStateComponent, {
            position: new Position(1_450, 0), velocity: new Vector(0, 0), rotation: new Angle(0),
            accelerating: 0, turning: 0, turnBack: false,
        });
        // New Shuttle carrying 2t of starter ore inside Earth's 220u safe-orbit perimeter
        const shuttle = makeShipEntity({
            shipId: 'nova:128', x: 1_550, y: 0, gameMode: 'ffa_mega',
            shield: 100, armor: 100, nonMissionCargo: 2,
        });
        // Tier 1 attacker inside the 220u sentry perimeter
        const raider = makeShipEntity({
            shipId: 'nova:129', x: 1_610, y: 0, gameMode: 'ffa_mega',
            shield: 200, armor: 200, kills: 1,
        });
        world.entities.set('earth', earth);
        world.entities.set('shuttle', shuttle);
        world.entities.set('raider', raider);
        world.step();

        const protState = world.resources.get(ArenaProtectionStateResource)!;

        // Tick 0: raider hits peaceful Shuttle inside Earth's 220u perimeter
        timeRes.time = 60_000;
        world.step();
        world.emit(DamagedEvent, {
            damage: { shield: 80, armor: 40, ionization: 0, ionizationColor: 0, passThroughShield: 0, knockback: 0 },
            damager: 'raider',
        }, ['shuttle']);
        world.step();

        // 1. Shuttle takes ZERO damage inside safe orbit even from a Tier 1 attacker while carrying ore
        expect(shuttle.components.get(ShieldComponent)?.current).toBe(100);
        expect(shuttle.components.get(ArmorComponent)?.current).toBe(100);
        // 2. Sentries fire a 1s warning EMP + raise yellow caution (no lethal hull damage yet)
        expect(protState.portWarningsByKey.size).toBe(1);
        expect(protState.portAggroByKey.size).toBe(0);
        expect(raider.components.get(IonizationComponent)?.current).toBe(ARENA_PORT_EMP_IONIZATION);
        expect(raider.components.get(ArenaProtectionComponent)?.portBeamEmp).toBeTrue();
        expect(raider.components.get(ArenaProtectionComponent)?.portBeamPlanetId).toBe('nova:128');
        expect(raider.components.get(ArenaProtectionComponent)?.portWarnPlanetId).toBe('nova:128');
        expect(raider.components.get(ArenaProtectionComponent)?.weaponsJammedSec).toBe(1);
        expect(isShipWeaponsJammed(protState, raider, 'raider', 60_000)).toBeTrue();
        expect(isShipWeaponsJammed(undefined, raider, 'raider', 60_000)).toBeTrue();
        expect(raider.components.get(ShieldComponent)?.current).toBe(200);

        // 3. In-flight projectile arriving during the 1s EMP grace (< 1000ms) does NOT double-escalate
        timeRes.time = 60_400;
        world.emit(DamagedEvent, {
            damage: { shield: 80, armor: 40, ionization: 0, ionizationColor: 0, passThroughShield: 0, knockback: 0 },
            damager: 'raider',
        }, ['shuttle']);
        world.step();
        expect(shuttle.components.get(ShieldComponent)?.current).toBe(100);
        expect(protState.portAggroByKey.size).toBe(0);

        // 4. After ARENA_PORT_EMP_WEAPON_JAM_MS (1s), weapon jam clears cleanly
        timeRes.time = 60_000 + ARENA_PORT_EMP_WEAPON_JAM_MS;
        world.step();
        expect(isShipWeaponsJammed(protState, raider, 'raider', timeRes.time)).toBeFalse();
        expect(raider.components.get(ArenaProtectionComponent)?.weaponsJammedSec).toBeUndefined();

        // 5. Repeat offense after the 1s EMP immediately escalates to 15s red hostile fire!
        timeRes.time = 61_200;
        world.emit(DamagedEvent, {
            damage: { shield: 80, armor: 40, ionization: 0, ionizationColor: 0, passThroughShield: 0, knockback: 0 },
            damager: 'raider',
        }, ['shuttle']);
        world.step();
        expect(protState.portAggroByKey.size).toBe(1);
        expect(raider.components.get(ArenaProtectionComponent)?.portBeamEmp).toBeFalse();
        expect(raider.components.get(ArenaProtectionComponent)?.portAggroPlanetIds).toEqual(['nova:128']);
        expect(raider.components.get(ShieldComponent)?.current).toBeLessThan(200);
    });

    it('never retaliates against an already-dying attacker or overwrites LastAttackerComponent kill credit', async () => {
        const world = new World('nova:130');
        world.addPlugin(DeltaPlugin);
        world.resources.set(PlatformResource, 'node');
        world.resources.set(RealmModeResource, 'ffa_mega');
        const timeRes = { time: 1_000, delta_s: 0.016, delta_ms: 16, frame: 1 };
        world.resources.set(TimeResource, timeRes);
        await world.addPlugin(ArenaProtectionPlugin);
        await world.addPlugin(DeathPlugin);

        const earth = new Entity();
        earth.components.set(PlanetComponent, { id: 'nova:128', name: 'Earth', canLand: true, inhabited: true });
        earth.components.set(MovementStateComponent, {
            position: new Position(1_450, 0), velocity: new Vector(0, 0), rotation: new Angle(0),
            accelerating: 0, turning: 0, turnBack: false,
        });
        const shuttle = makeShipEntity({
            shipId: 'nova:128', x: 1_550, y: 0, gameMode: 'ffa_mega',
            shield: 100, armor: 100,
        });
        // Attacker was already killed by player-b before its in-flight projectile landed
        const dyingAttacker = makeShipEntity({
            shipId: 'nova:144', x: 1_650, y: 0, gameMode: 'ffa_mega',
            shield: 0, armor: 0, kills: 1,
        });
        dyingAttacker.components.set(DestructionStartedComponent, true);
        dyingAttacker.components.set(LastAttackerComponent, 'player-b');

        world.entities.set('earth', earth);
        world.entities.set('shuttle', shuttle);
        world.entities.set('dyingAttacker', dyingAttacker);
        world.step();

        let zeroArmorEmits = 0;
        world.events.get(ZeroArmorEvent).subscribe(() => {
            zeroArmorEmits++;
        });

        timeRes.time = 60_000;
        world.step();
        world.emit(DamagedEvent, {
            damage: { shield: 50, armor: 20, ionization: 0, ionizationColor: 0, passThroughShield: 0, knockback: 0 },
            damager: 'dyingAttacker',
        }, ['shuttle']);
        world.step();

        // Victim Shuttle stays shielded inside safe orbit
        expect(shuttle.components.get(ShieldComponent)?.current).toBe(100);
        // Dying attacker keeps player-b's kill credit and receives no corpse port-defense retaliation
        expect(dyingAttacker.components.get(LastAttackerComponent)).toBe('player-b');
        expect(zeroArmorEmits).toBe(0);
        expect(world.resources.get(ArenaProtectionStateResource)?.portAggroByKey.size).toBe(0);
    });

    it('gates browser weapon jam via replicated ArenaProtectionComponent even with empty ArenaProtectionStateResource, and preserves ion.max === 0', async () => {
        // Browser world with ArenaProtectionPlugin installed has an empty ArenaProtectionStateResource
        const browserWorld = new World('nova:130');
        browserWorld.addPlugin(DeltaPlugin);
        browserWorld.resources.set(PlatformResource, 'browser');
        browserWorld.resources.set(RealmModeResource, 'ffa_mega');
        browserWorld.resources.set(TimeResource, { time: 10_000, delta_s: 0.016, delta_ms: 16, frame: 1 });
        await browserWorld.addPlugin(ArenaProtectionPlugin);
        const browserProtState = browserWorld.resources.get(ArenaProtectionStateResource)!;
        expect(browserProtState.weaponsJammedUntilByUuid.size).toBe(0);

        const replicatedShip = makeShipEntity({ shipId: 'nova:144', x: 1_500, y: 0, gameMode: 'ffa_mega', kills: 1 });
        replicatedShip.components.set(ArenaProtectionComponent, { spawnProtected: false, safeOrbit: false, weaponsJammedSec: 2 });
        expect(isShipWeaponsJammed(browserProtState, replicatedShip, 'pilot', 10_000, 'browser')).toBeTrue();
        // Server ('node') must NOT trust the replicated component when its authoritative map is empty
        expect(isShipWeaponsJammed(browserProtState, replicatedShip, 'pilot', 10_000, 'node')).toBeFalse();
        replicatedShip.components.set(ArenaProtectionComponent, { spawnProtected: false, safeOrbit: false });
        expect(isShipWeaponsJammed(browserProtState, replicatedShip, 'pilot', 10_000, 'browser')).toBeFalse();

        // Server world: ship with ion.max === 0 stays at ion.current === 0 under EMP while still getting weapons jammed
        const serverWorld = new World('nova:130');
        serverWorld.addPlugin(DeltaPlugin);
        serverWorld.resources.set(PlatformResource, 'node');
        serverWorld.resources.set(RealmModeResource, 'ffa_mega');
        const timeRes = { time: 1_000, delta_s: 0.016, delta_ms: 16, frame: 1 };
        serverWorld.resources.set(TimeResource, timeRes);
        await serverWorld.addPlugin(ArenaProtectionPlugin);
        await serverWorld.addPlugin(DeathPlugin);

        const earth = new Entity();
        earth.components.set(PlanetComponent, { id: 'nova:128', name: 'Earth', canLand: true, inhabited: true });
        earth.components.set(MovementStateComponent, {
            position: new Position(1_450, 0), velocity: new Vector(0, 0), rotation: new Angle(0),
            accelerating: 0, turning: 0, turnBack: false,
        });
        const zeroIonAttacker = makeShipEntity({ shipId: 'nova:144', x: 1_500, y: 0, gameMode: 'ffa_mega', kills: 1 });
        zeroIonAttacker.components.set(IonizationComponent, new Stat({ current: 0, max: 0, min: 0, recharge: 0 }));
        const victim = makeShipEntity({ shipId: 'nova:144', x: 1_520, y: 0, gameMode: 'ffa_mega', kills: 1 });
        serverWorld.entities.set('earth', earth);
        serverWorld.entities.set('attacker', zeroIonAttacker);
        serverWorld.entities.set('victim', victim);
        serverWorld.step();

        timeRes.time = 60_000;
        serverWorld.step();
        serverWorld.emit(DamagedEvent, {
            damage: { shield: 10, armor: 0, ionization: 0, ionizationColor: 0, passThroughShield: 0, knockback: 0 },
            damager: 'attacker',
        }, ['victim']);
        serverWorld.step();

        expect(zeroIonAttacker.components.get(IonizationComponent)?.current).toBe(0);
        expect(zeroIonAttacker.components.get(ArenaProtectionComponent)?.weaponsJammedSec).toBeGreaterThan(0);
    });

    it('terminates active non-PD beams immediately on EMP weapon jam without firing submunitions while preserving pointDefenseBeam', () => {
        const world = new World('beam-emp-cutoff');
        const timeRes = { time: 5_000, delta_s: 0.016, delta_ms: 16, frame: 1 };
        world.resources.set(TimeResource, timeRes);
        world.resources.set(PlatformResource, 'node');
        const protState = createArenaProtectionState();
        protState.weaponsJammedUntilByUuid.set('attacker', 7_500);
        world.resources.set(ArenaProtectionStateResource, protState);
        const fireSubsSpy = jasmine.createSpy('fireSubs');
        world.resources.set(FireSubs, fireSubsSpy);
        world.addSystem(BeamSystem);

        const attacker = makeShipEntity({ shipId: 'nova:144', x: 100, y: 100, gameMode: 'ffa_mega', kills: 1 });
        world.entities.set('attacker', attacker);

        const laserData = { ...getDefaultBeamWeaponData(), id: 'beam:laser', guidance: 'beam' as const, shotDuration: 2_000 };
        const pdData = { ...getDefaultBeamWeaponData(), id: 'beam:pd', guidance: 'pointDefenseBeam' as const, shotDuration: 2_000 };

        const makeBeam = (data: typeof laserData | typeof pdData) => new Entity()
            .addComponent(BeamDataComponent, data)
            .addComponent(BeamStateComponent, { inaccuracy: 0 })
            .addComponent(MovementStateComponent, {
                position: new Position(100, 100), velocity: new Vector(0, 0), rotation: new Angle(0),
                accelerating: 0, turning: 0, turnBack: false,
            })
            .addComponent(CreateTime, 4_900)
            .addComponent(SourceComponent, 'attacker');

        world.entities.set('laser-beam', makeBeam(laserData));
        world.entities.set('pd-beam', makeBeam(pdData));

        world.step();

        expect(world.entities.has('laser-beam')).toBeFalse();
        expect(world.entities.has('pd-beam')).toBeTrue();
        expect(fireSubsSpy).not.toHaveBeenCalled();
    });

    it('clears weaponsJammedUntilByUuid and portBeamSeqByUuid on dock/depart even for ships absent from spawnedAtByUuid', async () => {
        const world = new World('nova:130');
        world.addPlugin(DeltaPlugin);
        world.resources.set(PlatformResource, 'node');
        world.resources.set(RealmModeResource, 'ffa_mega');
        const timeRes = { time: 1_000, delta_s: 0.016, delta_ms: 16, frame: 1 };
        world.resources.set(TimeResource, timeRes);
        await world.addPlugin(ArenaProtectionPlugin);
        await world.addPlugin(DeathPlugin);

        const earth = new Entity();
        earth.components.set(PlanetComponent, { id: 'nova:128', name: 'Earth', canLand: true, inhabited: true });
        earth.components.set(MovementStateComponent, {
            position: new Position(1_450, 0), velocity: new Vector(0, 0), rotation: new Angle(0),
            accelerating: 0, turning: 0, turnBack: false,
        });
        // Ship joined/undocked without going through markArenaShipSpawned (not in spawnedAtByUuid)
        const attacker = makeShipEntity({ shipId: 'nova:144', x: 1_500, y: 0, gameMode: 'ffa_mega', kills: 1 });
        const victim = makeShipEntity({ shipId: 'nova:144', x: 1_520, y: 0, gameMode: 'ffa_mega', kills: 1 });
        world.entities.set('earth', earth);
        world.entities.set('attacker', attacker);
        world.entities.set('victim', victim);
        world.step();

        const protState = world.resources.get(ArenaProtectionStateResource)!;
        expect(protState.spawnedAtByUuid.has('attacker')).toBeFalse();

        timeRes.time = 60_000;
        world.step();
        world.emit(DamagedEvent, {
            damage: { shield: 10, armor: 0, ionization: 0, ionizationColor: 0, passThroughShield: 0, knockback: 0 },
            damager: 'attacker',
        }, ['victim']);
        world.step();

        expect(protState.weaponsJammedUntilByUuid.has('attacker')).toBeTrue();
        expect(protState.portBeamSeqByUuid.has('attacker')).toBeTrue();

        // Docking removes the ship entity from the world; next tick must prune both transient maps
        world.entities.delete('attacker');
        timeRes.time = 60_100;
        world.step();
        expect(protState.weaponsJammedUntilByUuid.has('attacker')).toBeFalse();
        expect(protState.portBeamSeqByUuid.has('attacker')).toBeFalse();

        // Direct clearPortAggroOnDock also immediately clears an active weapon jam
        protState.weaponsJammedUntilByUuid.set('attacker', 70_000);
        clearPortAggroOnDock(protState, 'attacker', 'nova:128');
        expect(protState.weaponsJammedUntilByUuid.has('attacker')).toBeFalse();
    });

    it('never grants newbie damage immunity to Tier 0 AI bots (Unified/V4) so players can always damage their armor', async () => {
        const world = new World('nova:130');
        world.addPlugin(DeltaPlugin);
        world.resources.set(PlatformResource, 'node');
        world.resources.set(RealmModeResource, 'ffa_mega');
        const timeRes = { time: 1_000, delta_s: 0.016, delta_ms: 16, frame: 1 };
        world.resources.set(TimeResource, timeRes);
        await world.addPlugin(ArenaProtectionPlugin);
        await world.addPlugin(DeathPlugin);

        const earth = new Entity();
        earth.components.set(PlanetComponent, { id: 'nova:128', name: 'Earth', canLand: true, inhabited: true });
        earth.components.set(MovementStateComponent, {
            position: new Position(1_450, 0), velocity: new Vector(0, 0), rotation: new Angle(0),
            accelerating: 0, turning: 0, turnBack: false,
        });
        const player = makeShipEntity({ shipId: 'nova:133', x: 1_550, y: 0, gameMode: 'ffa_mega', kills: 5 });

        const unifiedBot = new Entity('bot-uni');
        unifiedBot.components.set(ShipComponent, { id: 'nova:128' });
        unifiedBot.components.set(ConquestBotComponent, {
            botId: 'ffa-0',
            callsign: 'Vanguard',
            archetype: 'interceptor',
            personality: 'upgrader',
            aiModel: 'unified',
            mode: 'gather',
            factionGovt: 128,
            homeSystem: 'nova:130',
            tier: 0,
            gatheredCredits: 0,
            lastModeSwitchAt: 0,
            upgradePending: false,
        });
        unifiedBot.components.set(MovementStateComponent, {
            position: new Position(1_520, 0), velocity: new Vector(0, 0), rotation: new Angle(0),
            accelerating: 0, turning: 0, turnBack: false,
        });
        unifiedBot.components.set(ShieldComponent, new Stat({ current: 0, max: 50, min: 0, recharge: 0 }));
        unifiedBot.components.set(ArmorComponent, new Stat({ current: 100, max: 100, min: 0, recharge: 0 }));

        const newbieHuman = makeShipEntity({
            shipId: 'nova:128', x: 3_000, y: 0, gameMode: 'ffa_mega', shield: 0, armor: 100, kills: 0,
        });

        world.entities.set('earth', earth);
        world.entities.set('player', player);
        world.entities.set('bot-uni', unifiedBot);
        world.entities.set('human-newbie', newbieHuman);
        world.step();

        // AI bot must NOT get spawnProtected even at Tier 0 with 0 cargo inside safe orbit
        expect(unifiedBot.components.get(ArenaProtectionComponent)?.spawnProtected).toBeFalse();
        expect(newbieHuman.components.get(ArenaProtectionComponent)?.spawnProtected).toBeTrue();

        // Shooting the Tier 0 Unified bot reduces its armor immediately
        world.emit(DamagedEvent, {
            damage: { shield: 0, armor: 35, ionization: 0, ionizationColor: 0, passThroughShield: 0, knockback: 0 },
            damager: 'player',
        }, ['bot-uni']);
        world.step();
        expect(unifiedBot.components.get(ArmorComponent)?.current).toBe(65);

        // Shooting a protected human newbie is still blocked and surfaces a notice
        world.emit(DamagedEvent, {
            damage: { shield: 0, armor: 35, ionization: 0, ionizationColor: 0, passThroughShield: 0, knockback: 0 },
            damager: 'player',
        }, ['human-newbie']);
        world.step();
        expect(newbieHuman.components.get(ArmorComponent)?.current).toBe(100);
        expect(player.components.get(BoardingNoticeComponent)?.text).toContain('NEWBIE PROTECTION');
    });

    it('makes escorts respect planet safe zones and ensures port defense EMP-jams and shoots offending escorts directly', async () => {
        const world = new World('nova:130');
        world.addPlugin(DeltaPlugin);
        world.resources.set(PlatformResource, 'node');
        world.resources.set(RealmModeResource, 'ffa_mega');
        const timeRes = { time: 1_000, delta_s: 0.016, delta_ms: 16, frame: 1 };
        world.resources.set(TimeResource, timeRes);
        await world.addPlugin(ArenaProtectionPlugin);
        await world.addPlugin(DeathPlugin);
        world.addSystem(EscortDefenseSystem);

        const earth = new Entity();
        earth.components.set(PlanetComponent, { id: 'nova:128', name: 'Earth', canLand: true, inhabited: true });
        earth.components.set(MovementStateComponent, {
            position: new Position(1_450, 0), velocity: new Vector(0, 0), rotation: new Angle(0),
            accelerating: 0, turning: 0, turnBack: false,
        });

        const owner = makeShipEntity({ shipId: 'nova:133', x: 2_300, y: 0, gameMode: 'ffa_mega', kills: 2 });
        owner.components.set(EscortRosterComponent, {
            contracts: [{ id: 'esc-1', shipId: 'nova:144', dailyPay: 100 }],
        });
        owner.components.set(EscortOrderComponent, { mode: 'defend', sequence: 1 });
        owner.components.set(TargetComponent, { target: 'peaceful-target' });

        const escort = new Entity('escort');
        escort.components.set(ShipComponent, { id: 'nova:144' });
        escort.components.set(HiredEscortComponent, { ownerUuid: 'owner', contractId: 'esc-1', slot: 0 });
        escort.components.set(MultiplayerData, { owner: 'server' });
        escort.components.set(TargetComponent, { target: undefined });
        escort.components.set(MovementStateComponent, {
            position: new Position(1_530, 0), velocity: new Vector(0, 0), rotation: new Angle(0),
            accelerating: 0, turning: 0, turnBack: false,
        });
        escort.components.set(ShieldComponent, new Stat({ current: 200, max: 200, min: 0, recharge: 0 }));
        escort.components.set(ArmorComponent, new Stat({ current: 200, max: 200, min: 0, recharge: 0 }));
        escort.components.set(IonizationComponent, new Stat({ current: 0, max: 100, min: 0, recharge: 0 }));
        escort.components.set(WeaponsStateComponent, new Map([['nova:128', { count: 1, firing: true }]]));

        const peacefulTarget = makeShipEntity({ shipId: 'nova:144', x: 1_500, y: 0, gameMode: 'ffa_mega', kills: 1 });
        peacefulTarget.components.set(TargetComponent, { target: undefined });

        world.entities.set('earth', earth);
        world.entities.set('owner', owner);
        world.entities.set('escort', escort);
        world.entities.set('peaceful-target', peacefulTarget);

        // Move owner within escort leash (near planet safe zone edge) and verify escort holds fire
        owner.components.get(MovementStateComponent)!.position = new Position(1_750, 0);
        world.step();
        expect(peacefulTarget.components.get(ArenaProtectionComponent)?.safeOrbit).toBeTrue();
        expect(escort.components.get(TargetComponent)?.target).toBeUndefined();

        // If the escort DOES fire into the planet safe zone (e.g. player orders 'attack'),
        // port defense must EMP-jam and then shoot the escort itself even if owner is out of range!
        owner.components.get(MovementStateComponent)!.position = new Position(3_000, 0);
        const shot = new Entity('escort-shot');
        shot.components.set(SourceComponent, 'escort');
        world.entities.set('escort-shot', shot);

        timeRes.time = 60_000;
        world.step();
        world.emit(DamagedEvent, {
            damage: { shield: 15, armor: 0, ionization: 0, ionizationColor: 0, passThroughShield: 0, knockback: 0 },
            damager: 'escort-shot',
        }, ['peaceful-target']);
        world.step();

        const protState = world.resources.get(ArenaProtectionStateResource)!;
        expect(isShipWeaponsJammed(protState, escort, 'escort', timeRes.time)).toBeTrue();
        expect(escort.components.get(IonizationComponent)?.current).toBe(ARENA_PORT_EMP_IONIZATION);
        expect(escort.components.get(WeaponsStateComponent)?.get('nova:128')?.firing).toBeFalse();

        // Repeat shot from escort locks heavy port defense battery directly onto the escort!
        timeRes.time = 63_000;
        world.emit(DamagedEvent, {
            damage: { shield: 15, armor: 0, ionization: 0, ionizationColor: 0, passThroughShield: 0, knockback: 0 },
            damager: 'escort-shot',
        }, ['peaceful-target']);
        world.step();

        expect(escort.components.get(ArenaProtectionComponent)?.portAggroSec).toBeGreaterThan(0);
        expect(escort.components.get(ShieldComponent)!.current).toBeLessThan(200);
    });

    it('preserves Story Co-op combat near inhabited planets for hired escorts and Carrier bay fighters', async () => {
        const world = new World('nova:130');
        world.addPlugin(DeltaPlugin);
        world.resources.set(PlatformResource, 'node');
        world.resources.set(RealmModeResource, 'story');
        const timeRes = { time: 1_000, delta_s: 0.016, delta_ms: 16, frame: 1 };
        world.resources.set(TimeResource, timeRes);
        await world.addPlugin(ArenaProtectionPlugin);
        world.addSystem(EscortDefenseSystem);

        const earth = new Entity();
        earth.components.set(PlanetComponent, { id: 'nova:128', name: 'Earth', canLand: true, inhabited: true });
        earth.components.set(MovementStateComponent, {
            position: new Position(1_450, 0), velocity: new Vector(0, 0), rotation: new Angle(0),
            accelerating: 0, turning: 0, turnBack: false,
        });

        const owner = makeShipEntity({ shipId: 'nova:133', x: 1_650, y: 0, gameMode: 'story', kills: 2 });
        owner.components.set(EscortRosterComponent, {
            contracts: [{ id: 'esc-story', shipId: 'nova:144', dailyPay: 100 }],
        });
        owner.components.set(EscortOrderComponent, { mode: 'defend', sequence: 1 });
        owner.components.set(TargetComponent, { target: 'pirate' });
        owner.components.set(WeaponsStateComponent, new Map([['nova:128', { count: 1, firing: true }]]));

        const escort = new Entity('escort');
        escort.components.set(ShipComponent, { id: 'nova:144' });
        escort.components.set(HiredEscortComponent, { ownerUuid: 'owner', contractId: 'esc-story', slot: 0 });
        escort.components.set(MultiplayerData, { owner: 'server' });
        escort.components.set(TargetComponent, { target: undefined });
        escort.components.set(MovementStateComponent, {
            position: new Position(1_600, 0), velocity: new Vector(0, 0), rotation: new Angle(0),
            accelerating: 0, turning: 0, turnBack: false,
        });

        const pirate = new Entity('pirate');
        pirate.components.set(ShipComponent, { id: 'nova:133' });
        pirate.components.set(TargetComponent, { target: 'owner' });
        pirate.components.set(MovementStateComponent, {
            position: new Position(1_500, 0), velocity: new Vector(0, 0), rotation: new Angle(0),
            accelerating: 0, turning: 0, turnBack: false,
        });

        const fighter = new Entity('bay-fighter');
        fighter.components.set(ShipComponent, { id: 'nova:144' });
        fighter.components.set(SourceComponent, 'owner');
        fighter.components.set(MovementStateComponent, {
            position: new Position(1_560, 0), velocity: new Vector(0, 0), rotation: new Angle(0),
            accelerating: 0, turning: 0, turnBack: false,
        });

        world.entities.set('earth', earth);
        world.entities.set('owner', owner);
        world.entities.set('escort', escort);
        world.entities.set('pirate', pirate);
        world.entities.set('bay-fighter', fighter);

        world.step();
        const protState = world.resources.get(ArenaProtectionStateResource)!;
        expect(protState.inhabitedPorts.length).toBe(0);
        expect(escort.components.get(TargetComponent)?.target).toBe('pirate');
        expect(isLiveCombatTarget(
            world.entities, 'pirate', 'bay-fighter', 'owner', owner, protState, timeRes.time, 'story',
        )).toBeTrue();
    });

    it('blocks stale LastAttackerComponent from triggering safe-orbit attacks by escorts or bay fighters', async () => {
        const world = new World('nova:130');
        world.addPlugin(DeltaPlugin);
        world.resources.set(PlatformResource, 'node');
        world.resources.set(RealmModeResource, 'ffa_mega');
        const timeRes = { time: 1_000, delta_s: 0.016, delta_ms: 16, frame: 1 };
        world.resources.set(TimeResource, timeRes);
        await world.addPlugin(ArenaProtectionPlugin);
        world.addSystem(EscortDefenseSystem);

        const earth = new Entity();
        earth.components.set(PlanetComponent, { id: 'nova:128', name: 'Earth', canLand: true, inhabited: true });
        earth.components.set(MovementStateComponent, {
            position: new Position(1_450, 0), velocity: new Vector(0, 0), rotation: new Angle(0),
            accelerating: 0, turning: 0, turnBack: false,
        });

        const owner = makeShipEntity({ shipId: 'nova:133', x: 1_750, y: 0, gameMode: 'ffa_mega', kills: 2 });
        owner.components.set(EscortRosterComponent, {
            contracts: [{ id: 'esc-1', shipId: 'nova:144', dailyPay: 100 }],
        });
        owner.components.set(EscortOrderComponent, { mode: 'defend', sequence: 1 });
        // Stale LastAttackerComponent from minutes ago — outsideCombatPairAt is NOT set.
        owner.components.set(LastAttackerComponent, 'old-attacker');

        const escort = new Entity('escort');
        escort.components.set(ShipComponent, { id: 'nova:144' });
        escort.components.set(HiredEscortComponent, { ownerUuid: 'owner', contractId: 'esc-1', slot: 0 });
        escort.components.set(MultiplayerData, { owner: 'server' });
        escort.components.set(TargetComponent, { target: undefined });
        escort.components.set(LastAttackerComponent, 'old-attacker');
        escort.components.set(MovementStateComponent, {
            position: new Position(1_700, 0), velocity: new Vector(0, 0), rotation: new Angle(0),
            accelerating: 0, turning: 0, turnBack: false,
        });

        const oldAttacker = makeShipEntity({ shipId: 'nova:144', x: 1_500, y: 0, gameMode: 'ffa_mega', kills: 1 });
        oldAttacker.components.set(TargetComponent, { target: undefined });

        const fighter = new Entity('bay-fighter');
        fighter.components.set(ShipComponent, { id: 'nova:144' });
        fighter.components.set(SourceComponent, 'owner');
        fighter.components.set(LastAttackerComponent, 'old-attacker');

        world.entities.set('earth', earth);
        world.entities.set('owner', owner);
        world.entities.set('escort', escort);
        world.entities.set('old-attacker', oldAttacker);
        world.entities.set('bay-fighter', fighter);

        world.step();
        const protState = world.resources.get(ArenaProtectionStateResource)!;
        expect(oldAttacker.components.get(ArenaProtectionComponent)?.safeOrbit).toBeTrue();
        expect(escort.components.get(TargetComponent)?.target).toBeUndefined();
        expect(isLiveCombatTarget(
            world.entities, 'old-attacker', 'bay-fighter', 'owner', owner, protState, timeRes.time, 'ffa_mega',
        )).toBeFalse();
    });

    it('does not punish the flagship when an escort finishes an outside-orbit fight against a ship that shot the escort', async () => {
        const world = new World('nova:130');
        world.addPlugin(DeltaPlugin);
        world.resources.set(PlatformResource, 'node');
        world.resources.set(RealmModeResource, 'ffa_mega');
        const timeRes = { time: 10_000, delta_s: 0.016, delta_ms: 16, frame: 1 };
        world.resources.set(TimeResource, timeRes);
        await world.addPlugin(ArenaProtectionPlugin);
        await world.addPlugin(DeathPlugin);

        const earth = new Entity();
        earth.components.set(PlanetComponent, { id: 'nova:128', name: 'Earth', canLand: true, inhabited: true });
        earth.components.set(MovementStateComponent, {
            position: new Position(1_450, 0), velocity: new Vector(0, 0), rotation: new Angle(0),
            accelerating: 0, turning: 0, turnBack: false,
        });

        const owner = makeShipEntity({ shipId: 'nova:133', x: 2_600, y: 0, gameMode: 'ffa_mega', kills: 2 });
        const escort = new Entity('escort');
        escort.components.set(ShipComponent, { id: 'nova:144' });
        escort.components.set(HiredEscortComponent, { ownerUuid: 'owner', contractId: 'esc-1', slot: 0 });
        escort.components.set(MovementStateComponent, {
            position: new Position(2_500, 0), velocity: new Vector(0, 0), rotation: new Angle(0),
            accelerating: 0, turning: 0, turnBack: false,
        });
        escort.components.set(ShieldComponent, new Stat({ current: 200, max: 200, min: 0, recharge: 0 }));
        escort.components.set(ArmorComponent, new Stat({ current: 200, max: 200, min: 0, recharge: 0 }));

        const raider = makeShipEntity({ shipId: 'nova:144', x: 2_550, y: 0, gameMode: 'ffa_mega', kills: 1 });

        const escortShot = new Entity('escort-shot');
        escortShot.components.set(SourceComponent, 'escort');

        world.entities.set('earth', earth);
        world.entities.set('owner', owner);
        world.entities.set('escort', escort);
        world.entities.set('raider', raider);
        world.entities.set('escort-shot', escortShot);
        world.step();

        // Raider attacks escort OUTSIDE safe orbit (sets outsideCombatPairAt for escort|raider)
        world.emit(DamagedEvent, {
            damage: { shield: 20, armor: 0, ionization: 0, ionizationColor: 0, passThroughShield: 0, knockback: 0 },
            damager: 'raider',
        }, ['escort']);
        world.step();

        // Raider flees inside Earth's safe orbit 2s later; escort returns fire
        timeRes.time = 12_000;
        raider.components.get(MovementStateComponent)!.position = new Position(1_500, 0);
        world.step();
        world.emit(DamagedEvent, {
            damage: { shield: 20, armor: 0, ionization: 0, ionizationColor: 0, passThroughShield: 0, knockback: 0 },
            damager: 'escort-shot',
        }, ['raider']);
        world.step();

        const protState = world.resources.get(ArenaProtectionStateResource)!;
        expect(isShipWeaponsJammed(protState, owner, 'owner', timeRes.time)).toBeFalse();
        expect(isShipWeaponsJammed(protState, escort, 'escort', timeRes.time)).toBeFalse();
        expect(owner.components.get(ArenaProtectionComponent)?.portAggroSec).toBeUndefined();
        expect(escort.components.get(ArenaProtectionComponent)?.portAggroSec).toBeUndefined();
    });

    it('handles Team Conquest bot-vs-bot bay home-port defense, direct bay-fighter port retaliation without RealmModeResource, and preserves EMP notices', async () => {
        // Part A: Team Conquest AI Carrier defending its own home port against an invading AI bot
        const conquestWorld = new World('nova:130');
        conquestWorld.addPlugin(DeltaPlugin);
        conquestWorld.resources.set(PlatformResource, 'node');
        conquestWorld.resources.set(RealmModeResource, 'conquest');
        const cTime = { time: 5_000, delta_s: 0.016, delta_ms: 16, frame: 1 };
        conquestWorld.resources.set(TimeResource, cTime);
        await conquestWorld.addPlugin(ArenaProtectionPlugin);

        const fedPort = new Entity();
        fedPort.components.set(PlanetComponent, { id: 'nova:128', name: 'Earth', canLand: true, inhabited: true });
        fedPort.components.set(PlanetDataComponent, { government: 128 } as never);
        fedPort.components.set(MovementStateComponent, {
            position: new Position(1_450, 0), velocity: new Vector(0, 0), rotation: new Angle(0),
            accelerating: 0, turning: 0, turnBack: false,
        });
        const makeBot = (id: string, govt: number, x: number) => {
            const e = new Entity(id);
            e.components.set(ShipComponent, { id: 'nova:144' });
            e.components.set(ConquestBotComponent, {
                botId: id, callsign: id, archetype: 'capital', personality: 'upgrader',
                mode: 'attack', factionGovt: govt, homeSystem: 'nova:130',
                tier: 3, gatheredCredits: 0, lastModeSwitchAt: 0, upgradePending: false,
            });
            e.components.set(MovementStateComponent, {
                position: new Position(x, 0), velocity: new Vector(0, 0), rotation: new Angle(0),
                accelerating: 0, turning: 0, turnBack: false,
            });
            return e;
        };
        const fedCarrier = makeBot('fed-carrier', 128, 1_600);
        const invaderBot = makeBot('invader', 132, 1_500);
        const fedFighter = new Entity('fed-fighter');
        fedFighter.components.set(ShipComponent, { id: 'nova:144' });
        fedFighter.components.set(SourceComponent, 'fed-carrier');

        conquestWorld.entities.set('fed-port', fedPort);
        conquestWorld.entities.set('fed-carrier', fedCarrier);
        conquestWorld.entities.set('invader', invaderBot);
        conquestWorld.entities.set('fed-fighter', fedFighter);
        conquestWorld.step();

        const cProtState = conquestWorld.resources.get(ArenaProtectionStateResource)!;
        expect(isLiveCombatTarget(
            conquestWorld.entities, 'invader', 'fed-fighter', 'fed-carrier', fedCarrier, cProtState, cTime.time, 'conquest',
        )).toBeTrue();

        // Part B: Omitting RealmModeResource still keeps bay fighter weaponsJammedUntilByUuid alive across ticks
        // AND shooting a protected starter Shuttle in safe orbit preserves the Port Defense EMP notice
        const mixedWorld = new World('nova:130');
        mixedWorld.addPlugin(DeltaPlugin);
        mixedWorld.resources.set(PlatformResource, 'node');
        const mTime = { time: 20_000, delta_s: 0.016, delta_ms: 16, frame: 1 };
        mixedWorld.resources.set(TimeResource, mTime);
        await mixedWorld.addPlugin(ArenaProtectionPlugin);
        await mixedWorld.addPlugin(DeathPlugin);

        const earth = new Entity();
        earth.components.set(PlanetComponent, { id: 'nova:128', name: 'Earth', canLand: true, inhabited: true });
        earth.components.set(MovementStateComponent, {
            position: new Position(1_450, 0), velocity: new Vector(0, 0), rotation: new Angle(0),
            accelerating: 0, turning: 0, turnBack: false,
        });
        const carrier = makeShipEntity({ shipId: 'nova:133', x: 2_600, y: 0, gameMode: 'ffa_mega', kills: 3 });
        const bayFighter = new Entity('bay-fighter');
        bayFighter.components.set(ShipComponent, { id: 'nova:144' });
        bayFighter.components.set(SourceComponent, 'carrier');
        bayFighter.components.set(MovementStateComponent, {
            position: new Position(1_530, 0), velocity: new Vector(0, 0), rotation: new Angle(0),
            accelerating: 0, turning: 0, turnBack: false,
        });
        bayFighter.components.set(ShieldComponent, new Stat({ current: 100, max: 100, min: 0, recharge: 0 }));
        bayFighter.components.set(ArmorComponent, new Stat({ current: 100, max: 100, min: 0, recharge: 0 }));
        bayFighter.components.set(IonizationComponent, new Stat({ current: 0, max: 100, min: 0, recharge: 0 }));

        const newbie = makeShipEntity({
            shipId: 'nova:128', x: 1_500, y: 0, gameMode: 'ffa_mega', shield: 50, armor: 100, kills: 0,
        });
        const bayShot = new Entity('bay-shot');
        bayShot.components.set(SourceComponent, 'bay-fighter');

        mixedWorld.entities.set('earth', earth);
        mixedWorld.entities.set('carrier', carrier);
        mixedWorld.entities.set('bay-fighter', bayFighter);
        mixedWorld.entities.set('newbie', newbie);
        mixedWorld.entities.set('bay-shot', bayShot);
        mixedWorld.step();

        mixedWorld.emit(DamagedEvent, {
            damage: { shield: 20, armor: 0, ionization: 0, ionizationColor: 0, passThroughShield: 0, knockback: 0 },
            damager: 'bay-shot',
        }, ['newbie']);
        mixedWorld.step();

        // Advance one tick so ArenaProtectionTickSystem runs its activeUuids pruning pass
        mTime.time = 20_500;
        mixedWorld.step();

        const mProtState = mixedWorld.resources.get(ArenaProtectionStateResource)!;
        expect(isShipWeaponsJammed(mProtState, bayFighter, 'bay-fighter', mTime.time)).toBeTrue();
        expect(bayFighter.components.get(ArenaProtectionComponent)?.weaponsJammedSec).toBeGreaterThan(0);
        // Port Security warning notice must NOT be clobbered by SAFE ORBIT fallback notice
        expect(carrier.components.get(BoardingNoticeComponent)?.text).toContain('SECURITY');
        expect(newbie.components.get(ShieldComponent)?.current).toBe(50);
    });

    it('triggers 1s EMP + yellow warning on empty-space weapon discharge inside 220u, ignores outside 220u, and escalates to 15s red aggro on repeat shot', () => {
        const state = createArenaProtectionState();
        const ports = [{ id: 'nova:128', name: 'Earth', x: 1_450, y: 0, govt: 128 }];

        // Outside 220u: discharging weapons is completely ignored
        const outside = evaluatePortDefenseOnWeaponDischarge(
            state, 'pilot', 1_450 + ARENA_PORT_DEFENSE_ORBIT_RADIUS + 5, 0, 10_000, ports,
        );
        expect(outside.kind).toBe('none');

        // 1st shot inside 220u (hitting nobody) -> warning_emp
        const first = evaluatePortDefenseOnWeaponDischarge(
            state, 'pilot', 1_550, 0, 10_000, ports,
        );
        expect(first.kind).toBe('warning_emp');
        expect(state.portWarningsByKey.size).toBe(1);
        expect(state.portAggroByKey.size).toBe(0);

        // Simultaneous second gun within 1s EMP grace (< 1000ms) must NOT double-escalate
        const withinGrace = evaluatePortDefenseOnWeaponDischarge(
            state, 'pilot', 1_550, 0, 10_250, ports,
        );
        expect(withinGrace.kind).toBe('none');
        expect(state.portAggroByKey.size).toBe(0);

        // Repeat shot after 1s EMP ends -> escalates to 15s red hostile aggro!
        const second = evaluatePortDefenseOnWeaponDischarge(
            state, 'pilot', 1_550, 0, 11_050, ports,
        );
        expect(second.kind).toBe('aggro');
        if (second.kind === 'aggro') {
            expect(second.newlyTriggered).toBeTrue();
        }
        expect(state.portWarningsByKey.size).toBe(0);
        expect(state.portAggroByKey.size).toBe(1);
        expect(state.portAggroByKey.get('nova:128:pilot')?.expiresAt).toBe(11_050 + ARENA_PORT_AGGRO_DURATION_MS);
    });

    it('denies landing on hostile planets both client-side (decision + descent abort) and server-authoritatively in CombatLedger while allowing peaceful planets', async () => {
        // 1. Client landingDecision & message
        const candidate = {
            uuid: 'earth-ent',
            id: 'nova:128',
            name: 'Earth',
            distanceSquared: 100,
            canLand: true,
            inhabited: true,
        };
        expect(landingDecision('earth-ent', candidate, 0, { hostilePort: true })).toEqual({
            action: 'refuse',
            reason: 'hostile-port',
        });
        expect(landingResultMessage({ outcome: 'rejected', reason: 'hostile-port', planetName: 'Earth' }))
            .toContain('denies landing');

        // 2. Client LandingLifecycleSystem aborts an in-progress landing descent if port turns hostile
        const clientWorld = new World('nova:130');
        clientWorld.resources.set(PlatformResource, 'browser');
        clientWorld.resources.set(TimeResource, { time: 5_000, delta_s: 0.016, delta_ms: 16, frame: 1 });
        clientWorld.addSystem(LandingLifecycleSystem);
        const rejectedReasons: string[] = [];
        clientWorld.events.get(LandingResultEvent).subscribe(ev => {
            if (ev.outcome === 'rejected') rejectedReasons.push(ev.reason);
        });
        const earthEnt = new Entity('earth-ent');
        earthEnt.components.set(PlanetComponent, { id: 'nova:128', name: 'Earth', canLand: true, inhabited: true });
        const pilot = makeShipEntity({ shipId: 'nova:144', x: 1_500, y: 0, gameMode: 'ffa_mega', kills: 1 });
        pilot.components.set(PlayerShipSelector, undefined);
        pilot.components.set(ArenaProtectionComponent, {
            spawnProtected: false,
            safeOrbit: true,
            portAggroSec: 15,
            portAggroPlanetIds: ['nova:128'],
        });
        pilot.components.set(LandingStateComponent, {
            phase: 'descending' as const,
            planetId: 'nova:128',
            planetUuid: 'earth-ent',
            planetX: 1_450,
            planetY: 0,
            startX: 1_500,
            startY: 0,
            startedAt: 4_900,
            elapsedMs: 100,
            durationMs: LANDING_DESCENT_DURATION_MS,
        });
        clientWorld.entities.set('earth-ent', earthEnt);
        clientWorld.entities.set('pilot', pilot);
        clientWorld.step();
        expect(pilot.components.has(LandingStateComponent)).toBeFalse();
        expect(rejectedReasons).toEqual(['hostile-port']);

        // 3. Server-authoritative CombatLedger.transact('open') denies hostile Earth, allows Mars, then allows Earth after expiry
        const gameData = new MockGameData();
        gameData.data.Ship.map.set('nova:128', { ...getDefaultShipData(), id: 'nova:128', fuelCapacity: 200, cost: 1000 });
        gameData.data.Planet.map.set('nova:128', {
            ...getDefaultPlanetData(),
            id: 'nova:128',
            name: 'Earth',
            canLand: true,
            inhabited: true,
            position: [1_450, 0],
        });
        gameData.data.Planet.map.set('nova:158', {
            ...getDefaultPlanetData(),
            id: 'nova:158',
            name: 'Mars',
            canLand: true,
            inhabited: true,
            position: [2_450, 0],
        });
        gameData.data.System.map.set('nova:130', {
            ...getDefaultSystemData(),
            id: 'nova:130',
            name: 'Sol',
            planets: ['nova:128', 'nova:158'],
        });
        const storedState = createInitialPlayerState();
        storedState.gameMode = 'ffa_mega';
        storedState.currentSystem = 'nova:130';
        storedState.shipId = 'nova:128';
        const store = {
            get: async () => structuredClone(storedState),
        } as unknown as PlayerStorePort;
        const ledger = new CombatLedger(store, gameData);
        const authority = await ledger.get('tok-hostile', 'ffa_mega');
        authority.system = 'nova:130';
        authority.setPortHostilePlanets([{ planetId: 'nova:128', remainingMs: 15_000 }]);

        let errMsg = '';
        try {
            await ledger.transact('tok-hostile', {
                action: 'open',
                planet: 'nova:128',
                revision: authority.balance.revision,
                state: authority.state,
            });
        } catch (err) {
            errMsg = err instanceof Error ? err.message : String(err);
        }
        expect(errMsg).toContain('denies landing — security hostile');
        expect(authority.landed).toBeUndefined();

        // Peaceful planet (Mars / nova:158) is NOT hostile to this pilot -> authority returns 0 remaining ms
        expect(authority.portHostileRemainingMs('nova:158')).toBe(0);
        expect(authority.portHostileRemainingMs('nova:128')).toBeGreaterThan(0);

        // Once 15s hostility clears, Earth landing succeeds!
        authority.setPortHostilePlanets([]);
        const ok = await ledger.transact('tok-hostile', {
            action: 'open',
            planet: 'nova:128',
            revision: authority.balance.revision,
            state: authority.state,
        });
        expect(ok.landed).toBe('nova:128');
    });

    it('tracks orbiting inhabited moons dynamically so the 220u sentry perimeter moves with the moon', async () => {
        const world = new World('nova:130');
        world.addPlugin(DeltaPlugin);
        world.resources.set(PlatformResource, 'node');
        world.resources.set(RealmModeResource, 'ffa_mega');
        const timeRes = { time: 10_000, delta_s: 0.016, delta_ms: 16, frame: 1 };
        world.resources.set(TimeResource, timeRes);
        await world.addPlugin(ArenaProtectionPlugin);
        await world.addPlugin(DeathPlugin);

        const europa = new Entity('europa');
        europa.components.set(PlanetComponent, { id: 'nova:160', name: 'Europa', canLand: true, inhabited: true });
        const europaMov = {
            position: new Position(3_000, 0), velocity: new Vector(0, 0), rotation: new Angle(0),
            accelerating: 0, turning: 0, turnBack: false,
        };
        europa.components.set(MovementStateComponent, europaMov);

        const attacker = makeShipEntity({ shipId: 'nova:144', x: 3_050, y: 0, gameMode: 'ffa_mega', kills: 1 });
        const victim = makeShipEntity({ shipId: 'nova:144', x: 3_060, y: 0, gameMode: 'ffa_mega', kills: 1 });
        const auth = new CombatAuthority(
            { persist() {} } as unknown as CombatLedger,
            'tok-moon',
            { shipId: 'nova:144', fuel: 100, ammo: {}, revision: 1 },
            attacker.components.get(PlayerStateComponent)!,
        );
        attacker.components.set(CombatAuthorityComponent, auth);
        world.entities.set('europa', europa);
        world.entities.set('attacker', attacker);
        world.entities.set('victim', victim);
        world.step();

        // Trigger warning then aggro
        world.emit(DamagedEvent, { damage: { shield: 10, armor: 0, ionization: 0, ionizationColor: 0, passThroughShield: 0, knockback: 0 }, damager: 'attacker' }, ['victim']);
        world.step();
        timeRes.time = 11_500;
        world.emit(DamagedEvent, { damage: { shield: 10, armor: 0, ionization: 0, ionizationColor: 0, passThroughShield: 0, knockback: 0 }, damager: 'attacker' }, ['victim']);
        world.step();
        expect(auth.portHostileRemainingMs('nova:160')).toBeGreaterThan(0);

        // Now Europa orbits 500u away, leaving attacker outside the moved moon's 220u sentry ring!
        const shieldBeforeOrbit = attacker.components.get(ShieldComponent)!.current;
        europaMov.position = new Position(3_500, 0);
        timeRes.time = 12_200;
        world.step();
        expect(attacker.components.get(ShieldComponent)!.current).toBe(shieldBeforeOrbit);

        // Attacker flies into Europa's new 220u orbit -> sentries immediately fire from the updated position!
        attacker.components.get(MovementStateComponent)!.position = new Position(3_580, 0);
        timeRes.time = 12_800;
        world.step();
        expect(attacker.components.get(ShieldComponent)!.current).toBeLessThan(shieldBeforeOrbit);
        expect(attacker.components.get(ArenaProtectionComponent)?.portBeamPx).toBe(3_500);
    });

    it('hooks ServerFireIntentSystem & WeaponsSystem so 1st shot inside 220u fires 1s EMP without multi-gun double-escalation and 2nd shot triggers 15s red hostility', async () => {
        const world = new World('nova:130');
        world.addPlugin(DeltaPlugin);
        world.resources.set(PlatformResource, 'node');
        world.resources.set(RealmModeResource, 'ffa_mega');
        const timeRes = { time: 10_000, delta_s: 0.016, delta_ms: 16, frame: 1 };
        world.resources.set(TimeResource, timeRes);
        await world.addPlugin(ArenaProtectionPlugin);
        await world.addPlugin(DeathPlugin);

        const blasterData = {
            ...getDefaultProjectileWeaponData(),
            id: 'nova:128',
            reload: 50,
            fireSimultaneously: true,
        };
        const pdData = {
            ...getDefaultProjectileWeaponData(),
            id: 'nova:200',
            reload: 50,
            guidance: 'pointDefense' as const,
        };
        let shotsSpawned = 0;
        const makeEntry = (data: typeof blasterData | typeof pdData): WeaponEntry => ({
            data,
            syncAsFireEvent: true,
            getEntityMap: () => world.entities,
            fireFromEntityDetailed: () => {
                shotsSpawned++;
                return {
                    entity: new Entity(),
                    position: new Position(1_500, 0),
                    rotation: new Angle(0),
                    sourceVelocity: new Vector(0, 0),
                    inaccuracy: 0,
                };
            },
        } as unknown as WeaponEntry);

        const entries = new Gettable<WeaponEntry>(async id =>
            id === 'nova:200' ? makeEntry(pdData) : makeEntry(blasterData));
        await entries.get('nova:128');
        await entries.get('nova:200');
        world.resources.set(WeaponEntries, entries);
        world.addSystem(WeaponsSystem);
        world.addSystem(ServerFireIntentSystem);

        const earth = new Entity('earth');
        earth.components.set(PlanetComponent, { id: 'nova:128', name: 'Earth', canLand: true, inhabited: true });
        earth.components.set(MovementStateComponent, {
            position: new Position(1_450, 0), velocity: new Vector(0, 0), rotation: new Angle(0),
            accelerating: 0, turning: 0, turnBack: false,
        });
        world.entities.set('earth', earth);

        // Human player inside 220u with 2 mounted blasters + point defense
        const player = makeShipEntity({ shipId: 'nova:128', x: 1_510, y: 0, gameMode: 'ffa_mega', kills: 0 });
        player.components.set(MultiplayerData, { owner: 'client-1' });
        player.components.set(WeaponsStateComponent, new Map([
            ['nova:128', { count: 2, firing: false }],
            ['nova:200', { count: 1, firing: false }],
        ]));
        const fireLedger = new CombatLedger(
            { get: async () => undefined } as unknown as PlayerStorePort,
            new MockGameData(),
        );
        const auth = new CombatAuthority(
            fireLedger,
            'tok-fire',
            { shipId: 'nova:128', fuel: 100, ammo: {}, revision: 1 },
            player.components.get(PlayerStateComponent)!,
        );
        player.components.set(CombatAuthorityComponent, auth);
        world.entities.set('player', player);
        world.step();

        const protState = world.resources.get(ArenaProtectionStateResource)!;

        // 1. Point defense firing inside 220u NEVER triggers port security
        timeRes.time = 10_100;
        player.components.set(FireIntentComponent, {
            shots: [{ seq: 1, weaponId: 'nova:200', seed: 1, exitIndex: 0 }],
        });
        world.step();
        expect(shotsSpawned).toBe(1);
        expect(protState.portWarningsByKey.size).toBe(0);
        expect(protState.portAggroByKey.size).toBe(0);

        // 2. Simultaneous 2-gun blaster salvo inside 220u: 1st copy fires, triggers 1s EMP + yellow warning,
        //    cuts off 2nd simultaneous copy immediately (no double-escalation!), preserves newbie spawnProtected!
        timeRes.time = 10_300;
        player.components.set(FireIntentComponent, {
            shots: [
                { seq: 2, weaponId: 'nova:128', seed: 2, exitIndex: 0 },
                { seq: 3, weaponId: 'nova:128', seed: 3, exitIndex: 1 },
            ],
        });
        world.step();
        expect(shotsSpawned).toBe(2); // 2nd simultaneous copy blocked by immediate EMP jam!
        expect(protState.portWarningsByKey.size).toBe(1);
        expect(protState.portAggroByKey.size).toBe(0);
        expect(isShipWeaponsJammed(protState, player, 'player', 10_300)).toBeTrue();
        expect(player.components.get(ArenaProtectionComponent)?.portWarnPlanetId).toBe('nova:128');
        expect(player.components.get(ArenaProtectionComponent)?.spawnProtected).toBeTrue();

        // 3. After 1s EMP wears off, firing again inside 220u immediately escalates to 15s red aggro + live fire + docking denial!
        timeRes.time = 11_400;
        player.components.set(FireIntentComponent, {
            shots: [{ seq: 4, weaponId: 'nova:128', seed: 4, exitIndex: 0 }],
        });
        world.step();
        expect(protState.portAggroByKey.size).toBe(1);
        expect(player.components.get(ArenaProtectionComponent)?.portAggroPlanetIds).toEqual(['nova:128']);
        expect(player.components.get(ShieldComponent)!.current).toBeLessThan(200);
        expect(auth.portHostileRemainingMs('nova:128')).toBeGreaterThan(0);

        // 4. Server-owned NPC firing inside 220u via WeaponsSystem also gets EMP-warned & firing cut off!
        const npc = new Entity('npc-bot');
        npc.components.set(ShipComponent, { id: 'nova:144' });
        npc.components.set(ConquestBotComponent, {
            botId: 'bot-1', callsign: 'Tester', archetype: 'interceptor', personality: 'upgrader',
            mode: 'gather', factionGovt: 129, homeSystem: 'nova:130', tier: 1,
            gatheredCredits: 0, lastModeSwitchAt: 0, upgradePending: false,
        });
        npc.components.set(MultiplayerData, { owner: 'server' });
        npc.components.set(MovementStateComponent, {
            position: new Position(1_520, 0), velocity: new Vector(0, 0), rotation: new Angle(0),
            accelerating: 0, turning: 0, turnBack: false,
        });
        npc.components.set(ShieldComponent, new Stat({ current: 200, max: 200, min: 0, recharge: 0 }));
        npc.components.set(ArmorComponent, new Stat({ current: 200, max: 200, min: 0, recharge: 0 }));
        npc.components.set(IonizationComponent, new Stat({ current: 0, max: 100, min: 0, recharge: 0 }));
        npc.components.set(WeaponsStateComponent, new Map([['nova:128', { count: 2, firing: true }]]));
        npc.components.set(WeaponsComponent, new DefaultMap(getDefaultWeaponLocalState));
        world.entities.set('npc-bot', npc);

        timeRes.time = 11_500;
        world.step();
        expect(isShipWeaponsJammed(protState, npc, 'npc-bot', 11_500)).toBeTrue();
        expect(npc.components.get(WeaponsStateComponent)?.get('nova:128')?.firing).toBeFalse();
        expect(npc.components.get(ArenaProtectionComponent)?.portWarnPlanetId).toBe('nova:128');
    });

    it('preserves hostility across disconnect/reconnect with a new entity UUID and across hyperspace jumps, and clears on docking at another planet', async () => {
        const gameData = new MockGameData();
        gameData.data.Ship.map.set('nova:144', { ...getDefaultShipData(), id: 'nova:144', fuelCapacity: 200, cost: 1000 });
        gameData.data.Planet.map.set('nova:128', {
            ...getDefaultPlanetData(), id: 'nova:128', name: 'Earth', canLand: true, inhabited: true, position: [1_450, 0],
        });
        gameData.data.Planet.map.set('nova:158', {
            ...getDefaultPlanetData(), id: 'nova:158', name: 'Mars', canLand: true, inhabited: true, position: [2_450, 0],
        });
        gameData.data.System.map.set('nova:130', {
            ...getDefaultSystemData(), id: 'nova:130', name: 'Sol', planets: ['nova:128', 'nova:158'],
        });
        const storedState = createInitialPlayerState();
        storedState.gameMode = 'ffa_mega';
        storedState.currentSystem = 'nova:130';
        storedState.shipId = 'nova:144';
        const store = { get: async () => structuredClone(storedState) } as unknown as PlayerStorePort;
        const ledger = new CombatLedger(store, gameData);
        const authority = await ledger.get('tok-reconnect', 'ffa_mega');
        authority.system = 'nova:130';

        // World 1: Sol with Earth and Mars
        const solWorld = new World('nova:130');
        solWorld.addPlugin(DeltaPlugin);
        solWorld.resources.set(PlatformResource, 'node');
        solWorld.resources.set(RealmModeResource, 'ffa_mega');
        const solTime = { time: 10_000, delta_s: 0.016, delta_ms: 16, frame: 1 };
        solWorld.resources.set(TimeResource, solTime);
        await solWorld.addPlugin(ArenaProtectionPlugin);
        await solWorld.addPlugin(DeathPlugin);

        const earth = new Entity('earth');
        earth.components.set(PlanetComponent, { id: 'nova:128', name: 'Earth', canLand: true, inhabited: true });
        earth.components.set(MovementStateComponent, {
            position: new Position(1_450, 0), velocity: new Vector(0, 0), rotation: new Angle(0),
            accelerating: 0, turning: 0, turnBack: false,
        });
        const victim = makeShipEntity({ shipId: 'nova:144', x: 1_510, y: 0, gameMode: 'ffa_mega', kills: 1 });
        const session1 = makeShipEntity({ shipId: 'nova:144', x: 1_500, y: 0, gameMode: 'ffa_mega', kills: 1 });
        session1.components.set(CombatAuthorityComponent, authority);
        solWorld.entities.set('earth', earth);
        solWorld.entities.set('victim', victim);
        solWorld.entities.set('uuid-1', session1);
        solWorld.step();

        // Trigger 1s EMP warning, then 15s red hostility at Earth
        solWorld.emit(DamagedEvent, { damage: { shield: 10, armor: 0, ionization: 0, ionizationColor: 0, passThroughShield: 0, knockback: 0 }, damager: 'uuid-1' }, ['victim']);
        solWorld.step();
        solTime.time = 11_500;
        solWorld.emit(DamagedEvent, { damage: { shield: 10, armor: 0, ionization: 0, ionizationColor: 0, passThroughShield: 0, knockback: 0 }, damager: 'uuid-1' }, ['victim']);
        solWorld.step();
        expect(authority.portHostileRemainingMs('nova:128')).toBeGreaterThan(0);

        // 1. Disconnect uuid-1 and reconnect with brand-new entity UUID uuid-2 sharing the SAME CombatAuthority
        solWorld.entities.delete('uuid-1');
        solTime.time = 12_000;
        solWorld.step();

        const session2 = makeShipEntity({ shipId: 'nova:144', x: 1_500, y: 0, gameMode: 'ffa_mega', kills: 1 });
        session2.components.set(CombatAuthorityComponent, authority);
        solWorld.entities.set('uuid-2', session2);
        solTime.time = 12_600;
        solWorld.step();

        // Reconnected entity MUST stay hostile, take sentry fire inside 220u, and still be denied Earth docking!
        expect(authority.portHostileRemainingMs('nova:128')).toBeGreaterThan(0);
        expect(session2.components.get(ArenaProtectionComponent)?.portAggroPlanetIds).toEqual(['nova:128']);
        expect(session2.components.get(ShieldComponent)!.current).toBeLessThan(200);
        let deniedMsg = '';
        try {
            await ledger.transact('tok-reconnect', {
                action: 'open',
                planet: 'nova:128',
                revision: authority.balance.revision,
                state: authority.state,
            });
        } catch (err) {
            deniedMsg = err instanceof Error ? err.message : String(err);
        }
        expect(deniedMsg).toContain('denies landing — security hostile');

        // 2. Jumping to another system World (different port nova:200) must NOT clear Earth hostility in CombatAuthority!
        const otherWorld = new World('nova:131');
        otherWorld.addPlugin(DeltaPlugin);
        otherWorld.resources.set(PlatformResource, 'node');
        otherWorld.resources.set(RealmModeResource, 'conquest');
        otherWorld.resources.set(TimeResource, { time: 5_000, delta_s: 0.016, delta_ms: 16, frame: 1 });
        await otherWorld.addPlugin(ArenaProtectionPlugin);
        const otherPort = new Entity('other-port');
        otherPort.components.set(PlanetComponent, { id: 'nova:200', name: 'Aurora', canLand: true, inhabited: true });
        otherPort.components.set(MovementStateComponent, {
            position: new Position(0, 0), velocity: new Vector(0, 0), rotation: new Angle(0),
            accelerating: 0, turning: 0, turnBack: false,
        });
        const jumpedShip = makeShipEntity({ shipId: 'nova:144', x: 500, y: 0, gameMode: 'ffa_mega', kills: 1 });
        jumpedShip.components.set(CombatAuthorityComponent, authority);
        otherWorld.entities.set('other-port', otherPort);
        otherWorld.entities.set('uuid-jump', jumpedShip);
        otherWorld.step();
        expect(authority.portHostileRemainingMs('nova:128')).toBeGreaterThan(0);

        // 3. Docking at peaceful Mars clears Earth hostility via clearPortHostilityExcept & epoch bump
        const marsOpen = await ledger.transact('tok-reconnect', {
            action: 'open',
            planet: 'nova:158',
            revision: authority.balance.revision,
            state: authority.state,
        });
        expect(marsOpen.landed).toBe('nova:158');
        expect(authority.portHostileRemainingMs('nova:128')).toBe(0);
        await ledger.transact('tok-reconnect', {
            action: 'close',
            planet: 'nova:158',
            revision: authority.balance.revision,
            state: authority.state,
        });
        // Returning to Sol on next tick prunes Earth from Sol's ArenaProtectionState cleanly
        solTime.time = 13_500;
        solWorld.step();
        expect(session2.components.get(ArenaProtectionComponent)?.portAggroPlanetIds).toBeUndefined();
    });

    it('exempts Team Conquest AI bots & bay fighters defending their own homeworld while punishing enemy bots, and keeps Point Defense firing when EMP lands', async () => {
        const world = new World('nova:130');
        world.addPlugin(DeltaPlugin);
        world.resources.set(PlatformResource, 'node');
        world.resources.set(RealmModeResource, 'conquest');
        const timeRes = { time: 10_000, delta_s: 0.016, delta_ms: 16, frame: 1 };
        world.resources.set(TimeResource, timeRes);
        await world.addPlugin(ArenaProtectionPlugin);
        await world.addPlugin(DeathPlugin);

        const blasterData = { ...getDefaultProjectileWeaponData(), id: 'nova:128', reload: 50 };
        const pdData = { ...getDefaultProjectileWeaponData(), id: 'nova:200', reload: 50, guidance: 'pointDefense' as const };
        let pdShots = 0;
        let blasterShots = 0;
        const makeEntry = (data: typeof blasterData | typeof pdData): WeaponEntry => ({
            data,
            syncAsFireEvent: true,
            getEntityMap: () => world.entities,
            fireFromEntityDetailed: () => {
                if (data.id === 'nova:200') pdShots++;
                else blasterShots++;
                return {
                    entity: new Entity(),
                    position: new Position(1_500, 0),
                    rotation: new Angle(0),
                    sourceVelocity: new Vector(0, 0),
                    inaccuracy: 0,
                };
            },
        } as unknown as WeaponEntry);
        const entries = new Gettable<WeaponEntry>(async id =>
            id === 'nova:200' ? makeEntry(pdData) : makeEntry(blasterData));
        await entries.get('nova:128');
        await entries.get('nova:200');
        world.resources.set(WeaponEntries, entries);
        world.addSystem(WeaponsSystem);

        const fedEarth = new Entity('earth');
        fedEarth.components.set(PlanetComponent, { id: 'nova:128', name: 'Earth', canLand: true, inhabited: true });
        fedEarth.components.set(PlanetDataComponent, { government: 128 } as never);
        fedEarth.components.set(MovementStateComponent, {
            position: new Position(1_450, 0), velocity: new Vector(0, 0), rotation: new Angle(0),
            accelerating: 0, turning: 0, turnBack: false,
        });
        world.entities.set('earth', fedEarth);

        const makeConquestBot = (id: string, factionGovt: number, weapons: Array<[string, { count: number; firing: boolean }]>) => {
            const bot = new Entity(id);
            bot.components.set(ShipComponent, { id: 'nova:144' });
            bot.components.set(ConquestBotComponent, {
                botId: id, callsign: id, archetype: 'interceptor', personality: 'upgrader',
                mode: 'attack', factionGovt, homeSystem: 'nova:130', tier: 2,
                gatheredCredits: 0, lastModeSwitchAt: 0, upgradePending: false,
            });
            bot.components.set(MultiplayerData, { owner: 'server' });
            bot.components.set(MovementStateComponent, {
                position: new Position(1_510, 0), velocity: new Vector(0, 0), rotation: new Angle(0),
                accelerating: 0, turning: 0, turnBack: false,
            });
            bot.components.set(ShieldComponent, new Stat({ current: 200, max: 200, min: 0, recharge: 0 }));
            bot.components.set(ArmorComponent, new Stat({ current: 200, max: 200, min: 0, recharge: 0 }));
            bot.components.set(IonizationComponent, new Stat({ current: 0, max: 100, min: 0, recharge: 0 }));
            bot.components.set(WeaponsStateComponent, new Map(weapons));
            bot.components.set(WeaponsComponent, new DefaultMap(getDefaultWeaponLocalState));
            return bot;
        };

        // Allied Federation bot + its bay fighter (NO PlayerStateComponent!)
        const fedBot = makeConquestBot('fed-bot', 128, [['nova:128', { count: 1, firing: true }]]);
        const fedBayFighter = new Entity('fed-fighter');
        fedBayFighter.components.set(ShipComponent, { id: 'nova:144' });
        fedBayFighter.components.set(SourceComponent, 'fed-bot');
        fedBayFighter.components.set(MultiplayerData, { owner: 'server' });
        fedBayFighter.components.set(MovementStateComponent, {
            position: new Position(1_520, 0), velocity: new Vector(0, 0), rotation: new Angle(0),
            accelerating: 0, turning: 0, turnBack: false,
        });
        fedBayFighter.components.set(WeaponsStateComponent, new Map([['nova:128', { count: 1, firing: true }]]));
        fedBayFighter.components.set(WeaponsComponent, new DefaultMap(getDefaultWeaponLocalState));

        // Enemy Auroran bot with blaster listed BEFORE pointDefense!
        const aurBot = makeConquestBot('aur-bot', 129, [
            ['nova:128', { count: 1, firing: true }],
            ['nova:200', { count: 1, firing: false }],
        ]);

        world.entities.set('fed-bot', fedBot);
        world.entities.set('fed-fighter', fedBayFighter);
        world.entities.set('aur-bot', aurBot);

        // Prime ArenaProtectionTickSystem ports cache first, then step firing
        world.step();
        const protState = world.resources.get(ArenaProtectionStateResource)!;

        // Allied Federation bot & bay fighter defending Earth MUST NOT be EMP-jammed or warned!
        expect(blasterShots).toBeGreaterThanOrEqual(2);
        expect(isShipWeaponsJammed(protState, fedBot, 'fed-bot', timeRes.time)).toBeFalse();
        expect(isShipWeaponsJammed(protState, fedBayFighter, 'fed-fighter', timeRes.time)).toBeFalse();
        expect(fedBot.components.get(ArenaProtectionComponent)?.portWarnPlanetId).toBeUndefined();

        // Enemy Auroran bot IS EMP-jammed on its blaster, yet its Point Defense weapon STILL fires on that exact same tick!
        expect(isShipWeaponsJammed(protState, aurBot, 'aur-bot', timeRes.time)).toBeTrue();
        expect(aurBot.components.get(ArenaProtectionComponent)?.portWarnPlanetId).toBe('nova:128');
        expect(pdShots).toBe(1);
    });

    it('prevents a single slow projectile fired inside 220u from double-escalating >= 1s later and wraps perimeter checks across BOUNDARY', async () => {
        const world = new World('nova:130');
        world.addPlugin(DeltaPlugin);
        world.resources.set(PlatformResource, 'node');
        world.resources.set(RealmModeResource, 'ffa_mega');
        const timeRes = { time: 10_000, delta_s: 0.016, delta_ms: 16, frame: 1 };
        world.resources.set(TimeResource, timeRes);
        await world.addPlugin(ArenaProtectionPlugin);
        await world.addPlugin(DeathPlugin);

        // Place port right next to the +10,000 toroidal wrap seam; offender & victim across -10,000 seam (90u wrapped distance!)
        const borderPort = new Entity('border-port');
        borderPort.components.set(PlanetComponent, { id: 'nova:128', name: 'Earth', canLand: true, inhabited: true });
        borderPort.components.set(MovementStateComponent, {
            position: new Position(9_950, 0), velocity: new Vector(0, 0), rotation: new Angle(0),
            accelerating: 0, turning: 0, turnBack: false,
        });
        const shooter = makeShipEntity({ shipId: 'nova:144', x: -9_960, y: 0, gameMode: 'ffa_mega', kills: 1 });
        const victim = makeShipEntity({ shipId: 'nova:144', x: -9_955, y: 0, gameMode: 'ffa_mega', kills: 1 });
        world.entities.set('border-port', borderPort);
        world.entities.set('shooter', shooter);
        world.entities.set('victim', victim);
        world.step();

        const protState = world.resources.get(ArenaProtectionStateResource)!;
        // 1. Verify toroidal wrap: -9_960 is 90u from +9_950 across ±10,000 BOUNDARY!
        expect(shooter.components.get(ArenaProtectionComponent)?.safeOrbit).toBeTrue();

        // Simulate 1st shot fired at t=10_000 (creates warning with warnedAt = 10_000)
        const discharge = evaluatePortDefenseOnWeaponDischarge(
            protState, 'shooter', -9_960, 0, 10_000, protState.inhabitedPorts,
        );
        expect(discharge.kind).toBe('warning_emp');

        // That SAME single slow missile (CreateTime = 10_000) impacts victim at t = 11_500 (> 1s later) -> MUST NOT double-escalate!
        const slowMissile1 = new Entity('missile-1');
        slowMissile1.components.set(SourceComponent, 'shooter');
        slowMissile1.components.set(CreateTime, 10_000);
        world.entities.set('missile-1', slowMissile1);
        timeRes.time = 11_500;
        world.emit(DamagedEvent, {
            damage: { shield: 20, armor: 0, ionization: 0, ionizationColor: 0, passThroughShield: 0, knockback: 0 },
            damager: 'missile-1',
        }, ['victim']);
        world.step();
        expect(protState.portAggroByKey.size).toBe(0);

        // A genuinely NEW second projectile fired AFTER the 1s EMP (CreateTime = 11_200 > 10_000) DOES escalate & fire across wrap seam!
        const slowMissile2 = new Entity('missile-2');
        slowMissile2.components.set(SourceComponent, 'shooter');
        slowMissile2.components.set(CreateTime, 11_200);
        world.entities.set('missile-2', slowMissile2);
        timeRes.time = 11_800;
        world.emit(DamagedEvent, {
            damage: { shield: 20, armor: 0, ionization: 0, ionizationColor: 0, passThroughShield: 0, knockback: 0 },
            damager: 'missile-2',
        }, ['victim']);
        world.step();
        expect(protState.portAggroByKey.size).toBe(1);
        expect(shooter.components.get(ShieldComponent)!.current).toBeLessThan(200);
    });

    it('hydrates authority hostility when MakePlanetsSystem streams hostile planets asynchronously on later ticks and never resurrects after sim-time expiry', async () => {
        const gameData = new MockGameData();
        gameData.data.Ship.map.set('nova:144', { ...getDefaultShipData(), id: 'nova:144', fuelCapacity: 200, cost: 1000 });
        gameData.data.Planet.map.set('nova:128', {
            ...getDefaultPlanetData(), id: 'nova:128', name: 'Earth', canLand: true, inhabited: true, position: [1_450, 0],
        });
        gameData.data.Planet.map.set('nova:158', {
            ...getDefaultPlanetData(), id: 'nova:158', name: 'Mars', canLand: true, inhabited: true, position: [2_450, 0],
        });
        gameData.data.System.map.set('nova:130', {
            ...getDefaultSystemData(), id: 'nova:130', name: 'Sol', planets: ['nova:128', 'nova:158'],
        });
        const storedState = createInitialPlayerState();
        storedState.gameMode = 'ffa_mega';
        storedState.currentSystem = 'nova:130';
        storedState.shipId = 'nova:144';
        const store = { get: async () => structuredClone(storedState) } as unknown as PlayerStorePort;
        const ledger = new CombatLedger(store, gameData);
        const authority = await ledger.get('tok-async-planet', 'ffa_mega');
        authority.system = 'nova:130';
        authority.setPortHostilePlanets([{ planetId: 'nova:158', remainingMs: 15_000 }]);

        const world = new World('nova:130');
        world.addPlugin(DeltaPlugin);
        world.resources.set(PlatformResource, 'node');
        world.resources.set(RealmModeResource, 'ffa_mega');
        const timeRes = { time: 20_000, delta_s: 0.016, delta_ms: 16, frame: 1 };
        world.resources.set(TimeResource, timeRes);
        await world.addPlugin(ArenaProtectionPlugin);
        await world.addPlugin(DeathPlugin);

        // Tick 1: Only Earth has finished loading from MakePlanetsSystem; Mars is not in world.entities yet!
        const earth = new Entity('earth');
        earth.components.set(PlanetComponent, { id: 'nova:128', name: 'Earth', canLand: true, inhabited: true });
        earth.components.set(MovementStateComponent, {
            position: new Position(1_450, 0), velocity: new Vector(0, 0), rotation: new Angle(0),
            accelerating: 0, turning: 0, turnBack: false,
        });
        const pilot = makeShipEntity({ shipId: 'nova:144', x: 2_500, y: 0, gameMode: 'ffa_mega', kills: 1 });
        pilot.components.set(CombatAuthorityComponent, authority);
        world.entities.set('earth', earth);
        world.entities.set('pilot-async', pilot);
        world.step();

        // Mars hostility MUST survive Tick 1 in CombatAuthority while Mars is still loading!
        expect(authority.portHostileRemainingMs('nova:158')).toBeGreaterThan(0);

        // Tick 2: MakePlanetsSystem finishes loading Mars and inserts it into world.entities
        const mars = new Entity('mars');
        mars.components.set(PlanetComponent, { id: 'nova:158', name: 'Mars', canLand: true, inhabited: true });
        mars.components.set(MovementStateComponent, {
            position: new Position(2_450, 0), velocity: new Vector(0, 0), rotation: new Angle(0),
            accelerating: 0, turning: 0, turnBack: false,
        });
        world.entities.set('mars', mars);
        timeRes.time = 20_050;
        world.step();

        // Mars MUST hydrate on Tick 2, fire sentries immediately (pilot is 50u from Mars), and deny docking!
        const protState = world.resources.get(ArenaProtectionStateResource)!;
        expect(protState.portAggroByKey.has('nova:158:pilot-async')).toBeTrue();
        expect(pilot.components.get(ArenaProtectionComponent)?.portAggroPlanetIds).toEqual(['nova:158']);
        expect(pilot.components.get(ShieldComponent)!.current).toBeLessThan(200);
        expect(authority.portHostileRemainingMs('nova:158')).toBeGreaterThan(0);

        let deniedMsg = '';
        try {
            await ledger.transact('tok-async-planet', {
                action: 'open',
                planet: 'nova:158',
                revision: authority.balance.revision,
                state: authority.state,
            });
        } catch (err) {
            deniedMsg = err instanceof Error ? err.message : String(err);
        }
        expect(deniedMsg).toContain('denies landing — security hostile');

        // Tick 3 & 4: After 15s synthetic sim-time elapses, Mars expires cleanly and MUST NOT resurrect!
        timeRes.time = 20_050 + ARENA_PORT_AGGRO_DURATION_MS + 100;
        world.step();
        expect(protState.portAggroByKey.size).toBe(0);
        expect(authority.portHostileRemainingMs('nova:158')).toBe(0);

        timeRes.time += 100;
        world.step();
        expect(protState.portAggroByKey.size).toBe(0);
        expect(authority.portHostileRemainingMs('nova:158')).toBe(0);
    });

    it('preserves active yellow warnings across brief detach/reattach when authEpoch > 0 and clears them upon docking at another peaceful planet', async () => {
        const gameData = new MockGameData();
        gameData.data.Ship.map.set('nova:144', { ...getDefaultShipData(), id: 'nova:144', fuelCapacity: 200, cost: 1000 });
        gameData.data.Planet.map.set('nova:128', {
            ...getDefaultPlanetData(), id: 'nova:128', name: 'Earth', canLand: true, inhabited: true, position: [1_450, 0],
        });
        gameData.data.Planet.map.set('nova:158', {
            ...getDefaultPlanetData(), id: 'nova:158', name: 'Mars', canLand: true, inhabited: true, position: [2_450, 0],
        });
        gameData.data.System.map.set('nova:130', {
            ...getDefaultSystemData(), id: 'nova:130', name: 'Sol', planets: ['nova:128', 'nova:158'],
        });
        const storedState = createInitialPlayerState();
        storedState.gameMode = 'ffa_mega';
        storedState.currentSystem = 'nova:130';
        storedState.shipId = 'nova:144';
        const store = { get: async () => structuredClone(storedState) } as unknown as PlayerStorePort;
        const ledger = new CombatLedger(store, gameData);
        const authority = await ledger.get('tok-warn-epoch', 'ffa_mega');
        authority.system = 'nova:130';
        // Simulate an earlier death/dock so portHostilityResetEpoch is already >= 1
        authority.clearPortHostility();
        expect(authority.portHostilityResetEpoch).toBeGreaterThanOrEqual(1);

        const world = new World('nova:130');
        world.addPlugin(DeltaPlugin);
        world.resources.set(PlatformResource, 'node');
        world.resources.set(RealmModeResource, 'ffa_mega');
        const timeRes = { time: 30_000, delta_s: 0.016, delta_ms: 16, frame: 1 };
        world.resources.set(TimeResource, timeRes);
        await world.addPlugin(ArenaProtectionPlugin);
        await world.addPlugin(DeathPlugin);

        const earth = new Entity('earth');
        earth.components.set(PlanetComponent, { id: 'nova:128', name: 'Earth', canLand: true, inhabited: true });
        earth.components.set(MovementStateComponent, {
            position: new Position(1_450, 0), velocity: new Vector(0, 0), rotation: new Angle(0),
            accelerating: 0, turning: 0, turnBack: false,
        });
        const pilot = makeShipEntity({ shipId: 'nova:144', x: 1_500, y: 0, gameMode: 'ffa_mega', kills: 1 });
        pilot.components.set(CombatAuthorityComponent, authority);
        const victim = makeShipEntity({ shipId: 'nova:144', x: 1_510, y: 0, gameMode: 'ffa_mega', kills: 1 });
        world.entities.set('earth', earth);
        world.entities.set('pilot-warn', pilot);
        world.entities.set('victim', victim);
        world.step();

        // Trigger yellow warning at Earth
        world.emit(DamagedEvent, {
            damage: { shield: 10, armor: 0, ionization: 0, ionizationColor: 0, passThroughShield: 0, knockback: 0 },
            damager: 'pilot-warn',
        }, ['victim']);
        world.step();
        const protState = world.resources.get(ArenaProtectionStateResource)!;
        expect(protState.portWarningsByKey.has('nova:128:pilot-warn')).toBeTrue();
        expect(pilot.components.get(ArenaProtectionComponent)?.portWarnPlanetId).toBe('nova:128');

        // Brief detach/reattach with NO epoch bump (e.g. aborted landing round-trip) MUST preserve yellow warning!
        world.entities.delete('pilot-warn');
        timeRes.time = 30_200;
        world.step();
        world.entities.set('pilot-warn', pilot);
        timeRes.time = 30_400;
        world.step();
        expect(protState.portWarningsByKey.has('nova:128:pilot-warn')).toBeTrue();
        expect(pilot.components.get(ArenaProtectionComponent)?.portWarnPlanetId).toBe('nova:128');

        // Docking at peaceful Mars bumps portHostilityResetEpoch -> undocking prunes Earth warning cleanly!
        const prevEpoch = authority.portHostilityResetEpoch;
        await ledger.transact('tok-warn-epoch', {
            action: 'open',
            planet: 'nova:158',
            revision: authority.balance.revision,
            state: authority.state,
        });
        expect(authority.portHostilityResetEpoch).toBe(prevEpoch + 1);
        await ledger.transact('tok-warn-epoch', {
            action: 'close',
            planet: 'nova:158',
            revision: authority.balance.revision,
            state: authority.state,
        });
        timeRes.time = 30_600;
        world.step();
        expect(protState.portWarningsByKey.has('nova:128:pilot-warn')).toBeFalse();
        expect(pilot.components.get(ArenaProtectionComponent)?.portWarnPlanetId).toBeUndefined();
    });

    it('detects beam discharge segments crossing into an inhabited port perimeter (including chords and toroidal wrap seams)', () => {
        const earth = { id: 'nova:128', name: 'Earth', x: 1_450, y: 0 };
        const seamPort = { id: 'nova:158', name: 'Mars', x: -9_950, y: 0 };
        const ports = [earth, seamPort];

        // 1. Beam fired from outside 220u (r=320u) straight INTO Earth's 220u perimeter (380u Winter Tempest)
        expect(findInhabitedPortIntersectingSegment(
            ports,
            { startX: 1_770, startY: 0, endX: 1_390, endY: 0 },
            ARENA_PORT_DEFENSE_ORBIT_RADIUS,
        )?.id).toBe('nova:128');

        // 2. Chord crossing through Earth's 220u perimeter while BOTH endpoints stay outside 220u
        expect(findInhabitedPortIntersectingSegment(
            ports,
            { startX: 1_250, startY: 150, endX: 1_650, endY: 150 },
            ARENA_PORT_DEFENSE_ORBIT_RADIUS,
        )?.id).toBe('nova:128');

        // 3. Beam fired AWAY from Earth from outside 220u must NOT trigger
        expect(findInhabitedPortIntersectingSegment(
            ports,
            { startX: 1_770, startY: 0, endX: 2_150, endY: 0 },
            ARENA_PORT_DEFENSE_ORBIT_RADIUS,
        )).toBeUndefined();

        // 4. Beam crossing the ±10,000 toroidal wrap seam (both unwrapped and wrapped endpoints)
        expect(findInhabitedPortIntersectingSegment(
            ports,
            { startX: 9_800, startY: 0, endX: 10_180, endY: 0 },
            ARENA_PORT_DEFENSE_ORBIT_RADIUS,
        )?.id).toBe('nova:158');
        expect(findInhabitedPortIntersectingSegment(
            ports,
            { startX: 9_800, startY: 0, endX: -9_820, endY: 0 },
            ARENA_PORT_DEFENSE_ORBIT_RADIUS,
        )?.id).toBe('nova:158');

        // 5. Negative or non-finite radius never matches
        expect(findInhabitedPortIntersectingSegment(
            ports,
            { startX: 1_450, startY: 0, endX: 1_650, endY: 0 },
            -100,
        )).toBeUndefined();
        expect(findInhabitedPortIntersectingSegment(
            ports,
            { startX: 1_450, startY: 0, endX: 1_650, endY: 0 },
            NaN,
        )).toBeUndefined();
    });

    it('triggers port defenses when Vell-os beams fire inside 220u or sweep from outside into a planet safety perimeter', async () => {
        const gameData = new MockGameData();
        const flower = {
            ...getDefaultBeamWeaponData(),
            id: 'nova:171',
            name: 'Flower of Spring',
            guidance: 'beam' as const,
            ammoType: ['energy', 2] as ['energy', number],
            reload: 0,
            shotDuration: 33.333333333333336,
            fireSimultaneously: false,
            fireGroup: 'secondary' as const,
            beamAnimation: { ...getDefaultBeamWeaponData().beamAnimation, length: 260, width: 1 },
        };
        const winter = {
            ...flower,
            id: 'nova:174',
            name: 'Winter Tempest',
            ammoType: ['energy', 15] as ['energy', number],
            beamAnimation: { ...flower.beamAnimation, length: 380, width: 2 },
        };
        gameData.data.Weapon.map.set(flower.id, flower);
        gameData.data.Weapon.map.set(winter.id, winter);

        const world = new World('nova:130');
        world.resources.set(GameDataResource, gameData);
        world.addPlugin(DeltaPlugin);
        world.resources.set(PlatformResource, 'node');
        world.resources.set(RealmModeResource, 'ffa_mega');
        const timeRes = { time: 40_000, delta_s: 0.016, delta_ms: 16, frame: 1 };
        world.resources.set(TimeResource, timeRes);
        world.addPlugin(EntityBudgetPlugin);
        await world.addPlugin(FireWeaponPlugin);
        await world.addPlugin(BeamPlugin);
        await world.addPlugin(WeaponPlugin);
        await world.addPlugin(ArenaProtectionPlugin);
        await world.addPlugin(DeathPlugin);

        const entries = world.resources.get(WeaponEntries)!;
        await entries.get('nova:171');
        await entries.get('nova:174');

        const earth = new Entity('earth');
        earth.components.set(PlanetComponent, { id: 'nova:128', name: 'Earth', canLand: true, inhabited: true });
        earth.components.set(MovementStateComponent, {
            position: new Position(1_450, 0), velocity: new Vector(0, 0), rotation: new Angle(0),
            accelerating: 0, turning: 0, turnBack: false,
        });
        world.entities.set('earth', earth);

        const makeVellosPlayer = (id: string, x: number, y: number, rotAngle: number) => {
            const p = new Entity(id);
            const state = { ...createInitialPlayerState(), gameMode: 'ffa_mega' as const, shipId: 'nova:174', fuel: 700, kills: 1 };
            p.components.set(PlayerStateComponent, state);
            p.components.set(ShipComponent, { id: 'nova:174' });
            p.components.set(MultiplayerData, { owner: `client-${id}` });
            p.components.set(MovementStateComponent, {
                position: new Position(x, y), velocity: new Vector(0, 0), rotation: new Angle(rotAngle),
                accelerating: 0, turning: 0, turnBack: false,
            });
            p.components.set(MovementPhysicsComponent, {
                acceleration: 600, maxVelocity: 600, turnRate: 6, movementType: MovementType.INERTIALESS,
            });
            p.components.set(AnimationComponent, getDefaultShipData().animation);
            p.components.set(ShieldComponent, new Stat({ current: 990, max: 990, min: 0, recharge: 0 }));
            p.components.set(ArmorComponent, new Stat({ current: 100, max: 100, min: 0, recharge: 0 }));
            p.components.set(WeaponsStateComponent, new Map([
                ['nova:171', { count: 1, firing: false }],
                ['nova:174', { count: 1, firing: false }],
            ]));
            const ledger = new CombatLedger({ get: async () => undefined } as unknown as PlayerStorePort, gameData);
            const auth = new CombatAuthority(ledger, `tok-${id}`, { shipId: 'nova:174', fuel: 700, ammo: {}, revision: 1 }, state);
            p.components.set(CombatAuthorityComponent, auth);
            return p;
        };

        // Player A: inside 220u (r = 100u) firing Flower of Spring
        const pInside = makeVellosPlayer('vellos-inside', 1_550, 0, 0);
        // Player B: outside 220u (r = 320u) firing 380u Winter Tempest straight west (-PI/2) INTO Earth's 220u perimeter
        const pOutsideInto = makeVellosPlayer('vellos-into', 1_770, 0, -Math.PI / 2);
        // Player C: outside 220u (r = 320u) firing 380u Winter Tempest east (+PI/2) AWAY from Earth
        const pOutsideAway = makeVellosPlayer('vellos-away', 1_770, 0, Math.PI / 2);

        world.entities.set('vellos-inside', pInside);
        world.entities.set('vellos-into', pOutsideInto);
        world.entities.set('vellos-away', pOutsideAway);

        // First shot on the very first tick (verifying ArenaProtectionTickSystem runs before weapon fire)
        pInside.components.set(FireIntentComponent, {
            shots: [{
                seq: 1, weaponId: 'nova:171', seed: 1, exitIndex: 0,
                at: 40_000, position: new Position(1_550, 0), rotation: new Angle(0),
                sourceVelocity: new Vector(0, 0), inaccuracy: 0,
            }],
        });
        pOutsideInto.components.set(FireIntentComponent, {
            shots: [{
                seq: 1, weaponId: 'nova:174', seed: 2, exitIndex: 0,
                at: 40_000, position: new Position(1_770, 0), rotation: new Angle(-Math.PI / 2),
                sourceVelocity: new Vector(0, 0), inaccuracy: 0,
            }],
        });
        pOutsideAway.components.set(FireIntentComponent, {
            shots: [{
                seq: 1, weaponId: 'nova:174', seed: 3, exitIndex: 0,
                at: 40_000, position: new Position(1_770, 0), rotation: new Angle(Math.PI / 2),
                sourceVelocity: new Vector(0, 0), inaccuracy: 0,
            }],
        });
        world.step();

        const prot = world.resources.get(ArenaProtectionStateResource)!;
        // Inside 220u: immediate EMP warning + 1s weapon jam
        expect(prot.portWarningsByKey.has('nova:128:vellos-inside')).toBeTrue();
        expect(isShipWeaponsJammed(prot, pInside, 'vellos-inside', 40_000)).toBeTrue();
        expect(pInside.components.get(ArenaProtectionComponent)?.portBeamEmp).toBeTrue();

        // Outside 220u firing beam INTO 220u: warning logged without firing sentry outside 220u
        expect(prot.portWarningsByKey.has('nova:128:vellos-into')).toBeTrue();
        expect(pOutsideInto.components.get(ArenaProtectionComponent)?.portWarnPlanetId).toBe('nova:128');
        expect(pOutsideInto.components.get(ArenaProtectionComponent)?.portBeamSeq).toBeUndefined();

        // Outside 220u firing beam AWAY from Earth: untouched
        expect(prot.portWarningsByKey.has('nova:128:vellos-away')).toBeFalse();
        expect(pOutsideAway.components.get(ArenaProtectionComponent)?.portWarnPlanetId).toBeUndefined();

        // After 1s EMP stun expires, repeat Vell-os beam escalates BOTH offenders to 15s red aggro
        timeRes.time = 41_100;
        pInside.components.set(FireIntentComponent, {
            shots: [{
                seq: 2, weaponId: 'nova:171', seed: 4, exitIndex: 0,
                at: 41_100, position: new Position(1_550, 0), rotation: new Angle(0),
                sourceVelocity: new Vector(0, 0), inaccuracy: 0,
            }],
        });
        pOutsideInto.components.set(FireIntentComponent, {
            shots: [{
                seq: 2, weaponId: 'nova:174', seed: 5, exitIndex: 0,
                at: 41_100, position: new Position(1_770, 0), rotation: new Angle(-Math.PI / 2),
                sourceVelocity: new Vector(0, 0), inaccuracy: 0,
            }],
        });
        world.step();

        expect(prot.portAggroByKey.has('nova:128:vellos-inside')).toBeTrue();
        expect(pInside.components.get(ArenaProtectionComponent)?.portAggroSec).toBe(15);
        expect(pInside.components.get(ShieldComponent)!.current).toBeLessThan(990);

        expect(prot.portAggroByKey.has('nova:128:vellos-into')).toBeTrue();
        expect(pOutsideInto.components.get(ArenaProtectionComponent)?.portAggroSec).toBe(15);
        // Sentries do not fire outside 220u until offender enters perimeter
        expect(pOutsideInto.components.get(ShieldComponent)!.current).toBe(990);
    });
});
