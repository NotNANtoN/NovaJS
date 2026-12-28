import 'jasmine';
import * as PIXI from 'pixi.js';
import { Subject } from 'rxjs';
import { MockGameData } from 'novadatainterface/MockGameData';
import { getDefaultOutfitData, OutfitData } from 'novadatainterface/OutfitData';
import { getDefaultPlanetData } from 'novadatainterface/PlanetData';
import { getDefaultShipData, ShipData } from 'novadatainterface/ShipData';
import { getDefaultProjectileWeaponData } from 'novadatainterface/WeaponData';
import { ControlEvent } from '../nova_plugin/controls_plugin';
import { createInitialPlayerState, PlayerState } from '../nova_plugin/player_state';
import { OutfitsState } from '../nova_plugin/outfit_plugin';
import { Outfitter } from './outfitter';

describe('Outfitter Conquest buy/sell workflow', () => {
    let gameData: MockGameData;
    let controlEvents: Subject<ControlEvent>;
    let lightning: ShipData;
    let lightCannon: OutfitData;
    let irLauncher: OutfitData;
    let irMissile: OutfitData;
    let mediumBlaster: OutfitData;

    beforeEach(() => {
        gameData = new MockGameData();
        controlEvents = new Subject<ControlEvent>();

        (gameData as any).spriteFromPict = () => new PIXI.Sprite(PIXI.Texture.EMPTY);
        (gameData as any).spriteFromPictAsync = async () => new PIXI.Sprite(PIXI.Texture.EMPTY);
        (gameData as any).textureFromPict = () => PIXI.Texture.EMPTY;
        (gameData as any).textureFromPictAsync = async () => PIXI.Texture.EMPTY;

        spyOn(PIXI.CanvasTextMetrics, 'measureText').and.returnValue({
            width: 50,
            height: 12,
            lines: ['test'],
            lineHeight: 12,
            maxLineWidth: 50,
            fontProperties: { ascent: 10, descent: 2, fontSize: 12 },
        } as any);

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
            weapons: { 'nova:134': 1 },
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
        // Deliberately keep nova:438 out of ids.Outfit or only installed on the ship
        // to verify installed stock outfits are still loaded and sellable.
        gameData.data.Outfit.map.set(lightCannon.id, lightCannon);
        gameData.data.Outfit.map.set(irLauncher.id, irLauncher);
        gameData.data.Outfit.map.set(irMissile.id, irMissile);
        gameData.data.Outfit.map.set(mediumBlaster.id, mediumBlaster);
        const baseIds = Object.getOwnPropertyDescriptor(Object.getPrototypeOf(gameData), 'ids')!.get!;
        Object.defineProperty(gameData, 'ids', {
            configurable: true,
            get: async () => ({
                ...await baseIds.call(gameData),
                Ship: [lightning.id],
                Outfit: [mediumBlaster.id, irLauncher.id, irMissile.id],
            }),
        });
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
        // Wait for show() -> refreshGrid() to settle
        await new Promise(resolve => setTimeout(resolve, 20));

        const grid = (outfitter as any).itemGrid;
        expect(grid).toBeDefined();

        // Trying to buy Medium Blaster with 15,000 cr should fail with feedback
        expect(grid.selectId('nova:129')).toBe(true);
        await (outfitter as any).buyOutfit(1);
        expect((outfitter as any).text.feedback.text).toContain('Not enough credits');

        // Sell IR Missile Launcher (+5,000 cr -> 20,000 cr, +5t -> 25t free)
        expect(grid.selectId('nova:134')).toBe(true);
        await (outfitter as any).sellOutfit(1);
        expect(playerState.credits).toBe(20000);
        expect((outfitter as any).getAvailableMass()).toBe(25);

        // Sell all 3 Light Cannons (+7,500 cr -> 27,500 cr, +6t -> 31t free)
        expect(grid.selectId('nova:438')).toBe(true);
        await (outfitter as any).sellOutfit(3);
        expect(playerState.credits).toBe(27500);
        expect((outfitter as any).getAvailableMass()).toBe(31);

        // Buy Medium Blaster (-20,000 cr -> 7,500 cr, -8t -> 23t free)
        expect((outfitter as any).itemGrid.selectId('nova:129')).toBe(true);
        await (outfitter as any).buyOutfit(1);
        expect(playerState.credits).toBe(7500);
        expect((outfitter as any).getAvailableMass()).toBe(23);
        expect((outfitter as any).text.feedback.text).toBe('');

        // Close outfitter and inspect returned OutfitsState
        (outfitter as any).done();
        const finalOutfits = await resultPromise;
        expect(finalOutfits.get('nova:129')).toEqual({ count: 1 });
        expect(finalOutfits.get('nova:135')).toEqual({ count: 5 });
        expect(finalOutfits.has('nova:134')).toBe(false);
        expect(finalOutfits.has('nova:438')).toBe(false);
        // Ensure no zero-count pollution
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

        const grid = (outfitter as any).itemGrid;
        expect(grid.selectId('nova:129')).toBe(true);
        await (outfitter as any).buyOutfit(1);
        expect((outfitter as any).text.feedback.text).toContain('No fixed gun mounts available');

        // Raise maxGuns to 6, keep tight mass (10 - 2 = 8, buy 1 -> 0 left, 2nd should fail on space)
        tightShip.maxGuns = 6;
        await (outfitter as any).buyOutfit(1);
        expect((outfitter as any).getAvailableMass()).toBe(0);
        await (outfitter as any).buyOutfit(1);
        expect((outfitter as any).text.feedback.text).toContain('Not enough space');

        (outfitter as any).done();
        await resultPromise;
    });

    it('only refills ammo for installed launchers in Arena/Conquest mode and routes non-ammo buys through combat shop', async () => {
        const radarMissile: OutfitData = {
            ...getDefaultOutfitData(),
            id: 'nova:137',
            name: 'Radar Missile',
            price: 1000,
            max: 30,
            flags: 0,
            displayWeight: 18,
            physics: { freeMass: 0 },
        };
        const irWeapon = {
            ...getDefaultProjectileWeaponData(),
            id: 'nova:134',
            name: 'IR Missile',
            fireGroup: 'secondary' as const,
            ammoType: ['outfit', 'nova:135'] as ['outfit', string],
        };
        const radarWeapon = {
            ...getDefaultProjectileWeaponData(),
            id: 'nova:136',
            name: 'Radar Missile',
            fireGroup: 'secondary' as const,
            ammoType: ['outfit', 'nova:137'] as ['outfit', string],
        };
        gameData.data.Outfit.map.set(radarMissile.id, radarMissile);
        gameData.data.Weapon.map.set(irWeapon.id, irWeapon);
        gameData.data.Weapon.map.set(radarWeapon.id, radarWeapon);
        // Set max IR Missiles to 8 so refill loop is compact and exact
        irMissile.max = 8;

        const planet = {
            ...getDefaultPlanetData(),
            id: 'nova:128',
            name: 'Earth',
            hasOutfitter: true,
            inhabited: true,
            techLevel: 10,
        };
        const playerState: PlayerState = {
            ...createInitialPlayerState(),
            gameMode: 'ffa_mega',
            shipId: lightning.id,
            credits: 100_000,
            combatResources: {
                shipId: lightning.id,
                fuel: 300,
                ammo: {
                    'nova:135': 5, // Owned IR Missile Launcher
                    'nova:137': 0, // Unowned Radar Missile Launcher!
                },
                revision: 1,
            },
        };

        const outfitter = new Outfitter(gameData as any, controlEvents);
        outfitter.setPlanetData(planet);
        outfitter.setPlayerState(playerState);
        outfitter.setShipData(lightning);

        const shopCalls: Array<{ action: string; itemId: string; quantity?: number }> = [];
        spyOn(outfitter as any, 'executeCombatShopTransaction').and.callFake(
            async (action: string, itemId: string, _outfits: unknown, _label: string, quantity?: number) => {
                shopCalls.push({ action, itemId, ...(quantity !== undefined ? { quantity } : {}) });
                const qty = quantity ?? 1;
                const tradedOutfit = await gameData.data.Outfit.get(itemId);
                if (action === 'sell') {
                    playerState.credits += Math.floor(tradedOutfit.price * 0.25) * qty;
                    if (playerState.combatResources?.ammo[itemId] !== undefined) {
                        playerState.combatResources.ammo[itemId] = Math.max(
                            0,
                            playerState.combatResources.ammo[itemId] - qty,
                        );
                    }
                } else {
                    const effectivePrice = (outfitter as any).getActiveOutfitDiscount(tradedOutfit)?.discountedPrice
                        ?? tradedOutfit.price;
                    playerState.credits -= effectivePrice * qty;
                    if (playerState.combatResources?.ammo[itemId] !== undefined) {
                        playerState.combatResources.ammo[itemId] += qty;
                    }
                }
                return { ok: true };
            },
        );

        const resultPromise = outfitter.show(new Map([
            ['nova:134', { count: 1 }],
            ['nova:135', { count: 5 }],
        ]));
        await new Promise(resolve => setTimeout(resolve, 20));

        await (outfitter as any).refillAmmo();

        // Must refill ONLY IR Missiles (5 -> 8 = 1 batched purchase of 3), NEVER Radar Missiles!
        expect(shopCalls).toEqual([
            { action: 'buy', itemId: 'nova:135', quantity: 3 },
        ]);
        expect(playerState.combatResources!.ammo['nova:135']).toBe(8);
        expect(playerState.combatResources!.ammo['nova:137']).toBe(0);

        // Non-ammo outfit purchase AND sale (Medium Blaster) in Arena mode MUST route through combat shop!
        shopCalls.length = 0;
        const grid = (outfitter as any).itemGrid;
        expect(grid.selectId('nova:129')).toBe(true);
        await (outfitter as any).buyOutfit(1);
        expect(shopCalls).toEqual([{ action: 'buy', itemId: 'nova:129' }]);

        shopCalls.length = 0;
        await (outfitter as any).sellOutfit(1);
        expect(shopCalls).toEqual([{ action: 'sell', itemId: 'nova:129' }]);
        await (outfitter as any).buyOutfit(1);

        // Refill ammo when spaceport does NOT sell that ammo -> reports 'Ammo is not sold at this spaceport.' (not 'already full'!)
        playerState.gameMode = 'story';
        playerState.combatResources!.ammo['nova:135'] = 0;
        irMissile.availabilityNCB = 'b999'; // Unavailable at this spaceport
        shopCalls.length = 0;
        await (outfitter as any).refillAmmo();
        expect(shopCalls).toEqual([]);
        expect((outfitter as any).text.feedback.text).toBe('Ammo is not sold at this spaceport.');

        // Refill ammo with hangar discount succeeds even when credits are below base price!
        playerState.gameMode = 'ffa_mega';
        irMissile.availabilityNCB = '';
        irMissile.price = 10_000;
        playerState.credits = 7_500;
        spyOn(outfitter as any, 'getActiveOutfitDiscount').and.returnValue({
            material: 'Metallic Hydrogen',
            tonsRequired: 1,
            discountPercent: 25,
            discountedPrice: 7_500,
        });
        await (outfitter as any).refillAmmo();
        expect(shopCalls).toEqual([{ action: 'buy', itemId: 'nova:135' }]);
        expect(playerState.credits).toBe(0);

        (outfitter as any).done();
        const finalOutfits = await resultPromise;
        expect(finalOutfits.get('nova:135')?.count).toBe(1);
        expect(finalOutfits.has('nova:137')).toBeFalse();
        expect(finalOutfits.get('nova:129')?.count).toBe(1);
    });

    it('blocks physical hardware purchases on Vell-os hulls in Arena modes while permitting conquest:vellos_* licenses', async () => {
        const vellosDart: ShipData = {
            ...getDefaultShipData(),
            id: 'nova:173',
            name: 'Vell-os Dart',
            maxGuns: 4,
            maxTurrets: 2,
            physics: { ...getDefaultShipData().physics, freeMass: 30 },
        };
        const vellosLicense: OutfitData = {
            ...getDefaultOutfitData(),
            id: 'conquest:vellos_arrow_license',
            name: 'Vell-os T4 Attunement (Arrow)',
            price: 50_000,
            max: 1,
            flags: 0,
            displayWeight: 40,
            physics: { freeMass: 0 },
        };
        gameData.data.Ship.map.set(vellosDart.id, vellosDart);
        gameData.data.Outfit.map.set(vellosLicense.id, vellosLicense);
        const baseIds = Object.getOwnPropertyDescriptor(Object.getPrototypeOf(gameData), 'ids')!.get!;
        Object.defineProperty(gameData, 'ids', {
            get: async () => ({
                ...await baseIds.call(gameData),
                Ship: [lightning.id, vellosDart.id],
                Outfit: [mediumBlaster.id, vellosLicense.id],
            }),
        });

        const planet = {
            ...getDefaultPlanetData(),
            id: 'nova:128',
            name: 'Earth',
            hasOutfitter: true,
            inhabited: true,
            techLevel: 10,
        };
        const playerState: PlayerState = {
            ...createInitialPlayerState(),
            gameMode: 'ffa_mega',
            shipId: vellosDart.id,
            credits: 200_000,
        };

        const outfitter = new Outfitter(gameData as any, controlEvents);
        outfitter.setPlanetData(planet);
        outfitter.setPlayerState(playerState);
        outfitter.setShipData(vellosDart);

        const resultPromise = outfitter.show(new Map());
        await new Promise(resolve => setTimeout(resolve, 20));

        const grid = (outfitter as any).itemGrid;
        // Physical blaster must be rejected cleanly on a Vell-os psychic projection in Arena mode
        expect(grid.selectId('nova:129')).toBe(true);
        await (outfitter as any).buyOutfit(1);
        expect((outfitter as any).text.feedback.text)
            .toBe('Vell-os psychic projections cannot mount physical ship hardware.');
        expect(playerState.credits).toBe(200_000);

        // Psychic Vell-os attunement license remains purchasable
        expect(grid.selectId('conquest:vellos_arrow_license')).toBe(true);
        await (outfitter as any).buyOutfit(1);
        expect((outfitter as any).text.feedback.text).toBe('');
        expect(playerState.credits).toBe(150_000);

        (outfitter as any).done();
        const finalOutfits = await resultPromise;
        expect(finalOutfits.has('nova:129')).toBeFalse();
        expect(finalOutfits.get('conquest:vellos_arrow_license')?.count).toBe(1);

        // Zero-freeMass / zero-gun-mount Vell-os hull STILL reports the Vell-os rejection (not space/mounts),
        // and refillAmmo() also blocks physical ammo purchases without touching the combat shop.
        const zeroSpaceVellos: ShipData = {
            ...vellosDart,
            maxGuns: 0,
            maxTurrets: 0,
            physics: { ...vellosDart.physics, freeMass: 0 },
        };
        const irWeapon = {
            ...getDefaultProjectileWeaponData(),
            id: 'nova:134',
            name: 'IR Missile',
            fireGroup: 'secondary' as const,
            ammoType: ['outfit', 'nova:135'] as ['outfit', string],
        };
        gameData.data.Weapon.map.set(irWeapon.id, irWeapon);
        gameData.data.Ship.map.set(zeroSpaceVellos.id, zeroSpaceVellos);
        Object.defineProperty(gameData, 'ids', {
            configurable: true,
            get: async () => ({
                ...await baseIds.call(gameData),
                Ship: [zeroSpaceVellos.id],
                Outfit: [mediumBlaster.id, irLauncher.id, irMissile.id],
            }),
        });

        const zeroState: PlayerState = {
            ...createInitialPlayerState(),
            gameMode: 'ffa_mega',
            shipId: zeroSpaceVellos.id,
            credits: 200_000,
            combatResources: {
                shipId: zeroSpaceVellos.id,
                fuel: 500,
                ammo: { 'nova:135': 1 },
                revision: 1,
            },
        };
        const vellosOutfitter = new Outfitter(gameData as any, controlEvents);
        vellosOutfitter.setPlanetData(planet);
        vellosOutfitter.setPlayerState(zeroState);
        vellosOutfitter.setShipData(zeroSpaceVellos);
        const shopSpy = spyOn(vellosOutfitter as any, 'executeCombatShopTransaction');

        const p2 = vellosOutfitter.show(new Map([
            ['nova:134', { count: 1 }],
            ['nova:135', { count: 1 }],
        ]));
        await new Promise(resolve => setTimeout(resolve, 20));

        expect((vellosOutfitter as any).itemGrid.selectId('nova:129')).toBe(true);
        await (vellosOutfitter as any).buyOutfit(1);
        expect((vellosOutfitter as any).text.feedback.text)
            .toBe('Vell-os psychic projections cannot mount physical ship hardware.');
        expect(shopSpy).not.toHaveBeenCalled();

        await (vellosOutfitter as any).refillAmmo();
        expect((vellosOutfitter as any).text.feedback.text)
            .toBe('Vell-os psychic projections cannot mount physical ship hardware.');
        expect(shopSpy).not.toHaveBeenCalled();

        (vellosOutfitter as any).done();
        await p2;
    });

    it('batches large multi-launcher missile refills and Shift/Alt bulk buy/sell into single shop calls per item', async () => {
        const heavyShip: ShipData = {
            ...lightning,
            id: 'nova:900',
            name: 'Heavy Carrier',
            physics: { ...lightning.physics, freeMass: 1000 },
        };
        const radarLauncher: OutfitData = {
            ...getDefaultOutfitData(),
            id: 'nova:136',
            name: 'Radar Missile Launcher',
            price: 15_000,
            max: 2,
            weapons: { 'nova:136': 1 },
            physics: { freeMass: 10 },
        };
        const bigIrMissile: OutfitData = {
            ...irMissile,
            max: 200,
            price: 100,
            physics: { freeMass: 1 },
        };
        const bigRadarMissile: OutfitData = {
            ...getDefaultOutfitData(),
            id: 'nova:137',
            name: 'Radar Missile',
            max: 150,
            price: 200,
            physics: { freeMass: 1 },
        };
        const irWeapon = {
            ...getDefaultProjectileWeaponData(),
            id: 'nova:134',
            name: 'IR Missile',
            fireGroup: 'secondary' as const,
            ammoType: ['outfit', 'nova:135'] as ['outfit', string],
        };
        const radarWeapon = {
            ...getDefaultProjectileWeaponData(),
            id: 'nova:136',
            name: 'Radar Missile',
            fireGroup: 'secondary' as const,
            ammoType: ['outfit', 'nova:137'] as ['outfit', string],
        };
        gameData.data.Ship.map.set(heavyShip.id, heavyShip);
        gameData.data.Weapon.map.set(irWeapon.id, irWeapon);
        gameData.data.Weapon.map.set(radarWeapon.id, radarWeapon);
        gameData.data.Outfit.map.set(radarLauncher.id, radarLauncher);
        gameData.data.Outfit.map.set(bigIrMissile.id, bigIrMissile);
        gameData.data.Outfit.map.set(bigRadarMissile.id, bigRadarMissile);

        const baseIds = Object.getOwnPropertyDescriptor(Object.getPrototypeOf(gameData), 'ids')!.get!;
        Object.defineProperty(gameData, 'ids', {
            configurable: true,
            get: async () => ({
                ...await baseIds.call(gameData),
                Ship: [heavyShip.id],
                Outfit: [irLauncher.id, bigIrMissile.id, radarLauncher.id, bigRadarMissile.id],
            }),
        });

        const planet = {
            ...getDefaultPlanetData(),
            id: 'nova:128',
            name: 'Earth',
            hasOutfitter: true,
            inhabited: true,
            techLevel: 10,
        };
        const playerState: PlayerState = {
            ...createInitialPlayerState(),
            gameMode: 'ffa_mega',
            shipId: heavyShip.id,
            credits: 500_000,
            combatResources: {
                shipId: heavyShip.id,
                fuel: 500,
                ammo: { 'nova:135': 10, 'nova:137': 25 },
                revision: 1,
            },
        };

        const outfitter = new Outfitter(gameData as any, controlEvents);
        outfitter.setPlanetData(planet);
        outfitter.setPlayerState(playerState);
        outfitter.setShipData(heavyShip);

        const shopCalls: Array<{ action: string; itemId: string; quantity?: number }> = [];
        spyOn(outfitter as any, 'executeCombatShopTransaction').and.callFake(
            async (action: string, itemId: string, _outfits: unknown, _label: string, quantity?: number) => {
                shopCalls.push({ action, itemId, ...(quantity !== undefined ? { quantity } : {}) });
                const qty = quantity ?? 1;
                const tradedOutfit = await gameData.data.Outfit.get(itemId);
                if (action === 'sell') {
                    playerState.credits += Math.floor(tradedOutfit.price * 0.25) * qty;
                    playerState.combatResources = {
                        ...playerState.combatResources!,
                        revision: playerState.combatResources!.revision + 1,
                        ammo: {
                            ...playerState.combatResources!.ammo,
                            [itemId]: Math.max(0, (playerState.combatResources!.ammo[itemId] ?? 0) - qty),
                        },
                    };
                } else {
                    playerState.credits -= tradedOutfit.price * qty;
                    playerState.combatResources = {
                        ...playerState.combatResources!,
                        revision: playerState.combatResources!.revision + 1,
                        ammo: {
                            ...playerState.combatResources!.ammo,
                            [itemId]: (playerState.combatResources!.ammo[itemId] ?? 0) + qty,
                        },
                    };
                }
                return { ok: true };
            },
        );

        const resultPromise = outfitter.show(new Map([
            ['nova:134', { count: 1 }],
            ['nova:136', { count: 1 }],
            ['nova:135', { count: 10 }],
            ['nova:137', { count: 25 }],
        ]));
        await new Promise(resolve => setTimeout(resolve, 20));

        // 190 IR missiles + 125 Radar missiles = 315 total missiles in just 2 batched calls!
        await (outfitter as any).refillAmmo();
        expect(shopCalls).toEqual([
            { action: 'buy', itemId: 'nova:135', quantity: 190 },
            { action: 'buy', itemId: 'nova:137', quantity: 125 },
        ]);
        expect(playerState.combatResources!.ammo['nova:135']).toBe(200);
        expect(playerState.combatResources!.ammo['nova:137']).toBe(150);

        // Bulk sell 50 IR missiles -> 1 single shop call
        shopCalls.length = 0;
        expect((outfitter as any).itemGrid.selectId('nova:135')).toBe(true);
        await (outfitter as any).sellOutfit(50);
        expect(shopCalls).toEqual([{ action: 'sell', itemId: 'nova:135', quantity: 50 }]);
        expect(playerState.combatResources!.ammo['nova:135']).toBe(150);

        // Bulk buy 40 IR missiles -> 1 single shop call
        shopCalls.length = 0;
        await (outfitter as any).buyOutfit(40);
        expect(shopCalls).toEqual([{ action: 'buy', itemId: 'nova:135', quantity: 40 }]);
        expect(playerState.combatResources!.ammo['nova:135']).toBe(190);

        (outfitter as any).done();
        const finalOutfits = await resultPromise;
        expect(finalOutfits.get('nova:135')?.count).toBe(190);
        expect(finalOutfits.get('nova:137')?.count).toBe(150);
    });

    it('handles partial credits/mass, recovers from rejected batches on server drift, and falls back to 1-by-1 for NCB/discount trades', async () => {
        const heavyShip: ShipData = {
            ...lightning,
            id: 'nova:901',
            name: 'Drift Test Ship',
            physics: { ...lightning.physics, freeMass: 30 },
        };
        const bigIrMissile: OutfitData = {
            ...irMissile,
            max: 50,
            price: 100,
            physics: { freeMass: 1 },
        };
        const hiddenServerArmor: OutfitData = {
            ...getDefaultOutfitData(),
            id: 'nova:180',
            name: 'Server Armor Plate',
            price: 1_000,
            max: 5,
            physics: { freeMass: 15 },
        };
        const irWeapon = {
            ...getDefaultProjectileWeaponData(),
            id: 'nova:134',
            name: 'IR Missile',
            fireGroup: 'secondary' as const,
            ammoType: ['outfit', 'nova:135'] as ['outfit', string],
        };
        gameData.data.Ship.map.set(heavyShip.id, heavyShip);
        gameData.data.Weapon.map.set(irWeapon.id, irWeapon);
        gameData.data.Outfit.map.set(bigIrMissile.id, bigIrMissile);
        gameData.data.Outfit.map.set(hiddenServerArmor.id, hiddenServerArmor);

        const baseIds = Object.getOwnPropertyDescriptor(Object.getPrototypeOf(gameData), 'ids')!.get!;
        Object.defineProperty(gameData, 'ids', {
            configurable: true,
            get: async () => ({
                ...await baseIds.call(gameData),
                Ship: [heavyShip.id],
                Outfit: [irLauncher.id, bigIrMissile.id],
            }),
        });

        const planet = {
            ...getDefaultPlanetData(),
            id: 'nova:128',
            name: 'Earth',
            hasOutfitter: true,
            inhabited: true,
            techLevel: 10,
        };
        const playerState: PlayerState = {
            ...createInitialPlayerState(),
            gameMode: 'ffa_mega',
            shipId: heavyShip.id,
            credits: 50_000,
            combatResources: {
                shipId: heavyShip.id,
                fuel: 500,
                ammo: { 'nova:135': 0 },
                revision: 1,
            },
        };

        const outfitter = new Outfitter(gameData as any, controlEvents);
        outfitter.setPlanetData(planet);
        outfitter.setPlayerState(playerState);
        outfitter.setShipData(heavyShip);

        // Simulate Arena inventory drift: server actually has 1x hiddenServerArmor (15t) + 1x irLauncher (5t) -> only 10t left!
        // Client initially thinks 25t is free, sends buy(quantity=25), server rejects and syncs installedOutfits;
        // Outfitter must reconcile installedOutfits, load hiddenServerArmor mass, and retry with quantity=10!
        const calls: Array<{ action: string; itemId: string; quantity?: number }> = [];
        let firstCall = true;
        spyOn(outfitter as any, 'executeCombatShopTransaction').and.callFake(
            async (action: string, itemId: string, _outfits: unknown, _label: string, quantity?: number) => {
                calls.push({ action, itemId, ...(quantity !== undefined ? { quantity } : {}) });
                const qty = quantity ?? 1;
                if (firstCall && qty > 10) {
                    firstCall = false;
                    // Simulates combatShopTransaction's sync receipt reconciling installedOutfits
                    playerState.installedOutfits = { 'nova:134': 1, 'nova:180': 1 };
                    return { ok: false, error: new Error('No outfit capacity') };
                }
                playerState.credits -= 100 * qty;
                playerState.combatResources = {
                    ...playerState.combatResources!,
                    ammo: { ...playerState.combatResources!.ammo, [itemId]: (playerState.combatResources!.ammo[itemId] ?? 0) + qty },
                };
                return { ok: true, result: { balance: playerState.combatResources, credits: playerState.credits } };
            },
        );

        const resultPromise = outfitter.show(new Map([['nova:134', { count: 1 }]]));
        await new Promise(resolve => setTimeout(resolve, 20));

        await (outfitter as any).refillAmmo();
        expect(calls).toEqual([
            { action: 'buy', itemId: 'nova:135', quantity: 25 },
            { action: 'buy', itemId: 'nova:135', quantity: 10 },
        ]);
        expect(playerState.combatResources!.ammo['nova:135']).toBe(10);

        // Partial credits cap: only 250 cr left -> buys exact 2 missiles in 1 batch
        calls.length = 0;
        heavyShip.physics.freeMass = 100;
        playerState.credits = 250;
        await (outfitter as any).refillAmmo();
        expect(calls).toEqual([{ action: 'buy', itemId: 'nova:135', quantity: 2 }]);
        expect(playerState.combatResources!.ammo['nova:135']).toBe(12);

        // Story Co-op !O<self> availabilityNCB on buyOutfit(5) must NOT bulk-bypass and only buys 1!
        const uniqueOutfit: OutfitData = {
            ...getDefaultOutfitData(),
            id: 'nova:185',
            name: 'Unique Token',
            price: 100,
            max: 10,
            displayWeight: 10,
            techLevel: 0,
            availabilityNCB: '!O185',
            physics: { freeMass: 0 },
        };
        gameData.data.Outfit.map.set(uniqueOutfit.id, uniqueOutfit);
        Object.defineProperty(gameData, 'ids', {
            configurable: true,
            get: async () => ({
                ...await baseIds.call(gameData),
                Ship: [heavyShip.id],
                Outfit: [irLauncher.id, bigIrMissile.id, uniqueOutfit.id],
            }),
        });
        const storyState: PlayerState = {
            ...createInitialPlayerState(),
            gameMode: 'story',
            shipId: heavyShip.id,
            credits: 10_000,
        };
        const storyOutfitter = new Outfitter(gameData as any, controlEvents);
        storyOutfitter.setPlanetData(planet);
        storyOutfitter.setPlayerState(storyState);
        storyOutfitter.setShipData(heavyShip);
        const storyPromise = storyOutfitter.show(new Map());
        await new Promise(resolve => setTimeout(resolve, 20));

        expect((storyOutfitter as any).itemGrid.selectId('nova:185')).toBe(true);
        await (storyOutfitter as any).buyOutfit(5);
        expect(storyState.credits).toBe(9_900); // Only 1 unit bought!

        (storyOutfitter as any).done();
        const storyFinal = await storyPromise;
        expect(storyFinal.get('nova:185')?.count).toBe(1);

        (outfitter as any).done();
        await resultPromise;
    });
});
