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
import { UUID } from 'nova_ecs/arg_types';
import { Space } from './space_resource';

const PORT_BEAM_LIFETIME_MS = 380;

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
}

const PortDefenseDisplayResource =
    new Resource<PortDefenseDisplayState>('PortDefenseDisplayResource');

const ProtectedShipsQuery = new Query([
    UUID,
    ArenaProtectionComponent,
    MovementStateComponent,
] as const, 'PortDefenseBeamShips');

const PortDefenseBeamDisplaySystem = new System({
    name: 'PortDefenseBeamDisplaySystem',
    args: [
        SingletonComponent,
        Space,
        TimeResource,
        ProtectedShipsQuery,
        Optional(PortDefenseDisplayResource),
    ] as const,
    step(_singleton, space, time, ships, state) {
        if (!state) return;
        const now = time.time;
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
                    state.beams.push({
                        fromX: prot.portBeamPx,
                        fromY: prot.portBeamPy,
                        toX: mov.position.x,
                        toY: mov.position.y,
                        emp: Boolean(prot.portBeamEmp),
                        startedAt: now,
                        expiresAt: now + PORT_BEAM_LIFETIME_MS,
                    });
                }
                state.lastSeqByUuid.set(uuid, seq);
            } else if (prevSeq === undefined) {
                // Seed visible ships with 0 so their very first EMP/defense beam (seq=1) renders,
                // while ships entering view with an already-fired seq won't replay a stale beam.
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
            g.moveTo(beam.fromX, beam.fromY);
            g.lineTo(beam.toX, beam.toY);
            g.stroke({ width: (beam.emp ? 7 : 11) * (0.5 + 0.5 * life), color: outerColor, alpha: 0.45 * life });
            g.moveTo(beam.fromX, beam.fromY);
            g.lineTo(beam.toX, beam.toY);
            g.stroke({ width: (beam.emp ? 2.5 : 4) * (0.6 + 0.4 * life), color: coreColor, alpha: 0.95 * life });
            g.circle(beam.toX, beam.toY, (beam.emp ? 14 : 18) * life).fill({ color: outerColor, alpha: 0.45 * life });
            g.circle(beam.toX, beam.toY, (beam.emp ? 6 : 8) * life).fill({ color: coreColor, alpha: 0.85 * life });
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
