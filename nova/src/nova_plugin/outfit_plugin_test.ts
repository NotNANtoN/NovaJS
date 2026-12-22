import 'jasmine';
import { getDefaultShipPhysics, ShipPhysics } from 'novadatainterface/ShipData';
import { getDefaultOutfitData, OutfitData } from 'novadatainterface/OutfitData';
import { applyOutfitPhysics, loadOutfitWeapons } from './outfit_plugin';
import { GameDataInterface } from 'novadatainterface/GameDataInterface';

describe('async outfit weapon snapshots', () => {
    it('snapshots count, map, and firing state before a catalog await', async () => {
        const outfits = new Map([['launcher', { count: 2 }], ['second', { count: 1 }]]);
        const previous = new Map([['weapon', { count: 2, firing: true }]]);
        let release!: (value: OutfitData) => void;
        const first = new Promise<OutfitData>(resolve => { release = resolve; });
        const gameData = { data: { Outfit: { get: (id: string) => id === 'launcher'
            ? first : Promise.resolve({ ...getDefaultOutfitData(), weapons: { weapon: 1 } }) } } } as unknown as GameDataInterface;
        const pending = loadOutfitWeapons(outfits, gameData, previous);
        outfits.get('launcher')!.count = 99;
        outfits.clear();
        previous.get('weapon')!.firing = false;
        previous.clear();
        release({ ...getDefaultOutfitData(), weapons: { weapon: 1 } });
        const result = await pending;
        expect(result.get('weapon')).toEqual({ count: 3, firing: true });
    });
});

describe('applyOutfitPhysics', () => {
    it('correctly reduces freeMass and increases ship mass when outfits are installed', () => {
        const basePhysics: ShipPhysics = {
            ...getDefaultShipPhysics(),
            freeMass: 100,
            mass: 200,
            shield: 100,
            acceleration: 300,
        };

        const shieldOutfit: OutfitData = {
            ...getDefaultOutfitData(),
            physics: {
                freeMass: 10, // 10 tons of outfit mass
                shield: 50,
            },
        };

        const engineOutfit: OutfitData = {
            ...getDefaultOutfitData(),
            physics: {
                freeMass: 15, // 15 tons of outfit mass
                acceleration: 60,
            },
        };

        const outfits: Array<readonly [OutfitData, number]> = [
            [shieldOutfit, 2], // 2 * 10 = 20 tons
            [engineOutfit, 1], // 1 * 15 = 15 tons
        ];

        const result = applyOutfitPhysics(basePhysics, outfits);

        expect(result.freeMass).toBe(100 - 35); // 65
        expect(result.mass).toBe(200 + 35); // 235
        expect(result.shield).toBe(100 + 100); // 200
        expect(result.acceleration).toBe(300 + 60); // 360
    });

    it('applies cargo expansions and shield/armor recharge stacking', () => {
        const basePhysics: ShipPhysics = {
            ...getDefaultShipPhysics(),
            freeCargo: 20,
            shieldRecharge: 5,
            armorRecharge: 0,
        };

        const cargoOutfit: OutfitData = {
            ...getDefaultOutfitData(),
            physics: {
                freeMass: 5,
                freeCargo: 10,
            },
        };

        const shieldRegenOutfit: OutfitData = {
            ...getDefaultOutfitData(),
            physics: {
                freeMass: 8,
                shieldRecharge: 15,
            },
        };

        const result = applyOutfitPhysics(basePhysics, [
            [cargoOutfit, 2],
            [shieldRegenOutfit, 1],
        ]);

        expect(result.freeCargo).toBe(20 + 20);
        expect(result.shieldRecharge).toBe(5 + 15);
    });

    it('scales thruster speed/accel/turn bonuses down on heavy capital hulls while keeping full boost on light ships', () => {
        const hyperthrusters: OutfitData = {
            ...getDefaultOutfitData(),
            id: 'conquest:hyperthrusters',
            max: 3,
            physics: {
                freeMass: 10,
                speed: 22,
                acceleration: 35,
                turnRate: 0.45,
            },
        };

        const lightFighter: ShipPhysics = {
            ...getDefaultShipPhysics(),
            mass: 120,
            freeMass: 60,
            speed: 195,
            acceleration: 240,
            turnRate: 2.1,
        };
        const boostedFighter = applyOutfitPhysics(lightFighter, [[hyperthrusters, 3]]);
        expect(boostedFighter.speed).toBeCloseTo(195 + 66, 5);
        expect(boostedFighter.acceleration).toBeCloseTo(240 + 105, 5);
        expect(boostedFighter.turnRate).toBeCloseTo(2.1 + 1.35, 5);

        const fedCarrier: ShipPhysics = {
            ...getDefaultShipPhysics(),
            mass: 2500,
            freeMass: 400,
            speed: 75,
            acceleration: 45,
            turnRate: 0.78,
        };
        const boostedCarrier = applyOutfitPhysics(fedCarrier, [[hyperthrusters, 3]]);
        expect(boostedCarrier.speed).toBeGreaterThan(fedCarrier.speed);
        expect(boostedCarrier.speed).toBeLessThanOrEqual(fedCarrier.speed * 1.35 + 1e-6);
        expect(boostedCarrier.acceleration).toBeLessThanOrEqual(fedCarrier.acceleration * 1.55 + 1e-6);
        expect(boostedCarrier.turnRate).toBeLessThanOrEqual(fedCarrier.turnRate * 1.5 + 1e-6);
    });
});
