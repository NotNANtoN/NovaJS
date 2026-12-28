import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { emptyResponse, fileResponse, HttpApp, textResponse } from './http_app';
import {
    DEFAULT_HTTP_LIMIT_OPTIONS,
    HTTP_LIMIT_HEALTH_PATH,
    HttpLimiter,
    HttpLimitOptions,
    setupHttpLimiter,
} from './http_limiter';

function options(overrides: Partial<HttpLimitOptions> = {}): HttpLimitOptions {
    return {
        ...DEFAULT_HTTP_LIMIT_OPTIONS,
        ...overrides,
    };
}

async function withServer(
    app: HttpApp,
    test: (baseUrl: string) => Promise<void>,
): Promise<void> {
    const server = app.listen(0, { hostname: '127.0.0.1' });
    try {
        await test(`http://127.0.0.1:${server.port}`);
    } finally {
        server.stop(true);
    }
}

describe('HTTP limiter', () => {
    it('allows the measured 215-request cold session burst', () => {
        const limiter = new HttpLimiter(DEFAULT_HTTP_LIMIT_OPTIONS);

        for (let request = 0; request < 215; request++) {
            expect(limiter.check('player', 0).allowed).toBeTrue();
        }
    });

    it('rejects a sustained request flood', () => {
        const limiter = new HttpLimiter(options({
            requestLimit: 3,
            requestWindowMs: 1_000,
        }));

        expect(limiter.check('bot', 0).allowed).toBeTrue();
        expect(limiter.check('bot', 0).allowed).toBeTrue();
        expect(limiter.check('bot', 0).allowed).toBeTrue();
        const rejected = limiter.check('bot', 0);

        expect(rejected.allowed).toBeFalse();
        expect(rejected.retryAfterSeconds).toBe(1);
    });

    it('rejects after the byte budget is exhausted', () => {
        const limiter = new HttpLimiter(options({
            byteLimit: 10,
            byteWindowMs: 1_000,
        }));

        expect(limiter.check('bot', 0).allowed).toBeTrue();
        limiter.recordBytes('bot', 11, 0);

        expect(limiter.check('bot', 0).allowed).toBeFalse();
    });

    it('refills request and byte budgets as the window rolls', () => {
        const limiter = new HttpLimiter(options({
            requestLimit: 2,
            requestWindowMs: 100,
            byteLimit: 10,
            byteWindowMs: 100,
        }));

        expect(limiter.check('player', 0).allowed).toBeTrue();
        expect(limiter.check('player', 0).allowed).toBeTrue();
        limiter.recordBytes('player', 11, 0);
        expect(limiter.check('player', 0).allowed).toBeFalse();

        expect(limiter.check('player', 102).allowed).toBeTrue();
    });

    it('evicts stale client entries', () => {
        const limiter = new HttpLimiter(options({
            clientTtlMs: 100,
            cleanupIntervalMs: 10,
        }));

        limiter.check('old', 0);
        expect(limiter.trackedClients).toBe(1);
        limiter.check('new', 101);

        expect(limiter.trackedClients).toBe(1);
    });

    it('caps tracked clients and rejects an untracked client', () => {
        const limiter = new HttpLimiter(options({
            maxClients: 2,
        }));

        expect(limiter.check('one', 0).allowed).toBeTrue();
        expect(limiter.check('two', 0).allowed).toBeTrue();
        expect(limiter.check('three', 0).allowed).toBeFalse();
        expect(limiter.trackedClients).toBe(2);
    });

    it('never limits the deployment health path', async () => {
        const app = new HttpApp();
        setupHttpLimiter(app, {
            NOVA_HTTP_RATE_LIMIT_REQUESTS: '1',
        }, () => 0);
        app.get(HTTP_LIMIT_HEALTH_PATH, () => emptyResponse(204));
        app.get('/limited', () => textResponse('ok'));

        await withServer(app, async baseUrl => {
            expect((await fetch(baseUrl + HTTP_LIMIT_HEALTH_PATH)).status)
                .toBe(204);
            expect((await fetch(baseUrl + HTTP_LIMIT_HEALTH_PATH)).status)
                .toBe(204);
            expect((await fetch(baseUrl + '/limited')).status).toBe(200);
            const rejected = await fetch(baseUrl + '/limited');
            expect(rejected.status).toBe(429);
            expect(rejected.headers.get('retry-after')).toBe('60');
            expect(await rejected.text()).toBe('Too many requests\n');
        });
    });

    it('replaces an over-budget response with a small 429', async () => {
        const app = new HttpApp();
        setupHttpLimiter(app, {
            NOVA_HTTP_BYTE_LIMIT_BYTES: '6',
        }, () => 0);
        app.get('/asset', () => textResponse('data'));

        await withServer(app, async baseUrl => {
            expect(await (await fetch(baseUrl + '/asset')).text())
                .toBe('data');
            const rejected = await fetch(baseUrl + '/asset');

            expect(rejected.status).toBe(429);
            expect(await rejected.text()).toBe('Too many requests\n');
        });
    });

    it('rejects an over-budget streamed asset before sending it', async () => {
        const directory = await fs.mkdtemp(
            path.join(os.tmpdir(), 'novajs-http-limiter-'));
        const assetPath = path.join(directory, 'asset.bin');
        await fs.writeFile(assetPath, 'large asset');
        const app = new HttpApp();
        setupHttpLimiter(app, {
            NOVA_HTTP_BYTE_LIMIT_BYTES: '6',
        }, () => 0);
        app.get('/asset.bin', async () => (await fileResponse(assetPath)) ?? textResponse('Not found', 404));

        try {
            await withServer(app, async baseUrl => {
                const response = await fetch(baseUrl + '/asset.bin', {
                    headers: { 'Accept-Encoding': 'identity' },
                });

                expect(response.status).toBe(429);
                expect(await response.text())
                    .toBe('Too many requests\n');
            });
        } finally {
            await fs.rm(directory, { recursive: true, force: true });
        }
    });

    it('attributes clients to Caddy forwarded addresses', async () => {
        const app = new HttpApp();
        setupHttpLimiter(app);
        app.get('/ip', ctx => textResponse(ctx.ip));

        await withServer(app, async baseUrl => {
            const response = await fetch(baseUrl + '/ip', {
                headers: {
                    'X-Forwarded-For':
                        '198.51.100.8, 203.0.113.9',
                },
            });

            expect(await response.text()).toBe('203.0.113.9');
        });
    });
});
