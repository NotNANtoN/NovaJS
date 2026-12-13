import { MessageType } from './CommunicatorMessage';
import { SocketMessage } from './SocketMessage';

/**
 * Magic header for NovaJS binary wire frames:
 * Byte 0: 0x4e ('N') — distinct from JSON frames which always start with 0x7b ('{').
 * Byte 1: 0x01 (protocol version 1).
 */
export const BINARY_PACKET_MAGIC = 0x4e;
export const BINARY_PACKET_VERSION = 0x01;

const FLAG_HAS_SOURCE = 1 << 0;
const FLAG_HAS_DEST_STRING = 1 << 1;
const FLAG_HAS_DEST_ARRAY = 1 << 2;
const FLAG_HAS_SENT_AT = 1 << 3;
const FLAG_HAS_CLOCK_PROBE = 1 << 4;
const FLAG_HAS_CLOCK_REPLY = 1 << 5;
const FLAG_HAS_INPUTS = 1 << 6;
const FLAG_HAS_SECTION_2 = 1 << 7;

const FLAG2_HAS_INPUT_ACKS = 1 << 0;
const FLAG2_HAS_DELTAS = 1 << 1;
const FLAG2_HAS_MOVEMENT_TIMESTAMPS = 1 << 2;
const FLAG2_HAS_MOVEMENT_SEQUENCES = 1 << 3;
const FLAG2_HAS_STATE_HASHES = 1 << 4;
const FLAG2_TS_SAME_AS_SENT_AT = 1 << 5;
const FLAG2_HAS_MIXED_DELTAS = 1 << 6;

const MOVE_HAS_POSITION = 1 << 0;
const MOVE_HAS_VELOCITY = 1 << 1;
const MOVE_HAS_ROTATION = 1 << 2;
const MOVE_HAS_TURNING = 1 << 3;
const MOVE_HAS_TURN_BACK = 1 << 4;
const MOVE_HAS_ACCELERATING = 1 << 5;
const MOVE_HAS_TURN_TO = 1 << 6;
const MOVE_HAS_TARGET_SPEED = 1 << 7;

const MOVE2_QUANTIZED_POS = 1 << 0;
const MOVE2_QUANTIZED_VEL = 1 << 1;
const MOVE2_QUANTIZED_ROT = 1 << 2;
const MOVE2_COMPACT_CONTROLS = 1 << 3;
const MOVE2_TURN_BACK_VALUE = 1 << 4;
const MOVE2_TURN_TO_KIND_SHIFT = 5; // 2 bits: 0=null, 1=angle, 2=string
const MOVE2_TARGET_SPEED_NULL = 1 << 7;

const COMP_TAG_MOVEMENT = 0;
const COMP_TAG_JSON = 1;
const COMP_TAG_UNDEFINED = 2;

const STD_DT_60HZ_MS = 1000 / 60;

const ALLOWED_EPHEMERAL_KEYS = new Set([
    'sentAt',
    'clockProbe',
    'clockReply',
    'inputs',
    'inputAcks',
    'delta',
    'movementTimestamps',
    'movementSequences',
]);

const ALLOWED_BINARY_KEYS = new Set([
    'sentAt',
    'clockProbe',
    'clockReply',
    'inputs',
    'inputAcks',
    'delta',
    'movementTimestamps',
    'movementSequences',
    'stateHashes',
]);

const textEncoder = new TextEncoder();
const textDecoder = new TextDecoder();

const HEX_BYTES: string[] = new Array(256);
for (let i = 0; i < 256; i++) {
    HEX_BYTES[i] = i.toString(16).padStart(2, '0');
}

function parseHexNibbleLower(code: number): number {
    if (code >= 48 && code <= 57) return code - 48;       // '0'-'9'
    if (code >= 97 && code <= 102) return code - 87;      // 'a'-'f'
    return -1;
}

const uuidScratch = new Uint8Array(16);
const asciiScratch: number[] = [];

function tryParseLowerUuid(s: string, out: Uint8Array): boolean {
    if (s.length !== 36
        || s.charCodeAt(8) !== 45
        || s.charCodeAt(13) !== 45
        || s.charCodeAt(18) !== 45
        || s.charCodeAt(23) !== 45) {
        return false;
    }
    let outIdx = 0;
    for (let i = 0; i < 36;) {
        if (i === 8 || i === 13 || i === 18 || i === 23) {
            i++;
            continue;
        }
        const hi = parseHexNibbleLower(s.charCodeAt(i));
        const lo = parseHexNibbleLower(s.charCodeAt(i + 1));
        if (hi < 0 || lo < 0) return false;
        out[outIdx++] = (hi << 4) | lo;
        i += 2;
    }
    return true;
}

class BinaryWriter {
    private buffer: ArrayBuffer;
    private view: DataView;
    private bytes: Uint8Array;
    offset = 0;
    readonly stringIndices = new Map<string, number>();
    readonly strings: string[] = [];

    constructor(initialCapacity = 4096) {
        this.buffer = new ArrayBuffer(initialCapacity);
        this.view = new DataView(this.buffer);
        this.bytes = new Uint8Array(this.buffer);
    }

    reset(): void {
        this.offset = 0;
        this.strings.length = 0;
        this.stringIndices.clear();
    }

    internString(value: string): number {
        let index = this.stringIndices.get(value);
        if (index === undefined) {
            index = this.strings.length;
            this.strings.push(value);
            this.stringIndices.set(value, index);
        }
        return index;
    }

    private ensure(extra: number): void {
        const needed = this.offset + extra;
        if (needed <= this.buffer.byteLength) return;
        let nextCap = this.buffer.byteLength * 2;
        while (nextCap < needed) nextCap *= 2;
        const nextBuffer = new ArrayBuffer(nextCap);
        new Uint8Array(nextBuffer).set(this.bytes.subarray(0, this.offset));
        this.buffer = nextBuffer;
        this.view = new DataView(this.buffer);
        this.bytes = new Uint8Array(this.buffer);
    }

    writeU8(value: number): void {
        this.ensure(1);
        this.bytes[this.offset++] = value & 0xff;
    }

    writeU32(value: number): void {
        this.ensure(4);
        this.view.setUint32(this.offset, value >>> 0, true);
        this.offset += 4;
    }

    writeVarU32(value: number): void {
        this.ensure(5);
        let v = value >>> 0;
        const bytes = this.bytes;
        let off = this.offset;
        while (v >= 0x80) {
            bytes[off++] = (v & 0x7f) | 0x80;
            v >>>= 7;
        }
        bytes[off++] = v;
        this.offset = off;
    }

    writeVarS32(value: number): void {
        const zz = ((value << 1) ^ (value >> 31)) >>> 0;
        this.writeVarU32(zz);
    }

    writeF64(value: number): void {
        this.ensure(8);
        this.view.setFloat64(this.offset, value, true);
        this.offset += 8;
    }

    writeRawBytes(data: Uint8Array, length = data.byteLength): void {
        this.ensure(length);
        if (length === data.byteLength) {
            this.bytes.set(data, this.offset);
        } else {
            this.bytes.set(data.subarray(0, length), this.offset);
        }
        this.offset += length;
    }

    writeString(s: string): void {
        const len = s.length;
        // Compress standard 36-char lowercase UUID strings into 16 binary bytes (tag=1).
        if (len === 36 && tryParseLowerUuid(s, uuidScratch)) {
            this.writeVarU32(1);
            this.ensure(16);
            this.bytes.set(uuidScratch, this.offset);
            this.offset += 16;
            return;
        }
        // Normal strings use header = (byteLen << 1) | 0.
        let isAscii = true;
        for (let i = 0; i < len; i++) {
            if (s.charCodeAt(i) >= 0x80) {
                isAscii = false;
                break;
            }
        }
        if (isAscii) {
            this.writeVarU32(len * 2);
            this.ensure(len);
            const bytes = this.bytes;
            let off = this.offset;
            for (let i = 0; i < len; i++) {
                bytes[off++] = s.charCodeAt(i);
            }
            this.offset = off;
            return;
        }
        const encoded = textEncoder.encode(s);
        this.writeVarU32(encoded.byteLength * 2);
        this.writeRawBytes(encoded);
    }

    writeStringRef(value: string): void {
        const idx = this.internString(value);
        this.writeVarU32(idx);
    }

    rawSubarray(): Uint8Array {
        return this.bytes.subarray(0, this.offset);
    }

    finish(): Uint8Array {
        return this.bytes.slice(0, this.offset);
    }
}

class BinaryReader {
    private view: DataView;
    private bytes: Uint8Array;
    offset = 0;
    strings: string[] = [];

    constructor(data: ArrayBuffer | ArrayBufferView) {
        if (ArrayBuffer.isView(data)) {
            this.bytes = new Uint8Array(data.buffer, data.byteOffset, data.byteLength);
            this.view = new DataView(data.buffer, data.byteOffset, data.byteLength);
        } else {
            this.bytes = new Uint8Array(data);
            this.view = new DataView(data);
        }
    }

    readU8(): number {
        if (this.offset >= this.bytes.byteLength) {
            throw new RangeError('Unexpected EOF');
        }
        return this.bytes[this.offset++];
    }

    readU32(): number {
        const v = this.view.getUint32(this.offset, true);
        this.offset += 4;
        return v;
    }

    readVarU32(): number {
        const bytes = this.bytes;
        const len = bytes.byteLength;
        let off = this.offset;
        if (off >= len) {
            throw new RangeError('Unexpected EOF in varU32');
        }
        let b = bytes[off++];
        if (b < 0x80) {
            this.offset = off;
            return b;
        }
        let result = b & 0x7f;
        let shift = 7;
        while (true) {
            if (off >= len) {
                throw new RangeError('Unexpected EOF in varU32');
            }
            b = bytes[off++];
            result |= (b & 0x7f) << shift;
            if ((b & 0x80) === 0) {
                this.offset = off;
                return result >>> 0;
            }
            shift += 7;
            if (shift > 28) {
                throw new RangeError('varU32 overflow');
            }
        }
    }

    readVarS32(): number {
        const zz = this.readVarU32();
        return (zz >>> 1) ^ -(zz & 1);
    }

    readF64(): number {
        const v = this.view.getFloat64(this.offset, true);
        this.offset += 8;
        return v;
    }

    readStringRef(): string {
        const idx = this.readVarU32();
        if (idx >= this.strings.length) {
            throw new RangeError('String table index out of bounds');
        }
        return this.strings[idx];
    }

    readRawString(): string {
        const header = this.readVarU32();
        const bytes = this.bytes;
        if (header === 1) {
            const o = this.offset;
            if (o + 16 > bytes.byteLength) {
                throw new RangeError('UUID exceeds packet bounds');
            }
            this.offset = o + 16;
            return HEX_BYTES[bytes[o]]
                + HEX_BYTES[bytes[o + 1]]
                + HEX_BYTES[bytes[o + 2]]
                + HEX_BYTES[bytes[o + 3]]
                + '-'
                + HEX_BYTES[bytes[o + 4]]
                + HEX_BYTES[bytes[o + 5]]
                + '-'
                + HEX_BYTES[bytes[o + 6]]
                + HEX_BYTES[bytes[o + 7]]
                + '-'
                + HEX_BYTES[bytes[o + 8]]
                + HEX_BYTES[bytes[o + 9]]
                + '-'
                + HEX_BYTES[bytes[o + 10]]
                + HEX_BYTES[bytes[o + 11]]
                + HEX_BYTES[bytes[o + 12]]
                + HEX_BYTES[bytes[o + 13]]
                + HEX_BYTES[bytes[o + 14]]
                + HEX_BYTES[bytes[o + 15]];
        }
        if ((header & 1) !== 0) {
            throw new RangeError('Unknown string encoding tag');
        }
        const byteLen = header >>> 1;
        const start = this.offset;
        const end = start + byteLen;
        if (end > bytes.byteLength) {
            throw new RangeError('String length exceeds packet bounds');
        }
        this.offset = end;
        if (byteLen === 0) {
            return '';
        }
        // Fast path for short ASCII strings without per-char concatenation
        if (byteLen <= 64) {
            let isAscii = true;
            for (let i = start; i < end; i++) {
                if (bytes[i] >= 0x80) {
                    isAscii = false;
                    break;
                }
            }
            if (isAscii) {
                asciiScratch.length = byteLen;
                for (let i = 0; i < byteLen; i++) {
                    asciiScratch[i] = bytes[start + i];
                }
                return String.fromCharCode.apply(null, asciiScratch);
            }
        }
        return textDecoder.decode(bytes.subarray(start, end));
    }
}

// Reusable scratch buffers to avoid per-packet ArrayBuffer/DataView/Map allocations
const scratchBodyWriter = new BinaryWriter(4096);
const scratchOutWriter = new BinaryWriter(4096);

function isSafeU32(value: number): boolean {
    return Number.isInteger(value) && value >= 0 && value <= 0xffffffff && !Object.is(value, -0);
}

function isExactQuarter(value: number): boolean {
    if (!Number.isFinite(value) || Object.is(value, -0)) return false;
    const scaled = Math.round(value * 4);
    return scaled >= -0x7fffffff && scaled <= 0x7fffffff && Object.is(scaled * 0.25, value);
}

function isExactTenth(value: number): boolean {
    if (!Number.isFinite(value) || Object.is(value, -0)) return false;
    const scaled = Math.round(value / 0.1);
    return scaled >= -0x7fffffff && scaled <= 0x7fffffff && Object.is(scaled * 0.1, value);
}

function isExactMilliAngle(value: number): boolean {
    if (!Number.isFinite(value) || Object.is(value, -0)) return false;
    const scaled = Math.round(value / 0.001);
    return scaled >= -32767 && scaled <= 32767 && Object.is(scaled * 0.001, value);
}

function encodeSmallIntControl(value: number): number | undefined {
    if (Object.is(value, 0)) return 0;
    if (Object.is(value, 1)) return 1;
    if (Object.is(value, -1)) return 2;
    return undefined;
}

function decodeSmallIntControl(code: number): number {
    if (code === 1) return 1;
    if (code === 2) return -1;
    return 0;
}

interface ExtractedMovementEntry {
    uuid: string;
    section: 'componentStates' | 'componentDeltas';
    movement: Record<string, any>;
}

function isPlainMovementObject(value: unknown): value is Record<string, any> {
    if (typeof value !== 'object' || value === null || Array.isArray(value)) {
        return false;
    }
    const obj = value as Record<string, any>;
    for (const key in obj) {
        if (
            key !== 'position'
            && key !== 'velocity'
            && key !== 'rotation'
            && key !== 'turning'
            && key !== 'turnBack'
            && key !== 'accelerating'
            && key !== 'turnTo'
            && key !== 'targetSpeed'
        ) {
            return false;
        }
    }
    if (obj.position !== undefined) {
        if (
            typeof obj.position !== 'object'
            || obj.position === null
            || typeof obj.position.x !== 'number'
            || typeof obj.position.y !== 'number'
        ) {
            return false;
        }
    }
    if (obj.velocity !== undefined) {
        if (
            typeof obj.velocity !== 'object'
            || obj.velocity === null
            || typeof obj.velocity.x !== 'number'
            || typeof obj.velocity.y !== 'number'
        ) {
            return false;
        }
    }
    if (obj.rotation !== undefined) {
        if (
            typeof obj.rotation !== 'object'
            || obj.rotation === null
            || typeof obj.rotation.angle !== 'number'
        ) {
            return false;
        }
    }
    if (obj.turning !== undefined && typeof obj.turning !== 'number') {
        return false;
    }
    if (obj.turnBack !== undefined && typeof obj.turnBack !== 'boolean') {
        return false;
    }
    if (obj.accelerating !== undefined && typeof obj.accelerating !== 'number') {
        return false;
    }
    if (obj.turnTo !== undefined && obj.turnTo !== null) {
        if (
            typeof obj.turnTo !== 'string'
            && (typeof obj.turnTo !== 'object' || typeof obj.turnTo.angle !== 'number')
        ) {
            return false;
        }
    }
    if (
        obj.targetSpeed !== undefined
        && obj.targetSpeed !== null
        && typeof obj.targetSpeed !== 'number'
    ) {
        return false;
    }
    return true;
}

function extractMovementOnlyDeltas(deltaArray: unknown): ExtractedMovementEntry[] | undefined {
    if (!Array.isArray(deltaArray)) return undefined;
    const out: ExtractedMovementEntry[] = new Array(deltaArray.length);
    for (let i = 0; i < deltaArray.length; i++) {
        const item = deltaArray[i];
        if (!Array.isArray(item) || item.length !== 2 || typeof item[0] !== 'string') {
            return undefined;
        }
        const uuid = item[0];
        const entityDelta = item[1] as Record<string, any>;
        if (typeof entityDelta !== 'object' || entityDelta === null) {
            return undefined;
        }
        for (const key in entityDelta) {
            if (key !== 'componentStates' && key !== 'componentDeltas' && key !== 'removeComponents') {
                return undefined;
            }
        }
        if (Array.isArray(entityDelta.removeComponents) && entityDelta.removeComponents.length > 0) {
            return undefined;
        }
        const states = entityDelta.componentStates;
        const deltas = entityDelta.componentDeltas;
        const hasStates = Array.isArray(states) && states.length > 0;
        const hasDeltas = Array.isArray(deltas) && deltas.length > 0;
        if (hasStates === hasDeltas) {
            return undefined;
        }
        const list = (hasStates ? states : deltas) as unknown[];
        if (list.length !== 1) {
            return undefined;
        }
        const entry = list[0];
        if (
            !Array.isArray(entry)
            || entry.length !== 2
            || entry[0] !== 'MovementState'
            || !isPlainMovementObject(entry[1])
        ) {
            return undefined;
        }
        out[i] = {
            uuid,
            section: hasStates ? 'componentStates' : 'componentDeltas',
            movement: entry[1],
        };
    }
    return out;
}

function isValidMixedDeltas(deltaArray: unknown): deltaArray is Array<[string, Record<string, any>]> {
    if (!Array.isArray(deltaArray)) return false;
    for (let i = 0; i < deltaArray.length; i++) {
        const item = deltaArray[i];
        if (!Array.isArray(item) || item.length !== 2 || typeof item[0] !== 'string') {
            return false;
        }
        const entityDelta = item[1] as Record<string, any>;
        if (typeof entityDelta !== 'object' || entityDelta === null || Array.isArray(entityDelta)) {
            return false;
        }
        for (const key in entityDelta) {
            if (key !== 'componentStates' && key !== 'componentDeltas' && key !== 'removeComponents') {
                return false;
            }
        }
        if (entityDelta.componentStates !== undefined) {
            if (!Array.isArray(entityDelta.componentStates)) return false;
            for (const entry of entityDelta.componentStates) {
                if (!Array.isArray(entry) || entry.length !== 2 || typeof entry[0] !== 'string') {
                    return false;
                }
            }
        }
        if (entityDelta.componentDeltas !== undefined) {
            if (!Array.isArray(entityDelta.componentDeltas)) return false;
            for (const entry of entityDelta.componentDeltas) {
                if (!Array.isArray(entry) || entry.length !== 2 || typeof entry[0] !== 'string') {
                    return false;
                }
            }
        }
        if (entityDelta.removeComponents !== undefined) {
            if (!Array.isArray(entityDelta.removeComponents)) return false;
            for (const name of entityDelta.removeComponents) {
                if (typeof name !== 'string') return false;
            }
        }
    }
    return true;
}

function collectMovementStrings(writer: BinaryWriter, m: Record<string, any>): void {
    if (typeof m.turnTo === 'string') {
        writer.internString(m.turnTo);
    }
}

function writeMovementObject(writer: BinaryWriter, m: Record<string, any>): void {
    let mask = 0;
    let mask2 = 0;
    const hasPos = m.position !== undefined;
    const hasVel = m.velocity !== undefined;
    const hasRot = m.rotation !== undefined;
    const hasTurning = m.turning !== undefined;
    const hasTurnBack = m.turnBack !== undefined;
    const hasAcc = m.accelerating !== undefined;
    const hasTurnTo = 'turnTo' in m && m.turnTo !== undefined;
    const hasTargetSpeed = 'targetSpeed' in m && m.targetSpeed !== undefined;

    if (hasPos) mask |= MOVE_HAS_POSITION;
    if (hasVel) mask |= MOVE_HAS_VELOCITY;
    if (hasRot) mask |= MOVE_HAS_ROTATION;
    if (hasTurning) mask |= MOVE_HAS_TURNING;
    if (hasTurnBack) mask |= MOVE_HAS_TURN_BACK;
    if (hasAcc) mask |= MOVE_HAS_ACCELERATING;
    if (hasTurnTo) mask |= MOVE_HAS_TURN_TO;
    if (hasTargetSpeed) mask |= MOVE_HAS_TARGET_SPEED;

    const qPos = hasPos && isExactQuarter(m.position.x) && isExactQuarter(m.position.y);
    const qVel = hasVel && isExactTenth(m.velocity.x) && isExactTenth(m.velocity.y);
    const qRot = hasRot && isExactMilliAngle(m.rotation.angle);
    if (qPos) mask2 |= MOVE2_QUANTIZED_POS;
    if (qVel) mask2 |= MOVE2_QUANTIZED_VEL;
    if (qRot) mask2 |= MOVE2_QUANTIZED_ROT;

    const turnCode = hasTurning ? encodeSmallIntControl(m.turning) : 0;
    const accCode = hasAcc ? encodeSmallIntControl(m.accelerating) : 0;
    const compactControls = (turnCode !== undefined) && (accCode !== undefined);
    if (compactControls) mask2 |= MOVE2_COMPACT_CONTROLS;
    if (hasTurnBack && m.turnBack === true) mask2 |= MOVE2_TURN_BACK_VALUE;

    let turnToKind = 0;
    if (hasTurnTo) {
        if (m.turnTo === null) turnToKind = 0;
        else if (typeof m.turnTo === 'string') turnToKind = 2;
        else turnToKind = 1;
    }
    mask2 |= (turnToKind & 0x03) << MOVE2_TURN_TO_KIND_SHIFT;
    if (hasTargetSpeed && m.targetSpeed === null) {
        mask2 |= MOVE2_TARGET_SPEED_NULL;
    }

    writer.writeU8(mask);
    writer.writeU8(mask2);

    if (hasPos) {
        if (qPos) {
            writer.writeVarS32(Math.round(m.position.x * 4));
            writer.writeVarS32(Math.round(m.position.y * 4));
        } else {
            writer.writeF64(m.position.x);
            writer.writeF64(m.position.y);
        }
    }
    if (hasVel) {
        if (qVel) {
            writer.writeVarS32(Math.round(m.velocity.x / 0.1));
            writer.writeVarS32(Math.round(m.velocity.y / 0.1));
        } else {
            writer.writeF64(m.velocity.x);
            writer.writeF64(m.velocity.y);
        }
    }
    if (hasRot) {
        if (qRot) {
            writer.writeVarS32(Math.round(m.rotation.angle / 0.001));
        } else {
            writer.writeF64(m.rotation.angle);
        }
    }
    if (compactControls) {
        if (hasTurning || hasAcc) {
            writer.writeU8(((turnCode! & 0x03) << 2) | (accCode! & 0x03));
        }
    } else {
        if (hasTurning) writer.writeF64(m.turning);
        if (hasAcc) writer.writeF64(m.accelerating);
    }
    if (hasTurnTo) {
        if (turnToKind === 1) {
            writer.writeF64(m.turnTo.angle);
        } else if (turnToKind === 2) {
            writer.writeStringRef(m.turnTo);
        }
    }
    if (hasTargetSpeed && m.targetSpeed !== null) {
        writer.writeF64(m.targetSpeed);
    }
}

function readMovementObject(reader: BinaryReader): Record<string, any> {
    const mask = reader.readU8();
    const mask2 = reader.readU8();
    const out: Record<string, any> = {};

    if (mask & MOVE_HAS_POSITION) {
        if (mask2 & MOVE2_QUANTIZED_POS) {
            out.position = {
                x: reader.readVarS32() * 0.25,
                y: reader.readVarS32() * 0.25,
            };
        } else {
            out.position = {
                x: reader.readF64(),
                y: reader.readF64(),
            };
        }
    }
    if (mask & MOVE_HAS_VELOCITY) {
        if (mask2 & MOVE2_QUANTIZED_VEL) {
            out.velocity = {
                x: reader.readVarS32() * 0.1,
                y: reader.readVarS32() * 0.1,
            };
        } else {
            out.velocity = {
                x: reader.readF64(),
                y: reader.readF64(),
            };
        }
    }
    if (mask & MOVE_HAS_ROTATION) {
        if (mask2 & MOVE2_QUANTIZED_ROT) {
            out.rotation = { angle: reader.readVarS32() * 0.001 };
        } else {
            out.rotation = { angle: reader.readF64() };
        }
    }
    const hasTurning = (mask & MOVE_HAS_TURNING) !== 0;
    const hasAcc = (mask & MOVE_HAS_ACCELERATING) !== 0;
    if (mask2 & MOVE2_COMPACT_CONTROLS) {
        const packed = (hasTurning || hasAcc) ? reader.readU8() : 0;
        if (hasTurning) out.turning = decodeSmallIntControl((packed >> 2) & 0x03);
        if (hasAcc) out.accelerating = decodeSmallIntControl(packed & 0x03);
    } else {
        if (hasTurning) out.turning = reader.readF64();
        if (hasAcc) out.accelerating = reader.readF64();
    }
    if (mask & MOVE_HAS_TURN_BACK) {
        out.turnBack = (mask2 & MOVE2_TURN_BACK_VALUE) !== 0;
    }
    if (mask & MOVE_HAS_TURN_TO) {
        const kind = (mask2 >> MOVE2_TURN_TO_KIND_SHIFT) & 0x03;
        if (kind === 0) out.turnTo = null;
        else if (kind === 1) out.turnTo = { angle: reader.readF64() };
        else out.turnTo = reader.readStringRef();
    }
    if (mask & MOVE_HAS_TARGET_SPEED) {
        if (mask2 & MOVE2_TARGET_SPEED_NULL) {
            out.targetSpeed = null;
        } else {
            out.targetSpeed = reader.readF64();
        }
    }
    return out;
}

function writeComponentEntries(
    writer: BinaryWriter,
    entries: Array<[string, unknown]>,
): void {
    writer.writeVarU32(entries.length);
    for (let i = 0; i < entries.length; i++) {
        const compName = entries[i][0];
        const val = entries[i][1];
        if (compName === 'MovementState' && isPlainMovementObject(val)) {
            writer.writeU8(COMP_TAG_MOVEMENT);
            writeMovementObject(writer, val);
        } else if (val === undefined) {
            writer.writeU8(COMP_TAG_UNDEFINED);
            writer.writeStringRef(compName);
        } else {
            writer.writeU8(COMP_TAG_JSON);
            writer.writeStringRef(compName);
            writer.writeString(JSON.stringify(val));
        }
    }
}

function readComponentEntries(reader: BinaryReader): Array<[string, unknown]> {
    const count = reader.readVarU32();
    const out: Array<[string, unknown]> = new Array(count);
    for (let i = 0; i < count; i++) {
        const tag = reader.readU8();
        if (tag === COMP_TAG_MOVEMENT) {
            out[i] = ['MovementState', readMovementObject(reader)];
        } else if (tag === COMP_TAG_UNDEFINED) {
            out[i] = [reader.readStringRef(), undefined];
        } else if (tag === COMP_TAG_JSON) {
            const compName = reader.readStringRef();
            const jsonStr = reader.readRawString();
            out[i] = [compName, JSON.parse(jsonStr)];
        } else {
            throw new RangeError('Unknown component entry tag');
        }
    }
    return out;
}

interface ParsedFastEnvelope {
    commMsg: Record<string, any>;
    roomMsg: Record<string, any>;
    innerMsg: Record<string, any>;
    movementDeltas: ExtractedMovementEntry[] | undefined;
    mixedDeltas: Array<[string, Record<string, any>]> | undefined;
}

function inspectFastEnvelope(
    socketMessage: SocketMessage,
    allowReliableExtensions: boolean,
): ParsedFastEnvelope | undefined {
    if (socketMessage.ping || socketMessage.pong || !socketMessage.message) {
        return undefined;
    }
    const commMsg = socketMessage.message as Record<string, any>;
    if (
        typeof commMsg !== 'object'
        || commMsg === null
        || commMsg.type !== MessageType.message
        || typeof commMsg.message !== 'object'
        || commMsg.message === null
    ) {
        return undefined;
    }
    for (const k in commMsg) {
        if (k !== 'type' && k !== 'message' && k !== 'source' && k !== 'destination') {
            return undefined;
        }
    }
    if (commMsg.source !== undefined && typeof commMsg.source !== 'string') {
        return undefined;
    }
    if (commMsg.destination !== undefined && typeof commMsg.destination !== 'string') {
        if (!Array.isArray(commMsg.destination)) {
            return undefined;
        }
        for (let i = 0; i < commMsg.destination.length; i++) {
            if (typeof commMsg.destination[i] !== 'string') {
                return undefined;
            }
        }
    }

    const roomMsg = commMsg.message as Record<string, any>;
    if (typeof roomMsg.room !== 'string' || typeof roomMsg.message !== 'object' || roomMsg.message === null) {
        return undefined;
    }
    for (const k in roomMsg) {
        if (k !== 'room' && k !== 'message' && roomMsg[k] !== undefined) {
            return undefined;
        }
    }

    const innerMsg = roomMsg.message as Record<string, any>;
    const allowedKeys = allowReliableExtensions ? ALLOWED_BINARY_KEYS : ALLOWED_EPHEMERAL_KEYS;
    let keyCount = 0;
    for (const k in innerMsg) {
        if (innerMsg[k] === undefined) {
            continue;
        }
        keyCount++;
        if (!allowedKeys.has(k)) {
            return undefined;
        }
    }
    if (keyCount === 0) {
        return undefined;
    }

    let movementDeltas: ExtractedMovementEntry[] | undefined;
    let mixedDeltas: Array<[string, Record<string, any>]> | undefined;
    if (innerMsg.delta !== undefined) {
        const extracted = extractMovementOnlyDeltas(innerMsg.delta);
        if (extracted) {
            movementDeltas = extracted;
        } else if (allowReliableExtensions && isValidMixedDeltas(innerMsg.delta)) {
            mixedDeltas = innerMsg.delta;
        } else {
            return undefined;
        }
    }

    if (innerMsg.inputs !== undefined) {
        if (!Array.isArray(innerMsg.inputs)) return undefined;
        for (let i = 0; i < innerMsg.inputs.length; i++) {
            const entry = innerMsg.inputs[i];
            if (!Array.isArray(entry) || entry.length !== 2 || typeof entry[0] !== 'string' || !Array.isArray(entry[1])) {
                return undefined;
            }
            const cmds = entry[1];
            for (let j = 0; j < cmds.length; j++) {
                const cmd = cmds[j];
                if (
                    typeof cmd !== 'object'
                    || cmd === null
                    || typeof cmd.seq !== 'number'
                    || typeof cmd.dtMs !== 'number'
                    || typeof cmd.accelerating !== 'number'
                    || typeof cmd.turning !== 'number'
                    || typeof cmd.turnBack !== 'boolean'
                ) {
                    return undefined;
                }
            }
        }
    }

    if (innerMsg.inputAcks !== undefined) {
        if (!Array.isArray(innerMsg.inputAcks)) return undefined;
        for (let i = 0; i < innerMsg.inputAcks.length; i++) {
            const entry = innerMsg.inputAcks[i];
            if (
                !Array.isArray(entry)
                || entry.length !== 2
                || typeof entry[0] !== 'string'
                || typeof entry[1] !== 'object'
                || entry[1] === null
                || typeof entry[1].seq !== 'number'
                || !isPlainMovementObject(entry[1].state)
            ) {
                return undefined;
            }
        }
    }

    if (innerMsg.movementTimestamps !== undefined) {
        if (!Array.isArray(innerMsg.movementTimestamps)) return undefined;
        for (let i = 0; i < innerMsg.movementTimestamps.length; i++) {
            const e = innerMsg.movementTimestamps[i];
            if (!Array.isArray(e) || e.length !== 2 || typeof e[0] !== 'string' || typeof e[1] !== 'number') {
                return undefined;
            }
        }
    }

    if (innerMsg.movementSequences !== undefined) {
        if (!Array.isArray(innerMsg.movementSequences)) return undefined;
        for (let i = 0; i < innerMsg.movementSequences.length; i++) {
            const e = innerMsg.movementSequences[i];
            if (!Array.isArray(e) || e.length !== 2 || typeof e[0] !== 'string' || typeof e[1] !== 'number') {
                return undefined;
            }
        }
    }

    if (innerMsg.stateHashes !== undefined) {
        if (!Array.isArray(innerMsg.stateHashes)) return undefined;
        for (let i = 0; i < innerMsg.stateHashes.length; i++) {
            const e = innerMsg.stateHashes[i];
            if (!Array.isArray(e) || e.length !== 2 || typeof e[0] !== 'string' || typeof e[1] !== 'number') {
                return undefined;
            }
        }
    }

    return { commMsg, roomMsg, innerMsg, movementDeltas, mixedDeltas };
}

/**
 * Classifies whether a `SocketMessage` is a pure ephemeral high-frequency
 * gameplay packet (movement snapshots, input commands, input acks, clock probes)
 * that can safely travel over an unordered, unreliable datagram channel without
 * risking desynchronization of reliable entity/component state.
 */
export function isUnreliableDatagramCandidate(socketMessage: SocketMessage): boolean {
    return inspectFastEnvelope(socketMessage, false) !== undefined;
}

/**
 * Encodes a gameplay `SocketMessage` into a compact binary `Uint8Array` frame
 * with packet-local string interning, zigzag varint fixed-point movement
 * quantization, and timestamp/sequence order elision. Returns `undefined` for
 * control packets (pings, chat, full-state joins) that should use JSON.
 */
export function tryEncodeFastBinaryPacket(socketMessage: SocketMessage): Uint8Array | undefined {
    const inspected = inspectFastEnvelope(socketMessage, true);
    if (!inspected) {
        return undefined;
    }
    const { commMsg, roomMsg, innerMsg, movementDeltas, mixedDeltas } = inspected;
    const body = scratchBodyWriter;
    body.reset();

    // Check if movementTimestamps can be elided completely (same UUID order as delta & all === sentAt)
    const hasSentAt = typeof innerMsg.sentAt === 'number';
    const rawDelta = innerMsg.delta as Array<[string, Record<string, any>]> | undefined;
    const tsArray = Array.isArray(innerMsg.movementTimestamps)
        ? innerMsg.movementTimestamps as Array<[string, number]>
        : undefined;
    let tsSameAsSentAt = false;
    let tsSameOrderAsDelta = false;
    if (tsArray && rawDelta && tsArray.length === rawDelta.length) {
        tsSameOrderAsDelta = true;
        tsSameAsSentAt = hasSentAt;
        const sentAtVal = innerMsg.sentAt;
        for (let i = 0; i < tsArray.length; i++) {
            if (tsArray[i][0] !== rawDelta[i][0]) {
                tsSameOrderAsDelta = false;
                tsSameAsSentAt = false;
                break;
            }
            if (tsSameAsSentAt && !Object.is(tsArray[i][1], sentAtVal)) {
                tsSameAsSentAt = false;
            }
        }
    }

    // Check if movementSequences matches delta UUID order
    const seqArray = Array.isArray(innerMsg.movementSequences)
        ? innerMsg.movementSequences as Array<[string, number]>
        : undefined;
    let seqSameOrderAsDelta = false;
    if (seqArray && rawDelta && seqArray.length === rawDelta.length) {
        seqSameOrderAsDelta = true;
        for (let i = 0; i < seqArray.length; i++) {
            if (seqArray[i][0] !== rawDelta[i][0]) {
                seqSameOrderAsDelta = false;
                break;
            }
        }
    }

    // Pre-intern all strings in deterministic order
    body.internString(roomMsg.room);
    if (typeof commMsg.source === 'string') {
        body.internString(commMsg.source);
    }
    if (typeof commMsg.destination === 'string') {
        body.internString(commMsg.destination);
    } else if (Array.isArray(commMsg.destination)) {
        for (let i = 0; i < commMsg.destination.length; i++) {
            body.internString(commMsg.destination[i]);
        }
    }
    if (Array.isArray(innerMsg.inputs)) {
        for (let i = 0; i < innerMsg.inputs.length; i++) {
            const [uuid, cmds] = innerMsg.inputs[i];
            body.internString(uuid);
            for (let j = 0; j < cmds.length; j++) {
                if (typeof cmds[j].turnTo === 'string') {
                    body.internString(cmds[j].turnTo);
                }
            }
        }
    }
    if (Array.isArray(innerMsg.inputAcks)) {
        for (let i = 0; i < innerMsg.inputAcks.length; i++) {
            const [uuid, ack] = innerMsg.inputAcks[i];
            body.internString(uuid);
            collectMovementStrings(body, ack.state);
        }
    }
    if (movementDeltas) {
        for (let i = 0; i < movementDeltas.length; i++) {
            body.internString(movementDeltas[i].uuid);
            collectMovementStrings(body, movementDeltas[i].movement);
        }
    } else if (mixedDeltas) {
        for (let i = 0; i < mixedDeltas.length; i++) {
            const [uuid, entityDelta] = mixedDeltas[i];
            body.internString(uuid);
            if (entityDelta.componentStates) {
                for (const [compName, val] of entityDelta.componentStates) {
                    if (compName === 'MovementState' && isPlainMovementObject(val)) {
                        collectMovementStrings(body, val);
                    } else {
                        body.internString(compName);
                    }
                }
            }
            if (entityDelta.componentDeltas) {
                for (const [compName, val] of entityDelta.componentDeltas) {
                    if (compName === 'MovementState' && isPlainMovementObject(val)) {
                        collectMovementStrings(body, val);
                    } else {
                        body.internString(compName);
                    }
                }
            }
            if (entityDelta.removeComponents) {
                for (const compName of entityDelta.removeComponents) {
                    body.internString(compName);
                }
            }
        }
    }
    if (tsArray && !tsSameOrderAsDelta) {
        for (let i = 0; i < tsArray.length; i++) {
            body.internString(tsArray[i][0]);
        }
    }
    if (seqArray && !seqSameOrderAsDelta) {
        for (let i = 0; i < seqArray.length; i++) {
            body.internString(seqArray[i][0]);
        }
    }
    if (Array.isArray(innerMsg.stateHashes)) {
        for (let i = 0; i < innerMsg.stateHashes.length; i++) {
            body.internString(innerMsg.stateHashes[i][0]);
        }
    }

    let flags1 = 0;
    let flags2 = 0;
    if (typeof commMsg.source === 'string') flags1 |= FLAG_HAS_SOURCE;
    if (typeof commMsg.destination === 'string') flags1 |= FLAG_HAS_DEST_STRING;
    else if (Array.isArray(commMsg.destination)) flags1 |= FLAG_HAS_DEST_ARRAY;
    if (hasSentAt) flags1 |= FLAG_HAS_SENT_AT;
    if (innerMsg.clockProbe !== undefined) flags1 |= FLAG_HAS_CLOCK_PROBE;
    if (innerMsg.clockReply !== undefined) flags1 |= FLAG_HAS_CLOCK_REPLY;
    if (Array.isArray(innerMsg.inputs)) flags1 |= FLAG_HAS_INPUTS;

    if (Array.isArray(innerMsg.inputAcks)) flags2 |= FLAG2_HAS_INPUT_ACKS;
    if (innerMsg.delta !== undefined) {
        flags2 |= FLAG2_HAS_DELTAS;
        if (mixedDeltas) {
            flags2 |= FLAG2_HAS_MIXED_DELTAS;
        }
    }
    if (tsArray) {
        if (tsSameAsSentAt) {
            flags2 |= FLAG2_TS_SAME_AS_SENT_AT;
        } else {
            flags2 |= FLAG2_HAS_MOVEMENT_TIMESTAMPS;
        }
    }
    if (seqArray) flags2 |= FLAG2_HAS_MOVEMENT_SEQUENCES;
    if (Array.isArray(innerMsg.stateHashes)) flags2 |= FLAG2_HAS_STATE_HASHES;
    if (flags2 !== 0) flags1 |= FLAG_HAS_SECTION_2;

    body.writeU8(flags1);
    if (flags2 !== 0) {
        body.writeU8(flags2);
    }

    body.writeStringRef(roomMsg.room);
    if (flags1 & FLAG_HAS_SOURCE) {
        body.writeStringRef(commMsg.source);
    }
    if (flags1 & FLAG_HAS_DEST_STRING) {
        body.writeStringRef(commMsg.destination);
    } else if (flags1 & FLAG_HAS_DEST_ARRAY) {
        body.writeVarU32(commMsg.destination.length);
        for (let i = 0; i < commMsg.destination.length; i++) {
            body.writeStringRef(commMsg.destination[i]);
        }
    }

    if (flags1 & FLAG_HAS_SENT_AT) {
        body.writeF64(innerMsg.sentAt);
    }
    if (flags1 & FLAG_HAS_CLOCK_PROBE) {
        body.writeF64(innerMsg.clockProbe.id);
    }
    if (flags1 & FLAG_HAS_CLOCK_REPLY) {
        body.writeF64(innerMsg.clockReply.id);
        body.writeF64(innerMsg.clockReply.receivedAt);
        body.writeF64(innerMsg.clockReply.sentAt);
    }

    if (flags1 & FLAG_HAS_INPUTS) {
        const inputs = innerMsg.inputs as Array<[string, Array<Record<string, any>>]>;
        body.writeVarU32(inputs.length);
        for (let i = 0; i < inputs.length; i++) {
            const [uuid, cmds] = inputs[i];
            body.writeStringRef(uuid);
            body.writeVarU32(cmds.length);
            let allStdDt = cmds.length > 0;
            let allU32Seq = cmds.length > 0;
            let consecutiveSeq = cmds.length > 0 && isSafeU32(cmds[0].seq);
            const baseSeq = consecutiveSeq ? cmds[0].seq : 0;
            for (let j = 0; j < cmds.length; j++) {
                const cmd = cmds[j];
                if (allStdDt && !Object.is(cmd.dtMs, STD_DT_60HZ_MS)) {
                    allStdDt = false;
                }
                if (allU32Seq && !isSafeU32(cmd.seq)) {
                    allU32Seq = false;
                    consecutiveSeq = false;
                }
                if (consecutiveSeq && !Object.is(cmd.seq, baseSeq + j)) {
                    consecutiveSeq = false;
                }
            }
            let batchFlags = 0;
            if (allStdDt) batchFlags |= 1 << 0;
            if (consecutiveSeq) batchFlags |= 1 << 1;
            else if (allU32Seq) batchFlags |= 1 << 2;
            body.writeU8(batchFlags);
            if (consecutiveSeq) {
                body.writeVarU32(baseSeq);
            }
            for (let j = 0; j < cmds.length; j++) {
                const cmd = cmds[j];
                if (!consecutiveSeq) {
                    if (allU32Seq) {
                        body.writeVarU32(cmd.seq);
                    } else {
                        body.writeF64(cmd.seq);
                    }
                }
                if (!allStdDt) {
                    body.writeF64(cmd.dtMs);
                }
                const accCode = encodeSmallIntControl(cmd.accelerating);
                const turnCode = encodeSmallIntControl(cmd.turning);
                const compact = accCode !== undefined && turnCode !== undefined;
                let turnToKind = 0;
                if (cmd.turnTo !== null && cmd.turnTo !== undefined) {
                    turnToKind = typeof cmd.turnTo === 'string' ? 2 : 1;
                }
                let cmdFlags = 0;
                if (cmd.turnBack) cmdFlags |= 1 << 0;
                cmdFlags |= (turnToKind & 0x03) << 1;
                if (compact) {
                    cmdFlags |= 1 << 3;
                    cmdFlags |= (accCode! & 0x03) << 4;
                    cmdFlags |= (turnCode! & 0x03) << 6;
                }
                body.writeU8(cmdFlags);
                if (!compact) {
                    body.writeF64(cmd.accelerating);
                    body.writeF64(cmd.turning);
                }
                if (turnToKind === 1) {
                    body.writeF64(cmd.turnTo.angle);
                } else if (turnToKind === 2) {
                    body.writeStringRef(cmd.turnTo);
                }
            }
        }
    }

    if (flags2 & FLAG2_HAS_INPUT_ACKS) {
        const acks = innerMsg.inputAcks as Array<[string, { seq: number; state: Record<string, any> }]>;
        body.writeVarU32(acks.length);
        for (let i = 0; i < acks.length; i++) {
            const [uuid, ack] = acks[i];
            body.writeStringRef(uuid);
            if (isSafeU32(ack.seq)) {
                body.writeU8(1);
                body.writeVarU32(ack.seq);
            } else {
                body.writeU8(0);
                body.writeF64(ack.seq);
            }
            writeMovementObject(body, ack.state);
        }
    }

    if (flags2 & FLAG2_HAS_DELTAS) {
        if (movementDeltas) {
            let allStates = true;
            let allDeltas = true;
            for (let i = 0; i < movementDeltas.length; i++) {
                if (movementDeltas[i].section === 'componentStates') {
                    allDeltas = false;
                } else {
                    allStates = false;
                }
            }
            const sectionMode = allStates ? 0 : allDeltas ? 1 : 2;
            body.writeU8(sectionMode);
            body.writeVarU32(movementDeltas.length);
            for (let i = 0; i < movementDeltas.length; i++) {
                const entry = movementDeltas[i];
                body.writeStringRef(entry.uuid);
                if (sectionMode === 2) {
                    body.writeU8(entry.section === 'componentStates' ? 0 : 1);
                }
                writeMovementObject(body, entry.movement);
            }
        } else if (mixedDeltas) {
            body.writeVarU32(mixedDeltas.length);
            for (let i = 0; i < mixedDeltas.length; i++) {
                const [uuid, entityDelta] = mixedDeltas[i];
                body.writeStringRef(uuid);
                let entityFlags = 0;
                if (entityDelta.componentStates !== undefined) entityFlags |= 1 << 0;
                if (entityDelta.componentDeltas !== undefined) entityFlags |= 1 << 1;
                if (entityDelta.removeComponents !== undefined) entityFlags |= 1 << 2;
                body.writeU8(entityFlags);
                if (entityFlags & (1 << 0)) {
                    writeComponentEntries(body, entityDelta.componentStates);
                }
                if (entityFlags & (1 << 1)) {
                    writeComponentEntries(body, entityDelta.componentDeltas);
                }
                if (entityFlags & (1 << 2)) {
                    const removes = entityDelta.removeComponents as string[];
                    body.writeVarU32(removes.length);
                    for (let j = 0; j < removes.length; j++) {
                        body.writeStringRef(removes[j]);
                    }
                }
            }
        }
    }

    if (flags2 & FLAG2_HAS_MOVEMENT_TIMESTAMPS) {
        const ts = tsArray!;
        let hasAnyEqualSentAt = false;
        if (hasSentAt) {
            const sentAtVal = innerMsg.sentAt;
            for (let i = 0; i < ts.length; i++) {
                if (Object.is(ts[i][1], sentAtVal)) {
                    hasAnyEqualSentAt = true;
                    break;
                }
            }
        }
        let tsMode = 0;
        if (tsSameOrderAsDelta) tsMode |= 1 << 0;
        if (hasAnyEqualSentAt) tsMode |= 1 << 1;
        body.writeU8(tsMode);
        if (!tsSameOrderAsDelta) {
            body.writeVarU32(ts.length);
        }
        if (hasAnyEqualSentAt) {
            const sentAtVal = innerMsg.sentAt;
            const byteCount = (ts.length + 7) >> 3;
            for (let b = 0; b < byteCount; b++) {
                let bits = 0;
                const base = b << 3;
                const lim = Math.min(8, ts.length - base);
                for (let k = 0; k < lim; k++) {
                    if (Object.is(ts[base + k][1], sentAtVal)) {
                        bits |= 1 << k;
                    }
                }
                body.writeU8(bits);
            }
            for (let i = 0; i < ts.length; i++) {
                if (!tsSameOrderAsDelta) {
                    body.writeStringRef(ts[i][0]);
                }
                if (!Object.is(ts[i][1], sentAtVal)) {
                    body.writeF64(ts[i][1]);
                }
            }
        } else {
            for (let i = 0; i < ts.length; i++) {
                if (!tsSameOrderAsDelta) {
                    body.writeStringRef(ts[i][0]);
                }
                body.writeF64(ts[i][1]);
            }
        }
    }

    if (flags2 & FLAG2_HAS_MOVEMENT_SEQUENCES) {
        const seqs = seqArray!;
        let allU32 = seqs.length > 0;
        let minSeq = 0xffffffff;
        for (let i = 0; i < seqs.length; i++) {
            const s = seqs[i][1];
            if (!isSafeU32(s)) {
                allU32 = false;
                break;
            }
            if (s < minSeq) {
                minSeq = s;
            }
        }
        const useDelta = allU32 && seqs.length > 1 && minSeq > 0;
        let seqMode = 0;
        if (seqSameOrderAsDelta) seqMode |= 1 << 0;
        if (allU32) seqMode |= 1 << 1;
        if (useDelta) seqMode |= 1 << 2;
        body.writeU8(seqMode);
        if (!seqSameOrderAsDelta) {
            body.writeVarU32(seqs.length);
        }
        if (useDelta) {
            body.writeVarU32(minSeq);
            for (let i = 0; i < seqs.length; i++) {
                if (!seqSameOrderAsDelta) {
                    body.writeStringRef(seqs[i][0]);
                }
                body.writeVarU32(seqs[i][1] - minSeq);
            }
        } else if (allU32) {
            for (let i = 0; i < seqs.length; i++) {
                if (!seqSameOrderAsDelta) {
                    body.writeStringRef(seqs[i][0]);
                }
                body.writeVarU32(seqs[i][1]);
            }
        } else {
            for (let i = 0; i < seqs.length; i++) {
                if (!seqSameOrderAsDelta) {
                    body.writeStringRef(seqs[i][0]);
                }
                body.writeF64(seqs[i][1]);
            }
        }
    }

    if (flags2 & FLAG2_HAS_STATE_HASHES) {
        const hashes = innerMsg.stateHashes as Array<[string, number]>;
        let allU32 = true;
        for (let i = 0; i < hashes.length; i++) {
            if (!isSafeU32(hashes[i][1])) {
                allU32 = false;
                break;
            }
        }
        body.writeVarU32(hashes.length);
        body.writeU8(allU32 ? 1 : 0);
        for (let i = 0; i < hashes.length; i++) {
            body.writeStringRef(hashes[i][0]);
            if (allU32) {
                body.writeU32(hashes[i][1]);
            } else {
                body.writeF64(hashes[i][1]);
            }
        }
    }

    const out = scratchOutWriter;
    out.reset();
    out.writeU8(BINARY_PACKET_MAGIC);
    out.writeU8(BINARY_PACKET_VERSION);
    out.writeVarU32(body.strings.length);
    for (let i = 0; i < body.strings.length; i++) {
        out.writeString(body.strings[i]);
    }
    out.writeRawBytes(body.rawSubarray());
    return out.finish();
}

export function isBinaryPacket(data: unknown): data is ArrayBuffer | ArrayBufferView {
    if (data instanceof ArrayBuffer) {
        if (data.byteLength < 2) return false;
        const view = new Uint8Array(data, 0, 2);
        return view[0] === BINARY_PACKET_MAGIC && view[1] === BINARY_PACKET_VERSION;
    }
    if (ArrayBuffer.isView(data)) {
        if (data.byteLength < 2) return false;
        const view = new Uint8Array(data.buffer, data.byteOffset, 2);
        return view[0] === BINARY_PACKET_MAGIC && view[1] === BINARY_PACKET_VERSION;
    }
    return false;
}

export function decodeFastBinaryPacket(data: ArrayBuffer | ArrayBufferView): SocketMessage | undefined {
    try {
        const reader = new BinaryReader(data);
        const magic = reader.readU8();
        const version = reader.readU8();
        if (magic !== BINARY_PACKET_MAGIC || version !== BINARY_PACKET_VERSION) {
            return undefined;
        }
        const stringCount = reader.readVarU32();
        const strings: string[] = new Array(stringCount);
        for (let i = 0; i < stringCount; i++) {
            strings[i] = reader.readRawString();
        }
        reader.strings = strings;

        const flags1 = reader.readU8();
        const flags2 = (flags1 & FLAG_HAS_SECTION_2) ? reader.readU8() : 0;

        const room = reader.readStringRef();
        const commMsg: Record<string, any> = {
            type: MessageType.message,
        };
        if (flags1 & FLAG_HAS_SOURCE) {
            commMsg.source = reader.readStringRef();
        }
        if (flags1 & FLAG_HAS_DEST_STRING) {
            commMsg.destination = reader.readStringRef();
        } else if (flags1 & FLAG_HAS_DEST_ARRAY) {
            const count = reader.readVarU32();
            const dests: string[] = new Array(count);
            for (let i = 0; i < count; i++) {
                dests[i] = reader.readStringRef();
            }
            commMsg.destination = dests;
        }

        const innerMsg: Record<string, any> = {};
        if (flags1 & FLAG_HAS_SENT_AT) {
            innerMsg.sentAt = reader.readF64();
        }
        if (flags1 & FLAG_HAS_CLOCK_PROBE) {
            innerMsg.clockProbe = { id: reader.readF64() };
        }
        if (flags1 & FLAG_HAS_CLOCK_REPLY) {
            innerMsg.clockReply = {
                id: reader.readF64(),
                receivedAt: reader.readF64(),
                sentAt: reader.readF64(),
            };
        }
        if (flags1 & FLAG_HAS_INPUTS) {
            const entityCount = reader.readVarU32();
            const inputs: Array<[string, Array<Record<string, any>>]> = new Array(entityCount);
            for (let i = 0; i < entityCount; i++) {
                const uuid = reader.readStringRef();
                const cmdCount = reader.readVarU32();
                const batchFlags = reader.readU8();
                const allStdDt = (batchFlags & (1 << 0)) !== 0;
                const consecutiveSeq = (batchFlags & (1 << 1)) !== 0;
                const allU32Seq = (batchFlags & (1 << 2)) !== 0;
                const baseSeq = consecutiveSeq ? reader.readVarU32() : 0;
                const cmds: Array<Record<string, any>> = new Array(cmdCount);
                for (let j = 0; j < cmdCount; j++) {
                    const seq = consecutiveSeq
                        ? baseSeq + j
                        : allU32Seq
                            ? reader.readVarU32()
                            : reader.readF64();
                    const dtMs = allStdDt ? STD_DT_60HZ_MS : reader.readF64();
                    const cmdFlags = reader.readU8();
                    const turnBack = (cmdFlags & (1 << 0)) !== 0;
                    const turnToKind = (cmdFlags >> 1) & 0x03;
                    const compact = (cmdFlags & (1 << 3)) !== 0;
                    let accelerating: number;
                    let turning: number;
                    if (compact) {
                        accelerating = decodeSmallIntControl((cmdFlags >> 4) & 0x03);
                        turning = decodeSmallIntControl((cmdFlags >> 6) & 0x03);
                    } else {
                        accelerating = reader.readF64();
                        turning = reader.readF64();
                    }
                    let turnTo: { angle: number } | string | null = null;
                    if (turnToKind === 1) {
                        turnTo = { angle: reader.readF64() };
                    } else if (turnToKind === 2) {
                        turnTo = reader.readStringRef();
                    }
                    cmds[j] = {
                        seq,
                        dtMs,
                        accelerating,
                        turning,
                        turnBack,
                        turnTo,
                    };
                }
                inputs[i] = [uuid, cmds];
            }
            innerMsg.inputs = inputs;
        }
        if (flags2 & FLAG2_HAS_INPUT_ACKS) {
            const count = reader.readVarU32();
            const acks: Array<[string, { seq: number; state: Record<string, any> }]> = new Array(count);
            for (let i = 0; i < count; i++) {
                const uuid = reader.readStringRef();
                const seqIsU32 = reader.readU8() !== 0;
                const seq = seqIsU32 ? reader.readVarU32() : reader.readF64();
                const state = readMovementObject(reader);
                acks[i] = [uuid, { seq, state }];
            }
            innerMsg.inputAcks = acks;
        }
        let decodedDelta: Array<[string, Record<string, any>]> | undefined;
        if (flags2 & FLAG2_HAS_DELTAS) {
            if (flags2 & FLAG2_HAS_MIXED_DELTAS) {
                const count = reader.readVarU32();
                const delta: Array<[string, Record<string, any>]> = new Array(count);
                for (let i = 0; i < count; i++) {
                    const uuid = reader.readStringRef();
                    const entityFlags = reader.readU8();
                    const entityDelta: Record<string, any> = {};
                    if (entityFlags & (1 << 0)) {
                        entityDelta.componentStates = readComponentEntries(reader);
                    }
                    if (entityFlags & (1 << 1)) {
                        entityDelta.componentDeltas = readComponentEntries(reader);
                    }
                    if (entityFlags & (1 << 2)) {
                        const removeCount = reader.readVarU32();
                        const removes: string[] = new Array(removeCount);
                        for (let j = 0; j < removeCount; j++) {
                            removes[j] = reader.readStringRef();
                        }
                        entityDelta.removeComponents = removes;
                    }
                    delta[i] = [uuid, entityDelta];
                }
                decodedDelta = delta;
            } else {
                const sectionMode = reader.readU8();
                const count = reader.readVarU32();
                const delta: Array<[string, Record<string, any>]> = new Array(count);
                for (let i = 0; i < count; i++) {
                    const uuid = reader.readStringRef();
                    const sectionKind = sectionMode === 2 ? reader.readU8() : sectionMode;
                    const movement = readMovementObject(reader);
                    const entry: [string, Record<string, any>] = ['MovementState', movement];
                    delta[i] = [
                        uuid,
                        sectionKind === 0
                            ? { componentStates: [entry] }
                            : { componentDeltas: [entry] },
                    ];
                }
                decodedDelta = delta;
            }
            innerMsg.delta = decodedDelta;
        }
        if (flags2 & FLAG2_TS_SAME_AS_SENT_AT) {
            if (!decodedDelta || typeof innerMsg.sentAt !== 'number') {
                return undefined;
            }
            const sentAt = innerMsg.sentAt;
            const ts: Array<[string, number]> = new Array(decodedDelta.length);
            for (let i = 0; i < decodedDelta.length; i++) {
                ts[i] = [decodedDelta[i][0], sentAt];
            }
            innerMsg.movementTimestamps = ts;
        } else if (flags2 & FLAG2_HAS_MOVEMENT_TIMESTAMPS) {
            const tsMode = reader.readU8();
            const sameOrder = (tsMode & (1 << 0)) !== 0;
            const hasBitset = (tsMode & (1 << 1)) !== 0;
            const count = sameOrder ? (decodedDelta ? decodedDelta.length : 0) : reader.readVarU32();
            if (sameOrder && !decodedDelta) {
                return undefined;
            }
            const ts: Array<[string, number]> = new Array(count);
            if (hasBitset) {
                const sentAt = innerMsg.sentAt as number;
                const byteCount = (count + 7) >> 3;
                const bits: number[] = new Array(byteCount);
                for (let b = 0; b < byteCount; b++) {
                    bits[b] = reader.readU8();
                }
                for (let i = 0; i < count; i++) {
                    const uuid = sameOrder ? decodedDelta![i][0] : reader.readStringRef();
                    const isSentAt = (bits[i >> 3] & (1 << (i & 7))) !== 0;
                    ts[i] = [uuid, isSentAt ? sentAt : reader.readF64()];
                }
            } else {
                for (let i = 0; i < count; i++) {
                    const uuid = sameOrder ? decodedDelta![i][0] : reader.readStringRef();
                    ts[i] = [uuid, reader.readF64()];
                }
            }
            innerMsg.movementTimestamps = ts;
        }
        if (flags2 & FLAG2_HAS_MOVEMENT_SEQUENCES) {
            const seqMode = reader.readU8();
            const sameOrder = (seqMode & (1 << 0)) !== 0;
            const allU32 = (seqMode & (1 << 1)) !== 0;
            const useDelta = (seqMode & (1 << 2)) !== 0;
            const count = sameOrder ? (decodedDelta ? decodedDelta.length : 0) : reader.readVarU32();
            if (sameOrder && !decodedDelta) {
                return undefined;
            }
            const seqs: Array<[string, number]> = new Array(count);
            if (useDelta) {
                const minSeq = reader.readVarU32();
                for (let i = 0; i < count; i++) {
                    const uuid = sameOrder ? decodedDelta![i][0] : reader.readStringRef();
                    seqs[i] = [uuid, minSeq + reader.readVarU32()];
                }
            } else if (allU32) {
                for (let i = 0; i < count; i++) {
                    const uuid = sameOrder ? decodedDelta![i][0] : reader.readStringRef();
                    seqs[i] = [uuid, reader.readVarU32()];
                }
            } else {
                for (let i = 0; i < count; i++) {
                    const uuid = sameOrder ? decodedDelta![i][0] : reader.readStringRef();
                    seqs[i] = [uuid, reader.readF64()];
                }
            }
            innerMsg.movementSequences = seqs;
        }
        if (flags2 & FLAG2_HAS_STATE_HASHES) {
            const count = reader.readVarU32();
            const allU32 = reader.readU8() !== 0;
            const hashes: Array<[string, number]> = new Array(count);
            for (let i = 0; i < count; i++) {
                const uuid = reader.readStringRef();
                hashes[i] = [uuid, allU32 ? reader.readU32() : reader.readF64()];
            }
            innerMsg.stateHashes = hashes;
        }

        commMsg.message = {
            room,
            message: innerMsg,
        };
        return { message: commMsg };
    } catch {
        return undefined;
    }
}
