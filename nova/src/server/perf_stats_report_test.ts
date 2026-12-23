import 'jasmine';
import { FRAME_HISTOGRAM_BUCKETS, PERF_STATS_LOG_TYPE, PERF_STATS_VERSION, PerfSample } from '../common/perf_stats';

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
            count: 60, meanMs: 16.7, p50Ms: 16.7, p95Ms: 18, p99Ms: 20, maxMs: 22,
            over100: 0, over1000: 0, rafPerSecond: 60, hist,
        },
        main: {
            tickerMeanMs: 2.5, tickerMaxMs: 6, stepMeanMs: 1, stepMaxMs: 2.5,
            renderMeanMs: 1.2, renderMaxMs: 3, otherMeanMs: 0.3, otherMaxMs: 0.8,
        },
        longTasks: null,
        heap: null,
        counts: null,
        stalls: [],
        env: {
            userAgent: 'TestBrowser/1.0', renderer: 'webgpu:test', devicePixelRatio: 2,
            canvasWidth: 1920, canvasHeight: 1080, hardwareConcurrency: 8, deviceMemoryGB: 8,
        },
        ...overrides,
    };
}
import { buildPerfReport, formatPerfReport, parsePerfStats } from './perf_stats_report';

describe('perf_stats_report', () => {
    it('parses JSONL records, bare samples, and Cloud Logging arrays while skipping junk', () => {
        const s1 = makeSample({ sid: '11111111-1111-4111-8111-111111111111', build: 'abc1234' });
        const s2 = makeSample({ sid: '22222222-2222-4222-8222-222222222222', build: 'abc1234' });
        const jsonl = [
            JSON.stringify({
                severity: 'INFO',
                message: 'novajs perf_stats',
                logType: PERF_STATS_LOG_TYPE,
                receivedAt: '2026-12-23T10:00:00.000Z',
                sample: s1,
            }),
            '{not valid json',
            JSON.stringify({ unrelated: true }),
            JSON.stringify(s2),
        ].join('\n');

        const parsed = parsePerfStats(jsonl);
        expect(parsed.samples.length).toBe(2);
        expect(parsed.skipped).toBe(2);

        const cloudArray = JSON.stringify([
            {
                timestamp: '2026-12-23T11:00:00.000Z',
                jsonPayload: {
                    logType: PERF_STATS_LOG_TYPE,
                    sample: s1,
                },
            },
        ]);
        const fromArray = parsePerfStats(cloudArray);
        expect(fromArray.samples.length).toBe(1);
        expect(fromArray.samples[0].receivedAt).toBe('2026-12-23T11:00:00.000Z');
    });

    it('aggregates builds, sessions, histogram quantiles, and worst stalls', () => {
        const histA = new Array<number>(FRAME_HISTOGRAM_BUCKETS).fill(0);
        histA[2] = 90; // <= 17.5ms
        histA[7] = 10; // <= 250ms
        const sA = makeSample({
            sid: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
            build: 'build-a',
            frames: {
                count: 100,
                meanMs: 25,
                p50Ms: 16.7,
                p95Ms: 200,
                p99Ms: 220,
                maxMs: 420,
                over100: 1,
                over1000: 0,
                rafPerSecond: 40,
                hist: histA,
            },
            stalls: [{
                ms: 420,
                atMs: 5000,
                tickerMs: 20,
                stepMs: 8,
                renderMs: 10,
                longTaskMs: 120,
                ships: 10,
                projectiles: 20,
                missiles: 5,
                beams: 1,
                entities: 60,
                onScreenEntities: 30,
            }],
        });

        const parsed = parsePerfStats(JSON.stringify({
            logType: PERF_STATS_LOG_TYPE,
            receivedAt: '2026-12-23T12:00:00.000Z',
            sample: sA,
        }));
        const report = buildPerfReport(parsed.samples, parsed.skipped, 10);
        expect(report.totalSamples).toBe(1);
        expect(report.totalSessions).toBe(1);
        expect(report.builds[0].frames.p50BucketMs).toBe(17.5);
        expect(report.builds[0].frames.p95BucketMs).toBe(250);
        expect(report.stalls.length).toBe(1);
        expect(report.stalls[0].unaccountedMs).toBe(300);

        const text = formatPerfReport(report);
        expect(text).toContain('build-a');
        expect(text).toContain('Worst stalls (>100ms)');
    });

    it('caps jsonPayload unwrapping depth and strips ANSI/control characters', () => {
        const s = makeSample({
            build: 'safe\x1b[31mRED\x1b[0m\x1b]0;title\x07\nline2',
            env: {
                ...makeSample().env,
                renderer: 'gpu\x1b[2J\rclear',
            },
        });
        let nested: unknown = { logType: PERF_STATS_LOG_TYPE, sample: s };
        for (let i = 0; i < 8; i++) {
            nested = { jsonPayload: nested };
        }
        const deepParsed = parsePerfStats(JSON.stringify(nested));
        expect(deepParsed.samples.length).toBe(0);
        expect(deepParsed.skipped).toBe(1);

        const parsed = parsePerfStats(JSON.stringify({
            logType: PERF_STATS_LOG_TYPE,
            receivedAt: '2026-12-23T12:00:00.000Z',
            sample: s,
        }));
        const formatted = formatPerfReport(buildPerfReport(parsed.samples, 0, 5));
        expect(formatted).not.toContain('\x1b');
        expect(formatted).not.toContain('\x07');
        expect(formatted).not.toContain('\r');
        expect(formatted).toContain('safeRED line2');
        expect(formatted).toContain('gpu clear');
    });
});
