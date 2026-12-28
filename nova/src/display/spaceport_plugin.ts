import {
    Emit,
    Entities,
    GetEntity,
    GetWorld,
    RunQuery,
    UUID,
} from 'nova_ecs/arg_types';
import { Component } from 'nova_ecs/component';
import { Position } from 'nova_ecs/datatypes/position';
import { Vector } from 'nova_ecs/datatypes/vector';
import { Entity } from 'nova_ecs/entity';
import { DeleteEvent } from 'nova_ecs/events';
import { Optional } from 'nova_ecs/optional';
import { Plugin } from 'nova_ecs/plugin';
import { MovementStateComponent } from 'nova_ecs/plugins/movement_plugin';
import { CommunicatorResource, MultiplayerData } from 'nova_ecs/plugins/multiplayer_plugin';
import { TimeResource } from 'nova_ecs/plugins/time_plugin';
import { Query } from 'nova_ecs/query';
import { Resource } from 'nova_ecs/resource';
import { System } from 'nova_ecs/system';
import type { World } from 'nova_ecs/world';
import { GameData } from '../client/gamedata/GameData';
import { reportClientError } from '../client/client_telemetry';
import { ensureStartMenuStyles } from '../client/start_menu_styles';
import { ControlsSubject } from '../nova_plugin/controls_plugin';
import { GameDataResource } from '../nova_plugin/game_data_resource';
import { NcbRuntimeResource } from '../nova_plugin/ncb_runtime';
import { OutfitsStateComponent } from '../nova_plugin/outfit_plugin';
import {
    FireIntentComponent,
    FireLogComponent,
    FireSyncLocalStateComponent,
    getFireSyncLocalState,
} from '../nova_plugin/fire_sync';
import { CONQUEST_FRONTIER_SYSTEM, isArenaMode } from '../nova_plugin/conquest_config';
import {
    ArenaProtectionComponent,
    isPlanetHostileToStatus,
    portHostileRemainingSec,
} from '../nova_plugin/arena_protection_component';
import { findConquestWorldState } from '../nova_plugin/conquest_match';
import { AnimationGraphicComponent, AnimationGraphicLoadedComponent } from './animation_graphic_plugin';
import {
    HarvestBeamStateComponent,
    HarvestRequestComponent,
} from '../nova_plugin/planetary_harvest_plugin';
import {
    LANDING_ASCENT_DURATION_MS,
    LandEvent,
    LandingResultEvent,
    LandingStateComponent,
    PlanetComponent,
} from '../nova_plugin/planet_plugin';
import {
    MissionNotice,
    MissionRuntime,
    MissionRuntimeResource,
} from '../nova_plugin/mission_plugin';
import { PlayerShipSelector } from '../nova_plugin/player_ship_plugin';
import { isFfaMegaRealmMode, RealmModeResource } from '../nova_plugin/realm';
import { SoundEvent } from '../nova_plugin/sound_event';
import { PlayerStoreResource } from '../nova_plugin/player_state';
import {
    advanceGameDate,
    PlayerState,
    PlayerStateComponent,
    isStellarDestroyed,
    setCargoCapacity,
} from '../nova_plugin/player_state';
import {
    loadFleetCargoCapacity,
    trimExcessNonMissionCargo,
} from '../nova_plugin/escort_terms';
import { ShipDataComponent } from '../nova_plugin/ship_plugin';
import { SerializerResource } from 'nova_ecs/plugins/serializer_plugin';
import { PlanetDataComponent } from '../nova_plugin/planet_plugin';
import { Spaceport } from '../spaceport/spaceport';
import { ResizeEvent, ScreenSize } from './screen_size_plugin';
import { persistDeparture } from './spaceport_departure';
import { STAGE_Z } from './stage_layers';
import { Stage } from './stage_resource';
import { StatusBarResource } from './status_bar';
import { MegaSystemMapResource, StarmapResource } from './starmap_plugin';
import { combatShopTransaction } from '../nova_plugin/combat_resources';
import { BayAmmoComponent } from '../nova_plugin/weapon_plugin';


export const SpaceportComponent = new Component<Spaceport>("Spaceport");
const TrackedSpaceportsResource = new Resource<Set<Spaceport>>("TrackedSpaceports");
const TrackedRecoveryDialogsResource = new Resource<Set<HTMLElement>>("TrackedRecoveryDialogs");

export function isSpaceportOpen(world: World): boolean {
    const tracked = world.resources.get(TrackedSpaceportsResource);
    if (!tracked) {
        return false;
    }
    for (const spaceport of tracked) {
        if (!spaceport.container.destroyed && spaceport.container.visible) {
            return true;
        }
    }
    return false;
}

/**
 * Lazily instantiates and caches a planet's Spaceport UI on first landing
 * instead of eagerly allocating thousands of closed PIXI nodes for every
 * landable stellar in the system on entry.
 */
export function getOrCreateSpaceport(
    world: World,
    planetEntity: Entity | undefined,
): Spaceport | undefined {
    if (!planetEntity) {
        return undefined;
    }
    const existing = planetEntity.components.get(SpaceportComponent);
    if (existing) {
        return existing;
    }
    const planet = planetEntity.components.get(PlanetComponent);
    if (!planet || planet.canLand === false) {
        return undefined;
    }
    const gameData = world.resources.get(GameDataResource);
    const controls = world.resources.get(ControlsSubject);
    const stage = world.resources.get(Stage);
    if (!gameData || !controls || !stage) {
        return undefined;
    }
    const tracked = world.resources.get(TrackedSpaceportsResource);
    const realmMode = world.resources.get(RealmModeResource);
    const spaceport = new Spaceport(
        gameData as GameData, planet, controls, isFfaMegaRealmMode(realmMode));
    spaceport.container.zIndex = STAGE_Z.MODALS;
    spaceport.setMountParent(stage);
    tracked?.add(spaceport);
    planetEntity.components.set(SpaceportComponent, spaceport);
    return spaceport;
}

const SpaceportCleanupSystem = new System({
    name: 'SpaceportCleanup',
    events: [DeleteEvent],
    args: [SpaceportComponent, Optional(TrackedSpaceportsResource)] as const,
    step(spaceport, tracked) {
        spaceport.destroy();
        tracked?.delete(spaceport);
    },
});

const SpaceportQuery = new Query([SpaceportComponent] as const);

export interface LandingSessionActions {
    authorize(): Promise<void>;
    land(): Promise<Entity>;
    recover(): Promise<Entity>;
    restore(ship: Entity): void;
    abort(): void;
    failed(error: unknown, retry: () => Promise<void>): void;
}

const HOSTILE_PORT_DENIAL_MARKER = 'denies landing';

function isExpectedLandingDenial(error: unknown): boolean {
    return error instanceof Error && error.message.includes(HOSTILE_PORT_DENIAL_MARKER);
}

/** A failed/ambiguous landing remains detached until the server fences old
 * requests and confirms flight. Recovery failure always exposes a retry UI. */
export async function runLandingSession(actions: LandingSessionActions): Promise<void> {
    let recovering = false;
    const retry = async () => {
        if (recovering) return;
        recovering = true;
        try { actions.restore(await actions.recover()); }
        catch (error) { actions.failed(error, retry); }
        finally { recovering = false; }
    };
    try {
        await actions.authorize();
        actions.restore(await actions.land());
    } catch (error) {
        if (!isExpectedLandingDenial(error)) {
            console.error('Landing interrupted; reconciling with server', error);
            reportClientError(error, 'landing-interrupted');
        }
        actions.abort();
        await retry();
    }
}

function landingRecoveryDialog(error: unknown, retry: () => Promise<void>): HTMLElement {
    ensureStartMenuStyles();
    const backdrop = document.createElement('div');
    backdrop.className = 'nova-recovery-backdrop';

    const panel = document.createElement('section');
    panel.className = 'nova-panel nova-dialog nova-dialog-framed nova-dialog-recovery';
    panel.setAttribute('role', 'alertdialog');
    panel.setAttribute('aria-modal', 'true');
    panel.setAttribute('aria-labelledby', 'nova-recovery-heading');
    panel.setAttribute('aria-describedby', 'nova-recovery-message');

    const header = document.createElement('div');
    header.className = 'nova-dialog-header';
    const heading = document.createElement('h2');
    heading.id = 'nova-recovery-heading';
    heading.className = 'nova-dialog-heading';
    heading.textContent = 'LANDING RECOVERY';
    header.append(heading);

    const body = document.createElement('div');
    body.className = 'nova-dialog-body nova-dialog-body-center';
    const message = document.createElement('p');
    message.id = 'nova-recovery-message';
    message.className = 'nova-recovery-message';
    message.textContent = `Landing recovery is waiting for the server. Your ship will not resume flight until recovery is confirmed. ${error instanceof Error ? error.message : ''}`;
    body.append(message);

    const footer = document.createElement('div');
    footer.className = 'nova-dialog-footer';
    const retryButton = document.createElement('button');
    retryButton.type = 'button';
    retryButton.className = 'nova-btn nova-btn-wide';
    retryButton.textContent = 'Retry recovery';
    retryButton.onclick = () => {
        retryButton.disabled = true;
        void retry().finally(() => { retryButton.disabled = false; });
    };
    const reloadButton = document.createElement('button');
    reloadButton.type = 'button';
    reloadButton.className = 'nova-btn nova-btn-wide';
    reloadButton.textContent = 'Reload / return to menu';
    reloadButton.onclick = () => window.location.reload();
    footer.append(retryButton, reloadButton);

    panel.append(header, body, footer);
    backdrop.append(panel);
    document.body.append(backdrop);
    retryButton.focus();
    return backdrop;
}

export const LandSystem = new System({
    name: 'LandSystem',
    events: [LandEvent],
    args: [LandEvent, UUID, Entities, RunQuery, ScreenSize, GetEntity,
        Emit, SerializerResource,
        Optional(CommunicatorResource), PlayerShipSelector,
        Optional(MultiplayerData), GetWorld,
        Optional(PlayerStateComponent), Optional(MissionRuntimeResource),
        NcbRuntimeResource] as const,
    step({ id, uuid }, shipUuid, entities, runQuery, { x, y }, playerShip,
        emit, serializer, communicator, _playerShipSelector, playerMultiplayer,
        world, playerStateRaw, missionRuntimeRaw, ncbRuntime) {
        const playerStore = world.resources.get(PlayerStoreResource);
        const playerState = playerStateRaw;
        const missionRuntime = missionRuntimeRaw;
        const planetEntity = entities.get(uuid);
        const spaceport = runQuery(SpaceportQuery, uuid)[0]?.[0]
            ?? getOrCreateSpaceport(world, planetEntity);
        const planetMovement = planetEntity?.components.get(MovementStateComponent);
        const landedPlanet = planetEntity?.components.get(PlanetDataComponent);
        if (!spaceport) {
            playerShip.components.delete(LandingStateComponent);
            emit(LandingResultEvent, {
                outcome: 'rejected',
                reason: 'spaceport-unavailable',
                planetName: landedPlanet?.name,
            });
            return;
        }

        if (playerState && isStellarDestroyed(playerState, id)) {
            console.warn(`Cannot land at destroyed stellar ${id}`);
            playerShip.components.delete(LandingStateComponent);
            emit(LandingResultEvent, {
                outcome: 'rejected',
                reason: 'destroyed',
                planetName: landedPlanet?.name,
            });
            return;
        }
        const arenaProt = playerShip.components.get(ArenaProtectionComponent);
        if (isPlanetHostileToStatus(arenaProt, id)) {
            const remainingSec = portHostileRemainingSec(arenaProt, id);
            playerShip.components.delete(LandingStateComponent);
            emit(LandingResultEvent, {
                outcome: 'rejected',
                reason: 'hostile-port',
                planetName: landedPlanet?.name,
                remainingSec: remainingSec > 0 ? remainingSec : undefined,
            });
            emit(SoundEvent, { id: 'nova:153' });
            return;
        }
        const preservedFireSync = getFireSyncLocalState(
            playerShip,
            playerShip.components.get(FireIntentComponent),
            playerShip.components.get(FireLogComponent),
        );
        playerShip.components.set(FireSyncLocalStateComponent, preservedFireSync);
        playerShip.components.delete(FireIntentComponent);
        playerShip.components.delete(BayAmmoComponent);
        playerShip.components.delete(HarvestRequestComponent);
        playerShip.components.delete(HarvestBeamStateComponent);
        playerShip.components.delete(LandingStateComponent);
        const landingState = playerShip.components.get(PlayerStateComponent);
        const landingPosition: [number, number] = planetMovement
            ? [planetMovement.position.x, planetMovement.position.y]
            : landedPlanet
                ? [landedPlanet.position[0], landedPlanet.position[1]]
                : [0, 0];
        spaceport.setDeparturePosition?.(landingPosition);
        const owner = playerMultiplayer?.owner;
        world.resources.get(MegaSystemMapResource)?.hide();
        const openStarmap = world.resources.get(StarmapResource);
        if (openStarmap?.container.visible) {
            openStarmap.done();
        }
        entities.delete(shipUuid);
        const statusBar = world.resources.get(StatusBarResource);
        if (statusBar) {
            spaceport.onUpdateShip = (ship: Entity) => statusBar.updateShip(ship);
            statusBar.updateShip(playerShip);
        }
        spaceport.container.position.x = x / 2;
        spaceport.container.position.y = y / 2;
        const recoveryDialogs = world.resources.get(TrackedRecoveryDialogsResource);
        let recoveryDialog: HTMLElement | undefined;
        const clearRecoveryDialog = () => {
            if (!recoveryDialog) return;
            recoveryDialog.remove();
            recoveryDialogs?.delete(recoveryDialog);
            recoveryDialog = undefined;
        };
        let didLand = false;

        void runLandingSession({
            authorize: async () => {
                try {
                    await spaceport.authorizeLanding(playerShip);
                } catch (error) {
                    if (isExpectedLandingDenial(error)) {
                        emit(LandingResultEvent, {
                            outcome: 'rejected',
                            reason: 'hostile-port',
                            planetName: landedPlanet?.name,
                        });
                        emit(SoundEvent, { id: 'nova:153' });
                    }
                    throw error;
                }
            },
            land: async () => {
                if (landingState) {
                    landingState.lastLandedPlanet = id;
                    landingState.landingCount = (landingState.landingCount ?? 0) + 1;
                    landingState.lastLandedSystem = landingState.currentSystem;
                    landingState.lastLandedPosition = landingPosition;
                }
                const outfits = playerShip.components.get(OutfitsStateComponent);
                const beforeEscorts = landingState?.escorts?.length ?? 0;
                // Mission/date side effects occur only after authorization.
                const notices = landingState && missionRuntime && !isArenaMode(landingState)
                    ? await missionRuntime.processLanding(
                        landingState, id, ncbRuntime.setContext(playerShip, landingState)) : [];
                if (landingState) {
                    if (isArenaMode(landingState)) {
                        // Online Arena 'open' receipt already incremented gameDate authoritatively.
                        if (!landingState.combatResources) {
                            landingState.gameDate += 1;
                        }
                    } else {
                        advanceGameDate(landingState);
                        if ((landingState.escorts?.length ?? 0) !== beforeEscorts) {
                            const gameData = world.resources.get(GameDataResource);
                            const shipData = playerShip.components.get(ShipDataComponent)
                                ?? (gameData
                                    ? await gameData.data.Ship.get(landingState.shipId).catch(() => undefined)
                                    : undefined);
                            if (shipData && gameData) {
                                const outfitEntries = outfits
                                    ? [...outfits.entries()].map(([oid, v]) => [oid, v.count] as const)
                                    : Object.entries(shipData.outfits);
                                const nextCap = await loadFleetCargoCapacity(
                                    shipData,
                                    outfitEntries,
                                    landingState.escorts,
                                    gameData,
                                );
                                setCargoCapacity(landingState, nextCap);
                                const trimmed = trimExcessNonMissionCargo(landingState.holds, nextCap);
                                if (trimmed.trimmedTons > 0) {
                                    landingState.holds = trimmed.holds;
                                }
                            }
                        }
                    }
                }
                if (landingState && playerStore && owner && communicator) {
                    const token = playerStore.getTokenForPeer(owner);
                    if (token) void playerStore.snapshot(token, landingState, serializer.encode(playerShip))
                        .catch(error => console.error('Landing snapshot failed', error));
                }
                if (outfits) playerShip.components.set(OutfitsStateComponent, outfits);
                if (statusBar) {
                    statusBar.updateShip(playerShip);
                }
                const frontierOwner = findConquestWorldState(world.entities)
                    ?.sectors.find(s => s.systemId === CONQUEST_FRONTIER_SYSTEM)?.owner;
                spaceport.setFrontierOwner(frontierOwner);
                const departedShip = await spaceport.show(playerShip, notices, true);
                didLand = true;
                return departedShip;
            },
            recover: async () => {
                if (landingState) {
                    const receipt = await combatShopTransaction(landingState, id, 'recover');
                    if (receipt.landed !== null) throw new Error('Server has not confirmed flight recovery');
                    const outfits = playerShip.components.get(OutfitsStateComponent);
                    for (const [ammo, count] of Object.entries(receipt.balance.ammo)) {
                        if (count === 0) outfits?.delete(ammo);
                        else outfits?.set(ammo, { count });
                    }
                }
                return playerShip;
            },
            restore: newShip => {
                clearRecoveryDialog();
                if (communicator?.uuid) newShip.components.set(MultiplayerData, { owner: communicator.uuid });
                if (!newShip.components.has(FireSyncLocalStateComponent)) {
                    newShip.components.set(FireSyncLocalStateComponent, preservedFireSync);
                }
                newShip.components.delete(FireIntentComponent);
                newShip.components.delete(AnimationGraphicComponent);
                newShip.components.delete(AnimationGraphicLoadedComponent);
                newShip.components.delete(LandingStateComponent);
                newShip.components.delete(ArenaProtectionComponent);
                if (didLand) {
                    // Always anchor departure to the live orbital position of the planet we landed on,
                    // even if the Spaceport cached stale retail coordinates or the pilot bought a new ship.
                    const mov = newShip.components.get(MovementStateComponent);
                    if (mov) {
                        mov.position = new Position(landingPosition[0], landingPosition[1]);
                        if (mov.velocity.lengthSquared < 1) {
                            // Gentle initial liftoff drift while retaining full immediate pilot control.
                            const heading = mov.rotation.getUnitVector();
                            mov.velocity = new Vector(heading.x * 36, heading.y * 36);
                            if (mov.targetSpeed !== undefined) {
                                mov.targetSpeed = 36;
                            }
                        } else if (mov.targetSpeed !== undefined) {
                            mov.targetSpeed = mov.velocity.length;
                        }
                    }
                }
                // Persist clean durable ship state BEFORE attaching transient ascending takeoff state.
                if (playerStore && owner) void persistDeparture(
                    playerStore, playerStore.getTokenForPeer(owner), newShip, landingState,
                    entity => serializer.encode(entity));
                if (didLand) {
                    const now = world.resources.get(TimeResource)?.time ?? 0;
                    const mov = newShip.components.get(MovementStateComponent);
                    newShip.components.set(LandingStateComponent, {
                        phase: 'ascending' as const,
                        planetId: id,
                        planetUuid: uuid,
                        planetX: landingPosition[0],
                        planetY: landingPosition[1],
                        startX: mov?.position.x ?? landingPosition[0],
                        startY: mov?.position.y ?? landingPosition[1],
                        startedAt: now,
                        elapsedMs: 0,
                        durationMs: LANDING_ASCENT_DURATION_MS,
                    });
                }
                world.entities.set(shipUuid, newShip);
                if (statusBar) {
                    statusBar.updateShip(newShip);
                }
            },
            abort: () => spaceport.cancelLandingPresentation(),
            failed: (error, retry) => {
                clearRecoveryDialog();
                recoveryDialog = landingRecoveryDialog(error, retry);
                recoveryDialogs?.add(recoveryDialog);
            },
        });
    }
});

const SpaceportResizeSystem = new System({
    name: 'SpaceportResize',
    events: [ResizeEvent],
    args: [ResizeEvent, SpaceportComponent] as const,
    step({ x, y }, spaceport) {
        if (typeof spaceport.onResize === 'function') {
            spaceport.onResize(x, y);
        } else {
            spaceport.container.position.x = x / 2;
            spaceport.container.position.y = y / 2;
        }
    }
});

export const SpaceportPlugin: Plugin = {
    name: 'SpaceportPlugin',
    build(world) {
        world.resources.set(TrackedSpaceportsResource, new Set());
        world.resources.set(TrackedRecoveryDialogsResource, new Set());
        world.addSystem(SpaceportCleanupSystem);
        world.addSystem(LandSystem);
        world.addSystem(SpaceportResizeSystem);
    },
    remove(world) {
        const recoveryDialogs = world.resources.get(TrackedRecoveryDialogsResource);
        if (recoveryDialogs) {
            for (const dialog of recoveryDialogs) {
                dialog.remove();
            }
            recoveryDialogs.clear();
        }
        const tracked = world.resources.get(TrackedSpaceportsResource);
        if (tracked) {
            for (const spaceport of tracked) {
                spaceport.destroy();
            }
            tracked.clear();
        }
        world.removeSystem(SpaceportCleanupSystem);
        world.removeSystem(LandSystem);
        world.removeSystem(SpaceportResizeSystem);
        world.resources.delete(TrackedSpaceportsResource);
        world.resources.delete(TrackedRecoveryDialogsResource);
    }
}
