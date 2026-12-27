import { MovementStateComponent } from "nova_ecs/plugins/movement_plugin";
import { snapshotHeldKeyboardEvents } from "nova_ecs/plugins/keyboard_plugin";
import { ShipDataComponent } from "./nova_plugin/ship_plugin";
import { AsyncSystemResource } from "nova_ecs/async_system";
import { Entity } from "nova_ecs/entity";
import { Comms, multiplayer, MultiplayerData } from "nova_ecs/plugins/multiplayer_plugin";
import { SerializerResource } from "nova_ecs/plugins/serializer_plugin";
import type { EncodedEntity } from "nova_ecs/plugins/serializer_plugin";
import { resetWallClock, TimeResource } from "nova_ecs/plugins/time_plugin";
import { NetworkTimingResource } from 'nova_ecs/plugins/network_timing';
import { World } from "nova_ecs/world";
import { System } from "nova_ecs/system";
import { isRight } from 'nova_ecs/either';
import * as PIXI from "pixi.js";
import 'pixi.js/prepare';
import { firstValueFrom, from, take, filter, map, timeout } from "rxjs";
import Stats from 'stats.js';
import { v4 } from "uuid";
import { sound } from '@pixi/sound';
import { GameData } from "./client/gamedata/GameData";
import { CommunicatorClient } from "./communication/CommunicatorClient";
import { MultiRoom } from "./communication/multi_room_communicator";
import { SocketChannelClient } from "./communication/SocketChannelClient";
import { DebugSettings } from "./debug_settings";
import { Display } from "./display/display_plugin";
import {
    beginPriorityWarmup,
    outfitIdsFromState,
    warmFlightAssets,
    warmGalaxyAssetsInBackground,
} from "./display/flight_asset_warmup";
import {
    AnimationGraphicComponent,
    AnimationGraphicLoadedComponent,
} from "./display/animation_graphic_plugin";
import {
    formatEnteringSystemTitle,
    hideEnteringOverlay,
    setEnteringProgress,
    showEnteringOverlay,
    showFlightLoadError,
} from "./display/flight_load_overlay";
import { domModalManager } from "./ui/dom_modal_manager";
import { flightSceneReadiness, waitForFlightScene } from "./display/flight_scene_ready";
import { texturesFromFrames } from "./display/textures_from_frames";
import {
    getTitleMusicState,
    startTitleMusicOnGesture,
    stopTitleMusic,
} from "./display/music";
import { PixiAppResource } from "./display/pixi_app_resource";
import { ResizeEvent } from "./display/screen_size_plugin";
import { Stage } from "./display/stage_resource";
import { JumpRoutePreviewCallbackResource, MegaSystemMapResource, StarmapResource } from "./display/starmap_plugin";
import { isSpaceportOpen } from "./display/spaceport_plugin";
import { GameDataResource } from "./nova_plugin/game_data_resource";
import {
    FinishJumpEvent,
    InitiateJumpEvent,
    JumpRouteComponent,
    JumpStateComponent,
    restartJumpArrival,
} from "./nova_plugin/jump_plugin";
import {
    conquestLinksFor,
    isArenaMode,
} from "./nova_plugin/conquest_config";
import { copyMovementState } from "nova_ecs/plugins/movement_plugin";
import { variantIndexForCatalog } from "./nova_plugin/system_variants";
import {
    PlayerDeathComponent,
    PlayerDestructionCompleteEvent,
    RespawnRelocationEvent,
} from "./nova_plugin/death_plugin";
import { cloneValue } from 'nova_ecs/patch';
import { stopHyperjumpSounds } from "./display/sound_plugin";
import { WeaponEntries } from "./nova_plugin/fire_weapon_plugin";
import { makeShip } from "./nova_plugin/make_ship";
import { makeBrowserSystem } from "./nova_plugin/make_browser_system";
import { MultiRoomResource, NovaPlugin, SystemComponent } from "./nova_plugin/nova_plugin";
import { extractMatchingStoredOutfits, loadFleetCargoCapacity } from "./nova_plugin/escort_terms";
import { OutfitsStateComponent, outfitsStateFromRecord } from "./nova_plugin/outfit_plugin";
import { PlayerShipSelector } from "./nova_plugin/player_ship_plugin";
import { CompatibilityProfile } from "./nova_plugin/entity_budget";
import {
    LocalPilotIdResource,
    PlayerData,
    PlayerSnapshotSummary,
    PlayerState,
    PlayerStateComponent,
    PlayerStateResource,
    createInitialPlayerState,
    setCargoCapacity,
    cloneDecodedPlayerState,
} from "./nova_plugin/player_state";
import {
    placeShipAtLanding,
    restoreStoredShip,
} from "./nova_plugin/restore_stored_ship";
import { SystemIdResource } from "./nova_plugin/system_id_resource";
import { normalizeRealmMode, RealmGameMode, RealmModeResource, realmRoomId } from "./nova_plugin/realm";
import {
    getPersistentPlayerTokenForRealm,
    setActivePlayerRealm,
} from "./communication/player_identity";
import { ShipComponent } from "./nova_plugin/ship_plugin";
import {
    ServerTeleportAckComponent,
    ServerTeleportComponent,
} from "./nova_plugin/server_teleport";
import { fetchNewPilotState } from "./client/new_pilot_state";
import { getBuildInfo } from "./client/build_info";
import { installPerfTelemetry, PerfTelemetryHandle } from "./client/perf_telemetry";
import type { DebugMenu } from "./client/debug_menu";
import { readDebugToken } from "./client/debug_menu_model";
import { liveMissionWorld, loadMissionWorld } from "./spaceport/mission_bbs";
import { StatusBarResource } from "./display/status_bar";
import {
    EscapeMenu,
    StartMenu,
    StartMenuSelection,
} from "./client/start_menu";

// Fallback hull/system for saves whose ids no longer exist. Replaced by the
// server's New Pilot state (GET /player/new-pilot) during bootstrap, so the
// fallback matches the chär start the server grants.
let INITIAL_PLAYER_STATE = createInitialPlayerState();
const gameData = new GameData();
(window as any).gameData = gameData;
(window as any).PIXI = PIXI;

const app = new PIXI.Application();
if (typeof window !== 'undefined') {
    (window as any).app = app;
    (window as any).novaTitleMusicState = getTitleMusicState;
}

const channel = new SocketChannelClient({});
const communicator = new CommunicatorClient(channel);
(window as any).communicator = communicator;
const multiRoom = new MultiRoom(communicator);
(window as any).multiRoom = multiRoom;

let localPilotId: string | undefined;

function rememberLocalPilotId(pilotId: string | undefined): void {
    if (!pilotId) return;
    localPilotId = pilotId;
    system?.resources.set(LocalPilotIdResource, pilotId);
}

// Keep localPilotId synced whenever the server sends a PlayerData handshake
// (including after switching realms and reconnecting with another realm token).
communicator.messages.pipe(
    filter(({ source }) => source === 'server'),
    map(({ message }) => {
        const directData = PlayerData.decode(message);
        if (isRight(directData)) {
            return directData;
        }
        if (message && typeof message === 'object' && 'message' in message) {
            return PlayerData.decode(message.message);
        }
        return directData;
    }),
    filter(isRight),
    map(decoded => decoded.right),
).subscribe(data => {
    rememberLocalPilotId(data.pilotId);
});

// New servers send this after the normal communicator UUID handshake. The
// timeout keeps clients compatible with older servers that do not send it.
const playerDataPromise = firstValueFrom(communicator.messages.pipe(
    filter(({ source }) => source === 'server'),
    map(({ message }) => {
        const directData = PlayerData.decode(message);
        if (isRight(directData)) {
            return directData;
        }
        // ServerPlugin runs on the main-room communicator, which wraps
        // regular messages in { room, message } for the wire protocol.
        if (message && typeof message === 'object' && 'message' in message) {
            return PlayerData.decode(message.message);
        }
        return directData;
    }),
    filter(isRight),
    map(decoded => decoded.right),
    take(1),
    timeout({ first: 1000 }),
)).catch(() => undefined);

async function loadCompatibilityProfile(): Promise<CompatibilityProfile> {
    try {
        const settings = await gameData.getSettings('game.json');
        if (settings && typeof settings === 'object'
            && 'compatibilityProfile' in settings
            && ((settings as { compatibilityProfile?: unknown })
                .compatibilityProfile === 'classic')) {
            return 'classic';
        }
    } catch {
        // Older servers do not have game.json; modern is the safe default.
    }
    return 'modern';
}

async function loadControlSettings(): Promise<unknown> {
    try {
        return await gameData.getSettings('controls.json');
    } catch {
        return undefined;
    }
}

const PLAYER_STATE_FETCH_TIMEOUT_MS = 5_000;

async function loadPersistedPlayerData(
    token: string = channel.playerToken,
): Promise<PlayerData | undefined> {
    const controller = typeof AbortController !== 'undefined' ? new AbortController() : undefined;
    const timer = controller
        ? setTimeout(() => controller.abort(), PLAYER_STATE_FETCH_TIMEOUT_MS)
        : undefined;
    try {
        const response = await fetch(
            `/player/state?token=${encodeURIComponent(token)}`,
            controller ? { signal: controller.signal } : undefined,
        );
        if (!response.ok) {
            return undefined;
        }
        const decoded = PlayerData.decode(await response.json() as unknown);
        if (isRight(decoded)) {
            rememberLocalPilotId(decoded.right.pilotId);
            return decoded.right;
        }
        return undefined;
    } catch {
        return undefined;
    } finally {
        if (timer !== undefined) clearTimeout(timer);
    }
}

async function switchRealmSession(
    realm: RealmGameMode,
): Promise<PlayerData | undefined> {
    const normalized = normalizeRealmMode(realm);
    setActivePlayerRealm(normalized);
    const token = getPersistentPlayerTokenForRealm(normalized);
    if (channel.setPlayerToken(token)) {
        communicator.uuid = undefined;
        localPilotId = undefined;
    }
    return loadPersistedPlayerData(token);
}

async function waitForCommunicatorUuid() {
    const deadline = Date.now() + 5_000;
    while (!communicator.uuid && Date.now() < deadline) {
        await new Promise(resolve => setTimeout(resolve, 10));
    }
    if (!communicator.uuid) {
        throw new Error('Communicator handshake did not complete');
    }
}

import { reportClientError } from './client/client_telemetry';
export { reportClientError };

if (typeof window !== 'undefined') {
    (window as any).reportClientError = reportClientError;
    window.addEventListener('error', (event) => {
        reportClientError(event.error || event.message, 'uncaught-error');
    });
    window.addEventListener('unhandledrejection', (event) => {
        reportClientError(event.reason, 'unhandled-rejection');
    });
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
                position: movement ? [Math.round(movement.position.x), Math.round(movement.position.y)] : undefined,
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

let world: World | undefined;
let system: World | undefined;
let perfTelemetry: PerfTelemetryHandle | undefined;
(window as any).novaNetworkStats = () => system?.resources.get(NetworkTimingResource)?.stats;
let compatibilityProfile: CompatibilityProfile = 'modern';
let controlSettings: unknown;
let gameRunning = false;
let gamePaused = true;
let tickerInstalled = false;
let mainRoomJoined = false;
let mainMenuTransitioning = false;
// Tracked by uuid rather than by reference: a shipyard purchase replaces the
// entity under the same key, and the menu must carry the ship the pilot
// actually owns now.
let playerShipUuid: string | undefined;
let currentRoomId: string | undefined;

function resetGameplayClocks() {
    for (const gameplayWorld of [world, system]) {
        const time = gameplayWorld?.resources.get(TimeResource);
        if (time) {
            resetWallClock(time);
            gameplayWorld?.resources.get(NetworkTimingResource)?.resetPresentation(time.time);
        }
    }
}

function resumeGameplay() {
    resetGameplayClocks();
    gamePaused = false;
}

async function leaveGameWorld() {
    preloadGeneration++;
    selectedJumpPreloadGeneration++;
    if (!system) {
        return;
    }
    for (const uuid of [...system.entities.keys()]) {
        if (uuid !== 'singleton') {
            system.entities.delete(uuid);
        }
    }
    system.step(); // Let peers know the entity was removed
    const stage = system.resources.get(Stage);
    if (stage) {
        app.stage.removeChild(stage);
    }
    const currentSystemUuid = system.resources.get(SystemIdResource);
    const roomToLeave = currentRoomId ?? currentSystemUuid;
    if (roomToLeave) {
        multiRoom.leave(roomToLeave);
        world?.entities.delete(roomToLeave);
    }
    if (currentSystemUuid && currentSystemUuid !== roomToLeave) {
        world?.entities.delete(currentSystemUuid);
    }
    currentRoomId = undefined;
    // Removing every non-base plugin also unsubscribes the multiplayer
    // communicator, so the old world cannot continue receiving room events.
    await system.removeAllPlugins();
    system = undefined;
}

type SystemTransitionCause = 'initial' | 'hyperjump' | 'respawn';
type TransitionEntity = Entity | ((newSystem: World) => Entity);

const warmedNeighborSystems = new Set<string>();
const inFlightNeighborWarmups = new Map<string, Promise<void>>();
const inFlightSelectedWarmups = new Map<string, Promise<void>>();
let preloadGeneration = 0;
let selectedJumpPreloadGeneration = 0;
let transitionInFlight = false;
let activeTransitionAbort: AbortController | undefined;
let activeTransitionPromise: Promise<void> | undefined;

function warmSystemInBackground(
    systemId: string,
    gameData: GameData,
    app: PIXI.Application,
    mode: 'selected' | 'neighbor' = 'neighbor',
    generation = mode === 'selected' ? selectedJumpPreloadGeneration : preloadGeneration,
): Promise<void> {
    if (!systemId || warmedNeighborSystems.has(systemId)) {
        return Promise.resolve();
    }
    if (mode === 'selected') {
        const existingSelected = inFlightSelectedWarmups.get(systemId);
        if (existingSelected) {
            return existingSelected;
        }
        const releasePriority = beginPriorityWarmup();
        const promise = warmFlightAssets({
            gameData,
            systemId,
            preloadAll: false,
            priority: 5,
            concurrency: 6,
            yieldMs: 0,
            bestEffort: true,
            shouldAbort: () => generation !== selectedJumpPreloadGeneration,
            loadSound: id => gameData.data.Sound.get(id),
            loadFrames: async frames => {
                const textures = await texturesFromFrames(frames);
                await app.renderer.prepare.upload(textures);
            },
        }).then(() => {
            if (generation === selectedJumpPreloadGeneration) {
                warmedNeighborSystems.add(systemId);
            }
        }).catch(e => {
            console.warn("Priority preload for selected system " + systemId + " deferred", e);
        }).finally(() => {
            releasePriority();
            inFlightSelectedWarmups.delete(systemId);
        });
        inFlightSelectedWarmups.set(systemId, promise);
        return promise;
    }

    const existing = inFlightSelectedWarmups.get(systemId) ?? inFlightNeighborWarmups.get(systemId);
    if (existing) {
        return existing;
    }
    const promise = warmFlightAssets({
        gameData,
        systemId,
        preloadAll: false,
        priority: -10,
        concurrency: 2,
        yieldMs: 16,
        bestEffort: true,
        shouldAbort: () => generation !== preloadGeneration,
        loadSound: id => gameData.data.Sound.get(id),
        loadFrames: async frames => {
            const textures = await texturesFromFrames(frames);
            await app.renderer.prepare.upload(textures);
        },
    }).then(() => {
        if (generation === preloadGeneration) {
            warmedNeighborSystems.add(systemId);
        }
    }).catch(e => {
        console.warn("Background warmup for system " + systemId + " deferred", e);
    }).finally(() => {
        inFlightNeighborWarmups.delete(systemId);
    });
    inFlightNeighborWarmups.set(systemId, promise);
    return promise;
}

function preloadJumpRoute(
    route: readonly string[],
    gameData: GameData,
    app: PIXI.Application,
): void {
    const nextHop = route[0];
    if (!nextHop) {
        return;
    }
    const secondHop = route[1];
    const gen = ++selectedJumpPreloadGeneration;
    void (async () => {
        await warmSystemInBackground(nextHop, gameData, app, 'selected', gen);
        if (secondHop && gen === selectedJumpPreloadGeneration) {
            await warmSystemInBackground(secondHop, gameData, app, 'selected', gen);
        }
    })();
}

async function preloadNeighboringSystems(
    currentSystemId: string,
    gameData: GameData,
    app: PIXI.Application,
) {
    const gen = ++preloadGeneration;
    try {
        const currentSystem = await gameData.data.System.get(currentSystemId);
        if (gen !== preloadGeneration) {
            return;
        }
        const conquestNeighbors = conquestLinksFor(currentSystemId);
        const neighborIds = new Set<string>([
            ...(currentSystem?.links ?? []),
            ...conquestNeighbors,
        ]);
        // Warm adjacent systems sequentially at low priority so all linked
        // systems become ready without flooding HTTP connections or starving UI.
        for (const neighborId of neighborIds) {
            if (gen !== preloadGeneration) {
                return;
            }
            await warmSystemInBackground(neighborId, gameData, app, 'neighbor', gen);
        }
    } catch (e) {
        console.warn('Failed to scan neighboring systems for preloading', e);
    }
}

class LoadCancelledError extends Error {
    constructor() {
        super('Flight entry cancelled by pilot');
        this.name = 'LoadCancelledError';
    }
}

function raceCancel<T>(promise: Promise<T>, signal?: AbortSignal): Promise<T> {
    if (!signal) return promise;
    if (signal.aborted) return Promise.reject(new LoadCancelledError());
    return new Promise<T>((resolve, reject) => {
        const onAbort = () => reject(new LoadCancelledError());
        signal.addEventListener('abort', onAbort, { once: true });
        promise.then(
            val => {
                signal.removeEventListener('abort', onAbort);
                resolve(val);
            },
            err => {
                signal.removeEventListener('abort', onAbort);
                reject(err);
            },
        );
    });
}

async function transitionTo(
    { entity, to, uuid }: {
        entity: TransitionEntity,
        to: string,
        uuid: string,
    },
    cause: SystemTransitionCause,
    callerSignal?: AbortSignal,
) {
    if (transitionInFlight) {
        return;
    }
    const transitionAbort = new AbortController();
    const signal = transitionAbort.signal;
    const onCallerAbort = () => transitionAbort.abort();
    if (callerSignal) {
        if (callerSignal.aborted) {
            transitionAbort.abort();
        } else {
            callerSignal.addEventListener('abort', onCallerAbort, { once: true });
        }
    }
    activeTransitionAbort = transitionAbort;
    const run = (async () => {
    const throwIfCancelled = () => {
        if (signal.aborted) {
            throw new LoadCancelledError();
        }
    };
    transitionInFlight = true;
    const releasePriority = beginPriorityWarmup();
    const wasPaused = gamePaused;
    gamePaused = true;
    const systemDataPromise = gameData.data.System.get(to, 20).catch(() => undefined);
    let overlayFallbackTimeout: ReturnType<typeof setTimeout> | undefined;
    let overlayVisible = cause !== 'hyperjump';
    const initialRealm = world?.resources.get(PlayerStateResource)?.gameMode ?? 'story';
    const cachedSystemName = gameData.data.System.getCached?.(to)?.name;
    let overlayTitle = formatEnteringSystemTitle(cachedSystemName, initialRealm);
    let latestPct = cause === 'hyperjump' ? 50 : 0;
    let latestLabel = cause === 'hyperjump'
        ? 'Preparing destination system...'
        : 'Scanning stellar catalog...';
    if (overlayVisible && !signal?.aborted) {
        showEnteringOverlay(overlayTitle, latestPct, latestLabel);
    } else if (!signal?.aborted) {
        // For hyperjump, the white departure flash covers the transition. Only show the
        // progress bar as a fallback if warmup or room connection takes >1200ms, and
        // once visible keep updating it live so it never appears frozen.
        overlayFallbackTimeout = setTimeout(() => {
            if (signal?.aborted) return;
            overlayVisible = true;
            showEnteringOverlay(overlayTitle, latestPct, latestLabel);
        }, 1200);
    }
    const updateProgress = (pct: number, label: string) => {
        if (signal?.aborted) return;
        latestPct = pct;
        latestLabel = label;
        if (overlayVisible) {
            setEnteringProgress(pct, label);
        }
    };
    try {
        throwIfCancelled();
        const heldKeyboardEvents = snapshotHeldKeyboardEvents(system);
        if (system) {
            // Track any keyup or focus loss while the old world's KeyboardPlugin tears down
            // asynchronously so a key released mid-transition never gets stuck in the new system.
            const onTransitionKeyup = (event: KeyboardEvent) => {
                const releasedKey = event.code || event.key;
                for (let i = heldKeyboardEvents.length - 1; i >= 0; i--) {
                    const held = heldKeyboardEvents[i]!;
                    if ((held.code || held.key) === releasedKey) {
                        heldKeyboardEvents.splice(i, 1);
                    }
                }
            };
            const onTransitionBlur = () => {
                heldKeyboardEvents.length = 0;
            };
            const onTransitionVisibility = () => {
                if (document.hidden) {
                    heldKeyboardEvents.length = 0;
                }
            };
            document.addEventListener('keyup', onTransitionKeyup, true);
            window.addEventListener('blur', onTransitionBlur);
            document.addEventListener('visibilitychange', onTransitionVisibility);
            try {
                await leaveGameWorld();
            } finally {
                document.removeEventListener('keyup', onTransitionKeyup, true);
                window.removeEventListener('blur', onTransitionBlur);
                document.removeEventListener('visibilitychange', onTransitionVisibility);
            }
        }

        const newSystem = makeBrowserSystem(to, gameData, compatibilityProfile, heldKeyboardEvents);
        system = newSystem;
        perfTelemetry?.onSystemChange(to);
        const transitionEntity = typeof entity === 'function'
            ? entity(newSystem) : entity;
        (window as any).novaDebug = new DebugSettings(newSystem, (window as any).novaDebug);

        (window as any).system = newSystem;
        newSystem.resources.set(PixiAppResource, app);
        if (localPilotId) {
            newSystem.resources.set(LocalPilotIdResource, localPilotId);
        }
        newSystem.resources.set(JumpRoutePreviewCallbackResource, route => {
            preloadJumpRoute(route, gameData as GameData, app);
        });
        let lastObservedNextHop: string | undefined;
        let lastObservedSecondHop: string | undefined;
        newSystem.addSystem(new System({
            name: 'PreloadJumpTargetSystem',
            args: [PlayerShipSelector, JumpRouteComponent] as const,
            step(_playerShip, jumpRoute) {
                const first = jumpRoute.route[0];
                const second = jumpRoute.route[1];
                if (first !== lastObservedNextHop || second !== lastObservedSecondHop) {
                    lastObservedNextHop = first;
                    lastObservedSecondHop = second;
                    if (first) {
                        preloadJumpRoute(jumpRoute.route, gameData as GameData, app);
                    }
                }
            },
        }));
        await raceCancel(newSystem.addPlugin(Display), signal);
        throwIfCancelled();

        const newStage = newSystem.resources.get(Stage);
        if (!newStage) {
            throw new Error('World did not have Pixi Stage');
        }
        app.stage.addChild(newStage);
        // Reveal only once hulls and stellars have sprites. Otherwise Enter Ship
        // cuts to an empty starfield and things pop in one atlas later.
        newStage.visible = false;

        const realmMode = transitionEntity.components.get(PlayerStateComponent)?.gameMode
            ?? world?.resources.get(PlayerStateResource)?.gameMode
            ?? 'story';
        const systemData = await raceCancel(systemDataPromise, signal);
        overlayTitle = formatEnteringSystemTitle(systemData?.name, realmMode);
        if (overlayVisible && !signal?.aborted) {
            showEnteringOverlay(overlayTitle, Math.max(5, latestPct), 'Preloading assets...');
        }

        // Reuse any high-priority warmup already in flight for this destination,
        // bounded so a stalled background fetch can never block entry forever.
        const pendingWarmup = inFlightSelectedWarmups.get(to);
        if (pendingWarmup) {
            await raceCancel(Promise.race([
                pendingWarmup,
                new Promise<void>(resolve => setTimeout(resolve, 8_000)),
            ]), signal);
        }
        // Skip redundant metadata/texture walk when hyperjumping into a system
        // that was already preloaded in full via adjacent or selection preload.
        if (!(cause === 'hyperjump' && warmedNeighborSystems.has(to))) {
            // Do not publish the player into combat while its hull or weapon art is
            // still downloading. Later room entries reuse the loaded atlas cache.
            await raceCancel(firstValueFrom(from(warmFlightAssets({
                gameData,
                systemId: to,
                preloadAll: false,
                priority: 20,
                concurrency: 8,
                bestEffort: cause === 'hyperjump',
                shouldAbort: () => Boolean(signal?.aborted),
                playerShipId: transitionEntity.components.get(ShipComponent)?.id,
                extraOutfitIds: outfitIdsFromState(
                    transitionEntity.components.get(OutfitsStateComponent)),
                weaponEntries: newSystem.resources.get(WeaponEntries),
                loadSound: id => gameData.data.Sound.get(id),
                loadFrames: async frames => {
                    const textures = await texturesFromFrames(frames);
                    await app.renderer.prepare.upload(textures);
                },
                onProgress: progress => {
                    const percent = Math.min(85, Math.round(5 + progress.fraction * 80));
                    updateProgress(percent, progress.label);
                },
            })).pipe(timeout(60_000))), signal);
            warmedNeighborSystems.add(to);
        }
        throwIfCancelled();

        updateProgress(87, 'Connecting to star system...');
        newSystem.resources.set(RealmModeResource, realmMode);
        const roomId = realmRoomId(realmMode, to);
        currentRoomId = roomId;
        const room = multiRoom.join(roomId);
        await raceCancel(newSystem.addPlugin(multiplayer(room, undefined, {
            // `?movement=legacy` restores owner-authored ship movement.
            inputPrediction: new URLSearchParams(window.location.search)
                .get('movement') !== 'legacy',
        })), signal);
        throwIfCancelled();

        const failedTransition = async (error: unknown) => {
            if (error instanceof LoadCancelledError) {
                return;
            }
            console.error('Failed to enter system', error);
            reportClientError(error, 'failedTransition');
            gamePaused = true;
            await showFlightLoadError(error);
            await returnToMainMenu();
        };
        const scheduleTransition = (
            transition: { entity: TransitionEntity; to: string; uuid: string },
            nextCause: SystemTransitionCause,
        ) => {
            // Defer out of the active world.step() so leaveGameWorld() never
            // calls system.step() re-entrantly during JumpLifecycleSystem.
            queueMicrotask(() => {
                void transitionTo(transition, nextCause).catch(failedTransition);
            });
        };
        newSystem.events.get(FinishJumpEvent).subscribe(transition =>
            scheduleTransition(transition, 'hyperjump'));
        newSystem.events.get(InitiateJumpEvent).subscribe(({ to: targetSystem }) => {
            preloadJumpRoute([targetSystem], gameData as GameData, app);
        });
        newSystem.events.get(RespawnRelocationEvent).subscribe(transition =>
            scheduleTransition(transition, 'respawn'));
        newSystem.events.get(PlayerDestructionCompleteEvent)
            .subscribe(({ playerUuid }) => {
                if (playerUuid !== uuid || !gameRunning) {
                    return;
                }
                // Buying a ship replaces the entity under this uuid, so the
                // captured one can be a hull the pilot no longer flies.
                const ship = newSystem.entities.get(uuid) ?? transitionEntity;
                const death = ship.components.get(PlayerDeathComponent);
                if (death?.outcome !== 'killed') {
                    return;
                }
                void returnToMainMenu(
                    ship.components.get(PlayerStateComponent));
            });

        if (!world) {
            throw new Error('Game world was not initialized');
        }
        world.entities.set(roomId, new Entity()
            .addComponent(SystemComponent, newSystem));

        // Wait for the server to connect
        if (!room.peers.current.value.has('server')) {
            updateProgress(89, 'Awaiting server handshake...');
            await raceCancel(firstValueFrom(room.peers.current.pipe(
                filter(peers => peers.has('server')), timeout(30_000))), signal);
        }
        throwIfCancelled();
        const arrivalJumpSnapshot = cause === 'hyperjump'
            ? cloneValue(transitionEntity.components.get(JumpStateComponent))
            : undefined;
        const arrivalMovementSnapshot = cause === 'hyperjump'
            && transitionEntity.components.has(MovementStateComponent)
            ? copyMovementState(transitionEntity.components.get(MovementStateComponent)!)
            : undefined;
        if (cause === 'hyperjump') {
            restartJumpArrival(transitionEntity);
        }
        transitionEntity.components.delete(AnimationGraphicComponent);
        transitionEntity.components.delete(AnimationGraphicLoadedComponent);
        transitionEntity.components.delete(ServerTeleportComponent);
        transitionEntity.components.delete(ServerTeleportAckComponent);
        newSystem.entities.set(uuid, transitionEntity);
        resetGameplayClocks();
        {
            updateProgress(92, 'Initializing flight scene...');
            const ready = await raceCancel(waitForFlightScene({
                step: () => world?.step(),
                afterStep: async () => {
                    const pending = newSystem.resources.get(AsyncSystemResource);
                    if (pending) {
                        await Promise.race([
                            pending.done,
                            new Promise(resolve => setTimeout(resolve, 16)),
                        ]);
                    }
                },
                entities: () => newSystem.entities,
                playerUuid: uuid,
                expectedPlanetCount: systemData?.planets.length ?? 0,
                snapshotRequested: () => Boolean(
                    newSystem.singletonEntity.components.get(Comms)
                        ?.initialStateReceived),
                shouldAbort: () => Boolean(signal?.aborted),
                onProgress: (readiness, snapshotReady) => {
                    if (!snapshotReady) {
                        updateProgress(94, 'Receiving sector snapshot...');
                    } else if (!readiness.planetsReady) {
                        updateProgress(96, 'Rendering planets...');
                    } else if (!readiness.playerReady) {
                        updateProgress(98, 'Rendering ship...');
                    } else {
                        updateProgress(100, 'Entering cockpit...');
                    }
                },
            }), signal);
            throwIfCancelled();
            if (!ready) {
                const commsState = newSystem.singletonEntity.components.get(Comms);
                const diag = {
                    roomId,
                    cause,
                    ...flightSceneReadiness(newSystem.entities, uuid, systemData?.planets.length ?? 0),
                    snapshotRequested: commsState?.initialStateRequested,
                    snapshotReceived: commsState?.initialStateReceived,
                    connected: room.connected.value,
                    roomPeers: [...room.peers.current.value],
                    entityCount: newSystem.entities.size,
                };
                console.error('Flight scene readiness timeout', JSON.stringify(diag));
                reportClientError(new Error(`Flight scene readiness timeout: ${JSON.stringify(diag)}`), 'flightSceneTimeout', to);
                throw new Error('The flight scene did not finish loading. Please retry entering the game.');
            }
            updateProgress(100, 'All systems ready');
            resetGameplayClocks();
            if (cause === 'hyperjump') {
                const liveShip = newSystem.entities.get(uuid) ?? transitionEntity;
                if (arrivalMovementSnapshot) {
                    liveShip.components.set(
                        MovementStateComponent,
                        copyMovementState(arrivalMovementSnapshot),
                    );
                }
                if (arrivalJumpSnapshot) {
                    liveShip.components.set(JumpStateComponent, {
                        ...arrivalJumpSnapshot,
                        phase: 'arriving' as const,
                        arrivalSoundPending: true,
                    });
                }
                restartJumpArrival(
                    liveShip,
                    newSystem.resources.get(TimeResource)?.time,
                );
            }
            newStage.visible = true;
            // Release priority pause before starting background preloads for
            // the newly entered system's adjacent links and remaining route.
            releasePriority();
            const remainingRoute = (newSystem.entities.get(uuid) ?? transitionEntity)
                .components.get(JumpRouteComponent)?.route;
            if (remainingRoute && remainingRoute.length > 0) {
                preloadJumpRoute(remainingRoute, gameData as GameData, app);
            }
            void preloadNeighboringSystems(to, gameData as GameData, app);
            warmGalaxyAssetsInBackground({
                gameData,
                weaponEntries: newSystem.resources.get(WeaponEntries),
                loadSound: id => gameData.data.Sound.get(id),
                loadFrames: async frames => {
                    const textures = await texturesFromFrames(frames);
                    await app.renderer.prepare.upload(textures);
                },
            });
        }
    } catch (error) {
        await leaveGameWorld();
        throw error;
    } finally {
        overlayVisible = false;
        releasePriority();
        transitionInFlight = false;
        if (activeTransitionAbort === transitionAbort) {
            activeTransitionAbort = undefined;
        }
        callerSignal?.removeEventListener('abort', onCallerAbort);
        if (overlayFallbackTimeout) clearTimeout(overlayFallbackTimeout);
        hideEnteringOverlay();
        if (!wasPaused && gameRunning && !signal.aborted) resumeGameplay();
    }
    })();
    activeTransitionPromise = run;
    try {
        await run;
    } finally {
        if (activeTransitionPromise === run) {
            activeTransitionPromise = undefined;
        }
    }
}

async function startGame(
    selection: StartMenuSelection,
) {
    const abortController = new AbortController();
    const signal = abortController.signal;
    const cancelLoad = () => abortController.abort();
    const initialTitle = formatEnteringSystemTitle(
        selection.playerState.currentSystem
            ? gameData.data.System.getCached?.(selection.playerState.currentSystem)?.name
            : undefined,
        selection.playerState.gameMode,
    );
    showEnteringOverlay(initialTitle, 2, 'Establishing pilot uplink...', {
        onCancel: cancelLoad,
    });
    try {
        const launchRealm = normalizeRealmMode(selection.playerState.gameMode);
        setActivePlayerRealm(launchRealm);
        const realmToken = getPersistentPlayerTokenForRealm(launchRealm);
        if (channel.setPlayerToken(realmToken)) {
            communicator.uuid = undefined;
        }
        await raceCancel(waitForCommunicatorUuid(), signal);
        if (signal.aborted) throw new LoadCancelledError();
        setEnteringProgress(5, 'Loading core universe plugins...');
        world = new World();
        world.resources.set(GameDataResource, gameData);
        const mainRoom = multiRoom.join('main room');
        mainRoomJoined = true;
        await raceCancel(world.addPlugin(multiplayer(mainRoom)), signal);
        world.resources.set(MultiRoomResource, multiRoom);
        await raceCancel(world.addPlugin(NovaPlugin), signal);
        if (signal.aborted) throw new LoadCancelledError();

        // Make the player's ship
        const ids = await raceCancel(gameData.ids, signal);
        const playerState = selection.playerState;
        const requestedShip = playerState.shipId;
        const shipId = ids.Ship.includes(requestedShip)
            ? requestedShip : INITIAL_PLAYER_STATE.shipId;
        const shipData = await raceCancel(gameData.data.Ship.get(shipId), signal);
        const authoritativeArenaOutfits: Array<[string, number]> | undefined =
            isArenaMode(playerState) && playerState.installedOutfits !== undefined
                ? [
                    ...Object.entries(playerState.installedOutfits),
                    ...Object.entries(playerState.combatResources?.ammo ?? {})
                        .filter(([, count]) => count > 0),
                ]
                : undefined;
        const matchingStoredOutfits = authoritativeArenaOutfits
            ?? extractMatchingStoredOutfits(selection.ship, shipId);
        const initialOutfitEntries: Array<[string, number]> = matchingStoredOutfits
            ?? Object.entries(shipData.outfits);
        const initialCargoCapacity = await raceCancel(
            loadFleetCargoCapacity(shipData, initialOutfitEntries, playerState.escorts, gameData),
            signal,
        );
        setCargoCapacity(playerState, initialCargoCapacity);
        world.resources.set(PlayerStateResource, playerState);
        const preparePlayerShip = (newSystem: World) => {
            const fallback = makeShip(shipData);
            const serializer = newSystem.resources.get(SerializerResource);
            const result = serializer
                ? restoreStoredShip(
                    serializer, selection.ship, fallback, shipId)
                : {
                    entity: fallback,
                    restored: false,
                    skippedComponents: [],
                    fallbackReason: selection.ship === undefined
                        ? undefined : 'invalid-entity' as const,
                };
            if (result.skippedComponents.length > 0) {
                console.warn(`Skipped stored ship components: ${
                    result.skippedComponents.join(', ')}`);
            }
            if (selection.ship !== undefined && !result.restored) {
                console.warn('Stored ship was unusable; using a fresh hull');
            }
            const shipEntity = result.entity;
            if (authoritativeArenaOutfits !== undefined) {
                const record: Record<string, number> = {};
                for (const [id, count] of authoritativeArenaOutfits) {
                    if (count > 0) record[id] = count;
                }
                shipEntity.components.set(OutfitsStateComponent, outfitsStateFromRecord(record));
            }
            placeShipAtLanding(shipEntity, playerState.lastLandedPosition);
            shipEntity.components.set(PlayerStateComponent, playerState);
            shipEntity.components.set(MultiplayerData, {
                owner: communicator.uuid!,
            });
            shipEntity.components.set(PlayerShipSelector, undefined);
            return shipEntity;
        };
        let requestedSystem = playerState.currentSystem
            || INITIAL_PLAYER_STATE.currentSystem;
        // Saves from before hidden storyline clones were excluded from jumps can
        // sit in one (e.g. Sol 531 instead of 130); move them to the visible one.
        await raceCancel(gameData.preloadData, signal);
        if (signal.aborted) throw new LoadCancelledError();
        const variants = variantIndexForCatalog(gameData.data.System);
        if (variants) {
            const visible = variants.visibleVariant(requestedSystem, playerState.missionBits);
            if (visible !== requestedSystem) {
                requestedSystem = visible;
                playerState.currentSystem = visible;
            }
            if (playerState.lastLandedSystem) {
                playerState.lastLandedSystem = variants.visibleVariant(
                    playerState.lastLandedSystem, playerState.missionBits);
            }
            if (playerState.lastLandedPlanet) {
                playerState.lastLandedPlanet = variants.livePlanetCopy(
                    playerState.lastLandedPlanet, playerState.missionBits,
                    id => gameData.data.Planet.getCached(id));
            }
        }
        const systemId = ids.System.includes(requestedSystem)
            ? requestedSystem : INITIAL_PLAYER_STATE.currentSystem;

        playerShipUuid = v4();
        await transitionTo({
            entity: preparePlayerShip,
            to: systemId,
            uuid: playerShipUuid,
        }, 'initial', signal);
        stopTitleMusic();
        gameRunning = true;
        resumeGameplay();
    } finally {
        hideEnteringOverlay();
    }

    (window as any).world = world;

    function resize() {
        app.renderer.resize(window.innerWidth, window.innerHeight);
        system?.emit(ResizeEvent, { x: window.innerWidth, y: window.innerHeight });
    }
    window.onresize = resize;

    if (!tickerInstalled) {
        const params = new URLSearchParams(window.location.search);
        const stats = params.get('stats') === '1' || params.has('debug')
            ? new Stats()
            : undefined;
        if (stats) {
            document.body.appendChild(stats.dom);
        }
        app.ticker.add(() => {
            stats?.begin();
            if (!gamePaused) {
                if (perfTelemetry) {
                    const stepStart = performance.now();
                    try {
                        world?.step();
                    } finally {
                        perfTelemetry.noteStep(performance.now() - stepStart);
                    }
                } else {
                    world?.step();
                }
            }
            stats?.end();
        });
        tickerInstalled = true;
    }
}

async function loadSnapshotSummaries(): Promise<PlayerSnapshotSummary[]> {
    try {
        const response = await fetch(
            `/player/snapshots?token=${encodeURIComponent(channel.playerToken)}`);
        if (!response.ok) {
            return [];
        }
        const raw = await response.json() as unknown;
        if (!Array.isArray(raw)) {
            return [];
        }
        return raw
            .map(value => PlayerSnapshotSummary.decode(value))
            .filter(isRight)
            .map(decoded => decoded.right);
    } catch {
        return [];
    }
}

async function archivePilotSnapshot(request: {
    state: PlayerState;
    ship?: EncodedEntity;
    replaceCurrent?: PlayerState;
    replaceShip?: EncodedEntity;
}): Promise<PlayerSnapshotSummary[] | undefined> {
    try {
        const response = await fetch('/player/snapshots', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
                token: channel.playerToken,
                state: request.state,
                ...(request.ship === undefined
                    ? {}
                    : { ship: request.ship }),
                ...(request.replaceCurrent === undefined
                    ? {}
                    : { replaceCurrent: request.replaceCurrent }),
                ...(request.replaceShip === undefined
                    ? {}
                    : { replaceShip: request.replaceShip }),
                reason: 'manual',
            }),
        });
        if (!response.ok) {
            return undefined;
        }
        const raw = await response.json() as unknown;
        if (!Array.isArray(raw)) {
            return undefined;
        }
        return raw
            .map(value => PlayerSnapshotSummary.decode(value))
            .filter(isRight)
            .map(decoded => decoded.right);
    } catch {
        return undefined;
    }
}

async function archiveDeathPilotIfNeeded(
    state: PlayerState,
    ship?: EncodedEntity,
): Promise<PlayerSnapshotSummary[] | undefined> {
    if (state.diedAt === undefined) {
        return undefined;
    }
    const existing = await loadSnapshotSummaries();
    const alreadyArchived = existing.some(snapshot =>
        snapshot.diedAt === state.diedAt
        && snapshot.pilotName === state.pilotName);
    if (alreadyArchived) {
        return existing;
    }
    return archivePilotSnapshot({ state, ship });
}

async function restoreSnapshot(snapshotId: string): Promise<PlayerData | undefined> {
    const response = await fetch(
        `/player/snapshots/${encodeURIComponent(snapshotId)}/restore`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ token: channel.playerToken }),
        });
    if (!response.ok) {
        return undefined;
    }
    const decoded = PlayerData.decode(await response.json() as unknown);
    if (isRight(decoded)) {
        rememberLocalPilotId(decoded.right.pilotId);
        return decoded.right;
    }
    return undefined;
}

function removeBootShell(): void {
    document.getElementById('nova-boot-shell')?.remove();
}

async function showMainMenu(playerData: PlayerData | undefined) {
    removeBootShell();
    escapeMenu.hide();
    startTitleMusicOnGesture();
    const menu = new StartMenu(gameData, {
        compatibilityProfile,
        controls: controlSettings,
        loadRealmPlayerData: switchRealmSession,
    });
    const selection = await menu.show(
        playerData,
        restoreSnapshot,
        loadSnapshotSummaries,
        archivePilotSnapshot,
    );
    try {
        await startGame(selection);
    } catch (error) {
        if (mainRoomJoined) {
            multiRoom.leave('main room');
            mainRoomJoined = false;
        }
        await world?.removeAllPlugins();
        world = undefined;
        playerShipUuid = undefined;
        if (!(error instanceof LoadCancelledError)) {
            console.error('Failed to enter game', error);
            await showFlightLoadError(error);
        }
        const sameRealm = Boolean(playerData?.playerState)
            && normalizeRealmMode(playerData?.playerState?.gameMode)
                === normalizeRealmMode(selection.playerState.gameMode);
        const retryPlayerData: PlayerData = {
            ...(sameRealm ? playerData : undefined),
            uuid: communicator.uuid ?? 'client',
            ...(localPilotId ? { pilotId: localPilotId } : {}),
            playerState: selection.playerState,
        };
        if (selection.ship !== undefined) {
            retryPlayerData.ship = selection.ship;
        } else {
            delete retryPlayerData.ship;
        }
        if (!sameRealm || !selection.continued) {
            delete retryPlayerData.savedAt;
            delete retryPlayerData.quarantine;
        }
        if (!sameRealm) {
            delete retryPlayerData.snapshots;
        }
        await showMainMenu(retryPlayerData);
    }
}

async function returnToMainMenu(playerState?: PlayerState) {
    if (!gameRunning || mainMenuTransitioning) {
        return;
    }
    mainMenuTransitioning = true;
    gamePaused = true;
    gameRunning = false;
    try {
        activeTransitionAbort?.abort();
        if (activeTransitionPromise) {
            await activeTransitionPromise.catch(() => undefined);
        }
        // Snapshot player state before leaving the world so the menu keeps an
        // isolated copy after world teardown.
        const raw = playerState ?? world?.resources.get(PlayerStateResource);
        const currentState = (raw ? cloneDecodedPlayerState(raw) : undefined) ?? raw;
        const serializer = system?.resources.get(SerializerResource);
        let currentShip;
        try {
            const liveShip = playerShipUuid
                ? system?.entities.get(playerShipUuid) : undefined;
            currentShip = serializer && liveShip
                ? serializer.encode(liveShip) : undefined;
        } catch (error) {
            console.warn('Could not retain the current ship for the menu', error);
        }
        const currentPlayerData = currentState
            ? {
                uuid: communicator.uuid ?? 'client',
                ...(localPilotId ? { pilotId: localPilotId } : {}),
                system: currentState.currentSystem,
                savedAt: Date.now(),
                playerState: currentState,
                snapshots: await archiveDeathPilotIfNeeded(
                    currentState, currentShip)
                    ?? await loadSnapshotSummaries(),
                ...(currentShip === undefined ? {} : { ship: currentShip }),
            }
            : await loadPersistedPlayerData(channel.playerToken);
        await leaveGameWorld();
        playerShipUuid = undefined;
        if (mainRoomJoined) {
            multiRoom.leave('main room');
            mainRoomJoined = false;
        }
        await world?.removeAllPlugins();
        world = undefined;
        await showMainMenu(currentPlayerData);
    } finally {
        mainMenuTransitioning = false;
    }
}

const unlockAudio = () => {
    try {
        sound.disableAutoPause = true;
        const audioContext = (sound.context as any)?.audioContext;
        if (audioContext && typeof audioContext.resume === 'function') {
            void audioContext.resume();
        }
    } catch {}
    window.removeEventListener('pointerdown', unlockAudio, true);
    window.removeEventListener('keydown', unlockAudio, true);
};
window.addEventListener('pointerdown', unlockAudio, true);
window.addEventListener('keydown', unlockAudio, true);

const escapeMenu = new EscapeMenu(
    resumeGameplay,
    returnToMainMenu,
);

let debugMenu: DebugMenu | undefined;

// Runs in bubble phase so DomModalManager (capture phase on window) closes any
// open Spaceport, Pilot, Comms, Starmap, EscapeMenu, or DebugMenu modal first.
window.addEventListener('keydown', event => {
    if (event.key !== 'Escape' || event.repeat || !gameRunning || event.defaultPrevented) {
        return;
    }
    const megaMap = system?.resources.get(MegaSystemMapResource);
    if (megaMap?.visible) {
        event.preventDefault();
        event.stopPropagation();
        megaMap.hide();
        return;
    }
    const starmap = system?.resources.get(StarmapResource);
    if (starmap?.container.visible) {
        event.preventDefault();
        event.stopPropagation();
        starmap.done();
        return;
    }
    if (system && isSpaceportOpen(system)) {
        return;
    }
    if (domModalManager.hasOpenModal() || debugMenu?.visible || escapeMenu.visible) {
        return;
    }
    event.preventDefault();
    event.stopPropagation();
    gamePaused = true;
    escapeMenu.show();
});

async function bootstrap() {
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
                    adapter.features.has(f)
                );
                const device = await adapter.requestDevice({
                    requiredFeatures,
                    requiredLimits,
                });
                gpuConfig = { adapter, device };
                console.log(`[WebGPU] Configured device with maxTextureDimension2D: ${adapter.limits.maxTextureDimension2D}`);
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
        preserveDrawingBuffer: new URLSearchParams(window.location.search).get('preserveDrawingBuffer') === '1',
        preference: 'webgpu',
        gpu: gpuConfig,
    });
    document.body.appendChild(app.canvas);
    perfTelemetry = installPerfTelemetry({
        app,
        getSystem: () => system,
        buildVersion: getBuildInfo().commit,
    });
    if (perfTelemetry) {
        const telemetry = perfTelemetry;
        (window as any).novaPerfStats = {
            isEnabled: () => telemetry.isEnabled(),
            setEnabled: (enabled: boolean) => telemetry.setEnabled(enabled),
            lastSample: () => telemetry.lastSample,
            flush: () => telemetry.flush('periodic'),
        };
    }
    startTitleMusicOnGesture();

    [compatibilityProfile, controlSettings, INITIAL_PLAYER_STATE] = await Promise.all([
        loadCompatibilityProfile(),
        loadControlSettings(),
        fetchNewPilotState(),
    ]);
    const initialPlayerData = await loadPersistedPlayerData()
        ?? await playerDataPromise;
    rememberLocalPilotId(initialPlayerData?.pilotId);
    // Only load and install the debug menu chunk when this browser actually
    // holds a debug token (`?debug=<token>`, remembered in localStorage).
    if (readDebugToken(window.location.search, window.localStorage)) {
        void import('./client/debug_menu')
            .then(({ installDebugMenu }) => installDebugMenu({
                gameData,
                player: () => {
                    const entity = gameRunning && playerShipUuid
                        ? system?.entities.get(playerShipUuid) : undefined;
                    return entity && system && entity.components.has(PlayerShipSelector)
                        ? { entity, world: system } : undefined;
                },
                statusBarWidth: () => system?.resources.get(StatusBarResource)?.width ?? 0,
                missionWorld: async state => liveMissionWorld(
                    await loadMissionWorld(gameData), state.missionBits),
            }, () => channel.playerToken))
            .then(menu => { debugMenu = menu; })
            .catch(err => { console.warn('Failed to load debug menu chunk', err); });
    }
    await showMainMenu(initialPlayerData);
}

void bootstrap().catch(error => {
    console.error('Failed to start NovaJS', error);
    removeBootShell();
    void showFlightLoadError(error).then(() => window.location.reload());
});




