import { isDraft } from 'immer';
import * as t from 'io-ts';
import { Entities } from '../arg_types';
import { EntityMap } from '../entity_map';
import { Component } from '../component';
import { Angle, AngleType } from '../datatypes/angle';
import { BOUNDARY, Position, PositionType, wrapCoordinate } from '../datatypes/position';
import { Vector, VectorLike, VectorType } from '../datatypes/vector';
import { Entity } from '../entity';
import { Optional } from '../optional';
import { Plugin } from '../plugin';
import { System } from '../system';
import { DeltaPlugin, DeltaResource } from './delta_plugin';
import { Time, TimeResource, TimeSystem } from './time_plugin';
import { DEFAULT_PRESENTATION_DELAY_MS, MAX_MOVEMENT_EXTRAPOLATION_MS, NetworkReceivePhase, NetworkTimingResource, PeerClock, AdvanceNetworkPlaybackSystem, MovementPlaybackComponent } from './network_timing';


export enum MovementType {
    INERTIAL = 0,
    INERTIALESS = 1,
    STATIONARY = 2,
}

export const MovementPhysics = t.type({
    maxVelocity: t.number,
    turnRate: t.number,
    acceleration: t.number,
    movementType: t.union([
        t.literal(MovementType.INERTIAL),
        t.literal(MovementType.INERTIALESS),
        t.literal(MovementType.STATIONARY)]),
});
export type MovementPhysics = t.TypeOf<typeof MovementPhysics>;

export const MovementPhysicsComponent = new Component<MovementPhysics>('MovementPhysics');

const MovementStateBase = t.intersection([t.type({
    position: PositionType,
    velocity: VectorType,
    rotation: AngleType,
    turning: t.number,
    turnBack: t.boolean,
    accelerating: t.number,
}), t.partial({
    turnTo: t.union([AngleType, t.string /* target UUID */, t.null]),
    targetSpeed: t.number,
})]);
export type MovementState = t.TypeOf<typeof MovementStateBase>;

export const MovementState = new t.Type<
    MovementState,
    t.OutputOf<typeof MovementStateBase>
>(
    'MovementState',
    MovementStateBase.is,
    (u, c) => {
        if (typeof u === 'object' && u !== null) {
            const raw = u as Record<string, any>;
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
                const rawTurnTo = raw.turnTo;
                let turnTo: Angle | string | null | undefined;
                let turnToValid = true;
                if (rawTurnTo === undefined || rawTurnTo === null || typeof rawTurnTo === 'string') {
                    turnTo = rawTurnTo;
                } else if (typeof rawTurnTo === 'object' && typeof rawTurnTo.angle === 'number') {
                    turnTo = new Angle(rawTurnTo.angle);
                } else {
                    turnToValid = false;
                }
                const rawTargetSpeed = raw.targetSpeed;
                const targetSpeedValid = rawTargetSpeed === undefined || typeof rawTargetSpeed === 'number';
                if (turnToValid && targetSpeedValid) {
                    const decoded: MovementState = {
                        position: new Position(pos.x, pos.y),
                        velocity: new Vector(vel.x, vel.y),
                        rotation: new Angle(rot.angle),
                        turning: raw.turning,
                        turnBack: raw.turnBack,
                        accelerating: raw.accelerating,
                    };
                    if (turnTo !== undefined) {
                        decoded.turnTo = turnTo;
                    }
                    if (rawTargetSpeed !== undefined) {
                        decoded.targetSpeed = rawTargetSpeed;
                    }
                    return t.success(decoded);
                }
            }
        }
        return MovementStateBase.validate(u, c);
    },
    (a) => {
        const out: Record<string, unknown> = {
            position: { x: a.position.x, y: a.position.y },
            velocity: { x: a.velocity.x, y: a.velocity.y },
            rotation: { angle: a.rotation.angle },
            turning: a.turning,
            turnBack: a.turnBack,
            accelerating: a.accelerating,
        };
        if ('turnTo' in a && a.turnTo !== undefined) {
            out.turnTo = a.turnTo instanceof Angle ? { angle: a.turnTo.angle } : a.turnTo;
        }
        if ('targetSpeed' in a && a.targetSpeed !== undefined) {
            out.targetSpeed = a.targetSpeed;
        }
        return out as t.OutputOf<typeof MovementStateBase>;
    },
);

export const MOVEMENT_POSITION_QUANTUM = 0.25;
export const MOVEMENT_VELOCITY_QUANTUM = 0.1;
export const MOVEMENT_ANGLE_QUANTUM = 0.001;

const MovementStateDeltaBase = t.partial({
    position: PositionType,
    velocity: VectorType,
    rotation: AngleType,
    turning: t.number,
    turnBack: t.boolean,
    accelerating: t.number,
    turnTo: t.union([AngleType, t.string, t.null]),
    targetSpeed: t.union([t.number, t.null]),
});
export type MovementStateDelta = t.TypeOf<typeof MovementStateDeltaBase>;

export const MovementStateDelta = new t.Type<
    MovementStateDelta,
    t.OutputOf<typeof MovementStateDeltaBase>
>(
    'MovementStateDelta',
    MovementStateDeltaBase.is,
    (u, c) => {
        if (typeof u === 'object' && u !== null && !Array.isArray(u)) {
            const raw = u as Record<string, any>;
            const out: MovementStateDelta = {};
            let fastOk = true;
            if (raw.position !== undefined) {
                if (typeof raw.position === 'object' && raw.position !== null
                    && typeof raw.position.x === 'number' && typeof raw.position.y === 'number') {
                    out.position = new Position(raw.position.x, raw.position.y);
                } else fastOk = false;
            }
            if (fastOk && raw.velocity !== undefined) {
                if (typeof raw.velocity === 'object' && raw.velocity !== null
                    && typeof raw.velocity.x === 'number' && typeof raw.velocity.y === 'number') {
                    out.velocity = new Vector(raw.velocity.x, raw.velocity.y);
                } else fastOk = false;
            }
            if (fastOk && raw.rotation !== undefined) {
                if (typeof raw.rotation === 'object' && raw.rotation !== null
                    && typeof raw.rotation.angle === 'number') {
                    out.rotation = new Angle(raw.rotation.angle);
                } else fastOk = false;
            }
            if (fastOk && raw.turning !== undefined) {
                if (typeof raw.turning === 'number') out.turning = raw.turning;
                else fastOk = false;
            }
            if (fastOk && raw.turnBack !== undefined) {
                if (typeof raw.turnBack === 'boolean') out.turnBack = raw.turnBack;
                else fastOk = false;
            }
            if (fastOk && raw.accelerating !== undefined) {
                if (typeof raw.accelerating === 'number') out.accelerating = raw.accelerating;
                else fastOk = false;
            }
            if (fastOk && raw.turnTo !== undefined) {
                if (raw.turnTo === null || typeof raw.turnTo === 'string') {
                    out.turnTo = raw.turnTo;
                } else if (typeof raw.turnTo === 'object' && typeof raw.turnTo.angle === 'number') {
                    out.turnTo = new Angle(raw.turnTo.angle);
                } else fastOk = false;
            }
            if (fastOk && raw.targetSpeed !== undefined) {
                if (raw.targetSpeed === null || typeof raw.targetSpeed === 'number') {
                    out.targetSpeed = raw.targetSpeed;
                } else fastOk = false;
            }
            if (fastOk) {
                return t.success(out);
            }
        }
        return MovementStateDeltaBase.validate(u, c);
    },
    (a) => {
        const out: Record<string, unknown> = {};
        if (a.position !== undefined) out.position = { x: a.position.x, y: a.position.y };
        if (a.velocity !== undefined) out.velocity = { x: a.velocity.x, y: a.velocity.y };
        if (a.rotation !== undefined) out.rotation = { angle: a.rotation.angle };
        if (a.turning !== undefined) out.turning = a.turning;
        if (a.turnBack !== undefined) out.turnBack = a.turnBack;
        if (a.accelerating !== undefined) out.accelerating = a.accelerating;
        if (a.turnTo !== undefined) {
            out.turnTo = a.turnTo instanceof Angle ? { angle: a.turnTo.angle } : a.turnTo;
        }
        if (a.targetSpeed !== undefined) out.targetSpeed = a.targetSpeed;
        return out as t.OutputOf<typeof MovementStateDeltaBase>;
    },
);

function roundToQuantum(value: number, quantum: number): number {
    const rounded = Math.round(value / quantum) * quantum;
    return rounded === 0 ? 0 : rounded;
}

export function quantizeMovementState(state: MovementState): MovementState {
    return {
        position: new Position(
            roundToQuantum(state.position.x, MOVEMENT_POSITION_QUANTUM),
            roundToQuantum(state.position.y, MOVEMENT_POSITION_QUANTUM),
        ),
        velocity: new Vector(
            roundToQuantum(state.velocity.x, MOVEMENT_VELOCITY_QUANTUM),
            roundToQuantum(state.velocity.y, MOVEMENT_VELOCITY_QUANTUM),
        ),
        rotation: new Angle(
            roundToQuantum(state.rotation.angle, MOVEMENT_ANGLE_QUANTUM)),
        turning: state.turning,
        turnBack: state.turnBack,
        accelerating: state.accelerating,
        turnTo: state.turnTo instanceof Angle
            ? new Angle(roundToQuantum(
                state.turnTo.angle, MOVEMENT_ANGLE_QUANTUM))
            : state.turnTo,
        targetSpeed: state.targetSpeed === undefined
            ? undefined
            : roundToQuantum(
                state.targetSpeed, MOVEMENT_VELOCITY_QUANTUM),
    };
}

function sameVector(
    a: VectorLike | undefined,
    b: VectorLike | undefined,
): boolean {
    return a?.x === b?.x && a?.y === b?.y;
}

function sameAngle(
    a: Angle | string | null | undefined,
    b: Angle | string | null | undefined,
): boolean {
    return a instanceof Angle && b instanceof Angle
        ? a.angle === b.angle
        : a === b;
}

export function quantizedMovementDelta(
    previous: MovementState,
    current: MovementState,
): MovementStateDelta | undefined {
    const a = quantizeMovementState(previous);
    const b = quantizeMovementState(current);
    const delta: MovementStateDelta = {};
    if (!sameVector(a.position, b.position)) {
        delta.position = b.position;
    }
    if (!sameVector(a.velocity, b.velocity)) {
        delta.velocity = b.velocity;
    }
    if (a.rotation.angle !== b.rotation.angle) {
        delta.rotation = b.rotation;
    }
    if (a.turning !== b.turning) {
        delta.turning = b.turning;
    }
    if (a.turnBack !== b.turnBack) {
        delta.turnBack = b.turnBack;
    }
    if (a.accelerating !== b.accelerating) {
        delta.accelerating = b.accelerating;
    }
    if (!sameAngle(a.turnTo, b.turnTo)) {
        delta.turnTo = b.turnTo ?? null;
    }
    if (a.targetSpeed !== b.targetSpeed) {
        delta.targetSpeed = b.targetSpeed ?? null;
    }
    return Object.keys(delta).length > 0 ? delta : undefined;
}

function turnToSignificantlyChanged(
    previous: MovementState,
    current: MovementState,
): boolean {
    if (sameAngle(previous.turnTo, current.turnTo)) {
        return false;
    }
    if (
        previous.turnTo instanceof Angle
        && current.turnTo instanceof Angle
        && previous.turning === current.turning
    ) {
        return Math.abs(previous.turnTo.distanceTo(current.turnTo).angle) >= 0.08;
    }
    return true;
}

function movementControlChanged(
    previous: MovementState,
    current: MovementState,
): boolean {
    if (
        previous.turning !== current.turning
        || previous.turnBack !== current.turnBack
        || previous.accelerating !== current.accelerating
        || turnToSignificantlyChanged(previous, current)
        || previous.targetSpeed !== current.targetSpeed
    ) {
        return true;
    }
    // When an unaccelerated inertial entity (like floating ore under tractor pull
    // or a repositioned asteroid) has its velocity or position changed directly
    // by a system on the server, emit a movement delta so clients stay in sync.
    if (previous.accelerating === 0 && current.accelerating === 0) {
        const dvx = previous.velocity.x - current.velocity.x;
        const dvy = previous.velocity.y - current.velocity.y;
        if (dvx * dvx + dvy * dvy > MOVEMENT_VELOCITY_QUANTUM * MOVEMENT_VELOCITY_QUANTUM) {
            return true;
        }
    }
    const dx = shortestWrappedDelta(previous.position.x, current.position.x);
    const dy = shortestWrappedDelta(previous.position.y, current.position.y);
    if (dx * dx + dy * dy > 120 * 120) {
        return true;
    }
    // Advance the baseline position/velocity in-place for normal per-frame
    // integration so single-step position deltas don't accumulate across frames
    // without allocating a new MovementState snapshot every step.
    (previous.position as { x: number; y: number }).x = current.position.x;
    (previous.position as { x: number; y: number }).y = current.position.y;
    if (current.accelerating !== 0) {
        (previous.velocity as { x: number; y: number }).x = current.velocity.x;
        (previous.velocity as { x: number; y: number }).y = current.velocity.y;
    }
    return false;
}

export function applyMovementStateDelta(
    state: MovementState,
    delta: MovementStateDelta,
): void {
    for (const [key, value] of Object.entries(delta)) {
        if (value === null && key === 'targetSpeed') {
            delete state.targetSpeed;
        } else {
            (state as unknown as Record<string, unknown>)[key] = value;
        }
    }
}

// Don't split this into separate position and velocity components
// because we don't want to send predictable deltas, such as when
// an entity is moving in a straight line. When an unpredictable event happens,
// such as when a player accelerates, we send the full state.
export const MovementStateComponent = new Component<MovementState>('MovementState');

export interface MovementSnapshot {
    readonly serverTime: number;
    readonly state: MovementState;
    readonly sequence?: number;
}

export interface RemoteMovementPresentation {
    snapshots: MovementSnapshot[];
    clock?: PeerClock;
    revision?: number;
    presentedRevision?: number;
    lastSample?: MovementState;
    lastRenderTime?: number;
    lastSourceRenderTime?: number;
    lastClockOffset?: number;
    generation?: number;
    positionCorrection?: Vector;
    rotationCorrection?: number;
    wasExtrapolating?: boolean;
}

/**
 * Authoritative snapshots for non-owned entities. This component is local
 * presentation state; multiplayer never serializes it.
 */
export const RemoteMovementPresentationComponent =
    new Component<RemoteMovementPresentation>('RemoteMovementPresentation');

const GUIDANCE_RING_CAPACITY = 64;
const GUIDANCE_RING_MASK = GUIDANCE_RING_CAPACITY - 1;
const GUIDANCE_RING_STRIDE = 9; // [serverTime, px, py, vx, vy, rot, turning, accel, targetSpeed]
const GUIDANCE_RING_HISTORY_MS = 4000;

export interface GuidanceRingBuffer {
    readonly data: Float64Array;
    readonly seq: Float64Array;
    readonly flags: Uint8Array; // bit 0 = turnBack, bit 1 = hasTargetSpeed, bit 2 = turnToIsAngle
    readonly turnToAngle: Float64Array;
    readonly turnToRef: Array<string | null | undefined>;
    head: number;
    count: number;
}

function createGuidanceRingBuffer(): GuidanceRingBuffer {
    const seq = new Float64Array(GUIDANCE_RING_CAPACITY);
    seq.fill(NaN);
    return {
        data: new Float64Array(GUIDANCE_RING_CAPACITY * GUIDANCE_RING_STRIDE),
        seq,
        flags: new Uint8Array(GUIDANCE_RING_CAPACITY),
        turnToAngle: new Float64Array(GUIDANCE_RING_CAPACITY),
        turnToRef: new Array<string | null | undefined>(GUIDANCE_RING_CAPACITY),
        head: 0,
        count: 0,
    };
}

function writeRingSlot(
    ring: GuidanceRingBuffer,
    slot: number,
    state: MovementState,
    serverTime: number,
    sequence?: number,
): void {
    const base = slot * GUIDANCE_RING_STRIDE;
    const d = ring.data;
    d[base] = serverTime;
    d[base + 1] = state.position.x;
    d[base + 2] = state.position.y;
    d[base + 3] = state.velocity.x;
    d[base + 4] = state.velocity.y;
    d[base + 5] = state.rotation.angle;
    d[base + 6] = state.turning;
    d[base + 7] = state.accelerating;
    let f = state.turnBack ? 1 : 0;
    if (state.targetSpeed !== undefined) {
        f |= 2;
        d[base + 8] = state.targetSpeed;
    } else {
        d[base + 8] = 0;
    }
    if (state.turnTo instanceof Angle) {
        f |= 4;
        ring.turnToAngle[slot] = state.turnTo.angle;
        ring.turnToRef[slot] = undefined;
    } else {
        ring.turnToRef[slot] = state.turnTo;
    }
    ring.flags[slot] = f;
    ring.seq[slot] = sequence === undefined ? NaN : sequence;
}

function readRingSlotState(ring: GuidanceRingBuffer, slot: number): MovementState {
    const base = slot * GUIDANCE_RING_STRIDE;
    const d = ring.data;
    const f = ring.flags[slot];
    const state: MovementState = {
        position: new Position(d[base + 1], d[base + 2]),
        velocity: new Vector(d[base + 3], d[base + 4]),
        rotation: new Angle(d[base + 5]),
        turning: d[base + 6],
        turnBack: (f & 1) !== 0,
        accelerating: d[base + 7],
    };
    if ((f & 4) !== 0) {
        state.turnTo = new Angle(ring.turnToAngle[slot]);
    } else if (ring.turnToRef[slot] !== undefined) {
        state.turnTo = ring.turnToRef[slot];
    }
    if ((f & 2) !== 0) {
        state.targetSpeed = d[base + 8];
    }
    return state;
}

export interface GuidanceTargetTrack {
    snapshots: MovementSnapshot[];
    ring?: GuidanceRingBuffer;
    clock?: PeerClock;
}

export function clearGuidanceTargetTrack(track: GuidanceTargetTrack): void {
    track.snapshots = [];
    if (track.ring) {
        track.ring.head = 0;
        track.ring.count = 0;
    }
}

export function shiftGuidanceTargetTrackTime(track: GuidanceTargetTrack, offset: number): void {
    if (track.snapshots.length > 0) {
        track.snapshots = track.snapshots.map(snapshot => ({
            ...snapshot, serverTime: snapshot.serverTime + offset,
        }));
    }
    const ring = track.ring;
    if (ring && ring.count > 0) {
        const d = ring.data;
        for (let i = 0; i < ring.count; i++) {
            const slot = (ring.head + i) & GUIDANCE_RING_MASK;
            d[slot * GUIDANCE_RING_STRIDE] += offset;
        }
    }
}

export const GuidanceTargetTrackComponent =
    new Component<GuidanceTargetTrack>('GuidanceTargetTrack');

/**
 * Replaces MovementSystem's own integration for one entity. Input prediction
 * uses this so the owning client and the server integrate that ship from the
 * same command stream. Local-only: never serialized.
 */
export interface MovementDriver {
    integrate(state: MovementState, physics: MovementPhysics, time: Time,
        entities: EntityMap): void;
}

export const MovementDriverComponent =
    new Component<MovementDriver>('MovementDriver');

export const REMOTE_INTERPOLATION_DELAY_MS = DEFAULT_PRESENTATION_DELAY_MS;
export const REMOTE_MAX_EXTRAPOLATION_MS = MAX_MOVEMENT_EXTRAPOLATION_MS;
const MOVEMENT_CORRECTION_HALF_LIFE_MS = 30;

export function copyMovementState(state: MovementState): MovementState {
    return {
        position: new Position(state.position.x, state.position.y),
        velocity: new Vector(state.velocity.x, state.velocity.y),
        rotation: new Angle(state.rotation.angle),
        turning: state.turning,
        turnBack: state.turnBack,
        accelerating: state.accelerating,
        turnTo: state.turnTo instanceof Angle
            ? new Angle(state.turnTo.angle)
            : state.turnTo,
        targetSpeed: state.targetSpeed,
    };
}

export function copyMovementStateInto(dst: MovementState, src: MovementState): void {
    (dst.position as { x: number; y: number }).x = src.position.x;
    (dst.position as { x: number; y: number }).y = src.position.y;
    (dst.velocity as { x: number; y: number }).x = src.velocity.x;
    (dst.velocity as { x: number; y: number }).y = src.velocity.y;
    (dst.rotation as { angle: number }).angle = src.rotation.angle;
    dst.turning = src.turning;
    dst.turnBack = src.turnBack;
    dst.accelerating = src.accelerating;
    if (src.turnTo instanceof Angle) {
        if (dst.turnTo instanceof Angle) {
            (dst.turnTo as { angle: number }).angle = src.turnTo.angle;
        } else {
            dst.turnTo = new Angle(src.turnTo.angle);
        }
    } else {
        dst.turnTo = src.turnTo;
    }
    dst.targetSpeed = src.targetSpeed;
}

export function queueRemoteMovementSnapshot(
    presentation: RemoteMovementPresentation,
    state: MovementState,
    serverTime: number,
    sequence?: number,
): void {
    presentation.revision = (presentation.revision ?? 0) + 1;
    const snapshots = presentation.snapshots;
    const last = snapshots.length > 0 ? snapshots[snapshots.length - 1] : undefined;
    if (!last || (serverTime > last.serverTime
        && (sequence === undefined || last.sequence === undefined
            || sequence > last.sequence))) {
        // Common in-order append: avoid O(N) scan and O(N log N) sort.
        let snapshot: MovementSnapshot;
        if (snapshots.length >= 24) {
            // Recycle the evicted oldest snapshot to avoid 5 allocations per tick.
            const recycled = snapshots.shift()! as {
                state: MovementState;
                serverTime: number;
                sequence?: number;
            };
            copyMovementStateInto(recycled.state, state);
            recycled.serverTime = serverTime;
            recycled.sequence = sequence;
            snapshot = recycled;
        } else {
            snapshot = {
                state: copyMovementState(state),
                serverTime,
                sequence,
            };
        }
        snapshots.push(snapshot);
        return;
    }
    const snapshot = {
        state: copyMovementState(state),
        serverTime,
        sequence,
    };
    let existing = -1;
    for (let i = 0; i < snapshots.length; i++) {
        const candidate = snapshots[i];
        if ((sequence !== undefined && candidate.sequence === sequence)
            || candidate.serverTime === serverTime) {
            existing = i;
            break;
        }
    }
    if (existing >= 0) {
        snapshots[existing] = snapshot;
    } else {
        snapshots.push(snapshot);
    }
    snapshots.sort((a, b) => {
        if (a.sequence !== undefined && b.sequence !== undefined
            && a.sequence !== b.sequence) {
            return a.sequence - b.sequence;
        }
        return a.serverTime - b.serverTime;
    });
    // Reordered packets older than the retained interpolation window cannot
    // affect presentation and should not grow the component indefinitely.
    if (snapshots.length > 24) {
        snapshots.splice(0, snapshots.length - 24);
    }
}

function flushRingToSnapshots(track: GuidanceTargetTrack): void {
    const ring = track.ring;
    if (!ring || ring.count === 0) return;
    const snapshots = track.snapshots;
    for (let i = 0; i < ring.count; i++) {
        const slot = (ring.head + i) & GUIDANCE_RING_MASK;
        const seqVal = ring.seq[slot];
        snapshots.push({
            state: readRingSlotState(ring, slot),
            serverTime: ring.data[slot * GUIDANCE_RING_STRIDE],
            sequence: Number.isNaN(seqVal) ? undefined : seqVal,
        });
    }
    ring.head = 0;
    ring.count = 0;
}

export function queueGuidanceTargetSnapshot(
    track: GuidanceTargetTrack,
    state: MovementState,
    serverTime: number,
    sequence?: number,
): void {
    const snapshots = track.snapshots;
    if (snapshots.length === 0) {
        let ring = track.ring;
        if (!ring) {
            ring = createGuidanceRingBuffer();
            track.ring = ring;
        }
        if (ring.count === 0) {
            ring.head = 0;
            ring.count = 1;
            writeRingSlot(ring, 0, state, serverTime, sequence);
            return;
        }
        const lastSlot = (ring.head + ring.count - 1) & GUIDANCE_RING_MASK;
        const lastTime = ring.data[lastSlot * GUIDANCE_RING_STRIDE];
        const lastSeq = ring.seq[lastSlot];
        const inOrder = serverTime > lastTime
            && (sequence === undefined || Number.isNaN(lastSeq) || sequence > lastSeq);
        if (inOrder) {
            const cutoff = serverTime - GUIDANCE_RING_HISTORY_MS;
            while (ring.count > 0 && ring.data[ring.head * GUIDANCE_RING_STRIDE] <= cutoff) {
                ring.head = (ring.head + 1) & GUIDANCE_RING_MASK;
                ring.count--;
            }
            if (ring.count === GUIDANCE_RING_CAPACITY) {
                ring.head = (ring.head + 1) & GUIDANCE_RING_MASK;
                ring.count--;
            }
            const writeSlot = (ring.head + ring.count) & GUIDANCE_RING_MASK;
            writeRingSlot(ring, writeSlot, state, serverTime, sequence);
            ring.count++;
            return;
        }
        // Rare out-of-order / duplicate packet: materialize into snapshots and sort.
        flushRingToSnapshots(track);
    }

    const last = snapshots.length > 0 ? snapshots[snapshots.length - 1] : undefined;
    if (!last || (serverTime > last.serverTime
        && (sequence === undefined || last.sequence === undefined
            || sequence > last.sequence))) {
        let drop = 0;
        const cutoff = serverTime - GUIDANCE_RING_HISTORY_MS;
        while (drop < snapshots.length && snapshots[drop].serverTime <= cutoff) {
            drop++;
        }
        if (snapshots.length - drop >= GUIDANCE_RING_CAPACITY) {
            drop = snapshots.length - (GUIDANCE_RING_CAPACITY - 1);
        }
        let snapshot: MovementSnapshot;
        if (drop > 0) {
            const recycled = snapshots[0] as {
                state: MovementState;
                serverTime: number;
                sequence?: number;
            };
            if (drop === 1) {
                snapshots.shift();
            } else {
                snapshots.splice(0, drop);
            }
            copyMovementStateInto(recycled.state, state);
            recycled.serverTime = serverTime;
            recycled.sequence = sequence;
            snapshot = recycled;
        } else {
            snapshot = {
                state: copyMovementState(state),
                serverTime,
                sequence,
            };
        }
        snapshots.push(snapshot);
        return;
    }
    const snapshot = {
        state: copyMovementState(state),
        serverTime,
        sequence,
    };
    const existing = snapshots.findIndex(
        candidate => (sequence !== undefined
            && candidate.sequence === sequence)
            || candidate.serverTime === serverTime);
    if (existing >= 0) {
        snapshots[existing] = snapshot;
    } else {
        snapshots.push(snapshot);
    }
    snapshots.sort((a, b) => {
        if (a.sequence !== undefined && b.sequence !== undefined
            && a.sequence !== b.sequence) {
            return a.sequence - b.sequence;
        }
        return a.serverTime - b.serverTime;
    });
    let latestServerTime = -Infinity;
    for (let i = 0; i < snapshots.length; i++) {
        if (snapshots[i].serverTime > latestServerTime) {
            latestServerTime = snapshots[i].serverTime;
        }
    }
    const minTime = latestServerTime - GUIDANCE_RING_HISTORY_MS;
    let write = 0;
    for (let i = 0; i < snapshots.length; i++) {
        if (snapshots[i].serverTime > minTime) {
            snapshots[write++] = snapshots[i];
        }
    }
    snapshots.length = write;
    if (snapshots.length > GUIDANCE_RING_CAPACITY) {
        snapshots.splice(0, snapshots.length - GUIDANCE_RING_CAPACITY);
    }
}

const WORLD_PERIOD = BOUNDARY * 2;
const TWO_PI = 2 * Math.PI;
const ZERO_CORRECTION = new Vector(0, 0);

function shortestWrappedDelta(from: number, to: number): number {
    let delta = to - from;
    if (delta > BOUNDARY) {
        delta -= WORLD_PERIOD;
    } else if (delta < -BOUNDARY) {
        delta += WORLD_PERIOD;
    }
    return delta;
}

function wrapAngleDiff(fromAngle: number, toAngle: number): number {
    let diff = ((toAngle - fromAngle) % TWO_PI + TWO_PI) % TWO_PI;
    if (diff >= Math.PI) {
        diff -= TWO_PI;
    }
    return diff;
}

function interpolateMovementState(
    before: MovementState,
    after: MovementState,
    amount: number,
): MovementState {
    const dx = shortestWrappedDelta(before.position.x, after.position.x);
    const dy = shortestWrappedDelta(before.position.y, after.position.y);
    // Do not interpolate a large teleport (such as off-screen asteroid recycling)
    // across the middle of the viewport.
    if (dx * dx + dy * dy > 900 * 900) {
        return copyMovementState(after);
    }
    const inverse = 1 - amount;
    const rotationDelta = wrapAngleDiff(before.rotation.angle, after.rotation.angle);
    const discrete = amount < 1 ? before : after;
    return {
        position: new Position(
            before.position.x + dx * amount,
            before.position.y + dy * amount,
        ),
        velocity: new Vector(
            before.velocity.x * inverse + after.velocity.x * amount,
            before.velocity.y * inverse + after.velocity.y * amount,
        ),
        rotation: new Angle(before.rotation.angle + rotationDelta * amount),
        turning: discrete.turning,
        turnBack: discrete.turnBack,
        accelerating: discrete.accelerating,
        turnTo: discrete.turnTo,
        targetSpeed: before.targetSpeed === undefined
            || after.targetSpeed === undefined
            ? discrete.targetSpeed
            : before.targetSpeed * inverse + after.targetSpeed * amount,
    };
}

const stepTimeScratch: Time = {
    time: 0,
    delta_s: 0,
    delta_ms: 0,
    frame: 0,
};

/**
 * Advance `state` in place by `delta_s` seconds (in 1/60s sub-steps).
 * Callers that own a scratch `MovementState` (such as input prediction replay)
 * avoid redundant `copyMovementState` allocations per sub-command.
 */
export function advanceMovementStateInPlace(
    state: MovementState,
    physics: MovementPhysics,
    delta_s: number,
    entities: EntityMap,
    onStep?: (
        state: MovementState,
        stepSeconds: number,
        elapsedSeconds: number,
    ) => void,
): MovementState {
    let remaining = Math.max(0, delta_s);
    let elapsed = 0;
    while (remaining > 0) {
        const step = Math.min(remaining, 1 / 60);
        stepTimeScratch.delta_s = step;
        stepTimeScratch.delta_ms = step * 1000;
        onStep?.(state, step, elapsed);
        if (physics.movementType === MovementType.INERTIAL) {
            inertialControls(state, physics, stepTimeScratch, entities);
        } else if (physics.movementType === MovementType.INERTIALESS) {
            inertialessControls(state, physics, stepTimeScratch, entities);
        }
        remaining -= step;
        elapsed += step;
    }
    return state;
}

export function advanceMovementState(
    state: MovementState,
    physics: MovementPhysics,
    delta_s: number,
    entities: EntityMap,
    onStep?: (
        state: MovementState,
        stepSeconds: number,
        elapsedSeconds: number,
    ) => void,
): MovementState {
    return advanceMovementStateInPlace(
        copyMovementState(state),
        physics,
        delta_s,
        entities,
        onStep,
    );
}

export function sampleRemoteMovement(
    presentation: RemoteMovementPresentation,
    renderTime: number,
    physics: MovementPhysics,
    entities: EntityMap,
): MovementState | undefined {
    const snapshots = presentation.snapshots;
    // Buffers retain capture timestamps, so clock refinement cannot leave half
    // the history on an obsolete offset or collapse a relayed pose's age.
    renderTime -= presentation.clock?.offset ?? 0;
    const len = snapshots.length;
    if (len === 0) {
        return;
    }
    let afterIndex = -1;
    for (let i = 0; i < len; i++) {
        if (snapshots[i].serverTime >= renderTime) {
            afterIndex = i;
            break;
        }
    }
    if (afterIndex === 0) {
        return copyMovementState(snapshots[0].state);
    }
    if (afterIndex > 0) {
        const before = snapshots[afterIndex - 1];
        const after = snapshots[afterIndex];
        const span = after.serverTime - before.serverTime;
        const amount = span <= 0 ? 1
            : Math.max(0, Math.min(1,
                (renderTime - before.serverTime) / span));
        return interpolateMovementState(before.state, after.state, amount);
    }
    const latest = snapshots[len - 1];
    const extrapolationMs = Math.min(
        REMOTE_MAX_EXTRAPOLATION_MS,
        Math.max(0, renderTime - latest.serverTime),
    );
    return advanceMovementState(
        latest.state, physics, extrapolationMs / 1000, entities);
}

const DEFAULT_GUIDANCE_PHYSICS: MovementPhysics = {
    acceleration: 0,
    maxVelocity: Infinity,
    turnRate: 0,
    movementType: MovementType.INERTIAL,
};

function sampleGuidanceRing(
    ring: GuidanceRingBuffer,
    clockOffset: number,
    atTime: number,
    physics: MovementPhysics,
    entities: EntityMap,
): MovementState | undefined {
    const count = ring.count;
    if (count === 0) {
        return undefined;
    }
    const renderTime = atTime - clockOffset;
    const d = ring.data;
    const head = ring.head;

    // Binary search for first index i in [0, count) with serverTime >= renderTime.
    let lo = 0;
    let hi = count;
    while (lo < hi) {
        const mid = (lo + hi) >>> 1;
        const slot = (head + mid) & GUIDANCE_RING_MASK;
        if (d[slot * GUIDANCE_RING_STRIDE] < renderTime) {
            lo = mid + 1;
        } else {
            hi = mid;
        }
    }

    if (lo === 0) {
        return readRingSlotState(ring, head);
    }
    if (lo < count) {
        const beforeSlot = (head + lo - 1) & GUIDANCE_RING_MASK;
        const afterSlot = (head + lo) & GUIDANCE_RING_MASK;
        const beforeBase = beforeSlot * GUIDANCE_RING_STRIDE;
        const afterBase = afterSlot * GUIDANCE_RING_STRIDE;
        const beforeTime = d[beforeBase];
        const afterTime = d[afterBase];
        const span = afterTime - beforeTime;
        const amount = span <= 0 ? 1
            : Math.max(0, Math.min(1, (renderTime - beforeTime) / span));
        const dx = shortestWrappedDelta(d[beforeBase + 1], d[afterBase + 1]);
        const dy = shortestWrappedDelta(d[beforeBase + 2], d[afterBase + 2]);
        if (dx * dx + dy * dy > 900 * 900) {
            return readRingSlotState(ring, afterSlot);
        }
        const inverse = 1 - amount;
        const rotationDelta = wrapAngleDiff(d[beforeBase + 5], d[afterBase + 5]);
        const discreteSlot = amount < 1 ? beforeSlot : afterSlot;
        const discreteBase = discreteSlot * GUIDANCE_RING_STRIDE;
        const discreteFlags = ring.flags[discreteSlot];
        const beforeHasTs = (ring.flags[beforeSlot] & 2) !== 0;
        const afterHasTs = (ring.flags[afterSlot] & 2) !== 0;
        const result: MovementState = {
            position: new Position(
                d[beforeBase + 1] + dx * amount,
                d[beforeBase + 2] + dy * amount,
            ),
            velocity: new Vector(
                d[beforeBase + 3] * inverse + d[afterBase + 3] * amount,
                d[beforeBase + 4] * inverse + d[afterBase + 4] * amount,
            ),
            rotation: new Angle(d[beforeBase + 5] + rotationDelta * amount),
            turning: d[discreteBase + 6],
            turnBack: (discreteFlags & 1) !== 0,
            accelerating: d[discreteBase + 7],
        };
        if ((discreteFlags & 4) !== 0) {
            result.turnTo = new Angle(ring.turnToAngle[discreteSlot]);
        } else if (ring.turnToRef[discreteSlot] !== undefined) {
            result.turnTo = ring.turnToRef[discreteSlot];
        }
        if (beforeHasTs && afterHasTs) {
            result.targetSpeed = d[beforeBase + 8] * inverse + d[afterBase + 8] * amount;
        } else if ((discreteFlags & 2) !== 0) {
            result.targetSpeed = d[discreteBase + 8];
        }
        return result;
    }

    const latestSlot = (head + count - 1) & GUIDANCE_RING_MASK;
    const latestTime = d[latestSlot * GUIDANCE_RING_STRIDE];
    const extrapolationMs = Math.min(
        REMOTE_MAX_EXTRAPOLATION_MS,
        Math.max(0, renderTime - latestTime),
    );
    return advanceMovementStateInPlace(
        readRingSlotState(ring, latestSlot), physics, extrapolationMs / 1000, entities);
}

export function sampleGuidanceTarget(
    targetEntity: Entity,
    atTime: number,
    entities: EntityMap,
): MovementState | undefined {
    const movement = targetEntity.components.get(MovementStateComponent);
    const physics = targetEntity.components.get(MovementPhysicsComponent)
        ?? DEFAULT_GUIDANCE_PHYSICS;
    // Guidance needs older history than the low-latency visual buffer retains.
    const track = targetEntity.components.get(GuidanceTargetTrackComponent);
    if (track) {
        if (track.ring && track.ring.count > 0) {
            return sampleGuidanceRing(track.ring, track.clock?.offset ?? 0, atTime, physics, entities);
        }
        if (track.snapshots.length > 0) {
            return sampleRemoteMovement(track, atTime, physics, entities);
        }
    }
    const presentation = targetEntity.components
        .get(RemoteMovementPresentationComponent);
    if (presentation?.snapshots.length) {
        return sampleRemoteMovement(presentation, atTime, physics, entities);
    }
    return movement ? copyMovementState(movement) : undefined;
}

const playbackTimeScratch: Time = {
    time: 0,
    delta_s: 0,
    delta_ms: 0,
    frame: 0,
};

export const MovementSystem = new System({
    name: 'movement',
    args: [MovementStateComponent, MovementPhysicsComponent,
        Optional(RemoteMovementPresentationComponent),
        TimeResource, Entities, Optional(MovementPlaybackComponent),
        Optional(MovementDriverComponent)] as const,
    step(state, physics, presentation, time, entities, playback, driver) {
        if (presentation) {
            // Remote movement is sampled by the presentation system below.
            // Do not integrate it once and then overwrite it again.
            return;
        }
        if (driver) {
            driver.integrate(state, physics, time, entities);
            return;
        }
        if (playback) {
            const dt_s = Math.max(0, playback.deltaMs / 1000);
            if (dt_s <= 1 / 30) {
                playbackTimeScratch.time = time.time;
                playbackTimeScratch.delta_s = dt_s;
                playbackTimeScratch.delta_ms = playback.deltaMs;
                playbackTimeScratch.frame = time.frame;
                if (physics.movementType === MovementType.INERTIAL) {
                    inertialControls(state, physics, playbackTimeScratch, entities);
                } else if (physics.movementType === MovementType.INERTIALESS) {
                    inertialessControls(state, physics, playbackTimeScratch, entities);
                }
            } else {
                advanceMovementStateInPlace(state, physics, dt_s, entities);
            }
        } else if (physics.movementType === MovementType.INERTIAL) {
            inertialControls(state, physics, time, entities);
        } else if (physics.movementType === MovementType.INERTIALESS) {
            inertialessControls(state, physics, time, entities);
        }
    },
    after: [TimeSystem, NetworkReceivePhase, AdvanceNetworkPlaybackSystem],
});

function wrapAngle(val: number): number {
    if (val >= -Math.PI && val < Math.PI) {
        return val;
    }
    val = ((val % TWO_PI) + TWO_PI) % TWO_PI;
    if (val >= Math.PI) {
        val -= TWO_PI;
    }
    return val;
}

const IMMER_STATE = Symbol.for('immer-state');

function setPositionInPlace(state: MovementState, x: number, y: number): void {
    const wx = wrapCoordinate(x);
    const wy = wrapCoordinate(y);
    if (!(state as unknown as Record<symbol, unknown>)[IMMER_STATE]
        && !(state.position as unknown as Record<symbol, unknown>)[IMMER_STATE]) {
        (state.position as { x: number; y: number }).x = wx;
        (state.position as { x: number; y: number }).y = wy;
    } else {
        state.position = new Position(wx, wy);
    }
}

function setVelocityInPlace(state: MovementState, x: number, y: number): void {
    if (!(state as unknown as Record<symbol, unknown>)[IMMER_STATE]
        && !(state.velocity as unknown as Record<symbol, unknown>)[IMMER_STATE]) {
        (state.velocity as { x: number; y: number }).x = x;
        (state.velocity as { x: number; y: number }).y = y;
    } else {
        state.velocity = new Vector(x, y);
    }
}

function setRotationInPlace(state: MovementState, angle: number): void {
    const wa = wrapAngle(angle);
    if (!(state as unknown as Record<symbol, unknown>)[IMMER_STATE]
        && !(state.rotation as unknown as Record<symbol, unknown>)[IMMER_STATE]) {
        (state.rotation as { angle: number }).angle = wa;
    } else {
        state.rotation = new Angle(wa);
    }
}

function interpolateMovementStateInto(
    dst: MovementState,
    before: MovementState,
    after: MovementState,
    amount: number,
): void {
    const dx = shortestWrappedDelta(before.position.x, after.position.x);
    const dy = shortestWrappedDelta(before.position.y, after.position.y);
    if (dx * dx + dy * dy > 900 * 900) {
        copyMovementStateInto(dst, after);
        return;
    }
    const inverse = 1 - amount;
    const rotationDelta = wrapAngleDiff(before.rotation.angle, after.rotation.angle);
    const discrete = amount < 1 ? before : after;
    (dst.position as { x: number; y: number }).x = wrapCoordinate(before.position.x + dx * amount);
    (dst.position as { x: number; y: number }).y = wrapCoordinate(before.position.y + dy * amount);
    (dst.velocity as { x: number; y: number }).x = before.velocity.x * inverse + after.velocity.x * amount;
    (dst.velocity as { x: number; y: number }).y = before.velocity.y * inverse + after.velocity.y * amount;
    (dst.rotation as { angle: number }).angle = wrapAngle(before.rotation.angle + rotationDelta * amount);
    dst.turning = discrete.turning;
    dst.turnBack = discrete.turnBack;
    dst.accelerating = discrete.accelerating;
    dst.turnTo = discrete.turnTo;
    dst.targetSpeed = before.targetSpeed === undefined || after.targetSpeed === undefined
        ? discrete.targetSpeed
        : before.targetSpeed * inverse + after.targetSpeed * amount;
}

function sampleRemoteMovementInto(
    dst: MovementState,
    presentation: RemoteMovementPresentation,
    renderTime: number,
    physics: MovementPhysics,
    entities: EntityMap,
): boolean {
    const snapshots = presentation.snapshots;
    renderTime -= presentation.clock?.offset ?? 0;
    const len = snapshots.length;
    if (len === 0) {
        return false;
    }
    let afterIndex = -1;
    for (let i = 0; i < len; i++) {
        if (snapshots[i].serverTime >= renderTime) {
            afterIndex = i;
            break;
        }
    }
    if (afterIndex === 0) {
        copyMovementStateInto(dst, snapshots[0].state);
        return true;
    }
    if (afterIndex > 0) {
        const before = snapshots[afterIndex - 1];
        const after = snapshots[afterIndex];
        const span = after.serverTime - before.serverTime;
        const amount = span <= 0 ? 1
            : Math.max(0, Math.min(1, (renderTime - before.serverTime) / span));
        interpolateMovementStateInto(dst, before.state, after.state, amount);
        return true;
    }
    const latest = snapshots[len - 1];
    const extrapolationMs = Math.min(
        REMOTE_MAX_EXTRAPOLATION_MS,
        Math.max(0, renderTime - latest.serverTime),
    );
    copyMovementStateInto(dst, latest.state);
    if (extrapolationMs > 0) {
        advanceMovementStateInPlace(dst, physics, extrapolationMs / 1000, entities);
    }
    return true;
}

const remoteSampleScratch: MovementState = {
    position: new Position(0, 0),
    velocity: new Vector(0, 0),
    rotation: new Angle(0),
    turning: 0,
    turnBack: false,
    accelerating: 0,
    turnTo: undefined,
    targetSpeed: undefined,
};

const remoteExpectedScratch: MovementState = {
    position: new Position(0, 0),
    velocity: new Vector(0, 0),
    rotation: new Angle(0),
    turning: 0,
    turnBack: false,
    accelerating: 0,
    turnTo: undefined,
    targetSpeed: undefined,
};

export const RemoteMovementPresentationSystem = new System({
    name: 'RemoteMovementPresentationSystem',
    args: [MovementStateComponent, MovementPhysicsComponent,
        RemoteMovementPresentationComponent, TimeResource, Entities,
        Optional(NetworkTimingResource)] as const,
    step(state, physics, presentation, time, entities, network) {
        if (network && presentation.generation !== network.generation) {
            presentation.generation = network.generation;
            presentation.lastSample = undefined;
            presentation.lastRenderTime = presentation.lastSourceRenderTime = undefined;
            presentation.positionCorrection = undefined;
            presentation.rotationCorrection = 0;
            presentation.wasExtrapolating = false;
        }
        const renderTime = network?.renderTime ?? time.time - REMOTE_INTERPOLATION_DELAY_MS;
        const offset = presentation.clock?.offset ?? 0;
        const localElapsed = Math.max(0, renderTime - (presentation.lastRenderTime ?? renderTime));
        const previousSourceTime = presentation.lastSourceRenderTime;
        const sourceRenderTime = previousSourceTime === undefined || localElapsed > 1000
            ? renderTime - offset
            : Math.max(previousSourceTime, Math.min(renderTime - offset,
                previousSourceTime + localElapsed * (presentation.clock?.rate ?? 1) * 1.1));
        if (!sampleRemoteMovementInto(
            remoteSampleScratch, presentation, sourceRenderTime + offset, physics, entities,
        )) {
            return;
        }
        const sampled = remoteSampleScratch;
        const snapshots = presentation.snapshots;
        const latest = snapshots.length > 0 ? snapshots[snapshots.length - 1] : undefined;
        const isExtrapolating = Boolean(latest && sourceRenderTime > latest.serverTime);
        const exitedExtrapolation = Boolean(presentation.wasExtrapolating && !isExtrapolating);
        const elapsed = Math.max(0, sourceRenderTime - (presentation.lastSourceRenderTime ?? sourceRenderTime));
        const decay = elapsed > 0 ? Math.pow(0.5, elapsed / MOVEMENT_CORRECTION_HALF_LIFE_MS) : 1;
        const prevCorr = presentation.positionCorrection;
        const prevCorrX = prevCorr ? prevCorr.x : 0;
        const prevCorrY = prevCorr ? prevCorr.y : 0;
        const prevRotCorrection = presentation.rotationCorrection ?? 0;
        let corrX = prevCorrX * decay;
        let corrY = prevCorrY * decay;
        let rotationCorrection = prevRotCorrection * decay;
        if (presentation.lastSample && elapsed > 0 && elapsed < 250
            && (presentation.presentedRevision !== presentation.revision
                || presentation.lastClockOffset !== presentation.clock?.offset
                || exitedExtrapolation)) {
            copyMovementStateInto(remoteExpectedScratch, presentation.lastSample);
            if (prevCorrX !== 0 || prevCorrY !== 0) {
                (remoteExpectedScratch.position as { x: number; y: number }).x = wrapCoordinate(
                    remoteExpectedScratch.position.x + prevCorrX);
                (remoteExpectedScratch.position as { x: number; y: number }).y = wrapCoordinate(
                    remoteExpectedScratch.position.y + prevCorrY);
            }
            if (prevRotCorrection !== 0) {
                (remoteExpectedScratch.rotation as { angle: number }).angle = wrapAngle(
                    remoteExpectedScratch.rotation.angle + prevRotCorrection);
            }
            const expected = advanceMovementStateInPlace(
                remoteExpectedScratch, physics, elapsed / 1000, entities);
            const errX = shortestWrappedDelta(sampled.position.x, expected.position.x);
            const errY = shortestWrappedDelta(sampled.position.y, expected.position.y);
            if (errX * errX + errY * errY < 256 * 256) {
                corrX = errX * decay;
                corrY = errY * decay;
                rotationCorrection = wrapAngleDiff(sampled.rotation.angle, expected.rotation.angle) * decay;
            } else {
                // Teleports/room placement must not animate a long sweep.
                corrX = 0;
                corrY = 0;
                rotationCorrection = 0;
            }
        }
        if (elapsed > 0) {
            if (corrX * corrX + corrY * corrY < 0.05 * 0.05) {
                corrX = 0;
                corrY = 0;
            }
            if (Math.abs(rotationCorrection) < 0.0005) {
                rotationCorrection = 0;
            }
        }
        if (presentation.lastSample) {
            copyMovementStateInto(presentation.lastSample, sampled);
        } else {
            presentation.lastSample = copyMovementState(sampled);
        }
        presentation.lastRenderTime = renderTime;
        presentation.lastSourceRenderTime = sourceRenderTime;
        presentation.lastClockOffset = presentation.clock?.offset;
        presentation.presentedRevision = presentation.revision;
        if (corrX === 0 && corrY === 0) {
            presentation.positionCorrection = ZERO_CORRECTION;
        } else if (prevCorr && prevCorr !== ZERO_CORRECTION) {
            (prevCorr as { x: number; y: number }).x = corrX;
            (prevCorr as { x: number; y: number }).y = corrY;
        } else {
            presentation.positionCorrection = new Vector(corrX, corrY);
        }
        presentation.rotationCorrection = rotationCorrection;
        presentation.wasExtrapolating = isExtrapolating;

        setPositionInPlace(state, sampled.position.x + corrX, sampled.position.y + corrY);
        setVelocityInPlace(state, sampled.velocity.x, sampled.velocity.y);
        setRotationInPlace(state, sampled.rotation.angle + rotationCorrection);
        if (network) {
            network.sampledEntities++;
            if (isExtrapolating) {
                network.extrapolatedEntities++;
            }
        }
        state.turning = sampled.turning;
        state.turnBack = sampled.turnBack;
        state.accelerating = sampled.accelerating;
        if (sampled.turnTo instanceof Angle) {
            if (state.turnTo instanceof Angle && !isDraft(state.turnTo)) {
                (state.turnTo as { angle: number }).angle = sampled.turnTo.angle;
            } else {
                state.turnTo = new Angle(sampled.turnTo.angle);
            }
        } else {
            state.turnTo = sampled.turnTo;
        }
        state.targetSpeed = sampled.targetSpeed;

        // Keep one snapshot before the render cursor so the next frame can
        // continue interpolating across the same interval.
        let dropCount = 0;
        while (snapshots.length - dropCount > 2
            && snapshots[dropCount + 1].serverTime <= sourceRenderTime) {
            dropCount++;
        }
        if (dropCount === 1) {
            snapshots.shift();
        } else if (dropCount > 1) {
            snapshots.splice(0, dropCount);
        }
    },
    after: [MovementSystem],
});

function inertialControls(state: MovementState, physics: MovementPhysics,
    time: Time, entities: EntityMap) {
    handleTurning(state, physics, time, entities);

    const dt = time.delta_s;
    let vx = state.velocity.x;
    let vy = state.velocity.y;
    const maxV = physics.maxVelocity;

    // Acceleration: in-place scalar math avoids intermediate vector allocations
    if (state.accelerating > 0) {
        const theta = state.rotation.angle;
        const dV = state.accelerating * physics.acceleration * dt;
        vx += Math.sin(theta) * dV;
        vy -= Math.cos(theta) * dV;
        const speedSq = vx * vx + vy * vy;
        if (speedSq > maxV * maxV && maxV > 0) {
            const ratio = maxV / Math.sqrt(speedSq);
            vx *= ratio;
            vy *= ratio;
        }
        setVelocityInPlace(state, vx, vy);
    } else if (maxV >= 0) {
        const speedSq = vx * vx + vy * vy;
        if (speedSq > maxV * maxV && speedSq > 0) {
            const ratio = maxV / Math.sqrt(speedSq);
            vx *= ratio;
            vy *= ratio;
            setVelocityInPlace(state, vx, vy);
        }
    }

    // Velocity -> Position (in-place wrapped update, zero allocations)
    if (vx !== 0 || vy !== 0) {
        setPositionInPlace(
            state,
            state.position.x + vx * dt,
            state.position.y + vy * dt,
        );
    }
}

function inertialessControls(state: MovementState, physics: MovementPhysics,
    time: Time, entities: EntityMap) {
    handleTurning(state, physics, time, entities);

    const dt = time.delta_s;
    if (state.targetSpeed === undefined) {
        state.targetSpeed = Math.hypot(state.velocity.x, state.velocity.y);
    }

    state.targetSpeed += state.accelerating * physics.acceleration * dt;
    if (state.targetSpeed > physics.maxVelocity) state.targetSpeed = physics.maxVelocity;
    if (state.targetSpeed < 0) state.targetSpeed = 0;

    const theta = state.rotation.angle;
    const targetVx = Math.sin(theta) * state.targetSpeed;
    const targetVy = -Math.cos(theta) * state.targetSpeed;
    let vx = state.velocity.x;
    let vy = state.velocity.y;
    if (vx !== targetVx || vy !== targetVy) {
        const maxDelta = physics.acceleration * dt * 2;
        const diffX = targetVx - vx;
        const diffY = targetVy - vy;
        const diffSq = diffX * diffX + diffY * diffY;
        if (diffSq < maxDelta ** 1.2) {
            vx = targetVx;
            vy = targetVy;
        } else {
            const scale = maxDelta / Math.sqrt(diffSq);
            vx += diffX * scale;
            vy += diffY * scale;
        }
        setVelocityInPlace(state, vx, vy);
    }
    if (vx !== 0 || vy !== 0) {
        setPositionInPlace(
            state,
            state.position.x + vx * dt,
            state.position.y + vy * dt,
        );
    }
}

function handleTurning(state: MovementState, physics: MovementPhysics,
    time: Time, entities: EntityMap) {
    // Turning
    if (state.turnTo) {
        let targetRad: number | undefined;
        let targetAngleObj: Angle | undefined;
        if (state.turnTo instanceof Angle) {
            targetRad = state.turnTo.angle;
            targetAngleObj = state.turnTo;
        } else {
            const otherPosition = entities.get(state.turnTo)
                ?.components.get(MovementStateComponent)?.position;
            if (otherPosition) {
                const dx = shortestWrappedDelta(state.position.x, otherPosition.x);
                const dy = shortestWrappedDelta(state.position.y, otherPosition.y);
                targetRad = Math.atan2(dx, -dy);
            }
        }
        if (targetRad !== undefined) {
            turnToAngleRad(state, physics, time, targetRad, targetAngleObj);
        } else {
            state.turning = 0;
        }
    } else if (state.turnBack) {
        const vx = state.velocity.x;
        const vy = state.velocity.y;
        if (vx !== 0 || vy !== 0) {
            turnToAngleRad(state, physics, time, Math.atan2(vx, -vy) + Math.PI);
        } else {
            state.turning = 0;
        }
    }

    if (state.turning !== 0 && physics.turnRate !== 0) {
        setRotationInPlace(
            state,
            state.rotation.angle + state.turning * physics.turnRate * time.delta_s,
        );
    }
}

export function approachVec<T extends Vector>(target: T, current: T, maxDelta: number): T {
    if (current.x === target.x && current.y === target.y) {
        return target;
    }
    const difference = target.subtract(current);
    if (difference.lengthSquared < maxDelta ** 1.2) {
        return target;
    }

    return current.addInPlace(difference.normalize().scale(maxDelta)) as T;
}

function turnToAngleRad(state: MovementState, physics: MovementPhysics,
    time: Time, targetRad: number, targetObj?: Angle) {
    // Used for turning retrograde and pointing at a target
    const diff = wrapAngleDiff(state.rotation.angle, targetRad);

    // If we would turn past the target direction, just go to the target direction.
    if (physics.turnRate * time.delta_s > Math.abs(diff)) {
        state.turning = 0;
        if (targetObj !== undefined) {
            setRotationInPlace(state, targetObj.angle);
        } else {
            setRotationInPlace(state, targetRad);
        }
    } else if (diff > 0) {
        state.turning = 1;
    } else {
        state.turning = -1;
    }
}

export const MovementPlugin: Plugin = {
    name: 'MovementPlugin',
    build(world) {
        world.addPlugin(DeltaPlugin);
        const deltaMaker = world.resources.get(DeltaResource);
        if (!deltaMaker) {
            throw new Error('Expected delta maker resource to exist');
        }

        deltaMaker.addComponent(MovementStateComponent, {
            componentType: MovementState,
            deltaType: MovementStateDelta,
            snapshotValue: copyMovementState,
            isSnapshotDirty: movementControlChanged,
            getDelta(a, b) {
                return movementControlChanged(a, b)
                    ? quantizeMovementState(b)
                    : undefined;
            },
            applyDelta: applyMovementStateDelta,
        });

        deltaMaker.addComponent(MovementPhysicsComponent, {
            componentType: MovementPhysics,
            snapshotValue: d => ({
                maxVelocity: d.maxVelocity,
                turnRate: d.turnRate,
                acceleration: d.acceleration,
                movementType: d.movementType,
            }),
            isSnapshotDirty: (a, b) => (
                a.maxVelocity !== b.maxVelocity
                || a.turnRate !== b.turnRate
                || a.acceleration !== b.acceleration
                || a.movementType !== b.movementType
            ),
            getDelta: (a, b) => {
                const patches: Array<{ op: 'replace'; path: [string]; value: number }> = [];
                if (a.maxVelocity !== b.maxVelocity) patches.push({ op: 'replace', path: ['maxVelocity'], value: b.maxVelocity });
                if (a.turnRate !== b.turnRate) patches.push({ op: 'replace', path: ['turnRate'], value: b.turnRate });
                if (a.acceleration !== b.acceleration) patches.push({ op: 'replace', path: ['acceleration'], value: b.acceleration });
                if (a.movementType !== b.movementType) patches.push({ op: 'replace', path: ['movementType'], value: b.movementType });
                return patches.length > 0 ? patches : undefined;
            },
        });

        world.addComponent(MovementPhysicsComponent);
        world.addComponent(MovementStateComponent);
        world.addComponent(RemoteMovementPresentationComponent);
        world.addComponent(GuidanceTargetTrackComponent);
        world.addComponent(MovementDriverComponent);
        world.addSystem(AdvanceNetworkPlaybackSystem);
        world.addSystem(MovementSystem);
        world.addSystem(RemoteMovementPresentationSystem);
    }
};
