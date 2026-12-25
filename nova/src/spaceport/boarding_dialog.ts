import { Resource } from 'nova_ecs/resource';
import { Observable } from 'rxjs';
import { GameData } from '../client/gamedata/GameData';
import { ControlEvent } from '../nova_plugin/controls_plugin';
import { ClassicDialog, CLASSIC_MAC_FONT } from './classic_dialog';
import { BoardingDialogResource } from '../nova_plugin/boarding_plugin';
export { BoardingDialogResource };

// Retail PICT 8515 "Plunder"
export const PLUNDER_BACKGROUND = 'nova:8515';

/**
 * Non-overlapping retail Button layout inside PICT 8515's footer strip.
 * Each Button renders 13px left + right end caps (26px total) around `width`,
 * so physical span is `[x, x + width + 26]`:
 *   plunder:    [-148, -84] (64px)
 *   capture:    [-80,   +8] (88px, +4px gap)
 *   commandeer: [+12,  +88] (76px, +4px gap)
 *   leave:      [+92, +148] (56px, +4px gap)
 */
export const BOARDING_BUTTON_LAYOUT = {
    plunder: { x: -148, y: 56, width: 38 },
    capture: { x: -80, y: 56, width: 62 },
    commandeer: { x: 12, y: 56, width: 50 },
    leave: { x: 92, y: 56, width: 30 },
} as const;

export interface BoardingTargetInfo {
    uuid: string;
    shipName: string;
    shipType: string;
    credits: number;
    cargoTons: number;
    crew: number;
    isDerelict?: boolean;
    captureOddsPercent?: number;
}

export type BoardingAction = 'plunder' | 'capture' | 'commandeer' | 'leave';

export interface BoardingDialogResult {
    action: BoardingAction;
    targetUuid: string;
}

// BoardingDialogResource is defined in boarding_plugin to avoid circular imports

export class BoardingDialog extends ClassicDialog<BoardingTargetInfo> {
    private selectedAction: BoardingAction = 'leave';

    constructor(
        gameData: GameData,
        controlEvents: Observable<ControlEvent>,
        onAction?: (result: BoardingDialogResult) => void,
    ) {
        super(gameData, controlEvents, {
            background: PLUNDER_BACKGROUND,
            title: info => `Boarding: ${info.shipName || info.shipType}`,
            titlePosition: { x: 0, y: -72 },
            subtitle: info => {
                const odds = info.captureOddsPercent ?? (info.isDerelict ? 65 : 25);
                return info.isDerelict
                    ? `Abandoned Derelict • Capture Odds: ${odds}% (Fail = Explodes)`
                    : `Vessel Disabled • Capture Odds: ${odds}% (Fail = Explodes)`;
            },
            subtitlePosition: { x: 0, y: -52 },
            sections: [
                {
                    type: 'columns',
                    id: 'specs',
                    position: { x: -140, y: -25 },
                    colWidth: 140,
                    items: [
                        {
                            label: 'Class:',
                            value: info => info.shipType,
                        },
                        {
                            label: 'Hold Cargo:',
                            value: info => `${info.cargoTons} tons`,
                        },
                        {
                            label: 'Credits:',
                            value: info => `${info.credits} cr`,
                        },
                        {
                            label: 'Crew:',
                            value: info => {
                                const odds = info.captureOddsPercent ?? (info.isDerelict ? 65 : 25);
                                return info.isDerelict
                                    ? `0 (${odds}% capture)`
                                    : `${info.crew} defenders (${odds}% capture)`;
                            },
                        },
                    ],
                },
            ],
            buttons: [
                {
                    id: 'plunder',
                    label: 'Plunder',
                    width: BOARDING_BUTTON_LAYOUT.plunder.width,
                    position: {
                        x: BOARDING_BUTTON_LAYOUT.plunder.x,
                        y: BOARDING_BUTTON_LAYOUT.plunder.y,
                    },
                    action: async (_dialog, info) => {
                        this.selectedAction = 'plunder';
                        onAction?.({ action: 'plunder', targetUuid: info.uuid });
                    },
                },
                {
                    id: 'capture',
                    label: 'Add to Fleet',
                    width: BOARDING_BUTTON_LAYOUT.capture.width,
                    position: {
                        x: BOARDING_BUTTON_LAYOUT.capture.x,
                        y: BOARDING_BUTTON_LAYOUT.capture.y,
                    },
                    action: async (_dialog, info) => {
                        this.selectedAction = 'capture';
                        onAction?.({ action: 'capture', targetUuid: info.uuid });
                    },
                },
                {
                    id: 'commandeer',
                    label: 'Take Over',
                    width: BOARDING_BUTTON_LAYOUT.commandeer.width,
                    position: {
                        x: BOARDING_BUTTON_LAYOUT.commandeer.x,
                        y: BOARDING_BUTTON_LAYOUT.commandeer.y,
                    },
                    action: async (_dialog, info) => {
                        this.selectedAction = 'commandeer';
                        onAction?.({ action: 'commandeer', targetUuid: info.uuid });
                    },
                },
                {
                    id: 'leave',
                    label: 'Leave',
                    width: BOARDING_BUTTON_LAYOUT.leave.width,
                    position: {
                        x: BOARDING_BUTTON_LAYOUT.leave.x,
                        y: BOARDING_BUTTON_LAYOUT.leave.y,
                    },
                    isDefault: true,
                    isCancel: true,
                    action: async (_dialog, info) => {
                        this.selectedAction = 'leave';
                        onAction?.({ action: 'leave', targetUuid: info.uuid });
                    },
                },
            ],
        });
    }

    getSelectedAction(): BoardingAction {
        return this.selectedAction;
    }
}
