import 'jasmine';
import {
    soundDistance,
    distanceAttenuation,
    worldSoundVolume,
    worldSoundPan,
    worldSoundDopplerRate,
    proximityLowShelfGainDb,
    SOUND_FULL_VOLUME_RADIUS,
    SOUND_SILENCE_RADIUS,
    SOUND_FALLOFF_EXPONENT,
    SOUND_DOPPLER_MIN_RATE,
    SOUND_DOPPLER_MAX_RATE,
    SOUND_PROXIMITY_WEIGHT_RADIUS,
    SOUND_PROXIMITY_MAX_BOOST_DB,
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

    it('computes velocity-based Doppler pitch shift with toroidal wrap and safe clamps', () => {
        // Stationary relative velocity -> unity pitch
        expect(worldSoundDopplerRate({ x: 300, y: 0 }, { x: 0, y: 0 }, { x: 0, y: 0 }, { x: 0, y: 0 })).toBe(1);
        // Approaching fast from right (-vx toward listener at origin) -> higher pitch
        const approaching = worldSoundDopplerRate(
            { x: 400, y: 0 },
            { x: -300, y: 0 },
            { x: 0, y: 0 },
            { x: 0, y: 0 },
        );
        expect(approaching).toBeGreaterThan(1.05);
        expect(approaching).toBeLessThanOrEqual(SOUND_DOPPLER_MAX_RATE);

        // Receding fast to right (+vx away from listener) -> lower pitch
        const receding = worldSoundDopplerRate(
            { x: 400, y: 0 },
            { x: 300, y: 0 },
            { x: 0, y: 0 },
            { x: 0, y: 0 },
        );
        expect(receding).toBeLessThan(0.95);
        expect(receding).toBeGreaterThanOrEqual(SOUND_DOPPLER_MIN_RATE);

        // Extreme speeds stay clamped within musical bounds
        expect(worldSoundDopplerRate(
            { x: 400, y: 0 },
            { x: -99_000, y: 0 },
            { x: 0, y: 0 },
            { x: 0, y: 0 },
        )).toBe(SOUND_DOPPLER_MAX_RATE);
        expect(worldSoundDopplerRate(
            { x: 400, y: 0 },
            { x: 99_000, y: 0 },
            { x: 0, y: 0 },
            { x: 0, y: 0 },
        )).toBe(SOUND_DOPPLER_MIN_RATE);

        // Across toroidal wrap seam: source at +BOUNDARY-100 moving east (+vx) approaches listener at -BOUNDARY+100
        const wrappedApproach = worldSoundDopplerRate(
            { x: BOUNDARY - 100, y: 0 },
            { x: 300, y: 0 },
            { x: -BOUNDARY + 100, y: 0 },
            { x: 0, y: 0 },
        );
        expect(wrappedApproach).toBeGreaterThan(1.05);
    });

    it('scales proximity low-shelf sub-bass boost smoothly inside 280u and zeros outside', () => {
        expect(proximityLowShelfGainDb(0)).toBeCloseTo(SOUND_PROXIMITY_MAX_BOOST_DB, 4);
        expect(proximityLowShelfGainDb(140)).toBeGreaterThan(1);
        expect(proximityLowShelfGainDb(140)).toBeLessThan(SOUND_PROXIMITY_MAX_BOOST_DB);
        expect(proximityLowShelfGainDb(SOUND_PROXIMITY_WEIGHT_RADIUS)).toBe(0);
        expect(proximityLowShelfGainDb(600)).toBe(0);
        expect(proximityLowShelfGainDb(NaN)).toBe(0);
    });
});
