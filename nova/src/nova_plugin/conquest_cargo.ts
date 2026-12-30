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
import {
    resolveMegaAnyStellarPosition,
    resolveMegaPlanetaryHubKey,
} from './mega_system_layout';
import type { CargoHold } from './player_state';
import { isVellosPersistentLicenseId, VELLOS_ASTRAL_VEIL_ID } from './vellos_disciplines';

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
    // Rare (grounded Hard-SF collectibles)
    { name: 'Helium-3 Isotope', rarity: 'rare', basePrice: 4_800 },
    { name: 'Platinum-Group Metals', rarity: 'rare', basePrice: 5_600 },
    { name: 'Metallic Hydrogen', rarity: 'rare', basePrice: 6_600 },
    // Jackpot (high-value salvage & outer-system anomalies)
    { name: 'Salvage Core', rarity: 'jackpot', basePrice: 8_500 },
    { name: 'Superconducting Lattice', rarity: 'jackpot', basePrice: 9_500 },
    { name: 'Exotic Matter', rarity: 'jackpot', basePrice: 12_000 },
] as const;

const CATALOG_BY_LOWER = new Map<string, ConquestCommoditySpec>(
    CONQUEST_COMMODITY_CATALOG.map(spec => [spec.name.toLowerCase(), spec]),
);

const DEFAULT_FALLBACK_COMMODITY: ConquestCommoditySpec =
    CATALOG_BY_LOWER.get('refined metal')!;

/**
 * Resolves any Conquest or retail EV Nova asteroid/cargo commodity name
 * (including legacy save aliases like "Quantum Dust" or "Rare Crystals") into
 * the canonical grounded Hard-SF rarity & pricing tier.
 */
export function conquestCommodityInfo(commodity: string): ConquestCommoditySpec {
    const trimmed = commodity.trim();
    const exact = CATALOG_BY_LOWER.get(trimmed.toLowerCase());
    if (exact) {
        return exact;
    }
    const lower = trimmed.toLowerCase();
    if (
        lower.includes('exotic matter')
        || lower.includes('relic')
        || lower.includes('artifact')
        || lower.includes('ancient')
        || lower.includes('quantum')
        || lower.includes('dark')
    ) {
        return CATALOG_BY_LOWER.get('exotic matter')!;
    }
    if (lower.includes('lattice') || lower.includes('superconduct')) {
        return CATALOG_BY_LOWER.get('superconducting lattice')!;
    }
    if (lower.includes('salvage') || lower.includes('core')) {
        return CATALOG_BY_LOWER.get('salvage core')!;
    }
    if (lower.includes('metallic hydrogen') || lower.includes('hydrogen')) {
        return CATALOG_BY_LOWER.get('metallic hydrogen')!;
    }
    if (
        lower.includes('platinum')
        || lower.includes('iridium')
        || lower.includes('osmium')
        || lower.includes('exotic')
        || lower.includes('mineral')
    ) {
        return CATALOG_BY_LOWER.get('platinum-group metals')!;
    }
    if (
        lower.includes('helium')
        || lower.includes('he-3')
        || lower.includes('crystal')
        || lower.includes('opal')
        || lower.includes('gold')
        || lower.includes('gem')
        || lower.includes('luxury')
        || lower.includes('medical')
    ) {
        return CATALOG_BY_LOWER.get('helium-3 isotope')!;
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

export function isRareHangarCommodity(commodity: string): boolean {
    const rarity = conquestCargoRarity(commodity);
    return rarity === 'rare' || rarity === 'jackpot';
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
    { spec: CATALOG_BY_LOWER.get('helium-3 isotope')!, weight: 6 },
    { spec: CATALOG_BY_LOWER.get('platinum-group metals')!, weight: 4.5 },
    { spec: CATALOG_BY_LOWER.get('metallic hydrogen')!, weight: 2 },
    { spec: CATALOG_BY_LOWER.get('superconducting lattice')!, weight: 1 },
    { spec: CATALOG_BY_LOWER.get('exotic matter')!, weight: 0.5 },
];

const FRONTIER_SYSTEM_ORE_POOL: readonly WeightedCommodityPoolEntry[] = [
    { spec: CATALOG_BY_LOWER.get('water ice')!, weight: 6 },
    { spec: CATALOG_BY_LOWER.get('silicates')!, weight: 8 },
    { spec: CATALOG_BY_LOWER.get('refined metal')!, weight: 14 },
    { spec: CATALOG_BY_LOWER.get('fuel isotopes')!, weight: 12 },
    { spec: CATALOG_BY_LOWER.get('industrial alloys')!, weight: 12 },
    { spec: CATALOG_BY_LOWER.get('helium-3 isotope')!, weight: 15 },
    { spec: CATALOG_BY_LOWER.get('platinum-group metals')!, weight: 13 },
    { spec: CATALOG_BY_LOWER.get('metallic hydrogen')!, weight: 10 },
    { spec: CATALOG_BY_LOWER.get('superconducting lattice')!, weight: 6 },
    { spec: CATALOG_BY_LOWER.get('exotic matter')!, weight: 4 },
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
        if (inFrontier && mapped.rarity === 'rare' && rng() < 0.20) {
            const upgraded = rng() < 0.35
                ? CATALOG_BY_LOWER.get('exotic matter')!
                : CATALOG_BY_LOWER.get('superconducting lattice')!;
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
const FRONTIER_HARVEST_SPECIALTIES = ['Helium-3 Isotope', 'Platinum-Group Metals', 'Metallic Hydrogen'] as const;
const AURORA_HARVEST_SPECIALTIES = ['Industrial Alloys', 'Fuel Isotopes'] as const;
const UNINHABITED_HARVEST_SPECIALTIES = [
    'Helium-3 Isotope',
    'Platinum-Group Metals',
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
    readonly flags2?: number;
    readonly inhabited?: boolean;
    readonly name?: string;
}

/**
 * Returns true when a stellar body is a Hypergate (`spöb` Flags2 `0x1000`) or
 * Wormhole (`spöb` Flags2 `0x2000`), or carries an explicit wormhole/hypergate name.
 * Note: `spöb` Flags `0x0400` is "Equipment: High Price" (e.g. retail Europa `nova:160`),
 * NEVER a Hypergate flag — gate flags live exclusively in `flags2 & 0x3000`.
 */
export function isWormholeOrHypergateStellar(
    stellar: StellarClassificationInput | undefined,
): boolean {
    if (!stellar) {
        return false;
    }
    if (typeof stellar.flags2 === 'number' && Number.isFinite(stellar.flags2)) {
        if ((stellar.flags2 & 0x3000) !== 0) {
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
    'conquest:sol_mercury': 'platinum-group metals',
    'conquest:sol_venus': 'fuel isotopes',
    'conquest:sol_jupiter': 'metallic hydrogen',
    'nova:159': 'metallic hydrogen',
    'conquest:sol_saturn': 'helium-3 isotope',
    'conquest:sol_uranus': 'helium-3 isotope',
    'conquest:sol_neptune': 'metallic hydrogen',
    'conquest:dwarf_pluto': 'helium-3 isotope',
    'conquest:dwarf_haumea': 'superconducting lattice',
    'conquest:dwarf_makemake': 'metallic hydrogen',
    'conquest:dwarf_eris': 'superconducting lattice',
    'conquest:dwarf_2026_ed138': 'exotic matter',
    'conquest:moon_luna': 'refined metal',
    'conquest:moon_phobos': 'refined metal',
    'conquest:moon_deimos': 'silicates',
    'conquest:moon_io': 'industrial alloys',
    'conquest:moon_ganymede': 'water ice',
    'conquest:moon_callisto': 'water ice',
    'conquest:moon_enceladus': 'water ice',
    'conquest:moon_rhea': 'water ice',
    'conquest:moon_titania': 'water ice',
    'conquest:moon_miranda': 'silicates',
    'conquest:moon_charon': 'platinum-group metals',
};

export interface RareMaterialProfile {
    readonly name: string;
    readonly rarity: ConquestCargoRarity;
    readonly basePrice: number;
    readonly iconId: string;
    readonly symbol: string;
    readonly roleTag: string;
    readonly origin: string;
    readonly lore: string;
    readonly discountLabel: string;
    readonly discountPercent: number;
    readonly requiredTons: number;
}

/**
 * Grounded Hard-SF rare & jackpot collectible catalog with custom 3D artwork IDs,
 * intuitive role tags, origin notes, backstory lore (for the Spaceport Hangar),
 * and local Shipyard / Outfitter fabrication discount rules.
 */
export const RARE_MATERIAL_PROFILES: readonly RareMaterialProfile[] = [
    {
        name: 'Helium-3 Isotope',
        rarity: 'rare',
        basePrice: 4_800,
        iconId: 'conquest:ore_helium3',
        symbol: '[He3]',
        roleTag: 'Speed & Energy',
        origin: 'Saturn, Uranus, Pluto, and solar-wind-exposed belt rock',
        lore: 'Aneutronic fusion fuel prized by high-thrust drive engineers. Solar wind implants trace He-3 into airless regolith over billions of years; concentrating pure canisters cuts reactor and drive-core fabrication costs sharply.',
        discountLabel: '-25% Speed, Thrusters & Reactors (uses 2t)',
        discountPercent: 25,
        requiredTons: 2,
    },
    {
        name: 'Platinum-Group Metals',
        rarity: 'rare',
        basePrice: 5_600,
        iconId: 'conquest:ore_platinum_metals',
        symbol: '[PGM]',
        roleTag: 'Attack & Hull Defense',
        origin: 'Mercury, Charon, M-type metallic asteroids, and slingshot clusters',
        lore: 'Dense iridium, osmium, and platinum alloys excavated from shattered proto-planetary cores. Essential for high-energy weapon barrel liners, emitter coils, and ablative composite hull plating.',
        discountLabel: '-25% Weapons & Hull/Shield Defense (uses 2t)',
        discountPercent: 25,
        requiredTons: 2,
    },
    {
        name: 'Metallic Hydrogen',
        rarity: 'rare',
        basePrice: 6_600,
        iconId: 'conquest:ore_metallic_hydrogen',
        symbol: '[MH2]',
        roleTag: 'Heavy Warships',
        origin: 'Jupiter, Neptune, Makemake, outer belts, and deep-space comets',
        lore: 'Metastable room-temperature metallic hydrogen stabilized under megabar pressures. Packs several times the specific impulse of standard fusion slush, making it coveted by heavy warship yards.',
        discountLabel: '-25% Medium & Heavy Warships (uses 3t)',
        discountPercent: 25,
        requiredTons: 3,
    },
    {
        name: 'Salvage Core',
        rarity: 'jackpot',
        basePrice: 8_500,
        iconId: 'conquest:ore_salvage_core',
        symbol: '[CORE]',
        roleTag: 'Any Hull or Weapon',
        origin: 'Intact reactor & avionics cores recovered from destroyed warships',
        lore: 'Military-grade power conduits, targeting gyroscopes, and intact alloy bulkheads cut from combat wreckage. Local drydocks can strip and certify these cores to slash refit bills on almost any hull or weapon.',
        discountLabel: '-20% Any Ship Hull or Weapon (uses 2t)',
        discountPercent: 20,
        requiredTons: 2,
    },
    {
        name: 'Superconducting Lattice',
        rarity: 'jackpot',
        basePrice: 9_500,
        iconId: 'conquest:ore_superconducting_lattice',
        symbol: '[LAT]',
        roleTag: 'Capital & High-Tech',
        origin: 'Haumea, Eris, and streaking icy comets',
        lore: 'Flawless zero-gravity crystalline lattices grown in deep-cryogenic Kuiper environments. Carry immense magnetic flux without quench loss — the backbone of capital-class shield grids and deep-space scanners.',
        discountLabel: '-30% Capital Ships & Scanners (uses 3t)',
        discountPercent: 30,
        requiredTons: 3,
    },
    {
        name: 'Exotic Matter',
        rarity: 'jackpot',
        basePrice: 12_000,
        iconId: 'conquest:ore_exotic_matter',
        symbol: '[EXO]',
        roleTag: 'Flagships, Cloak & Attunement',
        origin: '2026 ED138 frontier anomalies, outer comets, and slain Alien Guardians',
        lore: "Negative-energy-density metric-stabilizing matter recovered from extreme trans-Neptunian anomalies and slain deep-space alien entities. Used to power inertialess flagship drives, stabilize phase-shift cloaking fields, and accepted by Earth's Vell-os Conclave as a rare outer-Sol research tribute toward telepathic attunement.",
        discountLabel: '-65% Cloaking (3t) · -35% Flagships & Vell-os (2t)',
        discountPercent: 35,
        requiredTons: 2,
    },
] as const;

const RARE_PROFILE_BY_LOWER = new Map<string, RareMaterialProfile>(
    RARE_MATERIAL_PROFILES.map(p => [p.name.toLowerCase(), p]),
);

export function getRareMaterialProfile(commodity: string): RareMaterialProfile | undefined {
    const canonical = conquestCommodityInfo(commodity).name.toLowerCase();
    return RARE_PROFILE_BY_LOWER.get(canonical);
}

export interface PlanetHangarEntry {
    readonly commodity: string;
    readonly tons: number;
    readonly rarity: ConquestCargoRarity;
    readonly basePrice: number;
    readonly profile?: RareMaterialProfile;
}

export function getPlanetHangarStock(
    hangar: Record<string, Record<string, number>> | undefined,
    planetId: string | undefined,
): Record<string, number> {
    if (!hangar || !planetId) {
        return {};
    }
    const direct = hangar[planetId];
    if (direct) {
        return direct;
    }
    for (const [key, value] of Object.entries(hangar)) {
        if (sameResourceId(key, planetId)) {
            return value;
        }
    }
    return {};
}

export function getPlanetHangarInventory(
    hangar: Record<string, Record<string, number>> | undefined,
    planetId: string | undefined,
): PlanetHangarEntry[] {
    const stock = getPlanetHangarStock(hangar, planetId);
    const entries: PlanetHangarEntry[] = [];
    for (const [commodity, rawTons] of Object.entries(stock)) {
        const tons = Number.isFinite(rawTons) ? Math.floor(rawTons) : 0;
        if (tons <= 0) continue;
        const spec = conquestCommodityInfo(commodity);
        entries.push({
            commodity: spec.name,
            tons,
            rarity: spec.rarity,
            basePrice: spec.basePrice,
            profile: getRareMaterialProfile(spec.name),
        });
    }
    entries.sort((a, b) => (b.basePrice - a.basePrice) || a.commodity.localeCompare(b.commodity));
    return entries;
}

export function totalPlanetHangarTons(
    hangar: Record<string, Record<string, number>> | undefined,
    planetId: string | undefined,
): number {
    const stock = getPlanetHangarStock(hangar, planetId);
    let total = 0;
    for (const rawTons of Object.values(stock)) {
        if (Number.isFinite(rawTons) && rawTons > 0) {
            total += Math.floor(rawTons);
        }
    }
    return total;
}

export interface OtherPlanetHangarSummary {
    readonly planetId: string;
    readonly planetName: string;
    readonly totalTons: number;
    readonly items: readonly PlanetHangarEntry[];
}

export interface HangarLedgerRow {
    readonly planetId: string;
    readonly planetName: string;
    readonly isCurrentPort: boolean;
    readonly totalTons: number;
    readonly estimatedCredits: number;
    readonly items: readonly PlanetHangarEntry[];
    readonly readyDiscounts: readonly string[];
    readonly partialDiscounts: readonly string[];
}

/**
 * Summarizes stored rare Hangar materials across ALL ports for the cross-port
 * Hangar Ledger, placing the currently docked port first and computing ready
 * fabrication discounts and estimated credit value per port.
 */
export function summarizeAllPlanetHangars(
    hangar: Record<string, Record<string, number>> | undefined,
    currentPlanetId: string | undefined,
    resolvePlanetName: (planetId: string) => string,
    options?: {
        isStationPort?: (planetId: string) => boolean;
        stationBonusPercent?: number;
    },
): HangarLedgerRow[] {
    if (!hangar) return [];
    const grouped: Array<{ planetId: string; mergedStock: Map<string, number> }> = [];
    const stationPct = options?.stationBonusPercent ?? 0;

    for (const [rawPlanetId, rawStock] of Object.entries(hangar)) {
        if (!rawStock || typeof rawStock !== 'object') continue;
        let bucket = grouped.find(g => sameResourceId(g.planetId, rawPlanetId));
        if (!bucket) {
            bucket = { planetId: rawPlanetId, mergedStock: new Map() };
            grouped.push(bucket);
        } else if (
            (currentPlanetId && rawPlanetId === currentPlanetId && bucket.planetId !== currentPlanetId)
            || (!bucket.planetId.startsWith('nova:') && rawPlanetId.startsWith('nova:'))
        ) {
            bucket.planetId = rawPlanetId;
        }
        for (const [commodity, rawTons] of Object.entries(rawStock)) {
            const tons = Number.isFinite(rawTons) ? Math.floor(rawTons) : 0;
            if (tons <= 0) continue;
            const spec = conquestCommodityInfo(commodity);
            bucket.mergedStock.set(spec.name, (bucket.mergedStock.get(spec.name) ?? 0) + tons);
        }
    }

    const rows: HangarLedgerRow[] = [];
    for (const { planetId, mergedStock } of grouped) {
        if (mergedStock.size === 0) continue;
        const items: PlanetHangarEntry[] = [];
        for (const [commodityName, tons] of mergedStock) {
            const spec = conquestCommodityInfo(commodityName);
            items.push({
                commodity: spec.name,
                tons,
                rarity: spec.rarity,
                basePrice: spec.basePrice,
                profile: getRareMaterialProfile(spec.name),
            });
        }
        items.sort((a, b) => (b.basePrice - a.basePrice) || a.commodity.localeCompare(b.commodity));

        const isCurrentPort = Boolean(currentPlanetId && sameResourceId(planetId, currentPlanetId));
        const totalTons = items.reduce((sum, item) => sum + item.tons, 0);
        const isStation = options?.isStationPort?.(planetId) ?? false;
        const stationMult = isStation && stationPct > 0 ? (1 + stationPct / 100) : 1;
        let estimatedCredits = 0;
        const readyDiscounts: string[] = [];
        const partialDiscounts: string[] = [];
        for (const item of items) {
            estimatedCredits += Math.round(item.tons * item.basePrice * stationMult);
            const prof = item.profile ?? getRareMaterialProfile(item.commodity);
            if (!prof) continue;
            if (item.tons >= prof.requiredTons) {
                if (!readyDiscounts.includes(prof.roleTag)) {
                    readyDiscounts.push(prof.roleTag);
                }
            } else {
                const label = `${item.tons}/${prof.requiredTons}t ${prof.roleTag}`;
                if (!partialDiscounts.includes(label)) {
                    partialDiscounts.push(label);
                }
            }
        }
        rows.push({
            planetId,
            planetName: resolvePlanetName(planetId),
            isCurrentPort,
            totalTons,
            estimatedCredits,
            items,
            readyDiscounts,
            partialDiscounts,
        });
    }

    rows.sort((a, b) => {
        if (a.isCurrentPort !== b.isCurrentPort) {
            return a.isCurrentPort ? -1 : 1;
        }
        return (b.totalTons - a.totalTons)
            || a.planetName.localeCompare(b.planetName)
            || a.planetId.localeCompare(b.planetId);
    });
    return rows;
}

/**
 * Lists all planets with stored rare Hangar materials (optionally excluding
 * `excludePlanetId`) so Hangar dialogs, Ship Info, and Sol Map can show where
 * collectibles are vaulted across Sol.
 */
export function summarizeOtherPlanetHangars(
    hangar: Record<string, Record<string, number>> | undefined,
    excludePlanetId: string | undefined,
    resolvePlanetName: (planetId: string) => string,
): OtherPlanetHangarSummary[] {
    if (!hangar) return [];
    const results: OtherPlanetHangarSummary[] = [];
    for (const planetId of Object.keys(hangar)) {
        if (excludePlanetId && sameResourceId(planetId, excludePlanetId)) {
            continue;
        }
        const items = getPlanetHangarInventory(hangar, planetId);
        if (items.length === 0) continue;
        const totalTons = items.reduce((sum, item) => sum + item.tons, 0);
        results.push({
            planetId,
            planetName: resolvePlanetName(planetId),
            totalTons,
            items,
        });
    }
    results.sort((a, b) => (b.totalTons - a.totalTons) || a.planetName.localeCompare(b.planetName));
    return results;
}

export function addPlanetHangarTons(
    hangar: Record<string, Record<string, number>>,
    planetId: string,
    commodity: string,
    tons: number,
): void {
    const add = Number.isFinite(tons) ? Math.floor(tons) : 0;
    if (add <= 0) return;
    const canonical = conquestCommodityInfo(commodity).name;
    let targetKey = planetId;
    for (const existingKey of Object.keys(hangar)) {
        if (sameResourceId(existingKey, planetId)) {
            targetKey = existingKey;
            break;
        }
    }
    const stock = hangar[targetKey] ?? (hangar[targetKey] = {});
    stock[canonical] = (stock[canonical] ?? 0) + add;
}

export function removePlanetHangarTons(
    hangar: Record<string, Record<string, number>>,
    planetId: string,
    commodity: string,
    tons: number,
): number {
    const want = Number.isFinite(tons) ? Math.floor(tons) : 0;
    if (want <= 0) return 0;
    const canonical = conquestCommodityInfo(commodity).name;
    let targetKey: string | undefined;
    for (const existingKey of Object.keys(hangar)) {
        if (sameResourceId(existingKey, planetId)) {
            targetKey = existingKey;
            break;
        }
    }
    if (!targetKey) return 0;
    const stock = hangar[targetKey];
    if (!stock) return 0;
    let foundKey: string | undefined = stock[canonical] !== undefined ? canonical : undefined;
    if (!foundKey) {
        for (const k of Object.keys(stock)) {
            if (conquestCommodityInfo(k).name === canonical) {
                foundKey = k;
                break;
            }
        }
    }
    if (!foundKey) return 0;
    const held = Math.max(0, Math.floor(stock[foundKey] ?? 0));
    const removed = Math.min(held, want);
    if (removed <= 0) return 0;
    const remaining = held - removed;
    if (remaining > 0) {
        stock[foundKey] = remaining;
    } else {
        delete stock[foundKey];
    }
    if (Object.keys(stock).length === 0) {
        delete hangar[targetKey];
    }
    return removed;
}

export interface HangarFabricationDiscount {
    readonly material: string;
    readonly tonsRequired: number;
    readonly discountPercent: number;
    readonly originalPrice: number;
    readonly discountedPrice: number;
    readonly savedCredits: number;
    readonly label: string;
}

function getStockTonsForMaterial(
    stock: Record<string, number>,
    canonicalMaterial: string,
): number {
    let total = 0;
    for (const [k, v] of Object.entries(stock)) {
        if (conquestCommodityInfo(k).name === canonicalMaterial && Number.isFinite(v) && v > 0) {
            total += Math.floor(v);
        }
    }
    return total;
}

/**
 * Minimum real credit savings required before auto-consuming rare Hangar stock,
 * preventing cheap outfits/utilities or zero-cost trade-ins from burning rares.
 */
const MIN_HANGAR_DISCOUNT_SAVINGS_CR = 5_000;

export function computeShipHangarDiscount(
    ship: { readonly id: string; readonly name?: string; readonly cost: number },
    hangar: Record<string, Record<string, number>> | undefined,
    planetId: string | undefined,
    tradeInValue = 0,
): HangarFabricationDiscount | undefined {
    const baseCost = Math.max(0, Math.floor(ship.cost));
    if (baseCost <= 0 || !hangar || !planetId) {
        return undefined;
    }
    const cleanTradeIn = Math.max(0, Math.floor(tradeInValue));
    const baseNetCost = Math.max(0, baseCost - cleanTradeIn);
    if (baseNetCost < MIN_HANGAR_DISCOUNT_SAVINGS_CR) {
        return undefined;
    }
    const stock = getPlanetHangarStock(hangar, planetId);
    if (Object.keys(stock).length === 0) {
        return undefined;
    }

    const candidates = resolveShipDiscountCandidates(ship);

    for (const profile of candidates) {
        if (getStockTonsForMaterial(stock, profile.name) >= profile.requiredTons) {
            const discountedPrice = Math.max(0, Math.round(baseCost * (1 - profile.discountPercent / 100)));
            const discountedNetCost = Math.max(0, discountedPrice - cleanTradeIn);
            const actualSaved = Math.max(0, baseNetCost - discountedNetCost);
            if (actualSaved < MIN_HANGAR_DISCOUNT_SAVINGS_CR) {
                continue;
            }
            return {
                material: profile.name,
                tonsRequired: profile.requiredTons,
                discountPercent: profile.discountPercent,
                originalPrice: baseCost,
                discountedPrice,
                savedCredits: actualSaved,
                label: `-${profile.discountPercent}% (${profile.requiredTons}t ${profile.name})`,
            };
        }
    }
    return undefined;
}

/**
 * Arena base price for any cloaking device (`5,000,000 cr`). Expensive in pure
 * cash so stealth feels earned, while storing 3t Exotic Matter in the local
 * planet Hangar cuts the price by 65% to `1,750,000 cr`.
 */
export const ARENA_CLOAK_BASE_PRICE_CR = 5_000_000;
export const ARENA_CLOAK_EXOTIC_DISCOUNT_PERCENT = 65;
export const ARENA_CLOAK_EXOTIC_REQUIRED_TONS = 3;
/**
 * Cap Arena cloak sellback at retail 25% of a 1M cr cloak (`250,000 cr`) so
 * players cannot buy a stock-cloak warship (e.g. Polaris Zephyr ~1.5M cr),
 * strip its stock cloak for 1.25M cr, and loop ship trade-ins for infinite cash.
 */
export const ARENA_CLOAK_MAX_SELL_REFUND_CR = 250_000;

export function isCloakOutfitData(outfit: {
    readonly id?: string;
    readonly name?: string;
    readonly cloak?: boolean;
}): boolean {
    if (typeof outfit.cloak === 'boolean') {
        return outfit.cloak;
    }
    if (outfit.id === VELLOS_ASTRAL_VEIL_ID) {
        return true;
    }
    const lowerName = (outfit.name ?? '').toLowerCase();
    return lowerName.includes('cloak') && !lowerName.includes('scanner');
}

export function effectiveArenaOutfitPrice(
    outfit: {
        readonly id?: string;
        readonly name?: string;
        readonly price: number;
        readonly cloak?: boolean;
    },
    arenaMode: boolean,
): number {
    if (arenaMode && isCloakOutfitData(outfit) && !outfit.id?.startsWith('conquest:')) {
        return ARENA_CLOAK_BASE_PRICE_CR;
    }
    return Math.max(0, Math.floor(outfit.price));
}

export function effectiveArenaOutfitSellRefund(
    outfit: {
        readonly id?: string;
        readonly name?: string;
        readonly price: number;
        readonly cloak?: boolean;
    },
    arenaMode: boolean,
): number {
    const retailRefund = Math.floor(Math.max(0, Math.floor(outfit.price)) * 0.25);
    if (arenaMode && isCloakOutfitData(outfit)) {
        return Math.min(retailRefund, ARENA_CLOAK_MAX_SELL_REFUND_CR);
    }
    return retailRefund;
}

function resolveOutfitDiscountCandidates(outfit: {
    readonly id: string;
    readonly name?: string;
    readonly price: number;
    readonly cloak?: boolean;
    readonly weapons?: Record<string, number>;
    readonly physics?: {
        readonly shield?: number;
        readonly armor?: number;
        readonly shieldRecharge?: number;
        readonly armorRecharge?: number;
        readonly acceleration?: number;
        readonly speed?: number;
        readonly turnRate?: number;
        readonly energy?: number;
        readonly energyRecharge?: number;
    };
}): RareMaterialProfile[] {
    const basePrice = effectiveArenaOutfitPrice(outfit, true);
    const lowerName = (outfit.name ?? '').toLowerCase();
    if (isCloakOutfitData(outfit)) {
        const exotic = RARE_PROFILE_BY_LOWER.get('exotic matter');
        if (!exotic) {
            return [];
        }
        return [{
            ...exotic,
            discountPercent: ARENA_CLOAK_EXOTIC_DISCOUNT_PERCENT,
            requiredTons: ARENA_CLOAK_EXOTIC_REQUIRED_TONS,
            discountLabel: `-${ARENA_CLOAK_EXOTIC_DISCOUNT_PERCENT}% Cloaking (${ARENA_CLOAK_EXOTIC_REQUIRED_TONS}t)`,
        }];
    }
    const isLicense = isVellosPersistentLicenseId(outfit.id) || lowerName.includes('license');
    const isWeapon = Boolean(outfit.weapons && Object.keys(outfit.weapons).length > 0);
    const p = outfit.physics ?? {};
    const isDefense = (p.shield ?? 0) > 0 || (p.armor ?? 0) > 0 || (p.shieldRecharge ?? 0) > 0 || (p.armorRecharge ?? 0) > 0;
    const isPropulsionOrReactor = (p.acceleration ?? 0) > 0 || (p.speed ?? 0) > 0 || (p.turnRate ?? 0) > 0
        || (p.energy ?? 0) > 0 || (p.energyRecharge ?? 0) > 0
        || lowerName.includes('thruster') || lowerName.includes('reactor') || lowerName.includes('drive');
    const isHighTech = outfit.id === 'conquest:deep_space_scanner'
        || lowerName.includes('scanner') || basePrice >= 150_000;

    const candidates: RareMaterialProfile[] = [];
    if (isLicense) {
        const exotic = RARE_PROFILE_BY_LOWER.get('exotic matter');
        if (exotic) candidates.push(exotic);
    }
    if (isHighTech) {
        const lattice = RARE_PROFILE_BY_LOWER.get('superconducting lattice');
        if (lattice) candidates.push(lattice);
    }
    if (isWeapon || isDefense) {
        const pgm = RARE_PROFILE_BY_LOWER.get('platinum-group metals');
        if (pgm) candidates.push(pgm);
    }
    if (isPropulsionOrReactor) {
        const he3 = RARE_PROFILE_BY_LOWER.get('helium-3 isotope');
        if (he3) candidates.push(he3);
    }
    if (isWeapon) {
        const salvage = RARE_PROFILE_BY_LOWER.get('salvage core');
        if (salvage) candidates.push(salvage);
    }
    return candidates;
}

export function computeOutfitHangarDiscount(
    outfit: {
        readonly id: string;
        readonly name?: string;
        readonly price: number;
        readonly cloak?: boolean;
        readonly weapons?: Record<string, number>;
        readonly physics?: {
            readonly shield?: number;
            readonly armor?: number;
            readonly shieldRecharge?: number;
            readonly armorRecharge?: number;
            readonly acceleration?: number;
            readonly speed?: number;
            readonly turnRate?: number;
            readonly energy?: number;
            readonly energyRecharge?: number;
        };
    },
    hangar: Record<string, Record<string, number>> | undefined,
    planetId: string | undefined,
    options?: { readonly isAmmo?: boolean },
): HangarFabricationDiscount | undefined {
    if (options?.isAmmo) {
        return undefined;
    }
    const basePrice = effectiveArenaOutfitPrice(outfit, true);
    if (basePrice < MIN_HANGAR_DISCOUNT_SAVINGS_CR * 4 || !hangar || !planetId) {
        return undefined;
    }
    const stock = getPlanetHangarStock(hangar, planetId);
    if (Object.keys(stock).length === 0) {
        return undefined;
    }

    const candidates = resolveOutfitDiscountCandidates(outfit);

    for (const profile of candidates) {
        if (getStockTonsForMaterial(stock, profile.name) >= profile.requiredTons) {
            const discountedPrice = Math.max(0, Math.round(basePrice * (1 - profile.discountPercent / 100)));
            const savedCredits = Math.max(0, basePrice - discountedPrice);
            if (savedCredits < MIN_HANGAR_DISCOUNT_SAVINGS_CR) {
                continue;
            }
            return {
                material: profile.name,
                tonsRequired: profile.requiredTons,
                discountPercent: profile.discountPercent,
                originalPrice: basePrice,
                discountedPrice,
                savedCredits,
                label: `-${profile.discountPercent}% (${profile.requiredTons}t ${profile.name})`,
            };
        }
    }
    return undefined;
}

export interface HangarDiscountHint {
    readonly active: boolean;
    readonly material: string;
    readonly symbol: string;
    readonly roleTag: string;
    readonly discountPercent: number;
    readonly requiredTons: number;
    readonly haveTons: number;
    readonly savedCredits: number;
    readonly summary: string;
}

function resolveShipDiscountCandidates(ship: { readonly id: string; readonly name?: string; readonly cost: number }): RareMaterialProfile[] {
    const baseCost = Math.max(0, Math.floor(ship.cost));
    const isCapital = baseCost >= 2_500_000;
    const isMediumOrHeavy = baseCost >= 250_000;
    const candidates: RareMaterialProfile[] = [];
    if (isCapital) {
        const exotic = RARE_PROFILE_BY_LOWER.get('exotic matter');
        if (exotic) candidates.push(exotic);
        const lattice = RARE_PROFILE_BY_LOWER.get('superconducting lattice');
        if (lattice) candidates.push(lattice);
    }
    if (isMediumOrHeavy) {
        const mh = RARE_PROFILE_BY_LOWER.get('metallic hydrogen');
        if (mh) candidates.push(mh);
    }
    const salvage = RARE_PROFILE_BY_LOWER.get('salvage core');
    if (salvage) candidates.push(salvage);
    return candidates;
}

export function getHangarDiscountHintForShip(
    ship: { readonly id: string; readonly name?: string; readonly cost: number },
    hangar: Record<string, Record<string, number>> | undefined,
    planetId: string | undefined,
    tradeInValue = 0,
): HangarDiscountHint | undefined {
    const baseCost = Math.max(0, Math.floor(ship.cost));
    const cleanTradeIn = Math.max(0, Math.floor(tradeInValue));
    const baseNetCost = Math.max(0, baseCost - cleanTradeIn);
    if (baseCost <= 0 || baseNetCost < MIN_HANGAR_DISCOUNT_SAVINGS_CR) return undefined;
    const candidates = resolveShipDiscountCandidates(ship);
    if (candidates.length === 0) return undefined;
    const stock = getPlanetHangarStock(hangar, planetId);
    for (const profile of candidates) {
        const have = getStockTonsForMaterial(stock, profile.name);
        if (have >= profile.requiredTons) {
            const discountedPrice = Math.max(0, Math.round(baseCost * (1 - profile.discountPercent / 100)));
            const savedCredits = Math.max(0, baseNetCost - Math.max(0, discountedPrice - cleanTradeIn));
            if (savedCredits < MIN_HANGAR_DISCOUNT_SAVINGS_CR) {
                continue;
            }
            const capNote = have > profile.requiredTons ? `, max ${profile.requiredTons}t used` : '';
            return {
                active: true,
                material: profile.name,
                symbol: profile.symbol,
                roleTag: profile.roleTag,
                discountPercent: profile.discountPercent,
                requiredTons: profile.requiredTons,
                haveTons: have,
                savedCredits,
                summary: `${profile.symbol} Hangar -${profile.discountPercent}%: uses ${profile.requiredTons}t ${profile.name} (${have}t stored${capNote})`,
            };
        }
    }
    const best = candidates[0]!;
    const have = getStockTonsForMaterial(stock, best.name);
    const discountedPrice = Math.max(0, Math.round(baseCost * (1 - best.discountPercent / 100)));
    const savedCredits = Math.max(0, baseNetCost - Math.max(0, discountedPrice - cleanTradeIn));
    if (savedCredits < MIN_HANGAR_DISCOUNT_SAVINGS_CR) return undefined;
    return {
        active: false,
        material: best.name,
        symbol: best.symbol,
        roleTag: best.roleTag,
        discountPercent: best.discountPercent,
        requiredTons: best.requiredTons,
        haveTons: have,
        savedCredits,
        summary: `${best.symbol} Optional: store ${best.requiredTons}t ${best.name} here (${have}/${best.requiredTons}t) for -${best.discountPercent}%`,
    };
}

export function getHangarDiscountHintForOutfit(
    outfit: Parameters<typeof computeOutfitHangarDiscount>[0],
    hangar: Record<string, Record<string, number>> | undefined,
    planetId: string | undefined,
    options?: { readonly isAmmo?: boolean },
): HangarDiscountHint | undefined {
    if (options?.isAmmo) return undefined;
    const basePrice = effectiveArenaOutfitPrice(outfit, true);
    if (basePrice < MIN_HANGAR_DISCOUNT_SAVINGS_CR * 4) return undefined;
    const candidates = resolveOutfitDiscountCandidates(outfit);
    if (candidates.length === 0) return undefined;
    const stock = getPlanetHangarStock(hangar, planetId);
    for (const profile of candidates) {
        const have = getStockTonsForMaterial(stock, profile.name);
        if (have >= profile.requiredTons) {
            const savedCredits = Math.max(0, basePrice - Math.round(basePrice * (1 - profile.discountPercent / 100)));
            if (savedCredits < MIN_HANGAR_DISCOUNT_SAVINGS_CR) {
                continue;
            }
            const capNote = have > profile.requiredTons ? `, max ${profile.requiredTons}t used` : '';
            return {
                active: true,
                material: profile.name,
                symbol: profile.symbol,
                roleTag: profile.roleTag,
                discountPercent: profile.discountPercent,
                requiredTons: profile.requiredTons,
                haveTons: have,
                savedCredits,
                summary: `${profile.symbol} Hangar -${profile.discountPercent}%: uses ${profile.requiredTons}t ${profile.name} (${have}t stored${capNote})`,
            };
        }
    }
    const best = candidates[0]!;
    const have = getStockTonsForMaterial(stock, best.name);
    const savedCredits = Math.max(0, basePrice - Math.round(basePrice * (1 - best.discountPercent / 100)));
    if (savedCredits < MIN_HANGAR_DISCOUNT_SAVINGS_CR) {
        return undefined;
    }
    return {
        active: false,
        material: best.name,
        symbol: best.symbol,
        roleTag: best.roleTag,
        discountPercent: best.discountPercent,
        requiredTons: best.requiredTons,
        haveTons: have,
        savedCredits,
        summary: `${best.symbol} Optional: store ${best.requiredTons}t ${best.name} here (${have}/${best.requiredTons}t) for -${best.discountPercent}%`,
    };
}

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

export type CargoProvenanceTier = 'standard' | 'local_oversupply' | 'regional' | 'cross_sol';

export const MEGA_LOCAL_HAUL_MIN_DISTANCE = 700;
export const MEGA_REGIONAL_HAUL_FULL_DISTANCE = 2_200;
export const MEGA_CROSS_SOL_MAX_DISTANCE = 4_200;
export const MEGA_LOCAL_OVERSUPPLY_MULTIPLIER = 0.10;
export const MEGA_REGIONAL_MIN_MULTIPLIER = 0.50;
export const MEGA_CROSS_SOL_MAX_MULTIPLIER = 1.55;
export const MEGA_STATION_BONUS_PERCENT = 15;

export interface PlanetaryCargoProvenanceInput {
    readonly originPlanetId?: string;
    readonly originPlanetName?: string;
    readonly landedPlanetId: string;
    readonly landedPlanetName?: string;
    readonly isMegaSystem?: boolean;
    readonly originPosition?: readonly [number, number];
    readonly landedPosition?: readonly [number, number];
}

export interface PlanetaryCargoProvenanceResult {
    readonly isLocalOversupply: boolean;
    readonly multiplier: number;
    readonly tier: CargoProvenanceTier;
    readonly distance?: number;
    readonly originHubKey?: string;
    readonly landedHubKey?: string;
    readonly label?: string;
    readonly localOversupplyReason?: string;
}

/**
 * Evaluates distance and planetary-hub provenance valuation for harvested cargo:
 * - Asteroid, comet, swarm, and combat salvage cargo (`originPlanetId === undefined`)
 *   always keeps `1.00x` with zero local oversupply penalty.
 * - Planetary cargo delivered to a port in the same planetary hub (e.g. Luna -> Earth,
 *   Phobos/Deimos -> Mars, Jupiter/Io/Ganymede/Callisto -> Europa) OR hauled `< 700u`
 *   triggers `local_oversupply` (`0.10x`, no station bonus, no hangar auto-storage).
 * - Non-local planetary cargo in Sol Mega-System (`isMegaSystem === true`) scales
 *   smoothly with haul distance:
 *   - `700u <= d < 2,200u`: linear `0.50x -> 1.00x` (`'regional'`)
 *   - `2,200u <= d <= 4,200u+`: linear `1.00x -> 1.55x` capped at `1.55x` (`'cross_sol'`)
 */
export function evaluatePlanetaryCargoProvenance(
    input: PlanetaryCargoProvenanceInput,
): PlanetaryCargoProvenanceResult {
    if (!input.originPlanetId || !input.isMegaSystem) {
        return {
            isLocalOversupply: false,
            multiplier: 1,
            tier: 'standard',
        };
    }

    const originHubKey = resolveMegaPlanetaryHubKey(input.originPlanetId, input.originPlanetName);
    const landedHubKey = resolveMegaPlanetaryHubKey(input.landedPlanetId, input.landedPlanetName);
    const hasPositions = Boolean(
        input.originPosition
        && input.landedPosition
        && Number.isFinite(input.originPosition[0])
        && Number.isFinite(input.originPosition[1])
        && Number.isFinite(input.landedPosition[0])
        && Number.isFinite(input.landedPosition[1]),
    );
    const distance = hasPositions
        ? Math.hypot(
            input.landedPosition![0] - input.originPosition![0],
            input.landedPosition![1] - input.originPosition![1],
        )
        : undefined;

    const isSameBody = sameResourceId(input.originPlanetId, input.landedPlanetId);
    const isSameHub = Boolean(originHubKey && landedHubKey && originHubKey === landedHubKey);
    const isTooClose = distance !== undefined && distance < MEGA_LOCAL_HAUL_MIN_DISTANCE;

    if (isSameBody || isSameHub || isTooClose) {
        return {
            isLocalOversupply: true,
            multiplier: MEGA_LOCAL_OVERSUPPLY_MULTIPLIER,
            tier: 'local_oversupply',
            ...(distance !== undefined ? { distance } : {}),
            ...(originHubKey ? { originHubKey } : {}),
            ...(landedHubKey ? { landedHubKey } : {}),
            label: 'Local Oversupply -90%',
            localOversupplyReason: isSameBody || isSameHub
                ? 'Port Authority Local Tariff (-90%): Local orbital mass-drivers already saturate this planetary hub — haul to another Sol port for full export value.'
                : 'Port Authority Short-Hop Tariff (-90%): Local mass-drivers saturate routes under 700u — haul farther across Sol for full export value.',
        };
    }

    if (input.isMegaSystem && distance !== undefined) {
        if (distance < MEGA_REGIONAL_HAUL_FULL_DISTANCE) {
            const frac = (distance - MEGA_LOCAL_HAUL_MIN_DISTANCE)
                / (MEGA_REGIONAL_HAUL_FULL_DISTANCE - MEGA_LOCAL_HAUL_MIN_DISTANCE);
            const multiplier = MEGA_REGIONAL_MIN_MULTIPLIER
                + frac * (1 - MEGA_REGIONAL_MIN_MULTIPLIER);
            const diffPct = Math.round((multiplier - 1) * 100);
            return {
                isLocalOversupply: false,
                multiplier,
                tier: 'regional',
                distance,
                ...(originHubKey ? { originHubKey } : {}),
                ...(landedHubKey ? { landedHubKey } : {}),
                label: diffPct < 0 ? `Regional ${diffPct}%` : 'Regional',
            };
        }

        const frac = Math.min(
            1,
            (distance - MEGA_REGIONAL_HAUL_FULL_DISTANCE)
                / (MEGA_CROSS_SOL_MAX_DISTANCE - MEGA_REGIONAL_HAUL_FULL_DISTANCE),
        );
        const multiplier = Math.min(
            MEGA_CROSS_SOL_MAX_MULTIPLIER,
            1 + frac * (MEGA_CROSS_SOL_MAX_MULTIPLIER - 1),
        );
        const diffPct = Math.round((multiplier - 1) * 100);
        return {
            isLocalOversupply: false,
            multiplier,
            tier: 'cross_sol',
            distance,
            ...(originHubKey ? { originHubKey } : {}),
            ...(landedHubKey ? { landedHubKey } : {}),
            label: diffPct > 0 ? `Cross-Sol +${diffPct}%` : 'Cross-Sol',
        };
    }

    return {
        isLocalOversupply: false,
        multiplier: 1,
        tier: 'standard',
        ...(distance !== undefined ? { distance } : {}),
        ...(originHubKey ? { originHubKey } : {}),
        ...(landedHubKey ? { landedHubKey } : {}),
    };
}

export interface ConquestAutoSellItem {
    commodity: string;
    tons: number;
    credits: number;
    rarity: ConquestCargoRarity;
    bonusPercent?: number;
    bonusLabel?: string;
    marketMultiplier?: number;
    provenanceMultiplier?: number;
    provenanceTier?: CargoProvenanceTier;
    provenanceLabel?: string;
    localOversupplyReason?: string;
}

export interface ConquestStoredHangarItem {
    commodity: string;
    tons: number;
    rarity: ConquestCargoRarity;
    estimatedCredits: number;
    exportBonusCredits?: number;
    provenanceLabel?: string;
}

export interface ConquestHeldOriginItem {
    commodity: string;
    tons: number;
    originPlanetId: string;
}

export interface ConquestAutoSellReport {
    landedPlanetId: string;
    soldItems: ConquestAutoSellItem[];
    storedHangarItems?: ConquestStoredHangarItem[];
    heldOriginItems: ConquestHeldOriginItem[];
    totalTonsSold: number;
    totalTonsStored?: number;
    totalCredits: number;
    totalExportBonusCredits?: number;
    uninhabited?: boolean;
    localOversupplyNote?: string;
}

export interface ConquestAutoSellEvaluation {
    report: ConquestAutoSellReport;
    remainingHolds: CargoHold[];
}

export const CONQUEST_CROSS_SYSTEM_BONUS_PERCENT = 25;
export const CONQUEST_FRONTIER_PORT_BONUS_PERCENT = 25;
export const CONQUEST_OUTPOST_BONUS_PERCENT = 20;
export const CONQUEST_STATION_BONUS_PERCENT = 25;

export function conquestStationBonusPercent(isMegaSystem?: boolean): number {
    return isMegaSystem ? MEGA_STATION_BONUS_PERCENT : CONQUEST_STATION_BONUS_PERCENT;
}

/**
 * Evaluates origin-aware landing auto-sell (and optional rare-collectible
 * Hangar storage) for Arena / Conquest modes:
 * - Mission cargo is untouched.
 * - Uninhabited worlds (`landedInhabited === false`) have no market: 0 cargo sells.
 * - Planetary-harvested cargo (`originPlanetId` set) is NEVER sold at its
 *   origin planet (`sameResourceId(originPlanetId, landedPlanetId)`).
 * - Planetary provenance is evaluated BEFORE Hangar storage: local-hub / short-hop
 *   (`< 700u`) planetary cargo triggers `local_oversupply` (`0.10x` payout, zero
 *   station bonus, never auto-stored in Hangar).
 * - When `storeRaresInHangar` is true and the cargo is NOT `local_oversupply`,
 *   `rare` and `jackpot` collectibles transfer automatically into the landed
 *   planet's local Hangar Storage instead of auto-liquidating.
 * - Selling at an inhabited Space Station grants `+15%` in `ffa_mega` (`+25%` in
 *   Team Conquest) on non-local cargo.
 * - Optional `marketMultiplierForCommodity` applies live Supply & Demand scaling
 *   (`[0.65, 1.35]`) on top of base/bonus pricing for non-local cargo.
 */
export function evaluateConquestLandingAutoSell(params: {
    holds: readonly CargoHold[];
    landedPlanetId: string;
    landedPlanetName?: string;
    landedSystemId?: string;
    landedSystemPlanets?: readonly string[];
    faction?: ConquestFaction;
    landedIsStation?: boolean;
    landedInhabited?: boolean;
    isMegaSystem?: boolean;
    landedPosition?: readonly [number, number];
    resolveOriginPosition?: (originPlanetId: string) => readonly [number, number] | undefined;
    resolveOriginName?: (originPlanetId: string) => string | undefined;
    storeRaresInHangar?: boolean;
    marketMultiplierForCommodity?: (commodity: string) => number;
}): ConquestAutoSellEvaluation {
    const {
        holds,
        landedPlanetId,
        landedPlanetName,
        landedSystemId,
        landedSystemPlanets,
        faction,
        landedIsStation = false,
        landedInhabited = true,
        isMegaSystem = false,
        landedPosition,
        resolveOriginPosition,
        resolveOriginName,
        storeRaresInHangar = false,
        marketMultiplierForCommodity,
    } = params;
    const remainingHolds: CargoHold[] = [];
    const soldByKey = new Map<string, ConquestAutoSellItem>();
    const storedByKey = new Map<string, ConquestStoredHangarItem>();
    const heldByKey = new Map<string, ConquestHeldOriginItem>();
    let totalTonsSold = 0;
    let totalTonsStored = 0;
    let totalCredits = 0;
    let totalExportBonusCredits = 0;
    let localOversupplyNote: string | undefined;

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

    const stationBonusPercent = conquestStationBonusPercent(isMegaSystem);
    const resolvedLandedPosition = landedPosition
        ?? (isMegaSystem ? resolveMegaAnyStellarPosition(landedPlanetId) : undefined);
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
        const originPosition = hold.originPlanetId
            ? (resolveOriginPosition?.(hold.originPlanetId)
                ?? (isMegaSystem ? resolveMegaAnyStellarPosition(hold.originPlanetId) : undefined))
            : undefined;
        const originPlanetName = hold.originPlanetId
            ? resolveOriginName?.(hold.originPlanetId)
            : undefined;
        const provenance = evaluatePlanetaryCargoProvenance({
            originPlanetId: hold.originPlanetId,
            originPlanetName,
            landedPlanetId,
            landedPlanetName,
            isMegaSystem,
            originPosition,
            landedPosition: resolvedLandedPosition,
        });

        // Evaluate provenance BEFORE Hangar auto-storage:
        // - `local_oversupply` (0.10x) AND `regional` (< 1.00x) planetary rares MUST
        //   auto-sell at their true provenance rate rather than laundering to 1.00x in Hangar.
        // - Non-local / `cross_sol` (>= 1.00x) rares auto-store at base 1.00x stock in Hangar,
        //   and any `cross_sol` export premium (`multiplier > 1`) is paid immediately on landing
        //   (safe because Hangar has no withdraw-to-cargo action).
        if (
            storeRaresInHangar
            && !provenance.isLocalOversupply
            && provenance.multiplier >= 1
            && (spec.rarity === 'rare' || spec.rarity === 'jackpot')
        ) {
            const estBonus = landedIsStation ? (1 + stationBonusPercent / 100) : 1;
            const rawEstMult = marketMultiplierForCommodity?.(spec.name) ?? 1;
            const estMult = Number.isFinite(rawEstMult)
                ? Math.max(0.65, Math.min(1.35, Math.round(rawEstMult * 100) / 100))
                : 1;
            const estCredits = Math.round(tons * spec.basePrice * estBonus * estMult);
            const exportBonusCredits = provenance.multiplier > 1
                ? Math.round(tons * spec.basePrice * (provenance.multiplier - 1) * estBonus * estMult)
                : 0;
            totalTonsStored += tons;
            if (exportBonusCredits > 0) {
                totalCredits += exportBonusCredits;
                totalExportBonusCredits += exportBonusCredits;
            }
            const existingStored = storedByKey.get(spec.name);
            if (existingStored) {
                existingStored.tons += tons;
                existingStored.estimatedCredits += estCredits;
                if (exportBonusCredits > 0) {
                    existingStored.exportBonusCredits = (existingStored.exportBonusCredits ?? 0) + exportBonusCredits;
                    if (provenance.label && !existingStored.provenanceLabel) {
                        existingStored.provenanceLabel = provenance.label;
                    }
                }
            } else {
                storedByKey.set(spec.name, {
                    commodity: spec.name,
                    tons,
                    rarity: spec.rarity,
                    estimatedCredits: estCredits,
                    ...(exportBonusCredits > 0 ? {
                        exportBonusCredits,
                        ...(provenance.label ? { provenanceLabel: provenance.label } : {}),
                    } : {}),
                });
            }
            continue;
        }

        let bonusPercent = 0;
        let bonusLabel: string | undefined;

        if (!provenance.isLocalOversupply) {
            if (landedIsStation) {
                bonusPercent = stationBonusPercent;
                bonusLabel = `Station +${bonusPercent}%`;
            } else if (hold.originPlanetId) {
                if (!isMegaSystem) {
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
                }
            } else if (landedInFrontier) {
                bonusPercent = CONQUEST_FRONTIER_PORT_BONUS_PERCENT;
                bonusLabel = `Frontier +${bonusPercent}%`;
            } else if (homePlanetId !== undefined && !landedAtHomePlanet) {
                bonusPercent = CONQUEST_OUTPOST_BONUS_PERCENT;
                bonusLabel = `Outpost +${bonusPercent}%`;
            }
        } else if (!localOversupplyNote && provenance.localOversupplyReason) {
            localOversupplyNote = provenance.localOversupplyReason;
        }

        const rawMult = provenance.isLocalOversupply
            ? 1
            : (marketMultiplierForCommodity?.(spec.name) ?? 1);
        const marketMultiplier = Number.isFinite(rawMult)
            ? Math.max(0.65, Math.min(1.35, Math.round(rawMult * 100) / 100))
            : 1;
        const credits = Math.round(
            tons
            * spec.basePrice
            * provenance.multiplier
            * (1 + bonusPercent / 100)
            * marketMultiplier,
        );
        totalTonsSold += tons;
        totalCredits += credits;

        const demandDiffPct = Math.round((marketMultiplier - 1) * 100);
        const demandLabel = Math.abs(demandDiffPct) >= 3
            ? (demandDiffPct > 0 ? `Demand +${demandDiffPct}%` : `Oversupply ${demandDiffPct}%`)
            : undefined;
        const combinedLabel = [provenance.label, bonusLabel, demandLabel].filter(Boolean).join(', ') || undefined;

        const soldKey = `${hold.commodity}::${provenance.tier}::${combinedLabel ?? ''}`;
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
                ...(provenance.tier !== 'standard' ? {
                    provenanceMultiplier: provenance.multiplier,
                    provenanceTier: provenance.tier,
                    ...(provenance.label ? { provenanceLabel: provenance.label } : {}),
                    ...(provenance.localOversupplyReason
                        ? { localOversupplyReason: provenance.localOversupplyReason }
                        : {}),
                } : {}),
            });
        }
    }

    const storedHangarItems = [...storedByKey.values()];
    return {
        report: {
            landedPlanetId,
            soldItems: [...soldByKey.values()],
            ...(storedHangarItems.length > 0 ? { storedHangarItems, totalTonsStored } : {}),
            heldOriginItems: [...heldByKey.values()],
            totalTonsSold,
            totalCredits,
            ...(totalExportBonusCredits > 0 ? { totalExportBonusCredits } : {}),
            ...(localOversupplyNote ? { localOversupplyNote } : {}),
        },
        remainingHolds,
    };
}

/**
 * Formats a concise, readable Spaceport landing receipt for sold, hangar-stored,
 * and/or origin-held cargo in Arena / Conquest modes.
 */
export function formatConquestAutoSellReceipt(
    report: ConquestAutoSellReport,
    planetName?: string,
): string {
    const portLabel = planetName || report.landedPlanetId;
    const lines: string[] = [];
    const exportBonusTotal = report.totalExportBonusCredits ?? 0;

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
        if (exportBonusTotal > 0) {
            const soldSubtotal = report.soldItems.reduce((sum, item) => sum + item.credits, 0);
            lines.push(`Cargo sales: +${soldSubtotal.toLocaleString()} cr`);
        } else {
            lines.push(`Total earned: +${report.totalCredits.toLocaleString()} cr`);
        }
    }

    const oversupplyReason = report.localOversupplyNote
        ?? report.soldItems.find(item => item.provenanceTier === 'local_oversupply')?.localOversupplyReason;
    if (oversupplyReason) {
        lines.push('');
        lines.push(`Local Supply Notice: ${oversupplyReason}`);
    }

    if (report.storedHangarItems && report.storedHangarItems.length > 0) {
        if (lines.length > 0) {
            lines.push('');
        }
        lines.push(`Stored in ${portLabel} Hangar (local Ship/Upgrade discounts or manual sale):`);
        for (const item of report.storedHangarItems) {
            const exportTag = item.exportBonusCredits && item.exportBonusCredits > 0
                ? ` (+${item.exportBonusCredits.toLocaleString()} cr ${item.provenanceLabel ?? 'Cross-Sol'} export bonus paid)`
                : '';
            lines.push(`• ${item.tons}t ${item.commodity} (~${item.estimatedCredits.toLocaleString()} cr value)${exportTag}`);
        }
        if (exportBonusTotal > 0) {
            lines.push('');
            lines.push(`Cross-Sol export bonus paid: +${exportBonusTotal.toLocaleString()} cr`);
            if (report.soldItems.length > 0) {
                lines.push(`Total earned: +${report.totalCredits.toLocaleString()} cr`);
            }
        }
    }

    if (lines.length === 0) {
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
