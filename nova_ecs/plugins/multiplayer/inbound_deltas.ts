import { Serializer } from '../serializer_plugin';
import {
    MovementPhysicsComponent,
    MovementStateComponent,
    queueRemoteMovementSnapshot,
    RemoteMovementPresentationComponent,
} from '../movement_plugin';
import { inputPredictionSuspended } from '../input_prediction';
import {
    captureEntityClientIntents,
    filterEntityDelta,
    mergeContext,
    ownerMovementHeld,
    policyFor,
    replicatedStateHash,
    restoreEntityClientIntents,
} from './policy';
import {
    canApplyMovementInbound,
    containsMovementState,
    mergeEntityDeltas,
    owningClientDelta,
    separateMovementSnapshot,
} from './delta_filters';
import { decodeMovementStateInto, inboundMovementScratch } from './fast_codec';
import {
    Message,
    MessageWithSource,
    MultiplayerData,
    PREDICTION_FALLBACK_MS,
    ReplicatedEntry,
    STATE_HASH_GRACE_MS,
} from './types';
import { MultiplayerSession } from './session';
import { InboundMessageContext } from './inbound_states';

export function applyInboundEntityDeltas(ctx: InboundMessageContext, message: Message): void {
    const {
        session,
        world,
        source,
        peerIsAdmin,
        isAdmin,
        localTime,
        comms,
        entities,
        entityMap,
        deltaMaker,
        serializer,
        movementMetadata,
        acceptMovement,
        recordRemoteGuidance,
        rememberOwnerMovement,
    } = ctx;
    const {
        warn,
        networkTiming,
        fullStateRequests,
        relayedDeltas,
        inputQueues,
        predictions,
        endServerInputMode,
        startServerInputMode,
        movementTimestamp,
        markMovement,
    } = session;

                // Apply deltas
                const sourceClock = peerIsAdmin ? networkTiming.clock(source) : undefined;
                for (const [uuid, entityDelta] of message.delta ?? []) {
                    const entry = entityMap.get(uuid);
                    if (!entry) {
                        fullStateRequests.get(source).add(uuid);
                        continue;
                    }
                    const { entity, data } = entry;
                    const owner = data.owner;

                    if (source !== owner && !peerIsAdmin) {
                        warn(`'${source}' tried to modify entity '${uuid}'`);
                        continue;
                    }
                    // Zero-allocation hot path for remote ship movement snapshots from server
                    // (99% of inbound client delta entries at 60Hz).
                    if (peerIsAdmin
                        && owner !== comms.uuid
                        && !entityDelta.removeComponents
                        && !entityDelta.componentDeltas
                        && entityDelta.componentStates?.size === 1) {
                        const encodedMove = entityDelta.componentStates.get(MovementStateComponent.name);
                        if (encodedMove !== undefined && decodeMovementStateInto(inboundMovementScratch, encodedMove)) {
                            const sourceTimeVal = message.movementTimestamps?.get(uuid) ?? message.sentAt;
                            const sourceTime = sourceTimeVal !== undefined && Number.isFinite(sourceTimeVal)
                                ? sourceTimeVal : undefined;
                            const seqVal = message.movementSequences?.get(uuid);
                            const seq = seqVal !== undefined && Number.isInteger(seqVal) && seqVal >= 0
                                ? seqVal : undefined;
                            if (sourceTime !== undefined && sourceClock && !sourceClock.initialized) {
                                sourceClock.observeArrival(sourceTime, localTime);
                            }
                            if (acceptMovement(uuid, source, true, seq, sourceTime)) {
                                const clk = sourceClock ?? networkTiming.clock(source);
                                const snapTime = sourceTime ?? localTime - clk.offset;
                                let presentation = entity.components.get(RemoteMovementPresentationComponent);
                                if (!presentation) {
                                    presentation = { snapshots: [] };
                                    entity.components.set(RemoteMovementPresentationComponent, presentation);
                                }
                                recordRemoteGuidance(entity, inboundMovementScratch, source, sourceTime, seq);
                                presentation.clock = clk;
                                queueRemoteMovementSnapshot(presentation, inboundMovementScratch, snapTime, seq);
                            }
                            continue;
                        }
                    }
                    try {
                        let delta = filterEntityDelta(
                            entityDelta,
                            entity,
                            source,
                            peerIsAdmin,
                            comms.uuid,
                            isAdmin,
                            owner,
                        );
                        const remoteMovement = peerIsAdmin
                            && owner !== comms.uuid
                            && delta !== undefined
                            && containsMovementState(delta);
                        const movementHeld = isAdmin
                            && source === owner
                            && delta !== undefined
                            && containsMovementState(delta)
                            && ownerMovementHeld(entity, localTime, delta);
                        const movementCanApply = delta !== undefined
                            && containsMovementState(delta)
                            && !movementHeld
                            && canApplyMovementInbound(
                                source,
                                peerIsAdmin,
                                isAdmin,
                                comms.uuid!,
                                owner,
                            );
                        let movementAccepted = true;
                        let movement: ReturnType<typeof movementMetadata>
                            | undefined;
                        if (delta && containsMovementState(delta)) {
                            const separated = separateMovementSnapshot(delta, entity);
                            movement = movementMetadata(source, uuid, message);
                            movementAccepted = movementCanApply
                                && separated.movement !== undefined
                                && acceptMovement(
                                    uuid,
                                    source,
                                    peerIsAdmin,
                                    movement.sequence,
                                    movement.sourceTime,
                                );
                            if (remoteMovement) {
                                delta = separated.delta;
                            } else if (!movementAccepted) {
                                delta = separated.delta;
                            }
                            if (remoteMovement && separated.movement
                                && movementAccepted && movement) {
                                let presentation = entity.components
                                    .get(RemoteMovementPresentationComponent);
                                if (!presentation) {
                                    presentation = { snapshots: [] };
                                    entity.components.set(
                                        RemoteMovementPresentationComponent,
                                        presentation,
                                    );
                                }
                                recordRemoteGuidance(entity, separated.movement, source, movement.sourceTime, movement.sequence);
                                presentation.clock = networkTiming.clock(source);
                                queueRemoteMovementSnapshot(
                                    presentation,
                                    separated.movement,
                                    movement.sourceTime ?? localTime - networkTiming.clock(source).offset,
                                    movement.sequence,
                                );
                            }
                            if (separated.movement && movementAccepted) {
                                rememberOwnerMovement(
                                    uuid, separated.movement, source, owner, movement?.sourceTime);
                            }
                        }
                        if (delta) {
                            const localClientIntents = peerIsAdmin
                                && owner === comms.uuid
                                ? captureEntityClientIntents(entity)
                                : undefined;
                            const context = mergeContext(
                                source,
                                peerIsAdmin,
                                comms.uuid,
                                isAdmin,
                                owner,
                                entity,
                                world,
                            );
                            const missingComponents = deltaMaker.applyRemoteDelta(
                                entity,
                                delta,
                                (component, local, remote) => {
                                    const policy = policyFor(component.name);
                                    if (policy.merge) {
                                        const merged = policy.merge(local, remote, context);
                                        if (
                                            policy.preserveOwnerLocalDelta
                                            && !isAdmin
                                            && peerIsAdmin
                                            && owner === comms.uuid
                                            && !delta.componentStates?.has(component.name)
                                            && Object.is(merged, remote)
                                        ) {
                                            return undefined;
                                        }
                                        return merged;
                                    }
                                    return undefined;
                                },
                                component => Boolean(policyFor(component.name).merge),
                                (component, remote) => {
                                    const policy = policyFor(component.name);
                                    return policy.sanitizeInbound
                                        ? policy.sanitizeInbound(remote, context)
                                        : undefined;
                                },
                            );
                            if (missingComponents.size > 0) {
                                fullStateRequests.get(source).add(uuid);
                            }
                            // DeltaMaker only preserves changes that are
                            // still pending. A held trigger can already have
                            // been sent, so preserve the current intent
                            // explicitly across every server delta.
                            restoreEntityClientIntents(entity, localClientIntents);
                            entityMap.set(uuid, {
                                entity,
                                data: entity.components.get(MultiplayerData)!,
                            });
                            if (isAdmin && source === owner) {
                                const relay = owningClientDelta(
                                    delta, entity, serializer);
                                if (relay) {
                                    relayedDeltas.set(
                                        uuid,
                                        relayedDeltas.has(uuid)
                                            ? mergeEntityDeltas(
                                                relayedDeltas.get(uuid)!,
                                                relay,
                                            )
                                            : relay,
                                    );
                                    if (containsMovementState(relay)) {
                                        // Preserve capture age across the relay, expressed
                                        // in server time, rather than making an old pose new.
                                        markMovement(uuid, movementTimestamp(uuid, localTime));
                                    }
                                }
                            }
                        }
                    } catch (e) {
                        console.warn(`Failed to apply delta to ${uuid}`);
                        console.warn(e);
                    }
                }

                if (isAdmin && !peerIsAdmin && message.inputs) {
                    for (const [uuid, commands] of message.inputs) {
                        const entry = entityMap.get(uuid);
                        if (!entry || entry.data.owner !== source
                            || commands.length === 0
                            || !entry.entity.components.has(MovementStateComponent)
                            || !entry.entity.components.has(MovementPhysicsComponent)
                            || ownerMovementHeld(entry.entity, localTime)) {
                            continue;
                        }
                        let record = inputQueues.get(uuid);
                        if (!record || record.entity !== entry.entity) {
                            endServerInputMode(uuid);
                            record = startServerInputMode(
                                uuid, entry.entity, commands[0].seq);
                        }
                        record.queue.push(commands);
                    }
                }

        if (!isAdmin && peerIsAdmin && message.inputAcks) {
            for (const [uuid, ack] of message.inputAcks) {
                const record = predictions.get(uuid);
                const entity = entityMap.get(uuid)?.entity;
                if (!record || record.entity !== entity) continue;
                const movement = entity.components.get(MovementStateComponent);
                const physics = entity.components.get(MovementPhysicsComponent);
                if (movement && physics) {
                    record.prediction.reconcile(ack, movement, physics, entities);
                }
            }
        }
}

export function reconcilePredictionAndStateHashes(
    session: MultiplayerSession,
    serializer: Serializer,
    commsUuid: string,
    admins: ReadonlySet<string>,
    entityMap: Map<string, ReplicatedEntry>,
    incomingMessages: readonly MessageWithSource<Message>[],
    localTime: number,
): void {
    const {
        communicator,
        warn,
        options,
        lastMovementWireState,
        predictions,
        predictionFallbackUntil,
        hashMismatchSince,
        fullStateRequests,
        stopPrediction,
        startPrediction,
    } = session;

    // Choose, per owned ship, between input prediction and the
    // owner-authored pose path. This runs before MovementSystem.
    const peers = communicator.peers.current.value;
    let serverPresent = false;
    for (const admin of admins) {
        if (admin !== commsUuid && peers.has(admin)) {
            serverPresent = true;
            break;
        }
    }
    for (const [uuid, { entity, data }] of entityMap) {
        const want = options.inputPrediction === true
            && serverPresent
            && data.owner === commsUuid
            && entity.components.has(MovementStateComponent)
            && entity.components.has(MovementPhysicsComponent)
            && !entity.components.has(RemoteMovementPresentationComponent)
            && !inputPredictionSuspended(entity)
            && localTime >= (predictionFallbackUntil.get(uuid) ?? -Infinity);
        const record = predictions.get(uuid);
        if (record && (record.entity !== entity || !want)) {
            stopPrediction(uuid);
            // Make the pose path publish a full snapshot now.
            lastMovementWireState.delete(uuid);
        } else if (record?.prediction.starved) {
            warn(`No input acknowledgements for ${uuid}; `
                + 'using owner-authored movement for a while');
            stopPrediction(uuid);
            lastMovementWireState.delete(uuid);
            predictionFallbackUntil.set(uuid, localTime + PREDICTION_FALLBACK_MS);
            continue;
        }
        if (want && !predictions.has(uuid)) {
            startPrediction(uuid, entity);
        }
    }
    for (const uuid of predictions.keys()) {
        if (!entityMap.has(uuid)) stopPrediction(uuid);
    }

    // Compare server state hashes with what this client now holds.
    // Every delta sent before a hash was in the same or an earlier
    // packet on this ordered channel, so a persisting mismatch means
    // a delta was lost or misapplied.
    for (const { source, message } of incomingMessages) {
        if (!admins.has(source) || !message.stateHashes) {
            continue;
        }
        for (const [uuid, hash] of message.stateHashes) {
            const entry = entityMap.get(uuid);
            if (!entry) {
                continue;
            }
            const owner = entry.entity.components
                .get(MultiplayerData)?.owner ?? '';
            if (owner === commsUuid) {
                continue;
            }
            const local = replicatedStateHash(
                serializer, entry.entity, owner, commsUuid);
            if (local === hash) {
                hashMismatchSince.delete(uuid);
                continue;
            }
            const since = hashMismatchSince.get(uuid) ?? localTime;
            hashMismatchSince.set(uuid, since);
            if (localTime - since >= STATE_HASH_GRACE_MS) {
                fullStateRequests.get(source).add(uuid);
                hashMismatchSince.delete(uuid);
            }
        }
    }
    for (const uuid of hashMismatchSince.keys()) {
        if (!entityMap.has(uuid)) hashMismatchSince.delete(uuid);
    }
}
