import express, { Express, NextFunction, Request, Response } from 'express';
import { isLeft } from 'nova_ecs/either';
import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import {
    parsePerfStatsMode,
    PERF_STATS_LOG_TYPE,
    PERF_STATS_MAX_BODY_BYTES,
    PERF_STATS_PATH,
    PerfSample,
    PerfSampleType,
} from '../common/perf_stats';

/**
 * Server-side endpoint and sinks for development-only client performance
 * telemetry.
 *
 * Strictly disabled in production (`NODE_ENV === 'production'`): no sink is
 * created, nothing is written to disk or stdout, and `POST /perf_stats`
 * explicitly answers `404` before reading the request body.
 *
 * Privacy: only the validated sample and arrival timestamp are stored — no IP
 * address, headers, cookies, pilot name, or auth token.
 */

export interface PerfStatsRecord {
    severity: 'INFO';
    message: 'novajs perf_stats';
    logType: typeof PERF_STATS_LOG_TYPE;
    receivedAt: string;
    sample: PerfSample;
}

export function perfStatsRecord(sample: PerfSample, receivedAt: Date): PerfStatsRecord {
    return {
        severity: 'INFO',
        message: 'novajs perf_stats',
        logType: PERF_STATS_LOG_TYPE,
        receivedAt: receivedAt.toISOString(),
        sample,
    };
}

export interface PerfStatsSink {
    write(record: PerfStatsRecord): void;
}

export class StdoutPerfStatsSink implements PerfStatsSink {
    constructor(
        private readonly out: (line: string) => void = line => {
            process.stdout.write(line);
        },
    ) {}

    write(record: PerfStatsRecord): void {
        this.out(JSON.stringify(record) + '\n');
    }
}

export class MultiPerfStatsSink implements PerfStatsSink {
    constructor(private readonly sinks: readonly PerfStatsSink[]) {}

    write(record: PerfStatsRecord): void {
        for (const sink of this.sinks) {
            sink.write(record);
        }
    }
}

const DEFAULT_MAX_DAY_FILE_BYTES = 256 * 1024 * 1024;
const DEFAULT_MAX_TOTAL_BYTES = 1024 * 1024 * 1024;

/**
 * Appends each record as a JSONL line to `<dir>/<UTC YYYY-MM-DD>.jsonl`.
 * Writes are serialized in arrival order and bounded by per-day and lifetime
 * byte caps; the directory is created lazily on the first write.
 */
export class FilePerfStatsSink implements PerfStatsSink {
    private queue: Promise<void> = Promise.resolve();
    private madeDir = false;
    private written = 0;
    private readonly dayBytes = new Map<string, number>();
    private warnedFull = false;

    constructor(
        private readonly dir: string,
        private readonly maxDayFileBytes = DEFAULT_MAX_DAY_FILE_BYTES,
        private readonly maxTotalBytes = DEFAULT_MAX_TOTAL_BYTES,
        private readonly warn: (message: string) => void = console.warn,
    ) {}

    write(record: PerfStatsRecord): void {
        const line = JSON.stringify(record) + '\n';
        const day = record.receivedAt.slice(0, 10);
        const bytes = Buffer.byteLength(line);
        const dayTotal = (this.dayBytes.get(day) ?? 0) + bytes;
        if (dayTotal > this.maxDayFileBytes || this.written + bytes > this.maxTotalBytes) {
            if (!this.warnedFull) {
                this.warnedFull = true;
                this.warn('perf_stats: byte cap reached; dropping samples');
            }
            return;
        }
        this.dayBytes.set(day, dayTotal);
        this.written += bytes;
        this.queue = this.queue
            .then(async () => {
                if (!this.madeDir) {
                    await fs.mkdir(this.dir, { recursive: true });
                    this.madeDir = true;
                }
                await fs.appendFile(path.join(this.dir, `${day}.jsonl`), line);
            })
            .catch(err => {
                this.warn(`perf_stats: failed to write a sample: ${String(err)}`);
            });
    }

    /** Resolves once all queued writes have settled. */
    flushed(): Promise<void> {
        return this.queue;
    }
}

export function perfStatsSinkFromEnv(
    env: Record<string, string | undefined>,
    defaultDir: string,
): { sink: PerfStatsSink; description: string } {
    const mode = parsePerfStatsMode(env.NOVA_PERF_STATS);
    const dir = env.NOVA_PERF_STATS_DIR?.trim() || defaultDir;
    if (mode === 'stdout') {
        return { sink: new StdoutPerfStatsSink(), description: 'stdout (JSONL)' };
    }
    if (mode === 'both') {
        return {
            sink: new MultiPerfStatsSink([new FilePerfStatsSink(dir), new StdoutPerfStatsSink()]),
            description: `file (${dir}) + stdout`,
        };
    }
    return { sink: new FilePerfStatsSink(dir), description: `file (${dir})` };
}

// ── Rate limiter ──────────────────────────────────────────────────────

interface TokenBucket {
    tokens: number;
    updated: number;
}

export interface PerfStatsRateLimits {
    globalBurst: number;
    globalRefillMs: number;
    sessionBurst: number;
    sessionRefillMs: number;
    maxSessions: number;
    sessionIdleMs: number;
}

export const DEFAULT_PERF_STATS_LIMITS: PerfStatsRateLimits = {
    globalBurst: 100,
    globalRefillMs: 50, // 20 req/s
    sessionBurst: 6,
    sessionRefillMs: 4_000, // 1 req / 4 s
    maxSessions: 10_000,
    sessionIdleMs: 10 * 60_000,
};

function takeToken(bucket: TokenBucket, now: number, burst: number, refillMs: number): boolean {
    const elapsed = Math.max(0, now - bucket.updated);
    bucket.tokens = Math.min(burst, bucket.tokens + elapsed / refillMs);
    bucket.updated = now;
    if (bucket.tokens < 1) {
        return false;
    }
    bucket.tokens -= 1;
    return true;
}

export class PerfStatsRateLimiter {
    private readonly global: TokenBucket;
    private readonly sessions = new Map<string, TokenBucket>();

    constructor(private readonly limits: PerfStatsRateLimits = DEFAULT_PERF_STATS_LIMITS) {
        this.global = { tokens: limits.globalBurst, updated: 0 };
    }

    allowAny(now: number): boolean {
        return takeToken(this.global, now, this.limits.globalBurst, this.limits.globalRefillMs);
    }

    allowSession(sid: string, now: number): boolean {
        let bucket = this.sessions.get(sid);
        if (!bucket) {
            if (this.sessions.size >= this.limits.maxSessions) {
                this.prune(now);
                if (this.sessions.size >= this.limits.maxSessions) {
                    return false;
                }
            }
            bucket = { tokens: this.limits.sessionBurst, updated: now };
            this.sessions.set(sid, bucket);
        }
        return takeToken(bucket, now, this.limits.sessionBurst, this.limits.sessionRefillMs);
    }

    get sessionCount(): number {
        return this.sessions.size;
    }

    private prune(now: number): void {
        for (const [sid, bucket] of this.sessions) {
            if (now - bucket.updated > this.limits.sessionIdleMs) {
                this.sessions.delete(sid);
            }
        }
    }
}

// ── Route registration ────────────────────────────────────────────────

export interface PerfStatsRouteOptions {
    sink: PerfStatsSink;
    limiter?: PerfStatsRateLimiter;
    now?: () => Date;
}

/**
 * Registers `POST /perf_stats`. Must be mounted BEFORE the `/` catch-all.
 * Answers 204 (stored), 400 (invalid payload), 413 (body > 16 KB), or
 * 429 (rate-limited).
 */
export function registerPerfStatsRoute(
    app: Express,
    options: PerfStatsRouteOptions,
): void {
    const limiter = options.limiter ?? new PerfStatsRateLimiter();
    const now = options.now ?? (() => new Date());

    app.post(
        PERF_STATS_PATH,
        (_req: Request, res: Response, next: NextFunction) => {
            if (!limiter.allowAny(now().getTime())) {
                res.status(429).end();
                return;
            }
            next();
        },
        express.json({
            limit: PERF_STATS_MAX_BODY_BYTES,
            type: ['application/json', 'text/plain'],
            strict: true,
        }),
        (req: Request, res: Response) => {
            const decoded = PerfSampleType.decode(req.body);
            if (isLeft(decoded)) {
                res.status(400).end();
                return;
            }
            const sample = decoded.right;
            const at = now();
            if (!limiter.allowSession(sample.sid, at.getTime())) {
                res.status(429).end();
                return;
            }
            res.status(204).end();
            try {
                options.sink.write(perfStatsRecord(sample, at));
            } catch {
                // Sink failures drop the sample without affecting the response.
            }
        },
        (err: { status?: number; type?: string }, _req: Request, res: Response, _next: NextFunction) => {
            const status = err?.type === 'entity.too.large'
                ? 413
                : err?.status && err.status >= 400 && err.status < 500
                    ? err.status
                    : 400;
            res.status(status).end();
        },
    );
}

/**
 * Installs `POST /perf_stats` when enabled, or mounts an explicit 404 stub
 * (with no sink created) when disabled so the `/` catch-all never answers it.
 */
export function installPerfStats(
    app: Express,
    options: {
        enabled: boolean;
        env: Record<string, string | undefined>;
        defaultDir: string;
        sink?: PerfStatsSink;
        limiter?: PerfStatsRateLimiter;
        now?: () => Date;
    },
): string {
    if (!options.enabled) {
        app.post(PERF_STATS_PATH, (_req: Request, res: Response) => {
            res.status(404).end();
        });
        return options.env.NODE_ENV === 'production'
            ? 'off (production: no /perf_stats route)'
            : 'off (NOVA_PERF_STATS=off)';
    }
    const resolved = options.sink
        ? { sink: options.sink, description: 'custom sink' }
        : perfStatsSinkFromEnv(options.env, options.defaultDir);
    registerPerfStatsRoute(app, {
        sink: resolved.sink,
        limiter: options.limiter,
        now: options.now,
    });
    return resolved.description;
}
