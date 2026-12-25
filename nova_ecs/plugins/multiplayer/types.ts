import { isLeft } from 'nova_ecs/either';
import * as t from 'io-ts';
import { BehaviorSubject, Observable, Subject } from 'rxjs';
import { Component } from '../../component';
import { map } from '../../datatypes/map';
import { set } from '../../datatypes/set';
import { Entity } from '../../entity';
import { EcsEvent } from '../../events';
import { Resource } from '../../resource';
import { Phase, System } from '../../system';
import { setDifference } from '../../utils';
import { World } from '../../world';
import { EntityDelta } from '../delta_plugin';
import { EncodedEntity } from '../serializer_plugin';
import { MovementState, quantizeMovementState } from '../movement_plugin';
import { NetworkReceivePhase } from '../network_timing';
import { InputAck, MovementCommand } from '../input_prediction';
import { decodeMessageFast } from './fast_codec';

export class Peers {
    readonly current: BehaviorSubject<Set<string>>;
    readonly join: Subject<string>;
    readonly leave: Subject<string>;

    constructor(p: BehaviorSubject<Set<string>> | {
        join: Subject<string>;
        leave: Subject<string>;
        initial?: Set<string>;
    }) {
        if (p instanceof BehaviorSubject) {
            this.current = p;
            const join = new Subject<string>();
            this.join = join;
            const leave = new Subject<string>();
            this.leave = leave;
            let lastPeers = new Set([...p.value]);
            p.subscribe(peers => {
                const joined = setDifference(peers, lastPeers);
                const left = setDifference(lastPeers, peers);
                for (const peer of joined) {
                    join.next(peer);
                }
                for (const peer of left) {
                    leave.next(peer);
                }
                lastPeers = new Set([...peers]);
            });
        } else {
            const { join, leave, initial } = p;
            this.current = new BehaviorSubject(initial ?? new Set());
            join.subscribe(peer => {
                const next = new Set(this.current.value);
                next.add(peer);
                this.current.next(next);
            });
            leave.subscribe(peer => {
                const next = new Set(this.current.value);
                next.delete(peer);
                this.current.next(next);
            });
            this.join = join;
            this.leave = leave;
        }
    }
}

export interface Communicator {
    uuid: string | undefined;
    peers: Peers,
    servers: BehaviorSubject<Set<string>>,
    messages: Observable<{ source: string, message: unknown }>,
    connected: BehaviorSubject<boolean>,
    sendMessage(message: unknown, destination?: string | Set<string>): void;
}

export const ChatMessageEntry = t.intersection([
    t.type({
        id: t.string,
        from: t.string,
        fromName: t.string,
        to: t.string,
        text: t.string,
        time: t.number,
    }),
    t.partial({
        kind: t.union([
            t.literal('chat'),
            t.literal('sos'),
            t.literal('coords'),
            t.literal('security'),
            t.literal('chatter'),
            t.literal('wing'),
        ]),
        system: t.string,
        coords: t.tuple([t.number, t.number]),
    }),
]);
export type ChatMessageEntry = t.TypeOf<typeof ChatMessageEntry>;

export const ChatMessageEvent = new EcsEvent<ChatMessageEntry>('ChatMessageEvent');

export const Message = t.partial({
    delta: map(t.string /* Entity UUID */, EntityDelta),
    state: map(t.string /* Entity UUID */, EncodedEntity),
    sentAt: t.number,
    clockProbe: t.type({ id: t.number }),
    clockReply: t.type({ id: t.number, receivedAt: t.number, sentAt: t.number }),
    movementTimestamps: map(t.string /* Entity UUID */, t.number),
    movementSequences: map(t.string /* Entity UUID */, t.number),
    requestState: t.type({
        uuids: set(t.string),
        invert: t.boolean,
    }),
    remove: t.array(t.string),
    admins: set(t.string),
    peers: set(t.string),
    chat: t.array(ChatMessageEntry),
    /**
     * Server -> client: hashes of each entity's replicated state (excluding
     * the movement stream). A mismatch means a delta was lost, and the
     * client requests that entity's full state. This makes incremental
     * deltas self-healing without per-packet acknowledgements.
     */
    stateHashes: map(t.string /* Entity UUID */, t.number),
    /** Owner -> server: movement commands for input-predicted ships. */
    inputs: map(t.string /* Entity UUID */, t.array(MovementCommand)),
    /** Server -> owner: last applied command and the resulting state. */
    inputAcks: map(t.string /* Entity UUID */, InputAck),
});
export type Message = t.TypeOf<typeof Message>;

export interface MultiplayerOptions {
    /**
     * Predict this client's own ships from input and let the server author
     * their movement. Servers accept both this and the owner-authored pose
     * path, per entity.
     */
    readonly inputPrediction?: boolean;
    /**
     * Optional hook invoked right before deleting a leaving peer's entities so
     * the server can capture/flush player state before entity removal.
     */
    readonly beforePeerLeave?: (peer: string, world: World) => void;
}

export const INPUT_ACK_INTERVAL_MS = 1000 / 60;
/** High refresh-rate clients batch commands instead of sending per frame. */
export const INPUT_SEND_INTERVAL_MS = 1000 / 60 - 1;
/** After prediction starves (no acks), use the pose path for this long. */
export const PREDICTION_FALLBACK_MS = 5000;

/** How often the server publishes state hashes to each peer. */
export const STATE_HASH_INTERVAL_MS = 500;
/**
 * A hash is only comparable once any deltas sent before it have arrived.
 * Mismatches must persist this long before a resync is requested.
 */
export const STATE_HASH_GRACE_MS = 250;

export const FNV_OFFSET_BASIS = 0x811c9dc5;
const FNV_PRIME = 0x01000193;

export function hashCharCode(hash: number, code: number): number {
    return Math.imul(hash ^ code, FNV_PRIME);
}

export function hashRawStringInto(hash: number, text: string): number {
    for (let i = 0; i < text.length; i++) {
        hash = Math.imul(hash ^ text.charCodeAt(i), FNV_PRIME);
    }
    return hash;
}

function hashJsonStringInto(hash: number, text: string): number {
    // Fast path for normal strings with no JSON escape characters.
    let needsEscape = false;
    for (let i = 0; i < text.length; i++) {
        const c = text.charCodeAt(i);
        if (c === 34 /* " */ || c === 92 /* \ */ || c < 0x20) {
            needsEscape = true;
            break;
        }
    }
    if (needsEscape) {
        return hashRawStringInto(hash, JSON.stringify(text));
    }
    hash = Math.imul(hash ^ 34, FNV_PRIME);
    for (let i = 0; i < text.length; i++) {
        hash = Math.imul(hash ^ text.charCodeAt(i), FNV_PRIME);
    }
    return Math.imul(hash ^ 34, FNV_PRIME);
}

/**
 * Zero-allocation streaming FNV-1a over the exact canonical JSON grammar
 * (matching `hashString(stableStringify(value))` without allocating intermediate
 * strings or arrays).
 */
export function hashStableValueInto(hash: number, value: unknown): number {
    if (value === null) {
        return hashRawStringInto(hash, 'null');
    }
    const kind = typeof value;
    if (kind === 'number') {
        if (!Number.isFinite(value as number)) {
            return hashRawStringInto(hash, 'null');
        }
        return hashRawStringInto(hash, String(value));
    }
    if (kind === 'string') {
        return hashJsonStringInto(hash, value as string);
    }
    if (kind === 'boolean') {
        return hashRawStringInto(hash, value ? 'true' : 'false');
    }
    if (kind === 'undefined') {
        return hashRawStringInto(hash, 'undefined');
    }
    if (kind !== 'object') {
        return hashRawStringInto(hash, JSON.stringify(value) ?? 'undefined');
    }
    if (Array.isArray(value)) {
        hash = hashCharCode(hash, 91 /* [ */);
        for (let i = 0; i < value.length; i++) {
            if (i > 0) hash = hashCharCode(hash, 44 /* , */);
            hash = hashStableValueInto(hash, value[i]);
        }
        return hashCharCode(hash, 93 /* ] */);
    }
    const rec = value as Record<string, unknown>;
    const keys = Object.keys(rec);
    if (keys.length > 1) {
        keys.sort();
    }
    hash = hashCharCode(hash, 123 /* { */);
    let wrote = false;
    for (let i = 0; i < keys.length; i++) {
        const key = keys[i];
        const prop = rec[key];
        if (prop === undefined) continue;
        if (wrote) hash = hashCharCode(hash, 44 /* , */);
        wrote = true;
        hash = hashJsonStringInto(hash, key);
        hash = hashCharCode(hash, 58 /* : */);
        hash = hashStableValueInto(hash, prop);
    }
    return hashCharCode(hash, 125 /* } */);
}

/**
 * Components excluded from state hashing: the movement stream is continuous
 * and interpolated, and some components legitimately differ per peer.
 */
export const UNHASHED_COMPONENTS = new Set<string>();

export function excludeFromStateHash(componentName: string): void {
    UNHASHED_COMPONENTS.add(componentName);
}


export const MultiplayerData = new Component<{ owner: string }>('MultiplayerData');
export const MULTIPLAYER_INTEREST_RADIUS = 6_000;
export const NEARBY_SNAPSHOT_RADIUS = 1_600;
/**
 * An entity already replicated to a peer stays relevant until it is this far
 * away. Without the margin, ships near the boundary are removed and re-sent
 * as full states every time they cross it.
 */
export const MULTIPLAYER_INTEREST_EXIT_RADIUS = 7_000;
// Server-local interest policy for navigation landmarks, not a wire component.
export const AlwaysRelevantComponent = new Component<undefined>('AlwaysRelevant');


export interface ReplicatedEntry {
    entity: Entity;
    data: { owner: string };
}

export function ownerOf(entity: Entity): string | undefined {
    return entity.components.get(MultiplayerData)?.owner;
}

export interface MessageWithSource<M> {
    message: M,
    source: string,
}

export const Comms = new Component<{
    admins: Set<string>,
    uuid: string | undefined,
    stateRequests: Map<string /* peer uuid */, Set<string /* Entity uuid */>>,
    lastEntities: Map<string, string>, // entity, owner
    messages: MessageWithSource<Message>[],
    initialStateRequested: boolean,
    initialStateReceived?: boolean,
    outboundChat?: ChatMessageEntry[],
}>('Comms');


export const NewOwnedEntityEvent = new EcsEvent<string>('NewOwnedEntityEvent');

export const MultiplayerMessageEvent =
    new EcsEvent<MessageWithSource<unknown>>('MultiplayerMessageEvent');
export const MessageSystem = new System({
    name: 'MessageSystem',
    events: [MultiplayerMessageEvent],
    args: [MultiplayerMessageEvent, Comms] as const,
    step: ({ message, source }, comms) => {
        const fast = decodeMessageFast(message);
        if (fast !== undefined) {
            comms.messages.push({ message: fast, source });
            return;
        }
        const maybeMessage = Message.decode(message);
        if (isLeft(maybeMessage)) {
            console.warn('Failed to decode message');
            return;
        }
        comms.messages.push({ message: maybeMessage.right, source });
    }
});

export const CommunicatorResource = new Resource<Communicator>('CommunicatorResource');

export const ServerClockOffsetResource =
    new Resource<{ offset: number }>('ServerClockOffsetResource');

export const InboundMultiplayerPhase = NetworkReceivePhase;

export const MultiplayerPhase = new Phase({
    name: 'MultiplayerPhase',
    after: [InboundMultiplayerPhase],
});

function newChatMessageId(from: string): string {
    if (typeof globalThis.crypto?.randomUUID === 'function') {
        return globalThis.crypto.randomUUID();
    }
    return `${from}:${Date.now()}:${Math.random().toString(36).slice(2, 10)}`;
}

export function broadcastChat(world: World, chat: {
    to: string;
    fromName?: string;
    text: string;
    kind?: ChatMessageEntry['kind'];
    system?: string;
    coords?: [number, number];
}) {
    const comms = world.singletonEntity.components.get(Comms);
    if (!comms || !comms.uuid) {
        return;
    }
    const entry: ChatMessageEntry = {
        id: newChatMessageId(comms.uuid),
        from: comms.uuid,
        fromName: chat.fromName ?? 'Captain',
        to: chat.to,
        text: chat.text,
        time: Date.now(),
        ...(chat.kind ? { kind: chat.kind } : {}),
        ...(chat.system ? { system: chat.system } : {}),
        ...(chat.coords ? { coords: chat.coords } : {}),
    };
    comms.outboundChat ??= [];
    comms.outboundChat.push(entry);
    world.emitNow(ChatMessageEvent, entry);
}

export function roundQuantum(value: number, quantum: number): number {
    if (!Number.isFinite(value)) {
        return value;
    }
    const rounded = Math.round(value / quantum) * quantum;
    return Object.is(rounded, -0) ? 0 : rounded;
}

export function quantizeEncodedMovement(value: unknown): unknown {
    if (typeof value === 'object' && value !== null) {
        const raw = value as Record<string, any>;
        const pos = raw.position;
        const vel = raw.velocity;
        const rot = raw.rotation;
        if (
            typeof pos === 'object' && pos !== null
            && typeof pos.x === 'number' && typeof pos.y === 'number'
            && typeof vel === 'object' && vel !== null
            && typeof vel.x === 'number' && typeof vel.y === 'number'
            && typeof rot === 'object' && rot !== null
            && typeof rot.angle === 'number'
            && typeof raw.turning === 'number'
            && typeof raw.turnBack === 'boolean'
            && typeof raw.accelerating === 'number'
        ) {
            const out: Record<string, unknown> = {
                position: {
                    x: roundQuantum(pos.x, 0.25),
                    y: roundQuantum(pos.y, 0.25),
                },
                velocity: {
                    x: roundQuantum(vel.x, 0.1),
                    y: roundQuantum(vel.y, 0.1),
                },
                rotation: {
                    angle: roundQuantum(rot.angle, 0.001),
                },
                turning: raw.turning,
                turnBack: raw.turnBack,
                accelerating: raw.accelerating,
            };
            if ('turnTo' in raw && raw.turnTo !== undefined) {
                const tt = raw.turnTo;
                if (tt !== null && typeof tt === 'object' && typeof tt.angle === 'number') {
                    out.turnTo = { angle: roundQuantum(tt.angle, 0.001) };
                } else if (tt === null || typeof tt === 'string') {
                    out.turnTo = tt;
                } else {
                    const decoded = MovementState.decode(value);
                    return isLeft(decoded)
                        ? value
                        : MovementState.encode(quantizeMovementState(decoded.right));
                }
            }
            if ('targetSpeed' in raw && raw.targetSpeed !== undefined) {
                if (typeof raw.targetSpeed === 'number') {
                    out.targetSpeed = roundQuantum(raw.targetSpeed, 0.1);
                } else {
                    const decoded = MovementState.decode(value);
                    return isLeft(decoded)
                        ? value
                        : MovementState.encode(quantizeMovementState(decoded.right));
                }
            }
            return out;
        }
    }
    const decoded = MovementState.decode(value);
    return isLeft(decoded)
        ? value
        : MovementState.encode(quantizeMovementState(decoded.right));
}
