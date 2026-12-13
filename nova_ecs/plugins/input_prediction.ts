import * as t from 'io-ts';
import { Angle, AngleType } from '../datatypes/angle';
import { BOUNDARY, Position } from '../datatypes/position';
import { Vector } from '../datatypes/vector';
import { Entity } from '../entity';
import { EntityMap } from '../entity_map';
import {
    advanceMovementStateInPlace, copyMovementState, MovementPhysics, MovementState,
} from './movement_plugin';

/**
 * Own-ship input prediction (Quake/Source style).
 *
 * The owning client turns each frame's controls into a command, applies it
 * immediately, and sends it to the server. The server applies the same
 * commands to its authoritative copy and acknowledges the last one applied
 * together with the resulting state. The client resets to that state, replays
 * the commands the server has not seen yet, and blends away any difference.
 *
 * Server-side effects (knockback, death, respawn, disabling) are plain writes
 * to the server's state and reach the owner through that acknowledgement.
 */

export const MovementCommand = t.type({
    seq: t.number,
    dtMs: t.number,
    accelerating: t.number,
    turning: t.number,
    turnBack: t.boolean,
    turnTo: t.union([AngleType, t.string, t.null]),
});
export type MovementCommand = t.TypeOf<typeof MovementCommand>;

export const InputAck = t.type({
    seq: t.number,
    state: MovementState,
});
export type InputAck = t.TypeOf<typeof InputAck>;

/** Fixed simulation step for emitted movement commands (60 Hz). */
export const FIXED_COMMAND_DT_MS = 1000 / 60;
const COMMAND_DT_EPSILON_MS = 1e-4;
/** Browser frames longer than this are split across real time, not replayed. */
export const MAX_COMMAND_DT_MS = 100;
/** Corrections above this distance snap (respawn, teleport, jump arrival). */
export const SNAP_DISTANCE = 256;
/** Fraction of a correction applied immediately on acknowledgement; the remainder decays at render rate. */
export const CORRECTION_BLEND = 0.25;
/** Exponential decay time constant (ms) for render-rate visual error smoothing. */
export const VISUAL_ERROR_TAU_MS = 50;
const VISUAL_OFFSET_EPSILON = 0.05;
const VISUAL_ANGLE_EPSILON = 0.0005;
/** Below this, a correction is adopted outright. */
const ADOPT_DISTANCE = 0.5;
const ADOPT_ANGLE = 0.002;
/** Unacknowledged commands after which the client stops predicting. */
export const MAX_PENDING_COMMANDS = 180;

/** How far the server may run behind real time before extrapolating. */
export const SERVER_STARVATION_MS = 100;
/** Continuous extrapolation after which the ship coasts without thrust. */
export const MAX_SERVER_EXTRAPOLATION_MS = 250;
/** Queued commands beyond which the server processes regardless of budget. */
export const MAX_SERVER_QUEUE = 30;
const MIN_SERVER_BUDGET_MS = -100;

export function clampCommandDt(dtMs: number): number {
    if (!Number.isFinite(dtMs) || dtMs <= 0) {
        return 0;
    }
    return Math.min(MAX_COMMAND_DT_MS, dtMs);
}

function clampUnit(value: number): number {
    return Number.isFinite(value) ? Math.max(-1, Math.min(1, value)) : 0;
}

/** Validate a command received from a client; undefined if unusable. */
export function sanitizeCommand(command: MovementCommand): MovementCommand | undefined {
    if (!Number.isSafeInteger(command.seq) || command.seq <= 0) {
        return undefined;
    }
    const dtMs = clampCommandDt(command.dtMs);
    if (dtMs <= 0) {
        return undefined;
    }
    return {
        seq: command.seq,
        dtMs,
        accelerating: clampUnit(command.accelerating),
        turning: clampUnit(command.turning),
        turnBack: command.turnBack === true,
        turnTo: command.turnTo ?? null,
    };
}

type ControlInput = Pick<MovementState, 'accelerating' | 'turning' | 'turnBack' | 'turnTo'>;

function applyControls(state: MovementState, command: ControlInput) {
    state.accelerating = command.accelerating;
    state.turning = command.turning;
    state.turnBack = command.turnBack;
    state.turnTo = command.turnTo ?? null;
}

function applyCommandInPlace(
    state: MovementState,
    physics: MovementPhysics,
    command: ControlInput,
    entities: EntityMap,
    dtMs: number,
): MovementState {
    applyControls(state, command);
    if (dtMs <= 0) {
        return state;
    }
    return advanceMovementStateInPlace(state, physics, dtMs / 1000, entities);
}

/** Apply one command's controls and integrate its duration. */
export function applyCommand(
    state: MovementState,
    physics: MovementPhysics,
    command: MovementCommand,
    entities: EntityMap,
    dtMs = command.dtMs,
): MovementState {
    const controlled = copyMovementState(state);
    return applyCommandInPlace(controlled, physics, command, entities, dtMs);
}

export function commandFromState(state: MovementState, seq: number, dtMs: number): MovementCommand {
    return {
        seq,
        dtMs,
        accelerating: state.accelerating,
        turning: state.turning,
        turnBack: state.turnBack,
        turnTo: state.turnTo ?? null,
    };
}

/** Copy the integrated (non-control) fields of `from` into `into`. */
export function assignMovement(into: MovementState, from: MovementState) {
    into.position = from.position;
    into.velocity = from.velocity;
    into.rotation = from.rotation;
    into.accelerating = from.accelerating;
    into.turning = from.turning;
    into.turnBack = from.turnBack;
    into.turnTo = from.turnTo;
    if (from.targetSpeed === undefined) {
        delete into.targetSpeed;
    } else {
        into.targetSpeed = from.targetSpeed;
    }
}

function wrappedDelta(from: number, to: number): number {
    let delta = to - from;
    if (delta > BOUNDARY) delta -= BOUNDARY * 2;
    else if (delta < -BOUNDARY) delta += BOUNDARY * 2;
    return delta;
}

const TWO_PI = 2 * Math.PI;
function wrapAngleDiff(fromAngle: number, toAngle: number): number {
    let diff = ((toAngle - fromAngle) % TWO_PI + TWO_PI) % TWO_PI;
    if (diff >= Math.PI) diff -= TWO_PI;
    return diff;
}

export type ReconcileResult = 'adopted' | 'blended' | 'snapped' | 'stale';

/** Client side of one predicted entity. */
export class ClientPrediction {
    readonly pending: MovementCommand[] = [];
    outbox: MovementCommand[] = [];
    lastAckSeq = 0;
    /** First command of this prediction session; older acks are stale. */
    firstSeq?: number;
    /** Last correction distance, for diagnostics and tests. */
    lastError = 0;
    /** Sub-tick time accumulated toward the next 60 Hz command step. */
    accumulatorMs = 0;
    /** Render-rate visual offset decayed exponentially toward the exact sim state. */
    visualOffsetX = 0;
    visualOffsetY = 0;
    visualOffsetAngle = 0;
    private simState?: MovementState;
    private hasLastPresented = false;
    private lastPosX = 0;
    private lastPosY = 0;
    private lastVelX = 0;
    private lastVelY = 0;
    private lastRotAngle = 0;
    private lastTargetSpeed: number | undefined = undefined;

    constructor(private nextSeq: () => number) { }

    private clearVisualOffset(): void {
        this.visualOffsetX = 0;
        this.visualOffsetY = 0;
        this.visualOffsetAngle = 0;
    }

    private recordLastPresented(state: MovementState): void {
        this.hasLastPresented = true;
        this.lastPosX = state.position.x;
        this.lastPosY = state.position.y;
        this.lastVelX = state.velocity.x;
        this.lastVelY = state.velocity.y;
        this.lastRotAngle = state.rotation.angle;
        this.lastTargetSpeed = state.targetSpeed;
    }

    private decayVisualOffset(dtMs: number): void {
        if (this.visualOffsetX === 0 && this.visualOffsetY === 0 && this.visualOffsetAngle === 0) {
            return;
        }
        const factor = Math.exp(-dtMs / VISUAL_ERROR_TAU_MS);
        this.visualOffsetX *= factor;
        this.visualOffsetY *= factor;
        this.visualOffsetAngle *= factor;
        if (this.visualOffsetX * this.visualOffsetX + this.visualOffsetY * this.visualOffsetY
            < VISUAL_OFFSET_EPSILON * VISUAL_OFFSET_EPSILON) {
            this.visualOffsetX = 0;
            this.visualOffsetY = 0;
        }
        if (Math.abs(this.visualOffsetAngle) < VISUAL_ANGLE_EPSILON) {
            this.visualOffsetAngle = 0;
        }
    }

    private present(into: MovementState, base: MovementState): void {
        assignMovement(into, base);
        if (this.visualOffsetX !== 0 || this.visualOffsetY !== 0) {
            into.position = new Position(
                into.position.x + this.visualOffsetX,
                into.position.y + this.visualOffsetY,
            );
        }
        if (this.visualOffsetAngle !== 0) {
            into.rotation = new Angle(into.rotation.angle + this.visualOffsetAngle);
        }
    }

    private syncExternalMutation(state: MovementState): void {
        if (!this.simState || !this.hasLastPresented) {
            this.simState = copyMovementState(state);
            this.accumulatorMs = 0;
            this.clearVisualOffset();
            return;
        }
        if (state.position.x !== this.lastPosX
            || state.position.y !== this.lastPosY
            || state.velocity.x !== this.lastVelX
            || state.velocity.y !== this.lastVelY
            || state.rotation.angle !== this.lastRotAngle
            || state.targetSpeed !== this.lastTargetSpeed) {
            const dx = wrappedDelta(this.lastPosX, state.position.x);
            const dy = wrappedDelta(this.lastPosY, state.position.y);
            const dAngle = wrapAngleDiff(this.lastRotAngle, state.rotation.angle);
            if (dx * dx + dy * dy > SNAP_DISTANCE * SNAP_DISTANCE) {
                this.clearVisualOffset();
            }
            this.simState.position = new Position(
                this.simState.position.x + dx,
                this.simState.position.y + dy,
            );
            this.simState.velocity = new Vector(
                this.simState.velocity.x + (state.velocity.x - this.lastVelX),
                this.simState.velocity.y + (state.velocity.y - this.lastVelY),
            );
            this.simState.rotation = new Angle(this.simState.rotation.angle + dAngle);
            if (state.targetSpeed === undefined) {
                delete this.simState.targetSpeed;
            } else {
                this.simState.targetSpeed = state.targetSpeed;
            }
        }
    }

    /** Record this frame's controls, step fixed 60 Hz commands, and interpolate sub-ticks. */
    predict(state: MovementState, physics: MovementPhysics, dtMs: number,
        entities: EntityMap): void {
        const dt = clampCommandDt(dtMs);
        if (dt <= 0) {
            return;
        }
        this.syncExternalMutation(state);
        this.decayVisualOffset(dt);
        const sim = this.simState!;
        sim.accelerating = state.accelerating;
        sim.turning = state.turning;
        sim.turnBack = state.turnBack;
        sim.turnTo = state.turnTo;

        this.accumulatorMs += dt;
        while (this.accumulatorMs + COMMAND_DT_EPSILON_MS >= FIXED_COMMAND_DT_MS) {
            const command = commandFromState(state, this.nextSeq(), FIXED_COMMAND_DT_MS);
            this.firstSeq ??= command.seq;
            applyCommandInPlace(sim, physics, command, entities, command.dtMs);
            this.pending.push(command);
            this.outbox.push(command);
            this.accumulatorMs = Math.max(0, this.accumulatorMs - FIXED_COMMAND_DT_MS);
        }
        const base = this.accumulatorMs > COMMAND_DT_EPSILON_MS
            ? applyCommandInPlace(copyMovementState(sim), physics, state, entities, this.accumulatorMs)
            : sim;
        this.present(state, base);
        this.recordLastPresented(state);
    }

    takeOutbox(): MovementCommand[] {
        const outbox = this.outbox;
        this.outbox = [];
        return outbox;
    }

    get starved(): boolean {
        return this.pending.length > MAX_PENDING_COMMANDS;
    }

    /**
     * Rebase on an authoritative state. Keeps `simState` exact and absorbs
     * small corrections into a render-rate visual offset that decays smoothly
     * every frame instead of stepping only on acknowledgements.
     */
    reconcile(ack: InputAck, current: MovementState, physics: MovementPhysics,
        entities: EntityMap): ReconcileResult {
        if (this.firstSeq === undefined || ack.seq < this.firstSeq
            || ack.seq < this.lastAckSeq) {
            return 'stale';
        }
        this.syncExternalMutation(current);
        const prevPosX = current.position.x;
        const prevPosY = current.position.y;
        const prevRotAngle = current.rotation.angle;
        this.lastAckSeq = ack.seq;
        let drop = 0;
        while (drop < this.pending.length && this.pending[drop].seq <= ack.seq) {
            drop++;
        }
        if (drop === this.pending.length) {
            this.pending.length = 0;
        } else if (drop > 0) {
            this.pending.splice(0, drop);
        }
        const corrected = copyMovementState(ack.state);
        for (let i = 0; i < this.pending.length; i++) {
            const command = this.pending[i];
            applyCommandInPlace(corrected, physics, command, entities, command.dtMs);
        }
        const sim = this.simState ?? copyMovementState(current);
        const dx = wrappedDelta(sim.position.x, corrected.position.x);
        const dy = wrappedDelta(sim.position.y, corrected.position.y);
        const distance = Math.hypot(dx, dy);
        const angle = wrapAngleDiff(sim.rotation.angle, corrected.rotation.angle);
        this.lastError = distance;
        // Controls stay local: they are this frame's input, and the replay
        // ended with the same controls anyway.
        const acc = current.accelerating;
        const turning = current.turning;
        const turnBack = current.turnBack;
        const turnTo = current.turnTo;

        // Keep authoritative simState exact; handle smoothing purely via visualOffset.
        assignMovement(sim, corrected);
        sim.accelerating = acc;
        sim.turning = turning;
        sim.turnBack = turnBack;
        sim.turnTo = turnTo;
        this.simState = sim;

        const base = this.accumulatorMs > COMMAND_DT_EPSILON_MS
            ? applyCommandInPlace(copyMovementState(sim), physics, current, entities, this.accumulatorMs)
            : sim;

        let result: ReconcileResult;
        if (distance > SNAP_DISTANCE) {
            this.clearVisualOffset();
            result = 'snapped';
        } else if (distance <= ADOPT_DISTANCE && Math.abs(angle) <= ADOPT_ANGLE) {
            result = 'adopted';
        } else {
            const errX = wrappedDelta(base.position.x, prevPosX);
            const errY = wrappedDelta(base.position.y, prevPosY);
            const errAngle = wrapAngleDiff(base.rotation.angle, prevRotAngle);
            const remain = 1 - CORRECTION_BLEND;
            this.visualOffsetX = errX * remain;
            this.visualOffsetY = errY * remain;
            this.visualOffsetAngle = errAngle * remain;
            result = 'blended';
        }

        this.present(current, base);
        current.accelerating = acc;
        current.turning = turning;
        current.turnBack = turnBack;
        current.turnTo = turnTo;
        this.recordLastPresented(current);
        return result;
    }
}

/**
 * Server side of one input-driven entity.
 *
 * Commands are applied in sequence order at most as fast as real time. When
 * input stops arriving, the ship keeps flying on its last controls so
 * observers never see it freeze. That extrapolated motion becomes part of
 * the authoritative state (it is never "paid back"), so every acknowledged
 * state is exactly the result of the acknowledged command plus whatever the
 * server added on top, and the owner reconciles to it once.
 */
export class ServerCommandQueue {
    readonly queue: MovementCommand[] = [];
    lastProcessedSeq: number;
    /** Whether any command of this session has been applied (ackable). */
    processedAny = false;
    /** Real time the authoritative copy still has to catch up on. */
    budgetMs = 0;
    /** Current run of extrapolation without input. */
    extrapolatedMs = 0;
    private lastControls?: Omit<MovementCommand, 'seq' | 'dtMs'>;

    constructor(firstSeq: number) {
        this.lastProcessedSeq = firstSeq - 1;
    }

    push(commands: readonly MovementCommand[]): void {
        for (let i = 0; i < commands.length; i++) {
            const command = sanitizeCommand(commands[i]);
            if (!command || command.seq <= this.lastProcessedSeq) {
                continue;
            }
            // Insert in sequence order; drop duplicates.
            let index = this.queue.length;
            while (index > 0 && this.queue[index - 1].seq > command.seq) {
                index--;
            }
            if (this.queue[index - 1]?.seq === command.seq) {
                continue;
            }
            this.queue.splice(index, 0, command);
        }
    }

    /** Server time the current state corresponds to. */
    stateTime(now: number): number {
        return now - Math.max(0, this.budgetMs);
    }

    /** Advance the authoritative state by one server tick. */
    step(state: MovementState, physics: MovementPhysics, tickMs: number,
        entities: EntityMap): void {
        this.budgetMs += tickMs;
        let current: MovementState | undefined;
        while (this.queue.length > 0
            && (this.budgetMs > 0 || this.queue.length > MAX_SERVER_QUEUE)) {
            // Wait for a missing command while there is time to spare; a
            // reordered packet usually fills the gap within a tick or two.
            const gap = this.queue[0].seq !== this.lastProcessedSeq + 1;
            if (gap && this.budgetMs <= SERVER_STARVATION_MS
                && this.queue.length <= MAX_SERVER_QUEUE) {
                break;
            }
            const command = this.queue.shift()!;
            current ??= copyMovementState(state);
            applyCommandInPlace(current, physics, command, entities, command.dtMs);
            this.budgetMs -= command.dtMs;
            this.lastProcessedSeq = command.seq;
            this.processedAny = true;
            this.lastControls = command;
            this.extrapolatedMs = 0;
        }
        this.budgetMs = Math.max(MIN_SERVER_BUDGET_MS, this.budgetMs);
        if (this.budgetMs > SERVER_STARVATION_MS && this.lastControls) {
            const extrapolateMs = this.budgetMs - SERVER_STARVATION_MS;
            const controls = this.extrapolatedMs >= MAX_SERVER_EXTRAPOLATION_MS
                ? { accelerating: 0, turning: 0, turnBack: false, turnTo: null }
                : this.lastControls;
            current ??= copyMovementState(state);
            applyCommandInPlace(current, physics, controls, entities, extrapolateMs);
            this.budgetMs = SERVER_STARVATION_MS;
            this.extrapolatedMs += extrapolateMs;
        }
        if (current) {
            assignMovement(state, current);
        }
    }
}

/**
 * Predicates (registered by game code) under which an owned entity must use
 * the client-authored pose path instead, e.g. scripted jump flight.
 */
const suspensions: Array<(entity: Entity) => boolean> = [];

export function suspendInputPredictionWhen(predicate: (entity: Entity) => boolean) {
    suspensions.push(predicate);
}

export function inputPredictionSuspended(entity: Entity): boolean {
    return suspensions.some(predicate => predicate(entity));
}

/** Whether the movement fields that input drives differ. */
export function controlsDiffer(a: MovementState, b: MovementState): boolean {
    const turnToA = a.turnTo instanceof Object ? a.turnTo.angle : a.turnTo ?? null;
    const turnToB = b.turnTo instanceof Object ? b.turnTo.angle : b.turnTo ?? null;
    return a.accelerating !== b.accelerating || a.turning !== b.turning
        || a.turnBack !== b.turnBack || turnToA !== turnToB;
}
