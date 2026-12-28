import * as t from 'io-ts';
import { Component } from 'nova_ecs/component';
import {
    excludeFromStateHash,
    replicationPolicies,
} from 'nova_ecs/plugins/multiplayer_plugin';

export const LANDING_DESCENT_DURATION_MS = 900;
export const VELLOS_LANDING_DESCENT_DURATION_MS = 220;
export const BOT_LANDING_DESCENT_DURATION_MS = 800;
export const LANDING_ASCENT_DURATION_MS = 480;
export const LANDING_MIN_SCALE = 0.16;
export const LANDING_MIN_ALPHA = 0.22;
export const TAKEOFF_START_SCALE = 0.18;
export const TAKEOFF_START_ALPHA = 0.35;
export const BOT_LANDING_DAMAGE_BACKOFF_MS = 3_500;

export const LandingPhaseCodec = t.union([
    t.literal('descending'),
    t.literal('ascending'),
]);
export type LandingPhase = t.TypeOf<typeof LandingPhaseCodec>;

export const LandingStateCodec = t.type({
    phase: LandingPhaseCodec,
    planetId: t.string,
    planetUuid: t.string,
    planetX: t.number,
    planetY: t.number,
    startX: t.number,
    startY: t.number,
    startedAt: t.number,
    elapsedMs: t.number,
    durationMs: t.number,
});
export type LandingState = t.TypeOf<typeof LandingStateCodec>;

export const LandingStateComponent = new Component<LandingState>('LandingStateComponent');
excludeFromStateHash(LandingStateComponent.name);
replicationPolicies.register(LandingStateComponent, {
    codec: LandingStateCodec,
    authority: 'entity-owner',
});

export function easeInOutQuad(tVal: number): number {
    const x = Math.max(0, Math.min(1, tVal));
    return x < 0.5 ? 2 * x * x : 1 - ((-2 * x + 2) ** 2) / 2;
}

export function easeInOutCubic(tVal: number): number {
    const x = Math.max(0, Math.min(1, tVal));
    return x < 0.5 ? 4 * x * x * x : 1 - ((-2 * x + 2) ** 3) / 2;
}

export function easeOutCubic(tVal: number): number {
    const x = Math.max(0, Math.min(1, tVal));
    return 1 - ((1 - x) ** 3);
}

export function computeLandingVisuals(
    phase: LandingPhase,
    elapsedMs: number,
    durationMs: number,
): { progress: number; scale: number; alpha: number } {
    const progress = Math.max(0, Math.min(1, elapsedMs / Math.max(1, durationMs)));
    if (phase === 'descending') {
        const scale = 1 - easeInOutQuad(progress) * (1 - LANDING_MIN_SCALE);
        // Gently fade in the final 35% of descent as the ship sinks into the planet's bay
        const fadeProgress = progress <= 0.65 ? 0 : (progress - 0.65) / 0.35;
        const alpha = 1 - easeInOutQuad(fadeProgress) * (1 - LANDING_MIN_ALPHA);
        return { progress, scale, alpha };
    }
    const eased = easeOutCubic(progress);
    const scale = TAKEOFF_START_SCALE + eased * (1 - TAKEOFF_START_SCALE);
    const alpha = TAKEOFF_START_ALPHA + eased * (1 - TAKEOFF_START_ALPHA);
    return { progress, scale, alpha };
}
