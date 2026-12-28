import { getDefaultPlanetData } from 'novadatainterface/PlanetData';
import {
    formatShopItemDescription,
    formatShopItemName,
    hasRequiredTechnology,
    hasSpaceportService,
    hashSample,
    isPurchaseAvailable,
    isPurchaseUnlocked,
    resolveSpaceportPlanetData,
} from './availability';
import { createInitialPlayerState } from '../nova_plugin/player_state';

describe('spaceport availability', () => {
    const planet = {
        ...getDefaultPlanetData(),
        techLevel: 7,
        specialTech: [14, 20, 55],
    };

    it('allows base and explicitly special technology', () => {
        expect(hasRequiredTechnology(7, planet)).toBe(true);
        expect(hasRequiredTechnology(14, planet)).toBe(true);
        expect(hasRequiredTechnology(15, planet)).toBe(false);
    });

    describe('Require / Contribute gating', () => {
        // Retail: Capital Ships License contributes high 0x40; Pegasus
        // requires it. Normal hulls contribute low bit 1, most weapons
        // require it; Chrome Valk Upgrade requires a Starbridge.
        const pegasus = { techLevel: 1, availabilityNCB: '', require: [0x40, 0] };
        const blaster = { techLevel: 1, availabilityNCB: '', require: [0, 1] };
        const chromeValk = {
            techLevel: 1, availabilityNCB: '', require: [0, 0x80000001],
        };

        it('stays permissive when no contribute is supplied', () => {
            expect(isPurchaseAvailable(pegasus, planet)).toBe(true);
            expect(isPurchaseUnlocked(pegasus, planet)).toBe(true);
        });

        it('requires license bits for licensed hulls', () => {
            expect(isPurchaseAvailable(pegasus, planet, new Set(), undefined,
                [0, 1])).toBe(false);
            expect(isPurchaseUnlocked(pegasus, planet, new Set(), undefined,
                [0, 1])).toBe(false);
            expect(isPurchaseAvailable(pegasus, planet, new Set(), undefined,
                [0x40, 1])).toBe(true);
        });

        it('requires every Require bit, including the sign bit', () => {
            expect(isPurchaseAvailable(blaster, planet, new Set(), undefined,
                [0, 1])).toBe(true);
            expect(isPurchaseAvailable(blaster, planet, new Set(), undefined,
                [0, 0])).toBe(false);
            expect(isPurchaseAvailable(chromeValk, planet, new Set(), undefined,
                [0, 1])).toBe(false);
            expect(isPurchaseAvailable(chromeValk, planet, new Set(), undefined,
                [0, 0x80000001])).toBe(true);
        });

        it('passes items without a Require', () => {
            expect(isPurchaseAvailable({ techLevel: 1, availabilityNCB: '' },
                planet, new Set(), undefined, [0, 0])).toBe(true);
        });
    });

    it('evaluates AvailabilityNCB against mission bits', () => {
        expect(isPurchaseAvailable({
            techLevel: 1,
            availabilityNCB: 'b424',
        }, planet, new Set([424]))).toBe(true);
    });

    it('filters unavailable NCB items without mission bits', () => {
        const item = { techLevel: 1, availabilityNCB: 'b424' };
        expect(isPurchaseAvailable(item, planet, [])).toBe(false);
        expect(isPurchaseAvailable(item, planet,
            new Set([424]))).toBe(true);
    });

    it('never stocks a variant hull with no display weight', () => {
        expect(isPurchaseAvailable({
            techLevel: 1,
            availabilityNCB: '',
            displayWeight: 0,
        }, planet)).toBe(false);
        expect(isPurchaseAvailable({
            techLevel: 1,
            availabilityNCB: '',
            displayWeight: 189,
        }, planet)).toBe(true);
    });

    it('treats a registered pilot as passing the P test', () => {
        const state = createInitialPlayerState();
        expect(isPurchaseAvailable({
            techLevel: 1,
            availabilityNCB: 'P30',
        }, planet, state)).toBe(true);
    });

    it('evaluates player-derived NCB context beyond mission bits', () => {
        const state = createInitialPlayerState();
        state.exploredSystems = ['nova:130'];
        state.daysSinceRegistration = 4;
        const outfits = new Map([['nova:1', { count: 1 }]]);
        expect(isPurchaseAvailable({
            techLevel: 1,
            availabilityNCB: 'G&E130&P5&O1',
        }, planet, state, outfits)).toBe(true);
    });

    it('maps spaceport service flags to their buttons', () => {
        const noOutfitter = { ...planet, flags: 0x01 | 0x08 };
        expect(hasSpaceportService(noOutfitter, 'shipyard')).toBe(true);
        expect(hasSpaceportService(noOutfitter, 'outfitter')).toBe(false);
        expect(hasSpaceportService(noOutfitter, 'commodity')).toBe(false);
    });

    it('uses authoritative Earth flags over a stale local schema', () => {
        const staleEarth = {
            ...getDefaultPlanetData(),
            id: 'nova:128',
            name: 'Cached Earth',
            flags: undefined,
            techLevel: undefined,
            specialTech: undefined,
            hasCommodityExchange: undefined,
            hasOutfitter: undefined,
            hasShipyard: undefined,
            hasBar: undefined,
        };
        const resolved = resolveSpaceportPlanetData(staleEarth, {
            id: 'nova:128',
            name: 'Earth',
            flags: 0x2214204f,
            techLevel: 12,
            specialTech: [14, 20],
        });
        expect(resolved).toEqual(jasmine.objectContaining({
            name: 'Earth',
            flags: 0x2214204f,
            techLevel: 12,
            specialTech: [14, 20],
            hasCommodityExchange: true,
            hasOutfitter: true,
            hasShipyard: true,
            hasBar: true,
        }));
    });

    it('does not invent services or unrestricted catalogs', () => {
        const stale = {
            ...getDefaultPlanetData(),
            flags: undefined,
            techLevel: undefined,
            specialTech: undefined,
        };
        const resolved = resolveSpaceportPlanetData(stale, {
            id: 'nova:159',
            name: 'Jupiter',
            flags: 0x20,
            techLevel: 0,
            specialTech: [],
        });
        expect(hasSpaceportService(resolved, 'commodity')).toBe(false);
        expect(hasSpaceportService(resolved, 'outfitter')).toBe(false);
        expect(hasSpaceportService(resolved, 'shipyard')).toBe(false);
        expect(hasSpaceportService(resolved, 'bar')).toBe(false);
        expect(hasRequiredTechnology(1, resolved)).toBe(false);
    });

    it('falls back to explicit local data for old id-only peers', () => {
        const local = {
            ...getDefaultPlanetData(),
            flags: undefined,
            techLevel: 7,
            specialTech: [14],
            hasCommodityExchange: false,
            hasOutfitter: true,
            hasShipyard: false,
            hasBar: true,
        };
        const resolved = resolveSpaceportPlanetData(local, {
            id: 'nova:legacy',
        });
        expect(resolved.techLevel).toBe(7);
        expect(resolved.specialTech).toEqual([14]);
        expect(hasSpaceportService(resolved, 'outfitter')).toBe(true);
        expect(hasSpaceportService(resolved, 'bar')).toBe(true);
        expect(hasSpaceportService(resolved, 'shipyard')).toBe(false);
    });

    it('treats completely absent catalog metadata conservatively', () => {
        const stale = {
            ...getDefaultPlanetData(),
            flags: undefined,
            techLevel: undefined,
            specialTech: undefined,
            hasCommodityExchange: undefined,
            hasOutfitter: undefined,
            hasShipyard: undefined,
            hasBar: undefined,
        };
        const resolved = resolveSpaceportPlanetData(stale, {
            id: 'nova:legacy',
        });
        expect(resolved.techLevel).toBe(-1);
        expect(hasRequiredTechnology(0, resolved)).toBe(false);
        expect(hasSpaceportService(resolved, 'bar')).toBe(false);
    });

    it('correctly maps Tau Prime services with flags 67', () => {
        const tauPrime = resolveSpaceportPlanetData(getDefaultPlanetData(), {
            id: 'nova:151',
            name: 'Tau Prime',
            flags: 67, // 0x43: canLand, commodity, bar
            techLevel: 0,
        });
        expect(hasSpaceportService(tauPrime, 'outfitter')).toBe(false);
        expect(hasSpaceportService(tauPrime, 'shipyard')).toBe(false);
        expect(hasSpaceportService(tauPrime, 'commodity')).toBe(true);
        expect(hasSpaceportService(tauPrime, 'bar')).toBe(true);
    });
    it('never stocks a ship with BuyRandom 0 (retail NPC/variant hulls)', () => {
        // Fed Carrier/Patrol variant hulls have displayWeight > 0 and empty NCB,
        // but BuyRandom 0. In EV Nova Bible, BuyRandom 0 means never sold.
        const npcVariant = {
            id: 'nova:218',
            techLevel: 14,
            availabilityNCB: '',
            displayWeight: 5,
            buyRandom: 0,
        };
        expect(isPurchaseAvailable(npcVariant, planet)).toBe(false);
        expect(isPurchaseUnlocked(npcVariant, planet)).toBe(false);
    });

    it('requires mission bits to unlock advanced ships like Fed Destroyer', () => {
        const fedDestroyer = {
            id: 'nova:141',
            techLevel: 14,
            availabilityNCB: 'b78 & P30',
            displayWeight: 175,
            buyRandom: 80,
        };
        const freshPilot = createInitialPlayerState();
        // Without bit 78, neither unlocked nor available
        expect(isPurchaseUnlocked(fedDestroyer, planet, freshPilot)).toBe(false);
        expect(isPurchaseAvailable(fedDestroyer, planet, freshPilot)).toBe(false);

        // With bit 78 granted
        freshPilot.missionBits[78] = true;
        expect(isPurchaseUnlocked(fedDestroyer, planet, freshPilot)).toBe(true);
    });

    it('varies ship stock by day using deterministic BuyRandom rolls', () => {
        const earthPlanet = {
            ...planet,
            id: 'nova:128',
        };
        const ship = {
            id: 'nova:133',
            techLevel: 5,
            availabilityNCB: '',
            displayWeight: 189,
            buyRandom: 50,
        };
        const state = createInitialPlayerState();

        // Sample across multiple days to verify some days have it and some do not
        const daysWithStock: number[] = [];
        const daysWithoutStock: number[] = [];
        for (let day = 0; day < 20; day++) {
            state.gameDate = day;
            const sample = hashSample(`nova:128:${day}:nova:133`);
            const available = isPurchaseAvailable(ship, earthPlanet, state);
            if (sample < 50) {
                expect(available).toBe(true);
                daysWithStock.push(day);
            } else {
                expect(available).toBe(false);
                daysWithoutStock.push(day);
            }
        }
        expect(daysWithStock.length).toBeGreaterThan(0);
        expect(daysWithoutStock.length).toBeGreaterThan(0);
    });

    it('always stocks a ship with BuyRandom 100 on every day', () => {
        const earthPlanet = {
            ...planet,
            id: 'nova:128',
        };
        const ship = {
            id: 'nova:167',
            techLevel: 4,
            availabilityNCB: '',
            displayWeight: 197,
            buyRandom: 100,
        };
        const state = createInitialPlayerState();
        for (let day = 0; day < 10; day++) {
            state.gameDate = day;
            expect(isPurchaseAvailable(ship, earthPlanet, state)).toBe(true);
        }
    });
});
describe('Conquest outfitter stock cleanup', () => {
    const conquestState = {
        ...createInitialPlayerState(),
        gameMode: 'conquest' as const,
    };
    const solPlanet = {
        ...getDefaultPlanetData(),
        id: 'nova:128',
        name: 'Earth',
        techLevel: 15,
        hasOutfitter: true,
    };
    const auroraPlanet = {
        ...getDefaultPlanetData(),
        id: 'nova:278',
        name: 'Aurora',
        techLevel: 15,
        hasOutfitter: true,
    };

    it('excludes no-op, unused, and arena-irrelevant outfits from Conquest and FFA outfitter stock', () => {
        const ffaState = {
            ...createInitialPlayerState(),
            gameMode: 'ffa' as const,
        };
        const removedIds = [
            184, 185, 186, 187, 189, 191, 197, 201, 202,
            203, 212, 227, 238, 239, 240, 241, 242, 243,
            256, 271,
        ];
        for (const num of removedIds) {
            const outfit = {
                id: `nova:${num}`,
                techLevel: 1,
                availabilityNCB: '',
                displayWeight: 10,
                price: 5000,
            };
            for (const [modeLabel, state] of [['Conquest', conquestState], ['FFA', ffaState]] as const) {
                expect(isPurchaseAvailable(outfit, solPlanet, state))
                    .withContext(`Sol (${modeLabel}) should not stock nova:${num}`)
                    .toBe(false);
                expect(isPurchaseAvailable(outfit, auroraPlanet, state))
                    .withContext(`Aurora (${modeLabel}) should not stock nova:${num}`)
                    .toBe(false);
            }
        }
    });

    it('retains functional Conquest outfits at Sol and Aurora', () => {
        const sharedWorkingIds = [129, 188, 190, 192, 193, 195, 199, 228, 262, 270, 437];
        for (const num of sharedWorkingIds) {
            const outfit = {
                id: `nova:${num}`,
                techLevel: 5,
                availabilityNCB: '',
                displayWeight: 10,
                price: 10000,
            };
            expect(isPurchaseAvailable(outfit, solPlanet, conquestState))
                .withContext(`Sol should stock nova:${num}`)
                .toBe(true);
            expect(isPurchaseAvailable(outfit, auroraPlanet, conquestState))
                .withContext(`Aurora should stock nova:${num}`)
                .toBe(true);
        }
    });
});

describe('formatShopItemDescription registration and license cleanup', () => {
    it('strips EV Nova registration and shareware nag sentences in both Story and Conquest modes', () => {
        const cases: ReadonlyArray<readonly [string, string]> = [
            [
                'The Starbridge is a nimble escort. You must register EV Nova to purchase this ship.',
                'The Starbridge is a nimble escort.',
            ],
            [
                'Heavy ion cannon. Note: This item is only available in the registered version of EV Nova.',
                'Heavy ion cannon.',
            ],
            [
                'Long-range missile pod. Unregistered players may not purchase this outfit.',
                'Long-range missile pod.',
            ],
            [
                'Experimental shield capacitor. Available only to registered users.',
                'Experimental shield capacitor.',
            ],
            [
                'Compact reactor core. Please register your copy of the game with Ambrosia Software!',
                'Compact reactor core.',
            ],
            [
                'Advanced hull plating. This upgrade requires registration before installation.',
                'Advanced hull plating.',
            ],
            [
                'Fast courier hull. In the shareware version, you need to register the game to fly this.',
                'Fast courier hull.',
            ],
            [
                'Fast blaster (only available in the registered copy of EV Nova). Reliable against fighters.',
                'Fast blaster. Reliable against fighters.',
            ],
            [
                'Polaris interceptor. (Note: Requires registering EV Nova to buy.)',
                'Polaris interceptor.',
            ],
            [
                'Heavy frigate. Registered players receive full shipyard access.',
                'Heavy frigate.',
            ],
        ];
        for (const [input, expected] of cases) {
            expect(formatShopItemDescription(input, 'nova:140', false))
                .withContext(`Story mode failed for: ${input}`)
                .toBe(expected);
            expect(formatShopItemDescription(input, 'nova:140', true))
                .withContext(`Conquest mode failed for: ${input}`)
                .toBe(expected);
        }
    });

    it('preserves legitimate in-universe lore containing registered or registry', () => {
        const lore = 'The Starbridge is registered with the Federation Navy and listed in the official Starship Registry.';
        expect(formatShopItemDescription(lore, 'nova:140', false)).toBe(lore);
        expect(formatShopItemDescription(lore, 'nova:140', true)).toBe(lore);
    });

    it('strips government license sentences only in Conquest/FFA mode and leaves conquest:* items untouched', () => {
        const desc = 'Fast interceptor. Requires a valid Federation Heavy Weapons License. You must register EV Nova to fly it.';
        expect(formatShopItemDescription(desc, 'nova:144', false))
            .toBe('Fast interceptor. Requires a valid Federation Heavy Weapons License.');
        expect(formatShopItemDescription(desc, 'nova:144', true))
            .toBe('Fast interceptor.');

        const conquestDesc = 'Attunes your pilot to Vell-os vessels. Requires a valid Psychic License.';
        expect(formatShopItemDescription(conquestDesc, 'conquest:vellos_dart_license', true))
            .toBe(conquestDesc);
    });

    it('strips Escape Velocity: Nova, demo/trial/full version, and once-you-register nags while preserving abbreviations and verb permit', () => {
        expect(
            formatShopItemDescription(
                'Built by StarWorks Inc. for deep space. Only available once you register Escape Velocity: Nova.',
                'nova:140',
                false,
            ),
        ).toBe('Built by StarWorks Inc. for deep space.');

        expect(
            formatShopItemDescription(
                'Mk. IV blaster rated at 3.5 GW by Dr. Vance of U.S. Space Command. Not available in the demo version.',
                'nova:128',
                false,
            ),
        ).toBe('Mk. IV blaster rated at 3.5 GW by Dr. Vance of U.S. Space Command.');

        expect(
            formatShopItemDescription(
                'Heavy cruiser. Unlocks after you register Nova or upgrade from the trial version to the full version.',
                'nova:143',
                true,
            ),
        ).toBe('Heavy cruiser.');

        // Verb "permit" is preserved in Conquest mode, while noun permit phrases are stripped.
        expect(
            formatShopItemDescription(
                'Its spacious bays permit heavy weaponry. Requires a government permit to purchase.',
                'nova:141',
                true,
            ),
        ).toBe('Its spacious bays permit heavy weaponry.');
        expect(
            formatShopItemDescription(
                'Fast scout. You must hold a special permit. Requires a weapons permit.',
                'nova:141',
                true,
            ),
        ).toBe('Fast scout.');
    });

    it('expands EV Nova {P30}, {bNNN}, and {G} templates and normalizes Mac CR line endings', () => {
        const thunderheadBay =
            'The schematics look impressive.\r\rRequires: Fighter Bay {P30"License" "License, REQUIRES YOU TO REGISTER EV NOVA"}'
            + '{b424 "\rYou stare at this item." ""}';
        expect(formatShopItemDescription(thunderheadBay, 'nova:165', true))
            .toBe('The schematics look impressive.');
        expect(formatShopItemDescription(thunderheadBay, 'nova:165', false))
            .toBe('The schematics look impressive.\n\nRequires: Fighter Bay License');

        const chaingun =
            'High cyclic rate for an extended firefight{b424 ".\r\rYou stare sadly." "."}';
        expect(formatShopItemDescription(chaingun, 'nova:169', true))
            .toBe('High cyclic rate for an extended firefight.');
        const bits: boolean[] = [];
        bits[424] = true;
        expect(formatShopItemDescription(chaingun, 'nova:169', false, { missionBits: bits }))
            .toBe('High cyclic rate for an extended firefight.\n\nYou stare sadly.');

        const torpTube =
            'Fires while cloaked{P30"." ".\r\rREQUIRES YOU TO REGISTER EV NOVA"}';
        expect(formatShopItemDescription(torpTube, 'nova:280', true))
            .toBe('Fires while cloaked.');

        const carbonFiber = '"It will degrade over time, {G"mate" "ma\'am"}," he says.';
        expect(formatShopItemDescription(carbonFiber, 'nova:360', true, { gender: 'female' }))
            .toBe('"It will degrade over time, ma\'am," he says.');
        expect(formatShopItemDescription(carbonFiber, 'nova:360', true, { gender: 'male' }))
            .toBe('"It will degrade over time, mate," he says.');
    });

    it('strips leading EV Nova semicolon markers from shop item names', () => {
        expect(formatShopItemName(';T1 Strength')).toBe('T1 Strength');
        expect(formatShopItemName('; T2 Strength')).toBe('T2 Strength');
        expect(formatShopItemName('Winter Tempest')).toBe('Winter Tempest');
    });

    it('runs in linear O(N) time on large adversarial inputs without regex backtracking', () => {
        const longNoPunct = 'a '.repeat(25_000) + '('.repeat(5_000) + ' reliable hull.';
        const start = performance.now();
        const result = formatShopItemDescription(longNoPunct, 'nova:128', true);
        const elapsedMs = performance.now() - start;
        expect(result.endsWith('reliable hull.')).toBeTrue();
        expect(elapsedMs).toBeLessThan(100);
    });
});
