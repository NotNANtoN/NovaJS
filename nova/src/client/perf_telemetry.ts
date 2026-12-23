import type * as PIXI from 'pixi.js';
import { MovementStateComponent } from 'nova_ecs/plugins/movement_plugin';
import type { World } from 'nova_ecs/world';
import { v4 } from 'uuid';
import {
    ENTITY_COUNT_KEYS,
    EntityCounts,
    PERF_STATS_PATH,
    PERF_STATS_STORAGE_KEY,
    PERF_STATS_VERSION,
    PerfSample,
    readPerfStatsMeta,
} from '../common/perf_stats';
import { ScreenSize } from '../display/screen_size_plugin';
import { isSpaceportOpen } from '../display/spaceport_plugin';
import { ExplosionDataComponent } from '../nova_plugin/animation_plugin';
import { AsteroidComponent } from '../nova_plugin/asteroid_plugin';
import { BeamStateComponent } from '../nova_plugin/beam_plugin';
import { JumpStateComponent } from '../nova_plugin/jump_plugin';
import { LandingStateComponent } from '../nova_plugin/landing_state';
import { PlanetComponent } from '../nova_plugin/planet_plugin';
import { PlayerShipSelector } from '../nova_plugin/player_ship_plugin';
import { ProjectileComponent, ProjectileDataComponent } from '../nova_plugin/projectile_data';
import { ShipComponent } from '../nova_plugin/ship_component';
import { SystemIdResource } from '../nova_plugin/system_id_resource';
import { PerfPhase, PerfWindow } from './perf_sampler';

/** Flush cadence when any part of the window was spent in space. */
export const SPACE_SAMPLE_MS = 12_000;
/** Flush cadence when the entire window was landed or in transit. */
export const LANDED_SAMPLE_MS = 30_000;
/** Minimum window length required before flushing on a system change. */
export const MIN_SYSTEM_WINDOW_MS = 3_000;
/** Off-ticker cadence for reading entity counts and JS heap usage. */
export const COUNT_INTERVAL_MS = 250;

/** Padding (world units) around the screen bounds when counting on-screen entities. */
const ON_SCREEN_MARGIN = 128;

// PIXI.UPDATE_PRIORITY: INTERACTION 50, HIGH 25, NORMAL 0, LOW -25 (render), UTILITY -50.
const FRAME_START_PRIORITY = 1000 as PIXI.UPDATE_PRIORITY;
const PRE_RENDER_PRIORITY = -24 as PIXI.UPDATE_PRIORITY;
const POST_RENDER_PRIORITY = -26 as PIXI.UPDATE_PRIORITY;
const FRAME_END_PRIORITY = -1000 as PIXI.UPDATE_PRIORITY;

const COUNT_INDEX = Object.fromEntries(
    ENTITY_COUNT_KEYS.map((key, i) => [key, i]),
) as Record<keyof EntityCounts, number>;

export interface StorageLike {
    getItem(key: string): string | null;
    setItem(key: string, value: string): void;
}

/**
 * Reads the local opt-out preference (`localStorage['nova_perf_stats_enabled']`).
 * Enabled by default when the server enables telemetry; `'0'` / `'false'` /
 * `'off'` opts out.
 */
export function loadPerfStatsEnabled(storage: StorageLike | undefined = safeLocalStorage()): boolean {
    try {
        const raw = storage?.getItem(PERF_STATS_STORAGE_KEY)?.trim().toLowerCase();
        if (raw === '0' || raw === 'false' || raw === 'off') {
            return false;
        }
        return true;
    } catch {
        return true;
    }
}

/**
 * Persists the local opt-out preference (`localStorage['nova_perf_stats_enabled']`).
 */
export function setPerfStatsEnabled(
    enabled: boolean,
    storage: StorageLike | undefined = safeLocalStorage(),
): void {
    try {
        storage?.setItem(PERF_STATS_STORAGE_KEY, enabled ? '1' : '0');
    } catch {
        // Ignore storage quota or privacy-mode errors.
    }
}

function safeLocalStorage(): StorageLike | undefined {
    try {
        return typeof window !== 'undefined' ? window.localStorage : undefined;
    } catch {
        return undefined;
    }
}

function isHidden(): boolean {
    return typeof document !== 'undefined' && document.hidden === true;
}

function sendPerfSample(body: string, final: boolean): void {
    try {
        if (final && typeof navigator !== 'undefined' && typeof navigator.sendBeacon === 'function') {
            const blob = new Blob([body], { type: 'application/json' });
            navigator.sendBeacon(PERF_STATS_PATH, blob);
            return;
        }
        void fetch(PERF_STATS_PATH, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body,
            keepalive: final,
        }).catch(() => undefined);
    } catch {
        // Telemetry failures must never impact gameplay.
    }
}

function readRendererString(renderer: unknown): string | null {
    if (!renderer || typeof renderer !== 'object') {
        return null;
    }
    const r = renderer as {
        name?: string;
        gl?: WebGLRenderingContext;
        gpu?: { adapter?: { info?: { vendor?: string; architecture?: string; description?: string } } };
    };
    const info = r.gpu?.adapter?.info;
    if (info) {
        const parts = [info.vendor, info.architecture, info.description].filter(Boolean);
        if (parts.length > 0) {
            return `webgpu:${parts.join(' ')}`.slice(0, 200);
        }
    }
    if (r.gl && typeof r.gl.getExtension === 'function') {
        try {
            const ext = r.gl.getExtension('WEBGL_debug_renderer_info');
            if (ext) {
                const value = r.gl.getParameter(ext.UNMASKED_RENDERER_WEBGL);
                if (typeof value === 'string' && value.trim()) {
                    return value.trim().slice(0, 200);
                }
            }
        } catch {
            // Fall through to renderer name.
        }
    }
    return typeof r.name === 'string' && r.name.trim() ? r.name.trim().slice(0, 200) : null;
}

function countSystemEntities(world: World, out: Float64Array): void {
    out.fill(0);
    const screen = world.resources.get(ScreenSize);
    let focusX = 0;
    let focusY = 0;
    let hasFocus = false;
    for (const entity of world.entities.values()) {
        if (entity.components.has(PlayerShipSelector)) {
            const move = entity.components.get(MovementStateComponent);
            if (move) {
                focusX = move.position.x;
                focusY = move.position.y;
                hasFocus = true;
                break;
            }
        }
    }
    const halfW = screen ? screen.x / 2 + ON_SCREEN_MARGIN : 0;
    const halfH = screen ? screen.y / 2 + ON_SCREEN_MARGIN : 0;
    const checkOnScreen = hasFocus && screen !== undefined;

    for (const entity of world.entities.values()) {
        const components = entity.components;
        let kind = -1;
        let onScreenKind = -1;
        if (components.has(ShipComponent)) {
            kind = COUNT_INDEX.ships;
            onScreenKind = COUNT_INDEX.onScreenShips;
        } else if (components.has(BeamStateComponent)) {
            kind = COUNT_INDEX.beams;
            onScreenKind = COUNT_INDEX.onScreenBeams;
        } else if (components.has(ProjectileComponent)) {
            kind = COUNT_INDEX.projectiles;
            onScreenKind = COUNT_INDEX.onScreenProjectiles;
            if ((components.get(ProjectileDataComponent)?.proxRadius ?? 0) > 0) {
                out[COUNT_INDEX.missiles]++;
            }
        } else if (components.has(ExplosionDataComponent)) {
            kind = COUNT_INDEX.explosions;
            onScreenKind = COUNT_INDEX.onScreenExplosions;
        } else if (components.has(AsteroidComponent)) {
            kind = COUNT_INDEX.asteroids;
            onScreenKind = COUNT_INDEX.onScreenAsteroids;
        } else if (components.has(PlanetComponent)) {
            kind = COUNT_INDEX.planets;
        }
        out[COUNT_INDEX.entities]++;
        if (kind >= 0) {
            out[kind]++;
        }
        if (!checkOnScreen) {
            continue;
        }
        const move = components.get(MovementStateComponent);
        if (!move) {
            continue;
        }
        if (
            Math.abs(move.position.x - focusX) <= halfW
            && Math.abs(move.position.y - focusY) <= halfH
        ) {
            out[COUNT_INDEX.onScreenEntities]++;
            if (onScreenKind >= 0) {
                out[onScreenKind]++;
            }
        }
    }
}

function detectPhase(world: World | undefined): PerfPhase {
    if (!world) {
        return 'transit';
    }
    if (isSpaceportOpen(world)) {
        return 'landed';
    }
    for (const entity of world.entities.values()) {
        if (entity.components.has(PlayerShipSelector)) {
            if (entity.components.has(JumpStateComponent)) {
                return 'transit';
            }
            if (entity.components.has(LandingStateComponent)) {
                return 'landed';
            }
            return 'space';
        }
    }
    return 'transit';
}

export interface PerfTelemetryHost {
    app: Pick<PIXI.Application, 'ticker' | 'renderer' | 'canvas'>;
    getSystem(): World | undefined;
    buildVersion: string;
    enabled?(): boolean;
    send?(body: string, final: boolean): void;
}

export interface PerfTelemetryHandle {
    noteStep(ms: number): void;
    onSystemChange(systemId: string | null): void;
    flush(mode?: 'periodic' | 'systemChange' | 'final'): PerfSample | undefined;
    readonly lastSample: PerfSample | undefined;
    setEnabled(enabled: boolean): void;
    isEnabled(): boolean;
    dispose(): void;
}

class PerfTelemetry implements PerfTelemetryHandle {
    private readonly sessionId = v4();
    private seq = 0;
    private readonly window: PerfWindow;
    private readonly countsBuf = new Float64Array(ENTITY_COUNT_KEYS.length);
    private readonly renderer: string | null;
    private readonly enabledFn: () => boolean;
    private readonly sendFn: (body: string, final: boolean) => void;
    private windowSystem: string | null = null;
    private systemChanges = 0;
    private lastSampleValue: PerfSample | undefined;
    private frameStartAt = 0;
    private renderStartAt = 0;
    private longTasksSupported = false;
    private observer: PerformanceObserver | undefined;
    private countTimer: ReturnType<typeof setInterval> | undefined;
    private disposed = false;

    private readonly onFrameStart: () => void;
    private readonly onPreRender: () => void;
    private readonly onPostRender: () => void;
    private readonly onFrameEnd: () => void;
    private readonly onVisibilityChange: () => void;
    private readonly onPageHide: () => void;

    constructor(private readonly host: PerfTelemetryHost) {
        const now = performance.now();
        this.window = new PerfWindow(now);
        this.renderer = readRendererString(host.app.renderer);
        this.enabledFn = host.enabled ?? loadPerfStatsEnabled;
        this.sendFn = host.send ?? sendPerfSample;

        this.onFrameStart = () => {
            if (!this.enabledFn()) {
                return;
            }
            const t = performance.now();
            this.frameStartAt = t;
            const sys = this.host.getSystem();
            const hidden = isHidden();
            const phase = detectPhase(sys);
            if (!this.windowSystem && sys) {
                this.windowSystem = sys.resources.get(SystemIdResource) ?? null;
            }
            this.window.beginFrame(t, phase, hidden);
            const interval = this.window.hasSpaceTime ? SPACE_SAMPLE_MS : LANDED_SAMPLE_MS;
            if (t - this.window.windowStart >= interval) {
                this.flush('periodic');
            }
        };

        this.onPreRender = () => {
            this.renderStartAt = performance.now();
        };

        this.onPostRender = () => {
            if (this.renderStartAt > 0) {
                this.window.noteRender(performance.now() - this.renderStartAt);
                this.renderStartAt = 0;
            }
        };

        this.onFrameEnd = () => {
            if (!this.enabledFn() || this.frameStartAt <= 0) {
                return;
            }
            this.window.endFrame(performance.now() - this.frameStartAt, isHidden());
            this.frameStartAt = 0;
        };

        this.onVisibilityChange = () => {
            if (isHidden()) {
                this.flush('final');
            }
        };

        this.onPageHide = () => {
            this.flush('final');
        };

        const ticker = host.app.ticker;
        ticker.add(this.onFrameStart, undefined, FRAME_START_PRIORITY);
        ticker.add(this.onPreRender, undefined, PRE_RENDER_PRIORITY);
        ticker.add(this.onPostRender, undefined, POST_RENDER_PRIORITY);
        ticker.add(this.onFrameEnd, undefined, FRAME_END_PRIORITY);

        if (typeof PerformanceObserver === 'function') {
            try {
                const supported = PerformanceObserver.supportedEntryTypes;
                if (Array.isArray(supported) && supported.includes('longtask')) {
                    this.longTasksSupported = true;
                    this.observer = new PerformanceObserver(list => {
                        for (const entry of list.getEntries()) {
                            this.window.noteLongTask(entry.startTime, entry.duration);
                        }
                    });
                    this.observer.observe({ type: 'longtask', buffered: false });
                }
            } catch {
                this.longTasksSupported = false;
            }
        }

        this.countTimer = setInterval(() => {
            if (!this.enabledFn() || isHidden()) {
                return;
            }
            const sys = this.host.getSystem();
            if (sys) {
                countSystemEntities(sys, this.countsBuf);
                this.window.noteCounts(this.countsBuf);
            }
            const perf = performance as Performance & { memory?: { usedJSHeapSize?: number } };
            const used = perf.memory?.usedJSHeapSize;
            if (typeof used === 'number' && Number.isFinite(used)) {
                this.window.noteHeapMB(used / (1024 * 1024));
            }
        }, COUNT_INTERVAL_MS);

        if (typeof document !== 'undefined') {
            document.addEventListener('visibilitychange', this.onVisibilityChange);
        }
        if (typeof window !== 'undefined') {
            window.addEventListener('pagehide', this.onPageHide);
        }
    }

    get lastSample(): PerfSample | undefined {
        return this.lastSampleValue;
    }

    noteStep(ms: number): void {
        if (this.enabledFn()) {
            this.window.noteStep(ms);
        }
    }

    onSystemChange(systemId: string | null): void {
        if (!this.enabledFn()) {
            return;
        }
        if (this.windowSystem && systemId && systemId !== this.windowSystem) {
            const elapsed = performance.now() - this.window.windowStart;
            if (elapsed >= MIN_SYSTEM_WINDOW_MS) {
                this.flush('systemChange');
            } else {
                this.systemChanges++;
            }
        }
        this.windowSystem = systemId;
    }

    setEnabled(enabled: boolean): void {
        setPerfStatsEnabled(enabled);
        if (!enabled) {
            this.window.reset(performance.now());
        }
    }

    isEnabled(): boolean {
        return this.enabledFn();
    }

    flush(mode: 'periodic' | 'systemChange' | 'final' = 'periodic'): PerfSample | undefined {
        const now = performance.now();
        const measured = this.window.summarize(now, this.longTasksSupported);
        const system = this.windowSystem;
        const systemChanges = this.systemChanges;
        this.window.reset(now);
        this.systemChanges = 0;

        if (!this.enabledFn() || measured.frames.count === 0) {
            return undefined;
        }

        const nav = typeof navigator !== 'undefined'
            ? (navigator as Navigator & { deviceMemory?: number })
            : undefined;
        const canvas = this.host.app.canvas as { width?: number; height?: number } | undefined;

        const sample: PerfSample = {
            v: PERF_STATS_VERSION,
            sid: this.sessionId,
            seq: this.seq++,
            build: this.host.buildVersion.slice(0, 120),
            ...measured,
            system: system ? system.slice(0, 40) : null,
            systemChanges,
            env: {
                userAgent: (nav?.userAgent ?? '').slice(0, 400),
                renderer: this.renderer,
                devicePixelRatio: typeof devicePixelRatio === 'number' ? devicePixelRatio : 1,
                canvasWidth: Math.round(canvas?.width ?? 0),
                canvasHeight: Math.round(canvas?.height ?? 0),
                hardwareConcurrency: nav?.hardwareConcurrency ?? null,
                deviceMemoryGB: nav?.deviceMemory ?? null,
            },
        };
        this.lastSampleValue = sample;
        this.sendFn(JSON.stringify(sample), mode === 'final');
        return sample;
    }

    dispose(): void {
        if (this.disposed) {
            return;
        }
        this.disposed = true;
        const ticker = this.host.app.ticker;
        ticker.remove(this.onFrameStart, undefined);
        ticker.remove(this.onPreRender, undefined);
        ticker.remove(this.onPostRender, undefined);
        ticker.remove(this.onFrameEnd, undefined);
        this.observer?.disconnect();
        if (this.countTimer !== undefined) {
            clearInterval(this.countTimer);
            this.countTimer = undefined;
        }
        if (typeof document !== 'undefined') {
            document.removeEventListener('visibilitychange', this.onVisibilityChange);
        }
        if (typeof window !== 'undefined') {
            window.removeEventListener('pagehide', this.onPageHide);
        }
    }
}

/**
 * Installs dev-only client performance telemetry ONLY when the server injected
 * `<meta name="nova-perf-stats" content="on">`. Under production servers (or
 * missing meta tags), returns `undefined` with zero hooks or overhead.
 */
export function installPerfTelemetry(
    host: PerfTelemetryHost,
): PerfTelemetryHandle | undefined {
    if (typeof document === 'undefined' || !readPerfStatsMeta(document)) {
        return undefined;
    }
    return new PerfTelemetry(host);
}
