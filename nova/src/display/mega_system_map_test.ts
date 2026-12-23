import 'jasmine';
import { getDefaultOutfitData } from 'novadatainterface/OutfitData';
import { getDefaultPlanetData } from 'novadatainterface/PlanetData';
import { getDefaultProjectileWeaponData } from 'novadatainterface/WeaponData';
import { Entity } from 'nova_ecs/entity';
import { World } from 'nova_ecs/world';
import { classifyUpgradeSubcategory, isPurchaseAvailable } from '../nova_plugin/availability_core';
import {
    CONQUEST_DEEP_SPACE_SCANNER_OUTFIT,
    isTargetWinnableForBot,
    MEGA_MAP_LOCAL_SENSOR_RANGE,
    resolveMegaMapSensorCapability,
} from '../nova_plugin/conquest_config';
import { EcsControlEvent } from '../nova_plugin/controls_plugin';
import { getPrimaryForwardWeapon } from '../nova_plugin/npc_fighter_ai';
import { PlayerShipSelector } from '../nova_plugin/player_ship_plugin';
import { createInitialPlayerState, PlayerStateComponent } from '../nova_plugin/player_state';
import { RealmModeResource } from '../nova_plugin/realm';
import {
    buildPlanetInspectorSummary,
    computeMegaMapLayout,
    filterMegaMapShipsBySensors,
    MegaSystemMap,
    MegaSystemMapControlSystem,
    MegaSystemMapResource,
} from './mega_system_map';
import { computeMapPlanetIconSize } from './status_bar';

describe('MegaSystemMap & Sensor Upgrade Progression', () => {
    it('grants local 1,800u sensors to entry hulls, full-system telemetry with Deep-Space Scanner or Tier 4+ hulls', () => {
        const shuttleBasic = resolveMegaMapSensorCapability('nova:128', new Map());
        expect(shuttleBasic.fullSystem).toBeFalse();
        expect(shuttleBasic.range).toBe(MEGA_MAP_LOCAL_SENSOR_RANGE);
        expect(shuttleBasic.source).toBe('local');

        const shuttleWithScanner = resolveMegaMapSensorCapability(
            'nova:128',
            new Map([[CONQUEST_DEEP_SPACE_SCANNER_OUTFIT, { count: 1 }]]),
        );
        expect(shuttleWithScanner.fullSystem).toBeTrue();
        expect(shuttleWithScanner.source).toBe('outfit');

        const destroyerBuiltIn = resolveMegaMapSensorCapability('nova:141', new Map());
        expect(destroyerBuiltIn.fullSystem).toBeTrue();
        expect(destroyerBuiltIn.source).toBe('hull');

        const vellosArrowBuiltIn = resolveMegaMapSensorCapability('nova:174', new Map());
        expect(vellosArrowBuiltIn.fullSystem).toBeTrue();
        expect(vellosArrowBuiltIn.source).toBe('hull');
    });

    it('filters distant contacts on local sensors and reveals all contacts with full-system telemetry', () => {
        const playerPos = { x: 1_500, y: 0 };
        const contacts = [
            { uuid: 'near-pilot', pos: { x: 2_300, y: 200 } },     // ~825u away
            { uuid: 'far-pilot', pos: { x: -2_200, y: 1_800 } },   // ~4,114u away
            { uuid: 'alien-guard', pos: { x: 5_200, y: 0 } },      // 3,700u away
        ];

        const localOnly = filterMegaMapShipsBySensors(
            playerPos,
            contacts,
            resolveMegaMapSensorCapability('nova:128', new Map()),
        );
        expect(localOnly.map(c => c.uuid)).toEqual(['near-pilot']);

        const fullScan = filterMegaMapShipsBySensors(
            playerPos,
            contacts,
            resolveMegaMapSensorCapability(
                'nova:128',
                new Map([[CONQUEST_DEEP_SPACE_SCANNER_OUTFIT, { count: 1 }]]),
            ),
        );
        expect(fullScan.map(c => c.uuid)).toEqual(['near-pilot', 'far-pilot', 'alien-guard']);
    });

    it('stocks Deep-Space Tactical Scanner under Upgrades -> Systems in ffa_mega only', () => {
        const scanner = {
            ...getDefaultOutfitData(),
            id: CONQUEST_DEEP_SPACE_SCANNER_OUTFIT,
            name: 'Deep-Space Tactical Scanner',
            techLevel: 1,
            price: 45_000,
        };
        expect(classifyUpgradeSubcategory(scanner)).toBe('systems');

        const earth = { ...getDefaultPlanetData(), id: 'nova:128', techLevel: 10 };
        const megaPlayer = createInitialPlayerState();
        megaPlayer.gameMode = 'ffa_mega';
        expect(isPurchaseAvailable(scanner, earth, megaPlayer)).toBeTrue();

        const storyPlayer = createInitialPlayerState();
        storyPlayer.gameMode = 'story';
        expect(isPurchaseAvailable(scanner, earth, storyPlayer)).toBeFalse();

        const ffaCorridorPlayer = createInitialPlayerState();
        ffaCorridorPlayer.gameMode = 'ffa';
        expect(isPurchaseAvailable(scanner, earth, ffaCorridorPlayer)).toBeFalse();
    });

    it('renders full Mega-System layout cleanly inside playable viewport and supports click-to-lock', () => {
        const layout = computeMegaMapLayout({ x: 1280, y: 800 }, 242);
        expect(layout.x).toBeGreaterThanOrEqual(8);
        expect(layout.x + layout.width).toBeLessThanOrEqual(1280 - 242);
        expect(layout.y + layout.height).toBeLessThanOrEqual(800);

        const megaMap = new MegaSystemMap();
        const selectedPlanets: string[] = [];
        const selectedShips: string[] = [];
        megaMap.onSelectPlanet = (uuid) => selectedPlanets.push(uuid);
        megaMap.onSelectShip = (uuid) => selectedShips.push(uuid);

        megaMap.show();
        megaMap.renderState({
            screenSize: { x: 1280, y: 800 },
            statusBarWidth: 242,
            playerPos: { x: 1_600, y: 0 },
            playerRotation: 0.4,
            sensor: { fullSystem: true, range: Infinity, source: 'outfit' },
            planets: [
                { uuid: 'earth', name: 'Earth', pos: { x: 1_800, y: 0 }, isStation: false, isInhabited: true },
                { uuid: 'station', name: 'Solar Relay', pos: { x: -1_800, y: 1_200 }, isStation: true, isInhabited: true },
                { uuid: 'europa', name: 'Europa', pos: { x: 0, y: -2_600 }, isStation: false, isInhabited: false },
            ],
            ships: [
                { uuid: 'rival-1', label: 'Ace Pilot', pos: { x: -2_000, y: -1_500 }, isPlayer: true, isAlienGuardian: false, isHostile: false, isEscort: false, tier: 4 },
                { uuid: 'alien-1', label: 'Void Wraith', pos: { x: 5_200, y: 0 }, isPlayer: false, isAlienGuardian: true, isHostile: true, isEscort: false, tier: 6 },
            ],
            now: 1_000,
        });

        // Click directly on Earth's projected position inside viewportContainer
        const mapW = layout.width - 12;
        const mapH = layout.height - 38 - 34 - 8;
        const cx = mapW * 0.5;
        const cy = mapH * 0.5;
        const scale = (Math.min(mapW, mapH) * 0.46) / 5_850;
        const earthHit = megaMap.handleMapClick(cx + 1_800 * scale, cy, 1_000);
        expect(earthHit?.uuid).toBe('earth');
        expect(selectedPlanets).toEqual(['earth']);

        const rivalHit = megaMap.handleMapClick(cx - 2_000 * scale, cy - 1_500 * scale, 1_050);
        expect(rivalHit?.uuid).toBe('rival-1');
        expect(selectedShips).toEqual(['rival-1']);

        megaMap.dispose();
    });

    it('toggles MegaSystemMap on M key in ffa_mega and stays hidden in story mode', () => {
        const world = new World('mega-map-toggle-test');
        const megaMap = new MegaSystemMap();
        world.resources.set(MegaSystemMapResource, megaMap);
        world.resources.set(RealmModeResource, 'ffa_mega');
        world.addSystem(MegaSystemMapControlSystem);

        const player = new Entity('player-ship');
        const state = createInitialPlayerState();
        state.gameMode = 'ffa_mega';
        player.components.set(PlayerShipSelector, undefined);
        player.components.set(PlayerStateComponent, state);
        world.entities.set('player-ship', player);

        world.emitNow(EcsControlEvent, [{ action: 'map', state: 'start' }]);
        expect(megaMap.visible).toBeTrue();

        world.emitNow(EcsControlEvent, [{ action: 'map', state: 'start' }]);
        expect(megaMap.visible).toBeFalse();

        // Story mode never opens MegaSystemMap
        world.resources.set(RealmModeResource, 'story');
        state.gameMode = 'story';
        world.emitNow(EcsControlEvent, [{ action: 'map', state: 'start' }]);
        expect(megaMap.visible).toBeFalse();
        megaMap.dispose();
    });
});

describe('Rule-based bot dogfighting improvements', () => {
    it('maintains duel commitment hysteresis for active targets without suiciding into much stronger foes', () => {
        // Equal-strength target (ratio 1.00) for a curious bot (minAdvantage 1.12):
        // Won't initiate cold, WILL stay committed mid-duel, still rejects 1.5x stronger foe.
        const coldCheck = isTargetWinnableForBot({
            selfTier: 3,
            myEffectiveRating: 100,
            targetTier: 3,
            targetRating: 100,
            targetHealthRatio: 0.9,
            distance: 450,
            personality: 'curious',
            isFfa: true,
            isCurrentTarget: false,
        });
        expect(coldCheck).toBeFalse();

        const activeDuelCheck = isTargetWinnableForBot({
            selfTier: 3,
            myEffectiveRating: 100,
            targetTier: 3,
            targetRating: 100,
            targetHealthRatio: 0.9,
            distance: 450,
            personality: 'curious',
            isFfa: true,
            isCurrentTarget: true,
        });
        expect(activeDuelCheck).toBeTrue();

        const muchStrongerCheck = isTargetWinnableForBot({
            selfTier: 3,
            myEffectiveRating: 100,
            targetTier: 5,
            targetRating: 160,
            targetHealthRatio: 0.95,
            distance: 450,
            personality: 'curious',
            isFfa: true,
            isCurrentTarget: true,
        });
        expect(muchStrongerCheck).toBeFalse();
    });

    it('selects the highest-DPS combat primary weapon for lead aiming instead of a mining laser', () => {
        const miningLaser = {
            ...getDefaultProjectileWeaponData(),
            id: 'nova:270',
            name: 'Asteroid Mining Laser',
            fireGroup: 'primary' as const,
            damage: { shield: 4, armor: 10 },
            reload: 400,
        };
        const heavyBlaster = {
            ...getDefaultProjectileWeaponData(),
            id: 'nova:130',
            name: 'Heavy Blaster',
            fireGroup: 'primary' as const,
            damage: { shield: 22, armor: 18 },
            reload: 250,
        };
        const weapons = new Map([
            ['nova:270', { count: 1, firing: false }],
            ['nova:130', { count: 2, firing: false }],
        ]);
        const mockGameData = {
            data: {
                Weapon: {
                    getCached: (id: string) => (id === 'nova:270' ? miningLaser : id === 'nova:130' ? heavyBlaster : undefined),
                },
            },
        };
        const picked = getPrimaryForwardWeapon(weapons as never, mockGameData as never);
        expect(picked?.id).toBe('nova:130');
    });

    it('scales map planet icons proportionally from stations/dwarfs/moons up to gas giants while staying within bounds', () => {
        const station = computeMapPlanetIconSize(70, 19, 7.5, 28, true);
        const smallMoon = computeMapPlanetIconSize(75, 19, 7.5, 28, false);
        const ceres = computeMapPlanetIconSize(104, 19, 7.5, 28, false, true);
        const haumea = computeMapPlanetIconSize(136, 19, 7.5, 28, false, true);
        const earth = computeMapPlanetIconSize(130, 19, 7.5, 28, false);
        const gasGiant = computeMapPlanetIconSize(220, 19, 7.5, 28, false);

        expect(station).toBeGreaterThanOrEqual(7.5);
        expect(ceres).toBeGreaterThanOrEqual(7.5);
        expect(ceres).toBeLessThan(earth * 0.6);
        expect(haumea).toBeLessThan(earth * 0.6);
        expect(station).toBeLessThan(smallMoon);
        expect(smallMoon).toBeLessThan(earth);
        expect(earth).toBeLessThan(gasGiant);
        expect(gasGiant).toBeLessThanOrEqual(28);

        // Radar minimap: dwarfs (100-136px sprites) stay noticeably smaller than Earth (11px)
        const radarPluto = computeMapPlanetIconSize(118, 11, 4.5, 15, false, true);
        const radarHaumea = computeMapPlanetIconSize(136, 11, 4.5, 15, false, true);
        const radarEarth = computeMapPlanetIconSize(130, 11, 4.5, 15, false, false);
        expect(radarPluto).toBeGreaterThanOrEqual(4.5);
        expect(radarPluto).toBeLessThan(6.5);
        expect(radarHaumea).toBeLessThan(6.5);
        expect(radarEarth).toBeCloseTo(11, 1);
    });

    it('builds role-specific Inspector Card summaries with live market demand and clears selection on empty click', () => {
        const stationSummary = buildPlanetInspectorSummary({
            planet: {
                uuid: 'station-uuid',
                planetId: 'nova:140',
                name: 'Solar Relay',
                pos: { x: 1_800, y: 0 },
                isStation: true,
                isInhabited: true,
            },
            playerPos: { x: 800, y: 0 },
            marketPorts: [
                {
                    planetId: 'nova:140',
                    multipliers: { Silicates: 1.24, 'Water Ice': 0.78 },
                },
            ],
        });
        expect(stationSummary.role).toBe('trade_station');
        expect(stationSummary.distanceText).toBe('1,000u away');
        expect(stationSummary.lines.some(l => l.text.includes('Silicates: +24% demand'))).toBeTrue();
        expect(stationSummary.lines.some(l => l.text.includes('Water Ice: -22% oversupply'))).toBeTrue();

        const moonSummary = buildPlanetInspectorSummary({
            planet: {
                uuid: 'europa-uuid',
                planetId: 'nova:141',
                name: 'Europa',
                pos: { x: 0, y: -2_000 },
                isStation: false,
                isInhabited: false,
            },
            playerPos: { x: 0, y: -1_000 },
        });
        expect(moonSummary.role).toBe('extraction_site');
        expect(moonSummary.lines.some(l => l.text.startsWith('Yield:'))).toBeTrue();
        expect(moonSummary.lines.some(l => l.text.includes('No market'))).toBeTrue();

        const megaMap = new MegaSystemMap();
        megaMap.show();
        megaMap.renderState({
            screenSize: { x: 1280, y: 800 },
            statusBarWidth: 242,
            playerPos: { x: 1_600, y: 0 },
            playerRotation: 0,
            sensor: { fullSystem: true, range: Infinity, source: 'outfit' },
            planets: [
                { uuid: 'earth', planetId: 'nova:128', name: 'Earth', pos: { x: 1_800, y: 0 }, isStation: false, isInhabited: true },
            ],
            ships: [],
            now: 1_000,
        });
        const layout = computeMegaMapLayout({ x: 1280, y: 800 }, 242);
        const mapW = layout.width - 12;
        const mapH = layout.height - 38 - 34 - 8;
        const scale = (Math.min(mapW, mapH) * 0.46) / 5_850;
        megaMap.handleMapClick(mapW * 0.5 + 1_800 * scale, mapH * 0.5, 1_000);
        expect(megaMap.getSelectedPlanetUuid()).toBe('earth');
        // Clicking empty space dismisses Inspector Card cleanly
        megaMap.handleMapClick(10, 10, 1_050);
        expect(megaMap.getSelectedPlanetUuid()).toBeUndefined();
        megaMap.dispose();
    });
});
