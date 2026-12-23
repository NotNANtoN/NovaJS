import * as t from 'io-ts';
import { fnv1a32 } from '../common/hash';
import { sameResourceId } from '../common/resource_id';
import {
    CONQUEST_AURORA_PLANET,
    CONQUEST_AURORA_SYSTEM,
    CONQUEST_FRONTIER_SYSTEM,
    CONQUEST_SOL_PLANET,
    CONQUEST_SOL_SYSTEM,
    ConquestFaction,
    conquestHomePlanetForFaction,
} from './conquest_config';
import type { CargoHold } from './player_state';

export const ConquestCargoRarityCodec = t.union([
    t.literal('common'),
    t.literal('industrial'),
    t.literal('rare'),
    t.literal('jackpot'),
]);
export type ConquestCargoRarity = t.TypeOf<typeof ConquestCargoRarityCodec>;

export interface ConquestCommoditySpec {
    readonly name: string;
    readonly rarity: ConquestCargoRarity;
    readonly basePrice: number;
}

export const CONQUEST_COMMODITY_CATALOG: readonly ConquestCommoditySpec[] = [
    // Common
    { name: 'Water Ice', rarity: 'common', basePrice: 700 },
    { name: 'Silicates', rarity: 'common', basePrice: 900 },
    // Industrial
    { name: 'Refined Metal', rarity: 'industrial', basePrice: 1_900 },
    { name: 'Fuel Isotopes', rarity: 'industrial', basePrice: 2_200 },
    { name: 'Industrial Alloys', rarity: 'industrial', basePrice: 2_400 },
    // Rare
    { name: 'Rare Crystals', rarity: 'rare', basePrice: 4_600 },
    { name: 'Exotic Minerals', rarity: 'rare', basePrice: 5_500 },
    { name: 'Quantum Dust', rarity: 'rare', basePrice: 6_200 },
    // Jackpot
    { name: 'Salvage Core', rarity: 'jackpot', basePrice: 8_500 },
    { name: 'Relic Alloys', rarity: 'jackpot', basePrice: 11_000 },
] as const;

const CATALOG_BY_LOWER = new Map<string, ConquestCommoditySpec>(
    CONQUEST_COMMODITY_CATALOG.map(spec => [spec.name.toLowerCase(), spec]),
);

const DEFAULT_FALLBACK_COMMODITY: ConquestCommoditySpec =
    CATALOG_BY_LOWER.get('refined metal')!;

/**
 * Resolves any Conquest or retail EV Nova asteroid/cargo commodity name into
 * the canonical Conquest rarity & pricing tier.
 */
export function conquestCommodityInfo(commodity: string): ConquestCommoditySpec {
    const trimmed = commodity.trim();
    const exact = CATALOG_BY_LOWER.get(trimmed.toLowerCase());
    if (exact) {
        return exact;
    }
    const lower = trimmed.toLowerCase();
    if (lower.includes('relic') || lower.includes('artifact') || lower.includes('ancient')) {
        return CATALOG_BY_LOWER.get('relic alloys')!;
    }
    if (lower.includes('salvage') || lower.includes('core')) {
        return CATALOG_BY_LOWER.get('salvage core')!;
    }
    if (lower.includes('quantum') || lower.includes('dust') || lower.includes('dark')) {
        return CATALOG_BY_LOWER.get('quantum dust')!;
    }
    if (lower.includes('exotic') || lower.includes('mineral') || lower.includes('platinum')) {
        return CATALOG_BY_LOWER.get('exotic minerals')!;
    }
    if (
        lower.includes('crystal')
        || lower.includes('opal')
        || lower.includes('gold')
        || lower.includes('gem')
        || lower.includes('luxury')
        || lower.includes('medical')
    ) {
        return CATALOG_BY_LOWER.get('rare crystals')!;
    }
    if (lower.includes('alloy') || lower.includes('machinery') || lower.includes('equipment')) {
        return CATALOG_BY_LOWER.get('industrial alloys')!;
    }
    if (lower.includes('fuel') || lower.includes('isotope') || lower.includes('gas') || lower.includes('plasma')) {
        return CATALOG_BY_LOWER.get('fuel isotopes')!;
    }
    if (lower.includes('metal') || lower.includes('iron') || lower.includes('steel') || lower.includes('industrial')) {
        return CATALOG_BY_LOWER.get('refined metal')!;
    }
    if (lower.includes('silicate') || lower.includes('rock') || lower.includes('stone') || lower.includes('ore')) {
        return CATALOG_BY_LOWER.get('silicates')!;
    }
    if (lower.includes('water') || lower.includes('ice') || lower.includes('food')) {
        return CATALOG_BY_LOWER.get('water ice')!;
    }
    return DEFAULT_FALLBACK_COMMODITY;
}

export function conquestCargoRarity(commodity: string): ConquestCargoRarity {
    return conquestCommodityInfo(commodity).rarity;
}

export function conquestCargoUnitPrice(commodity: string): number {
    return conquestCommodityInfo(commodity).basePrice;
}

interface WeightedCommodityPoolEntry {
    readonly spec: ConquestCommoditySpec;
    readonly weight: number;
}

const HOME_SYSTEM_ORE_POOL: readonly WeightedCommodityPoolEntry[] = [
    { spec: CATALOG_BY_LOWER.get('water ice')!, weight: 22 },
    { spec: CATALOG_BY_LOWER.get('silicates')!, weight: 20 },
    { spec: CATALOG_BY_LOWER.get('refined metal')!, weight: 20 },
    { spec: CATALOG_BY_LOWER.get('fuel isotopes')!, weight: 12 },
    { spec: CATALOG_BY_LOWER.get('industrial alloys')!, weight: 12 },
    { spec: CATALOG_BY_LOWER.get('rare crystals')!, weight: 7 },
    { spec: CATALOG_BY_LOWER.get('exotic minerals')!, weight: 4 },
    { spec: CATALOG_BY_LOWER.get('quantum dust')!, weight: 1.5 },
    { spec: CATALOG_BY_LOWER.get('relic alloys')!, weight: 1.5 },
];

const FRONTIER_SYSTEM_ORE_POOL: readonly WeightedCommodityPoolEntry[] = [
    { spec: CATALOG_BY_LOWER.get('water ice')!, weight: 6 },
    { spec: CATALOG_BY_LOWER.get('silicates')!, weight: 8 },
    { spec: CATALOG_BY_LOWER.get('refined metal')!, weight: 14 },
    { spec: CATALOG_BY_LOWER.get('fuel isotopes')!, weight: 12 },
    { spec: CATALOG_BY_LOWER.get('industrial alloys')!, weight: 12 },
    { spec: CATALOG_BY_LOWER.get('rare crystals')!, weight: 18 },
    { spec: CATALOG_BY_LOWER.get('exotic minerals')!, weight: 14 },
    { spec: CATALOG_BY_LOWER.get('quantum dust')!, weight: 10 },
    { spec: CATALOG_BY_LOWER.get('relic alloys')!, weight: 6 },
];

function pickWeightedCommodity(
    pool: readonly WeightedCommodityPoolEntry[],
    rng: () => number,
): ConquestCommoditySpec {
    let total = 0;
    for (const entry of pool) {
        total += entry.weight;
    }
    let roll = Math.max(0, Math.min(0.999999, rng())) * total;
    for (const entry of pool) {
        roll -= entry.weight;
        if (roll <= 0) {
            return entry.spec;
        }
    }
    return pool[pool.length - 1]!.spec;
}

/**
 * Maps a shattered asteroid's retail yield into a Conquest commodity and rarity
 * tier. Frontier Sector (`CONQUEST_FRONTIER_SYSTEM`) has strongly elevated odds
 * for `rare` and `jackpot` drops, while home systems favor `common`/`industrial`.
 */
export function rollConquestAsteroidCommodity(
    rawYieldCommodity: string | undefined,
    systemId: string | undefined,
    rng: () => number = Math.random,
): { commodity: string; rarity: ConquestCargoRarity } {
    const inFrontier = systemId === CONQUEST_FRONTIER_SYSTEM;
    const mapped = rawYieldCommodity && rawYieldCommodity.trim().length > 0
        ? conquestCommodityInfo(rawYieldCommodity)
        : undefined;

    // If the retail asteroid already yields a rare/jackpot resource (e.g. Gold,
    // Opals, Crystals), honor its high tier and occasionally upgrade in Frontier.
    if (mapped && (mapped.rarity === 'rare' || mapped.rarity === 'jackpot')) {
        if (inFrontier && mapped.rarity === 'rare' && rng() < 0.18) {
            const upgraded = rng() < 0.35
                ? CATALOG_BY_LOWER.get('relic alloys')!
                : CATALOG_BY_LOWER.get('quantum dust')!;
            return { commodity: upgraded.name, rarity: upgraded.rarity };
        }
        return { commodity: mapped.name, rarity: mapped.rarity };
    }

    const pool = inFrontier ? FRONTIER_SYSTEM_ORE_POOL : HOME_SYSTEM_ORE_POOL;
    const rolled = pickWeightedCommodity(pool, rng);
    return { commodity: rolled.name, rarity: rolled.rarity };
}

/**
 * Compute the estimated credit value of floating asteroid/salvage ore
 * in Galactic Conquest mode (used for bot credit gathering and value previews).
 * Frontier Sector yields a +25% hazard bonus.
 */
export function conquestOreCreditValue(
    commodity: string,
    tons: number,
    hasUpgradedScoop = false,
    isFrontier = false,
): number {
    const cleanTons = Number.isFinite(tons) ? Math.max(1, Math.floor(tons)) : 1;
    const perTon = conquestCargoUnitPrice(commodity);
    const scoopMultiplier = hasUpgradedScoop ? 1.5 : 1;
    const frontierMultiplier = isFrontier ? 1.25 : 1;
    return Math.round(cleanTons * perTon * scoopMultiplier * frontierMultiplier);
}

/**
 * Best-effort lookup of which Conquest corridor system owns a planet ID.
 */
export function conquestSystemForPlanet(planetId: string | undefined): string | undefined {
    if (!planetId) {
        return undefined;
    }
    if (sameResourceId(planetId, CONQUEST_SOL_PLANET)) {
        return CONQUEST_SOL_SYSTEM;
    }
    if (sameResourceId(planetId, CONQUEST_AURORA_PLANET)) {
        return CONQUEST_AURORA_SYSTEM;
    }
    return undefined;
}

const SOL_HARVEST_SPECIALTIES = ['Water Ice', 'Silicates', 'Refined Metal'] as const;
const FRONTIER_HARVEST_SPECIALTIES = ['Rare Crystals', 'Exotic Minerals', 'Quantum Dust'] as const;
const AURORA_HARVEST_SPECIALTIES = ['Industrial Alloys', 'Fuel Isotopes'] as const;
const UNINHABITED_HARVEST_SPECIALTIES = [
    'Rare Crystals',
    'Exotic Minerals',
    'Fuel Isotopes',
    'Industrial Alloys',
] as const;
const FALLBACK_HARVEST_SPECIALTIES = [
    'Water Ice',
    'Silicates',
    'Refined Metal',
    'Industrial Alloys',
    'Fuel Isotopes',
] as const;

export interface StellarClassificationInput {
    readonly flags?: number;
    readonly inhabited?: boolean;
    readonly name?: string;
}

/**
 * Returns true when a stellar body is a Wormhole (`0x0800`) or Hypergate
 * (`0x0400`), or carries an explicit wormhole/hypergate name.
 */
export function isWormholeOrHypergateStellar(
    stellar: StellarClassificationInput | undefined,
): boolean {
    if (!stellar) {
        return false;
    }
    if (typeof stellar.flags === 'number' && Number.isFinite(stellar.flags)) {
        if ((stellar.flags & 0x0c00) !== 0) {
            return true;
        }
    }
    const name = stellar.name?.trim();
    if (!name) {
        return false;
    }
    return /\b(wormhole|hypergate)\b/i.test(name);
}

/**
 * Returns true when a stellar body is a Space Station (`spöb` flag `0x0010`).
 * Falls back to a conservative name check only when `flags` is absent.
 */
export function isSpaceStationStellar(
    stellar: StellarClassificationInput | undefined,
): boolean {
    if (!stellar || isWormholeOrHypergateStellar(stellar)) {
        return false;
    }
    if (typeof stellar.flags === 'number' && Number.isFinite(stellar.flags)) {
        return (stellar.flags & 0x0010) !== 0;
    }
    const name = stellar.name?.trim();
    if (!name) {
        return false;
    }
    return /\b(station|depot|orbital|starport)\b/i.test(name);
}

/**
 * Returns true when a stellar body is inhabited (`inhabited !== false` and
 * `spöb` uninhabited bit `0x0020` not set).
 */
export function isStellarInhabited(
    stellar: StellarClassificationInput | undefined,
): boolean {
    if (!stellar || isWormholeOrHypergateStellar(stellar)) {
        return false;
    }
    if (stellar.inhabited === false) {
        return false;
    }
    if (typeof stellar.flags === 'number' && Number.isFinite(stellar.flags)) {
        return (stellar.flags & 0x0020) === 0;
    }
    return true;
}

export type StellarRole = 'market_planet' | 'trade_station' | 'extraction_site';

/**
 * Classifies a stellar body into its crisp physical economic role:
 * - `'trade_station'`: Space Station (Market/Port, +25% trade bonus, not harvestable)
 * - `'market_planet'`: Inhabited planet (Market/Port, not harvestable)
 * - `'extraction_site'`: Uninhabited moon/world (Orbital harvesting site, no market)
 */
export function classifyStellarRole(
    stellar: StellarClassificationInput | undefined,
): StellarRole {
    if (isSpaceStationStellar(stellar)) {
        return 'trade_station';
    }
    if (isStellarInhabited(stellar)) {
        return 'market_planet';
    }
    return 'extraction_site';
}

/**
 * Only uninhabited non-station worlds (`extraction_site`) can be orbit-harvested;
 * inhabited planets, Space Stations, and wormholes/hypergates cannot be harvested.
 */
export function isPlanetHarvestable(
    stellar: StellarClassificationInput | undefined,
): boolean {
    return Boolean(stellar)
        && !isWormholeOrHypergateStellar(stellar)
        && classifyStellarRole(stellar) === 'extraction_site';
}

const DWARF_PLANET_SPECIALTY_BY_ID: Readonly<Record<string, string>> = {
    'conquest:dwarf_ceres': 'exotic minerals',
    'conquest:dwarf_pluto': 'fuel isotopes',
    'conquest:dwarf_haumea': 'rare crystals',
    'conquest:dwarf_makemake': 'fuel isotopes',
    'conquest:dwarf_eris': 'rare crystals',
    'conquest:dwarf_2026_ed138': 'quantum dust',
};

/**
 * Deterministic specialty commodity harvested in orbit around a Conquest planet.
 * Uninhabited planets and Sol dwarf planets yield richer raw minerals & isotopes
 * to reward hauling them back to inhabited ports or space stations.
 */
export function planetaryHarvestYieldForPlanet(
    planetId: string,
    systemId?: string,
    planetName?: string,
    inhabited?: boolean,
): ConquestCommoditySpec {
    const dwarfYieldKey = DWARF_PLANET_SPECIALTY_BY_ID[planetId.toLowerCase()];
    if (dwarfYieldKey) {
        const dwarfSpec = CATALOG_BY_LOWER.get(dwarfYieldKey);
        if (dwarfSpec) {
            return dwarfSpec;
        }
    }
    if (sameResourceId(planetId, CONQUEST_SOL_PLANET) || planetName?.toLowerCase() === 'earth') {
        return CATALOG_BY_LOWER.get('water ice')!;
    }
    if (sameResourceId(planetId, CONQUEST_AURORA_PLANET) || planetName?.toLowerCase() === 'aurora') {
        return CATALOG_BY_LOWER.get('industrial alloys')!;
    }
    const hash = fnv1a32(planetId);
    if (inhabited === false) {
        const name = UNINHABITED_HARVEST_SPECIALTIES[hash % UNINHABITED_HARVEST_SPECIALTIES.length]!;
        return CATALOG_BY_LOWER.get(name.toLowerCase())!;
    }
    if (systemId === CONQUEST_FRONTIER_SYSTEM) {
        const name = FRONTIER_HARVEST_SPECIALTIES[hash % FRONTIER_HARVEST_SPECIALTIES.length]!;
        return CATALOG_BY_LOWER.get(name.toLowerCase())!;
    }
    if (systemId === CONQUEST_SOL_SYSTEM) {
        const name = SOL_HARVEST_SPECIALTIES[hash % SOL_HARVEST_SPECIALTIES.length]!;
        return CATALOG_BY_LOWER.get(name.toLowerCase())!;
    }
    if (systemId === CONQUEST_AURORA_SYSTEM) {
        const name = AURORA_HARVEST_SPECIALTIES[hash % AURORA_HARVEST_SPECIALTIES.length]!;
        return CATALOG_BY_LOWER.get(name.toLowerCase())!;
    }
    const name = FALLBACK_HARVEST_SPECIALTIES[hash % FALLBACK_HARVEST_SPECIALTIES.length]!;
    return CATALOG_BY_LOWER.get(name.toLowerCase())!;
}

export interface ConquestAutoSellItem {
    commodity: string;
    tons: number;
    credits: number;
    rarity: ConquestCargoRarity;
    bonusPercent?: number;
    bonusLabel?: string;
    marketMultiplier?: number;
}

export interface ConquestHeldOriginItem {
    commodity: string;
    tons: number;
    originPlanetId: string;
}

export interface ConquestAutoSellReport {
    landedPlanetId: string;
    soldItems: ConquestAutoSellItem[];
    heldOriginItems: ConquestHeldOriginItem[];
    totalTonsSold: number;
    totalCredits: number;
    uninhabited?: boolean;
}

export interface ConquestAutoSellEvaluation {
    report: ConquestAutoSellReport;
    remainingHolds: CargoHold[];
}

export const CONQUEST_CROSS_SYSTEM_BONUS_PERCENT = 25;
export const CONQUEST_FRONTIER_PORT_BONUS_PERCENT = 25;
export const CONQUEST_OUTPOST_BONUS_PERCENT = 20;
export const CONQUEST_STATION_BONUS_PERCENT = 25;

/**
 * Evaluates origin-aware landing auto-sell for Arena / Conquest modes:
 * - Mission cargo is untouched.
 * - Uninhabited worlds (`landedInhabited === false`) have no market: 0 cargo sells.
 * - Planetary-harvested cargo (`originPlanetId` set) is NEVER sold at its
 *   origin planet (`sameResourceId(originPlanetId, landedPlanetId)`).
 * - Selling at an inhabited Space Station (`landedIsStation === true`) grants
 *   a +25% Space Station trade bonus on all sold cargo!
 * - Asteroid/comet/salvage cargo sells at any inhabited port (+25% at stations
 *   or Frontier ports, +20% at non-home outposts).
 * - Optional `marketMultiplierForCommodity` applies live Supply & Demand scaling
 *   (`[0.65, 1.35]`) on top of base/bonus pricing.
 */
export function evaluateConquestLandingAutoSell(params: {
    holds: readonly CargoHold[];
    landedPlanetId: string;
    landedSystemId?: string;
    landedSystemPlanets?: readonly string[];
    faction?: ConquestFaction;
    landedIsStation?: boolean;
    landedInhabited?: boolean;
    marketMultiplierForCommodity?: (commodity: string) => number;
}): ConquestAutoSellEvaluation {
    const {
        holds,
        landedPlanetId,
        landedSystemId,
        landedSystemPlanets,
        faction,
        landedIsStation = false,
        landedInhabited = true,
        marketMultiplierForCommodity,
    } = params;
    const remainingHolds: CargoHold[] = [];
    const soldByKey = new Map<string, ConquestAutoSellItem>();
    const heldByKey = new Map<string, ConquestHeldOriginItem>();
    let totalTonsSold = 0;
    let totalCredits = 0;

    if (!landedInhabited) {
        for (const hold of holds) {
            if (!Number.isFinite(hold.tons)) continue;
            const tons = Math.floor(hold.tons);
            if (tons <= 0) continue;
            remainingHolds.push({
                commodity: hold.commodity,
                tons,
                isMissionCargo: hold.isMissionCargo,
                ...(hold.originPlanetId !== undefined
                    ? { originPlanetId: hold.originPlanetId }
                    : {}),
                ...(hold.originSystemId !== undefined
                    ? { originSystemId: hold.originSystemId }
                    : {}),
            });
        }
        return {
            report: {
                landedPlanetId,
                soldItems: [],
                heldOriginItems: [],
                totalTonsSold: 0,
                totalCredits: 0,
                uninhabited: true,
            },
            remainingHolds,
        };
    }

    const homePlanetId = faction ? conquestHomePlanetForFaction(faction) : undefined;
    const landedInFrontier = landedSystemId === CONQUEST_FRONTIER_SYSTEM;
    const landedAtHomePlanet = homePlanetId !== undefined
        && sameResourceId(landedPlanetId, homePlanetId);

    for (const hold of holds) {
        if (!Number.isFinite(hold.tons)) {
            continue;
        }
        const tons = Math.floor(hold.tons);
        if (hold.isMissionCargo || tons <= 0) {
            if (tons > 0) {
                remainingHolds.push({
                    commodity: hold.commodity,
                    tons,
                    isMissionCargo: hold.isMissionCargo,
                    ...(hold.originPlanetId !== undefined
                        ? { originPlanetId: hold.originPlanetId }
                        : {}),
                    ...(hold.originSystemId !== undefined
                        ? { originSystemId: hold.originSystemId }
                        : {}),
                });
            }
            continue;
        }

        if (hold.originPlanetId && sameResourceId(hold.originPlanetId, landedPlanetId)) {
            remainingHolds.push({
                commodity: hold.commodity,
                tons,
                isMissionCargo: false,
                originPlanetId: hold.originPlanetId,
                ...(hold.originSystemId !== undefined
                    ? { originSystemId: hold.originSystemId }
                    : {}),
            });
            const heldKey = `${hold.commodity}::${hold.originPlanetId}`;
            const existingHeld = heldByKey.get(heldKey);
            if (existingHeld) {
                existingHeld.tons += tons;
            } else {
                heldByKey.set(heldKey, {
                    commodity: hold.commodity,
                    tons,
                    originPlanetId: hold.originPlanetId,
                });
            }
            continue;
        }

        const spec = conquestCommodityInfo(hold.commodity);
        let bonusPercent = 0;
        let bonusLabel: string | undefined;

        if (landedIsStation) {
            bonusPercent = CONQUEST_STATION_BONUS_PERCENT;
            bonusLabel = `Station +${bonusPercent}%`;
        } else if (hold.originPlanetId) {
            const originSystem = hold.originSystemId ?? conquestSystemForPlanet(hold.originPlanetId);
            const isSameSystem = Boolean(
                (originSystem !== undefined
                    && landedSystemId !== undefined
                    && sameResourceId(originSystem, landedSystemId))
                || landedSystemPlanets?.some(p => sameResourceId(p, hold.originPlanetId!)),
            );
            const isCrossSystem = !isSameSystem && (
                landedInFrontier
                || (landedSystemId !== undefined
                    && originSystem !== undefined
                    && !sameResourceId(originSystem, landedSystemId))
            );
            if (isCrossSystem) {
                bonusPercent = CONQUEST_CROSS_SYSTEM_BONUS_PERCENT;
                bonusLabel = `Cross-System +${bonusPercent}%`;
            }
        } else if (landedInFrontier) {
            bonusPercent = CONQUEST_FRONTIER_PORT_BONUS_PERCENT;
            bonusLabel = `Frontier +${bonusPercent}%`;
        } else if (homePlanetId !== undefined && !landedAtHomePlanet) {
            bonusPercent = CONQUEST_OUTPOST_BONUS_PERCENT;
            bonusLabel = `Outpost +${bonusPercent}%`;
        }

        const rawMult = marketMultiplierForCommodity?.(spec.name) ?? 1;
        const marketMultiplier = Number.isFinite(rawMult)
            ? Math.max(0.65, Math.min(1.35, Math.round(rawMult * 100) / 100))
            : 1;
        const credits = Math.round(
            tons * spec.basePrice * (1 + bonusPercent / 100) * marketMultiplier,
        );
        totalTonsSold += tons;
        totalCredits += credits;

        const demandDiffPct = Math.round((marketMultiplier - 1) * 100);
        const demandLabel = Math.abs(demandDiffPct) >= 3
            ? (demandDiffPct > 0 ? `Demand +${demandDiffPct}%` : `Oversupply ${demandDiffPct}%`)
            : undefined;
        const combinedLabel = [bonusLabel, demandLabel].filter(Boolean).join(', ') || undefined;

        const soldKey = `${hold.commodity}::${combinedLabel ?? ''}`;
        const existingSold = soldByKey.get(soldKey);
        if (existingSold) {
            existingSold.tons += tons;
            existingSold.credits += credits;
        } else {
            soldByKey.set(soldKey, {
                commodity: hold.commodity,
                tons,
                credits,
                rarity: spec.rarity,
                ...(bonusPercent > 0 ? { bonusPercent } : {}),
                ...(combinedLabel ? { bonusLabel: combinedLabel } : {}),
                ...(Math.abs(demandDiffPct) >= 3 ? { marketMultiplier } : {}),
            });
        }
    }

    return {
        report: {
            landedPlanetId,
            soldItems: [...soldByKey.values()],
            heldOriginItems: [...heldByKey.values()],
            totalTonsSold,
            totalCredits,
        },
        remainingHolds,
    };
}

/**
 * Formats a concise, readable Spaceport landing receipt for sold and/or
 * origin-held cargo in Arena / Conquest modes.
 */
export function formatConquestAutoSellReceipt(
    report: ConquestAutoSellReport,
    planetName?: string,
): string {
    const portLabel = planetName || report.landedPlanetId;
    const lines: string[] = [];

    if (report.uninhabited) {
        lines.push(`${portLabel} is uninhabited — no trading post to sell cargo.`);
        return lines.join('\n');
    }

    if (report.soldItems.length > 0) {
        lines.push(`Sold ${report.totalTonsSold}t cargo at ${portLabel}:`);
        lines.push('');
        for (const item of report.soldItems) {
            const bonusTag = item.bonusLabel ? ` (${item.bonusLabel})` : '';
            lines.push(`• ${item.tons}t ${item.commodity} — +${item.credits.toLocaleString()} cr${bonusTag}`);
        }
        lines.push('');
        lines.push(`Total earned: +${report.totalCredits.toLocaleString()} cr`);
    } else {
        lines.push(`No cargo sold at ${portLabel}.`);
    }

    if (report.heldOriginItems.length > 0) {
        lines.push('');
        lines.push('Held in cargo (cannot sell at origin planet):');
        for (const held of report.heldOriginItems) {
            lines.push(`• ${held.tons}t ${held.commodity}`);
        }
        lines.push('Deliver harvested cargo to another inhabited port or space station to sell.');
    }

    return lines.join('\n');
}
