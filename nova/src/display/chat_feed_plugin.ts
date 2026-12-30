import { Plugin } from 'nova_ecs/plugin';
import { Resource } from 'nova_ecs/resource';
import { System } from 'nova_ecs/system';
import { TimeResource } from 'nova_ecs/plugins/time_plugin';
import { SingletonComponent } from 'nova_ecs/world';
import { Optional } from 'nova_ecs/optional';
import {
    ChatMessageEntry,
    ChatMessageEvent,
    Comms,
} from 'nova_ecs/plugins/multiplayer_plugin';
import * as PIXI from 'pixi.js';
import {
    CommStatusBarResource,
    CommStatusBarState,
} from './comm_status_bar_plugin';
import { ScreenSize } from './screen_size_plugin';
import { STAGE_Z } from './stage_layers';
import { Stage } from './stage_resource';
import { StatusBarResource } from './status_bar_resource';

export {
    COMM_COLOR_BROADCAST,
    COMM_COLOR_HARVEST,
    COMM_COLOR_HAZARD,
    COMM_COLOR_NOTICE,
    COMM_COLOR_WARNING,
    CommStatusBarResource,
    CommStatusBarState,
    resolvePrimaryCommLine,
} from './comm_status_bar_plugin';

export const ChatHistoryResource =
    new Resource<Map<string, ChatMessageEntry[]>>('ChatHistoryResource');

export const SeenChatIdsResource =
    new Resource<Set<string>>('SeenChatIdsResource');

interface ActiveHudMessage {
    entry: ChatMessageEntry;
    textSprite: PIXI.Text;
    receivedAt: number;
}

const ChatHudMessagesResource =
    new Resource<ActiveHudMessage[]>('ChatHudMessagesResource');

interface CommLineRenderCache {
    container?: PIXI.Container;
    primaryText?: PIXI.Text;
    harvestBar?: PIXI.Graphics;
    clipMask?: PIXI.Graphics;
    lastMaskW: number;
    lastMaskH: number;
    lastKey: string;
}

const CommLineRenderResource =
    new Resource<CommLineRenderCache>('CommLineRenderResource');

export const CHAT_DISPLAY_DURATION_MS = 7_000;
const CHAT_FADE_DURATION_MS = 1_200;
export const MAX_HUD_MESSAGES = 3;
const MIN_HUD_TOP_Y = 20;

const HARVEST_BAR_SEGMENTS = 10;
const HARVEST_BAR_SEG_W = 5;
const HARVEST_BAR_SEG_H = 8;
const HARVEST_BAR_GAP = 2;
const HARVEST_BAR_TOTAL_W =
    HARVEST_BAR_SEGMENTS * HARVEST_BAR_SEG_W + (HARVEST_BAR_SEGMENTS - 1) * HARVEST_BAR_GAP;

const APPROX_CHAR_WIDTH_PX = 6.2;

const EVN_DROP_SHADOW = {
    alpha: 0.92,
    angle: Math.PI / 4,
    blur: 0,
    color: 0x000000,
    distance: 1,
} as const;

const CHAT_BASE_STYLE: PIXI.TextStyleOptions = {
    fontFamily: 'Geneva, Arial, sans-serif',
    fontSize: 11,
    fill: 0xe8e8e8,
    dropShadow: EVN_DROP_SHADOW,
    wordWrap: true,
    wordWrapWidth: 520,
};

/**
 * Truncates a single-line bottom comm status string with an ellipsis so long
 * harvest or alert messages never extend into the right-hand StatusBar.
 */
export function fitCommLineToWidth(
    text: string,
    maxWidthPx: number,
    measureWidth?: (candidate: string) => number,
): string {
    const clean = text.trim();
    if (!clean || maxWidthPx <= 0) {
        return '';
    }
    const widthOf = measureWidth ?? ((s: string) => s.length * APPROX_CHAR_WIDTH_PX);
    if (widthOf(clean) <= maxWidthPx) {
        return clean;
    }
    let lo = 1;
    let hi = clean.length;
    let best = '…';
    while (lo <= hi) {
        const mid = Math.floor((lo + hi) / 2);
        const candidate = `${clean.slice(0, mid).trimEnd()}…`;
        if (widthOf(candidate) <= maxWidthPx) {
            best = candidate;
            lo = mid + 1;
        } else {
            hi = mid - 1;
        }
    }
    return best;
}

export function resolveChatMessageAppearance(entry: ChatMessageEntry): {
    text: string;
    fill: number;
} {
    const sender = entry.fromName?.trim() || 'Captain';
    if (entry.kind === 'sos') {
        return { text: `[SOS] ${sender}: ${entry.text}`, fill: 0xe05858 };
    }
    if (entry.kind === 'coords') {
        return { text: `[NAV] ${sender}: ${entry.text}`, fill: 0xd4d4d8 };
    }
    if (entry.kind === 'security') {
        return { text: `[SEC] ${sender}: ${entry.text}`, fill: 0xe8df7a };
    }
    if (entry.kind === 'chatter') {
        const isDistress = /mayday|shields down|under direct attack|hostile engagement/i.test(entry.text);
        return isDistress
            ? { text: `[DISTRESS] ${sender}: ${entry.text}`, fill: 0xe8b060 }
            : { text: `[COMMS] ${sender}: "${entry.text}"`, fill: 0x90d8a8 };
    }
    return { text: `[${sender}]: ${entry.text}`, fill: 0xe8e8e8 };
}

function getOrCreateChatHudContainer(stage: PIXI.Container): PIXI.Container {
    let container = stage.getChildByLabel('ChatHudContainer') as PIXI.Container | null;
    if (!container) {
        container = new PIXI.Container();
        container.label = 'ChatHudContainer';
        container.zIndex = STAGE_Z.HUD;
        stage.addChild(container);
    }
    return container;
}

export const ChatReceiveSystem = new System({
    name: 'ChatReceiveSystem',
    events: [ChatMessageEvent],
    args: [
        ChatMessageEvent,
        ChatHistoryResource,
        ChatHudMessagesResource,
        SeenChatIdsResource,
        Stage,
        TimeResource,
        SingletonComponent,
        Optional(Comms),
    ] as const,
    step(entry, historyMap, hudMessages, seenIds, stage, time, _singleton, comms) {
        if (entry.id && seenIds.has(entry.id)) {
            return;
        }
        if (entry.id) {
            seenIds.add(entry.id);
        }

        const myUuid = comms?.uuid;
        const key = (myUuid && entry.from === myUuid) ? entry.to : entry.from;
        let history = historyMap.get(key);
        if (!history) {
            history = [];
            historyMap.set(key, history);
        }
        history.push(entry);

        const container = getOrCreateChatHudContainer(stage);
        if (typeof document !== 'undefined') {
            const { text, fill } = resolveChatMessageAppearance(entry);
            const textSprite = new PIXI.Text({
                text,
                style: {
                    ...CHAT_BASE_STYLE,
                    fill,
                },
            });
            container.addChild(textSprite);

            while (hudMessages.length >= MAX_HUD_MESSAGES) {
                const oldest = hudMessages.shift();
                if (oldest) {
                    container.removeChild(oldest.textSprite);
                    oldest.textSprite.destroy();
                }
            }

            hudMessages.push({
                entry,
                textSprite,
                receivedAt: time.time,
            });
        }
    },
});

export const ChatHudUpdateSystem = new System({
    name: 'ChatHudUpdateSystem',
    args: [
        ChatHudMessagesResource,
        CommStatusBarResource,
        CommLineRenderResource,
        Stage,
        TimeResource,
        ScreenSize,
        SingletonComponent,
        Optional(StatusBarResource),
    ] as const,
    step(hudMessages, commState, renderCache, stage, time, screenSize, _singleton, statusBar) {
        const now = time.time;
        const playableWidth = Math.max(120, screenSize.x - (statusBar?.width ?? 0));
        const startX = 16;
        const clipWidth = Math.max(80, playableWidth - 12);
        const maxWrapWidth = Math.max(80, clipWidth - startX);

        const resolved = commState.resolve(now);
        const primaryY = Math.max(MIN_HUD_TOP_Y, screenSize.y - 22);

        const existingContainer = stage.getChildByLabel('ChatHudContainer') as PIXI.Container | null;
        const container = resolved || existingContainer
            ? getOrCreateChatHudContainer(stage)
            : null;

        // Hard clip mask guarantees neither primary comm line nor chat feed ever paints over StatusBar
        if (container) {
            if (!renderCache.clipMask || renderCache.clipMask.destroyed) {
                const mask = new PIXI.Graphics();
                mask.label = 'ChatHudClipMask';
                container.addChild(mask);
                container.mask = mask;
                renderCache.clipMask = mask;
                renderCache.lastMaskW = 0;
                renderCache.lastMaskH = 0;
            }
            if (renderCache.lastMaskW !== clipWidth || renderCache.lastMaskH !== screenSize.y) {
                renderCache.lastMaskW = clipWidth;
                renderCache.lastMaskH = screenSize.y;
                renderCache.clipMask.clear();
                renderCache.clipMask.rect(0, 0, clipWidth, Math.max(1, screenSize.y)).fill(0xffffff);
            }
        }

        // 1. Unified EV Nova bottom phosphor status line (pure crisp Geneva 11px, zero boxes/cards)
        if (resolved && container) {
            if (!renderCache.primaryText || renderCache.primaryText.destroyed) {
                const primaryContainer = new PIXI.Container();
                primaryContainer.label = 'CommStatusPrimaryLine';
                const bar = new PIXI.Graphics();
                bar.label = 'CommStatusHarvestBar';
                const primaryText = new PIXI.Text({
                    text: '',
                    style: {
                        fontFamily: 'Geneva, Arial, sans-serif',
                        fontSize: 11,
                        fill: 0xffffff,
                        dropShadow: EVN_DROP_SHADOW,
                        wordWrap: false,
                    },
                });
                primaryContainer.addChild(bar, primaryText);
                container.addChild(primaryContainer);
                renderCache.container = primaryContainer;
                renderCache.primaryText = primaryText;
                renderCache.harvestBar = bar;
                renderCache.lastKey = '';
            }
            const primaryContainer = renderCache.container!;
            const primaryText = renderCache.primaryText!;
            const bar = renderCache.harvestBar!;
            primaryContainer.visible = true;
            primaryContainer.position.set(startX, primaryY);

            const segFilled = resolved.progress !== undefined
                ? Math.round(resolved.progress * HARVEST_BAR_SEGMENTS)
                : -1;
            const availablePrimaryW = Math.max(
                60,
                maxWrapWidth - (segFilled >= 0 ? HARVEST_BAR_TOTAL_W + 8 : 0),
            );
            const renderKey = `${resolved.priority}:${resolved.color}:${segFilled}:${Math.round(availablePrimaryW)}:${resolved.text}`;
            if (renderKey !== renderCache.lastKey) {
                renderCache.lastKey = renderKey;
                const measure = typeof document !== 'undefined'
                    ? (candidate: string) =>
                        PIXI.CanvasTextMetrics.measureText(
                            candidate,
                            primaryText.style as PIXI.TextStyle,
                        ).width
                    : undefined;
                primaryText.text = fitCommLineToWidth(resolved.text, availablePrimaryW, measure);
                primaryText.style.fill = resolved.color;
                bar.clear();
                if (segFilled >= 0) {
                    for (let s = 0; s < HARVEST_BAR_SEGMENTS; s++) {
                        const sx = s * (HARVEST_BAR_SEG_W + HARVEST_BAR_GAP);
                        bar.rect(sx, 3, HARVEST_BAR_SEG_W, HARVEST_BAR_SEG_H)
                            .fill({
                                color: s < segFilled ? resolved.color : 0x2a2d34,
                                alpha: s < segFilled ? 0.96 : 0.72,
                            });
                    }
                    bar.visible = true;
                    primaryText.position.set(HARVEST_BAR_TOTAL_W + 8, 0);
                } else {
                    bar.visible = false;
                    primaryText.position.set(0, 0);
                }
            }
        } else if (renderCache.container && !renderCache.container.destroyed) {
            renderCache.container.visible = false;
            renderCache.lastKey = '';
        }

        // 2. Clean 3-line comms/chat feed immediately above the primary line (7s auto-fade)
        if (!container) {
            return;
        }

        for (let i = hudMessages.length - 1; i >= 0; i--) {
            const item = hudMessages[i]!;
            const age = now - item.receivedAt;
            if (age >= CHAT_DISPLAY_DURATION_MS) {
                container.removeChild(item.textSprite);
                item.textSprite.destroy();
                hudMessages.splice(i, 1);
            } else if (age >= CHAT_DISPLAY_DURATION_MS - CHAT_FADE_DURATION_MS) {
                const remaining = CHAT_DISPLAY_DURATION_MS - age;
                item.textSprite.alpha = Math.max(0, remaining / CHAT_FADE_DURATION_MS);
            } else {
                item.textSprite.alpha = 1;
            }
        }

        let currentY = Math.max(MIN_HUD_TOP_Y, primaryY - 6);
        for (let i = hudMessages.length - 1; i >= 0; i--) {
            const item = hudMessages[i]!;
            // Unconditionally sync wordWrapWidth on every active sprite so newly arrived messages wrap cleanly
            if (item.textSprite.style.wordWrapWidth !== maxWrapWidth) {
                item.textSprite.style.wordWrapWidth = maxWrapWidth;
            }
            const h = typeof document !== 'undefined' ? item.textSprite.height : 14;
            const targetY = currentY - h;
            if (targetY < MIN_HUD_TOP_Y) {
                item.textSprite.visible = false;
                continue;
            }
            item.textSprite.visible = true;
            item.textSprite.position.set(startX, targetY);
            currentY = targetY - 3;
        }
    },
});

export const ChatFeedPlugin: Plugin = {
    name: 'ChatFeedPlugin',
    build(world) {
        if (!world.resources.has(ChatHistoryResource)) {
            world.resources.set(ChatHistoryResource, new Map());
        }
        if (!world.resources.has(ChatHudMessagesResource)) {
            world.resources.set(ChatHudMessagesResource, []);
        }
        if (!world.resources.has(SeenChatIdsResource)) {
            world.resources.set(SeenChatIdsResource, new Set());
        }
        if (!world.resources.has(CommStatusBarResource)) {
            world.resources.set(CommStatusBarResource, new CommStatusBarState());
        }
        world.resources.set(CommLineRenderResource, {
            lastMaskW: 0,
            lastMaskH: 0,
            lastKey: '',
        });
        world.addSystem(ChatReceiveSystem);
        world.addSystem(ChatHudUpdateSystem);
    },
    remove(world) {
        world.removeSystem(ChatReceiveSystem);
        world.removeSystem(ChatHudUpdateSystem);
        const stage = world.resources.get(Stage);
        const container = stage?.getChildByLabel('ChatHudContainer');
        if (container) {
            container.destroy({ children: true });
        }
        world.resources.get(CommStatusBarResource)?.clearAll();
        world.resources.delete(CommStatusBarResource);
        world.resources.delete(CommLineRenderResource);
        world.resources.delete(ChatHudMessagesResource);
    },
};
