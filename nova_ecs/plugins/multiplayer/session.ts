import { GetEntity, UUID } from '../../arg_types';
import { Entity } from '../../entity';
import { Query } from '../../query';
import { DefaultMap } from '../../utils';
import { EntityDelta } from '../delta_plugin';
import { EncodedEntity, Serializer } from '../serializer_plugin';
import {
    clearGuidanceTargetTrack,
    GuidanceTargetTrackComponent,
    MovementDriver,
    MovementDriverComponent,
    MovementState,
    MovementStateComponent,
    queueGuidanceTargetSnapshot,
    shiftGuidanceTargetTrackTime,
} from '../movement_plugin';
import {
    MOVEMENT_SNAPSHOT_INTERVAL_MS,
    NetworkTiming,
} from '../network_timing';
import {
    ClientPrediction,
    ServerCommandQueue,
} from '../input_prediction';
import {
    ChatMessageEntry,
    Communicator,
    MultiplayerData,
    MultiplayerOptions,
} from './types';
import { filterEncodedEntity } from './policy';

export interface InboundMovementCursor {
    source: string;
    peerIsAdmin: boolean;
    sequence?: number;
    sourceTime?: number;
}

export interface ClientPredictionRecord {
    entity: Entity;
    prediction: ClientPrediction;
    driver: MovementDriver;
}

export interface ServerInputQueueRecord {
    entity: Entity;
    queue: ServerCommandQueue;
    driver: MovementDriver;
    lastAckAt: number;
}

export interface MultiplayerSession {
    readonly communicator: Communicator;
    readonly warn: (message: string) => void;
    readonly options: MultiplayerOptions;
    readonly MultiplayerQuery: Query<readonly [typeof UUID, typeof GetEntity, typeof MultiplayerData]>;
    readonly lastMovementSnapshotAt: Map<string, number>;
    readonly lastMovementWireState: Map<string, MovementState>;
    readonly nextMovementSequenceByEntity: Map<string, number>;
    readonly latestInboundMovement: Map<string, InboundMovementCursor>;
    readonly networkTiming: NetworkTiming;
    readonly lastOwnerMovementTime: Map<string, { source: string; at: number }>;
    readonly lastClockReplyAt: Map<string, number>;
    readonly chatTimestampsByPeer: Map<string, number[]>;
    readonly interestedEntitiesByPeer: Map<string, Set<string>>;
    readonly deferredOwnerClientIntent: Map<string, Map<string, unknown>>;
    readonly movementSnapshotIntervalMs: number;
    readonly commandSeqs: Map<string, number>;
    lastInputSendAt: number;
    readonly predictions: Map<string, ClientPredictionRecord>;
    readonly predictionFallbackUntil: Map<string, number>;
    readonly inputQueues: Map<string, ServerInputQueueRecord>;
    readonly lastStateHashAt: Map<string, number>;
    readonly hashMismatchSince: Map<string, number>;
    readonly relayedDeltas: Map<string, EntityDelta>;
    readonly relayedStates: Map<string, EncodedEntity>;
    readonly movementTimestamps: Map<string, number>;
    readonly movementSequences: Map<string, number>;
    readonly relayedChat: ChatMessageEntry[];
    readonly added: Map<string, string>;
    readonly removed: Set<string>;
    readonly localIntentComponentChanges: Map<string, Set<string>>;
    readonly fullStateRequests: DefaultMap<string, Set<string>>;
    lastInitialStateRequestAt: number;
    stopPrediction(uuid: string): void;
    startPrediction(uuid: string, entity: Entity): void;
    endServerInputMode(uuid: string): void;
    startServerInputMode(uuid: string, entity: Entity, firstSeq: number): ServerInputQueueRecord;
    nextMovementSequence(uuid: string): number;
    clearMovementLifecycle(uuid: string): void;
    encodeEntityForPeers(
        serializer: Serializer,
        entity: Entity,
        uuid: string,
        owner: string,
        localUuid: string,
        isAdmin: boolean,
    ): EncodedEntity;
    movementTimestamp(uuid: string, now: number): number;
    markMovement(uuid: string, atTime: number): void;
}

export function createMultiplayerSession(
    communicator: Communicator,
    warn: (message: string) => void,
    options: MultiplayerOptions,
): MultiplayerSession {
    const MultiplayerQuery = new Query([UUID, GetEntity, MultiplayerData] as const);
    const lastMovementSnapshotAt = new Map<string, number>();
    const lastMovementWireState = new Map<string, MovementState>();
    const nextMovementSequenceByEntity = new Map<string, number>();
    const latestInboundMovement = new Map<string, InboundMovementCursor>();
    const networkTiming = new NetworkTiming();
    const lastOwnerMovementTime = new Map<string, { source: string; at: number }>();
    const lastClockReplyAt = new Map<string, number>();
    const chatTimestampsByPeer = new Map<string, number[]>();
    const interestedEntitiesByPeer = new Map<string, Set<string>>();
    const deferredOwnerClientIntent = new Map<string, Map<string, unknown>>();
    const movementSnapshotIntervalMs = MOVEMENT_SNAPSHOT_INTERVAL_MS;
    const commandSeqs = new Map<string, number>();
    const predictions = new Map<string, ClientPredictionRecord>();
    const predictionFallbackUntil = new Map<string, number>();
    const inputQueues = new Map<string, ServerInputQueueRecord>();
    const lastStateHashAt = new Map<string, number>();
    const hashMismatchSince = new Map<string, number>();
    const relayedDeltas = new Map<string, EntityDelta>();
    const relayedStates = new Map<string, EncodedEntity>();
    const movementTimestamps = new Map<string, number>();
    const movementSequences = new Map<string, number>();
    const relayedChat: ChatMessageEntry[] = [];
    const added = new Map<string, string>();
    const removed = new Set<string>();
    const localIntentComponentChanges = new Map<string, Set<string>>();
    const fullStateRequests = new DefaultMap<string, Set<string>>(() => new Set());

    function stopPrediction(uuid: string): void {
        const record = predictions.get(uuid);
        if (!record) return;
        predictions.delete(uuid);
        if (record.entity.components.get(MovementDriverComponent) === record.driver) {
            record.entity.components.delete(MovementDriverComponent);
        }
    }

    function startPrediction(uuid: string, entity: Entity): void {
        const prediction = new ClientPrediction(() => {
            const seq = (commandSeqs.get(uuid) ?? 0) + 1;
            commandSeqs.set(uuid, seq);
            return seq;
        });
        const driver: MovementDriver = {
            integrate: (state, physics, time, entities) =>
                prediction.predict(state, physics, time.delta_ms, entities),
        };
        entity.components.set(MovementDriverComponent, driver);
        predictions.set(uuid, { entity, prediction, driver });
    }

    function endServerInputMode(uuid: string): void {
        const record = inputQueues.get(uuid);
        if (!record) return;
        inputQueues.delete(uuid);
        if (record.entity.components.get(MovementDriverComponent) === record.driver) {
            record.entity.components.delete(MovementDriverComponent);
        }
        // Rewind history is in server time; owner poses use the owner clock.
        const track = record.entity.components.get(GuidanceTargetTrackComponent);
        if (track) clearGuidanceTargetTrack(track);
    }

    function startServerInputMode(uuid: string, entity: Entity, firstSeq: number) {
        const queue = new ServerCommandQueue(firstSeq);
        const driver: MovementDriver = {
            integrate(state, physics, time, entities) {
                queue.step(state, physics, time.delta_ms, entities);
                // The server now authors this pose, so it also feeds the
                // lag-compensation history (in server time).
                let track = entity.components.get(GuidanceTargetTrackComponent);
                if (!track) {
                    track = { snapshots: [] };
                    entity.components.set(GuidanceTargetTrackComponent, track);
                }
                queueGuidanceTargetSnapshot(track, state, queue.stateTime(time.time));
            },
        };
        const track = entity.components.get(GuidanceTargetTrackComponent);
        if (track?.clock) {
            shiftGuidanceTargetTrackTime(track, track.clock.offset);
            track.clock = undefined;
        }
        entity.components.set(MovementDriverComponent, driver);
        lastOwnerMovementTime.delete(uuid);
        const record = { entity, queue, driver, lastAckAt: -Infinity };
        inputQueues.set(uuid, record);
        return record;
    }

    function nextMovementSequence(uuid: string): number {
        const sequence = (nextMovementSequenceByEntity.get(uuid) ?? 0) + 1;
        nextMovementSequenceByEntity.set(uuid, sequence);
        return sequence;
    }

    function clearMovementLifecycle(uuid: string): void {
        lastMovementSnapshotAt.delete(uuid);
        lastMovementWireState.delete(uuid);
        nextMovementSequenceByEntity.delete(uuid);
        latestInboundMovement.delete(uuid);
        lastOwnerMovementTime.delete(uuid);
        endServerInputMode(uuid);
        stopPrediction(uuid);
        predictionFallbackUntil.delete(uuid);
    }

    function encodeEntityForPeers(
        serializer: Serializer,
        entity: Entity,
        uuid: string,
        owner: string,
        localUuid: string,
        isAdmin: boolean,
    ): EncodedEntity {
        const encoded = filterEncodedEntity(
            serializer.encode(entity), localUuid, isAdmin, owner);
        // The server may have integrated or knocked this ship locally for
        // hit detection. Observers must see the owner's last accepted pose,
        // not that competing copy.
        if (!isAdmin || owner === localUuid || inputQueues.has(uuid)) {
            return encoded;
        }
        const ownerMovement = lastMovementWireState.get(uuid);
        if (!ownerMovement) {
            return encoded;
        }
        return {
            ...encoded,
            components: encoded.components.map(([name, value]) => (
                name === MovementStateComponent.name
                    ? [name, MovementState.encode(ownerMovement)]
                    : [name, value]
            ) as [string, unknown]),
        };
    }

    function movementTimestamp(uuid: string, now: number): number {
        const input = inputQueues.get(uuid);
        if (input) {
            return input.queue.stateTime(now);
        }
        const ownerTime = lastOwnerMovementTime.get(uuid);
        return ownerTime ? Math.min(now, ownerTime.at + networkTiming.clock(ownerTime.source).offset) : now;
    }

    function markMovement(uuid: string, atTime: number) {
        movementTimestamps.set(uuid, atTime);
        if (!movementSequences.has(uuid)) {
            movementSequences.set(uuid, nextMovementSequence(uuid));
        }
    }

    return {
        communicator,
        warn,
        options,
        MultiplayerQuery,
        lastMovementSnapshotAt,
        lastMovementWireState,
        nextMovementSequenceByEntity,
        latestInboundMovement,
        networkTiming,
        lastOwnerMovementTime,
        lastClockReplyAt,
        chatTimestampsByPeer,
        interestedEntitiesByPeer,
        deferredOwnerClientIntent,
        movementSnapshotIntervalMs,
        commandSeqs,
        lastInputSendAt: -Infinity,
        predictions,
        predictionFallbackUntil,
        inputQueues,
        lastStateHashAt,
        hashMismatchSince,
        relayedDeltas,
        relayedStates,
        movementTimestamps,
        movementSequences,
        relayedChat,
        added,
        removed,
        localIntentComponentChanges,
        fullStateRequests,
        lastInitialStateRequestAt: -Infinity,
        stopPrediction,
        startPrediction,
        endServerInputMode,
        startServerInputMode,
        nextMovementSequence,
        clearMovementLifecycle,
        encodeEntityForPeers,
        movementTimestamp,
        markMovement,
    };
}
