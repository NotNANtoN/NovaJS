import * as t from 'io-ts';
import { Entities } from 'nova_ecs/arg_types';
import { Component } from 'nova_ecs/component';
import { Position } from 'nova_ecs/datatypes/position';
import { Vector } from 'nova_ecs/datatypes/vector';
import { Entity } from 'nova_ecs/entity';
import { Optional } from 'nova_ecs/optional';
import { Plugin } from 'nova_ecs/plugin';
import { DeltaResource } from 'nova_ecs/plugins/delta_plugin';
import {
    MovementState,
    MovementStateComponent,
    MovementSystem,
} from 'nova_ecs/plugins/movement_plugin';
import {
    Communicator,
    CommunicatorResource,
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

function snapMovementTo(movement: MovementState, x: number, y: number): void {
    movement.position = new Position(x, y);
    movement.velocity = new Vector(0, 0);
    movement.accelerating = 0;
    movement.turning = 0;
    movement.turnTo = null;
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
 *    elapses), the server re-pins `MovementStateComponent` so stale in-flight
 *    pre-respawn pose packets from the client cannot overwrite the teleport
 *    back to the wreck site.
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
    if (!owner || owner === 'server') {
        return;
    }
    const previous = entity.components.get(ServerTeleportComponent);
    const sequence = (previous?.sequence ?? 0) + 1;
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
    onConnectionChange: () => void;
    communicator?: Communicator;
    unsubscribe?: () => void;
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
                const teleport = entity.components.get(ServerTeleportComponent);
                if (!teleport) continue;
                const owner = entity.components.get(MultiplayerData)?.owner;
                if (!owner || owner === 'server' || teleport.owner !== owner) {
                    continue;
                }
                const ack = entity.components.get(ServerTeleportAckComponent);
                if ((ack?.sequence ?? 0) >= teleport.sequence) {
                    continue;
                }
                const ageMs = time.time - teleport.issuedAt;
                if (ageMs < 0 || ageMs >= SERVER_TELEPORT_HOLD_TIMEOUT_MS) {
                    continue;
                }
                const movement = entity.components.get(MovementStateComponent);
                if (!movement) continue;
                snapMovementTo(movement, teleport.x, teleport.y);
            }
            return;
        }

        if (platform !== 'browser' || !communicator) {
            return;
        }
        if (reception.communicator !== communicator) {
            reception.unsubscribe?.();
            reception.communicator = communicator;
            const subscription = communicator.connected.subscribe(
                reception.onConnectionChange,
            );
            reception.unsubscribe = () => subscription.unsubscribe();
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

            // On first observation (or after entity/owner replacement / reconnect),
            // establish a baseline without replaying historical teleports.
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

        const reception: TeleportReception = {
            cursors: new Map(),
            onConnectionChange: () => {
                const current = world.resources.get(TeleportReceptionResource);
                if (!current) return;
                current.cursors.clear();
            },
        };
        world.resources.set(TeleportReceptionResource, reception);
        world.addSystem(ServerTeleportSystem);
    },
    remove(world) {
        world.resources.get(TeleportReceptionResource)?.unsubscribe?.();
        world.removeSystem(ServerTeleportSystem);
        world.resources.delete(TeleportReceptionResource);
    },
};
