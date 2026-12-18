import 'jasmine';
import { domModalManager } from '../ui/dom_modal_manager';
import {
    CONQUEST_SCOREBOARD_KEY,
    ConquestHudController,
    isEditableElement,
    shouldToggleConquestScoreboard,
} from './conquest_hud';

describe('ConquestHud scoreboard keybind', () => {
    const baseEvent = (key: string, overrides: Partial<KeyboardEvent> = {}) => ({
        key,
        repeat: false,
        defaultPrevented: false,
        ctrlKey: false,
        altKey: false,
        metaKey: false,
        ...overrides,
    });

    it('uses F2 instead of Tab so target cycling never collides with the scoreboard', () => {
        expect(CONQUEST_SCOREBOARD_KEY).toBe('F2');
        expect(shouldToggleConquestScoreboard(baseEvent('Tab'), true, null, false)).toBeFalse();
        expect(shouldToggleConquestScoreboard(baseEvent('F2'), true, null, false)).toBeTrue();
    });

    it('ignores F2 when HUD is hidden, a modal is open, or key is repeated/modified', () => {
        expect(shouldToggleConquestScoreboard(baseEvent('F2'), false, null, false)).toBeFalse();
        expect(shouldToggleConquestScoreboard(baseEvent('F2'), true, null, true)).toBeFalse();
        expect(shouldToggleConquestScoreboard(baseEvent('F2', { repeat: true }), true, null, false)).toBeFalse();
        expect(shouldToggleConquestScoreboard(baseEvent('F2', { defaultPrevented: true }), true, null, false)).toBeFalse();
        expect(shouldToggleConquestScoreboard(baseEvent('F2', { ctrlKey: true }), true, null, false)).toBeFalse();
        expect(shouldToggleConquestScoreboard(baseEvent('F2', { altKey: true }), true, null, false)).toBeFalse();
        expect(shouldToggleConquestScoreboard(baseEvent('F2', { metaKey: true }), true, null, false)).toBeFalse();
    });

    it('ignores F2 while typing in inputs, textareas, selects, or contentEditable elements', () => {
        const fakeInput = { tagName: 'INPUT', getAttribute: () => null } as unknown as Element;
        const fakeTextarea = { tagName: 'TEXTAREA', getAttribute: () => null } as unknown as Element;
        const fakeSelect = { tagName: 'SELECT', getAttribute: () => null } as unknown as Element;
        const fakeEditable = {
            tagName: 'DIV',
            isContentEditable: true,
            getAttribute: () => 'true',
        } as unknown as Element;
        const fakeDiv = { tagName: 'DIV', getAttribute: () => null } as unknown as Element;

        expect(isEditableElement(fakeInput)).toBeTrue();
        expect(isEditableElement(fakeTextarea)).toBeTrue();
        expect(isEditableElement(fakeSelect)).toBeTrue();
        expect(isEditableElement(fakeEditable)).toBeTrue();
        expect(isEditableElement(fakeDiv)).toBeFalse();

        expect(shouldToggleConquestScoreboard(baseEvent('F2'), true, fakeInput, false)).toBeFalse();
        expect(shouldToggleConquestScoreboard(baseEvent('F2'), true, fakeTextarea, false)).toBeFalse();
        expect(shouldToggleConquestScoreboard(baseEvent('F2'), true, fakeSelect, false)).toBeFalse();
        expect(shouldToggleConquestScoreboard(baseEvent('F2'), true, fakeEditable, false)).toBeFalse();
        expect(shouldToggleConquestScoreboard(baseEvent('F2'), true, fakeDiv, false)).toBeTrue();
    });

    it('registers open scoreboard with domModalManager without blocking flight keys and closes on Escape or hide()', () => {
        const prevDocument = (globalThis as { document?: Document }).document;
        const prevWindow = (globalThis as { window?: Window }).window;
        const listeners: Array<(e: KeyboardEvent) => void> = [];
        const makeEl = () => ({
            id: '',
            dataset: {} as Record<string, string>,
            style: { cssText: '', display: '' } as Record<string, string>,
            children: [] as unknown[],
            append(...nodes: unknown[]) { this.children.push(...nodes); },
            appendChild(node: unknown) { this.children.push(node); return node; },
            addEventListener() {},
            removeEventListener() {},
            contains() { return false; },
            remove() {},
            replaceChildren() { this.children = []; },
        });
        const fakeDoc = {
            activeElement: null,
            body: makeEl(),
            createElement: () => makeEl(),
        };
        const fakeWin = {
            addEventListener(_type: string, fn: (e: KeyboardEvent) => void) { listeners.push(fn); },
            removeEventListener(_type: string, fn: (e: KeyboardEvent) => void) {
                const idx = listeners.indexOf(fn);
                if (idx >= 0) listeners.splice(idx, 1);
            },
        };

        try {
            (globalThis as unknown as { document: unknown }).document = fakeDoc;
            (globalThis as unknown as { window: unknown }).window = fakeWin;
            const hud = new ConquestHudController();
            const f2Event = {
                ...baseEvent('F2'),
                preventDefault: jasmine.createSpy('preventDefault'),
            } as unknown as KeyboardEvent;

            // Open scoreboard via F2
            for (const fn of [...listeners]) fn(f2Event);
            expect(domModalManager.hasOpenModal()).toBeTrue();
            expect(domModalManager.isBlockingFlightKeys()).toBeFalse();
            expect(domModalManager.top()?.id).toBe('nova-conquest-scoreboard');

            // Escape closes scoreboard cleanly
            domModalManager.top()?.onEscape?.();
            expect(domModalManager.hasOpenModal()).toBeFalse();

            // Open again, then verify hide() closes the modal cleanly
            for (const fn of [...listeners]) fn(f2Event);
            expect(domModalManager.hasOpenModal()).toBeTrue();
            hud.hide();
            expect(domModalManager.hasOpenModal()).toBeFalse();

            hud.dispose();
        } finally {
            domModalManager.close('nova-conquest-scoreboard');
            (globalThis as { document?: Document }).document = prevDocument;
            (globalThis as { window?: Window }).window = prevWindow;
        }
    });
});
