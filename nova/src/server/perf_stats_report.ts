import { isRight } from 'nova_ecs/either';
import {
    FRAME_HISTOGRAM_BOUNDS_MS,
    FRAME_HISTOGRAM_BUCKETS,
    PERF_STATS_LOG_TYPE,
    PerfSample,
    PerfSampleType,
    Stall,
} from '../common/perf_stats';

/**
 * Pure parser, aggregator, and formatter for client performance telemetry
 * JSONL files (or JSON array exports). Used by `scripts/perf_stats_report.mjs`.
 */

export interface ReceivedSample {
    receivedAt: string;
    sample: PerfSample;
}

const MAX_UNWRAP_DEPTH = 4;

// Strips ANSI CSI/OSC escape sequences and ASCII control chars so untrusted
// sample fields (build, userAgent, renderer, system) cannot spoof terminal output.
function sanitizeText(value: string): string {
    return value
        // eslint-disable-next-line no-control-regex
        .replace(/\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/g, '')
        // eslint-disable-next-line no-control-regex
        .replace(/\x1b\[[0-9;?]*[ -/]*[@-~]/g, '')
        // eslint-disable-next-line no-control-regex
        .replace(/[\x00-\x1f\x7f]/g, ' ');
}

function sampleFrom(value: unknown, depth = 0): ReceivedSample | undefined {
    if (depth > MAX_UNWRAP_DEPTH || typeof value !== 'object' || value === null) {
        return undefined;
    }
    const obj = value as Record<string, unknown>;
    if (typeof obj.jsonPayload === 'object' && obj.jsonPayload !== null) {
        const inner = sampleFrom(obj.jsonPayload, depth + 1);
        if (inner && !inner.receivedAt && typeof obj.timestamp === 'string') {
            inner.receivedAt = obj.timestamp;
        }
        return inner;
    }
    let raw: unknown = obj;
    let receivedAt = '';
    if (obj.logType === PERF_STATS_LOG_TYPE) {
        raw = obj.sample;
        receivedAt = typeof obj.receivedAt === 'string' ? obj.receivedAt : '';
    }
    const decoded = PerfSampleType.decode(raw);
    return isRight(decoded) ? { receivedAt, sample: decoded.right } : undefined;
}

/**
 * Parses all valid samples from JSONL lines or a JSON array.
 * Malformed or non-sample entries are skipped and counted.
 */
export function parsePerfStats(text: string): { samples: ReceivedSample[]; skipped: number } {
    const samples: ReceivedSample[] = [];
    let skipped = 0;
    const take = (value: unknown) => {
        const entry = sampleFrom(value);
        if (entry) {
            samples.push(entry);
        } else {
            skipped++;
        }
    };

    const trimmed = text.trim();
    if (!trimmed) {
        return { samples, skipped };
    }
    if (trimmed.startsWith('[')) {
        try {
            const parsed = JSON.parse(trimmed) as unknown;
            if (Array.isArray(parsed)) {
                parsed.forEach(take);
                return { samples, skipped };
            }
        } catch {
            // Fall through to line-delimited JSON.
        }
    }
    for (const line of trimmed.split('\n')) {
        if (!line.trim()) {
            continue;
        }
        try {
            take(JSON.parse(line));
        } catch {
            skipped++;
        }
    }
    return { samples, skipped };
}

export interface FrameSummary {
    samples: number;
    frames: number;
    seconds: number;
    meanFps: number;
    meanFrameMs: number;
    p50BucketMs: number;
    p95BucketMs: number;
    p99BucketMs: number;
    histogram: number[];
    over100: number;
    over1000: number;
    stallsPerMinute: number;
    worstMs: number;
    stepMeanMs: number;
    renderMeanMs: number;
}

function bucketQuantile(hist: readonly number[], total: number, q: number): number {
    if (total <= 0) {
        return 0;
    }
    const target = Math.ceil(q * total);
    let seen = 0;
    for (let i = 0; i < hist.length; i++) {
        seen += hist[i];
        if (seen >= target) {
            return i < FRAME_HISTOGRAM_BOUNDS_MS.length ? FRAME_HISTOGRAM_BOUNDS_MS[i] : Infinity;
        }
    }
    return Infinity;
}

export function summarizeFrames(samples: readonly PerfSample[]): FrameSummary {
    const hist = new Array<number>(FRAME_HISTOGRAM_BUCKETS).fill(0);
    let frames = 0;
    let totalFrameMs = 0;
    let over100 = 0;
    let over1000 = 0;
    let worstMs = 0;
    let stepWeighted = 0;
    let renderWeighted = 0;

    for (const s of samples) {
        frames += s.frames.count;
        totalFrameMs += s.frames.meanMs * s.frames.count;
        over100 += s.frames.over100;
        over1000 += s.frames.over1000;
        if (s.frames.maxMs > worstMs) {
            worstMs = s.frames.maxMs;
        }
        stepWeighted += s.main.stepMeanMs * s.frames.count;
        renderWeighted += s.main.renderMeanMs * s.frames.count;
        for (let i = 0; i < FRAME_HISTOGRAM_BUCKETS; i++) {
            hist[i] += s.frames.hist[i] ?? 0;
        }
    }

    const seconds = totalFrameMs / 1_000;
    const meanFrameMs = frames > 0 ? totalFrameMs / frames : 0;
    const meanFps = seconds > 0 ? frames / seconds : 0;
    const minutes = seconds / 60;

    return {
        samples: samples.length,
        frames,
        seconds,
        meanFps,
        meanFrameMs,
        p50BucketMs: bucketQuantile(hist, frames, 0.5),
        p95BucketMs: bucketQuantile(hist, frames, 0.95),
        p99BucketMs: bucketQuantile(hist, frames, 0.99),
        histogram: hist.map(c => (frames > 0 ? c / frames : 0)),
        over100,
        over1000,
        stallsPerMinute: minutes > 0 ? over100 / minutes : 0,
        worstMs,
        stepMeanMs: frames > 0 ? stepWeighted / frames : 0,
        renderMeanMs: frames > 0 ? renderWeighted / frames : 0,
    };
}

export interface BuildReport {
    build: string;
    sessions: number;
    frames: FrameSummary;
}

export interface SessionReport {
    sid: string;
    build: string;
    browser: string;
    renderer: string | null;
    dpr: number;
    canvas: string;
    minutes: number;
    frames: FrameSummary;
    maxEntities: number;
    maxOnScreen: number;
    maxProjectiles: number;
    maxMissiles: number;
}

export interface StallEntry extends Stall {
    sid: string;
    system: string | null;
    receivedAt: string;
    unaccountedMs: number;
}

export interface PerfReport {
    totalSamples: number;
    skipped: number;
    totalSessions: number;
    from: string;
    to: string;
    builds: BuildReport[];
    perSession: SessionReport[];
    stalls: StallEntry[];
}

function shortBrowser(ua: string): string {
    if (/Edg\//.test(ua)) return 'Edge';
    if (/Chrome\//.test(ua)) return 'Chrome';
    if (/Firefox\//.test(ua)) return 'Firefox';
    if (/Safari\//.test(ua)) return 'Safari';
    return ua ? ua.slice(0, 12) : 'unknown';
}

export function buildPerfReport(
    entries: readonly ReceivedSample[],
    skipped = 0,
    stallLimit = 15,
): PerfReport {
    const byBuild = new Map<string, PerfSample[]>();
    const buildSessions = new Map<string, Set<string>>();
    const bySession = new Map<string, PerfSample[]>();
    const allStalls: StallEntry[] = [];
    const times: string[] = [];

    for (const entry of entries) {
        const s = entry.sample;
        if (entry.receivedAt) {
            times.push(entry.receivedAt);
        }
        let buildList = byBuild.get(s.build);
        if (!buildList) {
            buildList = [];
            byBuild.set(s.build, buildList);
            buildSessions.set(s.build, new Set());
        }
        buildList.push(s);
        buildSessions.get(s.build)!.add(s.sid);

        let sessionList = bySession.get(s.sid);
        if (!sessionList) {
            sessionList = [];
            bySession.set(s.sid, sessionList);
        }
        sessionList.push(s);

        for (const stall of s.stalls) {
            const accounted = Math.max(stall.tickerMs, stall.longTaskMs);
            allStalls.push({
                ...stall,
                sid: s.sid,
                system: s.system,
                receivedAt: entry.receivedAt,
                unaccountedMs: Math.max(0, stall.ms - accounted),
            });
        }
    }

    times.sort();
    allStalls.sort((a, b) => b.ms - a.ms);

    const builds: BuildReport[] = [...byBuild.entries()]
        .map(([build, samples]) => ({
            build,
            sessions: buildSessions.get(build)!.size,
            frames: summarizeFrames(samples),
        }))
        .sort((a, b) => b.frames.samples - a.frames.samples);

    const perSession: SessionReport[] = [...bySession.entries()]
        .map(([sid, samples]) => {
            const latest = samples[samples.length - 1];
            const frames = summarizeFrames(samples);
            let maxEntities = 0;
            let maxOnScreen = 0;
            let maxProjectiles = 0;
            let maxMissiles = 0;
            for (const s of samples) {
                if (s.counts) {
                    maxEntities = Math.max(maxEntities, s.counts.max.entities);
                    maxOnScreen = Math.max(maxOnScreen, s.counts.max.onScreenEntities);
                    maxProjectiles = Math.max(maxProjectiles, s.counts.max.projectiles);
                    maxMissiles = Math.max(maxMissiles, s.counts.max.missiles);
                }
            }
            return {
                sid,
                build: latest.build,
                browser: shortBrowser(latest.env.userAgent),
                renderer: latest.env.renderer,
                dpr: latest.env.devicePixelRatio,
                canvas: `${latest.env.canvasWidth}x${latest.env.canvasHeight}`,
                minutes: frames.seconds / 60,
                frames,
                maxEntities,
                maxOnScreen,
                maxProjectiles,
                maxMissiles,
            };
        })
        .sort((a, b) => b.minutes - a.minutes);

    return {
        totalSamples: entries.length,
        skipped,
        totalSessions: bySession.size,
        from: times[0] ?? '',
        to: times[times.length - 1] ?? '',
        builds,
        perSession,
        stalls: allStalls.slice(0, Math.max(0, stallLimit)),
    };
}

function fixed(value: number, digits = 1): string {
    return Number.isFinite(value) ? value.toFixed(digits) : '-';
}

function boundLabel(ms: number): string {
    if (ms === 0) return '-';
    return Number.isFinite(ms) ? `<=${ms}` : `>${FRAME_HISTOGRAM_BOUNDS_MS[FRAME_HISTOGRAM_BOUNDS_MS.length - 1]}`;
}

function table(headers: string[], rows: string[][]): string {
    const cleanRows = rows.map(row => row.map(cell => sanitizeText(cell)));
    const widths = headers.map((h, i) => {
        let max = sanitizeText(h).length;
        for (const row of cleanRows) {
            const len = (row[i] ?? '').length;
            if (len > max) {
                max = len;
            }
        }
        return max;
    });
    const pad = (row: string[]) => row.map((cell, i) => sanitizeText(cell).padEnd(widths[i])).join('  ');
    const sep = widths.map(w => '-'.repeat(w)).join('  ');
    return [pad(headers), sep, ...cleanRows.map(pad)].join('\n');
}

function histogramLine(summary: FrameSummary): string {
    const parts: string[] = [];
    for (let i = 0; i < summary.histogram.length; i++) {
        const pct = summary.histogram[i] * 100;
        if (pct < 0.05) {
            continue;
        }
        const label = i < FRAME_HISTOGRAM_BOUNDS_MS.length
            ? `<=${FRAME_HISTOGRAM_BOUNDS_MS[i]}ms`
            : `>${FRAME_HISTOGRAM_BOUNDS_MS[FRAME_HISTOGRAM_BOUNDS_MS.length - 1]}ms`;
        parts.push(`${label} ${pct.toFixed(1)}%`);
    }
    return parts.join(' | ') || 'no frames';
}

export function formatPerfReport(report: PerfReport): string {
    const out: string[] = [
        `NovaJS performance stats: ${report.totalSamples} samples, ${report.totalSessions} sessions`
            + (report.skipped > 0 ? ` (${report.skipped} skipped)` : ''),
    ];
    if (report.from && report.to) {
        out.push(`${sanitizeText(report.from)} .. ${sanitizeText(report.to)}`);
    }
    if (report.totalSamples === 0) {
        return out.join('\n');
    }

    out.push('', '== Per build');
    out.push(table(
        ['build', 'sessions', 'samples', 'min', 'fps', 'p50', 'p95', 'p99', '>100ms', '>1s', 'stalls/min', 'worst', 'step', 'render'],
        report.builds.map(b => [
            b.build,
            `${b.sessions}`,
            `${b.frames.samples}`,
            fixed(b.frames.seconds / 60),
            fixed(b.frames.meanFps),
            boundLabel(b.frames.p50BucketMs),
            boundLabel(b.frames.p95BucketMs),
            boundLabel(b.frames.p99BucketMs),
            `${b.frames.over100}`,
            `${b.frames.over1000}`,
            fixed(b.frames.stallsPerMinute, 2),
            fixed(b.frames.worstMs, 0),
            fixed(b.frames.stepMeanMs, 2),
            fixed(b.frames.renderMeanMs, 2),
        ]),
    ));
    for (const b of report.builds) {
        out.push(`  ${sanitizeText(b.build)} frame times: ${histogramLine(b.frames)}`);
    }

    out.push('', '== Per session');
    out.push(table(
        ['session', 'build', 'browser', 'min', 'fps', 'p95', '>100ms', 'worst', 'max ents', 'max on-scr', 'max proj', 'max miss', 'dpr', 'canvas', 'renderer'],
        report.perSession.map(s => [
            s.sid.slice(0, 8),
            s.build.slice(0, 14),
            s.browser,
            fixed(s.minutes),
            fixed(s.frames.meanFps),
            boundLabel(s.frames.p95BucketMs),
            `${s.frames.over100}`,
            fixed(s.frames.worstMs, 0),
            `${s.maxEntities}`,
            `${s.maxOnScreen}`,
            `${s.maxProjectiles}`,
            `${s.maxMissiles}`,
            fixed(s.dpr, 2),
            s.canvas,
            (s.renderer ?? '?').slice(0, 36),
        ]),
    ));

    if (report.stalls.length > 0) {
        out.push('', '== Worst stalls (>100ms)');
        out.push(table(
            ['ms', 'session', 'system', 'ticker', 'step', 'render', 'longtask', 'unacc', 'ships', 'proj', 'miss', 'ents', 'on-scr', 'at'],
            report.stalls.map(s => [
                fixed(s.ms, 0),
                s.sid.slice(0, 8),
                s.system ?? '-',
                fixed(s.tickerMs),
                fixed(s.stepMs),
                fixed(s.renderMs),
                fixed(s.longTaskMs),
                fixed(s.unaccountedMs),
                `${s.ships}`,
                `${s.projectiles}`,
                `${s.missiles}`,
                `${s.entities}`,
                `${s.onScreenEntities}`,
                s.receivedAt.slice(0, 19),
            ]),
        ));
    }

    return out.join('\n');
}
