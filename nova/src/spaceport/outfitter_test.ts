import 'jasmine';
import { Subject } from 'rxjs';
import { MockGameData } from 'novadatainterface/MockGameData';
import { getDefaultOutfitData, OutfitData } from 'novadatainterface/OutfitData';
import { getDefaultPlanetData } from 'novadatainterface/PlanetData';
import { getDefaultShipData, ShipData } from 'novadatainterface/ShipData';
import { ControlEvent } from '../nova_plugin/controls_plugin';
import { createInitialPlayerState, PlayerState } from '../nova_plugin/player_state';
import { OutfitsState } from '../nova_plugin/outfit_plugin';
import { FakeDomEnv, installFakeDom } from '../ui/dom_test_harness';
import { domModalManager } from '../ui/dom_modal_manager';
import { formatPrice, Outfitter } from './outfitter';

describe('Outfitter Conquest buy/sell workflow', () => {
    let dom: FakeDomEnv;
    let gameData: MockGameData;
    let controlEvents: Subject<ControlEvent>;
    let lightning: ShipData;
    let lightCannon: OutfitData;
    let irLauncher: OutfitData;
    let irMissile: OutfitData;
    let mediumBlaster: OutfitData;

    beforeEach(() => {
        dom = installFakeDom();
        gameData = new MockGameData();
        controlEvents = new Subject<ControlEvent>();

        lightning = {
            ...getDefaultShipData(),
            id: 'nova:135',
            name: 'Lightning',
            freeSpace: 20,
            maxGuns: 6,
            maxTurrets: 0,
            physics: { ...getDefaultShipData().physics, freeMass: 31 },
            outfits: { 'nova:438': 3, 'nova:134': 1, 'nova:135': 5 },
        };
        lightCannon = {
            ...getDefaultOutfitData(),
            id: 'nova:438',
            name: 'Light Cannon',
            price: 10000,
            max: 6,
            flags: 1,
            displayWeight: 10,
            physics: { freeMass: 2 },
        };
        irLauncher = {
            ...getDefaultOutfitData(),
            id: 'nova:134',
            name: 'IR Missile Launcher',
            price: 20000,
            max: 4,
            flags: 0,
            displayWeight: 20,
            physics: { freeMass: 5 },
        };
        irMissile = {
            ...getDefaultOutfitData(),
            id: 'nova:135',
            name: 'IR Missile',
            price: 750,
            max: 200,
            flags: 0,
            displayWeight: 19,
            physics: { freeMass: 0 },
        };
        mediumBlaster = {
            ...getDefaultOutfitData(),
            id: 'nova:129',
            name: 'Medium Blaster',
            price: 20000,
            max: 6,
            flags: 1,
            displayWeight: 30,
            physics: { freeMass: 8 },
        };

        gameData.data.Ship.map.set(lightning.id, lightning);
        // Deliberately keep nova:438 out of ids.Outfit to verify installed stock
        // outfits are still loaded and sellable.
        gameData.data.Outfit.map.set(lightCannon.id, lightCannon);
        gameData.data.Outfit.map.set(irLauncher.id, irLauncher);
        gameData.data.Outfit.map.set(irMissile.id, irMissile);
        gameData.data.Outfit.map.set(mediumBlaster.id, mediumBlaster);
        const baseIds = Object.getOwnPropertyDescriptor(Object.getPrototypeOf(gameData), 'ids')!.get!;
        Object.defineProperty(gameData, 'ids', {
            get: async () => ({
                ...await baseIds.call(gameData),
                Ship: [lightning.id],
                Outfit: [mediumBlaster.id, irLauncher.id, irMissile.id],
            }),
        });
    });

    afterEach(() => {
        domModalManager.clear();
        dom.cleanup();
    });

    it('sells stock outfits, updates credits/space, buys Medium Blaster, and returns clean OutfitsState without zero entries', async () => {
        const planet = {
            ...getDefaultPlanetData(),
            id: 'nova:128',
            name: 'Earth',
            hasOutfitter: true,
        };
        const playerState: PlayerState = {
            ...createInitialPlayerState(),
            gameMode: 'conquest',
            shipId: lightning.id,
            credits: 15000,
        };

        const outfitter = new Outfitter(gameData as any, controlEvents);
        outfitter.setPlanetData(planet);
        outfitter.setPlayerState(playerState);
        outfitter.setShipData(lightning);

        const initialOutfits: OutfitsState = new Map([
            ['nova:438', { count: 3 }],
            ['nova:134', { count: 1 }],
            ['nova:135', { count: 5 }],
        ]);
        const resultPromise = outfitter.show(initialOutfits);
        await new Promise(resolve => setTimeout(resolve, 20));

        // Verify tiles rendered into the DOM
        const blasterTile = dom.body.querySelector('[data-item-id="nova:129"]')!;
        expect(blasterTile).toBeTruthy();
        blasterTile.click();

        // Trying to buy Medium Blaster with 15,000 cr should fail with feedback
        await outfitter.buyOutfit(1);
        expect(outfitter.feedback).toContain('Not enough credits');

        // Sell IR Missile Launcher (+5,000 cr -> 20,000 cr, +5t -> 25t free)
        expect(outfitter.selectId('nova:134')).toBeTrue();
        await outfitter.sellOutfit(1);
        expect(playerState.credits).toBe(20000);
        expect(outfitter.getAvailableMass()).toBe(25);

        // Sell all 3 Light Cannons (+7,500 cr -> 27,500 cr, +6t -> 31t free)
        expect(outfitter.selectId('nova:438')).toBeTrue();
        await outfitter.sellOutfit(3);
        expect(playerState.credits).toBe(27500);
        expect(outfitter.getAvailableMass()).toBe(31);

        // Buy Medium Blaster (-20,000 cr -> 7,500 cr, -8t -> 23t free)
        expect(outfitter.selectId('nova:129')).toBeTrue();
        await outfitter.buyOutfit(1);
        expect(playerState.credits).toBe(7500);
        expect(outfitter.getAvailableMass()).toBe(23);
        expect(outfitter.feedback).toBe('');

        // Close outfitter via real DOM Done button and inspect returned OutfitsState
        const doneBtn = dom.body.querySelector('[data-test-id="outfitter-done"]')!;
        expect(doneBtn).toBeTruthy();
        doneBtn.click();

        const finalOutfits = await resultPromise;
        expect(finalOutfits.get('nova:129')).toEqual({ count: 1 });
        expect(finalOutfits.get('nova:135')).toEqual({ count: 5 });
        expect(finalOutfits.has('nova:134')).toBeFalse();
        expect(finalOutfits.has('nova:438')).toBeFalse();
        for (const [, val] of finalOutfits) {
            expect(val.count).toBeGreaterThan(0);
        }
    });

    it('reports space and gun-mount limits in feedback when blocked', async () => {
        const planet = {
            ...getDefaultPlanetData(),
            id: 'nova:128',
            name: 'Earth',
            hasOutfitter: true,
        };
        const tightShip: ShipData = {
            ...lightning,
            maxGuns: 1,
            physics: { ...lightning.physics, freeMass: 10 },
        };
        const playerState: PlayerState = {
            ...createInitialPlayerState(),
            gameMode: 'conquest',
            shipId: tightShip.id,
            credits: 100000,
        };

        const outfitter = new Outfitter(gameData as any, controlEvents);
        outfitter.setPlanetData(planet);
        outfitter.setPlayerState(playerState);
        outfitter.setShipData(tightShip);

        const resultPromise = outfitter.show(new Map([['nova:438', { count: 1 }]]));
        await new Promise(resolve => setTimeout(resolve, 20));

        expect(outfitter.selectId('nova:129')).toBeTrue();
        await outfitter.buyOutfit(1);
        expect(outfitter.feedback).toContain('No fixed gun mounts available');

        tightShip.maxGuns = 6;
        await outfitter.buyOutfit(1);
        expect(outfitter.getAvailableMass()).toBe(0);
        await outfitter.buyOutfit(1);
        expect(outfitter.feedback).toContain('Not enough space');

        dom.dispatchKey('keydown', { key: 'Escape' });
        await resultPromise;
    });

    it('formats million-credit prices with leading zero padding on fractional digits', () => {
        expect(formatPrice(1_050_000)).toBe('1.050M cr');
        expect(formatPrice(1_000_000)).toBe('1.000M cr');
        expect(formatPrice(1_005_000)).toBe('1.005M cr');
        expect(formatPrice(2_500_000)).toBe('2.500M cr');
        expect(formatPrice(999_999)).toBe('999,999 cr');
    });
});
