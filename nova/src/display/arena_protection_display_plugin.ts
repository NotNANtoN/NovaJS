import { UUID } from 'nova_ecs/arg_types';
import { Optional } from 'nova_ecs/optional';
import { Plugin } from 'nova_ecs/plugin';
import { MovementStateComponent } from 'nova_ecs/plugins/movement_plugin';
import { TimeResource } from 'nova_ecs/plugins/time_plugin';
import { Query } from 'nova_ecs/query';
import { Resource } from 'nova_ecs/resource';
import { System } from 'nova_ecs/system';
import { SingletonComponent } from 'nova_ecs/world';
import * as PIXI from 'pixi.js';
import {
    ARENA_PORT_DEFENSE_ORBIT_RADIUS,
    ArenaProtectionComponent,
} from '../nova_plugin/arena_protection';
import { isStellarInhabited } from '../nova_plugin/conquest_cargo';
import { isArenaMode } from '../nova_plugin/conquest_config';
import { PlanetComponent } from '../nova_plugin/planet_plugin';
import { PlayerShipSelector } from '../nova_plugin/player_ship_plugin';
import { PlayerStateComponent } from '../nova_plugin/player_state';
import { isArenaRealmMode, RealmModeResource } from '../nova_plugin/realm';
import { Space } from './space_resource';

const PORT_BEAM_LIFETIME_MS = 320;
const PORT_PLANET_RIM_OFFSET = 54;
const PORT_BEACON_COUNT = 8;

interface ActivePortBeam {
    fromX: number;
    fromY: number;
    toX: number;
    toY: number;
    emp: boolean;
    startedAt: number;
    expiresAt: number;
}

interface PortPerimeterEntry {
    container: PIXI.Container;
    shimmer: PIXI.Sprite;
    beacons: Array<{ halo: PIXI.Graphics; pip: PIXI.Graphics; angle: number; phase: number }>;
    alertMode?: 'calm' | 'hostile';
}

interface PortDefenseDisplayState {
    graphics?: PIXI.Graphics;
    perimetersLayer?: PIXI.Container;
    perimetersByPlanet: Map<string, PortPerimeterEntry>;
    lastSeqByUuid: Map<string, number>;
    seenUuids: Set<string>;
    seenPlanets: Set<string>;
    beams: ActivePortBeam[];
}

const PortDefenseDisplayResource =
    new Resource<PortDefenseDisplayState>('PortDefenseDisplayResource');

const ProtectedShipsQuery = new Query([
    UUID,
    ArenaProtectionComponent,
    MovementStateComponent,
] as const, 'PortDefenseBeamShips');

const PortPlanetsQuery = new Query([
    UUID,
    PlanetComponent,
    MovementStateComponent,
] as const, 'PortDefensePerimeterPlanets');

const LocalPlayerQuery = new Query([
    PlayerShipSelector,
    MovementStateComponent,
    Optional(PlayerStateComponent),
    Optional(ArenaProtectionComponent),
] as const, 'PortDefenseLocalPlayer');

let cachedShimmerCalmTexture: PIXI.Texture | undefined;
let cachedShimmerAlertTexture: PIXI.Texture | undefined;

function getPortShimmerTexture(hostile: boolean): PIXI.Texture | undefined {
    if (hostile && cachedShimmerAlertTexture) return cachedShimmerAlertTexture;
    if (!hostile && cachedShimmerCalmTexture) return cachedShimmerCalmTexture;
    if (typeof document === 'undefined') return undefined;

    const size = 256;
    const canvas = document.createElement('canvas');
    canvas.width = size;
    canvas.height = size;
    const ctx = canvas.getContext('2d');
    if (!ctx) return undefined;

    const half = size * 0.5;
    const grad = ctx.createRadialGradient(half, half, half * 0.28, half, half, half);
    if (hostile) {
        grad.addColorStop(0.0, 'rgba(239, 68, 68, 0.00)');
        grad.addColorStop(0.55, 'rgba(248, 113, 113, 0.08)');
        grad.addColorStop(0.84, 'rgba(239, 68, 68, 0.16)');
        grad.addColorStop(0.95, 'rgba(254, 202, 202, 0.08)');
        grad.addColorStop(1.0, 'rgba(0, 0, 0, 0)');
    } else {
        // Ultra-subtle cyan-blue orbital security shimmer — soft fade, zero hard rings
        grad.addColorStop(0.0, 'rgba(56, 189, 248, 0.00)');
        grad.addColorStop(0.56, 'rgba(125, 211, 252, 0.05)');
        grad.addColorStop(0.85, 'rgba(56, 189, 248, 0.11)');
        grad.addColorStop(0.95, 'rgba(186, 230, 253, 0.05)');
        grad.addColorStop(1.0, 'rgba(0, 0, 0, 0)');
    }
    ctx.fillStyle = grad;
    ctx.fillRect(0, 0, size, size);
    const tex = PIXI.Texture.from(canvas);
    if (hostile) cachedShimmerAlertTexture = tex;
    else cachedShimmerCalmTexture = tex;
    return tex;
}

function buildPortPerimeterEntry(x: number, y: number): PortPerimeterEntry {
    const container = new PIXI.Container();
    container.label = 'PortSecurityPerimeter';
    container.position.set(x, y);

    const shimmerTex = getPortShimmerTexture(false);
    const shimmer = new PIXI.Sprite(shimmerTex ?? PIXI.Texture.EMPTY);
    shimmer.anchor.set(0.5, 0.5);
    shimmer.width = ARENA_PORT_DEFENSE_ORBIT_RADIUS * 2.12;
    shimmer.height = ARENA_PORT_DEFENSE_ORBIT_RADIUS * 2.12;
    shimmer.blendMode = 'add';
    shimmer.alpha = 0.72;
    container.addChild(shimmer);

    const beacons: PortPerimeterEntry['beacons'] = [];
    for (let i = 0; i < PORT_BEACON_COUNT; i++) {
        const angle = (i / PORT_BEACON_COUNT) * Math.PI * 2;
        const bx = Math.cos(angle) * ARENA_PORT_DEFENSE_ORBIT_RADIUS;
        const by = Math.sin(angle) * ARENA_PORT_DEFENSE_ORBIT_RADIUS;

        const unit = new PIXI.Container();
        unit.position.set(bx, by);

        // Soft glowing micro-halo
        const halo = new PIXI.Graphics();
        const isAmber = i % 2 === 1;
        halo.circle(0, 0, 7.5).fill({ color: isAmber ? 0xfbbf24 : 0x38bdf8, alpha: 0.28 });
        halo.circle(0, 0, 4).fill({ color: isAmber ? 0xfde68a : 0x7dd3fc, alpha: 0.45 });
        unit.addChild(halo);

        // Tiny crisp transponder pip
        const pip = new PIXI.Graphics();
        pip.circle(0, 0, 1.5).fill({ color: isAmber ? 0xfef08a : 0xe0f2fe, alpha: 1 });
        unit.addChild(pip);

        container.addChild(unit);
        beacons.push({ halo, pip, angle, phase: i * 0.85 });
    }

    return { container, shimmer, beacons, alertMode: 'calm' };
}

const PortDefenseBeamDisplaySystem = new System({
    name: 'PortDefenseBeamDisplaySystem',
    args: [
        SingletonComponent,
        Space,
        TimeResource,
        ProtectedShipsQuery,
        PortPlanetsQuery,
        LocalPlayerQuery,
        Optional(RealmModeResource),
        Optional(PortDefenseDisplayResource),
    ] as const,
    step(_singleton, space, time, ships, planets, localPlayers, realmMode, state) {
        if (!state) return;
        const now = time.time;
        const playerRow = localPlayers[0];
        const inArena = isArenaRealmMode(realmMode)
            || Boolean(playerRow && isArenaMode(playerRow[2]));
        const playerHostile = Boolean((playerRow?.[3]?.portAggroSec ?? 0) > 0);

        // 1. Subtle diegetic safe-orbit shimmer & micro beacon lights around inhabited ports (Arena only)
        if (!inArena) {
            if (state.perimetersLayer) {
                state.perimetersLayer.visible = false;
            }
        } else {
            if (!state.perimetersLayer) {
                const layer = new PIXI.Container();
                layer.label = 'PortSecurityPerimeters';
                layer.zIndex = -6;
                space.addChild(layer);
                state.perimetersLayer = layer;
            }
            const layer = state.perimetersLayer;
            layer.visible = true;
            const seenPlanets = state.seenPlanets;
            seenPlanets.clear();
            const px = playerRow?.[1].position.x;
            const py = playerRow?.[1].position.y;

            for (let i = 0; i < planets.length; i++) {
                const [planetUuid, planet, mov] = planets[i]!;
                if (planet.canLand === false || !isStellarInhabited(planet)) {
                    continue;
                }
                seenPlanets.add(planetUuid);
                let entry = state.perimetersByPlanet.get(planetUuid);
                if (!entry) {
                    entry = buildPortPerimeterEntry(mov.position.x, mov.position.y);
                    state.perimetersByPlanet.set(planetUuid, entry);
                    layer.addChild(entry.container);
                } else {
                    entry.container.position.set(mov.position.x, mov.position.y);
                }

                // Cull shimmer/beacon animations when far offscreen
                const nearPlayer = px === undefined || py === undefined
                    || (Math.abs(mov.position.x - px) < 1_300 && Math.abs(mov.position.y - py) < 1_000);
                entry.container.visible = nearPlayer;
                if (!nearPlayer) continue;

                const desiredMode: 'calm' | 'hostile' = playerHostile ? 'hostile' : 'calm';
                if (entry.alertMode !== desiredMode) {
                    entry.alertMode = desiredMode;
                    const tex = getPortShimmerTexture(desiredMode === 'hostile');
                    if (tex) {
                        entry.shimmer.texture = tex;
                    }
                }
                const breath = 0.5 + 0.5 * Math.sin(now / (playerHostile ? 320 : 1_100));
                entry.shimmer.alpha = playerHostile ? (0.62 + 0.30 * breath) : (0.58 + 0.24 * breath);

                // Gently orbit micro security beacon lights along the 220u rim
                const drift = now * 0.00014;
                const blinkSpeed = playerHostile ? 220 : 950;
                for (let b = 0; b < entry.beacons.length; b++) {
                    const beacon = entry.beacons[b]!;
                    const ang = beacon.angle + drift;
                    beacon.pip.parent!.position.set(
                        Math.cos(ang) * ARENA_PORT_DEFENSE_ORBIT_RADIUS,
                        Math.sin(ang) * ARENA_PORT_DEFENSE_ORBIT_RADIUS,
                    );
                    const pulse = 0.45 + 0.55 * Math.sin(now / blinkSpeed + beacon.phase);
                    beacon.pip.alpha = 0.35 + 0.65 * pulse;
                    beacon.halo.alpha = 0.16 + 0.64 * pulse;
                    beacon.halo.scale.set(0.85 + 0.30 * pulse);
                }
            }

            for (const [uuid, entry] of state.perimetersByPlanet) {
                if (!seenPlanets.has(uuid)) {
                    entry.container.destroy({ children: true });
                    state.perimetersByPlanet.delete(uuid);
                }
            }
        }

        // 2. Slim, crisp EV-Nova-style port defense beams (firing from planet rim, not dead center!)
        const seen = state.seenUuids;
        seen.clear();
        for (let i = 0; i < ships.length; i++) {
            const [uuid, prot, mov] = ships[i]!;
            seen.add(uuid);
            const seq = prot.portBeamSeq;
            const prevSeq = state.lastSeqByUuid.get(uuid);
            if (
                seq !== undefined
                && prot.portBeamPx !== undefined
                && prot.portBeamPy !== undefined
            ) {
                if (prevSeq !== undefined && seq > prevSeq) {
                    const dx = mov.position.x - prot.portBeamPx;
                    const dy = mov.position.y - prot.portBeamPy;
                    const dist = Math.hypot(dx, dy);
                    const offset = dist > PORT_PLANET_RIM_OFFSET + 20 ? PORT_PLANET_RIM_OFFSET : 0;
                    const fromX = dist > 1 ? prot.portBeamPx + (dx / dist) * offset : prot.portBeamPx;
                    const fromY = dist > 1 ? prot.portBeamPy + (dy / dist) * offset : prot.portBeamPy;
                    state.beams.push({
                        fromX,
                        fromY,
                        toX: mov.position.x,
                        toY: mov.position.y,
                        emp: Boolean(prot.portBeamEmp),
                        startedAt: now,
                        expiresAt: now + PORT_BEAM_LIFETIME_MS,
                    });
                }
                state.lastSeqByUuid.set(uuid, seq);
            } else if (prevSeq === undefined) {
                state.lastSeqByUuid.set(uuid, 0);
            }
        }
        for (const uuid of state.lastSeqByUuid.keys()) {
            if (!seen.has(uuid)) {
                state.lastSeqByUuid.delete(uuid);
            }
        }

        if (state.beams.length === 0) {
            if (state.graphics?.visible) {
                state.graphics.clear();
                state.graphics.visible = false;
            }
            return;
        }
        if (!state.graphics) {
            const g = new PIXI.Graphics();
            g.label = 'PortDefenseBeams';
            g.zIndex = 6;
            space.addChild(g);
            state.graphics = g;
        }
        const g = state.graphics;
        g.clear();
        g.visible = true;
        let write = 0;
        for (let i = 0; i < state.beams.length; i++) {
            const beam = state.beams[i]!;
            if (now >= beam.expiresAt) {
                continue;
            }
            state.beams[write++] = beam;
            const life = 1 - Math.max(0, Math.min(1, (now - beam.startedAt) / PORT_BEAM_LIFETIME_MS));
            const outerColor = beam.emp ? 0x38bdf8 : 0xef4444;
            const coreColor = beam.emp ? 0xe0f2fe : 0xfef08a;
            // Slim classic EV Nova defense pulse
            g.moveTo(beam.fromX, beam.fromY);
            g.lineTo(beam.toX, beam.toY);
            g.stroke({ width: (beam.emp ? 2.5 : 3.5) * (0.55 + 0.45 * life), color: outerColor, alpha: 0.36 * life });
            g.moveTo(beam.fromX, beam.fromY);
            g.lineTo(beam.toX, beam.toY);
            g.stroke({ width: (beam.emp ? 1.0 : 1.3) * (0.65 + 0.35 * life), color: coreColor, alpha: 0.94 * life });
            // Compact rim flare + hit spark
            g.circle(beam.fromX, beam.fromY, (beam.emp ? 3.5 : 4.5) * life).fill({ color: coreColor, alpha: 0.72 * life });
            g.circle(beam.toX, beam.toY, (beam.emp ? 5 : 7) * life).fill({ color: outerColor, alpha: 0.42 * life });
            g.circle(beam.toX, beam.toY, (beam.emp ? 2.2 : 3.0) * life).fill({ color: coreColor, alpha: 0.88 * life });
        }
        state.beams.length = write;
    },
});

export const ArenaProtectionDisplayPlugin: Plugin = {
    name: 'ArenaProtectionDisplayPlugin',
    build(world) {
        world.resources.set(PortDefenseDisplayResource, {
            lastSeqByUuid: new Map(),
            seenUuids: new Set<string>(),
            seenPlanets: new Set<string>(),
            perimetersByPlanet: new Map(),
            beams: [],
        });
        world.addSystem(PortDefenseBeamDisplaySystem);
    },
    remove(world) {
        world.removeSystem(PortDefenseBeamDisplaySystem);
        const state = world.resources.get(PortDefenseDisplayResource);
        if (state?.graphics && !state.graphics.destroyed) {
            state.graphics.destroy();
        }
        if (state?.perimetersLayer && !state.perimetersLayer.destroyed) {
            state.perimetersLayer.destroy({ children: true });
        }
        world.resources.delete(PortDefenseDisplayResource);
    },
};
