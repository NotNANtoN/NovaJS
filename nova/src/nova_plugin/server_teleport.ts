import * as t from 'io-ts';
import { Entities } from 'nova_ecs/arg_types';
import { Component } from 'nova_ecs/component';
import { Position } from 'nova_ecs/datatypes/position';
import { Vector } from 'nova_ecs/datatypes/vector';
import { Entity } from 'nova_ecs/entity';
import { Optional } from 'nova_ecs/optional';
import { Plugin } from 'nova_ecs/plugin';
import { DeltaResource, EntityDelta } from 'nova_ecs/plugins/delta_plugin';
import {
    clearGuidanceTargetTrack,
    GuidanceTargetTrackComponent,
    MovementState,
    MovementStateComponent,
    MovementSystem,
} from 'nova_ecs/plugins/movement_plugin';
import {
    CommunicatorResource,
    holdOwnerMovementWhen,
    InboundMultiplayerPhase,
    MultiplayerData,
    MultiplayerPhase,
    replicationPolicies,
} from 'nova_ecs/plugins/multiplayer_plugin';
import { TimeResource } from 'nova_ecs/plugins/time_plugin';
import { Resource } from 'nova_ecs/resource';
import { System } from 'nova_ecs/system';
import { SingletonComponent } from 'nova_ecs/world';
import { PlatformResource } from './platform_plugin';

/**
 * Maximum duration the server pins an entity at its authoritative teleport
 * coordinates while waiting for the owning client's acknowledgement. Prevents
 * a stalled or legacy client from ever remaining permanently frozen.
 */
export const SERVER_TELEPORT_HOLD_TIMEOUT_MS = 2_500;

export const ServerTeleport = t.type({
    sequence: t.number,
    owner: t.string,
    x: t.number,
    y: t.number,
    issuedAt: t.number,
});
export type ServerTeleportState = t.TypeOf<typeof ServerTeleport>;

export const ServerTeleportComponent =
    new Component<ServerTeleportState>('ServerTeleport');
replicationPolicies.register(ServerTeleportComponent, {
    codec: ServerTeleport,
    authority: 'server',
});

export const ServerTeleportAck = t.type({
    sequence: t.number,
});
export type ServerTeleportAckState = t.TypeOf<typeof ServerTeleportAck>;

export const ServerTeleportAckComponent =
    new Component<ServerTeleportAckState>('ServerTeleportAck');
replicationPolicies.register(ServerTeleportAckComponent, {
    codec: ServerTeleportAck,
    authority: 'owning-client',
    relay: false,
});

function readAckSequenceFromEncoded(raw: unknown): number | undefined {
    if (typeof raw === 'object' && raw !== null && 'sequence' in raw) {
        const seq = (raw as { sequence?: unknown }).sequence;
        if (typeof seq === 'number' && Number.isFinite(seq)) {
            return seq;
        }
    }
    return undefined;
}

function effectiveAckSequence(entity: Entity, incomingDelta?: EntityDelta): number {
    let best = entity.components.get(ServerTeleportAckComponent)?.sequence ?? 0;
    if (incomingDelta) {
        const stateSeq = readAckSequenceFromEncoded(
            incomingDelta.componentStates?.get(ServerTeleportAckComponent.name),
        );
        if (stateSeq !== undefined && stateSeq > best) {
            best = stateSeq;
        }
        const deltaSeq = readAckSequenceFromEncoded(
            incomingDelta.componentDeltas?.get(ServerTeleportAckComponent.name),
        );
        if (deltaSeq !== undefined && deltaSeq > best) {
            best = deltaSeq;
        }
    }
    return best;
}

export function isServerTeleportHoldActive(
    entity: Entity,
    now: number,
    incomingDelta?: EntityDelta,
): boolean {
    const teleport = entity.components.get(ServerTeleportComponent);
    if (!teleport) {
        return false;
    }
    const owner = entity.components.get(MultiplayerData)?.owner;
    if (!owner || owner === 'server' || teleport.owner !== owner) {
        return false;
    }
    if (effectiveAckSequence(entity, incomingDelta) >= teleport.sequence) {
        return false;
    }
    const ageMs = now - teleport.issuedAt;
    return ageMs >= 0 && ageMs < SERVER_TELEPORT_HOLD_TIMEOUT_MS;
}

// Block stale pre-ack owner poses (and pre-ack inputs) inside InboundMultiplayer
// so wreck coordinates are neither applied to the server, nor recorded in
// GuidanceTargetTrack / lastMovementWireState, nor relayed to observers.
holdOwnerMovementWhen((entity, timeMs, incomingDelta) =>
    isServerTeleportHoldActive(entity, timeMs, incomingDelta),
);

function snapMovementTo(movement: MovementState, x: number, y: number): void {
    movement.position = new Position(x, y);
    movement.velocity = new Vector(0, 0);
    movement.accelerating = 0;
    movement.turning = 0;
    movement.turnBack = false;
    movement.turnTo = null;
    delete movement.targetSpeed;
}

/**
 * Server-authoritative teleport for an entity whose `MovementStateComponent`
 * may be owner-authored (for example, same-system player respawn after
 * `DisabledComponent` suspended input prediction, or `?movement=legacy`).
 *
 * Updates the server movement state immediately and records a monotonic
 * `ServerTeleportComponent` so:
 * 1. The owning browser unconditionally snaps its local `MovementStateComponent`
 *    and sends back `ServerTeleportAckComponent`.
 * 2. Until that acknowledgement arrives (or `SERVER_TELEPORT_HOLD_TIMEOUT_MS`
 *    elapses), the server rejects stale pre-ack owner poses/inputs and keeps
 *    `MovementStateComponent` pinned to the teleport coordinates.
 */
export function authorServerTeleport(
    entity: Entity,
    movement: MovementState,
    owner: string | undefined,
    now: number,
    x: number,
    y: number,
): void {
    if (!Number.isFinite(x) || !Number.isFinite(y)) {
        return;
    }
    snapMovementTo(movement, x, y);
    const track = entity.components.get(GuidanceTargetTrackComponent);
    if (track) {
        clearGuidanceTargetTrack(track);
    }
    if (!owner || owner === 'server') {
        return;
    }
    const previous = entity.components.get(ServerTeleportComponent);
    const existingAck = entity.components.get(ServerTeleportAckComponent)?.sequence ?? 0;
    const sequence = Math.max(previous?.sequence ?? 0, existingAck) + 1;
    entity.components.set(ServerTeleportComponent, {
        sequence,
        owner,
        x,
        y,
        issuedAt: now,
    });
}

interface TeleportCursor {
    entity: Entity;
    owner: string;
    sequence: number;
}

interface TeleportReception {
    cursors: Map<string, TeleportCursor>;
}

const TeleportReceptionResource =
    new Resource<TeleportReception>('ServerTeleportReception');

export const ServerTeleportSystem = new System({
    name: 'ServerTeleportSystem',
    after: [InboundMultiplayerPhase],
    before: [MovementSystem, MultiplayerPhase],
    args: [
        SingletonComponent,
        Entities,
        PlatformResource,
        TimeResource,
        TeleportReceptionResource,
        Optional(CommunicatorResource),
    ] as const,
    step(_singleton, entities, platform, time, reception, communicator) {
        if (platform === 'node') {
            for (const entity of entities.values()) {
                if (!isServerTeleportHoldActive(entity, time.time)) {
                    continue;
                }
                const teleport = entity.components.get(ServerTeleportComponent)!;
                const movement = entity.components.get(MovementStateComponent);
                if (!movement) continue;
                snapMovementTo(movement, teleport.x, teleport.y);
            }
            return;
        }

        if (platform !== 'browser' || !communicator) {
            return;
        }
        if (!communicator.connected.value || !communicator.uuid) {
            return;
        }

        for (const id of reception.cursors.keys()) {
            if (!entities.has(id)) {
                reception.cursors.delete(id);
            }
        }

        for (const [id, entity] of entities) {
            const owner = entity.components.get(MultiplayerData)?.owner;
            const movement = entity.components.get(MovementStateComponent);
            if (!owner || !movement) continue;

            const teleport = entity.components.get(ServerTeleportComponent);
            const cursor = reception.cursors.get(id);

            // On first observation (or after entity/owner replacement),
            // establish a baseline without replaying historical teleports.
            // Preserved live entities keep their cursor across reconnects so a
            // respawn teleport issued while disconnected still snaps & acks.
            if (!cursor || cursor.entity !== entity || cursor.owner !== owner) {
                const baselineSeq = teleport?.sequence ?? 0;
                reception.cursors.set(id, {
                    entity,
                    owner,
                    sequence: baselineSeq,
                });
                if (
                    teleport
                    && owner === communicator.uuid
                    && teleport.owner === owner
                    && (entity.components.get(ServerTeleportAckComponent)?.sequence ?? 0) < baselineSeq
                ) {
                    entity.components.set(ServerTeleportAckComponent, {
                        sequence: baselineSeq,
                    });
                }
                continue;
            }

            if (!teleport || teleport.sequence <= cursor.sequence) {
                continue;
            }

            cursor.sequence = teleport.sequence;
            if (owner === communicator.uuid && teleport.owner === owner) {
                snapMovementTo(movement, teleport.x, teleport.y);
                entity.components.set(ServerTeleportAckComponent, {
                    sequence: teleport.sequence,
                });
            }
        }
    },
});

export const ServerTeleportPlugin: Plugin = {
    name: 'ServerTeleportPlugin',
    build(world) {
        if (world.resources.has(TeleportReceptionResource)) {
            return;
        }
        world.addComponent(ServerTeleportComponent);
        world.addComponent(ServerTeleportAckComponent);
        const delta = world.resources.get(DeltaResource);
        if (!delta) {
            throw new Error('Expected delta maker for server teleports');
        }
        delta.addComponent(ServerTeleportComponent, {
            componentType: ServerTeleport,
            deltaType: ServerTeleport,
            getDelta: (_previous, next) => next,
            applyDelta: (_previous, next) => next,
        });
        delta.addComponent(ServerTeleportAckComponent, {
            componentType: ServerTeleportAck,
            deltaType: ServerTeleportAck,
            getDelta: (_previous, next) => next,
            applyDelta: (_previous, next) => next,
        });

        world.resources.set(TeleportReceptionResource, {
            cursors: new Map(),
        });
        world.addSystem(ServerTeleportSystem);
    },
    remove(world) {
        world.removeSystem(ServerTeleportSystem);
        world.resources.delete(TeleportReceptionResource);
    },
};
