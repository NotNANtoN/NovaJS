import { Entities, UUID } from 'nova_ecs/arg_types';
import { AsyncSystem } from 'nova_ecs/async_system';
import { Plugin } from 'nova_ecs/plugin';
import { Resource } from 'nova_ecs/resource';
import { GameData } from '../client/gamedata/GameData';
import { isFfaMegaMode } from '../nova_plugin/conquest_config';
import { ControlsSubject, EcsControlEvent } from '../nova_plugin/controls_plugin';
import { GameDataResource } from '../nova_plugin/game_data_resource';
import { JumpRouteComponent } from '../nova_plugin/jump_plugin';
import { PlanetTargetComponent } from '../nova_plugin/planet_plugin';
import { PlayerShipSelector } from '../nova_plugin/player_ship_plugin';
import { PlayerStateComponent } from '../nova_plugin/player_state';
import { isFfaMegaRealmMode, RealmModeResource } from '../nova_plugin/realm';
import { Optional } from 'nova_ecs/optional';
import { SystemIdResource } from '../nova_plugin/system_id_resource';
import { TargetComponent } from '../nova_plugin/target_component';
import { Starmap, StarmapPlayerMarker } from '../spaceport/starmap';
import { findConquestWorldState } from '../nova_plugin/conquest_match';
import { ChatHistoryResource } from './chat_feed_plugin';
import {
    DrawMegaSystemMapSystem,
    MegaSystemMap,
    MegaSystemMapControlSystem,
    MegaSystemMapResource,
    MegaSystemMapVisibilitySystem,
} from './mega_system_map';
import { ScreenSize } from './screen_size_plugin';
import { STAGE_Z } from './stage_layers';
import { Stage } from './stage_resource';
import {
    handleMapControlEvent,
    isMapStartEdge,
    MapPlayerState,
} from './starmap_control';

export { handleMapControlEvent, isMapStartEdge } from './starmap_control';
export { MegaSystemMapResource } from './mega_system_map';

export const StarmapResource = new Resource<Starmap>("Starmap");
export const JumpRoutePreviewCallbackResource = new Resource<(route: readonly string[]) => void>('JumpRoutePreviewCallbackResource');

export const MapSystem = new AsyncSystem({
    name: 'MapSystem',
    events: [EcsControlEvent] as const,
    exclusive: true,
    alwaysRunOnEvents: false,
    skipIfApplyingPatches: true,
    args: [EcsControlEvent, StarmapResource, JumpRouteComponent,
        ScreenSize, Entities, UUID, PlayerShipSelector,
        Optional(PlayerStateComponent), Optional(ChatHistoryResource),
        Optional(SystemIdResource), Optional(RealmModeResource)] as const,
    canSkipStep(controlEvent, starmap, _jumpRoute, _screenSize, _entities, _uuid,
        _playerShipSelector, playerState, _chatHistory, _systemId, realmMode) {
        if (isFfaMegaRealmMode(realmMode) || Boolean(playerState && isFfaMegaMode(playerState))) {
            return true;
        }
        return !isMapStartEdge(controlEvent, starmap.container.visible);
    },
    async step(controlEvent, starmap, jumpRoute, screenSize, entities, uuid,
        _playerShipSelector, playerState, chatHistory, systemId, realmMode) {
        if (isFfaMegaRealmMode(realmMode) || Boolean(playerState && isFfaMegaMode(playerState))) {
            return;
        }
        if (!isMapStartEdge(controlEvent, starmap.container.visible)) {
            return;
        }
        const playerMarkers: StarmapPlayerMarker[] = [];
        if (chatHistory instanceof Map) {
            for (const [, entries] of chatHistory) {
                const latest = entries[entries.length - 1];
                if (latest?.system) {
                    playerMarkers.push({
                        name: latest.fromName || 'Captain',
                        systemId: latest.system,
                        kind: latest.kind === 'sos' ? 'sos' : latest.kind === 'coords' ? 'coords' : 'normal',
                    });
                }
            }
        }
        const conquestWorldState = findConquestWorldState(entities);
        const mapPlayerState: MapPlayerState | undefined = playerState
            ? {
                ...(playerState as MapPlayerState),
                ...(conquestWorldState
                    ? {
                        conquestSectors: conquestWorldState.sectors.map(s => ({
                            systemId: s.systemId,
                            owner: s.owner,
                            captureProgress: s.captureProgress,
                            contested: s.contested,
                        })),
                    }
                    : {}),
            }
            : undefined;
        return handleMapControlEvent(
            controlEvent, starmap, jumpRoute, screenSize,
            mapPlayerState,
            // Resolved after the map closes, because the component read on the
            // way in belongs to a step that has long since ended.
            route => {
                const live = entities.get(uuid)
                    ?.components.get(JumpRouteComponent);
                if (live) {
                    live.route = route;
                }
            },
            playerMarkers,
            systemId,
        );
    }
});

export const StarmapPlugin: Plugin = {
    name: 'StarmapPlugin',
    build(world) {
        const gameData = world.resources.get(GameDataResource);
        if (!gameData) {
            throw new Error('Expected GameDataResource to exist');
        }
        const controls = world.resources.get(ControlsSubject);
        if (!controls) {
            throw new Error('Expected ControlsSubject to exist');
        }
        const stage = world.resources.get(Stage);
        if (!stage) {
            throw new Error('Expected Stage to exist');
        }
        const systemId = world.resources.get(SystemIdResource);
        if (!systemId) {
            throw new Error('Expected SystemIdResource to exist');
        }

        const starmap = new Starmap(
            gameData as GameData,
            systemId,
            controls,
            undefined,
            { lazyBuild: true },
        );
        starmap.container.zIndex = STAGE_Z.MODALS;
        starmap.onRouteSelected = route => {
            world.resources.get(JumpRoutePreviewCallbackResource)?.(route);
        };
        starmap.attachTo(stage);
        world.resources.set(StarmapResource, starmap);

        const megaMap = new MegaSystemMap();
        megaMap.onSelectPlanet = (planetUuid) => {
            for (const entity of world.entities.values()) {
                if (!entity.components.has(PlayerShipSelector)) continue;
                const planetTarget = entity.components.get(PlanetTargetComponent);
                if (planetTarget) {
                    planetTarget.target = planetUuid;
                } else {
                    entity.components.set(PlanetTargetComponent, { target: planetUuid });
                }
                break;
            }
        };
        megaMap.onSelectShip = (shipUuid) => {
            for (const entity of world.entities.values()) {
                if (!entity.components.has(PlayerShipSelector)) continue;
                const shipTarget = entity.components.get(TargetComponent);
                if (shipTarget) {
                    shipTarget.target = shipUuid;
                } else {
                    entity.components.set(TargetComponent, { target: shipUuid });
                }
                break;
            }
        };
        megaMap.attachTo(stage);
        world.resources.set(MegaSystemMapResource, megaMap);

        world.addSystem(MapSystem);
        world.addSystem(MegaSystemMapControlSystem);
        world.addSystem(MegaSystemMapVisibilitySystem);
        world.addSystem(DrawMegaSystemMapSystem);
    },
    remove(world) {
        world.removeSystem(DrawMegaSystemMapSystem);
        world.removeSystem(MegaSystemMapVisibilitySystem);
        world.removeSystem(MegaSystemMapControlSystem);
        world.removeSystem(MapSystem);
        const megaMap = world.resources.get(MegaSystemMapResource);
        if (megaMap) {
            megaMap.dispose();
        }
        world.resources.delete(MegaSystemMapResource);
        const starmap = world.resources.get(StarmapResource);
        if (starmap) {
            starmap.dispose();
        }
        world.resources.delete(StarmapResource);
    }
}
