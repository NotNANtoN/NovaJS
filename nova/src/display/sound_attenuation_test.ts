import 'jasmine';
import {
    soundDistance,
    distanceAttenuation,
    worldSoundVolume,
    worldSoundPan,
    SOUND_FULL_VOLUME_RADIUS,
    SOUND_SILENCE_RADIUS,
    SOUND_FALLOFF_EXPONENT,
} from './sound_attenuation';
import { BOUNDARY } from 'nova_ecs/datatypes/position';

describe('sound_attenuation', () => {
    it('returns full volume for close sounds', () => {
        expect(SOUND_FULL_VOLUME_RADIUS).toBe(380);
        expect(SOUND_SILENCE_RADIUS).toBe(3_600);
        expect(SOUND_FALLOFF_EXPONENT).toBeCloseTo(2.2, 5);
        expect(distanceAttenuation(0)).toBe(1);
        expect(distanceAttenuation(SOUND_FULL_VOLUME_RADIUS)).toBe(1);
    });

    it('returns zero volume for distant sounds and handles non-finite inputs cleanly', () => {
        expect(distanceAttenuation(SOUND_SILENCE_RADIUS)).toBe(0);
        expect(distanceAttenuation(SOUND_SILENCE_RADIUS + 1000)).toBe(0);
        expect(distanceAttenuation(Infinity)).toBe(0);
        expect(distanceAttenuation(NaN)).toBe(1);
    });

    it('follows the convex power falloff curve between full volume and silence', () => {
        expect(distanceAttenuation(800)).toBeCloseTo(0.735, 2);
        expect(distanceAttenuation(1_500)).toBeCloseTo(0.391, 2);
        expect(distanceAttenuation(2_400)).toBeCloseTo(0.114, 2);
        // Strictly monotonically decreasing and noticeably quieter at midpoint than linear 0.5
        const mid = (SOUND_FULL_VOLUME_RADIUS + SOUND_SILENCE_RADIUS) / 2;
        expect(distanceAttenuation(mid)).toBeCloseTo(Math.pow(0.5, SOUND_FALLOFF_EXPONENT), 4);
        expect(distanceAttenuation(mid)).toBeLessThan(0.25);
        expect(worldSoundVolume(0.8, { x: 1_500, y: 0 }, { x: 0, y: 0 }))
            .toBeCloseTo(0.8 * distanceAttenuation(1_500), 4);
    });

    it('wraps distances across system boundaries', () => {
        const p1 = { x: -BOUNDARY + 50, y: 0 };
        const p2 = { x: BOUNDARY - 50, y: 0 };
        expect(soundDistance(p1, p2)).toBe(100);
    });

    it('calculates stereo pan accurately', () => {
        const listener = { x: 0, y: 0 };
        const center = { x: 0, y: 500 };
        const left = { x: -700, y: 0 };
        const right = { x: 700, y: 0 };

        expect(worldSoundPan(center, listener)).toBe(0);
        expect(worldSoundPan(left, listener)).toBeCloseTo(-0.5, 2);
        expect(worldSoundPan(right, listener)).toBeCloseTo(0.5, 2);
    });

    it('wraps stereo pan across system boundary', () => {
        const listener = { x: -BOUNDARY + 100, y: 0 };
        const source = { x: BOUNDARY - 100, y: 0 };
        // Source is 200 units to the left across the wrap
        expect(worldSoundPan(source, listener, 1000)).toBeCloseTo(-0.2, 2);
    });
});
