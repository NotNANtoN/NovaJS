import { Position } from 'nova_ecs/datatypes/position';
import { Vector } from 'nova_ecs/datatypes/vector';
import { sameResourceId } from '../common/resource_id';
import { computeMegaHubFlags, getMegaHubSpec } from './mega_system_hubs';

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
 * Custom Sol dwarf planets injected into FFA Mega-System (`ffa_mega`) in their
 * authentic astronomical zones (Main Belt & outer Kuiper Rim).
 */
export const MEGA_DWARF_PLANET_IDS = [
    'conquest:dwarf_ceres',
    'conquest:dwarf_pluto',
    'conquest:dwarf_haumea',
    'conquest:dwarf_makemake',
    'conquest:dwarf_eris',
    'conquest:dwarf_2026_ed138',
] as const;

export const MEGA_DWARF_ORBIT_POSITIONS: Readonly<Record<string, readonly [number, number]>> = {
    // Ceres: Main Asteroid Belt (~2.77 AU -> ~2,300u mid-belt)
    'conquest:dwarf_ceres': [1_850, 1_360],
    // Kuiper Belt & Scattered Disc Rim (~3,650u - 4,360u, safely inside MEGA_SAFE_RADIUS)
    'conquest:dwarf_pluto': [-2_950, 2_180],
    'conquest:dwarf_haumea': [450, -3_850],
    'conquest:dwarf_makemake': [3_650, -1_750],
    'conquest:dwarf_eris': [-2_450, -3_420],
    'conquest:dwarf_2026_ed138': [2_650, 3_460],
};

export const MEGA_DWARF_ASTRONOMY_NOTES: Readonly<Record<string, string>> = {
    'conquest:dwarf_ceres': 'Main Belt · 2.77 AU · Occator salt flats & metallic core',
    'conquest:dwarf_pluto': 'Kuiper Belt · 39.5 AU · Sputnik Planitia nitrogen-ice heart',
    'conquest:dwarf_haumea': 'Kuiper Belt · 43.1 AU · Fast-spinning ringed crystalline world',
    'conquest:dwarf_makemake': 'Kuiper Belt · 45.8 AU · Reddish tholin & methane frost crust',
    'conquest:dwarf_eris': 'Scattered Disc · 67.8 AU · Blinding methane-ice shell',
    'conquest:dwarf_2026_ed138': 'Outer Kuiper · ~46 AU · Archival 21st-century Rubin Observatory designation',
};

/**
 * Missing major Sol planets injected into FFA Mega-System (`ffa_mega`) at
 * authentic concentric radial orbits (deduped by name against retail Sol).
 */
export const MEGA_SOL_PLANET_IDS = [
    'conquest:sol_mercury',
    'conquest:sol_venus',
    'conquest:sol_mars',
    'conquest:sol_jupiter',
    'conquest:sol_saturn',
    'conquest:sol_uranus',
    'conquest:sol_neptune',
] as const;

export const MEGA_SOL_ORBIT_POSITIONS: Readonly<Record<string, readonly [number, number]>> = {
    // Innermost scorched orbit outside MEGA_STAR_KEEPOUT_RADIUS (480u)
    'conquest:sol_mercury': [680, -360],
    // Thick sulfuric cloud world between Mercury and Earth
    'conquest:sol_venus': [-580, 920],
    // Red frontier just outside Earth (1,450u)
    'conquest:sol_mars': [900, -1_450],
    // Outer gas giant past Main Belt (Ceres ~2,296u)
    'conquest:sol_jupiter': [-1_280, -2_280],
    // Ringed gas giant clear of regular slots
    'conquest:sol_saturn': [2_920, -220],
    // Tilted cyan ice giant
    'conquest:sol_uranus': [-3_320, 420],
    // Deep cobalt outer ice giant inside Kuiper Rim
    'conquest:sol_neptune': [-420, 3_720],
};

export const MEGA_SOL_ASTRONOMY_NOTES: Readonly<Record<string, string>> = {
    'conquest:sol_mercury': 'Inner Planet · 0.39 AU · Cratered silicate crust & platinum-group core',
    'conquest:sol_venus': 'Terrestrial · 0.72 AU · Sulfuric cloud bands & greenhouse heat',
    'conquest:sol_mars': 'Terrestrial · 1.52 AU · Valles Marineris & polar ice caps',
    'conquest:sol_jupiter': 'Gas Giant · 5.20 AU · Great Red Spot & metallic hydrogen',
    'conquest:sol_saturn': 'Gas Giant · 9.58 AU · Cassini ice rings & helium-3 clouds',
    'conquest:sol_uranus': 'Ice Giant · 19.2 AU · Tilted cyan atmosphere & vertical ring',
    'conquest:sol_neptune': 'Ice Giant · 30.1 AU · Supersonic cobalt storms & metallic hydrogen',
};

export const MEGA_SOL_PLANET_SUBTITLES: Readonly<Record<string, string>> = {
    'conquest:sol_mercury': 'Inner Planet',
    'conquest:sol_venus': 'Terrestrial Planet',
    'conquest:sol_mars': 'Terrestrial Planet',
    'conquest:sol_jupiter': 'Gas Giant',
    'conquest:sol_saturn': 'Gas Giant',
    'conquest:sol_uranus': 'Ice Giant',
    'conquest:sol_neptune': 'Ice Giant',
};

export interface MegaMoonSpec {
    readonly parentName: string;
    readonly parentIdHint: string;
    readonly offset: readonly [number, number];
    readonly note: string;
}

/**
 * Custom NASA-referenced Sol moons injected into FFA Mega-System (`ffa_mega`)
 * around their astronomical parent planets (deduped by lowercase name against
 * retail Sol so retail `Europa` is preserved without duplication).
 */
export const MEGA_SOL_MOON_IDS = [
    'conquest:moon_luna',
    'conquest:moon_phobos',
    'conquest:moon_deimos',
    'conquest:moon_io',
    'conquest:moon_ganymede',
    'conquest:moon_callisto',
    'conquest:moon_titan',
    'conquest:moon_enceladus',
    'conquest:moon_rhea',
    'conquest:moon_titania',
    'conquest:moon_miranda',
    'conquest:moon_triton',
    'conquest:moon_charon',
] as const;

const MEGA_SOL_MOON_ID_TO_KEY: Readonly<Record<string, string>> = {
    'conquest:moon_luna': 'luna',
    'conquest:moon_phobos': 'phobos',
    'conquest:moon_deimos': 'deimos',
    'conquest:moon_io': 'io',
    'conquest:moon_ganymede': 'ganymede',
    'conquest:moon_callisto': 'callisto',
    'conquest:moon_titan': 'titan',
    'conquest:moon_enceladus': 'enceladus',
    'conquest:moon_rhea': 'rhea',
    'conquest:moon_titania': 'titania',
    'conquest:moon_miranda': 'miranda',
    'conquest:moon_triton': 'triton',
    'conquest:moon_charon': 'charon',
};

/**
 * Iconic Sol moons mapped to local orbits around their astronomical parent
 * planets in `ffa_mega`. Keys are normalized exact lowercase names so space
 * stations like "Titan Station" or "Luna Orbital" keep independent port slots.
 */
export const MEGA_SOL_MOON_SPECS: Readonly<Record<string, MegaMoonSpec>> = {
    luna: {
        parentName: 'Earth',
        parentIdHint: 'nova:128',
        offset: [440, -250],
        note: 'Moon of Earth · Tidally locked mare & highland regolith',
    },
    moon: {
        parentName: 'Earth',
        parentIdHint: 'nova:128',
        offset: [440, -250],
        note: 'Moon of Earth · Tidally locked mare & highland regolith',
    },
    phobos: {
        parentName: 'Mars',
        parentIdHint: 'conquest:sol_mars',
        offset: [400, -240],
        note: 'Moon of Mars · Captured low-orbit carbonaceous body',
    },
    deimos: {
        parentName: 'Mars',
        parentIdHint: 'conquest:sol_mars',
        offset: [-440, 260],
        note: 'Moon of Mars · Outer regolith-blanketed satellite',
    },
    io: {
        parentName: 'Jupiter',
        parentIdHint: 'conquest:sol_jupiter',
        offset: [420, -220],
        note: 'Moon of Jupiter · Tidally heated volcanic sulfur world',
    },
    europa: {
        parentName: 'Jupiter',
        parentIdHint: 'conquest:sol_jupiter',
        offset: [-420, -240],
        note: 'Moon of Jupiter · Fractured ice crust & subsurface ocean',
    },
    ganymede: {
        parentName: 'Jupiter',
        parentIdHint: 'conquest:sol_jupiter',
        offset: [290, 195],
        note: 'Moon of Jupiter · Largest moon in Sol with intrinsic magnetosphere',
    },
    callisto: {
        parentName: 'Jupiter',
        parentIdHint: 'conquest:sol_jupiter',
        offset: [-325, 240],
        note: 'Moon of Jupiter · Ancient cratered outer Galilean ice world',
    },
    titan: {
        parentName: 'Saturn',
        parentIdHint: 'conquest:sol_saturn',
        offset: [-110, -490],
        note: 'Moon of Saturn · Dense nitrogen haze & liquid methane seas',
    },
    enceladus: {
        parentName: 'Saturn',
        parentIdHint: 'conquest:sol_saturn',
        offset: [225, -135],
        note: 'Moon of Saturn · Cryovolcanic water-ice plumes feeding the E ring',
    },
    rhea: {
        parentName: 'Saturn',
        parentIdHint: 'conquest:sol_saturn',
        offset: [275, 175],
        note: 'Moon of Saturn · Heavily cratered icy satellite',
    },
    titania: {
        parentName: 'Uranus',
        parentIdHint: 'conquest:sol_uranus',
        offset: [205, -140],
        note: 'Moon of Uranus · Largest Uranian moon with fault canyons',
    },
    oberon: {
        parentName: 'Uranus',
        parentIdHint: 'conquest:sol_uranus',
        offset: [-245, 165],
        note: 'Moon of Uranus · Darkened outer icy satellite',
    },
    miranda: {
        parentName: 'Uranus',
        parentIdHint: 'conquest:sol_uranus',
        offset: [145, 115],
        note: 'Moon of Uranus · Verona Rupes cliffs & fractured coronae',
    },
    triton: {
        parentName: 'Neptune',
        parentIdHint: 'conquest:sol_neptune',
        offset: [240, -420],
        note: 'Moon of Neptune · Retrograde captured Kuiper world with nitrogen geysers',
    },
    charon: {
        parentName: 'Pluto',
        parentIdHint: 'conquest:dwarf_pluto',
        offset: [105, -68],
        note: 'Moon of Pluto · Tidally locked binary companion',
    },
};

export function isMegaSolMoonId(planetId: string | undefined): boolean {
    return Boolean(planetId && Object.prototype.hasOwnProperty.call(MEGA_SOL_MOON_ID_TO_KEY, planetId));
}

export function getMegaMoonSpecById(planetId: string | undefined): MegaMoonSpec | undefined {
    if (!planetId || !Object.prototype.hasOwnProperty.call(MEGA_SOL_MOON_ID_TO_KEY, planetId)) {
        return undefined;
    }
    const key = MEGA_SOL_MOON_ID_TO_KEY[planetId]!;
    return MEGA_SOL_MOON_SPECS[key];
}

export function getMegaMoonSpec(name: string | undefined): MegaMoonSpec | undefined {
    if (!name) return undefined;
    const key = name.trim().toLowerCase();
    if (!Object.prototype.hasOwnProperty.call(MEGA_SOL_MOON_SPECS, key)) {
        return undefined;
    }
    return MEGA_SOL_MOON_SPECS[key];
}

export function getMegaMoonSpecForStellar(
    planetId: string | undefined,
    name: string | undefined,
): MegaMoonSpec | undefined {
    return getMegaMoonSpecById(planetId) ?? getMegaMoonSpec(name);
}

/**
 * Canonical deduplication key for Sol planets/moons so name aliases like
 * `"Moon"` and `"Luna"` collide to the same body during `MakePlanetsSystem`
 * injection instead of stacking two moons on top of one another.
 */
export function canonicalMegaStellarKey(
    planetId: string | undefined,
    name: string | undefined,
): string | undefined {
    const moonSpec = getMegaMoonSpecForStellar(planetId, name);
    if (moonSpec) {
        return `moon:${moonSpec.parentName.toLowerCase()}:${moonSpec.offset[0]},${moonSpec.offset[1]}`;
    }
    const normalized = name?.trim().toLowerCase();
    return normalized ? `name:${normalized}` : undefined;
}

export function isMegaMoonName(name: string | undefined): boolean {
    return getMegaMoonSpec(name) !== undefined;
}

export function isMegaDwarfPlanetId(planetId: string | undefined): boolean {
    return Boolean(planetId && Object.prototype.hasOwnProperty.call(MEGA_DWARF_ORBIT_POSITIONS, planetId));
}

export function isMegaSolPlanetId(planetId: string | undefined): boolean {
    return Boolean(planetId && Object.prototype.hasOwnProperty.call(MEGA_SOL_ORBIT_POSITIONS, planetId));
}

export function isMegaCustomPlanetId(planetId: string | undefined): boolean {
    return isMegaDwarfPlanetId(planetId) || isMegaSolPlanetId(planetId) || isMegaSolMoonId(planetId);
}

export function megaCustomPlanetOrbitPosition(planetId: string): readonly [number, number] | undefined {
    return MEGA_DWARF_ORBIT_POSITIONS[planetId] ?? MEGA_SOL_ORBIT_POSITIONS[planetId];
}

export function megaCustomPlanetSubtitle(planetId: string | undefined): string | undefined {
    if (!planetId) return undefined;
    if (isMegaDwarfPlanetId(planetId)) return 'Dwarf Planet';
    const moonSpec = getMegaMoonSpecById(planetId);
    if (moonSpec) return `Moon of ${moonSpec.parentName}`;
    return MEGA_SOL_PLANET_SUBTITLES[planetId];
}

const MEGA_PLANETARY_HUB_BY_ID: Readonly<Record<string, string>> = {
    'nova:128': 'earth',
    'nova:158': 'mars',
    'conquest:sol_mars': 'mars',
    'nova:159': 'jupiter',
    'nova:160': 'jupiter',
    'conquest:sol_jupiter': 'jupiter',
    'conquest:sol_saturn': 'saturn',
    'conquest:sol_uranus': 'uranus',
    'conquest:sol_neptune': 'neptune',
    'conquest:dwarf_pluto': 'pluto',
};

const MEGA_PLANETARY_HUB_NAMES: ReadonlySet<string> = new Set([
    'earth',
    'mars',
    'jupiter',
    'saturn',
    'uranus',
    'neptune',
    'pluto',
]);

const MEGA_RETAIL_PARENT_ID_BY_HUB: Readonly<Record<string, string>> = {
    earth: 'nova:128',
    mars: 'nova:158',
    jupiter: 'nova:159',
};

/**
 * Resolves a Sol planet or moon into its local planetary hub key (`'earth'`,
 * `'mars'`, `'jupiter'`, `'saturn'`, `'uranus'`, `'neptune'`, `'pluto'`) so
 * parent worlds and their moons share a local-oversupply hub while independent
 * space stations (e.g. "Titan Station") and standalone bodies return `undefined`.
 */
export function resolveMegaPlanetaryHubKey(
    planetId?: string,
    planetName?: string,
): string | undefined {
    const normalizedId = planetId?.trim().toLowerCase();
    if (normalizedId) {
        if (Object.prototype.hasOwnProperty.call(MEGA_PLANETARY_HUB_BY_ID, normalizedId)) {
            return MEGA_PLANETARY_HUB_BY_ID[normalizedId];
        }
        const moonSpecById = getMegaMoonSpecById(normalizedId);
        if (moonSpecById) {
            return moonSpecById.parentName.toLowerCase();
        }
    }
    const normalizedName = planetName?.trim().toLowerCase();
    if (normalizedName) {
        if (MEGA_PLANETARY_HUB_NAMES.has(normalizedName)) {
            return normalizedName;
        }
        const moonSpecByName = getMegaMoonSpec(normalizedName);
        if (moonSpecByName) {
            return moonSpecByName.parentName.toLowerCase();
        }
    }
    return undefined;
}

function lookupOrbitById(
    orbits: ReadonlyMap<string, readonly [number, number]> | undefined,
    id: string,
): readonly [number, number] | undefined {
    if (!orbits) return undefined;
    const exact = orbits.get(id);
    if (exact) return exact;
    for (const [key, pos] of orbits) {
        if (sameResourceId(key, id)) {
            return pos;
        }
    }
    return undefined;
}

function lookupNameById(
    names: ReadonlyMap<string, string> | undefined,
    id: string,
): string | undefined {
    if (!names) return undefined;
    const exact = names.get(id);
    if (exact) return exact;
    for (const [key, name] of names) {
        if (sameResourceId(key, id)) {
            return name;
        }
    }
    return undefined;
}

/**
 * Pure synchronous orbital position resolver for any Sol Mega-System stellar:
 * retail Sol stellars (via `retailResolvedOrbits` or Earth slot 0 fallback),
 * custom Sol planets (`MEGA_SOL_ORBIT_POSITIONS`), Sol dwarf planets
 * (`MEGA_DWARF_ORBIT_POSITIONS`), and Sol moons (`parentPos + offset`, matching
 * parent planets by name via `retailPlanetNames` before falling back to ID hints).
 */
export function resolveMegaAnyStellarPosition(
    planetId: string,
    retailResolvedOrbits?: ReadonlyMap<string, readonly [number, number]>,
    retailPlanetNames?: ReadonlyMap<string, string>,
): readonly [number, number] | undefined {
    const directRetail = lookupOrbitById(retailResolvedOrbits, planetId);
    if (directRetail) {
        return directRetail;
    }
    const normalizedId = planetId.trim().toLowerCase();
    const directCustom = megaCustomPlanetOrbitPosition(normalizedId);
    if (directCustom) {
        return directCustom;
    }
    if (sameResourceId(normalizedId, 'nova:128')) {
        return MEGA_PLANET_ORBIT_SLOTS[0];
    }
    const retailName = lookupNameById(retailPlanetNames, planetId);
    const moonSpec = getMegaMoonSpecById(normalizedId)
        ?? getMegaMoonSpec(retailName)
        ?? (sameResourceId(normalizedId, 'nova:160') ? MEGA_SOL_MOON_SPECS['europa'] : undefined);
    if (moonSpec) {
        const hubKey = moonSpec.parentName.toLowerCase();
        let parentPos: readonly [number, number] | undefined;
        if (retailResolvedOrbits && retailPlanetNames) {
            for (const [id, name] of retailPlanetNames) {
                if (name.trim().toLowerCase() === hubKey) {
                    const matched = lookupOrbitById(retailResolvedOrbits, id);
                    if (matched) {
                        parentPos = matched;
                        break;
                    }
                }
            }
        }
        const retailParentId = MEGA_RETAIL_PARENT_ID_BY_HUB[hubKey];
        parentPos ??= (retailParentId ? lookupOrbitById(retailResolvedOrbits, retailParentId) : undefined)
            ?? lookupOrbitById(retailResolvedOrbits, moonSpec.parentIdHint)
            ?? megaCustomPlanetOrbitPosition(moonSpec.parentIdHint)
            ?? (hubKey === 'earth' ? MEGA_PLANET_ORBIT_SLOTS[0] : undefined);
        if (parentPos) {
            return [
                parentPos[0] + moonSpec.offset[0],
                parentPos[1] + moonSpec.offset[1],
            ];
        }
    }
    return undefined;
}

/** Radius inside which ships feel subtle atmospheric solar gravity toward `(0, 0)` (zero pull outside!). */
export const MEGA_SUN_GRAVITY_SHIP_RADIUS = 850;
/** Peak inward solar gravity acceleration (u/s²) felt by ships at the corona edge (`340u`). */
export const MEGA_SUN_GRAVITY_SHIP_MAX_ACCEL = 28;
/** Gravitational parameter `G*M` (u³/s²) for comets & slingshot asteroid clusters curving around the Sun. */
export const MEGA_SUN_GRAVITY_BODY_GM = 68_000_000;
/** Maximum solar gravity acceleration clamp (u/s²) for comets & slingshot rocks near perihelion. */
export const MEGA_SUN_GRAVITY_BODY_MAX_ACCEL = 95;
/** Interval between periodic "Slingshot Asteroid Cluster" solar-gravity events in FFA Mega-System (ms). */
export const MEGA_SLINGSHOT_SWARM_INTERVAL_MS = 135_000;
/** Number of rich asteroids spawned together with 1 icy comet in each Slingshot Asteroid Cluster. */
export const MEGA_SLINGSHOT_SWARM_ROCK_COUNT = 6;

/**
 * Subtle near-Sun gravity acceleration `(ax, ay)` on ships ONLY inside
 * `MEGA_SUN_GRAVITY_SHIP_RADIUS` (`850u`). Returns `[0, 0]` everywhere outside
 * `850u` so planets, docking, normal dogfights, and RL bots are unaffected.
 */
export function computeSolarGravityAccelForShip(x: number, y: number): [number, number] {
    const distSq = x * x + y * y;
    if (distSq <= 1 || distSq >= MEGA_SUN_GRAVITY_SHIP_RADIUS * MEGA_SUN_GRAVITY_SHIP_RADIUS) {
        return [0, 0];
    }
    const dist = Math.sqrt(distSq);
    const span = Math.max(1, MEGA_SUN_GRAVITY_SHIP_RADIUS - MEGA_STAR_CORONA_RADIUS);
    const t = Math.max(0, Math.min(1, (MEGA_SUN_GRAVITY_SHIP_RADIUS - dist) / span));
    // Smooth quadratic ramp: barely felt at 750u, noticeable ~28 u/s² right at the corona edge.
    const mag = MEGA_SUN_GRAVITY_SHIP_MAX_ACCEL * t * t;
    return [(-x / dist) * mag, (-y / dist) * mag];
}

/**
 * Inverse-square central solar gravity acceleration `(ax, ay)` applied to
 * streaking comets and slingshot asteroid clusters so their orbits visibly
 * bend around the Sun.
 */
export function computeSolarGravityAccelForBody(x: number, y: number): [number, number] {
    const distSq = x * x + y * y;
    if (distSq <= 1) {
        return [0, 0];
    }
    const dist = Math.sqrt(distSq);
    const effectiveDistSq = Math.max(distSq, MEGA_STAR_CORONA_RADIUS * MEGA_STAR_CORONA_RADIUS);
    const mag = Math.min(MEGA_SUN_GRAVITY_BODY_MAX_ACCEL, MEGA_SUN_GRAVITY_BODY_GM / effectiveDistSq);
    return [(-x / dist) * mag, (-y / dist) * mag];
}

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
 * the system's planet ID list. Dwarf planets always use their dedicated
 * astronomical belt/Kuiper coordinates so major planet slots stay invariant.
 * Returns `undefined` if `targetPlanetId` is absent.
 */
export function megaSystemPlanetOrbitPositionForId(
    planetIds: readonly string[],
    targetPlanetId: string,
): [number, number] | undefined {
    const customPos = megaCustomPlanetOrbitPosition(targetPlanetId);
    if (customPos) {
        return [customPos[0], customPos[1]];
    }
    if (isMegaSolMoonId(targetPlanetId)) {
        if (!planetIds.includes(targetPlanetId)) {
            return undefined;
        }
        return resolveMegaSystemOrbitPositions(planetIds.map(id => ({ id }))).get(targetPlanetId);
    }
    const regularIds = planetIds.filter(id => !isMegaCustomPlanetId(id));
    const sorted = sortMegaSystemPlanetIds(regularIds);
    const idx = sorted.indexOf(targetPlanetId);
    if (idx < 0) return undefined;
    return megaSystemPlanetOrbitPosition(idx, sorted.length);
}

/**
 * Resolves star-centered `[x, y]` positions for all planets and moons in
 * `ffa_mega`. Custom Sol planets and dwarfs take their astronomical orbits;
 * recognized moons (`Luna`, `Europa`, `Titan`, etc.) orbit locally around their
 * parent planet (matching by ID or normalized name, or custom Sol parent coords
 * when only retail IDs are supplied).
 */
export function resolveMegaSystemOrbitPositions(
    stellars: ReadonlyArray<{ readonly id: string; readonly name?: string }>,
): Map<string, [number, number]> {
    const positions = new Map<string, [number, number]>();
    const posByLowerName = new Map<string, [number, number]>();

    const customStellars: Array<{ readonly id: string; readonly name?: string }> = [];
    const moonStellars: Array<{ readonly id: string; readonly name?: string; readonly spec: MegaMoonSpec }> = [];
    const primaryRegular: Array<{ readonly id: string; readonly name?: string }> = [];

    for (let i = 0; i < stellars.length; i++) {
        const s = stellars[i]!;
        const moonSpec = getMegaMoonSpecForStellar(s.id, s.name);
        if (moonSpec) {
            moonStellars.push({ ...s, spec: moonSpec });
            continue;
        }
        if (isMegaDwarfPlanetId(s.id) || isMegaSolPlanetId(s.id)) {
            customStellars.push(s);
            continue;
        }
        primaryRegular.push(s);
    }

    // 1. Place custom Sol planets & dwarf planets at their fixed astronomical coordinates.
    for (let i = 0; i < customStellars.length; i++) {
        const s = customStellars[i]!;
        const customPos = megaCustomPlanetOrbitPosition(s.id);
        if (!customPos) continue;
        const pos: [number, number] = [customPos[0], customPos[1]];
        positions.set(s.id, pos);
        if (s.name) {
            posByLowerName.set(s.name.trim().toLowerCase(), pos);
        }
    }

    // 2. Place non-moon regular planets (Earth at slot 0, then sorted by ID).
    const sortedPrimaryIds = sortMegaSystemPlanetIds(primaryRegular.map(s => s.id));
    const regularById = new Map(primaryRegular.map(s => [s.id, s]));
    for (let i = 0; i < sortedPrimaryIds.length; i++) {
        const id = sortedPrimaryIds[i]!;
        const pos = megaSystemPlanetOrbitPosition(i, sortedPrimaryIds.length);
        positions.set(id, pos);
        const name = regularById.get(id)?.name;
        if (name) {
            posByLowerName.set(name.trim().toLowerCase(), pos);
        }
    }

    // 3. Place recognized Sol moons in local orbits around their parent planets.
    const orphanMoons: Array<{ readonly id: string; readonly name?: string }> = [];
    for (let i = 0; i < moonStellars.length; i++) {
        const moon = moonStellars[i]!;
        const parentPos = posByLowerName.get(moon.spec.parentName.toLowerCase())
            ?? positions.get(moon.spec.parentIdHint)
            ?? megaCustomPlanetOrbitPosition(moon.spec.parentIdHint);
        if (parentPos) {
            positions.set(moon.id, [
                parentPos[0] + moon.spec.offset[0],
                parentPos[1] + moon.spec.offset[1],
            ]);
        } else {
            orphanMoons.push(moon);
        }
    }

    // Fallback for any moon whose parent is absent from both the system and custom Sol catalog.
    if (orphanMoons.length > 0) {
        const baseIdx = sortedPrimaryIds.length;
        const total = baseIdx + orphanMoons.length;
        orphanMoons.sort((a, b) => a.id.localeCompare(b.id));
        for (let i = 0; i < orphanMoons.length; i++) {
            const moon = orphanMoons[i]!;
            positions.set(moon.id, megaSystemPlanetOrbitPosition(baseIdx + i, total));
        }
    }

    return positions;
}

export interface MegaStellarRoleInput {
    readonly id: string;
    readonly flags?: number;
    readonly flags2?: number;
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
 * - Earth (`nova:128`, slot 0) remains an inhabited planet (port).
 * - At least one inhabited Space Station (cannot be harvested; +15% trade bonus in Mega-System).
 * - At least one Uninhabited Planet (rich orbital harvesting; cannot sell cargo).
 * Existing retail station / uninhabited flags are preserved verbatim; fallback
 * station promotion only considers already-inhabited, landable non-Earth
 * stellars so uninhabited/unlandable gas giants (e.g. `nova:159` Jupiter) are
 * never promoted into stations.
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
        const hub = getMegaHubSpec(id);
        if (hub) {
            const hubFlags = computeMegaHubFlags(raw.flags, hub);
            if (hub.isStation) {
                hasInhabitedStation = true;
            }
            result.set(id, {
                flags: hubFlags,
                canLand: true,
                inhabited: true,
                isStation: hub.isStation,
            });
            continue;
        }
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

    // Reserve Earth (`nova:128`) and all declarative Sol Mega hubs from fallback
    // reassignment, and never promote non-hub custom Sol worlds, dwarf planets,
    // or uninhabited/unlandable bodies (such as retail Jupiter `nova:159`) into
    // inhabited stations.
    const candidates = sortedIds.filter(id =>
        id !== 'nova:128' && !isMegaCustomPlanetId(id) && !getMegaHubSpec(id),
    );
    const stationCandidates = candidates.filter(id => {
        const prev = result.get(id);
        return Boolean(prev && prev.inhabited && prev.canLand);
    });

    if (!hasInhabitedStation && candidates.length >= 2 && stationCandidates.length >= 1) {
        // Pick an inner/mid non-Earth inhabited port (prefer index 1 so Mars stays a market
        // planet and Europa `nova:160` becomes the Outer-Sol Trade Station).
        const stationId = stationCandidates[Math.min(1, stationCandidates.length - 1)]!;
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

/**
 * Generates a tight "Slingshot Asteroid Cluster" (1 leading icy comet + `rockCount`
 * companion rich asteroids) entering on a curved solar-gravity grazing trajectory
 * around the central star.
 */
export function megaSystemSlingshotSwarmSpawn(
    players: ReadonlyArray<readonly [{ position: Position }, unknown]>,
    rockCount = MEGA_SLINGSHOT_SWARM_ROCK_COUNT,
    rng: () => number = Math.random,
): Array<{ position: Position; velocity: Vector; isComet: boolean }> {
    const lead = megaSystemCometSpawn(players, rng);
    const results: Array<{ position: Position; velocity: Vector; isComet: boolean }> = [
        { position: lead.position, velocity: lead.velocity, isComet: true },
    ];
    const baseAngle = Math.atan2(lead.velocity.y, lead.velocity.x);
    const baseSpeed = Math.max(125, Math.min(165, Math.hypot(lead.velocity.x, lead.velocity.y) * 0.85));
    const perpX = -Math.sin(baseAngle);
    const perpY = Math.cos(baseAngle);
    const dirX = Math.cos(baseAngle);
    const dirY = Math.sin(baseAngle);

    for (let i = 0; i < rockCount; i++) {
        const trail = -70 - i * 48 - rng() * 45;
        const lateral = (rng() - 0.5) * 240;
        const jitterAngle = baseAngle + (rng() - 0.5) * 0.08;
        const speed = baseSpeed * (0.92 + rng() * 0.16);
        results.push({
            position: new Position(
                lead.position.x + dirX * trail + perpX * lateral,
                lead.position.y + dirY * trail + perpY * lateral,
            ),
            velocity: new Vector(
                Math.cos(jitterAngle) * speed,
                Math.sin(jitterAngle) * speed,
            ),
            isComet: false,
        });
    }
    return results;
}
