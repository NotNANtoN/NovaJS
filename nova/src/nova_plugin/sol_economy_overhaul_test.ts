import 'jasmine';
import { MockGameData } from 'novadatainterface/MockGameData';
import { getDefaultPlanetData } from 'novadatainterface/PlanetData';
import { getDefaultShipData } from 'novadatainterface/ShipData';
import { getDefaultSystemData } from 'novadatainterface/SystemData';
import { Angle } from 'nova_ecs/datatypes/angle';
import { Position } from 'nova_ecs/datatypes/position';
import { Vector } from 'nova_ecs/datatypes/vector';
import { Entity } from 'nova_ecs/entity';
import { DeltaPlugin } from 'nova_ecs/plugins/delta_plugin';
import { MovementPlugin, MovementStateComponent } from 'nova_ecs/plugins/movement_plugin';
import { MultiplayerData } from 'nova_ecs/plugins/multiplayer_plugin';
import { TimePlugin, TimeResource } from 'nova_ecs/plugins/time_plugin';
import { World } from 'nova_ecs/world';
import { formatActiveHarvestHudText } from '../display/planetary_harvest_display_plugin';
import { buildPlanetInspectorSummary } from '../display/mega_system_map';
import { ARENA_PORT_DEFENSE_ORBIT_RADIUS } from './arena_protection_component';
import { AsteroidPlugin, OreComponent } from './asteroid_plugin';
import { CombatLedger, copyCombatResources, noteServerHolds } from './combat_resources';
import {
    conquestStationBonusPercent,
    evaluateConquestLandingAutoSell,
    evaluatePlanetaryCargoProvenance,
    formatConquestAutoSellReceipt,
    MEGA_STATION_BONUS_PERCENT,
    planetaryHarvestYieldForPlanet,
} from './conquest_cargo';
import {
    CONQUEST_ORE_SCATTER_DELAY_MS,
    CONQUEST_SOL_SYSTEM,
    ConquestBotBrainComponent,
    ConquestBotComponent,
    FEDERATION_GOVT,
} from './conquest_config';
import { ConquestMatchController } from './conquest_match';
import {
    setBotIdAiBackendOverride,
    setBotIdAiModelOverride,
} from './conquest/rl_bot_config';
import {
    ConquestSystemPlanet,
    createConquestRuntimeState,
} from './conquest/runtime';
import { stepConquestTacticalAI } from './conquest/tactical_ai';
import { EntityBudgetPlugin } from './entity_budget';
import { GameDataResource } from './game_data_resource';
import { JettisonPlugin, JettisonRequestComponent } from './jettison_plugin';
import {
    MEGA_DWARF_ORBIT_POSITIONS,
    MEGA_SOL_ORBIT_POSITIONS,
    resolveMegaAnyStellarPosition,
    resolveMegaPlanetaryHubKey,
    resolveMegaSystemOrbitPositions,
    resolveMegaSystemStellarRoles,
} from './mega_system_layout';
import { PlanetComponent } from './planet_plugin';
import {
    findHarvestablePlanet,
    HARVEST_BASE_INTERVAL_MS,
    HARVEST_MIN_INTERVAL_MS,
    HarvestBeamStateCodec,
    HarvestBeamStateComponent,
    HarvestRequestComponent,
    harvestIntervalMs,
    PLANETARY_VEIN_MAX_RESERVE,
    PLANETARY_VEIN_REGEN_TONS_PER_SEC,
    PlanetaryHarvestPlugin,
    planetaryHarvestMaxRange,
    PlanetaryVeinReserveResource,
    PlanetaryVeinReserveState,
} from './planetary_harvest_plugin';
import { PlatformResource } from './platform_plugin';
import {
    allocateCargo,
    createInitialPlayerState,
    PlayerStateComponent,
    type PlayerStorePort,
} from './player_state';
import { ServerReconciliationResource, ServerReconciliationStore } from './server_reconciliation';
import { ShipComponent } from './ship_plugin';
import { SystemIdResource } from './system_id_resource';
import { TargetComponent } from './target_component';

function buildRetailSolOrbits(): Map<string, [number, number]> {
    return resolveMegaSystemOrbitPositions([
        { id: 'nova:128', name: 'Earth' },
        { id: 'nova:158', name: 'Mars' },
        { id: 'nova:159', name: 'Jupiter' },
        { id: 'nova:160', name: 'Europa' },
    ]);
}

describe('Sol Mega-System Economy Overhaul', () => {
    it('maps Sol planetary hubs cleanly and resolves any retail, custom, dwarf, or moon orbit synchronously', () => {
        // Planetary hubs
        expect(resolveMegaPlanetaryHubKey('nova:128', 'Earth')).toBe('earth');
        expect(resolveMegaPlanetaryHubKey('conquest:moon_luna', 'Luna')).toBe('earth');
        expect(resolveMegaPlanetaryHubKey(undefined, 'Moon')).toBe('earth');
        expect(resolveMegaPlanetaryHubKey('nova:158', 'Mars')).toBe('mars');
        expect(resolveMegaPlanetaryHubKey('conquest:sol_mars')).toBe('mars');
        expect(resolveMegaPlanetaryHubKey('conquest:moon_phobos')).toBe('mars');
        expect(resolveMegaPlanetaryHubKey('conquest:moon_deimos')).toBe('mars');
        expect(resolveMegaPlanetaryHubKey('nova:159', 'Jupiter')).toBe('jupiter');
        expect(resolveMegaPlanetaryHubKey('conquest:sol_jupiter')).toBe('jupiter');
        expect(resolveMegaPlanetaryHubKey('nova:160', 'Europa')).toBe('jupiter');
        expect(resolveMegaPlanetaryHubKey('conquest:moon_io')).toBe('jupiter');
        expect(resolveMegaPlanetaryHubKey('conquest:moon_ganymede')).toBe('jupiter');
        expect(resolveMegaPlanetaryHubKey('conquest:moon_callisto')).toBe('jupiter');
        expect(resolveMegaPlanetaryHubKey('conquest:sol_saturn')).toBe('saturn');
        expect(resolveMegaPlanetaryHubKey('conquest:moon_titan')).toBe('saturn');
        expect(resolveMegaPlanetaryHubKey('conquest:moon_enceladus')).toBe('saturn');
        expect(resolveMegaPlanetaryHubKey('conquest:moon_rhea')).toBe('saturn');
        expect(resolveMegaPlanetaryHubKey('conquest:sol_uranus')).toBe('uranus');
        expect(resolveMegaPlanetaryHubKey('conquest:moon_titania')).toBe('uranus');
        expect(resolveMegaPlanetaryHubKey(undefined, 'Oberon')).toBe('uranus');
        expect(resolveMegaPlanetaryHubKey('conquest:moon_miranda')).toBe('uranus');
        expect(resolveMegaPlanetaryHubKey('conquest:sol_neptune')).toBe('neptune');
        expect(resolveMegaPlanetaryHubKey('conquest:moon_triton')).toBe('neptune');
        expect(resolveMegaPlanetaryHubKey('conquest:dwarf_pluto')).toBe('pluto');
        expect(resolveMegaPlanetaryHubKey('conquest:moon_charon')).toBe('pluto');
        // Independent space stations and standalone bodies must NOT collapse into planetary hubs
        expect(resolveMegaPlanetaryHubKey('nova:140', 'Titan Station')).toBeUndefined();
        expect(resolveMegaPlanetaryHubKey('conquest:sol_venus', 'Venus')).toBeUndefined();
        expect(resolveMegaPlanetaryHubKey('conquest:dwarf_2026_ed138', '2026 ED138')).toBeUndefined();

        // Synchronous position resolver handles retail + custom Sol + dwarf + moons
        const retailOrbits = buildRetailSolOrbits();
        const earthPos = resolveMegaAnyStellarPosition('nova:128', retailOrbits)!;
        const marsPos = resolveMegaAnyStellarPosition('nova:158', retailOrbits)!;
        const jupiterPos = resolveMegaAnyStellarPosition('nova:159', retailOrbits)!;
        const lunaPos = resolveMegaAnyStellarPosition('conquest:moon_luna', retailOrbits)!;
        const phobosPos = resolveMegaAnyStellarPosition('conquest:moon_phobos', retailOrbits)!;
        const ioPos = resolveMegaAnyStellarPosition('conquest:moon_io', retailOrbits)!;
        expect(lunaPos).toEqual([earthPos[0] + 440, earthPos[1] - 250]);
        expect(phobosPos).toEqual([marsPos[0] + 400, marsPos[1] - 240]);
        expect(ioPos).toEqual([jupiterPos[0] + 420, jupiterPos[1] - 220]);
        expect(resolveMegaAnyStellarPosition('conquest:sol_venus', retailOrbits))
            .toEqual(MEGA_SOL_ORBIT_POSITIONS['conquest:sol_venus']);
        expect(resolveMegaAnyStellarPosition('conquest:dwarf_2026_ed138', retailOrbits))
            .toEqual(MEGA_DWARF_ORBIT_POSITIONS['conquest:dwarf_2026_ed138']);
    });

    it('fixes the Jupiter Station bug: promotes Europa (nova:160) to Trade Station and keeps Jupiter (nova:159) uninhabited', () => {
        const roles = resolveMegaSystemStellarRoles([
            { id: 'nova:128', name: 'Earth', flags: 0x0001, canLand: true, inhabited: true },
            { id: 'nova:158', name: 'Mars', flags: 0x0001, canLand: true, inhabited: true },
            { id: 'nova:159', name: 'Jupiter', flags: 0x0020, canLand: false, inhabited: false },
            { id: 'nova:160', name: 'Europa', flags: 0x0001, canLand: true, inhabited: true },
        ]);
        expect(roles.get('nova:128')?.inhabited).toBeTrue();
        expect(roles.get('nova:128')?.isStation).toBeFalse();
        expect(roles.get('nova:158')?.inhabited).toBeTrue();
        expect(roles.get('nova:158')?.isStation).toBeFalse();
        // Jupiter stays an uninhabited, unlandable Gas Giant extraction site!
        expect(roles.get('nova:159')?.inhabited).toBeFalse();
        expect(roles.get('nova:159')?.canLand).toBeFalse();
        expect(roles.get('nova:159')?.isStation).toBeFalse();
        // Europa becomes the Outer-Sol Trading Hub!
        expect(roles.get('nova:160')?.inhabited).toBeTrue();
        expect(roles.get('nova:160')?.canLand).toBeTrue();
        expect(roles.get('nova:160')?.isStation).toBeTrue();
    });

    it('applies astronomical commodity re-tiering across inner worlds, gas giants, and Kuiper dwarfs', () => {
        expect(planetaryHarvestYieldForPlanet('conquest:moon_luna', 'nova:130', 'Luna', false).name)
            .toBe('Refined Metal');
        expect(planetaryHarvestYieldForPlanet('conquest:sol_mercury', 'nova:130', 'Mercury', false).name)
            .toBe('Refined Metal');
        expect(planetaryHarvestYieldForPlanet('conquest:sol_venus', 'nova:130', 'Venus', false).name)
            .toBe('Fuel Isotopes');
        expect(planetaryHarvestYieldForPlanet('conquest:sol_jupiter', 'nova:130', 'Jupiter', false).name)
            .toBe('Metallic Hydrogen');
        expect(planetaryHarvestYieldForPlanet('nova:159', 'nova:130', 'Jupiter', false).name)
            .toBe('Metallic Hydrogen');
        expect(planetaryHarvestYieldForPlanet('conquest:sol_neptune', 'nova:130', 'Neptune', false).name)
            .toBe('Metallic Hydrogen');
        expect(planetaryHarvestYieldForPlanet('conquest:sol_saturn', 'nova:130', 'Saturn', false).name)
            .toBe('Helium-3 Isotope');
        expect(planetaryHarvestYieldForPlanet('conquest:sol_uranus', 'nova:130', 'Uranus', false).name)
            .toBe('Helium-3 Isotope');
        expect(planetaryHarvestYieldForPlanet('conquest:dwarf_pluto', 'nova:130', 'Pluto', false).name)
            .toBe('Helium-3 Isotope');
        expect(planetaryHarvestYieldForPlanet('conquest:dwarf_haumea', 'nova:130', 'Haumea', false).name)
            .toBe('Superconducting Lattice');
        expect(planetaryHarvestYieldForPlanet('conquest:dwarf_eris', 'nova:130', 'Eris', false).name)
            .toBe('Superconducting Lattice');
        expect(planetaryHarvestYieldForPlanet('conquest:dwarf_2026_ed138', 'nova:130', '2026 ED138', false).name)
            .toBe('Exotic Matter');
    });

    it('enforces 0.10x local oversupply, zero station bonus, and zero Hangar auto-storage for Luna->Earth, Phobos->Mars, Io->Europa, and Jupiter->Europa', () => {
        const retailOrbits = buildRetailSolOrbits();
        const resolvePos = (id: string) => resolveMegaAnyStellarPosition(id, retailOrbits);

        // 1. Luna -> Earth (1,900 cr/t * 0.10 = 190 cr/t)
        const lunaToEarth = evaluateConquestLandingAutoSell({
            holds: [{ commodity: 'Refined Metal', tons: 5, isMissionCargo: false, originPlanetId: 'conquest:moon_luna', originSystemId: 'nova:130' }],
            landedPlanetId: 'nova:128',
            landedPlanetName: 'Earth',
            isMegaSystem: true,
            landedIsStation: false,
            landedInhabited: true,
            landedPosition: resolvePos('nova:128'),
            resolveOriginPosition: resolvePos,
            storeRaresInHangar: true,
        });
        expect(lunaToEarth.report.totalTonsSold).toBe(5);
        expect(lunaToEarth.report.totalCredits).toBe(Math.round(5 * 1_900 * 0.10));
        expect(lunaToEarth.report.storedHangarItems).toBeUndefined();
        expect(lunaToEarth.report.soldItems[0]!.provenanceTier).toBe('local_oversupply');
        expect(lunaToEarth.report.soldItems[0]!.bonusLabel).toBe('Local Oversupply -90%');
        expect(lunaToEarth.report.localOversupplyNote).toContain('mass-drivers');
        const earthReceipt = formatConquestAutoSellReceipt(lunaToEarth.report, 'Earth');
        expect(earthReceipt).toContain('Local Oversupply -90%');
        expect(earthReceipt).toContain('mass-drivers');

        // 2. Phobos -> Mars
        const phobosToMars = evaluateConquestLandingAutoSell({
            holds: [{ commodity: 'Refined Metal', tons: 4, isMissionCargo: false, originPlanetId: 'conquest:moon_phobos', originSystemId: 'nova:130' }],
            landedPlanetId: 'nova:158',
            landedPlanetName: 'Mars',
            isMegaSystem: true,
            landedIsStation: false,
            landedInhabited: true,
            landedPosition: resolvePos('nova:158'),
            resolveOriginPosition: resolvePos,
            storeRaresInHangar: true,
        });
        expect(phobosToMars.report.totalCredits).toBe(Math.round(4 * 1_900 * 0.10));
        expect(phobosToMars.report.soldItems[0]!.provenanceTier).toBe('local_oversupply');

        // 3. Io -> Europa Trade Station (suppresses +15% Station bonus!)
        const ioToEuropa = evaluateConquestLandingAutoSell({
            holds: [{ commodity: 'Industrial Alloys', tons: 3, isMissionCargo: false, originPlanetId: 'conquest:moon_io', originSystemId: 'nova:130' }],
            landedPlanetId: 'nova:160',
            landedPlanetName: 'Europa',
            isMegaSystem: true,
            landedIsStation: true,
            landedInhabited: true,
            landedPosition: resolvePos('nova:160'),
            resolveOriginPosition: resolvePos,
            storeRaresInHangar: true,
        });
        expect(ioToEuropa.report.totalCredits).toBe(Math.round(3 * 2_400 * 0.10));
        expect(ioToEuropa.report.soldItems[0]!.bonusPercent).toBeUndefined();
        expect(ioToEuropa.report.soldItems[0]!.provenanceTier).toBe('local_oversupply');

        // 4. Jupiter Metallic Hydrogen (RARE!) -> Europa Trade Station:
        //    MUST NOT store in Europa Hangar, MUST suppress +15% Station bonus, MUST pay 0.10x!
        const jupiterToEuropa = evaluateConquestLandingAutoSell({
            holds: [{ commodity: 'Metallic Hydrogen', tons: 3, isMissionCargo: false, originPlanetId: 'nova:159', originSystemId: 'nova:130' }],
            landedPlanetId: 'nova:160',
            landedPlanetName: 'Europa',
            isMegaSystem: true,
            landedIsStation: true,
            landedInhabited: true,
            landedPosition: resolvePos('nova:160'),
            resolveOriginPosition: resolvePos,
            storeRaresInHangar: true,
        });
        expect(jupiterToEuropa.report.storedHangarItems).toBeUndefined();
        expect(jupiterToEuropa.report.totalTonsStored).toBeUndefined();
        expect(jupiterToEuropa.report.totalTonsSold).toBe(3);
        expect(jupiterToEuropa.report.totalCredits).toBe(Math.round(3 * 6_600 * 0.10));
        expect(jupiterToEuropa.report.soldItems[0]!.bonusPercent).toBeUndefined();
        expect(jupiterToEuropa.report.soldItems[0]!.provenanceTier).toBe('local_oversupply');
    });

    it('awards exact smooth distance multipliers (0.50x-1.55x) for cross-Sol routes and still auto-stores non-local rares in Hangar', () => {
        const retailOrbits = buildRetailSolOrbits();
        const resolvePos = (id: string) => resolveMegaAnyStellarPosition(id, retailOrbits);

        // Regional band: Mercury [680, -360] -> Earth [1450, 0] (~850u -> 0.50 + 150/1500*0.50 = 0.55x)
        const mercuryPos = resolvePos('conquest:sol_mercury')!;
        const earthPos = resolvePos('nova:128')!;
        const mercEarthDist = Math.hypot(earthPos[0] - mercuryPos[0], earthPos[1] - mercuryPos[1]);
        const expectedMercMult = 0.50 + ((mercEarthDist - 700) / (2_200 - 700)) * 0.50;
        const mercProv = evaluatePlanetaryCargoProvenance({
            originPlanetId: 'conquest:sol_mercury',
            landedPlanetId: 'nova:128',
            landedPlanetName: 'Earth',
            isMegaSystem: true,
            originPosition: mercuryPos,
            landedPosition: earthPos,
        });
        expect(mercProv.tier).toBe('regional');
        expect(mercProv.multiplier).toBeCloseTo(expectedMercMult, 6);
        expect(mercProv.label).toContain('Regional');

        // Cross-Sol: Luna -> Mars (~3,200u -> ~1.275x)
        const lunaPos = resolvePos('conquest:moon_luna')!;
        const marsPos = resolvePos('nova:158')!;
        const lunaMarsDist = Math.hypot(marsPos[0] - lunaPos[0], marsPos[1] - lunaPos[1]);
        const expectedLunaMarsMult = 1 + ((lunaMarsDist - 2_200) / (4_200 - 2_200)) * 0.55;
        const lunaToMars = evaluateConquestLandingAutoSell({
            holds: [{ commodity: 'Refined Metal', tons: 5, isMissionCargo: false, originPlanetId: 'conquest:moon_luna', originSystemId: 'nova:130' }],
            landedPlanetId: 'nova:158',
            landedPlanetName: 'Mars',
            isMegaSystem: true,
            landedIsStation: false,
            landedInhabited: true,
            landedPosition: marsPos,
            resolveOriginPosition: resolvePos,
            storeRaresInHangar: true,
        });
        expect(lunaToMars.report.totalCredits).toBe(Math.round(5 * 1_900 * expectedLunaMarsMult));
        expect(lunaToMars.report.soldItems[0]!.provenanceTier).toBe('cross_sol');
        expect(lunaToMars.report.soldItems[0]!.provenanceMultiplier).toBeCloseTo(expectedLunaMarsMult, 6);
        expect(lunaToMars.report.soldItems[0]!.bonusLabel).toContain('Cross-Sol +');

        // Cross-Sol: Jupiter -> Mars (rare Metallic Hydrogen auto-stores cleanly in Mars Hangar; when sold directly gets exact cross-Sol mult!)
        const jupPos = resolvePos('nova:159')!;
        const jupMarsDist = Math.hypot(marsPos[0] - jupPos[0], marsPos[1] - jupPos[1]);
        const expectedJupMarsMult = 1 + ((jupMarsDist - 2_200) / (4_200 - 2_200)) * 0.55;
        const jupToMarsStored = evaluateConquestLandingAutoSell({
            holds: [{ commodity: 'Metallic Hydrogen', tons: 3, isMissionCargo: false, originPlanetId: 'nova:159', originSystemId: 'nova:130' }],
            landedPlanetId: 'nova:158',
            landedPlanetName: 'Mars',
            isMegaSystem: true,
            landedPosition: marsPos,
            resolveOriginPosition: resolvePos,
            storeRaresInHangar: true,
        });
        expect(jupToMarsStored.report.totalTonsStored).toBe(3);
        expect(jupToMarsStored.report.storedHangarItems?.[0]?.commodity).toBe('Metallic Hydrogen');

        const jupToMarsSold = evaluateConquestLandingAutoSell({
            holds: [{ commodity: 'Metallic Hydrogen', tons: 3, isMissionCargo: false, originPlanetId: 'nova:159', originSystemId: 'nova:130' }],
            landedPlanetId: 'nova:158',
            landedPlanetName: 'Mars',
            isMegaSystem: true,
            landedPosition: marsPos,
            resolveOriginPosition: resolvePos,
            storeRaresInHangar: false,
        });
        expect(jupToMarsSold.report.totalCredits).toBe(Math.round(3 * 6_600 * expectedJupMarsMult));

        // Cross-Sol: 2026 ED138 -> Earth (~3,662u -> ~1.402x) and 2026 ED138 -> Mars (> 4,200u -> capped at 1.55x!)
        const edPos = resolvePos('conquest:dwarf_2026_ed138')!;
        const edEarthDist = Math.hypot(earthPos[0] - edPos[0], earthPos[1] - edPos[1]);
        const expectedEdEarthMult = 1 + ((edEarthDist - 2_200) / (4_200 - 2_200)) * 0.55;
        const edToEarthStored = evaluateConquestLandingAutoSell({
            holds: [{ commodity: 'Exotic Matter', tons: 2, isMissionCargo: false, originPlanetId: 'conquest:dwarf_2026_ed138', originSystemId: 'nova:130' }],
            landedPlanetId: 'nova:128',
            landedPlanetName: 'Earth',
            isMegaSystem: true,
            landedPosition: earthPos,
            resolveOriginPosition: resolvePos,
            storeRaresInHangar: true,
        });
        expect(edToEarthStored.report.totalTonsStored).toBe(2);

        const edToEarthSold = evaluateConquestLandingAutoSell({
            holds: [{ commodity: 'Exotic Matter', tons: 2, isMissionCargo: false, originPlanetId: 'conquest:dwarf_2026_ed138', originSystemId: 'nova:130' }],
            landedPlanetId: 'nova:128',
            landedPlanetName: 'Earth',
            isMegaSystem: true,
            landedPosition: earthPos,
            resolveOriginPosition: resolvePos,
            storeRaresInHangar: false,
        });
        expect(edToEarthSold.report.totalCredits).toBe(Math.round(2 * 12_000 * expectedEdEarthMult));

        const edToMarsProv = evaluatePlanetaryCargoProvenance({
            originPlanetId: 'conquest:dwarf_2026_ed138',
            landedPlanetId: 'nova:158',
            landedPlanetName: 'Mars',
            isMegaSystem: true,
            originPosition: edPos,
            landedPosition: marsPos,
        });
        expect(edToMarsProv.tier).toBe('cross_sol');
        expect(edToMarsProv.multiplier).toBe(1.55);

        // Mega-System Station bonus is +15% (vs +25% in Team Conquest)
        expect(conquestStationBonusPercent(true)).toBe(MEGA_STATION_BONUS_PERCENT);
        expect(conquestStationBonusPercent(false)).toBe(25);
        const lunaToEuropaStation = evaluateConquestLandingAutoSell({
            holds: [{ commodity: 'Refined Metal', tons: 2, isMissionCargo: false, originPlanetId: 'conquest:moon_luna', originSystemId: 'nova:130' }],
            landedPlanetId: 'nova:160',
            landedPlanetName: 'Europa',
            isMegaSystem: true,
            landedIsStation: true,
            landedPosition: resolvePos('nova:160'),
            resolveOriginPosition: resolvePos,
        });
        expect(lunaToEuropaStation.report.soldItems[0]!.bonusPercent).toBe(15);
        expect(lunaToEuropaStation.report.soldItems[0]!.bonusLabel).toContain('Station +15%');
    });

    it('keeps asteroid, comet, and combat salvage cargo (originPlanetId === undefined) at 1.00x with zero local penalty at every port', () => {
        const retailOrbits = buildRetailSolOrbits();
        const resolvePos = (id: string) => resolveMegaAnyStellarPosition(id, retailOrbits);

        const res = evaluateConquestLandingAutoSell({
            holds: [
                { commodity: 'Silicates', tons: 4, isMissionCargo: false },
                { commodity: 'Salvage Core', tons: 2, isMissionCargo: false },
                { commodity: 'Superconducting Lattice', tons: 1, isMissionCargo: false },
            ],
            landedPlanetId: 'nova:128',
            landedPlanetName: 'Earth',
            isMegaSystem: true,
            landedIsStation: false,
            landedPosition: resolvePos('nova:128'),
            resolveOriginPosition: resolvePos,
            storeRaresInHangar: true,
        });
        expect(res.report.totalTonsSold).toBe(4);
        expect(res.report.totalCredits).toBe(4 * 900);
        expect(res.report.soldItems[0]!.provenanceTier).toBeUndefined();
        expect(res.report.localOversupplyNote).toBeUndefined();
        expect(res.report.totalTonsStored).toBe(3);

        // At Europa Station in ffa_mega, originless salvage/asteroid ore gets full +15% Station bonus
        const europaRes = evaluateConquestLandingAutoSell({
            holds: [{ commodity: 'Silicates', tons: 4, isMissionCargo: false }],
            landedPlanetId: 'nova:160',
            landedPlanetName: 'Europa',
            isMegaSystem: true,
            landedIsStation: true,
            landedPosition: resolvePos('nova:160'),
            resolveOriginPosition: resolvePos,
        });
        expect(europaRes.report.totalCredits).toBe(Math.round(4 * 900 * 1.15));
    });

    it('enforces synchronous provenance & anti-laundering inside authoritative CombatLedger.transact("open") in ffa_mega', async () => {
        const gameData = new MockGameData();
        const retailPlanets = [
            { id: 'nova:128', name: 'Earth', flags: 0x0001, canLand: true, inhabited: true },
            { id: 'nova:158', name: 'Mars', flags: 0x0001, canLand: true, inhabited: true },
            { id: 'nova:159', name: 'Jupiter', flags: 0x0020, canLand: false, inhabited: false },
            { id: 'nova:160', name: 'Europa', flags: 0x0001, canLand: true, inhabited: true },
        ];
        for (const p of retailPlanets) {
            gameData.data.Planet.map.set(p.id, {
                ...getDefaultPlanetData(),
                ...p,
                position: [0, 0],
            });
        }
        gameData.data.System.map.set('nova:130', {
            ...getDefaultSystemData(),
            id: 'nova:130',
            name: 'Sol',
            // Only the 4 retail IDs exist in system.planets (matching retail Sol!)
            planets: retailPlanets.map(p => p.id),
        });
        gameData.data.Ship.map.set('nova:128', {
            ...getDefaultShipData(),
            id: 'nova:128',
            cargoCapacity: 30,
            fuelCapacity: 300,
            cost: 10_000,
        });

        const initial = createInitialPlayerState();
        initial.gameMode = 'ffa_mega';
        initial.credits = 1_000;
        initial.cargoCapacity = 30;
        initial.currentSystem = 'nova:130';
        const store = {
            get: async () => structuredClone(initial),
            saveCombatResources: () => 1,
        } as unknown as PlayerStorePort;

        const ledger = new CombatLedger(store, gameData);
        ledger.setArenaMatchController('ffa_mega', new ConquestMatchController({ ruleset: 'ffa_mega' }));
        const authority = await ledger.get('pilot-mega');
        authority.system = 'nova:130';
        const orbits = buildRetailSolOrbits();
        authority.position = [...orbits.get('nova:128')!];

        // Load Luna cargo (local oversupply at Earth) + 2026 ED138 Exotic Matter (cross-Sol rare -> Hangar)
        noteServerHolds('peer-mega', [
            { commodity: 'Refined Metal', tons: 4, isMissionCargo: false, originPlanetId: 'conquest:moon_luna', originSystemId: 'nova:130' },
            { commodity: 'Exotic Matter', tons: 2, isMissionCargo: false, originPlanetId: 'conquest:dwarf_2026_ed138', originSystemId: 'nova:130' },
        ], ledger.reconciliation, authority);

        const clientState = structuredClone(initial);
        clientState.combatResources = copyCombatResources(authority.balance);
        const receipt = await ledger.transact('pilot-mega', {
            action: 'open',
            planet: 'nova:128',
            revision: authority.balance.revision,
            state: clientState,
        });
        expect(receipt.autoSellReport?.totalTonsSold).toBe(4);
        expect(receipt.autoSellReport?.totalCredits).toBe(Math.round(4 * 1_900 * 0.10));
        expect(receipt.autoSellReport?.soldItems[0]?.provenanceTier).toBe('local_oversupply');
        expect(receipt.autoSellReport?.totalTonsStored).toBe(2);
        expect(receipt.planetHangar?.['nova:128']?.['Exotic Matter']).toBe(2);
    });

    it('preserves conquest:moon_luna originPlanetId across jettison and re-scoop outside Earth so origin cannot be laundered', () => {
        const world = new World('luna-jettison-anti-launder');
        world.resources.set(GameDataResource, new MockGameData());
        world.resources.set(PlatformResource, 'node');
        world.addPlugin(TimePlugin);
        world.addPlugin(EntityBudgetPlugin);
        world.addPlugin(DeltaPlugin);
        world.addPlugin(MovementPlugin);
        world.addPlugin(AsteroidPlugin);
        world.addPlugin(JettisonPlugin);

        const time = world.resources.get(TimeResource)!;
        time.fixedDelta_ms = 16;
        time.time = 5_000;

        const pState = createInitialPlayerState();
        pState.gameMode = 'ffa_mega';
        pState.cargoCapacity = 10;
        allocateCargo(pState, {
            commodity: 'Refined Metal',
            tons: 2,
            isMissionCargo: false,
            originPlanetId: 'conquest:moon_luna',
            originSystemId: 'nova:130',
        });

        const player = new Entity('player')
            .addComponent(PlayerStateComponent, pState)
            .addComponent(MultiplayerData, { owner: 'peer-launder' })
            .addComponent(MovementStateComponent, {
                position: new Position(1_500, 0),
                velocity: new Vector(0, 0),
                rotation: new Angle(0),
                accelerating: 0,
                turning: 0,
                turnBack: false,
            })
            .addComponent(JettisonRequestComponent, { sequence: 1 });
        world.entities.set('player', player);

        world.step();

        const dropped = [...world.entities.values()].find(e => e.components.has(OreComponent));
        expect(dropped).toBeDefined();
        const ore = dropped!.components.get(OreComponent)!;
        expect(ore.originPlanetId).toBe('conquest:moon_luna');
        expect(ore.originSystemId).toBe('nova:130');

        // Move back onto ship and wait out scatter delay -> re-scooped WITH Luna provenance intact!
        dropped!.components.get(MovementStateComponent)!.position = new Position(1_505, 0);
        time.time += CONQUEST_ORE_SCATTER_DELAY_MS + 50;
        world.step();

        expect(pState.holds).toEqual([{
            commodity: 'Refined Metal',
            tons: 2,
            isMissionCargo: false,
            originPlanetId: 'conquest:moon_luna',
            originSystemId: 'nova:130',
        }]);

        // Selling re-scooped Luna cargo at Earth STILL receives 0.10x local oversupply!
        const orbits = buildRetailSolOrbits();
        const sale = evaluateConquestLandingAutoSell({
            holds: pState.holds,
            landedPlanetId: 'nova:128',
            landedPlanetName: 'Earth',
            isMegaSystem: true,
            landedPosition: orbits.get('nova:128'),
            resolveOriginPosition: (oid) => resolveMegaAnyStellarPosition(oid, orbits),
        });
        expect(sale.report.totalCredits).toBe(Math.round(2 * 1_900 * 0.10));
        expect(sale.report.soldItems[0]?.provenanceTier).toBe('local_oversupply');
    });

    it('slows base harvest cadence, tightens small-moon reach to 170u, and enforces shared 30t per-body vein depletion & regeneration', () => {
        expect(HARVEST_BASE_INTERVAL_MS).toBe(1_200);
        expect(HARVEST_MIN_INTERVAL_MS).toBe(600);
        expect(planetaryHarvestMaxRange(40)).toBe(170);
        expect(planetaryHarvestMaxRange(80)).toBe(300);

        // Vein state transitions & regeneration
        const veins = new PlanetaryVeinReserveState();
        expect(veins.maxReserve).toBe(PLANETARY_VEIN_MAX_RESERVE);
        expect(veins.regenTonsPerSec).toBe(PLANETARY_VEIN_REGEN_TONS_PER_SEC);
        expect(veins.getVeinStatus('conquest:moon_luna', 0)).toEqual({
            reserve: 30,
            veinState: 'rich',
            intervalMultiplier: 1.0,
        });

        // Drain 30t -> reserve hits 0 -> strained (2.5x)
        const strained = veins.consume('conquest:moon_luna', 30, 0);
        expect(strained.veinState).toBe('strained');
        expect(strained.intervalMultiplier).toBe(2.5);
        expect(harvestIntervalMs(undefined, strained.intervalMultiplier)).toBe(3_000);

        // Drain 31t more -> reserve hits -31 -> depleted (4.0x)
        const depleted = veins.consume('conquest:moon_luna', 31, 0);
        expect(depleted.veinState).toBe('depleted');
        expect(depleted.intervalMultiplier).toBe(4.0);
        expect(harvestIntervalMs(undefined, depleted.intervalMultiplier)).toBe(4_800);

        // Regenerates cleanly at 0.22 t/s: after 200s -> +44t -> reserve = 13t -> rich (1.0x)
        const recovered = veins.getVeinStatus('conquest:moon_luna', 200_000);
        expect(recovered.reserve).toBeCloseTo(13, 3);
        expect(recovered.veinState).toBe('rich');
        expect(recovered.intervalMultiplier).toBe(1.0);

        // Backwards-compatible codec accepts both legacy (no veinState) and new (with veinState) payloads
        expect(HarvestBeamStateCodec.is({
            active: true,
            planetId: 'conquest:moon_luna',
            planetUuid: 'luna',
            commodity: 'Refined Metal',
            rarity: 'industrial',
            progress: 0.5,
        })).toBeTrue();
        expect(HarvestBeamStateCodec.is({
            active: true,
            planetId: 'conquest:moon_luna',
            planetUuid: 'luna',
            commodity: 'Refined Metal',
            rarity: 'industrial',
            progress: 0.5,
            veinState: 'depleted',
        })).toBeTrue();

        // Live server ECS harvest replicates veinState onto HarvestBeamStateComponent and slows cadence
        const world = new World('vein-ecs-test');
        world.resources.set(GameDataResource, new MockGameData());
        world.resources.set(PlatformResource, 'node');
        world.resources.set(SystemIdResource, CONQUEST_SOL_SYSTEM);
        world.resources.set(ServerReconciliationResource, new ServerReconciliationStore());
        world.addPlugin(TimePlugin);
        world.addPlugin(DeltaPlugin);
        world.addPlugin(MovementPlugin);
        world.addPlugin(PlanetaryHarvestPlugin);

        const time = world.resources.get(TimeResource)!;
        time.fixedDelta_ms = 100;
        time.time = 10_000;
        const worldVeins = world.resources.get(PlanetaryVeinReserveResource)!;
        // Pre-drain Luna to strained (reserve = -5t)
        worldVeins.consume('conquest:moon_luna', 35, time.time);

        world.entities.set('luna', new Entity('luna')
            .addComponent(PlanetComponent, { id: 'conquest:moon_luna', name: 'Luna', canLand: false, inhabited: false, flags: 0x0020 })
            .addComponent(MovementStateComponent, {
                position: new Position(0, 0),
                velocity: new Vector(0, 0),
                rotation: new Angle(0),
                accelerating: 0,
                turning: 0,
                turnBack: false,
            }));

        const pState = createInitialPlayerState();
        pState.gameMode = 'ffa_mega';
        pState.cargoCapacity = 10;
        const ship = new Entity('miner')
            .addComponent(PlayerStateComponent, pState)
            .addComponent(MultiplayerData, { owner: 'peer-miner' })
            .addComponent(MovementStateComponent, {
                position: new Position(100, 0),
                velocity: new Vector(0, 0),
                rotation: new Angle(0),
                accelerating: 0,
                turning: 0,
                turnBack: false,
            })
            .addComponent(HarvestRequestComponent, { active: true, planetId: 'conquest:moon_luna', sequence: 1 });
        world.entities.set('miner', ship);

        // At 1200ms (normal base interval), strained vein (2.5x = 3000ms) must NOT have extracted yet!
        for (let i = 0; i < 12; i++) {
            time.time += 100;
            world.step();
        }
        expect(pState.holds.length).toBe(0);
        expect(ship.components.get(HarvestBeamStateComponent)?.veinState).toBe('strained');

        // Reaching 3000ms extracts 1 ton!
        for (let i = 0; i < 18; i++) {
            time.time += 100;
            world.step();
        }
        expect(pState.holds[0]?.tons).toBe(1);

        // Small-moon harvest range check: 40u moon rejects 180u (> 170u) and accepts 160u (<= 170u)
        const smallHull = { bbox: { minX: -40, maxX: 40, minY: -40, maxY: 40 } } as unknown as import('./collisions_plugin').Hull;
        const rows = [
            ['luna', { id: 'conquest:moon_luna', name: 'Luna', canLand: false, inhabited: false, flags: 0x0020 }, { position: { x: 0, y: 0 } }, undefined, smallHull],
        ] as const;
        expect(findHarvestablePlanet({ x: 180, y: 0 }, rows, undefined, 'nova:130')).toBeUndefined();
        expect(findHarvestablePlanet({ x: 160, y: 0 }, rows, undefined, 'nova:130')?.planet.id).toBe('conquest:moon_luna');
    });

    it('formats HUD vein/export hints and Mega Map +15% station info cleanly, and aligns bots to haul cross-Sol and respect safe-orbit harvesting parity', () => {
        const hudStrained = formatActiveHarvestHudText({
            commodity: 'Refined Metal',
            usedTons: 4,
            capacityTons: 10,
            veinState: 'strained',
            localHubPortName: 'Earth',
        });
        expect(hudStrained).toContain('Vein: Strained');
        expect(hudStrained).toContain('Export past Earth');

        const hudDepleted = formatActiveHarvestHudText({
            commodity: 'Metallic Hydrogen',
            usedTons: 6,
            capacityTons: 10,
            veinState: 'depleted',
            localHubPortName: 'Europa',
        });
        expect(hudDepleted).toContain('Vein: Depleted');
        expect(hudDepleted).toContain('Export past Europa');

        const europaStationSummary = buildPlanetInspectorSummary({
            planet: {
                uuid: 'europa',
                planetId: 'nova:160',
                name: 'Europa',
                pos: { x: -2_210, y: 955 },
                isStation: true,
                isInhabited: true,
            },
            playerPos: { x: 0, y: 0 },
        });
        expect(europaStationSummary.roleLabel).toContain('+15%');

        const lunaSummary = buildPlanetInspectorSummary({
            planet: {
                uuid: 'luna',
                planetId: 'conquest:moon_luna',
                name: 'Luna',
                pos: { x: 1_890, y: -250 },
                isStation: false,
                isInhabited: false,
            },
            playerPos: { x: 0, y: 0 },
        });
        expect(lunaSummary.lines.some(l => l.text.includes('export past Earth'))).toBeTrue();

        // Heuristic bot carrying Luna cargo near Earth must route haul to Mars (cross-Sol) instead of Earth (local oversupply)!
        const gameData = new MockGameData();
        gameData.data.Ship.map.set('nova:128', {
            ...getDefaultShipData(),
            id: 'nova:128',
            cargoCapacity: 10,
            cost: 10_000,
        });
        const orbits = buildRetailSolOrbits();
        const earthPos = orbits.get('nova:128')!;
        const marsPos = orbits.get('nova:158')!;
        const lunaPos = resolveMegaAnyStellarPosition('conquest:moon_luna', orbits)!;

        const systemPlanets: ConquestSystemPlanet[] = [
            { uuid: 'earth', id: 'nova:128', name: 'Earth', position: new Position(earthPos[0], earthPos[1]), radius: 80, canLand: true, isStation: false, inhabited: true },
            { uuid: 'mars', id: 'nova:158', name: 'Mars', position: new Position(marsPos[0], marsPos[1]), radius: 75, canLand: true, isStation: false, inhabited: true },
            { uuid: 'luna', id: 'conquest:moon_luna', name: 'Luna', position: new Position(lunaPos[0], lunaPos[1]), radius: 40, canLand: false, isStation: false, inhabited: false },
        ];

        const botState = {
            botId: 'bot-hauler',
            callsign: 'Test Hauler',
            mode: 'haul' as const,
            factionGovt: FEDERATION_GOVT,
            homeSystem: 'nova:130',
            tier: 0,
            gatheredCredits: 0,
            lastModeSwitchAt: 0,
            upgradePending: false,
            carriedCargo: [{
                commodity: 'Refined Metal',
                tons: 8,
                originPlanetId: 'conquest:moon_luna',
                originSystemId: 'nova:130',
            }],
        };
        const botEntity = new Entity('bot-hauler')
            .addComponent(ConquestBotComponent, botState)
            .addComponent(ShipComponent, { id: 'nova:128' })
            .addComponent(TargetComponent, { target: undefined })
            .addComponent(MovementStateComponent, {
                position: new Position(lunaPos[0], lunaPos[1]),
                velocity: new Vector(0, 0),
                rotation: new Angle(0),
                accelerating: 0,
                turning: 0,
                turnBack: false,
            });
        const entities = new Map<string, Entity>([['bot-hauler', botEntity]]);
        const matchController = new ConquestMatchController({ ruleset: 'ffa_mega' });
        const runtime = createConquestRuntimeState();

        setBotIdAiBackendOverride('bot-hauler', 'heuristic');
        try {
            stepConquestTacticalAI({
                gameData,
                systemId: 'nova:130',
                time: { time: 5_000, delta_ms: 50, delta_s: 0.05, frame: 1 },
                entities,
                bots: [[
                    'bot-hauler',
                    botState,
                    botEntity.components.get(MovementStateComponent)!,
                    undefined,
                    botEntity.components.get(ShipComponent)!,
                    botEntity.components.get(TargetComponent)!,
                    undefined,
                    undefined,
                    undefined,
                    undefined,
                    botEntity,
                    gameData.data.Ship.getCached('nova:128'),
                    undefined,
                ]],
                asteroids: [],
                ores: [],
                projectiles: [],
                ships: [],
                provocations: undefined,
                runtime,
                systemPlanets,
                sectorOwner: 'neutral',
                matchController,
            });
        } finally {
            setBotIdAiBackendOverride('bot-hauler', undefined);
        }

        // Bot must choose Mars ('nova:158') rather than nearby Earth ('nova:128')!
        const brain = botEntity.components.get(ConquestBotBrainComponent);
        expect(brain?.haulPlanetId).toBe('nova:158');

        // Safe-orbit parity for bot harvesting (both heuristic & unified paths): a bot sitting
        // inside Earth's 220u safe orbit cannot harvest a moon whose center lies outside 220u!
        const closeMoonPlanets: ConquestSystemPlanet[] = [
            { uuid: 'earth', id: 'nova:128', name: 'Earth', position: new Position(0, 0), radius: 80, canLand: true, isStation: false, inhabited: true },
            { uuid: 'near-moon', id: 'conquest:moon_luna', name: 'Luna', position: new Position(ARENA_PORT_DEFENSE_ORBIT_RADIUS + 80, 0), radius: 40, canLand: false, isStation: false, inhabited: false },
        ];
        for (const model of ['heuristic', 'unified'] as const) {
            const botId = `bot-cheese-${model}`;
            const cheeseBotState = {
                botId,
                callsign: `Cheese Miner ${model}`,
                mode: 'harvest' as const,
                factionGovt: FEDERATION_GOVT,
                homeSystem: 'nova:130',
                tier: 0,
                gatheredCredits: 0,
                lastModeSwitchAt: 0,
                upgradePending: false,
                carriedCargo: [],
            };
            const cheeseBotEntity = new Entity(botId)
                .addComponent(ConquestBotComponent, cheeseBotState)
                .addComponent(ConquestBotBrainComponent, { harvestPlanetId: 'conquest:moon_luna' })
                .addComponent(ShipComponent, { id: 'nova:128' })
                .addComponent(TargetComponent, { target: undefined })
                .addComponent(MovementStateComponent, {
                    // Inside Earth's 220u safe orbit AND within 170u of the moon at x=300!
                    position: new Position(ARENA_PORT_DEFENSE_ORBIT_RADIUS - 20, 0),
                    velocity: new Vector(0, 0),
                    rotation: new Angle(0),
                    accelerating: 0,
                    turning: 0,
                    turnBack: false,
                });
            const cheeseEntities = new Map<string, Entity>([[botId, cheeseBotEntity]]);
            setBotIdAiModelOverride(botId, model);
            try {
                stepConquestTacticalAI({
                    gameData,
                    systemId: 'nova:130',
                    time: { time: 5_000, delta_ms: 50, delta_s: 0.05, frame: 1 },
                    entities: cheeseEntities,
                    bots: [[
                        botId,
                        cheeseBotState,
                        cheeseBotEntity.components.get(MovementStateComponent)!,
                        undefined,
                        cheeseBotEntity.components.get(ShipComponent)!,
                        cheeseBotEntity.components.get(TargetComponent)!,
                        undefined,
                        undefined,
                        undefined,
                        undefined,
                        cheeseBotEntity,
                        gameData.data.Ship.getCached('nova:128'),
                        undefined,
                    ]],
                    asteroids: [],
                    ores: [],
                    projectiles: [],
                    ships: [],
                    provocations: undefined,
                    runtime: createConquestRuntimeState(),
                    systemPlanets: closeMoonPlanets,
                    sectorOwner: 'neutral',
                    matchController,
                });
            } finally {
                setBotIdAiModelOverride(botId, undefined);
            }
            expect(cheeseBotEntity.components.has(HarvestBeamStateComponent)).toBeFalse();
        }
    });
});
