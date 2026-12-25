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
import { getDefaultOutfitData } from 'novadatainterface/OutfitData';
import { getDefaultBeamWeaponData } from 'novadatainterface/WeaponData';
import { BeamDataComponent, BeamStateComponent, BeamSystem } from './beam_plugin';
import { CreateTime } from './create_time';
import { FireSubs } from './fire_weapon_plugin';
import {
    ARENA_PORT_AGGRO_DURATION_MS,
    ARENA_PORT_DEFENSE_DISENGAGE_RADIUS,
    ARENA_PORT_DEFENSE_ORBIT_RADIUS,
    ARENA_PORT_EMP_IONIZATION,
    ARENA_PORT_EMP_WEAPON_JAM_MS,
    ARENA_PORT_LIVE_FIRE_DELAY_AFTER_EMP_MS,
    ARENA_SPAWN_PROTECTION_MS,
    ArenaProtectionComponent,
    ArenaProtectionPlugin,
    ArenaProtectionStateResource,
    clearPortAggroOnDock,
    countNonMissionCargoTons,
    createArenaProtectionState,
    evaluatePortDefenseOnShipAttack,
    isArenaShipProtected,
    isShipWeaponsJammed,
    markArenaShipSpawned,
    resolveAttackerShipEntity,
    resolveEffectiveShipCombatTier,
} from './arena_protection';
import { AsteroidComponent } from './asteroid_plugin';
import { BoardingNoticeComponent } from './boarding_notice';
import { DamagedEvent, DeathPlugin, LastAttackerComponent, ZeroArmorEvent } from './death_plugin';
import { DestructionStartedComponent } from './destruction_state';
import { OwnerComponent, SourceComponent } from './fire_weapon_plugin';
import { ArmorComponent, IonizationComponent, ShieldComponent } from './health_plugin';
import { applyOutfitPhysics } from './outfit_plugin';
import { PlanetComponent } from './planet_plugin';
import { PlatformResource } from './platform_plugin';
import { ConquestBotComponent } from './conquest_config';
import { EscortDefenseSystem, EscortOrderComponent, EscortRosterComponent } from './escort_plugin';
import { HiredEscortComponent } from './fleet_lineage';
import { TargetComponent } from './target_component';
import { MultiplayerData } from 'nova_ecs/plugins/multiplayer_plugin';
import { WeaponsStateComponent } from './weapons_state';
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

        // Live world test: 1st offense applies EMP + notice, 2nd offense locks battery, 900u disengages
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

        timeRes.time = 62_000;
        world.emit(DamagedEvent, { damage: { shield: 10, armor: 0, ionization: 0, ionizationColor: 0, passThroughShield: 0, knockback: 0 }, damager: 'attacker' }, ['victim']);
        world.step();
        expect(world.resources.get(ArenaProtectionStateResource)?.portAggroByKey.size).toBe(1);
        expect(attacker.components.get(ArenaProtectionComponent)?.portAggroSec).toBeGreaterThan(0);

        attacker.components.get(MovementStateComponent)!.position =
            new Position(1_450 + ARENA_PORT_DEFENSE_DISENGAGE_RADIUS + 50, 0);
        timeRes.time = 63_000;
        world.step();
        expect(world.resources.get(ArenaProtectionStateResource)?.portAggroByKey.size).toBe(0);
    });

    it('replaces dashed ring with diegetic buoys/Kuiper motes, clones HUD TextStyles, and seeds first defense beam seq', () => {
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
        expect(beamSrc).toContain('PortSecurityPerimeters');
        expect(beamSrc).toContain('PORT_PLANET_RIM_OFFSET');
        expect(beamSrc).not.toContain('PORT_BEACON_COUNT');
        expect(ARENA_PORT_DEFENSE_ORBIT_RADIUS).toBe(220);
        expect(ARENA_PORT_DEFENSE_DISENGAGE_RADIUS).toBe(850);
        expect(statusSrc).toContain('this.targetContainer.mask = targetMask');
        expect(statusSrc).not.toContain('this.targetRenderTexture.resize(');
        expect(statusSrc).toContain('megaCustomPlanetSubtitle');
    });

    it('shields peaceful Shuttles inside safe-orbit aura, interrupts attacker with EMP weapon jam, then opens live port defense fire', async () => {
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
        // New Shuttle carrying 2t of starter ore inside Earth's 220u safe-orbit aura
        const shuttle = makeShipEntity({
            shipId: 'nova:128', x: 1_550, y: 0, gameMode: 'ffa_mega',
            shield: 100, armor: 100, nonMissionCargo: 2,
        });
        // Tier 1 attacker sniping from 500u away (outside aura, inside 650u defense range)
        const sniper = makeShipEntity({
            shipId: 'nova:129', x: 1_950, y: 0, gameMode: 'ffa_mega',
            shield: 200, armor: 200, kills: 1,
        });
        world.entities.set('earth', earth);
        world.entities.set('shuttle', shuttle);
        world.entities.set('sniper', sniper);
        world.step();

        const protState = world.resources.get(ArenaProtectionStateResource)!;

        // Tick 0: sniper fires at peaceful Shuttle inside Earth's aura
        timeRes.time = 60_000;
        world.step();
        world.emit(DamagedEvent, {
            damage: { shield: 80, armor: 40, ionization: 0, ionizationColor: 0, passThroughShield: 0, knockback: 0 },
            damager: 'sniper',
        }, ['shuttle']);
        world.step();

        // 1. Shuttle takes ZERO damage inside safe orbit even from a Tier 1 attacker while carrying ore
        expect(shuttle.components.get(ShieldComponent)?.current).toBe(100);
        expect(shuttle.components.get(ArmorComponent)?.current).toBe(100);
        // 2. Port opens immediately with strong EMP + short weapon jam to interrupt the burst
        expect(protState.portAggroByKey.size).toBe(1);
        expect(sniper.components.get(IonizationComponent)?.current).toBe(ARENA_PORT_EMP_IONIZATION);
        expect(sniper.components.get(ArenaProtectionComponent)?.portBeamEmp).toBeTrue();
        expect(sniper.components.get(ArenaProtectionComponent)?.weaponsJammedSec).toBeGreaterThan(0);
        expect(isShipWeaponsJammed(protState, sniper, 'sniper', 60_000)).toBeTrue();
        expect(isShipWeaponsJammed(undefined, sniper, 'sniper', 60_000)).toBeTrue();
        expect(sniper.components.get(ShieldComponent)?.current).toBe(200);

        // 3. After the brief EMP beat, live heavy defense battery fires automatically at the 500u sniper
        timeRes.time = 60_000 + ARENA_PORT_LIVE_FIRE_DELAY_AFTER_EMP_MS;
        world.step();
        expect(sniper.components.get(ArenaProtectionComponent)?.portBeamEmp).toBeFalse();
        expect(sniper.components.get(ShieldComponent)?.current).toBeLessThan(200);
        expect(sniper.components.get(ArenaProtectionComponent)?.weaponsJammedSec).toBeGreaterThan(0);

        // 4. After ARENA_PORT_EMP_WEAPON_JAM_MS, weapon jam clears cleanly
        timeRes.time = 60_000 + ARENA_PORT_EMP_WEAPON_JAM_MS;
        world.step();
        expect(isShipWeaponsJammed(protState, sniper, 'sniper', timeRes.time)).toBeFalse();
        expect(sniper.components.get(ArenaProtectionComponent)?.weaponsJammedSec).toBeUndefined();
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
});
