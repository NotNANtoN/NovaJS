import {
    Emit,
    Entities,
    GetEntity,
    GetWorld,
    RunQuery,
    UUID,
} from 'nova_ecs/arg_types';
import { Component } from 'nova_ecs/component';
import { Entity } from 'nova_ecs/entity';
import { Optional } from 'nova_ecs/optional';
import { Plugin } from 'nova_ecs/plugin';
import { CommunicatorResource, MultiplayerData } from 'nova_ecs/plugins/multiplayer_plugin';
import { Provide } from 'nova_ecs/provide';
import { Query } from 'nova_ecs/query';
import { Resource } from 'nova_ecs/resource';
import { System } from 'nova_ecs/system';
import { GameData } from '../client/gamedata/GameData';
import { reportClientError } from '../client/client_telemetry';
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
import { isConquestMode } from '../nova_plugin/conquest_config';
import { AnimationGraphicComponent, AnimationGraphicLoadedComponent } from './animation_graphic_plugin';
import {
    LandEvent,
    LandingResultEvent,
    PlanetComponent,
} from '../nova_plugin/planet_plugin';
import {
    MissionNotice,
    MissionRuntime,
    MissionRuntimeResource,
} from '../nova_plugin/mission_plugin';
import { PlayerShipSelector } from '../nova_plugin/player_ship_plugin';
import { PlayerStoreResource } from '../nova_plugin/player_state';
import {
    advanceGameDate,
    PlayerState,
    PlayerStateComponent,
    isStellarDestroyed,
} from '../nova_plugin/player_state';
import { SerializerResource } from 'nova_ecs/plugins/serializer_plugin';
import { PlanetDataComponent } from '../nova_plugin/planet_plugin';
import { ensureStartMenuStyles } from '../client/start_menu_styles';
import { Spaceport } from '../spaceport/spaceport';
import { domModalManager } from '../ui/dom_modal_manager';
import { deImmerify } from '../util/deimmerify';
import { ResizeEvent, ScreenSize } from './screen_size_plugin';
import { persistDeparture } from './spaceport_departure';
import { StatusBarResource } from './status_bar';
import { combatShopTransaction } from '../nova_plugin/combat_resources';


export const SpaceportComponent = new Component<Spaceport>("Spaceport");

const LANDING_RECOVERY_MODAL_ID = 'nova-landing-recovery';

interface SpaceportPluginState {
    disposed: boolean;
    spaceports: Set<Spaceport>;
}

const SpaceportPluginStateResource = new Resource<SpaceportPluginState>('SpaceportPluginState');

const SpaceportProvider = Provide({
    name: "SpaceportProvider",
    provided: SpaceportComponent,
    args: [GameDataResource, ControlsSubject, PlanetComponent, Optional(SpaceportPluginStateResource)] as const,
    factory(gameData, controls, planet, pluginState) {
        const spaceport = new Spaceport(gameData as GameData, planet, controls);
        pluginState?.spaceports.add(spaceport);
        return spaceport;
    }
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
        console.error('Landing interrupted; reconciling with server', error);
        reportClientError(error, 'landing-interrupted');
        actions.abort();
        await retry();
    }
}

interface RecoveryDialogHandle {
    close(): void;
}

const LandingRecoveryDialogResource = new Resource<RecoveryDialogHandle>('LandingRecoveryDialog');

function landingRecoveryDialog(error: unknown, retry: () => Promise<void>): RecoveryDialogHandle {
    ensureStartMenuStyles();
    const backdrop = document.createElement('div');
    backdrop.dataset.novaModalId = LANDING_RECOVERY_MODAL_ID;
    backdrop.setAttribute('style', 'position:fixed;inset:0;z-index:10000;display:flex;align-items:center;justify-content:center;padding:16px;background:rgba(0,0,0,.78);');
    const panel = document.createElement('div');
    panel.className = 'nova-panel';
    panel.setAttribute('role', 'alertdialog');
    panel.setAttribute('aria-modal', 'true');
    panel.setAttribute('style', 'width:min(92vw,480px);padding:24px 26px;text-align:center;color:#f4f0e4;');
    const heading = document.createElement('h2');
    heading.className = 'nova-dialog-heading';
    heading.textContent = 'LANDING RECOVERY';
    const message = document.createElement('p');
    message.className = 'nova-dialog-subtitle';
    message.textContent = `Landing recovery is waiting for the server. Your ship will not resume flight until recovery is confirmed. ${error instanceof Error ? error.message : ''}`;
    const actions = document.createElement('div');
    actions.className = 'nova-dialog-actions';
    const retryButton = document.createElement('button');
    retryButton.type = 'button';
    retryButton.className = 'nova-btn nova-btn-wide';
    retryButton.textContent = 'Retry Recovery';
    retryButton.onclick = () => {
        retryButton.disabled = true;
        void retry().finally(() => { retryButton.disabled = false; });
    };
    const reloadButton = document.createElement('button');
    reloadButton.type = 'button';
    reloadButton.className = 'nova-btn nova-btn-wide';
    reloadButton.textContent = 'Return to Menu';
    reloadButton.onclick = () => window.location.reload();
    actions.append(retryButton, reloadButton);
    panel.append(heading, message, actions);
    backdrop.append(panel);
    document.body.append(backdrop);
    domModalManager.open({
        id: LANDING_RECOVERY_MODAL_ID,
        element: backdrop,
        zIndex: 10000,
        onEscape: () => {
            // Landing recovery cannot be dismissed with Escape until reconciled.
        },
    });
    retryButton.focus();
    return {
        close() {
            domModalManager.close(LANDING_RECOVERY_MODAL_ID);
            backdrop.remove();
        },
    };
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
        const spaceport = runQuery(SpaceportQuery, uuid)[0]?.[0];
        const landedPlanet = entities.get(uuid)?.components.get(
            PlanetDataComponent);
        if (!spaceport) {
            emit(LandingResultEvent, {
                outcome: 'rejected',
                reason: 'spaceport-unavailable',
                planetName: landedPlanet?.name,
            });
            return;
        }

        if (playerState && isStellarDestroyed(playerState, id)) {
            console.warn(`Cannot land at destroyed stellar ${id}`);
            emit(LandingResultEvent, {
                outcome: 'rejected',
                reason: 'destroyed',
                planetName: landedPlanet?.name,
            });
            return;
        }
        let pluginState = world.resources.get(SpaceportPluginStateResource);
        if (!pluginState) {
            pluginState = { disposed: false, spaceports: new Set<Spaceport>() };
            world.resources.set(SpaceportPluginStateResource, pluginState);
        }
        pluginState.spaceports.add(spaceport);
        const sessionState = pluginState;

        deImmerify(playerShip);
        const preservedFireSync = getFireSyncLocalState(
            playerShip,
            playerShip.components.get(FireIntentComponent),
            playerShip.components.get(FireLogComponent),
        );
        playerShip.components.set(FireSyncLocalStateComponent, preservedFireSync);
        playerShip.components.delete(FireIntentComponent);
        const landingState = playerShip.components.get(PlayerStateComponent);
        const landingPosition: [number, number] = landedPlanet
            ? [landedPlanet.position[0], landedPlanet.position[1]] : [0, 0];
        const owner = playerMultiplayer?.owner;
        entities.delete(shipUuid);
        const statusBar = world.resources.get(StatusBarResource);
        if (statusBar) {
            spaceport.onUpdateShip = (ship: Entity) => statusBar.updateShip(ship);
            statusBar.updateShip(playerShip);
        }
        spaceport.container.position.x = x / 2;
        spaceport.container.position.y = y / 2;

        void runLandingSession({
            authorize: () => spaceport.authorizeLanding(playerShip),
            land: async () => {
                if (sessionState.disposed) return playerShip;
                if (landingState) {
                    landingState.lastLandedPlanet = id;
                    landingState.landingCount = (landingState.landingCount ?? 0) + 1;
                    landingState.lastLandedSystem = landingState.currentSystem;
                    landingState.lastLandedPosition = landingPosition;
                }
                const outfits = playerShip.components.get(OutfitsStateComponent);
                // Mission/date side effects occur only after authorization.
                const notices = landingState && missionRuntime && !isConquestMode(landingState)
                    ? await missionRuntime.processLanding(
                        landingState, id, ncbRuntime.setContext(playerShip, landingState)) : [];
                if (sessionState.disposed) return playerShip;
                if (landingState) advanceGameDate(landingState);
                if (landingState && playerStore && owner && communicator) {
                    const token = playerStore.getTokenForPeer(owner);
                    if (token) void playerStore.snapshot(token, landingState, serializer.encode(playerShip))
                        .catch(error => console.error('Landing snapshot failed', error));
                }
                if (outfits) playerShip.components.set(OutfitsStateComponent, outfits);
                if (statusBar) {
                    statusBar.updateShip(playerShip);
                }
                return spaceport.show(playerShip, notices, true);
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
                if (sessionState.disposed) return;
                world.resources.get(LandingRecoveryDialogResource)?.close();
                world.resources.delete(LandingRecoveryDialogResource);
                if (communicator?.uuid) newShip.components.set(MultiplayerData, { owner: communicator.uuid });
                if (!newShip.components.has(FireSyncLocalStateComponent)) {
                    newShip.components.set(FireSyncLocalStateComponent, preservedFireSync);
                }
                newShip.components.delete(FireIntentComponent);
                newShip.components.delete(AnimationGraphicComponent);
                newShip.components.delete(AnimationGraphicLoadedComponent);
                world.entities.set(shipUuid, newShip);
                if (playerStore && owner) void persistDeparture(
                    playerStore, playerStore.getTokenForPeer(owner), newShip, landingState,
                    entity => serializer.encode(entity));
            },
            abort: () => spaceport.cancelLandingPresentation(),
            failed: (error, retry) => {
                if (sessionState.disposed) return;
                world.resources.get(LandingRecoveryDialogResource)?.close();
                const handle = landingRecoveryDialog(error, retry);
                world.resources.set(LandingRecoveryDialogResource, handle);
            },
        });
    }
});

const SpaceportResizeSystem = new System({
    name: 'SpaceportResize',
    events: [ResizeEvent],
    args: [ResizeEvent, SpaceportComponent] as const,
    step({ x, y }, spaceport) {
        spaceport.container.position.x = x / 2;
        spaceport.container.position.y = y / 2;
    }
});

export const SpaceportPlugin: Plugin = {
    name: 'SpaceportPlugin',
    build(world) {
        world.resources.set(SpaceportPluginStateResource, {
            disposed: false,
            spaceports: new Set<Spaceport>(),
        });
        world.addSystem(SpaceportProvider);
        world.addSystem(LandSystem);
        world.addSystem(SpaceportResizeSystem);
    },
    remove(world) {
        const pluginState = world.resources.get(SpaceportPluginStateResource);
        if (pluginState) {
            pluginState.disposed = true;
            for (const spaceport of pluginState.spaceports) {
                spaceport.dispose?.();
            }
            pluginState.spaceports.clear();
        }
        world.resources.delete(SpaceportPluginStateResource);
        world.resources.get(LandingRecoveryDialogResource)?.close();
        world.resources.delete(LandingRecoveryDialogResource);
        domModalManager.close(LANDING_RECOVERY_MODAL_ID);
        for (const entity of world.entities.values()) {
            entity.components.get(SpaceportComponent)?.dispose();
        }
        world.removeSystem(SpaceportProvider);
        world.removeSystem(LandSystem);
        world.removeSystem(SpaceportResizeSystem);
    }
}
