import 'jasmine';
import * as PIXI from 'pixi.js';
import { EMPTY } from 'rxjs';
import { MockGameData } from 'novadatainterface/MockGameData';
import { ShipData } from 'novadatainterface/ShipData';
import { domModalManager } from '../ui/dom_modal_manager';
import { ItemGrid } from './item_grid';
import { SHIP_INFO_LAYOUT } from './ship_info_layout';
import { Shipyard } from './shipyard';
import { sampleShipForInfoTests } from './shipyard_info_content';
import {
    SHIPYARD_INFO_BUTTON_LAYOUT,
    ShipyardInfoDialog,
} from './shipyard_info_dialog';

function stubGameData(
    options?: {
        onPict?: (pictId: string) => Promise<PIXI.Sprite>;
        onTexturePreload?: (pictId: string) => void;
    },
): MockGameData {
    const gameData = new MockGameData();
    (gameData as any).spriteFromPict = () => new PIXI.Sprite(PIXI.Texture.EMPTY);
    (gameData as any).spriteFromPictAsync = options?.onPict
        ?? (async () => new PIXI.Sprite(PIXI.Texture.EMPTY));
    (gameData as any).textureFromPict = () => PIXI.Texture.EMPTY;
    (gameData as any).textureFromPictAsync = async (pictId: string) => {
        options?.onTexturePreload?.(pictId);
        return PIXI.Texture.EMPTY;
    };
    return gameData;
}

function installFakeWindow() {
    const originalWindow = (globalThis as any).window;
    const listeners: Record<string, ((e: any) => void)[]> = {};
    const fakeWindow = {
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
    (globalThis as any).window = fakeWindow;
    return {
        listeners,
        dispatchKeydown(overrides: Record<string, unknown>) {
            let prevented = false;
            let stopped = false;
            fakeWindow.dispatchEvent({
                type: 'keydown',
                altKey: false,
                ctrlKey: false,
                metaKey: false,
                target: null,
                preventDefault: () => { prevented = true; },
                stopPropagation: () => { stopped = true; },
                ...overrides,
            });
            return { prevented, stopped };
        },
        restore() {
            (globalThis as any).window = originalWindow;
        },
    };
}

describe('ShipyardInfoDialog button geometry and ship cycling', () => {
    it('places prev, counter, next, and done strictly inside PICT 8507 lower-right steel deck without overlap', () => {
        const deck = SHIP_INFO_LAYOUT.buttonDeck;
        const BUTTON_CAPS = 26;
        const BUTTON_HEIGHT = 25;

        const rectOf = (btn: { x: number; y: number; width: number }) => ({
            left: btn.x,
            right: btn.x + btn.width + BUTTON_CAPS,
            top: btn.y,
            bottom: btn.y + BUTTON_HEIGHT,
        });

        const prev = rectOf(SHIPYARD_INFO_BUTTON_LAYOUT.prev);
        const next = rectOf(SHIPYARD_INFO_BUTTON_LAYOUT.next);
        const done = rectOf(SHIPYARD_INFO_BUTTON_LAYOUT.done);
        const counter = SHIPYARD_INFO_BUTTON_LAYOUT.counter;

        for (const r of [prev, next, done]) {
            expect(r.left).toBeGreaterThanOrEqual(deck.x);
            expect(r.right).toBeLessThanOrEqual(deck.x + deck.width);
            expect(r.top).toBeGreaterThanOrEqual(deck.y);
            expect(r.bottom).toBeLessThanOrEqual(deck.y + deck.height);
        }

        // Strict left-to-right non-overlapping order: prev < counter < next < done
        expect(prev.right).toBeLessThan(counter.x);
        expect(counter.x).toBeLessThan(next.left);
        expect(next.right).toBeLessThan(done.left);
        expect(counter.y).toBeGreaterThan(deck.y);
        expect(counter.y).toBeLessThan(deck.y + deck.height);
    });

    it('cycles ships via < / > buttons and ArrowLeft / ArrowRight with wrap-around, updating counter and onSelectShip', async () => {
        const fakeWin = installFakeWindow();
        try {
            const shuttle = sampleShipForInfoTests({ id: 'nova:128', name: 'Shuttle', longName: 'Shuttle' });
            const dragon = sampleShipForInfoTests({ id: 'nova:200', name: 'Dragon', longName: 'Dragon' });
            const sprite = sampleShipForInfoTests({ id: 'nova:201', name: 'Sprite', longName: 'Sprite' });
            const ships: ShipData[] = [shuttle, dragon, sprite];
            const selectedLog: Array<{ id: string; index: number }> = [];

            const dialog = new ShipyardInfoDialog(stubGameData() as any, EMPTY);
            const showPromise = dialog.show(dragon, {
                ships,
                onSelectShip: (ship, index) => selectedLog.push({ id: ship.id, index }),
            });
            await new Promise(r => setTimeout(r, 0));

            // External mutation of caller's ships array must not affect snapshotted dialog list
            ships.length = 0;

            expect(dialog.getTitleText().text).toBe('Dragon');
            expect(dialog.getCounterText().text).toBe('2 / 3');
            expect(dialog.getButton('prev')?.state).toBe('normal');
            expect(dialog.getButton('next')?.state).toBe('normal');

            // Click Next (>) -> Dragon (1) -> Sprite (2)
            dialog.getButton('next')!.click.next(undefined);
            await new Promise(r => setTimeout(r, 0));
            expect(dialog.getTitleText().text).toBe('Sprite');
            expect(dialog.getCounterText().text).toBe('3 / 3');

            // Click Next (>) wraps -> Shuttle (0)
            dialog.getButton('next')!.click.next(undefined);
            await new Promise(r => setTimeout(r, 0));
            expect(dialog.getTitleText().text).toBe('Shuttle');
            expect(dialog.getCounterText().text).toBe('1 / 3');

            // Click Prev (<) wraps back -> Sprite (2)
            dialog.getButton('prev')!.click.next(undefined);
            await new Promise(r => setTimeout(r, 0));
            expect(dialog.getTitleText().text).toBe('Sprite');
            expect(dialog.getCounterText().text).toBe('3 / 3');

            // Keyboard ArrowLeft -> Dragon (1)
            const leftEvt = fakeWin.dispatchKeydown({ key: 'ArrowLeft', code: 'ArrowLeft' });
            expect(leftEvt.prevented).toBeTrue();
            expect(leftEvt.stopped).toBeTrue();
            await new Promise(r => setTimeout(r, 0));
            expect(dialog.getTitleText().text).toBe('Dragon');
            expect(dialog.getCounterText().text).toBe('2 / 3');

            // Keyboard ArrowRight -> Sprite (2)
            const rightEvt = fakeWin.dispatchKeydown({ key: 'ArrowRight', code: 'ArrowRight' });
            expect(rightEvt.prevented).toBeTrue();
            expect(rightEvt.stopped).toBeTrue();
            await new Promise(r => setTimeout(r, 0));
            expect(dialog.getTitleText().text).toBe('Sprite');
            expect(dialog.getCounterText().text).toBe('3 / 3');

            expect(selectedLog).toEqual([
                { id: 'nova:201', index: 2 },
                { id: 'nova:128', index: 0 },
                { id: 'nova:201', index: 2 },
                { id: 'nova:200', index: 1 },
                { id: 'nova:201', index: 2 },
            ]);

            // Clicking Done resolves show() with the currently viewed ship (Sprite)
            dialog.getButton('done')!.click.next(undefined);
            const finalShip = await showPromise;
            expect(finalShip.id).toBe('nova:201');
            expect(fakeWin.listeners.keydown?.length ?? 0).toBe(0);
            dialog.destroy();
        } finally {
            fakeWin.restore();
        }
    });

    it('ignores modifier shortcuts, text-entry targets, and DOM-blocked states on ArrowLeft / ArrowRight', async () => {
        const fakeWin = installFakeWindow();
        try {
            const shuttle = sampleShipForInfoTests({ id: 'nova:128', name: 'Shuttle', longName: 'Shuttle' });
            const dragon = sampleShipForInfoTests({ id: 'nova:200', name: 'Dragon', longName: 'Dragon' });
            const selectedIds: string[] = [];

            const dialog = new ShipyardInfoDialog(stubGameData() as any, EMPTY);
            const showPromise = dialog.show(shuttle, {
                ships: [shuttle, dragon],
                onSelectShip: (ship) => selectedIds.push(ship.id),
            });
            await new Promise(r => setTimeout(r, 0));

            // Browser / OS modifier shortcuts must pass through untouched
            for (const mod of [{ metaKey: true }, { altKey: true }, { ctrlKey: true }]) {
                const evt = fakeWin.dispatchKeydown({ key: 'ArrowRight', code: 'ArrowRight', ...mod });
                expect(evt.prevented).toBeFalse();
                expect(evt.stopped).toBeFalse();
            }

            // Text input focus must not cycle ships
            const inputEvt = fakeWin.dispatchKeydown({
                key: 'ArrowRight',
                code: 'ArrowRight',
                target: { tagName: 'INPUT' },
            });
            expect(inputEvt.prevented).toBeFalse();

            // Active DOM modal blocking flight keys must not cycle ships
            domModalManager.open({
                id: 'test-modal-block',
                blockFlightKeys: true,
            });
            try {
                fakeWin.dispatchKeydown({ key: 'ArrowRight', code: 'ArrowRight' });
            } finally {
                domModalManager.close('test-modal-block');
            }

            expect(dialog.getTitleText().text).toBe('Shuttle');
            expect(dialog.getCounterText().text).toBe('1 / 2');
            expect(selectedIds).toEqual([]);

            dialog.getButton('done')!.click.next(undefined);
            expect((await showPromise).id).toBe('nova:128');
            dialog.destroy();
        } finally {
            fakeWin.restore();
        }
    });

    it('disables < and > buttons and treats arrows/clicks as no-ops when only one ship is available', async () => {
        const fakeWin = installFakeWindow();
        try {
            const shuttle = sampleShipForInfoTests({ id: 'nova:128', name: 'Shuttle', longName: 'Shuttle' });
            const selectedIds: string[] = [];
            const dialog = new ShipyardInfoDialog(stubGameData() as any, EMPTY);
            const showPromise = dialog.show(shuttle, {
                ships: [shuttle],
                onSelectShip: (ship) => selectedIds.push(ship.id),
            });
            await new Promise(r => setTimeout(r, 0));

            expect(dialog.getButton('prev')?.state).toBe('grey');
            expect(dialog.getButton('next')?.state).toBe('grey');
            expect(dialog.getCounterText().text).toBe('1 / 1');

            dialog.getButton('prev')!.click.next(undefined);
            dialog.getButton('next')!.click.next(undefined);
            fakeWin.dispatchKeydown({ key: 'ArrowLeft', code: 'ArrowLeft' });
            fakeWin.dispatchKeydown({ key: 'ArrowRight', code: 'ArrowRight' });
            await new Promise(r => setTimeout(r, 0));

            expect(dialog.getTitleText().text).toBe('Shuttle');
            expect(dialog.getCounterText().text).toBe('1 / 1');
            expect(selectedIds).toEqual([]);

            dialog.getButton('done')!.click.next(undefined);
            expect((await showPromise).id).toBe('nova:128');
            dialog.destroy();
        } finally {
            fakeWin.restore();
        }
    });

    it('prepends input when absent from context.ships and deduplicates adjacent preloads for 2-ship lists', async () => {
        const preloaded: string[] = [];
        const shipA = sampleShipForInfoTests({ id: 'nova:1', name: 'Alpha', longName: 'Alpha', infoPict: 'pict:A' });
        const shipB = sampleShipForInfoTests({ id: 'nova:2', name: 'Beta', longName: 'Beta', infoPict: 'pict:B' });

        const dialog = new ShipyardInfoDialog(stubGameData({
            onTexturePreload: (pictId) => preloaded.push(pictId),
        }) as any, EMPTY);

        // Input shipA is not in context.ships ([shipB]) -> falls back to [shipA, shipB]
        const showPromise = dialog.show(shipA, { ships: [shipB] });
        await new Promise(r => setTimeout(r, 0));

        expect(dialog.getTitleText().text).toBe('Alpha');
        expect(dialog.getCounterText().text).toBe('1 / 2');
        // With 2 ships, prev and next both point to shipB; preload must deduplicate to 1 call.
        expect(preloaded.filter(id => id.startsWith('pict:'))).toEqual(['pict:B']);

        dialog.getButton('next')!.click.next(undefined);
        await new Promise(r => setTimeout(r, 0));
        expect(dialog.getTitleText().text).toBe('Beta');
        expect(dialog.getCounterText().text).toBe('2 / 2');

        dialog.getButton('done')!.click.next(undefined);
        expect((await showPromise).id).toBe('nova:2');
        dialog.destroy();
    });

    it('discards stale async artwork renders when cycling rapidly or closing while an async load is in flight', async () => {
        const resolvers = new Map<string, (sprite: PIXI.Sprite) => void>();
        const gameData = stubGameData({
            onPict: (pictId) => new Promise(resolve => {
                resolvers.set(pictId, resolve);
            }),
        });

        const shipA = sampleShipForInfoTests({ id: 'nova:1', name: 'Alpha', longName: 'Alpha', infoPict: 'pict:A' });
        const shipB = sampleShipForInfoTests({ id: 'nova:2', name: 'Beta', longName: 'Beta', infoPict: 'pict:B' });
        const shipC = sampleShipForInfoTests({ id: 'nova:3', name: 'Gamma', longName: 'Gamma', infoPict: 'pict:C' });

        const dialog = new ShipyardInfoDialog(gameData as any, EMPTY);
        const showPromise = dialog.show(shipA, { ships: [shipA, shipB, shipC] });
        await new Promise(r => setTimeout(r, 0));
        const spriteA = new PIXI.Sprite(PIXI.Texture.EMPTY);
        resolvers.get('pict:A')?.(spriteA);
        await new Promise(r => setTimeout(r, 0));

        // Step rapidly to shipB then shipC before pict:B resolves
        dialog.getButton('next')!.click.next(undefined);
        dialog.getButton('next')!.click.next(undefined);

        const spriteC = new PIXI.Sprite(PIXI.Texture.EMPTY);
        const spriteB = new PIXI.Sprite(PIXI.Texture.EMPTY);
        resolvers.get('pict:C')?.(spriteC);
        await new Promise(r => setTimeout(r, 0));
        resolvers.get('pict:B')?.(spriteB);
        await new Promise(r => setTimeout(r, 0));

        // Stale spriteB must be destroyed, while latest spriteC stays alive
        expect(spriteB.destroyed).toBeTrue();
        expect(spriteC.destroyed).toBeFalse();
        expect(dialog.getTitleText().text).toBe('Gamma');

        // Step back to shipA (starts a fresh pending load for pict:A) then close BEFORE it resolves
        resolvers.delete('pict:A');
        dialog.getButton('next')!.click.next(undefined);
        dialog.getButton('done')!.click.next(undefined);
        expect((await showPromise).id).toBe('nova:1');

        const lateSpriteA = new PIXI.Sprite(PIXI.Texture.EMPTY);
        resolvers.get('pict:A')?.(lateSpriteA);
        await new Promise(r => setTimeout(r, 0));
        expect(lateSpriteA.destroyed).toBeTrue();

        dialog.destroy();
    });

    it('returns a defensive copy from ItemGrid.allItems', () => {
        const shipA = sampleShipForInfoTests({ id: 'nova:1', name: 'Alpha', longName: 'Alpha' });
        const shipB = sampleShipForInfoTests({ id: 'nova:2', name: 'Beta', longName: 'Beta' });
        const grid = new ItemGrid<ShipData>(stubGameData() as any, [shipA, shipB]);

        const copy = grid.allItems as ShipData[];
        expect(copy.map(s => s.id)).toEqual(['nova:1', 'nova:2']);
        copy.pop();
        expect(grid.itemCount).toBe(2);
        expect(grid.allItems.map(s => s.id)).toEqual(['nova:1', 'nova:2']);
        grid.destroy();
    });

    it('guards Shipyard.showInfo() against concurrent double-clicks while info dialog is opening', async () => {
        const resolvers: Array<() => void> = [];
        let showCallCount = 0;

        const gameData = stubGameData();
        const shipyard = new Shipyard(gameData as any, EMPTY);
        await (shipyard as any).buildPromise;
        const shipA = sampleShipForInfoTests({ id: 'nova:1', name: 'Alpha', longName: 'Alpha' });
        const grid = new ItemGrid<ShipData>(gameData as any, [shipA]);
        grid.selectionIndex = 0;
        (shipyard as any).itemGrid = grid;

        const infoDialog = (shipyard as any).infoDialog as ShipyardInfoDialog;
        spyOn(infoDialog, 'show').and.callFake(async (ship: ShipData) => {
            showCallCount++;
            await new Promise<void>(resolve => { resolvers.push(resolve); });
            return ship;
        });

        const first = (shipyard as any).showInfo();
        const second = (shipyard as any).showInfo();
        expect(showCallCount).toBe(1);

        resolvers[0]?.();
        await Promise.all([first, second]);

        // After dismissal, opening Info again is allowed
        const third = (shipyard as any).showInfo();
        expect(showCallCount).toBe(2);
        resolvers[1]?.();
        await third;

        grid.destroy();
        shipyard.destroy();
    });
});
