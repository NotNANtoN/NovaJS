import { MessageType } from './CommunicatorMessage';
import { SocketMessage } from './SocketMessage';

/**
 * Magic header for NovaJS binary wire frames:
 * Byte 0: 0x4e ('N') — distinct from JSON frames which always start with 0x7b ('{').
 * Byte 1: 0x02 (session-scoped 16-bit string alias table, for ordered reliable WebSocket).
 */
export const BINARY_PACKET_MAGIC = 0x4e;
export const BINARY_PACKET_VERSION_SESSION = 0x02;

const SESSION_FLAG_RESET = 1 << 0;
const MAX_SESSION_ALIASES = 60_000;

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
const FLAG2_ALIGNED_MOVEMENT_TIMESTAMPS = 1 << 5;
const FLAG2_ALIGNED_MOVEMENT_SEQUENCES = 1 << 6;
const FLAG2_ALL_TIMESTAMPS_EQ_SENT_AT = 1 << 7;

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

const DELTA_ENTITY_MOVE_STATE_ONLY = 0x00;
const DELTA_ENTITY_MOVE_DELTA_ONLY = 0x01;
const DELTA_ENTITY_MULTI_BASE = 0x02;
const DELTA_MULTI_HAS_STATES = 1 << 0;
const DELTA_MULTI_HAS_DELTAS = 1 << 1;
const DELTA_MULTI_HAS_REMOVES = 1 << 2;

const COMP_MOVEMENT = 0;
const COMP_SHIELD = 1;
const COMP_ARMOR = 2;
const COMP_IONIZATION = 3;
const COMP_IONIZATION_COLOR = 4;
const COMP_TARGET = 5;
const COMP_FIRE_INTENT = 6;
const COMP_FIRE_LOG = 7;
const COMP_SHOT_IMPACT_LOG = 8;
const COMP_WEAPONS_STATE = 9;

const COMP_ID_TO_NAME: readonly string[] = [
    'MovementState',
    'Shield',
    'Armor',
    'Ionization',
    'IonizationColorComponent',
    'TargetComponent',
    'FireIntentComponent',
    'FireLogComponent',
    'ShotImpactLogComponent',
    'WeaponsStateComponent',
];

const COMP_NAME_TO_ID = new Map<string, number>(
    COMP_ID_TO_NAME.map((name, id) => [name, id]),
);

const ALLOWED_FAST_MESSAGE_KEYS = new Set([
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

const STANDARD_DT_MS = 1000 / 60;

const TS_EQ_SENT_AT = 0;
const TS_DELTA_I16 = 1;
const TS_F64 = 2;

const NUM_TAG_INT = 0;
const NUM_TAG_QUARTER = 1;
const NUM_TAG_HUNDREDTH = 2;
const NUM_TAG_F64 = 3;

const textEncoder = new TextEncoder();
const textDecoder = new TextDecoder();

/**
 * Per-connection bidirectional string alias table for reliable, ordered
 * WebSocket streams (protocol version 2). Eliminates re-sending 36-byte entity
 * UUIDs and resource IDs on every 60 Hz packet.
 */
export class BinaryPacketSession {
    readonly txAliases = new Map<string, number>();
    readonly rxStrings: string[] = [];

    resetTx(): void {
        this.txAliases.clear();
    }

    resetRx(): void {
        this.rxStrings.length = 0;
    }

    reset(): void {
        this.txAliases.clear();
        this.rxStrings.length = 0;
    }
}

class BinaryWriter {
    private buffer: ArrayBuffer;
    private view: DataView;
    private bytes: Uint8Array;
    offset = 0;
    readonly newSessionStrings: string[] = [];
    sessionReset = false;
    private session?: BinaryPacketSession;

    constructor(
        initialCapacity = 512,
        session?: BinaryPacketSession,
    ) {
        this.buffer = new ArrayBuffer(initialCapacity);
        this.view = new DataView(this.buffer);
        this.bytes = new Uint8Array(this.buffer);
        this.reset(session);
    }

    reset(session?: BinaryPacketSession): void {
        this.offset = 0;
        this.session = session;
        this.sessionReset = false;
        if (this.newSessionStrings.length > 0) this.newSessionStrings.length = 0;
        if (session && session.txAliases.size >= MAX_SESSION_ALIASES) {
            session.resetTx();
            this.sessionReset = true;
        }
    }

    clearSession(): void {
        this.session = undefined;
        if (this.newSessionStrings.length > 0) this.newSessionStrings.length = 0;
    }

    internString(value: string): number {
        const session = this.session;
        if (!session) {
            throw new Error('BinaryWriter.internString requires an active BinaryPacketSession');
        }
        let alias = session.txAliases.get(value);
        if (alias === undefined) {
            alias = session.txAliases.size;
            session.txAliases.set(value, alias);
            this.newSessionStrings.push(value);
        }
        return alias;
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

    writeU16(value: number): void {
        this.ensure(2);
        this.view.setUint16(this.offset, value & 0xffff, true);
        this.offset += 2;
    }

    writeI16(value: number): void {
        this.ensure(2);
        this.view.setInt16(this.offset, value, true);
        this.offset += 2;
    }

    writeU32(value: number): void {
        this.ensure(4);
        this.view.setUint32(this.offset, value >>> 0, true);
        this.offset += 4;
    }

    writeI32(value: number): void {
        this.ensure(4);
        this.view.setInt32(this.offset, value, true);
        this.offset += 4;
    }

    writeF64(value: number): void {
        this.ensure(8);
        this.view.setFloat64(this.offset, value, true);
        this.offset += 8;
    }

    writeVarUint(value: number): void {
        this.ensure(5);
        let v = value >>> 0;
        while (v >= 0x80) {
            this.bytes[this.offset++] = (v & 0x7f) | 0x80;
            v >>>= 7;
        }
        this.bytes[this.offset++] = v;
    }

    writeVarInt(value: number): void {
        const zigzag = ((value << 1) ^ (value >> 31)) >>> 0;
        this.writeVarUint(zigzag);
    }

    /** Exact lossless uint encoding: 1–3 bytes for small non-negative integers, f64 fallback otherwise. */
    writeCompactUint(value: number): void {
        if (
            Number.isSafeInteger(value)
            && !Object.is(value, -0)
            && value >= 0
            && value < 0x7fffffff
        ) {
            this.writeVarUint(value + 1);
        } else {
            this.writeU8(0);
            this.writeF64(value);
        }
    }

    /** Exact lossless number encoding for stats, velocities, angles, etc. */
    writeCompactNumber(value: number): void {
        if (Number.isFinite(value) && !Object.is(value, -0)) {
            if (Number.isInteger(value) && value >= -0x3fffffff && value <= 0x3fffffff) {
                this.writeU8(NUM_TAG_INT);
                this.writeVarInt(value);
                return;
            }
            const q = Math.round(value * 4);
            if (q >= -0x3fffffff && q <= 0x3fffffff && Object.is(q * 0.25, value)) {
                this.writeU8(NUM_TAG_QUARTER);
                this.writeVarInt(q);
                return;
            }
            const h = Math.round(value * 100);
            if (h >= -0x3fffffff && h <= 0x3fffffff && Object.is(h / 100, value)) {
                this.writeU8(NUM_TAG_HUNDREDTH);
                this.writeVarInt(h);
                return;
            }
        }
        this.writeU8(NUM_TAG_F64);
        this.writeF64(value);
    }

    writeTimestamp(at: number, sentAt: number | undefined): void {
        if (sentAt !== undefined && Object.is(at, sentAt)) {
            this.writeU8(TS_EQ_SENT_AT);
            return;
        }
        if (sentAt !== undefined && Number.isFinite(at) && Number.isFinite(sentAt)) {
            const diff = Math.round(at - sentAt);
            if (diff >= -32767 && diff <= 32767 && Object.is(sentAt + diff, at)) {
                this.writeU8(TS_DELTA_I16);
                this.writeI16(diff);
                return;
            }
        }
        this.writeU8(TS_F64);
        this.writeF64(at);
    }

    writeRawBytes(data: Uint8Array): void {
        this.ensure(data.byteLength);
        this.bytes.set(data, this.offset);
        this.offset += data.byteLength;
    }

    writeUtf8String(value: string): void {
        const len = value.length;
        // Fast ASCII path avoids TextEncoder allocation for UUIDs and IDs.
        let isAscii = true;
        for (let i = 0; i < len; i++) {
            if (value.charCodeAt(i) >= 0x80) {
                isAscii = false;
                break;
            }
        }
        if (isAscii) {
            this.writeVarUint(len);
            this.ensure(len);
            const b = this.bytes;
            let off = this.offset;
            for (let i = 0; i < len; i++) {
                b[off++] = value.charCodeAt(i);
            }
            this.offset = off;
            return;
        }
        const encoded = textEncoder.encode(value);
        this.writeVarUint(encoded.byteLength);
        this.writeRawBytes(encoded);
    }

    writeStringRef(value: string): void {
        this.writeVarUint(this.internString(value));
    }

    subarray(): Uint8Array {
        return this.bytes.subarray(0, this.offset);
    }

    finish(): Uint8Array {
        return this.bytes.slice(0, this.offset);
    }
}

const pooledBodyWriter = new BinaryWriter(2048);
const pooledFrameWriter = new BinaryWriter(2048);

class BinaryReader {
    private view!: DataView;
    private bytes!: Uint8Array;
    offset = 0;
    baseStrings: readonly string[] = [];
    stagedStrings: readonly string[] | undefined = undefined;

    constructor(data?: ArrayBuffer | ArrayBufferView) {
        if (data !== undefined) {
            this.reset(data);
        }
    }

    reset(data: ArrayBuffer | ArrayBufferView): void {
        this.offset = 0;
        this.baseStrings = [];
        this.stagedStrings = undefined;
        if (ArrayBuffer.isView(data)) {
            this.bytes = new Uint8Array(data.buffer, data.byteOffset, data.byteLength);
            this.view = new DataView(data.buffer, data.byteOffset, data.byteLength);
        } else {
            this.bytes = new Uint8Array(data);
            this.view = new DataView(data);
        }
    }

    get remainingBytes(): number {
        return Math.max(0, this.bytes.byteLength - this.offset);
    }

    readBoundedCount(max: number, minBytesPerElement = 1): number {
        const count = this.readVarUint();
        if (count > max || count * minBytesPerElement > this.remainingBytes) {
            throw new RangeError(
                `Count ${count} exceeds bounds (max=${max}, remaining=${this.remainingBytes})`,
            );
        }
        return count;
    }

    readU8(): number {
        if (this.offset >= this.bytes.byteLength) {
            throw new RangeError('Unexpected end of packet');
        }
        return this.bytes[this.offset++];
    }

    readU16(): number {
        const v = this.view.getUint16(this.offset, true);
        this.offset += 2;
        return v;
    }

    readI16(): number {
        const v = this.view.getInt16(this.offset, true);
        this.offset += 2;
        return v;
    }

    readU32(): number {
        const v = this.view.getUint32(this.offset, true);
        this.offset += 4;
        return v;
    }

    readI32(): number {
        const v = this.view.getInt32(this.offset, true);
        this.offset += 4;
        return v;
    }

    readF64(): number {
        const v = this.view.getFloat64(this.offset, true);
        this.offset += 8;
        return v;
    }

    readVarUint(): number {
        let result = 0;
        let shift = 0;
        while (true) {
            if (this.offset >= this.bytes.byteLength) {
                throw new RangeError('Unexpected end of packet while reading varuint');
            }
            const byte = this.bytes[this.offset++];
            result |= (byte & 0x7f) << shift;
            if ((byte & 0x80) === 0) {
                return result >>> 0;
            }
            shift += 7;
            if (shift > 35) {
                throw new RangeError('Varuint overflow');
            }
        }
    }

    readVarInt(): number {
        const zigzag = this.readVarUint();
        return (zigzag >>> 1) ^ -(zigzag & 1);
    }

    readCompactUint(): number {
        const encoded = this.readVarUint();
        if (encoded === 0) {
            return this.readF64();
        }
        return encoded - 1;
    }

    readCompactNumber(): number {
        const tag = this.readU8();
        if (tag === NUM_TAG_INT) return this.readVarInt();
        if (tag === NUM_TAG_QUARTER) return this.readVarInt() * 0.25;
        if (tag === NUM_TAG_HUNDREDTH) return this.readVarInt() / 100;
        if (tag === NUM_TAG_F64) return this.readF64();
        throw new RangeError(`Invalid compact number tag: ${tag}`);
    }

    readTimestamp(sentAt: number | undefined): number {
        const kind = this.readU8();
        if (kind === TS_EQ_SENT_AT) {
            if (sentAt === undefined) {
                throw new RangeError('Relative timestamp without sentAt');
            }
            return sentAt;
        }
        if (kind === TS_DELTA_I16) {
            if (sentAt === undefined) {
                throw new RangeError('Relative timestamp without sentAt');
            }
            return sentAt + this.readI16();
        }
        if (kind === TS_F64) {
            return this.readF64();
        }
        throw new RangeError(`Invalid timestamp kind: ${kind}`);
    }

    readStringRef(): string {
        const idx = this.readVarUint();
        const baseLen = this.baseStrings.length;
        if (idx < baseLen) {
            return this.baseStrings[idx];
        }
        const staged = this.stagedStrings;
        if (staged && idx - baseLen < staged.length) {
            return staged[idx - baseLen];
        }
        throw new RangeError('String table index out of bounds');
    }

    readRawString(): string {
        const byteLen = this.readVarUint();
        if (this.offset + byteLen > this.bytes.byteLength) {
            throw new RangeError('String length exceeds packet bounds');
        }
        const slice = this.bytes.subarray(this.offset, this.offset + byteLen);
        this.offset += byteLen;
        return textDecoder.decode(slice);
    }
}

function isExactQuarter(value: number): boolean {
    if (!Number.isFinite(value) || Object.is(value, -0)) return false;
    const scaled = Math.round(value * 4);
    return scaled >= -0x3fffffff && scaled <= 0x3fffffff && Object.is(scaled * 0.25, value);
}

function isExactTenth(value: number): boolean {
    if (!Number.isFinite(value) || Object.is(value, -0)) return false;
    const scaled = Math.round(value / 0.1);
    return scaled >= -0x3fffffff && scaled <= 0x3fffffff && Object.is(scaled * 0.1, value);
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

function isPlainRecord(value: unknown): value is Record<string, any> {
    return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isVec2(value: unknown): value is { x: number; y: number } {
    if (!isPlainRecord(value)) return false;
    if (typeof value.x !== 'number' || typeof value.y !== 'number') return false;
    let count = 0;
    for (const _k in value) count++;
    return count === 2;
}

function isAngleObj(value: unknown): value is { angle: number } {
    if (!isPlainRecord(value)) return false;
    if (typeof value.angle !== 'number') return false;
    let count = 0;
    for (const _k in value) count++;
    return count === 1;
}

function isPlainMovementObject(value: unknown): value is Record<string, any> {
    if (!isPlainRecord(value)) {
        return false;
    }
    for (const key in value) {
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
    if (value.position !== undefined && !isVec2(value.position)) {
        return false;
    }
    if (value.velocity !== undefined && !isVec2(value.velocity)) {
        return false;
    }
    if (value.rotation !== undefined && !isAngleObj(value.rotation)) {
        return false;
    }
    if (value.turning !== undefined && typeof value.turning !== 'number') {
        return false;
    }
    if (value.turnBack !== undefined && typeof value.turnBack !== 'boolean') {
        return false;
    }
    if (value.accelerating !== undefined && typeof value.accelerating !== 'number') {
        return false;
    }
    if (value.turnTo !== undefined && value.turnTo !== null) {
        if (typeof value.turnTo !== 'string' && !isAngleObj(value.turnTo)) {
            return false;
        }
    }
    if (
        value.targetSpeed !== undefined
        && value.targetSpeed !== null
        && typeof value.targetSpeed !== 'number'
    ) {
        return false;
    }
    return true;
}

function isStatObject(value: unknown): value is Record<string, number> {
    if (!isPlainRecord(value)) return false;
    for (const [k, v] of Object.entries(value)) {
        if (k !== 'current' && k !== 'max' && k !== 'min' && k !== 'recharge') {
            return false;
        }
        if (v !== undefined && typeof v !== 'number') {
            return false;
        }
    }
    return true;
}

function isIonizationColorState(value: unknown): value is { color: number } {
    if (!isPlainRecord(value)) return false;
    const keys = Object.keys(value);
    return keys.length === 1 && typeof value.color === 'number';
}

function isTargetState(value: unknown): value is { target?: string } {
    if (!isPlainRecord(value)) return false;
    for (const [k, v] of Object.entries(value)) {
        if (k !== 'target') return false;
        if (v !== undefined && typeof v !== 'string') return false;
    }
    return true;
}

interface SimplePatch {
    op: 'replace' | 'add' | 'remove';
    path: Array<string | number>;
    value?: unknown;
}

function isSimplePatchList(value: unknown, validator: (patch: SimplePatch) => boolean): value is SimplePatch[] {
    if (!Array.isArray(value)) return false;
    for (const item of value) {
        if (!isPlainRecord(item)) return false;
        if (item.op !== 'replace' && item.op !== 'add' && item.op !== 'remove') return false;
        if (!Array.isArray(item.path) || !item.path.every((p: unknown) => typeof p === 'string' || typeof p === 'number')) {
            return false;
        }
        for (const k of Object.keys(item)) {
            if (k !== 'op' && k !== 'path' && k !== 'value') return false;
        }
        if (!validator(item as SimplePatch)) return false;
    }
    return true;
}

function isTargetDelta(value: unknown): value is SimplePatch[] {
    return isSimplePatchList(value, patch => {
        if (patch.path.length !== 1 || patch.path[0] !== 'target') return false;
        if ('value' in patch && patch.value !== undefined && typeof patch.value !== 'string') {
            return false;
        }
        return true;
    });
}

function isIonizationColorDelta(value: unknown): value is SimplePatch[] {
    return isSimplePatchList(value, patch => (
        patch.path.length === 1
        && patch.path[0] === 'color'
        && typeof patch.value === 'number'
    ));
}

function isWeaponEntry(value: unknown): value is { count: number; firing: boolean; target?: string } {
    if (!isPlainRecord(value)) return false;
    if (typeof value.count !== 'number' || typeof value.firing !== 'boolean') return false;
    for (const [k, v] of Object.entries(value)) {
        if (k !== 'count' && k !== 'firing' && k !== 'target') return false;
        if (k === 'target' && v !== undefined && typeof v !== 'string') return false;
    }
    return true;
}

function isWeaponsState(value: unknown): value is Array<[string, { count: number; firing: boolean; target?: string }]> {
    if (!Array.isArray(value)) return false;
    for (const item of value) {
        if (!Array.isArray(item) || item.length !== 2 || typeof item[0] !== 'string' || !isWeaponEntry(item[1])) {
            return false;
        }
    }
    return true;
}

function isWeaponsDelta(value: unknown): value is SimplePatch[] {
    return isSimplePatchList(value, patch => {
        if (patch.path.length === 1 && typeof patch.path[0] === 'string') {
            if (patch.op === 'remove') return !('value' in patch);
            return isWeaponEntry(patch.value);
        }
        if (patch.path.length === 2 && typeof patch.path[0] === 'string' && typeof patch.path[1] === 'string') {
            const field = patch.path[1];
            if (field === 'firing') return typeof patch.value === 'boolean';
            if (field === 'count') return typeof patch.value === 'number';
            if (field === 'target') {
                return patch.op === 'remove'
                    ? !('value' in patch)
                    : (patch.value === undefined || typeof patch.value === 'string');
            }
        }
        return false;
    });
}

function isFireIntentShot(value: unknown): value is Record<string, any> {
    if (!isPlainRecord(value)) return false;
    if (
        typeof value.seq !== 'number'
        || typeof value.weaponId !== 'string'
        || typeof value.seed !== 'number'
        || typeof value.exitIndex !== 'number'
    ) {
        return false;
    }
    for (const [k, v] of Object.entries(value)) {
        if (v === undefined) continue;
        switch (k) {
            case 'seq':
            case 'weaponId':
            case 'seed':
            case 'exitIndex':
                break;
            case 'target':
                if (typeof v !== 'string') return false;
                break;
            case 'at':
            case 'inaccuracy':
            case 'viewDelayMs':
                if (typeof v !== 'number') return false;
                break;
            case 'position':
            case 'sourceVelocity':
                if (!isVec2(v)) return false;
                break;
            case 'rotation':
                if (!isAngleObj(v)) return false;
                break;
            default:
                return false;
        }
    }
    return true;
}

function isFireIntentObject(value: unknown): value is { shots: Array<Record<string, any>> } {
    if (!isPlainRecord(value)) return false;
    const keys = Object.keys(value);
    if (keys.length !== 1 || !Array.isArray(value.shots)) return false;
    return value.shots.every(isFireIntentShot);
}

function isFireLogShot(value: unknown): value is Record<string, any> {
    if (!isPlainRecord(value)) return false;
    if (
        typeof value.seq !== 'number'
        || typeof value.weaponId !== 'string'
        || typeof value.seed !== 'number'
        || typeof value.exitIndex !== 'number'
        || typeof value.at !== 'number'
        || !isVec2(value.position)
        || !isAngleObj(value.rotation)
    ) {
        return false;
    }
    for (const [k, v] of Object.entries(value)) {
        if (v === undefined) continue;
        switch (k) {
            case 'seq':
            case 'weaponId':
            case 'seed':
            case 'exitIndex':
            case 'at':
            case 'position':
            case 'rotation':
                break;
            case 'logSeq':
            case 'inaccuracy':
                if (typeof v !== 'number') return false;
                break;
            case 'sourceVelocity':
                if (!isVec2(v)) return false;
                break;
            case 'target':
                if (typeof v !== 'string') return false;
                break;
            default:
                return false;
        }
    }
    return true;
}

function isFireLogObject(value: unknown): value is { shots: Array<Record<string, any>>; rejectedSeqs?: number[] } {
    if (!isPlainRecord(value)) return false;
    if (!Array.isArray(value.shots) || !value.shots.every(isFireLogShot)) return false;
    for (const [k, v] of Object.entries(value)) {
        if (k === 'shots') continue;
        if (k === 'rejectedSeqs') {
            if (v !== undefined && (!Array.isArray(v) || !v.every((n: unknown) => typeof n === 'number'))) {
                return false;
            }
            continue;
        }
        return false;
    }
    return true;
}

function isShotImpact(value: unknown): value is Record<string, any> {
    if (!isPlainRecord(value)) return false;
    if (
        typeof value.impactSeq !== 'number'
        || typeof value.seq !== 'number'
        || typeof value.at !== 'number'
        || !isVec2(value.position)
    ) {
        return false;
    }
    for (const [k, v] of Object.entries(value)) {
        if (v === undefined) continue;
        if (k === 'impactSeq' || k === 'seq' || k === 'at' || k === 'position') continue;
        if (k === 'target') {
            if (typeof v !== 'string') return false;
            continue;
        }
        if (k === 'kind') {
            if (v !== 'projectile' && v !== 'beam' && v !== 'blast') return false;
            continue;
        }
        return false;
    }
    return true;
}

function isShotImpactLogObject(value: unknown): value is { impacts: Array<Record<string, any>> } {
    if (!isPlainRecord(value)) return false;
    const keys = Object.keys(value);
    if (keys.length !== 1 || !Array.isArray(value.impacts)) return false;
    return value.impacts.every(isShotImpact);
}

interface ExtractedComponentEntry {
    compId: number;
    value: any;
}

interface ExtractedEntityDelta {
    uuid: string;
    componentStates?: ExtractedComponentEntry[];
    componentDeltas?: ExtractedComponentEntry[];
    removeComponents?: string[];
    isMovementOnly: boolean;
    movementSection?: 'componentStates' | 'componentDeltas';
}

function validateComponentPayload(compId: number, section: 'componentStates' | 'componentDeltas', value: unknown): boolean {
    switch (compId) {
        case COMP_MOVEMENT:
            return isPlainMovementObject(value);
        case COMP_SHIELD:
        case COMP_ARMOR:
        case COMP_IONIZATION:
            return isStatObject(value);
        case COMP_IONIZATION_COLOR:
            return section === 'componentStates'
                ? isIonizationColorState(value)
                : isIonizationColorDelta(value);
        case COMP_TARGET:
            return section === 'componentStates'
                ? isTargetState(value)
                : isTargetDelta(value);
        case COMP_FIRE_INTENT:
            return isFireIntentObject(value);
        case COMP_FIRE_LOG:
            return isFireLogObject(value);
        case COMP_SHOT_IMPACT_LOG:
            return isShotImpactLogObject(value);
        case COMP_WEAPONS_STATE:
            return section === 'componentStates'
                ? isWeaponsState(value)
                : isWeaponsDelta(value);
        default:
            return false;
    }
}

function extractFastDeltas(deltaArray: unknown): ExtractedEntityDelta[] | undefined {
    if (!Array.isArray(deltaArray)) return undefined;
    const entries: ExtractedEntityDelta[] = [];

    for (const item of deltaArray) {
        if (!Array.isArray(item) || item.length !== 2 || typeof item[0] !== 'string') {
            return undefined;
        }
        const [uuid, entityDelta] = item as [string, Record<string, any>];
        if (!isPlainRecord(entityDelta)) {
            return undefined;
        }
        for (const key in entityDelta) {
            if (key !== 'componentStates' && key !== 'componentDeltas' && key !== 'removeComponents') {
                return undefined;
            }
        }

        let componentStates: ExtractedComponentEntry[] | undefined;
        if (entityDelta.componentStates !== undefined) {
            if (!Array.isArray(entityDelta.componentStates)) return undefined;
            if (entityDelta.componentStates.length > 0) {
                componentStates = [];
                for (const entry of entityDelta.componentStates) {
                    if (!Array.isArray(entry) || entry.length !== 2 || typeof entry[0] !== 'string') {
                        return undefined;
                    }
                    const compId = COMP_NAME_TO_ID.get(entry[0]);
                    if (compId === undefined || !validateComponentPayload(compId, 'componentStates', entry[1])) {
                        return undefined;
                    }
                    componentStates.push({ compId, value: entry[1] });
                }
            }
        }

        let componentDeltas: ExtractedComponentEntry[] | undefined;
        if (entityDelta.componentDeltas !== undefined) {
            if (!Array.isArray(entityDelta.componentDeltas)) return undefined;
            if (entityDelta.componentDeltas.length > 0) {
                componentDeltas = [];
                for (const entry of entityDelta.componentDeltas) {
                    if (!Array.isArray(entry) || entry.length !== 2 || typeof entry[0] !== 'string') {
                        return undefined;
                    }
                    const compId = COMP_NAME_TO_ID.get(entry[0]);
                    if (compId === undefined || !validateComponentPayload(compId, 'componentDeltas', entry[1])) {
                        return undefined;
                    }
                    componentDeltas.push({ compId, value: entry[1] });
                }
            }
        }

        let removeComponents: string[] | undefined;
        if (entityDelta.removeComponents !== undefined) {
            if (!Array.isArray(entityDelta.removeComponents)
                || !entityDelta.removeComponents.every((r: unknown) => typeof r === 'string')) {
                return undefined;
            }
            if (entityDelta.removeComponents.length > 0) {
                removeComponents = entityDelta.removeComponents;
            }
        }

        if (!componentStates && !componentDeltas && !removeComponents) {
            return undefined;
        }

        const isMoveStateOnly = Boolean(
            componentStates?.length === 1
            && componentStates[0].compId === COMP_MOVEMENT
            && !componentDeltas
            && !removeComponents,
        );
        const isMoveDeltaOnly = Boolean(
            componentDeltas?.length === 1
            && componentDeltas[0].compId === COMP_MOVEMENT
            && !componentStates
            && !removeComponents,
        );
        const isMovementOnly = isMoveStateOnly || isMoveDeltaOnly;

        entries.push({
            uuid,
            componentStates,
            componentDeltas,
            removeComponents,
            isMovementOnly,
            movementSection: isMoveStateOnly
                ? 'componentStates'
                : isMoveDeltaOnly
                    ? 'componentDeltas'
                    : undefined,
        });
    }

    return entries;
}

function writeCompactVec2(writer: BinaryWriter, v: { x: number; y: number }, scale: 'quarter' | 'tenth'): void {
    if (scale === 'quarter' && isExactQuarter(v.x) && isExactQuarter(v.y)) {
        writer.writeU8(1);
        writer.writeVarInt(Math.round(v.x * 4));
        writer.writeVarInt(Math.round(v.y * 4));
    } else if (scale === 'tenth' && isExactTenth(v.x) && isExactTenth(v.y)) {
        writer.writeU8(2);
        writer.writeVarInt(Math.round(v.x / 0.1));
        writer.writeVarInt(Math.round(v.y / 0.1));
    } else {
        writer.writeU8(0);
        writer.writeF64(v.x);
        writer.writeF64(v.y);
    }
}

function readCompactVec2(reader: BinaryReader): { x: number; y: number } {
    const mode = reader.readU8();
    if (mode === 1) {
        return { x: reader.readVarInt() * 0.25, y: reader.readVarInt() * 0.25 };
    }
    if (mode === 2) {
        return { x: reader.readVarInt() * 0.1, y: reader.readVarInt() * 0.1 };
    }
    return { x: reader.readF64(), y: reader.readF64() };
}

function writeCompactAngle(writer: BinaryWriter, angle: number): void {
    if (isExactMilliAngle(angle)) {
        writer.writeU8(1);
        writer.writeVarInt(Math.round(angle / 0.001));
    } else {
        writer.writeU8(0);
        writer.writeF64(angle);
    }
}

function readCompactAngle(reader: BinaryReader): number {
    const mode = reader.readU8();
    return mode === 1 ? reader.readVarInt() * 0.001 : reader.readF64();
}

const STANDARD_MOVEMENT_MASK =
    MOVE_HAS_POSITION | MOVE_HAS_VELOCITY | MOVE_HAS_ROTATION
    | MOVE_HAS_TURNING | MOVE_HAS_TURN_BACK | MOVE_HAS_ACCELERATING;

function writeMovementObject(writer: BinaryWriter, m: Record<string, any>): void {
    let mask = 0;
    let mask2 = 0;
    const pos = m.position;
    const vel = m.velocity;
    const rot = m.rotation;
    const hasPos = pos !== undefined;
    const hasVel = vel !== undefined;
    const hasRot = rot !== undefined;
    const hasTurning = m.turning !== undefined;
    const hasTurnBack = m.turnBack !== undefined;
    const hasAcc = m.accelerating !== undefined;
    const hasTurnTo = m.turnTo !== undefined;
    const hasTargetSpeed = m.targetSpeed !== undefined;

    if (hasPos) mask |= MOVE_HAS_POSITION;
    if (hasVel) mask |= MOVE_HAS_VELOCITY;
    if (hasRot) mask |= MOVE_HAS_ROTATION;
    if (hasTurning) mask |= MOVE_HAS_TURNING;
    if (hasTurnBack) mask |= MOVE_HAS_TURN_BACK;
    if (hasAcc) mask |= MOVE_HAS_ACCELERATING;
    if (hasTurnTo) mask |= MOVE_HAS_TURN_TO;
    if (hasTargetSpeed) mask |= MOVE_HAS_TARGET_SPEED;

    let qpx = 0, qpy = 0;
    let qPos = false;
    if (hasPos) {
        const px = pos.x;
        const py = pos.y;
        if (Number.isFinite(px) && Number.isFinite(py) && !Object.is(px, -0) && !Object.is(py, -0)) {
            qpx = Math.round(px * 4);
            qpy = Math.round(py * 4);
            qPos = qpx >= -0x3fffffff && qpx <= 0x3fffffff
                && qpy >= -0x3fffffff && qpy <= 0x3fffffff
                && Object.is(qpx * 0.25, px) && Object.is(qpy * 0.25, py);
        }
    }
    let qvx = 0, qvy = 0;
    let qVel = false;
    if (hasVel) {
        const vx = vel.x;
        const vy = vel.y;
        if (Number.isFinite(vx) && Number.isFinite(vy) && !Object.is(vx, -0) && !Object.is(vy, -0)) {
            qvx = Math.round(vx / 0.1);
            qvy = Math.round(vy / 0.1);
            qVel = qvx >= -0x3fffffff && qvx <= 0x3fffffff
                && qvy >= -0x3fffffff && qvy <= 0x3fffffff
                && Object.is(qvx * 0.1, vx) && Object.is(qvy * 0.1, vy);
        }
    }
    let qra = 0;
    let qRot = false;
    if (hasRot) {
        const ra = rot.angle;
        if (Number.isFinite(ra) && !Object.is(ra, -0)) {
            qra = Math.round(ra / 0.001);
            qRot = qra >= -32767 && qra <= 32767 && Object.is(qra * 0.001, ra);
        }
    }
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
            writer.writeVarInt(qpx);
            writer.writeVarInt(qpy);
        } else {
            writer.writeF64(pos.x);
            writer.writeF64(pos.y);
        }
    }
    if (hasVel) {
        if (qVel) {
            writer.writeVarInt(qvx);
            writer.writeVarInt(qvy);
        } else {
            writer.writeF64(vel.x);
            writer.writeF64(vel.y);
        }
    }
    if (hasRot) {
        if (qRot) {
            writer.writeVarInt(qra);
        } else {
            writer.writeF64(rot.angle);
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
            writeCompactAngle(writer, m.turnTo.angle);
        } else if (turnToKind === 2) {
            writer.writeStringRef(m.turnTo);
        }
    }
    if (hasTargetSpeed && m.targetSpeed !== null) {
        writer.writeCompactNumber(m.targetSpeed);
    }
}

function readMovementObject(reader: BinaryReader): Record<string, any> {
    const mask = reader.readU8();
    const mask2 = reader.readU8();

    // Fast monomorphic literal path for standard 6-field MovementState (99.9% of packets).
    if (mask === STANDARD_MOVEMENT_MASK) {
        const position = (mask2 & MOVE2_QUANTIZED_POS)
            ? { x: reader.readVarInt() * 0.25, y: reader.readVarInt() * 0.25 }
            : { x: reader.readF64(), y: reader.readF64() };
        const velocity = (mask2 & MOVE2_QUANTIZED_VEL)
            ? { x: reader.readVarInt() * 0.1, y: reader.readVarInt() * 0.1 }
            : { x: reader.readF64(), y: reader.readF64() };
        const rotation = (mask2 & MOVE2_QUANTIZED_ROT)
            ? { angle: reader.readVarInt() * 0.001 }
            : { angle: reader.readF64() };
        let turning: number;
        let accelerating: number;
        if (mask2 & MOVE2_COMPACT_CONTROLS) {
            const packed = reader.readU8();
            turning = decodeSmallIntControl((packed >> 2) & 0x03);
            accelerating = decodeSmallIntControl(packed & 0x03);
        } else {
            turning = reader.readF64();
            accelerating = reader.readF64();
        }
        return {
            position,
            velocity,
            rotation,
            turning,
            turnBack: (mask2 & MOVE2_TURN_BACK_VALUE) !== 0,
            accelerating,
        };
    }

    const out: Record<string, any> = {};

    if (mask & MOVE_HAS_POSITION) {
        if (mask2 & MOVE2_QUANTIZED_POS) {
            out.position = {
                x: reader.readVarInt() * 0.25,
                y: reader.readVarInt() * 0.25,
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
                x: reader.readVarInt() * 0.1,
                y: reader.readVarInt() * 0.1,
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
            out.rotation = { angle: reader.readVarInt() * 0.001 };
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
        else if (kind === 1) out.turnTo = { angle: readCompactAngle(reader) };
        else out.turnTo = reader.readStringRef();
    }
    if (mask & MOVE_HAS_TARGET_SPEED) {
        if (mask2 & MOVE2_TARGET_SPEED_NULL) {
            out.targetSpeed = null;
        } else {
            out.targetSpeed = reader.readCompactNumber();
        }
    }
    return out;
}

function writeStatObject(writer: BinaryWriter, stat: Record<string, number>): void {
    let mask = 0;
    if (stat.current !== undefined) mask |= 1 << 0;
    if (stat.max !== undefined) mask |= 1 << 1;
    if (stat.min !== undefined) mask |= 1 << 2;
    if (stat.recharge !== undefined) mask |= 1 << 3;
    writer.writeU8(mask);
    if (mask & (1 << 0)) writer.writeCompactNumber(stat.current);
    if (mask & (1 << 1)) writer.writeCompactNumber(stat.max);
    if (mask & (1 << 2)) writer.writeCompactNumber(stat.min);
    if (mask & (1 << 3)) writer.writeCompactNumber(stat.recharge);
}

function readStatObject(reader: BinaryReader): Record<string, number> {
    const mask = reader.readU8();
    const out: Record<string, number> = {};
    if (mask & (1 << 0)) out.current = reader.readCompactNumber();
    if (mask & (1 << 1)) out.max = reader.readCompactNumber();
    if (mask & (1 << 2)) out.min = reader.readCompactNumber();
    if (mask & (1 << 3)) out.recharge = reader.readCompactNumber();
    return out;
}

function encodePatchOp(op: 'replace' | 'add' | 'remove'): number {
    return op === 'replace' ? 0 : op === 'add' ? 1 : 2;
}

function decodePatchOp(code: number): 'replace' | 'add' | 'remove' {
    return code === 0 ? 'replace' : code === 1 ? 'add' : 'remove';
}

function writeTargetState(writer: BinaryWriter, value: { target?: string }): void {
    if (typeof value.target === 'string') {
        writer.writeU8(1);
        writer.writeStringRef(value.target);
    } else {
        writer.writeU8(0);
    }
}

function readTargetState(reader: BinaryReader): { target?: string } {
    const has = reader.readU8();
    return has === 1 ? { target: reader.readStringRef() } : {};
}

function writeTargetDelta(writer: BinaryWriter, patches: SimplePatch[]): void {
    writer.writeVarUint(patches.length);
    for (const p of patches) {
        const hasStr = typeof p.value === 'string';
        writer.writeU8((encodePatchOp(p.op) & 0x03) | (hasStr ? 0x04 : 0));
        if (hasStr) {
            writer.writeStringRef(p.value as string);
        }
    }
}

function readTargetDelta(reader: BinaryReader): SimplePatch[] {
    const count = reader.readBoundedCount(4096, 1);
    const out: SimplePatch[] = new Array(count);
    for (let i = 0; i < count; i++) {
        const header = reader.readU8();
        const op = decodePatchOp(header & 0x03);
        const patch: SimplePatch = { op, path: ['target'] };
        if (header & 0x04) {
            patch.value = reader.readStringRef();
        }
        out[i] = patch;
    }
    return out;
}

function writeWeaponEntry(writer: BinaryWriter, entry: { count: number; firing: boolean; target?: string }): void {
    let flags = 0;
    if (entry.firing) flags |= 1 << 0;
    if (typeof entry.target === 'string') flags |= 1 << 1;
    writer.writeU8(flags);
    writer.writeCompactNumber(entry.count);
    if (flags & (1 << 1)) {
        writer.writeStringRef(entry.target!);
    }
}

function readWeaponEntry(reader: BinaryReader): { count: number; firing: boolean; target?: string } {
    const flags = reader.readU8();
    const count = reader.readCompactNumber();
    const out: { count: number; firing: boolean; target?: string } = {
        count,
        firing: (flags & (1 << 0)) !== 0,
    };
    if (flags & (1 << 1)) {
        out.target = reader.readStringRef();
    }
    return out;
}

function writeWeaponsState(
    writer: BinaryWriter,
    entries: Array<[string, { count: number; firing: boolean; target?: string }]>,
): void {
    writer.writeVarUint(entries.length);
    for (const [weaponId, entry] of entries) {
        writer.writeStringRef(weaponId);
        writeWeaponEntry(writer, entry);
    }
}

function readWeaponsState(
    reader: BinaryReader,
): Array<[string, { count: number; firing: boolean; target?: string }]> {
    const count = reader.readBoundedCount(4096, 3);
    const out: Array<[string, { count: number; firing: boolean; target?: string }]> = new Array(count);
    for (let i = 0; i < count; i++) {
        const weaponId = reader.readStringRef();
        out[i] = [weaponId, readWeaponEntry(reader)];
    }
    return out;
}

function writeWeaponsDelta(writer: BinaryWriter, patches: SimplePatch[]): void {
    writer.writeVarUint(patches.length);
    for (const p of patches) {
        const opCode = encodePatchOp(p.op) & 0x03;
        if (p.path.length === 1) {
            const kind = p.op === 'remove' ? 0 : 1;
            writer.writeU8((kind << 2) | opCode);
            writer.writeStringRef(p.path[0] as string);
            if (kind === 1) {
                writeWeaponEntry(writer, p.value as { count: number; firing: boolean; target?: string });
            }
        } else {
            const field = p.path[1] as string;
            if (field === 'firing') {
                const kind = p.value ? 3 : 2;
                writer.writeU8((kind << 2) | opCode);
                writer.writeStringRef(p.path[0] as string);
            } else if (field === 'count') {
                writer.writeU8((4 << 2) | opCode);
                writer.writeStringRef(p.path[0] as string);
                writer.writeCompactNumber(p.value as number);
            } else {
                const hasStr = typeof p.value === 'string';
                const kind = hasStr ? 6 : 5;
                writer.writeU8((kind << 2) | opCode);
                writer.writeStringRef(p.path[0] as string);
                if (hasStr) {
                    writer.writeStringRef(p.value as string);
                }
            }
        }
    }
}

function readWeaponsDelta(reader: BinaryReader): SimplePatch[] {
    const count = reader.readBoundedCount(4096, 2);
    const out: SimplePatch[] = new Array(count);
    for (let i = 0; i < count; i++) {
        const header = reader.readU8();
        const op = decodePatchOp(header & 0x03);
        const kind = header >> 2;
        const weaponId = reader.readStringRef();
        switch (kind) {
            case 0:
                out[i] = { op, path: [weaponId] };
                break;
            case 1:
                out[i] = { op, path: [weaponId], value: readWeaponEntry(reader) };
                break;
            case 2:
                out[i] = { op, path: [weaponId, 'firing'], value: false };
                break;
            case 3:
                out[i] = { op, path: [weaponId, 'firing'], value: true };
                break;
            case 4:
                out[i] = { op, path: [weaponId, 'count'], value: reader.readCompactNumber() };
                break;
            case 5:
                out[i] = { op, path: [weaponId, 'target'] };
                break;
            case 6:
                out[i] = { op, path: [weaponId, 'target'], value: reader.readStringRef() };
                break;
            default:
                throw new RangeError(`Unknown weapon patch kind ${kind}`);
        }
    }
    return out;
}

function writeFireIntentObject(
    writer: BinaryWriter,
    value: { shots: Array<Record<string, any>> },
    sentAt: number | undefined,
): void {
    writer.writeVarUint(value.shots.length);
    for (const s of value.shots) {
        let mask = 0;
        if (s.target !== undefined) mask |= 1 << 0;
        if (s.at !== undefined) mask |= 1 << 1;
        if (s.position !== undefined) mask |= 1 << 2;
        if (s.rotation !== undefined) mask |= 1 << 3;
        if (s.sourceVelocity !== undefined) mask |= 1 << 4;
        if (s.inaccuracy !== undefined) mask |= 1 << 5;
        if (s.viewDelayMs !== undefined) mask |= 1 << 6;
        writer.writeU8(mask);
        writer.writeCompactUint(s.seq);
        writer.writeStringRef(s.weaponId);
        writer.writeCompactUint(s.seed);
        writer.writeCompactUint(s.exitIndex);
        if (mask & (1 << 0)) writer.writeStringRef(s.target);
        if (mask & (1 << 1)) writer.writeTimestamp(s.at, sentAt);
        if (mask & (1 << 2)) writeCompactVec2(writer, s.position, 'quarter');
        if (mask & (1 << 3)) writeCompactAngle(writer, s.rotation.angle);
        if (mask & (1 << 4)) writeCompactVec2(writer, s.sourceVelocity, 'tenth');
        if (mask & (1 << 5)) writer.writeCompactNumber(s.inaccuracy);
        if (mask & (1 << 6)) writer.writeCompactNumber(s.viewDelayMs);
    }
}

function readFireIntentObject(
    reader: BinaryReader,
    sentAt: number | undefined,
): { shots: Array<Record<string, any>> } {
    const count = reader.readBoundedCount(1024, 5);
    const shots: Array<Record<string, any>> = new Array(count);
    for (let i = 0; i < count; i++) {
        const mask = reader.readU8();
        const shot: Record<string, any> = {
            seq: reader.readCompactUint(),
            weaponId: reader.readStringRef(),
            seed: reader.readCompactUint(),
            exitIndex: reader.readCompactUint(),
        };
        if (mask & (1 << 0)) shot.target = reader.readStringRef();
        if (mask & (1 << 1)) shot.at = reader.readTimestamp(sentAt);
        if (mask & (1 << 2)) shot.position = readCompactVec2(reader);
        if (mask & (1 << 3)) shot.rotation = { angle: readCompactAngle(reader) };
        if (mask & (1 << 4)) shot.sourceVelocity = readCompactVec2(reader);
        if (mask & (1 << 5)) shot.inaccuracy = reader.readCompactNumber();
        if (mask & (1 << 6)) shot.viewDelayMs = reader.readCompactNumber();
        shots[i] = shot;
    }
    return { shots };
}

function writeFireLogObject(
    writer: BinaryWriter,
    value: { shots: Array<Record<string, any>>; rejectedSeqs?: number[] },
    sentAt: number | undefined,
): void {
    const hasRejected = value.rejectedSeqs !== undefined;
    writer.writeU8(hasRejected ? 1 : 0);
    writer.writeVarUint(value.shots.length);
    for (const s of value.shots) {
        let mask = 0;
        if (s.logSeq !== undefined) mask |= 1 << 0;
        if (s.sourceVelocity !== undefined) mask |= 1 << 1;
        if (s.target !== undefined) mask |= 1 << 2;
        if (s.inaccuracy !== undefined) mask |= 1 << 3;
        writer.writeU8(mask);
        writer.writeCompactUint(s.seq);
        writer.writeStringRef(s.weaponId);
        writer.writeCompactUint(s.seed);
        writer.writeCompactUint(s.exitIndex);
        writer.writeTimestamp(s.at, sentAt);
        writeCompactVec2(writer, s.position, 'quarter');
        writeCompactAngle(writer, s.rotation.angle);
        if (mask & (1 << 0)) writer.writeCompactUint(s.logSeq);
        if (mask & (1 << 1)) writeCompactVec2(writer, s.sourceVelocity, 'tenth');
        if (mask & (1 << 2)) writer.writeStringRef(s.target);
        if (mask & (1 << 3)) writer.writeCompactNumber(s.inaccuracy);
    }
    if (hasRejected) {
        writer.writeVarUint(value.rejectedSeqs!.length);
        for (const seq of value.rejectedSeqs!) {
            writer.writeCompactUint(seq);
        }
    }
}

function readFireLogObject(
    reader: BinaryReader,
    sentAt: number | undefined,
): { shots: Array<Record<string, any>>; rejectedSeqs?: number[] } {
    const hasRejected = reader.readU8() !== 0;
    const count = reader.readBoundedCount(1024, 8);
    const shots: Array<Record<string, any>> = new Array(count);
    for (let i = 0; i < count; i++) {
        const mask = reader.readU8();
        const shot: Record<string, any> = {
            seq: reader.readCompactUint(),
            weaponId: reader.readStringRef(),
            seed: reader.readCompactUint(),
            exitIndex: reader.readCompactUint(),
            at: reader.readTimestamp(sentAt),
            position: readCompactVec2(reader),
            rotation: { angle: readCompactAngle(reader) },
        };
        if (mask & (1 << 0)) shot.logSeq = reader.readCompactUint();
        if (mask & (1 << 1)) shot.sourceVelocity = readCompactVec2(reader);
        if (mask & (1 << 2)) shot.target = reader.readStringRef();
        if (mask & (1 << 3)) shot.inaccuracy = reader.readCompactNumber();
        shots[i] = shot;
    }
    const out: { shots: Array<Record<string, any>>; rejectedSeqs?: number[] } = { shots };
    if (hasRejected) {
        const rCount = reader.readBoundedCount(1024, 1);
        const rejected: number[] = new Array(rCount);
        for (let i = 0; i < rCount; i++) {
            rejected[i] = reader.readCompactUint();
        }
        out.rejectedSeqs = rejected;
    }
    return out;
}

function writeShotImpactLogObject(
    writer: BinaryWriter,
    value: { impacts: Array<Record<string, any>> },
    sentAt: number | undefined,
): void {
    writer.writeVarUint(value.impacts.length);
    for (const imp of value.impacts) {
        let mask = 0;
        if (imp.target !== undefined) mask |= 1 << 0;
        if (imp.kind !== undefined) {
            const kCode = imp.kind === 'projectile' ? 1 : imp.kind === 'beam' ? 2 : 3;
            mask |= kCode << 1;
        }
        writer.writeU8(mask);
        writer.writeCompactUint(imp.impactSeq);
        writer.writeCompactUint(imp.seq);
        writer.writeTimestamp(imp.at, sentAt);
        writeCompactVec2(writer, imp.position, 'quarter');
        if (mask & (1 << 0)) writer.writeStringRef(imp.target);
    }
}

function readShotImpactLogObject(
    reader: BinaryReader,
    sentAt: number | undefined,
): { impacts: Array<Record<string, any>> } {
    const count = reader.readBoundedCount(1024, 5);
    const impacts: Array<Record<string, any>> = new Array(count);
    for (let i = 0; i < count; i++) {
        const mask = reader.readU8();
        const imp: Record<string, any> = {
            impactSeq: reader.readCompactUint(),
            seq: reader.readCompactUint(),
            at: reader.readTimestamp(sentAt),
            position: readCompactVec2(reader),
        };
        if (mask & (1 << 0)) imp.target = reader.readStringRef();
        const kCode = (mask >> 1) & 0x03;
        if (kCode === 1) imp.kind = 'projectile';
        else if (kCode === 2) imp.kind = 'beam';
        else if (kCode === 3) imp.kind = 'blast';
        impacts[i] = imp;
    }
    return { impacts };
}

function writeComponentEntry(
    writer: BinaryWriter,
    entry: ExtractedComponentEntry,
    section: 'componentStates' | 'componentDeltas',
    sentAt: number | undefined,
): void {
    writer.writeU8(entry.compId);
    switch (entry.compId) {
        case COMP_MOVEMENT:
            writeMovementObject(writer, entry.value);
            break;
        case COMP_SHIELD:
        case COMP_ARMOR:
        case COMP_IONIZATION:
            writeStatObject(writer, entry.value);
            break;
        case COMP_IONIZATION_COLOR:
            if (section === 'componentStates') {
                writer.writeCompactNumber(entry.value.color);
            } else {
                const patches = entry.value as SimplePatch[];
                writer.writeVarUint(patches.length);
                for (const p of patches) {
                    writer.writeU8(encodePatchOp(p.op));
                    writer.writeCompactNumber(p.value as number);
                }
            }
            break;
        case COMP_TARGET:
            if (section === 'componentStates') {
                writeTargetState(writer, entry.value);
            } else {
                writeTargetDelta(writer, entry.value);
            }
            break;
        case COMP_FIRE_INTENT:
            writeFireIntentObject(writer, entry.value, sentAt);
            break;
        case COMP_FIRE_LOG:
            writeFireLogObject(writer, entry.value, sentAt);
            break;
        case COMP_SHOT_IMPACT_LOG:
            writeShotImpactLogObject(writer, entry.value, sentAt);
            break;
        case COMP_WEAPONS_STATE:
            if (section === 'componentStates') {
                writeWeaponsState(writer, entry.value);
            } else {
                writeWeaponsDelta(writer, entry.value);
            }
            break;
    }
}

function readComponentEntry(
    reader: BinaryReader,
    section: 'componentStates' | 'componentDeltas',
    sentAt: number | undefined,
): [string, any] {
    const compId = reader.readU8();
    const name = COMP_ID_TO_NAME[compId];
    if (name === undefined) {
        throw new RangeError(`Unknown component id ${compId}`);
    }
    switch (compId) {
        case COMP_MOVEMENT:
            return [name, readMovementObject(reader)];
        case COMP_SHIELD:
        case COMP_ARMOR:
        case COMP_IONIZATION:
            return [name, readStatObject(reader)];
        case COMP_IONIZATION_COLOR:
            if (section === 'componentStates') {
                return [name, { color: reader.readCompactNumber() }];
            } else {
                const count = reader.readBoundedCount(4096, 2);
                const patches: SimplePatch[] = new Array(count);
                for (let i = 0; i < count; i++) {
                    patches[i] = {
                        op: decodePatchOp(reader.readU8()),
                        path: ['color'],
                        value: reader.readCompactNumber(),
                    };
                }
                return [name, patches];
            }
        case COMP_TARGET:
            return [
                name,
                section === 'componentStates'
                    ? readTargetState(reader)
                    : readTargetDelta(reader),
            ];
        case COMP_FIRE_INTENT:
            return [name, readFireIntentObject(reader, sentAt)];
        case COMP_FIRE_LOG:
            return [name, readFireLogObject(reader, sentAt)];
        case COMP_SHOT_IMPACT_LOG:
            return [name, readShotImpactLogObject(reader, sentAt)];
        case COMP_WEAPONS_STATE:
            return [
                name,
                section === 'componentStates'
                    ? readWeaponsState(reader)
                    : readWeaponsDelta(reader),
            ];
        default:
            throw new RangeError(`Unhandled component id ${compId}`);
    }
}

interface ParsedFastEnvelope {
    commMsg: Record<string, any>;
    roomMsg: Record<string, any>;
    innerMsg: Record<string, any>;
    deltaEntries: ExtractedEntityDelta[];
}

function inspectFastEnvelope(socketMessage: SocketMessage): ParsedFastEnvelope | undefined {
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
    if (
        commMsg.destination !== undefined
        && typeof commMsg.destination !== 'string'
        && !(Array.isArray(commMsg.destination) && commMsg.destination.every((d: unknown) => typeof d === 'string'))
    ) {
        return undefined;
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
    let innerKeyCount = 0;
    for (const k in innerMsg) {
        if (innerMsg[k] === undefined) continue;
        if (!ALLOWED_FAST_MESSAGE_KEYS.has(k)) {
            return undefined;
        }
        innerKeyCount++;
    }
    if (innerKeyCount === 0) {
        return undefined;
    }

    let deltaEntries: ExtractedEntityDelta[] = [];
    if (innerMsg.delta !== undefined) {
        const extracted = extractFastDeltas(innerMsg.delta);
        if (!extracted) {
            return undefined;
        }
        deltaEntries = extracted;
    }

    if (innerMsg.stateHashes !== undefined) {
        if (
            !Array.isArray(innerMsg.stateHashes)
            || !innerMsg.stateHashes.every(
                (e: unknown) => Array.isArray(e) && e.length === 2 && typeof e[0] === 'string' && typeof e[1] === 'number',
            )
        ) {
            return undefined;
        }
    }

    if (innerMsg.inputs !== undefined) {
        if (!Array.isArray(innerMsg.inputs)) return undefined;
        for (const entry of innerMsg.inputs) {
            if (!Array.isArray(entry) || entry.length !== 2 || typeof entry[0] !== 'string' || !Array.isArray(entry[1])) {
                return undefined;
            }
            for (const cmd of entry[1]) {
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
        for (const entry of innerMsg.inputAcks) {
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
        if (
            !Array.isArray(innerMsg.movementTimestamps)
            || !innerMsg.movementTimestamps.every(
                (e: unknown) => Array.isArray(e) && e.length === 2 && typeof e[0] === 'string' && typeof e[1] === 'number',
            )
        ) {
            return undefined;
        }
    }

    if (innerMsg.movementSequences !== undefined) {
        if (
            !Array.isArray(innerMsg.movementSequences)
            || !innerMsg.movementSequences.every(
                (e: unknown) => Array.isArray(e) && e.length === 2 && typeof e[0] === 'string' && typeof e[1] === 'number',
            )
        ) {
            return undefined;
        }
    }

    return { commMsg, roomMsg, innerMsg, deltaEntries };
}

function keysAlignWithDeltas(
    pairs: Array<[string, number]>,
    deltaEntries: ExtractedEntityDelta[],
): boolean {
    if (pairs.length !== deltaEntries.length) return false;
    for (let i = 0; i < pairs.length; i++) {
        if (pairs[i][0] !== deltaEntries[i].uuid) return false;
    }
    return true;
}

/**
 * Encodes a high-frequency gameplay or combat `SocketMessage` into a compact
 * protocol v2 binary `Uint8Array` frame with lossless fixed-point quantization
 * and session-scoped 16-bit string aliases for ordered reliable WebSockets.
 *
 * Returns `undefined` for control/full-state/chat packets that should use the
 * standard JSON frame path.
 */
export function tryEncodeFastBinaryPacket(
    socketMessage: SocketMessage,
    session: BinaryPacketSession,
): Uint8Array | undefined {
    const inspected = inspectFastEnvelope(socketMessage);
    if (!inspected) {
        return undefined;
    }
    const { commMsg, roomMsg, innerMsg, deltaEntries } = inspected;
    const body = pooledBodyWriter;
    body.reset(session);
    try {
    const sentAt = typeof innerMsg.sentAt === 'number' ? innerMsg.sentAt : undefined;

    let flags1 = 0;
    let flags2 = 0;
    if (typeof commMsg.source === 'string') flags1 |= FLAG_HAS_SOURCE;
    if (typeof commMsg.destination === 'string') flags1 |= FLAG_HAS_DEST_STRING;
    else if (Array.isArray(commMsg.destination)) flags1 |= FLAG_HAS_DEST_ARRAY;
    if (sentAt !== undefined) flags1 |= FLAG_HAS_SENT_AT;
    if (innerMsg.clockProbe !== undefined) flags1 |= FLAG_HAS_CLOCK_PROBE;
    if (innerMsg.clockReply !== undefined) flags1 |= FLAG_HAS_CLOCK_REPLY;
    if (Array.isArray(innerMsg.inputs)) flags1 |= FLAG_HAS_INPUTS;

    if (Array.isArray(innerMsg.inputAcks)) flags2 |= FLAG2_HAS_INPUT_ACKS;
    if (innerMsg.delta !== undefined) flags2 |= FLAG2_HAS_DELTAS;

    const movementTimestamps = Array.isArray(innerMsg.movementTimestamps)
        ? innerMsg.movementTimestamps as Array<[string, number]>
        : undefined;
    const alignedTimestamps = Boolean(
        movementTimestamps
        && innerMsg.delta !== undefined
        && keysAlignWithDeltas(movementTimestamps, deltaEntries),
    );
    const allTimestampsEqSentAt = Boolean(
        alignedTimestamps
        && sentAt !== undefined
        && movementTimestamps!.every(([, at]) => Object.is(at, sentAt)),
    );
    if (movementTimestamps) {
        flags2 |= FLAG2_HAS_MOVEMENT_TIMESTAMPS;
        if (alignedTimestamps) flags2 |= FLAG2_ALIGNED_MOVEMENT_TIMESTAMPS;
        if (allTimestampsEqSentAt) flags2 |= FLAG2_ALL_TIMESTAMPS_EQ_SENT_AT;
    }

    const movementSequences = Array.isArray(innerMsg.movementSequences)
        ? innerMsg.movementSequences as Array<[string, number]>
        : undefined;
    const alignedSequences = Boolean(
        movementSequences
        && innerMsg.delta !== undefined
        && keysAlignWithDeltas(movementSequences, deltaEntries),
    );
    if (movementSequences) {
        flags2 |= FLAG2_HAS_MOVEMENT_SEQUENCES;
        if (alignedSequences) flags2 |= FLAG2_ALIGNED_MOVEMENT_SEQUENCES;
    }

    if (Array.isArray(innerMsg.stateHashes)) {
        flags2 |= FLAG2_HAS_STATE_HASHES;
    }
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
        body.writeVarUint(commMsg.destination.length);
        for (const dest of commMsg.destination) {
            body.writeStringRef(dest);
        }
    }

    if (flags1 & FLAG_HAS_SENT_AT) {
        body.writeF64(sentAt!);
    }
    if (flags1 & FLAG_HAS_CLOCK_PROBE) {
        body.writeCompactUint(innerMsg.clockProbe.id);
    }
    if (flags1 & FLAG_HAS_CLOCK_REPLY) {
        body.writeCompactUint(innerMsg.clockReply.id);
        body.writeTimestamp(innerMsg.clockReply.receivedAt, sentAt);
        body.writeTimestamp(innerMsg.clockReply.sentAt, sentAt);
    }

    if (flags1 & FLAG_HAS_INPUTS) {
        const inputs = innerMsg.inputs as Array<[string, Array<Record<string, any>>]>;
        body.writeVarUint(inputs.length);
        for (const [uuid, cmds] of inputs) {
            body.writeStringRef(uuid);
            body.writeVarUint(cmds.length);
            for (const cmd of cmds) {
                body.writeCompactUint(cmd.seq);
                const stdDt = Object.is(cmd.dtMs, STANDARD_DT_MS);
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
                if (compact) cmdFlags |= 1 << 3;
                if (stdDt) cmdFlags |= 1 << 4;
                body.writeU8(cmdFlags);
                if (!stdDt) {
                    body.writeF64(cmd.dtMs);
                }
                if (compact) {
                    body.writeU8(((accCode! & 0x03) << 2) | (turnCode! & 0x03));
                } else {
                    body.writeF64(cmd.accelerating);
                    body.writeF64(cmd.turning);
                }
                if (turnToKind === 1) {
                    writeCompactAngle(body, cmd.turnTo.angle);
                } else if (turnToKind === 2) {
                    body.writeStringRef(cmd.turnTo);
                }
            }
        }
    }

    if (flags2 & FLAG2_HAS_INPUT_ACKS) {
        const acks = innerMsg.inputAcks as Array<[string, { seq: number; state: Record<string, any> }]>;
        body.writeVarUint(acks.length);
        for (const [uuid, ack] of acks) {
            body.writeStringRef(uuid);
            body.writeCompactUint(ack.seq);
            writeMovementObject(body, ack.state);
        }
    }

    if (flags2 & FLAG2_HAS_DELTAS) {
        body.writeVarUint(deltaEntries.length);
        for (const entry of deltaEntries) {
            body.writeStringRef(entry.uuid);
            if (entry.isMovementOnly) {
                if (entry.movementSection === 'componentStates') {
                    body.writeU8(DELTA_ENTITY_MOVE_STATE_ONLY);
                    writeMovementObject(body, entry.componentStates![0].value);
                } else {
                    body.writeU8(DELTA_ENTITY_MOVE_DELTA_ONLY);
                    writeMovementObject(body, entry.componentDeltas![0].value);
                }
            } else {
                let subFlags = 0;
                if (entry.componentStates) subFlags |= DELTA_MULTI_HAS_STATES;
                if (entry.componentDeltas) subFlags |= DELTA_MULTI_HAS_DELTAS;
                if (entry.removeComponents) subFlags |= DELTA_MULTI_HAS_REMOVES;
                body.writeU8(DELTA_ENTITY_MULTI_BASE | (subFlags << 2));
                if (entry.componentStates) {
                    body.writeVarUint(entry.componentStates.length);
                    for (const comp of entry.componentStates) {
                        writeComponentEntry(body, comp, 'componentStates', sentAt);
                    }
                }
                if (entry.componentDeltas) {
                    body.writeVarUint(entry.componentDeltas.length);
                    for (const comp of entry.componentDeltas) {
                        writeComponentEntry(body, comp, 'componentDeltas', sentAt);
                    }
                }
                if (entry.removeComponents) {
                    body.writeVarUint(entry.removeComponents.length);
                    for (const rem of entry.removeComponents) {
                        body.writeStringRef(rem);
                    }
                }
            }
        }
    }

    if ((flags2 & FLAG2_HAS_MOVEMENT_TIMESTAMPS) && !allTimestampsEqSentAt) {
        if (alignedTimestamps) {
            for (const [, at] of movementTimestamps!) {
                body.writeTimestamp(at, sentAt);
            }
        } else {
            body.writeVarUint(movementTimestamps!.length);
            for (const [uuid, at] of movementTimestamps!) {
                body.writeStringRef(uuid);
                body.writeTimestamp(at, sentAt);
            }
        }
    }

    if (flags2 & FLAG2_HAS_MOVEMENT_SEQUENCES) {
        if (alignedSequences) {
            for (const [, seq] of movementSequences!) {
                body.writeCompactUint(seq);
            }
        } else {
            body.writeVarUint(movementSequences!.length);
            for (const [uuid, seq] of movementSequences!) {
                body.writeStringRef(uuid);
                body.writeCompactUint(seq);
            }
        }
    }

    if (flags2 & FLAG2_HAS_STATE_HASHES) {
        const hashes = innerMsg.stateHashes as Array<[string, number]>;
        body.writeVarUint(hashes.length);
        for (const [uuid, hash] of hashes) {
            body.writeStringRef(uuid);
            body.writeU32(hash);
        }
    }

    const bodyBytes = body.subarray();
    const out = pooledFrameWriter;
    out.reset();
    out.writeU8(BINARY_PACKET_MAGIC);
    out.writeU8(BINARY_PACKET_VERSION_SESSION);
    out.writeU8(body.sessionReset ? SESSION_FLAG_RESET : 0);
    out.writeVarUint(body.newSessionStrings.length);
    for (let i = 0; i < body.newSessionStrings.length; i++) {
        out.writeUtf8String(body.newSessionStrings[i]);
    }
    out.writeRawBytes(bodyBytes);
    return out.finish();
    } finally {
        body.clearSession();
    }
}

const pooledReader = new BinaryReader();

export function isBinaryPacket(data: unknown): data is ArrayBuffer | ArrayBufferView {
    let view: Uint8Array;
    if (data instanceof ArrayBuffer) {
        if (data.byteLength < 2) return false;
        view = new Uint8Array(data, 0, 2);
    } else if (ArrayBuffer.isView(data)) {
        if (data.byteLength < 2) return false;
        view = new Uint8Array(data.buffer, data.byteOffset, 2);
    } else {
        return false;
    }
    return view[0] === BINARY_PACKET_MAGIC
        && view[1] === BINARY_PACKET_VERSION_SESSION;
}

/**
 * O(1) header check for whether a session-scoped binary packet would mutate
 * `BinaryPacketSession.rxStrings` (via `SESSION_FLAG_RESET` or `newCount > 0`),
 * or is truncated before the 4-byte session header.
 */
export function binaryPacketMutatesSession(data: ArrayBuffer | ArrayBufferView): boolean {
    if (!isBinaryPacket(data)) {
        return false;
    }
    const view = data instanceof ArrayBuffer
        ? new Uint8Array(data)
        : new Uint8Array(data.buffer, data.byteOffset, data.byteLength);
    return view.byteLength < 4 || view[2] !== 0 || view[3] !== 0;
}

export function decodeFastBinaryPacket(
    data: ArrayBuffer | ArrayBufferView,
    session: BinaryPacketSession,
): SocketMessage | undefined {
    try {
        const reader = pooledReader;
        reader.reset(data);
        const magic = reader.readU8();
        const version = reader.readU8();
        if (magic !== BINARY_PACKET_MAGIC || version !== BINARY_PACKET_VERSION_SESSION) {
            return undefined;
        }
        const sessionFlags = reader.readU8();
        const resetRx = (sessionFlags & SESSION_FLAG_RESET) !== 0;
        const baseStrings = resetRx ? [] : session.rxStrings;
        const newCount = reader.readBoundedCount(MAX_SESSION_ALIASES, 1);
        if (baseStrings.length + newCount > MAX_SESSION_ALIASES) {
            return undefined;
        }
        let stagedStrings: string[] | undefined;
        if (newCount > 0) {
            stagedStrings = new Array(newCount);
            for (let i = 0; i < newCount; i++) {
                stagedStrings[i] = reader.readRawString();
            }
        }
        reader.baseStrings = baseStrings;
        reader.stagedStrings = stagedStrings;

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
            const count = reader.readBoundedCount(4096, 1);
            const dests: string[] = new Array(count);
            for (let i = 0; i < count; i++) {
                dests[i] = reader.readStringRef();
            }
            commMsg.destination = dests;
        }

        const innerMsg: Record<string, any> = {};
        let sentAt: number | undefined;
        if (flags1 & FLAG_HAS_SENT_AT) {
            sentAt = reader.readF64();
            innerMsg.sentAt = sentAt;
        }
        if (flags1 & FLAG_HAS_CLOCK_PROBE) {
            innerMsg.clockProbe = { id: reader.readCompactUint() };
        }
        if (flags1 & FLAG_HAS_CLOCK_REPLY) {
            innerMsg.clockReply = {
                id: reader.readCompactUint(),
                receivedAt: reader.readTimestamp(sentAt),
                sentAt: reader.readTimestamp(sentAt),
            };
        }
        if (flags1 & FLAG_HAS_INPUTS) {
            const entityCount = reader.readBoundedCount(4096, 2);
            const inputs: Array<[string, Array<Record<string, any>>]> = new Array(entityCount);
            for (let i = 0; i < entityCount; i++) {
                const uuid = reader.readStringRef();
                const cmdCount = reader.readBoundedCount(4096, 3);
                const cmds: Array<Record<string, any>> = new Array(cmdCount);
                for (let j = 0; j < cmdCount; j++) {
                    const seq = reader.readCompactUint();
                    const cmdFlags = reader.readU8();
                    const turnBack = (cmdFlags & (1 << 0)) !== 0;
                    const turnToKind = (cmdFlags >> 1) & 0x03;
                    const compact = (cmdFlags & (1 << 3)) !== 0;
                    const stdDt = (cmdFlags & (1 << 4)) !== 0;
                    const dtMs = stdDt ? STANDARD_DT_MS : reader.readF64();
                    let accelerating: number;
                    let turning: number;
                    if (compact) {
                        const packed = reader.readU8();
                        accelerating = decodeSmallIntControl((packed >> 2) & 0x03);
                        turning = decodeSmallIntControl(packed & 0x03);
                    } else {
                        accelerating = reader.readF64();
                        turning = reader.readF64();
                    }
                    let turnTo: { angle: number } | string | null = null;
                    if (turnToKind === 1) {
                        turnTo = { angle: readCompactAngle(reader) };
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
            const count = reader.readBoundedCount(4096, 4);
            const acks: Array<[string, { seq: number; state: Record<string, any> }]> = new Array(count);
            for (let i = 0; i < count; i++) {
                const uuid = reader.readStringRef();
                const seq = reader.readCompactUint();
                const state = readMovementObject(reader);
                acks[i] = [uuid, { seq, state }];
            }
            innerMsg.inputAcks = acks;
        }

        let deltaUuids: string[] | undefined;
        if (flags2 & FLAG2_HAS_DELTAS) {
            const count = reader.readBoundedCount(16384, 2);
            const delta: Array<[string, Record<string, any>]> = new Array(count);
            deltaUuids = new Array(count);
            for (let i = 0; i < count; i++) {
                const uuid = reader.readStringRef();
                deltaUuids[i] = uuid;
                const header = reader.readU8();
                if (header === DELTA_ENTITY_MOVE_STATE_ONLY) {
                    delta[i] = [uuid, { componentStates: [['MovementState', readMovementObject(reader)]] }];
                } else if (header === DELTA_ENTITY_MOVE_DELTA_ONLY) {
                    delta[i] = [uuid, { componentDeltas: [['MovementState', readMovementObject(reader)]] }];
                } else {
                    const subFlags = header >> 2;
                    const entityDelta: Record<string, any> = {};
                    if (subFlags & DELTA_MULTI_HAS_STATES) {
                        const sCount = reader.readBoundedCount(256, 2);
                        const states: Array<[string, any]> = new Array(sCount);
                        for (let j = 0; j < sCount; j++) {
                            states[j] = readComponentEntry(reader, 'componentStates', sentAt);
                        }
                        entityDelta.componentStates = states;
                    }
                    if (subFlags & DELTA_MULTI_HAS_DELTAS) {
                        const dCount = reader.readBoundedCount(256, 2);
                        const deltas: Array<[string, any]> = new Array(dCount);
                        for (let j = 0; j < dCount; j++) {
                            deltas[j] = readComponentEntry(reader, 'componentDeltas', sentAt);
                        }
                        entityDelta.componentDeltas = deltas;
                    }
                    if (subFlags & DELTA_MULTI_HAS_REMOVES) {
                        const rCount = reader.readBoundedCount(256, 1);
                        const removes: string[] = new Array(rCount);
                        for (let j = 0; j < rCount; j++) {
                            removes[j] = reader.readStringRef();
                        }
                        entityDelta.removeComponents = removes;
                    }
                    delta[i] = [uuid, entityDelta];
                }
            }
            innerMsg.delta = delta;
        }

        if (flags2 & FLAG2_HAS_MOVEMENT_TIMESTAMPS) {
            if (flags2 & FLAG2_ALL_TIMESTAMPS_EQ_SENT_AT) {
                if (!deltaUuids || sentAt === undefined) {
                    return undefined;
                }
                const tsLen = deltaUuids.length;
                const ts: Array<[string, number]> = new Array(tsLen);
                for (let i = 0; i < tsLen; i++) {
                    ts[i] = [deltaUuids[i], sentAt!];
                }
                innerMsg.movementTimestamps = ts;
            } else if (flags2 & FLAG2_ALIGNED_MOVEMENT_TIMESTAMPS) {
                if (!deltaUuids) return undefined;
                const ts: Array<[string, number]> = new Array(deltaUuids.length);
                for (let i = 0; i < deltaUuids.length; i++) {
                    ts[i] = [deltaUuids[i], reader.readTimestamp(sentAt)];
                }
                innerMsg.movementTimestamps = ts;
            } else {
                const count = reader.readBoundedCount(16384, 2);
                const ts: Array<[string, number]> = new Array(count);
                for (let i = 0; i < count; i++) {
                    ts[i] = [reader.readStringRef(), reader.readTimestamp(sentAt)];
                }
                innerMsg.movementTimestamps = ts;
            }
        }

        if (flags2 & FLAG2_HAS_MOVEMENT_SEQUENCES) {
            if (flags2 & FLAG2_ALIGNED_MOVEMENT_SEQUENCES) {
                if (!deltaUuids) return undefined;
                const seqs: Array<[string, number]> = new Array(deltaUuids.length);
                for (let i = 0; i < deltaUuids.length; i++) {
                    seqs[i] = [deltaUuids[i], reader.readCompactUint()];
                }
                innerMsg.movementSequences = seqs;
            } else {
                const count = reader.readBoundedCount(16384, 2);
                const seqs: Array<[string, number]> = new Array(count);
                for (let i = 0; i < count; i++) {
                    seqs[i] = [reader.readStringRef(), reader.readCompactUint()];
                }
                innerMsg.movementSequences = seqs;
            }
        }

        if (flags2 & FLAG2_HAS_STATE_HASHES) {
            const count = reader.readBoundedCount(16384, 5);
            const hashes: Array<[string, number]> = new Array(count);
            for (let i = 0; i < count; i++) {
                hashes[i] = [reader.readStringRef(), reader.readU32()];
            }
            innerMsg.stateHashes = hashes;
        }

        // Commit staged session string mutations only after the full packet
        // decoded cleanly so malformed/truncated frames never corrupt RX state.
        if (resetRx) {
            session.resetRx();
        }
        if (stagedStrings) {
            for (let i = 0; i < stagedStrings.length; i++) {
                session.rxStrings.push(stagedStrings[i]);
            }
        }

        commMsg.message = {
            room,
            message: innerMsg,
        };
        return { message: commMsg };
    } catch {
        return undefined;
    } finally {
        pooledReader.baseStrings = [];
        pooledReader.stagedStrings = undefined;
    }
}
