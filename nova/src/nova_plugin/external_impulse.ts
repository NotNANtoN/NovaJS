import * as t from 'io-ts';
import { Entities, GetWorld } from 'nova_ecs/arg_types';
import { Component } from 'nova_ecs/component';
import { Vector } from 'nova_ecs/datatypes/vector';
import { shallowTupleEqual } from 'nova_ecs/deep_equal';
import { Entity } from 'nova_ecs/entity';
import { Optional } from 'nova_ecs/optional';
import { Plugin } from 'nova_ecs/plugin';
import { DeltaResource } from 'nova_ecs/plugins/delta_plugin';
import { MovementDriverComponent, MovementState, MovementStateComponent } from 'nova_ecs/plugins/movement_plugin';
import { suspendInputPredictionWhen } from 'nova_ecs/plugins/input_prediction';
import {
    Communicator, CommunicatorResource, excludeFromStateHash, InboundMultiplayerPhase,
    MultiplayerData, MultiplayerPhase, replicationPolicies, ServerClockOffsetResource,
} from 'nova_ecs/plugins/multiplayer_plugin';
import { TimeResource } from 'nova_ecs/plugins/time_plugin';
import { Resource } from 'nova_ecs/resource';
import { System } from 'nova_ecs/system';
import { SingletonComponent } from 'nova_ecs/world';
import { PlatformResource } from './platform_plugin';
import { DisabledComponent, PlayerDeathComponent } from './damage_events';
import { DestructionStartedComponent } from './destruction_state';
import { JumpStateComponent } from './jump_plugin';
import { LandingStateComponent } from './landing_state';
import { PlayerStateComponent } from './player_state';
import { ShipComponent } from './ship_plugin';
import { SystemIdResource } from './system_id_resource';

export const EXTERNAL_IMPULSE_LIFETIME_MS = 2_000;

// Scripted client-side flight (jumps end in a client-side system transfer,
// landing descents glide into a planet) and disabled drift keep the owner-authored pose path.
suspendInputPredictionWhen(entity => entity.components.has(JumpStateComponent)
    || entity.components.get(LandingStateComponent)?.phase === 'descending'
    || entity.components.get(DisabledComponent) === true);
const Impulse = t.type({
    sequence: t.number,
    owner: t.string,
    issuedAt: t.number,
    expiresAt: t.number,
    x: t.number,
    y: t.number,
});
export const ExternalImpulse = t.type({
    sequence: t.number,
    impulses: t.array(Impulse),
});
export const ExternalImpulseComponent =
    new Component<t.TypeOf<typeof ExternalImpulse>>('ExternalImpulse');
replicationPolicies.register(ExternalImpulseComponent, {
    codec: ExternalImpulse,
    authority: 'server',
    // ExternalImpulse is only consumed by the owning client on the legacy
    // owner-authored pose path; observers never apply it and receive the
    // resulting velocity via MovementState, so never broadcast it to observers.
    projectStateForPeer: (encoded, { owner, recipient }) => (
        recipient === owner ? encoded : undefined
    ),
    filterDeltaForPeer: (delta, { owner, recipient }) => (
        recipient === owner ? delta : undefined
    ),
});
excludeFromStateHash(ExternalImpulseComponent.name);

/** Called only by server gameplay, with its current movement draft. */
export function authorExternalImpulse(
    entity: Entity, movement: MovementState, owner: string,
    now: number, x: number, y: number,
): void {
    if (!Number.isFinite(x) || !Number.isFinite(y)) {
        return;
    }
    const previous = entity.components.get(ExternalImpulseComponent);
    const sequence = (previous?.sequence ?? 0) + 1;
    // Keep every live entry, not merely the last collision in a network tick.
    entity.components.set(ExternalImpulseComponent, {
        sequence,
        impulses: [
            ...(previous?.impulses ?? [])
                .filter(impulse => impulse.expiresAt > now)
                .map(impulse => ({ ...impulse })),
            { sequence, owner, issuedAt: now,
                expiresAt: now + EXTERNAL_IMPULSE_LIFETIME_MS, x, y },
        ],
    });
    movement.velocity = movement.velocity.add(new Vector(x, y));
}

interface Cursor {
    entity: Entity;
    owner: string;
    sequence: number;
    shipId: string | undefined;
    playerShipId: string | undefined;
    playerSystem: string | undefined;
    worldSystemId: string | undefined;
    playerDiedAt: number | undefined;
    deathFallbackAt: number | undefined;
    blocked: boolean;
    acceptAfter: number;
}
interface Reception {
    cursors: Map<string, Cursor>;
    connectedAt: number;
    onConnectionChange: () => void;
    communicator?: Communicator;
    unsubscribe?: () => void;
}
const ReceptionResource = new Resource<Reception>('ExternalImpulseReception');

export const ExternalImpulseSystem = new System({
    name: 'ExternalImpulseSystem',
    after: [InboundMultiplayerPhase],
    before: [MultiplayerPhase],
    args: [SingletonComponent, Entities, PlatformResource, TimeResource,
        ReceptionResource, Optional(CommunicatorResource),
        Optional(ServerClockOffsetResource), GetWorld] as const,
    step(_, entities, platform, time, reception, communicator, clock, world) {
        if (platform !== 'browser' || !communicator) return;
        // System worlds install multiplayer after AsteroidPlugin. Bind lazily,
        // and observe disconnects even while a paused world is not stepping.
        if (reception.communicator !== communicator) {
            reception.unsubscribe?.();
            reception.communicator = communicator;
            const subscription = communicator.connected.subscribe(
                reception.onConnectionChange);
            reception.unsubscribe = () => subscription.unsubscribe();
        }
        if (!communicator.connected.value || !communicator.uuid) return;
        const now = time.time - (clock?.offset ?? 0);
        const connectedAt = reception.connectedAt - (clock?.offset ?? 0);
        for (const id of reception.cursors.keys()) {
            if (!entities.has(id)) reception.cursors.delete(id);
        }
        const worldSystemId = world.resources.get(SystemIdResource);
        for (const [id, entity] of entities) {
            const owner = entity.components.get(MultiplayerData)?.owner;
            const movement = entity.components.get(MovementStateComponent);
            if (!owner || !movement) continue;
            const state = entity.components.get(ExternalImpulseComponent);
            const cursor = reception.cursors.get(id);
            const player = entity.components.get(PlayerStateComponent);
            const death = entity.components.get(PlayerDeathComponent);
            // Jump flight owns velocity in every phase, including braking and
            // spooling. A cancelled jump also needs a fresh movement baseline.
            const blocked = entity.components.has(PlayerDeathComponent)
                || entity.components.has(DestructionStartedComponent)
                || entity.components.has(JumpStateComponent);
            // Store primitives, never component/draft identity. Respawn and
            // ship replacement can reuse both the entity and movement object.
            const shipId = entity.components.get(ShipComponent)?.id;
            const playerShipId = player?.shipId;
            const playerSystem = player?.currentSystem;
            const playerDiedAt = player?.diedAt;
            const deathFallbackAt = death?.visualFallbackAt;
            // Full-state creation/re-entry and ownership handoff already carry
            // a movement baseline. Never add its historical impulse backlog.
            if (!cursor || cursor.entity !== entity || cursor.owner !== owner) {
                reception.cursors.set(id, {
                    entity, owner, sequence: state?.sequence ?? 0,
                    shipId, playerShipId, playerSystem, worldSystemId,
                    playerDiedAt, deathFallbackAt,
                    blocked, acceptAfter: now,
                });
                continue;
            }
            const boundaryChanged = cursor.shipId !== shipId
                || cursor.playerShipId !== playerShipId
                || cursor.playerSystem !== playerSystem
                || cursor.worldSystemId !== worldSystemId
                || cursor.playerDiedAt !== playerDiedAt
                || cursor.deathFallbackAt !== deathFallbackAt;
            if (blocked || cursor.blocked || boundaryChanged) {
                cursor.sequence = Math.max(cursor.sequence, state?.sequence ?? 0);
                cursor.acceptAfter = Math.max(cursor.acceptAfter, now);
                cursor.shipId = shipId;
                cursor.playerShipId = playerShipId;
                cursor.playerSystem = playerSystem;
                cursor.worldSystemId = worldSystemId;
                cursor.playerDiedAt = playerDiedAt;
                cursor.deathFallbackAt = deathFallbackAt;
                cursor.blocked = blocked;
                continue;
            }
            if (!state) continue;
            for (const impulse of state.impulses) {
                if (impulse.sequence <= cursor.sequence) continue;
                // Clock-offset smoothing can briefly put a fresh impulse ahead
                // of the browser's server-time estimate. Defer, don't lose it.
                if (impulse.issuedAt > now) break;
                // Input-predicted ships receive knockback inside the server
                // state they reconcile to; applying it here would double it.
                if (owner === communicator.uuid && impulse.owner === owner
                    && !entity.components.has(MovementDriverComponent)
                    && impulse.issuedAt > Math.max(connectedAt, cursor.acceptAfter)
                    && now < impulse.expiresAt) {
                    movement.velocity = movement.velocity.add(
                        new Vector(impulse.x, impulse.y));
                }
                cursor.sequence = impulse.sequence;
            }
        }
    },
});

export const ExternalImpulsePlugin: Plugin = {
    name: 'ExternalImpulsePlugin',
    build(world) {
        world.addComponent(ExternalImpulseComponent);
        const delta = world.resources.get(DeltaResource);
        if (!delta) throw new Error('Expected delta maker for external impulses');
        // Whole queue snapshots make skipped/coalesced network updates safe;
        // array-index patches would require every intermediate queue version.
        delta.addComponent(ExternalImpulseComponent, {
            componentType: ExternalImpulse,
            deltaType: ExternalImpulse,
            getDelta: (_previous, next) => next,
            applyDelta: (_previous, next) => next,
        });
        const reception: Reception = {
            cursors: new Map(),
            connectedAt: world.resources.get(TimeResource)?.time ?? 0,
            onConnectionChange: () => {
                // This subscription outlives a step (and may fire while paused).
                // Fetch current resources instead of retaining tick-local drafts.
                const current = world.resources.get(ReceptionResource);
                if (!current) return;
                current.cursors.clear();
                current.connectedAt = world.resources.get(TimeResource)?.time ?? 0;
            },
        };

        world.resources.set(ReceptionResource, reception);
        world.addSystem(ExternalImpulseSystem);
    },
    remove(world) {
        world.resources.get(ReceptionResource)?.unsubscribe?.();
        world.removeSystem(ExternalImpulseSystem);
        world.resources.delete(ReceptionResource);
    },
};
