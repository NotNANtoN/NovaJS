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
import {
    ARENA_PORT_AGGRO_DURATION_MS,
    ARENA_PORT_DEFENSE_DISENGAGE_RADIUS,
    ARENA_PORT_DEFENSE_ORBIT_RADIUS,
    ARENA_PORT_EMP_IONIZATION,
    ARENA_SPAWN_PROTECTION_MS,
    ArenaProtectionComponent,
    ArenaProtectionPlugin,
    ArenaProtectionStateResource,
    clearPortAggroOnDock,
    countNonMissionCargoTons,
    createArenaProtectionState,
    evaluatePortDefenseOnShipAttack,
    isArenaShipProtected,
    markArenaShipSpawned,
} from './arena_protection';
import { AsteroidComponent } from './asteroid_plugin';
import { BoardingNoticeComponent } from './boarding_notice';
import { DamagedEvent, DeathPlugin } from './death_plugin';
import { ArmorComponent, IonizationComponent, ShieldComponent } from './health_plugin';
import { PlanetComponent } from './planet_plugin';
import { PlatformResource } from './platform_plugin';
import { createInitialPlayerState, PlayerStateComponent } from './player_state';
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
    it('caps runaway regen outfits so maxed capital ships remain killable (+48 HP/s max vs +520 HP/s)', () => {
        const objectsDir = join(process.cwd(), 'nova', 'objects', 'Outfit');
        const shieldMatrix = JSON.parse(
            readFileSync(join(objectsDir, 'conquest%3Ashield_overcharger.json'), 'utf8'),
        ) as { max: number; physics: { shieldRecharge: number; shield: number } };
        const hullNanites = JSON.parse(
            readFileSync(join(objectsDir, 'conquest%3Ahull_nanites.json'), 'utf8'),
        ) as { max: number; physics: { armorRecharge: number; armor: number } };

        expect(shieldMatrix.max).toBe(2);
        expect(shieldMatrix.physics.shieldRecharge).toBe(16);
        expect(hullNanites.max).toBe(2);
        expect(hullNanites.physics.armorRecharge).toBe(8);

        const maxCombinedRegenPerSec =
            shieldMatrix.max * shieldMatrix.physics.shieldRecharge
            + hullNanites.max * hullNanites.physics.armorRecharge;
        expect(maxCombinedRegenPerSec).toBe(48);
    });

    it('keeps fresh spawns (45s) and clean Tier 0 Shuttles protected, ignoring mission cargo', () => {
        const state = createArenaProtectionState();
        markArenaShipSpawned(state, 'shuttle', 1_000);

        // Fresh spawn grace for Tier 3 ship lasts 45s
        expect(isArenaShipProtected(state, 'shuttle', 'nova:133', 2, 10, 1_000 + ARENA_SPAWN_PROTECTION_MS - 1)).toBeTrue();
        expect(isArenaShipProtected(state, 'shuttle', 'nova:133', 2, 10, 1_000 + ARENA_SPAWN_PROTECTION_MS)).toBeFalse();

        // Tier 0 Shuttle stays protected past 45s when 0 kills and 0 non-mission cargo
        expect(isArenaShipProtected(state, 'shuttle', 'nova:128', 0, 0, 100_000)).toBeTrue();
        // Non-mission cargo drops permanent newbie protection
        expect(isArenaShipProtected(state, 'shuttle', 'nova:128', 0, 1, 100_000)).toBeFalse();
        // Mission cargo alone does not count as non-mission cargo
        const ps = createInitialPlayerState();
        ps.holds.push({ commodity: 'Mail', tons: 5, isMissionCargo: true });
        expect(countNonMissionCargoTons(ps)).toBe(0);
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

    it('leaves Story mode 100% untouched by Arena protection', async () => {
        const world = new World('nova:130');
        world.addPlugin(DeltaPlugin);
        world.resources.set(PlatformResource, 'node');
        world.resources.set(RealmModeResource, 'story');
        world.resources.set(TimeResource, { time: 1_000, delta_s: 0.016, delta_ms: 16, frame: 1 });
        await world.addPlugin(ArenaProtectionPlugin);
        await world.addPlugin(DeathPlugin);

        const shuttle = makeShipEntity({ shipId: 'nova:128', x: 0, y: 0, gameMode: 'story' });
        const viper = makeShipEntity({ shipId: 'nova:144', x: 50, y: 0, gameMode: 'story' });
        world.entities.set('shuttle', shuttle);
        world.entities.set('viper', viper);
        world.step();

        world.emit(DamagedEvent, { damage: { shield: 90, armor: 50, ionization: 0, ionizationColor: 0, passThroughShield: 0, knockback: 0 }, damager: 'viper' }, ['shuttle']);
        world.step();
        expect(shuttle.components.get(ShieldComponent)?.current).toBe(110);
    });

    it('prevents stray-missile trap for fights started outside, uses non-stacking 15s aggro, and clears past 900u or docking', async () => {
        const state = createArenaProtectionState();
        const ports = [{ id: 'nova:128', name: 'Earth', x: 1_450, y: 0 }];

        // Fight starts outside 650u
        const out = evaluatePortDefenseOnShipAttack(state, 'a', 'b', 3_000, 0, false, 1_000, ports);
        expect(out.kind).toBe('none');

        // Victim flees inside 650u within 10s -> pursuing attacker does NOT trigger port!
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

        // Live world test: 1st offense applies EMP ionization + notice, then fleeing past 900u clears aggro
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

        // Advance past 45s spawn grace
        timeRes.time = 60_000;
        world.step();

        // 1st offense inside Earth orbit -> warning + EMP pulse
        world.emit(DamagedEvent, { damage: { shield: 10, armor: 0, ionization: 0, ionizationColor: 0, passThroughShield: 0, knockback: 0 }, damager: 'attacker' }, ['victim']);
        world.step();
        expect(attacker.components.get(IonizationComponent)?.current).toBe(ARENA_PORT_EMP_IONIZATION);
        expect(attacker.components.get(BoardingNoticeComponent)?.text).toContain('SECURITY');

        // 2nd offense inside Earth orbit -> lethal battery locks on!
        timeRes.time = 62_000;
        world.emit(DamagedEvent, { damage: { shield: 10, armor: 0, ionization: 0, ionizationColor: 0, passThroughShield: 0, knockback: 0 }, damager: 'attacker' }, ['victim']);
        world.step();
        expect(world.resources.get(ArenaProtectionStateResource)?.portAggroByKey.size).toBe(1);
        expect(attacker.components.get(ArenaProtectionComponent)?.portAggroSec).toBeGreaterThan(0);

        // Flying past 900u disengages cleanly
        attacker.components.get(MovementStateComponent)!.position =
            new Position(1_450 + ARENA_PORT_DEFENSE_DISENGAGE_RADIUS + 50, 0);
        timeRes.time = 63_000;
        world.step();
        expect(world.resources.get(ArenaProtectionStateResource)?.portAggroByKey.size).toBe(0);
    });

    it('replaces the dashed perimeter ring with diegetic buoys and Kuiper frost motes', () => {
        const displaySrc = readFileSync(
            join(process.cwd(), 'nova', 'src', 'display', 'mega_system_display_plugin.ts'),
            'utf8',
        );
        expect(displaySrc).not.toContain('redrawPerimeterRing');
        expect(displaySrc).toContain('buildPerimeterBuoys');
        expect(displaySrc).toContain('buildKuiperMotes');
        expect(displaySrc).toContain('PERIMETER_BUOY_COUNT = 32');
    });
});
