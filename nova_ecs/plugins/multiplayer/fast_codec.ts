import { Angle } from '../../datatypes/angle';
import { BOUNDARY, Position } from '../../datatypes/position';
import { Vector } from '../../datatypes/vector';
import { EntityDelta } from '../delta_plugin';
import { EncodedEntity } from '../serializer_plugin';
import { MovementState } from '../movement_plugin';
import { InputAck, MovementCommand } from '../input_prediction';
import { ChatMessageEntry, Message } from './types';

export function encodeEntityDeltaFast(delta: EntityDelta): Record<string, unknown> {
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

export function encodeMovementCommandFast(cmd: MovementCommand): Record<string, unknown> {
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

export function encodeMessageFast(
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

export const inboundMovementScratch: MovementState = {
    position: new Position(0, 0),
    velocity: new Vector(0, 0),
    rotation: new Angle(0),
    turning: 0,
    turnBack: false,
    accelerating: 0,
    turnTo: undefined,
    targetSpeed: undefined,
};

export function decodeMovementStateInto(dst: MovementState, raw: unknown): boolean {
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
export function decodeMessageFast(raw: unknown): Message | undefined {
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
