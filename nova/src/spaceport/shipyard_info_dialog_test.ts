import 'jasmine';
import * as PIXI from 'pixi.js';
import { EMPTY } from 'rxjs';
import { MockGameData } from 'novadatainterface/MockGameData';
import { ShipData } from 'novadatainterface/ShipData';
import { SHIP_INFO_LAYOUT } from './ship_info_layout';
import { sampleShipForInfoTests } from './shipyard_info_content';
import {
    SHIPYARD_INFO_BUTTON_LAYOUT,
    ShipyardInfoDialog,
} from './shipyard_info_dialog';

function stubGameData(
    onPict?: (pictId: string) => Promise<PIXI.Sprite>,
): MockGameData {
    const gameData = new MockGameData();
    (gameData as any).spriteFromPict = () => new PIXI.Sprite(PIXI.Texture.EMPTY);
    (gameData as any).spriteFromPictAsync = onPict
        ?? (async () => new PIXI.Sprite(PIXI.Texture.EMPTY));
    (gameData as any).textureFromPict = () => PIXI.Texture.EMPTY;
    (gameData as any).textureFromPictAsync = async () => PIXI.Texture.EMPTY;
    return gameData;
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

    it('cycles ships via < / > buttons and ArrowLeft / ArrowRight with wrap-around, syncing onSelectShip and resolving to final ship', async () => {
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

            expect(dialog.getTitleText().text).toBe('Dragon');
            expect(dialog.getButton('prev')?.state).toBe('normal');
            expect(dialog.getButton('next')?.state).toBe('normal');

            // Click Next (>) -> Dragon (1) -> Sprite (2)
            dialog.getButton('next')!.click.next(undefined);
            await new Promise(r => setTimeout(r, 0));
            expect(dialog.getTitleText().text).toBe('Sprite');

            // Click Next (>) wraps -> Shuttle (0)
            dialog.getButton('next')!.click.next(undefined);
            await new Promise(r => setTimeout(r, 0));
            expect(dialog.getTitleText().text).toBe('Shuttle');

            // Click Prev (<) wraps back -> Sprite (2)
            dialog.getButton('prev')!.click.next(undefined);
            await new Promise(r => setTimeout(r, 0));
            expect(dialog.getTitleText().text).toBe('Sprite');

            // Keyboard ArrowLeft -> Dragon (1)
            (globalThis as any).window.dispatchEvent({
                type: 'keydown',
                key: 'ArrowLeft',
                code: 'ArrowLeft',
                preventDefault: () => {},
                stopPropagation: () => {},
            });
            await new Promise(r => setTimeout(r, 0));
            expect(dialog.getTitleText().text).toBe('Dragon');

            // Keyboard ArrowRight -> Sprite (2)
            (globalThis as any).window.dispatchEvent({
                type: 'keydown',
                key: 'ArrowRight',
                code: 'ArrowRight',
                preventDefault: () => {},
                stopPropagation: () => {},
            });
            await new Promise(r => setTimeout(r, 0));
            expect(dialog.getTitleText().text).toBe('Sprite');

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
            expect(listeners.keydown?.length ?? 0).toBe(0);
            dialog.destroy();
        } finally {
            (globalThis as any).window = originalWindow;
        }
    });

    it('disables < and > buttons cleanly when only one ship is available', async () => {
        const shuttle = sampleShipForInfoTests({ id: 'nova:128', name: 'Shuttle', longName: 'Shuttle' });
        const dialog = new ShipyardInfoDialog(stubGameData() as any, EMPTY);
        const showPromise = dialog.show(shuttle, { ships: [shuttle] });
        await new Promise(r => setTimeout(r, 0));

        expect(dialog.getButton('prev')?.state).toBe('grey');
        expect(dialog.getButton('next')?.state).toBe('grey');

        dialog.getButton('done')!.click.next(undefined);
        expect((await showPromise).id).toBe('nova:128');
        dialog.destroy();
    });

    it('discards stale async artwork renders when cycling rapidly between ships', async () => {
        const resolvers = new Map<string, (sprite: PIXI.Sprite) => void>();
        const gameData = stubGameData((pictId) => new Promise(resolve => {
            resolvers.set(pictId, resolve);
        }));

        const shipA = sampleShipForInfoTests({ id: 'nova:1', name: 'Alpha', longName: 'Alpha', infoPict: 'pict:A' });
        const shipB = sampleShipForInfoTests({ id: 'nova:2', name: 'Beta', longName: 'Beta', infoPict: 'pict:B' });
        const shipC = sampleShipForInfoTests({ id: 'nova:3', name: 'Gamma', longName: 'Gamma', infoPict: 'pict:C' });

        const dialog = new ShipyardInfoDialog(gameData as any, EMPTY);
        const showPromise = dialog.show(shipA, { ships: [shipA, shipB, shipC] });
        // Resolve initial shipA render so dialog opens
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

        dialog.getButton('done')!.click.next(undefined);
        expect((await showPromise).id).toBe('nova:3');
        dialog.destroy();
    });
});
