import * as t from 'io-ts';
import type { AsteroidData } from 'novadatainterface/AsteroidData';
import { Component } from 'nova_ecs/component';
import { Position } from 'nova_ecs/datatypes/position';
import { Vector } from 'nova_ecs/datatypes/vector';
import { CONQUEST_FRONTIER_SYSTEM } from './conquest_config';
import {
    ConquestCargoRarity,
    ConquestCargoRarityCodec,
    conquestCargoRarity,
    rollConquestAsteroidCommodity,
} from './conquest_cargo';
import { megaSystemBeltRingForRadius } from './mega_system_layout';
import { isArenaRealmMode, RealmGameMode } from './realm';

export const AsteroidType = t.intersection([
    t.type({
        id: t.string,
        /** Signed tumble rate in radians per second. */
        spin: t.number,
    }),
    t.partial({
        /** True for fast-moving icy comets that drop rich rare cargo without fragmenting. */
        isComet: t.boolean,
        /** True for solar-slingshot cluster asteroids curved by central star gravity. */
        isSwarm: t.boolean,
        /** Pre-rolled Arena/Conquest commodity dropped when shattered. */
        commodity: t.string,
        /** Pre-rolled Arena/Conquest rarity tier governing mass, HP, HUD, and drops. */
        rarity: ConquestCargoRarityCodec,
        /** True for child fragment rocks split off from a parent asteroid. */
        isFragment: t.boolean,
    }),
]);
export type AsteroidType = t.TypeOf<typeof AsteroidType>;
export const AsteroidComponent = new Component<AsteroidType>('Asteroid');

export const AsteroidDataComponent =
    new Component<AsteroidData>('AsteroidData');

/**
 * Server-only, non-replicated record of the most recent weapon/blast hit on an
 * asteroid or comet. Consumed by `AsteroidDestroyedSystem` so shattering
 * fragments and ore inherit realistic crack energy and blow-through direction.
 */
export interface LastAsteroidImpact {
    impact: number;
    damage: number;
    dirX: number;
    dirY: number;
    fromExplosion: boolean;
}

export const LastAsteroidImpactComponent =
    new Component<LastAsteroidImpact>('LastAsteroidImpactComponent');

export interface AsteroidPhysicsInput {
    readonly id: string;
    readonly isComet?: boolean;
    readonly isSwarm?: boolean;
    readonly isFragment?: boolean;
    readonly rarity?: ConquestCargoRarity;
    readonly commodity?: string;
}

export interface BBoxHullLike {
    readonly localBbox?: {
        readonly minX: number;
        readonly minY: number;
        readonly maxX: number;
        readonly maxY: number;
    };
    readonly bbox: {
        readonly minX: number;
        readonly minY: number;
        readonly maxX: number;
        readonly maxY: number;
    };
}

export interface ChildKinematics {
    position: Position;
    velocity: Vector;
}

export interface ShatterKinematicsOptions {
    parentPosition: { readonly x: number; readonly y: number };
    parentVelocity: { readonly x: number; readonly y: number };
    count: number;
    lastImpact?: LastAsteroidImpact;
    isComet?: boolean;
    /** True in Arena/Conquest/FFA Mega (10–14u offset); false in Story (exact parent origin). */
    applyOffset?: boolean;
    rng?: () => number;
}

/** Fallback radii for retail 4-size röid families (`(id - 128) % 4`: small..huge). */
const FAMILY_FALLBACK_RADII = [15, 23, 32, 42] as const;
const DEFAULT_FALLBACK_RADIUS = 24;
const MIN_HULL_RADIUS = 8;
const MAX_HULL_RADIUS = 120;

const RARITY_DENSITY_MULTIPLIER: Readonly<Record<ConquestCargoRarity, number>> = {
    common: 1.0,
    industrial: 1.35,
    rare: 1.9,
    jackpot: 2.6,
};

const RARITY_ARENA_HP_MULTIPLIER: Readonly<Record<ConquestCargoRarity, number>> = {
    common: 1.0,
    industrial: 1.65,
    rare: 3.2,
    jackpot: 5.2,
};

const RARITY_ARENA_HP_FLOOR: Readonly<Record<ConquestCargoRarity, number>> = {
    common: 95,
    industrial: 240,
    rare: 560,
    jackpot: 1_100,
};

const FRAGMENT_HP_FLOOR_SCALE = 0.55;

const RARE_COMET_COMMODITIES = [
    'Metallic Hydrogen',
    'Helium-3 Isotope',
    'Platinum-Group Metals',
] as const;

const JACKPOT_COMET_COMMODITIES = [
    'Superconducting Lattice',
    'Exotic Matter',
] as const;

function parseNumericRoidId(id: string | undefined): number | undefined {
    if (!id) {
        return undefined;
    }
    const colon = id.lastIndexOf(':');
    const suffix = colon >= 0 ? id.slice(colon + 1) : id;
    if (!/^\d+$/.test(suffix)) {
        return undefined;
    }
    const parsed = Number.parseInt(suffix, 10);
    return Number.isFinite(parsed) && parsed >= 128 ? parsed : undefined;
}

/** Clamps a 2D vector's magnitude to `maxMag` while preserving direction. */
export function clampVectorMagnitude(
    vx: number,
    vy: number,
    maxMag: number,
): [number, number] {
    const safeX = Number.isFinite(vx) ? vx : 0;
    const safeY = Number.isFinite(vy) ? vy : 0;
    if (!Number.isFinite(maxMag) || maxMag <= 0) {
        return [0, 0];
    }
    const magSq = safeX * safeX + safeY * safeY;
    if (magSq <= maxMag * maxMag) {
        return [safeX, safeY];
    }
    const scale = maxMag / Math.sqrt(magSq);
    return [safeX * scale, safeY * scale];
}

/**
 * Resolves the effective rarity tier of an asteroid/comet from its pre-rolled
 * metadata or retail yield fallback.
 */
export function resolveAsteroidRarity(
    asteroid: Pick<AsteroidPhysicsInput, 'rarity' | 'commodity' | 'isComet'>,
    data?: Pick<AsteroidData, 'yield'>,
): ConquestCargoRarity {
    if (asteroid.rarity) {
        return asteroid.rarity;
    }
    if (asteroid.commodity) {
        return conquestCargoRarity(asteroid.commodity);
    }
    if (asteroid.isComet) {
        return 'rare';
    }
    if (data?.yield?.commodity) {
        return conquestCargoRarity(data.yield.commodity);
    }
    return 'common';
}

/**
 * Derives an asteroid's physical collision radius directly from its actual
 * `HitboxHullComponent` bounding box, falling back to the retail 4-size family
 * slot `(numericRoidId - 128) % 4` when the hull is unavailable.
 * Never reads `data.sizeClass` (retail `RoidResource` offset 20 is `ExplodeType`).
 */
export function resolveAsteroidRadius(
    asteroidId: string | undefined,
    hull?: BBoxHullLike,
): number {
    if (hull) {
        const box = hull.localBbox ?? hull.bbox;
        const halfW = (box.maxX - box.minX) * 0.5;
        const halfH = (box.maxY - box.minY) * 0.5;
        if (
            Number.isFinite(halfW)
            && Number.isFinite(halfH)
            && halfW >= 0
            && halfH >= 0
            && (halfW > 0 || halfH > 0)
        ) {
            return Math.max(
                MIN_HULL_RADIUS,
                Math.min(MAX_HULL_RADIUS, (halfW + halfH) * 0.5),
            );
        }
    }
    const numericId = parseNumericRoidId(asteroidId);
    if (numericId !== undefined) {
        const familySlot = (numericId - 128) % 4;
        return FAMILY_FALLBACK_RADII[familySlot] ?? DEFAULT_FALLBACK_RADIUS;
    }
    return DEFAULT_FALLBACK_RADIUS;
}

/**
 * Computes physical mass for an asteroid or comet from collision geometry,
 * retail `data.mass`, rarity density, and body class (fragment / swarm / comet).
 */
export function computeAsteroidMass(
    asteroid: AsteroidPhysicsInput,
    data?: Pick<AsteroidData, 'mass' | 'yield'>,
    hull?: BBoxHullLike,
): number {
    const radius = resolveAsteroidRadius(asteroid.id, hull);
    const geoMass = 140 * Math.pow(radius / DEFAULT_FALLBACK_RADIUS, 2.2);
    const dataMass = data && Number.isFinite(data.mass) && data.mass > 0
        ? data.mass * 1.5
        : 0;
    const rarity = resolveAsteroidRarity(asteroid, data);
    const densityMult = RARITY_DENSITY_MULTIPLIER[rarity];

    let mass = Math.max(95, geoMass, dataMass) * densityMult;
    if (asteroid.isFragment) {
        mass *= 0.65;
    }
    if (asteroid.isComet) {
        const cometFloor = rarity === 'jackpot' ? 2_200 : 1_500;
        mass = Math.max(cometFloor, mass * 3.8);
    } else {
        if (asteroid.isSwarm) {
            mass = Math.max(600, mass * 1.5);
        }
        if (!asteroid.isFragment) {
            if (rarity === 'jackpot') {
                mass = Math.max(1_000, mass);
            } else if (rarity === 'rare') {
                mass = Math.max(650, mass);
            }
        }
    }
    return Math.max(60, Math.round(mass));
}

function isRetailRareStoryAsteroid(
    data: Pick<AsteroidData, 'name' | 'yield'>,
    asteroid: Pick<AsteroidPhysicsInput, 'rarity' | 'commodity'>,
): boolean {
    if (asteroid.rarity === 'rare' || asteroid.rarity === 'jackpot') {
        return true;
    }
    const commodity = asteroid.commodity ?? data.yield?.commodity;
    if (commodity) {
        const rarity = conquestCargoRarity(commodity);
        if (rarity === 'rare' || rarity === 'jackpot') {
            return true;
        }
    }
    if (data.name && /\b(crystal|opal)\b/i.test(data.name)) {
        return true;
    }
    return false;
}

/**
 * Computes authoritative max Armor HP for an asteroid or comet, scaled by
 * realm mode, rarity tier, and body class (fragment / swarm / rare comet /
 * exotic comet).
 */
export function computeAsteroidMaxArmor(
    data: Pick<AsteroidData, 'strength' | 'name' | 'yield'>,
    asteroid: AsteroidPhysicsInput,
    realmMode?: RealmGameMode,
): number {
    const rawStrength = Number.isFinite(data.strength) && data.strength > 0
        ? data.strength
        : 100;

    if (!isArenaRealmMode(realmMode)) {
        const mult = isRetailRareStoryAsteroid(data, asteroid) ? 2.2 : 1.35;
        return Math.max(1, Math.round(rawStrength * mult));
    }

    const baseHp = asteroid.isFragment
        ? Math.max(60, Math.round(rawStrength * 0.9))
        : Math.max(95, Math.round(rawStrength * 1.45));
    const rarity = resolveAsteroidRarity(asteroid, data);
    const rarityMult = RARITY_ARENA_HP_MULTIPLIER[rarity];
    const rawFloor = RARITY_ARENA_HP_FLOOR[rarity];
    const rarityFloor = asteroid.isFragment
        ? Math.max(60, Math.round(rawFloor * FRAGMENT_HP_FLOOR_SCALE))
        : rawFloor;

    let hp = Math.max(rarityFloor, Math.round(baseHp * rarityMult));
    if (asteroid.isComet) {
        hp = rarity === 'jackpot'
            ? Math.max(2_400, Math.round(hp * 2.0))
            : Math.max(1_450, Math.round(hp * 1.8));
    } else if (asteroid.isSwarm) {
        hp = Math.max(480, Math.round(hp * 1.35));
    }
    return hp;
}

/**
 * Normalizes the finishing blow's kinetic impact, damage, and explosion flag
 * into a `[0, 1]` fracture energy scalar used to pace fragment/ore ejection.
 */
export function computeCrackEnergy(lastImpact?: LastAsteroidImpact): number {
    if (!lastImpact) {
        return 0;
    }
    const impactTerm = Number.isFinite(lastImpact.impact)
        ? Math.abs(lastImpact.impact) / 120
        : 0;
    const damageTerm = Number.isFinite(lastImpact.damage)
        ? Math.max(0, lastImpact.damage) / 150
        : 0;
    const explosionBonus = lastImpact.fromExplosion ? 0.25 : 0;
    return Math.max(0, Math.min(1, Math.max(impactTerm, damageTerm) + explosionBonus));
}

function computeShatterKinematics(
    options: ShatterKinematicsOptions,
    params: {
        parentVelScale: number;
        parentVelCap: number;
        sepBase: number;
        sepEnergySlope: number;
        maxRelSpeed: number;
    },
): ChildKinematics[] {
    const count = Math.max(0, Math.floor(options.count));
    if (count === 0) {
        return [];
    }
    const rng = options.rng ?? Math.random;
    const energy = computeCrackEnergy(options.lastImpact);
    const [inhX, inhY] = clampVectorMagnitude(
        options.parentVelocity.x * params.parentVelScale,
        options.parentVelocity.y * params.parentVelScale,
        params.parentVelCap,
    );

    let blowX = 0;
    let blowY = 0;
    if (options.lastImpact && energy > 0) {
        const dx = options.lastImpact.dirX;
        const dy = options.lastImpact.dirY;
        const dirLenSq = dx * dx + dy * dy;
        if (Number.isFinite(dirLenSq) && dirLenSq > 1e-6) {
            const invLen = 1 / Math.sqrt(dirLenSq);
            const sign = options.lastImpact.impact < 0 ? -1 : 1;
            const blowMag = (3 + 9 * energy) * (options.isComet ? 0.45 : 1.0);
            blowX = dx * invLen * sign * blowMag;
            blowY = dy * invLen * sign * blowMag;
        }
    }

    const basePhase = rng() * Math.PI * 2;
    const results: ChildKinematics[] = [];
    for (let i = 0; i < count; i++) {
        const angle = basePhase
            + (i / count) * Math.PI * 2
            + (rng() * 2 - 1) * 0.28;
        const jitterScale = 0.85 + rng() * 0.30;
        const sepSpeed = (params.sepBase + params.sepEnergySlope * energy) * jitterScale;
        const rawRelX = Math.cos(angle) * sepSpeed + blowX;
        const rawRelY = Math.sin(angle) * sepSpeed + blowY;
        const [relX, relY] = clampVectorMagnitude(rawRelX, rawRelY, params.maxRelSpeed);

        const offsetDist = options.applyOffset ? (10 + rng() * 4) : 0;
        const position = new Position(
            options.parentPosition.x + Math.cos(angle) * offsetDist,
            options.parentPosition.y + Math.sin(angle) * offsetDist,
        );
        const velocity = new Vector(inhX + relX, inhY + relY);
        results.push({ position, velocity });
    }
    return results;
}

/**
 * Computes calm, momentum-inheriting fragment spawn positions and velocities
 * bounded to a max relative separation speed of `44 u/s`.
 */
export function computeFragmentKinematics(
    options: ShatterKinematicsOptions,
): ChildKinematics[] {
    return computeShatterKinematics(options, {
        parentVelScale: 0.70,
        parentVelCap: 75,
        sepBase: 14,
        sepEnergySlope: 20,
        maxRelSpeed: 44,
    });
}

/**
 * Computes calm, momentum-inheriting ore chunk spawn positions and velocities
 * bounded to a max relative separation speed of `34 u/s`.
 */
export function computeOreKinematics(
    options: ShatterKinematicsOptions,
): ChildKinematics[] {
    const isComet = Boolean(options.isComet);
    return computeShatterKinematics(options, {
        parentVelScale: isComet ? 0.40 : 0.55,
        parentVelCap: isComet ? 68 : 55,
        sepBase: 10,
        sepEnergySlope: 16,
        maxRelSpeed: 34,
    });
}

/**
 * Rolls comet cargo (~65% Rare comet / ~35% Jackpot Exotic comet).
 */
export function rollCometAsteroidCargo(
    rng: () => number = Math.random,
): { commodity: string; rarity: 'rare' | 'jackpot' } {
    if (rng() < 0.65) {
        const idx = Math.min(
            RARE_COMET_COMMODITIES.length - 1,
            Math.floor(rng() * RARE_COMET_COMMODITIES.length),
        );
        return {
            commodity: RARE_COMET_COMMODITIES[idx]!,
            rarity: 'rare',
        };
    }
    const commodity = rng() < 0.6
        ? JACKPOT_COMET_COMMODITIES[0]
        : JACKPOT_COMET_COMMODITIES[1];
    return {
        commodity,
        rarity: 'jackpot',
    };
}

/**
 * Pre-rolls material commodity and rarity for Arena / Conquest / FFA Mega
 * asteroids, slingshot swarm rocks, and comets at spawn or recycle time.
 */
export function rollArenaAsteroidCargo(options: {
    rawYieldCommodity?: string;
    systemId?: string;
    isMega?: boolean;
    isComet?: boolean;
    isSwarm?: boolean;
    position?: { readonly x: number; readonly y: number };
    rng?: () => number;
}): { commodity: string; rarity: ConquestCargoRarity } {
    const rng = options.rng ?? Math.random;
    if (options.isComet) {
        return rollCometAsteroidCargo(rng);
    }
    let effectiveDropSystemId = options.systemId;
    if (options.isSwarm) {
        effectiveDropSystemId = CONQUEST_FRONTIER_SYSTEM;
    } else if (options.isMega && options.position) {
        const ring = megaSystemBeltRingForRadius(
            Math.hypot(options.position.x, options.position.y),
        );
        if (ring === 'inner_rare' || (ring === 'mid_industrial' && rng() < 0.35)) {
            effectiveDropSystemId = CONQUEST_FRONTIER_SYSTEM;
        }
    }
    return rollConquestAsteroidCommodity(
        options.rawYieldCommodity,
        effectiveDropSystemId,
        rng,
    );
}

/**
 * Selects the top-half asteroid types by combined `strength` and `mass` so
 * streaking comets prefer bulky, substantial `röid` hulls.
 */
export function selectTopHalfCometTypes<T extends { readonly strength: number; readonly mass: number }>(
    types: readonly T[],
): T[] {
    if (types.length <= 1) {
        return [...types];
    }
    const sorted = [...types].sort((a, b) =>
        (b.strength + b.mass) - (a.strength + a.mass),
    );
    const keepCount = Math.max(1, Math.ceil(sorted.length / 2));
    return sorted.slice(0, keepCount);
}
