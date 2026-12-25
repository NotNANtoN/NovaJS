import 'jasmine';
import { TimeResource } from 'nova_ecs/plugins/time_plugin';
import { World } from 'nova_ecs/world';
import { ChatMessageEvent } from 'nova_ecs/plugins/multiplayer_plugin';
import * as PIXI from 'pixi.js';
import { Stage } from './stage_resource';
import { ScreenSize } from './screen_size_plugin';
import {
    CHAT_DISPLAY_DURATION_MS,
    ChatFeedPlugin,
    ChatHistoryResource,
    COMM_COLOR_BROADCAST,
    COMM_COLOR_HARVEST,
    COMM_COLOR_HAZARD,
    COMM_COLOR_NOTICE,
    CommStatusBarResource,
    CommStatusBarState,
    fitCommLineToWidth,
    MAX_HUD_MESSAGES,
    resolveChatMessageAppearance,
    resolvePrimaryCommLine,
} from './chat_feed_plugin';
import { StatusBarResource } from './status_bar';

describe('Chat feed & unified bottom CommStatusBar plugin', () => {
    let world: World;
    let stage: PIXI.Container;

    beforeEach(async () => {
        world = new World('chat-feed-test');
        stage = new PIXI.Container();
        world.resources.set(Stage, stage);
        world.resources.set(ScreenSize, { x: 1024, y: 768 });
        world.resources.set(TimeResource, {
            time: 1000,
            delta_ms: 1000 / 60,
            delta_s: 1 / 60,
            frame: 1,
        });
        await world.addPlugin(ChatFeedPlugin);
    });

    it('receives chat messages and records them in history', () => {
        world.emitNow(ChatMessageEvent, {
            id: '1',
            from: 'peer-1',
            fromName: 'Anton',
            to: 'all',
            text: 'Hello from Sol system!',
            time: 1000,
        });

        const history = world.resources.get(ChatHistoryResource);
        expect(history?.get('peer-1')?.length).toBe(1);
        expect(history?.get('peer-1')?.[0]?.text).toBe('Hello from Sol system!');
    });

    it('receives SOS beacons and navigation coordinate broadcasts', () => {
        world.emitNow(ChatMessageEvent, {
            id: '2',
            from: 'peer-2',
            fromName: 'Pilot',
            to: 'all',
            text: 'Disabled near Sol!',
            time: 1000,
            kind: 'sos',
            system: 'nova:130',
            coords: [100, 200],
        });

        world.emitNow(ChatMessageEvent, {
            id: '3',
            from: 'peer-3',
            fromName: 'Scout',
            to: 'all',
            text: 'Position in nova:130: (500, -300)',
            time: 1000,
            kind: 'coords',
            system: 'nova:130',
            coords: [500, -300],
        });

        const history = world.resources.get(ChatHistoryResource);
        expect(history?.get('peer-2')?.length).toBe(1);
        expect(history?.get('peer-2')?.[0]?.kind).toBe('sos');
        expect(history?.get('peer-3')?.length).toBe(1);
        expect(history?.get('peer-3')?.[0]?.kind).toBe('coords');
    });

    it('enforces 3-line max feed, 7s auto-fade, and muted EV Nova phosphor hues', () => {
        expect(MAX_HUD_MESSAGES).toBe(3);
        expect(CHAT_DISPLAY_DURATION_MS).toBe(7_000);

        expect(resolveChatMessageAppearance({
            id: 'a', from: 'p', fromName: 'Vega', to: 'all', text: 'Ready', time: 0,
        })).toEqual({ text: '[Vega]: Ready', fill: 0xe8e8e8 });

        expect(resolveChatMessageAppearance({
            id: 'b', from: 'p', fromName: 'Escort', to: 'all', text: 'All clear', time: 0, kind: 'chatter',
        })).toEqual({ text: '[COMMS] Escort: "All clear"', fill: 0x90d8a8 });

        expect(resolveChatMessageAppearance({
            id: 'c', from: 'p', fromName: 'Escort', to: 'all', text: 'Mayday shields down!', time: 0, kind: 'chatter',
        })).toEqual({ text: '[DISTRESS] Escort: Mayday shields down!', fill: 0xe8b060 });
    });

    it('resolves unified bottom comm line strictly by priority: hazard > harvest > notice > broadcast', () => {
        const bar = new CommStatusBarState();
        bar.setBroadcast('arena_alert', 'SOL CAPTURED BY FEDERATION', COMM_COLOR_BROADCAST, 1);
        expect(resolvePrimaryCommLine(bar, 1_000)?.priority).toBe('broadcast');

        bar.showNotice('Landing clearance denied', 1_000, 3_500, COMM_COLOR_NOTICE);
        expect(resolvePrimaryCommLine(bar, 1_500)?.priority).toBe('notice');
        expect(resolvePrimaryCommLine(bar, 1_500)?.text).toBe('Landing clearance denied');

        bar.setHarvest({
            text: 'HARVESTING Titanium: 14/20t [G to stop]',
            progress: 0.7,
            color: COMM_COLOR_HARVEST,
        });
        const harvestResolved = resolvePrimaryCommLine(bar, 1_500);
        expect(harvestResolved?.priority).toBe('harvest');
        expect(harvestResolved?.progress).toBeCloseTo(0.7, 5);

        bar.setHazard('mega_perimeter', 'SOLAR CORONA HEAT — PULL AWAY!', COMM_COLOR_HAZARD, 2);
        expect(resolvePrimaryCommLine(bar, 1_500)?.text).toBe('SOLAR CORONA HEAT — PULL AWAY!');

        bar.setHazard('missile_lock', 'INCOMING MISSILE', COMM_COLOR_HAZARD, 3);
        expect(resolvePrimaryCommLine(bar, 1_500)?.text).toBe('INCOMING MISSILE');

        // Clearing hazards & harvest falls through to timed notice, then expires to broadcast
        bar.setHazard('missile_lock', undefined);
        bar.setHazard('mega_perimeter', undefined);
        bar.setHarvest(undefined);
        expect(resolvePrimaryCommLine(bar, 2_000)?.priority).toBe('notice');
        expect(resolvePrimaryCommLine(bar, 5_000)?.priority).toBe('broadcast');
    });

    it('exposes CommStatusBarResource on World and renders primary status line without crashing', () => {
        const commBar = world.resources.get(CommStatusBarResource);
        expect(commBar).toBeDefined();
        commBar!.showNotice('Entering port safe orbit', 1_000, 3_000);
        world.step();

        const container = stage.getChildByLabel('ChatHudContainer') as PIXI.Container | null;
        expect(container).not.toBeNull();
        expect(container?.mask).toBeDefined();
        const primary = container?.getChildByLabel('CommStatusPrimaryLine');
        expect(primary?.visible).toBeTrue();
    });

    it('truncates long primary comm lines inside playable width and syncs wordWrapWidth for newly arrived chat messages', () => {
        const longHarvest = 'HARVESTING Platinum-Iridium Alloy: 14/20t | Vein: Strained | Export past Earth Orbital Hub for full value [G to stop]';
        const fitted = fitCommLineToWidth(longHarvest, 260);
        expect(fitted.endsWith('…')).toBeTrue();
        expect(fitted.length).toBeLessThan(longHarvest.length);

        // Narrow viewport with StatusBar (width 200) -> playable width = 400, clip = 388, maxWrap = 372
        world.resources.set(ScreenSize, { x: 600, y: 500 });
        world.resources.set(StatusBarResource, { width: 200 } as any);
        world.step();

        // Emit a new chat message AFTER the initial viewport size is already set
        const prevDoc = (globalThis as { document?: unknown }).document;
        (globalThis as { document?: unknown }).document = {};
        spyOn(PIXI.CanvasTextMetrics, 'measureText').and.returnValue({ width: 100, height: 14 } as any);
        try {
            world.emitNow(ChatMessageEvent, {
                id: 'narrow-msg',
                from: 'peer-9',
                fromName: 'Pilot',
                to: 'all',
                text: 'Incoming transmission on a narrow viewport',
                time: 1000,
            });
            world.step();

            const container = stage.getChildByLabel('ChatHudContainer') as PIXI.Container;
            const chatText = container.children.find(
                c => c instanceof PIXI.Text && c.text.includes('Incoming transmission'),
            ) as PIXI.Text | undefined;
            expect(chatText).toBeDefined();
            expect(chatText!.style.wordWrapWidth).toBe(372);
        } finally {
            (globalThis as { document?: unknown }).document = prevDoc;
        }
    });
});
