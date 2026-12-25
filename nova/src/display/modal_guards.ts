import type { World } from 'nova_ecs/world';
import type * as PIXI from 'pixi.js';
import {
    BoardingDialogResource,
    CommsResource,
    FlightMissionOfferResource,
    MissionLogResource,
    PlayerChatDialogResource,
    PlayerDirectoryDialogResource,
    ShipInfoResource,
} from './pilot_dialogs_plugin';
import { RadialMenuResource } from './radial_menu_plugin';
import { isSpaceportOpen } from './spaceport_plugin';
import { Stage } from './stage_resource';
import { MegaSystemMapResource, StarmapResource } from './starmap_plugin';

/**
 * True whenever any Pixi spaceport, map, radial command dial, pilot dialog, or
 * death overlay is currently open over flight.
 */
export function hasOpenPixiModal(
    world: World,
    stage?: PIXI.Container,
): boolean {
    if (isSpaceportOpen(world)) {
        return true;
    }
    if (
        world.resources.get(StarmapResource)?.container.visible
        || world.resources.get(MegaSystemMapResource)?.visible
        || world.resources.get(RadialMenuResource)?.container.visible
        || world.resources.get(ShipInfoResource)?.container.visible
        || world.resources.get(MissionLogResource)?.container.visible
        || world.resources.get(CommsResource)?.container.visible
        || world.resources.get(PlayerChatDialogResource)?.container.visible
        || world.resources.get(PlayerDirectoryDialogResource)?.container.visible
        || world.resources.get(BoardingDialogResource)?.container.visible
        || world.resources.get(FlightMissionOfferResource)?.container.visible
    ) {
        return true;
    }
    const resolvedStage = stage ?? world.resources.get(Stage);
    return Boolean(
        resolvedStage?.getChildByLabel('MegaSystemMap')?.visible
        || resolvedStage?.getChildByLabel('StarMap')?.visible
        || resolvedStage?.getChildByLabel('PlayerDeathOverlay')?.visible
        || resolvedStage?.getChildByLabel('RadialMenuContainer')?.visible,
    );
}
