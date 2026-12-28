import type { GameDataInterface } from 'novadatainterface/GameDataInterface';
import type { PlanetData } from 'novadatainterface/PlanetData';
import type { ShipData } from 'novadatainterface/ShipData';
import { fnv1aPercent } from '../common/hash';
import { sameResourceId } from '../common/resource_id';
import type { EncodedEntity } from 'nova_ecs/plugins/serializer_plugin';
import { isArenaMode, isFfaMegaMode } from './conquest_config';
import type { EscortHireTerms } from './escort_plugin';
import { applyMegaHubPlanetOverrides } from './mega_system_hubs';
import { computeLandedRepairedHealth } from './health_plugin';
import type { CargoHold, EscortContract, PlayerState } from './player_state';

/**
 * What it costs to hire and keep an escort.
 *
 * Retail's own numbers stop short here. The Bible describes the Hiring Price
 * and Pay shown in the escort dialog but gives no formula for either, and no
 * shïp field holds them. It does, however, price escorts elsewhere: of
 * EscSellValue it says that given a value at or below zero, "Nova will
 * default to 10% of the ship's original cost". That is the only authoritative
 * anchor for what an escort of a given hull is worth, so hiring one costs
 * that same tenth, and a day of its pay is a tenth again.
 *
 * These two fractions are therefore deliberate local policy, not a
 * reconstruction of retail arithmetic. They are here, in one place, so that
 * finding the real rule means changing two numbers.
 */
export const HIRE_PRICE_FRACTION = 0.1;
export const DAILY_PAY_FRACTION = 0.01;
const MIN_BAR_ESCORT_SHIP_COST = 10_000;
export const MAX_BAR_ESCORT_CANDIDATES = 6;

/**
 * The Bible does not state a maximum either, only that the escort dialog
 * reports one. Four keeps a hired wing readable on the escort menu, which
 * retail organises into four categories.
 */
export const MAXIMUM_ESCORTS = 4;

export function hirePrice(ship: Pick<ShipData, 'cost'>): number {
    return Math.max(1, Math.floor(ship.cost * HIRE_PRICE_FRACTION));
}

export function dailyPay(ship: Pick<ShipData, 'cost'>): number {
    return Math.max(1, Math.floor(ship.cost * DAILY_PAY_FRACTION));
}

export function escortTerms(
    id: string,
    ship: Pick<ShipData, 'cost'>,
): EscortHireTerms {
    return {
        id,
        shipId: id,
        hirePrice: hirePrice(ship),
        dailyPay: dailyPay(ship),
    };
}

/** Canonical Spaceport Bar escort hire terms (shared by client Bar UI and server CombatLedger). */
export function barEscortHireTerms(
    ship: Pick<ShipData, 'id' | 'cost'>,
): EscortHireTerms {
    const cost = Math.max(MIN_BAR_ESCORT_SHIP_COST, Math.floor(ship.cost));
    return escortTerms(ship.id, { cost });
}

export function cloneEscortOutfits(
    outfits: Readonly<Record<string, number>> | undefined,
): Record<string, number> | undefined {
    if (!outfits) {
        return undefined;
    }
    const clean: Record<string, number> = {};
    for (const [id, raw] of Object.entries(outfits)) {
        if (typeof raw === 'number' && Number.isFinite(raw) && raw > 0) {
            clean[id] = Math.floor(raw);
        }
    }
    return clean;
}

export function resolveEscortOutfitsRecord(
    contract: Pick<EscortContract, 'outfits'>,
    shipData: Pick<ShipData, 'outfits'> | undefined,
): Record<string, number> {
    if (contract.outfits !== undefined) {
        return cloneEscortOutfits(contract.outfits) ?? {};
    }
    return cloneEscortOutfits(shipData?.outfits) ?? {};
}

function outfitsRecordsEqual(
    a: Readonly<Record<string, number>> | undefined,
    b: Readonly<Record<string, number>> | undefined,
): boolean {
    if (a === b) return true;
    if (!a || !b) return false;
    const keysA = Object.keys(a);
    const keysB = Object.keys(b);
    if (keysA.length !== keysB.length) return false;
    for (const k of keysA) {
        if (a[k] !== b[k]) return false;
    }
    return true;
}

export function cloneEscorts(
    escorts: readonly EscortContract[] | undefined,
): EscortContract[] {
    if (!escorts || escorts.length === 0) {
        return [];
    }
    return escorts.map(contract => ({
        id: contract.id,
        shipId: contract.shipId,
        dailyPay: Math.max(0, Math.floor(contract.dailyPay)),
        ...(contract.outfits !== undefined ? { outfits: cloneEscortOutfits(contract.outfits) } : {}),
        ...(contract.shield !== undefined && Number.isFinite(contract.shield) ? { shield: Math.max(0, contract.shield) } : {}),
        ...(contract.armor !== undefined && Number.isFinite(contract.armor) ? { armor: Math.max(0, contract.armor) } : {}),
        ...(contract.ionization !== undefined && Number.isFinite(contract.ionization) ? { ionization: Math.max(0, contract.ionization) } : {}),
        ...(contract.maxShield !== undefined && Number.isFinite(contract.maxShield) ? { maxShield: Math.max(0, contract.maxShield) } : {}),
        ...(contract.maxArmor !== undefined && Number.isFinite(contract.maxArmor) ? { maxArmor: Math.max(0, contract.maxArmor) } : {}),
        ...(contract.shipName !== undefined ? { shipName: contract.shipName } : {}),
        ...(contract.dockedAtPlanetId !== undefined ? { dockedAtPlanetId: contract.dockedAtPlanetId } : {}),
        ...(contract.dockedAtMs !== undefined && Number.isFinite(contract.dockedAtMs) ? { dockedAtMs: Math.max(0, contract.dockedAtMs) } : {}),
        ...(contract.owned !== undefined ? { owned: contract.owned } : {}),
    }));
}

export function escortsEqual(
    a: readonly EscortContract[] | undefined,
    b: readonly EscortContract[] | undefined,
): boolean {
    const left = a ?? [];
    const right = b ?? [];
    if (left.length !== right.length) {
        return false;
    }
    for (let i = 0; i < left.length; i++) {
        const l = left[i]!;
        const r = right[i]!;
        if (
            l.id !== r.id
            || !sameResourceId(l.shipId, r.shipId)
            || l.dailyPay !== r.dailyPay
            || l.owned !== r.owned
            || l.shipName !== r.shipName
            || l.dockedAtPlanetId !== r.dockedAtPlanetId
            || l.dockedAtMs !== r.dockedAtMs
            || l.shield !== r.shield
            || l.armor !== r.armor
            || l.ionization !== r.ionization
            || l.maxShield !== r.maxShield
            || l.maxArmor !== r.maxArmor
            || !outfitsRecordsEqual(l.outfits, r.outfits)
        ) {
            return false;
        }
    }
    return true;
}

/**
 * Apply normal Spaceport gradual docking repair (25%/s shield & armor, 50%/s ion decay —
 * NO free instant full heals!) to an escort contract using its persisted health and `dockedAtMs`.
 */
export function applyEscortGradualRepair(
    contract: EscortContract,
    maxShieldFallback: number,
    maxArmorFallback: number,
    elapsedSec: number,
): boolean {
    const maxShield = Math.max(0, contract.maxShield ?? maxShieldFallback);
    const maxArmor = Math.max(0, contract.maxArmor ?? maxArmorFallback);
    const hasTrackedDamage = (contract.shield !== undefined && contract.shield < maxShield - 1e-6)
        || (contract.armor !== undefined && contract.armor < maxArmor - 1e-6)
        || (contract.ionization !== undefined && contract.ionization > 1e-6);
    if (!hasTrackedDamage) {
        if (contract.maxShield === undefined && maxShield > 0) contract.maxShield = maxShield;
        if (contract.maxArmor === undefined && maxArmor > 0) contract.maxArmor = maxArmor;
        return true;
    }
    const repaired = computeLandedRepairedHealth({
        shield: contract.shield ?? maxShield,
        maxShield,
        armor: contract.armor ?? maxArmor,
        maxArmor,
        ionization: contract.ionization ?? 0,
        maxIonization: 100,
        elapsedSec: Math.max(0, elapsedSec),
    });
    contract.shield = repaired.shield;
    contract.armor = repaired.armor;
    contract.ionization = repaired.ionization;
    contract.maxShield = maxShield;
    contract.maxArmor = maxArmor;
    return repaired.complete;
}

export type CargoBearingShip = {
    readonly cargoCapacity?: number;
    readonly physics?: { readonly freeCargo?: number };
};

export type CargoModifyingOutfit = {
    readonly physics?: { readonly freeCargo?: number };
};

export function shipBaseCargoCapacity(ship: CargoBearingShip | undefined): number {
    if (!ship) {
        return 0;
    }
    const raw = ship.cargoCapacity ?? ship.physics?.freeCargo ?? 0;
    return Number.isFinite(raw) ? Math.max(0, Math.floor(raw)) : 0;
}

/**
 * Extract stored `OutfitsStateComponent` entries from an encoded ship ONLY when
 * its encoded `Ship` hull matches `expectedShipId`. Prevents pairing stale
 * outfits from a previous hull after a ship swap + reload.
 */
export function extractMatchingStoredOutfits(
    storedShip: EncodedEntity | undefined,
    expectedShipId: string,
): Array<[string, number]> | undefined {
    if (!storedShip || !Array.isArray(storedShip.components)) {
        return undefined;
    }
    const shipComp = storedShip.components.find(([name]) => name === 'Ship')?.[1];
    const storedHullId = typeof shipComp === 'object' && shipComp !== null && 'id' in shipComp
        && typeof (shipComp as { id?: unknown }).id === 'string'
        ? (shipComp as { id: string }).id
        : undefined;
    if (storedHullId !== undefined && !sameResourceId(storedHullId, expectedShipId)) {
        return undefined;
    }
    const encoded = storedShip.components.find(([name]) => name === 'OutfitsStateComponent')?.[1];
    if (!Array.isArray(encoded)) {
        return undefined;
    }
    const entries: Array<[string, number]> = [];
    for (const entry of encoded) {
        if (
            Array.isArray(entry)
            && typeof entry[0] === 'string'
            && typeof entry[1]?.count === 'number'
            && Number.isSafeInteger(entry[1].count)
            && entry[1].count >= 0
        ) {
            entries.push([entry[0], entry[1].count]);
        }
    }
    return entries;
}

/**
 * Sum cargo hold capacities of all active hired/captured escorts synchronously
 * using a cached/preloaded ship lookup. Returns `complete: false` if any
 * escort ship definition was not yet cached so callers can avoid clobbering
 * an already-known cargo capacity during cold cache ticks.
 */
export function computeEscortCargoSync(
    escorts: readonly EscortContract[] | undefined,
    resolveShip: (shipId: string) => CargoBearingShip | undefined,
): { total: number; complete: boolean } {
    if (!escorts || escorts.length === 0) {
        return { total: 0, complete: true };
    }
    let total = 0;
    let complete = true;
    for (const contract of escorts) {
        const ship = resolveShip(contract.shipId);
        if (!ship) {
            complete = false;
            continue;
        }
        total += shipBaseCargoCapacity(ship);
    }
    return { total, complete };
}

/**
 * Compute total fleet cargo capacity synchronously:
 * flagship base hull + flagship outfit cargo expansions + active escorts' hulls.
 */
export function computeFleetCargoCapacitySync(
    hull: CargoBearingShip,
    outfits: Iterable<readonly [string, number]>,
    escorts: readonly EscortContract[] | undefined,
    resolveOutfit: (outfitId: string) => CargoModifyingOutfit | undefined,
    resolveShip: (shipId: string) => CargoBearingShip | undefined,
): { total: number; complete: boolean } {
    let total = shipBaseCargoCapacity(hull);
    let complete = true;
    for (const [id, count] of outfits) {
        if (!Number.isFinite(count) || count <= 0) continue;
        const outfit = resolveOutfit(id);
        if (!outfit) {
            complete = false;
            continue;
        }
        const freeCargo = outfit.physics?.freeCargo;
        if (typeof freeCargo === 'number' && Number.isFinite(freeCargo)) {
            total += freeCargo * Math.floor(count);
        }
    }
    const escortCargo = computeEscortCargoSync(escorts, resolveShip);
    total += escortCargo.total;
    return {
        total: Math.max(0, Math.floor(total)),
        complete: complete && escortCargo.complete,
    };
}

/**
 * Async canonical fleet cargo capacity calculation loading any uncached outfit
 * or escort ship catalog entries from `gameData`.
 */
export async function loadFleetCargoCapacity(
    hull: CargoBearingShip,
    outfits: Iterable<readonly [string, number]>,
    escorts: readonly EscortContract[] | undefined,
    gameData: Pick<GameDataInterface, 'data'>,
): Promise<number> {
    let total = shipBaseCargoCapacity(hull);
    const outfitEntries = [...outfits].filter(([, count]) => Number.isFinite(count) && count > 0);
    const escortList = escorts ?? [];
    const [loadedOutfits, loadedEscorts] = await Promise.all([
        Promise.all(outfitEntries.map(async ([id, count]) => {
            try {
                const outfit = await gameData.data.Outfit.get(id);
                return [outfit, Math.floor(count)] as const;
            } catch {
                return undefined;
            }
        })),
        Promise.all(escortList.map(async contract => {
            try {
                return await gameData.data.Ship.get(contract.shipId);
            } catch {
                return undefined;
            }
        })),
    ]);
    for (const entry of loadedOutfits) {
        if (!entry) continue;
        const [outfit, count] = entry;
        const freeCargo = outfit.physics?.freeCargo;
        if (typeof freeCargo === 'number' && Number.isFinite(freeCargo)) {
            total += freeCargo * count;
        }
    }
    for (const escortShip of loadedEscorts) {
        if (!escortShip) continue;
        total += shipBaseCargoCapacity(escortShip);
    }
    return Math.max(0, Math.floor(total));
}

/**
 * When an escort is destroyed and total cargo now exceeds remaining fleet
 * capacity, jettison/lose excess non-mission cargo (preserving mission cargo)
 * down to `maxCapacity`, matching EV Nova's escort-hold loss rules.
 */
export function trimExcessNonMissionCargo(
    holds: readonly CargoHold[],
    maxCapacity: number,
): { holds: CargoHold[]; trimmedTons: number } {
    const cap = Math.max(0, Math.floor(maxCapacity));
    const cloned = holds.map(h => ({ ...h }));
    let totalUsed = 0;
    for (const hold of cloned) {
        totalUsed += Math.max(0, Math.floor(hold.tons));
    }
    let excess = totalUsed - cap;
    if (excess <= 0) {
        return { holds: cloned, trimmedTons: 0 };
    }
    let trimmedTons = 0;
    for (let i = cloned.length - 1; i >= 0 && excess > 0; i--) {
        const hold = cloned[i]!;
        if (hold.isMissionCargo) {
            continue;
        }
        const removable = Math.min(Math.max(0, Math.floor(hold.tons)), excess);
        if (removable <= 0) continue;
        hold.tons -= removable;
        excess -= removable;
        trimmedTons += removable;
        if (hold.tons <= 0) {
            cloned.splice(i, 1);
        }
    }
    return { holds: cloned, trimmedTons };
}

function isBarPlanetCompatibleShip(
    ship: ShipData,
    planet: PlanetData | undefined,
    hasRequiredTechnologyFn: (itemTechLevel: number, planet: PlanetData) => boolean,
): boolean {
    if (!planet) {
        return true;
    }
    if (hasRequiredTechnologyFn(ship.techLevel, planet)) {
        return true;
    }
    if (planet.techLevel !== undefined && ship.techLevel >= 0 && ship.techLevel <= planet.techLevel + 2) {
        return true;
    }
    return false;
}

function isBarGovernmentCompatibleShip(ship: ShipData, planet: PlanetData | undefined): boolean {
    if (!planet || planet.government === undefined || planet.government < 0) {
        return true;
    }
    return ship.inherentGovt === planet.government || ship.inherentGovt < 0;
}

function barEscortHashRank(seed: string): number {
    let hash = 2166136261;
    for (let i = 0; i < seed.length; i++) {
        hash ^= seed.charCodeAt(i);
        hash = Math.imul(hash, 16777619);
    }
    return hash >>> 0;
}

/**
 * Deterministic Bar escort ship selection shared between client Bar UI
 * (`bar_escorts.ts`) and server `CombatLedger` (`hire_escort`), ensuring
 * 100% offer/price/eligibility parity across Story, Conquest, and Sol FFA.
 */
export async function selectBarEscortShips(
    gameData: GameDataInterface,
    planetId: string,
    playerState?: Pick<PlayerState, 'gameDate' | 'gameMode'>,
    maxCandidates = MAX_BAR_ESCORT_CANDIDATES,
    planetOverride?: PlanetData,
): Promise<ShipData[]> {
    // Load availability_core lazily so escort_terms can be imported statically
    // by combat_resources without creating an outfit/provider initialization cycle.
    const { hasRequiredTechnology } = await import('./availability_core');
    const [rawPlanet, ids] = await Promise.all([
        planetOverride ? Promise.resolve(planetOverride) : gameData.data.Planet.get(planetId).catch(() => undefined),
        gameData.ids,
    ]);
    const planet = rawPlanet && playerState && isFfaMegaMode(playerState)
        ? applyMegaHubPlanetOverrides(rawPlanet)
        : rawPlanet;
    const isConquest = isArenaMode(playerState);
    const shipIds = ids.Ship.filter(id => {
        if (id.startsWith('debug:')) return false;
        if (!isConquest && id.startsWith('conquest:')) return false;
        return true;
    });

    const loaded = await Promise.all(
        shipIds.map(id => gameData.data.Ship.get(id).catch(() => undefined)),
    );
    const validShips = loaded.filter((ship): ship is ShipData =>
        Boolean(ship && ship.cost > 0 && (ship.displayWeight > 0 || ship.hireRandom > 0)),
    );
    if (validShips.length === 0) {
        return [];
    }

    const gameDate = Math.floor(playerState?.gameDate ?? 0);
    const localTech = validShips.filter(s => isBarPlanetCompatibleShip(s, planet, hasRequiredTechnology));
    const localPool = localTech.length > 0 ? localTech : validShips;
    const localGovt = localPool.filter(s => isBarGovernmentCompatibleShip(s, planet));
    const preferredPool = localGovt.length > 0 ? localGovt : localPool;

    // 1. Authentic daily shïp/HireRandom offers from local government & tech pool
    const hireablePool = preferredPool.filter(s => s.hireRandom > 0);
    const dailyOffers = hireablePool.filter(ship => {
        const chance = Math.max(0, Math.min(100, Math.floor(ship.hireRandom)));
        const sample = fnv1aPercent(`${planetId}:${gameDate}:${ship.id}`);
        return chance > 0 && sample >= 0 && sample < chance;
    });

    // 2. Deterministic supplemental picks if daily roll yielded few ships
    const chosen: ShipData[] = [];
    const seen = new Set<string>();
    const addUnique = (ship: ShipData) => {
        if (seen.has(ship.id) || chosen.length >= maxCandidates) return;
        seen.add(ship.id);
        chosen.push(ship);
    };

    const sortedDaily = [...dailyOffers].sort((a, b) => a.cost - b.cost);
    for (const ship of sortedDaily) {
        addUnique(ship);
    }

    if (chosen.length < Math.min(4, maxCandidates)) {
        const supplementalSource = (hireablePool.length > 0 ? hireablePool : preferredPool)
            .filter(s => !seen.has(s.id))
            .sort((a, b) =>
                barEscortHashRank(`${planetId}:${gameDate}:${a.id}`)
                - barEscortHashRank(`${planetId}:${gameDate}:${b.id}`),
            );
        for (const ship of supplementalSource) {
            addUnique(ship);
            if (chosen.length >= Math.min(4, maxCandidates)) break;
        }
    }

    chosen.sort((a, b) => a.cost - b.cost);
    return chosen;
}
