import { Entity } from '../../entity';
import { EntityDelta } from '../delta_plugin';
import { EncodedEntity, Serializer } from '../serializer_plugin';
import { InputAck } from '../input_prediction';
import { MovementStateComponent } from '../movement_plugin';
import { DefaultMap } from '../../utils';
import { containsMovementState, withoutMovement } from './delta_filters';
import { computeInterest, coordsWithinRadius } from './interest';
import {
    projectEncodedEntityForPeer,
    projectEntityDeltaForPeer,
    replicatedStateHash,
} from './policy';
import {
    ChatMessageEntry,
    Message,
    NEARBY_SNAPSHOT_RADIUS,
    ownerOf,
    ReplicatedEntry,
    STATE_HASH_INTERVAL_MS,
} from './types';
import { MultiplayerSession } from './session';

export interface OutboundInterestContext {
    readonly session: MultiplayerSession;
    readonly serializer: Serializer;
    readonly commsUuid: string;
    readonly isAdmin: boolean;
    readonly localTime: number;
    readonly entityMap: Map<string, ReplicatedEntry>;
    readonly state: Map<string, EncodedEntity>;
    readonly delta: Map<string, EntityDelta>;
    readonly remove: string[];
    readonly ownedUuids: string[];
    readonly outboundChat: ChatMessageEntry[];
    readonly inputAcksByOwner: DefaultMap<string, Map<string, InputAck>>;
    readonly encodeReplicatedEntity: (entity: Entity, uuid: string, owner: string) => EncodedEntity;
    readonly sendMessage: (message: Message, destination?: string | Set<string>) => void;
}

export function sendInterestManagedChangesForPeers(ctx: OutboundInterestContext): void {
    const {
        session,
        serializer,
        commsUuid,
        isAdmin,
        localTime,
        entityMap,
        state,
        delta,
        remove,
        ownedUuids,
        outboundChat,
        inputAcksByOwner,
        encodeReplicatedEntity,
        sendMessage,
    } = ctx;
    const {
        communicator,
        interestedEntitiesByPeer,
        inputQueues,
        lastStateHashAt,
        movementTimestamps,
        movementSequences,
        movementTimestamp,
        nextMovementSequence,
    } = session;
    const comms = { uuid: commsUuid };

            const remotePeers: string[] = [];
            if (isAdmin) {
                for (const p of communicator.peers.current.value) {
                    if (p !== comms.uuid) remotePeers.push(p);
                }
            }
            const interestByPeer = isAdmin && remotePeers.length > 0
                ? computeInterest(entityMap, remotePeers, interestedEntitiesByPeer)
                : new Map<string, Set<string>>();
            // Serialize each entering entity and observer state hash once per tick, not once per peer.
            const enteringStates = new Map<string, EncodedEntity>();
            const observerHashCache = new Map<string, number | undefined>();

            // Map each peer to its owned entity once per step for peer projections.
            const entityByOwner = new Map<string, Entity>();
            if (isAdmin) {
                for (const { entity, data } of entityMap.values()) {
                    if (data.owner !== comms.uuid && !entityByOwner.has(data.owner)) {
                        entityByOwner.set(data.owner, entity);
                    }
                }
            }

            function sendInterestManagedChanges(peer: string): void {
                const interested = interestByPeer.get(peer)!;
                const previous = interestedEntitiesByPeer.get(peer);
                const recipientEntity = entityByOwner.get(peer);
                let entering: Set<string> | undefined;
                for (const uuid of interested) {
                    if (!previous || !previous.has(uuid)) {
                        (entering ??= new Set()).add(uuid);
                    }
                }
                let peerRemove: string[] | undefined;
                if (previous) {
                    for (const uuid of previous) {
                        if (!interested.has(uuid)) {
                            (peerRemove ??= []).push(uuid);
                        }
                    }
                    for (let i = 0; i < remove.length; i++) {
                        const uuid = remove[i];
                        if (previous.has(uuid) && (!peerRemove || !peerRemove.includes(uuid))) {
                            (peerRemove ??= []).push(uuid);
                        }
                    }
                }

                let peerState: Map<string, EncodedEntity> | undefined;
                if (state.size > 0) {
                    for (const [uuid, enc] of state) {
                        if (!interested.has(uuid)) continue;
                        const entry = entityMap.get(uuid);
                        const owner = entry ? (ownerOf(entry.entity) ?? '') : '';
                        (peerState ??= new Map()).set(
                            uuid,
                            projectEncodedEntityForPeer(enc, owner, peer, entry?.entity, recipientEntity),
                        );
                    }
                }
                if (entering) {
                    for (const uuid of entering) {
                        if (peerState?.has(uuid)) {
                            continue;
                        }
                        const entry = entityMap.get(uuid);
                        if (!entry) {
                            continue;
                        }
                        const owner = ownerOf(entry.entity) ?? '';
                        let encoded = enteringStates.get(uuid);
                        if (!encoded) {
                            encoded = encodeReplicatedEntity(entry.entity, uuid, owner);
                            enteringStates.set(uuid, encoded);
                        }
                        (peerState ??= new Map()).set(
                            uuid,
                            projectEncodedEntityForPeer(encoded, owner, peer, entry.entity, recipientEntity),
                        );
                    }
                }

                let peerDelta: Map<string, EntityDelta> | undefined;
                if (delta.size > 0) {
                    for (const [uuid, entityDelta] of delta) {
                        if (!interested.has(uuid) || (entering !== undefined && entering.has(uuid))) {
                            continue;
                        }
                        const entry = entityMap.get(uuid);
                        const owner = entry ? (ownerOf(entry.entity) ?? '') : '';
                        // The owner reconciles to its input acks instead.
                        if (inputQueues.has(uuid) && owner === peer) {
                            const stripped = withoutMovement(entityDelta);
                            if (stripped) {
                                (peerDelta ??= new Map()).set(uuid, stripped);
                            }
                        } else if (
                            !entityDelta.removeComponents
                            && !entityDelta.componentDeltas
                            && entityDelta.componentStates?.size === 1
                            && entityDelta.componentStates.has(MovementStateComponent.name)
                        ) {
                            // MovementState has no peer projection; skip per-peer projection walk.
                            (peerDelta ??= new Map()).set(uuid, entityDelta);
                        } else {
                            const projected = projectEntityDeltaForPeer(
                                entityDelta, owner, peer, entry?.entity, recipientEntity);
                            if (projected) {
                                (peerDelta ??= new Map()).set(uuid, projected);
                            }
                        }
                    }
                }

                let peerMovementTimestamps: Map<string, number> | undefined;
                let peerMovementSequences: Map<string, number> | undefined;
                if (peerDelta) {
                    for (const [uuid, entityDelta] of peerDelta) {
                        if (containsMovementState(entityDelta)) {
                            (peerMovementTimestamps ??= new Map()).set(
                                uuid, movementTimestamps.get(uuid) ?? localTime);
                            (peerMovementSequences ??= new Map()).set(
                                uuid, movementSequences.get(uuid) ?? nextMovementSequence(uuid));
                        }
                    }
                }
                if (peerState) {
                    for (const [uuid, encodedEntity] of peerState) {
                        if (peerMovementTimestamps?.has(uuid)) continue;
                        const comps = encodedEntity.components;
                        for (let i = 0; i < comps.length; i++) {
                            if (comps[i][0] === MovementStateComponent.name) {
                                (peerMovementTimestamps ??= new Map()).set(
                                    uuid, movementTimestamps.get(uuid) ?? localTime);
                                (peerMovementSequences ??= new Map()).set(
                                    uuid, movementSequences.get(uuid) ?? nextMovementSequence(uuid));
                                break;
                            }
                        }
                    }
                }

                const peerChanges: Message = {};
                let peerSend = false;
                if (peerDelta && peerDelta.size > 0) {
                    peerChanges.delta = peerDelta;
                    peerSend = true;
                }
                if (peerState && peerState.size > 0) {
                    peerChanges.state = peerState;
                    peerSend = true;
                }
                if (peerMovementTimestamps && peerMovementTimestamps.size > 0) {
                    peerChanges.movementTimestamps = peerMovementTimestamps;
                    peerChanges.movementSequences = peerMovementSequences;
                }
                if (peerRemove && peerRemove.length > 0) {
                    peerChanges.remove = peerRemove;
                    peerSend = true;
                }
                if (ownedUuids.length > 0) {
                    peerChanges.ownedUuids = ownedUuids;
                    peerSend = true;
                }
                if (inputAcksByOwner.has(peer)) {
                    peerChanges.inputAcks = inputAcksByOwner.get(peer);
                    peerSend = true;
                }
                if (outboundChat.length > 0) {
                    const peerChat = outboundChat.filter(c => c.to === 'all' || c.to === peer || c.from === peer);
                    if (peerChat.length > 0) {
                        peerChanges.chat = peerChat;
                        peerSend = true;
                    }
                }
                if (localTime - (lastStateHashAt.get(peer) ?? -Infinity)
                    >= STATE_HASH_INTERVAL_MS) {
                    lastStateHashAt.set(peer, localTime);
                    const hashes = new Map<string, number>();
                    for (const uuid of interested) {
                        if (entering !== undefined && entering.has(uuid)) continue;
                        const entry = entityMap.get(uuid);
                        if (!entry) continue;
                        const owner = ownerOf(entry.entity) ?? '';
                        if (owner === peer) continue;
                        let hash: number | undefined;
                        if (observerHashCache.has(uuid)) {
                            hash = observerHashCache.get(uuid);
                        } else {
                            hash = replicatedStateHash(
                                serializer, entry.entity, owner, peer);
                            observerHashCache.set(uuid, hash);
                        }
                        if (hash !== undefined) hashes.set(uuid, hash);
                    }
                    if (hashes.size > 0) {
                        peerChanges.stateHashes = hashes;
                        peerSend = true;
                    }
                }
                interestedEntitiesByPeer.set(peer, interested);
                if (peerSend) {
                    sendMessage(peerChanges, peer);
                }
            }

            if (isAdmin) {
                for (let i = 0; i < remotePeers.length; i++) {
                    sendInterestManagedChanges(remotePeers[i]);
                }
    }
}
