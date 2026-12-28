import { getDefaultShipData } from 'novadatainterface/ShipData';
import { ALL_CONQUEST_UPGRADE_HULLS, CONQUEST_SOL_SYSTEM } from './conquest_config';
import { ConquestMatchController } from './conquest_match';
import {
    ARENA_ESCAPE_POD_TIER_DROP_BY_SHIP_ID,
    BASIC_ESCAPE_POD_SHIP_ID,
    ESCAPE_POD_RETAIL_MESSAGE,
    findEscapePodOutfit,
    persEscapePodDisposition,
    recoverPilotAfterEscapePod,
    resolveArenaEscapePodTierDropShipId,
} from './escape_pod';
import { MEGA_HUB_SPECS } from './mega_system_hubs';
import {
    createInitialPlayerState,
    toPersistentPlayerState,
} from './player_state';

describe('escape pod rules', () => {
    it('finds a positive-count ModType 11 outfit', () => {
        const outfits = new Map([
            ['armor', { count: 2 }],
            ['empty-pod', { count: 0 }],
            ['pod', { count: 1 }],
        ]);
        const escapePodIds = new Set(['empty-pod', 'pod']);

        expect(findEscapePodOutfit(outfits, id => ({
            isEscapePod: escapePodIds.has(id),
        }))).toBe('pod');
    });

    it('replaces ship inventory while preserving the pilot record', () => {
        const state = createInitialPlayerState();
        state.shipId = 'nova:200';
        state.credits = 543_210;
        state.kills = 42;
        state.legalRecords = { 'nova:128': -50 };
        state.holds = [
            { commodity: 'Food', tons: 4, isMissionCargo: false },
            { commodity: 'mission', tons: 3, isMissionCargo: true },
        ];
        state.activeMissions = [{
            missionId: 'mission',
            state: 'active',
            cargo: { type: 1, quantity: 3 },
        }];
        const basicHull = {
            ...getDefaultShipData(),
            id: 'nova:128',
            cargoCapacity: 10,
            fuelCapacity: 300,
            outfits: {
                'nova:128': 1,
            },
        };

        const recovered = recoverPilotAfterEscapePod(
            toPersistentPlayerState(state), basicHull);

        expect(recovered.playerState.shipId).toBe('nova:128');
        expect(recovered.playerState.cargoCapacity).toBe(10);
        expect(recovered.playerState.fuel).toBe(300);
        expect(recovered.playerState.holds).toEqual([]);
        expect(recovered.playerState.activeMissions[0].cargo?.quantity)
            .toBe(0);
        expect(recovered.outfits).toEqual(new Map([
            ['nova:128', { count: 1 }],
        ]));
        expect(recovered.playerState.credits).toBe(543_210);
        expect(recovered.playerState.kills).toBe(42);
        expect(recovered.playerState.legalRecords)
            .toEqual({ 'nova:128': -50 });
        expect(state.shipId).toBe('nova:200');
        expect(state.holds.length).toBe(2);
    });

    it('uses the retail escape-pod rescue wording', () => {
        expect(ESCAPE_POD_RETAIL_MESSAGE).toContain(
            'a passing prospector picks up your distress beacon');
        expect(ESCAPE_POD_RETAIL_MESSAGE).toContain(
            'scratch up enough money to buy a new ship');
    });

    it('suppresses only the visible pers pod for govt flag 0x0100', () => {
        expect(persEscapePodDisposition(0, 0x0100)).toBe('none');
        expect(persEscapePodDisposition(0x0002, 0)).toBe('launch');
        expect(persEscapePodDisposition(0x0002, 0x0100)).toBe('suppress');
    });

    it('maps every Arena hub & upgrade hull to an acyclic 1-tier-drop chain ending at Shuttle', () => {
        const expectedShipIds = new Set<string>(ALL_CONQUEST_UPGRADE_HULLS);
        for (const hub of MEGA_HUB_SPECS) {
            for (const shipNum of hub.shipNums) {
                expectedShipIds.add(`nova:${shipNum}`);
            }
        }
        for (const shipId of expectedShipIds) {
            expect(ARENA_ESCAPE_POD_TIER_DROP_BY_SHIP_ID[shipId]).toBeDefined();
            let cur = shipId;
            const seen = new Set<string>();
            for (let step = 0; step < 12 && cur !== BASIC_ESCAPE_POD_SHIP_ID; step++) {
                expect(seen.has(cur)).toBeFalse();
                seen.add(cur);
                cur = resolveArenaEscapePodTierDropShipId(cur);
            }
            expect(cur).toBe(BASIC_ESCAPE_POD_SHIP_ID);
        }

        // Spot-check key faction progression chains
        expect(resolveArenaEscapePodTierDropShipId('nova:143')).toBe('nova:141'); // Fed Carrier -> Fed Destroyer
        expect(resolveArenaEscapePodTierDropShipId('nova:141')).toBe('nova:140'); // Fed Destroyer -> IDA Frigate
        expect(resolveArenaEscapePodTierDropShipId('nova:164')).toBe('nova:162'); // Polaris Raven -> Scarab
        expect(resolveArenaEscapePodTierDropShipId('nova:162')).toBe('nova:158'); // Polaris Scarab -> Arachnid
        expect(resolveArenaEscapePodTierDropShipId('nova:175')).toBe('nova:174'); // Vell-os Javelin -> Arrow
        expect(resolveArenaEscapePodTierDropShipId('nova:174')).toBe('nova:173'); // Vell-os Arrow -> Dart
        expect(resolveArenaEscapePodTierDropShipId('nova:173')).toBe('nova:128'); // Vell-os Dart -> Shuttle
        expect(resolveArenaEscapePodTierDropShipId('nova:378')).toBe('nova:147'); // Kestrel -> Pirate Carrier
        expect(resolveArenaEscapePodTierDropShipId('nova:380')).toBe('nova:153'); // Thunderforge -> Aurora Carrier
        expect(resolveArenaEscapePodTierDropShipId('nova:128')).toBe('nova:128'); // Shuttle floor
    });

    it('drops insured bots 1 hull tier on death while wiping uninsured bots to Shuttle', () => {
        const match = new ConquestMatchController({ ruleset: 'ffa_mega' }, 0);
        for (const bot of match.getRoster()) {
            bot.alive = true;
            bot.spawnedInWorld = true;
        }
        const insuredBot = match.getRosterBot('ffa-0')!;
        insuredBot.shipId = 'nova:164'; // Polaris Raven (T8)
        insuredBot.tier = 8;
        insuredBot.gatheredCredits = 420_000;
        insuredBot.ownedOutfits = {
            'nova:188': 1,
            'nova:154': 2,
            'conquest:vellos_2': 1,
        };
        insuredBot.soldStockOutfits = { 'nova:147': 1 };

        match.markBotDied('ffa-0', 1_000, 500);
        expect(insuredBot.escapePodInsured).toBeTrue();
        expect(insuredBot.shipId).toBe('nova:162'); // Polaris Scarab (T7)
        expect(insuredBot.tier).toBe(7);
        expect(insuredBot.gatheredCredits).toBe(420_000);
        expect(insuredBot.ownedOutfits).toEqual({ 'conquest:vellos_2': 1 });
        expect(insuredBot.soldStockOutfits).toBeUndefined();

        insuredBot.respawnRemainingMs = 0;
        const launchedInsured = match.claimDueHomeLaunch(CONQUEST_SOL_SYSTEM, 2_000);
        expect(launchedInsured?.botId).toBe('ffa-0');
        expect(launchedInsured?.shipId).toBe('nova:162');
        expect(launchedInsured?.tier).toBe(7);
        expect(launchedInsured?.gatheredCredits).toBe(420_000);

        // Uninsured bot wipes all the way back to Tier 0 Shuttle & 0 credits (keeping Vell-os licenses)
        const uninsuredBot = match.getRosterBot('ffa-1')!;
        uninsuredBot.shipId = 'nova:164';
        uninsuredBot.tier = 8;
        uninsuredBot.gatheredCredits = 420_000;
        uninsuredBot.ownedOutfits = {
            'nova:154': 2,
            'conquest:vellos_2': 1,
        };

        match.markBotDied('ffa-1', 3_000, 500);
        expect(uninsuredBot.escapePodInsured).toBeFalse();
        expect(uninsuredBot.shipId).toBeUndefined();
        expect(uninsuredBot.tier).toBe(0);
        expect(uninsuredBot.gatheredCredits).toBe(0);
        expect(uninsuredBot.ownedOutfits).toEqual({ 'conquest:vellos_2': 1 });
    });
});
