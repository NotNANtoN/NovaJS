import 'jasmine';
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { MockGameData } from 'novadatainterface/MockGameData';
import { getDefaultOutfitData } from 'novadatainterface/OutfitData';
import { getDefaultPlanetData, type PlanetData } from 'novadatainterface/PlanetData';
import { getDefaultShipData } from 'novadatainterface/ShipData';
import { getDefaultSystemData } from 'novadatainterface/SystemData';
import { getDefaultProjectileWeaponData } from 'novadatainterface/WeaponData';
import { Entity } from 'nova_ecs/entity';
import { MovementPlugin } from 'nova_ecs/plugins/movement_plugin';
import { DeltaPlugin } from 'nova_ecs/plugins/delta_plugin';
import { TimePlugin } from 'nova_ecs/plugins/time_plugin';
import { World } from 'nova_ecs/world';
import { buildPlanetInspectorSummary } from '../display/mega_system_map';
import { BAY_WEAPON_FIGHTER_OUTFIT } from './weapon_plugin';
import { PlayerStore } from '../server/player_store';
import { FilesystemData } from '../server/parsing/FilesystemData';
import { isSpaceportServiceAvailable } from '../spaceport/spaceport';
import { ARENA_PORT_DEFENSE_ORBIT_RADIUS } from './arena_protection_component';
import {
    classifyUpgradeSubcategory,
    classifyWeaponSubcategory,
    hasSpaceportService,
    isPurchaseAvailable,
} from './availability_core';
import {
    CombatAuthorityComponent,
    CombatLedger,
    copyCombatResources,
    mergeCombatPlayerState,
    noteServerHolds,
} from './combat_resources';
import {
    isPlanetHarvestable,
    isWormholeOrHypergateStellar,
    planetaryHarvestYieldForPlanet,
} from './conquest_cargo';
import { estimateHullCombatTier } from './conquest_config';
import { ConquestMatchController } from './conquest_match';
import { EntityBudgetPlugin } from './entity_budget';
import { GameDataResource } from './game_data_resource';
import {
    applyMegaHubPlanetOverrides,
    getMegaHubSpec,
    MEGA_HUB_SPECS,
} from './mega_system_hubs';
import {
    MEGA_DWARF_ASTRONOMY_NOTES,
    MEGA_DWARF_ORBIT_POSITIONS,
    MEGA_SOL_MOON_SPECS,
    MEGA_SOL_ORBIT_POSITIONS,
    resolveMegaAnyStellarPosition,
    resolveMegaSystemOrbitPositions,
    resolveMegaSystemStellarRoles,
} from './mega_system_layout';
import { MegaSystemPlugin } from './mega_system_plugin';
import { PlanetComponent, PlanetDataComponent, PlanetPlugin, type PlanetType } from './planet_plugin';
import { findHarvestablePlanet } from './planetary_harvest_plugin';
import { PlatformResource } from './platform_plugin';
import {
    createInitialPlayerState,
    PlayerStateComponent,
    type PlayerStorePort,
    toPersistentPlayerState,
} from './player_state';
import { RealmModeResource } from './realm';
import { AddedPlanetsResource, MakePlanetsSystem } from './shared_system_plugins';
import { SystemIdResource } from './system_id_resource';

const EMOJI_PATTERN = /[\u{1F300}-\u{1FAFF}\u{2600}-\u{27BF}]/u;

function makeState(gameMode: 'story' | 'conquest' | 'ffa' | 'ffa_mega') {
    const state = createInitialPlayerState();
    state.gameMode = gameMode;
    state.currentSystem = 'nova:130';
    return state;
}

describe('Sol Mega-System Faction Hubs, Frontier Outposts & Europa Flag Fix', () => {
    it('never strips retail Europa (flags bit 0x0400) while cleanly stripping Wormholes and Hypergates (flags2 0x3000)', async () => {
        // Retail Europa spöb has flags = 0x00022403 (0x0400 = Equipment: High Price) and flags2 = 0.
        expect(isWormholeOrHypergateStellar({
            flags: 0x00022403,
            flags2: 0,
            name: 'Europa',
        })).toBeFalse();

        // Retail Wormhole (nova:465) has flags2 = 0x2200; Hypergates have flags2 bit 0x1000.
        expect(isWormholeOrHypergateStellar({
            flags: 0x00000020,
            flags2: 0x2200,
            name: 'Sol Rift',
        })).toBeTrue();
        expect(isWormholeOrHypergateStellar({
            flags: 0x00000001,
            flags2: 0x1000,
            name: 'North Gate',
        })).toBeTrue();
        expect(isWormholeOrHypergateStellar({
            flags: 0x00000001,
            flags2: 0,
            name: 'Hypergate Alpha',
        })).toBeTrue();
        expect(isPlanetHarvestable({
            flags: 0x00000020,
            flags2: 0x2200,
            inhabited: false,
            name: 'Anomaly',
        })).toBeFalse();

        // Full MakePlanetsSystem + MegaSystemPlanetLayoutSystem integration check:
        // Europa survives with Polaris Bio-Enclave station flags; nova:465 Wormhole is stripped!
        const gameData = new MockGameData();
        gameData.data.Planet.map.set('nova:128', {
            ...getDefaultPlanetData(),
            id: 'nova:128',
            name: 'Earth',
            flags: 0x004f,
            flags2: 0,
            canLand: true,
            inhabited: true,
        });
        gameData.data.Planet.map.set('nova:158', {
            ...getDefaultPlanetData(),
            id: 'nova:158',
            name: 'Mars',
            flags: 0x004f,
            flags2: 0,
            canLand: true,
            inhabited: true,
        });
        gameData.data.Planet.map.set('nova:159', {
            ...getDefaultPlanetData(),
            id: 'nova:159',
            name: 'Jupiter',
            flags: 0x0020,
            flags2: 0,
            canLand: false,
            inhabited: false,
        });
        gameData.data.Planet.map.set('nova:160', {
            ...getDefaultPlanetData(),
            id: 'nova:160',
            name: 'Europa',
            flags: 0x00022403,
            flags2: 0,
            canLand: true,
            inhabited: true,
        });
        gameData.data.Planet.map.set('nova:465', {
            ...getDefaultPlanetData(),
            id: 'nova:465',
            name: 'Wormhole',
            flags: 0x0021,
            flags2: 0x2200,
            canLand: true,
            inhabited: false,
        });
        gameData.data.System.map.set('nova:130', {
            ...getDefaultSystemData(),
            id: 'nova:130',
            name: 'Sol',
            planets: ['nova:128', 'nova:158', 'nova:159', 'nova:160', 'nova:465'],
        });

        const world = new World('europa-wormhole-fix-world');
        world.resources.set(GameDataResource, gameData);
        world.resources.set(SystemIdResource, 'nova:130');
        world.resources.set(PlatformResource, 'node');
        world.resources.set(RealmModeResource, 'ffa_mega');
        world.resources.set(AddedPlanetsResource, { val: false });
        world.addPlugin(TimePlugin);
        world.addPlugin(DeltaPlugin);
        world.addPlugin(MovementPlugin);
        world.addPlugin(EntityBudgetPlugin);
        world.addPlugin(PlanetPlugin);
        world.addPlugin(MegaSystemPlugin);
        world.addSystem(MakePlanetsSystem);

        for (let i = 0; i < 6; i++) {
            world.step();
            await Promise.resolve();
            await new Promise(resolve => setTimeout(resolve, 5));
        }

        const spawnedPlanetIds = new Set<string>();
        let europaPlanet: PlanetType | undefined;
        let europaData: PlanetData | undefined;
        for (const ent of world.entities.values()) {
            const p = ent.components.get(PlanetComponent);
            if (p) {
                spawnedPlanetIds.add(p.id);
                if (p.id === 'nova:160') {
                    europaPlanet = p;
                    europaData = ent.components.get(PlanetDataComponent);
                }
            }
        }
        expect(spawnedPlanetIds.has('nova:160')).toBeTrue();
        expect(spawnedPlanetIds.has('nova:465')).toBeFalse();
        expect(europaPlanet?.canLand).toBeTrue();
        expect(europaPlanet?.inhabited).toBeTrue();
        expect((europaPlanet?.flags ?? 0) & 0x0010).not.toBe(0); // Station bit
        expect((europaPlanet?.flags ?? 0) & 0x0008).not.toBe(0); // Shipyard bit
        expect((europaPlanet?.flags ?? 0) & 0x0004).not.toBe(0); // Outfitter bit
        expect(europaData?.hasShipyard).toBeTrue();
        expect(europaData?.hasOutfitter).toBeTrue();
    });

    it('stocks exact faction ships & outfits (including displayWeight=0 items) across all 5 Major Hubs in ffa_mega', () => {
        const mega = makeState('ffa_mega');
        const makePlanet = (id: string) => applyMegaHubPlanetOverrides({
            ...getDefaultPlanetData(),
            id,
            techLevel: 100,
        });
        const makeShip = (id: string, displayWeight = 1) => ({
            ...getDefaultShipData(),
            id,
            techLevel: 100,
            displayWeight,
        });
        const makeOutfit = (id: string, displayWeight = 1) => ({
            ...getDefaultOutfitData(),
            id,
            price: 10_000,
            techLevel: 100,
            displayWeight,
        });

        const earth = makePlanet('nova:128');
        const mars = makePlanet('nova:158');
        const marsAlias = makePlanet('conquest:sol_mars');
        const europa = makePlanet('nova:160');
        const ceres = makePlanet('conquest:dwarf_ceres');
        const titan = makePlanet('conquest:moon_titan');

        // 1. Earth: Federation + Civilian + Asteroid Miner (379) + Vell-os (when attuned) + Sigma Tune-ups (displayWeight=0)
        expect(isPurchaseAvailable(makeShip('nova:143'), earth, mega)).toBeTrue(); // Fed Carrier
        expect(isPurchaseAvailable(makeShip('nova:187'), earth, mega)).toBeTrue(); // Fed Scout
        expect(isPurchaseAvailable(makeShip('nova:379'), earth, mega)).toBeTrue(); // Asteroid Miner
        expect(isPurchaseAvailable(makeShip('nova:173'), earth, mega, new Map())).toBeFalse(); // Vell-os needs license
        expect(isPurchaseAvailable(makeShip('nova:173'), earth, mega, new Map([['conquest:vellos_dart_license', { count: 1 }]]))).toBeTrue();
        expect(isPurchaseAvailable(makeOutfit('nova:333', 0), earth, mega)).toBeTrue();  // Sigma Engine Tune-up (displayWeight=0)
        expect(isPurchaseAvailable(makeOutfit('nova:334', 0), earth, mega)).toBeTrue();  // Sigma Electrical Tune-up
        expect(isPurchaseAvailable(makeOutfit('nova:335', 0), earth, mega)).toBeFalse(); // Sigma Mounts Tune-up excluded (ModType 45/46 no-op)
        expect(isPurchaseAvailable(makeOutfit('nova:340', 0), earth, mega)).toBeTrue();  // Sigma Mass Tune-up
        expect(isPurchaseAvailable(makeOutfit('nova:157'), earth, mega)).toBeTrue();     // Viper Bay on Earth
        expect(isPurchaseAvailable(makeOutfit('nova:159'), earth, mega)).toBeTrue();     // Anaconda Bay on Earth
        expect(isPurchaseAvailable(makeOutfit('nova:165'), earth, mega)).toBeFalse();    // Auroran Thunderhead Bay moved to Mars
        expect(isPurchaseAvailable(makeOutfit('nova:166'), earth, mega)).toBeFalse();    // Auroran Thunderhead fighter moved to Mars
        expect(isPurchaseAvailable(makeOutfit('conquest:vellos_dart_license'), earth, mega)).toBeTrue();
        // conquest:* guard: ships are never auto-approved as outfits, and !hasOutfitter blocks conquest:* outfits
        expect(isPurchaseAvailable(makeShip('conquest:synthetic_ship'), earth, mega)).toBeFalse();
        const earthNoOutfitter = { ...earth, hasOutfitter: false };
        expect(isPurchaseAvailable(makeOutfit('conquest:vellos_dart_license'), earthNoOutfitter, mega)).toBeFalse();
        expect(isPurchaseAvailable(makeOutfit('conquest:mining_tractor'), earthNoOutfitter, mega)).toBeFalse();
        expect(isPurchaseAvailable(makeShip('nova:157', 0), earth, mega)).toBeFalse(); // No Auroran Thunderhead
        expect(isPurchaseAvailable(makeShip('nova:164'), earth, mega)).toBeFalse();    // No Polaris Raven
        expect(isPurchaseAvailable(makeShip('nova:146'), earth, mega)).toBeFalse();    // No Pirate Manticore
        expect(isPurchaseAvailable(makeShip('nova:181'), earth, mega)).toBeFalse();    // No Rebel Destroyer

        // 2. Mars (retail & alias): Auroran line including Thunderhead (157, displayWeight=0) & Thunderforge (380)
        for (const marsHub of [mars, marsAlias]) {
            expect(isPurchaseAvailable(makeShip('nova:157', 0), marsHub, mega)).toBeTrue(); // Thunderhead
            expect(isPurchaseAvailable(makeShip('nova:380'), marsHub, mega)).toBeTrue();    // Auroran Thunderforge
            expect(isPurchaseAvailable(makeShip('nova:156'), marsHub, mega)).toBeTrue();    // Auroran Carrier
            expect(isPurchaseAvailable(makeOutfit('nova:217'), marsHub, mega)).toBeTrue();  // Thunderhead Lance
            expect(isPurchaseAvailable(makeOutfit('nova:165'), marsHub, mega)).toBeTrue();  // Thunderhead Bay
            expect(isPurchaseAvailable(makeOutfit('nova:166'), marsHub, mega)).toBeTrue();  // Thunderhead fighter
            expect(isPurchaseAvailable(makeOutfit('nova:328'), marsHub, mega)).toBeTrue();  // Disabling FP Turret
            expect(isPurchaseAvailable(makeShip('nova:143'), marsHub, mega)).toBeFalse();   // No Fed Carrier
            expect(isPurchaseAvailable(makeOutfit('conquest:vellos_t1'), marsHub, mega)).toBeFalse();
        }

        // 3. Europa: Polaris line including Cambrian (160, displayWeight=0), Zephyr (256, displayWeight=0), Raven (164)
        expect(isPurchaseAvailable(makeShip('nova:160', 0), europa, mega)).toBeTrue();  // Cambrian
        expect(isPurchaseAvailable(makeShip('nova:256', 0), europa, mega)).toBeTrue();  // Zephyr
        expect(isPurchaseAvailable(makeShip('nova:164'), europa, mega)).toBeTrue();     // Raven
        expect(isPurchaseAvailable(makeShip('nova:182'), europa, mega)).toBeTrue();     // Sprite
        expect(isPurchaseAvailable(makeOutfit('nova:147'), europa, mega)).toBeTrue();   // Polaron Cannon
        expect(isPurchaseAvailable(makeOutfit('nova:155'), europa, mega)).toBeTrue();   // Polaron Torpedo Tube
        expect(isPurchaseAvailable(makeOutfit('nova:167'), europa, mega)).toBeTrue();   // Manta Bay
        expect(isPurchaseAvailable(makeOutfit('nova:183'), europa, mega)).toBeTrue();   // Spun Diamond
        expect(isPurchaseAvailable(makeOutfit('nova:220'), europa, mega)).toBeTrue();   // Turreted BioRelay
        expect(isPurchaseAvailable(makeOutfit('nova:269'), europa, mega)).toBeTrue();   // Cloaking Organ mk2
        expect(isPurchaseAvailable(makeOutfit('nova:276'), europa, mega)).toBeTrue();   // Polaron Multi-Torpedo
        expect(isPurchaseAvailable(makeShip('nova:143'), europa, mega)).toBeFalse();
        expect(isPurchaseAvailable(makeShip('nova:146'), europa, mega)).toBeFalse();

        // 4. Ceres: Pirate line including Manticore (146), Pirate Carrier (147), Kestrel (378)
        expect(isPurchaseAvailable(makeShip('nova:146'), ceres, mega)).toBeTrue();      // Manticore
        expect(isPurchaseAvailable(makeShip('nova:147'), ceres, mega)).toBeTrue();      // Pirate Carrier
        expect(isPurchaseAvailable(makeShip('nova:275'), ceres, mega)).toBeTrue();      // Pirate Thunderhead
        expect(isPurchaseAvailable(makeShip('nova:378'), ceres, mega)).toBeTrue();      // Kestrel
        expect(isPurchaseAvailable(makeOutfit('nova:218'), ceres, mega)).toBeTrue();    // Pirate Viper Bay
        expect(isPurchaseAvailable(makeOutfit('nova:284'), ceres, mega)).toBeTrue();    // Pirate Thunderhead Bay
        expect(isPurchaseAvailable(makeOutfit('nova:347'), ceres, mega)).toBeTrue();    // Illegal Cloak
        expect(isPurchaseAvailable(makeOutfit('nova:198'), ceres, mega)).toBeTrue();    // Port & Polish
        expect(isPurchaseAvailable(makeShip('nova:164'), ceres, mega)).toBeFalse();
        expect(isPurchaseAvailable(makeShip('nova:181'), ceres, mega)).toBeFalse();

        // 5. Titan: Rebel & Wild Geese line including Rebel Destroyer (181), Rebel Dragon (180), Wild Geese Lightning (191, displayWeight=0)
        expect(isPurchaseAvailable(makeShip('nova:180'), titan, mega)).toBeTrue();      // Rebel Dragon
        expect(isPurchaseAvailable(makeShip('nova:181'), titan, mega)).toBeTrue();      // Rebel Destroyer
        expect(isPurchaseAvailable(makeShip('nova:191', 0), titan, mega)).toBeTrue();   // Wild Geese Lightning
        expect(isPurchaseAvailable(makeShip('nova:412'), titan, mega)).toBeTrue();      // Rebel IDA Frigate
        expect(isPurchaseAvailable(makeOutfit('nova:234'), titan, mega)).toBeTrue();    // Rebel Cloak
        expect(isPurchaseAvailable(makeOutfit('nova:298'), titan, mega)).toBeTrue();    // Rebel Viper Bay
        expect(isPurchaseAvailable(makeOutfit('nova:345'), titan, mega)).toBeTrue();    // Wraith Cannon
        expect(isPurchaseAvailable(makeShip('nova:146'), titan, mega)).toBeFalse();
        expect(isPurchaseAvailable(makeShip('nova:157', 0), titan, mega)).toBeFalse();

        // Universal civilian stepping-stone hulls (128, 129, 136 Terrapin, 379 Asteroid Miner) available at all 5 major Sol hubs
        for (const majorHub of [earth, mars, europa, ceres, titan]) {
            expect(isPurchaseAvailable(makeShip('nova:136'), majorHub, mega)).toBeTrue();
            expect(isPurchaseAvailable(makeShip('nova:379'), majorHub, mega)).toBeTrue();
        }

        // Debug IDs stay strictly rejected even when sharing a numeric suffix
        expect(isPurchaseAvailable(makeShip('debug:157', 0), mars, mega)).toBeFalse();
        expect(isPurchaseAvailable(makeOutfit('debug:333', 0), earth, mega)).toBeFalse();

        // Outfit subcategory classification & combat tier calibration for new faction lines
        expect(classifyWeaponSubcategory({ ...getDefaultOutfitData(), id: 'nova:298', name: 'Rebel Viper Bay' })).toBe('bays');
        expect(classifyWeaponSubcategory({ ...getDefaultOutfitData(), id: 'nova:218', name: 'Pirate Viper Bay' })).toBe('bays');
        expect(classifyWeaponSubcategory({ ...getDefaultOutfitData(), id: 'nova:284', name: 'Pirate Thunderhead Bay' })).toBe('bays');
        expect(classifyWeaponSubcategory({ ...getDefaultOutfitData(), id: 'nova:220', name: 'Turreted BioRelay Laser' })).toBe('turrets');
        expect(classifyWeaponSubcategory({ ...getDefaultOutfitData(), id: 'nova:328', name: 'Disabling Fusion Pulse Turret' })).toBe('turrets');
        expect(classifyWeaponSubcategory({ ...getDefaultOutfitData(), id: 'nova:147', name: 'Polaron Cannon' })).toBe('blasters');
        expect(classifyWeaponSubcategory({ ...getDefaultOutfitData(), id: 'nova:148', name: 'Ionic Particle Cannon' })).toBe('blasters');
        expect(classifyWeaponSubcategory({ ...getDefaultOutfitData(), id: 'nova:155', name: 'Polaron Torpedo Tube' })).toBe('missiles');
        expect(classifyWeaponSubcategory({ ...getDefaultOutfitData(), id: 'nova:276', name: 'Polaron Multi-Torpedo Tube' })).toBe('missiles');
        expect(classifyWeaponSubcategory({ ...getDefaultOutfitData(), id: 'nova:435', name: 'Hellhound Missile Launcher' })).toBe('missiles');
        expect(classifyUpgradeSubcategory({ ...getDefaultOutfitData(), id: 'nova:183', name: 'Spun Diamond' })).toBe('defenses');
        expect(classifyUpgradeSubcategory({ ...getDefaultOutfitData(), id: 'nova:269', name: 'Cloaking Organ' })).toBe('defenses');

        expect(estimateHullCombatTier('nova:379')).toBe(2);                   // Asteroid Miner
        expect(estimateHullCombatTier('nova:164')).toBe(8);                   // Polaris Raven
        expect(estimateHullCombatTier('nova:146')).toBe(6);                   // Manticore
        expect(estimateHullCombatTier('nova:147')).toBe(7);                   // Pirate Carrier
        expect(estimateHullCombatTier('nova:378')).toBe(7);                   // Kestrel
        expect(estimateHullCombatTier('nova:380')).toBe(8);                   // Auroran Thunderforge
        expect(estimateHullCombatTier('nova:181')).toBe(6);                   // Rebel Destroyer
        expect(estimateHullCombatTier('nova:180')).toBe(7);                   // Rebel Dragon
        expect(estimateHullCombatTier('nova:191')).toBe(3);                   // Wild Geese Lightning
    });

    it('restricts Minor Frontier Outposts (Venus light hulls only; Triton no shipyard) and honors !hasOutfitter', () => {
        const mega = makeState('ffa_mega');
        const venus = applyMegaHubPlanetOverrides({ ...getDefaultPlanetData(), id: 'conquest:sol_venus', techLevel: 100 });
        const triton = applyMegaHubPlanetOverrides({ ...getDefaultPlanetData(), id: 'conquest:moon_triton', techLevel: 100 });

        const ship = (id: string) => ({ ...getDefaultShipData(), id, techLevel: 100 });
        const outfit = (id: string) => ({ ...getDefaultOutfitData(), id, price: 5_000, techLevel: 100 });

        // Venus: ONLY light civilian/mining hulls (128, 129, 136, 379)
        expect(hasSpaceportService(venus, 'shipyard')).toBeTrue();
        expect(hasSpaceportService(venus, 'outfitter')).toBeTrue();
        for (const allowed of ['nova:128', 'nova:129', 'nova:136', 'nova:379']) {
            expect(isPurchaseAvailable(ship(allowed), venus, mega)).toBeTrue();
        }
        for (const disallowed of ['nova:143', 'nova:164', 'nova:146', 'nova:181', 'nova:157']) {
            expect(isPurchaseAvailable(ship(disallowed), venus, mega)).toBeFalse();
        }
        expect(isPurchaseAvailable(outfit('nova:270'), venus, mega)).toBeTrue();  // Asteroid Mining Laser
        expect(isPurchaseAvailable(outfit('nova:135'), venus, mega)).toBeTrue();  // IR Missile
        expect(isPurchaseAvailable(outfit('nova:217'), venus, mega)).toBeFalse(); // No Thunderhead Lance
        expect(isPurchaseAvailable(outfit('nova:269'), venus, mega)).toBeFalse(); // No Cloaking Organ

        // Triton: NO Shipyard, YES Outfitter/Bar/Hangar/Recharge with utility gear only
        expect(hasSpaceportService(triton, 'shipyard')).toBeFalse();
        expect(hasSpaceportService(triton, 'outfitter')).toBeTrue();
        expect(isSpaceportServiceAvailable('shipyard', triton, mega, false)).toBeFalse();
        expect(isSpaceportServiceAvailable('weapons', triton, mega, false)).toBeTrue();
        expect(isSpaceportServiceAvailable('upgrades', triton, mega, false)).toBeTrue();
        expect(isSpaceportServiceAvailable('bar', triton, mega, false)).toBeTrue();
        expect(isSpaceportServiceAvailable('hangar', triton, mega, false)).toBeTrue();
        expect(isSpaceportServiceAvailable('recharge', triton, mega, false)).toBeTrue();
        expect(isPurchaseAvailable(ship('nova:128'), triton, mega)).toBeFalse();
        expect(isPurchaseAvailable(outfit('nova:270'), triton, mega)).toBeTrue();
        expect(isPurchaseAvailable(outfit('nova:135'), triton, mega)).toBeTrue();
        expect(isPurchaseAvailable(outfit('nova:298'), triton, mega)).toBeFalse();

        // Explicitly disabling hasOutfitter hides Weapons & Upgrades cleanly
        const noOutfitterPort = {
            ...triton,
            flags: (triton.flags ?? 0) & ~0x0004,
            hasOutfitter: false,
        };
        expect(isSpaceportServiceAvailable('weapons', noOutfitterPort, mega, false)).toBeFalse();
        expect(isSpaceportServiceAvailable('upgrades', noOutfitterPort, mega, false)).toBeFalse();
    });

    it('executes authoritative CombatLedger open/ship/buy/refuel on custom Sol hubs and enforces Saturn->Titan & Neptune->Triton local oversupply', async () => {
        const gameData = new MockGameData();
        // Retail Sol planets + wormhole
        const planets = [
            { id: 'nova:128', name: 'Earth', flags: 0x004f, flags2: 0, canLand: true, inhabited: true },
            { id: 'nova:158', name: 'Mars', flags: 0x004f, flags2: 0, canLand: true, inhabited: true },
            { id: 'nova:159', name: 'Jupiter', flags: 0x0020, flags2: 0, canLand: false, inhabited: false },
            { id: 'nova:160', name: 'Europa', flags: 0x00022403, flags2: 0, canLand: true, inhabited: true },
            { id: 'nova:465', name: 'Wormhole', flags: 0x0021, flags2: 0x2200, canLand: true, inhabited: false },
            // Custom Sol bodies start uninhabited in base GameData (never mutated!)
            { id: 'conquest:dwarf_ceres', name: 'Ceres', flags: 0x0020, flags2: 0, canLand: false, inhabited: false },
            { id: 'conquest:moon_titan', name: 'Titan', flags: 0x0020, flags2: 0, canLand: false, inhabited: false },
            { id: 'conquest:sol_venus', name: 'Venus', flags: 0x0020, flags2: 0, canLand: false, inhabited: false },
            { id: 'conquest:moon_triton', name: 'Triton', flags: 0x0020, flags2: 0, canLand: false, inhabited: false },
        ];
        for (const p of planets) {
            gameData.data.Planet.map.set(p.id, {
                ...getDefaultPlanetData(),
                ...p,
                techLevel: 100,
                position: [0, 0],
            });
        }
        gameData.data.System.map.set('nova:130', {
            ...getDefaultSystemData(),
            id: 'nova:130',
            name: 'Sol',
            // Only retail planets listed in system.planets!
            planets: ['nova:128', 'nova:158', 'nova:159', 'nova:160', 'nova:465'],
        });

        const ships = [
            { id: 'nova:128', name: 'Shuttle', cost: 10_000, fuelCapacity: 300, cargoCapacity: 20 },
            { id: 'nova:143', name: 'Fed Carrier', cost: 200_000, fuelCapacity: 500, cargoCapacity: 40 },
            { id: 'nova:146', name: 'Manticore', cost: 150_000, fuelCapacity: 400, cargoCapacity: 35 },
            { id: 'nova:181', name: 'Rebel Destroyer', cost: 180_000, fuelCapacity: 450, cargoCapacity: 30 },
            { id: 'nova:379', name: 'Asteroid Miner', cost: 40_000, fuelCapacity: 350, cargoCapacity: 50 },
        ];
        for (const s of ships) {
            gameData.data.Ship.map.set(s.id, {
                ...getDefaultShipData(),
                ...s,
                techLevel: 100,
                physics: {
                    ...getDefaultShipData().physics,
                    freeMass: 200,
                },
            });
        }
        // Register IR Missile ammo (nova:135) & Polaron Torpedo ammo (nova:156) with weapon ammo bindings
        gameData.data.Outfit.map.set('nova:135', {
            ...getDefaultOutfitData(),
            id: 'nova:135',
            name: 'IR Missile',
            price: 250,
            max: 60,
            techLevel: 100,
            physics: { ...getDefaultOutfitData().physics, freeMass: 1 },
        });
        gameData.data.Outfit.map.set('nova:156', {
            ...getDefaultOutfitData(),
            id: 'nova:156',
            name: 'Polaron Torpedo',
            price: 1_200,
            max: 40,
            techLevel: 100,
            physics: { ...getDefaultOutfitData().physics, freeMass: 1 },
        });
        gameData.data.Weapon.map.set('nova:134', {
            ...getDefaultProjectileWeaponData(),
            id: 'nova:134',
            name: 'IR Missile Launcher',
            guidance: 'guided',
            ammoType: ['outfit', 'nova:135'],
        });
        gameData.data.Weapon.map.set('nova:155', {
            ...getDefaultProjectileWeaponData(),
            id: 'nova:155',
            name: 'Polaron Torpedo Tube',
            guidance: 'guided',
            ammoType: ['outfit', 'nova:156'],
        });

        const initial = makeState('ffa_mega');
        initial.credits = 1_000_000;
        initial.cargoCapacity = 30;
        const store = {
            get: async () => structuredClone(initial),
            saveCombatResources: () => 1,
        } as unknown as PlayerStorePort;

        const ledger = new CombatLedger(store, gameData);
        ledger.setArenaMatchController('ffa_mega', new ConquestMatchController({ ruleset: 'ffa_mega' }));
        const authority = await ledger.get('pilot-hubs');
        authority.system = 'nova:130';
        authority.balance.fuel = 100;

        const nextState = () => {
            const s = structuredClone(authority.state);
            s.combatResources = copyCombatResources(authority.balance);
            return s;
        };

        // 1. Ceres: rejected when far ([0, 0]), succeeds at Ceres orbit [1850, 1360], buys Manticore (nova:146)!
        authority.position = [0, 0];
        await expectAsync(ledger.transact('pilot-hubs', {
            action: 'open',
            planet: 'conquest:dwarf_ceres',
            revision: authority.balance.revision,
            state: nextState(),
        })).toBeRejectedWithError(/Too far from spaceport/);

        const ceresPos = MEGA_DWARF_ORBIT_POSITIONS['conquest:dwarf_ceres']!;
        authority.position = [ceresPos[0], ceresPos[1]];
        const openCeres = await ledger.transact('pilot-hubs', {
            action: 'open',
            planet: 'conquest:dwarf_ceres',
            revision: authority.balance.revision,
            state: nextState(),
        });
        expect(openCeres.landed).toBe('conquest:dwarf_ceres');

        const buyManticore = await ledger.transact('pilot-hubs', {
            action: 'ship',
            planet: 'conquest:dwarf_ceres',
            item: 'nova:146',
            revision: authority.balance.revision,
            state: nextState(),
        });
        expect(buyManticore.balance.shipId).toBe('nova:146');

        await ledger.transact('pilot-hubs', {
            action: 'close',
            planet: 'conquest:dwarf_ceres',
            revision: authority.balance.revision,
            state: nextState(),
        });

        // 2. Titan: enforces 0.10x local oversupply on Saturn rare Helium-3 (NO Hangar storage!) and sells Rebel Destroyer!
        const saturnPos = MEGA_SOL_ORBIT_POSITIONS['conquest:sol_saturn']!;
        const titanOffset = MEGA_SOL_MOON_SPECS['titan']!.offset;
        authority.position = [saturnPos[0] + titanOffset[0], saturnPos[1] + titanOffset[1]];
        noteServerHolds('peer-hubs', [
            {
                commodity: 'Helium-3 Isotope',
                tons: 3,
                isMissionCargo: false,
                originPlanetId: 'conquest:sol_saturn',
                originSystemId: 'nova:130',
            },
        ], ledger.reconciliation, authority);
        const openTitan = await ledger.transact('pilot-hubs', {
            action: 'open',
            planet: 'conquest:moon_titan',
            revision: authority.balance.revision,
            state: nextState(),
        });
        expect(openTitan.landed).toBe('conquest:moon_titan');
        expect(openTitan.autoSellReport?.storedHangarItems).toBeUndefined();
        expect(openTitan.autoSellReport?.totalTonsSold).toBe(3);
        expect(openTitan.autoSellReport?.soldItems[0]?.provenanceTier).toBe('local_oversupply');
        expect(openTitan.autoSellReport?.totalCredits).toBe(Math.round(3 * 4_800 * 0.10));

        const buyRebelDestroyer = await ledger.transact('pilot-hubs', {
            action: 'ship',
            planet: 'conquest:moon_titan',
            item: 'nova:181',
            revision: authority.balance.revision,
            state: nextState(),
        });
        expect(buyRebelDestroyer.balance.shipId).toBe('nova:181');

        await ledger.transact('pilot-hubs', {
            action: 'close',
            planet: 'conquest:moon_titan',
            revision: authority.balance.revision,
            state: nextState(),
        });

        // 3. Venus: sells Asteroid Miner (nova:379) and rejects Fed Carrier (nova:143)
        const venusPos = MEGA_SOL_ORBIT_POSITIONS['conquest:sol_venus']!;
        authority.position = [venusPos[0], venusPos[1]];
        await ledger.transact('pilot-hubs', {
            action: 'open',
            planet: 'conquest:sol_venus',
            revision: authority.balance.revision,
            state: nextState(),
        });
        await expectAsync(ledger.transact('pilot-hubs', {
            action: 'ship',
            planet: 'conquest:sol_venus',
            item: 'nova:143',
            revision: authority.balance.revision,
            state: nextState(),
        })).toBeRejectedWithError(/Ship unavailable/);
        const buyMiner = await ledger.transact('pilot-hubs', {
            action: 'ship',
            planet: 'conquest:sol_venus',
            item: 'nova:379',
            revision: authority.balance.revision,
            state: nextState(),
        });
        expect(buyMiner.balance.shipId).toBe('nova:379');
        await ledger.transact('pilot-hubs', {
            action: 'close',
            planet: 'conquest:sol_venus',
            revision: authority.balance.revision,
            state: nextState(),
        });

        // 4. Triton: enforces 0.10x local oversupply on Neptune rare Metallic Hydrogen, allows refuel + basic IR Missile buy,
        //    rejects Polaris-exclusive Polaron Torpedo AND rejects ship purchases (hasShipyard: false)!
        const neptunePos = MEGA_SOL_ORBIT_POSITIONS['conquest:sol_neptune']!;
        const tritonOffset = MEGA_SOL_MOON_SPECS['triton']!.offset;
        authority.position = [neptunePos[0] + tritonOffset[0], neptunePos[1] + tritonOffset[1]];
        authority.balance.fuel = 100;
        noteServerHolds('peer-hubs', [
            {
                commodity: 'Metallic Hydrogen',
                tons: 2,
                isMissionCargo: false,
                originPlanetId: 'conquest:sol_neptune',
                originSystemId: 'nova:130',
            },
        ], ledger.reconciliation, authority);
        const openTriton = await ledger.transact('pilot-hubs', {
            action: 'open',
            planet: 'conquest:moon_triton',
            revision: authority.balance.revision,
            state: nextState(),
        });
        expect(openTriton.landed).toBe('conquest:moon_triton');
        expect(openTriton.autoSellReport?.storedHangarItems).toBeUndefined();
        expect(openTriton.autoSellReport?.soldItems[0]?.provenanceTier).toBe('local_oversupply');
        expect(openTriton.autoSellReport?.totalCredits).toBe(Math.round(2 * 6_600 * 0.10));

        const refuelTriton = await ledger.transact('pilot-hubs', {
            action: 'refuel',
            planet: 'conquest:moon_triton',
            revision: authority.balance.revision,
            state: nextState(),
        });
        expect(refuelTriton.balance.fuel).toBe(350);

        const buyIrMissile = await ledger.transact('pilot-hubs', {
            action: 'buy',
            planet: 'conquest:moon_triton',
            item: 'nova:135',
            revision: authority.balance.revision,
            state: nextState(),
        });
        expect(buyIrMissile.balance.ammo['nova:135']).toBe(1);

        await expectAsync(ledger.transact('pilot-hubs', {
            action: 'buy',
            planet: 'conquest:moon_triton',
            item: 'nova:156',
            revision: authority.balance.revision,
            state: nextState(),
        })).toBeRejectedWithError(/Ammo unavailable/);

        await expectAsync(ledger.transact('pilot-hubs', {
            action: 'ship',
            planet: 'conquest:moon_triton',
            item: 'nova:128',
            revision: authority.balance.revision,
            state: nextState(),
        })).toBeRejectedWithError(/Ship unavailable/);
    });

    it('leaves Story Co-op and Team Conquest availability untouched and never mutates cached PlanetData', () => {
        const story = makeState('story');
        const conquest = makeState('conquest');
        const earth = { ...getDefaultPlanetData(), id: 'nova:128', techLevel: 100 };
        const mars = { ...getDefaultPlanetData(), id: 'nova:158', techLevel: 100 };

        // Story mode still rejects displayWeight <= 0
        expect(isPurchaseAvailable({ ...getDefaultShipData(), id: 'nova:157', techLevel: 100, displayWeight: 0 }, mars, story)).toBeFalse();
        expect(isPurchaseAvailable({ ...getDefaultShipData(), id: 'nova:160', techLevel: 100, displayWeight: 0 }, earth, story)).toBeFalse();
        expect(isPurchaseAvailable({ ...getDefaultOutfitData(), id: 'nova:333', techLevel: 100, displayWeight: 0 }, earth, story)).toBeFalse();

        // Team Conquest keeps Fed on Sol, Auroran on Aurora/Mars, moves Auroran Thunderhead Bay (165/166) to Aurora, and excludes Polaris/Pirate/Rebel hulls
        const aurora = { ...getDefaultPlanetData(), id: 'nova:382', name: 'Aurora', techLevel: 100 };
        expect(isPurchaseAvailable({ ...getDefaultShipData(), id: 'nova:143', techLevel: 100 }, earth, conquest)).toBeTrue();
        expect(isPurchaseAvailable({ ...getDefaultOutfitData(), id: 'nova:165', price: 25_000, techLevel: 100 }, earth, conquest)).toBeFalse();
        expect(isPurchaseAvailable({ ...getDefaultOutfitData(), id: 'nova:166', price: 2_500, techLevel: 100 }, earth, conquest)).toBeFalse();
        expect(isPurchaseAvailable({ ...getDefaultOutfitData(), id: 'nova:165', price: 25_000, techLevel: 100 }, aurora, conquest)).toBeTrue();
        expect(isPurchaseAvailable({ ...getDefaultOutfitData(), id: 'nova:166', price: 2_500, techLevel: 100 }, aurora, conquest)).toBeTrue();
        expect(isPurchaseAvailable({ ...getDefaultShipData(), id: 'nova:164', techLevel: 100 }, earth, conquest)).toBeFalse();
        expect(isPurchaseAvailable({ ...getDefaultShipData(), id: 'nova:146', techLevel: 100 }, earth, conquest)).toBeFalse();
        expect(isPurchaseAvailable({ ...getDefaultShipData(), id: 'nova:181', techLevel: 100 }, earth, conquest)).toBeFalse();

        // Shared GameData PlanetData is never mutated in place by applyMegaHubPlanetOverrides
        const defaultCeres = getDefaultPlanetData();
        const cachedCeres: PlanetData = {
            ...defaultCeres,
            id: 'conquest:dwarf_ceres',
            name: 'Ceres',
            flags: 0x0020,
            canLand: false,
            inhabited: false,
            hasShipyard: false,
            hasOutfitter: false,
            hasCustomLandingPict: false,
            landingPict: 'nova:10000',
            animation: {
                ...defaultCeres.animation,
                images: {
                    ...defaultCeres.animation.images,
                    baseImage: {
                        ...defaultCeres.animation.images.baseImage,
                        id: 'conquest:dwarf_ceres',
                    },
                },
            },
        };
        const snapshot = structuredClone(cachedCeres);
        const overridden = applyMegaHubPlanetOverrides(cachedCeres, {
            availablePictIds: new Set(['conquest:land_ceres', 'nova:11000']),
            availableSpriteIds: new Set(['conquest:hub_ceres']),
        });
        expect(cachedCeres).toEqual(snapshot);
        expect(overridden.canLand).toBeTrue();
        expect(overridden.inhabited).toBeTrue();
        expect(overridden.hasShipyard).toBeTrue();
        expect(overridden.hasCustomLandingPict).toBeTrue();
        expect(overridden.landingPict).toBe('conquest:land_ceres');
        expect(overridden.animation.images.baseImage.id).toBe('conquest:hub_ceres');

        // Custom landing PICT falls back to retail fallbackLandingPict when custom asset is omitted
        const ceresFallback = applyMegaHubPlanetOverrides(cachedCeres, {
            availablePictIds: new Set(['nova:11000']),
            availableSpriteIds: new Set(),
        });
        expect(ceresFallback.hasCustomLandingPict).toBeTrue();
        expect(ceresFallback.landingPict).toBe('nova:11000');

        // Custom orbital sprite & landing PICT hooks fall back gracefully when asset IDs do not exist yet
        const overriddenNoAssets = applyMegaHubPlanetOverrides(cachedCeres, {
            availablePictIds: new Set(),
            availableSpriteIds: new Set(),
        });
        expect(overriddenNoAssets.animation.images.baseImage.id).toBe('conquest:dwarf_ceres');
        expect(overriddenNoAssets.hasCustomLandingPict).toBeFalse();

        // All 7 Sol hubs (including Earth and the conquest:sol_mars alias) wire bespoke conquest:land_* landing artwork
        const expectedCustomHubPicts: ReadonlyArray<readonly [string, string, string | undefined]> = [
            ['nova:128', 'conquest:land_earth', 'nova:10000'],
            ['nova:158', 'conquest:land_mars', 'nova:11002'],
            ['conquest:sol_mars', 'conquest:land_mars', 'nova:11002'],
            ['nova:160', 'conquest:land_europa', 'nova:11003'],
            ['conquest:dwarf_ceres', 'conquest:land_ceres', 'nova:11000'],
            ['conquest:moon_titan', 'conquest:land_titan', 'nova:10028'],
            ['conquest:sol_venus', 'conquest:land_venus', undefined],
            ['conquest:moon_triton', 'conquest:land_triton', undefined],
        ];
        for (const [planetId, expectedPict, expectedFallback] of expectedCustomHubPicts) {
            const raw = {
                ...getDefaultPlanetData(),
                id: planetId,
                landingPict: 'nova:10000',
                hasCustomLandingPict: false,
            };
            const withCustom = applyMegaHubPlanetOverrides(raw, {
                availablePictIds: new Set([expectedPict]),
                availableSpriteIds: new Set(),
            });
            expect(withCustom.landingPict).toBe(expectedPict);
            expect(withCustom.hasCustomLandingPict).toBeTrue();
            if (expectedFallback) {
                const withFallback = applyMegaHubPlanetOverrides(raw, {
                    availablePictIds: new Set([expectedFallback]),
                    availableSpriteIds: new Set(),
                });
                expect(withFallback.landingPict).toBe(expectedFallback);
                expect(withFallback.hasCustomLandingPict).toBeTrue();
            }
        }
    });

    it('keeps Titan and Triton safe orbits clear of Saturn/Neptune/sibling moons and exposes clean tactical map hub badges', () => {
        const stellars = [
            { id: 'nova:128', name: 'Earth', flags: 0x004f, canLand: true, inhabited: true },
            { id: 'nova:158', name: 'Mars', flags: 0x004f, canLand: true, inhabited: true },
            { id: 'nova:159', name: 'Jupiter', flags: 0x0020, canLand: false, inhabited: false },
            { id: 'nova:160', name: 'Europa', flags: 0x00022403, canLand: true, inhabited: true },
            { id: 'conquest:sol_saturn', name: 'Saturn', flags: 0x0020, canLand: false, inhabited: false },
            { id: 'conquest:sol_neptune', name: 'Neptune', flags: 0x0020, canLand: false, inhabited: false },
            { id: 'conquest:moon_luna', name: 'Luna', flags: 0x0020, canLand: false, inhabited: false },
            { id: 'conquest:moon_titan', name: 'Titan', flags: 0x0020, canLand: false, inhabited: false },
            { id: 'conquest:moon_enceladus', name: 'Enceladus', flags: 0x0020, canLand: false, inhabited: false },
            { id: 'conquest:moon_rhea', name: 'Rhea', flags: 0x0020, canLand: false, inhabited: false },
            { id: 'conquest:moon_triton', name: 'Triton', flags: 0x0020, canLand: false, inhabited: false },
            { id: 'conquest:dwarf_ceres', name: 'Ceres', flags: 0x0020, canLand: false, inhabited: false },
            { id: 'conquest:sol_venus', name: 'Venus', flags: 0x0020, canLand: false, inhabited: false },
        ];
        const orbits = resolveMegaSystemOrbitPositions(stellars);
        const roles = resolveMegaSystemStellarRoles(stellars);

        const saturn = orbits.get('conquest:sol_saturn')!;
        const titan = orbits.get('conquest:moon_titan')!;
        const enceladus = orbits.get('conquest:moon_enceladus')!;
        const rhea = orbits.get('conquest:moon_rhea')!;
        const luna = orbits.get('conquest:moon_luna')!;
        const neptune = orbits.get('conquest:sol_neptune')!;
        const triton = orbits.get('conquest:moon_triton')!;

        // Titan clears Saturn's 160px radius + 220u safe orbit, Enceladus, Rhea, AND stays >= 700u from Luna
        expect(Math.hypot(titan[0] - saturn[0], titan[1] - saturn[1])).toBeGreaterThan(ARENA_PORT_DEFENSE_ORBIT_RADIUS + 250);
        expect(Math.hypot(titan[0] - enceladus[0], titan[1] - enceladus[1])).toBeGreaterThan(ARENA_PORT_DEFENSE_ORBIT_RADIUS + 200);
        expect(Math.hypot(titan[0] - rhea[0], titan[1] - rhea[1])).toBeGreaterThan(ARENA_PORT_DEFENSE_ORBIT_RADIUS + 250);
        expect(Math.hypot(titan[0] - luna[0], titan[1] - luna[1])).toBeGreaterThan(700);

        // Triton clears Neptune + 220u safe orbit cleanly
        expect(Math.hypot(triton[0] - neptune[0], triton[1] - neptune[1])).toBeGreaterThan(ARENA_PORT_DEFENSE_ORBIT_RADIUS + 220);

        // Mercury is upgraded to Platinum-Group Metals (5,600 cr) since Ceres is now a Pirate Hub
        const mercuryYield = planetaryHarvestYieldForPlanet('conquest:sol_mercury', 'nova:130', 'Mercury', false);
        expect(mercuryYield.name).toBe('Platinum-Group Metals');
        expect(mercuryYield.basePrice).toBe(5_600);

        // All 7 Sol Hubs resolve cleanly in resolveMegaSystemStellarRoles and display emoji-free badges on M Tactical Map
        const expectedBadges: Record<string, string> = {
            'nova:128': 'FEDERATION CORE',
            'nova:158': 'AURORAN FOUNDRY',
            'nova:160': 'POLARIS ENCLAVE',
            'conquest:dwarf_ceres': 'PIRATE FREEPORT',
            'conquest:moon_titan': 'REBEL HAVEN',
            'conquest:sol_venus': 'FRONTIER OUTPOST',
            'conquest:moon_triton': 'FRONTIER OUTPOST',
        };
        for (const hub of MEGA_HUB_SPECS) {
            expect(EMOJI_PATTERN.test(hub.mapBadge)).toBeFalse();
            expect(EMOJI_PATTERN.test(hub.subtitle)).toBeFalse();
            if (hub.landingDesc) {
                expect(EMOJI_PATTERN.test(hub.landingDesc)).toBeFalse();
            }
            const role = roles.get(hub.planetId)!;
            expect(role.inhabited).toBeTrue();
            expect(role.canLand).toBeTrue();
            expect(role.isStation).toBe(hub.isStation);

            const pos = resolveMegaAnyStellarPosition(hub.planetId, orbits)!;
            const summary = buildPlanetInspectorSummary({
                planet: {
                    uuid: hub.planetId,
                    planetId: hub.planetId,
                    name: hub.name,
                    pos: { x: pos[0], y: pos[1] },
                    isStation: hub.isStation,
                    isInhabited: true,
                },
                playerPos: { x: 0, y: 0 },
            });
            expect(summary.roleLabel).toContain(expectedBadges[hub.planetId]!);
            expect(EMOJI_PATTERN.test(summary.roleLabel)).toBeFalse();
            if (hub.planetId === 'nova:160') {
                expect(summary.roleLabel).toContain('+15%');
            }
            if (hub.planetId === 'conquest:moon_triton') {
                expect(summary.roleLabel).toContain('NO SHIPYARD');
            }
        }

        // Extraction sites in Saturn/Neptune systems warn pilots to export past Titan/Triton
        const saturnSummary = buildPlanetInspectorSummary({
            planet: {
                uuid: 'saturn',
                planetId: 'conquest:sol_saturn',
                name: 'Saturn',
                pos: { x: saturn[0], y: saturn[1] },
                isStation: false,
                isInhabited: false,
            },
            playerPos: { x: 0, y: 0 },
        });
        expect(saturnSummary.lines.some(l => l.text.includes('export past Titan'))).toBeTrue();

        const neptuneSummary = buildPlanetInspectorSummary({
            planet: {
                uuid: 'neptune',
                planetId: 'conquest:sol_neptune',
                name: 'Neptune',
                pos: { x: neptune[0], y: neptune[1] },
                isStation: false,
                isInhabited: false,
            },
            playerPos: { x: 0, y: 0 },
        });
        expect(neptuneSummary.lines.some(l => l.text.includes('export past Triton'))).toBeTrue();

        // Sanity check alias resolution
        expect(getMegaHubSpec('conquest:sol_mars')?.planetId).toBe('nova:158');
    });

    it('blocks cross-realm gameMode spoofing, rejects inhabited Hypergates in ffa_mega, enforces hasOutfitter on ammo buy, and prevents harvesting flags2 wormholes', async () => {
        // 1. Finding 3: findHarvestablePlanet rejects non-matching-name flags2: 0x2000 wormholes
        //    whether flags2 comes from PlanetComponent or PlanetDataComponent!
        const wormholeRows = [
            [
                'rift-comp',
                { id: 'nova:901', name: 'Spatial Rift', flags: 0x0020, flags2: 0x2000, canLand: false, inhabited: false },
                { position: { x: 2_000, y: 0 } },
                undefined,
                undefined,
            ],
            [
                'rift-data',
                { id: 'nova:902', name: 'Deep Anomaly', flags: 0x0020, canLand: false, inhabited: false },
                { position: { x: 2_000, y: 0 } },
                { name: 'Deep Anomaly', flags: 0x0020, flags2: 0x2000, inhabited: false },
                undefined,
            ],
        ] as const;
        expect(findHarvestablePlanet({ x: 2_000, y: 0 }, wormholeRows, undefined, 'nova:130')).toBeUndefined();

        const normalMoonRows = [
            ...wormholeRows,
            [
                'moon-ok',
                { id: 'conquest:moon_io', name: 'Io', flags: 0x0020, flags2: 0, canLand: false, inhabited: false },
                { position: { x: 2_000, y: 0 } },
                undefined,
                undefined,
            ],
        ] as const;
        expect(findHarvestablePlanet({ x: 2_000, y: 0 }, normalMoonRows, undefined, 'nova:130')?.planet.id)
            .toBe('conquest:moon_io');

        // Shared MockGameData for CombatLedger negative security & parity checks
        const makeGameData = () => {
            const gd = new MockGameData();
            gd.data.Planet.map.set('nova:128', {
                ...getDefaultPlanetData(),
                id: 'nova:128',
                name: 'Earth',
                flags: 0x004f,
                flags2: 0,
                canLand: true,
                inhabited: true,
                techLevel: 5,
                position: [0, 0],
            });
            gd.data.Planet.map.set('nova:160', {
                ...getDefaultPlanetData(),
                id: 'nova:160',
                name: 'Europa',
                flags: 0x0002240f,
                flags2: 0,
                canLand: true,
                inhabited: true,
                techLevel: 5,
                position: [0, 0],
            });
            gd.data.Planet.map.set('conquest:dwarf_ceres', {
                ...getDefaultPlanetData(),
                id: 'conquest:dwarf_ceres',
                name: 'Ceres',
                flags: 0x0020,
                flags2: 0,
                canLand: false,
                inhabited: false,
                techLevel: 100,
                position: [0, 0],
            });
            // Inhabited Hypergate (flags2 bit 0x1000, non-matching name "North Gate")
            gd.data.Planet.map.set('nova:466', {
                ...getDefaultPlanetData(),
                id: 'nova:466',
                name: 'North Gate',
                flags: 0x004f,
                flags2: 0x1000,
                canLand: true,
                inhabited: true,
                techLevel: 5,
                position: [0, 0],
            });
            // Port with outfitter bit in flags but explicit hasOutfitter: false (parity check)
            gd.data.Planet.map.set('nova:170', {
                ...getDefaultPlanetData(),
                id: 'nova:170',
                name: 'Drydock Outpost',
                flags: 0x004f,
                flags2: 0,
                canLand: true,
                inhabited: true,
                hasOutfitter: false,
                techLevel: 100,
                position: [0, 0],
            });
            gd.data.System.map.set('nova:130', {
                ...getDefaultSystemData(),
                id: 'nova:130',
                name: 'Sol',
                planets: ['nova:128', 'nova:160', 'nova:466', 'nova:170'],
            });
            gd.data.Ship.map.set('nova:128', {
                ...getDefaultShipData(),
                id: 'nova:128',
                name: 'Shuttle',
                cost: 10_000,
                fuelCapacity: 300,
                cargoCapacity: 20,
                techLevel: 1,
                physics: { ...getDefaultShipData().physics, freeMass: 100 },
            });
            gd.data.Ship.map.set('nova:164', {
                ...getDefaultShipData(),
                id: 'nova:164',
                name: 'Polaris Raven',
                cost: 500_000,
                fuelCapacity: 500,
                cargoCapacity: 40,
                techLevel: 50,
            });
            gd.data.Outfit.map.set('nova:135', {
                ...getDefaultOutfitData(),
                id: 'nova:135',
                name: 'IR Missile',
                price: 250,
                max: 60,
                techLevel: 1,
                physics: { ...getDefaultOutfitData().physics, freeMass: 1 },
            });
            gd.data.Weapon.map.set('nova:134', {
                ...getDefaultProjectileWeaponData(),
                id: 'nova:134',
                name: 'IR Missile Launcher',
                guidance: 'guided',
                ammoType: ['outfit', 'nova:135'],
            });
            return gd;
        };

        // 2. Finding 1 (CRITICAL): Story & Conquest pilots forging state.gameMode = 'ffa_mega'
        //    CANNOT open conquest:dwarf_ceres or buy a Polaris Raven at nova:160!
        for (const realMode of ['story', 'conquest'] as const) {
            const gd = makeGameData();
            const initial = makeState(realMode);
            initial.credits = 2_000_000;
            const store = {
                get: async () => structuredClone(initial),
                saveCombatResources: () => 1,
            } as unknown as PlayerStorePort;
            const ledger = new CombatLedger(store, gd);
            if (realMode === 'conquest') {
                ledger.setArenaMatchController('conquest', new ConquestMatchController({ ruleset: 'conquest' }));
            }
            const authority = await ledger.get(`pilot-${realMode}`);
            authority.system = 'nova:130';
            authority.position = undefined;

            const forgedMegaState = () => {
                const s = structuredClone(authority.state);
                s.gameMode = 'ffa_mega';
                s.combatResources = copyCombatResources(authority.balance);
                return s;
            };

            // Forging gameMode='ffa_mega' must NOT allow opening custom Sol hub Ceres!
            await expectAsync(ledger.transact(`pilot-${realMode}`, {
                action: 'open',
                planet: 'conquest:dwarf_ceres',
                revision: authority.balance.revision,
                state: forgedMegaState(),
            })).toBeRejectedWithError(/Not at this spaceport/);
            expect(authority.state.gameMode).toBe(realMode);

            // Opening Europa with forged gameMode='ffa_mega' must stay pinned to realMode
            // and MUST NOT allow buying a Polaris Raven (nova:164)!
            await ledger.transact(`pilot-${realMode}`, {
                action: 'open',
                planet: 'nova:160',
                revision: authority.balance.revision,
                state: forgedMegaState(),
            });
            expect(authority.state.gameMode).toBe(realMode);
            await expectAsync(ledger.transact(`pilot-${realMode}`, {
                action: 'ship',
                planet: 'nova:160',
                item: 'nova:164',
                revision: authority.balance.revision,
                state: forgedMegaState(),
            })).toBeRejectedWithError(/Ship unavailable/);
            expect(authority.state.gameMode).toBe(realMode);
            expect(authority.balance.shipId).toBe('nova:128');
        }

        // 3. Finding 4 (MODERATE) & Finding 5 (MINOR):
        //    - Direct HTTP open on an inhabited Hypergate (flags2: 0x1000) is REJECTED in ffa_mega.
        //    - Direct HTTP ammo buy on a port with hasOutfitter: false is REJECTED even if flags has 0x0004.
        const gdMega = makeGameData();
        const megaInitial = makeState('ffa_mega');
        megaInitial.credits = 100_000;
        const megaStore = {
            get: async () => structuredClone(megaInitial),
            saveCombatResources: () => 1,
        } as unknown as PlayerStorePort;
        const megaLedger = new CombatLedger(megaStore, gdMega);
        megaLedger.setArenaMatchController('ffa_mega', new ConquestMatchController({ ruleset: 'ffa_mega' }));
        const megaAuth = await megaLedger.get('pilot-mega-gate');
        megaAuth.system = 'nova:130';
        megaAuth.position = undefined;
        const nextMegaState = () => {
            const s = structuredClone(megaAuth.state);
            s.combatResources = copyCombatResources(megaAuth.balance);
            return s;
        };

        await expectAsync(megaLedger.transact('pilot-mega-gate', {
            action: 'open',
            planet: 'nova:466',
            revision: megaAuth.balance.revision,
            state: nextMegaState(),
        })).toBeRejectedWithError(/Not at this spaceport/);

        await megaLedger.transact('pilot-mega-gate', {
            action: 'open',
            planet: 'nova:170',
            revision: megaAuth.balance.revision,
            state: nextMegaState(),
        });
        await expectAsync(megaLedger.transact('pilot-mega-gate', {
            action: 'buy',
            planet: 'nova:170',
            item: 'nova:135',
            revision: megaAuth.balance.revision,
            state: nextMegaState(),
        })).toBeRejectedWithError(/No outfitter/);
    });

    it('pins gameMode across legacy undefined Story saves, mergeCombatPlayerState, capture, project, PlayerStore.saveFlightState, and brand-new ffa_mega joins', async () => {
        const makeGameData = () => {
            const gd = new MockGameData();
            gd.data.Planet.map.set('nova:128', {
                ...getDefaultPlanetData(),
                id: 'nova:128',
                name: 'Earth',
                flags: 0x004f,
                flags2: 0,
                canLand: true,
                inhabited: true,
                techLevel: 5,
                position: [0, 0],
            });
            gd.data.Planet.map.set('nova:160', {
                ...getDefaultPlanetData(),
                id: 'nova:160',
                name: 'Europa',
                flags: 0x0002240f,
                flags2: 0,
                canLand: true,
                inhabited: true,
                techLevel: 5,
                position: [0, 0],
            });
            gd.data.Planet.map.set('conquest:dwarf_ceres', {
                ...getDefaultPlanetData(),
                id: 'conquest:dwarf_ceres',
                name: 'Ceres',
                flags: 0x0020,
                flags2: 0,
                canLand: false,
                inhabited: false,
                techLevel: 100,
                position: [0, 0],
            });
            gd.data.System.map.set('nova:130', {
                ...getDefaultSystemData(),
                id: 'nova:130',
                name: 'Sol',
                planets: ['nova:128', 'nova:160'],
            });
            gd.data.Ship.map.set('nova:128', {
                ...getDefaultShipData(),
                id: 'nova:128',
                name: 'Shuttle',
                cost: 10_000,
                fuelCapacity: 300,
                cargoCapacity: 20,
                techLevel: 1,
            });
            gd.data.Ship.map.set('nova:164', {
                ...getDefaultShipData(),
                id: 'nova:164',
                name: 'Polaris Raven',
                cost: 500_000,
                fuelCapacity: 500,
                cargoCapacity: 40,
                techLevel: 50,
            });
            return gd;
        };

        const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'novajs-sol-realm-pin-'));
        const filePath = path.join(tmpDir, 'players.json');
        const store = new PlayerStore(filePath);
        try {
            await store.ready;
            const gd = makeGameData();
            const ledger = new CombatLedger(store, gd);
            ledger.setArenaMatchController('conquest', new ConquestMatchController({ ruleset: 'conquest' }));
            ledger.setArenaMatchController('ffa_mega', new ConquestMatchController({ ruleset: 'ffa_mega' }));

            // --- Case 1: Legacy/default Story pilot with stored.gameMode === undefined ---
            const legacyInitial = createInitialPlayerState();
            legacyInitial.credits = 2_000_000;
            expect(legacyInitial.gameMode).toBeUndefined();
            await store.save('legacy-story', toPersistentPlayerState(legacyInitial));

            // Even if initialRealm='ffa_mega' is passed, existing stored pilot locks to 'story'!
            const legacyAuth = await ledger.get('legacy-story', 'ffa_mega');
            legacyAuth.system = 'nova:130';
            legacyAuth.position = undefined;
            expect(legacyAuth.state.gameMode).toBe('story');

            const forgedLegacyState = () => {
                const s = structuredClone(legacyAuth.state);
                s.gameMode = 'ffa_mega';
                s.combatResources = copyCombatResources(legacyAuth.balance);
                return s;
            };
            await expectAsync(ledger.transact('legacy-story', {
                action: 'open',
                planet: 'conquest:dwarf_ceres',
                revision: legacyAuth.balance.revision,
                state: forgedLegacyState(),
            })).toBeRejectedWithError(/Not at this spaceport/);
            expect(legacyAuth.state.gameMode).toBe('story');

            await ledger.transact('legacy-story', {
                action: 'open',
                planet: 'nova:160',
                revision: legacyAuth.balance.revision,
                state: forgedLegacyState(),
            });
            await expectAsync(ledger.transact('legacy-story', {
                action: 'ship',
                planet: 'nova:160',
                item: 'nova:164',
                revision: legacyAuth.balance.revision,
                state: forgedLegacyState(),
            })).toBeRejectedWithError(/Ship unavailable/);
            expect(legacyAuth.state.gameMode).toBe('story');

            // --- Case 2: Story & Team Conquest pilots forging gameMode='ffa_mega' through
            //     mergeCombatPlayerState + authority.capture + authority.project + PlayerStore.saveFlightState ---
            for (const realMode of ['story', 'conquest'] as const) {
                const token = `pinned-${realMode}`;
                const init = createInitialPlayerState();
                init.gameMode = realMode;
                init.credits = 2_000_000;
                await store.save(token, toPersistentPlayerState(init));

                const auth = await ledger.get(token);
                auth.system = 'nova:130';
                auth.position = undefined;
                expect(auth.state.gameMode).toBe(realMode);

                const localState = structuredClone(auth.state);
                localState.combatResources = copyCombatResources(auth.balance);
                const entity = new Entity(`ship-${realMode}`)
                    .addComponent(CombatAuthorityComponent, auth)
                    .addComponent(PlayerStateComponent, localState);

                const forgedRemote = structuredClone(localState);
                forgedRemote.gameMode = 'ffa_mega';

                const merged = mergeCombatPlayerState(localState, forgedRemote, {
                    source: `peer-${realMode}`,
                    peerIsAdmin: false,
                    localUuid: 'server',
                    localIsAdmin: true,
                    owner: `peer-${realMode}`,
                    localEntity: entity,
                });
                expect(merged.gameMode).toBe(realMode);
                expect(ledger.reconciliation.takePlayerStateEcho(`peer-${realMode}`)).toBeTrue();

                // Direct ECS mutation followed by capture + project must never poison authority or entity!
                entity.components.set(PlayerStateComponent, { ...merged, gameMode: 'ffa_mega' });
                auth.capture(entity);
                expect(auth.state.gameMode).toBe(realMode);
                auth.project(entity);
                expect(entity.components.get(PlayerStateComponent)?.gameMode).toBe(realMode);

                // Flight save with forged gameMode='ffa_mega' must remain pinned on disk!
                await store.saveFlightState(token, toPersistentPlayerState({
                    ...merged,
                    gameMode: 'ffa_mega',
                }));
                expect((await store.get(token))?.gameMode).toBe(realMode);

                // Subsequent transactions still enforce realMode
                await expectAsync(ledger.transact(token, {
                    action: 'open',
                    planet: 'conquest:dwarf_ceres',
                    revision: auth.balance.revision,
                    state: { ...merged, gameMode: 'ffa_mega', combatResources: copyCombatResources(auth.balance) },
                })).toBeRejectedWithError(/Not at this spaceport/);
                await ledger.transact(token, {
                    action: 'open',
                    planet: 'nova:160',
                    revision: auth.balance.revision,
                    state: { ...merged, gameMode: 'ffa_mega', combatResources: copyCombatResources(auth.balance) },
                });
                await expectAsync(ledger.transact(token, {
                    action: 'ship',
                    planet: 'nova:160',
                    item: 'nova:164',
                    revision: auth.balance.revision,
                    state: { ...merged, gameMode: 'ffa_mega', combatResources: copyCombatResources(auth.balance) },
                })).toBeRejectedWithError(/Ship unavailable/);
                expect(auth.state.gameMode).toBe(realMode);
            }

            // --- Case 3: Brand-new never-persisted pilot joining an ffa_mega room ---
            expect(await store.get('brand-new-mega')).toBeUndefined();
            const newMegaAuth = await ledger.get('brand-new-mega', 'ffa_mega');
            expect(newMegaAuth.state.gameMode).toBe('ffa_mega');
            expect((await store.get('brand-new-mega'))?.gameMode).toBe('ffa_mega');

            // Flush to disk and reload in a fresh PlayerStore + CombatLedger: must stay 'ffa_mega'!
            await store.flush();
            const reloadedStore = new PlayerStore(filePath);
            try {
                await reloadedStore.ready;
                expect((await reloadedStore.get('brand-new-mega'))?.gameMode).toBe('ffa_mega');
                expect((await reloadedStore.get('pinned-story'))?.gameMode).toBe('story');
                expect((await reloadedStore.get('pinned-conquest'))?.gameMode).toBe('conquest');

                const reloadedLedger = new CombatLedger(reloadedStore, gd);
                reloadedLedger.setArenaMatchController('ffa_mega', new ConquestMatchController({ ruleset: 'ffa_mega' }));
                const reloadedMegaAuth = await reloadedLedger.get('brand-new-mega');
                expect(reloadedMegaAuth.state.gameMode).toBe('ffa_mega');
                reloadedMegaAuth.system = 'nova:130';
                const ceresPos = MEGA_DWARF_ORBIT_POSITIONS['conquest:dwarf_ceres']!;
                reloadedMegaAuth.position = [ceresPos[0], ceresPos[1]];
                const openedCeres = await reloadedLedger.transact('brand-new-mega', {
                    action: 'open',
                    planet: 'conquest:dwarf_ceres',
                    revision: reloadedMegaAuth.balance.revision,
                    state: {
                        ...structuredClone(reloadedMegaAuth.state),
                        combatResources: copyCombatResources(reloadedMegaAuth.balance),
                    },
                });
                expect(openedCeres.landed).toBe('conquest:dwarf_ceres');
            } finally {
                await reloadedStore.flush();
            }
        } finally {
            await store.flush();
            await fs.rm(tmpDir, { recursive: true, force: true });
        }
    });

    it('ships all custom orbital hub SpriteSheet assets on disk and maps Pirate/Rebel fighter bays', async () => {
        const objectsRoot = path.resolve(process.cwd(), 'nova/objects');
        for (const hub of MEGA_HUB_SPECS) {
            if (!hub.customSpriteId) continue;
            const enc = encodeURIComponent(hub.customSpriteId);
            const sheetPath = path.join(objectsRoot, 'SpriteSheet', `${enc}.json`);
            const framesPath = path.join(objectsRoot, 'SpriteSheetFrames', `${enc}.json`);
            const imagePath = path.join(objectsRoot, 'SpriteSheetImage', `${enc}.png`);

            const sheet = JSON.parse(await fs.readFile(sheetPath, 'utf8'));
            const frames = JSON.parse(await fs.readFile(framesPath, 'utf8'));
            const pngStat = await fs.stat(imagePath);

            expect(sheet.id).toBe(hub.customSpriteId);
            expect(Array.isArray(sheet.hulls) && sheet.hulls.length > 0).toBeTrue();
            expect(frames.frames[`${hub.customSpriteId} 0.png`]).toBeDefined();
            expect(frames.meta.image).toBe(`../SpriteSheetImage/${enc}.png`);
            expect(pngStat.size).toBeGreaterThan(2_000);
        }

        expect(BAY_WEAPON_FIGHTER_OUTFIT['nova:169']).toBe('nova:219');
        expect(BAY_WEAPON_FIGHTER_OUTFIT['nova:176']).toBe('nova:285');
        expect(BAY_WEAPON_FIGHTER_OUTFIT['nova:192']).toBe('nova:299');
    });

    it('enforces Sol Free-Trade Charter EV Nova canon across hub descriptions, 2026 ED138 archival notes, and custom outfits', async () => {
        const earthSpec = getMegaHubSpec('nova:128')!;
        const marsSpec = getMegaHubSpec('nova:158')!;
        const europaSpec = getMegaHubSpec('nova:160')!;
        const titanSpec = getMegaHubSpec('conquest:moon_titan')!;

        expect(earthSpec.subtitle).toBe('FEDERATION CORE — KANE BAND & VELL-OS CONCLAVE');
        expect(earthSpec.landingDesc).toContain('Kane Band');
        expect(earthSpec.landingDesc).toContain('Sigma Shipyards');
        expect(earthSpec.landingDesc).toContain('Vell-os Conclave');
        expect(earthSpec.outfitNums.has(165)).toBeFalse();
        expect(earthSpec.outfitNums.has(166)).toBeFalse();
        expect(earthSpec.outfitNums.has(157)).toBeTrue();
        expect(earthSpec.outfitNums.has(159)).toBeTrue();

        expect(marsSpec.landingDesc).toContain('toxic algae');
        expect(marsSpec.landingDesc).toContain('Five Auroran Houses');
        expect(marsSpec.landingDesc).toContain('Matrix Steel');
        expect(marsSpec.outfitNums.has(165)).toBeTrue();
        expect(marsSpec.outfitNums.has(166)).toBeTrue();

        expect(europaSpec.landingDesc).toContain("Mu'hari");
        expect(europaSpec.landingDesc).toContain("Nil'kemorya");
        expect(europaSpec.landingDesc).toContain('Colonial Council');
        expect(europaSpec.landingDesc).toContain('Sol Wormhole');
        expect(europaSpec.landingDesc).toContain('+15%');
        expect(europaSpec.landingDesc).toContain('Titan');

        expect(titanSpec.landingDesc).toContain("Nil'kemorya");
        expect(titanSpec.landingDesc).toContain('Europa');

        for (const hub of MEGA_HUB_SPECS) {
            expect(hub.landingDesc).toBeDefined();
            const overridden = applyMegaHubPlanetOverrides({
                ...getDefaultPlanetData(),
                id: hub.planetId,
                name: hub.name,
                landingDesc: 'Stale retail text',
            });
            expect(overridden.landingDesc).toBe(hub.landingDesc!);
        }

        // 2026 ED138 archival 32nd-century phrasing
        expect(MEGA_DWARF_ASTRONOMY_NOTES['conquest:dwarf_2026_ed138'])
            .toBe('Outer Kuiper · ~46 AU · Archival 21st-century Rubin Observatory designation');
        const objectsRoot = path.resolve(process.cwd(), 'nova/objects');
        const ed138Json = JSON.parse(await fs.readFile(
            path.join(objectsRoot, 'Planet', 'conquest%3Adwarf_2026_ed138.json'),
            'utf8',
        )) as { landingDesc: string };
        expect(ed138Json.landingDesc).not.toContain('Newly discovered');
        expect(ed138Json.landingDesc).not.toContain('late 2026');
        expect(ed138Json.landingDesc.toLowerCase()).toContain('archival 21st-century');

        // Custom Arena outfits grounded in 32nd-century EV Nova engineering
        const readOutfitDesc = async (name: string) => {
            const parsed = JSON.parse(await fs.readFile(
                path.join(objectsRoot, 'Outfit', `conquest%3A${name}.json`),
                'utf8',
            )) as { desc: string };
            return parsed.desc;
        };
        const hullDesc = await readOutfitDesc('hull_nanites');
        expect(hullDesc.toLowerCase()).not.toContain('tritanium');
        expect(hullDesc.toLowerCase()).not.toContain('nanite');
        expect(hullDesc).toContain('Titanium-Matrix');

        const shieldDesc = await readOutfitDesc('shield_overcharger');
        expect(shieldDesc).not.toContain('Auroran');
        expect(shieldDesc).toContain('Sigma Shipyards');

        const thrusterDesc = await readOutfitDesc('hyperthrusters');
        expect(thrusterDesc).not.toContain('Sol-Aurora border');
        expect(thrusterDesc).toContain('Sol Charter');

        const tractorDesc = await readOutfitDesc('mining_tractor');
        expect(tractorDesc.toLowerCase()).not.toContain('mineral purity');
        expect(tractorDesc.toLowerCase()).toContain('laser-assay');
    });

    it('bundles valid 612x285 custom landing Pict and PictImage assets discoverable via FilesystemData', async () => {
        const objectsRoot = path.resolve(process.cwd(), 'nova/objects');
        const fsData = new FilesystemData(objectsRoot, { excludeIdPrefixes: ['debug:'] });
        const ids = await fsData.ids;
        const customLandingIds = MEGA_HUB_SPECS
            .map(h => h.customLandingPict)
            .filter((id): id is string => typeof id === 'string' && id.startsWith('conquest:'));
        expect(customLandingIds).toEqual([
            'conquest:land_earth',
            'conquest:land_mars',
            'conquest:land_europa',
            'conquest:land_ceres',
            'conquest:land_titan',
            'conquest:land_venus',
            'conquest:land_triton',
        ]);
        for (const id of customLandingIds) {
            expect(ids.Pict).withContext(`${id} in FilesystemData.ids.Pict`).toContain(id);
            expect(ids.PictImage).withContext(`${id} in FilesystemData.ids.PictImage`).toContain(id);

            const pictMeta = await fsData.data.Pict.get(id);
            expect(pictMeta.id).toBe(id);
            expect(pictMeta.prefix).toBe('conquest');

            const pngBytes = Buffer.from(await fsData.data.PictImage.get(id));
            // Valid PNG signature + IHDR dimensions matching EV Nova's 612x285 landscape slot
            expect(pngBytes.subarray(0, 8).toString('hex')).toBe('89504e470d0a1a0a');
            expect(pngBytes.readUInt32BE(16)).toBe(612);
            expect(pngBytes.readUInt32BE(20)).toBe(285);
        }
    });
});
