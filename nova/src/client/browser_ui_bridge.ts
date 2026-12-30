import type { Entity } from 'nova_ecs/entity';
import { MovementStateComponent } from 'nova_ecs/plugins/movement_plugin';
import { NetworkTimingResource } from 'nova_ecs/plugins/network_timing';
import type { World } from 'nova_ecs/world';
import * as PIXI from 'pixi.js';
import { StatusBarResource } from '../display/status_bar_resource';
import { PlayerShipSelector } from '../nova_plugin/player_ship_plugin';
import { PlayerStateComponent } from '../nova_plugin/player_state';
import { ShipDataComponent } from '../nova_plugin/ship_component';
import { SystemIdResource } from '../nova_plugin/system_id_resource';
import { domModalManager } from '../ui/dom_modal_manager';
import { reportClientError } from './client_telemetry';
import type { DebugMenu } from './debug_menu';
import { readDebugToken } from './debug_menu_model';
import type { GameData } from './gamedata/GameData';
import type { PerfTelemetryHandle } from './perf_telemetry';

export interface EscapeKeyDecisionInput {
    key: string;
    repeat: boolean;
    defaultPrevented: boolean;
    gameRunning: boolean;
    flightOverlayHandled: boolean;
    hasOpenModal: boolean;
    debugMenuVisible: boolean;
    escapeMenuVisible: boolean;
}

export type EscapeKeyOutcome = 'ignore' | 'handled-by-overlay' | 'show-escape-menu';

/**
 * Pure decision function for the bubble-phase Escape handler so pause-menu
 * priority rules remain cleanly testable without a live Pixi/DOM runtime.
 */
export function resolveEscapeKeyOutcome(input: EscapeKeyDecisionInput): EscapeKeyOutcome {
    if (input.key !== 'Escape'
        || input.repeat
        || !input.gameRunning
        || input.defaultPrevented) {
        return 'ignore';
    }
    if (input.flightOverlayHandled) {
        return 'handled-by-overlay';
    }
    if (input.hasOpenModal || input.debugMenuVisible || input.escapeMenuVisible) {
        return 'ignore';
    }
    return 'show-escape-menu';
}

export function shouldEnableStatsOverlay(search: string): boolean {
    const params = new URLSearchParams(search);
    return params.get('stats') === '1' || params.has('debug');
}

export function removeBootShell(): void {
    document.getElementById('nova-boot-shell')?.remove();
}

export interface SoundControllerLike {
    disableAutoPause: boolean;
    context?: { audioContext?: { resume?: () => unknown } };
}

export function installAudioUnlock(soundController: SoundControllerLike): void {
    const unlockAudio = () => {
        try {
            soundController.disableAutoPause = true;
            const audioContext = soundController.context?.audioContext;
            if (audioContext && typeof audioContext.resume === 'function') {
                void audioContext.resume();
            }
        } catch {}
        window.removeEventListener('pointerdown', unlockAudio, true);
        window.removeEventListener('keydown', unlockAudio, true);
    };
    window.addEventListener('pointerdown', unlockAudio, true);
    window.addEventListener('keydown', unlockAudio, true);
}

export function installWindowDiagnostics(options: {
    getSystem: () => World | undefined;
}): void {
    if (typeof window === 'undefined') {
        return;
    }
    (window as any).reportClientError = reportClientError;
    window.addEventListener('error', event => {
        reportClientError(event.error || event.message, 'uncaught-error');
    });
    window.addEventListener('unhandledrejection', event => {
        reportClientError(event.reason, 'unhandled-rejection');
    });
    (window as any).novaNetworkStats = () =>
        options.getSystem()?.resources.get(NetworkTimingResource)?.stats;
    (window as any).dumpNovaDebugState = () => {
        const sys = (window as any).system as World | undefined;
        const player = (window as any).player as Entity | undefined;
        const state = player?.components.get(PlayerStateComponent);
        const shipData = player?.components.get(ShipDataComponent);
        const movement = player?.components.get(MovementStateComponent);
        const info = {
            systemId: sys?.resources.get(SystemIdResource),
            entityCount: sys?.entities.size ?? 0,
            systemCount: (sys as any)?.systems?.length ?? 0,
            player: {
                credits: state?.credits,
                fuel: state?.fuel,
                hull: state?.shipId,
                shipName: shipData?.name,
                position: movement
                    ? [Math.round(movement.position.x), Math.round(movement.position.y)]
                    : undefined,
                escorts: state?.escorts?.length ?? 0,
                activeMissions: state?.activeMissions?.length ?? 0,
            },
            networkStats: sys?.resources.get(NetworkTimingResource)?.stats,
        };
        console.table(info.player);
        console.log('[NOVA DEBUG DUMP]', info);
        return info;
    };
}

export function exposePerfTelemetryOnWindow(
    perfTelemetry: PerfTelemetryHandle | undefined,
): void {
    if (!perfTelemetry || typeof window === 'undefined') {
        return;
    }
    (window as any).novaPerfStats = {
        isEnabled: () => perfTelemetry.isEnabled(),
        setEnabled: (enabled: boolean) => perfTelemetry.setEnabled(enabled),
        lastSample: () => perfTelemetry.lastSample,
        flush: () => perfTelemetry.flush('periodic'),
    };
}

export async function initPixiApplication(app: PIXI.Application): Promise<void> {
    const pixelRatio = window.devicePixelRatio || 1;
    PIXI.TextureStyle.defaultOptions.scaleMode = 'linear';
    let gpuConfig: { adapter: any; device: any } | undefined;
    if (typeof navigator !== 'undefined' && 'gpu' in navigator && (navigator as any).gpu) {
        try {
            const navGpu = (navigator as any).gpu;
            const adapter = (await navGpu.requestAdapter({
                powerPreference: 'high-performance',
            })) ?? (await navGpu.requestAdapter());
            if (adapter) {
                const requiredLimits: Record<string, number> = {};
                for (const [key, value] of Object.entries(adapter.limits)) {
                    requiredLimits[key] = value as number;
                }
                const candidateFeatures = [
                    'texture-compression-bc',
                    'texture-compression-astc',
                    'texture-compression-etc2',
                    'indirect-first-instance',
                ];
                const requiredFeatures = candidateFeatures.filter(f =>
                    adapter.features.has(f),
                );
                const device = await adapter.requestDevice({
                    requiredFeatures,
                    requiredLimits,
                });
                gpuConfig = { adapter, device };
                console.log(
                    `[WebGPU] Configured device with maxTextureDimension2D: ${adapter.limits.maxTextureDimension2D}`,
                );
            }
        } catch (e) {
            console.warn('Custom WebGPU limits request fell back to Pixi defaults', e);
        }
    }

    await app.init({
        width: window.innerWidth,
        height: window.innerHeight,
        resolution: pixelRatio,
        autoDensity: true,
        antialias: true,
        preserveDrawingBuffer:
            new URLSearchParams(window.location.search).get('preserveDrawingBuffer') === '1',
        preference: 'webgpu',
        gpu: gpuConfig,
    });
    document.body.appendChild(app.canvas);
}

/**
 * Runs in bubble phase so DomModalManager (capture phase on window) closes any
 * open Spaceport, Pilot, Comms, Starmap, EscapeMenu, or DebugMenu modal first.
 */
export function installEscapeKeyHandler(options: {
    isGameRunning: () => boolean;
    tryHandleFlightOverlay: (event: KeyboardEvent) => boolean;
    isDebugMenuVisible: () => boolean;
    isEscapeMenuVisible: () => boolean;
    onPauseAndShowEscapeMenu: () => void;
}): () => void {
    const onKeyDown = (event: KeyboardEvent) => {
        if (event.key !== 'Escape' || event.repeat || !options.isGameRunning() || event.defaultPrevented) {
            return;
        }
        const flightOverlayHandled = options.tryHandleFlightOverlay(event);
        const outcome = resolveEscapeKeyOutcome({
            key: event.key,
            repeat: event.repeat,
            defaultPrevented: event.defaultPrevented,
            gameRunning: true,
            flightOverlayHandled,
            hasOpenModal: domModalManager.hasOpenModal(),
            debugMenuVisible: options.isDebugMenuVisible(),
            escapeMenuVisible: options.isEscapeMenuVisible(),
        });
        if (outcome === 'show-escape-menu') {
            event.preventDefault();
            event.stopPropagation();
            options.onPauseAndShowEscapeMenu();
        }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
}

/**
 * Only loads and installs the debug menu chunk (and mission_bbs helper) when
 * this browser actually holds a debug token (`?debug=<token>`, remembered in localStorage).
 */
export function installDebugMenuIfAuthorized(options: {
    gameData: GameData;
    getPlayerContext: () => { entity: Entity; world: World } | undefined;
    getSystem: () => World | undefined;
    getPlayerToken: () => string;
    onInstalled: (menu: DebugMenu) => void;
}): void {
    if (!readDebugToken(window.location.search, window.localStorage)) {
        return;
    }
    void import('./debug_menu')
        .then(({ installDebugMenu }) => installDebugMenu({
            gameData: options.gameData,
            player: () => {
                const ctx = options.getPlayerContext();
                return ctx && ctx.entity.components.has(PlayerShipSelector)
                    ? ctx : undefined;
            },
            statusBarWidth: () => options.getSystem()?.resources.get(StatusBarResource)?.width ?? 0,
            missionWorld: async state => {
                const { liveMissionWorld, loadMissionWorld } = await import('../spaceport/mission_bbs');
                return liveMissionWorld(await loadMissionWorld(options.gameData), state.missionBits);
            },
        }, options.getPlayerToken))
        .then(menu => {
            if (menu) {
                options.onInstalled(menu);
            }
        })
        .catch(err => {
            console.warn('Failed to load debug menu chunk', err);
        });
}

export interface StatsHandle {
    begin(): void;
    end(): void;
}

/**
 * Lazily imports and mounts `stats.js` only when `?stats=1` or `?debug` is present.
 */
export function maybeInstallStatsOverlay(
    search: string,
    onReady: (stats: StatsHandle) => void,
): void {
    if (!shouldEnableStatsOverlay(search)) {
        return;
    }
    void import('stats.js')
        .then(({ default: Stats }) => {
            const stats = new Stats();
            document.body.appendChild(stats.dom);
            onReady(stats);
        })
        .catch(err => {
            console.warn('Failed to load stats.js overlay', err);
        });
}
