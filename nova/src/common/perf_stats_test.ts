import 'jasmine';
import { isLeft, isRight } from 'nova_ecs/either';
import {
    FRAME_HISTOGRAM_BUCKETS,
    injectPerfStatsMeta,
    isProductionEnv,
    parsePerfStatsMode,
    PERF_STATS_VERSION,
    PerfSample,
    PerfSampleType,
    perfStatsEnabledFromEnv,
    readPerfStatsMeta,
} from './perf_stats';

function makeSample(overrides: Partial<PerfSample> = {}): PerfSample {
    const hist = new Array<number>(FRAME_HISTOGRAM_BUCKETS).fill(0);
    hist[2] = 60;
    return {
        v: PERF_STATS_VERSION,
        sid: '12345678-1234-4234-8234-123456789abc',
        seq: 0,
        build: 'b12ab5ab',
        windowMs: 12_000,
        spaceMs: 12_000,
        landedMs: 0,
        transitMs: 0,
        hiddenMs: 0,
        system: 'nova:130',
        systemChanges: 0,
        frames: {
            count: 60,
            meanMs: 16.7,
            p50Ms: 16.7,
            p95Ms: 18.0,
            p99Ms: 20.0,
            maxMs: 22.0,
            over100: 0,
            over1000: 0,
            rafPerSecond: 60,
            hist,
        },
        main: {
            tickerMeanMs: 2.5,
            tickerMaxMs: 6.0,
            stepMeanMs: 1.0,
            stepMaxMs: 2.5,
            renderMeanMs: 1.2,
            renderMaxMs: 3.0,
            otherMeanMs: 0.3,
            otherMaxMs: 0.8,
        },
        longTasks: null,
        heap: null,
        counts: null,
        stalls: [],
        env: {
            userAgent: 'TestBrowser/1.0',
            renderer: 'webgpu:test',
            devicePixelRatio: 2,
            canvasWidth: 1920,
            canvasHeight: 1080,
            hardwareConcurrency: 8,
            deviceMemoryGB: 8,
        },
        ...overrides,
    };
}

describe('perf_stats schema and gating', () => {
    it('hard-disables telemetry in production regardless of NOVA_PERF_STATS', () => {
        expect(isProductionEnv({ NODE_ENV: 'production' })).toBeTrue();
        expect(isProductionEnv({ NODE_ENV: ' Production ' })).toBeTrue();
        expect(isProductionEnv({ NODE_ENV: 'development' })).toBeFalse();
        expect(perfStatsEnabledFromEnv({ NODE_ENV: 'production' })).toBeFalse();
        expect(perfStatsEnabledFromEnv({ NODE_ENV: ' Production ', NOVA_PERF_STATS: 'stdout' })).toBeFalse();
        expect(perfStatsEnabledFromEnv({ NODE_ENV: 'production', NOVA_PERF_STATS: 'stdout' })).toBeFalse();
        expect(perfStatsEnabledFromEnv({ NODE_ENV: 'production', NOVA_PERF_STATS: 'file' })).toBeFalse();
        expect(perfStatsEnabledFromEnv({ NODE_ENV: 'production', NOVA_PERF_STATS: 'both' })).toBeFalse();
    });

    it('supports dev sink modes and explicit opt-out including empty string', () => {
        expect(parsePerfStatsMode(undefined)).toBe('file');
        expect(parsePerfStatsMode('')).toBe('off');
        expect(parsePerfStatsMode('   ')).toBe('off');
        expect(parsePerfStatsMode('stdout')).toBe('stdout');
        expect(parsePerfStatsMode('both')).toBe('both');
        expect(parsePerfStatsMode('0')).toBe('off');
        expect(parsePerfStatsMode('off')).toBe('off');
        expect(parsePerfStatsMode('false')).toBe('off');
        expect(perfStatsEnabledFromEnv({ NODE_ENV: 'development' })).toBeTrue();
        expect(perfStatsEnabledFromEnv({ NODE_ENV: 'development', NOVA_PERF_STATS: '' })).toBeFalse();
        expect(perfStatsEnabledFromEnv({ NODE_ENV: 'development', NOVA_PERF_STATS: 'stdout' })).toBeTrue();
        expect(perfStatsEnabledFromEnv({ NODE_ENV: 'development', NOVA_PERF_STATS: '0' })).toBeFalse();
        expect(perfStatsEnabledFromEnv({ NODE_ENV: 'development', NOVA_PERF_STATS: 'off' })).toBeFalse();
    });

    it('injects and reads nova-perf-stats meta tag safely (fail closed)', () => {
        const html = '<!doctype html><html><head><title>Nova</title></head><body></body></html>';
        const onHtml = injectPerfStatsMeta(html, true);
        expect(onHtml).toContain('<meta name="nova-perf-stats" content="on">');
        const offHtml = injectPerfStatsMeta(onHtml, false);
        expect(offHtml).toContain('<meta name="nova-perf-stats" content="off">');
        expect(offHtml).not.toContain('content="on"');

        // Unquoted meta attribute is also replaced cleanly
        const unquoted = '<html><head><meta name=nova-perf-stats content=on></head></html>';
        const replacedUnquoted = injectPerfStatsMeta(unquoted, false);
        expect(replacedUnquoted).toContain('<meta name="nova-perf-stats" content="off">');
        expect(replacedUnquoted).not.toContain('content=on');

        // Minimal fixture without <head> is untouched
        expect(injectPerfStatsMeta('<script src="browser_bundle.js"></script>', true))
            .toBe('<script src="browser_bundle.js"></script>');

        const docWith = (value: string | null) => ({
            querySelector: () => (value === null ? null : { getAttribute: () => value }),
        });
        expect(readPerfStatsMeta(docWith('on'))).toBeTrue();
        expect(readPerfStatsMeta(docWith('off'))).toBeFalse();
        expect(readPerfStatsMeta(docWith('unknown'))).toBeFalse();
        expect(readPerfStatsMeta(docWith(null))).toBeFalse();
        expect(readPerfStatsMeta(undefined)).toBeFalse();
    });

    it('accepts a valid sample and strips unknown PII keys', () => {
        const raw = {
            ...makeSample(),
            pilotName: 'Commander ShouldBeStripped',
            ip: '127.0.0.1',
            token: 'secret-token',
        };
        const decoded = PerfSampleType.decode(raw);
        expect(isRight(decoded)).toBeTrue();
        if (isRight(decoded)) {
            const keys = Object.keys(decoded.right);
            expect(keys).not.toContain('pilotName');
            expect(keys).not.toContain('ip');
            expect(keys).not.toContain('token');
        }
    });

    it('rejects out-of-bounds, non-finite, malformed, and wrong-length fields', () => {
        expect(isLeft(PerfSampleType.decode(makeSample({ v: 99 as 1 })))).toBeTrue();
        expect(isLeft(PerfSampleType.decode(makeSample({ sid: 'bad' })))).toBeTrue();
        expect(isLeft(PerfSampleType.decode(makeSample({ build: 'x'.repeat(121) })))).toBeTrue();
        expect(isLeft(PerfSampleType.decode(makeSample({
            frames: { ...makeSample().frames, meanMs: Number.NaN },
        })))).toBeTrue();
        expect(isLeft(PerfSampleType.decode(makeSample({
            frames: { ...makeSample().frames, hist: [1, 2, 3] },
        })))).toBeTrue();
        expect(isLeft(PerfSampleType.decode(makeSample({
            stalls: Array.from({ length: 9 }, () => ({
                ms: 150, atMs: 1000, tickerMs: 10, stepMs: 4, renderMs: 5, longTaskMs: 0,
                ships: 1, projectiles: 0, missiles: 0, beams: 0, entities: 10, onScreenEntities: 5,
            })),
        })))).toBeTrue();
    });
});
