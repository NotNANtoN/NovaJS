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
import { ArenaProtectionComponent } from '../nova_plugin/arena_protection';
import { isArenaMode } from '../nova_plugin/conquest_config';
import { PlayerShipSelector } from '../nova_plugin/player_ship_plugin';
import { PlayerStateComponent } from '../nova_plugin/player_state';
import { isArenaRealmMode, RealmModeResource } from '../nova_plugin/realm';
import {
    COMM_COLOR_NOTICE,
    COMM_COLOR_WARNING,
    CommStatusBarResource,
} from './comm_status_bar_plugin';
import { Space } from './space_resource';

const PORT_BEAM_LIFETIME_MS = 320;
const PORT_PLANET_RIM_OFFSET = 54;

interface ActivePortBeam {
    fromX: number;
    fromY: number;
    toX: number;
    toY: number;
    emp: boolean;
    startedAt: number;
    expiresAt: number;
}

interface PortDefenseDisplayState {
    graphics?: PIXI.Graphics;
    lastSeqByUuid: Map<string, number>;
    seenUuids: Set<string>;
    beams: ActivePortBeam[];
    lastLocalSafeOrbit?: boolean;
}

const PortDefenseDisplayResource =
    new Resource<PortDefenseDisplayState>('PortDefenseDisplayResource');

const ProtectedShipsQuery = new Query([
    UUID,
    ArenaProtectionComponent,
    MovementStateComponent,
] as const, 'PortDefenseBeamShips');

const LocalPlayerQuery = new Query([
    PlayerShipSelector,
    Optional(PlayerStateComponent),
    Optional(ArenaProtectionComponent),
] as const, 'PortDefenseLocalPlayer');

/**
 * Renders crisp EV Nova orbital defense & EMP beams around Arena ports and
 * announces safe-orbit entry/exit cleanly on the bottom comm line (paired with
 * the right-hand Nav CRT). Permanent glowing PortSecurityPerimeters fog spheres
 * are intentionally omitted so deep space stays pure uncluttered EV Nova black.
 */
const PortDefenseBeamDisplaySystem = new System({
    name: 'PortDefenseBeamDisplaySystem',
    args: [
        SingletonComponent,
        Space,
        TimeResource,
        ProtectedShipsQuery,
        LocalPlayerQuery,
        Optional(RealmModeResource),
        Optional(PortDefenseDisplayResource),
        Optional(CommStatusBarResource),
    ] as const,
    step(_singleton, space, time, ships, localPlayers, realmMode, state, commBar) {
        if (!state) return;
        const now = time.time;
        const playerRow = localPlayers[0];
        const inArena = isArenaRealmMode(realmMode)
            || Boolean(playerRow && isArenaMode(playerRow[1]));

        // 1. Announce safe-orbit entry/exit cleanly via the unified bottom comm line
        if (inArena && playerRow) {
            const safeOrbit = Boolean(playerRow[2]?.safeOrbit);
            if (state.lastLocalSafeOrbit !== undefined && state.lastLocalSafeOrbit !== safeOrbit) {
                commBar?.showNotice(
                    safeOrbit
                        ? 'Entering port safe orbit — orbital defense active'
                        : 'Leaving port safe orbit',
                    now,
                    3_000,
                    safeOrbit ? COMM_COLOR_NOTICE : COMM_COLOR_WARNING,
                );
            }
            state.lastLocalSafeOrbit = safeOrbit;
        } else {
            state.lastLocalSafeOrbit = undefined;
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
            const outerColor = beam.emp ? 0x6ba6d6 : 0xd64848;
            const coreColor = beam.emp ? 0xe8f4ff : 0xf4e48a;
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
        world.resources.delete(PortDefenseDisplayResource);
    },
};
