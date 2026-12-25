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
import { Stage } from './stage_resource';
import { STAGE_Z } from './stage_layers';
import { ScreenSize } from './screen_size_plugin';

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

const CHAT_DISPLAY_DURATION_MS = 8_000;
const CHAT_FADE_DURATION_MS = 1_500;

const CHAT_FONT: PIXI.TextStyleOptions = {
    fontFamily: "Geneva, Arial, sans-serif",
    fontSize: 12,
    fill: 0xffffff,
    stroke: {
        color: 0x000000,
        width: 3,
        join: "round",
    },
    wordWrap: true,
    wordWrapWidth: 380,
};

const MAX_HUD_MESSAGES = 6;
const MIN_HUD_TOP_Y = 20;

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

        // Record in history under the conversation partner
        const myUuid = comms?.uuid;
        const key = (myUuid && entry.from === myUuid) ? entry.to : entry.from;
        let history = historyMap.get(key);
        if (!history) {
            history = [];
            historyMap.set(key, history);
        }
        history.push(entry);

        // Add to HUD feed
        let container = stage.getChildByLabel('ChatHudContainer') as PIXI.Container | null;
        if (!container) {
            container = new PIXI.Container();
            container.label = 'ChatHudContainer';
            container.zIndex = STAGE_Z.HUD;
            stage.addChild(container);
        }

        if (typeof document !== 'undefined') {
            const sender = entry.fromName?.trim() || 'Captain';
            let formatted = `[${sender}]: ${entry.text}`;
            let font = CHAT_FONT;
            if (entry.kind === 'sos') {
                formatted = `[SOS] ${sender}: ${entry.text}`;
                font = {
                    ...CHAT_FONT,
                    fill: 0xff6633,
                    stroke: { color: 0x220000, width: 4, join: 'round' },
                };
            } else if (entry.kind === 'coords') {
                formatted = `[NAV] ${sender}: ${entry.text}`;
                font = {
                    ...CHAT_FONT,
                    fill: 0x44ddff,
                    stroke: { color: 0x001122, width: 3, join: 'round' },
                };
            } else if (entry.kind === 'security') {
                formatted = `[SEC] ${sender}: ${entry.text}`;
                font = {
                    ...CHAT_FONT,
                    fill: 0xffdd44,
                    stroke: { color: 0x221100, width: 3, join: 'round' },
                };
            } else if (entry.kind === 'chatter') {
                const isDistress = /mayday|shields down|under direct attack|hostile engagement/i.test(entry.text);
                formatted = isDistress
                    ? `[DISTRESS] ${sender}: ${entry.text}`
                    : `[COMMS] ${sender}: "${entry.text}"`;
                font = isDistress ? {
                    ...CHAT_FONT,
                    fill: 0xffaa44,
                    stroke: { color: 0x331100, width: 3, join: 'round' },
                } : {
                    ...CHAT_FONT,
                    fill: 0x88eebb,
                    stroke: { color: 0x002211, width: 3, join: 'round' },
                };
            }
            const textSprite = new PIXI.Text({ text: formatted, style: font });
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
        Stage,
        TimeResource,
        ScreenSize,
        SingletonComponent,
    ] as const,
    step(hudMessages, stage, time, screenSize) {
        const container = stage.getChildByLabel('ChatHudContainer') as PIXI.Container | null;
        if (!container) {
            return;
        }

        const now = time.time;
        // Remove expired messages
        for (let i = hudMessages.length - 1; i >= 0; i--) {
            const item = hudMessages[i];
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

        // Layout messages from bottom-left stacking upward
        const startX = 20;
        let currentY = Math.max(MIN_HUD_TOP_Y, screenSize.y - 35);
        for (let i = hudMessages.length - 1; i >= 0; i--) {
            const item = hudMessages[i];
            const targetY = currentY - item.textSprite.height;
            if (targetY < MIN_HUD_TOP_Y) {
                item.textSprite.visible = false;
                continue;
            }
            item.textSprite.visible = true;
            item.textSprite.position.set(startX, targetY);
            currentY -= item.textSprite.height + 4;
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
    },
};
