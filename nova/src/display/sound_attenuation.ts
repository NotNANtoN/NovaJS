import { BOUNDARY } from 'nova_ecs/datatypes/position';
import { VectorLike } from 'nova_ecs/datatypes/vector';

/**
 * Retail Nova places its sounds in the world: a hull coming apart on the far
 * side of the system is faint, while your own is not. Without this a distant
 * ship breaking up is indistinguishable from your own death.
 *
 * Anything this close counts as "right here", covering the player's own ship
 * and point-blank dogfighting right beside the hull.
 */
export const SOUND_FULL_VOLUME_RADIUS = 200;

/**
 * Past this a world sound is silent. Still reaches well beyond the screen edge
 * for directional combat ambience while fading out cleanly far away.
 */
export const SOUND_SILENCE_RADIUS = 2_400;

/**
 * Non-linear rolloff exponent: keeps close combat punchy while steeply
 * rolling off off-screen gunfire into directional ambience.
 */
export const SOUND_FALLOFF_EXPONENT = 2.8;

/**
 * Below this attenuation (~-34 dB), skip voice allocation and network fetches
 * for distant sounds so big battles do not waste voices on inaudible tails.
 */
export const SOUND_MIN_AUDIBLE_ATTENUATION = 0.02;

/**
 * Horizontal world distance (units) that reaches full stereo pan width,
 * making ships near or just off the left/right viewport edge unmistakably directional.
 */
export const SOUND_STEREO_PAN_WIDTH = 720;

/**
 * Maximum stereo pan magnitude for off-screen world combat sounds so directional
 * cues are crisp and unmistakable without harsh 100% headphone isolation.
 */
export const SOUND_MAX_STEREO_PAN = 0.88;

/**
 * Headroom multiplier for other ships' weapons outside point-blank range so
 * nearby and off-screen NPC / remote-player gunfire never drowns out your own guns.
 */
export const OTHER_SHIP_WEAPON_VOLUME_SCALE = 0.68;

/**
 * Distance within which even a non-local positional weapon emitter counts as
 * point-blank (no extra non-player headroom reduction).
 */
export const OTHER_SHIP_HEADROOM_START_RADIUS = 80;

/** Distance beyond which air-absorption low-pass filtering begins rolling off highs. */
export const SOUND_LOWPASS_START_RADIUS = 320;
export const SOUND_LOWPASS_MAX_HZ = 18_000;
export const SOUND_LOWPASS_MIN_HZ = 1_800;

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
 * Effective world sound attenuation, smoothly ramping the non-local weapon
 * headroom multiplier from 1.0 at `OTHER_SHIP_HEADROOM_START_RADIUS` (80u) down
 * to `OTHER_SHIP_WEAPON_VOLUME_SCALE` (0.68) at `SOUND_FULL_VOLUME_RADIUS` (200u)
 * so close flybys have no audible step discontinuity.
 */
export function worldSoundAttenuation(
    distance: number,
    isOtherShipWeapon = false,
): number {
    const base = distanceAttenuation(distance);
    if (!isOtherShipWeapon || Number.isNaN(distance) || distance <= OTHER_SHIP_HEADROOM_START_RADIUS) {
        return base;
    }
    if (distance < SOUND_FULL_VOLUME_RADIUS) {
        const t = (distance - OTHER_SHIP_HEADROOM_START_RADIUS)
            / (SOUND_FULL_VOLUME_RADIUS - OTHER_SHIP_HEADROOM_START_RADIUS);
        return base * (1 - t * (1 - OTHER_SHIP_WEAPON_VOLUME_SCALE));
    }
    return base * OTHER_SHIP_WEAPON_VOLUME_SCALE;
}

/**
 * Distance low-pass cutoff frequency (Hz) for air-absorption warmth.
 * Close sounds stay full-bandwidth (18 kHz); far-away fights soften down to 1.8 kHz.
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
    panWidth = SOUND_STEREO_PAN_WIDTH,
    maxPan = 1,
): number {
    if (
        !source
        || !listener
        || !Number.isFinite(source.x)
        || !Number.isFinite(listener.x)
        || !Number.isFinite(panWidth)
        || panWidth <= 0
    ) {
        return 0;
    }
    let dx = source.x - listener.x;
    if (dx > BOUNDARY) dx -= BOUNDARY * 2;
    if (dx < -BOUNDARY) dx += BOUNDARY * 2;

    const pan = dx / panWidth;
    const limit = Number.isFinite(maxPan) ? Math.max(0, Math.min(1, maxPan)) : 1;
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
