import 'jasmine';
import { domModalManager } from '../ui/dom_modal_manager';
import { installFakeDom } from '../ui/dom_test_harness';
import { createInitialPlayerState } from '../nova_plugin/player_state';
import { ConquestMatchController } from '../nova_plugin/conquest_match';
import {
    CONQUEST_SCOREBOARD_KEY,
    ConquestHudController,
    conquestOwnerColor,
    formatConquestHudSnapshot,
    isEditableElement,
    resolvePilotShipClassName,
    shouldToggleConquestScoreboard,
    TACTICAL_STRIP_ASSET_URL,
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

    it('uses muted EV Nova steel/faction colors instead of Tailwind blues and reds', () => {
        expect(conquestOwnerColor('federation')).not.toBe('#3b82f6');
        expect(conquestOwnerColor('auroran')).not.toBe('#ef4444');
    });

    it('registers open scoreboard with domModalManager without blocking flight keys and closes on Escape or hide()', () => {
        const dom = installFakeDom();
        try {
            const controller = new ConquestMatchController({ ruleset: 'ffa' });
            const player = createInitialPlayerState();
            player.gameMode = 'ffa';
            const snapshot = formatConquestHudSnapshot({
                worldState: controller.getState(),
                playerState: player,
                currentSystemId: 'nova:130',
                now: 1_000,
            });

            const hud = new ConquestHudController({ debugEnabled: () => false });
            hud.update(snapshot, 194, 1_000);

            const f2Event = {
                ...baseEvent('F2'),
                preventDefault: jasmine.createSpy('preventDefault'),
            } as unknown as KeyboardEvent;

            // Open scoreboard via F2 even though FFA hides top-center chrome
            dom.dispatchKey('keydown', f2Event as any);
            expect(domModalManager.hasOpenModal()).toBeTrue();
            expect(domModalManager.isBlockingFlightKeys()).toBeFalse();
            expect(domModalManager.top()?.id).toBe('nova-conquest-scoreboard');

            // Escape closes scoreboard cleanly
            domModalManager.top()?.onEscape?.();
            expect(domModalManager.hasOpenModal()).toBeFalse();

            // Open again, then verify hide() closes the modal cleanly
            dom.dispatchKey('keydown', f2Event as any);
            expect(domModalManager.hasOpenModal()).toBeTrue();
            hud.hide();
            expect(domModalManager.hasOpenModal()).toBeFalse();

            hud.dispose();
        } finally {
            domModalManager.close('nova-conquest-scoreboard');
            dom.cleanup();
        }
    });

    it('renders ZERO top-center chrome in FFA Arena and mounts retail PICT 8507 Standings with real ship classes, STR# 138 ratings, and ?debug-gated RL tags', () => {
        const controller = new ConquestMatchController({ ruleset: 'ffa_mega' });
        controller.resetMatch(1_000, true, 'ROUND #2');
        controller.recordKill({
            killerId: 'human-1',
            killerName: 'Pilot Vega',
            killerFaction: 'federation',
            killerTier: 3,
            systemId: 'nova:130',
            isBot: false,
            victimTier: 4,
            bounty: 120_000,
            now: 2_000,
        });
        controller.recordKill({
            killerId: 'bot-1',
            killerName: 'WhaleBot',
            killerFaction: 'auroran',
            killerTier: 6,
            systemId: 'nova:130',
            isBot: true,
            victimTier: 6,
            bounty: 450_000,
            now: 2_000,
        });
        const state = controller.getState();
        const botRow = state.topPilots.find(p => p.id === 'bot-1');
        if (botRow) {
            botRow.aiModel = 'unified';
        }

        const player = createInitialPlayerState();
        player.pilotName = 'Pilot Vega';
        player.gameMode = 'ffa_mega';
        player.shipId = 'nova:165'; // Mod Starbridge
        player.kills = 4;
        player.cargoCapacity = 25;
        player.holds = [{ commodity: 'Metals', tons: 12, isMissionCargo: false }];

        const pilotShips = new Map([
            ['human-1', { shipName: 'Mod Starbridge', targetPict: 'nova:3037' }],
            ['bot-1', { shipName: 'Valkyrie IV', targetPict: 'nova:3009' }],
        ]);

        const snapshot = formatConquestHudSnapshot({
            worldState: state,
            playerState: player,
            currentSystemId: 'nova:130',
            shipId: 'nova:165',
            localPilotId: 'human-1',
            hullInsured: true,
            now: 2_500,
            pilotShips,
        });

        expect(snapshot.visible).toBeTrue();
        expect(snapshot.ruleset).toBe('ffa_mega');
        expect(snapshot.pilotCombatRating).toBe('Average Ability');
        expect(snapshot.ffaLeaderboard[0]?.shipClassName).toBe('Valkyrie IV');
        expect(snapshot.ffaLeaderboard[1]?.shipClassName).toBe('Mod Starbridge');
        expect(snapshot.ffaLeaderboard[1]?.isLocalPlayer).toBeTrue();

        const dom = installFakeDom();
        try {
            let rosterOpened = 0;
            let debugFlag = false;
            const hud = new ConquestHudController({
                onOpenRoster: () => { rosterOpened++; },
                debugEnabled: () => debugFlag,
            });
            hud.update(snapshot, 194, 2_500);

            // FFA must have ZERO top-center chrome!
            const root = dom.body.querySelector('[data-conquest-hud]')!;
            expect(root.dataset.arenaRuleset).toBe('ffa_mega');
            expect(root.style.display).toBe('none');

            // Open F2 Standings inside retail PICT 8507 chassis
            hud.toggleScoreboard();
            hud.update(snapshot, 194, 2_700);
            const board = dom.body.querySelector('[data-conquest-scoreboard]')!;
            expect(board).toBeDefined();
            expect(board.dataset.evnPictChassis).toBe('nova:8507');
            expect(board.style.display).toBe('block');
            expect(board.textContent).toContain('SOL MEGA-SYSTEM STANDINGS — ROUND #2');
            expect(board.textContent).toContain('SHIP CLASS');
            expect(board.textContent).toContain('RATING');
            expect(board.textContent).toContain('Valkyrie IV');
            expect(board.textContent).toContain('Mod Starbridge');
            expect(board.textContent).toContain('Average Ability');
            expect(board.textContent).toContain('HULL INSURED');
            expect(board.textContent).toContain('ARENA LEADER (#1)');
            expect(board.querySelector('[data-scoreboard-row="self"]')).not.toBeNull();
            // RL-UNI MUST be hidden in normal gameplay!
            expect(board.textContent).not.toContain('RL-UNI');
            expect(board.querySelector('[data-ai-badge]')).toBeNull();

            // Enable ?debug -> RL-UNI badge appears cleanly in monochrome steel
            debugFlag = true;
            hud.update(snapshot, 194, 2_900);
            expect(board.textContent).toContain('RL-UNI');
            expect(board.querySelector('[data-ai-badge="unified"]')).not.toBeNull();

            // Clicking [ Pilot Roster ] closes scoreboard and emits roster callback
            const rosterBtn = board.querySelector('[data-scoreboard-pilot-roster]')!;
            rosterBtn.click();
            expect(rosterOpened).toBe(1);
            expect(hud.isScoreboardOpen()).toBeFalse();

            hud.dispose();
        } finally {
            domModalManager.close('nova-conquest-scoreboard');
            dom.cleanup();
        }
    });

    it('renders single flush tactical strip backed by evn_ui_tactical_strip.webp in Team Conquest and frames Victory inside PICT 8524/8525/8526', () => {
        const controller = new ConquestMatchController({ ruleset: 'conquest', targetScore: 500 }, 1_000);
        controller.addWarScore('federation', 500, 2_000);
        const player = createInitialPlayerState();
        player.gameMode = 'conquest';
        player.conquestFaction = 'federation';

        const snapshot = formatConquestHudSnapshot({
            worldState: controller.toReplicatedSnapshot(),
            playerState: player,
            currentSystemId: 'nova:130',
            now: 3_000,
        });

        const dom = installFakeDom();
        try {
            const hud = new ConquestHudController({ debugEnabled: () => false });
            hud.update(snapshot, 194, 3_000);

            const root = dom.body.querySelector('[data-conquest-hud]')!;
            expect(root.style.display).toBe('flex');
            const strip = root.querySelector('[data-conquest-tactical-strip]')!;
            expect(strip).not.toBeNull();
            expect(strip.style.cssText).toContain(TACTICAL_STRIP_ASSET_URL);
            expect(strip.style.cssText).not.toContain('999px');
            expect(strip.querySelectorAll('[data-sector-lamp]').length).toBe(3);

            // Clicking the tactical strip opens the PICT 8507 standings
            strip.click();
            expect(hud.isScoreboardOpen()).toBeTrue();

            // Victory banner is framed inside retail PICT 8524/8525/8526
            const victory = dom.body.querySelector('[data-conquest-victory]')!;
            expect(victory.dataset.evnPictChassis).toBe('nova:8524/8525/8526');
            expect(victory.style.display).toBe('block');
            expect(victory.textContent).toContain('VICTORY');

            hud.dispose();
        } finally {
            domModalManager.close('nova-conquest-scoreboard');
            dom.cleanup();
        }
    });

    it('falls back cleanly to retail ship class names by faction & tier when entity is out of system', () => {
        expect(resolvePilotShipClassName({
            id: 'remote-fed',
            name: 'Ace',
            faction: 'federation',
            tier: 5,
        }).shipName).toBe('Valkyrie');
        expect(resolvePilotShipClassName({
            id: 'remote-aur',
            name: 'Warlord',
            faction: 'auroran',
            tier: 5,
        }).shipName).toBe('Aurora Cruiser');
    });

    it('matches local pilot bounty by stable localPilotId even when two players share the default name Captain', () => {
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

    it('renders F2 synchronously without flashing blank, keeps stable buttons across ticks, preserves leader img, respects isBlocked, and avoids 2px PICT border clip', () => {
        const controller = new ConquestMatchController({ ruleset: 'ffa_mega' });
        controller.recordKill({
            killerId: 'p1',
            killerName: 'Commander Alpha',
            killerFaction: 'federation',
            killerTier: 3,
            systemId: 'nova:130',
            isBot: false,
            victimTier: 2,
            bounty: 50_000,
            now: 1_000,
        });
        const player = createInitialPlayerState();
        player.pilotName = 'Commander Alpha';
        player.gameMode = 'ffa_mega';

        const pilotShips = new Map([
            ['p1', { shipName: 'Mod Starbridge', targetPict: 'nova:3037' }],
        ]);
        const snap1 = formatConquestHudSnapshot({
            worldState: controller.toReplicatedSnapshot(),
            playerState: player,
            currentSystemId: 'nova:130',
            localPilotId: 'p1',
            now: 1_000,
            pilotShips,
        });

        const dom = installFakeDom({ innerWidth: 1024, innerHeight: 768 });
        try {
            let blocked = false;
            const hud = new ConquestHudController({
                debugEnabled: () => false,
                isBlocked: () => blocked,
            });
            hud.update(snap1, 194, 1_000);

            // Blocked by a Pixi pilot dialog -> F2 must NOT open
            blocked = true;
            hud.toggleScoreboard();
            expect(hud.isScoreboardOpen()).toBeFalse();

            // Unblocked -> F2 renders synchronously BEFORE any subsequent update() call
            blocked = false;
            hud.toggleScoreboard();
            expect(hud.isScoreboardOpen()).toBeTrue();
            const board = dom.body.querySelector('[data-conquest-scoreboard]')!;
            expect(board.textContent).toContain('Commander Alpha');
            expect(board.textContent).toContain('Mod Starbridge');
            // Exact retail PICT 8507 dimensions without 2px border clipping
            expect(board.style.cssText).toContain('border: none');
            const upperWell = board.querySelector('[data-evn-upper-well]')!;
            expect(upperWell.style.cssText).toContain('overflow-y: auto');

            // Buttons stay mounted across live score ticks (clicks never dropped!)
            const rosterBtnBefore = board.querySelector('[data-scoreboard-pilot-roster]')!;
            const doneBtnBefore = board.querySelector('[data-scoreboard-done]')!;
            const leaderImgBefore = board.querySelector('[data-evn-lower-well] img');

            const snap2 = { ...snap1, pilotCredits: snap1.pilotCredits + 5_000 };
            hud.update(snap2, 194, 1_300);

            expect(board.querySelector('[data-scoreboard-pilot-roster]')).toBe(rosterBtnBefore);
            expect(board.querySelector('[data-scoreboard-done]')).toBe(doneBtnBefore);
            expect(board.querySelector('[data-evn-lower-well] img')).toBe(leaderImgBefore);
            expect(doneBtnBefore.style.cssText).toContain('border: none');

            doneBtnBefore.click();
            expect(hud.isScoreboardOpen()).toBeFalse();

            hud.dispose();
        } finally {
            domModalManager.close('nova-conquest-scoreboard');
            dom.cleanup();
        }
    });

    it('blocks toggleScoreboard() and clicking Team Conquest top strip from stacking PICT 8507 over FlightGuide or DebugMenu', () => {
        const controller = new ConquestMatchController({ ruleset: 'conquest' });
        const player = createInitialPlayerState();
        player.gameMode = 'conquest';
        const snap = formatConquestHudSnapshot({
            worldState: controller.toReplicatedSnapshot(),
            playerState: player,
            currentSystemId: 'nova:128',
            now: 1_000,
        });

        const dom = installFakeDom({ innerWidth: 1280, innerHeight: 720 });
        try {
            const hud = new ConquestHudController({ debugEnabled: () => false });
            hud.update(snap, 194, 1_000);

            const strip = dom.body.querySelector('[data-conquest-tactical-strip]')!;
            expect(strip).not.toBeNull();

            // Non-blocking HUD dialog ([F1] Flight Controls) open -> neither toggleScoreboard nor strip click may stack PICT 8507
            domModalManager.open({ id: 'nova-flight-guide', blockFlightKeys: false });
            hud.toggleScoreboard();
            expect(hud.isScoreboardOpen()).toBeFalse();
            strip.click();
            expect(hud.isScoreboardOpen()).toBeFalse();
            domModalManager.close('nova-flight-guide');

            // Blocking DOM modal (DebugMenu) open -> neither toggleScoreboard nor strip click may stack PICT 8507
            domModalManager.open({ id: 'nova-debug-menu', blockFlightKeys: true });
            hud.toggleScoreboard();
            expect(hud.isScoreboardOpen()).toBeFalse();
            strip.click();
            expect(hud.isScoreboardOpen()).toBeFalse();
            domModalManager.close('nova-debug-menu');

            // Once modals are closed, clicking the top strip opens PICT 8507 cleanly
            strip.click();
            expect(hud.isScoreboardOpen()).toBeTrue();

            hud.dispose();
        } finally {
            domModalManager.clear();
            dom.cleanup();
        }
    });
});
