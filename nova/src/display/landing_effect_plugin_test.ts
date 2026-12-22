import 'jasmine';
import { Angle } from 'nova_ecs/datatypes/angle';
import { Position } from 'nova_ecs/datatypes/position';
import { Vector } from 'nova_ecs/datatypes/vector';
import { MovementState } from 'nova_ecs/plugins/movement_plugin';
import {
    computeLandingVisuals,
    LANDING_ASCENT_DURATION_MS,
    LANDING_DESCENT_DURATION_MS,
    LANDING_MIN_ALPHA,
    LANDING_MIN_SCALE,
    LandingState,
    TAKEOFF_START_ALPHA,
    TAKEOFF_START_SCALE,
} from '../nova_plugin/planet_plugin';
import { LandingEffectSystem } from './landing_effect_plugin';

function mockRingGraphics() {
    const calls: { method: string; args: unknown[] }[] = [];
    const chainable = {
        circle(...args: unknown[]) {
            calls.push({ method: 'circle', args });
            return chainable;
        },
        stroke(...args: unknown[]) {
            calls.push({ method: 'stroke', args });
            return chainable;
        },
    };
    return {
        root: chainable,
        calls,
    };
}

function movementAt(x: number, y: number): MovementState {
    return {
        position: new Position(x, y),
        velocity: new Vector(0, 0),
        rotation: new Angle(0),
        turning: 0,
        turnBack: false,
        accelerating: 0,
    };
}

function mockGraphic() {
    const container = {
        alpha: 1,
        rotation: 0,
        scale: {
            x: 1,
            y: 1,
            set(x: number, y = x) {
                this.x = x;
                this.y = y;
            },
        },
    };
    return {
        managed: { disposed: false },
        container,
        sprites: new Map(),
    };
}

function landingState(
    phase: LandingState['phase'],
    elapsedMs: number,
    durationMs = phase === 'descending' ? LANDING_DESCENT_DURATION_MS : LANDING_ASCENT_DURATION_MS,
): LandingState {
    return {
        phase,
        planetId: 'nova:128',
        planetUuid: 'planet nova:128',
        planetX: 100,
        planetY: 200,
        startX: 250,
        startY: 200,
        startedAt: 0,
        elapsedMs,
        durationMs,
    };
}

describe('LandingEffectPlugin', () => {
    it('computes organic shrink and late-fade curves for descent and ease-out growth for takeoff', () => {
        const dStart = computeLandingVisuals('descending', 0, LANDING_DESCENT_DURATION_MS);
        expect(dStart.scale).toBeCloseTo(1, 5);
        expect(dStart.alpha).toBeCloseTo(1, 5);

        const dMid = computeLandingVisuals('descending', LANDING_DESCENT_DURATION_MS * 0.5, LANDING_DESCENT_DURATION_MS);
        expect(dMid.scale).toBeCloseTo(0.58, 2);
        expect(dMid.alpha).toBe(1); // still fully opaque before final 35%

        const dEnd = computeLandingVisuals('descending', LANDING_DESCENT_DURATION_MS, LANDING_DESCENT_DURATION_MS);
        expect(dEnd.scale).toBeCloseTo(LANDING_MIN_SCALE, 5);
        expect(dEnd.alpha).toBeCloseTo(LANDING_MIN_ALPHA, 5);

        const aStart = computeLandingVisuals('ascending', 0, LANDING_ASCENT_DURATION_MS);
        expect(aStart.scale).toBeCloseTo(TAKEOFF_START_SCALE, 5);
        expect(aStart.alpha).toBeCloseTo(TAKEOFF_START_ALPHA, 5);

        const aMid = computeLandingVisuals('ascending', LANDING_ASCENT_DURATION_MS * 0.5, LANDING_ASCENT_DURATION_MS);
        expect(aMid.scale).toBeGreaterThan(0.8);
        expect(aMid.alpha).toBeGreaterThan(0.85);

        const aEnd = computeLandingVisuals('ascending', LANDING_ASCENT_DURATION_MS, LANDING_ASCENT_DURATION_MS);
        expect(aEnd.scale).toBeCloseTo(1, 5);
        expect(aEnd.alpha).toBeCloseTo(1, 5);
    });

    it('shrinks and fades during descent, grows on takeoff, draws halo rings, and restores cleanly on abort', () => {
        const mov = movementAt(150, 200);
        const gfx = mockGraphic();
        const rings = mockRingGraphics();

        LandingEffectSystem.step(
            { id: 'nova:128' } as never,
            mov,
            gfx as never,
            landingState('descending', LANDING_DESCENT_DURATION_MS * 0.8),
            undefined,
            undefined,
            rings as never,
        );
        expect(gfx.container.scale.x).toBeLessThan(0.4);
        expect(gfx.container.scale.y).toBe(gfx.container.scale.x);
        expect(gfx.container.alpha).toBeLessThan(1);
        expect(rings.calls.some(c => c.method === 'circle')).toBeTrue();

        // Removing LandingStateComponent (abort or finish) restores scale=1, alpha=1 cleanly
        LandingEffectSystem.step(
            { id: 'nova:128' } as never,
            mov,
            gfx as never,
            undefined,
            undefined,
            undefined,
            rings as never,
        );
        expect(gfx.container.scale.x).toBe(1);
        expect(gfx.container.scale.y).toBe(1);
        expect(gfx.container.alpha).toBe(1);

        // Takeoff scales up from TAKEOFF_START_SCALE toward 1.0
        LandingEffectSystem.step(
            { id: 'nova:128' } as never,
            mov,
            gfx as never,
            landingState('ascending', 0),
            undefined,
            undefined,
            rings as never,
        );
        expect(gfx.container.scale.x).toBeCloseTo(TAKEOFF_START_SCALE, 5);
        expect(gfx.container.alpha).toBeCloseTo(TAKEOFF_START_ALPHA, 5);
    });

    it('never fights with JumpEffectPlugin or CloakEffectPlugin', () => {
        const mov = movementAt(100, 200);
        const gfx = mockGraphic();
        gfx.container.alpha = 0.2;

        // While cloaked, landing must not pop a cloaked ship opaque
        LandingEffectSystem.step(
            { id: 'nova:128' } as never,
            mov,
            gfx as never,
            landingState('descending', 100),
            undefined,
            { cloaked: true, transitionStartedAt: 0, alpha: 0.2 },
            undefined,
        );
        expect(gfx.container.alpha).toBeLessThanOrEqual(0.2);

        // On landing removal while still cloaked, scale restores to 1 but cloak alpha is preserved
        LandingEffectSystem.step(
            { id: 'nova:128' } as never,
            mov,
            gfx as never,
            undefined,
            undefined,
            { cloaked: true, transitionStartedAt: 0, alpha: 0.2 },
            undefined,
        );
        expect(gfx.container.scale.x).toBe(1);
        expect(gfx.container.alpha).toBeLessThanOrEqual(0.2);

        // During decloak fade-in (cloaked: false, alpha < 1), LandingEffectSystem also preserves fade-in alpha
        gfx.container.alpha = 0.45;
        LandingEffectSystem.step(
            { id: 'nova:128' } as never,
            mov,
            gfx as never,
            landingState('ascending', LANDING_ASCENT_DURATION_MS * 0.9),
            undefined,
            { cloaked: false, transitionStartedAt: 0, alpha: 0.45 },
            undefined,
        );
        expect(gfx.container.alpha).toBeLessThanOrEqual(0.45);
        LandingEffectSystem.step(
            { id: 'nova:128' } as never,
            mov,
            gfx as never,
            undefined,
            undefined,
            { cloaked: false, transitionStartedAt: 0, alpha: 0.45 },
            undefined,
        );
        expect(gfx.container.scale.x).toBe(1);
        expect(gfx.container.alpha).toBeCloseTo(0.45, 5);

        // When JumpStateComponent is present, LandingEffectSystem yields completely
        gfx.container.scale.set(1, 1);
        gfx.container.alpha = 0.4;
        LandingEffectSystem.step(
            { id: 'nova:128' } as never,
            mov,
            gfx as never,
            landingState('descending', 450),
            { phase: 'departing' } as never,
            undefined,
            undefined,
        );
        expect(gfx.container.scale.x).toBe(1);
        expect(gfx.container.alpha).toBe(0.4);
    });
});
