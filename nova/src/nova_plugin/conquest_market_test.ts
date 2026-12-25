import 'jasmine';
import * as path from 'path';
import { Position } from 'nova_ecs/datatypes/position';
import { AsteroidComponent, makeAsteroid } from './asteroid_plugin';
import {
    classifyStellarRole,
    evaluateConquestLandingAutoSell,
    formatConquestAutoSellReceipt,
    isPlanetHarvestable,
    isWormholeOrHypergateStellar,
    planetaryHarvestYieldForPlanet,
} from './conquest_cargo';
import {
    ConquestMarketLedger,
    getMarketPriceMultiplier,
    getTopMarketTrendsForPort,
    MARKET_HALF_LIFE_MS,
    MARKET_MAX_MULTIPLIER,
    MARKET_MIN_MULTIPLIER,
} from './conquest_market';
import {
    computeSolarGravityAccelForBody,
    computeSolarGravityAccelForShip,
    MEGA_COMET_MAX_SPEED,
    MEGA_COMET_MIN_SPEED,
    MEGA_DWARF_ORBIT_POSITIONS,
    MEGA_DWARF_PLANET_IDS,
    MEGA_SAFE_RADIUS,
    MEGA_SLINGSHOT_SWARM_ROCK_COUNT,
    MEGA_STAR_CORONA_RADIUS,
    MEGA_SUN_GRAVITY_SHIP_MAX_ACCEL,
    MEGA_SUN_GRAVITY_SHIP_RADIUS,
    megaSystemCometSpawn,
    megaSystemPlanetOrbitPositionForId,
    megaSystemSlingshotSwarmSpawn,
    resolveMegaSystemStellarRoles,
} from './mega_system_layout';
import { FilesystemData } from '../server/parsing/FilesystemData';

describe('Sol Economy — Planet Roles, Live Supply & Demand & Comets', () => {
    it('classifies inhabited planets, trade stations, uninhabited extraction sites, and wormholes cleanly', () => {
        expect(classifyStellarRole({ flags: 0x0001, inhabited: true, name: 'Earth' })).toBe('market_planet');
        expect(classifyStellarRole({ flags: 0x0011, inhabited: true, name: 'Titan Station' })).toBe('trade_station');
        expect(classifyStellarRole({ flags: 0x0021, inhabited: false, name: 'Europa' })).toBe('extraction_site');

        expect(isPlanetHarvestable({ flags: 0x0001, inhabited: true, name: 'Earth' })).toBeFalse();
        expect(isPlanetHarvestable({ flags: 0x0011, inhabited: true, name: 'Titan Station' })).toBeFalse();
        expect(isPlanetHarvestable({ flags: 0x0021, inhabited: false, name: 'Europa' })).toBeTrue();

        // Wormholes (flags2 0x2000) and Hypergates (flags2 0x1000) are detected and never harvestable,
        // whereas spöb.flags bit 0x0400 (Equipment: High Price, e.g. retail Europa 0x00022403) is NOT a hypergate!
        expect(isWormholeOrHypergateStellar({ flags2: 0x2200, name: 'Sol Wormhole' })).toBeTrue();
        expect(isWormholeOrHypergateStellar({ flags2: 0x1000, name: 'Hypergate' })).toBeTrue();
        expect(isWormholeOrHypergateStellar({ flags2: 0x2000, name: 'Spatial Rift' })).toBeTrue();
        expect(isWormholeOrHypergateStellar({ name: 'Wormhole Alpha' })).toBeTrue();
        expect(isWormholeOrHypergateStellar({ flags: 0x00022403, flags2: 0, name: 'Europa' })).toBeFalse();
        expect(isWormholeOrHypergateStellar({ flags: 0x0020, inhabited: false, name: 'Pluto' })).toBeFalse();
        expect(isPlanetHarvestable({ flags2: 0x2200, inhabited: false, name: 'Sol Wormhole' })).toBeFalse();
    });

    it('saturates local port demand, boosts competing ports, decays back toward 1.0, and omits neutral entries', () => {
        const ledger = new ConquestMarketLedger();
        ledger.registerPort('nova:earth');
        ledger.registerPort('nova:mars');

        expect(ledger.getMultiplier('nova:earth', 'Silicates', 0)).toBe(1);
        expect(ledger.toSnapshot()).toEqual([]);

        // Dump 20t of Silicates at Earth -> Earth oversupplied, Mars in high demand
        const changed = ledger.recordDelivery('nova:earth', 'Silicates', 20, 1_000, ['nova:mars']);
        expect(changed).toBeTrue();

        const earthMult = ledger.getMultiplier('nova:earth', 'Silicates', 1_000);
        const marsMult = ledger.getMultiplier('nova:mars', 'Silicates', 1_000);
        expect(earthMult).toBeLessThan(0.85);
        expect(earthMult).toBeGreaterThanOrEqual(MARKET_MIN_MULTIPLIER);
        expect(marsMult).toBeGreaterThan(1.08);
        expect(marsMult).toBeLessThanOrEqual(MARKET_MAX_MULTIPLIER);

        const snap = ledger.toSnapshot();
        expect(getMarketPriceMultiplier(snap, 'nova:earth', 'Silicates')).toBe(earthMult);
        expect(getMarketPriceMultiplier(snap, 'nova:mars', 'Silicates')).toBe(marsMult);
        expect(getMarketPriceMultiplier(snap, 'nova:earth', 'Water Ice')).toBe(1);

        const marsTrends = getTopMarketTrendsForPort(snap, 'nova:mars');
        expect(marsTrends.highDemand.some(t => t.commodity === 'Silicates')).toBeTrue();

        // After 1 half-life, pressure decays roughly halfway back toward 1.0
        ledger.decay(1_000 + MARKET_HALF_LIFE_MS);
        const earthLater = ledger.getMultiplier('nova:earth', 'Silicates');
        expect(earthLater).toBeGreaterThan(earthMult);
        expect(earthLater).toBeLessThan(1);

        // After a long quiet spell, neutral entries are omitted completely
        ledger.decay(1_000 + MARKET_HALF_LIFE_MS * 10);
        expect(ledger.toSnapshot()).toEqual([]);
    });

    it('applies live Supply & Demand multipliers inside evaluateConquestLandingAutoSell and formats receipt tags', () => {
        const holds = [{ commodity: 'Silicates', tons: 4, isMissionCargo: false }];
        const highDemandSale = evaluateConquestLandingAutoSell({
            holds,
            landedPlanetId: 'nova:mars',
            landedIsStation: true,
            landedInhabited: true,
            marketMultiplierForCommodity: () => 1.2,
        });
        // Base 900 * 4 = 3,600; * 1.25 (Station) = 4,500; * 1.20 (Demand) = 5,400
        expect(highDemandSale.report.totalCredits).toBe(5_400);
        const receipt = formatConquestAutoSellReceipt(highDemandSale.report, 'Mars Station');
        expect(receipt).toContain('Station +25%');
        expect(receipt).toContain('Demand +20%');

        const oversuppliedSale = evaluateConquestLandingAutoSell({
            holds,
            landedPlanetId: 'nova:earth',
            landedIsStation: false,
            landedInhabited: true,
            marketMultiplierForCommodity: () => 0.78,
        });
        expect(oversuppliedSale.report.totalCredits).toBe(Math.round(3_600 * 0.78));
        expect(formatConquestAutoSellReceipt(oversuppliedSale.report, 'Earth')).toContain('Oversupply -22%');
    });

    it('loads all 6 custom Sol dwarf planets from nova/objects with valid sprites, orbits, and extraction roles', async () => {
        const objectsRoot = path.resolve(process.cwd(), 'nova/objects');
        const fsData = new FilesystemData(objectsRoot);

        const basePlanets = ['nova:128', 'nova:129', 'nova:130'];
        const withDwarfs = [...basePlanets, ...MEGA_DWARF_PLANET_IDS];

        // Regular planet slots stay completely invariant when dwarf planets are present
        for (const pid of basePlanets) {
            expect(megaSystemPlanetOrbitPositionForId(withDwarfs, pid))
                .toEqual(megaSystemPlanetOrbitPositionForId(basePlanets, pid));
        }

        const roles = resolveMegaSystemStellarRoles([
            { id: 'nova:128', flags: 0x0001, canLand: true, inhabited: true, name: 'Earth' },
            { id: 'nova:129', flags: 0x0011, canLand: true, inhabited: true, name: 'Luna Station' },
            ...MEGA_DWARF_PLANET_IDS.map(id => ({ id, flags: 0x0020, canLand: false, inhabited: false })),
        ]);

        for (const dwarfId of MEGA_DWARF_PLANET_IDS) {
            const planet = await fsData.data.Planet.get(dwarfId);
            expect(planet.id).toBe(dwarfId);
            expect(planet.inhabited).toBeFalse();
            expect(planet.canLand).toBeFalse();

            const sheet = await fsData.data.SpriteSheet.get(dwarfId);
            expect(sheet.hulls.length).toBeGreaterThan(0);

            const frames = await fsData.data.SpriteSheetFrames.get(dwarfId);
            expect(Object.keys(frames.frames).length).toBe(1);

            const img = await fsData.data.SpriteSheetImage.get(dwarfId);
            expect(img.byteLength).toBeGreaterThan(1_000);

            const orbit = megaSystemPlanetOrbitPositionForId(withDwarfs, dwarfId)!;
            expect(orbit).toEqual([...MEGA_DWARF_ORBIT_POSITIONS[dwarfId]!]);
            const radius = Math.hypot(orbit[0], orbit[1]);
            expect(radius).toBeGreaterThan(2_000);
            expect(radius).toBeLessThan(MEGA_SAFE_RADIUS);

            const expectInhabitedHub = dwarfId === 'conquest:dwarf_ceres';
            expect(roles.get(dwarfId)?.inhabited).toBe(expectInhabitedHub);
            expect(roles.get(dwarfId)?.isStation).toBeFalse();
            expect(planetaryHarvestYieldForPlanet(dwarfId, 'nova:130', planet.name, false).basePrice)
                .toBeGreaterThan(1_500);
        }
    });

    it('loads all 7 missing Sol major planets (Mercury..Neptune) from nova/objects with valid sprites, orbits, and extraction roles', async () => {
        const objectsRoot = path.resolve(process.cwd(), 'nova/objects');
        const fsData = new FilesystemData(objectsRoot);
        const {
            MEGA_SOL_PLANET_IDS,
            MEGA_SOL_ORBIT_POSITIONS,
            megaCustomPlanetSubtitle,
        } = await import('./mega_system_layout');

        const basePlanets = ['nova:128', 'nova:129', 'nova:130'];
        const withSol = [...basePlanets, ...MEGA_SOL_PLANET_IDS];

        // Regular retail planet slots remain invariant when custom Sol worlds are injected
        for (const pid of basePlanets) {
            expect(megaSystemPlanetOrbitPositionForId(withSol, pid))
                .toEqual(megaSystemPlanetOrbitPositionForId(basePlanets, pid));
        }

        const roles = resolveMegaSystemStellarRoles([
            { id: 'nova:128', flags: 0x0001, canLand: true, inhabited: true, name: 'Earth' },
            { id: 'nova:129', flags: 0x0011, canLand: true, inhabited: true, name: 'Luna Station' },
            ...MEGA_SOL_PLANET_IDS.map(id => ({ id, flags: 0x0020, canLand: false, inhabited: false })),
        ]);

        for (const solId of MEGA_SOL_PLANET_IDS) {
            const planet = await fsData.data.Planet.get(solId);
            expect(planet.id).toBe(solId);
            expect(planet.inhabited).toBeFalse();
            expect(planet.canLand).toBeFalse();

            const sheet = await fsData.data.SpriteSheet.get(solId);
            expect(sheet.hulls.length).toBeGreaterThan(0);

            const frames = await fsData.data.SpriteSheetFrames.get(solId);
            expect(Object.keys(frames.frames).length).toBe(1);

            const img = await fsData.data.SpriteSheetImage.get(solId);
            expect(img.byteLength).toBeGreaterThan(1_000);

            const orbit = megaSystemPlanetOrbitPositionForId(withSol, solId)!;
            expect(orbit).toEqual([...MEGA_SOL_ORBIT_POSITIONS[solId]!]);
            const radius = Math.hypot(orbit[0], orbit[1]);
            expect(radius).toBeGreaterThan(600);
            expect(radius).toBeLessThan(MEGA_SAFE_RADIUS);

            const expectInhabitedHub = solId === 'conquest:sol_venus' || solId === 'conquest:sol_mars';
            expect(roles.get(solId)?.inhabited).toBe(expectInhabitedHub);
            expect(roles.get(solId)?.isStation).toBeFalse();
            expect(megaCustomPlanetSubtitle(solId)).toBeDefined();
            expect(planetaryHarvestYieldForPlanet(solId, 'nova:130', planet.name, false).basePrice)
                .toBeGreaterThan(0);
        }
        expect(megaCustomPlanetSubtitle('conquest:dwarf_ceres')).toBe('Dwarf Planet');
        expect(megaCustomPlanetSubtitle('conquest:sol_saturn')).toBe('Gas Giant');
    });

    it('loads all 13 custom Sol moon assets with valid hulls, parent-centered orbits, yields, and proportional Sol sizing', async () => {
        const objectsRoot = path.resolve(process.cwd(), 'nova/objects');
        const fsData = new FilesystemData(objectsRoot);
        const {
            MEGA_DWARF_PLANET_IDS,
            MEGA_SOL_MOON_IDS,
            MEGA_SOL_PLANET_IDS,
            megaCustomPlanetSubtitle,
            resolveMegaSystemOrbitPositions,
        } = await import('./mega_system_layout');

        const stellars: Array<{ id: string; name?: string; flags?: number; canLand?: boolean; inhabited?: boolean }> = [
            { id: 'nova:128', name: 'Earth', flags: 0x0001, canLand: true, inhabited: true },
            { id: 'nova:158', name: 'Mars', flags: 0x0001, canLand: true, inhabited: true },
            { id: 'nova:159', name: 'Jupiter', flags: 0x0001, canLand: true, inhabited: true },
            { id: 'nova:160', name: 'Europa', flags: 0x0001, canLand: true, inhabited: true },
        ];
        for (const id of [...MEGA_SOL_PLANET_IDS, ...MEGA_DWARF_PLANET_IDS, ...MEGA_SOL_MOON_IDS]) {
            if (id === 'conquest:sol_mars' || id === 'conquest:sol_jupiter') continue;
            const planet = await fsData.data.Planet.get(id);
            stellars.push({
                id: planet.id,
                name: planet.name,
                flags: planet.flags,
                canLand: planet.canLand,
                inhabited: planet.inhabited,
            });
        }

        const orbits = resolveMegaSystemOrbitPositions(stellars);
        const roles = resolveMegaSystemStellarRoles(stellars);

        for (const moonId of MEGA_SOL_MOON_IDS) {
            const planet = await fsData.data.Planet.get(moonId);
            expect(planet.id).toBe(moonId);
            expect(planet.inhabited).toBeFalse();
            expect(planet.canLand).toBeFalse();

            const sheet = await fsData.data.SpriteSheet.get(moonId);
            expect(sheet.hulls.length).toBeGreaterThan(0);

            const frames = await fsData.data.SpriteSheetFrames.get(moonId);
            const size = frames.meta.size.w;
            expect(size).toBeGreaterThanOrEqual(26);
            expect(size).toBeLessThanOrEqual(64);

            const img = await fsData.data.SpriteSheetImage.get(moonId);
            expect(img.byteLength).toBeGreaterThan(500);

            const orbit = orbits.get(moonId);
            expect(orbit).toBeDefined();
            const r = Math.hypot(orbit![0], orbit![1]);
            expect(r).toBeGreaterThan(400);
            expect(r).toBeLessThan(MEGA_SAFE_RADIUS);

            const expectInhabitedHub = moonId === 'conquest:moon_titan' || moonId === 'conquest:moon_triton';
            expect(roles.get(moonId)?.inhabited).toBe(expectInhabitedHub);
            expect(roles.get(moonId)?.isStation).toBeFalse();
            expect(megaCustomPlanetSubtitle(moonId)).toContain('Moon of ');
            expect(planetaryHarvestYieldForPlanet(moonId, 'nova:130', planet.name, false).basePrice)
                .toBeGreaterThan(0);
        }

        // Verify Luna orbits retail Earth, Phobos orbits retail Mars, Io orbits retail Jupiter, Charon orbits Pluto
        // and all extraction moons around inhabited ports sit strictly outside safe-orbit defense (220u) & center harvest overlap (260u)
        const { ARENA_PORT_DEFENSE_ORBIT_RADIUS } = await import('./arena_protection_component');
        const { findHarvestablePlanet } = await import('./planetary_harvest_plugin');
        const { canonicalMegaStellarKey } = await import('./mega_system_layout');

        const earthPos = orbits.get('nova:128')!;
        const lunaPos = orbits.get('conquest:moon_luna')!;
        const earthLunaDist = Math.hypot(lunaPos[0] - earthPos[0], lunaPos[1] - earthPos[1]);
        expect(earthLunaDist).toBeCloseTo(Math.hypot(440, -250), 1);
        expect(earthLunaDist).toBeGreaterThan(450);

        const marsPos = orbits.get('nova:158')!;
        const phobosPos = orbits.get('conquest:moon_phobos')!;
        const deimosPos = orbits.get('conquest:moon_deimos')!;
        expect(Math.hypot(phobosPos[0] - marsPos[0], phobosPos[1] - marsPos[1])).toBeCloseTo(Math.hypot(400, -240), 1);
        expect(Math.hypot(phobosPos[0] - marsPos[0], phobosPos[1] - marsPos[1])).toBeGreaterThan(450);
        expect(Math.hypot(deimosPos[0] - marsPos[0], deimosPos[1] - marsPos[1])).toBeCloseTo(Math.hypot(-440, 260), 1);
        expect(Math.hypot(deimosPos[0] - marsPos[0], deimosPos[1] - marsPos[1])).toBeGreaterThan(450);

        const jupiterPos = orbits.get('nova:159')!;
        const ioPos = orbits.get('conquest:moon_io')!;
        expect(Math.hypot(ioPos[0] - jupiterPos[0], ioPos[1] - jupiterPos[1])).toBeCloseTo(Math.hypot(420, -220), 1);
        expect(Math.hypot(ioPos[0] - jupiterPos[0], ioPos[1] - jupiterPos[1])).toBeGreaterThan(450);

        // Safe-orbit anti-exploit: findHarvestablePlanet rejects harvesting at Earth/Mars centers AND anywhere inside 220u port defense
        const harvestRows = [
            ['earth', { id: 'nova:128', name: 'Earth', canLand: true, inhabited: true, flags: 0x0001 }, { position: { x: earthPos[0], y: earthPos[1] } }, undefined, undefined],
            ['luna', { id: 'conquest:moon_luna', name: 'Luna', canLand: false, inhabited: false, flags: 0x0020 }, { position: { x: lunaPos[0], y: lunaPos[1] } }, undefined, undefined],
            ['mars', { id: 'nova:158', name: 'Mars', canLand: true, inhabited: true, flags: 0x0001 }, { position: { x: marsPos[0], y: marsPos[1] } }, undefined, undefined],
            ['phobos', { id: 'conquest:moon_phobos', name: 'Phobos', canLand: false, inhabited: false, flags: 0x0020 }, { position: { x: phobosPos[0], y: phobosPos[1] } }, undefined, undefined],
        ] as const;
        expect(findHarvestablePlanet({ x: earthPos[0], y: earthPos[1] }, harvestRows, undefined, 'nova:130')).toBeUndefined();
        expect(findHarvestablePlanet({ x: marsPos[0], y: marsPos[1] }, harvestRows, undefined, 'nova:130')).toBeUndefined();
        // Inside Earth's 220u safe orbit toward Luna (within Luna's 260u harvest ring!) must STILL be blocked!
        const towardLunaUnitX = (lunaPos[0] - earthPos[0]) / earthLunaDist;
        const towardLunaUnitY = (lunaPos[1] - earthPos[1]) / earthLunaDist;
        expect(findHarvestablePlanet(
            {
                x: earthPos[0] + towardLunaUnitX * (ARENA_PORT_DEFENSE_ORBIT_RADIUS - 10),
                y: earthPos[1] + towardLunaUnitY * (ARENA_PORT_DEFENSE_ORBIT_RADIUS - 10),
            },
            harvestRows,
            undefined,
            'nova:130',
        )).toBeUndefined();
        // Outside Earth's 220u safe orbit at Luna itself: harvesting succeeds cleanly!
        expect(findHarvestablePlanet({ x: lunaPos[0], y: lunaPos[1] }, harvestRows, undefined, 'nova:130')?.planet.id)
            .toBe('conquest:moon_luna');

        // Canonical deduplication collides "Moon" <-> "Luna", "Europa", "Mars", "Jupiter"
        expect(canonicalMegaStellarKey('nova:999', 'Moon')).toBe(canonicalMegaStellarKey('conquest:moon_luna', 'Luna'));
        expect(canonicalMegaStellarKey('nova:160', 'Europa')).toBe(canonicalMegaStellarKey(undefined, 'europa'));
        expect(canonicalMegaStellarKey('nova:158', 'Mars')).toBe(canonicalMegaStellarKey('conquest:sol_mars', 'Mars'));
        expect(canonicalMegaStellarKey('nova:159', 'Jupiter')).toBe(canonicalMegaStellarKey('conquest:sol_jupiter', 'Jupiter'));

        // megaSystemPlanetOrbitPositionForId resolves every present moon ID and returns undefined when absent
        const idList = ['nova:128', ...MEGA_SOL_PLANET_IDS, ...MEGA_DWARF_PLANET_IDS, ...MEGA_SOL_MOON_IDS];
        for (const moonId of MEGA_SOL_MOON_IDS) {
            expect(megaSystemPlanetOrbitPositionForId(idList, moonId)).toBeDefined();
            expect(megaSystemPlanetOrbitPositionForId(['nova:128'], moonId)).toBeUndefined();
        }

        // Verify compressed Sol visual size hierarchy: Saturn > Venus > Mercury > Pluto > Ceres >= Phobos >= Deimos
        const sizeOf = async (id: string) => (await fsData.data.SpriteSheetFrames.get(id)).meta.size.w;
        expect(await sizeOf('conquest:sol_saturn')).toBeGreaterThan(await sizeOf('conquest:sol_venus'));
        expect(await sizeOf('conquest:sol_venus')).toBeGreaterThan(await sizeOf('conquest:sol_mercury'));
        expect(await sizeOf('conquest:sol_mercury')).toBeGreaterThan(await sizeOf('conquest:dwarf_pluto'));
        expect(await sizeOf('conquest:dwarf_pluto')).toBeGreaterThan(await sizeOf('conquest:dwarf_ceres'));
        expect(await sizeOf('conquest:dwarf_ceres')).toBeGreaterThan(await sizeOf('conquest:moon_phobos'));
        expect(await sizeOf('conquest:moon_phobos')).toBeGreaterThan(await sizeOf('conquest:moon_deimos'));
    });

    it('applies subtle near-Sun gravity ONLY inside 850u for ships and inverse-square pull for comets/swarms', () => {
        // Strictly zero gravity at or outside 850u (RL bots, planets, normal dogfights unaffected)
        expect(computeSolarGravityAccelForShip(MEGA_SUN_GRAVITY_SHIP_RADIUS, 0)).toEqual([0, 0]);
        expect(computeSolarGravityAccelForShip(1_450, 0)).toEqual([0, 0]);
        expect(computeSolarGravityAccelForShip(0, -2_000)).toEqual([0, 0]);

        // Inside 850u: gentle inward acceleration pointing toward (0, 0)
        const [axMid, ayMid] = computeSolarGravityAccelForShip(600, 0);
        expect(axMid).toBeLessThan(0);
        expect(ayMid).toBeCloseTo(0, 6);
        expect(Math.abs(axMid)).toBeLessThan(MEGA_SUN_GRAVITY_SHIP_MAX_ACCEL);

        const [axEdge, ayEdge] = computeSolarGravityAccelForShip(MEGA_STAR_CORONA_RADIUS, 0);
        expect(axEdge).toBeCloseTo(-MEGA_SUN_GRAVITY_SHIP_MAX_ACCEL, 4);
        expect(ayEdge).toBeCloseTo(0, 6);

        // Comets & slingshot cluster rocks experience smooth inverse-square pull at orbital range
        const [bxFar, byFar] = computeSolarGravityAccelForBody(2_400, 0);
        const [bxNear, byNear] = computeSolarGravityAccelForBody(1_200, 0);
        expect(bxFar).toBeLessThan(0);
        expect(byFar).toBeCloseTo(0, 6);
        expect(Math.abs(bxNear)).toBeGreaterThan(Math.abs(bxFar) * 3.5);
        expect(byNear).toBeCloseTo(0, 6);
    });

    it('spawns fast-moving icy comets and periodic slingshot asteroid clusters cleanly', () => {
        let seed = 42;
        const rng = () => {
            seed = (seed * 1664525 + 1013904223) >>> 0;
            return seed / 4294967296;
        };
        const spawn = megaSystemCometSpawn(
            [[{ position: new Position(1_450, 0) }, undefined]],
            rng,
        );
        const speed = Math.hypot(spawn.velocity.x, spawn.velocity.y);
        expect(speed).toBeGreaterThanOrEqual(MEGA_COMET_MIN_SPEED - 1e-6);
        expect(speed).toBeLessThanOrEqual(MEGA_COMET_MAX_SPEED + 1e-6);
        expect(Math.hypot(spawn.position.x, spawn.position.y)).toBeGreaterThan(3_000);

        const cometEntity = makeAsteroid('nova:140', spawn.position, spawn.velocity, true);
        expect(cometEntity.name).toContain('comet');
        expect(cometEntity.components.get(AsteroidComponent)?.isComet).toBeTrue();

        const swarm = megaSystemSlingshotSwarmSpawn(
            [[{ position: new Position(1_450, 0) }, undefined]],
            MEGA_SLINGSHOT_SWARM_ROCK_COUNT,
            rng,
        );
        expect(swarm.length).toBe(MEGA_SLINGSHOT_SWARM_ROCK_COUNT + 1);
        expect(swarm.filter(m => m.isComet).length).toBe(1);
        const swarmRock = makeAsteroid('nova:140', swarm[1]!.position, swarm[1]!.velocity, false, true);
        expect(swarmRock.components.get(AsteroidComponent)?.isSwarm).toBeTrue();
    });
});
