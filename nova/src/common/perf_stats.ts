import * as t from 'io-ts';

/**
 * Shared contract for development-only client performance telemetry.
 *
 * Strictly disabled in production (`NODE_ENV === 'production'`): the server
 * mounts no `/perf_stats` sink, returns 404 for `POST /perf_stats`, and
 * injects `<meta name="nova-perf-stats" content="off">` so the client never
 * attaches ticker hooks, observers, or timers.
 *
 * Zero PII: no pilot name, chat, IP address, world position, save data, or
 * auth tokens. The only identifier is `sid`, a random UUID created once per
 * page load.
 */

export const PERF_STATS_PATH = '/perf_stats';
export const PERF_STATS_VERSION = 1;
export const PERF_STATS_MAX_BODY_BYTES = 16 * 1024;
export const PERF_STATS_META = 'nova-perf-stats';
export const PERF_STATS_LOG_TYPE = 'novajs_perf_stats';
export const PERF_STATS_STORAGE_KEY = 'nova_perf_stats_enabled';

/**
 * Upper bounds (ms) for frame-time histogram buckets; one trailing overflow
 * bucket holds everything slower than the last bound.
 */
export const FRAME_HISTOGRAM_BOUNDS_MS =
    [8.5, 12, 17.5, 25, 34, 50, 100, 250, 1000] as const;
export const FRAME_HISTOGRAM_BUCKETS = FRAME_HISTOGRAM_BOUNDS_MS.length + 1;

/** Maximum stall entries carried per sample (worst first). */
export const MAX_STALLS_PER_SAMPLE = 8;
/** Frame interval (ms) classified as a stall. */
export const STALL_MS = 100;

export type PerfStatsSinkMode = 'file' | 'stdout' | 'both' | 'off';

/**
 * Returns true when `env.NODE_ENV` is `'production'` (trimmed, case-insensitive).
 */
export function isProductionEnv(env: Record<string, string | undefined>): boolean {
    return env.NODE_ENV?.trim().toLowerCase() === 'production';
}

/**
 * Determines whether performance stats collection is enabled for a server
 * environment. Production (`NODE_ENV === 'production'`) is always hard-off,
 * ignoring `NOVA_PERF_STATS`.
 */
export function perfStatsEnabledFromEnv(env: Record<string, string | undefined>): boolean {
    if (isProductionEnv(env)) {
        return false;
    }
    const mode = parsePerfStatsMode(env.NOVA_PERF_STATS);
    return mode !== 'off';
}

/**
 * Parses `NOVA_PERF_STATS` (`file`, `stdout`, `both`, `off`, or `0`/`false`).
 * Defaults to `'file'` when unset (`undefined`). An explicit empty string
 * (`NOVA_PERF_STATS=""`) is treated as `'off'`.
 */
export function parsePerfStatsMode(raw: string | undefined): PerfStatsSinkMode {
    if (raw === undefined) {
        return 'file';
    }
    const value = raw.trim().toLowerCase();
    if (!value || value === 'off' || value === '0' || value === 'false' || value === 'no') {
        return 'off';
    }
    if (value === 'file' || value === '1' || value === 'true' || value === 'on') {
        return 'file';
    }
    if (value === 'stdout') {
        return 'stdout';
    }
    if (value === 'both') {
        return 'both';
    }
    return 'off';
}

const HEAD_OPEN = /<head(\s[^>]*)?>/i;
const EXISTING_PERF_META = /<meta\s+[^>]*name=(?:"nova-perf-stats"|'nova-perf-stats'|nova-perf-stats(?=[\s/>]))[^>]*>\s*/gi;

/**
 * Injects `<meta name="nova-perf-stats" content="on|off">` at the top of
 * `<head>` so the client reads the server's mode synchronously before boot.
 * If `html` has no `<head>` tag (e.g. minimal test fixtures), returns it unchanged.
 */
export function injectPerfStatsMeta(html: string, enabled: boolean): string {
    const cleaned = html.replace(EXISTING_PERF_META, '');
    const head = HEAD_OPEN.exec(cleaned);
    if (!head) {
        return cleaned;
    }
    const tag = `<meta name="${PERF_STATS_META}" content="${enabled ? 'on' : 'off'}">`;
    const at = head.index + head[0].length;
    return `${cleaned.slice(0, at)}\n  ${tag}${cleaned.slice(at)}`;
}

export interface MetaQueryDocument {
    querySelector(selectors: string): { getAttribute(name: string): string | null } | null;
}

/**
 * Reads the server-injected `<meta name="nova-perf-stats">` tag.
 * Returns `true` ONLY when explicitly set to `"on"`. Missing or unrecognized
 * values fail closed (`false`).
 */
export function readPerfStatsMeta(doc: MetaQueryDocument | undefined): boolean {
    const value = doc?.querySelector(`meta[name="${PERF_STATS_META}"]`)
        ?.getAttribute('content')
        ?.trim()
        .toLowerCase();
    return value === 'on';
}

// ── Bounded io-ts primitives ─────────────────────────────────────────

function bounded(name: string, min: number, max: number) {
    return new t.Type<number, number, unknown>(
        name,
        (u): u is number => typeof u === 'number' && Number.isFinite(u) && u >= min && u <= max,
        (u, c) => typeof u === 'number' && Number.isFinite(u) && u >= min && u <= max
            ? t.success(u)
            : t.failure(u, c),
        n => n,
    );
}

function count(max = 1e9) {
    return new t.Type<number, number, unknown>(
        `count<=${max}`,
        (u): u is number => Number.isInteger(u) && (u as number) >= 0 && (u as number) <= max,
        (u, c) => Number.isInteger(u) && (u as number) >= 0 && (u as number) <= max
            ? t.success(u as number)
            : t.failure(u, c),
        n => n,
    );
}

const Ms = bounded('ms', 0, 3_600_000);

function str(max: number, pattern?: RegExp) {
    return new t.Type<string, string, unknown>(
        `string<=${max}`,
        (u): u is string => typeof u === 'string' && u.length <= max && (!pattern || pattern.test(u)),
        (u, c) => typeof u === 'string' && u.length <= max && (!pattern || pattern.test(u))
            ? t.success(u)
            : t.failure(u, c),
        s => s,
    );
}

function nullable<C extends t.Mixed>(codec: C) {
    return t.union([codec, t.null]);
}

function fixedArray<C extends t.Mixed>(item: C, length: number) {
    const array = t.array(item);
    return new t.Type<t.TypeOf<C>[], t.OutputOf<C>[], unknown>(
        `Array[${length}]`,
        (u): u is t.TypeOf<C>[] => array.is(u) && u.length === length,
        (u, c) => Array.isArray(u) && u.length === length ? array.validate(u, c) : t.failure(u, c),
        a => array.encode(a),
    );
}

function arrayOf<C extends t.Mixed>(item: C, max: number) {
    const array = t.array(item);
    return new t.Type<t.TypeOf<C>[], t.OutputOf<C>[], unknown>(
        `Array<=${max}`,
        (u): u is t.TypeOf<C>[] => array.is(u) && u.length <= max,
        (u, c) => Array.isArray(u) && u.length <= max ? array.validate(u, c) : t.failure(u, c),
        a => array.encode(a),
    );
}

// ── Sample codecs ────────────────────────────────────────────────────

export const ENTITY_COUNT_KEYS = [
    'ships',
    'projectiles',
    'missiles',
    'beams',
    'explosions',
    'asteroids',
    'planets',
    'entities',
    'onScreenShips',
    'onScreenProjectiles',
    'onScreenBeams',
    'onScreenExplosions',
    'onScreenAsteroids',
    'onScreenEntities',
] as const;

export type EntityCountKey = (typeof ENTITY_COUNT_KEYS)[number];

const EntityCountField = bounded('entityCount', 0, 1_000_000);

export const EntityCountsType = t.exact(t.type({
    ships: EntityCountField,
    projectiles: EntityCountField,
    missiles: EntityCountField,
    beams: EntityCountField,
    explosions: EntityCountField,
    asteroids: EntityCountField,
    planets: EntityCountField,
    entities: EntityCountField,
    onScreenShips: EntityCountField,
    onScreenProjectiles: EntityCountField,
    onScreenBeams: EntityCountField,
    onScreenExplosions: EntityCountField,
    onScreenAsteroids: EntityCountField,
    onScreenEntities: EntityCountField,
}));
export type EntityCounts = t.TypeOf<typeof EntityCountsType>;

export const FrameStatsType = t.exact(t.type({
    count: count(),
    meanMs: Ms,
    p50Ms: Ms,
    p95Ms: Ms,
    p99Ms: Ms,
    maxMs: Ms,
    over100: count(),
    over1000: count(),
    rafPerSecond: bounded('fps', 0, 1_000),
    hist: fixedArray(count(), FRAME_HISTOGRAM_BUCKETS),
}));
export type FrameStats = t.TypeOf<typeof FrameStatsType>;

export const MainThreadStatsType = t.exact(t.type({
    tickerMeanMs: Ms,
    tickerMaxMs: Ms,
    stepMeanMs: Ms,
    stepMaxMs: Ms,
    renderMeanMs: Ms,
    renderMaxMs: Ms,
    otherMeanMs: Ms,
    otherMaxMs: Ms,
}));
export type MainThreadStats = t.TypeOf<typeof MainThreadStatsType>;

export const StallType = t.exact(t.type({
    ms: Ms,
    atMs: Ms,
    tickerMs: Ms,
    stepMs: Ms,
    renderMs: Ms,
    longTaskMs: Ms,
    ships: count(1_000_000),
    projectiles: count(1_000_000),
    missiles: count(1_000_000),
    beams: count(1_000_000),
    entities: count(1_000_000),
    onScreenEntities: count(1_000_000),
}));
export type Stall = t.TypeOf<typeof StallType>;

export const EnvType = t.exact(t.type({
    userAgent: str(400),
    renderer: nullable(str(200)),
    devicePixelRatio: bounded('dpr', 0, 16),
    canvasWidth: count(32_768),
    canvasHeight: count(32_768),
    hardwareConcurrency: nullable(count(4_096)),
    deviceMemoryGB: nullable(bounded('GB', 0, 1e4)),
}));
export type PerfEnv = t.TypeOf<typeof EnvType>;

export const PerfSampleType = t.exact(t.type({
    v: t.literal(PERF_STATS_VERSION),
    sid: str(64, /^[A-Za-z0-9-]{8,64}$/),
    seq: count(1e6),
    build: str(120),
    windowMs: Ms,
    spaceMs: Ms,
    landedMs: Ms,
    transitMs: Ms,
    hiddenMs: Ms,
    system: nullable(str(40)),
    systemChanges: count(1_000),
    frames: FrameStatsType,
    main: MainThreadStatsType,
    longTasks: nullable(t.exact(t.type({
        count: count(),
        totalMs: Ms,
        maxMs: Ms,
    }))),
    heap: nullable(t.exact(t.type({
        usedMB: bounded('MB', 0, 1e6),
        minMB: bounded('MB', 0, 1e6),
        maxMB: bounded('MB', 0, 1e6),
        drops: count(),
    }))),
    counts: nullable(t.exact(t.type({
        samples: count(),
        mean: EntityCountsType,
        max: EntityCountsType,
    }))),
    stalls: arrayOf(StallType, MAX_STALLS_PER_SAMPLE),
    env: EnvType,
}));
export type PerfSample = t.TypeOf<typeof PerfSampleType>;
