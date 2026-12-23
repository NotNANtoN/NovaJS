import 'jasmine';
import {
    addPlanetHangarTons,
    computeOutfitHangarDiscount,
    computeShipHangarDiscount,
    conquestCommodityInfo,
    evaluateConquestLandingAutoSell,
    formatConquestAutoSellReceipt,
    getHangarDiscountHintForOutfit,
    getHangarDiscountHintForShip,
    getPlanetHangarInventory,
    getRareMaterialProfile,
    RARE_MATERIAL_PROFILES,
    removePlanetHangarTons,
    totalPlanetHangarTons,
} from './conquest_cargo';
import {
    applyCombatReceipt,
    CombatLedger,
    copyCombatResources,
    mergeCombatPlayerState,
    noteServerHolds,
} from './combat_resources';
import { Entity } from 'nova_ecs/entity';
import { ShipComponent } from './ship_component';
import { PlayerStateComponent } from './player_state';
import { CONQUEST_SOL_PLANET, CONQUEST_SOL_SYSTEM } from './conquest_config';
import { ConquestMatchController } from './conquest_match';
import {
    clonePlanetHangar,
    createInitialPlayerState,
    decodePlayerState,
    PlanetHangar,
    toPersistentPlayerState,
} from './player_state';
import { MockGameData } from 'novadatainterface/MockGameData';
import { getDefaultPlanetData } from 'novadatainterface/PlanetData';
import { getDefaultShipData } from 'novadatainterface/ShipData';
import { getDefaultOutfitData } from 'novadatainterface/OutfitData';
import { getDefaultSystemData } from 'novadatainterface/SystemData';

describe('Grounded Hard-SF Rare Materials, Per-Planet Hangar Storage & Fabrication Discounts', () => {
    it('maps all 6 grounded Hard-SF rare/jackpot materials with lore, discount rules, and legacy aliases', () => {
        expect(RARE_MATERIAL_PROFILES.length).toBe(6);
        for (const profile of RARE_MATERIAL_PROFILES) {
            expect(profile.lore.length).toBeGreaterThan(40);
            expect(profile.origin.length).toBeGreaterThan(10);
            expect(profile.discountPercent).toBeGreaterThanOrEqual(20);
            expect(profile.requiredTons).toBeGreaterThanOrEqual(2);
            expect(getRareMaterialProfile(profile.name)?.name).toBe(profile.name);
        }

        // Legacy save aliases resolve cleanly to grounded Hard-SF materials
        expect(conquestCommodityInfo('Quantum Dust').name).toBe('Exotic Matter');
        expect(conquestCommodityInfo('Relic Alloys').name).toBe('Exotic Matter');
        expect(conquestCommodityInfo('Rare Crystals').name).toBe('Helium-3 Isotope');
        expect(conquestCommodityInfo('Exotic Minerals').name).toBe('Platinum-Group Metals');
        expect(conquestCommodityInfo('Salvage Core').name).toBe('Salvage Core');
    });

    it('separates bulk auto-sell from rare/jackpot Hangar storage on landing and formats a clear receipt', () => {
        const holds = [
            { commodity: 'Silicates', tons: 4, isMissionCargo: false },
            { commodity: 'Platinum-Group Metals', tons: 2, isMissionCargo: false },
            { commodity: 'Exotic Matter', tons: 1, isMissionCargo: false },
        ];
        const res = evaluateConquestLandingAutoSell({
            holds,
            landedPlanetId: 'nova:earth',
            landedIsStation: true,
            landedInhabited: true,
            storeRaresInHangar: true,
        });

        // Bulk Silicates auto-sold (+25% station bonus = 4 * 900 * 1.25 = 4,500 cr)
        expect(res.report.totalTonsSold).toBe(4);
        expect(res.report.totalCredits).toBe(4_500);
        // Rares & jackpots routed to local Hangar instead of auto-liquidating
        expect(res.report.totalTonsStored).toBe(3);
        expect(res.report.storedHangarItems?.length).toBe(2);
        expect(res.remainingHolds).toEqual([]);

        const receipt = formatConquestAutoSellReceipt(res.report, 'Titan Station');
        expect(receipt).toContain('Sold 4t cargo at Titan Station');
        expect(receipt).toContain('Stored in Titan Station Hangar');
        expect(receipt).toContain('2t Platinum-Group Metals');
        expect(receipt).toContain('1t Exotic Matter');
    });

    it('computes planet-local fabrication discounts for ships and outfits only on the planet storing the material', () => {
        const hangar: PlanetHangar = {};
        addPlanetHangarTons(hangar, 'nova:earth', 'Platinum-Group Metals', 2);
        addPlanetHangarTons(hangar, 'nova:earth', 'Exotic Matter', 2);
        addPlanetHangarTons(hangar, 'nova:mars', 'Metallic Hydrogen', 3);

        expect(totalPlanetHangarTons(hangar, 'nova:earth')).toBe(4);
        expect(totalPlanetHangarTons(hangar, 'nova:mars')).toBe(3);
        expect(getPlanetHangarInventory(hangar, 'nova:earth').map(e => e.commodity)).toEqual([
            'Exotic Matter',
            'Platinum-Group Metals',
        ]);

        // Vell-os Dart on Earth gets -35% from 2t Exotic Matter; on Mars gets none!
        const dart = { id: 'nova:173', name: 'Vell-os Dart', cost: 200_000 };
        const dartEarth = computeShipHangarDiscount(dart, hangar, 'nova:earth');
        expect(dartEarth?.material).toBe('Exotic Matter');
        expect(dartEarth?.discountPercent).toBe(35);
        expect(dartEarth?.discountedPrice).toBe(130_000);
        expect(computeShipHangarDiscount(dart, hangar, 'nova:mars')).toBeUndefined();

        // Heavy Warship on Mars gets -25% from 3t Metallic Hydrogen
        const cruiser = { id: 'nova:141', name: 'Starbridge', cost: 1_000_000 };
        const cruiserMars = computeShipHangarDiscount(cruiser, hangar, 'nova:mars');
        expect(cruiserMars?.material).toBe('Metallic Hydrogen');
        expect(cruiserMars?.discountedPrice).toBe(750_000);

        // Weapon/Shield outfit on Earth gets -25% from 2t Platinum-Group Metals
        const weapon = { id: 'nova:200', name: 'Heavy Blaster', price: 40_000, weapons: { 'nova:128': 1 } };
        const wDisc = computeOutfitHangarDiscount(weapon, hangar, 'nova:earth');
        expect(wDisc?.material).toBe('Platinum-Group Metals');
        expect(wDisc?.discountedPrice).toBe(30_000);

        // Removing tons cleans up empty planet entries cleanly
        expect(removePlanetHangarTons(hangar, 'nova:mars', 'Metallic Hydrogen', 3)).toBe(3);
        expect(hangar['nova:mars']).toBeUndefined();
    });

    it('persists planetHangar server-authoritatively across landing, discounted ship/outfit buys, and manual sell_hangar', async () => {
        const gameData = new MockGameData();
        const earth = {
            ...getDefaultPlanetData(),
            id: CONQUEST_SOL_PLANET,
            name: 'Earth',
            position: [0, 0] as [number, number],
            flags: 0x0001 | 0x0002 | 0x0004 | 0x0008,
            canLand: true,
            inhabited: true,
            techLevel: 10,
            hasShipyard: true,
            hasOutfitter: true,
            hasCommodityExchange: true,
        };
        const shuttle = {
            ...getDefaultShipData(),
            id: 'nova:128',
            name: 'Shuttle',
            cost: 10_000,
            cargoCapacity: 30,
            fuelCapacity: 300,
            maxGuns: 2,
            maxTurrets: 1,
            physics: { ...getDefaultShipData().physics, freeMass: 40 },
        };
        const warship = {
            ...getDefaultShipData(),
            id: 'nova:141',
            name: 'Starbridge',
            cost: 400_000,
            techLevel: 1,
            displayWeight: 10,
            cargoCapacity: 40,
            fuelCapacity: 400,
            physics: { ...getDefaultShipData().physics, freeMass: 60 },
        };
        const laser = {
            ...getDefaultOutfitData(),
            id: 'nova:128',
            name: 'Heavy Laser',
            price: 100_000,
            techLevel: 1,
            displayWeight: 10,
            max: 4,
            weapons: { 'nova:128': 1 },
            physics: { ...getDefaultOutfitData().physics, freeMass: 5 },
        };
        const sol = {
            ...getDefaultSystemData(),
            id: CONQUEST_SOL_SYSTEM,
            planets: [CONQUEST_SOL_PLANET],
        };
        gameData.data.Planet.get = async () => earth;
        gameData.data.System.get = async () => sol;
        gameData.data.Ship.get = async (id: string) => (id === warship.id ? warship : shuttle);
        gameData.data.Outfit.get = async () => laser;
        const ids = await gameData.ids;
        ids.Planet = [CONQUEST_SOL_PLANET];
        ids.System = [CONQUEST_SOL_SYSTEM];
        ids.Ship = [shuttle.id, warship.id];
        ids.Outfit = [laser.id];
        ids.Weapon = [];

        let savedRecord = toPersistentPlayerState({
            ...createInitialPlayerState(),
            gameMode: 'ffa_mega',
            credits: 350_000,
            shipId: shuttle.id,
            currentSystem: CONQUEST_SOL_SYSTEM,
            cargoCapacity: 30,
        });
        let savedHangarSnapshots: PlanetHangar[] = [];
        const store = {
            ready: Promise.resolve(),
            get: async () => savedRecord,
            getOrCreate: async () => savedRecord,
            save: async (_t: string, st: typeof savedRecord) => { savedRecord = st; return 1; },
            saveCombatResources: (
                _t: string,
                balance: NonNullable<typeof savedRecord.combatResources>,
                credits?: number,
                holds?: typeof savedRecord.holds,
                planetHangar?: PlanetHangar,
            ) => {
                savedRecord.combatResources = copyCombatResources(balance);
                if (credits !== undefined) savedRecord.credits = credits;
                if (holds !== undefined) savedRecord.holds = holds;
                if (planetHangar !== undefined) {
                    savedRecord.planetHangar = clonePlanetHangar(planetHangar);
                    savedHangarSnapshots.push(clonePlanetHangar(planetHangar));
                }
                return 1;
            },
            snapshot: async () => ({ id: '1', createdAt: 0, reason: 'manual' as const, state: savedRecord }),
            archiveSnapshot: async () => ({ id: '1', createdAt: 0, reason: 'manual' as const, state: savedRecord }),
            getSnapshots: async () => [],
            restoreSnapshot: async () => savedRecord,
            bindPeer: () => {},
            getTokenForPeer: () => 'pilot-hangar',
            flush: async () => {},
        };

        const ledger = new CombatLedger(store, gameData);
        ledger.conquestMatchController = new ConquestMatchController();
        const authority = await ledger.get('pilot-hangar');
        authority.position = [1_450, 0];
        authority.system = CONQUEST_SOL_SYSTEM;

        // Server places 3t Metallic Hydrogen + 2t Platinum-Group Metals + 2t Exotic Matter + 2t Silicates in hold
        noteServerHolds('peer-h', [
            { commodity: 'Metallic Hydrogen', tons: 3, isMissionCargo: false },
            { commodity: 'Platinum-Group Metals', tons: 2, isMissionCargo: false },
            { commodity: 'Exotic Matter', tons: 2, isMissionCargo: false },
            { commodity: 'Silicates', tons: 2, isMissionCargo: false },
        ], ledger.reconciliation, authority);

        const clientState = decodePlayerState(savedRecord);
        if (clientState._tag !== 'Right') throw new Error('Expected valid PlayerState');
        const st = clientState.right;
        st.combatResources = copyCombatResources(authority.balance);

        // 1) Client cannot forge planetHangar via replication merge
        const forged = {
            ...st,
            planetHangar: { [CONQUEST_SOL_PLANET]: { 'Exotic Matter': 99 } },
        };
        const merged = mergeCombatPlayerState(st, forged, {
            source: 'peer-h',
            owner: 'peer-h',
            localUuid: 'server',
            localIsAdmin: true,
            peerIsAdmin: false,
            localEntity: undefined,
            world: undefined,
        });
        expect(merged.planetHangar).toEqual({});

        // 2) Landing at Earth auto-sells 2t Silicates (+1,800 cr) and stores all 7t rares in Earth Hangar!
        const openReceipt = await ledger.transact('pilot-hangar', {
            action: 'open',
            planet: CONQUEST_SOL_PLANET,
            revision: authority.balance.revision,
            state: st,
        });
        applyCombatReceipt(st, openReceipt);
        expect(openReceipt.autoSellReport?.totalTonsSold).toBe(2);
        expect(openReceipt.autoSellReport?.totalTonsStored).toBe(7);
        expect(st.credits).toBe(350_000 + 1_800);
        expect(st.planetHangar?.[CONQUEST_SOL_PLANET]).toEqual({
            'Metallic Hydrogen': 3,
            'Platinum-Group Metals': 2,
            'Exotic Matter': 2,
        });

        // 3) Buying Heavy Laser (100,000 cr) consumes 2t Platinum-Group Metals for -25% (75,000 cr)!
        const buyReceipt = await ledger.transact('pilot-hangar', {
            action: 'buy',
            planet: CONQUEST_SOL_PLANET,
            item: laser.id,
            outfits: [],
            revision: authority.balance.revision,
            state: st,
        });
        applyCombatReceipt(st, buyReceipt);
        expect(buyReceipt.appliedDiscount?.material).toBe('Platinum-Group Metals');
        expect(buyReceipt.appliedDiscount?.discountedPrice).toBe(75_000);
        expect(st.credits).toBe(351_800 - 75_000);
        expect(st.planetHangar?.[CONQUEST_SOL_PLANET]?.['Platinum-Group Metals']).toBeUndefined();

        // 4) Manual sell_hangar sells 1t Exotic Matter for 12,000 cr!
        const sellReceipt = await ledger.transact('pilot-hangar', {
            action: 'sell_hangar',
            planet: CONQUEST_SOL_PLANET,
            item: 'Exotic Matter',
            quantity: 1,
            revision: authority.balance.revision,
            state: st,
        });
        applyCombatReceipt(st, sellReceipt);
        expect(sellReceipt.soldHangarCredits).toBe(12_000);
        expect(st.credits).toBe(276_800 + 12_000);
        expect(st.planetHangar?.[CONQUEST_SOL_PLANET]?.['Exotic Matter']).toBe(1);

        // 5) Buying Starbridge (400,000 cr) consumes 3t Metallic Hydrogen (-25% -> 300,000 cr - 8,000 trade-in = 292,000 cr? Wait: check credits!)
        // Give exact credits needed for discounted hull (292,000 cr) and verify discount applies!
        st.credits = 295_000;
        authority.state.credits = 295_000;
        const shipReceipt = await ledger.transact('pilot-hangar', {
            action: 'ship',
            planet: CONQUEST_SOL_PLANET,
            item: warship.id,
            outfits: [],
            revision: authority.balance.revision,
            state: st,
        });
        applyCombatReceipt(st, shipReceipt);
        expect(shipReceipt.appliedDiscount?.material).toBe('Metallic Hydrogen');
        expect(shipReceipt.appliedDiscount?.discountedPrice).toBe(300_000);
        expect(st.credits).toBe(295_000 - (300_000 - 8_000));
        expect(st.planetHangar?.[CONQUEST_SOL_PLANET]?.['Metallic Hydrogen']).toBeUndefined();
        expect(savedHangarSnapshots.length).toBeGreaterThanOrEqual(4);

        // 6) Escape-pod / Arena death replaceHull keeps authoritative hull, ShipComponent, and state synced
        //    so project() never reverts a respawned Shuttle sprite back to the destroyed warship!
        const respawnEntity = new Entity('respawn-test')
            .addComponent(PlayerStateComponent, st)
            .addComponent(ShipComponent, { id: shuttle.id });
        const preRev = authority.balance.revision;
        authority.replaceHull(shuttle, {
            cargoCapacity: shuttle.cargoCapacity,
            holds: [],
            fuel: shuttle.fuelCapacity,
            activeMissions: [],
        });
        expect(authority.balance.shipId).toBe(shuttle.id);
        expect(authority.balance.revision).toBeGreaterThan(preRev);
        authority.project(respawnEntity);
        expect(respawnEntity.components.get(ShipComponent)?.id).toBe(shuttle.id);
        expect(respawnEntity.components.get(PlayerStateComponent)?.shipId).toBe(shuttle.id);
    });

    it('provides custom sprite iconIds, intuitive role tags, and capped discount hints for Shipyard & Outfitter', () => {
        for (const prof of RARE_MATERIAL_PROFILES) {
            expect(prof.iconId.startsWith('conquest:ore_')).toBeTrue();
            expect(prof.symbol.length).toBeGreaterThan(0);
            expect(prof.roleTag.length).toBeGreaterThan(4);
        }

        const dart = { id: 'nova:173', name: 'Vell-os Dart', cost: 200_000 };
        const tip = getHangarDiscountHintForShip(dart, {}, 'nova:earth');
        expect(tip?.active).toBeFalse();
        expect(tip?.material).toBe('Exotic Matter');
        expect(tip?.summary).toContain('0/2t');

        const active = getHangarDiscountHintForShip(dart, { 'nova:earth': { 'Exotic Matter': 3 } }, 'nova:earth');
        expect(active?.active).toBeTrue();
        expect(active?.summary).toContain('max 2t used');
        expect(active?.savedCredits).toBe(70_000);

        const thruster = {
            id: 'conquest:hyperthrusters',
            name: 'Hyperthrusters',
            price: 60_000,
            physics: { acceleration: 50 },
        };
        const outTip = getHangarDiscountHintForOutfit(thruster, {}, 'nova:earth');
        expect(outTip?.active).toBeFalse();
        expect(outTip?.material).toBe('Helium-3 Isotope');
        expect(outTip?.symbol).toBe('⚡');
    });
});
