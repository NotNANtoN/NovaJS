import 'jasmine';
import { Position } from 'nova_ecs/datatypes/position';
import { makeAsteroid } from './asteroid_plugin';
import {
    classifyStellarRole,
    evaluateConquestLandingAutoSell,
    formatConquestAutoSellReceipt,
    isPlanetHarvestable,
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
    MEGA_COMET_MAX_SPEED,
    MEGA_COMET_MIN_SPEED,
    megaSystemCometSpawn,
} from './mega_system_layout';

describe('Sol Economy — Planet Roles, Live Supply & Demand & Comets', () => {
    it('classifies inhabited planets, trade stations, and uninhabited extraction sites cleanly', () => {
        expect(classifyStellarRole({ flags: 0x0001, inhabited: true, name: 'Earth' })).toBe('market_planet');
        expect(classifyStellarRole({ flags: 0x0011, inhabited: true, name: 'Titan Station' })).toBe('trade_station');
        expect(classifyStellarRole({ flags: 0x0021, inhabited: false, name: 'Europa' })).toBe('extraction_site');

        expect(isPlanetHarvestable({ flags: 0x0001, inhabited: true, name: 'Earth' })).toBeFalse();
        expect(isPlanetHarvestable({ flags: 0x0011, inhabited: true, name: 'Titan Station' })).toBeFalse();
        expect(isPlanetHarvestable({ flags: 0x0021, inhabited: false, name: 'Europa' })).toBeTrue();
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

    it('spawns fast-moving icy comets on grazing Sol chords with isComet flag enabled', () => {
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
    });
});
