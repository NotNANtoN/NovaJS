import { ShipData } from 'novadatainterface/ShipData';
import * as PIXI from 'pixi.js';
import { Observable } from 'rxjs';
import { GameData } from '../client/gamedata/GameData';
import { getHangarDiscountHintForShip } from '../nova_plugin/conquest_cargo';
import { isArenaMode } from '../nova_plugin/conquest_config';
import { ControlEvent } from '../nova_plugin/controls_plugin';
import type { PlayerState } from '../nova_plugin/player_state';
import { ClassicDialog } from './classic_dialog';
import { formatPrice } from './outfitter';
import { SHIP_INFO_LAYOUT } from './ship_info_layout';
import {
    pictDisplayScale,
    shipyardInfoLeftColumn,
    shipyardInfoMiddleColumn,
    shipyardInfoPictId,
    shipyardInfoTitle,
    shipyardInfoWeaponsColumn,
} from './shipyard_info_content';

export interface ShipyardInfoContext {
    readonly playerState?: PlayerState;
    readonly planetId?: string;
}

// Measured slots inside retail PICT 8507 (614x537), centered at (0, 0):
// Upper black pane: x=-303..+300 (603w), y=-266..+138 (404h)
// Divider strip:    x=-303..+300 (603w), y=+141..+168 (27h)
// Lower pane left:  x=-291..-47  (244w), y=+180..+260 (80h) (clear of Done button metal block)
const SHIP_PICT_CENTER = { x: 0, y: -116 } as const;
const SHIP_PICT_MAX = { width: 548, height: 244 } as const;
const STAT_BAND_Y = 34;
const STAT_BAND_H = 98;
const DIVIDER_STRIP_Y = 147;
const DONE_BUTTON = SHIP_INFO_LAYOUT.doneButton;

const INFO_COL_STYLE: PIXI.TextStyleOptions = {
    fontFamily: 'Geneva',
    fontSize: 10,
    fill: 0xffffff,
    align: 'left',
    lineHeight: 13.5,
    wordWrap: true,
};

function addMaskedText(
    parent: PIXI.Container,
    x: number,
    y: number,
    width: number,
    height: number,
    text: string,
    style: PIXI.TextStyleOptions = INFO_COL_STYLE,
): PIXI.Text {
    const label = new PIXI.Text({
        text,
        style: {
            ...style,
            wordWrap: true,
            wordWrapWidth: width,
        },
    });
    label.position.set(x, y);
    const mask = new PIXI.Graphics().rect(x, y, width, height).fill(0xffffff);
    label.mask = mask;
    parent.addChild(mask, label);
    return label;
}

export class ShipyardInfoDialog extends ClassicDialog<ShipData> {
    private context?: ShipyardInfoContext;

    constructor(
        gameData: GameData,
        controlEvents: Observable<ControlEvent>,
    ) {
        super(gameData, controlEvents, {
            background: SHIP_INFO_LAYOUT.background,
            title: ship => shipyardInfoTitle(ship),
            titlePosition: { x: 0, y: -254 },
            titleStyle: {
                fontFamily: 'Geneva, Chicago, Arial, sans-serif',
                fontSize: 12,
                fontWeight: 'bold',
                fill: 0xffffff,
                align: 'center',
            },
            sections: [
                {
                    type: 'custom',
                    id: 'shipInfoLayout',
                    render: async (container, ship, gData) => {
                        for (const child of container.removeChildren()) {
                            child.destroy({ children: true });
                        }

                        // 1) Upper-pane ship artwork centered clearly above the spec columns
                        const pictContainer = new PIXI.Container();
                        pictContainer.position.set(SHIP_PICT_CENTER.x, SHIP_PICT_CENTER.y);
                        const pictId = shipyardInfoPictId(ship);
                        try {
                            const sprite = await gData.spriteFromPictAsync(pictId);
                            sprite.anchor.set(0.5);
                            sprite.scale.set(pictDisplayScale(
                                sprite.width,
                                sprite.height,
                                SHIP_PICT_MAX.width,
                                SHIP_PICT_MAX.height,
                            ));
                            pictContainer.addChild(sprite);
                        } catch (error) {
                            console.warn(`Failed to load shipyard info pict ${pictId}`, error);
                            if (ship.pict && ship.pict !== pictId) {
                                try {
                                    const fallback = await gData.spriteFromPictAsync(ship.pict);
                                    fallback.anchor.set(0.5);
                                    fallback.scale.set(pictDisplayScale(
                                        fallback.width,
                                        fallback.height,
                                        SHIP_PICT_MAX.width,
                                        SHIP_PICT_MAX.height,
                                    ));
                                    pictContainer.addChild(fallback);
                                } catch {
                                    // Ignore missing fallback
                                }
                            }
                        }
                        container.addChild(pictContainer);

                        // Subtle separator line between artwork and the 3 spec columns
                        const dividerLine = new PIXI.Graphics()
                            .moveTo(-290, STAT_BAND_Y - 8)
                            .lineTo(290, STAT_BAND_Y - 8)
                            .stroke({ color: 0x444850, width: 1, alpha: 0.75 });
                        container.addChild(dividerLine);

                        // 2) Three aligned, masked stat columns strictly inside PICT 8507's upper black pane
                        addMaskedText(container, -288, STAT_BAND_Y, 180, STAT_BAND_H, shipyardInfoLeftColumn(ship));
                        addMaskedText(container, -96, STAT_BAND_Y, 180, STAT_BAND_H, shipyardInfoMiddleColumn(ship));

                        let weaponsText = 'Standard Weapons\n\nNone';
                        try {
                            weaponsText = await shipyardInfoWeaponsColumn(
                                ship,
                                gData.data.Outfit!,
                                gData.data.Weapon!,
                            );
                        } catch (error) {
                            console.warn('Failed to load shipyard weapons info', error);
                        }
                        addMaskedText(container, 96, STAT_BAND_Y, 192, STAT_BAND_H, weaponsText);

                        // 3) Divider strip: Price + optional/active Hangar discount role
                        const ctx = this.context;
                        const hint = isArenaMode(ctx?.playerState)
                            ? getHangarDiscountHintForShip(ship, ctx?.playerState?.planetHangar, ctx?.planetId)
                            : undefined;
                        const basePrice = Math.max(0, Math.floor(ship.cost));
                        const stripText = hint
                            ? (hint.active
                                ? `Cost: ${formatPrice(basePrice - hint.savedCredits)}  (${hint.symbol} -${hint.discountPercent}% Hangar active — saves ${formatPrice(hint.savedCredits)})`
                                : `Cost: ${formatPrice(basePrice)}  •  ${hint.symbol} ${hint.requiredTons}t ${hint.material} here → -${hint.discountPercent}%`)
                            : `Cost: ${formatPrice(basePrice)}`;
                        addMaskedText(container, -290, DIVIDER_STRIP_Y, 580, 18, stripText, {
                            fontFamily: 'Geneva',
                            fontSize: 10,
                            fill: hint?.active ? 0xe8df7a : 0xb8b8b8,
                            align: 'center',
                        });

                        // 4) Lower-left pane (kept clear of the Done button metal block on the right)
                        const lowerNote = hint
                            ? `FABRICATION DISCOUNT\n${hint.symbol} ${hint.roleTag}\nRequires ${hint.requiredTons}t ${hint.material} in this port's Hangar (capped at ${hint.requiredTons}t used; extra tons stay stored).`
                            : (ship.desc?.trim() || 'Click Done to return to the Shipyard.');
                        addMaskedText(container, -290, 180, 244, 78, lowerNote, {
                            fontFamily: 'Geneva',
                            fontSize: 9,
                            fill: 0xc8ccd2,
                            lineHeight: 13.5,
                        });
                    },
                },
            ],
            buttons: [
                {
                    id: 'done',
                    label: 'Done',
                    width: 50,
                    position: DONE_BUTTON,
                    isDefault: true,
                    isCancel: true,
                },
            ],
        });
    }

    override async show(input: ShipData, context?: ShipyardInfoContext): Promise<ShipData> {
        this.context = context;
        return super.show(input);
    }
}
