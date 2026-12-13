import { MovementStateComponent } from "nova_ecs/plugins/movement_plugin";
import { ShipDataComponent } from "./nova_plugin/ship_plugin";
import { AsyncSystemResource } from "nova_ecs/async_system";
import { Entity } from "nova_ecs/entity";
import { Comms, multiplayer, MultiplayerData } from "nova_ecs/plugins/multiplayer_plugin";
import { SerializerResource } from "nova_ecs/plugins/serializer_plugin";
import type { EncodedEntity } from "nova_ecs/plugins/serializer_plugin";
import { resetWallClock, TimeResource } from "nova_ecs/plugins/time_plugin";
import { NetworkTimingResource } from 'nova_ecs/plugins/network_timing';
import { World } from "nova_ecs/world";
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
    outfitIdsFromState,
    warmFlightAssets,
} from "./display/flight_asset_warmup";
import {
    AnimationGraphicComponent,
    AnimationGraphicLoadedComponent,
} from "./display/animation_graphic_plugin";
import {
    hideEnteringOverlay,
    setEnteringProgress,
    showEnteringOverlay,
    showFlightLoadError,
} from "./display/flight_load_overlay";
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
import { GameDataResource } from "./nova_plugin/game_data_resource";
import {
    FinishJumpEvent,
    InitiateJumpEvent,
    JumpStateComponent,
    restartJumpArrival,
} from "./nova_plugin/jump_plugin";
import { oppositeConquestSystem } from "./nova_plugin/conquest_config";
import {
    isSandboxMode,
    resolveSandboxOriginOutfits,
    roomIdForSystem,
} from "./nova_plugin/sandbox_config";
import { copyMovementState } from "nova_ecs/plugins/movement_plugin";
import { variantIndexForCatalog } from "./nova_plugin/system_variants";
import {
    PlayerDeathComponent,
    PlayerDestructionCompleteEvent,
    RespawnRelocationEvent,
} from "./nova_plugin/death_plugin";
import { plainSnapshot } from 'nova_ecs/draft_snapshot';
import { stopHyperjumpSounds } from "./display/sound_plugin";
import { WeaponEntries } from "./nova_plugin/fire_weapon_plugin";
import { makeShip } from "./nova_plugin/make_ship";
import { makeSystem } from "./nova_plugin/make_system";
import { MultiRoomResource, NovaPlugin, SystemComponent } from "./nova_plugin/nova_plugin";
import { OutfitsStateComponent } from "./nova_plugin/outfit_plugin";
import { PlayerShipSelector } from "./nova_plugin/player_ship_plugin";
import { CompatibilityProfile } from "./nova_plugin/entity_budget";
import {
    PlayerData,
    PlayerSnapshotSummary,
    PlayerState,
    PlayerStateComponent,
    PlayerStateResource,
    createInitialPlayerState,
    setCargoCapacity,
    decodePlayerState,
} from "./nova_plugin/player_state";
import {
    placeShipAtLanding,
    restoreStoredShip,
} from "./nova_plugin/restore_stored_ship";
import { SystemIdResource } from "./nova_plugin/system_id_resource";
import { ShipComponent } from "./nova_plugin/ship_plugin";
import { fetchNewPilotState } from "./client/new_pilot_state";
import { DebugMenu, installDebugMenu } from "./client/debug_menu";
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
}

(window as any).app = app;
(window as any).novaTitleMusicState = getTitleMusicState;

const channel = new SocketChannelClient({});
const communicator = new CommunicatorClient(channel);
(window as any).communicator = communicator;
const multiRoom = new MultiRoom(communicator);
(window as any).multiRoom = multiRoom;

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

async function loadPersistedPlayerData(): Promise<PlayerData | undefined> {
    try {
        const response = await fetch(
            `/player/state?token=${encodeURIComponent(channel.playerToken)}`);
        if (!response.ok) {
            return undefined;
        }
        const decoded = PlayerData.decode(await response.json() as unknown);
        return isRight(decoded) ? decoded.right : undefined;
    } catch {
        return undefined;
    }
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
    const currentSystemUuid = currentRoomId ?? system.resources.get(SystemIdResource);
    if (currentSystemUuid) {
        multiRoom.leave(currentSystemUuid);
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
const inFlightSystemWarmups = new Map<string, Promise<void>>();

function warmSystemInBackground(
    systemId: string,
    gameData: GameData,
    app: PIXI.Application,
): Promise<void> {
    if (warmedNeighborSystems.has(systemId)) {
        return Promise.resolve();
    }
    const existing = inFlightSystemWarmups.get(systemId);
    if (existing) {
        return existing;
    }
    const promise = warmFlightAssets({
        gameData,
        systemId,
        loadSound: id => gameData.data.Sound.get(id),
        loadFrames: async frames => {
            const textures = await texturesFromFrames(frames);
            await app.renderer.prepare.upload(textures);
        },
    }).then(() => {
        warmedNeighborSystems.add(systemId);
    }).catch(e => {
        console.warn("Background warmup for system " + systemId + " deferred", e);
    }).finally(() => {
        inFlightSystemWarmups.delete(systemId);
    });
    inFlightSystemWarmups.set(systemId, promise);
    return promise;
}

async function preloadNeighboringSystems(
    currentSystemId: string,
    gameData: GameData,
    app: PIXI.Application,
) {
    try {
        const currentSystem = await gameData.data.System.get(currentSystemId);
        const conquestNeighbor = oppositeConquestSystem(currentSystemId);
        const neighborIds = new Set<string>([
            ...(currentSystem?.links ?? []),
            ...(conquestNeighbor ? [conquestNeighbor] : []),
        ]);
        for (const neighborId of neighborIds) {
            void warmSystemInBackground(neighborId, gameData, app);
        }
    } catch (e) {
        console.warn('Failed to scan neighboring systems for preloading', e);
    }
}

async function transitionTo(
    { entity, to, uuid }: {
        entity: TransitionEntity,
        to: string,
        uuid: string,
    },
    cause: SystemTransitionCause,
) {
    const wasPaused = gamePaused;
    gamePaused = true;
    const systemDataPromise = gameData.data.System.get(to).catch(() => undefined);
    let overlayFallbackTimeout: ReturnType<typeof setTimeout> | undefined;
    if (cause !== 'hyperjump') {
        showEnteringOverlay('Entering system', 0, 'Scanning stellar catalog...');
    } else {
        // For hyperjump, the white departure flash covers the transition. Only show the
        // progress bar as a fallback if background warmup or room connection stalls.
        overlayFallbackTimeout = setTimeout(() => {
            showEnteringOverlay('Entering system', 85, 'Connecting to star system...');
        }, 600);
    }
    const updateProgress = (pct: number, label: string) => {
        if (cause !== 'hyperjump') {
            setEnteringProgress(pct, label);
        }
    };
    try {
        if (system) {
            await leaveGameWorld();
        }

        const newSystem = makeSystem(to, gameData, undefined, compatibilityProfile);
        system = newSystem;
        const transitionEntity = typeof entity === 'function'
            ? entity(newSystem) : entity;
        (window as any).novaDebug = new DebugSettings(newSystem, (window as any).novaDebug);

        (window as any).system = newSystem;
        newSystem.resources.set(PixiAppResource, app);
        await newSystem.addPlugin(Display);

        const newStage = newSystem.resources.get(Stage);
        if (!newStage) {
            throw new Error('World did not have Pixi Stage');
        }
        app.stage.addChild(newStage);
        // Reveal only once hulls and stellars have sprites. Otherwise Enter Ship
        // cuts to an empty starfield and things pop in one atlas later.
        newStage.visible = false;

        const systemData = await systemDataPromise;
        const systemTitle = systemData?.name ? `Entering ${systemData.name}` : 'Entering system';
        if (cause !== 'hyperjump') {
            showEnteringOverlay(systemTitle, 5, 'Preloading assets...');
        }

        // Reuse any background warmup already started during hyperjump/neighbor preload
        // instead of duplicating fetches and GPU texture uploads.
        const pendingWarmup = inFlightSystemWarmups.get(to);
        if (pendingWarmup) {
            await pendingWarmup;
        }
        // Do not publish the player into combat while its hull or weapon art is
        // still downloading. Later room entries reuse the loaded atlas cache.
        await firstValueFrom(from(warmFlightAssets({
            gameData,
            systemId: to,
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
        })).pipe(timeout(120_000)));

        updateProgress(87, 'Connecting to star system...');
        const playerGameMode = transitionEntity.components.get(PlayerStateComponent)?.gameMode;
        const roomId = roomIdForSystem(to, playerGameMode);
        currentRoomId = roomId;
        const room = multiRoom.join(roomId);
        await newSystem.addPlugin(multiplayer(room, undefined, {
            // `?movement=legacy` restores owner-authored ship movement.
            inputPrediction: new URLSearchParams(window.location.search)
                .get('movement') !== 'legacy',
        }));

        const failedTransition = async (error: unknown) => {
            console.error('Failed to enter system', error);
            reportClientError(error, 'failedTransition');
            gamePaused = true;
            await showFlightLoadError(error);
            await returnToMainMenu();
        };
        newSystem.events.get(FinishJumpEvent).subscribe(transition =>
            void transitionTo(transition, 'hyperjump').catch(failedTransition));
        newSystem.events.get(InitiateJumpEvent).subscribe(({ to: targetSystem }) => {
            void warmSystemInBackground(targetSystem, gameData as GameData, app);
        });
        newSystem.events.get(RespawnRelocationEvent).subscribe(transition =>
            void transitionTo(transition, 'respawn').catch(failedTransition));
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
                void returnToMainMenu(plainSnapshot(
                    ship.components.get(PlayerStateComponent)));
            });

        if (!world) {
            throw new Error('Game world was not initialized');
        }
        world.entities.set(roomId, new Entity()
            .addComponent(SystemComponent, newSystem));

        // Wait for the server to connect
        if (!room.peers.current.value.has('server')) {
            updateProgress(89, 'Awaiting server handshake...');
            await firstValueFrom(room.peers.current.pipe(
                filter(peers => peers.has('server')), timeout(30_000)));
        }
        const arrivalJumpSnapshot = cause === 'hyperjump'
            ? plainSnapshot(transitionEntity.components.get(JumpStateComponent))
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
        newSystem.entities.set(uuid, transitionEntity);
        resetGameplayClocks();
        {
            updateProgress(92, 'Initializing flight scene...');
            const ready = await waitForFlightScene({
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
            });
            if (!ready) {
                console.error('Flight scene readiness timeout', JSON.stringify({
                    ...flightSceneReadiness(newSystem.entities, uuid, systemData?.planets.length ?? 0),
                    snapshotReceived: newSystem.singletonEntity.components.get(Comms)?.initialStateReceived,
                }));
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
            preloadNeighboringSystems(to, gameData as GameData, app);
        }
    } catch (error) {
        await leaveGameWorld();
        throw error;
    } finally {
        if (overlayFallbackTimeout) clearTimeout(overlayFallbackTimeout);
        hideEnteringOverlay();
        if (!wasPaused) resumeGameplay();
    }
}

async function startGame(
    selection: StartMenuSelection,
) {
    showEnteringOverlay('Initializing flight systems', 2, 'Establishing pilot uplink...');
    try {
        await waitForCommunicatorUuid();
        setEnteringProgress(5, 'Loading core universe plugins...');
        world = new World();
    world.resources.set(GameDataResource, gameData);
    await world.addPlugin(multiplayer(multiRoom.join('main room')));
    mainRoomJoined = true;
    world.resources.set(MultiRoomResource, multiRoom);
    await world.addPlugin(NovaPlugin);

    // Make the player's ship
    const ids = await gameData.ids;
    const playerState = selection.playerState;
    const requestedShip = playerState.shipId;
    const shipId = ids.Ship.includes(requestedShip)
        ? requestedShip : INITIAL_PLAYER_STATE.shipId;
    const shipData = await gameData.data.Ship.get(shipId);
    setCargoCapacity(playerState, shipData.cargoCapacity);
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
        if (!result.restored && isSandboxMode(playerState) && playerState.sandboxOrigin) {
            const originOutfits = resolveSandboxOriginOutfits(
                playerState.sandboxOrigin,
                ids.Outfit,
            );
            if (Object.keys(originOutfits).length > 0) {
                const merged = new Map<string, { count: number }>(
                    Object.entries(shipData.outfits).map(([id, count]) => [id, { count }]),
                );
                for (const [outfitId, count] of Object.entries(originOutfits)) {
                    const prev = merged.get(outfitId)?.count ?? 0;
                    merged.set(outfitId, { count: prev + count });
                }
                shipEntity.components.set(OutfitsStateComponent, merged);
            }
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
    await gameData.preloadData;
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
    }, 'initial');
    stopTitleMusic();
    gameRunning = true;
    resumeGameplay();
    } finally {
        hideEnteringOverlay();
    }

    // if (activeSystem) {
    //     await activeSystem.addPlugin(Display);

    //     const systemStage = activeSystem.resources.get(Stage);
    //     if (!systemStage) {
    //         throw new Error('World did not have Pixi Container');
    //     }
    //     app.stage.addChild(systemStage);
    //     systemStage.visible = true;
    // }

    // system.events.get(FinishJumpEvent).subscribe(
    // ({ entity, to, uuid }) => {

    //     const destination = systems.get(to) ?? system;
    //     destination.entities.set(uuid, entity);
    // });



    // Set active system when the player ship is added    
    // for (const [systemId, system] of systems) {
    //     system.events.get(AddEvent).subscribe(([, entity]) => {
    //         //console.log('hi');
    //         if (entity.components.has(PlayerShipSelector) &&
    //             system !== activeSystem) {
    //             console.log(`Player ship is in ${systemId}`);
    //             const systemStage = activeSystem?.resources.get(Stage);
    //             if (systemStage) {
    //                 app.stage.removeChild(systemStage);
    //             }

    //             activeSystem?.removePlugin(Display);
    //             activeSystem = system;
    //             activeSystem.addPlugin(Display);

    //             const newSystemStage = activeSystem?.resources.get(Stage);

    //             if (!newSystemStage) {
    //                 throw new Error('World did not have Pixi Container');
    //             }
    //             app.stage.addChild(newSystemStage);
    //         }
    //     });
    // }
    // console.log('Got past for loop');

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
                world?.step();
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
                state: plainSnapshot(request.state),
                ...(request.ship === undefined
                    ? {}
                    : { ship: request.ship }),
                ...(request.replaceCurrent === undefined
                    ? {}
                    : { replaceCurrent: plainSnapshot(request.replaceCurrent) }),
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
    return isRight(decoded) ? decoded.right : undefined;
}

async function showMainMenu(playerData: PlayerData | undefined) {
    escapeMenu.hide();
    startTitleMusicOnGesture();
    const menu = new StartMenu(gameData, {
        compatibilityProfile,
        controls: controlSettings,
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
        console.error('Failed to enter game', error);
        if (mainRoomJoined) {
            multiRoom.leave('main room');
            mainRoomJoined = false;
        }
        await world?.removeAllPlugins();
        world = undefined;
        playerShipUuid = undefined;
        await showFlightLoadError(error);
        await showMainMenu({
            ...playerData,
            uuid: communicator.uuid ?? 'client',
            playerState: selection.playerState,
            ...(selection.ship === undefined ? {} : { ship: selection.ship }),
        });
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
        // Leaving the world steps it once more, which revokes any component
        // draft the caller read this out of. The menu reads it afterwards.
        // JSON-detach through the persistence codec so nested arrays cannot
        // remain draft proxies that throw on the death notice.
        const raw = plainSnapshot(playerState
            ?? world?.resources.get(PlayerStateResource));
        const decoded = raw ? decodePlayerState(raw) : undefined;
        const currentState = decoded && isRight(decoded)
            ? decoded.right
            : raw;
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
                system: currentState.currentSystem,
                savedAt: Date.now(),
                playerState: currentState,
                snapshots: await archiveDeathPilotIfNeeded(
                    currentState, currentShip)
                    ?? await loadSnapshotSummaries(),
                ...(currentShip === undefined ? {} : { ship: currentShip }),
            }
            : await playerDataPromise;
        await leaveGameWorld();
        playerShipUuid = undefined;
        if (mainRoomJoined) {
            multiRoom.leave('main room');
            mainRoomJoined = false;
        }
        await showMainMenu(currentPlayerData);
    } finally {
        mainMenuTransitioning = false;
    }
}

const unlockAudio = () => {
    try {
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

window.addEventListener('keydown', event => {
    if (event.key !== 'Escape' || !gameRunning) {
        return;
    }
    event.preventDefault();
    event.stopPropagation();
    if (debugMenu?.visible) {
        debugMenu.hide();
        return;
    }
    if (escapeMenu.visible) {
        escapeMenu.hide();
        resumeGameplay();
    } else {
        gamePaused = true;
        escapeMenu.show();
    }
}, true);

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
    startTitleMusicOnGesture();

    [compatibilityProfile, controlSettings, INITIAL_PLAYER_STATE] = await Promise.all([
        loadCompatibilityProfile(),
        loadControlSettings(),
        fetchNewPilotState(),
    ]);
    const initialPlayerData = await loadPersistedPlayerData()
        ?? await playerDataPromise;
    // Only when the server has NOVA_DEBUG_TOKEN set and this browser holds it
    // (`?debug=<token>`, remembered in localStorage).
    void installDebugMenu({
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
    }, channel.playerToken).then(menu => { debugMenu = menu; });
    await showMainMenu(initialPlayerData);
}

void bootstrap().catch(error => {
    console.error('Failed to start NovaJS', error);
});




