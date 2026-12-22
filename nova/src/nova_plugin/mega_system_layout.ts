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

/** Credit bounty awarded for destroying a Deep-Space Alien Boundary Guardian. */
export const MEGA_GUARDIAN_BOUNTY_CREDITS = 150_000;
/** Maximum simultaneous Alien Boundary Guardians active in the mega-system. */
export const MEGA_MAX_ACTIVE_GUARDIANS = 2;
/** Target ambient asteroid count across the 3 concentric rings in FFA Mega-System. */
export const MEGA_ASTEROID_TARGET_COUNT = 40;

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
