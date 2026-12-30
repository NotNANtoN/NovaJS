import { sound } from '@pixi/sound';
import type { World } from 'nova_ecs/world';
import * as PIXI from 'pixi.js';
import 'pixi.js/prepare';
import { v4 } from 'uuid';
import { getBuildInfo } from './client/build_info';
import {
    BrowserSession,
    buildRetryPlayerData,
} from './client/browser_session';
import {
    exposePerfTelemetryOnWindow,
    initPixiApplication,
    installAudioUnlock,
    installDebugMenuIfAuthorized,
    installEscapeKeyHandler,
    installWindowDiagnostics,
    maybeInstallStatsOverlay,
    removeBootShell,
    StatsHandle,
} from './client/browser_ui_bridge';
import { reportClientError } from './client/client_telemetry';
import type { DebugMenu } from './client/debug_menu';
import { GameData } from './client/gamedata/GameData';
import { LoadCancelledError, raceCancel } from './client/load_cancellation';
import { installPerfTelemetry, PerfTelemetryHandle } from './client/perf_telemetry';
import {
    EscapeMenu,
    StartMenu,
    StartMenuSelection,
} from './client/start_menu';
import type {
    SystemTransitionController,
} from './client/system_transition';
import { CommunicatorClient } from './communication/CommunicatorClient';
import { MultiRoom } from './communication/multi_room_communicator';
import { SocketChannelClient } from './communication/SocketChannelClient';
import {
    formatEnteringSystemTitle,
    hideEnteringOverlay,
    setEnteringProgress,
    showEnteringOverlay,
    showFlightLoadError,
} from './display/flight_load_overlay';
import {
    getTitleMusicState,
    startTitleMusicOnGesture,
    stopTitleMusic,
} from './display/music';
import type { CompatibilityProfile } from './nova_plugin/entity_budget';
import { fetchNewPilotState } from './client/new_pilot_state';
import {
    cloneDecodedPlayerState,
    createInitialPlayerState,
    LocalPilotIdResource,
    PlayerData,
    PlayerState,
    PlayerStateResource,
} from './nova_plugin/player_state';

export { reportClientError };

type FlightRuntimeModule = typeof import('./client/system_transition');

// Cached dynamic loader for the flight engine (`Display`, `Spaceport`, `Starmap`,
// `NovaPlugin`, and system transition controller). Keeping this out of the initial
// bundle lets the Start Menu boot quickly without downloading in-flight UI/systems.
let flightRuntimePromise: Promise<FlightRuntimeModule> | undefined;
let flightRuntimeModule: FlightRuntimeModule | undefined;
function loadFlightRuntime(): Promise<FlightRuntimeModule> {
    if (!flightRuntimePromise) {
        flightRuntimePromise = import('./client/system_transition')
            .then(mod => {
                flightRuntimeModule = mod;
                return mod;
            })
            .catch(error => {
                flightRuntimePromise = undefined;
                throw error;
            });
    }
    return flightRuntimePromise;
}

// Fallback hull/system for saves whose ids no longer exist. Replaced by the
// server's New Pilot state (GET /player/new-pilot) during bootstrap, so the
// fallback matches the chär start the server grants.
let initialPlayerState = createInitialPlayerState();

const gameData = new GameData();
const app = new PIXI.Application();
const channel = new SocketChannelClient({});
const communicator = new CommunicatorClient(channel);
const multiRoom = new MultiRoom(communicator);

if (typeof window !== 'undefined') {
    (window as any).gameData = gameData;
    (window as any).PIXI = PIXI;
    (window as any).app = app;
    (window as any).novaTitleMusicState = getTitleMusicState;
    (window as any).communicator = communicator;
    (window as any).multiRoom = multiRoom;
}

let world: World | undefined;
let system: World | undefined;
let perfTelemetry: PerfTelemetryHandle | undefined;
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
let debugMenu: DebugMenu | undefined;
let transitionController: SystemTransitionController | undefined;

const session = new BrowserSession({
    channel,
    communicator,
    gameData,
    onLocalPilotId: pilotId => {
        system?.resources.set(LocalPilotIdResource, pilotId);
    },
});

installWindowDiagnostics({ getSystem: () => system });
installAudioUnlock(sound);

function resetGameplayClocks(): void {
    flightRuntimeModule?.resetWorldClocks([world, system]);
}

function resumeGameplay(): void {
    resetGameplayClocks();
    gamePaused = false;
}

function ensureTransitionController(
    runtime: FlightRuntimeModule,
): SystemTransitionController {
    if (!transitionController) {
        const preloader = new runtime.SystemPreloader(gameData, app);
        transitionController = new runtime.SystemTransitionController({
            app,
            gameData,
            multiRoom,
            preloader,
            getWorld: () => world,
            getSystem: () => system,
            setSystem: next => { system = next; },
            getCurrentRoomId: () => currentRoomId,
            setCurrentRoomId: next => { currentRoomId = next; },
            getCompatibilityProfile: () => compatibilityProfile,
            getLocalPilotId: () => session.localPilotId,
            isGameRunning: () => gameRunning,
            isGamePaused: () => gamePaused,
            setGamePaused: paused => { gamePaused = paused; },
            resumeGameplay,
            onSystemChanged: to => perfTelemetry?.onSystemChange(to),
            returnToMainMenu,
        });
    }
    return transitionController;
}

function installGameLoop(): void {
    window.onresize = () => {
        app.renderer.resize(window.innerWidth, window.innerHeight);
        flightRuntimeModule?.emitResizeToSystem(system, window.innerWidth, window.innerHeight);
    };
    if (tickerInstalled) {
        return;
    }
    let stats: StatsHandle | undefined;
    maybeInstallStatsOverlay(window.location.search, loaded => {
        stats = loaded;
    });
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

async function startGame(selection: StartMenuSelection): Promise<void> {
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
        session.activateRealmToken(selection.playerState.gameMode);
        const [runtime] = await raceCancel(Promise.all([
            loadFlightRuntime(),
            session.waitForCommunicatorUuid(undefined, signal),
        ]), signal);
        if (signal.aborted) {
            throw new LoadCancelledError();
        }

        setEnteringProgress(5, 'Loading core universe plugins...');
        const mainWorld = await runtime.createMainWorld(gameData, multiRoom, signal);
        world = mainWorld.world;
        mainRoomJoined = mainWorld.mainRoomJoined;

        const { systemId, preparePlayerShip } = await runtime.prepareInitialPlayerShipAndSystem({
            selection,
            initialFallbackState: initialPlayerState,
            gameData,
            world,
            ownerUuid: session.communicatorUuid!,
            signal,
        });

        playerShipUuid = v4();
        const controller = ensureTransitionController(runtime);
        await controller.transitionTo({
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
    installGameLoop();
}

const escapeMenu = new EscapeMenu(resumeGameplay, returnToMainMenu);

installEscapeKeyHandler({
    isGameRunning: () => gameRunning,
    tryHandleFlightOverlay: event =>
        flightRuntimeModule?.tryHandleFlightEscapeOverlay(system, event) ?? false,
    isDebugMenuVisible: () => Boolean(debugMenu?.visible),
    isEscapeMenuVisible: () => escapeMenu.visible,
    onPauseAndShowEscapeMenu: () => {
        gamePaused = true;
        escapeMenu.show();
    },
});

async function showMainMenu(playerData: PlayerData | undefined): Promise<void> {
    removeBootShell();
    escapeMenu.hide();
    startTitleMusicOnGesture();
    const menu = new StartMenu(gameData, {
        compatibilityProfile,
        controls: controlSettings,
        loadRealmPlayerData: realm => session.switchRealmSession(realm),
    });
    const selection = await menu.show(
        playerData,
        snapshotId => session.restoreSnapshot(snapshotId),
        () => session.loadSnapshotSummaries(),
        request => session.archivePilotSnapshot(request),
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
        const retryPlayerData = buildRetryPlayerData({
            previousData: playerData,
            selection,
            uuid: session.communicatorUuid,
            localPilotId: session.localPilotId,
        });
        await showMainMenu(retryPlayerData);
    }
}

async function returnToMainMenu(playerState?: PlayerState): Promise<void> {
    if (!gameRunning || mainMenuTransitioning) {
        return;
    }
    mainMenuTransitioning = true;
    gamePaused = true;
    gameRunning = false;
    try {
        await transitionController?.abortAndWaitForActiveTransition();
        // Snapshot player state before leaving the world so the menu keeps an
        // isolated copy after world teardown.
        const raw = playerState ?? world?.resources.get(PlayerStateResource);
        const currentState = (raw ? cloneDecodedPlayerState(raw) : undefined) ?? raw;
        const currentShip = flightRuntimeModule?.encodeLivePlayerShip(system, playerShipUuid);
        const currentPlayerData = currentState
            ? {
                uuid: session.communicatorUuid ?? 'client',
                ...(session.localPilotId ? { pilotId: session.localPilotId } : {}),
                system: currentState.currentSystem,
                savedAt: Date.now(),
                playerState: currentState,
                snapshots: await session.archiveDeathPilotIfNeeded(currentState, currentShip)
                    ?? await session.loadSnapshotSummaries(),
                ...(currentShip === undefined ? {} : { ship: currentShip }),
            }
            : await session.loadPersistedPlayerData(session.playerToken);
        await transitionController?.leaveGameWorld();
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

async function bootstrap(): Promise<void> {
    await initPixiApplication(app);
    perfTelemetry = installPerfTelemetry({
        app,
        getSystem: () => system,
        buildVersion: getBuildInfo().commit,
    });
    exposePerfTelemetryOnWindow(perfTelemetry);
    startTitleMusicOnGesture();

    [compatibilityProfile, controlSettings, initialPlayerState] = await Promise.all([
        session.loadCompatibilityProfile(),
        session.loadControlSettings(),
        fetchNewPilotState(),
    ]);
    const initialPlayerData = await session.loadPersistedPlayerData()
        ?? await session.playerDataPromise;
    session.rememberLocalPilotId(initialPlayerData?.pilotId);

    installDebugMenuIfAuthorized({
        gameData,
        getPlayerContext: () => {
            const entity = gameRunning && playerShipUuid
                ? system?.entities.get(playerShipUuid) : undefined;
            return entity && system ? { entity, world: system } : undefined;
        },
        getSystem: () => system,
        getPlayerToken: () => session.playerToken,
        onInstalled: menu => { debugMenu = menu; },
    });

    await showMainMenu(initialPlayerData);
}

void bootstrap().catch(error => {
    console.error('Failed to start NovaJS', error);
    removeBootShell();
    void showFlightLoadError(error).then(() => window.location.reload());
});
