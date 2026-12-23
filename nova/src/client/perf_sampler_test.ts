import 'jasmine';
import { Entity } from 'nova_ecs/entity';
import { World } from 'nova_ecs/world';
import { getDefaultProjectileWeaponData } from 'novadatainterface/WeaponData';
import { ENTITY_COUNT_KEYS, FRAME_HISTOGRAM_BUCKETS, MAX_STALLS_PER_SAMPLE } from '../common/perf_stats';
import { ProjectileComponent, ProjectileDataComponent } from '../nova_plugin/projectile_data';
import { histogramBucket, nearestRank, PerfWindow } from './perf_sampler';
import {
    countSystemEntities,
    isMissileGuidance,
    loadPerfStatsEnabled,
    setPerfStatsEnabled,
    StorageLike,
} from './perf_telemetry';

function makeStorage(): StorageLike {
    const map = new Map<string, string>();
    return {
        getItem: key => map.get(key) ?? null,
        setItem: (key, value) => {
            map.set(key, value);
        },
    };
}

describe('PerfWindow sampler', () => {
    it('buckets frame times into the expected histogram slots', () => {
        expect(histogramBucket(8.0)).toBe(0);
        expect(histogramBucket(8.5)).toBe(0);
        expect(histogramBucket(12.0)).toBe(1);
        expect(histogramBucket(16.7)).toBe(2);
        expect(histogramBucket(100.0)).toBe(6);
        expect(histogramBucket(250.0)).toBe(7);
        expect(histogramBucket(1000.0)).toBe(8);
        expect(histogramBucket(1500.0)).toBe(9);
        expect(histogramBucket(9999)).toBe(FRAME_HISTOGRAM_BUCKETS - 1);
    });

    it('computes nearest-rank quantiles accurately', () => {
        const sorted = [10, 20, 30, 40, 50];
        expect(nearestRank(sorted, 0, 0.5)).toBe(0);
        expect(nearestRank(sorted, 5, 0.5)).toBe(30);
        expect(nearestRank(sorted, 5, 0.95)).toBe(50);
        expect(nearestRank(sorted, 5, 0.99)).toBe(50);
    });

    it('tracks frame intervals, main-thread split, hidden time, and phase durations', () => {
        const win = new PerfWindow(100);
        win.beginFrame(100, 'space', false);
        win.noteStep(1.5);
        win.noteRender(2.5);
        win.endFrame(5.0, false);

        win.beginFrame(116, 'space', false); // 16ms frame
        win.noteStep(2.0);
        win.noteRender(3.0);
        win.endFrame(6.0, false);

        win.beginFrame(136, 'landed', false); // 20ms frame
        win.endFrame(4.0, false);

        win.beginFrame(500, 'landed', true); // hidden, excluded from frames
        const summary = win.summarize(500, false);

        expect(summary.windowMs).toBe(400);
        expect(summary.spaceMs).toBe(16);
        expect(summary.landedMs).toBe(20);
        expect(summary.hiddenMs).toBe(364);
        expect(summary.frames.count).toBe(2);
        expect(summary.frames.meanMs).toBe(18);
        expect(summary.frames.maxMs).toBe(20);
        expect(summary.main.stepMeanMs).toBe(1.2);
        expect(summary.main.renderMeanMs).toBe(1.8);
        expect(summary.main.otherMeanMs).toBe(2);
        expect(summary.longTasks).toBeNull();
    });

    it('keeps the worst stalls sorted descending and attributes overlapping long tasks', () => {
        const win = new PerfWindow(0);
        const counts = new Float64Array(ENTITY_COUNT_KEYS.length);
        counts[0] = 12; // ships
        counts[7] = 90; // entities
        win.noteCounts(counts);

        let t = 0;
        win.beginFrame(t, 'space', false);
        win.endFrame(8, false);
        for (let i = 0; i < MAX_STALLS_PER_SAMPLE + 3; i++) {
            const dt = 120 + i * 50;
            t += dt;
            win.beginFrame(t, 'space', false);
            win.endFrame(10, false);
        }
        // Overlap a long task with the last (worst) stall
        const lastDt = 120 + (MAX_STALLS_PER_SAMPLE + 2) * 50;
        win.noteLongTask(t - lastDt + 10, 200);

        const summary = win.summarize(t, true);
        expect(summary.stalls.length).toBe(MAX_STALLS_PER_SAMPLE);
        expect(summary.stalls[0].ms).toBe(lastDt);
        expect(summary.stalls[0].longTaskMs).toBe(200);
        expect(summary.stalls[0].ships).toBe(12);
        expect(summary.stalls[0].entities).toBe(90);
        expect(summary.longTasks?.count).toBe(1);
        expect(summary.stalls[0].ms).toBeGreaterThanOrEqual(summary.stalls[1].ms);
    });

    it('aggregates heap drops and entity counts mean/max', () => {
        const win = new PerfWindow(0);
        win.noteHeapMB(50);
        win.noteHeapMB(55);
        win.noteHeapMB(48); // drop of 7 MB >= 4 MB threshold
        win.noteHeapMB(47); // drop of 1 MB < threshold

        const c1 = new Float64Array(ENTITY_COUNT_KEYS.length);
        c1[0] = 4;
        const c2 = new Float64Array(ENTITY_COUNT_KEYS.length);
        c2[0] = 8;
        win.noteCounts(c1);
        win.noteCounts(c2);

        const summary = win.summarize(1000, false);
        expect(summary.heap).toEqual({ usedMB: 47, minMB: 47, maxMB: 55, drops: 1 });
        expect(summary.counts?.samples).toBe(2);
        expect(summary.counts?.mean.ships).toBe(6);
        expect(summary.counts?.max.ships).toBe(8);
    });

    it('supports localStorage opt-out flag', () => {
        const storage = makeStorage();
        expect(loadPerfStatsEnabled(storage)).toBeTrue();
        setPerfStatsEnabled(false, storage);
        expect(loadPerfStatsEnabled(storage)).toBeFalse();
        setPerfStatsEnabled(true, storage);
        expect(loadPerfStatsEnabled(storage)).toBeTrue();
    });

    it('carries lastFrameAt across periodic reset without dropping the boundary interval', () => {
        const win = new PerfWindow(0);
        win.beginFrame(100, 'space', false);
        win.endFrame(5, false);
        win.beginFrame(120, 'space', false);
        win.endFrame(5, false);

        const first = win.summarize(125, false);
        expect(first.frames.count).toBe(1);

        win.reset(125, { lastFrameAt: 120, lastFrameHidden: false });
        win.beginFrame(140, 'space', false); // 20ms interval from carried 120ms frame
        win.endFrame(5, false);
        const second = win.summarize(145, false);
        expect(second.frames.count).toBe(1);
        expect(second.frames.meanMs).toBe(20);
    });

    it('classifies only guided/rocket projectiles as missiles (not proxRadius=1 guns)', () => {
        expect(isMissileGuidance('guided')).toBeTrue();
        expect(isMissileGuidance('rocket')).toBeTrue();
        expect(isMissileGuidance('unguided')).toBeFalse();
        expect(isMissileGuidance('turret')).toBeFalse();
        expect(isMissileGuidance(undefined)).toBeFalse();

        const world = new World();
        const gunProj = new Entity();
        gunProj.components.set(ProjectileComponent, { id: 'gun' });
        gunProj.components.set(ProjectileDataComponent, {
            ...getDefaultProjectileWeaponData(),
            guidance: 'unguided' as const,
            proxRadius: 1,
        });
        const missile = new Entity();
        missile.components.set(ProjectileComponent, { id: 'missile' });
        missile.components.set(ProjectileDataComponent, {
            ...getDefaultProjectileWeaponData(),
            guidance: 'guided' as const,
            proxRadius: 20,
        });
        world.entities.set('p1', gunProj);
        world.entities.set('p2', missile);

        const counts = new Float64Array(ENTITY_COUNT_KEYS.length);
        countSystemEntities(world, counts);
        expect(counts[ENTITY_COUNT_KEYS.indexOf('projectiles')]).toBe(2);
        expect(counts[ENTITY_COUNT_KEYS.indexOf('missiles')]).toBe(1);
    });
});
