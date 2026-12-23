import {
    ENTITY_COUNT_KEYS,
    EntityCounts,
    FRAME_HISTOGRAM_BOUNDS_MS,
    FRAME_HISTOGRAM_BUCKETS,
    FrameStats,
    MAX_STALLS_PER_SAMPLE,
    PerfSample,
    STALL_MS,
    Stall,
} from '../common/perf_stats';

/** Where the player was during a frame. */
export type PerfPhase = 'space' | 'landed' | 'transit';

/** A JS heap drop of at least this many MB between readings hints at GC. */
export const HEAP_DROP_MB = 4;

/** Maximum frame intervals retained per window for exact quantile sorting. */
export const FRAME_RING_CAPACITY = 8_192;

export function round1(value: number): number {
    return Math.round(value * 10) / 10;
}

/**
 * Nearest-rank quantile over the first `n` elements of a sorted array.
 */
export function nearestRank(sorted: ArrayLike<number>, n: number, q: number): number {
    if (n <= 0) {
        return 0;
    }
    const rank = Math.min(n, Math.max(1, Math.ceil(q * n)));
    return sorted[rank - 1];
}

/**
 * Maps a frame duration (ms) to its histogram bucket index.
 */
export function histogramBucket(ms: number): number {
    for (let i = 0; i < FRAME_HISTOGRAM_BOUNDS_MS.length; i++) {
        if (ms <= FRAME_HISTOGRAM_BOUNDS_MS[i]) {
            return i;
        }
    }
    return FRAME_HISTOGRAM_BUCKETS - 1;
}

interface StallSlot extends Stall {
    startedAt: number;
    endedAt: number;
}

function emptyStall(): StallSlot {
    return {
        ms: 0,
        atMs: 0,
        tickerMs: 0,
        stepMs: 0,
        renderMs: 0,
        longTaskMs: 0,
        ships: 0,
        projectiles: 0,
        missiles: 0,
        beams: 0,
        entities: 0,
        onScreenEntities: 0,
        startedAt: 0,
        endedAt: 0,
    };
}

const COUNT_KEYS = ENTITY_COUNT_KEYS;
const COUNT_INDEX = Object.fromEntries(
    COUNT_KEYS.map((key, i) => [key, i]),
) as Record<keyof EntityCounts, number>;

export type MeasuredSample = Pick<
    PerfSample,
    | 'windowMs'
    | 'spaceMs'
    | 'landedMs'
    | 'transitMs'
    | 'hiddenMs'
    | 'frames'
    | 'main'
    | 'longTasks'
    | 'heap'
    | 'counts'
    | 'stalls'
>;

/**
 * Zero-DOM, zero-allocation hot-path accumulator for one telemetry window.
 *
 * Every per-frame call writes into pre-allocated typed arrays and fixed slots;
 * only `summarize()` (invoked once every ~12-30s) allocates the output sample.
 */
export class PerfWindow {
    private startedAt = 0;
    private readonly times: Float32Array;
    private readonly scratch: Float32Array;
    private kept = 0;
    private frames = 0;
    private frameSum = 0;
    private worst = 0;
    private over100 = 0;
    private over1000 = 0;
    private readonly hist = new Uint32Array(FRAME_HISTOGRAM_BUCKETS);

    private readonly phaseMs: Record<PerfPhase, number> = {
        space: 0,
        landed: 0,
        transit: 0,
    };
    private hiddenMs = 0;
    private lastFrameAt = -1;
    private lastFrameHidden = false;

    // Main-thread split for the current frame.
    private splitFrames = 0;
    private tickerSum = 0;
    private tickerMax = 0;
    private stepSum = 0;
    private stepMax = 0;
    private renderSum = 0;
    private renderMax = 0;
    private otherSum = 0;
    private otherMax = 0;
    private curStepMs = 0;
    private curRenderMs = 0;
    private prevTickerMs = 0;
    private prevStepMs = 0;
    private prevRenderMs = 0;

    // Long tasks (PerformanceObserver).
    private longTaskCount = 0;
    private longTaskSum = 0;
    private longTaskMax = 0;

    // JS heap readings (MB).
    private heapReadings = 0;
    private heapLast = 0;
    private heapMin = Infinity;
    private heapMax = 0;
    private heapDrops = 0;

    // Entity counts in ENTITY_COUNT_KEYS order.
    private countSamples = 0;
    private readonly countSum = new Float64Array(COUNT_KEYS.length);
    private readonly countMax = new Float64Array(COUNT_KEYS.length);
    private readonly lastCounts = new Float64Array(COUNT_KEYS.length);

    // Fixed stall slots (intervals > STALL_MS).
    private readonly stalls: StallSlot[] = Array.from(
        { length: MAX_STALLS_PER_SAMPLE },
        () => emptyStall(),
    );
    private stallsKept = 0;

    constructor(now = 0, capacity = FRAME_RING_CAPACITY) {
        this.times = new Float32Array(capacity);
        this.scratch = new Float32Array(capacity);
        this.reset(now);
    }

    reset(
        now: number,
        carryFrame?: { lastFrameAt: number; lastFrameHidden: boolean },
    ): void {
        this.startedAt = now;
        this.kept = 0;
        this.frames = 0;
        this.frameSum = 0;
        this.worst = 0;
        this.over100 = 0;
        this.over1000 = 0;
        this.hist.fill(0);
        this.phaseMs.space = 0;
        this.phaseMs.landed = 0;
        this.phaseMs.transit = 0;
        this.hiddenMs = 0;
        this.lastFrameAt = carryFrame ? carryFrame.lastFrameAt : -1;
        this.lastFrameHidden = carryFrame ? carryFrame.lastFrameHidden : false;
        this.splitFrames = 0;
        this.tickerSum = 0;
        this.tickerMax = 0;
        this.stepSum = 0;
        this.stepMax = 0;
        this.renderSum = 0;
        this.renderMax = 0;
        this.otherSum = 0;
        this.otherMax = 0;
        this.curStepMs = 0;
        this.curRenderMs = 0;
        this.prevTickerMs = 0;
        this.prevStepMs = 0;
        this.prevRenderMs = 0;
        this.longTaskCount = 0;
        this.longTaskSum = 0;
        this.longTaskMax = 0;
        this.heapReadings = 0;
        this.heapLast = 0;
        this.heapMin = Infinity;
        this.heapMax = 0;
        this.heapDrops = 0;
        this.countSamples = 0;
        this.countSum.fill(0);
        this.countMax.fill(0);
        this.stallsKept = 0;
    }

    get windowStart(): number {
        return this.startedAt;
    }

    get hasSpaceTime(): boolean {
        return this.phaseMs.space > 0;
    }

    get frameCount(): number {
        return this.frames;
    }

    /** Records the start of a ticker frame. */
    beginFrame(now: number, phase: PerfPhase, hidden: boolean): void {
        this.curStepMs = 0;
        this.curRenderMs = 0;
        if (this.lastFrameAt >= 0) {
            const dt = Math.max(0, now - this.lastFrameAt);
            if (hidden || this.lastFrameHidden) {
                this.hiddenMs += dt;
            } else {
                this.phaseMs[phase] += dt;
                this.recordFrameInterval(dt, this.lastFrameAt, now);
            }
        }
        this.lastFrameAt = now;
        this.lastFrameHidden = hidden;
    }

    /** Records world.step() duration within the current ticker frame. */
    noteStep(ms: number): void {
        if (Number.isFinite(ms) && ms >= 0) {
            this.curStepMs += ms;
        }
    }

    /** Records PIXI render duration within the current ticker frame. */
    noteRender(ms: number): void {
        if (Number.isFinite(ms) && ms >= 0) {
            this.curRenderMs += ms;
        }
    }

    /** Records the end of a ticker frame. */
    endFrame(tickerMs: number, hidden: boolean): void {
        if (hidden || !Number.isFinite(tickerMs) || tickerMs < 0) {
            return;
        }
        const stepMs = this.curStepMs;
        const renderMs = this.curRenderMs;
        const otherMs = Math.max(0, tickerMs - stepMs - renderMs);
        this.splitFrames++;
        this.tickerSum += tickerMs;
        if (tickerMs > this.tickerMax) this.tickerMax = tickerMs;
        this.stepSum += stepMs;
        if (stepMs > this.stepMax) this.stepMax = stepMs;
        this.renderSum += renderMs;
        if (renderMs > this.renderMax) this.renderMax = renderMs;
        this.otherSum += otherMs;
        if (otherMs > this.otherMax) this.otherMax = otherMs;
        this.prevTickerMs = tickerMs;
        this.prevStepMs = stepMs;
        this.prevRenderMs = renderMs;
    }

    /** Records a long task reported by PerformanceObserver. */
    noteLongTask(startTime: number, durationMs: number): void {
        if (!Number.isFinite(durationMs) || durationMs <= 0) {
            return;
        }
        const endTime = startTime + durationMs;
        this.longTaskCount++;
        this.longTaskSum += durationMs;
        if (durationMs > this.longTaskMax) {
            this.longTaskMax = durationMs;
        }
        for (let i = 0; i < this.stallsKept; i++) {
            const slot = this.stalls[i];
            const overlap = Math.min(slot.endedAt, endTime) - Math.max(slot.startedAt, startTime);
            if (overlap > 0) {
                slot.longTaskMs += overlap;
            }
        }
    }

    /** Records a JS heap reading in megabytes. */
    noteHeapMB(mb: number): void {
        if (!Number.isFinite(mb) || mb < 0) {
            return;
        }
        if (this.heapReadings > 0 && this.heapLast - mb >= HEAP_DROP_MB) {
            this.heapDrops++;
        }
        this.heapReadings++;
        this.heapLast = mb;
        if (mb < this.heapMin) this.heapMin = mb;
        if (mb > this.heapMax) this.heapMax = mb;
    }

    /** Records an entity-count snapshot (values in ENTITY_COUNT_KEYS order). */
    noteCounts(values: ArrayLike<number>): void {
        this.countSamples++;
        for (let i = 0; i < COUNT_KEYS.length; i++) {
            const v = Number.isFinite(values[i]) && values[i] >= 0 ? values[i] : 0;
            this.lastCounts[i] = v;
            this.countSum[i] += v;
            if (v > this.countMax[i]) {
                this.countMax[i] = v;
            }
        }
    }

    summarize(now: number, longTasksSupported: boolean): MeasuredSample {
        const perFrame = (sum: number) =>
            round1(this.splitFrames > 0 ? sum / this.splitFrames : 0);
        const counts = this.countSamples > 0
            ? {
                samples: this.countSamples,
                mean: this.countsRecord(i => round1(this.countSum[i] / this.countSamples)),
                max: this.countsRecord(i => Math.round(this.countMax[i])),
            }
            : null;
        const stalls: Stall[] = [];
        for (let i = 0; i < this.stallsKept; i++) {
            const { startedAt: _s, endedAt: _e, ...stall } = this.stalls[i];
            stalls.push({
                ...stall,
                ms: round1(stall.ms),
                atMs: Math.round(stall.atMs),
                tickerMs: round1(stall.tickerMs),
                stepMs: round1(stall.stepMs),
                renderMs: round1(stall.renderMs),
                longTaskMs: round1(stall.longTaskMs),
            });
        }
        stalls.sort((a, b) => b.ms - a.ms);
        return {
            windowMs: Math.round(Math.max(0, now - this.startedAt)),
            spaceMs: Math.round(this.phaseMs.space),
            landedMs: Math.round(this.phaseMs.landed),
            transitMs: Math.round(this.phaseMs.transit),
            hiddenMs: Math.round(this.hiddenMs),
            frames: this.frameStats(),
            main: {
                tickerMeanMs: perFrame(this.tickerSum),
                tickerMaxMs: round1(this.tickerMax),
                stepMeanMs: perFrame(this.stepSum),
                stepMaxMs: round1(this.stepMax),
                renderMeanMs: perFrame(this.renderSum),
                renderMaxMs: round1(this.renderMax),
                otherMeanMs: perFrame(this.otherSum),
                otherMaxMs: round1(this.otherMax),
            },
            longTasks: longTasksSupported
                ? {
                    count: this.longTaskCount,
                    totalMs: round1(this.longTaskSum),
                    maxMs: round1(this.longTaskMax),
                }
                : null,
            heap: this.heapReadings > 0
                ? {
                    usedMB: round1(this.heapLast),
                    minMB: round1(this.heapMin),
                    maxMB: round1(this.heapMax),
                    drops: this.heapDrops,
                }
                : null,
            counts,
            stalls,
        };
    }

    private recordFrameInterval(dt: number, startedAt: number, endedAt: number): void {
        this.frames++;
        this.frameSum += dt;
        if (dt > this.worst) this.worst = dt;
        if (dt > STALL_MS) {
            this.over100++;
            this.recordStall(dt, startedAt, endedAt);
        }
        if (dt > 1_000) this.over1000++;
        this.hist[histogramBucket(dt)]++;
        if (this.kept < this.times.length) {
            this.times[this.kept++] = dt;
        }
    }

    private recordStall(dt: number, startedAt: number, endedAt: number): void {
        let target: StallSlot;
        if (this.stallsKept < this.stalls.length) {
            target = this.stalls[this.stallsKept++];
        } else {
            // Overwrite the smallest stall if this one is worse.
            let minIndex = 0;
            for (let i = 1; i < this.stalls.length; i++) {
                if (this.stalls[i].ms < this.stalls[minIndex].ms) {
                    minIndex = i;
                }
            }
            if (dt <= this.stalls[minIndex].ms) {
                return;
            }
            target = this.stalls[minIndex];
        }
        target.ms = dt;
        target.atMs = Math.max(0, endedAt - this.startedAt);
        target.startedAt = startedAt;
        target.endedAt = endedAt;
        target.tickerMs = this.prevTickerMs;
        target.stepMs = this.prevStepMs;
        target.renderMs = this.prevRenderMs;
        target.longTaskMs = 0;
        target.ships = Math.round(this.lastCounts[COUNT_INDEX.ships]);
        target.projectiles = Math.round(this.lastCounts[COUNT_INDEX.projectiles]);
        target.missiles = Math.round(this.lastCounts[COUNT_INDEX.missiles]);
        target.beams = Math.round(this.lastCounts[COUNT_INDEX.beams]);
        target.entities = Math.round(this.lastCounts[COUNT_INDEX.entities]);
        target.onScreenEntities = Math.round(this.lastCounts[COUNT_INDEX.onScreenEntities]);
    }

    private frameStats(): FrameStats {
        let p50 = 0;
        let p95 = 0;
        let p99 = 0;
        if (this.kept > 0) {
            const view = this.scratch.subarray(0, this.kept);
            view.set(this.times.subarray(0, this.kept));
            view.sort();
            p50 = nearestRank(view, this.kept, 0.5);
            p95 = nearestRank(view, this.kept, 0.95);
            p99 = nearestRank(view, this.kept, 0.99);
        }
        const visibleMs = this.phaseMs.space + this.phaseMs.landed + this.phaseMs.transit;
        const visibleSeconds = Math.max(1e-3, visibleMs / 1_000);
        return {
            count: this.frames,
            meanMs: round1(this.frames > 0 ? this.frameSum / this.frames : 0),
            p50Ms: round1(p50),
            p95Ms: round1(p95),
            p99Ms: round1(p99),
            maxMs: round1(this.worst),
            over100: this.over100,
            over1000: this.over1000,
            rafPerSecond: round1(this.frames / visibleSeconds),
            hist: Array.from(this.hist),
        };
    }

    private countsRecord(value: (index: number) => number): EntityCounts {
        const record = {} as EntityCounts;
        for (let i = 0; i < COUNT_KEYS.length; i++) {
            record[COUNT_KEYS[i]] = value(i);
        }
        return record;
    }
}
