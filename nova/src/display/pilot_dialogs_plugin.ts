import { Entities, GetEntity, GetWorld, UUID, Emit } from 'nova_ecs/arg_types';
import { Optional } from 'nova_ecs/optional';
import type * as PIXI from 'pixi.js';
import { MovementStateComponent } from 'nova_ecs/plugins/movement_plugin';
import { AsyncSystem } from 'nova_ecs/async_system';
import { Plugin } from 'nova_ecs/plugin';
import { Resource } from 'nova_ecs/resource';
import { GameData } from '../client/gamedata/GameData';
import {
    ControlsSubject,
    EcsControlEvent,
} from '../nova_plugin/controls_plugin';
import { GameDataResource } from '../nova_plugin/game_data_resource';
import { PlayerShipSelector } from '../nova_plugin/player_ship_plugin';
import { DisabledComponent } from '../nova_plugin/death_plugin';
import { SystemIdResource } from '../nova_plugin/system_id_resource';
import { MissionInfo } from '../spaceport/mission_bbs';
import { ShipInfo } from '../spaceport/ship_info';
import { Comms } from '../spaceport/comms_panel';
import { BoardingDialog, BoardingDialogResource } from '../spaceport/boarding_dialog';
import {
    BoardingNoticeComponent,
    BoardingRequestComponent,
    BoardingStateComponent,
    computeBoardingCaptureChance,
    DisabledBoardingTargets,
    heldCargo,
    isBoardingTransferReady,
} from '../nova_plugin/boarding_plugin';
import { OutfitsStateComponent } from '../nova_plugin/outfit_plugin';
import { ShipDataComponent } from '../nova_plugin/ship_plugin';
import { SoundEvent } from '../nova_plugin/sound_event';
import { PlayerChatDialog } from '../spaceport/player_chat_dialog';
import { PlayerDirectoryDialog } from '../spaceport/player_directory_dialog';
import { JumpRouteComponent } from '../nova_plugin/jump_plugin';
import { OpenPilotDirectoryEvent, plotJumpRouteToSystem } from './wing_hud_plugin';
import { TargetComponent } from '../nova_plugin/target_component';
import { GovtComponent } from '../nova_plugin/npc_components';
import { MultiplayerData } from 'nova_ecs/plugins/multiplayer_plugin';
import {
    GovernmentRelationResource,
    GovernmentRelationStore,
    canHailGovernment,
    getGovernmentCommName,
} from '../nova_plugin/govt_relations';
import { describeHail } from '../nova_plugin/hail_target';
import {
    LocalPilotIdResource,
    PlayerStateComponent,
} from '../nova_plugin/player_state';
import { PlanetDataComponent } from '../nova_plugin/planet_plugin';
import { FleetMemberComponent } from '../nova_plugin/fleet_component';
import { ScreenSize } from './screen_size_plugin';
import {
    acceptPersLinkOffer,
    findPersLinkOffer,
    persLinkInfo,
} from '../spaceport/pers_link_offer';
import { MissionOfferDialog } from '../spaceport/mission_offer_dialog';
import { domModalManager } from '../ui/dom_modal_manager';
import { STAGE_Z } from './stage_layers';
import { Stage } from './stage_resource';
import {
    handlePilotDialogEvent,
    isDialogStartEdge,
} from './pilot_dialogs_control';

export {
    handlePilotDialogEvent,
    isDialogStartEdge,
} from './pilot_dialogs_control';

export const ShipInfoResource = new Resource<ShipInfo>('ShipInfo');
export const MissionLogResource = new Resource<MissionInfo>('MissionLog');
export const CommsResource = new Resource<Comms>('Comms');
export const PlayerChatDialogResource = new Resource<PlayerChatDialog>('PlayerChatDialog');
export const PlayerDirectoryDialogResource = new Resource<PlayerDirectoryDialog>('PlayerDirectoryDialog');
export const FlightMissionOfferResource = new Resource<MissionOfferDialog>('FlightMissionOffer');
export { BoardingDialogResource } from '../spaceport/boarding_dialog';

function isOtherModalOpenForPilotDialog(
    stage: PIXI.Container | undefined,
    selfContainer?: PIXI.Container,
): boolean {
    if (domModalManager.hasOpenModal()) {
        return true;
    }
    if (!stage) {
        return false;
    }
    for (const child of stage.children) {
        if (
            child !== selfContainer
            && child.visible
            && !child.destroyed
            && (
                (child.zIndex >= STAGE_Z.RADIAL_MENU && child.zIndex <= STAGE_Z.MODALS)
                || child.label === 'PlayerDeathOverlay'
            )
        ) {
            return true;
        }
    }
    return false;
}

/** Retail's "P" pilot status, available in flight as well as when landed. */
export const ShipInfoSystem = new AsyncSystem({
    name: 'ShipInfoSystem',
    events: [EcsControlEvent] as const,
    exclusive: true,
    alwaysRunOnEvents: false,
    skipIfApplyingPatches: true,
    args: [EcsControlEvent, ShipInfoResource, ScreenSize, GetEntity,
        PlayerShipSelector, Optional(Stage)] as const,
    canSkipStep(controlEvent, shipInfo, _screenSize, _entity, _player, stage) {
        if (!isDialogStartEdge(controlEvent, 'properties', shipInfo.container.visible)) {
            return true;
        }
        return isOtherModalOpenForPilotDialog(stage, shipInfo.container);
    },
    async step(controlEvent, shipInfo, screenSize, entity, _player, stage) {
        if (isOtherModalOpenForPilotDialog(stage, shipInfo.container)) {
            return;
        }
        return handlePilotDialogEvent(
            controlEvent, 'properties', shipInfo, screenSize, entity);
    },
});

/** Retail's "I" mission log. */
export const MissionLogSystem = new AsyncSystem({
    name: 'MissionLogSystem',
    events: [EcsControlEvent] as const,
    exclusive: true,
    alwaysRunOnEvents: false,
    skipIfApplyingPatches: true,
    args: [EcsControlEvent, MissionLogResource, ScreenSize, GetEntity,
        PlayerShipSelector, Optional(Stage)] as const,
    canSkipStep(controlEvent, missionLog, _screenSize, _entity, _player, stage) {
        if (!isDialogStartEdge(controlEvent, 'missions', missionLog.container.visible)) {
            return true;
        }
        return isOtherModalOpenForPilotDialog(stage, missionLog.container);
    },
    async step(controlEvent, missionLog, screenSize, entity, _player, stage) {
        if (isOtherModalOpenForPilotDialog(stage, missionLog.container)) {
            return;
        }
        return handlePilotDialogEvent(
            controlEvent, 'missions', missionLog, screenSize, entity);
    },
});

/**
 * Retail's hail dialog, opened with the hail key while a ship is targeted.
 * Hailing nothing does nothing, which is also what retail does.
 */
export const CommsSystem = new AsyncSystem({
    name: 'CommsSystem',
    events: [EcsControlEvent] as const,
    exclusive: true,
    alwaysRunOnEvents: false,
    skipIfApplyingPatches: true,
    args: [EcsControlEvent, CommsResource, PlayerChatDialogResource, ScreenSize, GetEntity, UUID,
        TargetComponent, Entities, GovernmentRelationResource,
        PlayerShipSelector, GetWorld, Optional(Stage)] as const,
    canSkipStep(controlEvent, comms, playerChatDialog, _screenSize, _entity, _uuid,
        _target, _entities, _govts, _playerSelector, _world, stage) {
        if (!isDialogStartEdge(
            controlEvent, 'hail', comms.container.visible || playerChatDialog.container.visible)) {
            return true;
        }
        return isOtherModalOpenForPilotDialog(stage, comms.container);
    },
    async step(controlEvent, comms, playerChatDialog, screenSize, entity, uuid, target, entities,
        governments, _playerSelector, world, stage) {
        if (!isDialogStartEdge(controlEvent, 'hail', comms.container.visible || playerChatDialog.container.visible)) {
            return;
        }
        if (isOtherModalOpenForPilotDialog(stage, comms.container)) {
            return;
        }
        const hailed = target.target
            ? entities.get(target.target) : undefined;
        if (!hailed) {
            return;
        }

        const planetData = hailed.components.get(PlanetDataComponent);
        if (planetData) {
            comms.setTarget({
                name: planetData.name,
                relation: 'neutral',
                record: 0,
                hostile: false,
                isPlanet: true,
                planetId: planetData.id,
                onDominate: planetData.onDominate,
            });
            comms.container.position.set(screenSize.x / 2, screenSize.y / 2);
            await comms.show(entity);
            return;
        }

        const shipData = hailed.components.get(ShipDataComponent);
        if (!shipData) {
            return;
        }
        const multiplayer = hailed.components.get(MultiplayerData);
        if (multiplayer && multiplayer.owner !== 'server' && multiplayer.owner !== uuid) {
            const hailedPlayerState = hailed.components.get(PlayerStateComponent);
            const pilotName = hailedPlayerState?.pilotName || 'Captain';
            playerChatDialog.setTarget({
                peerUuid: multiplayer.owner,
                pilotName,
                shipName: shipData.name,
            }, world, hailed);
            playerChatDialog.container.position.set(screenSize.x / 2, screenSize.y / 2);
            await playerChatDialog.show(entity);
            return;
        }
        const govtId = hailed.components.get(GovtComponent)?.id;
        const government = govtId === undefined
            ? undefined : governments.getCached(govtId);
        if (government && !canHailGovernment(government)) {
            return;
        }
        const playerState = entity.components.get(PlayerStateComponent);
        const fleetMember = hailed.components.get(FleetMemberComponent);
        const isEscort = fleetMember?.role === 'escort';
        const isTargetDisabled = Boolean(hailed.components.get(DisabledComponent));
        comms.setTarget({
            ...describeHail({
                name: government
                    ? `${getGovernmentCommName(government)} ${shipData.name}`
                    : shipData.name,
                government,
                targetingPlayer:
                    hailed.components.get(TargetComponent)?.target === uuid,
                isEscort,
            }, playerState?.legalRecords),
            disabled: isTargetDisabled,
            pers: persLinkInfo(hailed),
        });
        comms.container.position.set(screenSize.x / 2, screenSize.y / 2);
        await comms.show(entity);
    },
});


/**
 * In-flight Boarding modal, opened with the board key when matching speed
 * alongside a disabled ship. Offers Plunder, Capture, and Leave actions.
 */
export const BoardingSystem = new AsyncSystem({
    name: 'BoardingSystem',
    events: [EcsControlEvent] as const,
    exclusive: true,
    alwaysRunOnEvents: false,
    skipIfApplyingPatches: true,
    args: [
        EcsControlEvent,
        BoardingDialogResource,
        ScreenSize,
        GetEntity,
        TargetComponent,
        MovementStateComponent,
        Optional(BoardingRequestComponent),
        Optional(BoardingStateComponent),
        DisabledBoardingTargets,
        PlayerShipSelector,
        Emit,
        Entities,
        Optional(FlightMissionOfferResource),
        GameDataResource,
        Optional(Stage),
    ] as const,
    canSkipStep(controlEvent, boardingDialog, _screenSize, _entity, _target,
        _movement, _request, _boarding, _disabledTargets, _player, _emit,
        _entities, _missionOffer, _gameData, stage) {
        if (!isDialogStartEdge(controlEvent, 'board', (boardingDialog as any).container.visible)) {
            return true;
        }
        return isOtherModalOpenForPilotDialog(stage, (boardingDialog as any).container);
    },
    async step(controlEvent, boardingDialog, screenSize, entity, target,
        movement, request, boarding, disabledTargets, _player, emit,
        entities, missionOffer, gameData, stage) {
        if (!isDialogStartEdge(controlEvent, 'board', (boardingDialog as any).container.visible)) {
            return;
        }
        if (isOtherModalOpenForPilotDialog(stage, (boardingDialog as any).container)) {
            return;
        }
        const targetUuid = target.target;
        if (!targetUuid) {
            entity.components.set(BoardingNoticeComponent,
                { text: 'That ship cannot be boarded.' });
            return;
        }
        const victim = disabledTargets.find((candidate: any) =>
            candidate[0] === targetUuid && candidate[1] && !candidate[5]);
        if (!victim) {
            entity.components.set(BoardingNoticeComponent,
                { text: 'That ship cannot be boarded.' });
            return;
        }
        if (!isBoardingTransferReady(movement, victim[2])) {
            entity.components.set(BoardingNoticeComponent,
                { text: 'Too far away to board.' });
            return;
        }

        emit(SoundEvent, { id: 'nova:390' });

        // përs Flags 0x0200: the LinkMission is offered on boarding.
        if (missionOffer) {
            const pers = persLinkInfo(entities.get(targetUuid));
            try {
                const link = await findPersLinkOffer(
                    gameData as GameData, entity, pers, 'board', targetUuid);
                if (link) {
                    const mission = link.offer.mission;
                    const canRefuse = (mission.flags & 0x0004) === 0;
                    missionOffer.container.position.set(
                        screenSize.x / 2, screenSize.y / 2);
                    const prompt = await missionOffer.show({
                        mission,
                        title: link.offer.title,
                        text: link.offer.displayText,
                        acceptLabel: mission.acceptButton || (canRefuse ? 'Accept' : 'OK'),
                        refuseLabel: canRefuse ? (mission.refuseButton || 'Refuse') : undefined,
                        canRefuse,
                    });
                    if (prompt.accepted && !await acceptPersLinkOffer(
                        gameData as GameData, entity, link, targetUuid)) {
                        entity.components.set(BoardingNoticeComponent,
                            { text: 'The mission could not be accepted.' });
                    }
                }
            } catch (error) {
                console.warn('Could not offer përs boarding mission', error);
            }
        }

        const isDerelict = Boolean(victim[9]);
        const victimShipData = victim[7];
        const victimShip = victim[8];
        const victimInventory = victim[4];

        const shipType = victimShipData?.name ?? victimShip?.id ?? 'Unknown Vessel';
        const shipName = isDerelict ? `Derelict ${shipType}` : shipType;
        const isAlreadyPlundered = Boolean(boarding?.boarded.includes(targetUuid));
        const credits = isAlreadyPlundered ? 0 : (victimInventory?.credits ?? Math.max(500, Math.floor((victimShipData?.cost ?? 50000) * 0.001)));
        const cargoTons = isAlreadyPlundered ? 0 : (victimInventory ? heldCargo(victimInventory) : Math.floor((victimShipData?.cargoCapacity ?? 20) / 2));
        const crew = isDerelict ? 0 : (victimShipData?.crew ?? 5);
        const playerShipData = entity.components.get(ShipDataComponent);
        const playerOutfits = entity.components.get(OutfitsStateComponent);
        const playerState = entity.components.get(PlayerStateComponent);
        const captureOddsPercent = Math.round(
            computeBoardingCaptureChance({
                playerCrew: playerShipData?.crew ?? 2,
                marinePlatoons: playerOutfits?.get('nova:227')?.count ?? 0,
                playerKills: playerState?.kills ?? 0,
                victimCrew: crew,
                isDerelict,
            }) * 100,
        );

        boardingDialog.container.position.set(screenSize.x / 2, screenSize.y / 2);
        await boardingDialog.show({
            uuid: targetUuid,
            shipName,
            shipType,
            credits,
            cargoTons,
            crew,
            isDerelict,
            captureOddsPercent,
        });

        const action = boardingDialog.getSelectedAction();
        if (action === 'leave') {
            entity.components.set(BoardingNoticeComponent,
                { text: 'Disengaged airlock.' });
            return;
        }

        if (action === 'commandeer') {
            entity.components.set(BoardingNoticeComponent,
                { text: 'Boarding party deployed: Attempting to take over vessel as flagship...' });
        } else if (action === 'capture') {
            entity.components.set(BoardingNoticeComponent,
                { text: 'Boarding party deployed: Attempting capture into fleet...' });
        } else if (action === 'plunder') {
            entity.components.set(BoardingNoticeComponent,
                { text: 'Boarding party deployed: Plundering holds...' });
        }

        entity.components.set(BoardingRequestComponent, {
            target: targetUuid,
            sequence: (request?.sequence ?? 0) + 1,
            action,
        });
    },
});

export const PlayerDirectorySystem = new AsyncSystem({
    name: 'PlayerDirectorySystem',
    events: [OpenPilotDirectoryEvent] as const,
    exclusive: true,
    alwaysRunOnEvents: false,
    skipIfApplyingPatches: true,
    args: [
        OpenPilotDirectoryEvent,
        PlayerDirectoryDialogResource,
        ScreenSize,
        GetEntity,
        GetWorld,
        GameDataResource,
        PlayerShipSelector,
        Optional(SystemIdResource),
        Optional(LocalPilotIdResource),
    ] as const,
    async step(_event, directoryDialog, screenSize, entity, world, gameData, _player, systemId, myPilotId) {
        if (directoryDialog.container.visible) {
            return;
        }
        const playerState = entity.components.get(PlayerStateComponent);
        const currentSys = systemId ?? playerState?.currentSystem ?? 'nova:130';
        directoryDialog.setContext({
            gameMode: playerState?.gameMode ?? 'story',
            world,
            playerEntity: entity,
            myPilotId,
            onPlotCourse: async (destSystemId) => {
                const route = await plotJumpRouteToSystem(
                    gameData,
                    currentSys,
                    destSystemId,
                    playerState,
                );
                const jumpRoute = entity.components.get(JumpRouteComponent);
                if (jumpRoute && route.length > 0) {
                    jumpRoute.route = route;
                }
            },
        });
        directoryDialog.container.position.set(screenSize.x / 2, screenSize.y / 2);
        await directoryDialog.show();
    },
});

export const PilotDialogsPlugin: Plugin = {
    name: 'PilotDialogsPlugin',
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

        const shipInfo = new ShipInfo(gameData as GameData, controls);
        shipInfo.container.zIndex = STAGE_Z.MODALS;
        stage.addChild(shipInfo.container);
        world.resources.set(ShipInfoResource, shipInfo);

        const missionLog = new MissionInfo(gameData as GameData, controls);
        missionLog.container.zIndex = STAGE_Z.MODALS;
        stage.addChild(missionLog.container);
        world.resources.set(MissionLogResource, missionLog);

        // Pilot status names the system the pilot is flying in, which the
        // cockpit knows but the dialog does not.
        const systemId = world.resources.get(SystemIdResource);
        if (systemId) {
            void (gameData as GameData).data.System.get(systemId)
                .then(system => shipInfo.setSystemName(system.name))
                .catch(() => shipInfo.setSystemName(undefined));
        }

        const comms = new Comms(gameData as GameData, controls);
        comms.container.zIndex = STAGE_Z.MODALS;
        stage.addChild(comms.container);
        world.resources.set(CommsResource, comms);

        const playerChatDialog = new PlayerChatDialog(gameData as GameData, controls);
        playerChatDialog.container.zIndex = STAGE_Z.MODALS;
        stage.addChild(playerChatDialog.container);

        const playerDirectoryDialog = new PlayerDirectoryDialog(gameData as GameData, controls);
        playerDirectoryDialog.container.zIndex = STAGE_Z.MODALS;
        stage.addChild(playerDirectoryDialog.container);
        world.resources.set(PlayerDirectoryDialogResource, playerDirectoryDialog);

        const boardingDialog = new BoardingDialog(gameData as GameData, controls);
        boardingDialog.container.zIndex = STAGE_Z.MODALS;
        stage.addChild(boardingDialog.container);
        world.resources.set(BoardingDialogResource, boardingDialog);
        world.resources.set(PlayerChatDialogResource, playerChatDialog);

        const missionOffer = new MissionOfferDialog(gameData as GameData, controls);
        missionOffer.container.zIndex = STAGE_Z.MODALS;
        stage.addChild(missionOffer.container);
        world.resources.set(FlightMissionOfferResource, missionOffer);

        // Hailing needs the government cache. Plugin build order is not
        // guaranteed, so seed it here rather than skipping the dialog when the
        // NPC plugin has not been built yet.
        if (!world.resources.get(GovernmentRelationResource)) {
            world.resources.set(
                GovernmentRelationResource,
                new GovernmentRelationStore(gameData));
        }

        world.addSystem(ShipInfoSystem);
        world.addSystem(MissionLogSystem);
        world.addSystem(CommsSystem);
        world.addSystem(BoardingSystem);
        world.addSystem(PlayerDirectorySystem);
    },
    remove(world) {
        world.removeSystem(ShipInfoSystem);
        world.removeSystem(MissionLogSystem);
        world.removeSystem(CommsSystem);
        world.removeSystem(BoardingSystem);
        world.removeSystem(PlayerDirectorySystem);
        const comms = world.resources.get(CommsResource);
        comms?.destroy();
        world.resources.delete(CommsResource);
        const playerChatDialog = world.resources.get(PlayerChatDialogResource);
        playerChatDialog?.destroy();
        world.resources.delete(PlayerChatDialogResource);
        const playerDirectoryDialog = world.resources.get(PlayerDirectoryDialogResource);
        playerDirectoryDialog?.destroy();
        world.resources.delete(PlayerDirectoryDialogResource);
        const boardingDialog = world.resources.get(BoardingDialogResource);
        boardingDialog?.destroy();
        world.resources.delete(BoardingDialogResource);
        const missionOffer = world.resources.get(FlightMissionOfferResource);
        missionOffer?.destroy();
        world.resources.delete(FlightMissionOfferResource);
        const shipInfo = world.resources.get(ShipInfoResource);
        shipInfo?.destroy();
        world.resources.delete(ShipInfoResource);
        const missionLog = world.resources.get(MissionLogResource);
        missionLog?.destroy();
        world.resources.delete(MissionLogResource);
    },
};
