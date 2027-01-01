/**
 * Jump fuel.
 *
 * Retail stores fuel in units and spends 100 of them per hyperspace jump, so
 * a ship's `Fuel` field of 300 is three jumps. The pilot-facing wording is
 * whole jumps, which is why the status bar counts jumps rather than units.
 */

/** Units of fuel one hyperspace jump costs. */
export const FUEL_PER_JUMP = 100;

/** Floating-point tolerance when checking whether a tank is already full. */
export const FUEL_FULL_EPSILON = 1e-6;

/** Retail's refusal message, from `STR#` 2002. */
export const INSUFFICIENT_FUEL_MESSAGE =
    'Insufficient energy for hyperspace jump.';

export interface FuelGauge {
    fuel: number;
    capacity: number;
}

export interface FuelJumpBlocks {
    /** Blocks the tank can hold, one per jump. */
    total: number;
    /** Whole jumps available. */
    full: number;
    /** Fraction of the next jump that is fuelled, 0 to 1. */
    partial: number;
}

/**
 * Split a tank into the blocks retail draws on the status bar.
 */
export function fuelJumpBlocks(gauge: FuelGauge): FuelJumpBlocks {
    const capacity = Math.max(0, gauge.capacity);
    const total = Math.floor(capacity / FUEL_PER_JUMP);
    const fuel = clampFuel(gauge.fuel, capacity);
    const full = Math.min(total, Math.floor(fuel / FUEL_PER_JUMP));
    const remainder = fuel - full * FUEL_PER_JUMP;
    return {
        total,
        full,
        partial: full >= total ? 0 : remainder / FUEL_PER_JUMP,
    };
}

export function jumpsFromFuel(fuel: number): number {
    if (!Number.isFinite(fuel) || fuel <= 0) {
        return 0;
    }
    return Math.floor(fuel / FUEL_PER_JUMP);
}

export function canJump(fuel: number): boolean {
    return fuel >= FUEL_PER_JUMP;
}

export function spendJumpFuel(fuel: number): number {
    return Math.max(0, fuel - FUEL_PER_JUMP);
}

/**
 * Fuel is capped by the ship's tank. A pilot who downgrades to a smaller
 * hull loses the fuel that no longer fits rather than keeping a phantom
 * reserve.
 */
export function clampFuel(fuel: number, capacity: number): number {
    const tank = Math.max(0, capacity);
    if (!Number.isFinite(fuel) || fuel <= 0) {
        return 0;
    }
    return Math.min(fuel, tank);
}

/**
 * Whether a stellar is inhabited (`inhabited !== false` and `spöb` Flags
 * 0x0020 unset). Shared across spaceport services, refuelling, and repairs.
 */
export function isInhabitedStellar(
    planet: { readonly inhabited?: boolean; readonly flags?: number },
): boolean {
    if (planet.inhabited === false) {
        return false;
    }
    if (planet.flags !== undefined && (planet.flags & 0x20) !== 0) {
        return false;
    }
    return true;
}

/**
 * Where a pilot can buy fuel.
 *
 * The Bible describes spöb flag 0x00000020 as "Stellar is uninhabited (no
 * traffic control or refuelling)", so every inhabited stellar sells it and a
 * bare rock does not.
 */
export function refuelsOnLanding(
    planet: { readonly inhabited?: boolean; readonly flags?: number },
): boolean {
    return isInhabitedStellar(planet);
}

/**
 * What a recharge costs: 100 credits per jump, so 1 credit a unit.
 *
 * No retail resource carries this number and the Bible never states it, but
 * the retail landing screen charges 100 credits per jump. The
 * Auto-recharger buys the same recharge automatically on landing rather than
 * discounting it.
 */
export const FUEL_PRICE_PER_JUMP = 100;

/** A part-used jump is charged as a whole one, so the pilot leaves full. */
export function refuelCost(
    fuel: number,
    capacity: number,
    pricePerJump = FUEL_PRICE_PER_JUMP,
): number {
    const missing = Math.max(0, Math.max(0, capacity) - Math.max(0, fuel));
    if (missing <= FUEL_FULL_EPSILON) {
        return 0;
    }
    return Math.ceil(missing / FUEL_PER_JUMP) * pricePerJump;
}

export interface RefuelResult {
    fuel: number;
    credits: number;
    /** Jumps actually bought, so a caller can report what happened. */
    purchased: number;
}

/** Buy as many whole jumps as the pilot's credits stretch to. */
export function buyFuel(
    fuel: number,
    capacity: number,
    credits: number,
    pricePerJump = FUEL_PRICE_PER_JUMP,
): RefuelResult {
    const tank = Math.max(0, capacity);
    const held = clampFuel(fuel, tank);
    const missing = tank - held;
    if (missing <= FUEL_FULL_EPSILON) {
        return { fuel: held, credits, purchased: 0 };
    }
    const wanted = Math.ceil(missing / FUEL_PER_JUMP);
    const affordable = pricePerJump <= 0
        ? wanted
        : Math.min(wanted, Math.floor(Math.max(0, credits) / pricePerJump));
    if (affordable <= 0) {
        return { fuel: held, credits, purchased: 0 };
    }
    return {
        fuel: clampFuel(held + affordable * FUEL_PER_JUMP, tank),
        credits: credits - affordable * pricePerJump,
        purchased: affordable,
    };
}

/**
 * Retail EV Nova innate energy regeneration rates (units/sec = 30 FPS / FuelGen):
 * - Vell-os Dart (#173/#381): FuelGen 6 -> 5.0/s
 * - Vell-os Arrow (#174/#382): FuelGen 4 -> 7.5/s
 * - Vell-os Javelin (#175/#383): FuelGen 2.5 -> 12.0/s
 */
export const VELLOS_FUEL_REGEN_PER_SEC: Readonly<Record<string, number>> = {
    'nova:173': 5,
    'nova:381': 5,
    'nova:174': 7.5,
    'nova:382': 7.5,
    'nova:175': 12,
    'nova:383': 12,
};

export function isVellosHullId(shipId: string | undefined): boolean {
    return shipId !== undefined
        && Object.prototype.hasOwnProperty.call(VELLOS_FUEL_REGEN_PER_SEC, shipId);
}

/**
 * Retail EV Nova Polaris / Nil'kemorya bio-organic hulls (Zephyr, Arachnid,
 * Dragon, Rebel Dragon, Cambrian, Manta, Scarab, Striker, Raven, Sprite,
 * Wraith Child) which use silent bio-gravitic propulsion rather than chemical
 * reaction thrusters.
 */
export const POLARIS_HULL_IDS: ReadonlySet<string> = new Set([
    'nova:158', 'nova:159', 'nova:160', 'nova:161', 'nova:162', 'nova:163',
    'nova:164', 'nova:170', 'nova:180', 'nova:182', 'nova:183', 'nova:186',
    'nova:256', 'nova:257', 'nova:258', 'nova:259', 'nova:260', 'nova:261',
    'nova:262', 'nova:263', 'nova:264', 'nova:265', 'nova:266', 'nova:267',
    'nova:268', 'nova:269', 'nova:270', 'nova:271', 'nova:272', 'nova:273',
    'nova:310', 'nova:311', 'nova:312', 'nova:313', 'nova:316', 'nova:317',
    'nova:318', 'nova:319', 'nova:320', 'nova:321', 'nova:322', 'nova:323',
    'nova:324', 'nova:325', 'nova:326', 'nova:327', 'nova:328', 'nova:329',
    'nova:330', 'nova:347', 'nova:355', 'nova:357', 'nova:375', 'nova:376',
    'nova:394', 'nova:405', 'nova:406', 'nova:407', 'nova:408', 'nova:409',
    'nova:410', 'nova:411',
]);

export function isPolarisHullId(shipId: string | undefined): boolean {
    return shipId !== undefined && POLARIS_HULL_IDS.has(shipId);
}

/**
 * Conventional reaction-mass hulls emit chemical exhaust plumes and RCS puffs;
 * Vell-os psychic projections and Polaris bio-organic hulls do not.
 */
export function usesChemicalExhaust(shipId: string | undefined): boolean {
    return !isVellosHullId(shipId) && !isPolarisHullId(shipId);
}

/**
 * Shared effective fuel/energy capacity across server regen and client HUD:
 * uses the larger of `shipData.fuelCapacity` and outfit-modified `shipPhysics.energy`,
 * falling back to 500 for Vell-os psychic hulls when neither capacity is set.
 */
export function effectiveFuelCapacity(
    shipData: { readonly id?: string; readonly fuelCapacity?: number } | undefined,
    shipPhysics: { readonly energy?: number } | undefined,
    fallbackShipId?: string,
): number {
    const rawShipCap = shipData?.fuelCapacity ?? 0;
    const rawPhysCap = shipPhysics?.energy ?? 0;
    const capacityFromShip = Math.max(
        Number.isFinite(rawShipCap) ? rawShipCap : 0,
        Number.isFinite(rawPhysCap) ? rawPhysCap : 0,
    );
    if (capacityFromShip > 0) {
        return capacityFromShip;
    }
    return isVellosHullId(shipData?.id ?? fallbackShipId) ? 500 : 0;
}

export interface FuelCapacityHull {
    readonly id?: string;
    readonly fuelCapacity?: number;
    readonly cargoCapacity?: number;
    readonly outfits?: Readonly<Record<string, number>>;
    readonly physics?: {
        readonly energy?: number;
        readonly freeMass?: number;
        readonly freeCargo?: number;
    };
}

export interface FuelCapacityOutfit {
    readonly id?: string;
    readonly max?: number;
    readonly physics?: {
        readonly energy?: number;
        readonly freeMass?: number;
    };
}

/**
 * Computes effective fuel/energy capacity from a hull plus its installed
 * outfits, mirroring `applyOutfitPhysics` + `effectiveFuelCapacity`.
 *
 * Uses `hull.fuelCapacity` (with the Vell-os 500 fallback) as the base tank
 * rather than `hull.physics.energy` so mock/test hulls with default physics
 * never inflate a smaller declared `fuelCapacity`. Retail hulls always set
 * `physics.energy === fuelCapacity` in `ShipParse.ts`.
 */
export function computeOutfitFuelCapacity(
    hull: FuelCapacityHull | undefined,
    outfits: Iterable<readonly [FuelCapacityOutfit | undefined, number]>,
    options?: {
        readonly fallbackShipId?: string;
        /**
         * Enforce hull `freeMass` and outfit `max` bounds against untrusted
         * client outfit lists (e.g. Story Co-op requests). Server-authoritative
         * Arena inventories are already validated on purchase.
         */
        readonly enforceMassAndMax?: boolean;
    },
): number {
    const baseCapacity = effectiveFuelCapacity(hull, undefined, options?.fallbackShipId);
    const entries: Array<readonly [FuelCapacityOutfit, number]> = [];
    for (const [outfit, rawCount] of outfits) {
        if (!outfit || !Number.isFinite(rawCount) || rawCount <= 0) {
            continue;
        }
        const floored = Math.floor(rawCount);
        if (floored > 0) {
            entries.push([outfit, floored]);
        }
    }
    let energyDelta = 0;
    if (options?.enforceMassAndMax) {
        const baseFreeMass = Math.max(0, hull?.physics?.freeMass ?? 0);
        const maxCargoExpansion = Math.max(0, hull?.cargoCapacity ?? hull?.physics?.freeCargo ?? 0);
        let expandedMass = 0;
        for (const [outfit, rawCount] of entries) {
            const freeMass = outfit.physics?.freeMass ?? 0;
            if (!(freeMass < 0)) continue;
            const builtIn = Math.max(0, Math.floor((outfit.id ? hull?.outfits?.[outfit.id] : 0) ?? 0));
            const maxAllowed = (outfit.max ?? 0) > 0
                ? Math.max(outfit.max!, builtIn)
                : Math.max(100, builtIn);
            expandedMass += Math.abs(freeMass) * Math.min(rawCount, maxAllowed);
        }
        let remainingFreeMass = baseFreeMass + Math.min(maxCargoExpansion, expandedMass);
        for (const [outfit, rawCount] of entries) {
            const builtIn = Math.max(0, Math.floor((outfit.id ? hull?.outfits?.[outfit.id] : 0) ?? 0));
            const maxAllowed = (outfit.max ?? 0) > 0
                ? Math.max(outfit.max!, builtIn)
                : Math.max(100, builtIn);
            let effectiveCount = Math.min(rawCount, maxAllowed);
            const outfitMass = outfit.physics?.freeMass ?? 0;
            if (outfitMass > 0 && effectiveCount > builtIn) {
                const extraRequested = effectiveCount - builtIn;
                const extraAffordable = Math.max(0, Math.floor(remainingFreeMass / outfitMass));
                const extraGranted = Math.min(extraRequested, extraAffordable);
                remainingFreeMass -= extraGranted * outfitMass;
                effectiveCount = builtIn + extraGranted;
            }
            const energyBonus = outfit.physics?.energy;
            if (typeof energyBonus === 'number' && Number.isFinite(energyBonus)) {
                energyDelta += energyBonus * effectiveCount;
            }
        }
    } else {
        for (const [outfit, rawCount] of entries) {
            const count = (outfit.id?.startsWith('conquest:') && (outfit.max ?? 0) > 0)
                ? Math.min(rawCount, outfit.max!)
                : rawCount;
            const energyBonus = outfit.physics?.energy;
            if (typeof energyBonus === 'number' && Number.isFinite(energyBonus)) {
                energyDelta += energyBonus * count;
            }
        }
    }
    return Math.max(baseCapacity, baseCapacity + energyDelta);
}

/**
 * Retail EV Nova Vell-os ships are pure psychic shield constructs with 0 or 1
 * armor (1 HP only so the engine does not instant-kill on spawn). Hide the HUD
 * armor bar for armorless / unarmored Vell-os hulls unless armor-adding outfits
 * raise `armor.max` above 1.
 */
export function shouldHideArmorBar(
    shipData: { readonly id?: string; readonly physics?: { readonly armor?: number } } | undefined,
    armor: { readonly max: number } | undefined,
): boolean {
    if (armor !== undefined && armor.max <= 1) {
        return true;
    }
    return isVellosHullId(shipData?.id)
        && (shipData?.physics?.armor ?? 0) <= 1
        && (armor === undefined || armor.max <= 1);
}
