import { Emit, Entities, GetWorld } from '../../arg_types';
import { Entity } from '../../entity';
import { Optional } from '../../optional';
import { System } from '../../system';
import { setDifference } from '../../utils';
import { DeltaResource } from '../delta_plugin';
import { EncodedEntity, SerializerResource } from '../serializer_plugin';
import {
    GuidanceTargetTrackComponent,
    MovementState,
    MovementStateComponent,
    quantizeMovementState,
    queueGuidanceTargetSnapshot,
} from '../movement_plugin';
import { TimeResource, wallClockNow } from '../time_plugin';
import { encodeMessageFast } from './fast_codec';
import { computeInterest } from './interest';
import {
    findEntityComponentByName,
    projectEncodedEntityForPeer,
    replicationPolicies,
    restoreEntityClientIntents,
} from './policy';
import {
    ChatMessageEntry,
    ChatMessageEvent,
    Comms,
    InboundMultiplayerPhase,
    Message,
    MultiplayerData,
    ServerClockOffsetResource,
} from './types';
import { MultiplayerSession } from './session';
import { applyInboundEntityStates, InboundMessageContext } from './inbound_states';
import { applyInboundEntityDeltas, reconcilePredictionAndStateHashes } from './inbound_deltas';

const INITIAL_STATE_RETRY_MS = 500;
const MAX_CHAT_ENTRIES_PER_MESSAGE = 10;
const CHAT_RATE_LIMIT_MAX_PER_WINDOW = 5;
const CHAT_RATE_LIMIT_WINDOW_MS = 3_000;
const MAX_CHAT_TEXT_LENGTH = 500;
const MAX_CHAT_FROM_NAME_LENGTH = 64;
const MAX_CHAT_ID_LENGTH = 128;
const MAX_CHAT_TO_LENGTH = 128;
const MAX_CHAT_SYSTEM_LENGTH = 64;
const CLIENT_ALLOWED_CHAT_KINDS = new Set<NonNullable<ChatMessageEntry['kind']>>([
    'chat',
    'sos',
    'coords',
    'wing',
]);

function stripChatControlChars(raw: string, maxLen: number): string {
    let out = '';
    for (let i = 0; i < raw.length; i++) {
        const code = raw.charCodeAt(i);
        out += (code < 0x20 || code === 0x7f) ? ' ' : raw[i];
    }
    return out.trim().slice(0, maxLen);
}

function resolvePeerPilotName(
    entityMap: ReadonlyMap<string, { entity: Entity; data: { owner: string } }>,
    source: string,
): string | undefined {
    for (const { entity, data } of entityMap.values()) {
        if (data.owner !== source) continue;
        const playerStateComp = findEntityComponentByName(entity, 'PlayerStateComponent');
        if (!playerStateComp) continue;
        const value = entity.components.get(playerStateComp) as { pilotName?: unknown } | undefined;
        if (typeof value?.pilotName === 'string') {
            const cleaned = stripChatControlChars(value.pilotName, MAX_CHAT_FROM_NAME_LENGTH);
            if (cleaned) return cleaned;
        }
    }
    return undefined;
}

function sanitizeInboundChatEntry(
    entry: ChatMessageEntry,
    source: string,
    peerIsAdmin: boolean,
    nowMs: number,
    authoritativeFromName?: string,
    stampServerTime = false,
): ChatMessageEntry | undefined {
    const text = stripChatControlChars(entry.text, MAX_CHAT_TEXT_LENGTH);
    if (!text) {
        return undefined;
    }
    const from = peerIsAdmin ? entry.from.slice(0, MAX_CHAT_ID_LENGTH) : source;
    const fromName = (!peerIsAdmin && authoritativeFromName)
        ? authoritativeFromName
        : (stripChatControlChars(entry.fromName, MAX_CHAT_FROM_NAME_LENGTH) || 'Captain');
    const id = entry.id.slice(0, MAX_CHAT_ID_LENGTH);
    const to = entry.to.slice(0, MAX_CHAT_TO_LENGTH);
    const time = stampServerTime
        ? nowMs
        : (Number.isFinite(entry.time) ? entry.time : nowMs);
    const sanitized: ChatMessageEntry = {
        id,
        from,
        fromName,
        to,
        text,
        time,
    };
    if (entry.kind !== undefined) {
        sanitized.kind = peerIsAdmin || CLIENT_ALLOWED_CHAT_KINDS.has(entry.kind)
            ? entry.kind
            : 'chat';
    }
    if (entry.system !== undefined) {
        const sys = stripChatControlChars(entry.system, MAX_CHAT_SYSTEM_LENGTH);
        if (sys) {
            sanitized.system = sys;
        }
    }
    if (entry.coords !== undefined
        && Number.isFinite(entry.coords[0])
        && Number.isFinite(entry.coords[1])) {
        sanitized.coords = [entry.coords[0], entry.coords[1]];
    }
    return sanitized;
}

export function createInboundMultiplayerSystem(session: MultiplayerSession) {
    const {
        communicator,
        warn,
        MultiplayerQuery,
        lastMovementWireState,
        latestInboundMovement,
        networkTiming,
        lastOwnerMovementTime,
        lastClockReplyAt,
        chatTimestampsByPeer,
        interestedEntitiesByPeer,
        deferredOwnerClientIntent,
        relayedDeltas,
        relayedStates,
        movementTimestamps,
        movementSequences,
        relayedChat,
        added,
        removed,
        localIntentComponentChanges,
        fullStateRequests,
        endServerInputMode,
        nextMovementSequence,
        encodeEntityForPeers,
        movementTimestamp,
    } = session;

    let scratchEntityMapA = new Map<string, { entity: Entity; data: { owner: string } }>();
    let scratchEntityMapB = new Map<string, { entity: Entity; data: { owner: string } }>();

    return new System({
        name: 'InboundMultiplayer',
        args: [MultiplayerQuery, Entities, Comms,
               DeltaResource, SerializerResource, Emit,
               TimeResource, Optional(ServerClockOffsetResource), GetWorld] as const,
        during: [InboundMultiplayerPhase],
        step: (query, entities, comms, deltaMaker, serializer, emit, time, serverClockOffset, world) => {
            relayedDeltas.clear();
            relayedStates.clear();
            movementTimestamps.clear();
            movementSequences.clear();
            relayedChat.length = 0;
            added.clear();
            removed.clear();
            localIntentComponentChanges.clear();
            fullStateRequests.clear();
            if (comms.uuid && communicator.uuid && comms.uuid !== communicator.uuid) {
                // Change the owner of all entities owned by our previous uuid
                // to our current uuid.
                for (const [, , multiplayerData] of query) {
                    if (multiplayerData.owner === comms.uuid) {
                        multiplayerData.owner = communicator.uuid;
                    }
                }
            }

            comms.uuid = communicator.uuid;
            if (!comms.uuid) {
                // Can't do anything if we don't have a uuid.
                return;
            }

            const isAdmin = comms.admins.has(comms.uuid);
            const localTime = time.fixedDelta_ms === undefined
                ? Math.max(time.time, wallClockNow())
                : time.time;
            if (time.fixedDelta_ms === undefined) {
                // A lightweight multiplayer-only world (such as the browser
                // room shell) may not install TimePlugin. Keep its sender
                // clock advancing instead of reusing its initial fallback.
                time.time = localTime;
            }

            function observeSourceClock(source: string, sourceTime: number) {
                const clock = networkTiming.clock(source);
                clock.observeArrival(sourceTime, localTime);
                if (serverClockOffset && comms.admins.has(source)) {
                    serverClockOffset.offset = clock.offset;
                }
            }

            function mapSourceTime(
                source: string,
                sourceTime: number | undefined,
            ): number {
                if (sourceTime === undefined || !Number.isFinite(sourceTime)) {
                    return localTime;
                }

                const clock = networkTiming.clock(source);
                if (!clock.initialized) clock.observeArrival(sourceTime, localTime);
                // Ordering is per entity/sequence, not a shared cursor that
                // accidentally restamps older snapshots of unrelated ships.
                return sourceTime + clock.offset;
            }

            function recordRemoteGuidance(entity: Entity, state: MovementState,
                source: string, sourceTime: number | undefined, sequence?: number): void {
                let track = entity.components.get(GuidanceTargetTrackComponent);
                if (!track) {
                    track = { snapshots: [] };
                    entity.components.set(GuidanceTargetTrackComponent, track);
                }
                track.clock = networkTiming.clock(source);
                queueGuidanceTargetSnapshot(track, state,
                    sourceTime ?? localTime - track.clock.offset, sequence);
            }

            function movementMetadata(
                messageSource: string,
                uuid: string,
                message: Message,
            ) {
                const sourceTimeValue = message.movementTimestamps?.get(uuid)
                    ?? message.sentAt;
                const sourceTime = sourceTimeValue !== undefined
                    && Number.isFinite(sourceTimeValue)
                    ? sourceTimeValue
                    : undefined;
                const sequenceValue = message.movementSequences?.get(uuid);
                const sequence = sequenceValue !== undefined
                    && Number.isInteger(sequenceValue)
                    && sequenceValue >= 0
                    ? sequenceValue
                    : undefined;
                return {
                    sourceTime,
                    sequence,
                    presentationTime: mapSourceTime(
                        messageSource, sourceTime),
                };
            }

            function acceptMovement(
                uuid: string,
                source: string,
                peerIsAdmin: boolean,
                sequence: number | undefined,
                sourceTime: number | undefined,
            ): boolean {
                const previous = latestInboundMovement.get(uuid);
                if (!previous) {
                    latestInboundMovement.set(uuid, {
                        source,
                        peerIsAdmin,
                        sequence,
                        sourceTime,
                    });
                    return true;
                }
                if (previous.peerIsAdmin && !peerIsAdmin) {
                    return false;
                }
                if (!(peerIsAdmin && !previous.peerIsAdmin) && previous.source === source) {
                    if (sequence !== undefined && previous.sequence !== undefined) {
                        if (sequence <= previous.sequence) {
                            return false;
                        }
                    } else if (sequence === undefined && previous.sequence !== undefined) {
                        return false;
                    } else if (sourceTime !== undefined && previous.sourceTime !== undefined) {
                        if (sourceTime <= previous.sourceTime) {
                            return false;
                        }
                    }
                }
                previous.source = source;
                previous.peerIsAdmin = peerIsAdmin;
                previous.sequence = sequence;
                previous.sourceTime = sourceTime;
                return true;
            }



            function rememberOwnerMovement(
                uuid: string,
                movementState: MovementState,
                source: string,
                owner: string,
                sourceTime: number | undefined,
            ): void {
                if (isAdmin && source === owner) {
                    // An owner pose means it left input mode (for example a
                    // scripted jump, or a client without prediction).
                    endServerInputMode(uuid);
                    const clock = networkTiming.clock(source);
                    const at = sourceTime ?? localTime - clock.offset;
                    lastOwnerMovementTime.set(uuid, { source, at });
                    const quantized = quantizeMovementState(movementState);
                    lastMovementWireState.set(uuid, quantized);
                    const entity = entities.get(uuid);
                    if (!entity) {
                        return;
                    }
                    let track = entity.components.get(
                        GuidanceTargetTrackComponent);
                    if (!track) {
                        track = { snapshots: [] };
                        entity.components.set(
                            GuidanceTargetTrackComponent, track);
                    }
                    track.clock = clock;
                    queueGuidanceTargetSnapshot(track, quantized, at);
                }
            }

            function encodeReplicatedEntity(
                entity: Entity,
                uuid: string,
                owner: string,
            ): EncodedEntity {
                return encodeEntityForPeers(
                    serializer, entity, uuid, owner, comms.uuid!, isAdmin);
            }

            function randomAdmin() {
                const remoteAdmins = [...comms.admins]
                    .filter(admin => admin !== comms.uuid);
                return remoteAdmins[
                    Math.floor(Math.random() * remoteAdmins.length)
                ];
            }

            // Request initial state (and retry periodically if the first request
            // raced with server room initialization or was dropped).
            if (!comms.initialStateRequested) {
                if (isAdmin) {
                    // The authoritative world is already the source of truth.
                    comms.initialStateRequested = true;
                } else {
                    const admin = randomAdmin();
                    if (admin) {
                        sendMessage({
                            requestState: {
                                uuids: new Set(),
                                invert: true,
                            }
                        }, admin);
                        comms.initialStateRequested = true;
                        session.lastInitialStateRequestAt = localTime;
                    }
                }
            } else if (!isAdmin
                && !comms.initialStateReceived
                && communicator.connected.value
                && localTime - session.lastInitialStateRequestAt >= INITIAL_STATE_RETRY_MS) {
                const admin = randomAdmin();
                if (admin) {
                    sendMessage({
                        requestState: {
                            uuids: new Set(),
                            invert: true,
                        }
                    }, admin);
                    session.lastInitialStateRequestAt = localTime;
                }
            }

            function sendMessage(message: Message, destination?: string) {
                // `sentAt` is always in this communicator's clock domain.
                // In particular, a server must not forward a client-owned
                // timestamp from an incoming packet.
                communicator.sendMessage(
                    encodeMessageFast(message, localTime),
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
            let cachedEntityUuids: Set<string> | undefined;
            const getEntityUuids = () => cachedEntityUuids ??= new Set(entityMap.keys());
            function interestedEntityUuids(peer: string): Set<string> {
                return computeInterest(entityMap, [peer],
                    interestedEntitiesByPeer).get(peer)!;
            }
            // Capture local client-intent edges before applying inbound state. A
            // merge may make the eventual value equal to its new tracking
            // baseline; the edge must still be emitted (especially keyup).
            if (!isAdmin) {
                for (const [uuid, { entity, data }] of entityMap) {
                    if (data.owner !== comms.uuid) {
                        continue;
                    }
                    for (const [componentName] of replicationPolicies.entriesWithIntent()) {
                        const component = findEntityComponentByName(entity, componentName);
                        if (component && deltaMaker.isComponentDirty(entity, component)) {
                            let changed = localIntentComponentChanges.get(uuid);
                            if (!changed) {
                                changed = new Set();
                                localIntentComponentChanges.set(uuid, changed);
                            }
                            changed.add(componentName);
                        }
                    }
                }
            }
            if (isAdmin) {
                for (const [uuid, intents] of deferredOwnerClientIntent) {
                    const entry = entityMap.get(uuid);
                    if (!entry) {
                        deferredOwnerClientIntent.delete(uuid);
                        continue;
                    }
                    if (restoreEntityClientIntents(entry.entity, intents)) {
                        deferredOwnerClientIntent.delete(uuid);
                    }
                }
            }

            // Drain incoming messages before processing so an exception on one
            // message can never re-run and wedge InboundMultiplayer on every
            // subsequent tick.
            const incomingMessages = comms.messages;
            comms.messages = [];

            // Apply changes from messages
            for (const { source, message } of incomingMessages) {
                try {
                const peerIsAdmin = comms.admins.has(source);
                if (peerIsAdmin && message.state !== undefined) {
                    comms.initialStateReceived = true;
                }
                if (message.clockReply) {
                    const clock = networkTiming.clock(source);
                    const previousOffset = clock.offset;
                    const previousRate = clock.rate;
                    const accepted = clock.acceptReply(message.clockReply, localTime);
                    if (accepted && peerIsAdmin && serverClockOffset) {
                        serverClockOffset.offset = clock.offset;
                        networkTiming.clockAdjusted(source, previousOffset, previousRate);
                    }
                }
                if (message.sentAt !== undefined
                    && Number.isFinite(message.sentAt)) {
                    observeSourceClock(source, message.sentAt);
                    if (peerIsAdmin) networkTiming.observeServerPacket(source, message.sentAt, localTime);
                }
                if (message.clockProbe && Number.isSafeInteger(message.clockProbe.id)
                    && message.clockProbe.id > 0
                    && (peerIsAdmin || (isAdmin && communicator.peers.current.value.has(source)))
                    && localTime - (lastClockReplyAt.get(source) ?? -Infinity) >= 100) {
                    lastClockReplyAt.set(source, localTime);
                    sendMessage({ clockReply: {
                        id: message.clockProbe.id, receivedAt: localTime, sentAt: localTime,
                    } }, source);
                }

                // Set admins
                if (peerIsAdmin && message.admins) {
                    comms.admins = message.admins;
                }

                // Handle chat messages
                if (message.chat && message.chat.length > 0) {
                    const hasRemoteAdmin = !isAdmin && [...comms.admins].some(
                        admin => admin !== comms.uuid
                            && communicator.peers.current.value.has(admin),
                    );
                    if (!isAdmin && !peerIsAdmin && hasRemoteAdmin) {
                        warn(`Non-admin '${source}' tried to send direct chat to client '${comms.uuid}'`);
                    } else {
                        const limit = peerIsAdmin
                            ? message.chat.length
                            : Math.min(message.chat.length, MAX_CHAT_ENTRIES_PER_MESSAGE);
                        const enforceServerChatPolicy = isAdmin && !peerIsAdmin;
                        const authoritativeFromName = enforceServerChatPolicy
                            ? resolvePeerPilotName(entityMap, source)
                            : undefined;
                        let peerHistory: number[] | undefined;
                        if (enforceServerChatPolicy) {
                            peerHistory = chatTimestampsByPeer.get(source) ?? [];
                            const cutoff = localTime - CHAT_RATE_LIMIT_WINDOW_MS;
                            while (peerHistory.length > 0 && peerHistory[0] <= cutoff) {
                                peerHistory.shift();
                            }
                            if (chatTimestampsByPeer.size > 128) {
                                for (const [peerId, hist] of chatTimestampsByPeer) {
                                    if (peerId !== source && !communicator.peers.current.value.has(peerId)) {
                                        chatTimestampsByPeer.delete(peerId);
                                    } else if (hist.length === 0 || hist[hist.length - 1] <= cutoff) {
                                        chatTimestampsByPeer.delete(peerId);
                                    }
                                }
                            }
                            chatTimestampsByPeer.set(source, peerHistory);
                        }
                        for (let i = 0; i < limit; i++) {
                            if (peerHistory && peerHistory.length >= CHAT_RATE_LIMIT_MAX_PER_WINDOW) {
                                warn(`Rate-limited chat spam from peer '${source}'`);
                                break;
                            }
                            const sanitized = sanitizeInboundChatEntry(
                                message.chat[i],
                                source,
                                peerIsAdmin,
                                localTime,
                                authoritativeFromName,
                                enforceServerChatPolicy,
                            );
                            if (!sanitized) {
                                continue;
                            }
                            if (peerHistory) {
                                peerHistory.push(localTime);
                            }
                            if (isAdmin) {
                                relayedChat.push(sanitized);
                            } else if (
                                sanitized.to === comms.uuid
                                || sanitized.to === 'all'
                                || sanitized.from === comms.uuid
                            ) {
                                emit(ChatMessageEvent, sanitized);
                            }
                        }
                    }
                }

                // Send requested states
                if (message.requestState) {
                    const entityUuids = getEntityUuids();
                    let uuidsToSend: string[];
                    if (message.requestState.invert) {
                        uuidsToSend = [...setDifference(entityUuids, message.requestState.uuids)];
                    } else {
                        uuidsToSend = [...message.requestState.uuids].filter(
                            uuid => entityUuids.has(uuid));
                    }
                    // The filters above use the start-of-step snapshot, which
                    // can still name an entity a peer removed earlier in this
                    // same step.
                    uuidsToSend = uuidsToSend.filter(
                        uuid => entityMap.has(uuid));
                    if (isAdmin) {
                        const interested = interestedEntityUuids(source);
                        uuidsToSend = uuidsToSend.filter(
                            uuid => interested.has(uuid));
                    }

                    const recipientEntity = isAdmin
                        ? [...entityMap.values()].find(({ data }) => data.owner === source)?.entity
                        : undefined;
                    const stateMovementTimestamps = new Map<string, number>();
                    const stateMovementSequences = new Map<string, number>();
                    const state = new Map<string, EncodedEntity>();
                    for (const entityUuid of uuidsToSend) {
                        const entry = entityMap.get(entityUuid);
                        if (!entry) continue;
                        try {
                            const { entity } = entry;
                            const owner = entity.components
                                .get(MultiplayerData)?.owner ?? '';
                            const encoded = encodeReplicatedEntity(entity, entityUuid, owner);
                            const projected = isAdmin
                                ? projectEncodedEntityForPeer(
                                    encoded, owner, source, entity, recipientEntity)
                                : encoded;
                            state.set(entityUuid, projected);
                            if (entity.components.has(MovementStateComponent)) {
                                stateMovementTimestamps.set(entityUuid, movementTimestamp(entityUuid, localTime));
                                stateMovementSequences.set(
                                    entityUuid, nextMovementSequence(entityUuid));
                            }
                        } catch (error) {
                            warn(`Failed to encode entity '${entityUuid}' for state request: ${error}`);
                        }
                    }

                    sendMessage({
                        state,
                        movementTimestamps: stateMovementTimestamps,
                        movementSequences: stateMovementSequences,
                    }, source);
                    if (isAdmin) {
                        const known = interestedEntitiesByPeer.get(source)
                            ?? new Set<string>();
                        for (const uuid of state.keys()) {
                            known.add(uuid);
                        }
                        interestedEntitiesByPeer.set(source, known);
                    }
                }


                const msgCtx: InboundMessageContext = {
                    session,
                    world,
                    source,
                    peerIsAdmin,
                    isAdmin,
                    localTime,
                    comms: comms as typeof comms & { uuid: string },
                    entities,
                    entityMap,
                    deltaMaker,
                    serializer,
                    emit,
                    movementMetadata,
                    acceptMovement,
                    recordRemoteGuidance,
                    rememberOwnerMovement,
                    encodeReplicatedEntity,
                };
                applyInboundEntityStates(msgCtx, message);
                applyInboundEntityDeltas(msgCtx, message);
                } catch (error) {
                    warn(`Error processing inbound message from '${source}': ${error}`);
                }
            }
            if (!isAdmin) {
                reconcilePredictionAndStateHashes(
                    session,
                    serializer,
                    comms.uuid,
                    comms.admins,
                    entityMap,
                    incomingMessages,
                    localTime,
                );
            }
            networkTiming.advance(localTime);
            for (const peer of communicator.peers.current.value) {
                if (peer === comms.uuid || (!isAdmin && !comms.admins.has(peer))) continue;
                const probe = networkTiming.clock(peer).probe(localTime);
                if (probe) sendMessage({ clockProbe: probe }, peer);
            }

            if (fullStateRequests.size > 0) {
                // Request state from a (maybe) trusted source
                for (const [source, uuids] of fullStateRequests) {
                    if (uuids.size === 0) {
                        continue;
                    }
                    sendMessage({
                        requestState: {
                            uuids, invert: false,
                        }
                    }, source);
                }
            }
        },
    });
}
