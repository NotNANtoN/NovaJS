import 'jasmine';
import * as PIXI from 'pixi.js';
import { EMPTY, Subject } from 'rxjs';
import { MockGameData } from 'novadatainterface/MockGameData';
import { getDefaultPlanetData } from 'novadatainterface/PlanetData';
import { getDefaultShipData } from 'novadatainterface/ShipData';
import { Entity } from 'nova_ecs/entity';
import { MultiplayerData } from 'nova_ecs/plugins/multiplayer_plugin';
import { World } from 'nova_ecs/world';
import { MAXIMUM_ESCORTS } from '../nova_plugin/escort_terms';
import { createInitialPlayerState, PlayerStateComponent } from '../nova_plugin/player_state';
import { ShipDataComponent } from '../nova_plugin/ship_plugin';
import { domModalManager } from '../ui/dom_modal_manager';
import { Bar } from './bar';
import { ClassicDialog } from './classic_dialog';
import { COMMS_SCROLLBAR_THUMB_COLOR, Comms } from './comms_panel';
import { GAMBLE_BUTTON_LAYOUT, GambleDialog } from './gamble_dialog';
import { HangarDialog } from './hangar_dialog';
import { summarizeAllPlanetHangars } from '../nova_plugin/conquest_cargo';
import { HIRE_BACKGROUND, HIRE_ESCORT_BUTTON_LAYOUT, HireEscortDialog } from './hire_escort_dialog';
import { ItemGrid } from './item_grid';
import { formatPrice } from './outfitter';
import { PlayerChatDialog } from './player_chat_dialog';
import {
    PLAYER_DIRECTORY_BACKGROUND,
    PLAYER_DIRECTORY_LAYOUT,
    PlayerDirectoryDialog,
} from './player_directory_dialog';
import { SHIP_INFO_FRAME } from './ship_info_layout';
import { Shipyard } from './shipyard';

function stubGameData(): MockGameData {
    const gameData = new MockGameData();
    (gameData as any).spriteFromPict = () => new PIXI.Sprite(PIXI.Texture.EMPTY);
    (gameData as any).spriteFromPictAsync = async () => new PIXI.Sprite(PIXI.Texture.EMPTY);
    (gameData as any).textureFromPict = () => PIXI.Texture.EMPTY;
    (gameData as any).textureFromPictAsync = async () => PIXI.Texture.EMPTY;
    return gameData;
}

describe('formatPrice million-credit zero-padding', () => {
    it('pads fractional million digits with leading zeros instead of shifting decimals', () => {
        expect(formatPrice(1_000_000)).toBe('1.000M cr');
        expect(formatPrice(1_050_000)).toBe('1.050M cr');
        expect(formatPrice(1_005_000)).toBe('1.005M cr');
        expect(formatPrice(1_234_567)).toBe('1.234M cr');
        expect(formatPrice(12_009_999)).toBe('12.009M cr');
        expect(formatPrice(950_000)).toBe('950,000 cr');
        expect(formatPrice(0)).toBe('0 cr');
    });
});

describe('ItemGrid navigation bounds', () => {
    it('clamps left() and up() from initial -1 strictly inside valid item indices', () => {
        const gameData = stubGameData();
        const makeItems = (n: number) =>
            Array.from({ length: n }, (_, i) => ({
                id: `item:${i}`,
                name: `Item ${i}`,
                desc: '',
                pict: '',
            }));

        const smallGrid = new ItemGrid(gameData as any, makeItems(3));
        smallGrid.left();
        expect(smallGrid.selectionIndex).toBe(2);
        expect(smallGrid.selection?.id).toBe('item:2');
        smallGrid.destroy();

        const smallGridUp = new ItemGrid(gameData as any, makeItems(3));
        smallGridUp.up();
        expect(smallGridUp.selectionIndex).toBe(2);
        expect(smallGridUp.selection?.id).toBe('item:2');
        smallGridUp.destroy();

        const largeGrid = new ItemGrid(gameData as any, makeItems(25));
        largeGrid.left();
        expect(largeGrid.selectionIndex).toBe(19);
        expect(largeGrid.selection?.id).toBe('item:19');
        largeGrid.destroy();

        const emptyGrid = new ItemGrid(gameData as any, []);
        expect(() => {
            emptyGrid.left();
            emptyGrid.right();
            emptyGrid.up();
            emptyGrid.down();
        }).not.toThrow();
        expect(emptyGrid.selectionIndex).toBe(-1);
        emptyGrid.destroy();
    });
});

describe('ClassicDialog keepOpen and DOM modal / text-entry keyboard guards', () => {
    it('keeps dialog open when keepOpen button is clicked and ignores window keys when DOM modal or text input is active', async () => {
        const originalWindow = (globalThis as any).window;
        const listeners: Record<string, ((e: any) => void)[]> = {};
        (globalThis as any).window = {
            addEventListener: (type: string, fn: (e: any) => void) => {
                (listeners[type] = listeners[type] || []).push(fn);
            },
            removeEventListener: (type: string, fn: (e: any) => void) => {
                listeners[type] = (listeners[type] || []).filter(l => l !== fn);
            },
            dispatchEvent: (e: any) => {
                listeners[e.type]?.forEach(fn => fn(e));
            },
        };

        try {
            const gameData = stubGameData();
            let refreshCount = 0;
            let doneCount = 0;
            const dialog = new ClassicDialog(gameData as any, EMPTY, {
                title: 'Directory Test',
                buttons: [
                    {
                        id: 'refresh',
                        label: 'Refresh',
                        width: 60,
                        position: { x: -40, y: 0 },
                        keepOpen: true,
                        action: () => { refreshCount++; },
                    },
                    {
                        id: 'done',
                        label: 'Done',
                        width: 60,
                        position: { x: 40, y: 0 },
                        isDefault: true,
                        isCancel: true,
                        action: () => { doneCount++; },
                    },
                ],
            });

            const showPromise = dialog.show(undefined);
            await new Promise(r => setTimeout(r, 0));
            expect(dialog.container.visible).toBeTrue();

            // Clicking keepOpen button runs action without closing dialog
            dialog.getButton('refresh')!.click.next(undefined);
            await new Promise(r => setTimeout(r, 0));
            expect(refreshCount).toBe(1);
            expect(dialog.container.visible).toBeTrue();

            // Enter inside an <input> must NOT dismiss ClassicDialog
            (globalThis as any).window.dispatchEvent({
                type: 'keydown',
                key: 'Enter',
                target: { tagName: 'INPUT' },
                preventDefault() {},
                stopPropagation() {},
            });
            await new Promise(r => setTimeout(r, 0));
            expect(doneCount).toBe(0);
            expect(dialog.container.visible).toBeTrue();

            // Escape while a DOM modal is open must NOT dismiss ClassicDialog
            domModalManager.open({ id: 'blocking-dom-modal' });
            try {
                (globalThis as any).window.dispatchEvent({
                    type: 'keydown',
                    key: 'Escape',
                    target: null,
                    preventDefault() {},
                    stopPropagation() {},
                    stopImmediatePropagation() {},
                });
                await new Promise(r => setTimeout(r, 0));
                expect(doneCount).toBe(0);
                expect(dialog.container.visible).toBeTrue();
            } finally {
                domModalManager.close('blocking-dom-modal');
            }

            // Now Escape closes the dialog cleanly
            (globalThis as any).window.dispatchEvent({
                type: 'keydown',
                key: 'Escape',
                target: null,
                preventDefault() {},
                stopPropagation() {},
                stopImmediatePropagation() {},
            });
            await showPromise;
            expect(doneCount).toBe(1);
            expect(dialog.container.visible).toBeFalse();
            dialog.destroy();
        } finally {
            (globalThis as any).window = originalWindow;
        }
    });
});

describe('HangarDialog pagination beyond 6 collectibles', () => {
    it('scrolls window cleanly to reveal items beyond index 5', async () => {
        const gameData = stubGameData();
        spyOn(PIXI.CanvasTextMetrics, 'measureText').and.returnValue({ width: 50, height: 12 } as any);

        const hangar = new HangarDialog(gameData as any, EMPTY);
        const planet = { ...getDefaultPlanetData(), id: 'nova:128', name: 'Earth', inhabited: true };
        hangar.setPlanetData(planet);

        const state = createInitialPlayerState();
        state.planetHangar = {
            'nova:128': {
                'Rare Item 1': 1,
                'Rare Item 2': 2,
                'Rare Item 3': 3,
                'Rare Item 4': 4,
                'Rare Item 5': 5,
                'Rare Item 6': 6,
                'Rare Item 7': 7,
                'Rare Item 8': 8,
            },
        };
        const ship = new Entity('ship').addComponent(PlayerStateComponent, state);
        (hangar as any).setInput(ship);
        (hangar as any).renderInventory();

        expect((hangar as any).entries.length).toBe(8);
        expect((hangar as any).scrollOffset).toBe(0);

        // Move down 7 times to reach item index 7 (beyond 6 visible rows)
        for (let i = 0; i < 7; i++) {
            (hangar as any).moveSelection(1);
        }
        expect((hangar as any).selectedIndex).toBe(7);
        expect((hangar as any).scrollOffset).toBe(2);
        hangar.destroy();
        expect(hangar.container.destroyed).toBeTrue();
    });

    it('merges aliased planet and commodity keys in summarizeAllPlanetHangars and applies ffa_mega station bonus over raw Planet cache', async () => {
        const gameData = stubGameData();
        spyOn(PIXI.CanvasTextMetrics, 'measureText').and.returnValue({ width: 50, height: 12 } as any);

        // 1. Alias planet bucket merging (`nova:128` empty + `128` populated, split stock, and aliased commodities)
        const mergedEmptyFirst = summarizeAllPlanetHangars(
            {
                'nova:128': {},
                '128': { 'Quantum Dust': 1, 'Exotic Matter': 1 },
            },
            'nova:128',
            id => (id === 'nova:128' || id === '128' ? 'Earth' : id),
        );
        expect(mergedEmptyFirst.length).toBe(1);
        expect(mergedEmptyFirst[0]!.planetId).toBe('nova:128');
        expect(mergedEmptyFirst[0]!.isCurrentPort).toBeTrue();
        expect(mergedEmptyFirst[0]!.totalTons).toBe(2);
        expect(mergedEmptyFirst[0]!.items.length).toBe(1);
        expect(mergedEmptyFirst[0]!.items[0]!.tons).toBe(2);
        expect(mergedEmptyFirst[0]!.readyDiscounts).toContain('Flagships, Cloak & Attunement');
        expect(mergedEmptyFirst[0]!.partialDiscounts).toEqual([]);

        const mergedSplit = summarizeAllPlanetHangars(
            {
                'nova:128': { 'Exotic Matter': 1 },
                '128': { 'Exotic Matter': 1, 'Salvage Core': 1 },
            },
            'nova:128',
            () => 'Earth',
        );
        expect(mergedSplit.length).toBe(1);
        expect(mergedSplit[0]!.totalTons).toBe(3);
        expect(mergedSplit[0]!.items.find(i => i.commodity === 'Exotic Matter')?.tons).toBe(2);
        expect(mergedSplit[0]!.items.find(i => i.commodity === 'Salvage Core')?.tons).toBe(1);

        // 2. Cached raw retail Europa (`nova:160`, NOT a station in retail flags) must STILL get +15% station bonus in ffa_mega,
        //    and must NOT get station bonus in story mode.
        const rawRetailEuropa = { ...getDefaultPlanetData(), id: 'nova:160', name: 'Europa', flags: 0x0400 };
        gameData.data.Planet.map.set('nova:160', rawRetailEuropa);
        await gameData.data.Planet.get('nova:160');

        const controlEvents = new Subject<any>();
        const hangar = new HangarDialog(gameData as any, controlEvents);
        const earth = { ...getDefaultPlanetData(), id: 'nova:128', name: 'Earth' };
        hangar.setPlanetData(earth);

        const state = createInitialPlayerState();
        state.gameMode = 'ffa_mega';
        state.credits = 485_000;
        state.lastLandedPlanet = 'nova:128';
        state.planetHangar = {
            'nova:128': { 'Metallic Hydrogen': 3, 'Superconducting Lattice': 2 },
            'nova:160': { 'Exotic Matter': 2 },
            'conquest:sol_mars': { 'Platinum-Group Metals': 2 },
            'conquest:dwarf_ceres': { 'Salvage Core': 3 },
            'conquest:moon_titan': { 'Helium-3 Isotope': 4 },
            'conquest:sol_venus': { 'Helium-3 Isotope': 2 },
        };
        const player = new Entity('pilot-ledger').addComponent(PlayerStateComponent, state);

        const showPromise = hangar.show(player);
        try {
            await new Promise(r => setTimeout(r, 15));

            expect(hangar.getViewMode()).toBe('local');
            expect((hangar as any).infoBtn.state).toBe('normal');
            expect((hangar as any).sellOneBtn.state).toBe('normal');
            expect((hangar as any).doneBtn.container.position.y).toBe(238);
            expect(((hangar as any).infoDialog as any).getButton('done')!.container.position.y).toBe(238);

            // Switch to All Ports Ledger via keyboard `right` control event
            controlEvents.next({ action: 'right', state: 'start' });
            expect(hangar.getViewMode()).toBe('ledger');
            expect((hangar as any).infoBtn.state).toBe('grey');
            expect((hangar as any).sellOneBtn.state).toBe('grey');
            expect((hangar as any).sellAllBtn.state).toBe('grey');
            expect((hangar as any).doneBtn.state).toBe('normal');
            expect((hangar as any).headerText.text).toContain('All Ports: 18t (6 hubs)');
            expect((hangar as any).statusText.text).toContain('Total Vault Value:');

            // Verify Europa row received +15% ffa_mega station bonus despite raw non-station Planet cache
            const europaRow = (hangar as any).ledgerRows.find((r: any) => r.planetId === 'nova:160');
            expect(europaRow).toBeDefined();
            const baseExoticValue = europaRow.items[0].basePrice * 2;
            expect(europaRow.estimatedCredits).toBe(Math.round(baseExoticValue * 1.15));

            // Keyboard `properties` (`I`) must be a no-op in ledger mode (does not open infoDialog)
            const openInfoSpy = spyOn((hangar as any).infoDialog, 'show').and.callThrough();
            controlEvents.next({ action: 'properties', state: 'start' });
            expect(openInfoSpy).not.toHaveBeenCalled();

            // Selling while in ledger mode must be a safe no-op
            const creditsBefore = state.credits;
            await (hangar as any).sellSelected(1);
            expect(state.credits).toBe(creditsBefore);

            // Ledger pagination across 6 hubs (HANGAR_LEDGER_PAGE_SIZE = 5)
            expect((hangar as any).ledgerScrollOffset).toBe(0);
            for (let i = 0; i < 5; i++) {
                controlEvents.next({ action: 'down', state: 'start' });
            }
            expect((hangar as any).ledgerSelectedIndex).toBe(5);
            expect((hangar as any).ledgerScrollOffset).toBe(1);

            // Busy guard must block selection/scroll/tab changes while a sale is in-flight
            (hangar as any).busy = true;
            controlEvents.next({ action: 'up', state: 'start' });
            controlEvents.next({ action: 'left', state: 'start' });
            (hangar as any).scrollLedgerBy(-1);
            expect((hangar as any).ledgerSelectedIndex).toBe(5);
            expect(hangar.getViewMode()).toBe('ledger');
            (hangar as any).busy = false;

            // Non-ffa_mega mode must NOT apply Mega station bonus to raw retail Europa
            state.gameMode = 'story';
            (hangar as any).renderInventory();
            const europaStoryRow = (hangar as any).ledgerRows.find((r: any) => r.planetId === 'nova:160');
            expect(europaStoryRow.estimatedCredits).toBe(baseExoticValue);

            // Empty ledger state renders cleanly
            state.planetHangar = {};
            (hangar as any).renderInventory();
            expect((hangar as any).ledgerRows.length).toBe(0);
            expect((hangar as any).statusText.text).toContain('No rare collectibles vaulted');

            // Switch back to This Port via keyboard `left` control event
            controlEvents.next({ action: 'left', state: 'start' });
            expect(hangar.getViewMode()).toBe('local');
        } finally {
            (hangar as any).done();
            await showPromise;
            hangar.destroy();
        }
        expect(hangar.container.destroyed).toBeTrue();
    });
});

describe('PlayerChatDialog wing label sync & cleanup', () => {
    it('switches wingButton label between Form Wing and Leave Wing based on wing membership', () => {
        const gameData = stubGameData();
        spyOn(PIXI.CanvasTextMetrics, 'measureText').and.returnValue({ width: 50, height: 12 } as any);

        const dialog = new PlayerChatDialog(gameData as any, EMPTY);
        const myState = createInitialPlayerState();
        myState.pilotName = 'Alpha';
        const peerState = createInitialPlayerState();
        peerState.pilotName = 'Bravo';

        const me = new Entity('me').addComponent(PlayerStateComponent, myState);
        const peer = new Entity('peer').addComponent(PlayerStateComponent, peerState);
        const world = new World('chat-wing-label-test');

        (dialog as any).setInput(me);
        dialog.setTarget({ peerUuid: 'peer-1', pilotName: 'Bravo', shipName: 'Shuttle' }, world, peer);
        expect((dialog as any).wingButton.text.text).toBe('Form Wing');

        myState.wingId = 'wing:shared';
        peerState.wingId = 'wing:shared';
        dialog.setTarget({ peerUuid: 'peer-1', pilotName: 'Bravo', shipName: 'Shuttle' }, world, peer);
        expect((dialog as any).wingButton.text.text).toBe('Leave Wing');

        dialog.destroy();
        expect(dialog.container.destroyed).toBeTrue();
    });
});

describe('Shipyard feedback & empty selection clearing', () => {
    it('shows clear feedback when ship is unaffordable and clears text on undefined selection', async () => {
        const gameData = stubGameData();
        spyOn(PIXI.CanvasTextMetrics, 'measureText').and.returnValue({ width: 50, height: 12 } as any);

        const planet = { ...getDefaultPlanetData(), id: 'nova:128', name: 'Earth', hasShipyard: true, techLevel: 10 };
        const shuttle = { ...getDefaultShipData(), id: 'nova:128', name: 'Shuttle', cost: 10_000, techLevel: 1, buyRandom: 100 };
        const cruiser = { ...getDefaultShipData(), id: 'nova:200', name: 'Cruiser', cost: 2_000_000, techLevel: 1, buyRandom: 100 };
        gameData.data.Ship.map.set(shuttle.id, shuttle);
        gameData.data.Ship.map.set(cruiser.id, cruiser);
        const baseIds = Object.getOwnPropertyDescriptor(Object.getPrototypeOf(gameData), 'ids')!.get!;
        Object.defineProperty(gameData, 'ids', {
            get: async () => ({ ...await baseIds.call(gameData), Ship: [cruiser.id] }),
        });

        const state = createInitialPlayerState();
        state.credits = 50_000;
        const ship = new Entity('ship')
            .addComponent(PlayerStateComponent, state)
            .addComponent(ShipDataComponent, shuttle)
            .addComponent(MultiplayerData, { owner: 'local' });

        const shipyard = new Shipyard(gameData as any, new Subject());
        shipyard.setPlanetData(planet);
        shipyard.setPlayerState(state);
        const showPromise = shipyard.show(ship);
        await new Promise(r => setTimeout(r, 20));

        await (shipyard as any).buyShip();
        expect((shipyard as any).text.feedback.text).toContain('Not enough credits');

        (shipyard as any).onItemSelected(undefined);
        expect((shipyard as any).text.description.text).toBe('');
        expect((shipyard as any).text.price.text).toBe('');
        expect((shipyard as any).text.feedback.text).toBe('');

        (shipyard as any).done();
        await showPromise;
        shipyard.destroy();
        expect(shipyard.container.destroyed).toBeTrue();
    });
});

describe('Retail PICT 8507 Pilot Directory, HireEscort, Gamble, and Comms regressions', () => {
    const BUTTON_CAPS = 26;
    const BUTTON_HEIGHT = 25;

    function boxesOverlap(
        a: { left: number; top: number; right: number; bottom: number },
        b: { left: number; top: number; right: number; bottom: number },
    ): boolean {
        return a.left < b.right && a.right > b.left && a.top < b.bottom && a.bottom > b.top;
    }

    it('hosts PlayerDirectoryDialog on retail PICT 8507 with non-overlapping buttons clear of the lower-left detail well', () => {
        expect(PLAYER_DIRECTORY_BACKGROUND).toBe('nova:8507');
        expect(PLAYER_DIRECTORY_LAYOUT.frame).toEqual(SHIP_INFO_FRAME);

        const detailRight = PLAYER_DIRECTORY_LAYOUT.detailWell.x + PLAYER_DIRECTORY_LAYOUT.detailWell.width;
        const gameData = stubGameData();
        const dialog = new PlayerDirectoryDialog(gameData as any, EMPTY);
        const ids = ['wingInvite', 'plot', 'refresh', 'done'] as const;
        const boxes = ids.map(id => {
            const btn = dialog.getButton(id)!;
            const hit = btn.container.hitArea as PIXI.Rectangle;
            return {
                id,
                left: btn.container.position.x,
                top: btn.container.position.y,
                right: btn.container.position.x + hit.width,
                bottom: btn.container.position.y + BUTTON_HEIGHT,
            };
        });

        for (let i = 0; i < boxes.length; i++) {
            const box = boxes[i]!;
            // All 4 buttons stay right of the lower-left well and inside PICT 8507
            expect(box.left).toBeGreaterThan(detailRight);
            expect(box.right).toBeLessThanOrEqual(SHIP_INFO_FRAME.width / 2);
            expect(box.bottom).toBeLessThanOrEqual(SHIP_INFO_FRAME.height / 2);
            for (let j = i + 1; j < boxes.length; j++) {
                expect(boxesOverlap(box, boxes[j]!)).toBeFalse();
            }
        }
        dialog.destroy();
    });

    it('renders escort ship pict in HireEscortDialog and keeps dialog open via keepOpen on Next/Hire', async () => {
        expect(HIRE_BACKGROUND).toBe('nova:8507');
        const gameData = stubGameData();
        const mockPictTex = { width: 200, height: 120 } as PIXI.Texture;
        (gameData as any).textureFromPictAsync = async (id: string) =>
            id === 'nova:5128' || id === 'nova:5129' ? mockPictTex : PIXI.Texture.EMPTY;

        const ship1 = { ...getDefaultShipData(), id: 'nova:128', name: 'Shuttle', pict: 'nova:5128' };
        const ship2 = { ...getDefaultShipData(), id: 'nova:129', name: 'Starbridge', pict: 'nova:5129' };
        gameData.data.Ship.map.set(ship1.id, ship1);
        gameData.data.Ship.map.set(ship2.id, ship2);

        const dialog = new HireEscortDialog(gameData as any, EMPTY);
        // Verify non-overlapping button positions on PICT 8507 lower-right metal deck
        const ordered = [
            HIRE_ESCORT_BUTTON_LAYOUT.next,
            HIRE_ESCORT_BUTTON_LAYOUT.hire,
            HIRE_ESCORT_BUTTON_LAYOUT.done,
        ];
        expect(ordered[0]!.x).toBeGreaterThan(-47);
        for (let i = 0; i < ordered.length; i++) {
            const right = ordered[i]!.x + ordered[i]!.width + BUTTON_CAPS;
            expect(right).toBeLessThanOrEqual(SHIP_INFO_FRAME.width / 2);
            if (i + 1 < ordered.length) {
                expect(right).toBeLessThan(ordered[i + 1]!.x);
            }
        }

        let hiredCount = 0;
        const showPromise = dialog.show({
            credits: 100_000,
            roster: [],
            candidates: [
                { id: 'nova:128', shipType: 'Shuttle', terms: { id: 'nova:128', shipId: 'nova:128', hirePrice: 10_000, dailyPay: 1_000 }, shields: 50, armor: 40, speed: 300, pictId: 'nova:5128' },
                { id: 'nova:129', shipType: 'Starbridge', terms: { id: 'nova:129', shipId: 'nova:129', hirePrice: 25_000, dailyPay: 2_500 }, shields: 200, armor: 150, speed: 450, pictId: 'nova:5129' },
            ],
            selectedCandidateIndex: 0,
            onHire: () => { hiredCount++; return true; },
        });
        await new Promise(r => setTimeout(r, 15));
        expect(dialog.container.visible).toBeTrue();
        expect(((dialog as any).pictContainer as PIXI.Container).children.length).toBe(1);

        // Next Wingman keeps dialog open (no recursive show()) and swaps ship pict
        dialog.getButton('next')!.click.next(undefined);
        await new Promise(r => setTimeout(r, 15));
        expect(dialog.container.visible).toBeTrue();
        expect(dialog.getTitleText().text).toContain('Starbridge');
        expect(((dialog as any).pictContainer as PIXI.Container).children.length).toBe(1);

        // Sign Contract keeps dialog open, deducts fee, and updates status
        dialog.getButton('hire')!.click.next(undefined);
        await new Promise(r => setTimeout(r, 15));
        expect(dialog.container.visible).toBeTrue();
        expect(hiredCount).toBe(1);
        expect((dialog as any).statusTextNode.text).toContain('Contract signed');

        // Done resolves cleanly
        dialog.getButton('done')!.click.next(undefined);
        const result = await showPromise;
        expect(result.credits).toBe(75_000);
        expect(dialog.container.visible).toBeFalse();
        dialog.destroy();
    });

    it('keeps GambleDialog open via keepOpen on Bet actions and updates credits in place', async () => {
        const gameData = stubGameData();
        const dialog = new GambleDialog(gameData as any, EMPTY);

        // Non-overlapping buttons on PICT 8515
        const ordered = [
            GAMBLE_BUTTON_LAYOUT.bet1000,
            GAMBLE_BUTTON_LAYOUT.bet5000,
            GAMBLE_BUTTON_LAYOUT.leave,
        ];
        for (let i = 0; i + 1 < ordered.length; i++) {
            expect(ordered[i]!.x + ordered[i]!.width + BUTTON_CAPS).toBeLessThan(ordered[i + 1]!.x);
        }

        const showPromise = dialog.show({
            credits: 10_000,
            lastWager: 0,
            lastResult: 'Place your wager.',
            totalWon: 0,
        });
        await new Promise(r => setTimeout(r, 10));
        expect(dialog.container.visible).toBeTrue();

        dialog.getButton('bet1000')!.click.next(undefined);
        await new Promise(r => setTimeout(r, 10));
        expect(dialog.container.visible).toBeTrue();
        expect((dialog as any).stateData.lastWager).toBe(1_000);

        dialog.getButton('leave')!.click.next(undefined);
        await showPromise;
        expect(dialog.container.visible).toBeFalse();
        dialog.destroy();
    });

    it('uses brushed steel scrollbar in Comms and keeps hostile Beg for Mercy clear of message text', () => {
        expect(COMMS_SCROLLBAR_THUMB_COLOR).toBe(0x8c929a);
        const gameData = stubGameData();
        const comms = new Comms(gameData as any, EMPTY);
        comms.setTarget({ name: 'Pirate Raider', relation: 'enemy', record: -50, hostile: true });
        (comms as any).openChannel();

        const mercyBtn = (comms as any).buttons.mercy;
        const closeBtn = (comms as any).buttons.close;
        const viewportHit = (comms as any).messageViewport.hitArea as PIXI.Rectangle;
        expect(mercyBtn.container.visible).toBeTrue();
        expect(viewportHit.y + viewportHit.height).toBeLessThanOrEqual(mercyBtn.container.position.y - 8);
        expect(mercyBtn.container.position.y + BUTTON_HEIGHT).toBeLessThan(closeBtn.container.position.y);
        comms.destroy();
    });

    it('updates Active Fleet live from undefined escorts in Bar.openHireEscort, reports failed onHire, skips redundant pict reloads, and cleans up unattached nodes on destroy', async () => {
        const gameData = stubGameData();
        const mockPictTex = { width: 200, height: 120 } as PIXI.Texture;
        const pictCalls: string[] = [];
        (gameData as any).textureFromPictAsync = async (id: string) => {
            pictCalls.push(id);
            return id === 'nova:5128' ? mockPictTex : PIXI.Texture.EMPTY;
        };

        const shuttle = {
            ...getDefaultShipData(),
            id: 'nova:128',
            name: 'Shuttle',
            cost: 20_000,
            hireRandom: 100,
            displayWeight: 10,
            pict: 'nova:5128',
        };
        const earth = { ...getDefaultPlanetData(), id: 'nova:128', name: 'Earth', techLevel: 10, inhabited: true };
        gameData.data.Ship.map.set(shuttle.id, shuttle);
        gameData.data.Planet.map.set(earth.id, earth);
        const baseIds = Object.getOwnPropertyDescriptor(Object.getPrototypeOf(gameData), 'ids')!.get!;
        Object.defineProperty(gameData, 'ids', {
            configurable: true,
            get: async () => ({ ...await baseIds.call(gameData), Ship: [shuttle.id], Planet: [earth.id] }),
        });

        const state = createInitialPlayerState();
        state.credits = 100_000;
        state.escorts = undefined; // Explicitly start undefined to verify live aliasing!
        const ship = new Entity('ship').addComponent(PlayerStateComponent, state);
        const bar = new Bar(gameData as any, 'nova:128', EMPTY);
        (bar as any).barOpen = true;
        (bar as any).setInput(ship);
        pictCalls.length = 0;

        const openPromise = (bar as any).openHireEscort();
        await new Promise(r => setTimeout(r, 20));
        const hireDialog: HireEscortDialog = (bar as any).hireDialog;
        expect(hireDialog.container.visible).toBeTrue();
        expect(pictCalls).toEqual(['nova:5128']);

        // Sign contract once: Active Fleet text updates live from 0 -> 1 AND pict is not reloaded
        hireDialog.getButton('hire')!.click.next(undefined);
        await new Promise(r => setTimeout(r, 15));
        expect(ship.components.get(PlayerStateComponent)?.escorts?.length).toBe(1);
        const termsTexts = ((hireDialog as any).termsContainer as PIXI.Container).children
            .filter((c): c is PIXI.Text => c instanceof PIXI.Text)
            .map(t => t.text);
        expect(termsTexts).toContain(`1 / ${MAXIMUM_ESCORTS} escorts`);
        expect(pictCalls).toEqual(['nova:5128']);

        hireDialog.getButton('done')!.click.next(undefined);
        await openPromise;
        bar.destroy();

        // Rejected onHire must populate statusMessage, and destroy-before-show cleans up unattached nodes
        const rejectedDialog = new HireEscortDialog(gameData as any, EMPTY);
        const rejectPromise = rejectedDialog.show({
            credits: 100_000,
            roster: [],
            candidates: [
                { id: 'nova:128', shipType: 'Shuttle', terms: { id: 'nova:128', shipId: 'nova:128', hirePrice: 10_000, dailyPay: 1_000 }, shields: 50, armor: 40, speed: 300, pictId: 'nova:5128' },
            ],
            selectedCandidateIndex: 0,
            onHire: () => false,
        });
        await new Promise(r => setTimeout(r, 15));
        rejectedDialog.getButton('hire')!.click.next(undefined);
        await new Promise(r => setTimeout(r, 10));
        expect((rejectedDialog as any).statusTextNode.text).toContain('Unable to sign contract');
        rejectedDialog.getButton('done')!.click.next(undefined);
        await rejectPromise;
        rejectedDialog.destroy();

        const neverShownHire = new HireEscortDialog(gameData as any, EMPTY);
        neverShownHire.destroy();
        expect(((neverShownHire as any).pictContainer as PIXI.Container).destroyed).toBeTrue();

        const neverShownGamble = new GambleDialog(gameData as any, EMPTY);
        neverShownGamble.destroy();
        expect(((neverShownGamble as any).statsContainer as PIXI.Container).destroyed).toBeTrue();
    });

    it('handles HTTP 500, out-of-order refreshes, destroy-while-refreshing, and plot validation cleanly in PlayerDirectoryDialog', async () => {
        const gameData = stubGameData();
        const prevFetch = globalThis.fetch;

        try {
            // 1) HTTP 500 surfaces an error message instead of hanging on 'Fetching active transponders...'
            const dialog = new PlayerDirectoryDialog(gameData as any, EMPTY);
            (globalThis as { fetch?: typeof fetch }).fetch = (async () => ({
                ok: false,
                status: 500,
                json: async () => [],
            }) as unknown as Response) as typeof fetch;
            await dialog.refresh();
            expect((dialog as any).emptyMessageText.visible).toBeTrue();
            expect((dialog as any).emptyMessageText.text).toBe('Unable to reach galaxy transponder relay.');

            // 2) Out-of-order refresh: slower first request must NOT overwrite faster second request
            let resolveFirst!: (v: Response) => void;
            let resolveSecond!: (v: Response) => void;
            let callNum = 0;
            (globalThis as { fetch?: typeof fetch }).fetch = (() => {
                callNum++;
                if (callNum === 1) {
                    return new Promise<Response>(r => { resolveFirst = r; });
                }
                return new Promise<Response>(r => { resolveSecond = r; });
            }) as typeof fetch;

            const firstRefresh = dialog.refresh();
            const secondRefresh = dialog.refresh();
            resolveSecond({
                ok: true,
                status: 200,
                json: async () => [{
                    pilotId: 'newest',
                    pilotName: 'Newest Pilot',
                    shipName: 'Valkyrie',
                    shipId: 'nova:137',
                    currentSystem: 'nova:130',
                    kills: 5,
                    credits: 10_000,
                    isOnline: true,
                    gameMode: 'story',
                }],
            } as unknown as Response);
            await secondRefresh;
            expect(dialog.getSelectedRow()?.entry.pilotId).toBe('newest');

            resolveFirst({
                ok: true,
                status: 200,
                json: async () => [{
                    pilotId: 'stale',
                    pilotName: 'Stale Pilot',
                    shipName: 'Shuttle',
                    shipId: 'nova:128',
                    currentSystem: 'nova:130',
                    kills: 0,
                    credits: 1_000,
                    isOnline: true,
                    gameMode: 'story',
                }],
            } as unknown as Response);
            await firstRefresh;
            expect(dialog.getSelectedRow()?.entry.pilotId).toBe('newest');

            // 3) Plot button stays disabled & keeps dialog open on self-selection validation failure
            dialog.setContext({ myPilotId: 'newest' });
            (dialog as any).updateSummaryAndDetail();
            expect(dialog.getButton('plot')!.state).toBe('grey');

            const showPromise = dialog.show(undefined);
            await new Promise(r => setTimeout(r, 10));
            dialog.getButton('plot')!.click.next(undefined);
            await new Promise(r => setTimeout(r, 10));
            expect(dialog.container.visible).toBeTrue();
            expect((dialog as any).statusText.text).toContain('cannot plot a course to yourself');
            dialog.getButton('done')!.click.next(undefined);
            await showPromise;

            // 4) Destroy while a refresh is in flight must never throw and must clean up detached nodes
            let resolveInFlight!: (v: Response) => void;
            (globalThis as { fetch?: typeof fetch }).fetch = (() =>
                new Promise<Response>(r => { resolveInFlight = r; })) as typeof fetch;
            const neverShownDir = new PlayerDirectoryDialog(gameData as any, EMPTY);
            const pendingRefresh = neverShownDir.refresh();
            neverShownDir.destroy();
            expect(((neverShownDir as any).rowsContainer as PIXI.Container).destroyed).toBeTrue();
            expect(((neverShownDir as any).headerText as PIXI.Text).destroyed).toBeTrue();
            resolveInFlight({
                ok: true,
                status: 200,
                json: async () => [{
                    pilotId: 'late',
                    pilotName: 'Late Pilot',
                    shipName: 'Shuttle',
                    shipId: 'nova:128',
                    currentSystem: 'nova:130',
                    kills: 0,
                    credits: 1_000,
                    isOnline: true,
                    gameMode: 'story',
                }],
            } as unknown as Response);
            await expectAsync(pendingRefresh).toBeResolved();
            dialog.destroy();
        } finally {
            globalThis.fetch = prevFetch;
        }
    });

    it('shows escort Cargo Hold in HireEscortDialog and increases cargoCapacity on both offline and server-authoritative hires', async () => {
        const gameData = stubGameData();
        (gameData as any).textureFromPictAsync = async () => PIXI.Texture.EMPTY;

        const shuttle = {
            ...getDefaultShipData(),
            id: 'nova:128',
            name: 'Shuttle',
            cargoCapacity: 10,
            cost: 10_000,
            hireRandom: 0,
            displayWeight: 1,
            pict: 'nova:5128',
        };
        const cargoDrone = {
            ...getDefaultShipData(),
            id: 'nova:130',
            name: 'Cargo Drone',
            cargoCapacity: 10,
            cost: 2_000,
            hireRandom: 100,
            displayWeight: 2,
            pict: 'nova:5130',
        };
        const earth = { ...getDefaultPlanetData(), id: 'nova:128', name: 'Earth', techLevel: 10, inhabited: true, hasBar: true };
        gameData.data.Ship.map.set(shuttle.id, shuttle);
        gameData.data.Ship.map.set(cargoDrone.id, cargoDrone);
        gameData.data.Planet.map.set(earth.id, earth);
        const baseIds = Object.getOwnPropertyDescriptor(Object.getPrototypeOf(gameData), 'ids')!.get!;
        Object.defineProperty(gameData, 'ids', {
            configurable: true,
            get: async () => ({ ...await baseIds.call(gameData), Ship: [shuttle.id, cargoDrone.id], Planet: [earth.id] }),
        });

        // 1) Offline fallback updates cargoCapacity (10 -> 20) and renders "+10 tons" in specs column
        const offlineState = createInitialPlayerState();
        offlineState.shipId = shuttle.id;
        offlineState.cargoCapacity = 10;
        offlineState.credits = 50_000;
        const offlineShip = new Entity('offline-ship').addComponent(PlayerStateComponent, offlineState);
        const bar = new Bar(gameData as any, earth.id, EMPTY);
        (bar as any).barOpen = true;
        (bar as any).setInput(offlineShip);

        const offlineOpen = (bar as any).openHireEscort();
        await new Promise(r => setTimeout(r, 20));
        const hireDialog: HireEscortDialog = (bar as any).hireDialog;
        const specTexts = ((hireDialog as any).specsContainer as PIXI.Container).children
            .filter((c): c is PIXI.Text => c instanceof PIXI.Text)
            .map(t => t.text);
        expect(specTexts).toContain('Cargo Hold:');
        expect(specTexts).toContain('+10 tons');

        hireDialog.getButton('hire')!.click.next(undefined);
        await new Promise(r => setTimeout(r, 20));
        expect(offlineState.escorts?.length).toBe(1);
        expect(offlineState.cargoCapacity).toBe(20);
        expect((hireDialog as any).statusTextNode.text).toContain('+10 tons cargo');

        hireDialog.getButton('done')!.click.next(undefined);
        await offlineOpen;

        // 2) Online multiplayer path routes through /player/combat/shop action='hire_escort' and updates cargoCapacity & roster live
        const prevFetch = globalThis.fetch;
        const requests: Array<{ action?: string; item?: string }> = [];
        try {
            (globalThis as { fetch?: typeof fetch }).fetch = (async (_url: RequestInfo | URL, init?: RequestInit) => {
                const body = JSON.parse(String(init?.body ?? '{}'));
                requests.push({ action: body.action, item: body.item });
                return {
                    ok: true,
                    status: 200,
                    json: async () => ({
                        balance: { shipId: shuttle.id, fuel: 300, ammo: {}, revision: 2 },
                        credits: 49_000,
                        landed: earth.id,
                        escorts: [{ id: 'nova:130:server', shipId: cargoDrone.id, dailyPay: 100 }],
                        cargoCapacity: 20,
                    }),
                } as unknown as Response;
            }) as typeof fetch;

            const onlineState = createInitialPlayerState();
            onlineState.gameMode = 'ffa_mega';
            onlineState.shipId = shuttle.id;
            onlineState.cargoCapacity = 10;
            onlineState.credits = 50_000;
            onlineState.combatResources = { shipId: shuttle.id, fuel: 300, ammo: {}, revision: 1 };
            const onlineShip = new Entity('online-ship').addComponent(PlayerStateComponent, onlineState);
            (bar as any).setInput(onlineShip);

            const onlineOpen = (bar as any).openHireEscort();
            await new Promise(r => setTimeout(r, 20));
            hireDialog.getButton('hire')!.click.next(undefined);
            await new Promise(r => setTimeout(r, 20));

            expect(requests).toEqual([{ action: 'hire_escort', item: cargoDrone.id }]);
            expect(onlineState.credits).toBe(49_000);
            expect(onlineState.cargoCapacity).toBe(20);
            expect(onlineState.escorts).toEqual([{ id: 'nova:130:server', shipId: cargoDrone.id, dailyPay: 100 }]);
            const termsTexts = ((hireDialog as any).termsContainer as PIXI.Container).children
                .filter((c): c is PIXI.Text => c instanceof PIXI.Text)
                .map(t => t.text);
            expect(termsTexts).toContain(`1 / ${MAXIMUM_ESCORTS} escorts`);

            hireDialog.getButton('done')!.click.next(undefined);
            await onlineOpen;
        } finally {
            globalThis.fetch = prevFetch;
            bar.destroy();
        }
    });
});
