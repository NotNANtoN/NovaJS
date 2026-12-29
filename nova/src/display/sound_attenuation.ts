import { BOUNDARY } from 'nova_ecs/datatypes/position';
import { VectorLike } from 'nova_ecs/datatypes/vector';

/**
 * Retail Nova places its sounds in the world: a hull coming apart on the far
 * side of the system is faint, while your own is not. Without this a distant
 * ship breaking up is indistinguishable from your own death.
 *
 * Anything this close counts as "right here", which covers the player's own
 * ship and the space actually on screen.
 */
export const SOUND_FULL_VOLUME_RADIUS = 380;

/**
 * Past this a world sound is silent. It is inside the multiplayer interest
 * radius of 6000, so ships are already inaudible before they stop being
 * replicated.
 */
export const SOUND_SILENCE_RADIUS = 3_600;

/**
 * Non-linear rolloff exponent: keeps close combat punchy while rapidly
 * softening distant off-screen gunfire and explosions into quiet ambience.
 */
export const SOUND_FALLOFF_EXPONENT = 2.2;

/**
 * Below this attenuation (~-34 dB), skip voice allocation and network fetches
 * for distant sounds so big battles do not waste voices on inaudible tails.
 */
export const SOUND_MIN_AUDIBLE_ATTENUATION = 0.02;

/**
 * Maximum stereo pan magnitude for off-screen world combat sounds so directional
 * cues feel clear without harsh hard-left/right headphone fatigue.
 */
export const SOUND_MAX_STEREO_PAN = 0.75;

/** Distance beyond which air-absorption low-pass filtering begins rolling off highs. */
export const SOUND_LOWPASS_START_RADIUS = 420;
export const SOUND_LOWPASS_MAX_HZ = 18_000;
export const SOUND_LOWPASS_MIN_HZ = 2_800;

/** Effective wave speed (u/s) for subtle space-opera Doppler pitch shifts. */
export const SOUND_DOPPLER_SPEED = 2_400;
export const SOUND_DOPPLER_MIN_RATE = 0.90;
export const SOUND_DOPPLER_MAX_RATE = 1.12;

/** Close-range radius inside which heavy detonations gain subtle sub-bass hull weight. */
export const SOUND_PROXIMITY_WEIGHT_RADIUS = 280;
export const SOUND_PROXIMITY_MAX_BOOST_DB = 5.5;
export const SOUND_PROXIMITY_SHELF_HZ = 160;

function wrappedAxisDistance(a: number, b: number): number {
    const direct = Math.abs(a - b);
    return Math.min(direct, BOUNDARY * 2 - direct);
}

/** Distance across the wrapping system plane. */
export function soundDistance(a: VectorLike, b: VectorLike): number {
    return Math.hypot(
        wrappedAxisDistance(a.x, b.x),
        wrappedAxisDistance(a.y, b.y),
    );
}

/**
 * The share of the master volume a sound at this distance should play at.
 * Uses a smooth convex rolloff curve so nearby action feels crisp and loud
 * while far-away combat stays gently audible without overpowering local audio.
 */
export function distanceAttenuation(distance: number): number {
    if (Number.isNaN(distance) || distance <= SOUND_FULL_VOLUME_RADIUS) {
        return 1;
    }
    if (distance >= SOUND_SILENCE_RADIUS) {
        return 0;
    }
    const t = (distance - SOUND_FULL_VOLUME_RADIUS)
        / (SOUND_SILENCE_RADIUS - SOUND_FULL_VOLUME_RADIUS);
    return Math.max(0, Math.min(1, Math.pow(1 - t, SOUND_FALLOFF_EXPONENT)));
}

/**
 * Gentle distance low-pass cutoff frequency (Hz) for air-absorption warmth.
 * Close sounds stay full-bandwidth (18 kHz); far-away fights soften down to ~2.8 kHz.
 */
export function worldSoundLowpassHz(distance: number): number {
    if (Number.isNaN(distance) || distance <= SOUND_LOWPASS_START_RADIUS) {
        return SOUND_LOWPASS_MAX_HZ;
    }
    if (distance >= SOUND_SILENCE_RADIUS) {
        return SOUND_LOWPASS_MIN_HZ;
    }
    const t = (distance - SOUND_LOWPASS_START_RADIUS)
        / (SOUND_SILENCE_RADIUS - SOUND_LOWPASS_START_RADIUS);
    // Exponential frequency interpolation feels perceptually linear in octaves.
    return SOUND_LOWPASS_MAX_HZ * Math.pow(SOUND_LOWPASS_MIN_HZ / SOUND_LOWPASS_MAX_HZ, t);
}

/**
 * Volume for a sound emitted at `source`, heard by a listener at `listener`.
 * A sound with no place in the world, such as a UI beep or the player's own
 * cockpit alerts, is not attenuated.
 */
export function worldSoundVolume(
    masterVolume: number,
    source: VectorLike | undefined,
    listener: VectorLike | undefined,
): number {
    if (!source || !listener) {
        return masterVolume;
    }
    return masterVolume * distanceAttenuation(soundDistance(source, listener));
}

/**
 * Calculates stereo panning [-1, 1] for a world sound heard by the listener.
 * -1 = hard left, 0 = center, +1 = hard right.
 * Wraps across toroidal system boundaries.
 */
export function worldSoundPan(
    source: VectorLike | undefined,
    listener: VectorLike | undefined,
    panWidth = 1400,
    maxPan = 1,
): number {
    if (!source || !listener) {
        return 0;
    }
    let dx = source.x - listener.x;
    if (dx > BOUNDARY) dx -= BOUNDARY * 2;
    if (dx < -BOUNDARY) dx += BOUNDARY * 2;

    const pan = dx / panWidth;
    const limit = Math.max(0, Math.min(1, maxPan));
    return Math.max(-limit, Math.min(limit, pan));
}

/**
 * Computes a subtle, clamped playback-rate multiplier for velocity-based
 * Doppler shift between a moving sound emitter and the listener across the
 * wrapping system plane. Approaching emitters shift gently higher; receding
 * emitters shift gently lower.
 */
export function worldSoundDopplerRate(
    sourcePos: VectorLike | undefined,
    sourceVel: VectorLike | undefined,
    listenerPos: VectorLike | undefined,
    listenerVel: VectorLike | undefined,
): number {
    if (!sourcePos || !sourceVel || !listenerPos || !listenerVel) {
        return 1;
    }
    if (
        !Number.isFinite(sourcePos.x) || !Number.isFinite(sourcePos.y)
        || !Number.isFinite(sourceVel.x) || !Number.isFinite(sourceVel.y)
        || !Number.isFinite(listenerPos.x) || !Number.isFinite(listenerPos.y)
        || !Number.isFinite(listenerVel.x) || !Number.isFinite(listenerVel.y)
    ) {
        return 1;
    }
    let dx = listenerPos.x - sourcePos.x;
    if (dx > BOUNDARY) dx -= BOUNDARY * 2;
    else if (dx < -BOUNDARY) dx += BOUNDARY * 2;
    let dy = listenerPos.y - sourcePos.y;
    if (dy > BOUNDARY) dy -= BOUNDARY * 2;
    else if (dy < -BOUNDARY) dy += BOUNDARY * 2;

    const dist = Math.hypot(dx, dy);
    if (dist < 1e-3) {
        return 1;
    }
    const relVx = sourceVel.x - listenerVel.x;
    const relVy = sourceVel.y - listenerVel.y;
    // Positive closingSpeed means source is moving toward listener -> higher pitch.
    const closingSpeed = (relVx * dx + relVy * dy) / dist;
    if (Math.abs(closingSpeed) < 1e-3) {
        return 1;
    }
    const denom = Math.max(SOUND_DOPPLER_SPEED * 0.5, SOUND_DOPPLER_SPEED - closingSpeed);
    const rawRate = SOUND_DOPPLER_SPEED / denom;
    return Math.max(SOUND_DOPPLER_MIN_RATE, Math.min(SOUND_DOPPLER_MAX_RATE, rawRate));
}

/**
 * Subtle low-shelf boost (dB) for close-range heavy impacts and detonations
 * so nearby explosions carry visceral hull-conducted bass weight.
 */
export function proximityLowShelfGainDb(distance: number): number {
    if (!Number.isFinite(distance) || distance < 0 || distance >= SOUND_PROXIMITY_WEIGHT_RADIUS) {
        return 0;
    }
    const t = 1 - distance / SOUND_PROXIMITY_WEIGHT_RADIUS;
    return Math.pow(t, 1.5) * SOUND_PROXIMITY_MAX_BOOST_DB;
}
