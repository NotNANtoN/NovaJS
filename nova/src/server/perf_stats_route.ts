import express, { Express, NextFunction, Request, Response } from 'express';
import { isLeft } from 'nova_ecs/either';
import { constants as fsConstants } from 'node:fs';
import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import {
    isProductionEnv,
    parsePerfStatsMode,
    PERF_STATS_LOG_TYPE,
    PERF_STATS_MAX_BODY_BYTES,
    PERF_STATS_PATH,
    PerfSample,
    PerfSampleType,
} from '../common/perf_stats';
import { extractClientIp } from './http_limiter';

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
const DEFAULT_MAX_PENDING_WRITES = 256;
const DEFAULT_MAX_PENDING_BYTES = 2 * 1024 * 1024;
const DAY_PATTERN = /^\d{4}-\d{2}-\d{2}$/;
const FILE_OPEN_FLAGS =
    fsConstants.O_APPEND
    | fsConstants.O_CREAT
    | fsConstants.O_WRONLY
    | (fsConstants.O_NOFOLLOW ?? 0);

/**
 * Appends each record as a JSONL line to `<dir>/<UTC YYYY-MM-DD>.jsonl`.
 * Writes are serialized in arrival order, bounded by pending queue depth and
 * per-process byte caps, validate day filenames, and refuse symlinks via
 * `O_NOFOLLOW`.
 */
export class FilePerfStatsSink implements PerfStatsSink {
    private queue: Promise<void> = Promise.resolve();
    private madeDir = false;
    private written = 0;
    private readonly dayBytes = new Map<string, number>();
    private pendingWrites = 0;
    private pendingBytes = 0;
    private warnedFull = false;
    private warnedBackpressure = false;

    constructor(
        private readonly dir: string,
        private readonly maxDayFileBytes = DEFAULT_MAX_DAY_FILE_BYTES,
        private readonly maxTotalBytes = DEFAULT_MAX_TOTAL_BYTES,
        private readonly warn: (message: string) => void = console.warn,
        private readonly maxPendingWrites = DEFAULT_MAX_PENDING_WRITES,
        private readonly maxPendingBytes = DEFAULT_MAX_PENDING_BYTES,
    ) {}

    write(record: PerfStatsRecord): void {
        const day = record.receivedAt.slice(0, 10);
        if (!DAY_PATTERN.test(day)) {
            this.warn(`perf_stats: invalid date stamp "${day}"; dropping sample`);
            return;
        }
        const line = JSON.stringify(record) + '\n';
        const bytes = Buffer.byteLength(line);
        const dayTotal = (this.dayBytes.get(day) ?? 0) + bytes;
        if (dayTotal > this.maxDayFileBytes || this.written + bytes > this.maxTotalBytes) {
            if (!this.warnedFull) {
                this.warnedFull = true;
                this.warn('perf_stats: byte cap reached; dropping samples');
            }
            return;
        }
        if (
            this.pendingWrites >= this.maxPendingWrites
            || this.pendingBytes + bytes > this.maxPendingBytes
        ) {
            if (!this.warnedBackpressure) {
                this.warnedBackpressure = true;
                this.warn('perf_stats: pending write queue full; dropping samples');
            }
            return;
        }

        // Reserve budget up front so concurrent queued writes cannot overshoot
        // caps; roll back if the underlying filesystem write fails.
        this.dayBytes.set(day, dayTotal);
        this.written += bytes;
        this.pendingWrites++;
        this.pendingBytes += bytes;

        this.queue = this.queue
            .then(async () => {
                if (!this.madeDir) {
                    await fs.mkdir(this.dir, { recursive: true });
                    this.madeDir = true;
                }
                const filePath = path.join(this.dir, `${day}.jsonl`);
                const handle = await fs.open(filePath, FILE_OPEN_FLAGS, 0o600);
                try {
                    await handle.write(line);
                } finally {
                    await handle.close();
                }
            })
            .catch(err => {
                this.written = Math.max(0, this.written - bytes);
                const prevDay = this.dayBytes.get(day) ?? 0;
                this.dayBytes.set(day, Math.max(0, prevDay - bytes));
                this.warn(`perf_stats: failed to write a sample: ${String(err)}`);
            })
            .finally(() => {
                this.pendingWrites = Math.max(0, this.pendingWrites - 1);
                this.pendingBytes = Math.max(0, this.pendingBytes - bytes);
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
    ipBurst: number;
    ipRefillMs: number;
    sessionBurst: number;
    sessionRefillMs: number;
    maxSessions: number;
    maxIps: number;
    sessionIdleMs: number;
    pruneCooldownMs: number;
}

export const DEFAULT_PERF_STATS_LIMITS: PerfStatsRateLimits = {
    globalBurst: 100,
    globalRefillMs: 50, // 20 req/s
    ipBurst: 12,
    ipRefillMs: 2_000, // 1 req / 2 s per IP
    sessionBurst: 6,
    sessionRefillMs: 4_000, // 1 req / 4 s per session
    maxSessions: 10_000,
    maxIps: 10_000,
    sessionIdleMs: 10 * 60_000,
    pruneCooldownMs: 30_000,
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
    private readonly ips = new Map<string, TokenBucket>();
    private nextSessionPruneAt = 0;
    private nextIpPruneAt = 0;

    constructor(private readonly limits: PerfStatsRateLimits = DEFAULT_PERF_STATS_LIMITS) {
        this.global = { tokens: limits.globalBurst, updated: 0 };
    }

    allowAny(now: number): boolean {
        return takeToken(this.global, now, this.limits.globalBurst, this.limits.globalRefillMs);
    }

    allowIp(ip: string, now: number): boolean {
        return this.allowKeyed(
            this.ips,
            ip,
            now,
            this.limits.ipBurst,
            this.limits.ipRefillMs,
            this.limits.maxIps,
            'ip',
        );
    }

    allowSession(sid: string, now: number): boolean {
        return this.allowKeyed(
            this.sessions,
            sid,
            now,
            this.limits.sessionBurst,
            this.limits.sessionRefillMs,
            this.limits.maxSessions,
            'session',
        );
    }

    get sessionCount(): number {
        return this.sessions.size;
    }

    get ipCount(): number {
        return this.ips.size;
    }

    private allowKeyed(
        map: Map<string, TokenBucket>,
        key: string,
        now: number,
        burst: number,
        refillMs: number,
        maxEntries: number,
        kind: 'ip' | 'session',
    ): boolean {
        let bucket = map.get(key);
        if (!bucket) {
            if (map.size >= maxEntries) {
                this.pruneIfDue(map, now, kind);
                if (map.size >= maxEntries) {
                    this.evictOldest(map);
                }
            }
            bucket = { tokens: burst, updated: now };
            map.set(key, bucket);
        } else {
            // Refresh insertion order on hit so Map head approximates oldest.
            map.delete(key);
            map.set(key, bucket);
        }
        return takeToken(bucket, now, burst, refillMs);
    }

    private pruneIfDue(
        map: Map<string, TokenBucket>,
        now: number,
        kind: 'ip' | 'session',
    ): void {
        const nextAllowed = kind === 'ip' ? this.nextIpPruneAt : this.nextSessionPruneAt;
        if (now < nextAllowed) {
            return;
        }
        const staleBefore = now - this.limits.sessionIdleMs;
        for (const [key, bucket] of map) {
            if (now - bucket.updated > this.limits.sessionIdleMs || bucket.updated <= staleBefore) {
                map.delete(key);
            }
        }
        if (kind === 'ip') {
            this.nextIpPruneAt = now + this.limits.pruneCooldownMs;
        } else {
            this.nextSessionPruneAt = now + this.limits.pruneCooldownMs;
        }
    }

    private evictOldest(map: Map<string, TokenBucket>): void {
        const firstKey = map.keys().next();
        if (!firstKey.done) {
            map.delete(firstKey.value);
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
 * Registers `POST /perf_stats`. Must be mounted BEFORE any global JSON body
 * parser and BEFORE the `/` catch-all.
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
        (req: Request, res: Response, next: NextFunction) => {
            const ts = now().getTime();
            const ip = extractClientIp(req);
            if (!limiter.allowAny(ts) || !limiter.allowIp(ip, ts)) {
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
    if (isProductionEnv(options.env)) {
        app.post(PERF_STATS_PATH, (_req: Request, res: Response) => {
            res.status(404).end();
        });
        return 'off (production: no /perf_stats route)';
    }
    if (!options.enabled) {
        app.post(PERF_STATS_PATH, (_req: Request, res: Response) => {
            res.status(404).end();
        });
        return parsePerfStatsMode(options.env.NOVA_PERF_STATS) === 'off'
            ? 'off (NOVA_PERF_STATS=off)'
            : 'off (disabled by caller)';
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
