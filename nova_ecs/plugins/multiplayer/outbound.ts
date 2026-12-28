import { Emit, Entities } from '../../arg_types';
import { Angle } from '../../datatypes/angle';
import { Entity } from '../../entity';
import { System } from '../../system';
import { DefaultMap } from '../../utils';
import { DeltaResource, EntityDelta } from '../delta_plugin';
import { EncodedEntity, SerializerResource } from '../serializer_plugin';
import {
    copyMovementState,
    MOVEMENT_ANGLE_QUANTUM,
    MOVEMENT_POSITION_QUANTUM,
    MOVEMENT_VELOCITY_QUANTUM,
    MovementStateComponent,
    quantizeMovementState,
    RemoteMovementPresentationComponent,
} from '../movement_plugin';
import { NEARBY_MOVEMENT_SNAPSHOT_INTERVAL_MS } from '../network_timing';
import { TimeResource, wallClockNow } from '../time_plugin';
import { controlsDiffer, InputAck, MovementCommand } from '../input_prediction';
import { encodeMessageFast } from './fast_codec';
import { coordsWithinRadius } from './interest';
import {
    canSendOutbound,
    encodeComponentSnapshot,
    findEntityComponentByName,
} from './policy';
import {
    containsMovementState,
    filterOutboundDelta,
    mergeEntityDeltas,
    withoutMovement,
} from './delta_filters';
import {
    Comms,
    INPUT_ACK_INTERVAL_MS,
    INPUT_SEND_INTERVAL_MS,
    Message,
    MultiplayerData,
    MultiplayerPhase,
    NEARBY_SNAPSHOT_RADIUS,
    roundQuantum,
    ownerOf,
} from './types';
import { MultiplayerSession } from './session';
import { sendInterestManagedChangesForPeers } from './outbound_interest';

export function createOutboundMultiplayerSystem(session: MultiplayerSession) {
    const {
        communicator,
        warn,
        MultiplayerQuery,
        lastMovementSnapshotAt,
        lastMovementWireState,
        movementSnapshotIntervalMs,
        predictions,
        inputQueues,
        relayedDeltas,
        relayedStates,
        movementTimestamps,
        movementSequences,
        relayedChat,
        added,
        removed,
        localIntentComponentChanges,
        endServerInputMode,
        clearMovementLifecycle,
        encodeEntityForPeers,
        movementTimestamp,
        markMovement,
    } = session;

    let scratchEntityMapA = new Map<string, { entity: Entity; data: { owner: string } }>();
    let scratchEntityMapB = new Map<string, { entity: Entity; data: { owner: string } }>();
    const scratchOwnedEntities = new Set<Entity>();
    const scratchPlayerCentresX: number[] = [];
    const scratchPlayerCentresY: number[] = [];

    return new System({
        name: 'OutboundMultiplayer',
        args: [MultiplayerQuery, Entities, Comms,
               DeltaResource, SerializerResource, Emit,
               TimeResource] as const,
        during: [MultiplayerPhase],
        step: (query, entities, comms, deltaMaker, serializer, emit, time) => {
            if (!comms.uuid) {
                return;
            }

            const isAdmin = comms.admins.has(comms.uuid);
            const localTime = time.fixedDelta_ms === undefined
                ? Math.max(time.time, wallClockNow())
                : time.time;

            let encodedDeltaCache: Map<EntityDelta, Record<string, unknown>> | undefined;
            function sendMessage(message: Message,
                destination?: string | Set<string>) {
                encodedDeltaCache ??= new Map();
                communicator.sendMessage(
                    encodeMessageFast(message, localTime, encodedDeltaCache),
                    destination,
                );
            }

            const entityMap = scratchEntityMapA;
            const prevEntityMap = scratchEntityMapB;
            entityMap.clear();
            for (let i = 0; i < query.length; i++) {
                const row = query[i];
                const uuid = row[0];
                let entry = prevEntityMap.get(uuid);
                if (entry) {
                    entry.entity = row[1];
                    entry.data = row[2];
                } else {
                    entry = { entity: row[1], data: row[2] };
                }
                entityMap.set(uuid, entry);
            }
            prevEntityMap.clear();
            scratchEntityMapA = prevEntityMap;
            scratchEntityMapB = entityMap;

            function encodeReplicatedEntity(
                entity: Entity,
                uuid: string,
                owner: string,
            ): EncodedEntity {
                return encodeEntityForPeers(
                    serializer, entity, uuid, owner, comms.uuid!, isAdmin);
            }

            const prevEntities = comms.lastEntities;
            // Entities added by us in the current step.
            const addedEntities: string[] = [];
            for (const uuid of entityMap.keys()) {
                if (!prevEntities.has(uuid) && !added.has(uuid) && !removed.has(uuid)) {
                    addedEntities.push(uuid);
                }
            }
            // Entities removed by us in the current step.
            const remove: string[] = [];
            for (const [uuid, prevOwner] of prevEntities) {
                if (!entityMap.has(uuid)) {
                    if (!removed.has(uuid)) {
                        clearMovementLifecycle(uuid);
                        if (prevOwner === comms.uuid || isAdmin) {
                            remove.push(uuid);
                        }
                    }
                    prevEntities.delete(uuid);
                }
            }
            // Update the set of last seen entities in-place.
            for (const [uuid, val] of entityMap) {
                prevEntities.set(uuid, val.entity.components.get(MultiplayerData)!.owner);
            }
            for (const [uuid, owner] of added) {
                prevEntities.set(uuid, owner);
            }

            // A client can send more than one packet before this world steps.
            // Serialize relayed full states after all packets are applied so
            // a shared sequence cannot pair an old state with a newer delta.
            if (relayedStates.size > 0) {
                for (const uuid of [...relayedStates.keys()]) {
                    const entry = entityMap.get(uuid);
                    if (!entry) {
                        relayedStates.delete(uuid);
                        continue;
                    }
                    relayedStates.set(uuid, encodeReplicatedEntity(
                        entry.entity, uuid, entry.data.owner));
                }
            }

            const delta = new Map<string, EntityDelta>(relayedDeltas);
            const state = new Map<string, EncodedEntity>(relayedStates);

            // Send states for new entities
            for (let i = 0; i < addedEntities.length; i++) {
                const uuid = addedEntities[i];
                const val = entityMap.get(uuid);
                if (!val) {
                    warn(`No entity to announce for ${uuid}`);
                    continue;
                }
                const { entity } = val;
                if (!isAdmin && val.data.owner !== comms.uuid) {
                    continue;
                }

                state.set(uuid, encodeReplicatedEntity(
                    entity, uuid, val.data.owner));
                if (entity.components.has(MovementStateComponent)) {
                    markMovement(uuid, movementTimestamp(uuid, localTime));
                    lastMovementSnapshotAt.set(uuid, localTime);
                    if (!isAdmin || val.data.owner === comms.uuid) {
                        lastMovementWireState.set(uuid, quantizeMovementState(
                            entity.components.get(MovementStateComponent)!));
                    }
                }
            }

            // Get deltas and create drafts
            scratchOwnedEntities.clear();
            const ownedEntities = scratchOwnedEntities;
            const inputs = new Map<string, MovementCommand[]>();
            scratchPlayerCentresX.length = 0;
            scratchPlayerCentresY.length = 0;
            const playerCentresX = scratchPlayerCentresX;
            const playerCentresY = scratchPlayerCentresY;
            if (isAdmin) {
                for (const { entity, data: multiplayerData } of entityMap.values()) {
                    if (multiplayerData.owner !== comms.uuid) {
                        const m = entity.components.get(MovementStateComponent);
                        if (m) {
                            playerCentresX.push(m.position.x);
                            playerCentresY.push(m.position.y);
                        }
                    }
                }
            }
            const playerCentreCount = playerCentresX.length;
            for (const [uuid, { entity, data: multiplayerData }] of entityMap) {
                if (entityMap.get(uuid)?.entity !== entity) {
                    continue;
                }
                const owner = multiplayerData.owner;
                if (owner === comms.uuid) {
                    entity.components.delete(
                        RemoteMovementPresentationComponent);
                }
                if (owner !== comms.uuid && !isAdmin) {
                    deltaMaker.untrack(entity);
                    continue;
                }
                deltaMaker.track(entity);
                ownedEntities.add(entity);
                const currentDelta = deltaMaker.getDelta(entity);
                let entityDelta = currentDelta
                    ? filterOutboundDelta(
                        currentDelta,
                        comms.uuid,
                        isAdmin,
                        owner,
                    )
                    : undefined;
                deltaMaker.clearDirty(entity);
                const changedIntentComponents = localIntentComponentChanges.get(uuid);
                if (changedIntentComponents) {
                    for (const componentName of changedIntentComponents) {
                        const component = findEntityComponentByName(entity, componentName);
                        const value = component ? entity.components.get(component) : undefined;
                        const encoded = component && value !== undefined
                            ? encodeComponentSnapshot(
                                serializer, component, value)
                            : undefined;
                        if (component && encoded !== undefined) {
                            const componentStates = new Map(
                                entityDelta?.componentStates ?? []);
                            const componentDeltas = new Map(
                                entityDelta?.componentDeltas ?? []);
                            componentStates.set(
                                component.name,
                                encoded,
                            );
                            componentDeltas.delete(component.name);
                            entityDelta = {
                                ...entityDelta,
                                componentStates,
                                componentDeltas: componentDeltas.size > 0
                                    ? componentDeltas
                                    : undefined,
                            };
                        }
                    }
                }
                const predRecord = predictions.get(uuid);
                const predicted = predRecord?.entity === entity
                    ? predRecord.prediction
                    : undefined;
                if (predicted) {
                    entityDelta = entityDelta && withoutMovement(entityDelta);
                    if (localTime - session.lastInputSendAt >= INPUT_SEND_INTERVAL_MS) {
                        const commands = predicted.takeOutbox();
                        if (commands.length > 0) {
                            inputs.set(uuid, commands);
                        }
                    }
                }
                const inputDriven = isAdmin
                    && inputQueues.get(uuid)?.entity === entity;
                const movement = entity.components.get(MovementStateComponent);
                if (entityDelta && containsMovementState(entityDelta)) {
                    markMovement(uuid, localTime);
                    lastMovementSnapshotAt.set(uuid, localTime);
                    if (movement) {
                        lastMovementWireState.set(
                            uuid, quantizeMovementState(movement));
                    }
                }

                const lastSnapshot = lastMovementSnapshotAt.get(uuid);
                const lastWire = lastMovementWireState.get(uuid);
                const controlEdge = inputDriven && movement !== undefined
                    && lastWire !== undefined && controlsDiffer(lastWire, movement);
                let nearPlayer = false;
                if (isAdmin && !inputDriven && movement !== undefined && playerCentreCount > 0) {
                    const mx = movement.position.x;
                    const my = movement.position.y;
                    for (let c = 0; c < playerCentreCount; c++) {
                        if (coordsWithinRadius(
                            playerCentresX[c], playerCentresY[c], mx, my, NEARBY_SNAPSHOT_RADIUS,
                        )) {
                            nearPlayer = true;
                            break;
                        }
                    }
                }
                const entitySnapshotIntervalMs = (isAdmin && (inputDriven || nearPlayer))
                    ? NEARBY_MOVEMENT_SNAPSHOT_INTERVAL_MS
                    : movementSnapshotIntervalMs;
                const periodicSnapshotDue = movement !== undefined
                    && !predicted
                    && (inputDriven || canSendOutbound(
                        MovementStateComponent.name,
                        comms.uuid,
                        isAdmin,
                        owner,
                    ))
                    && (lastSnapshot === undefined || controlEdge
                        || localTime - lastSnapshot >= entitySnapshotIntervalMs - 0.001);
                if (periodicSnapshotDue && movement) {
                    const qpx = roundQuantum(movement.position.x, MOVEMENT_POSITION_QUANTUM);
                    const qpy = roundQuantum(movement.position.y, MOVEMENT_POSITION_QUANTUM);
                    const qvx = roundQuantum(movement.velocity.x, MOVEMENT_VELOCITY_QUANTUM);
                    const qvy = roundQuantum(movement.velocity.y, MOVEMENT_VELOCITY_QUANTUM);
                    const qrot = roundQuantum(movement.rotation.angle, MOVEMENT_ANGLE_QUANTUM);
                    const qTurnToAngle = movement.turnTo instanceof Angle
                        ? roundQuantum(movement.turnTo.angle, MOVEMENT_ANGLE_QUANTUM)
                        : undefined;
                    const qTargetSpeed = movement.targetSpeed === undefined
                        ? undefined
                        : roundQuantum(movement.targetSpeed, MOVEMENT_VELOCITY_QUANTUM);

                    const previous = lastMovementWireState.get(uuid);
                    const changed = previous === undefined
                        || previous.position.x !== qpx
                        || previous.position.y !== qpy
                        || previous.velocity.x !== qvx
                        || previous.velocity.y !== qvy
                        || previous.rotation.angle !== qrot
                        || previous.turning !== movement.turning
                        || previous.turnBack !== movement.turnBack
                        || previous.accelerating !== movement.accelerating
                        || previous.targetSpeed !== qTargetSpeed
                        || (qTurnToAngle !== undefined
                            ? !(previous.turnTo instanceof Angle) || previous.turnTo.angle !== qTurnToAngle
                            : previous.turnTo !== movement.turnTo);

                    if (changed) {
                        const encodedMove: Record<string, unknown> = {
                            position: { x: qpx, y: qpy },
                            velocity: { x: qvx, y: qvy },
                            rotation: { angle: qrot },
                            turning: movement.turning,
                            turnBack: movement.turnBack,
                            accelerating: movement.accelerating,
                        };
                        if (qTurnToAngle !== undefined) {
                            encodedMove.turnTo = { angle: qTurnToAngle };
                        } else if (movement.turnTo !== undefined) {
                            encodedMove.turnTo = movement.turnTo;
                        }
                        if (qTargetSpeed !== undefined) {
                            encodedMove.targetSpeed = qTargetSpeed;
                        }
                        const snapshotDelta: EntityDelta = {
                            componentStates: new Map([[
                                MovementStateComponent.name,
                                encodedMove,
                            ]]),
                        };
                        entityDelta = entityDelta
                            ? mergeEntityDeltas(entityDelta, snapshotDelta)
                            : snapshotDelta;
                        markMovement(uuid, inputDriven
                            ? movementTimestamp(uuid, localTime) : localTime);
                        if (previous !== undefined) {
                            (previous.position as { x: number; y: number }).x = qpx;
                            (previous.position as { x: number; y: number }).y = qpy;
                            (previous.velocity as { x: number; y: number }).x = qvx;
                            (previous.velocity as { x: number; y: number }).y = qvy;
                            (previous.rotation as { angle: number }).angle = qrot;
                            previous.turning = movement.turning;
                            previous.turnBack = movement.turnBack;
                            previous.accelerating = movement.accelerating;
                            if (qTurnToAngle !== undefined) {
                                if (previous.turnTo instanceof Angle) {
                                    (previous.turnTo as { angle: number }).angle = qTurnToAngle;
                                } else {
                                    previous.turnTo = new Angle(qTurnToAngle);
                                }
                            } else {
                                previous.turnTo = movement.turnTo;
                            }
                            previous.targetSpeed = qTargetSpeed;
                        } else {
                            lastMovementWireState.set(uuid, quantizeMovementState(movement));
                        }
                    }
                    lastMovementSnapshotAt.set(uuid, localTime);
                }
                if (entityDelta) {
                    delta.set(
                        uuid,
                        delta.has(uuid)
                            ? mergeEntityDeltas(delta.get(uuid)!, entityDelta)
                            : entityDelta,
                    );
                }
            }
            // Also release entities removed outside the multiplayer system.
            deltaMaker.untrackExcept(ownedEntities);
            ownedEntities.clear();

            const inputAcksByOwner = new DefaultMap<string, Map<string, InputAck>>(
                () => new Map());
            if (inputQueues.size > 0) {
                for (const [uuid, record] of [...inputQueues]) {
                    const entry = entityMap.get(uuid);
                    if (!isAdmin || !entry || entry.entity !== record.entity) {
                        endServerInputMode(uuid);
                        continue;
                    }
                    if (!record.queue.processedAny
                        || localTime - record.lastAckAt < INPUT_ACK_INTERVAL_MS - 0.001) {
                        continue;
                    }
                    const movement = entry.entity.components.get(MovementStateComponent);
                    if (!movement) continue;
                    const owner = ownerOf(entry.entity);
                    if (!owner) continue;
                    record.lastAckAt = localTime;
                    inputAcksByOwner.get(owner).set(uuid, {
                        seq: record.queue.lastProcessedSeq,
                        state: copyMovementState(movement),
                    });
                }
            }

            const outboundChat = relayedChat.length > 0 || (comms.outboundChat?.length ?? 0) > 0
                ? [...(comms.outboundChat ?? []), ...relayedChat]
                : [];
            if (comms.outboundChat && comms.outboundChat.length > 0) {
                comms.outboundChat = [];
            }

            const changes: Message = {};

            let send = false;
            if (outboundChat.length > 0) {
                changes.chat = outboundChat;
                send = true;
            }
            if (delta.size > 0) {
                changes.delta = delta;
                send = true;
            }
            if (state.size > 0) {
                changes.state = state;
                send = true;
            }
            if (movementTimestamps.size > 0) {
                changes.movementTimestamps = movementTimestamps;
            }
            if (movementSequences.size > 0) {
                changes.movementSequences = movementSequences;
            }
            if (remove.length > 0) {
                changes.remove = remove;
                send = true;
            }
            if (inputs.size > 0) {
                changes.inputs = inputs;
                session.lastInputSendAt = localTime;
                send = true;
            }


            if (isAdmin) {
                sendInterestManagedChangesForPeers({
                    session,
                    serializer,
                    commsUuid: comms.uuid,
                    isAdmin,
                    localTime,
                    entityMap,
                    state,
                    delta,
                    remove,
                    outboundChat,
                    inputAcksByOwner,
                    encodeReplicatedEntity,
                    sendMessage,
                });
            } else if (send) {
                // Clients talk only to the authority. A room broadcast made
                // every other client apply this peer's changes directly and
                // then again from the server relay, bypassing interest
                // management and server-side filtering.
                const peers = communicator.peers.current.value;
                const admins = new Set([...comms.admins]
                    .filter(admin => admin !== comms.uuid
                        && peers.has(admin)));
                // Serverless peer-to-peer rooms (tests, demos) still broadcast.
                sendMessage(changes, admins.size > 0 ? admins : undefined);
            }
        }
    });
}
