import { ShipData } from 'novadatainterface/ShipData';
import * as PIXI from 'pixi.js';
import { Observable } from 'rxjs';
import { GameData } from '../client/gamedata/GameData';
import { getHangarDiscountHintForShip } from '../nova_plugin/conquest_cargo';
import { isArenaMode } from '../nova_plugin/conquest_config';
import { ControlEvent } from '../nova_plugin/controls_plugin';
import type { PlayerState } from '../nova_plugin/player_state';
import { domModalManager, isTextEntryTarget } from '../ui/dom_modal_manager';
import { BUTTON_UP_SOUND_ID } from './button';
import { ClassicDialog } from './classic_dialog';
import { formatPrice } from './outfitter';
import { SHIP_INFO_LAYOUT } from './ship_info_layout';
import { playSpaceportSound } from './spaceport_sound';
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
    /** Full ordered list of ships at this shipyard for left/right cycling. */
    readonly ships?: readonly ShipData[];
    /** Invoked whenever the pilot cycles to a different ship so the shipyard grid stays synced. */
    readonly onSelectShip?: (ship: ShipData, index: number) => void;
}

// Measured slots inside retail PICT 8507 (614x537), centered at (0, 0):
// Upper black pane: x=-303..+300 (603w), y=-266..+138 (404h)
// Divider strip:    x=-303..+300 (603w), y=+141..+168 (27h)
// Lower pane left:  x=-291..-47  (244w), y=+180..+260 (80h) (clear of metal button deck)
// Lower-right steel button deck: x=-40..+306 (347w), y=+233.5..+267.5 (35h)
const SHIP_PICT_CENTER = { x: 0, y: -116 } as const;
const SHIP_PICT_MAX = { width: 548, height: 244 } as const;
const STAT_BAND_Y = 34;
const STAT_BAND_H = 98;
const DIVIDER_STRIP_Y = 147;

/**
 * Button and counter layout strictly centered inside PICT 8507's lower-right
 * 35px brushed-steel deck (x=-40..+306, y=+233.5..+267.5).
 * Each retail PICT 7500-7508 Button renders 25px tall and (width + 26)px wide.
 */
export const SHIPYARD_INFO_BUTTON_LAYOUT = {
    prev: { x: -24, y: 238, width: 14 }, // spans x=-24..+16, y=238..263
    counter: { x: 46, y: 250.5 }, // centered in x=+16..+76 gap
    next: { x: 76, y: 238, width: 14 }, // spans x=+76..+116, y=238..263
    done: { x: 214, y: 238, width: 54 }, // spans x=+214..+294, y=238..263
} as const;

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
    private ships: readonly ShipData[] = [];
    private currentIndex = 0;
    private renderSeq = 0;
    private contentContainer?: PIXI.Container;
    private readonly counterText: PIXI.Text;
    private navKeyHandler?: (e: KeyboardEvent) => void;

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
                    render: async (container, ship) => {
                        this.contentContainer = container;
                        await this.renderShip(ship);
                    },
                },
            ],
            buttons: [
                {
                    id: 'prev',
                    label: '<',
                    width: SHIPYARD_INFO_BUTTON_LAYOUT.prev.width,
                    position: {
                        x: SHIPYARD_INFO_BUTTON_LAYOUT.prev.x,
                        y: SHIPYARD_INFO_BUTTON_LAYOUT.prev.y,
                    },
                    keepOpen: true,
                    action: () => {
                        this.stepShip(-1);
                    },
                },
                {
                    id: 'next',
                    label: '>',
                    width: SHIPYARD_INFO_BUTTON_LAYOUT.next.width,
                    position: {
                        x: SHIPYARD_INFO_BUTTON_LAYOUT.next.x,
                        y: SHIPYARD_INFO_BUTTON_LAYOUT.next.y,
                    },
                    keepOpen: true,
                    action: () => {
                        this.stepShip(1);
                    },
                },
                {
                    id: 'done',
                    label: 'Done',
                    width: SHIPYARD_INFO_BUTTON_LAYOUT.done.width,
                    position: {
                        x: SHIPYARD_INFO_BUTTON_LAYOUT.done.x,
                        y: SHIPYARD_INFO_BUTTON_LAYOUT.done.y,
                    },
                    isDefault: true,
                    isCancel: true,
                },
            ],
        });

        this.counterText = new PIXI.Text({
            text: '',
            style: {
                fontFamily: 'Geneva, Chicago, Arial, sans-serif',
                fontSize: 11,
                fill: 0xe6e8ec,
                align: 'center',
                dropShadow: {
                    color: 0x000000,
                    alpha: 0.85,
                    distance: 1,
                    angle: Math.PI / 2,
                    blur: 0,
                },
            },
        });
        this.counterText.anchor.set(0.5, 0.5);
        this.counterText.position.set(
            SHIPYARD_INFO_BUTTON_LAYOUT.counter.x,
            SHIPYARD_INFO_BUTTON_LAYOUT.counter.y,
        );
        this.container.addChild(this.counterText);
    }

    getCounterText(): PIXI.Text {
        return this.counterText;
    }

    private syncNavigationChrome(): void {
        if (this.container.destroyed || this.counterText.destroyed) {
            return;
        }
        const total = this.ships.length;
        const canCycle = total > 1;
        const prevBtn = this.getButton('prev');
        const nextBtn = this.getButton('next');
        if (prevBtn) {
            prevBtn.state = canCycle ? 'normal' : 'grey';
        }
        if (nextBtn) {
            nextBtn.state = canCycle ? 'normal' : 'grey';
        }
        if (total > 0) {
            this.counterText.text = `${this.currentIndex + 1} / ${total}`;
            this.counterText.visible = true;
        } else {
            this.counterText.text = '';
            this.counterText.visible = false;
        }
    }

    private preloadAdjacentShipArtwork(): void {
        const total = this.ships.length;
        if (total <= 1) {
            return;
        }
        const currentShip = this.ships[this.currentIndex];
        const currentPictId = currentShip ? shipyardInfoPictId(currentShip) : undefined;
        const prevShip = this.ships[(this.currentIndex - 1 + total) % total];
        const nextShip = this.ships[(this.currentIndex + 1) % total];
        const pictIds = new Set<string>();
        for (const ship of [prevShip, nextShip]) {
            if (!ship) continue;
            const pictId = shipyardInfoPictId(ship);
            if (pictId && pictId !== currentPictId) {
                pictIds.add(pictId);
            }
        }
        for (const pictId of pictIds) {
            void this.gameData.textureFromPictAsync(pictId, 20).catch(() => {});
        }
    }

    private stepShip(delta: -1 | 1): void {
        if (this.container.destroyed || !this.isWaitingForResult) {
            return;
        }
        const total = this.ships.length;
        if (total <= 1) {
            return;
        }
        this.currentIndex = (this.currentIndex + delta + total) % total;
        const nextShip = this.ships[this.currentIndex];
        if (!nextShip) {
            return;
        }
        this.setInput(nextShip);
        this.getTitleText().text = shipyardInfoTitle(nextShip);
        this.syncNavigationChrome();
        this.preloadAdjacentShipArtwork();
        this.context?.onSelectShip?.(nextShip, this.currentIndex);
        void this.renderShip(nextShip);
    }

    private async renderShip(ship: ShipData): Promise<void> {
        const container = this.contentContainer;
        if (!container || container.destroyed) {
            return;
        }
        const seq = ++this.renderSeq;

        // Fetch async artwork & weapon names in parallel before replacing the
        // displayed children so flipping through ships never flashes blank.
        const pictPromise = (async (): Promise<PIXI.Sprite | undefined> => {
            const pictId = shipyardInfoPictId(ship);
            try {
                return await this.gameData.spriteFromPictAsync(pictId);
            } catch (error) {
                console.warn(`Failed to load shipyard info pict ${pictId}`, error);
                if (ship.pict && ship.pict !== pictId) {
                    try {
                        return await this.gameData.spriteFromPictAsync(ship.pict);
                    } catch {
                        return undefined;
                    }
                }
                return undefined;
            }
        })();

        const weaponsPromise = (async (): Promise<string> => {
            try {
                return await shipyardInfoWeaponsColumn(
                    ship,
                    this.gameData.data.Outfit!,
                    this.gameData.data.Weapon!,
                );
            } catch (error) {
                console.warn('Failed to load shipyard weapons info', error);
                return 'Standard Weapons\n\nNone';
            }
        })();

        const [sprite, weaponsText] = await Promise.all([pictPromise, weaponsPromise]);

        // Discard stale async render if the pilot already stepped to another ship or closed.
        if (seq !== this.renderSeq || container.destroyed) {
            if (sprite && !sprite.destroyed) {
                sprite.destroy();
            }
            return;
        }

        for (const child of container.removeChildren()) {
            child.destroy({ children: true });
        }

        // 1) Upper-pane ship artwork centered clearly above the spec columns
        const pictContainer = new PIXI.Container();
        pictContainer.position.set(SHIP_PICT_CENTER.x, SHIP_PICT_CENTER.y);
        if (sprite && !sprite.destroyed) {
            sprite.anchor.set(0.5);
            sprite.scale.set(pictDisplayScale(
                sprite.width,
                sprite.height,
                SHIP_PICT_MAX.width,
                SHIP_PICT_MAX.height,
            ));
            pictContainer.addChild(sprite);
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

        // 4) Lower-left pane (kept clear of the metal button deck on the right)
        const lowerNote = hint
            ? `FABRICATION DISCOUNT\n${hint.symbol} ${hint.roleTag}\nRequires ${hint.requiredTons}t ${hint.material} in this port's Hangar (capped at ${hint.requiredTons}t used; extra tons stay stored).`
            : (ship.desc?.trim() || 'Click Done to return to the Shipyard.');
        addMaskedText(container, -290, 180, 244, 78, lowerNote, {
            fontFamily: 'Geneva',
            fontSize: 9,
            fill: 0xc8ccd2,
            lineHeight: 13.5,
        });
    }

    private detachNavKeyHandler(): void {
        if (this.navKeyHandler && typeof window !== 'undefined') {
            window.removeEventListener('keydown', this.navKeyHandler, true);
            this.navKeyHandler = undefined;
        }
    }

    private resetSessionState(): void {
        this.context = undefined;
        this.ships = [];
        this.currentIndex = 0;
    }

    override async show(input: ShipData, context?: ShipyardInfoContext): Promise<ShipData> {
        this.context = context;
        const providedShips = context?.ships && context.ships.length > 0
            ? context.ships
            : [input];
        const foundIndex = providedShips.findIndex(s => s.id === input.id);
        if (foundIndex >= 0) {
            this.ships = [...providedShips];
            this.currentIndex = foundIndex;
        } else {
            this.ships = [input, ...providedShips];
            this.currentIndex = 0;
        }
        this.syncNavigationChrome();
        this.preloadAdjacentShipArtwork();

        this.detachNavKeyHandler();
        const keyHandler = (e: KeyboardEvent) => {
            if (!this.isActiveDialog) return;
            if (e.altKey || e.ctrlKey || e.metaKey) return;
            if (isTextEntryTarget(e.target)) return;
            if (domModalManager.isBlockingFlightKeys()) return;
            if (e.key === 'ArrowLeft' || e.code === 'ArrowLeft') {
                e.preventDefault();
                e.stopPropagation();
                if (this.ships.length > 1) {
                    playSpaceportSound(this.gameData, BUTTON_UP_SOUND_ID);
                    this.stepShip(-1);
                }
            } else if (e.key === 'ArrowRight' || e.code === 'ArrowRight') {
                e.preventDefault();
                e.stopPropagation();
                if (this.ships.length > 1) {
                    playSpaceportSound(this.gameData, BUTTON_UP_SOUND_ID);
                    this.stepShip(1);
                }
            }
        };
        this.navKeyHandler = keyHandler;
        if (typeof window !== 'undefined') {
            window.addEventListener('keydown', keyHandler, true);
        }

        try {
            return await super.show(input);
        } finally {
            this.renderSeq++;
            this.detachNavKeyHandler();
            this.resetSessionState();
        }
    }

    override destroy(): void {
        this.renderSeq++;
        this.detachNavKeyHandler();
        this.resetSessionState();
        super.destroy();
    }
}
