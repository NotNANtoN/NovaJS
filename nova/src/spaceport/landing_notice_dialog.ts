import * as PIXI from 'pixi.js';
import { Observable } from 'rxjs';
import { GameData } from '../client/gamedata/GameData';
import { ControlEvent } from '../nova_plugin/controls_plugin';
import { MissionNotice } from '../nova_plugin/mission_plugin';
import { ClassicDialog, CLASSIC_MAC_FONT, CLASSIC_MAC_TITLE_FONT } from './classic_dialog';

export interface LandingNoticeCollectibleIcon {
    readonly commodity: string;
    readonly iconId: string;
    readonly tons: number;
}

export interface LandingNoticeSecondaryAction {
    readonly label: string;
    readonly onAction: () => Promise<void> | void;
}

export interface LandingNoticeInput extends MissionNotice {
    readonly collectibleIcons?: readonly LandingNoticeCollectibleIcon[];
    readonly secondaryAction?: LandingNoticeSecondaryAction;
}

export class LandingNoticeDialog extends ClassicDialog<LandingNoticeInput> {
    constructor(
        gameData: GameData,
        controlEvents: Observable<ControlEvent>,
    ) {
        super(gameData, controlEvents, {
            background: 'nova:8525',
            title: notice => notice.title
                ?? (notice.kind === 'success'
                    ? 'Mission Complete'
                    : (notice.kind === 'failure' ? 'Mission Failed' : 'Mission Notice')),
            titlePosition: { x: 0, y: -188 },
            titleStyle: (notice: LandingNoticeInput) => ({
                ...CLASSIC_MAC_TITLE_FONT,
                fontSize: 13,
                fontWeight: 'bold',
                fill: notice.kind === 'failure' ? 0xd96b6b : 0xe8df7a,
                align: 'center',
            }),
            onShow: (dialog, notice) => {
                const secondaryBtn = dialog.getButton('secondary');
                if (secondaryBtn) {
                    const hasSecondary = Boolean(notice.secondaryAction);
                    secondaryBtn.container.visible = hasSecondary;
                    secondaryBtn.container.eventMode = hasSecondary ? 'static' : 'none';
                    secondaryBtn.state = hasSecondary ? 'normal' : 'grey';
                    if (notice.secondaryAction) {
                        secondaryBtn.setText(notice.secondaryAction.label);
                    }
                }
                const okBtn = dialog.getButton('ok');
                if (okBtn) {
                    okBtn.state = 'normal';
                    okBtn.container.eventMode = 'static';
                }
            },
            sections: [
                {
                    type: 'custom',
                    id: 'noticeContent',
                    render: async (container, notice, gData) => {
                        container.removeAllListeners('wheel');
                        const hasGraphic = Boolean(notice.graphic && notice.graphic > 0);
                        if (hasGraphic) {
                            try {
                                const texture = await gData.textureFromPictAsync(`nova:${notice.graphic}`);
                                if (texture && texture !== PIXI.Texture.EMPTY && !container.destroyed) {
                                    const sprite = new PIXI.Sprite(texture);
                                    sprite.anchor.set(0.5, 0);
                                    const maxWidth = 115;
                                    const maxHeight = 90;
                                    const scale = Math.min(
                                        maxWidth / (texture.width || maxWidth),
                                        maxHeight / (texture.height || maxHeight),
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

                        const icons = notice.collectibleIcons ?? [];
                        const hasCollectibleStrip = !hasGraphic && icons.length > 0;
                        let topOffset = 0;
                        if (hasCollectibleStrip) {
                            topOffset = 58;
                            const stripBg = new PIXI.Graphics()
                                .rect(-200, -160, 400, 50)
                                .fill({ color: 0x0a0b0e, alpha: 0.92 })
                                .stroke({ color: 0x454b54, width: 1, alpha: 0.9 });
                            container.addChild(stripBg);

                            const visibleIcons = icons.slice(0, 6);
                            const slotW = Math.min(64, Math.floor(388 / Math.max(1, visibleIcons.length)));
                            const startX = -((visibleIcons.length - 1) * slotW) / 2;
                            await Promise.all(visibleIcons.map(async (item, idx) => {
                                const cx = startX + idx * slotW;
                                try {
                                    const tex = await gData.textureFromPictAsync(item.iconId, 20);
                                    if (tex && tex !== PIXI.Texture.EMPTY && !container.destroyed) {
                                        const sp = new PIXI.Sprite(tex);
                                        sp.anchor.set(0.5);
                                        const fit = Math.min(
                                            30 / Math.max(1, tex.width),
                                            30 / Math.max(1, tex.height),
                                        );
                                        sp.scale.set(fit);
                                        sp.position.set(cx, -141);
                                        container.addChild(sp);
                                    }
                                } catch {
                                    // Skip missing icon cleanly
                                }
                                if (!container.destroyed) {
                                    const badge = new PIXI.Text({
                                        text: `${item.tons}t`,
                                        style: {
                                            ...CLASSIC_MAC_FONT,
                                            fontSize: 9,
                                            fill: 0xd4d4d8,
                                            align: 'center',
                                        },
                                    });
                                    badge.anchor.set(0.5, 0);
                                    badge.position.set(cx, -124);
                                    container.addChild(badge);
                                }
                            }));
                        }

                        if (container.destroyed) return;

                        const wrapWidth = hasGraphic ? 275 : 400;
                        const viewHeight = 318 - topOffset;
                        const viewX = -200;
                        const viewY = -160 + topOffset;

                        // Scrollable text container
                        const scrollContainer = new PIXI.Container();
                        scrollContainer.position.set(viewX, viewY);

                        const textSprite = new PIXI.Text({
                            text: notice.text,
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

                        // Mouse wheel scroll handling (guard text measurement in headless test environments)
                        const measuredHeight = typeof document !== 'undefined' ? textSprite.height : 0;
                        const maxScroll = Math.max(0, measuredHeight - viewHeight + 10);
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
            ],
            buttons: [
                {
                    id: 'secondary',
                    label: 'Sell All Collected',
                    width: 144,
                    position: { x: -72, y: 174 },
                    action: async (dialog, notice) => {
                        if (!notice.secondaryAction) {
                            return;
                        }
                        const secondaryBtn = dialog.getButton('secondary');
                        const okBtn = dialog.getButton('ok');
                        if (secondaryBtn) {
                            secondaryBtn.state = 'grey';
                            secondaryBtn.container.eventMode = 'none';
                        }
                        if (okBtn) {
                            okBtn.state = 'grey';
                            okBtn.container.eventMode = 'none';
                        }
                        await notice.secondaryAction.onAction();
                    },
                },
                {
                    id: 'ok',
                    label: 'OK',
                    width: 70,
                    position: { x: 112, y: 174 },
                    isDefault: true,
                    isCancel: true,
                },
            ],
        });

        // Assemble the authentic retail 3-part generic text/briefing frame:
        // 8524 (upper, 441x9) + 8525 (middle, 441x365) + 8526 (lower, 441x40)
        const bgContainer = new PIXI.Container();
        const topCap = gameData.spriteFromPict('nova:8524');
        topCap.anchor.set(0.5, 0);
        topCap.position.set(0, -207);

        const middle = gameData.spriteFromPict('nova:8525');
        middle.anchor.set(0.5, 0);
        middle.position.set(0, -198);

        const bottomCap = gameData.spriteFromPict('nova:8526');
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
