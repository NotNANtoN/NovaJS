import { Observable } from 'rxjs';
import { MissionData } from 'novadatainterface/MissionData';
import { GameData } from '../client/gamedata/GameData';
import { ControlEvent } from '../nova_plugin/controls_plugin';
import { ClassicDialog, CLASSIC_MAC_FONT, CLASSIC_MAC_TITLE_FONT } from './classic_dialog';
import * as PIXI from 'pixi.js';

// Retail PICT 8521 (upper, 441x9), 8522 (middle, 441x365), 8523 (lower, 441x40)
// "Mission offer" 3-piece dialog frame (total 441x414, centered x in [-220.5, +220.5])
export const MISSION_OFFER_FRAME = {
    width: 441,
    height: 414,
    topHeight: 9,
    middleHeight: 365,
    bottomHeight: 40,
} as const;

/**
 * Non-overlapping retail Button layout inside PICT 8523's lower footer strip.
 * Each Button adds 26px of left+right caps around `width`:
 *   refuse: [20, 110]  (90px physical)
 *   accept: [120, 210] (90px physical, +10px gap, <= +220.5 right edge)
 */
export const MISSION_OFFER_BUTTON_LAYOUT = {
    refuse: { x: 20, y: 174, width: 64 },
    accept: { x: 120, y: 174, width: 64 },
} as const;

export interface MissionOfferPrompt {
    mission: MissionData;
    title: string;
    text: string;
    payText?: string;
    cargoText?: string;
    acceptLabel?: string;
    refuseLabel?: string;
    canRefuse?: boolean;
    accepted?: boolean;
}

export class MissionOfferDialog extends ClassicDialog<MissionOfferPrompt> {
    constructor(
        gameData: GameData,
        controlEvents: Observable<ControlEvent>,
    ) {
        super(gameData, controlEvents, {
            background: 'nova:8522',
            title: prompt => prompt.title,
            titlePosition: { x: 0, y: -188 },
            titleStyle: {
                ...CLASSIC_MAC_TITLE_FONT,
                fontSize: 13,
                fill: 0xffd588,
            },
            sections: [
                {
                    type: 'custom',
                    id: 'briefContent',
                    render: async (container, prompt, gData) => {
                        container.removeAllListeners('wheel');

                        const hasGraphic = Boolean(prompt.mission.briefGraphic && prompt.mission.briefGraphic > 0);
                        if (hasGraphic) {
                            try {
                                const texture = await gData.textureFromPictAsync(`nova:${prompt.mission.briefGraphic}`);
                                if (texture && texture !== PIXI.Texture.EMPTY) {
                                    const sprite = new PIXI.Sprite(texture);
                                    sprite.anchor.set(0.5, 0);
                                    const maxWidth = 115;
                                    const maxHeight = 90;
                                    const scale = Math.min(
                                        maxWidth / texture.width,
                                        maxHeight / texture.height,
                                        1,
                                    );
                                    sprite.scale.set(scale);
                                    sprite.position.set(135, -155);
                                    container.addChild(sprite);
                                }
                            } catch {
                                // Fallback if graphic missing
                            }
                        }

                        const wrapWidth = hasGraphic ? 275 : 400;
                        const viewHeight = 318;
                        const viewX = -200;
                        const viewY = -162;

                        // Scrollable text container
                        const scrollContainer = new PIXI.Container();
                        scrollContainer.position.set(viewX, viewY);

                        const textSprite = new PIXI.Text({
                            text: prompt.text,
                            style: {
                                ...CLASSIC_MAC_FONT,
                                fontSize: 11,
                                wordWrap: true,
                                wordWrapWidth: wrapWidth,
                                fill: 0xffffff,
                                lineHeight: 16,
                            },
                        });
                        scrollContainer.addChild(textSprite);

                        // Mask to keep text cleanly framed inside the inner area
                        const mask = new PIXI.Graphics()
                            .rect(viewX, viewY, wrapWidth + 10, viewHeight)
                            .fill(0xffffff);
                        container.addChild(mask);
                        scrollContainer.mask = mask;
                        container.addChild(scrollContainer);

                        // Mouse wheel & keyboard scroll handling
                        const textHeight = typeof document !== 'undefined' ? textSprite.height : 0;
                        const maxScroll = Math.max(0, textHeight - viewHeight + 10);
                        let scrollOffset = 0;
                        const applyScroll = (delta: number) => {
                            if (maxScroll <= 0 || scrollContainer.destroyed) return;
                            scrollOffset = Math.max(0, Math.min(maxScroll, scrollOffset + delta));
                            scrollContainer.position.y = viewY - scrollOffset;
                        };

                        container.eventMode = 'static';
                        container.hitArea = new PIXI.Rectangle(viewX, viewY, 410, viewHeight);
                        container.on('wheel', (event: PIXI.FederatedWheelEvent) => {
                            applyScroll(event.deltaY > 0 ? 25 : -25);
                        });
                    },
                },
                {
                    type: 'text',
                    id: 'statusText',
                    position: { x: -200, y: 178 },
                    width: 212,
                    content: prompt => {
                        const parts: string[] = [];
                        if (prompt.payText) parts.push(`Payment: ${prompt.payText}`);
                        if (prompt.cargoText) parts.push(`Cargo: ${prompt.cargoText}`);
                        return parts.join('   ');
                    },
                    style: {
                        ...CLASSIC_MAC_FONT,
                        fontSize: 11,
                        fill: 0xffd588,
                    },
                },
            ],
            buttons: [
                {
                    id: 'refuse',
                    label: 'Refuse',
                    width: MISSION_OFFER_BUTTON_LAYOUT.refuse.width,
                    position: {
                        x: MISSION_OFFER_BUTTON_LAYOUT.refuse.x,
                        y: MISSION_OFFER_BUTTON_LAYOUT.refuse.y,
                    },
                    isCancel: true,
                    action: (_dialog, prompt) => {
                        prompt.accepted = false;
                        return prompt;
                    },
                },
                {
                    id: 'accept',
                    label: 'Accept',
                    width: MISSION_OFFER_BUTTON_LAYOUT.accept.width,
                    position: {
                        x: MISSION_OFFER_BUTTON_LAYOUT.accept.x,
                        y: MISSION_OFFER_BUTTON_LAYOUT.accept.y,
                    },
                    isDefault: true,
                    action: (_dialog, prompt) => {
                        prompt.accepted = true;
                        return prompt;
                    },
                },
            ],
            onShow: (dialog, prompt) => {
                const canRefuse = prompt.canRefuse !== false && Boolean(prompt.refuseLabel);
                const refuseBtn = dialog.getButton('refuse');
                const acceptBtn = dialog.getButton('accept');
                if (refuseBtn) {
                    refuseBtn.container.visible = canRefuse;
                    if (canRefuse) {
                        refuseBtn.setText(prompt.refuseLabel || 'Refuse');
                    }
                }
                if (acceptBtn) {
                    acceptBtn.setText(prompt.acceptLabel || (canRefuse ? 'Accept' : 'OK'));
                }
            },
        });

        // Assemble the authentic retail 3-part mission offer frame:
        // 8521 (upper, 441x9) + 8522 (middle, 441x365) + 8523 (lower, 441x40)
        const bgContainer = new PIXI.Container();
        const topCap = gameData.spriteFromPict('nova:8521');
        topCap.anchor.set(0.5, 0);
        topCap.position.set(0, -207);

        const middle = gameData.spriteFromPict('nova:8522');
        middle.anchor.set(0.5, 0);
        middle.position.set(0, -198);

        const bottomCap = gameData.spriteFromPict('nova:8523');
        bottomCap.anchor.set(0.5, 0);
        bottomCap.position.set(0, 167);

        bgContainer.addChild(topCap, middle, bottomCap);
        bgContainer.eventMode = 'static';

        if (this.container.children.length > 0) {
            this.container.removeChildAt(0);
        }
        this.container.addChildAt(bgContainer, 0);
    }
}
