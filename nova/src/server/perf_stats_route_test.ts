import 'jasmine';
import { mkdtemp, readdir, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { MockGameData } from 'novadatainterface/MockGameData';
import { HttpApp } from './http_app';
import { PlayerStore } from './player_store';
import { FRAME_HISTOGRAM_BUCKETS, PERF_STATS_LOG_TYPE, PERF_STATS_PATH, PERF_STATS_VERSION, PerfSample } from '../common/perf_stats';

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
import {
    FilePerfStatsSink,
    installPerfStats,
    PerfStatsRateLimiter,
    PerfStatsRecord,
    PerfStatsSink,
    StdoutPerfStatsSink,
} from './perf_stats_route';
import { setupRoutes } from './setupRoutes';

async function withServer(app: HttpApp, fn: (baseUrl: string) => Promise<void>): Promise<void> {
    const server = app.listen(0, { hostname: '127.0.0.1' });
    try {
        await fn(`http://127.0.0.1:${server.port}`);
    } finally {
        server.stop(true);
    }
}

describe('perf_stats_route', () => {
    it('accepts valid samples (204), strips unknown keys, and rejects invalid/oversized payloads', async () => {
        const records: PerfStatsRecord[] = [];
        const sink: PerfStatsSink = { write: r => records.push(r) };
        const app = new HttpApp();
        installPerfStats(app, {
            enabled: true,
            env: { NODE_ENV: 'development' },
            defaultDir: '/unused',
            sink,
            now: () => new Date('2026-12-23T12:00:00.000Z'),
        });

        await withServer(app, async baseUrl => {
            const ok = await fetch(`${baseUrl}${PERF_STATS_PATH}`, {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ ...makeSample(), secret: 'drop-me' }),
            });
            expect(ok.status).toBe(204);
            expect(records.length).toBe(1);
            expect(records[0].logType).toBe(PERF_STATS_LOG_TYPE);
            expect(records[0].receivedAt).toBe('2026-12-23T12:00:00.000Z');
            expect(Object.keys(records[0].sample)).not.toContain('secret');

            const bad = await fetch(`${baseUrl}${PERF_STATS_PATH}`, {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ nope: true }),
            });
            expect(bad.status).toBe(400);

            const tooLarge = await fetch(`${baseUrl}${PERF_STATS_PATH}`, {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ padding: 'x'.repeat(20_000) }),
            });
            expect(tooLarge.status).toBe(413);

            // Streamed chunked upload without Content-Length must also enforce the 16 KB cap.
            const stream = new ReadableStream({
                start(controller) {
                    controller.enqueue(new TextEncoder().encode('{"padding":"'));
                    for (let i = 0; i < 20; i++) {
                        controller.enqueue(new TextEncoder().encode('x'.repeat(1024)));
                    }
                    controller.enqueue(new TextEncoder().encode('"}'));
                    controller.close();
                },
            });
            const chunkedTooLarge = await fetch(`${baseUrl}${PERF_STATS_PATH}`, {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: stream,
            });
            expect(chunkedTooLarge.status).toBe(413);
        });
    });

    it('rate-limits per IP and per session, and evicts oldest session instead of locking out', () => {
        const limiter = new PerfStatsRateLimiter({
            globalBurst: 10,
            globalRefillMs: 1_000,
            ipBurst: 2,
            ipRefillMs: 2_000,
            sessionBurst: 2,
            sessionRefillMs: 4_000,
            maxSessions: 2,
            maxIps: 2,
            sessionIdleMs: 10_000,
            pruneCooldownMs: 30_000,
        });
        expect(limiter.allowIp('10.0.0.1', 0)).toBeTrue();
        expect(limiter.allowIp('10.0.0.1', 0)).toBeTrue();
        expect(limiter.allowIp('10.0.0.1', 0)).toBeFalse();
        expect(limiter.allowIp('10.0.0.1', 2_000)).toBeTrue();

        expect(limiter.allowSession('session-0001', 0)).toBeTrue();
        expect(limiter.allowSession('session-0001', 0)).toBeTrue();
        expect(limiter.allowSession('session-0001', 0)).toBeFalse();
        expect(limiter.allowSession('session-0001', 4_000)).toBeTrue();

        // Fill capacity and verify oldest session is evicted rather than rejecting new sessions
        expect(limiter.allowSession('session-0002', 4_100)).toBeTrue();
        expect(limiter.allowSession('session-0003', 4_200)).toBeTrue();
        expect(limiter.sessionCount).toBe(2);
    });

    it('writes JSONL files lazily, enforces byte caps, rejects symlinks, and bounds queue depth', async () => {
        const dir = await mkdtemp(join(tmpdir(), 'novajs-perf-sink-'));
        try {
            const warnings: string[] = [];
            const sink = new FilePerfStatsSink(dir, 1_500, 10_000, m => warnings.push(m));
            const record: PerfStatsRecord = {
                severity: 'INFO',
                message: 'novajs perf_stats',
                logType: PERF_STATS_LOG_TYPE,
                receivedAt: '2026-12-23T01:02:03.000Z',
                sample: makeSample(),
            };
            sink.write(record);
            sink.write(record);
            sink.write(record);
            sink.write(record);
            await sink.flushed();

            const files = await readdir(dir);
            expect(files).toEqual(['2026-12-23.jsonl']);
            const lines = (await readFile(join(dir, '2026-12-23.jsonl'), 'utf8')).trim().split('\n');
            expect(lines.length).toBeGreaterThanOrEqual(1);
            expect(lines.length).toBeLessThan(4);
            expect(warnings.length).toBe(1);

            // Invalid date stamp dropped
            const invalidWarnings: string[] = [];
            const invalidSink = new FilePerfStatsSink(dir, 100_000, 100_000, m => invalidWarnings.push(m));
            invalidSink.write({ ...record, receivedAt: '../escape!' });
            await invalidSink.flushed();
            expect(invalidWarnings.some(w => w.includes('invalid date stamp'))).toBeTrue();

            // Pending queue backpressure
            const bpWarnings: string[] = [];
            const bpSink = new FilePerfStatsSink(dir, 100_000, 100_000, m => bpWarnings.push(m), 1);
            bpSink.write({ ...record, receivedAt: '2026-12-24T00:00:00.000Z' });
            bpSink.write({ ...record, receivedAt: '2026-12-24T00:00:00.000Z' });
            bpSink.write({ ...record, receivedAt: '2026-12-24T00:00:00.000Z' });
            await bpSink.flushed();
            expect(bpWarnings.some(w => w.includes('pending write queue full'))).toBeTrue();

            // Symlink rejection via O_NOFOLLOW
            const victim = join(dir, 'victim.txt');
            await writeFile(victim, 'original');
            await symlink(victim, join(dir, '2026-12-25.jsonl'));
            const symWarnings: string[] = [];
            const symSink = new FilePerfStatsSink(dir, 100_000, 100_000, m => symWarnings.push(m));
            symSink.write({ ...record, receivedAt: '2026-12-25T00:00:00.000Z' });
            await symSink.flushed();
            expect(await readFile(victim, 'utf8')).toBe('original');
            expect(symWarnings.length).toBeGreaterThanOrEqual(1);
        } finally {
            await rm(dir, { recursive: true, force: true });
        }
    });

    it('reports accurate disabled status when turned off by caller', () => {
        const app = new HttpApp();
        const status = installPerfStats(app, {
            enabled: false,
            env: { NODE_ENV: 'development' },
            defaultDir: '/unused',
        });
        expect(status).toBe('off (disabled by caller)');
    });

    it('emits JSONL lines to stdout sink', () => {
        const lines: string[] = [];
        const sink = new StdoutPerfStatsSink(line => lines.push(line));
        sink.write({
            severity: 'INFO',
            message: 'novajs perf_stats',
            logType: PERF_STATS_LOG_TYPE,
            receivedAt: '2026-12-23T00:00:00.000Z',
            sample: makeSample(),
        });
        expect(lines.length).toBe(1);
        expect(lines[0].endsWith('\n')).toBeTrue();
        expect(JSON.parse(lines[0]).logType).toBe(PERF_STATS_LOG_TYPE);
    });

    it('hard-disables /perf_stats (404, meta=off, no dir created) in NODE_ENV=production even with playerStore', async () => {
        const dir = await mkdtemp(join(tmpdir(), 'novajs-perf-prod-'));
        const perfDir = join(dir, 'perf_stats');
        const htmlPath = join(dir, 'index.html');
        const bundlePath = join(dir, 'browser_bundle.js');
        const mapPath = join(dir, 'browser_bundle.js.map');
        await writeFile(htmlPath, '<html><head><title>Nova</title></head><body><script src="browser_bundle.js"></script></body></html>');
        await writeFile(bundlePath, 'console.log(1);');
        await writeFile(mapPath, '{}');

        try {
            const store = new PlayerStore(join(dir, 'players.json'));
            await store.ready;

            // Production mode with playerStore: must return 404 (not 413/400 from global 10mb parser)
            const prodApp = new HttpApp();
            setupRoutes(
                new MockGameData(),
                prodApp,
                htmlPath,
                bundlePath,
                mapPath,
                '/dev/null',
                undefined,
                store,
                {},
                { env: { NODE_ENV: 'production', NOVA_PERF_STATS: 'stdout' }, defaultDir: perfDir },
            );
            await withServer(prodApp, async baseUrl => {
                const page = await fetch(`${baseUrl}/`);
                const html = await page.text();
                expect(html).toContain('<meta name="nova-perf-stats" content="off">');

                const post = await fetch(`${baseUrl}${PERF_STATS_PATH}`, {
                    method: 'POST',
                    headers: { 'Content-Type': 'application/json' },
                    body: JSON.stringify(makeSample()),
                });
                expect(post.status).toBe(404);

                // Malformed JSON must still 404 immediately rather than triggering global express.json error
                const malformed = await fetch(`${baseUrl}${PERF_STATS_PATH}`, {
                    method: 'POST',
                    headers: { 'Content-Type': 'application/json' },
                    body: '{bad json',
                });
                expect(malformed.status).toBe(404);
            });
            const entries = await readdir(dir);
            expect(entries).not.toContain('perf_stats');

            // Dev mode with playerStore: must enforce 16 KB limit (413), not global 10 MB parser
            const devApp = new HttpApp();
            setupRoutes(
                new MockGameData(),
                devApp,
                htmlPath,
                bundlePath,
                mapPath,
                '/dev/null',
                undefined,
                store,
                {},
                { env: { NODE_ENV: 'development', NOVA_PERF_STATS: 'file' }, defaultDir: perfDir },
            );
            await withServer(devApp, async baseUrl => {
                const oversized = await fetch(`${baseUrl}${PERF_STATS_PATH}`, {
                    method: 'POST',
                    headers: { 'Content-Type': 'application/json' },
                    body: JSON.stringify({ padding: 'x'.repeat(20_000) }),
                });
                expect(oversized.status).toBe(413);
            });
        } finally {
            await rm(dir, { recursive: true, force: true });
        }
    });
});
