/**
 * Jump fuel.
 *
 * Retail stores fuel in units and spends 100 of them per hyperspace jump, so
 * a ship's `Fuel` field of 300 is three jumps. The pilot-facing wording is
 * whole jumps, which is why the status bar counts jumps rather than units.
 */

/** Units of fuel one hyperspace jump costs. */
export const FUEL_PER_JUMP = 100;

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
    if (missing === 0) {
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
    if (missing <= 0) {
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
