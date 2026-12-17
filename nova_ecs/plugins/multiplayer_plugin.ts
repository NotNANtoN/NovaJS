import { isLeft } from 'nova_ecs/either';
import { current, isDraft, original, produce } from 'immer';
import * as t from 'io-ts';
import { BehaviorSubject, Observable, Subject } from 'rxjs';
import { Emit, Entities, GetEntity, GetWorld, UUID } from '../arg_types';
import { Optional } from '../optional';
import { Component } from '../component';
import { Angle } from '../datatypes/angle';
import { map } from '../datatypes/map';
import { BOUNDARY, Position } from '../datatypes/position';
import { set } from '../datatypes/set';
import { Vector } from '../datatypes/vector';
import { Entity } from '../entity';
import { EcsEvent } from '../events';
import { Plugin } from '../plugin';
import { Query } from '../query';
import { Resource } from '../resource';
import { Phase, System } from '../system';
import { DefaultMap, setDifference } from '../utils';
import { InterestKernel } from '../spatial_kernels';
import { World } from '../world';
import { DeltaPlugin, DeltaResource, EntityDelta, isImmerDraftModified } from './delta_plugin';
import {
    EncodedEntity,
    Serializer,
    SerializerResource,
} from './serializer_plugin';
import {
    applyMovementStateDelta,
    clearGuidanceTargetTrack,
    copyMovementState,
    MOVEMENT_ANGLE_QUANTUM,
    MOVEMENT_POSITION_QUANTUM,
    MOVEMENT_VELOCITY_QUANTUM,
    MovementDriver,
    MovementDriverComponent,
    MovementPhysicsComponent,
    MovementState,
    MovementStateComponent,
    MovementStateDelta,
    quantizedMovementDelta,
    quantizeMovementState,
    GuidanceTargetTrackComponent,
    queueGuidanceTargetSnapshot,
    queueRemoteMovementSnapshot,
    RemoteMovementPresentationComponent,
    shiftGuidanceTargetTrackTime,
} from './movement_plugin';
import { TimeResource, wallClockNow } from './time_plugin';
import { NetworkReceivePhase, NetworkTiming, NetworkTimingResource, MOVEMENT_SNAPSHOT_INTERVAL_MS, NEARBY_MOVEMENT_SNAPSHOT_INTERVAL_MS } from './network_timing';
import {
    ClientPrediction, controlsDiffer, InputAck, inputPredictionSuspended,
    MovementCommand, ServerCommandQueue,
} from './input_prediction';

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
                this.current.next(produce(this.current.value, peers => {
                    peers.add(peer)
                }));
            });
            leave.subscribe(peer => {
                this.current.next(produce(this.current.value, peers => {
                    peers.delete(peer)
                }));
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
    ownedUuids: t.array(t.string),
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
}

export const INPUT_ACK_INTERVAL_MS = 1000 / 60;
/** High refresh-rate clients batch commands instead of sending per frame. */
const INPUT_SEND_INTERVAL_MS = 1000 / 60 - 1;
/** After prediction starves (no acks), use the pose path for this long. */
const PREDICTION_FALLBACK_MS = 5000;

/** How often the server publishes state hashes to each peer. */
export const STATE_HASH_INTERVAL_MS = 500;
/**
 * A hash is only comparable once any deltas sent before it have arrived.
 * Mismatches must persist this long before a resync is requested.
 */
export const STATE_HASH_GRACE_MS = 250;

const FNV_OFFSET_BASIS = 0x811c9dc5;
const FNV_PRIME = 0x01000193;

function hashCharCode(hash: number, code: number): number {
    return Math.imul(hash ^ code, FNV_PRIME);
}

function hashRawStringInto(hash: number, text: string): number {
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
function hashStableValueInto(hash: number, value: unknown): number {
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
const UNHASHED_COMPONENTS = new Set<string>();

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

function wrappedAxisDistance(a: number, b: number): number {
    const direct = Math.abs(a - b);
    return Math.min(direct, BOUNDARY * 2 - direct);
}

function coordsWithinRadius(
    ax: number,
    ay: number,
    bx: number,
    by: number,
    radius: number,
): boolean {
    const x = wrappedAxisDistance(ax, bx);
    if (x > radius) {
        return false;
    }
    const y = wrappedAxisDistance(ay, by);
    if (y > radius) {
        return false;
    }
    return x * x + y * y <= radius * radius;
}

function positionsWithinInterest(
    a: MovementState,
    b: MovementState,
    radius = MULTIPLAYER_INTEREST_RADIUS,
): boolean {
    return coordsWithinRadius(a.position.x, a.position.y, b.position.x, b.position.y, radius);
}

interface ReplicatedEntry {
    entity: Entity;
}

/** Always read live: a cached MultiplayerData draft may have been revoked. */
function ownerOf(entity: Entity): string | undefined {
    return entity.components.get(MultiplayerData)?.owner;
}

function encodeEntityDeltaFast(delta: EntityDelta): Record<string, unknown> {
    const out: Record<string, unknown> = {};
    if (delta.componentStates !== undefined) {
        out.componentStates = Array.from(delta.componentStates.entries());
    }
    if (delta.componentDeltas !== undefined) {
        out.componentDeltas = Array.from(delta.componentDeltas.entries());
    }
    if (delta.removeComponents !== undefined) {
        out.removeComponents = Array.from(delta.removeComponents);
    }
    return out;
}

function encodeMovementCommandFast(cmd: MovementCommand): Record<string, unknown> {
    return {
        seq: cmd.seq,
        dtMs: cmd.dtMs,
        accelerating: cmd.accelerating,
        turning: cmd.turning,
        turnBack: cmd.turnBack,
        turnTo: cmd.turnTo instanceof Object && 'angle' in cmd.turnTo
            ? { angle: cmd.turnTo.angle }
            : cmd.turnTo,
    };
}

function encodeMessageFast(
    message: Message,
    sentAt: number,
    encodedDeltaCache?: Map<EntityDelta, Record<string, unknown>>,
): Record<string, unknown> {
    const out: Record<string, unknown> = { sentAt };
    if (message.delta !== undefined) {
        const entries: Array<[string, Record<string, unknown>]> = new Array(message.delta.size);
        let i = 0;
        for (const [uuid, ed] of message.delta) {
            let enc = encodedDeltaCache?.get(ed);
            if (enc === undefined) {
                enc = encodeEntityDeltaFast(ed);
                encodedDeltaCache?.set(ed, enc);
            }
            entries[i++] = [uuid, enc];
        }
        out.delta = entries;
    }
    if (message.state !== undefined) {
        const entries: Array<[string, unknown]> = [];
        for (const [uuid, enc] of message.state) {
            entries.push([uuid, EncodedEntity.encode(enc)]);
        }
        out.state = entries;
    }
    if (message.clockProbe !== undefined) out.clockProbe = message.clockProbe;
    if (message.clockReply !== undefined) out.clockReply = message.clockReply;
    if (message.movementTimestamps !== undefined) {
        out.movementTimestamps = Array.from(message.movementTimestamps.entries());
    }
    if (message.movementSequences !== undefined) {
        out.movementSequences = Array.from(message.movementSequences.entries());
    }
    if (message.requestState !== undefined) {
        out.requestState = {
            uuids: Array.from(message.requestState.uuids),
            invert: message.requestState.invert,
        };
    }
    if (message.remove !== undefined) out.remove = message.remove;
    if (message.ownedUuids !== undefined) out.ownedUuids = message.ownedUuids;
    if (message.admins !== undefined) out.admins = Array.from(message.admins);
    if (message.peers !== undefined) out.peers = Array.from(message.peers);
    if (message.chat !== undefined) out.chat = message.chat;
    if (message.stateHashes !== undefined) {
        out.stateHashes = Array.from(message.stateHashes.entries());
    }
    if (message.inputs !== undefined) {
        const entries: Array<[string, Record<string, unknown>[]]> = [];
        for (const [uuid, cmds] of message.inputs) {
            const encodedCmds = new Array<Record<string, unknown>>(cmds.length);
            for (let i = 0; i < cmds.length; i++) {
                encodedCmds[i] = encodeMovementCommandFast(cmds[i]);
            }
            entries.push([uuid, encodedCmds]);
        }
        out.inputs = entries;
    }
    if (message.inputAcks !== undefined) {
        const entries: Array<[string, { seq: number; state: unknown }]> = [];
        for (const [uuid, ack] of message.inputAcks) {
            entries.push([uuid, { seq: ack.seq, state: MovementState.encode(ack.state) }]);
        }
        out.inputAcks = entries;
    }
    return out;
}

const inboundMovementScratch: MovementState = {
    position: new Position(0, 0),
    velocity: new Vector(0, 0),
    rotation: new Angle(0),
    turning: 0,
    turnBack: false,
    accelerating: 0,
    turnTo: undefined,
    targetSpeed: undefined,
};

function decodeMovementStateInto(dst: MovementState, raw: unknown): boolean {
    if (typeof raw !== 'object' || raw === null) return false;
    const o = raw as Record<string, any>;
    const pos = o.position;
    const vel = o.velocity;
    const rot = o.rotation;
    if (
        typeof pos !== 'object' || pos === null || typeof pos.x !== 'number' || typeof pos.y !== 'number'
        || typeof vel !== 'object' || vel === null || typeof vel.x !== 'number' || typeof vel.y !== 'number'
        || typeof rot !== 'object' || rot === null || typeof rot.angle !== 'number'
        || typeof o.turning !== 'number' || typeof o.turnBack !== 'boolean' || typeof o.accelerating !== 'number'
    ) {
        return false;
    }
    let turnToAngle: number | undefined;
    let turnToRef: string | null | undefined;
    if (o.turnTo === undefined || o.turnTo === null || typeof o.turnTo === 'string') {
        turnToRef = o.turnTo;
    } else if (typeof o.turnTo === 'object' && typeof o.turnTo.angle === 'number') {
        turnToAngle = o.turnTo.angle;
    } else {
        return false;
    }
    if (o.targetSpeed !== undefined && typeof o.targetSpeed !== 'number') {
        return false;
    }
    // Position/Angle normalization matches Position/Angle constructors.
    let px = pos.x;
    if (px < -BOUNDARY || px >= BOUNDARY) {
        px = (((px + BOUNDARY) % (BOUNDARY * 2)) + (BOUNDARY * 2)) % (BOUNDARY * 2) - BOUNDARY;
    }
    let py = pos.y;
    if (py < -BOUNDARY || py >= BOUNDARY) {
        py = (((py + BOUNDARY) % (BOUNDARY * 2)) + (BOUNDARY * 2)) % (BOUNDARY * 2) - BOUNDARY;
    }
    let ra = rot.angle;
    if (ra < -Math.PI || ra >= Math.PI) {
        ra = ((ra % (2 * Math.PI)) + (2 * Math.PI)) % (2 * Math.PI);
        if (ra >= Math.PI) ra -= 2 * Math.PI;
    }
    (dst.position as { x: number; y: number }).x = px === 0 ? 0 : px;
    (dst.position as { x: number; y: number }).y = py === 0 ? 0 : py;
    (dst.velocity as { x: number; y: number }).x = vel.x;
    (dst.velocity as { x: number; y: number }).y = vel.y;
    (dst.rotation as { angle: number }).angle = ra;
    dst.turning = o.turning;
    dst.turnBack = o.turnBack;
    dst.accelerating = o.accelerating;
    if (turnToAngle !== undefined) {
        if (dst.turnTo instanceof Angle) {
            let ta = turnToAngle;
            if (ta < -Math.PI || ta >= Math.PI) {
                ta = ((ta % (2 * Math.PI)) + (2 * Math.PI)) % (2 * Math.PI);
                if (ta >= Math.PI) ta -= 2 * Math.PI;
            }
            (dst.turnTo as { angle: number }).angle = ta;
        } else {
            dst.turnTo = new Angle(turnToAngle);
        }
    } else {
        dst.turnTo = turnToRef;
    }
    dst.targetSpeed = o.targetSpeed;
    return true;
}

function decodeStringNumberMapFast(raw: unknown): Map<string, number> | undefined {
    if (!Array.isArray(raw)) return undefined;
    const out = new Map<string, number>();
    for (let i = 0; i < raw.length; i++) {
        const pair = raw[i];
        if (!Array.isArray(pair) || pair.length !== 2 || typeof pair[0] !== 'string' || typeof pair[1] !== 'number') {
            return undefined;
        }
        out.set(pair[0], pair[1]);
    }
    return out;
}

function decodeEntityDeltaFast(raw: unknown): EntityDelta | undefined {
    if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) return undefined;
    const obj = raw as Record<string, unknown>;
    const out: EntityDelta = {};
    if (obj.componentStates !== undefined) {
        if (!Array.isArray(obj.componentStates)) return undefined;
        const m = new Map<string, unknown>();
        for (let i = 0; i < obj.componentStates.length; i++) {
            const pair = obj.componentStates[i];
            if (!Array.isArray(pair) || pair.length !== 2 || typeof pair[0] !== 'string') return undefined;
            m.set(pair[0], pair[1]);
        }
        out.componentStates = m;
    }
    if (obj.componentDeltas !== undefined) {
        if (!Array.isArray(obj.componentDeltas)) return undefined;
        const m = new Map<string, unknown>();
        for (let i = 0; i < obj.componentDeltas.length; i++) {
            const pair = obj.componentDeltas[i];
            if (!Array.isArray(pair) || pair.length !== 2 || typeof pair[0] !== 'string') return undefined;
            m.set(pair[0], pair[1]);
        }
        out.componentDeltas = m;
    }
    if (obj.removeComponents !== undefined) {
        if (!Array.isArray(obj.removeComponents)) return undefined;
        const s = new Set<string>();
        for (let i = 0; i < obj.removeComponents.length; i++) {
            const item = obj.removeComponents[i];
            if (typeof item !== 'string') return undefined;
            s.add(item);
        }
        out.removeComponents = s;
    }
    return out;
}

function decodeMovementStateFast(raw: unknown): MovementState | undefined {
    if (typeof raw !== 'object' || raw === null) return undefined;
    const o = raw as Record<string, any>;
    const pos = o.position;
    const vel = o.velocity;
    const rot = o.rotation;
    if (
        typeof pos !== 'object' || pos === null || typeof pos.x !== 'number' || typeof pos.y !== 'number'
        || typeof vel !== 'object' || vel === null || typeof vel.x !== 'number' || typeof vel.y !== 'number'
        || typeof rot !== 'object' || rot === null || typeof rot.angle !== 'number'
        || typeof o.turning !== 'number' || typeof o.turnBack !== 'boolean' || typeof o.accelerating !== 'number'
    ) {
        return undefined;
    }
    let turnTo: Angle | string | null | undefined;
    if (o.turnTo === undefined || o.turnTo === null || typeof o.turnTo === 'string') {
        turnTo = o.turnTo;
    } else if (typeof o.turnTo === 'object' && typeof o.turnTo.angle === 'number') {
        turnTo = new Angle(o.turnTo.angle);
    } else {
        return undefined;
    }
    if (o.targetSpeed !== undefined && typeof o.targetSpeed !== 'number') {
        return undefined;
    }
    const decoded: MovementState = {
        position: new Position(pos.x, pos.y),
        velocity: new Vector(vel.x, vel.y),
        rotation: new Angle(rot.angle),
        turning: o.turning,
        turnBack: o.turnBack,
        accelerating: o.accelerating,
    };
    if (turnTo !== undefined) decoded.turnTo = turnTo;
    if (o.targetSpeed !== undefined) decoded.targetSpeed = o.targetSpeed;
    return decoded;
}

/**
 * Fast zero-combinator decoder for high-frequency wire Messages (delta,
 * movementTimestamps, movementSequences, stateHashes, inputs, inputAcks,
 * clockProbe, clockReply, remove). Falls back to `Message.decode` for complex
 * or malformed payloads (e.g., full state, chat, requestState).
 */
function decodeMessageFast(raw: unknown): Message | undefined {
    if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) {
        return undefined;
    }
    const o = raw as Record<string, any>;
    // Fall back to io-ts for rare/complex control messages.
    if (o.state !== undefined || o.chat !== undefined || o.requestState !== undefined) {
        return undefined;
    }
    const msg: Message = {};
    if (o.sentAt !== undefined) {
        if (typeof o.sentAt !== 'number') return undefined;
        msg.sentAt = o.sentAt;
    }
    if (o.clockProbe !== undefined) {
        if (typeof o.clockProbe !== 'object' || o.clockProbe === null || typeof o.clockProbe.id !== 'number') {
            return undefined;
        }
        msg.clockProbe = { id: o.clockProbe.id };
    }
    if (o.clockReply !== undefined) {
        const cr = o.clockReply;
        if (typeof cr !== 'object' || cr === null
            || typeof cr.id !== 'number' || typeof cr.receivedAt !== 'number' || typeof cr.sentAt !== 'number') {
            return undefined;
        }
        msg.clockReply = { id: cr.id, receivedAt: cr.receivedAt, sentAt: cr.sentAt };
    }
    if (o.delta !== undefined) {
        if (!Array.isArray(o.delta)) return undefined;
        const delta = new Map<string, EntityDelta>();
        for (let i = 0; i < o.delta.length; i++) {
            const pair = o.delta[i];
            if (!Array.isArray(pair) || pair.length !== 2 || typeof pair[0] !== 'string') return undefined;
            const ed = decodeEntityDeltaFast(pair[1]);
            if (!ed) return undefined;
            delta.set(pair[0], ed);
        }
        msg.delta = delta;
    }
    if (o.movementTimestamps !== undefined) {
        const m = decodeStringNumberMapFast(o.movementTimestamps);
        if (!m) return undefined;
        msg.movementTimestamps = m;
    }
    if (o.movementSequences !== undefined) {
        const m = decodeStringNumberMapFast(o.movementSequences);
        if (!m) return undefined;
        msg.movementSequences = m;
    }
    if (o.stateHashes !== undefined) {
        const m = decodeStringNumberMapFast(o.stateHashes);
        if (!m) return undefined;
        msg.stateHashes = m;
    }
    if (o.remove !== undefined) {
        if (!Array.isArray(o.remove)) return undefined;
        for (let i = 0; i < o.remove.length; i++) {
            if (typeof o.remove[i] !== 'string') return undefined;
        }
        msg.remove = o.remove;
    }
    if (o.ownedUuids !== undefined) {
        if (!Array.isArray(o.ownedUuids)) return undefined;
        for (let i = 0; i < o.ownedUuids.length; i++) {
            if (typeof o.ownedUuids[i] !== 'string') return undefined;
        }
        msg.ownedUuids = o.ownedUuids;
    }
    if (o.admins !== undefined) {
        if (!Array.isArray(o.admins)) return undefined;
        const s = new Set<string>();
        for (let i = 0; i < o.admins.length; i++) {
            if (typeof o.admins[i] !== 'string') return undefined;
            s.add(o.admins[i]);
        }
        msg.admins = s;
    }
    if (o.peers !== undefined) {
        if (!Array.isArray(o.peers)) return undefined;
        const s = new Set<string>();
        for (let i = 0; i < o.peers.length; i++) {
            if (typeof o.peers[i] !== 'string') return undefined;
            s.add(o.peers[i]);
        }
        msg.peers = s;
    }
    if (o.inputs !== undefined) {
        if (!Array.isArray(o.inputs)) return undefined;
        const inputs = new Map<string, MovementCommand[]>();
        for (let i = 0; i < o.inputs.length; i++) {
            const pair = o.inputs[i];
            if (!Array.isArray(pair) || pair.length !== 2 || typeof pair[0] !== 'string' || !Array.isArray(pair[1])) {
                return undefined;
            }
            const rawCmds = pair[1];
            const cmds = new Array<MovementCommand>(rawCmds.length);
            for (let j = 0; j < rawCmds.length; j++) {
                const c = rawCmds[j];
                if (typeof c !== 'object' || c === null
                    || typeof c.seq !== 'number' || typeof c.dtMs !== 'number'
                    || typeof c.accelerating !== 'number' || typeof c.turning !== 'number'
                    || typeof c.turnBack !== 'boolean') {
                    return undefined;
                }
                let turnTo: Angle | string | null;
                if (c.turnTo === null || typeof c.turnTo === 'string') {
                    turnTo = c.turnTo;
                } else if (typeof c.turnTo === 'object' && c.turnTo !== null && typeof c.turnTo.angle === 'number') {
                    turnTo = new Angle(c.turnTo.angle);
                } else {
                    return undefined;
                }
                cmds[j] = {
                    seq: c.seq,
                    dtMs: c.dtMs,
                    accelerating: c.accelerating,
                    turning: c.turning,
                    turnBack: c.turnBack,
                    turnTo,
                };
            }
            inputs.set(pair[0], cmds);
        }
        msg.inputs = inputs;
    }
    if (o.inputAcks !== undefined) {
        if (!Array.isArray(o.inputAcks)) return undefined;
        const acks = new Map<string, InputAck>();
        for (let i = 0; i < o.inputAcks.length; i++) {
            const pair = o.inputAcks[i];
            if (!Array.isArray(pair) || pair.length !== 2 || typeof pair[0] !== 'string') return undefined;
            const rawAck = pair[1];
            if (typeof rawAck !== 'object' || rawAck === null || typeof rawAck.seq !== 'number') return undefined;
            const state = decodeMovementStateFast(rawAck.state);
            if (!state) return undefined;
            acks.set(pair[0], { seq: rawAck.seq, state });
        }
        msg.inputAcks = acks;
    }
    return msg;
}

const interestKernel = new InterestKernel(16, 256);
const ciPeerList: string[] = [];
const ciPeerIndexById = new Map<string, number>();
let ciPeerHasCentre = new Uint8Array(16);
const ciCentrePeerIdx: number[] = [];
const ciCentreX: number[] = [];
const ciCentreY: number[] = [];
const ciSpatialUuids: string[] = [];
const ciSpatialOwners: Array<string | undefined> = [];
const ciSpatialX: number[] = [];
const ciSpatialY: number[] = [];
const ciAlwaysRelevantUuids: string[] = [];

/**
 * Entities relevant to each peer, computed in one pass over the world using
 * the flat typed-array wrapped-torus interest kernel.
 * `previous` supplies the hysteresis: an entity a peer already has uses the
 * larger exit radius.
 */
export function computeInterest(
    entityMap: ReadonlyMap<string, ReplicatedEntry>,
    peers: Iterable<string>,
    previous: ReadonlyMap<string, ReadonlySet<string>> = new Map(),
): Map<string, Set<string>> {
    ciPeerList.length = 0;
    ciPeerIndexById.clear();
    for (const peer of peers) {
        if (!ciPeerIndexById.has(peer)) {
            ciPeerIndexById.set(peer, ciPeerList.length);
            ciPeerList.push(peer);
        }
    }
    const peerCount = ciPeerList.length;
    if (peerCount === 0) {
        return new Map();
    }

    const result = new Map<string, Set<string>>();
    const peerSets: Set<string>[] = new Array(peerCount);
    if (ciPeerHasCentre.length < peerCount) {
        ciPeerHasCentre = new Uint8Array(Math.max(peerCount * 2, 16));
    }
    ciPeerHasCentre.fill(0, 0, peerCount);
    ciCentrePeerIdx.length = 0;
    ciCentreX.length = 0;
    ciCentreY.length = 0;
    ciSpatialUuids.length = 0;
    ciSpatialOwners.length = 0;
    ciSpatialX.length = 0;
    ciSpatialY.length = 0;
    ciAlwaysRelevantUuids.length = 0;

    for (let p = 0; p < peerCount; p++) {
        const set = new Set<string>();
        peerSets[p] = set;
        result.set(ciPeerList[p], set);
    }

    for (const [uuid, { entity }] of entityMap) {
        const owner = ownerOf(entity);
        const movement = entity.components.get(MovementStateComponent);
        if (owner !== undefined && movement !== undefined) {
            const pIdx = ciPeerIndexById.get(owner);
            if (pIdx !== undefined) {
                ciPeerHasCentre[pIdx] = 1;
                ciCentrePeerIdx.push(pIdx);
                ciCentreX.push(movement.position.x);
                ciCentreY.push(movement.position.y);
            }
        }
        if (movement === undefined || entity.components.has(AlwaysRelevantComponent)) {
            ciAlwaysRelevantUuids.push(uuid);
        } else {
            ciSpatialUuids.push(uuid);
            ciSpatialOwners.push(owner);
            ciSpatialX.push(movement.position.x);
            ciSpatialY.push(movement.position.y);
        }
    }

    // Peers with no owned spatial centre receive all entities.
    for (let p = 0; p < peerCount; p++) {
        const interested = peerSets[p];
        if (!ciPeerHasCentre[p]) {
            for (const uuid of entityMap.keys()) {
                interested.add(uuid);
            }
        } else {
            for (let i = 0; i < ciAlwaysRelevantUuids.length; i++) {
                interested.add(ciAlwaysRelevantUuids[i]);
            }
        }
    }

    const centreCount = ciCentrePeerIdx.length;
    const spatialCount = ciSpatialUuids.length;
    if (centreCount === 0 || spatialCount === 0) {
        return result;
    }

    // Add owned spatial entities directly before distance checks.
    for (let e = 0; e < spatialCount; e++) {
        const owner = ciSpatialOwners[e];
        if (owner !== undefined) {
            const pIdx = ciPeerIndexById.get(owner);
            if (pIdx !== undefined && ciPeerHasCentre[pIdx]) {
                peerSets[pIdx].add(ciSpatialUuids[e]);
            }
        }
    }

    // Run wrapped-torus hysteresis distance matrix in flat typed arrays.
    interestKernel.ensureCapacity(centreCount, spatialCount);
    const pCoords = interestKernel.peerCoords;
    const eCoords = interestKernel.entCoords;
    const prevFlags = interestKernel.prevFlags;
    const outFlags = interestKernel.outFlags;

    for (let c = 0; c < centreCount; c++) {
        pCoords[c * 2] = ciCentreX[c];
        pCoords[c * 2 + 1] = ciCentreY[c];
    }
    for (let e = 0; e < spatialCount; e++) {
        eCoords[e * 2] = ciSpatialX[e];
        eCoords[e * 2 + 1] = ciSpatialY[e];
    }
    for (let c = 0; c < centreCount; c++) {
        const known = previous.get(ciPeerList[ciCentrePeerIdx[c]]);
        const rowBase = c * spatialCount;
        if (known && known.size > 0) {
            for (let e = 0; e < spatialCount; e++) {
                prevFlags[rowBase + e] = known.has(ciSpatialUuids[e]) ? 1 : 0;
            }
        } else {
            prevFlags.fill(0, rowBase, rowBase + spatialCount);
        }
    }

    interestKernel.run(
        centreCount,
        spatialCount,
        MULTIPLAYER_INTEREST_RADIUS,
        MULTIPLAYER_INTEREST_EXIT_RADIUS,
        BOUNDARY,
    );

    for (let c = 0; c < centreCount; c++) {
        const interested = peerSets[ciCentrePeerIdx[c]];
        const rowBase = c * spatialCount;
        for (let e = 0; e < spatialCount; e++) {
            if (outFlags[rowBase + e] !== 0) {
                interested.add(ciSpatialUuids[e]);
            }
        }
    }

    return result;
}

export interface MessageWithSource<M> {
    message: M,
    source: string,
}

export const Comms = new Component<{
    ownedUuids: Set<string>,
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
const MessageSystem = new System({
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

/**
 * Gameplay authority contract
 *
 * - An owning client authors its ship's MovementState. The server consumes
 *   that state for gameplay and relays the exact movement delta to observers;
 *   it never sends its separately integrated copy back as a correction.
 * - The server authors NPC movement, projectiles, damage, spawns/despawns,
 *   mission state, and other gameplay outcomes.
 * - Non-owning clients buffer authoritative movement snapshots and present
 *   them through RemoteMovementPresentationSystem; MovementSystem does not
 *   simulate those entities.
 * - Client weapon intent (`WeaponsState.firing`) still travels to the server;
 *   applying server weapon state must preserve pending local input.
 *
 * `entity-owner` remains the legacy transport default because several mixed
 * state components carry client intent as well as server results. Gameplay
 * systems, not that transport default, remain authoritative for those results.
 */
export type ComponentAuthority =
    | 'entity-owner'
    | 'server'
    | 'owning-client'
    | 'local-only';

export interface ReplicationMergeContext {
    readonly source: string;
    readonly peerIsAdmin: boolean;
    readonly localUuid: string;
    readonly localIsAdmin: boolean;
    readonly owner: string;
    readonly localEntity?: Entity;
    readonly world?: World;
}

export interface ReplicationPeerContext {
    readonly owner: string;
    readonly recipient: string;
    readonly sourceEntity?: Entity;
    readonly recipientEntity?: Entity;
}

export interface ReplicationPolicy<T = unknown, Intent = unknown> {
    readonly codec: t.Type<T, unknown, unknown>;
    readonly authority: ComponentAuthority;
    readonly merge?: (
        local: T,
        remote: T,
        context: ReplicationMergeContext,
    ) => T;
    readonly captureClientIntent?: (value: T) => Intent | undefined;
    readonly restoreClientIntent?: (value: T, intent: Intent) => void;
    readonly projectStateForPeer?: (
        encodedValue: unknown,
        context: ReplicationPeerContext,
    ) => unknown;
    readonly filterDeltaForPeer?: (
        encodedDelta: unknown,
        context: ReplicationPeerContext,
    ) => unknown | undefined;
    readonly acceptInitialOwnerState?: boolean;
    readonly allowOwnerRemoval?: boolean;
    readonly relayOwnerChanges?: boolean;
    readonly relay?: boolean;
}

export class ReplicationPolicyRegistry {
    private readonly policies = new Map<string, ReplicationPolicy<any, any>>();
    private readonly components = new Map<string, Component<any>>();
    private cachedIntentEntries: Array<readonly [string, ReplicationPolicy<any, any>]> | undefined;

    register<T, Intent = unknown>(
        component: Component<T>,
        policy: ReplicationPolicy<T, Intent>,
    ): this {
        this.components.set(component.name, component);
        return this.registerName(component.name, policy);
    }

    registerName<T, Intent = unknown>(
        componentName: string,
        policy: ReplicationPolicy<T, Intent>,
    ): this {
        this.policies.set(componentName, policy);
        this.cachedIntentEntries = undefined;
        return this;
    }

    get(componentName: string): ReplicationPolicy | undefined {
        return this.policies.get(componentName);
    }

    getComponent(componentName: string): Component<unknown> | undefined {
        return this.components.get(componentName);
    }

    entriesWithIntent(): ReadonlyArray<readonly [string, ReplicationPolicy<any, any>]> {
        if (this.cachedIntentEntries === undefined) {
            const out: Array<readonly [string, ReplicationPolicy<any, any>]> = [];
            for (const entry of this.policies.entries()) {
                const policy = entry[1];
                if (policy.captureClientIntent !== undefined
                    && policy.restoreClientIntent !== undefined) {
                    out.push(entry);
                }
            }
            this.cachedIntentEntries = out;
        }
        return this.cachedIntentEntries;
    }
}

export const replicationPolicies = new ReplicationPolicyRegistry();
replicationPolicies.register(MovementStateComponent, {
    codec: MovementState,
    authority: 'owning-client',
});
replicationPolicies.register(RemoteMovementPresentationComponent, {
    codec: t.any,
    authority: 'local-only',
});

function findEntityComponentByName(
    entity: Entity,
    componentName: string,
): Component<unknown> | undefined {
    const registered = replicationPolicies.getComponent(componentName);
    if (registered && entity.components.has(registered)) {
        return registered;
    }
    for (const component of entity.components.keys()) {
        if (component.name === componentName) {
            return component;
        }
    }
    return undefined;
}

function captureEntityClientIntents(
    entity: Entity,
): Map<string, unknown> | undefined {
    let captured: Map<string, unknown> | undefined;
    for (const [componentName, policy] of replicationPolicies.entriesWithIntent()) {
        const component = findEntityComponentByName(entity, componentName);
        if (!component) {
            continue;
        }
        const value = entity.components.get(component);
        if (value === undefined) {
            continue;
        }
        const intent = policy.captureClientIntent!(value);
        if (intent !== undefined) {
            captured ??= new Map();
            captured.set(componentName, intent);
        }
    }
    return captured;
}

function restoreEntityClientIntents(
    entity: Entity,
    intents: Map<string, unknown> | undefined,
): boolean {
    if (!intents) {
        return false;
    }
    let allRestored = true;
    for (const [componentName, intent] of intents) {
        const policy = replicationPolicies.get(componentName);
        const component = findEntityComponentByName(entity, componentName);
        if (!policy?.restoreClientIntent || !component) {
            allRestored = false;
            continue;
        }
        const value = entity.components.get(component);
        if (value === undefined) {
            allRestored = false;
            continue;
        }
        policy.restoreClientIntent(value, intent);
    }
    return allRestored;
}

const DEFAULT_REPLICATION_POLICY: ReplicationPolicy = {
    codec: t.unknown,
    authority: 'entity-owner',
};

function policyFor(componentName: string): ReplicationPolicy {
    // Components without a special policy retain the historical
    // entity-owner replication behavior.
    return replicationPolicies.get(componentName) ?? DEFAULT_REPLICATION_POLICY;
}

function canApplyInbound(
    componentName: string,
    source: string,
    peerIsAdmin: boolean,
    localUuid: string,
    owner: string,
): boolean {
    switch (policyFor(componentName).authority) {
        case 'local-only':
            return false;
        case 'server':
            return peerIsAdmin;
        case 'owning-client':
            return !(peerIsAdmin && owner === localUuid);
        case 'entity-owner':
            return peerIsAdmin || source === owner;
    }
}

function canSendOutbound(
    componentName: string,
    localUuid: string,
    isAdmin: boolean,
    owner: string,
): boolean {
    switch (policyFor(componentName).authority) {
        case 'local-only':
            return false;
        case 'server':
            return isAdmin;
        case 'owning-client':
            // The server relays owning-client deltas explicitly. It must not
            // manufacture a second MovementState stream from its simulation.
            return owner === localUuid;
        case 'entity-owner':
            return isAdmin || owner === localUuid;
    }
}

function canSendFullState(
    componentName: string,
    localUuid: string,
    isAdmin: boolean,
    owner: string,
): boolean {
    if (policyFor(componentName).authority === 'owning-client' && isAdmin) {
        if (policyFor(componentName).relay === false) {
            return false;
        }
        // A newly joining observer still needs the latest complete movement
        // basis. The owning client preserves its existing local copy.
        return true;
    }
    return canSendOutbound(componentName, localUuid, isAdmin, owner);
}

function mergeContext(
    source: string,
    peerIsAdmin: boolean,
    localUuid: string,
    localIsAdmin: boolean,
    owner: string,
    localEntity?: Entity,
    world?: World,
): ReplicationMergeContext {
    return { source, peerIsAdmin, localUuid, localIsAdmin, owner, localEntity, world };
}

function isOwnerToServer(context: ReplicationMergeContext): boolean {
    return context.localIsAdmin
        && !context.peerIsAdmin
        && context.source === context.owner;
}

function hasComponentNamed(entity: Entity, componentName: string): boolean {
    const registered = replicationPolicies.getComponent(componentName);
    if (registered && entity.components.has(registered)) {
        return true;
    }
    for (const component of entity.components.keys()) {
        if (component.name === componentName) {
            return true;
        }
    }
    return false;
}

function encodeComponentSnapshot(
    serializer: Serializer,
    component: Component<unknown>,
    data: unknown,
): unknown {
    const componentType = serializer.componentTypes.get(component);
    if (!componentType) {
        return;
    }
    return componentType.encode(isDraft(data) ? current(data) : data);
}

function canApplyComponentUpdate(
    componentName: string,
    entity: Entity,
    context: ReplicationMergeContext,
): boolean {
    const policy = policyFor(componentName);
    if (!canApplyInbound(
        componentName,
        context.source,
        context.peerIsAdmin,
        context.localUuid,
        context.owner,
    )) {
        if (!hasComponentNamed(entity, componentName)
            && isOwnerToServer(context)
            && policy.acceptInitialOwnerState === true) {
            return true;
        }
        return false;
    }
    return !(isOwnerToServer(context)
        && policy.acceptInitialOwnerState === false
        && !hasComponentNamed(entity, componentName));
}

function canApplyComponentRemoval(
    componentName: string,
    context: ReplicationMergeContext,
): boolean {
    return canApplyInbound(
        componentName,
        context.source,
        context.peerIsAdmin,
        context.localUuid,
        context.owner,
    ) && !(isOwnerToServer(context)
        && policyFor(componentName).allowOwnerRemoval === false);
}

function filterEntityDelta(
    entityDelta: EntityDelta,
    entity: Entity,
    source: string,
    peerIsAdmin: boolean,
    localUuid: string,
    localIsAdmin: boolean,
    owner: string,
): EntityDelta | undefined {
    const context = mergeContext(
        source, peerIsAdmin, localUuid, localIsAdmin, owner);
    let componentStates: Map<string, unknown> | undefined;
    if (entityDelta.componentStates) {
        for (const [name, value] of entityDelta.componentStates) {
            if (canApplyComponentUpdate(name, entity, context)) {
                (componentStates ??= new Map()).set(name, value);
            }
        }
    }
    let componentDeltas: Map<string, unknown> | undefined;
    if (entityDelta.componentDeltas) {
        for (const [name, value] of entityDelta.componentDeltas) {
            if (canApplyComponentUpdate(name, entity, context)) {
                (componentDeltas ??= new Map()).set(name, value);
            }
        }
    }
    let removeComponents: Set<string> | undefined;
    if (entityDelta.removeComponents) {
        for (const name of entityDelta.removeComponents) {
            if (canApplyComponentRemoval(name, context)) {
                (removeComponents ??= new Set()).add(name);
            }
        }
    }
    if (!componentStates && !componentDeltas && !removeComponents) {
        return undefined;
    }
    const filtered: EntityDelta = {};
    if (componentStates) filtered.componentStates = componentStates;
    if (componentDeltas) filtered.componentDeltas = componentDeltas;
    if (removeComponents) filtered.removeComponents = removeComponents;
    return filtered;
}

function filterEncodedEntity(
    encodedEntity: EncodedEntity,
    localUuid: string,
    isAdmin: boolean,
    owner: string,
): EncodedEntity {
    return {
        ...encodedEntity,
        components: encodedEntity.components
            .filter(([name]) =>
                canSendFullState(name, localUuid, isAdmin, owner))
            .map(([name, value]) => [
                name,
                name === MovementStateComponent.name
                    ? quantizeEncodedMovement(value)
                    : value,
            ] as [string, unknown]),
    };
}

function projectEncodedEntityForPeer(
    encodedEntity: EncodedEntity,
    owner: string,
    recipient: string,
    sourceEntity: Entity | undefined,
    recipientEntity: Entity | undefined,
): EncodedEntity {
    if (recipient === owner) {
        return encodedEntity;
    }
    let changed = false;
    const context: ReplicationPeerContext = { owner, recipient, sourceEntity, recipientEntity };
    const components = encodedEntity.components.map(([name, value]) => {
        const project = policyFor(name).projectStateForPeer;
        if (!project) {
            return [name, value] as [string, unknown];
        }
        const projected = project(value, context);
        if (projected !== value) {
            changed = true;
        }
        return [name, projected] as [string, unknown];
    });
    return changed ? { ...encodedEntity, components } : encodedEntity;
}

function projectEntityDeltaForPeer(
    entityDelta: EntityDelta,
    owner: string,
    recipient: string,
    sourceEntity: Entity | undefined,
    recipientEntity: Entity | undefined,
): EntityDelta | undefined {
    if (recipient === owner) {
        return entityDelta;
    }
    const context: ReplicationPeerContext = { owner, recipient, sourceEntity, recipientEntity };
    let changed = false;

    let componentStates = entityDelta.componentStates;
    if (componentStates && componentStates.size > 0) {
        for (const [name, value] of componentStates) {
            const project = policyFor(name).projectStateForPeer;
            if (!project) continue;
            const projected = project(value, context);
            if (projected !== value) {
                if (!changed) {
                    componentStates = new Map(componentStates);
                    changed = true;
                }
                componentStates.set(name, projected);
            }
        }
    }

    let componentDeltas = entityDelta.componentDeltas;
    if (componentDeltas && componentDeltas.size > 0) {
        for (const [name, value] of componentDeltas) {
            const filterDelta = policyFor(name).filterDeltaForPeer;
            if (!filterDelta) continue;
            const filtered = filterDelta(value, context);
            if (filtered !== value) {
                if (componentDeltas === entityDelta.componentDeltas) {
                    componentDeltas = new Map(componentDeltas);
                }
                changed = true;
                if (filtered === undefined) {
                    componentDeltas.delete(name);
                } else {
                    componentDeltas.set(name, filtered);
                }
            }
        }
    }

    if (!changed) {
        return entityDelta;
    }
    const result: EntityDelta = {};
    if (componentStates && componentStates.size > 0) {
        result.componentStates = componentStates;
    }
    if (componentDeltas && componentDeltas.size > 0) {
        result.componentDeltas = componentDeltas;
    }
    if (entityDelta.removeComponents && entityDelta.removeComponents.size > 0) {
        result.removeComponents = entityDelta.removeComponents;
    }
    return Object.keys(result).length > 0 ? result : undefined;
}

function roundQuantum(value: number, quantum: number): number {
    if (!Number.isFinite(value)) {
        return value;
    }
    const rounded = Math.round(value / quantum) * quantum;
    return Object.is(rounded, -0) ? 0 : rounded;
}

function quantizeEncodedMovement(value: unknown): unknown {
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

/**
 * Whether the server forwards an accepted owner change of this component to
 * observers verbatim. Owner-authored state (`owning-client`, and plain
 * `entity-owner` components) must be relayed now that clients talk only to
 * the server. Components with a merge policy or snapshot relay are excluded:
 * the server's merged result, not the owner's raw edit, is what observers
 * should see.
 */
function relaysOwnerEditVerbatim(componentName: string): boolean {
    const policy = policyFor(componentName);
    if (policy.relay === false || policy.relayOwnerChanges
        || policy.merge !== undefined) {
        return false;
    }
    return policy.authority === 'owning-client'
        || policy.authority === 'entity-owner';
}

function owningClientDelta(
    entityDelta: EntityDelta,
    entity: Entity,
    serializer: Serializer,
): EntityDelta | undefined {
    let componentStates: Map<string, unknown> | undefined;
    if (entityDelta.componentStates) {
        for (const [name, value] of entityDelta.componentStates) {
            if (relaysOwnerEditVerbatim(name)) {
                (componentStates ??= new Map()).set(name, value);
            }
        }
    }
    let componentDeltas: Map<string, unknown> | undefined;
    if (entityDelta.componentDeltas) {
        for (const [name, value] of entityDelta.componentDeltas) {
            if (relaysOwnerEditVerbatim(name)) {
                (componentDeltas ??= new Map()).set(name, value);
            }
        }
    }
    let removeComponents: Set<string> | undefined;
    if (entityDelta.removeComponents) {
        for (const name of entityDelta.removeComponents) {
            if (relaysOwnerEditVerbatim(name)) {
                (removeComponents ??= new Set()).add(name);
            }
        }
    }

    const maybeRelaySnapshot = (componentName: string) => {
        if (!policyFor(componentName).relayOwnerChanges) {
            return;
        }
        const component = serializer.componentsByName.get(componentName);
        if (!component || !entity.components.has(component)) {
            return;
        }
        const encoded = encodeComponentSnapshot(
            serializer,
            component,
            entity.components.get(component),
        );
        if (encoded === undefined) {
            return;
        }
        (componentStates ??= new Map()).set(componentName, encoded);
    };
    if (entityDelta.componentStates) {
        for (const componentName of entityDelta.componentStates.keys()) {
            maybeRelaySnapshot(componentName);
        }
    }
    if (entityDelta.componentDeltas) {
        for (const componentName of entityDelta.componentDeltas.keys()) {
            if (!entityDelta.componentStates?.has(componentName)) {
                maybeRelaySnapshot(componentName);
            }
        }
    }
    if (!componentStates && !componentDeltas && !removeComponents) {
        return undefined;
    }
    const filtered: EntityDelta = {};
    if (componentStates) filtered.componentStates = componentStates;
    if (componentDeltas) filtered.componentDeltas = componentDeltas;
    if (removeComponents) filtered.removeComponents = removeComponents;
    return filtered;
}

function mergeEntityDeltas(
    first: EntityDelta,
    second: EntityDelta,
): EntityDelta {
    const merged: EntityDelta = {};
    if (first.componentStates || second.componentStates) {
        const componentStates = new Map<string, unknown>(first.componentStates);
        if (second.componentStates) {
            for (const [k, v] of second.componentStates) {
                componentStates.set(k, v);
            }
        }
        if (componentStates.size > 0) {
            merged.componentStates = componentStates;
        }
    }
    if (first.componentDeltas || second.componentDeltas) {
        const componentDeltas = new Map<string, unknown>(first.componentDeltas);
        if (second.componentDeltas) {
            for (const [k, v] of second.componentDeltas) {
                componentDeltas.set(k, v);
            }
        }
        if (componentDeltas.size > 0) {
            merged.componentDeltas = componentDeltas;
        }
    }
    if (first.removeComponents || second.removeComponents) {
        const removeComponents = new Set<string>(first.removeComponents);
        if (second.removeComponents) {
            for (const k of second.removeComponents) {
                removeComponents.add(k);
            }
        }
        if (removeComponents.size > 0) {
            merged.removeComponents = removeComponents;
        }
    }
    return merged;
}

function containsMovementState(entityDelta: EntityDelta): boolean {
    return entityDelta.componentStates?.has(MovementStateComponent.name)
        || entityDelta.componentDeltas?.has(MovementStateComponent.name)
        || false;
}

function canApplyMovementInbound(
    source: string,
    peerIsAdmin: boolean,
    localIsAdmin: boolean,
    localUuid: string,
    owner: string,
): boolean {
    if (peerIsAdmin) {
        // The local owner remains authoritative for its own presentation.
        return owner !== localUuid;
    }
    // Client movement is accepted by the server, not directly by observers.
    return localIsAdmin && source === owner;
}

function separateMovementSnapshot(
    entityDelta: EntityDelta,
    entity: Entity,
): {
    delta: EntityDelta | undefined;
    movement: MovementState | undefined;
} {
    const encodedMovement = entityDelta.componentStates
        ?.get(MovementStateComponent.name)
        ?? entityDelta.componentDeltas?.get(MovementStateComponent.name);
    let movement: MovementState | undefined;
    if (encodedMovement !== undefined) {
        const decodedState = MovementState.decode(encodedMovement);
        if (!isLeft(decodedState)) {
            movement = decodedState.right;
        } else {
            const decodedDelta = MovementStateDelta.decode(encodedMovement);
            const base = entity.components
                .get(RemoteMovementPresentationComponent)
                ?.snapshots.at(-1)?.state
                ?? entity.components.get(MovementStateComponent);
            if (!isLeft(decodedDelta) && base) {
                movement = copyMovementState(base);
                applyMovementStateDelta(movement, decodedDelta.right);
            }
        }
    }

    return {
        delta: withoutMovement(entityDelta),
        movement,
    };
}

function filterOutboundDelta(
    entityDelta: EntityDelta,
    localUuid: string,
    isAdmin: boolean,
    owner: string,
): EntityDelta | undefined {
    let componentStates: Map<string, unknown> | undefined;
    if (entityDelta.componentStates) {
        for (const [name, value] of entityDelta.componentStates) {
            if (canSendOutbound(name, localUuid, isAdmin, owner)) {
                (componentStates ??= new Map()).set(
                    name,
                    name === MovementStateComponent.name
                        ? quantizeEncodedMovement(value)
                        : value,
                );
            }
        }
    }
    let componentDeltas: Map<string, unknown> | undefined;
    if (entityDelta.componentDeltas) {
        for (const [name, value] of entityDelta.componentDeltas) {
            if (canSendOutbound(name, localUuid, isAdmin, owner)) {
                (componentDeltas ??= new Map()).set(name, value);
            }
        }
    }
    let removeComponents: Set<string> | undefined;
    if (entityDelta.removeComponents) {
        for (const name of entityDelta.removeComponents) {
            if (canSendOutbound(name, localUuid, isAdmin, owner)) {
                (removeComponents ??= new Set()).add(name);
            }
        }
    }
    if (!componentStates && !componentDeltas && !removeComponents) {
        return undefined;
    }
    const filtered: EntityDelta = {};
    if (componentStates) filtered.componentStates = componentStates;
    if (componentDeltas) filtered.componentDeltas = componentDeltas;
    if (removeComponents) filtered.removeComponents = removeComponents;
    return filtered;
}

function sanitizeInboundEntity(
    entity: Entity,
    source: string,
    peerIsAdmin: boolean,
    localUuid: string,
    localIsAdmin: boolean,
    hasExistingEntity: boolean,
): Entity {
    const owner = entity.components.get(MultiplayerData)?.owner ?? '';
    for (const component of [...entity.components.keys()]) {
        if (!canApplyInbound(
            component.name, source, peerIsAdmin, localUuid, owner)) {
            // An owning-client component is retained on first creation: there
            // is no local state to preserve yet. local-only and server-owned
            // components still follow their policy on every full-state path
            // unless explicit initial owner state is accepted.
            if (policyFor(component.name).authority !== 'owning-client'
                && !(!hasExistingEntity && policyFor(component.name).acceptInitialOwnerState === true)) {
                entity.components.delete(component);
            }
        } else if (!hasExistingEntity
            && isOwnerToServer(mergeContext(
                source, peerIsAdmin, localUuid, localIsAdmin, owner))
            && policyFor(component.name).acceptInitialOwnerState === false) {
            entity.components.delete(component);
        }
    }
    return entity;
}

function mergeInboundState(
    localEntity: Entity,
    remoteEntity: Entity,
    source: string,
    peerIsAdmin: boolean,
    localUuid: string,
    localIsAdmin: boolean,
    serializer?: Serializer,
    world?: World,
): Entity {
    const owner = localEntity.components.get(MultiplayerData)?.owner
        ?? remoteEntity.components.get(MultiplayerData)?.owner
        ?? '';
    const context = mergeContext(
        source, peerIsAdmin, localUuid, localIsAdmin, owner, localEntity, world);
    for (const [component, data] of remoteEntity.components) {
        if (canApplyInbound(
            component.name, source, peerIsAdmin, localUuid, owner)) {
            const policy = policyFor(component.name);
            const localData = localEntity.components.get(component);
            const merged = localData !== undefined && policy.merge
                ? policy.merge(localData, data, context)
                : data;
            if (localData !== undefined && Object.is(localData, merged)) {
                continue;
            }
            localEntity.components.set(component, merged);
        }
    }
    for (const component of [...localEntity.components.keys()]) {
        if (!remoteEntity.components.has(component)
            && (!serializer || serializer.componentTypes.has(component))
            && canApplyComponentRemoval(component.name, context)) {
            localEntity.components.delete(component);
        }
    }
    return localEntity;
}

function withoutMovement(entityDelta: EntityDelta): EntityDelta | undefined {
    const states = entityDelta.componentStates;
    const deltas = entityDelta.componentDeltas;
    const removes = entityDelta.removeComponents;
    const hasStateMove = states?.has(MovementStateComponent.name) ?? false;
    const hasDeltaMove = deltas?.has(MovementStateComponent.name) ?? false;
    if (!hasStateMove && !hasDeltaMove) {
        return entityDelta;
    }
    let componentStates: Map<string, unknown> | undefined;
    if (states) {
        if (!hasStateMove) {
            if (states.size > 0) componentStates = states;
        } else if (states.size > 1) {
            componentStates = new Map(states);
            componentStates.delete(MovementStateComponent.name);
        }
    }
    let componentDeltas: Map<string, unknown> | undefined;
    if (deltas) {
        if (!hasDeltaMove) {
            if (deltas.size > 0) componentDeltas = deltas;
        } else if (deltas.size > 1) {
            componentDeltas = new Map(deltas);
            componentDeltas.delete(MovementStateComponent.name);
        }
    }
    const removeComponents = removes && removes.size > 0 ? removes : undefined;
    if (!componentStates && !componentDeltas && !removeComponents) {
        return undefined;
    }
    const filtered: EntityDelta = {};
    if (componentStates) filtered.componentStates = componentStates;
    if (componentDeltas) filtered.componentDeltas = componentDeltas;
    if (removeComponents) filtered.removeComponents = removeComponents;
    return filtered;
}

export function multiplayer(communicator: Communicator,
    warn: (message: string) => void = console.warn,
    options: MultiplayerOptions = {}): Plugin {
    const MultiplayerQuery = new Query([UUID, GetEntity, MultiplayerData] as const);
    const lastMovementSnapshotAt = new Map<string, number>();
    const lastMovementWireState = new Map<string, MovementState>();
    const nextMovementSequenceByEntity = new Map<string, number>();
    const latestInboundMovement = new Map<string, {
        source: string;
        peerIsAdmin: boolean;
        sequence?: number;
        sourceTime?: number;
    }>();
    const networkTiming = new NetworkTiming();

    const lastOwnerMovementTime = new Map<string, { source: string; at: number }>();
    const lastClockReplyAt = new Map<string, number>();
    const interestedEntitiesByPeer = new Map<string, Set<string>>();
    const deferredOwnerClientIntent = new Map<string, Map<string, unknown>>();
    const movementSnapshotIntervalMs = MOVEMENT_SNAPSHOT_INTERVAL_MS;

    // Client: own ships predicted from input. Sequence numbers are per
    // entity and keep counting across prediction sessions.
    const commandSeqs = new Map<string, number>();
    let lastInputSendAt = -Infinity;
    const predictions = new Map<string, {
        entity: Entity; prediction: ClientPrediction; driver: MovementDriver;
    }>();
    const predictionFallbackUntil = new Map<string, number>();
    // Server: player ships driven by their owner's commands.
    const inputQueues = new Map<string, {
        entity: Entity; queue: ServerCommandQueue; driver: MovementDriver;
        lastAckAt: number;
    }>();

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

    let messageSubscription: { unsubscribe(): void } | undefined;
    let peerLeaveSubscription: { unsubscribe(): void } | undefined;
    let connectionSubscription: { unsubscribe(): void } | undefined;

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

    const encodedDraftComponentHashCache = new WeakMap<object, Map<Component<unknown>, number>>();

    /**
     * Hash of the server-authored replicated state of `entity`, computed the
     * same way on the server and on a non-owning client. Components that the
     * receiver does not accept from the server (owner-authored state it
     * keeps locally, local-only presentation) and the movement stream are
     * excluded, so only genuine divergence triggers a resync.
     */
    function replicatedStateHash(serializer: Serializer, entity: Entity,
        owner: string, receiver: string): number | undefined {
        const names: string[] = [];
        const hashes: number[] = [];
        for (const [component, data] of entity.components) {
            const name = component.name;
            if (name === MovementStateComponent.name
                || UNHASHED_COMPONENTS.has(name)) {
                continue;
            }
            const policy = policyFor(name);
            if (policy.authority === 'local-only'
                || policy.authority === 'owning-client'
                || policy.merge !== undefined
                || !canApplyInbound(name, 'server', true, receiver, owner)) {
                continue;
            }
            const componentType = serializer.componentTypes.get(component);
            if (!componentType) {
                continue;
            }
            try {
                let compHash: number;
                if (isDraft(data)) {
                    if (!isImmerDraftModified(data)) {
                        const orig = original(data);
                        if (orig && typeof orig === 'object') {
                            let byComp = encodedDraftComponentHashCache.get(orig);
                            let cached = byComp?.get(component);
                            if (cached === undefined) {
                                cached = hashStableValueInto(
                                    FNV_OFFSET_BASIS,
                                    componentType.encode(orig),
                                ) >>> 0;
                                if (!byComp) {
                                    byComp = new Map();
                                    encodedDraftComponentHashCache.set(orig, byComp);
                                }
                                byComp.set(component, cached);
                            }
                            compHash = cached;
                        } else {
                            compHash = hashStableValueInto(
                                FNV_OFFSET_BASIS,
                                componentType.encode(current(data)),
                            ) >>> 0;
                        }
                    } else {
                        compHash = hashStableValueInto(
                            FNV_OFFSET_BASIS,
                            componentType.encode(current(data)),
                        ) >>> 0;
                    }
                } else {
                    compHash = hashStableValueInto(
                        FNV_OFFSET_BASIS,
                        componentType.encode(data),
                    ) >>> 0;
                }
                names.push(name);
                hashes.push(compHash);
            } catch {
                return undefined;
            }
        }
        const n = names.length;
        // Insertion sort small array (typically 5-15 components) in place.
        for (let i = 1; i < n; i++) {
            const keyName = names[i];
            const keyHash = hashes[i];
            let j = i - 1;
            while (j >= 0 && names[j] > keyName) {
                names[j + 1] = names[j];
                hashes[j + 1] = hashes[j];
                j--;
            }
            names[j + 1] = keyName;
            hashes[j + 1] = keyHash;
        }
        let total = FNV_OFFSET_BASIS;
        for (let i = 0; i < n; i++) {
            if (i > 0) total = hashCharCode(total, 124 /* | */);
            total = hashRawStringInto(total, names[i]);
            total = hashCharCode(total, 61 /* = */);
            const h = hashes[i];
            total = hashCharCode(total, h & 0xff);
            total = hashCharCode(total, (h >>> 8) & 0xff);
            total = hashCharCode(total, (h >>> 16) & 0xff);
            total = hashCharCode(total, (h >>> 24) & 0xff);
        }
        return total >>> 0;
    }

    const lastStateHashAt = new Map<string, number>();
    /** Client: when each entity's hash first stopped matching. */
    const hashMismatchSince = new Map<string, number>();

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

    const relayedDeltas = new Map<string, EntityDelta>();
    const relayedStates = new Map<string, EncodedEntity>();
    const movementTimestamps = new Map<string, number>();
    const movementSequences = new Map<string, number>();
    const relayedChat: ChatMessageEntry[] = [];
    const added = new Map<string, string>();
    const removed = new Set<string>();
    const localIntentComponentChanges = new Map<string, Set<string>>();
    const fullStateRequests = new DefaultMap<string, Set<string>>(() => new Set());
    const INITIAL_STATE_RETRY_MS = 500;
    let lastInitialStateRequestAt = -Infinity;
    const inboundMultiplayerSystem = new System({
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
                        lastInitialStateRequestAt = localTime;
                    }
                }
            } else if (!isAdmin
                && !comms.initialStateReceived
                && communicator.connected.value
                && localTime - lastInitialStateRequestAt >= INITIAL_STATE_RETRY_MS) {
                const admin = randomAdmin();
                if (admin) {
                    sendMessage({
                        requestState: {
                            uuids: new Set(),
                            invert: true,
                        }
                    }, admin);
                    lastInitialStateRequestAt = localTime;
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

            const entityMap = new Map<string, { entity: Entity; data: { owner: string } }>();
            for (let i = 0; i < query.length; i++) {
                const row = query[i];
                entityMap.set(row[0], { entity: row[1], data: row[2] });
            }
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
                    for (const entry of message.chat) {
                        if (isAdmin) {
                            relayedChat.push(entry);
                        } else {
                            if (entry.to === comms.uuid || entry.to === 'all' || entry.from === comms.uuid) {
                                emit(ChatMessageEvent, entry);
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

                // Remove entities
                for (const uuid of message.remove ?? []) {
                    const existing = entityMap.get(uuid);
                    if (!existing) {
                        // Never replicated into this client's interest window,
                        // or already gone locally.
                        continue;
                    }
                    if (existing.data.owner === source || peerIsAdmin) {
                        const removedEntity = existing.entity;
                        if (removedEntity) {
                            deltaMaker.untrack(removedEntity);
                        }
                        entities.delete(uuid);
                        fullStateRequests.delete(uuid);
                        added.delete(uuid);
                        removed.add(uuid);
                        entityMap.delete(uuid);
                        relayedStates.delete(uuid);
                        deferredOwnerClientIntent.delete(uuid);
                        clearMovementLifecycle(uuid);
                    } else {
                        warn(`'${source}' tried to remove ${uuid}`);
                    }
                }

                // Add new entities
                for (const [uuid, encodedEntity] of message.state ?? []) {
                    const maybeEntity = serializer.decode(encodedEntity);
                    if (isLeft(maybeEntity)) {
                        warn(`Failed to decode entity: ${maybeEntity.left}`);
                        continue;
                    }
                    const decodedEntity = maybeEntity.right;
                    const existingEntry = entityMap.get(uuid);
                    if (existingEntry
                        && existingEntry.data.owner !== source
                        && !peerIsAdmin) {
                        warn(`'${source}' tried to replace existing entity '${uuid}'`);
                        continue;
                    }
                    if (!existingEntry) {
                        clearMovementLifecycle(uuid);
                    }
                    const decodedOwnerBeforeSanitize = decodedEntity.components
                        .get(MultiplayerData)?.owner ?? '';
                    if (!existingEntry
                        && isAdmin
                        && !peerIsAdmin
                        && decodedOwnerBeforeSanitize === source) {
                        const initialClientIntents =
                            captureEntityClientIntents(decodedEntity);
                        if (initialClientIntents) {
                            deferredOwnerClientIntent.set(
                                uuid, initialClientIntents);
                        }
                    }
                    sanitizeInboundEntity(
                        decodedEntity,
                        source,
                        peerIsAdmin,
                        comms.uuid,
                        isAdmin,
                        existingEntry !== undefined,
                    );
                    const decodedOwner = decodedEntity.components
                        .get(MultiplayerData)?.owner ?? '';
                    const decodedMovement = decodedEntity.components
                        .get(MovementStateComponent);
                    const movementCanApply = decodedMovement !== undefined
                        && canApplyMovementInbound(
                            source,
                            peerIsAdmin,
                            isAdmin,
                            comms.uuid!,
                            decodedOwner,
                        );
                    const movement = decodedMovement
                        ? movementMetadata(source, uuid, message)
                        : undefined;
                    const movementAccepted = movementCanApply
                        && movement !== undefined
                        && acceptMovement(
                            uuid,
                            source,
                            peerIsAdmin,
                            movement.sequence,
                            movement.sourceTime,
                        );
                    if (decodedMovement && (!movementCanApply
                        || !movementAccepted)) {
                        // Preserve an existing authoritative basis while
                        // dropping stale or out-of-path movement updates.
                        const existingMovement = existingEntry?.entity
                            .components.get(MovementStateComponent);
                        const presentationMovement = existingEntry?.entity
                            .components.get(RemoteMovementPresentationComponent)
                            ?.snapshots.at(-1)?.state;
                        if (existingMovement ?? presentationMovement) {
                            decodedEntity.components.set(
                                MovementStateComponent,
                                existingMovement ?? presentationMovement!,
                            );
                        } else if (!(peerIsAdmin
                            && decodedOwner === comms.uuid
                            && existingEntry === undefined)) {
                            // A first server state may be the only basis for
                            // a local owner that is still being restored.
                            decodedEntity.components.delete(
                                MovementStateComponent);
                        }
                    }
                    const remoteMovement = peerIsAdmin
                        && decodedOwner !== comms.uuid
                        && movementCanApply
                        && decodedMovement !== undefined;
                    const preserveClientState: boolean = peerIsAdmin
                        && existingEntry?.data.owner === comms.uuid;
                    const preserveRemotePresentation = remoteMovement
                        && existingEntry !== undefined;
                    const preservePolicyState = existingEntry !== undefined
                        && [
                            ...existingEntry.entity.components.keys(),
                            ...decodedEntity.components.keys(),
                        ].some(component =>
                            policyFor(component.name).merge !== undefined);
                    if (preserveRemotePresentation) {
                        // Keep the interpolated presentation state. The
                        // authoritative state is queued below instead of being
                        // installed as a delayed visible position.
                        const existingMovement = existingEntry!.entity
                            .components.get(MovementStateComponent);
                        if (existingMovement) {
                            decodedEntity.components.set(
                                MovementStateComponent, existingMovement);
                        }
                    }
                    const preserveExistingEntity = preserveClientState
                        || preserveRemotePresentation
                        || preservePolicyState;
                    let entity: Entity;
                    if (preserveExistingEntity) {
                        entity = existingEntry!.entity;
                        const localClientIntents = preserveClientState
                            ? captureEntityClientIntents(entity)
                            : undefined;
                        deltaMaker.applyRemoteUpdate(entity, () => {
                            mergeInboundState(
                                entity,
                                decodedEntity,
                                source,
                                peerIsAdmin,
                                comms.uuid!,
                                isAdmin,
                                serializer,
                                world,
                            );
                        });
                        // The merge policy handles full states. Reapply the
                        // live intent after DeltaMaker replays any pending
                        // local deltas, too.
                        restoreEntityClientIntents(entity, localClientIntents);
                    } else {
                        entity = decodedEntity;
                    }
                    if (remoteMovement && decodedMovement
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
                        recordRemoteGuidance(entity, decodedMovement, source, movement.sourceTime, movement.sequence);
                        presentation.clock = networkTiming.clock(source);
                        queueRemoteMovementSnapshot(
                            presentation,
                            decodedMovement,
                            movement.sourceTime ?? localTime - networkTiming.clock(source).offset,
                            movement.sequence,
                        );
                    }
                    if (decodedMovement && movementAccepted) {
                        rememberOwnerMovement(
                            uuid, decodedMovement, source, decodedOwner, movement?.sourceTime);
                    }

                    const multiplayerData = entity.components.get(MultiplayerData);
                    if (!multiplayerData) {
                        warn(`New entity '${uuid}' missing MultiplayerData`);
                        continue;
                    }
                    if (!preserveExistingEntity) {
                        deltaMaker.untrack(
                            entityMap.get(uuid)?.entity ?? entity,
                        );
                        entities.set(uuid, entity);
                    }
                    added.set(uuid, multiplayerData.owner);
                    removed.delete(uuid);

                    // Add the newly added entity to the entityMap so we don't
                    // accidentally request its state in `apply deltas`.
                    const handle = entities.get(uuid)!;
                    entityMap.set(uuid, { entity: handle, data: multiplayerData });

                    if (isAdmin && !peerIsAdmin
                        && multiplayerData.owner === source) {
                        // Forward the authoritative basis for a newly seen
                        // client-owned entity. Its movement metadata is
                        // restamped below just like a delta relay.
                        relayedStates.set(uuid, encodeReplicatedEntity(
                            entity, uuid, multiplayerData.owner));
                        if (entity.components.has(MovementStateComponent)) {
                            markMovement(uuid, movementTimestamp(uuid, localTime));
                        }
                    }

                    // If the new entity is owned by us, emit that fact.
                    if (multiplayerData.owner === comms.uuid) {
                        emit(NewOwnedEntityEvent, uuid);
                    }
                }

                // Set UUIDs
                if (message.ownedUuids) {
                    comms.ownedUuids = new Set(message.ownedUuids);
                }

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
                        const movementCanApply = delta !== undefined
                            && containsMovementState(delta)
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
                            deltaMaker.applyRemoteDelta(
                                entity,
                                delta,
                                (component, local, remote) => {
                                    const merge = policyFor(
                                        component.name).merge;
                                    return merge
                                        ? merge(local, remote, context)
                                        : remote;
                                },
                            );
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
                            || !entry.entity.components.has(MovementPhysicsComponent)) {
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
                } catch (error) {
                    warn(`Error processing inbound message from '${source}': ${error}`);
                }
            }
            // Choose, per owned ship, between input prediction and the
            // owner-authored pose path. This runs before MovementSystem.
            if (!isAdmin) {
                const peers = communicator.peers.current.value;
                const serverPresent = [...comms.admins].some(admin =>
                    admin !== comms.uuid && peers.has(admin));
                for (const [uuid, { entity, data }] of entityMap) {
                    const want = options.inputPrediction === true
                        && serverPresent
                        && data.owner === comms.uuid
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
                for (const uuid of [...predictions.keys()]) {
                    if (!entityMap.has(uuid)) stopPrediction(uuid);
                }
            }

            // Compare server state hashes with what this client now holds.
            // Every delta sent before a hash was in the same or an earlier
            // packet on this ordered channel, so a persisting mismatch means
            // a delta was lost or misapplied.
            if (!isAdmin) {
                const seenHashes = new Set<string>();
                for (const { source, message } of incomingMessages) {
                    if (!comms.admins.has(source) || !message.stateHashes) {
                        continue;
                    }
                    for (const [uuid, hash] of message.stateHashes) {
                        seenHashes.add(uuid);
                        const entry = entityMap.get(uuid);
                        if (!entry) {
                            continue;
                        }
                        const owner = entry.entity.components
                            .get(MultiplayerData)?.owner ?? '';
                        if (owner === comms.uuid) {
                            continue;
                        }
                        const local = replicatedStateHash(
                            serializer, entry.entity, owner, comms.uuid);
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
            networkTiming.advance(localTime);
            for (const peer of communicator.peers.current.value) {
                if (peer === comms.uuid || (!isAdmin && !comms.admins.has(peer))) continue;
                const probe = networkTiming.clock(peer).probe(localTime);
                if (probe) sendMessage({ clockProbe: probe }, peer);
            }

            if (fullStateRequests.size > 0) {
                // Request state from a (maybe) trusted source
                for (const [source, uuids] of fullStateRequests) {
                    sendMessage({
                        requestState: {
                            uuids, invert: false,
                        }
                    }, source);
                }
            }
        },
    });

    const outboundMultiplayerSystem = new System({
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

            const encodedDeltaCache = new Map<EntityDelta, Record<string, unknown>>();
            function sendMessage(message: Message,
                destination?: string | Set<string>) {
                communicator.sendMessage(
                    encodeMessageFast(message, localTime, encodedDeltaCache),
                    destination,
                );
            }

            const entityMap = new Map<string, { entity: Entity; data: { owner: string } }>();
            for (let i = 0; i < query.length; i++) {
                const row = query[i];
                entityMap.set(row[0], { entity: row[1], data: row[2] });
            }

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
                if (!entityMap.has(uuid) && !removed.has(uuid)) {
                    clearMovementLifecycle(uuid);
                    if (prevOwner === comms.uuid || isAdmin) {
                        remove.push(uuid);
                    }
                }
            }
            // Update the set of last seen entities in-place.
            const nextLastEntities = new Map<string, string>();
            for (const [uuid, val] of entityMap) {
                nextLastEntities.set(uuid, val.entity.components.get(MultiplayerData)!.owner);
            }
            for (const [uuid, owner] of added) {
                nextLastEntities.set(uuid, owner);
            }
            comms.lastEntities = nextLastEntities;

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
            let ownedUuids: string[] = [];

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
            const ownedEntities = new Set<Entity>();
            const inputs = new Map<string, MovementCommand[]>();
            const playerCentresX: number[] = [];
            const playerCentresY: number[] = [];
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
                    if (localTime - lastInputSendAt >= INPUT_SEND_INTERVAL_MS) {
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
                        state: copyMovementState(
                            isDraft(movement) ? current(movement) : movement),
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
            if (ownedUuids.length > 0) {
                changes.ownedUuids = ownedUuids;
                send = true;
            }
            if (inputs.size > 0) {
                changes.inputs = inputs;
                lastInputSendAt = localTime;
                send = true;
            }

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

    function build(world: World) {
        world.addPlugin(DeltaPlugin);
        world.addPhase(InboundMultiplayerPhase);
        world.addPhase(MultiplayerPhase);
        world.resources.set(CommunicatorResource, communicator);
        world.resources.set(NetworkTimingResource, networkTiming);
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
            ownedUuids: new Set<string>(),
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
            for (const uuid of [...predictions.keys()]) stopPrediction(uuid);
            for (const peer of [...networkTiming.clocks.keys()]) networkTiming.resetPeer(peer);
            lastClockReplyAt.clear();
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
            networkTiming.resetPeer(peer);
            lastClockReplyAt.delete(peer);
            lastStateHashAt.delete(peer);
            if (peer === 'server') {
                const serverClock = world.resources.get(ServerClockOffsetResource);
                if (serverClock) {
                    serverClock.offset = 0;
                }
            }
            interestedEntitiesByPeer.delete(peer);
            for (const [uuid, movement] of [...latestInboundMovement]) {
                if (movement.source === peer) {
                    latestInboundMovement.delete(uuid);
                }
            }
            for (const [uuid, entity] of [...world.entities]) {
                if (entity.components.get(MultiplayerData)?.owner === peer) {
                    world.entities.delete(uuid);
                    clearMovementLifecycle(uuid);
                }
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
            world.removeSystem(inboundMultiplayerSystem);
            world.removeSystem(outboundMultiplayerSystem);
            world.removeSystem(MessageSystem);
        },
    }
}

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

