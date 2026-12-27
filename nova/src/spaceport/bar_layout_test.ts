import 'jasmine';
import * as PIXI from 'pixi.js';
import { EMPTY } from 'rxjs';
import { createInitialPlayerState } from '../nova_plugin/player_state';
import { Bar, buildBarRumorContext } from './bar';
import { barRumorText, FACTION_RUMORS, SOL_CHARTER_RUMORS } from './bar_content';
import {
    BAR_FRAME,
    BAR_LAYOUT,
    BAR_SLOTS,
    BarRect,
    barButtonSlots,
} from './bar_layout';

function expectInside(region: BarRect, slot: BarRect) {
    expect(region.x).toBeGreaterThanOrEqual(slot.x);
    expect(region.y).toBeGreaterThanOrEqual(slot.y);
    expect(region.x + region.width)
        .toBeLessThanOrEqual(slot.x + slot.width);
    expect(region.y + region.height)
        .toBeLessThanOrEqual(slot.y + slot.height);
}

describe('retail Bar + pict layout', () => {
    it('uses the decoded 8504 frame and measured black components', () => {
        expect(BAR_LAYOUT.background).toBe('nova:8504');
        expect(BAR_FRAME).toEqual({ width: 266, height: 306 });
        expect(BAR_SLOTS.text).toEqual({
            x: -130,
            y: -150,
            width: 259,
            height: 119,
        });
        expect(BAR_SLOTS.picture).toEqual({
            x: -122,
            y: -25,
            width: 242,
            height: 113,
        });
    });

    it('keeps text and pictures clear of the bevels', () => {
        expectInside(BAR_LAYOUT.text, BAR_SLOTS.text);
        expectInside(BAR_LAYOUT.picture, BAR_SLOTS.picture);
    });

    it('fits complete buttons, including caps, in the measured footer', () => {
        const buttons = barButtonSlots([45, 48, 75, 35]);
        for (const button of buttons) {
            expectInside({
                x: button.x,
                y: button.y,
                width: button.visualWidth,
                height: button.visualHeight,
            }, BAR_SLOTS.footer);
        }
        for (let index = 1; index < buttons.length; index++) {
            const previous = buttons[index - 1]!;
            expect(previous.x + previous.visualWidth)
                .toBeLessThanOrEqual(buttons[index]!.x);
        }
    });

    it('shrinks long middle tiles without distorting button caps', () => {
        const buttons = barButtonSlots([100, 100, 100, 100]);
        expect(buttons.every(button => button.width < 100)).toBeTrue();
        expect(buttons[0]!.visualWidth)
            .toBeGreaterThanOrEqual(26);
        const last = buttons[buttons.length - 1]!;
        expect(last.x + last.visualWidth)
            .toBeLessThanOrEqual(BAR_SLOTS.footer.x
                + BAR_SLOTS.footer.width);
    });

    it('passes Sol hub faction or planet government into barRumorText so faction rumors activate', () => {
        const megaState = { ...createInitialPlayerState(), gameMode: 'ffa_mega' as const };
        const hubs: ReadonlyArray<[string, keyof typeof SOL_CHARTER_RUMORS]> = [
            ['nova:128', 'federation'],
            ['nova:158', 'auroran'],
            ['nova:160', 'polaris'],
            ['conquest:dwarf_ceres', 'pirate'],
            ['conquest:moon_titan', 'rebel'],
            ['conquest:sol_venus', 'frontier_outpost'],
            ['conquest:moon_triton', 'frontier_outpost'],
        ];
        for (const [planetId, faction] of hubs) {
            const ctx = buildBarRumorContext({ planetId, playerState: megaState });
            expect(ctx.gameMode).toBe('ffa_mega');
            expect(ctx.governmentId).toBe(faction);
            const rumor = barRumorText(ctx, 0);
            expect(SOL_CHARTER_RUMORS[faction]).toContain(rumor);
        }

        const storyState = { ...createInitialPlayerState(), gameMode: 'story' as const };
        const storyCtx = buildBarRumorContext({
            planetId: 'nova:128',
            planetName: 'Earth',
            planetGovernment: 128,
            governmentName: 'Federation',
            playerState: storyState,
        });
        expect(storyCtx.gameMode).toBe('story');
        expect(storyCtx.governmentId).toBe('nova:128');
        expect(storyCtx.governmentName).toBe('Federation');
        const storyRumor = barRumorText(storyCtx, 0);
        expect(FACTION_RUMORS.federation).toContain(storyRumor);
        expect(SOL_CHARTER_RUMORS.federation).not.toContain(storyRumor);
    });

    it('uses EVN warm silver loungeText and flush weathered-steel chat bar docked to PICT 8504', () => {
        const fakeGameData = {
            spriteFromPict: () => new PIXI.Sprite(PIXI.Texture.EMPTY),
            textureFromPict: () => PIXI.Texture.EMPTY,
            textureFromPictAsync: async () => PIXI.Texture.EMPTY,
            data: { Sound: { get: async () => ({ play: () => undefined }) } },
        };
        const bar = new Bar(fakeGameData as any, 'nova:128', EMPTY);
        expect((bar as any).loungeText.style.fill).toBe(0xe6e8ec);

        const created: Array<{ tag: string; style: Record<string, string>; attrs: Record<string, string> }> = [];
        const makeEl = (tag: string) => {
            const node = {
                tag,
                style: {} as Record<string, string>,
                attrs: {} as Record<string, string>,
                setAttribute(k: string, v: string) { this.attrs[k] = v; },
                addEventListener() {},
                append() {},
                remove() {},
            };
            created.push(node);
            return node;
        };
        const prevDoc = (globalThis as { document?: unknown }).document;
        (globalThis as { document?: unknown }).document = {
            createElement: makeEl,
            body: { appendChild() {} },
        };
        try {
            (bar as any).mountChatInput();
            const form = created.find(el => el.tag === 'form')!;
            const input = created.find(el => el.tag === 'input')!;
            const sendBtn = created.find(el => el.tag === 'button')!;
            expect(form.style.width).toBe(`${BAR_FRAME.width}px`);
            expect(form.style.top).toBe(`calc(50% + ${BAR_FRAME.height / 2 - 1}px)`);
            expect(form.style.borderRadius).toBe('0');
            expect(input.style.background).toBe('#000000');
            expect(input.style.color).toBe('#ffffff');
            expect(input.style.borderRadius).toBe('0');
            expect(sendBtn.style.borderRadius).toBe('0');
            expect(sendBtn.style.background).toContain('#571515');
            // Zero Tailwind colors
            const serialized = JSON.stringify([form.style, input.style, sendBtn.style]);
            for (const banned of ['#0b1220', '#111827', '#1e3a5f', '#334155', '#475569', '#dbeafe']) {
                expect(serialized.toLowerCase()).not.toContain(banned);
            }
            (bar as any).unmountChatInput();
        } finally {
            (globalThis as { document?: unknown }).document = prevDoc;
            bar.destroy();
        }
    });

    it('re-anchors Lounge Chat input to new viewport center during single-shot window resize without reading stale getGlobalPosition()', () => {
        const fakeGameData = {
            spriteFromPict: () => new PIXI.Sprite(PIXI.Texture.EMPTY),
            textureFromPict: () => PIXI.Texture.EMPTY,
            textureFromPictAsync: async () => PIXI.Texture.EMPTY,
            data: { Sound: { get: async () => ({ play: () => undefined }) } },
        };
        const bar = new Bar(fakeGameData as any, 'nova:128', EMPTY);
        // Simulate stale pre-resize PIXI position (1440x900 -> center 720, 450)
        bar.container.getGlobalPosition = (() => new PIXI.Point(720, 450)) as typeof bar.container.getGlobalPosition;

        const created: Array<{ tag: string; style: Record<string, string>; attrs: Record<string, string> }> = [];
        const resizeListeners = new Set<() => void>();
        const fakeWin = {
            innerWidth: 1440,
            innerHeight: 900,
            addEventListener(ev: string, fn: () => void) {
                if (ev === 'resize') resizeListeners.add(fn);
            },
            removeEventListener(ev: string, fn: () => void) {
                if (ev === 'resize') resizeListeners.delete(fn);
            },
        };
        const prevDoc = (globalThis as { document?: unknown }).document;
        const prevWin = (globalThis as { window?: unknown }).window;
        (globalThis as { document?: unknown }).document = {
            createElement(tag: string) {
                const node = {
                    tag,
                    style: {} as Record<string, string>,
                    attrs: {} as Record<string, string>,
                    setAttribute(k: string, v: string) { this.attrs[k] = v; },
                    addEventListener() {},
                    append() {},
                    remove() {},
                };
                created.push(node);
                return node;
            },
            body: { appendChild() {} },
        };
        (globalThis as { window?: unknown }).window = fakeWin;
        try {
            (bar as any).mountChatInput();
            const form = created.find(el => el.tag === 'form')!;
            expect(form.style.left).toBe('720px');
            expect(form.style.top).toBe(`${450 + BAR_FRAME.height / 2 - 1}px`);
            expect(resizeListeners.size).toBe(1);

            // Single-shot snap to 720x600 while PIXI getGlobalPosition() is still stale (720, 450)
            fakeWin.innerWidth = 720;
            fakeWin.innerHeight = 600;
            for (const fn of resizeListeners) fn();
            expect(form.style.left).toBe('360px');
            expect(form.style.top).toBe(`${300 + BAR_FRAME.height / 2 - 1}px`);

            // Direct SpaceportResizeSystem -> Spaceport.onResize -> Bar.repositionChatInput(cx, cy)
            bar.repositionChatInput(500, 400);
            expect(form.style.left).toBe('500px');
            expect(form.style.top).toBe(`${400 + BAR_FRAME.height / 2 - 1}px`);

            (bar as any).unmountChatInput();
            expect(resizeListeners.size).toBe(0);
        } finally {
            (globalThis as { document?: unknown }).document = prevDoc;
            (globalThis as { window?: unknown }).window = prevWin;
            bar.destroy();
        }
    });
});
