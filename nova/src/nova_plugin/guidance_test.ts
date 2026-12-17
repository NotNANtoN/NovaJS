import 'jasmine';
import { BOUNDARY, Position } from 'nova_ecs/datatypes/position';
import { Vector } from 'nova_ecs/datatypes/vector';
import {
    firstOrderGuidance,
    firstOrderWithFallback,
    zeroOrderGuidance,
} from './guidance';

describe('guidance', () => {
    it('handles linear a === 0 cases (closing, receding, perpendicular)', () => {
        const origin = new Position(0, 0);
        const zeroVel = new Vector(0, 0);
        const shotSpeed = 100;

        // Closing at shot speed: target east moving northwest -> unique intercept
        const targetPos = new Position(100, 0);
        const closingVel = new Vector(-60, -80); // |v| == 100 == shotSpeed -> a === 0
        const closingSolutions = firstOrderGuidance(origin, zeroVel, targetPos, closingVel, shotSpeed);
        expect(closingSolutions.length).toBe(1);
        const closingLead = firstOrderWithFallback(origin, zeroVel, targetPos, closingVel, shotSpeed);
        expect(closingLead.angle).toBeCloseTo(closingSolutions[0].angle, 6);
        // Aim should lead north (smaller angle than due east pi/2)
        expect(closingLead.angle).toBeGreaterThan(0);
        expect(closingLead.angle).toBeLessThan(Math.PI / 2);

        // Receding at shot speed: target east moving east at shot speed -> no positive root
        const recedingVel = new Vector(100, 0);
        expect(firstOrderGuidance(origin, zeroVel, targetPos, recedingVel, shotSpeed)).toEqual([]);
        const recedingLead = firstOrderWithFallback(origin, zeroVel, targetPos, recedingVel, shotSpeed);
        expect(recedingLead.angle).toBeCloseTo(zeroOrderGuidance(origin, targetPos).angle, 6);

        // Perpendicular at shot speed (a === 0, b === 0): target east moving due south at shot speed -> no intercept
        const perpVel = new Vector(0, 100);
        expect(firstOrderGuidance(origin, zeroVel, targetPos, perpVel, shotSpeed)).toEqual([]);
        const perpLead = firstOrderWithFallback(origin, zeroVel, targetPos, perpVel, shotSpeed);
        expect(perpLead.angle).toBeCloseTo(zeroOrderGuidance(origin, targetPos).angle, 6);
    });

    it('falls back to zero-order guidance when det < 0 (uninterceptable fast target)', () => {
        const origin = new Position(0, 0);
        const zeroVel = new Vector(0, 0);
        const targetPos = new Position(0, -200);
        // Target moving east faster than shot speed -> discriminant < 0
        const fastPerpVel = new Vector(200, 0);
        expect(firstOrderGuidance(origin, zeroVel, targetPos, fastPerpVel, 100)).toEqual([]);
        const lead = firstOrderWithFallback(origin, zeroVel, targetPos, fastPerpVel, 100);
        expect(lead.angle).toBeCloseTo(zeroOrderGuidance(origin, targetPos).angle, 6);
    });

    it('orders positive roots earliest-first when a > 0 (fast target closing)', () => {
        const origin = new Position(0, 0);
        const zeroVel = new Vector(0, 0);
        const targetPos = new Position(300, 0);
        // Target faster than shot (200 > 100) closing with slight north drift -> 2 positive intercept times
        const fastClosing = new Vector(-200, -10);
        const solutions = firstOrderGuidance(origin, zeroVel, targetPos, fastClosing, 100);
        expect(solutions.length).toBe(2);
        const lead = firstOrderWithFallback(origin, zeroVel, targetPos, fastClosing, 100);
        expect(lead.angle).toBeCloseTo(solutions[0].angle, 6);
        // Earlier intercept hits further east (smaller north drift), so closer to due east (pi/2) than second root
        expect(Math.abs(solutions[0].angle - Math.PI / 2))
            .toBeLessThan(Math.abs(solutions[1].angle - Math.PI / 2));
    });

    it('guards non-positive and NaN shot speeds', () => {
        const origin = new Position(0, 0);
        const vel = new Vector(0, 0);
        const targetPos = new Position(100, -100);
        const targetVel = new Vector(25, 10);
        const direct = zeroOrderGuidance(origin, targetPos);

        for (const badSpeed of [0, -50, Number.NaN]) {
            expect(firstOrderGuidance(origin, vel, targetPos, targetVel, badSpeed)).toEqual([]);
            expect(firstOrderWithFallback(origin, vel, targetPos, targetVel, badSpeed).angle)
                .toBeCloseTo(direct.angle, 6);
        }
    });

    it('wraps target displacement across toroidal ±BOUNDARY edges', () => {
        const shooterPos = new Position(-BOUNDARY + 100, 0);
        const targetPos = new Position(BOUNDARY - 100, 0);
        const zeroVel = new Vector(0, 0);

        // Shortest wrapped vector from -9900 to +9900 is dx = -200 (due west: -pi/2)
        const direct = zeroOrderGuidance(shooterPos, targetPos);
        expect(direct.angle).toBeCloseTo(-Math.PI / 2, 6);

        const lead = firstOrderWithFallback(shooterPos, zeroVel, targetPos, new Vector(0, 0), 200);
        expect(lead.angle).toBeCloseTo(-Math.PI / 2, 6);

        // Target drifting north across wrap boundary -> aim northwest (between -pi/2 and 0)
        const movingLead = firstOrderWithFallback(shooterPos, zeroVel, targetPos, new Vector(0, -50), 200);
        expect(movingLead.angle).toBeGreaterThan(-Math.PI / 2);
        expect(movingLead.angle).toBeLessThan(0);
    });
});
