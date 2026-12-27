import * as PIXI from 'pixi.js';
import { Angle } from 'nova_ecs/datatypes/angle';
import { Position } from 'nova_ecs/datatypes/position';
import { Vector } from 'nova_ecs/datatypes/vector';
import { Entity } from 'nova_ecs/entity';
import { MovementStateComponent } from 'nova_ecs/plugins/movement_plugin';
import { TimeResource } from 'nova_ecs/plugins/time_plugin';
import { World } from 'nova_ecs/world';
import {
    ARENA_PORT_DEFENSE_ORBIT_RADIUS,
    ArenaProtectionComponent,
} from '../nova_plugin/arena_protection';
import { PlanetComponent } from '../nova_plugin/planet_plugin';
import { PlayerShipSelector } from '../nova_plugin/player_ship_plugin';
import { createInitialPlayerState, PlayerStateComponent } from '../nova_plugin/player_state';
import { RealmModeResource } from '../nova_plugin/realm';
import {
    ArenaProtectionDisplayPlugin,
    computePortSentryPose,
    pickNearestPortSentry,
    PORT_SENTRY_COUNT,
    resolvePortSentryAlertState,
    resolvePortSentryStyle,
} from './arena_protection_display_plugin';
import { SmallMap } from './small_map_plugin';
import { Space } from './space_resource';

describe('Option 3 Orbital Sentry Defense Display & 7 Planet Attack Styles', () => {
    it('maps all 7 inhabited Sol hubs to 7 distinct sentry/weapon animation styles', () => {
        const hubs = [
            { id: 'nova:128', name: 'Earth', expected: 'fed_twin_laser' },
            { id: 'nova:158', name: 'Mars', expected: 'auroran_railgun' },
            { id: 'nova:160', name: 'Europa', expected: 'polaris_biorelay' },
            { id: 'conquest:dwarf_ceres', name: 'Ceres', expected: 'pirate_flak_rocket' },
            { id: 'conquest:moon_titan', name: 'Titan', expected: 'rebel_grav_lance' },
            { id: 'conquest:sol_venus', name: 'Venus', expected: 'venus_plasma_arc' },
            { id: 'conquest:moon_triton', name: 'Triton', expected: 'triton_cryo_beam' },
        ] as const;

        const seenStyles = new Set<string>();
        const seenSprites = new Set<string>();
        for (const hub of hubs) {
            const spec = resolvePortSentryStyle(hub.id, hub.name);
            expect(spec.style).toBe(hub.expected);
            expect(spec.spriteUrl.startsWith('/assets/sentry_')).toBeTrue();
            expect(spec.spriteUrl.endsWith('.webp')).toBeTrue();
            seenStyles.add(spec.style);
            seenSprites.add(spec.spriteUrl);
        }
        expect(seenStyles.size).toBe(7);
        expect(seenSprites.size).toBe(7);
        // Alias ID for Mars resolves identically
        expect(resolvePortSentryStyle('conquest:sol_mars', 'Mars').style).toBe('auroran_railgun');
    });

    it('places 4 patrolling sentries on the exact 220u perimeter and picks the closest firing sentry', () => {
        const poses = [];
        for (let i = 0; i < PORT_SENTRY_COUNT; i++) {
            const p = computePortSentryPose(1_000, -500, 'nova:128', i, 12_345);
            poses.push(p);
            const r = Math.hypot(p.x - 1_000, p.y - (-500));
            expect(r).toBeCloseTo(ARENA_PORT_DEFENSE_ORBIT_RADIUS, 4);
        }
        // Adjacent sentries are 90 degrees apart
        const d01 = Math.hypot(poses[1]!.x - poses[0]!.x, poses[1]!.y - poses[0]!.y);
        expect(d01).toBeCloseTo(ARENA_PORT_DEFENSE_ORBIT_RADIUS * Math.SQRT2, 3);

        // Orbit advances smoothly over time
        const later = computePortSentryPose(1_000, -500, 'nova:128', 0, 17_345);
        expect(later.orbitAngle).toBeGreaterThan(poses[0]!.orbitAngle);

        // Closest sentry picker selects the sentry nearest to the offender
        const targetNearSentry2 = { x: poses[2]!.x * 0.9 + 100, y: poses[2]!.y * 0.9 - 50 };
        const chosen = pickNearestPortSentry(1_000, -500, 'nova:128', targetNearSentry2.x, targetNearSentry2.y, 12_345);
        expect(chosen.index).toBe(2);
    });

    it('resolves calm -> warning -> hostile alert states including remote-distance local hostility', () => {
        const calm = resolvePortSentryAlertState({
            planetId: 'nova:128',
            planetX: 1_000,
            planetY: 0,
            ships: [
                {
                    uuid: 'local',
                    x: 1_050,
                    y: 0,
                    isLocal: true,
                    prot: { spawnProtected: false, safeOrbit: true },
                },
            ],
        });
        expect(calm.alert).toBe('calm');
        expect(calm.localHostile).toBeFalse();

        const warn = resolvePortSentryAlertState({
            planetId: 'nova:128',
            planetX: 1_000,
            planetY: 0,
            ships: [
                {
                    uuid: 'other',
                    x: 1_120,
                    y: 30,
                    isLocal: false,
                    prot: {
                        spawnProtected: false,
                        safeOrbit: true,
                        portWarnPlanetId: 'nova:128',
                        portWarnSec: 14,
                    },
                },
            ],
        });
        expect(warn.alert).toBe('warning');
        expect(warn.targetX).toBe(1_120);
        expect(warn.targetY).toBe(30);

        // Local player outside 220u while hostile still sees planet sentries turn RED!
        const localOutsideHostile = resolvePortSentryAlertState({
            planetId: 'nova:128',
            planetX: 1_000,
            planetY: 0,
            ships: [
                {
                    uuid: 'local',
                    x: 1_650,
                    y: 0,
                    isLocal: true,
                    prot: {
                        spawnProtected: false,
                        safeOrbit: false,
                        portAggroSec: 12,
                        portAggroPlanetIds: ['nova:128'],
                    },
                },
            ],
        });
        expect(localOutsideHostile.alert).toBe('hostile');
        expect(localOutsideHostile.localHostile).toBeTrue();
        expect(localOutsideHostile.targetInsidePerimeter).toBeFalse();
        expect(localOutsideHostile.targetX).toBe(1_650);
    });

    it('renders orbital sentries, EMP beam + hull static, and all 7 planet weapon animations cleanly and destroys graphics on remove', async () => {
        const world = new World('nova:130');
        const space = new PIXI.Container();
        const timeRes = { time: 10_000, delta_s: 0.016, delta_ms: 16, frame: 1 };
        world.resources.set(Space, space);
        world.resources.set(TimeResource, timeRes);
        world.resources.set(RealmModeResource, 'ffa_mega');
        await world.addPlugin(ArenaProtectionDisplayPlugin);

        const hubs = [
            { key: 'earth', id: 'nova:128', name: 'Earth', x: 0, y: 0 },
            { key: 'mars', id: 'nova:158', name: 'Mars', x: 500, y: 0 },
            { key: 'europa', id: 'nova:160', name: 'Europa', x: 1_000, y: 0 },
            { key: 'ceres', id: 'conquest:dwarf_ceres', name: 'Ceres', x: 1_500, y: 0 },
            { key: 'titan', id: 'conquest:moon_titan', name: 'Titan', x: 2_000, y: 0 },
            { key: 'venus', id: 'conquest:sol_venus', name: 'Venus', x: -500, y: 0 },
            { key: 'triton', id: 'conquest:moon_triton', name: 'Triton', x: -1_000, y: 0 },
        ];
        for (const h of hubs) {
            const p = new Entity(h.key);
            p.components.set(PlanetComponent, { id: h.id, name: h.name, canLand: true, inhabited: true });
            p.components.set(MovementStateComponent, {
                position: new Position(h.x, h.y),
                velocity: new Vector(0, 0),
                rotation: new Angle(0),
                accelerating: 0,
                turning: 0,
                turnBack: false,
            });
            world.entities.set(h.key, p);
        }

        const local = new Entity('local-pilot');
        const ps = createInitialPlayerState();
        ps.gameMode = 'ffa_mega';
        local.components.set(PlayerShipSelector, undefined);
        local.components.set(PlayerStateComponent, ps);
        local.components.set(MovementStateComponent, {
            position: new Position(80, 0),
            velocity: new Vector(0, 0),
            rotation: new Angle(0),
            accelerating: 0,
            turning: 0,
            turnBack: false,
        });
        local.components.set(ArenaProtectionComponent, { spawnProtected: false, safeOrbit: true });
        world.entities.set('local-pilot', local);

        // Initial calm patrol tick seeds seq=0 and creates perimeter + sentry layers
        world.step();
        expect(space.children.some(c => c.label === 'PortSentryPerimeters')).toBeTrue();
        expect(space.children.some(c => c.label === 'PortSentryTurrets')).toBeTrue();

        // Trigger EMP warning shot + 1s hull static
        timeRes.time = 10_200;
        local.components.set(ArenaProtectionComponent, {
            spawnProtected: false,
            safeOrbit: true,
            portWarnPlanetId: 'nova:128',
            portWarnSec: 15,
            weaponsJammedSec: 1,
            portBeamPx: 0,
            portBeamPy: 0,
            portBeamPlanetId: 'nova:128',
            portBeamEmp: true,
            portBeamSeq: 1,
        });
        world.step();
        expect(space.children.some(c => c.label === 'PortDefenseBeams')).toBeTrue();

        // Fire all 7 distinct planet attack animations sequentially
        let seq = 2;
        for (const h of hubs) {
            timeRes.time += 120;
            local.components.get(MovementStateComponent)!.position = new Position(h.x + 80, h.y);
            local.components.set(ArenaProtectionComponent, {
                spawnProtected: false,
                safeOrbit: true,
                portAggroSec: 15,
                portAggroPlanetIds: [h.id],
                portBeamPx: h.x,
                portBeamPy: h.y,
                portBeamPlanetId: h.id,
                portBeamEmp: false,
                portBeamSeq: seq++,
            });
            world.step();
        }

        // Clean plugin teardown destroys graphics cleanly
        await world.removePlugin(ArenaProtectionDisplayPlugin);
        expect(space.children.length).toBe(0);
    });

    it('re-renders beams after portBeamSeq resets (3 -> 1), freezes beam endpoint on target teleport, and hides sentries on destroyed stellars', async () => {
        const world = new World('nova:130');
        const space = new PIXI.Container();
        const timeRes = { time: 10_000, delta_s: 0.016, delta_ms: 16, frame: 1 };
        world.resources.set(Space, space);
        world.resources.set(TimeResource, timeRes);
        world.resources.set(RealmModeResource, 'ffa_mega');
        await world.addPlugin(ArenaProtectionDisplayPlugin);

        const earth = new Entity('earth');
        earth.components.set(PlanetComponent, { id: 'nova:128', name: 'Earth', canLand: true, inhabited: true });
        earth.components.set(MovementStateComponent, {
            position: new Position(0, 0), velocity: new Vector(0, 0), rotation: new Angle(0),
            accelerating: 0, turning: 0, turnBack: false,
        });
        const local = new Entity('local-pilot');
        const ps = createInitialPlayerState();
        ps.gameMode = 'ffa_mega';
        local.components.set(PlayerShipSelector, undefined);
        local.components.set(PlayerStateComponent, ps);
        local.components.set(MovementStateComponent, {
            position: new Position(80, 0), velocity: new Vector(0, 0), rotation: new Angle(0),
            accelerating: 0, turning: 0, turnBack: false,
        });
        local.components.set(ArenaProtectionComponent, {
            spawnProtected: false,
            safeOrbit: true,
            portAggroSec: 15,
            portAggroPlanetIds: ['nova:128'],
            portBeamPx: 0,
            portBeamPy: 0,
            portBeamPlanetId: 'nova:128',
            portBeamEmp: false,
            portBeamSeq: 3,
        });
        world.entities.set('earth', earth);
        world.entities.set('local-pilot', local);

        // Seed lastSeqByUuid = 3
        world.step();
        const beamLayerBefore = space.children.find(c => c.label === 'PortDefenseBeams');
        expect(beamLayerBefore).toBeUndefined();

        // Server resets portBeamSeq back to 1 (e.g. after rejected landing reattach) -> beam MUST still spawn!
        timeRes.time = 10_100;
        local.components.set(ArenaProtectionComponent, {
            spawnProtected: false,
            safeOrbit: true,
            portAggroSec: 14,
            portAggroPlanetIds: ['nova:128'],
            portBeamPx: 0,
            portBeamPy: 0,
            portBeamPlanetId: 'nova:128',
            portBeamEmp: false,
            portBeamSeq: 1,
        });
        world.step();
        const beamLayer = space.children.find(c => c.label === 'PortDefenseBeams') as PIXI.Graphics | undefined;
        expect(beamLayer).toBeDefined();
        expect(beamLayer?.visible).toBeTrue();

        // Teleport ship 5,000u away mid-beam: bounds of beam graphics must NOT stretch to 5,000u!
        timeRes.time = 10_200;
        local.components.get(MovementStateComponent)!.position = new Position(5_000, 0);
        world.step();
        const bounds = beamLayer!.getLocalBounds();
        expect(bounds.maxX).toBeLessThan(1_000);

        // Destroy Earth for this pilot: sentries & perimeters must hide cleanly!
        ps.destroyedStellars = ['nova:128'];
        timeRes.time = 10_800;
        world.step();
        const sentryLayer = space.children.find(c => c.label === 'PortSentryTurrets');
        expect(sentryLayer?.visible).toBeFalse();

        await world.removePlugin(ArenaProtectionDisplayPlugin);
    });

    it('renders hostile and warning planet states on the H SmallMap cleanly', () => {
        const smallMap = new SmallMap();
        smallMap.visible = true;
        expect(() => smallMap.renderTacticalState(
            { x: 0, y: 0 },
            0,
            undefined,
            undefined,
            [],
            [
                { uuid: 'earth', planetId: 'nova:128', name: 'Earth', pos: { x: 1_200, y: 0 }, isInhabited: true, isHostilePort: true },
                { uuid: 'mars', planetId: 'nova:158', name: 'Mars', pos: { x: 2_200, y: 0 }, isInhabited: true, isWarningPort: true },
            ],
            0,
            [],
            5_000,
            true,
        )).not.toThrow();
        smallMap.dispose();
    });
});
