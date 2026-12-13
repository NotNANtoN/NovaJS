import 'jasmine';
import { GameDataInterface } from 'novadatainterface/GameDataInterface';
import { getDefaultPlanetData } from 'novadatainterface/PlanetData';
import { getDefaultShipData, ShipData } from 'novadatainterface/ShipData';
import { escortTerms } from '../nova_plugin/escort_terms';
import { resolveBarEscortCandidates } from './bar_escorts';

function makeShip(overrides: Partial<ShipData> & { id: string; name: string }): ShipData {
    const base = getDefaultShipData();
    return {
        ...base,
        ...overrides,
        physics: {
            ...base.physics,
            ...(overrides.physics ?? {}),
        },
    };
}

describe('Bar escort hiring real ShipData resolution', () => {
    it('queries real ShipData matching planet tech level and government with accurate names and wages', async () => {
        const ships = new Map<string, ShipData>([
            ['nova:128', makeShip({
                id: 'nova:128',
                name: 'Shuttle',
                cost: 25_000,
                techLevel: 1,
                inherentGovt: -1,
                displayWeight: 10,
                hireRandom: 100,
                physics: { ...getDefaultShipData().physics, shield: 30, armor: 15, speed: 300 },
            })],
            ['nova:137', makeShip({
                id: 'nova:137',
                name: 'Valkyrie',
                cost: 280_000,
                techLevel: 4,
                inherentGovt: 128,
                displayWeight: 20,
                hireRandom: 100,
                physics: { ...getDefaultShipData().physics, shield: 180, armor: 95, speed: 440 },
            })],
            ['nova:142', makeShip({
                id: 'nova:142',
                name: 'Fed Patrol Boat',
                cost: 350_000,
                techLevel: 5,
                inherentGovt: 128,
                displayWeight: 25,
                hireRandom: 100,
                physics: { ...getDefaultShipData().physics, shield: 240, armor: 160, speed: 390 },
            })],
            ['nova:210', makeShip({
                id: 'nova:210',
                name: 'Auroran Cruiser',
                cost: 1_500_000,
                techLevel: 99,
                inherentGovt: 132,
                displayWeight: 50,
                hireRandom: 100,
                physics: { ...getDefaultShipData().physics, shield: 900, armor: 700, speed: 240 },
            })],
            ['debug:planetbuster', makeShip({
                id: 'debug:planetbuster',
                name: 'Debug Hull',
                cost: 1_000,
                techLevel: 1,
                inherentGovt: -1,
                displayWeight: 10,
                hireRandom: 100,
            })],
        ]);

        const planet = {
            ...getDefaultPlanetData(),
            id: 'nova:128',
            name: 'Earth',
            techLevel: 5,
            government: 128,
        };

        const mockGameData = {
            ids: Promise.resolve({ Ship: [...ships.keys()] }),
            data: {
                Planet: { get: async () => planet },
                Ship: {
                    get: async (id: string) => {
                        const found = ships.get(id);
                        if (!found) throw new Error('missing');
                        return found;
                    },
                },
            },
        } as unknown as GameDataInterface;

        const candidates = await resolveBarEscortCandidates(mockGameData, 'nova:128', {
            gameDate: 42,
            gameMode: 'story',
        });

        expect(candidates.length).toBe(3);
        // Never mislabels nova:128 as "Valkyrie Interceptor"
        const shuttle = candidates.find(c => c.id === 'nova:128');
        expect(shuttle?.shipType).toBe('Shuttle');
        expect(shuttle?.terms).toEqual(escortTerms('nova:128', { cost: 25_000 }));
        expect(shuttle?.shields).toBe(30);
        expect(shuttle?.armor).toBe(15);

        const valkyrie = candidates.find(c => c.id === 'nova:137');
        expect(valkyrie?.shipType).toBe('Valkyrie');
        expect(valkyrie?.terms).toEqual(escortTerms('nova:137', { cost: 280_000 }));

        // Excludes out-of-tech foreign government hull and debug hull
        expect(candidates.some(c => c.id === 'nova:210')).toBeFalse();
        expect(candidates.some(c => c.id === 'debug:planetbuster')).toBeFalse();
    });
});
