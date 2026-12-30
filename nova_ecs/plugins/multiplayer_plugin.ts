import * as t from 'io-ts';
import { Plugin } from '../plugin';
import { World } from '../world';
import { DeltaPlugin, DeltaResource } from './delta_plugin';
import {
    clearGuidanceTargetTrack,
    GuidanceTargetTrackComponent,
    RemoteMovementPresentationComponent,
} from './movement_plugin';
import { NetworkTimingResource } from './network_timing';
import { TimeResource, wallClockNow } from './time_plugin';
import {
    Comms,
    Communicator,
    CommunicatorResource,
    InboundMultiplayerPhase,
    MessageSystem,
    MultiplayerData,
    MultiplayerMessageEvent,
    MultiplayerOptions,
    MultiplayerPhase,
    ServerClockOffsetResource,
} from './multiplayer/types';
import { createMultiplayerSession } from './multiplayer/session';
import { createInboundMultiplayerSystem } from './multiplayer/inbound';
import { createOutboundMultiplayerSystem } from './multiplayer/outbound';

export {
    AlwaysRelevantComponent,
    broadcastChat,
    ChatMessageEntry,
    ChatMessageEvent,
    Comms,
    type Communicator,
    CommunicatorResource,
    excludeFromStateHash,
    InboundMultiplayerPhase,
    INPUT_ACK_INTERVAL_MS,
    Message,
    type MessageWithSource,
    MULTIPLAYER_INTEREST_EXIT_RADIUS,
    MULTIPLAYER_INTEREST_RADIUS,
    MultiplayerData,
    MultiplayerMessageEvent,
    type MultiplayerOptions,
    MultiplayerPhase,
    NEARBY_SNAPSHOT_RADIUS,
    NewOwnedEntityEvent,
    Peers,
    ServerClockOffsetResource,
    STATE_HASH_GRACE_MS,
    STATE_HASH_INTERVAL_MS,
} from './multiplayer/types';
export { computeInterest } from './multiplayer/interest';
export {
    type ComponentAuthority,
    holdOwnerMovementWhen,
    type ReplicationMergeContext,
    type ReplicationPeerContext,
    type ReplicationPolicy,
    ReplicationPolicyRegistry,
    replicationPolicies,
} from './multiplayer/policy';

export function multiplayer(
    communicator: Communicator,
    options?: MultiplayerOptions,
): Plugin;
export function multiplayer(
    communicator: Communicator,
    warn?: (message: string) => void,
    options?: MultiplayerOptions,
): Plugin;
export function multiplayer(
    communicator: Communicator,
    warnOrOptions: ((message: string) => void) | MultiplayerOptions = console.warn,
    maybeOptions: MultiplayerOptions = {},
): Plugin {
    const warn = typeof warnOrOptions === 'function' ? warnOrOptions : console.warn;
    const options = typeof warnOrOptions === 'function' ? maybeOptions : warnOrOptions;
    const session = createMultiplayerSession(communicator, warn, options);
    const inboundMultiplayerSystem = createInboundMultiplayerSystem(session);
    const outboundMultiplayerSystem = createOutboundMultiplayerSystem(session);

    let messageSubscription: { unsubscribe(): void } | undefined;
    let peerLeaveSubscription: { unsubscribe(): void } | undefined;
    let connectionSubscription: { unsubscribe(): void } | undefined;

    function build(world: World) {
        world.addPlugin(DeltaPlugin);
        world.addPhase(InboundMultiplayerPhase);
        world.addPhase(MultiplayerPhase);
        world.resources.set(CommunicatorResource, communicator);
        world.resources.set(NetworkTimingResource, session.networkTiming);
        if (!world.resources.has(ServerClockOffsetResource)) {
            world.resources.set(ServerClockOffsetResource, { offset: 0 });
        }
        if (!world.resources.has(TimeResource)) {
            world.resources.set(TimeResource, {
                delta_ms: 0,
                delta_s: 0,
                time: wallClockNow(),
                frame: 0,
            });
        }
        const deltaMaker = world.resources.get(DeltaResource);
        if (!deltaMaker) {
            throw new Error('Expected delta maker resource to exist');
        }

        deltaMaker.addComponent(MultiplayerData, {
            componentType: t.type({
                owner: t.string,
            }),
            snapshotValue: data => ({ owner: data.owner }),
            isSnapshotDirty: (baseline, current) => baseline.owner !== current.owner,
            getDelta: (baseline, current) => (
                baseline.owner !== current.owner
                    ? [{ op: 'replace' as const, path: ['owner'], value: current.owner }]
                    : undefined
            ),
        });

        world.addSystem(inboundMultiplayerSystem);
        world.addSystem(outboundMultiplayerSystem);
        world.addSystem(MessageSystem);
        world.addComponent(MultiplayerData);
        world.singletonEntity.components.set(Comms, {
            uuid: communicator.uuid,
            admins: new Set<string>(['server']),
            lastEntities: new Map<string, string>(),
            stateRequests: new Map(),
            messages: [],
            initialStateRequested: false,
            outboundChat: [],
        });

        connectionSubscription = communicator.connected.subscribe(connected => {
            if (connected) return;
            for (const uuid of [...session.predictions.keys()]) session.stopPrediction(uuid);
            for (const peer of [...session.networkTiming.clocks.keys()]) session.networkTiming.resetPeer(peer);
            session.lastClockReplyAt.clear();
            session.latestInboundMovement.clear();
            session.hashMismatchSince.clear();
            session.lastStateHashAt.clear();
            session.predictionFallbackUntil.clear();
            for (const entity of world.entities.values()) {
                const presentation = entity.components.get(RemoteMovementPresentationComponent);
                if (presentation) {
                    presentation.snapshots.length = 0;
                    presentation.clock = undefined;
                }
                const track = entity.components.get(GuidanceTargetTrackComponent);
                if (track) {
                    clearGuidanceTargetTrack(track);
                }
            }
            const comms = world.singletonEntity.components.get(Comms);
            if (comms) {
                comms.initialStateRequested = false;
                comms.initialStateReceived = false;
                comms.messages = [];
            }
            const clock = world.resources.get(ServerClockOffsetResource);
            if (clock) clock.offset = 0;
        });
        messageSubscription = communicator.messages.subscribe(message => {
            world.emit(MultiplayerMessageEvent, message);
        });
        peerLeaveSubscription = communicator.peers.leave.subscribe(peer => {
            // Snapshot entities owned by the leaving peer BEFORE beforePeerLeave runs:
            // the hook may delete entities after capturing/flushing them, and we must still
            // release their per-session movement lifecycle maps and prediction/input queues.
            const ownedUuids = new Set<string>();
            for (const [uuid, entity] of world.entities) {
                if (entity.components.get(MultiplayerData)?.owner === peer) {
                    ownedUuids.add(uuid);
                }
            }
            if (options.beforePeerLeave) {
                try {
                    options.beforePeerLeave(peer, world);
                } catch (err) {
                    warn(`beforePeerLeave hook failed for '${peer}': ${err}`);
                }
            }
            session.networkTiming.resetPeer(peer);
            session.lastClockReplyAt.delete(peer);
            session.lastStateHashAt.delete(peer);
            if (peer === 'server') {
                const serverClock = world.resources.get(ServerClockOffsetResource);
                if (serverClock) {
                    serverClock.offset = 0;
                }
            }
            session.interestedEntitiesByPeer.delete(peer);
            for (const [uuid, movement] of [...session.latestInboundMovement]) {
                if (movement.source === peer) {
                    session.latestInboundMovement.delete(uuid);
                }
            }
            for (const [uuid, entity] of [...world.entities]) {
                if (entity.components.get(MultiplayerData)?.owner === peer) {
                    ownedUuids.add(uuid);
                    world.entities.delete(uuid);
                }
            }
            for (const uuid of ownedUuids) {
                session.clearMovementLifecycle(uuid);
            }
        });
    }

    return {
        name: 'multiplayer',
        build,
        remove(world) {
            messageSubscription?.unsubscribe();
            messageSubscription = undefined;
            peerLeaveSubscription?.unsubscribe();
            peerLeaveSubscription = undefined;
            connectionSubscription?.unsubscribe();
            connectionSubscription = undefined;
            for (const uuid of [...session.predictions.keys()]) {
                session.stopPrediction(uuid);
            }
            for (const uuid of [...session.inputQueues.keys()]) {
                session.endServerInputMode(uuid);
            }
            world.removeSystem(inboundMultiplayerSystem);
            world.removeSystem(outboundMultiplayerSystem);
            world.removeSystem(MessageSystem);
        },
    };
}
