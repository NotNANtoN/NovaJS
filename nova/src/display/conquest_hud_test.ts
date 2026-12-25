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

    it('formats and renders FFA Arena HUD with Round #N, Top 3 leaders, hull insurance, and F2 Leaderboard with zero War Score or capture bar', async () => {
        const { formatConquestHudSnapshot } = await import('./conquest_hud');
        const { createInitialPlayerState } = await import('../nova_plugin/player_state');
        const { ConquestMatchController } = await import('../nova_plugin/conquest_match');
        const { installFakeDom } = await import('../ui/dom_test_harness');

        const controller = new ConquestMatchController({ ruleset: 'ffa' });
        controller.resetMatch(1_000, true, 'ADMIN STARTED ROUND #2 — ALL SHIPS RESET!');
        controller.recordKill({
            killerId: 'human-1',
            killerName: 'Pilot Vega',
            killerFaction: 'federation',
            killerTier: 3,
            systemId: 'nova:129',
            isBot: false,
            victimTier: 4,
            bounty: 120_000,
            now: 2_000,
        });
        controller.recordKill({
            killerId: 'bot-1',
            killerName: 'WhaleBot',
            killerFaction: 'auroran',
            killerTier: 7,
            systemId: 'nova:315',
            isBot: true,
            victimTier: 6,
            bounty: 450_000,
            now: 2_000,
        });

        const player = createInitialPlayerState();
        player.pilotName = 'Pilot Vega';
        player.gameMode = 'ffa';
        player.shipId = 'nova:144';
        player.kills = 4;
        player.cargoCapacity = 25;
        player.holds = [{ commodity: 'Metals', tons: 12, isMissionCargo: false }];

        const snapshot = formatConquestHudSnapshot({
            worldState: controller.getState(),
            playerState: player,
            currentSystemId: 'nova:129',
            shipId: 'nova:144',
            hullInsured: true,
            now: 2_500,
        });

        expect(snapshot.visible).toBeTrue();
        expect(snapshot.ruleset).toBe('ffa');
        expect(snapshot.matchNumber).toBe(2);
        expect(snapshot.federationScore).toBe(0);
        expect(snapshot.auroranScore).toBe(0);
        expect(snapshot.activeCapture).toBeUndefined();
        expect(snapshot.victoryBanner).toBeUndefined();
        expect(snapshot.hullInsured).toBeTrue();
        expect(snapshot.pilotCargoUsed).toBe(12);
        expect(snapshot.pilotCargoCapacity).toBe(25);
        expect(snapshot.ffaLeaderboard.length).toBeGreaterThanOrEqual(2);

        const dom = installFakeDom();
        try {
            const hud = new ConquestHudController();
            hud.update(snapshot, 194, 2_500);
            const root = dom.body.querySelector('[data-conquest-hud]')!;
            expect(root.dataset.arenaRuleset).toBe('ffa');
            expect(root.textContent).toContain('FFA ARENA · ROUND #2');
            expect(root.textContent).toContain('WhaleBot');
            expect(root.textContent).toContain('HULL INSURED');
            expect(root.textContent).toContain('12/25t');
            expect(root.textContent).not.toContain('FED ');
            expect(root.textContent).not.toContain(' AUR');

            // Open F2 Leaderboard modal and verify it mounts on document.body (escaping root's stacking context)
            const toggleBtn = root.querySelector('[data-ffa-leaderboard-toggle]')!;
            toggleBtn.click();
            hud.update(snapshot, 194, 2_700);
            expect(root.querySelector('[data-conquest-scoreboard]')).toBeNull();
            const board = dom.body.querySelector('[data-conquest-scoreboard]')!;
            expect(board).toBeDefined();
            expect(board.style.display).toBe('flex');
            expect(board.textContent).toContain('FFA ARENA LEADERBOARD — ROUND #2');
            expect(board.textContent).toContain('Pilot / Bot');
            expect(board.textContent).toContain('WhaleBot');
            expect(board.textContent).toContain('Pilot Vega');
            expect(root.style.cssText.toLowerCase()).not.toContain('backdrop-filter');
            expect(board.style.cssText.toLowerCase()).not.toContain('backdrop-filter');

            hud.dispose();
        } finally {
            domModalManager.close('nova-conquest-scoreboard');
            dom.cleanup();
        }
    });

    it('matches local pilot bounty by stable localPilotId even when two players share the default name Captain', async () => {
        const { formatConquestHudSnapshot } = await import('./conquest_hud');
        const { createInitialPlayerState } = await import('../nova_plugin/player_state');
        const { ConquestMatchController } = await import('../nova_plugin/conquest_match');

        const controller = new ConquestMatchController({ ruleset: 'ffa' });
        controller.recordKill({
            killerId: 'pilot-other',
            killerName: 'Captain',
            killerFaction: 'federation',
            killerTier: 5,
            systemId: 'nova:129',
            isBot: false,
            victimTier: 5,
            bounty: 250_000,
            now: 1_000,
        });
        controller.recordKill({
            killerId: 'pilot-self',
            killerName: 'Captain',
            killerFaction: 'federation',
            killerTier: 2,
            systemId: 'nova:129',
            isBot: false,
            victimTier: 1,
            bounty: 18_000,
            now: 1_000,
        });

        const player = createInitialPlayerState();
        player.pilotName = 'Captain';
        player.gameMode = 'ffa';

        const snapshot = formatConquestHudSnapshot({
            worldState: controller.getState(),
            playerState: player,
            currentSystemId: 'nova:129',
            localPilotId: 'pilot-self',
            now: 1_500,
        });
        expect(snapshot.pilotBounty).toBe(18_000);
    });
});
