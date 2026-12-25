import 'jasmine';
import * as PIXI from 'pixi.js';
import { EMPTY, Subject } from 'rxjs';
import { MockGameData } from 'novadatainterface/MockGameData';
import { getDefaultPlanetData } from 'novadatainterface/PlanetData';
import { getDefaultShipData } from 'novadatainterface/ShipData';
import { Entity } from 'nova_ecs/entity';
import { MultiplayerData } from 'nova_ecs/plugins/multiplayer_plugin';
import { World } from 'nova_ecs/world';
import { createInitialPlayerState, PlayerStateComponent } from '../nova_plugin/player_state';
import { ShipDataComponent } from '../nova_plugin/ship_plugin';
import { domModalManager } from '../ui/dom_modal_manager';
import { ClassicDialog } from './classic_dialog';
import { HangarDialog } from './hangar_dialog';
import { ItemGrid } from './item_grid';
import { formatPrice } from './outfitter';
import { PlayerChatDialog } from './player_chat_dialog';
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
