import { AsyncSystemResource } from 'nova_ecs/async_system';
import { Entity } from 'nova_ecs/entity';
import { cloneValue } from 'nova_ecs/patch';
import { snapshotHeldKeyboardEvents } from 'nova_ecs/plugins/keyboard_plugin';
import { copyMovementState, MovementStateComponent } from 'nova_ecs/plugins/movement_plugin';
import { Comms, multiplayer, MultiplayerData } from 'nova_ecs/plugins/multiplayer_plugin';
import { NetworkTimingResource } from 'nova_ecs/plugins/network_timing';
import { EncodedEntity, SerializerResource } from 'nova_ecs/plugins/serializer_plugin';
import { resetWallClock, TimeResource } from 'nova_ecs/plugins/time_plugin';
import { System } from 'nova_ecs/system';
import { World } from 'nova_ecs/world';
import type * as PIXI from 'pixi.js';
import { filter, firstValueFrom, from, timeout } from 'rxjs';
import type { MultiRoom } from '../communication/multi_room_communicator';
import { DebugSettings } from '../debug_settings';
import {
    AnimationGraphicComponent,
    AnimationGraphicLoadedComponent,
} from '../display/animation_graphic_plugin';
import { Display } from '../display/display_plugin';
import {
    beginPriorityWarmup,
    outfitIdsFromState,
    warmFlightAssets,
    warmGalaxyAssetsInBackground,
} from '../display/flight_asset_warmup';
import {
    formatEnteringSystemTitle,
    hideEnteringOverlay,
    setEnteringProgress,
    showEnteringOverlay,
    showFlightLoadError,
} from '../display/flight_load_overlay';
import { flightSceneReadiness, waitForFlightScene } from '../display/flight_scene_ready';
import { PixiAppResource } from '../display/pixi_app_resource';
import { ResizeEvent } from '../display/screen_size_plugin';
import { isSpaceportOpen } from '../display/spaceport_state';
import { Stage } from '../display/stage_resource';
import {
    JumpRoutePreviewCallbackResource,
    MegaSystemMapResource,
    StarmapResource,
} from '../display/starmap_plugin';
import { texturesFromFrames } from '../display/textures_from_frames';
import { isArenaMode } from '../nova_plugin/conquest_config';
import {
    PlayerDeathComponent,
    PlayerDestructionCompleteEvent,
    RespawnRelocationEvent,
} from '../nova_plugin/death_plugin';
import type { CompatibilityProfile } from '../nova_plugin/entity_budget';
import { extractMatchingStoredOutfits, loadFleetCargoCapacity } from '../nova_plugin/escort_terms';
import { WeaponEntries } from '../nova_plugin/fire_weapon_plugin';
import { GameDataResource } from '../nova_plugin/game_data_resource';
import {
    FinishJumpEvent,
    InitiateJumpEvent,
    JumpRouteComponent,
    JumpStateComponent,
    restartJumpArrival,
} from '../nova_plugin/jump_plugin';
import { makeBrowserSystem } from '../nova_plugin/make_browser_system';
import { makeShip } from '../nova_plugin/make_ship';
import { MultiRoomResource, NovaPlugin, SystemComponent } from '../nova_plugin/nova_plugin';
import { OutfitsStateComponent, outfitsStateFromRecord } from '../nova_plugin/outfit_plugin';
import { PlayerShipSelector } from '../nova_plugin/player_ship_plugin';
import {
    LocalPilotIdResource,
    PlayerState,
    PlayerStateComponent,
    PlayerStateResource,
    setCargoCapacity,
} from '../nova_plugin/player_state';
import { RealmModeResource, realmRoomId } from '../nova_plugin/realm';
import {
    placeShipAtLanding,
    restoreStoredShip,
} from '../nova_plugin/restore_stored_ship';
import {
    ServerTeleportAckComponent,
    ServerTeleportComponent,
} from '../nova_plugin/server_teleport';
import { ShipComponent } from '../nova_plugin/ship_plugin';
import { SystemIdResource } from '../nova_plugin/system_id_resource';
import { variantIndexForCatalog } from '../nova_plugin/system_variants';
import { reportClientError } from './client_telemetry';
import type { GameData } from './gamedata/GameData';
import type { StartMenuSelection } from './start_menu';
import { LoadCancelledError, raceCancel, SystemPreloader } from './system_preloader';

export { LoadCancelledError, raceCancel, SystemPreloader };

export type SystemTransitionCause = 'initial' | 'hyperjump' | 'respawn';
export type TransitionEntity = Entity | ((newSystem: World) => Entity);

export function resetWorldClocks(worlds: ReadonlyArray<World | undefined>): void {
    for (const gameplayWorld of worlds) {
        const time = gameplayWorld?.resources.get(TimeResource);
        if (time) {
            resetWallClock(time);
            gameplayWorld?.resources.get(NetworkTimingResource)?.resetPresentation(time.time);
        }
    }
}

export function emitResizeToSystem(
    system: World | undefined,
    width: number,
    height: number,
): void {
    system?.emit(ResizeEvent, { x: width, y: height });
}

/**
 * Checks whether an in-flight PIXI overlay (Mega-System Map, Starmap, or open
 * Spaceport) should intercept Escape before falling through to the pause menu.
 */
export function tryHandleFlightEscapeOverlay(
    system: World | undefined,
    event: Pick<KeyboardEvent, 'preventDefault' | 'stopPropagation'>,
): boolean {
    const megaMap = system?.resources.get(MegaSystemMapResource);
    if (megaMap?.visible) {
        event.preventDefault();
        event.stopPropagation();
        megaMap.hide();
        return true;
    }
    const starmap = system?.resources.get(StarmapResource);
    if (starmap?.container.visible) {
        event.preventDefault();
        event.stopPropagation();
        starmap.done();
        return true;
    }
    if (system && isSpaceportOpen(system)) {
        return true;
    }
    return false;
}

export function encodeLivePlayerShip(
    system: World | undefined,
    playerShipUuid: string | undefined,
): EncodedEntity | undefined {
    const serializer = system?.resources.get(SerializerResource);
    if (!serializer || !playerShipUuid) {
        return undefined;
    }
    try {
        const liveShip = system?.entities.get(playerShipUuid);
        return liveShip ? serializer.encode(liveShip) : undefined;
    } catch (error) {
        console.warn('Could not retain the current ship for the menu', error);
        return undefined;
    }
}

export async function createMainWorld(
    gameData: GameData,
    multiRoom: MultiRoom,
    signal?: AbortSignal,
): Promise<{ world: World; mainRoomJoined: true }> {
    const world = new World();
    world.resources.set(GameDataResource, gameData);
    const mainRoom = multiRoom.join('main room');
    try {
        await raceCancel(world.addPlugin(multiplayer(mainRoom)), signal);
        world.resources.set(MultiRoomResource, multiRoom);
        await raceCancel(world.addPlugin(NovaPlugin), signal);
        if (signal?.aborted) {
            throw new LoadCancelledError();
        }
        return { world, mainRoomJoined: true };
    } catch (error) {
        multiRoom.leave('main room');
        await world.removeAllPlugins();
        throw error;
    }
}

export async function prepareInitialPlayerShipAndSystem(options: {
    selection: StartMenuSelection;
    initialFallbackState: PlayerState;
    gameData: GameData;
    world: World;
    ownerUuid: string;
    signal?: AbortSignal;
}): Promise<{
    systemId: string;
    preparePlayerShip: (newSystem: World) => Entity;
}> {
    const { selection, initialFallbackState, gameData, world, ownerUuid, signal } = options;
    const ids = await raceCancel(gameData.ids, signal);
    const playerState = selection.playerState;
    const requestedShip = playerState.shipId;
    const shipId = ids.Ship.includes(requestedShip)
        ? requestedShip : initialFallbackState.shipId;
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
            ? restoreStoredShip(serializer, selection.ship, fallback, shipId)
            : {
                entity: fallback,
                restored: false,
                skippedComponents: [],
                fallbackReason: selection.ship === undefined
                    ? undefined : 'invalid-entity' as const,
            };
        if (result.skippedComponents.length > 0) {
            console.warn(`Skipped stored ship components: ${result.skippedComponents.join(', ')}`);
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
        shipEntity.components.set(MultiplayerData, { owner: ownerUuid });
        shipEntity.components.set(PlayerShipSelector, undefined);
        return shipEntity;
    };

    let requestedSystem = playerState.currentSystem || initialFallbackState.currentSystem;
    // Saves from before hidden storyline clones were excluded from jumps can
    // sit in one (e.g. Sol 531 instead of 130); move them to the visible one.
    await raceCancel(gameData.preloadData, signal);
    if (signal?.aborted) {
        throw new LoadCancelledError();
    }
    const variants = variantIndexForCatalog(gameData.data.System);
    if (variants) {
        const visible = variants.visibleVariant(requestedSystem, playerState.missionBits);
        if (visible !== requestedSystem) {
            requestedSystem = visible;
            playerState.currentSystem = visible;
        }
        if (playerState.lastLandedSystem) {
            playerState.lastLandedSystem = variants.visibleVariant(
                playerState.lastLandedSystem,
                playerState.missionBits,
            );
        }
        if (playerState.lastLandedPlanet) {
            playerState.lastLandedPlanet = variants.livePlanetCopy(
                playerState.lastLandedPlanet,
                playerState.missionBits,
                id => gameData.data.Planet.getCached(id),
            );
        }
    }
    const systemId = ids.System.includes(requestedSystem)
        ? requestedSystem : initialFallbackState.currentSystem;
    return { systemId, preparePlayerShip };
}

export interface FlightTransitionHost {
    readonly app: PIXI.Application;
    readonly gameData: GameData;
    readonly multiRoom: MultiRoom;
    readonly preloader: SystemPreloader;
    getWorld(): World | undefined;
    getSystem(): World | undefined;
    setSystem(next: World | undefined): void;
    getCurrentRoomId(): string | undefined;
    setCurrentRoomId(next: string | undefined): void;
    getCompatibilityProfile(): CompatibilityProfile;
    getLocalPilotId(): string | undefined;
    isGameRunning(): boolean;
    isGamePaused(): boolean;
    setGamePaused(paused: boolean): void;
    resumeGameplay(): void;
    onSystemChanged(systemId: string): void;
    returnToMainMenu(playerState?: PlayerState): Promise<void>;
}

/**
 * Coordinates entering, transitioning between, and tearing down star system ECS
 * worlds while keeping Pixi stage lifecycle, keyboard hold continuity, asset
 * preloading, and multiplayer room handshakes synchronized.
 */
export class SystemTransitionController {
    private transitionInFlight = false;
    private activeTransitionAbort: AbortController | undefined;
    private activeTransitionPromise: Promise<void> | undefined;

    constructor(private readonly host: FlightTransitionHost) {}

    async abortAndWaitForActiveTransition(): Promise<void> {
        this.activeTransitionAbort?.abort();
        if (this.activeTransitionPromise) {
            await this.activeTransitionPromise.catch(() => undefined);
        }
    }

    async leaveGameWorld(): Promise<void> {
        this.host.preloader.bumpGenerations();
        const currentSystem = this.host.getSystem();
        if (!currentSystem) {
            return;
        }
        for (const uuid of [...currentSystem.entities.keys()]) {
            if (uuid !== 'singleton') {
                currentSystem.entities.delete(uuid);
            }
        }
        currentSystem.step(); // Let peers know the entity was removed
        const stage = currentSystem.resources.get(Stage);
        if (stage) {
            this.host.app.stage.removeChild(stage);
        }
        const currentSystemUuid = currentSystem.resources.get(SystemIdResource);
        const roomToLeave = this.host.getCurrentRoomId() ?? currentSystemUuid;
        const world = this.host.getWorld();
        if (roomToLeave) {
            this.host.multiRoom.leave(roomToLeave);
            world?.entities.delete(roomToLeave);
        }
        if (currentSystemUuid && currentSystemUuid !== roomToLeave) {
            world?.entities.delete(currentSystemUuid);
        }
        this.host.setCurrentRoomId(undefined);
        // Removing every non-base plugin also unsubscribes the multiplayer
        // communicator, so the old world cannot continue receiving room events.
        await currentSystem.removeAllPlugins();
        this.host.setSystem(undefined);
    }

    async transitionTo(
        { entity, to, uuid }: {
            entity: TransitionEntity;
            to: string;
            uuid: string;
        },
        cause: SystemTransitionCause,
        callerSignal?: AbortSignal,
    ): Promise<void> {
        if (this.transitionInFlight) {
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
        this.activeTransitionAbort = transitionAbort;

        const run = (async () => {
            const { app, gameData, multiRoom, preloader } = this.host;
            const throwIfCancelled = () => {
                if (signal.aborted) {
                    throw new LoadCancelledError();
                }
            };
            this.transitionInFlight = true;
            const releasePriority = beginPriorityWarmup();
            const wasPaused = this.host.isGamePaused();
            this.host.setGamePaused(true);
            const systemDataPromise = gameData.data.System.get(to, 20).catch(() => undefined);
            let overlayFallbackTimeout: ReturnType<typeof setTimeout> | undefined;
            let overlayVisible = cause !== 'hyperjump';
            const initialRealm = this.host.getWorld()?.resources.get(PlayerStateResource)?.gameMode ?? 'story';
            const cachedSystemName = gameData.data.System.getCached?.(to)?.name;
            let overlayTitle = formatEnteringSystemTitle(cachedSystemName, initialRealm);
            let latestPct = cause === 'hyperjump' ? 50 : 0;
            let latestLabel = cause === 'hyperjump'
                ? 'Preparing destination system...'
                : 'Scanning stellar catalog...';
            if (overlayVisible && !signal.aborted) {
                showEnteringOverlay(overlayTitle, latestPct, latestLabel);
            } else if (!signal.aborted) {
                // For hyperjump, the white departure flash covers the transition. Only show the
                // progress bar as a fallback if warmup or room connection takes >1200ms, and
                // once visible keep updating it live so it never appears frozen.
                overlayFallbackTimeout = setTimeout(() => {
                    if (signal.aborted) return;
                    overlayVisible = true;
                    showEnteringOverlay(overlayTitle, latestPct, latestLabel);
                }, 1200);
            }
            const updateProgress = (pct: number, label: string) => {
                if (signal.aborted) return;
                latestPct = pct;
                latestLabel = label;
                if (overlayVisible) {
                    setEnteringProgress(pct, label);
                }
            };

            try {
                throwIfCancelled();
                const previousSystem = this.host.getSystem();
                const heldKeyboardEvents = snapshotHeldKeyboardEvents(previousSystem);
                if (previousSystem) {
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
                        await this.leaveGameWorld();
                    } finally {
                        document.removeEventListener('keyup', onTransitionKeyup, true);
                        window.removeEventListener('blur', onTransitionBlur);
                        document.removeEventListener('visibilitychange', onTransitionVisibility);
                    }
                }

                const newSystem = makeBrowserSystem(
                    to,
                    gameData,
                    this.host.getCompatibilityProfile(),
                    heldKeyboardEvents,
                );
                this.host.setSystem(newSystem);
                this.host.onSystemChanged(to);
                const transitionEntity = typeof entity === 'function'
                    ? entity(newSystem) : entity;
                (window as any).novaDebug = new DebugSettings(newSystem, (window as any).novaDebug);
                (window as any).system = newSystem;
                newSystem.resources.set(PixiAppResource, app);
                const localPilotId = this.host.getLocalPilotId();
                if (localPilotId) {
                    newSystem.resources.set(LocalPilotIdResource, localPilotId);
                }
                newSystem.resources.set(JumpRoutePreviewCallbackResource, route => {
                    preloader.preloadJumpRoute(route);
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
                                preloader.preloadJumpRoute(jumpRoute.route);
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
                    ?? this.host.getWorld()?.resources.get(PlayerStateResource)?.gameMode
                    ?? 'story';
                const systemData = await raceCancel(systemDataPromise, signal);
                overlayTitle = formatEnteringSystemTitle(systemData?.name, realmMode);
                if (overlayVisible && !signal.aborted) {
                    showEnteringOverlay(overlayTitle, Math.max(5, latestPct), 'Preloading assets...');
                }

                // Reuse any high-priority warmup already in flight for this destination,
                // bounded so a stalled background fetch can never block entry forever.
                const pendingWarmup = preloader.getPendingSelectedWarmup(to);
                if (pendingWarmup) {
                    await raceCancel(Promise.race([
                        pendingWarmup,
                        new Promise<void>(resolve => setTimeout(resolve, 8_000)),
                    ]), signal);
                }
                // Skip redundant metadata/texture walk when hyperjumping into a system
                // that was already preloaded in full via adjacent or selection preload.
                if (!(cause === 'hyperjump' && preloader.isWarmed(to))) {
                    // Do not publish the player into combat while its hull or weapon art is
                    // still downloading. Later room entries reuse the loaded atlas cache.
                    await raceCancel(firstValueFrom(from(warmFlightAssets({
                        gameData,
                        systemId: to,
                        preloadAll: false,
                        priority: 20,
                        concurrency: 8,
                        bestEffort: cause === 'hyperjump',
                        shouldAbort: () => Boolean(signal.aborted),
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
                    preloader.markWarmed(to);
                }
                throwIfCancelled();

                updateProgress(87, 'Connecting to star system...');
                newSystem.resources.set(RealmModeResource, realmMode);
                const roomId = realmRoomId(realmMode, to);
                this.host.setCurrentRoomId(roomId);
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
                    this.host.setGamePaused(true);
                    await showFlightLoadError(error);
                    await this.host.returnToMainMenu();
                };
                const scheduleTransition = (
                    transition: { entity: TransitionEntity; to: string; uuid: string },
                    nextCause: SystemTransitionCause,
                ) => {
                    // Defer out of the active world.step() so leaveGameWorld() never
                    // calls system.step() re-entrantly during JumpLifecycleSystem.
                    queueMicrotask(() => {
                        void this.transitionTo(transition, nextCause).catch(failedTransition);
                    });
                };
                newSystem.events.get(FinishJumpEvent).subscribe(transition =>
                    scheduleTransition(transition, 'hyperjump'));
                newSystem.events.get(InitiateJumpEvent).subscribe(({ to: targetSystem }) => {
                    preloader.preloadJumpRoute([targetSystem]);
                });
                newSystem.events.get(RespawnRelocationEvent).subscribe(transition =>
                    scheduleTransition(transition, 'respawn'));
                newSystem.events.get(PlayerDestructionCompleteEvent)
                    .subscribe(({ playerUuid }) => {
                        if (playerUuid !== uuid || !this.host.isGameRunning()) {
                            return;
                        }
                        // Buying a ship replaces the entity under this uuid, so the
                        // captured one can be a hull the pilot no longer flies.
                        const ship = newSystem.entities.get(uuid) ?? transitionEntity;
                        const death = ship.components.get(PlayerDeathComponent);
                        if (death?.outcome !== 'killed') {
                            return;
                        }
                        void this.host.returnToMainMenu(
                            ship.components.get(PlayerStateComponent));
                    });

                const world = this.host.getWorld();
                if (!world) {
                    throw new Error('Game world was not initialized');
                }
                world.entities.set(roomId, new Entity().addComponent(SystemComponent, newSystem));

                // Wait for the server to connect
                if (!room.peers.current.value.has('server')) {
                    updateProgress(89, 'Awaiting server handshake...');
                    await raceCancel(firstValueFrom(room.peers.current.pipe(
                        filter(peers => peers.has('server')),
                        timeout(30_000),
                    )), signal);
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
                resetWorldClocks([world, newSystem]);

                updateProgress(92, 'Initializing flight scene...');
                const ready = await raceCancel(waitForFlightScene({
                    step: () => this.host.getWorld()?.step(),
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
                        newSystem.singletonEntity.components.get(Comms)?.initialStateReceived,
                    ),
                    shouldAbort: () => Boolean(signal.aborted),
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
                    reportClientError(
                        new Error(`Flight scene readiness timeout: ${JSON.stringify(diag)}`),
                        'flightSceneTimeout',
                        to,
                    );
                    throw new Error('The flight scene did not finish loading. Please retry entering the game.');
                }
                updateProgress(100, 'All systems ready');
                resetWorldClocks([world, newSystem]);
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
                    preloader.preloadJumpRoute(remainingRoute);
                }
                void preloader.preloadNeighboringSystems(to);
                warmGalaxyAssetsInBackground({
                    gameData,
                    weaponEntries: newSystem.resources.get(WeaponEntries),
                    loadSound: id => gameData.data.Sound.get(id),
                    loadFrames: async frames => {
                        const textures = await texturesFromFrames(frames);
                        await app.renderer.prepare.upload(textures);
                    },
                });
            } catch (error) {
                await this.leaveGameWorld();
                throw error;
            } finally {
                overlayVisible = false;
                releasePriority();
                this.transitionInFlight = false;
                if (this.activeTransitionAbort === transitionAbort) {
                    this.activeTransitionAbort = undefined;
                }
                callerSignal?.removeEventListener('abort', onCallerAbort);
                if (overlayFallbackTimeout) clearTimeout(overlayFallbackTimeout);
                hideEnteringOverlay();
                if (!wasPaused && this.host.isGameRunning() && !signal.aborted) {
                    this.host.resumeGameplay();
                }
            }
        })();

        this.activeTransitionPromise = run;
        try {
            await run;
        } finally {
            if (this.activeTransitionPromise === run) {
                this.activeTransitionPromise = undefined;
            }
        }
    }
}
