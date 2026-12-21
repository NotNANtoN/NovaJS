import { BOUNDARY } from 'nova_ecs/datatypes/position';
import { fnv1a32 } from '../common/hash';

export const CONTEXT_DIRECTIONS = 16;
export const PROJECTILE_AVOID_HORIZON_S = 0.7;
export const PROJECTILE_AVOID_MARGIN = 45;
export const ALLY_SEPARATION_RADIUS = 90;
export const EXPLOSION_AVOID_BASE_RADIUS = 260;

const WORLD_PERIOD = BOUNDARY * 2;
const TWO_PI = Math.PI * 2;

/**
 * Precomputed unit compass directions for 16-slot context steering.
 * Nova headings run clockwise from straight up (0 rad = (0, -1)), so a heading
 * theta has unit vector (sin(theta), -cos(theta)).
 */
export const CONTEXT_DIR_ANGLES = new Float32Array(CONTEXT_DIRECTIONS);
export const CONTEXT_DIR_X = new Float32Array(CONTEXT_DIRECTIONS);
export const CONTEXT_DIR_Y = new Float32Array(CONTEXT_DIRECTIONS);

for (let i = 0; i < CONTEXT_DIRECTIONS; i++) {
    const angle = (i * TWO_PI) / CONTEXT_DIRECTIONS;
    CONTEXT_DIR_ANGLES[i] = angle;
    CONTEXT_DIR_X[i] = Math.sin(angle);
    CONTEXT_DIR_Y[i] = -Math.cos(angle);
}

/** Preallocated hot-loop scratch buffers (zero per-tick heap allocations). */
export const SCRATCH_INTEREST_RING = new Float32Array(CONTEXT_DIRECTIONS);
export const SCRATCH_DANGER_RING = new Float32Array(CONTEXT_DIRECTIONS);
const SCRATCH_NET_RING = new Float32Array(CONTEXT_DIRECTIONS);

export interface ContextSteeringResult {
    headingRad: number;
    throttle: number;
    score: number;
    maxDanger: number;
    hasDirection: boolean;
}

export const SCRATCH_STEERING_RESULT: ContextSteeringResult = {
    headingRad: 0,
    throttle: 0,
    score: 0,
    maxDanger: 0,
    hasDirection: false,
};

/**
 * Shortest signed displacement from `from` to `to` across the toroidal
 * `[-BOUNDARY, BOUNDARY)` world wrap.
 */
export function wrappedDelta(from: number, to: number): number {
    let d = to - from;
    if (d >= BOUNDARY) d -= WORLD_PERIOD;
    else if (d < -BOUNDARY) d += WORLD_PERIOD;
    return d;
}

/** Signed shortest angle turn from `fromRad` to `toRad` in `[-PI, PI]`. */
export function normalizeAngleDiff(fromRad: number, toRad: number): number {
    let d = (toRad - fromRad) % TWO_PI;
    if (d > Math.PI) d -= TWO_PI;
    else if (d < -Math.PI) d += TWO_PI;
    return d;
}

/** Nova heading (clockwise from north `(0, -1)`) for vector `(dx, dy)`. */
export function headingFromVector(dx: number, dy: number): number {
    return Math.atan2(dx, -dy);
}

export function clearContextRings(
    interest: Float32Array = SCRATCH_INTEREST_RING,
    danger: Float32Array = SCRATCH_DANGER_RING,
): void {
    interest.fill(0);
    danger.fill(0);
}

/**
 * Write cosine-weighted interest onto the 16-direction ring along unit vector
 * `(ux, uy)`. Higher `sharpness` narrows the directional lobe.
 */
export function addDirectionalInterest(
    interest: Float32Array,
    ux: number,
    uy: number,
    weight: number,
    sharpness = 1.5,
): void {
    if (weight <= 0) return;
    for (let i = 0; i < CONTEXT_DIRECTIONS; i++) {
        const dot = CONTEXT_DIR_X[i] * ux + CONTEXT_DIR_Y[i] * uy;
        if (dot <= 0) continue;
        const shaped = sharpness === 1
            ? dot
            : sharpness === 2
                ? dot * dot
                : Math.pow(dot, sharpness);
        const val = shaped * weight;
        if (val > interest[i]) {
            interest[i] = val;
        }
    }
}

export function addHeadingInterest(
    interest: Float32Array,
    headingRad: number,
    weight: number,
    sharpness = 1.5,
): void {
    addDirectionalInterest(
        interest,
        Math.sin(headingRad),
        -Math.cos(headingRad),
        weight,
        sharpness,
    );
}

/**
 * Write directional danger onto the 16-direction ring along unit vector `(ux, uy)`
 * pointing FROM self TOWARD the hazard.
 */
export function addHazardDanger(
    danger: Float32Array,
    ux: number,
    uy: number,
    severity: number,
    spreadDotMin = 0.2,
): void {
    if (severity <= 0) return;
    const span = 1 - spreadDotMin;
    for (let i = 0; i < CONTEXT_DIRECTIONS; i++) {
        const dot = CONTEXT_DIR_X[i] * ux + CONTEXT_DIR_Y[i] * uy;
        if (dot <= spreadDotMin) continue;
        const factor = (dot - spreadDotMin) / span;
        const val = factor * severity;
        if (val > danger[i]) {
            danger[i] = val;
        }
    }
}

/**
 * Evaluate a single incoming hostile projectile using time-to-closest-approach
 * (`tca < 0.7s`) and miss distance (`< shipRadius + 45u`). Writes danger onto
 * the 16-direction ring and nudges interest orthogonally away from the miss
 * vector so AI ships visibly juke incoming fire.
 */
export function addProjectileHazard(
    interest: Float32Array,
    danger: Float32Array,
    selfX: number,
    selfY: number,
    selfVx: number,
    selfVy: number,
    shipRadius: number,
    projX: number,
    projY: number,
    projVx: number,
    projVy: number,
): boolean {
    const rx = wrappedDelta(selfX, projX);
    const ry = wrappedDelta(selfY, projY);
    const distSq = rx * rx + ry * ry;
    const maxCheckDist = 750;
    if (distSq > maxCheckDist * maxCheckDist) {
        return false;
    }

    const rvx = projVx - selfVx;
    const rvy = projVy - selfVy;
    const relSpeedSq = rvx * rvx + rvy * rvy;
    const avoidRadius = Math.max(20, shipRadius) + PROJECTILE_AVOID_MARGIN;

    let tca = 0;
    if (relSpeedSq > 1e-4) {
        tca = -(rx * rvx + ry * rvy) / relSpeedSq;
        if (tca <= 0 || tca >= PROJECTILE_AVOID_HORIZON_S) {
            return false;
        }
    } else if (distSq >= avoidRadius * avoidRadius) {
        return false;
    }

    const mx = rx + rvx * tca;
    const my = ry + rvy * tca;
    const missDistSq = mx * mx + my * my;
    if (missDistSq >= avoidRadius * avoidRadius) {
        return false;
    }

    const missDist = Math.sqrt(missDistSq);
    const timeUrgency = 1 - tca / PROJECTILE_AVOID_HORIZON_S;
    const proximityUrgency = 1 - missDist / avoidRadius;
    const severity = Math.min(1.8, 0.65 + timeUrgency * 0.6 + proximityUrgency * 0.65);

    // Block flying straight toward the incoming projectile or down its path.
    if (distSq > 1e-4) {
        const invDist = 1 / Math.sqrt(distSq);
        addHazardDanger(danger, rx * invDist, ry * invDist, severity, 0.25);
    }
    if (relSpeedSq > 1e-4) {
        const invRel = 1 / Math.sqrt(relSpeedSq);
        const velUx = rvx * invRel;
        const velUy = rvy * invRel;
        // Both flying head-on into the shot (-velU) and running straight along its line (+velU) are dangerous.
        addHazardDanger(danger, -velUx, -velUy, severity * 0.95, 0.35);
        addHazardDanger(danger, velUx, velUy, severity * 0.75, 0.5);

        // Perpendicular juke direction: away from miss vector, or left/right normal if dead-center.
        let jukeX = -mx;
        let jukeY = -my;
        let jukeLen = Math.hypot(jukeX, jukeY);
        if (jukeLen < 1) {
            jukeX = -velUy;
            jukeY = velUx;
            jukeLen = 1;
        }
        addDirectionalInterest(
            interest,
            jukeX / jukeLen,
            jukeY / jukeLen,
            0.55 + timeUrgency * 0.45,
            1.5,
        );
    }
    return true;
}

/**
 * Write danger weights away from a dying ship (especially exploding capital
 * ships with `DestructionStartedComponent`).
 */
export function addExplosionHazard(
    interest: Float32Array,
    danger: Float32Array,
    selfX: number,
    selfY: number,
    dyingX: number,
    dyingY: number,
    avoidRadius = EXPLOSION_AVOID_BASE_RADIUS,
): boolean {
    const dx = wrappedDelta(selfX, dyingX);
    const dy = wrappedDelta(selfY, dyingY);
    const distSq = dx * dx + dy * dy;
    if (distSq <= 1e-4 || distSq >= avoidRadius * avoidRadius) {
        return false;
    }
    const dist = Math.sqrt(distSq);
    const ux = dx / dist;
    const uy = dy / dist;
    const ratio = 1 - dist / avoidRadius;
    const severity = 0.7 + ratio * 1.1;
    addHazardDanger(danger, ux, uy, severity, 0.1);
    addDirectionalInterest(interest, -ux, -uy, 0.5 + ratio * 0.75, 1.5);
    return true;
}

/**
 * Write separation danger weights away from a nearby friendly ship (`< 90u`)
 * so allied fleets maintain clean spacing instead of stacking on one point.
 */
export function addAllySeparationHazard(
    interest: Float32Array,
    danger: Float32Array,
    selfX: number,
    selfY: number,
    allyX: number,
    allyY: number,
    separationRadius = ALLY_SEPARATION_RADIUS,
): boolean {
    const dx = wrappedDelta(selfX, allyX);
    const dy = wrappedDelta(selfY, allyY);
    const distSq = dx * dx + dy * dy;
    if (distSq <= 1e-4 || distSq >= separationRadius * separationRadius) {
        return false;
    }
    const dist = Math.sqrt(distSq);
    const ux = dx / dist;
    const uy = dy / dist;
    const ratio = 1 - dist / separationRadius;
    addHazardDanger(danger, ux, uy, 0.45 + ratio * 0.9, 0.25);
    addDirectionalInterest(interest, -ux, -uy, 0.2 + ratio * 0.45, 1.2);
    return true;
}

/**
 * Write threat-repulsion danger & evasion interest away from a stronger/hostile
 * ship so non-attack modes (flee, haul, gather, harvest, jump escape) curve
 * smoothly around threats instead of flying straight through them.
 */
export function addHostileThreatHazard(
    interest: Float32Array,
    danger: Float32Array,
    selfX: number,
    selfY: number,
    threatX: number,
    threatY: number,
    avoidRadius = 650,
    severityScale = 1.0,
): boolean {
    const dx = wrappedDelta(selfX, threatX);
    const dy = wrappedDelta(selfY, threatY);
    const distSq = dx * dx + dy * dy;
    if (distSq <= 1e-4 || distSq >= avoidRadius * avoidRadius) {
        return false;
    }
    const dist = Math.sqrt(distSq);
    const ux = dx / dist;
    const uy = dy / dist;
    const ratio = 1 - dist / avoidRadius;
    const severity = (0.55 + ratio * 1.25) * severityScale;
    addHazardDanger(danger, ux, uy, severity, 0.05);
    addDirectionalInterest(interest, -ux, -uy, (0.35 + ratio * 0.75) * severityScale, 1.3);
    return true;
}

export interface ContextSteeringScratch {
    readonly interest: Float32Array;
    readonly danger: Float32Array;
    readonly result: ContextSteeringResult;
}

export function createContextSteeringScratch(): ContextSteeringScratch {
    return {
        interest: new Float32Array(CONTEXT_DIRECTIONS),
        danger: new Float32Array(CONTEXT_DIRECTIONS),
        result: {
            headingRad: 0,
            throttle: 0,
            score: 0,
            maxDanger: 0,
            hasDirection: false,
        },
    };
}

export const NAV_CONTEXT_STEERING_SCRATCH: ContextSteeringScratch = createContextSteeringScratch();

/**
 * Resolve the 16-direction interest & danger rings into a smooth continuous
 * steering heading with zero heap allocations.
 */
export function resolveContextSteering(
    interest: Float32Array,
    danger: Float32Array,
    currentHeadingRad: number,
    out: ContextSteeringResult = SCRATCH_STEERING_RESULT,
    dangerMaskThreshold = 0.85,
): ContextSteeringResult {
    const curX = Math.sin(currentHeadingRad);
    const curY = -Math.cos(currentHeadingRad);

    let minDanger = Infinity;
    let maxDanger = 0;
    for (let i = 0; i < CONTEXT_DIRECTIONS; i++) {
        const d = danger[i];
        if (d < minDanger) minDanger = d;
        if (d > maxDanger) maxDanger = d;
    }

    let bestIdx = 0;
    let bestNet = -Infinity;
    for (let i = 0; i < CONTEXT_DIRECTIONS; i++) {
        const d = danger[i];
        const masked = d >= dangerMaskThreshold && d > minDanger + 0.15;
        let net = masked ? 0 : Math.max(0, interest[i] - d * 0.8);
        if (net > 0) {
            const continuity = CONTEXT_DIR_X[i] * curX + CONTEXT_DIR_Y[i] * curY;
            if (continuity > 0) {
                net += continuity * 0.04;
            }
        }
        SCRATCH_NET_RING[i] = net;
        if (net > bestNet) {
            bestNet = net;
            bestIdx = i;
        }
    }

    // If every slot was masked out by intense danger, pick the least-dangerous slot.
    if (bestNet <= 0) {
        bestNet = -Infinity;
        for (let i = 0; i < CONTEXT_DIRECTIONS; i++) {
            const fallback = interest[i] * 0.25 - danger[i];
            SCRATCH_NET_RING[i] = fallback;
            if (fallback > bestNet) {
                bestNet = fallback;
                bestIdx = i;
            }
        }
        const headingRad = CONTEXT_DIR_ANGLES[bestIdx];
        const angleDiff = Math.abs(normalizeAngleDiff(currentHeadingRad, headingRad));
        out.headingRad = headingRad;
        out.throttle = angleDiff <= Math.PI * 0.45 ? 1 : 0;
        out.score = bestNet;
        out.maxDanger = maxDanger;
        out.hasDirection = true;
        return out;
    }

    // Smooth circular blend of peak slot and its immediate neighbors to eliminate 22.5-deg snapping.
    const prevIdx = (bestIdx + CONTEXT_DIRECTIONS - 1) & (CONTEXT_DIRECTIONS - 1);
    const nextIdx = (bestIdx + 1) & (CONTEXT_DIRECTIONS - 1);
    const wBest = SCRATCH_NET_RING[bestIdx];
    const wPrev = Math.max(0, SCRATCH_NET_RING[prevIdx]) * 0.6;
    const wNext = Math.max(0, SCRATCH_NET_RING[nextIdx]) * 0.6;

    const sumX = CONTEXT_DIR_X[bestIdx] * wBest
        + CONTEXT_DIR_X[prevIdx] * wPrev
        + CONTEXT_DIR_X[nextIdx] * wNext;
    const sumY = CONTEXT_DIR_Y[bestIdx] * wBest
        + CONTEXT_DIR_Y[prevIdx] * wPrev
        + CONTEXT_DIR_Y[nextIdx] * wNext;

    const headingRad = (sumX * sumX + sumY * sumY) > 1e-6
        ? headingFromVector(sumX, sumY)
        : CONTEXT_DIR_ANGLES[bestIdx];
    const angleDiff = Math.abs(normalizeAngleDiff(currentHeadingRad, headingRad));

    out.headingRad = headingRad;
    out.throttle = angleDiff <= Math.PI * 0.42 ? 1 : 0;
    out.score = bestNet;
    out.maxDanger = maxDanger;
    out.hasDirection = true;
    return out;
}

export type CombatTacticKind = 'dogfight' | 'skirmish' | 'broadside' | 'defensive';

export interface AiManeuverState {
    /** Timestamp (ms) until which a dogfighter stays committed to its breakaway arc. */
    breakawayUntil: number;
    /** Whether the fighter is currently executing a committed breakaway arc. */
    inBreakaway: boolean;
    /** Bank side (+1 CW, -1 CCW) for dogfight strafe & breakaway passes. */
    breakawaySign: 1 | -1;
    /** Number of completed dogfight passes (varies timing and alternates bank side). */
    passCount: number;
    /** Committed orbit direction (+1 CW, -1 CCW) for broadside/skirmish with hysteresis. */
    orbitSign: 1 | -1;
    /** Whether `orbitSign` has been initialized from live heading. */
    orbitInitialized: boolean;
    /** Earliest time (ms) `orbitSign` may reconsider flipping. */
    orbitLockedUntil: number;
    /** Fallback monotonic clock (ms) for synthetic tests without TimeResource. */
    virtualNowMs: number;
}

const maneuverStateByEntity = new WeakMap<object, AiManeuverState>();

export function getAiManeuverState(
    entityKey: object,
    uuidSeed: string,
): AiManeuverState {
    let state = maneuverStateByEntity.get(entityKey);
    if (!state) {
        const hash = fnv1a32(uuidSeed);
        const initialSign: 1 | -1 = (hash & 1) === 0 ? 1 : -1;
        state = {
            breakawayUntil: -Infinity,
            inBreakaway: false,
            breakawaySign: initialSign,
            passCount: 0,
            orbitSign: initialSign,
            orbitInitialized: false,
            orbitLockedUntil: -Infinity,
            virtualNowMs: 0,
        };
        maneuverStateByEntity.set(entityKey, state);
    }
    return state;
}

const ORBIT_HYSTERESIS_LOCK_MS = 2_500;
const ORBIT_FLIP_MARGIN_RAD = 0.85;

/**
 * Maintains a stable CW/CCW orbit sign with direction hysteresis so capital
 * ships and skirmishers never flicker back and forth on radial jitter.
 */
export function selectOrbitSignWithHysteresis(
    state: AiManeuverState,
    currentHeadingRad: number,
    toTargetAngleRad: number,
    nowMs: number,
): 1 | -1 {
    const cwErr = Math.abs(normalizeAngleDiff(currentHeadingRad, toTargetAngleRad + Math.PI * 0.5));
    const ccwErr = Math.abs(normalizeAngleDiff(currentHeadingRad, toTargetAngleRad - Math.PI * 0.5));

    if (!state.orbitInitialized) {
        state.orbitSign = cwErr <= ccwErr ? 1 : -1;
        state.orbitInitialized = true;
        state.orbitLockedUntil = nowMs + ORBIT_HYSTERESIS_LOCK_MS;
        return state.orbitSign;
    }

    if (nowMs < state.orbitLockedUntil) {
        return state.orbitSign;
    }

    const currentErr = state.orbitSign === 1 ? cwErr : ccwErr;
    const oppositeErr = state.orbitSign === 1 ? ccwErr : cwErr;
    if (oppositeErr + ORBIT_FLIP_MARGIN_RAD < currentErr) {
        state.orbitSign = state.orbitSign === 1 ? -1 : 1;
        state.orbitLockedUntil = nowMs + ORBIT_HYSTERESIS_LOCK_MS;
    }
    return state.orbitSign;
}

export interface CombatTacticSteeringInput {
    tactic: CombatTacticKind;
    selfUuid: string;
    state: AiManeuverState;
    nowMs: number;
    toTargetX: number;
    toTargetY: number;
    distance: number;
    toTargetAngleRad: number;
    leadAngleRad: number;
    currentHeadingRad: number;
    closingSpeed: number;
    maxVelocity: number;
    effectiveRange: number;
    baseStandoff: number;
    shipMass: number;
    /** Whether the ship relies on a fixed forward/beam primary weapon requiring nose alignment. */
    hasFixedForwardPrimary?: boolean;
    interest?: Float32Array;
    danger?: Float32Array;
    out?: ContextSteeringResult;
}

/**
 * Writes combat tactic interest onto the 16-direction context ring (which may
 * already hold local projectile, explosion, and ally-separation hazards) and
 * resolves the final zero-allocation steering command.
 *
 * Distinct tactics:
 * - `dogfight`: Sweeping flank approach (`±25°–42°`), guns-on-target attack run,
 *   and a committed timed breakaway arc (`1.8–2.5s`) when closing inside `140–180u`.
 * - `skirmish`: True Newtonian standoff kiting — burns away whenever an enemy
 *   rushes inside `0.55 * effectiveRange`, coasts on momentum with nose aimed on
 *   `leadAngleRad` when in the `[rushDist, effectiveRange]` firing envelope with
 *   fixed forward/beam primary weapons (or orbits tangentially if purely turreted),
 *   and closes inward when outside `effectiveRange`.
 * - `broadside`: Committed CW/CCW spiral orbit with direction hysteresis keeping
 *   heavy turrets/broadsides bearing under steady power.
 * - `defensive`: Evasive standoff/kiting posture avoiding close brawls.
 */
export function evaluateCombatTacticSteering(
    input: CombatTacticSteeringInput,
): ContextSteeringResult {
    const interest = input.interest ?? SCRATCH_INTEREST_RING;
    const danger = input.danger ?? SCRATCH_DANGER_RING;
    const out = input.out ?? SCRATCH_STEERING_RESULT;
    const {
        tactic,
        selfUuid,
        state,
        nowMs,
        distance,
        toTargetAngleRad,
        leadAngleRad,
        currentHeadingRad,
        closingSpeed,
        maxVelocity,
        effectiveRange,
        baseStandoff,
        shipMass,
        hasFixedForwardPrimary,
    } = input;

    let hasDirectAimOverride = false;
    let directAimRad = leadAngleRad;
    let directThrottle = 1;
    let forceUnderPower = false;

    if (tactic === 'broadside') {
        const orbitRadius = Math.max(280, Math.min(480, baseStandoff));
        const sign = selectOrbitSignWithHysteresis(
            state,
            currentHeadingRad,
            toTargetAngleRad,
            nowMs,
        );
        if (distance > orbitRadius * 1.35) {
            addHeadingInterest(interest, leadAngleRad, 1.0, 1.5);
        } else {
            const spiralOffset = distance > orbitRadius * 1.05
                ? Math.PI * 0.36
                : distance < orbitRadius * 0.6
                    ? Math.PI * 0.66
                    : Math.PI * 0.48;
            addHeadingInterest(interest, toTargetAngleRad + sign * spiralOffset, 1.0, 1.5);
            forceUnderPower = true;
        }
    } else if (tactic === 'skirmish') {
        const idealDist = Math.max(180, effectiveRange * 0.8);
        const rushDist = Math.max(120, effectiveRange * 0.55);
        const sign = selectOrbitSignWithHysteresis(
            state,
            currentHeadingRad,
            toTargetAngleRad,
            nowMs,
        );

        if (distance < rushDist) {
            // Enemy rushed inside 0.55 * effectiveRange: kite/backpedal smoothly away!
            const awayAngle = toTargetAngleRad + Math.PI;
            const kiteHeading = awayAngle + sign * 0.28;
            addHeadingInterest(interest, kiteHeading, 1.15, 1.5);
        } else if (distance <= effectiveRange) {
            // In firing envelope [rushDist, effectiveRange]:
            // True Newtonian drift-and-shoot kiting when carrying fixed forward/beam
            // primaries (or not rushing inward), so forward weapons actually bear and fire!
            const driftAndShoot = hasFixedForwardPrimary === true
                || (hasFixedForwardPrimary !== false && closingSpeed <= maxVelocity * 0.25);
            if (driftAndShoot) {
                addHeadingInterest(interest, leadAngleRad, 1.1, 2);
                hasDirectAimOverride = true;
                directAimRad = leadAngleRad;
                directThrottle = 0;
            } else {
                // Tangential standoff orbit around 0.8 * effectiveRange (turreted skirmisher or fast closure)
                const rangeError = (distance - idealDist) / Math.max(100, idealDist);
                // Positive rangeError (too far) -> spiral slightly inward (< pi/2)
                // Negative rangeError (too close) -> spiral slightly outward (> pi/2)
                const spiralOffset = Math.max(
                    Math.PI * 0.28,
                    Math.min(Math.PI * 0.72, Math.PI * 0.5 - rangeError * 0.65),
                );
                addHeadingInterest(interest, toTargetAngleRad + sign * spiralOffset, 1.0, 1.5);
            }
        } else {
            // Close toward standoff envelope with a mild flank offset
            addHeadingInterest(interest, leadAngleRad + sign * 0.22, 1.0, 1.5);
        }
    } else if (tactic === 'defensive') {
        const safeStandOff = Math.max(260, effectiveRange * 0.88);
        const evadeDist = Math.max(200, effectiveRange * 0.68);
        const sign = selectOrbitSignWithHysteresis(
            state,
            currentHeadingRad,
            toTargetAngleRad,
            nowMs,
        );
        if (distance < evadeDist) {
            // Evasive break-off away from close brawls
            const awayHeading = toTargetAngleRad + Math.PI + sign * 0.35;
            addHeadingInterest(interest, awayHeading, 1.2, 1.5);
        } else if (distance <= safeStandOff * 1.2) {
            // Wide defensive kiting orbit
            addHeadingInterest(interest, toTargetAngleRad + sign * (Math.PI * 0.58), 1.0, 1.5);
        } else {
            // Cautious oblique approach
            addHeadingInterest(interest, toTargetAngleRad + sign * 0.42, 0.95, 1.5);
        }
    } else {
        // `dogfight`: Sweeping flank runs -> guns-on-target attack pass -> committed timed breakaway arc!
        const breakawayDist = Math.min(180, Math.max(140, 138 + Math.max(0, shipMass - 10) * 0.16));
        const resetBreakawayDist = Math.max(effectiveRange * 0.82, breakawayDist * 2.6, 360);

        if (nowMs < state.breakawayUntil) {
            if (distance >= resetBreakawayDist) {
                // Reached clean re-attack distance early: end breakaway and alternate flank side
                state.breakawayUntil = -Infinity;
                state.inBreakaway = false;
                state.breakawaySign = state.breakawaySign === 1 ? -1 : 1;
                state.passCount++;
            } else {
                // Committed timed breakaway arc (~135 deg away from target)
                const breakawayHeading = toTargetAngleRad + state.breakawaySign * (Math.PI * 0.76);
                addHeadingInterest(interest, breakawayHeading, 1.2, 1.5);
            }
        } else if (state.inBreakaway) {
            // Timed breakaway naturally expired: alternate flank side and advance pass counter
            state.inBreakaway = false;
            state.breakawaySign = state.breakawaySign === 1 ? -1 : 1;
            state.passCount++;
        }

        if (nowMs >= state.breakawayUntil) {
            if (distance < breakawayDist && closingSpeed > -maxVelocity * 0.15) {
                // Commit to a 1.8s–2.5s sweeping breakaway arc so fighters never flicker at 46px
                const durationMs = 1_800 + ((fnv1a32(selfUuid) + state.passCount * 173) % 700);
                state.breakawayUntil = nowMs + durationMs;
                state.inBreakaway = true;
                const breakawayHeading = toTargetAngleRad + state.breakawaySign * (Math.PI * 0.76);
                addHeadingInterest(interest, breakawayHeading, 1.2, 1.5);
            } else {
                const attackWindow = Math.max(300, Math.min(480, effectiveRange * 0.65));
                if (distance <= attackWindow) {
                    // Guns-on-target strafe pass: align nose accurately on lead angle
                    // unless local danger forces an immediate juke!
                    addHeadingInterest(interest, leadAngleRad, 1.15, 2);
                    hasDirectAimOverride = true;
                    directAimRad = leadAngleRad;
                    const aimError = Math.abs(normalizeAngleDiff(currentHeadingRad, leadAngleRad));
                    directThrottle = aimError <= Math.PI * 0.35 ? 1 : 0;
                } else {
                    // Sweeping flank approach (±25°–42° offset tapering smoothly into the attack window)
                    const farFactor = Math.min(1, (distance - attackWindow) / 360);
                    const flankOffset = 0.44 + farFactor * 0.30; // ~25° to ~42°
                    const flankHeading = leadAngleRad + state.breakawaySign * flankOffset;
                    addHeadingInterest(interest, flankHeading, 1.05, 1.5);
                }
            }
        }
    }

    resolveContextSteering(interest, danger, currentHeadingRad, out);

    // When executing a clean attack pass or Newtonian drift-and-shoot skirmish with no
    // immediate hazard, preserve exact sub-degree lead aim for fixed forward guns/beams.
    if (hasDirectAimOverride && out.maxDanger < 0.25) {
        out.headingRad = directAimRad;
        out.throttle = directThrottle;
    } else if (forceUnderPower && out.maxDanger < 0.5) {
        out.throttle = 1;
    }

    return out;
}
