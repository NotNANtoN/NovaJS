import { OutfitData } from "novadatainterface/OutfitData";
import { PlanetData } from "novadatainterface/PlanetData";
import { ShipData } from "novadatainterface/ShipData";
import { fnv1aPercent } from "../common/hash";
import { numericResourceId } from "../common/resource_id";
import { evaluateTestExpression } from "./ncb";
import { formatMissionText } from "./mission_text";
import { ncbTestContext } from "./ncb_runtime";
import { getMegaHubSpec, MEGA_OUTPOST_UTILITY_OUTFITS } from "./mega_system_hubs";
import type { PlayerState } from "./player_state";
import { meetsRequire } from "./contribute";
import {
    hasCreateDartCapability,
    isVellosPersistentLicenseId,
    VELLOS_ASTRAL_VEIL_ID,
    VELLOS_CREATE_DART_ID,
    VELLOS_MATTER_SIEVE_ID,
    VELLOS_SHIELD_CLARITY_ID,
} from "./vellos_disciplines";

type PurchaseData = Pick<ShipData | OutfitData, "techLevel" | "availabilityNCB">
    & {
        readonly id?: string;
        readonly name?: string;
        readonly cost?: number;
        readonly price?: number;
        readonly displayWeight?: number;
        readonly buyRandom?: number;
        readonly flags3?: number;
        readonly require?: readonly number[];
        readonly weapons?: Readonly<Record<string, number>>;
        readonly cargoScoop?: boolean;
        readonly cloak?: boolean;
        readonly repairSystem?: boolean;
        readonly physics?: {
            readonly freeMass?: number;
            readonly freeCargo?: number;
            readonly shield?: number;
            readonly shieldRecharge?: number;
            readonly armor?: number;
            readonly armorRecharge?: number;
            readonly speed?: number;
            readonly acceleration?: number;
            readonly turnRate?: number;
            readonly energy?: number;
            readonly energyRecharge?: number;
        };
    };

export type PurchasePlayerContext =
    | (Pick<PlayerState, 'missionBits' | 'gender' | 'exploredSystems'> &
        Partial<Pick<PlayerState, 'gameDate' | 'registered' | 'daysSinceRegistration' | 'gameMode' | 'kills' | 'legalRecords' | 'shipId'>>)
    | ReadonlySet<number>
    | readonly boolean[];

export type OutfitCategory = 'all' | 'weapons' | 'defenses' | 'upgrades';

const WEAPON_OR_AMMO_OUTFIT_NUMS = new Set<number>([
    128, 129, 130, 131, 132, 133, 134, 135, 136, 137, 138, 139, 140, 141,
    142, 143, 144, 145, 146, 147, 148, 149, 150, 151, 152, 153, 154, 155,
    156, 157, 158, 159, 160, 161, 162, 163, 164, 165, 166, 167, 168, 169,
    170, 171, 172, 173, 174, 175, 176, 215, 216, 217, 218, 219, 220, 226,
    254, 255, 270, 276, 277, 278, 279, 280, 281, 282, 283, 284, 285, 298,
    299, 328, 329, 330, 345, 346, 435, 436, 438,
]);

const DEFENSE_OUTFIT_NUMS = new Set<number>([
    180, 181, 182, 183, 193, 194, 195, 196, 211, 234, 238, 239, 240, 241,
    242, 243, 244, 245, 246, 247, 248, 250, 262, 268, 269, 347, 437,
]);

const REGISTRATION_NAG_PATTERN =
    /\b(?:register(?:ing)?\s+(?:ev\s*nova|escape\s+velocity(?::?\s*nova)?|nova|your\s+copy|this\s+game|the\s+game)|(?:must|need\s+to|please)\s+register|(?:once|after|until|if)\s+you\s+register|requires?\s+registration|unregistered|registered\s+(?:version|copy|users?|players?)|(?:demo|trial|full)\s+version|shareware|ambrosia\s+software)\b/i;

const CONQUEST_LICENSE_PATTERN =
    /\b(?:license|licensed|(?:a|the|special|government|military|civilian|weapons?)\s+permit|rank\s+of|military\s+clearance|not\s+available\s+for\s+civilian|not\s+sold\s+to\s+the\s+general\s+public|cannot\s+be\s+purchased\s+without|requires?\s+a\s+valid)\b/i;

const NON_TERMINAL_ABBREVIATIONS = new Set<string>([
    'inc', 'mk', 'dr', 'mr', 'mrs', 'ms', 'st', 'co', 'ltd', 'corp',
    'vs', 'etc', 'no', 'dept', 'gov', 'gen', 'capt', 'cmdr', 'lt', 'sgt',
    'prof', 'jr', 'sr',
]);

function isAsciiLetter(code: number): boolean {
    return (code >= 65 && code <= 90) || (code >= 97 && code <= 122);
}

function isSentenceBoundaryDot(line: string, dotIdx: number): boolean {
    // Decimal numbers (e.g. "3.5") or embedded dots without following space (e.g. "U.S.", "v1.2")
    const nextIdx = dotIdx + 1;
    if (nextIdx < line.length) {
        const nextCh = line[nextIdx];
        if (nextCh !== ' ' && nextCh !== '\t' && nextCh !== '"' && nextCh !== "'" && nextCh !== ')') {
            return false;
        }
    }
    // Walk backwards at most 6 ASCII letters before the dot (O(1)).
    let start = dotIdx;
    while (start > 0 && dotIdx - start < 7 && isAsciiLetter(line.charCodeAt(start - 1))) {
        start--;
    }
    const word = line.slice(start, dotIdx);
    if (!word) {
        return true;
    }
    // Multi-initial abbreviations like "U.S.", "E.V.", "A.I."
    if (word.length === 1 && start > 0 && line[start - 1] === '.') {
        return false;
    }
    if (NON_TERMINAL_ABBREVIATIONS.has(word.toLowerCase()) && nextIdx < line.length) {
        return false;
    }
    return true;
}

/**
 * Strips single-level `(...)` parentheticals whose inner text matches `pattern`
 * in a single O(N) pass without polynomial regex backtracking.
 */
function stripMatchingParentheticals(text: string, pattern: RegExp): string {
    let out = '';
    let cursor = 0;
    let openIdx = -1;
    for (let i = 0; i < text.length; i++) {
        const ch = text[i];
        if (ch === '(') {
            openIdx = i;
        } else if (ch === ')' && openIdx >= 0) {
            const inner = text.slice(openIdx + 1, i);
            if (pattern.test(inner)) {
                let beforeEnd = openIdx;
                while (beforeEnd > cursor && (text[beforeEnd - 1] === ' ' || text[beforeEnd - 1] === '\t')) {
                    beforeEnd--;
                }
                out += text.slice(cursor, beforeEnd);
                cursor = i + 1;
            }
            openIdx = -1;
        }
    }
    out += text.slice(cursor);
    return out;
}

/**
 * Splits a single line into sentences in O(N) time, preserving common
 * abbreviations (`Inc.`, `Mk.`, `Dr.`, `U.S.`) and decimal numbers.
 */
function splitSentencesLinear(line: string): string[] {
    const sentences: string[] = [];
    let start = 0;
    let i = 0;
    while (i < line.length) {
        const ch = line[i];
        if (ch === '.' || ch === '!' || ch === '?') {
            let end = i + 1;
            while (end < line.length && (line[end] === '.' || line[end] === '!' || line[end] === '?')) {
                end++;
            }
            const isSingleDot = ch === '.' && end === i + 1;
            if (!isSingleDot || isSentenceBoundaryDot(line, i)) {
                while (end < line.length && (line[end] === '"' || line[end] === "'" || line[end] === ')')) {
                    end++;
                }
                if (end === line.length || line[end] === ' ' || line[end] === '\t') {
                    const piece = line.slice(start, end).trim();
                    if (piece) {
                        sentences.push(piece);
                    }
                    while (end < line.length && (line[end] === ' ' || line[end] === '\t')) {
                        end++;
                    }
                    start = end;
                    i = end;
                    continue;
                }
            }
            i = end;
            continue;
        }
        i++;
    }
    if (start < line.length) {
        const tail = line.slice(start).trim();
        if (tail) {
            sentences.push(tail);
        }
    }
    return sentences;
}

function filterMatchingSentencesLinear(text: string, pattern: RegExp): string {
    const rawLines = text.split('\n');
    const outLines: string[] = [];
    let emptyRun = 0;
    for (const rawLine of rawLines) {
        const trimmedLine = rawLine.trim();
        if (!trimmedLine) {
            if (outLines.length > 0 && emptyRun === 0) {
                outLines.push('');
                emptyRun = 1;
            }
            continue;
        }
        const kept = splitSentencesLinear(trimmedLine)
            .filter(sentence => !pattern.test(sentence));
        if (kept.length > 0) {
            outLines.push(kept.join(' ').replace(/[ \t]+/g, ' '));
            emptyRun = 0;
        }
    }
    while (outLines.length > 0 && outLines[outLines.length - 1] === '') {
        outLines.pop();
    }
    return outLines.join('\n').trim();
}

export interface FormatShopDescriptionOptions {
    readonly gender?: 'male' | 'female' | number;
    readonly missionBits?: PlayerState['missionBits'];
}

/**
 * Strips EV Nova's leading `;` internal-item prefix (e.g. `;T1 Strength` -> `T1 Strength`)
 * for player-facing shop tiles and ship info panels.
 */
export function formatShopItemName(name: string | undefined): string {
    return (name ?? '').replace(/^;+\s*/, '');
}

/**
 * Formats a shipyard/outfitter item description for display in O(N) time:
 * - Normalizes classic Mac `\r` line endings so paragraph breaks split cleanly.
 * - Expands EV Nova `{P30"..." "..."}`, `{bNNN "..." "..."}`, and `{G"..." "..."}`
 *   conditional text templates (treating the game as registered so legacy
 *   shareware nags never leak or clobber adjacent lore sentences).
 * - In ALL modes (Story, Conquest, FFA), strips legacy EV Nova shareware /
 *   registration nag sentences and parentheticals while preserving legitimate
 *   in-universe lore (e.g. "registered with the Federation Navy").
 * - In Galactic Conquest / FFA modes, also strips retail sentences mentioning
 *   required government licenses, permits, or ranks, while keeping custom
 *   `conquest:*` descriptions untouched.
 */
export function formatShopItemDescription(
    desc: string | undefined,
    itemId: string | undefined,
    conquestMode: boolean,
    options?: FormatShopDescriptionOptions,
): string {
    const raw = (desc ?? '').replace(/\r\n?/g, '\n');
    if (!raw || (itemId ?? '').startsWith('conquest:')) {
        return raw;
    }
    const expanded = formatMissionText(raw, {
        registered: true,
        gender: options?.gender ?? 'male',
        missionBits: conquestMode ? undefined : options?.missionBits,
    }).replace(/\r\n?/g, '\n');
    const withoutRegParentheticals = stripMatchingParentheticals(expanded, REGISTRATION_NAG_PATTERN);
    const afterRegistration = filterMatchingSentencesLinear(
        withoutRegParentheticals,
        REGISTRATION_NAG_PATTERN,
    );
    if (!conquestMode) {
        return afterRegistration;
    }
    const cleaned = filterMatchingSentencesLinear(afterRegistration, CONQUEST_LICENSE_PATTERN);
    return cleaned || afterRegistration;
}

export type OutfitterShopSection = 'full' | 'weapons' | 'upgrades';

export type WeaponSubcategory =
    | 'all' | 'blasters' | 'missiles' | 'turrets' | 'bays' | 'mining';

export type UpgradeSubcategory =
    | 'all' | 'defenses' | 'systems' | 'mining' | 'licenses';

const MISSILE_OUTFIT_NUMS = new Set<number>([
    134, 135, 136, 137, 138, 139, 140, 141, 142, 143, 144, 145, 146,
    151, 152, 155, 156, 175, 176, 254, 255, 276, 277, 329, 330, 345, 346,
    435, 436,
]);

const TURRET_OR_HEAVY_OUTFIT_NUMS = new Set<number>([
    131, 132, 133, 150, 171, 172, 173, 174, 215, 216, 220, 328,
]);

const FIGHTER_BAY_OUTFIT_NUMS = new Set<number>([
    157, 158, 159, 160, 161, 162, 163, 164, 165, 166, 167, 168,
    218, 219, 226, 284, 285, 298, 299,
]);

const MINING_WEAPON_OUTFIT_NUMS = new Set<number>([270]);

export function classifyOutfitCategory(item: PurchaseData): Exclude<OutfitCategory, 'all'> {
    const id = item.id ?? '';
    if (item.weapons && Object.keys(item.weapons).length > 0) {
        return 'weapons';
    }
    if (
        id === 'conquest:shield_overcharger'
        || id === 'conquest:hull_nanites'
        || id === VELLOS_SHIELD_CLARITY_ID
        || id === VELLOS_ASTRAL_VEIL_ID
    ) {
        return 'defenses';
    }
    if (id.startsWith('conquest:')) {
        return 'upgrades';
    }
    const bareNum = numericResourceId(id);
    if (WEAPON_OR_AMMO_OUTFIT_NUMS.has(bareNum)) {
        return 'weapons';
    }
    if (DEFENSE_OUTFIT_NUMS.has(bareNum)) {
        return 'defenses';
    }
    const phys = item.physics;
    if (item.cloak || item.repairSystem
        || (phys?.shield ?? 0) > 0 || (phys?.shieldRecharge ?? 0) > 0
        || (phys?.armor ?? 0) > 0 || (phys?.armorRecharge ?? 0) > 0) {
        return 'defenses';
    }
    return 'upgrades';
}

export function classifyWeaponSubcategory(
    item: PurchaseData,
): Exclude<WeaponSubcategory, 'all'> {
    const id = item.id ?? '';
    const bareNum = numericResourceId(id);
    const lowerName = (item.name ?? '').toLowerCase();
    if (MINING_WEAPON_OUTFIT_NUMS.has(bareNum) || lowerName.includes('mining')) {
        return 'mining';
    }
    if (id === VELLOS_CREATE_DART_ID || FIGHTER_BAY_OUTFIT_NUMS.has(bareNum) || lowerName.includes('bay')) {
        return 'bays';
    }
    if (
        MISSILE_OUTFIT_NUMS.has(bareNum)
        || lowerName.includes('missile')
        || lowerName.includes('rocket')
        || lowerName.includes('torpedo')
        || lowerName.includes('grenade')
    ) {
        return 'missiles';
    }
    if (
        TURRET_OR_HEAVY_OUTFIT_NUMS.has(bareNum)
        || lowerName.includes('turret')
        || lowerName.includes('railgun')
        || lowerName.includes('battery')
    ) {
        return 'turrets';
    }
    return 'blasters';
}

export function classifyUpgradeSubcategory(
    item: PurchaseData,
): Exclude<UpgradeSubcategory, 'all'> {
    const id = item.id ?? '';
    const lowerName = (item.name ?? '').toLowerCase();
    if (
        isVellosPersistentLicenseId(id)
        || lowerName.includes('license')
        || (lowerName.includes('attunement') && !id.startsWith('conquest:vellos_'))
    ) {
        return 'licenses';
    }
    if (
        id === 'conquest:mining_tractor'
        || id === 'conquest:seismic_drill'
        || id === VELLOS_MATTER_SIEVE_ID
        || item.cargoScoop
        || lowerName.includes('mining')
        || lowerName.includes('tractor')
        || lowerName.includes('drill')
        || lowerName.includes('scoop')
        || lowerName.includes('matter-sieve')
    ) {
        return 'mining';
    }
    if (classifyOutfitCategory(item) === 'defenses') {
        return 'defenses';
    }
    return 'systems';
}

/**
 * Ships sold on Earth (Sol, `nova:128`) in Galactic Conquest mode:
 * Civilian starters + Federation Military + Vell-os psychic hulls.
 */
const CONQUEST_SOL_SHIPS = new Set<number>([
    128, 129, 131, 132, 133, 135, 136, 137, 165, 167, // Civilian starters & haulers
    140, 141, 142, 143, 144, 145, 172, 187,           // Federation Military
    173, 174, 175,                                     // Vell-os
]);

/**
 * Ships sold on Aurora (`nova:315` / Auroran spaceports) in Galactic Conquest:
 * Civilian starters + Auroran Empire hulls.
 */
const CONQUEST_AURORA_SHIPS = new Set<number>([
    128, 129, 133, 136,                               // Civilian starters
    138, 139, 152, 153, 154, 155, 156, 157,           // Auroran Empire
]);

/**
 * Shared civilian/mining outfits stocked at both Sol and Aurora in Conquest/FFA mode.
 * Excludes arena-irrelevant or redundant retail outfits: Battery Pack (256),
 * Auto-recharger (186), Marine Platoon (227), and Asteroid Scoop (271, replaced
 * by `conquest:mining_tractor` since hull contact auto-scoops in Conquest/FFA).
 */
const CONQUEST_SHARED_OUTFITS = new Set<number>([
    128, 129, 130, 131, 132, 133, // Light/Medium/Heavy/Quad Blasters & Turrets
    134, 135, 136, 137,           // IR & Radar Missile Launchers + Ammo
    177, 179, 228,                // Fusion/Fission Reactors, Solar Panels
    180, 182,                     // Carbon Fiber, Titanium Lattice
    188,                          // Escape Pod
    190, 192,                     // Mass Expansion & Mass Retool
    193, 195,                     // Shield Recharger & Shield Buffer
    199,                          // Overdrive
    262,                          // Ion Dissipator
    270,                          // Asteroid Mining Laser
    437,                          // Repair Droids
]);

const CONQUEST_SOL_EXCLUSIVE_OUTFITS = new Set<number>([
    142, 143, 144,                // Raven Rocket Pod, Rocket, Rocket Turret
    145, 146,                     // Stellar Grenade Launcher & Grenade
    157, 158, 159, 160,           // Viper Bay & Anaconda Bay
    175, 176,                     // EMP Torpedo Tube & Torpedo
    235,                          // Matter/Antimatter Reactor
]);

const CONQUEST_AURORA_EXCLUSIVE_OUTFITS = new Set<number>([
    149, 150, 216,                // Fusion Pulse Cannon, Turret & Battery
    161, 162, 163, 164,           // Firebird Bay & Phoenix Bay
    165, 166,                     // Thunderhead Bay
    169, 170, 215,                // Hail Chaingun, Ammo, Storm Chaingun
    171, 172, 173, 174,           // 100mm / 150mm / 200mm Railguns
    181,                          // Matrix Steel
]);

const VELLOS_ATTUNEMENT_TIERS: Readonly<Record<number, readonly string[]>> = {
    175: ['conquest:vellos_javelin_license'],
    174: ['conquest:vellos_javelin_license', 'conquest:vellos_arrow_license'],
    173: ['conquest:vellos_javelin_license', 'conquest:vellos_arrow_license', 'conquest:vellos_dart_license'],
};

const AURORA_SPECIAL_TECHS = [17, 10, 11] as const;

function isAuroraPlanet(planet: PlanetData): boolean {
    const bareId = numericResourceId(planet.id ?? '');
    const name = (planet.name ?? '').toLowerCase();
    // In retail Nova_Data, Earth is spöb 128 (Sol); Aurora is in system 315.
    if (bareId === 128 || name === 'earth' || name.includes('luna')) {
        return false;
    }
    const specialTech = planet.specialTech ?? [];
    return name.includes('aurora')
        || (planet.techLevel ?? 0) === 17
        || AURORA_SPECIAL_TECHS.some(tech => specialTech.includes(tech))
        || bareId >= 300;
}

function hasInstalledOutfit(
    outfits: ReadonlyMap<string, unknown> | undefined,
    id: string,
): boolean {
    const entry = outfits?.get(id);
    if (typeof entry === 'number') return entry > 0;
    return Boolean(entry && typeof entry === 'object' && 'count' in entry
        && Number((entry as { count: number }).count) > 0);
}

function isConquestPurchaseAvailable(
    item: PurchaseData,
    planet: PlanetData,
    outfits?: ReadonlyMap<string, unknown>,
    gameMode: 'conquest' | 'ffa' | 'ffa_mega' = 'conquest',
    shipId?: string,
): boolean {
    const id = item.id ?? '';
    if (id.startsWith('debug:')) {
        return false;
    }

    const isShip = 'cost' in item || item.buyRandom !== undefined;
    const bareNum = numericResourceId(id);

    if (gameMode === 'ffa_mega') {
        const hub = getMegaHubSpec(planet.id);
        if (hub) {
            if (id.startsWith('conquest:vellos_')) {
                return !isShip && hub.hasOutfitter && planet.hasOutfitter !== false && hub.allowsVellos;
            }
            if (id.startsWith('conquest:')) {
                return !isShip && hub.hasOutfitter && planet.hasOutfitter !== false;
            }
            if (isShip) {
                if (!hub.hasShipyard) {
                    return false;
                }
                if (!Number.isFinite(bareNum)) {
                    return item.displayWeight === undefined || item.displayWeight > 0;
                }
                const requiredLicenses = VELLOS_ATTUNEMENT_TIERS[bareNum];
                if (requiredLicenses) {
                    return hub.allowsVellos && requiredLicenses.some(lic => hasInstalledOutfit(outfits, lic));
                }
                // Check explicit Hub ship allowlist BEFORE displayWeight <= 0 so retail
                // ships with DispWeight 0 (Thunderhead 157, Cambrian 160, Zephyr 256,
                // Wild Geese Lightning 191) are cleanly purchasable.
                return hub.shipNums.has(bareNum);
            }
            if (!hub.hasOutfitter || planet.hasOutfitter === false) {
                return false;
            }
            if (bareNum === 226) {
                return hub.allowsVellos && hasCreateDartCapability(outfits as ReadonlyMap<string, number | { count: number }> | undefined, shipId);
            }
            if ((item.price ?? 0) <= 0) {
                return false;
            }
            if (!Number.isFinite(bareNum)) {
                return (item.displayWeight === undefined || item.displayWeight > 0)
                    && item.techLevel >= 0 && item.techLevel <= 15;
            }
            if (hub.outpostUtilityOnly) {
                return MEGA_OUTPOST_UTILITY_OUTFITS.has(bareNum) || hub.outfitNums.has(bareNum);
            }
            // Check explicit Hub outfit allowlist BEFORE displayWeight <= 0 so Sigma
            // Tune-ups (333, 334, 340) and faction-special items are cleanly purchasable.
            return CONQUEST_SHARED_OUTFITS.has(bareNum) || hub.outfitNums.has(bareNum);
        }
        // Fallback for synthetic non-hub test planets in ffa_mega
        if (id.startsWith('conquest:vellos_')) return true;
        if (id.startsWith('conquest:')) return true;
        if (isShip) {
            if (!Number.isFinite(bareNum)) {
                return item.displayWeight === undefined || item.displayWeight > 0;
            }
            const requiredLicenses = VELLOS_ATTUNEMENT_TIERS[bareNum];
            if (requiredLicenses) {
                return requiredLicenses.some(lic => hasInstalledOutfit(outfits, lic));
            }
            return CONQUEST_SOL_SHIPS.has(bareNum) || CONQUEST_AURORA_SHIPS.has(bareNum);
        }
        if (bareNum === 226) {
            return hasCreateDartCapability(outfits as ReadonlyMap<string, number | { count: number }> | undefined, shipId);
        }
        if ((item.price ?? 0) <= 0) return false;
        if (!Number.isFinite(bareNum)) {
            return (item.displayWeight === undefined || item.displayWeight > 0)
                && item.techLevel >= 0 && item.techLevel <= 15;
        }
        return CONQUEST_SHARED_OUTFITS.has(bareNum)
            || CONQUEST_SOL_EXCLUSIVE_OUTFITS.has(bareNum)
            || CONQUEST_AURORA_EXCLUSIVE_OUTFITS.has(bareNum);
    }

    // Team Conquest ('conquest') and 3-System FFA Corridor ('ffa')
    const onAurora = isAuroraPlanet(planet);
    if (id.startsWith('conquest:vellos_')) return !onAurora;
    if (id === 'conquest:deep_space_scanner') return false;
    if (id.startsWith('conquest:')) return true;

    if (isShip) {
        if (!Number.isFinite(bareNum)) {
            return item.displayWeight === undefined || item.displayWeight > 0;
        }
        const requiredLicenses = VELLOS_ATTUNEMENT_TIERS[bareNum];
        if (requiredLicenses) {
            return !onAurora && requiredLicenses.some(lic => hasInstalledOutfit(outfits, lic));
        }
        // Explicit Arena ship allowlist checked before displayWeight <= 0 (unlocks Thunderhead 157)
        return (onAurora ? CONQUEST_AURORA_SHIPS : CONQUEST_SOL_SHIPS).has(bareNum);
    }

    if (bareNum === 226) {
        return !onAurora && hasCreateDartCapability(outfits as ReadonlyMap<string, number | { count: number }> | undefined, shipId);
    }
    if ((item.price ?? 0) <= 0) return false;
    if (!Number.isFinite(bareNum)) {
        return (item.displayWeight === undefined || item.displayWeight > 0)
            && item.techLevel >= 0 && item.techLevel <= 15;
    }
    return CONQUEST_SHARED_OUTFITS.has(bareNum)
        || (onAurora ? CONQUEST_AURORA_EXCLUSIVE_OUTFITS : CONQUEST_SOL_EXCLUSIVE_OUTFITS).has(bareNum);
}

/**
 * EV Nova Bible, oütf/shïp Require: every 1 bit of the item's Require must be
 * present in the player's Contribute. Without a Contribute (callers that do
 * not compute one) the check stays permissive.
 */
export function meetsPurchaseRequire(
    item: Pick<PurchaseData, "require">,
    contribute: readonly number[] | undefined,
): boolean {
    return contribute === undefined || meetsRequire(item.require, contribute);
}

export const hashSample = fnv1aPercent;

export interface AuthoritativePlanetMetadata {
    id: string;
    name?: string;
    flags?: number;
    flags2?: number;
    techLevel?: number;
    specialTech?: number[];
    canLand?: boolean;
    inhabited?: boolean;
}

const SERVICE_MASKS = {
    commodity: 0x00000002,
    outfitter: 0x00000004,
    shipyard: 0x00000008,
    bar: 0x00000040,
} as const;

export function deriveSpaceportServices(flags: number) {
    return {
        hasCommodityExchange: (flags & SERVICE_MASKS.commodity) !== 0,
        hasOutfitter: (flags & SERVICE_MASKS.outfitter) !== 0,
        hasShipyard: (flags & SERVICE_MASKS.shipyard) !== 0,
        hasBar: (flags & SERVICE_MASKS.bar) !== 0,
    };
}

/**
 * Build one stable descriptor for a Spaceport. Replicated fields take
 * precedence, while artwork, descriptions, position, trade data, and legacy
 * id-only peers continue to use the local catalog.
 */
export function resolveSpaceportPlanetData(
    local: PlanetData,
    authoritative: AuthoritativePlanetMetadata,
): PlanetData {
    const flags = authoritative.flags ?? local.flags;
    const services = flags === undefined
        ? {
            hasCommodityExchange: local.hasCommodityExchange === true,
            hasOutfitter: local.hasOutfitter === true,
            hasShipyard: local.hasShipyard === true,
            hasBar: local.hasBar === true,
        }
        : deriveSpaceportServices(flags);
    return {
        ...local,
        name: authoritative.name ?? local.name,
        flags,
        ...(authoritative.flags2 !== undefined ? { flags2: authoritative.flags2 } : {}),
        techLevel: authoritative.techLevel ?? local.techLevel ?? -1,
        specialTech: [
            ...(authoritative.specialTech ?? local.specialTech ?? []),
        ],
        canLand: authoritative.canLand
            ?? (flags === undefined ? local.canLand : (flags & 0x1) !== 0),
        inhabited: authoritative.inhabited
            ?? (flags === undefined ? local.inhabited : (flags & 0x20) === 0),
        ...services,
        tradeCommodities: [...(local.tradeCommodities ?? [])],
    };
}

/**
 * EV Nova makes an item available at a spaceport when its tech level is no
 * higher than the port's base level, or when the port explicitly lists that
 * level as special technology.
 */
export function hasRequiredTechnology(
    itemTechLevel: number,
    planet: PlanetData,
): boolean {
    return planet.techLevel === undefined
        || itemTechLevel <= planet.techLevel
        || (planet.specialTech ?? []).includes(itemTechLevel);
}

function isPlayerStateContext(
    ctx: PurchasePlayerContext,
): ctx is Exclude<PurchasePlayerContext, ReadonlySet<number> | readonly boolean[]> {
    return !Array.isArray(ctx) && !(ctx instanceof Set) && 'missionBits' in ctx;
}

function evaluatePurchaseAvailability(
    item: PurchaseData,
    planet: PlanetData,
    playerStateOrMissionBits: PurchasePlayerContext,
    outfits: ReadonlyMap<string, unknown> | undefined,
    contribute: readonly number[] | undefined,
    applyDailyRoll: boolean,
): boolean {
    const state = isPlayerStateContext(playerStateOrMissionBits)
        ? playerStateOrMissionBits
        : undefined;
    if (state?.gameMode === 'conquest' || state?.gameMode === 'ffa' || state?.gameMode === 'ffa_mega') {
        return isConquestPurchaseAvailable(item, planet, outfits, state.gameMode, state.shipId);
    }
    if ((item.id ?? '').startsWith('conquest:')
        || (item.displayWeight !== undefined && item.displayWeight <= 0)
        || (item.buyRandom !== undefined && item.buyRandom <= 0)
        || !hasRequiredTechnology(item.techLevel, planet)) {
        return false;
    }
    if (!meetsPurchaseRequire(item, contribute)) {
        return false;
    }
    // Daily random stock roll: EV Nova Bible specifies BuyRandom is the
    // percent chance (1-100) that this hull is available on a given day.
    if (applyDailyRoll && item.buyRandom !== undefined && item.buyRandom < 100
        && state?.gameDate !== undefined) {
        const sample = hashSample(
            `${planet.id ?? ''}:${Math.floor(state.gameDate)}:${item.id ?? ''}`,
        );
        if (sample >= item.buyRandom) {
            return false;
        }
    }
    if (!item.availabilityNCB) {
        return true;
    }
    try {
        const context = state
            ? ncbTestContext(state, outfits)
            : { missionBits: playerStateOrMissionBits as ReadonlySet<number> | readonly boolean[] };
        return evaluateTestExpression(item.availabilityNCB, context);
    } catch (error) {
        console.warn("Ignoring item with invalid Availability expression", error);
        return false;
    }
}

export function isPurchaseAvailable(
    item: PurchaseData,
    planet: PlanetData,
    playerStateOrMissionBits: PurchasePlayerContext = new Set(),
    outfits?: ReadonlyMap<string, unknown>,
    contribute?: readonly number[],
): boolean {
    return evaluatePurchaseAvailability(
        item, planet, playerStateOrMissionBits, outfits, contribute, true,
    );
}

/**
 * Check whether an item or ship is permanently unlocked by tech and NCB,
 * ignoring daily random stock rolls.
 */
export function isPurchaseUnlocked(
    item: PurchaseData,
    planet: PlanetData,
    playerStateOrMissionBits: PurchasePlayerContext = new Set(),
    outfits?: ReadonlyMap<string, unknown>,
    contribute?: readonly number[],
): boolean {
    return evaluatePurchaseAvailability(
        item, planet, playerStateOrMissionBits, outfits, contribute, false,
    );
}

export function hasSpaceportService(
    planet: PlanetData,
    service: "commodity" | "outfitter" | "shipyard" | "bar",
): boolean {
    if (planet.flags !== undefined) {
        return (planet.flags & SERVICE_MASKS[service]) !== 0;
    }
    return {
        commodity: planet.hasCommodityExchange,
        outfitter: planet.hasOutfitter,
        shipyard: planet.hasShipyard,
        bar: planet.hasBar,
    }[service] === true;
}
