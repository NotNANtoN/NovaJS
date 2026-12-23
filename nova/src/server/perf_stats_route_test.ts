import 'jasmine';
import express from 'express';
import { Server } from 'node:http';
import { mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { MockGameData } from 'novadatainterface/MockGameData';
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

async function withServer(app: express.Express, fn: (baseUrl: string) => Promise<void>): Promise<void> {
    let server: Server;
    await new Promise<void>(resolve => {
        server = app.listen(0, '127.0.0.1', () => resolve());
    });
    try {
        const addr = server!.address();
        if (!addr || typeof addr === 'string') {
            throw new Error('Expected TCP address');
        }
        await fn(`http://127.0.0.1:${addr.port}`);
    } finally {
        await new Promise<void>((resolve, reject) =>
            server!.close(err => (err ? reject(err) : resolve())));
    }
}

describe('perf_stats_route', () => {
    it('accepts valid samples (204), strips unknown keys, and rejects invalid/oversized payloads', async () => {
        const records: PerfStatsRecord[] = [];
        const sink: PerfStatsSink = { write: r => records.push(r) };
        const app = express();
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
        });
    });

    it('rate-limits per session and globally', () => {
        const limiter = new PerfStatsRateLimiter({
            globalBurst: 2,
            globalRefillMs: 1_000,
            sessionBurst: 2,
            sessionRefillMs: 4_000,
            maxSessions: 10,
            sessionIdleMs: 10_000,
        });
        expect(limiter.allowAny(0)).toBeTrue();
        expect(limiter.allowAny(0)).toBeTrue();
        expect(limiter.allowAny(0)).toBeFalse();
        expect(limiter.allowAny(1_000)).toBeTrue();

        expect(limiter.allowSession('session-0001', 0)).toBeTrue();
        expect(limiter.allowSession('session-0001', 0)).toBeTrue();
        expect(limiter.allowSession('session-0001', 0)).toBeFalse();
        expect(limiter.allowSession('session-0001', 4_000)).toBeTrue();
    });

    it('writes JSONL files lazily and enforces byte caps', async () => {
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
        } finally {
            await rm(dir, { recursive: true, force: true });
        }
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

    it('hard-disables /perf_stats (404, meta=off, no dir created) in NODE_ENV=production', async () => {
        const dir = await mkdtemp(join(tmpdir(), 'novajs-perf-prod-'));
        const perfDir = join(dir, 'perf_stats');
        const htmlPath = join(dir, 'index.html');
        const bundlePath = join(dir, 'browser_bundle.js');
        const mapPath = join(dir, 'browser_bundle.js.map');
        await writeFile(htmlPath, '<html><head><title>Nova</title></head><body><script src="browser_bundle.js"></script></body></html>');
        await writeFile(bundlePath, 'console.log(1);');
        await writeFile(mapPath, '{}');

        try {
            const app = express();
            setupRoutes(
                new MockGameData(),
                app,
                htmlPath,
                bundlePath,
                mapPath,
                '/dev/null',
                undefined,
                undefined,
                {},
                { env: { NODE_ENV: 'production', NOVA_PERF_STATS: 'stdout' }, defaultDir: perfDir },
            );
            await withServer(app, async baseUrl => {
                const page = await fetch(`${baseUrl}/`);
                const html = await page.text();
                expect(html).toContain('<meta name="nova-perf-stats" content="off">');

                const post = await fetch(`${baseUrl}${PERF_STATS_PATH}`, {
                    method: 'POST',
                    headers: { 'Content-Type': 'application/json' },
                    body: JSON.stringify(makeSample()),
                });
                expect(post.status).toBe(404);
            });
            const entries = await readdir(dir);
            expect(entries).not.toContain('perf_stats');
        } finally {
            await rm(dir, { recursive: true, force: true });
        }
    });
});
