import 'jasmine';
import {
    soundDistance,
    distanceAttenuation,
    worldSoundAttenuation,
    worldSoundVolume,
    worldSoundPan,
    worldSoundLowpassHz,
    worldSoundDopplerRate,
    proximityLowShelfGainDb,
    SOUND_FULL_VOLUME_RADIUS,
    SOUND_SILENCE_RADIUS,
    SOUND_FALLOFF_EXPONENT,
    SOUND_STEREO_PAN_WIDTH,
    SOUND_MAX_STEREO_PAN,
    OTHER_SHIP_WEAPON_VOLUME_SCALE,
    OTHER_SHIP_HEADROOM_START_RADIUS,
    SOUND_LOWPASS_START_RADIUS,
    SOUND_LOWPASS_MAX_HZ,
    SOUND_LOWPASS_MIN_HZ,
    SOUND_DOPPLER_MIN_RATE,
    SOUND_DOPPLER_MAX_RATE,
    SOUND_PROXIMITY_WEIGHT_RADIUS,
    SOUND_PROXIMITY_MAX_BOOST_DB,
} from './sound_attenuation';
import { BOUNDARY } from 'nova_ecs/datatypes/position';

describe('sound_attenuation', () => {
    it('returns full volume for close sounds', () => {
        expect(SOUND_FULL_VOLUME_RADIUS).toBe(200);
        expect(SOUND_SILENCE_RADIUS).toBe(2_400);
        expect(SOUND_FALLOFF_EXPONENT).toBeCloseTo(2.8, 5);
        expect(SOUND_STEREO_PAN_WIDTH).toBe(720);
        expect(SOUND_MAX_STEREO_PAN).toBeCloseTo(0.88, 5);
        expect(OTHER_SHIP_WEAPON_VOLUME_SCALE).toBeCloseTo(0.68, 5);
        expect(OTHER_SHIP_HEADROOM_START_RADIUS).toBe(80);
        expect(SOUND_LOWPASS_START_RADIUS).toBe(320);
        expect(SOUND_LOWPASS_MIN_HZ).toBe(1_800);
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
        expect(distanceAttenuation(500)).toBeCloseTo(0.663, 2);
        expect(distanceAttenuation(750)).toBeCloseTo(0.447, 2);
        expect(distanceAttenuation(1_000)).toBeCloseTo(0.282, 2);
        expect(distanceAttenuation(1_400)).toBeCloseTo(0.110, 2);
        // Strictly monotonically decreasing and noticeably quieter at midpoint than linear 0.5
        const mid = (SOUND_FULL_VOLUME_RADIUS + SOUND_SILENCE_RADIUS) / 2;
        expect(distanceAttenuation(mid)).toBeCloseTo(Math.pow(0.5, SOUND_FALLOFF_EXPONENT), 4);
        expect(distanceAttenuation(mid)).toBeLessThan(0.2);
        expect(worldSoundVolume(0.8, { x: 1_000, y: 0 }, { x: 0, y: 0 }))
            .toBeCloseTo(0.8 * distanceAttenuation(1_000), 4);
    });

    it('smoothly ramps non-player weapon headroom scaling between 80u and 200u without discontinuity', () => {
        expect(worldSoundAttenuation(-10, true)).toBe(1);
        expect(worldSoundAttenuation(NaN, true)).toBe(1);
        expect(worldSoundAttenuation(0, true)).toBe(1);
        expect(worldSoundAttenuation(OTHER_SHIP_HEADROOM_START_RADIUS, true)).toBe(1);
        // Smooth linear ramp from 1.0 at 80u to 0.68 at 200u (midpoint 140u -> 0.84)
        const at110 = worldSoundAttenuation(110, true);
        const at140 = worldSoundAttenuation(140, true);
        const at170 = worldSoundAttenuation(170, true);
        expect(at110).toBeCloseTo(0.92, 4);
        expect(at140).toBeCloseTo(0.84, 4);
        expect(at170).toBeCloseTo(0.76, 4);
        expect(at110).toBeGreaterThan(at140);
        expect(at140).toBeGreaterThan(at170);
        expect(at170).toBeGreaterThan(worldSoundAttenuation(200, true));

        expect(worldSoundAttenuation(200, true)).toBeCloseTo(0.68, 3);
        expect(worldSoundAttenuation(500, true)).toBeCloseTo(0.451, 2);
        expect(worldSoundAttenuation(750, true)).toBeCloseTo(0.304, 2);
        expect(worldSoundAttenuation(1_000, true)).toBeCloseTo(0.192, 2);
        expect(worldSoundAttenuation(1_400, true)).toBeCloseTo(0.075, 2);
        expect(worldSoundAttenuation(2_400, true)).toBe(0);
        // Explosions / non-weapon world cues keep full distanceAttenuation without headroom cut
        expect(worldSoundAttenuation(750, false)).toBeCloseTo(distanceAttenuation(750), 5);
    });

    it('wraps distances across system boundaries', () => {
        const p1 = { x: -BOUNDARY + 50, y: 0 };
        const p2 = { x: BOUNDARY - 50, y: 0 };
        expect(soundDistance(p1, p2)).toBe(100);
    });

    it('calculates stereo pan accurately with crisp off-screen directionality', () => {
        const listener = { x: 0, y: 0 };
        const center = { x: 0, y: 500 };
        const left = { x: -360, y: 0 };
        const right = { x: 360, y: 0 };
        const offscreenRight = { x: 750, y: 0 };
        const offscreenLeft = { x: -750, y: 0 };

        expect(worldSoundPan(center, listener)).toBe(0);
        expect(worldSoundPan(left, listener)).toBeCloseTo(-0.5, 2);
        expect(worldSoundPan(right, listener)).toBeCloseTo(0.5, 2);
        expect(worldSoundPan(offscreenRight, listener, SOUND_STEREO_PAN_WIDTH, SOUND_MAX_STEREO_PAN))
            .toBeCloseTo(SOUND_MAX_STEREO_PAN, 4);
        expect(worldSoundPan(offscreenLeft, listener, SOUND_STEREO_PAN_WIDTH, SOUND_MAX_STEREO_PAN))
            .toBeCloseTo(-SOUND_MAX_STEREO_PAN, 4);
        // Non-finite coordinates or non-positive panWidth safely return center (0)
        expect(worldSoundPan({ x: NaN, y: 0 }, listener)).toBe(0);
        expect(worldSoundPan(right, { x: Infinity, y: 0 })).toBe(0);
        expect(worldSoundPan(right, listener, 0)).toBe(0);
        expect(worldSoundPan(right, listener, -100)).toBe(0);
        expect(worldSoundPan(right, listener, NaN)).toBe(0);
    });

    it('rolls off low-pass cutoff more steeply for distant off-screen air absorption', () => {
        expect(worldSoundLowpassHz(0)).toBe(SOUND_LOWPASS_MAX_HZ);
        expect(worldSoundLowpassHz(SOUND_LOWPASS_START_RADIUS)).toBe(SOUND_LOWPASS_MAX_HZ);
        expect(worldSoundLowpassHz(750)).toBeLessThan(12_000);
        expect(worldSoundLowpassHz(1_000)).toBeLessThan(9_000);
        expect(worldSoundLowpassHz(1_400)).toBeLessThan(6_000);
        expect(worldSoundLowpassHz(SOUND_SILENCE_RADIUS)).toBe(SOUND_LOWPASS_MIN_HZ);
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
