import { Position } from 'nova_ecs/datatypes/position';
import { Vector } from 'nova_ecs/datatypes/vector';

/** Single star-centered system used for FFA Mega-System (`ffa_mega`). */
export const MEGA_SYSTEM_ID = 'nova:130';

/** Visual radius of the central star at `(0, 0)`. */
export const MEGA_STAR_RADIUS = 175;
/** Outer edge of the solar corona heat hazard zone around `(0, 0)`. */
export const MEGA_STAR_CORONA_RADIUS = 340;
/** Safe navigation keepout radius that bots steer around `(0, 0)`. */
export const MEGA_STAR_KEEPOUT_RADIUS = 480;
/** Peak solar corona heat damage per second near the star photosphere. */
export const MEGA_STAR_HEAT_DPS = 24;

/** Visible sector perimeter radius; crossing triggers deep-space warning. */
export const MEGA_SAFE_RADIUS = 4_600;
/** Radius past which Deep-Space Alien Boundary Guardians warp in. */
export const MEGA_GUARDIAN_RADIUS = 5_100;
/** Radius inside which intruders are considered safely back inside the sector. */
export const MEGA_RETREAT_SAFE_RADIUS = 4_300;
/** Soft inward boundary radius that bots stay inside while roaming (leaves braking margin before MEGA_SAFE_RADIUS). */
export const MEGA_BOT_ROAM_RADIUS = 3_750;

/** Distinct hostile government ID for Deep-Space Alien Boundary Guardians. */
export const ALIEN_GUARDIAN_GOVT = 999;
/** Credit bounty awarded for destroying a Deep-Space Alien Boundary Guardian. */
export const MEGA_GUARDIAN_BOUNTY_CREDITS = 150_000;
/** Maximum simultaneous Alien Boundary Guardians active in the mega-system. */
export const MEGA_MAX_ACTIVE_GUARDIANS = 2;
/** Target ambient asteroid count across the 3 concentric rings in FFA Mega-System. */
export const MEGA_ASTEROID_TARGET_COUNT = 40;
/** Simultaneous streaking comets patrolling the Sol Mega-System. */
export const MEGA_COMET_TARGET_COUNT = 2;
/** Comet drift speed range in engine units per second. */
export const MEGA_COMET_MIN_SPEED = 155;
export const MEGA_COMET_MAX_SPEED = 195;

/**
 * Concentric star-centered orbital slots for planets/outposts in FFA Mega-System.
 * Every slot sits safely outside the solar corona (`>= 1,450u`) and well inside
 * `MEGA_SAFE_RADIUS` (`4,600u`) so pilots can harvest & trade across multiple
 * distinct ports around the star without hyperjumping.
 */
export const MEGA_PLANET_ORBIT_SLOTS: readonly (readonly [number, number])[] = [
    [1_450, 0],
    [-1_150, -1_250],
    [-1_950, 1_100],
    [2_400, -1_550],
    [1_350, 2_750],
    [-2_900, -1_600],
    [3_150, 1_450],
    [-1_200, 3_250],
];

/**
 * Deterministic planet ordering for the FFA Mega-System:
 * Earth (`nova:128`) always takes orbital slot 0 (`[1_450, 0]`), followed by
 * all other system planets sorted alphabetically by ID.
 */
export function sortMegaSystemPlanetIds(planetIds: readonly string[]): string[] {
    return [...planetIds].sort((a, b) => {
        if (a === 'nova:128') return -1;
        if (b === 'nova:128') return 1;
        return a.localeCompare(b);
    });
}

/**
 * Deterministic orbital position for the `index`-th planet in the FFA Mega-System.
 * Always keeps index 0 (Earth / primary hub) at `[1_450, 0]` so starting spawns
 * and landing distance checks agree on server and client.
 */
export function megaSystemPlanetOrbitPosition(
    index: number,
    totalPlanets = MEGA_PLANET_ORBIT_SLOTS.length,
): [number, number] {
    if (index >= 0 && index < MEGA_PLANET_ORBIT_SLOTS.length) {
        const slot = MEGA_PLANET_ORBIT_SLOTS[index]!;
        return [slot[0], slot[1]];
    }
    const extraIndex = Math.max(0, index - MEGA_PLANET_ORBIT_SLOTS.length);
    const extraCount = Math.max(1, totalPlanets - MEGA_PLANET_ORBIT_SLOTS.length);
    const angle = (extraIndex / extraCount) * Math.PI * 2 + 0.35;
    const radius = 3_550;
    return [Math.round(Math.cos(angle) * radius), Math.round(Math.sin(angle) * radius)];
}

/**
 * Resolves the exact star-centered orbital `[x, y]` for `targetPlanetId` given
 * the system's planet ID list. Returns `undefined` if `targetPlanetId` is absent.
 */
export function megaSystemPlanetOrbitPositionForId(
    planetIds: readonly string[],
    targetPlanetId: string,
): [number, number] | undefined {
    const sorted = sortMegaSystemPlanetIds(planetIds);
    const idx = sorted.indexOf(targetPlanetId);
    if (idx < 0) return undefined;
    return megaSystemPlanetOrbitPosition(idx, sorted.length);
}

export interface MegaStellarRoleInput {
    readonly id: string;
    readonly flags?: number;
    readonly canLand?: boolean;
    readonly inhabited?: boolean;
    readonly name?: string;
}

export interface MegaStellarRoleOverride {
    readonly flags: number;
    readonly canLand: boolean;
    readonly inhabited: boolean;
    readonly isStation: boolean;
}

const FLAG_CAN_LAND = 0x0001;
const FLAG_IS_STATION = 0x0010;
const FLAG_UNINHABITED = 0x0020;

/**
 * Guarantees that the star-centered FFA Mega-System (`ffa_mega`) always has a
 * complete economic mix around the central star:
 * - Earth (`nova:128`, slot 0) remains an inhabited planet (harvestable + port).
 * - At least one inhabited Space Station (cannot be harvested; +25% trade bonus).
 * - At least one Uninhabited Planet (rich orbital harvesting; cannot sell cargo).
 * Existing retail station / uninhabited flags are preserved verbatim; fallback
 * designations only apply deterministically when a role is missing.
 */
export function resolveMegaSystemStellarRoles(
    stellars: readonly MegaStellarRoleInput[],
): Map<string, MegaStellarRoleOverride> {
    const sortedIds = sortMegaSystemPlanetIds(stellars.map(s => s.id));
    const byId = new Map<string, MegaStellarRoleInput>();
    for (const s of stellars) {
        byId.set(s.id, s);
    }

    const result = new Map<string, MegaStellarRoleOverride>();
    let hasInhabitedStation = false;
    let hasUninhabitedPlanet = false;

    for (const id of sortedIds) {
        const raw = byId.get(id)!;
        const baseFlags = typeof raw.flags === 'number' && Number.isFinite(raw.flags)
            ? raw.flags
            : ((raw.canLand !== false ? FLAG_CAN_LAND : 0) | (raw.inhabited === false ? FLAG_UNINHABITED : 0));
        const isStation = (baseFlags & FLAG_IS_STATION) !== 0
            || (raw.flags === undefined && /\b(station|depot|orbital|starport)\b/i.test(raw.name ?? ''));
        const inhabited = raw.inhabited !== false && (baseFlags & FLAG_UNINHABITED) === 0;
        const canLand = raw.canLand !== false && (baseFlags & FLAG_CAN_LAND) !== 0;

        if (isStation && inhabited && canLand) {
            hasInhabitedStation = true;
        }
        if (!isStation && !inhabited) {
            hasUninhabitedPlanet = true;
        }
        result.set(id, { flags: baseFlags, canLand, inhabited, isStation });
    }

    // Reserve Earth (`nova:128`) at slot 0 as the inhabited starting home planet.
    const candidates = sortedIds.filter(id => id !== 'nova:128');

    if (!hasInhabitedStation && candidates.length >= 2) {
        // Pick an inner/mid non-Earth slot (prefer slot index 1 of non-Earth stellars)
        const stationId = candidates[Math.min(1, candidates.length - 1)]!;
        const prev = result.get(stationId)!;
        const nextFlags = (prev.flags | FLAG_CAN_LAND | FLAG_IS_STATION) & ~FLAG_UNINHABITED;
        result.set(stationId, {
            flags: nextFlags,
            canLand: true,
            inhabited: true,
            isStation: true,
        });
    }

    if (!hasUninhabitedPlanet && candidates.length >= 3) {
        // Pick the outermost non-Earth, non-station planet (and a 2nd one if >= 6 stellars)
        const planetCandidates = candidates.filter(id => !result.get(id)?.isStation);
        const targetCount = sortedIds.length >= 6 && planetCandidates.length >= 3 ? 2 : 1;
        for (let k = 0; k < targetCount && k < planetCandidates.length; k++) {
            const uninhId = planetCandidates[planetCandidates.length - 1 - k]!;
            const prev = result.get(uninhId)!;
            const nextFlags = (prev.flags | FLAG_UNINHABITED) & ~FLAG_IS_STATION;
            result.set(uninhId, {
                flags: nextFlags,
                canLand: prev.canLand,
                inhabited: false,
                isStation: false,
            });
        }
    }

    return result;
}

export type MegaBeltRing = 'inner_rare' | 'mid_industrial' | 'outer_common';

export function megaSystemBeltRingForRadius(radius: number): MegaBeltRing {
    if (radius <= 1_550) return 'inner_rare';
    if (radius <= 2_900) return 'mid_industrial';
    return 'outer_common';
}

/**
 * Spawns an asteroid cleanly into one of the 3 concentric orbital belts around
 * the central star `(0, 0)` with gentle tangential orbital drift, avoiding
 * popping directly on top of any human player viewport.
 */
export function megaSystemRingAsteroidSpawn(
    players: ReadonlyArray<readonly [{ position: Position }, unknown]>,
): { position: Position; velocity: Vector; ring: MegaBeltRing } {
    const roll = Math.random();
    const ring: MegaBeltRing = roll < 0.28
        ? 'inner_rare'
        : roll < 0.64
            ? 'mid_industrial'
            : 'outer_common';
    const [minR, maxR] = ring === 'inner_rare'
        ? [720, 1_420]
        : ring === 'mid_industrial'
            ? [1_750, 2_820]
            : [3_000, 4_200];

    const minPlayerDistSq = 1_100 * 1_100;
    let angle = Math.random() * Math.PI * 2;
    let radius = minR + Math.random() * (maxR - minR);

    for (let attempt = 0; attempt < 20; attempt++) {
        const candAngle = Math.random() * Math.PI * 2;
        const candRadius = minR + Math.random() * (maxR - minR);
        const cx = Math.cos(candAngle) * candRadius;
        const cy = Math.sin(candAngle) * candRadius;
        const clearOfPlayers = players.every(([mov]) => {
            const dx = cx - mov.position.x;
            const dy = cy - mov.position.y;
            return dx * dx + dy * dy >= minPlayerDistSq;
        });
        if (clearOfPlayers) {
            angle = candAngle;
            radius = candRadius;
            break;
        }
    }

    const x = Math.cos(angle) * radius;
    const y = Math.sin(angle) * radius;
    // Gentle tangential orbital drift around the star so belts feel alive.
    const tangentDir = angle + (Math.random() < 0.5 ? Math.PI / 2 : -Math.PI / 2);
    const speed = 34 + Math.random() * 34;
    return {
        position: new Position(x, y),
        velocity: new Vector(Math.cos(tangentDir) * speed, Math.sin(tangentDir) * speed),
        ring,
    };
}

/**
 * Spawns a fast-moving icy comet on a grazing chord around the central star
 * (`1,100u–3,400u` from `(0, 0)`) well inside `MEGA_SAFE_RADIUS`.
 */
export function megaSystemCometSpawn(
    players: ReadonlyArray<readonly [{ position: Position }, unknown]>,
    rng: () => number = Math.random,
): { position: Position; velocity: Vector } {
    const minPlayerDistSq = 1_100 * 1_100;
    let spawnAngle = rng() * Math.PI * 2;
    let spawnRadius = 3_400 + rng() * 650;

    for (let attempt = 0; attempt < 16; attempt++) {
        const candAngle = rng() * Math.PI * 2;
        const candRadius = 3_400 + rng() * 650;
        const cx = Math.cos(candAngle) * candRadius;
        const cy = Math.sin(candAngle) * candRadius;
        const clear = players.every(([mov]) => {
            const dx = cx - mov.position.x;
            const dy = cy - mov.position.y;
            return dx * dx + dy * dy >= minPlayerDistSq;
        });
        if (clear) {
            spawnAngle = candAngle;
            spawnRadius = candRadius;
            break;
        }
    }

    const x = Math.cos(spawnAngle) * spawnRadius;
    const y = Math.sin(spawnAngle) * spawnRadius;
    // Aim along a chord grazing 1,100–2,300u past the central star so the comet sweeps across Sol.
    const grazeSide = rng() < 0.5 ? 1 : -1;
    const inwardAngle = spawnAngle + Math.PI;
    const chordDeflection = grazeSide * (0.34 + rng() * 0.28);
    const travelAngle = inwardAngle + chordDeflection;
    const speed = MEGA_COMET_MIN_SPEED + rng() * (MEGA_COMET_MAX_SPEED - MEGA_COMET_MIN_SPEED);
    return {
        position: new Position(x, y),
        velocity: new Vector(Math.cos(travelAngle) * speed, Math.sin(travelAngle) * speed),
    };
}
