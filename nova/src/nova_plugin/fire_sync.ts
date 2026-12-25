import * as t from 'io-ts';
import { Component } from 'nova_ecs/component';
import { Angle, AngleType } from 'nova_ecs/datatypes/angle';
import { Position, PositionType } from 'nova_ecs/datatypes/position';
import { Vector, VectorType } from 'nova_ecs/datatypes/vector';
import { Entity } from 'nova_ecs/entity';
import { Plugin } from 'nova_ecs/plugin';
import { DeltaResource } from 'nova_ecs/plugins/delta_plugin';
import { excludeFromStateHash, replicationPolicies } from 'nova_ecs/plugins/multiplayer_plugin';

export const FIRE_BUFFER_SIZE = 16;

export const FireIntentShot = t.intersection([
    t.type({
        seq: t.number,
        weaponId: t.string,
        seed: t.number,
        exitIndex: t.number,
    }),
    t.partial({
        target: t.string,
        /**
         * The owner's predicted muzzle pose, in the server clock domain.
         * The server fires from this pose (after a plausibility check) and
         * fast-forwards by the shot's age, so its projectile follows the
         * path the shooter already sees instead of snapping to a new one.
         */
        at: t.number,
        position: PositionType,
        rotation: AngleType,
        sourceVelocity: VectorType,
        inaccuracy: t.number,
        /**
         * How far in the past the shooter was presenting remote entities
         * when it fired. The server rewinds targets by this much when it
         * resolves the shot's hits (lag compensation).
         */
        viewDelayMs: t.number,
    }),
]);
export type FireIntentShot = t.TypeOf<typeof FireIntentShot>;

export const FireIntent = t.type({
    shots: t.array(FireIntentShot),
});
export type FireIntent = t.TypeOf<typeof FireIntent>;
export const FireIntentComponent =
    new Component<FireIntent>('FireIntentComponent');

export const FireLogShot = t.intersection([
    t.type({
        seq: t.number,
        weaponId: t.string,
        seed: t.number,
        exitIndex: t.number,
        at: t.number,
        position: PositionType,
        rotation: AngleType,
    }),
    t.partial({
        // Server emission order can differ from client intent order across weapons.
        logSeq: t.number,
        sourceVelocity: VectorType,
        target: t.string,
        inaccuracy: t.number,
    }),
]);
export type FireLogShot = t.TypeOf<typeof FireLogShot>;

export const FireLog = t.intersection([
    t.type({
        shots: t.array(FireLogShot),
    }),
    t.partial({
        /**
         * Client intent sequences explicitly rejected by the server (e.g., due
         * to exhausted authoritative ammo, disabled/jumping state, or cadence
         * overflow) so the owning client can immediately despawn predicted shots.
         */
        rejectedSeqs: t.array(t.number),
    }),
]);
export type FireLog = t.TypeOf<typeof FireLog>;
export const FireLogComponent = new Component<FireLog>('FireLogComponent');

export const FireIntentDelta = t.type({
    shots: t.array(FireIntentShot),
});
export type FireIntentDelta = t.TypeOf<typeof FireIntentDelta>;

export function getFireIntentDelta(
    previous: FireIntent | undefined,
    current: FireIntent,
): FireIntentDelta | undefined {
    const currShots = current.shots;
    if (!currShots || currShots.length === 0) {
        return undefined;
    }
    const prevShots = previous?.shots;
    if (!prevShots || prevShots.length === 0) {
        return { shots: [...currShots] };
    }
    let highestPrevSeq = 0;
    for (let i = 0; i < prevShots.length; i++) {
        if (prevShots[i].seq > highestPrevSeq) {
            highestPrevSeq = prevShots[i].seq;
        }
    }
    let newShots: FireIntentShot[] | undefined;
    for (let i = 0; i < currShots.length; i++) {
        if (currShots[i].seq > highestPrevSeq) {
            (newShots ??= []).push(currShots[i]);
        }
    }
    return newShots ? { shots: newShots } : undefined;
}

export function isFireIntentSnapshotDirty(
    previous: FireIntent | undefined,
    current: FireIntent,
): boolean {
    const currShots = current.shots;
    if (!currShots || currShots.length === 0) return false;
    const prevShots = previous?.shots;
    if (!prevShots || prevShots.length === 0) return true;
    const prevLast = prevShots[prevShots.length - 1];
    const currLast = currShots[currShots.length - 1];
    if (currLast.seq > prevLast.seq) return true;
    if (prevShots.length === currShots.length && prevLast === currLast && prevShots[0] === currShots[0]) {
        return false;
    }
    let highestPrevSeq = 0;
    for (let i = 0; i < prevShots.length; i++) {
        if (prevShots[i].seq > highestPrevSeq) {
            highestPrevSeq = prevShots[i].seq;
        }
    }
    for (let i = 0; i < currShots.length; i++) {
        if (currShots[i].seq > highestPrevSeq) {
            return true;
        }
    }
    return false;
}

export function applyFireIntentDelta(
    currentData: FireIntent,
    delta: FireIntentDelta,
): FireIntent {
    if (!currentData.shots) {
        currentData.shots = [];
    }
    for (const shot of delta.shots) {
        pushShot(currentData.shots, shot);
    }
    return currentData;
}

export const FireLogDelta = t.intersection([
    t.type({
        shots: t.array(FireLogShot),
    }),
    t.partial({
        rejectedSeqs: t.array(t.number),
    }),
]);
export type FireLogDelta = t.TypeOf<typeof FireLogDelta>;

export function getFireLogDelta(
    previous: FireLog | undefined,
    current: FireLog,
): FireLogDelta | undefined {
    const prevShots = previous?.shots;
    const currShots = current.shots;
    let highestPrevSeq = 0;
    if (prevShots) {
        for (let i = 0; i < prevShots.length; i++) {
            const seq = fireLogSequence(prevShots[i]);
            if (seq > highestPrevSeq) {
                highestPrevSeq = seq;
            }
        }
    }
    let newShots: FireLogShot[] | undefined;
    if (currShots) {
        for (let i = 0; i < currShots.length; i++) {
            if (fireLogSequence(currShots[i]) > highestPrevSeq) {
                (newShots ??= []).push(currShots[i]);
            }
        }
    }

    const prevRejected = previous?.rejectedSeqs;
    const currRejected = current.rejectedSeqs;
    let newRejected: number[] | undefined;
    if (currRejected && currRejected.length > 0) {
        if (!prevRejected || prevRejected.length === 0) {
            newRejected = [...currRejected];
        } else {
            const prevSet = prevRejected.length > 8 ? new Set(prevRejected) : undefined;
            for (let i = 0; i < currRejected.length; i++) {
                const seq = currRejected[i];
                const seen = prevSet ? prevSet.has(seq) : prevRejected.includes(seq);
                if (!seen) {
                    (newRejected ??= []).push(seq);
                }
            }
        }
    }

    if (!newShots && !newRejected) {
        return undefined;
    }
    const delta: FireLogDelta = { shots: newShots ?? [] };
    if (newRejected) {
        delta.rejectedSeqs = newRejected;
    }
    return delta;
}

export function isFireLogSnapshotDirty(
    previous: FireLog | undefined,
    current: FireLog,
): boolean {
    const currShots = current.shots;
    if (currShots && currShots.length > 0) {
        const prevShots = previous?.shots;
        if (!prevShots || prevShots.length === 0) return true;
        const prevLast = prevShots[prevShots.length - 1];
        const currLast = currShots[currShots.length - 1];
        if (fireLogSequence(currLast) > fireLogSequence(prevLast)) return true;
        if (
            prevShots.length !== currShots.length
            || prevLast !== currLast
            || prevShots[0] !== currShots[0]
        ) {
            let highestPrevSeq = 0;
            for (let i = 0; i < prevShots.length; i++) {
                const seq = fireLogSequence(prevShots[i]);
                if (seq > highestPrevSeq) highestPrevSeq = seq;
            }
            for (let i = 0; i < currShots.length; i++) {
                if (fireLogSequence(currShots[i]) > highestPrevSeq) return true;
            }
        }
    }

    const currRejected = current.rejectedSeqs;
    if (currRejected && currRejected.length > 0) {
        const prevRejected = previous?.rejectedSeqs;
        if (!prevRejected || prevRejected.length === 0) return true;
        if (currRejected.length !== prevRejected.length) {
            for (let i = 0; i < currRejected.length; i++) {
                if (!prevRejected.includes(currRejected[i])) return true;
            }
            return false;
        }
        // Buffers are sorted ascending by recordRejectedShot / applyFireLogDelta;
        // O(1) endpoint check catches unchanged buffers without scanning.
        if (
            currRejected[0] === prevRejected[0]
            && currRejected[currRejected.length - 1] === prevRejected[prevRejected.length - 1]
        ) {
            for (let i = 1; i < currRejected.length - 1; i++) {
                if (currRejected[i] !== prevRejected[i]) {
                    if (!prevRejected.includes(currRejected[i])) return true;
                }
            }
            return false;
        }
        for (let i = 0; i < currRejected.length; i++) {
            if (!prevRejected.includes(currRejected[i])) return true;
        }
    }
    return false;
}

export function applyFireLogDelta(
    currentData: FireLog,
    delta: FireLogDelta,
): FireLog {
    if (!currentData.shots) {
        currentData.shots = [];
    }
    for (const shot of delta.shots) {
        pushShot(currentData.shots, shot);
    }
    if (delta.rejectedSeqs && delta.rejectedSeqs.length > 0) {
        currentData.rejectedSeqs ??= [];
        for (const seq of delta.rejectedSeqs) {
            if (!currentData.rejectedSeqs.includes(seq)) {
                currentData.rejectedSeqs.push(seq);
            }
        }
        currentData.rejectedSeqs.sort((a, b) => a - b);
        while (currentData.rejectedSeqs.length > FIRE_BUFFER_SIZE) {
            currentData.rejectedSeqs.shift();
        }
    }
    return currentData;
}

export function recordRejectedShot(
    log: FireLog | undefined,
    seq: number,
): FireLog {
    const next: FireLog = log ?? { shots: [] };
    next.rejectedSeqs ??= [];
    if (!next.rejectedSeqs.includes(seq)) {
        next.rejectedSeqs.push(seq);
        next.rejectedSeqs.sort((a, b) => a - b);
        while (next.rejectedSeqs.length > FIRE_BUFFER_SIZE) {
            next.rejectedSeqs.shift();
        }
    }
    return next;
}

replicationPolicies.register(FireIntentComponent, {
    codec: FireIntent,
    authority: 'owning-client',
    relay: false,
});
replicationPolicies.register(FireLogComponent, {
    codec: FireLog,
    authority: 'server',
});
excludeFromStateHash(FireLogComponent.name);

/**
 * Where the server resolved a synchronized shot's hit. Recorded on the
 * firing ship so it shares that ship's interest set and replication.
 */
export const ShotImpact = t.intersection([
    t.type({
        /** Monotonic per firing ship; impacts need not follow shot order. */
        impactSeq: t.number,
        /** The fire event sequence (`loggedShotEntityId(ship, seq)`). */
        seq: t.number,
        /** Server simulation time of the hit. */
        at: t.number,
        position: PositionType,
    }),
    t.partial({
        target: t.string,
        /**
         * `projectile` (default): the shot hit and is consumed.
         * `beam`: a beam's contact changed; no target means it hits nothing.
         * `blast`: the shot's explosion damaged `target`.
         */
        kind: t.union([t.literal('projectile'), t.literal('beam'), t.literal('blast')]),
    }),
]);
export type ShotImpact = t.TypeOf<typeof ShotImpact>;
export type ShotImpactKind = NonNullable<ShotImpact['kind']>;

export const ShotImpactLog = t.type({
    impacts: t.array(ShotImpact),
});
export type ShotImpactLog = t.TypeOf<typeof ShotImpactLog>;
export const ShotImpactLogComponent =
    new Component<ShotImpactLog>('ShotImpactLogComponent');
replicationPolicies.register(ShotImpactLogComponent, {
    codec: ShotImpactLog,
    authority: 'server',
});
excludeFromStateHash(ShotImpactLogComponent.name);

export function getShotImpactDelta(
    previous: ShotImpactLog | undefined,
    current: ShotImpactLog,
): ShotImpactLog | undefined {
    const currImpacts = current.impacts;
    if (!currImpacts || currImpacts.length === 0) {
        return undefined;
    }
    const prevImpacts = previous?.impacts;
    let highest = 0;
    if (prevImpacts) {
        for (let i = 0; i < prevImpacts.length; i++) {
            if (prevImpacts[i].impactSeq > highest) {
                highest = prevImpacts[i].impactSeq;
            }
        }
    }
    let impacts: ShotImpact[] | undefined;
    for (let i = 0; i < currImpacts.length; i++) {
        if (currImpacts[i].impactSeq > highest) {
            (impacts ??= []).push(currImpacts[i]);
        }
    }
    return impacts ? { impacts } : undefined;
}

export function isShotImpactSnapshotDirty(
    previous: ShotImpactLog | undefined,
    current: ShotImpactLog,
): boolean {
    const currImpacts = current.impacts;
    if (!currImpacts || currImpacts.length === 0) return false;
    const prevImpacts = previous?.impacts;
    if (!prevImpacts || prevImpacts.length === 0) return true;
    const prevLast = prevImpacts[prevImpacts.length - 1];
    const currLast = currImpacts[currImpacts.length - 1];
    if (currLast.impactSeq > prevLast.impactSeq) return true;
    if (
        prevImpacts.length === currImpacts.length
        && prevLast === currLast
        && prevImpacts[0] === currImpacts[0]
    ) {
        return false;
    }
    let highest = 0;
    for (let i = 0; i < prevImpacts.length; i++) {
        if (prevImpacts[i].impactSeq > highest) highest = prevImpacts[i].impactSeq;
    }
    for (let i = 0; i < currImpacts.length; i++) {
        if (currImpacts[i].impactSeq > highest) return true;
    }
    return false;
}

export function applyShotImpactDelta(
    currentData: ShotImpactLog,
    delta: ShotImpactLog,
): ShotImpactLog {
    currentData.impacts ??= [];
    for (const impact of delta.impacts) {
        if (!currentData.impacts.some(
            existing => existing.impactSeq === impact.impactSeq)) {
            currentData.impacts.push(impact);
        }
    }
    while (currentData.impacts.length > FIRE_BUFFER_SIZE) {
        currentData.impacts.shift();
    }
    return currentData;
}

/**
 * Server: append a hit outcome to the firing ship's replicated impact log.
 * `entities` is the world entity map; the ship may be gone (no-op).
 */
export function recordShotImpact(entities: Map<string, Entity>, shipUuid: string,
    seq: number, at: number, position: { x: number, y: number },
    target: string | undefined, kind: ShotImpactKind = 'projectile'): void {
    const ship = entities.get(shipUuid);
    if (!ship) {
        return;
    }
    const sync = getFireSyncLocalState(ship);
    sync.nextImpactSeq = (sync.nextImpactSeq ?? 0) + 1;
    const impact: ShotImpact = {
        impactSeq: sync.nextImpactSeq,
        seq, at,
        position: new Position(position.x, position.y),
    };
    if (target !== undefined) impact.target = target;
    if (kind !== 'projectile') impact.kind = kind;
    const log = ship.components.get(ShotImpactLogComponent) ?? { impacts: [] };
    applyShotImpactDelta(log, { impacts: [impact] });
    ship.components.set(ShotImpactLogComponent, log);
}

/** Inverse of `loggedShotEntityId`. */
export function parseLoggedShotEntityId(
    uuid: string,
): { source: string, seq: number } | undefined {
    if (!uuid.startsWith('shot:')) {
        return undefined;
    }
    const separator = uuid.lastIndexOf(':');
    const seq = Number(uuid.slice(separator + 1));
    if (separator <= 5 || !Number.isSafeInteger(seq)) {
        return undefined;
    }
    return { source: uuid.slice(5, separator), seq };
}

export interface FireSyncLocalState {
    nextSeq: number;
    highestIntentSeq: number;
    highestLogSeq: number;
    spawnedSeqs: Set<number>;
    /** Contiguous local prediction range; never suppress unseen logs below its start. */
    lowestPredictedSeq: number;
    highestPredictedSeq: number;
    nextLogSeq: number;
    /** Server: last ShotImpact sequence authored for this ship. */
    nextImpactSeq?: number;
    /** Client: last ShotImpact sequence received for this ship. */
    highestImpactSeq?: number;
    /** Client: highest rejected shot sequence processed for this ship. */
    highestRejectedSeq?: number;
    /**
     * Client: received impacts waiting for the local presentation of their
     * shot to reach them. Plain copies, never wire drafts.
     */
    pendingImpacts?: ShotImpact[];
}

export const FireSyncLocalStateComponent =
    new Component<FireSyncLocalState>('FireSyncLocalStateComponent');

export function appendShot<T extends { seq: number }>(
    shots: readonly T[],
    shot: T,
    bound = FIRE_BUFFER_SIZE,
): T[] {
    if (bound <= 0) {
        return [];
    }
    const bySequence = new Map(shots.map(entry => [entry.seq, entry]));
    bySequence.set(shot.seq, shot);
    return [...bySequence.values()]
        .sort((left, right) => left.seq - right.seq)
        .slice(-bound);
}

/**
 * Append in place, so the replication layer sees one added and one removed
 * entry rather than a replaced component. Handing it a fresh array would put
 * the whole buffer on the wire for every shot, which at a realistic rate of
 * fire costs more than everything else in a fight put together.
 */
export function pushShot<T extends { seq: number }>(
    shots: T[],
    shot: T,
    bound = FIRE_BUFFER_SIZE,
): T[] {
    if (bound <= 0) {
        shots.length = 0;
        return shots;
    }
    const existing = shots.findIndex(entry => entry.seq === shot.seq);
    if (existing >= 0) {
        shots[existing] = shot;
    } else {
        shots.push(shot);
    }
    while (shots.length > bound) {
        shots.shift();
    }
    return shots;
}

const EMPTY_SHOTS: never[] = [];

export function newShotsAfter<T extends { seq: number }>(
    shots: readonly T[],
    highestSeq: number,
): T[] {
    let hasNew = false;
    for (let i = 0; i < shots.length; i++) {
        if (shots[i].seq > highestSeq) {
            hasNew = true;
            break;
        }
    }
    if (!hasNew) {
        return EMPTY_SHOTS;
    }
    const bySequence = new Map<number, T>();
    for (const shot of shots) {
        if (shot.seq > highestSeq) {
            bySequence.set(shot.seq, shot);
        }
    }
    return [...bySequence.values()]
        .sort((left, right) => left.seq - right.seq);
}

/** Legacy logs without logSeq retain their original ordering. */
export function fireLogSequence(shot: FireLogShot): number {
    return shot.logSeq ?? shot.seq;
}

export function newFireLogsAfter(shots: readonly FireLogShot[], highest: number): FireLogShot[] {
    let hasNew = false;
    for (let i = 0; i < shots.length; i++) {
        if (fireLogSequence(shots[i]) > highest) {
            hasNew = true;
            break;
        }
    }
    if (!hasNew) {
        return EMPTY_SHOTS;
    }
    return shots.filter(shot => fireLogSequence(shot) > highest)
        .sort((a, b) => fireLogSequence(a) - fireLogSequence(b));
}

export function rememberSpawnedShot(sync: FireSyncLocalState, seq: number,
    predicted = false): void {
    if (predicted && seq > sync.highestPredictedSeq) {
        // Observing another owner's shots can advance nextSeq across a gap.
        // Such gaps were not predicted here and must remain replayable.
        if (sync.highestPredictedSeq === 0 || seq !== sync.highestPredictedSeq + 1) {
            sync.lowestPredictedSeq = seq;
        }
        sync.highestPredictedSeq = seq;
    }
    sync.spawnedSeqs.add(seq);
    // Rejected/expired predictions might never appear in FireLog. Never wait for
    // acknowledgement to bound this set; the prediction watermark covers echoes.
    while (sync.spawnedSeqs.size > FIRE_BUFFER_SIZE) {
        sync.spawnedSeqs.delete(sync.spawnedSeqs.values().next().value!);
    }
}

function highestSequence(
    intent: FireIntent | undefined,
    log: FireLog | undefined,
): number {
    return Math.max(0,
        ...[...(intent?.shots ?? []), ...(log?.shots ?? [])]
            .map(shot => shot.seq)
            .filter(seq => Number.isSafeInteger(seq) && seq > 0));
}

export function getFireSyncLocalState(
    entity: Entity,
    intent?: FireIntent,
    log?: FireLog,
): FireSyncLocalState {
    const existing = entity.components.get(FireSyncLocalStateComponent);
    if (existing) {
        return existing;
    }
    // Sequence numbers must not rewind, but the log of *other* ships is the
    // only way observers ever see their shots: projectiles are not replicated.
    // Marking the buffer as already handled hid the first volley (and any
    // in-flight rounds when a ship entered interest). fireFromLog already
    // skips shots whose lifetime has elapsed, so replaying the live tail is
    // safe. The server intent watermark is advanced by the intent scheduler;
    // this local component must survive removal/readdition of the wire buffer.
    const seen = highestSequence(intent, log);
    const state: FireSyncLocalState = {
        nextSeq: seen + 1,
        highestIntentSeq: 0,
        highestLogSeq: 0,
        spawnedSeqs: new Set(),
        lowestPredictedSeq: Infinity,
        highestPredictedSeq: 0,
        nextLogSeq: Math.max(0, ...(log?.shots.map(fireLogSequence) ?? [])) + 1,
    };
    entity.components.set(FireSyncLocalStateComponent, state);
    return state;
}

export function loggedShotEntityId(source: string, seq: number): string {
    return `shot:${source}:${seq}`;
}

export interface FireLogReplayTiming {
    expired: boolean;
    createdAt: number;
    fastForwardMs: number;
}

/**
 * Map a logged muzzle time onto the local clock. `createdAt` stays the
 * authoritative fire stamp so lifespan ends together; `fastForwardMs` is how
 * far the shot has already flown when this world first sees it.
 */
export function fireLogReplayTiming(
    shotAt: number,
    now: number,
    durationMs: number,
): FireLogReplayTiming {
    if (!Number.isFinite(shotAt) || !Number.isFinite(now)
        || !Number.isFinite(durationMs) || durationMs <= 0) {
        return { expired: true, createdAt: shotAt, fastForwardMs: 0 };
    }
    const age = now - shotAt;
    if (age >= durationMs) {
        return { expired: true, createdAt: shotAt, fastForwardMs: durationMs };
    }
    return {
        expired: false,
        createdAt: shotAt,
        fastForwardMs: Math.max(0, age),
    };
}

export function makeFireLogShot(
    shot: FireIntentShot,
    at: number,
    position: Position,
    rotation: Angle,
    extras: {
        logSeq?: number,
        sourceVelocity?: Vector,
        target?: string,
        inaccuracy?: number,
    } = {},
): FireLogShot {
    const logged: FireLogShot = {
        seq: shot.seq,
        weaponId: shot.weaponId,
        seed: shot.seed,
        exitIndex: shot.exitIndex,
        at,
        position: Position.fromVectorLike(position),
        rotation: Angle.fromAngleLike(rotation),
    };
    if (shot.target !== undefined) {
        logged.target = shot.target;
    }
    if (extras.logSeq !== undefined) {
        logged.logSeq = extras.logSeq;
    }
    if (extras.sourceVelocity) {
        logged.sourceVelocity = new Vector(
            extras.sourceVelocity.x, extras.sourceVelocity.y);
    }
    if (extras.target) {
        logged.target = extras.target;
    }
    if (extras.inaccuracy !== undefined) {
        logged.inaccuracy = extras.inaccuracy;
    }
    return logged;
}

export const FireSyncPlugin: Plugin = {
    name: 'FireSyncPlugin',
    build(world) {
        const deltaMaker = world.resources.get(DeltaResource);
        if (!deltaMaker) {
            throw new Error('Expected delta maker resource to exist');
        }
        world.addComponent(FireIntentComponent);
        world.addComponent(FireLogComponent);
        world.addComponent(FireSyncLocalStateComponent);
        world.addComponent(ShotImpactLogComponent);
        deltaMaker.addComponent(ShotImpactLogComponent, {
            componentType: ShotImpactLog,
            deltaType: ShotImpactLog,
            snapshotValue: log => ({ impacts: [...(log.impacts ?? [])] }),
            isSnapshotDirty: isShotImpactSnapshotDirty,
            getDelta: getShotImpactDelta,
            applyDelta: applyShotImpactDelta,
        });
        deltaMaker.addComponent(FireIntentComponent, {
            componentType: FireIntent,
            deltaType: FireIntentDelta,
            snapshotValue: intent => ({ shots: [...(intent.shots ?? [])] }),
            isSnapshotDirty: isFireIntentSnapshotDirty,
            getDelta: getFireIntentDelta,
            applyDelta: applyFireIntentDelta,
        });
        deltaMaker.addComponent(FireLogComponent, {
            componentType: FireLog,
            deltaType: FireLogDelta,
            snapshotValue: log => ({
                shots: [...(log.shots ?? [])],
                ...(log.rejectedSeqs ? { rejectedSeqs: [...log.rejectedSeqs] } : {}),
            }),
            isSnapshotDirty: isFireLogSnapshotDirty,
            getDelta: getFireLogDelta,
            applyDelta: applyFireLogDelta,
        });
    },
};
