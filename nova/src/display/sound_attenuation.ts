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
    if (!Number.isFinite(distance) || distance <= SOUND_FULL_VOLUME_RADIUS) {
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
): number {
    if (!source || !listener) {
        return 0;
    }
    let dx = source.x - listener.x;
    if (dx > BOUNDARY) dx -= BOUNDARY * 2;
    if (dx < -BOUNDARY) dx += BOUNDARY * 2;

    const pan = dx / panWidth;
    return Math.max(-1, Math.min(1, pan));
}
