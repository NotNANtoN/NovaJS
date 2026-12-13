import * as t from 'io-ts';
import type { GameDataInterface } from 'novadatainterface/GameDataInterface';
import { sameResourceId } from '../common/resource_id';
import type { PlayerState } from './player_state';
import { setCargoCapacity } from './player_state';

export type SandboxOriginId =
    | 'merchant'
    | 'bounty_hunter'
    | 'pirate'
    | 'explorer';

export const SandboxOriginCodec = t.union([
    t.literal('merchant'),
    t.literal('bounty_hunter'),
    t.literal('pirate'),
    t.literal('explorer'),
]);

export interface SandboxOriginConfig {
    readonly id: SandboxOriginId;
    readonly name: string;
    readonly tagline: string;
    readonly description: string;
    /** Primary verified retail ship ID. */
    readonly shipId: string;
    /** Ordered fallback verified retail ship IDs if primary is absent from a dataset. */
    readonly fallbackShipIds: readonly string[];
    readonly defaultShipName: string;
    readonly startingCredits: number;
    /** Bonus outfits (id -> count) installed on top of stock hull outfits. */
    readonly startingOutfits: Readonly<Record<string, number>>;
    /** Extra jump fuel granted on startup (capped to hull fuel capacity unless explorer). */
    readonly bonusFuel: number;
    /** Preferred verified retail starting system ID. */
    readonly preferredSystemId: string;
    /** Preferred verified retail starting docked planet ID. */
    readonly preferredPlanetId: string;
    readonly fallbackSystemId: string;
    readonly fallbackPlanetId: string;
    readonly startingLocationLabel: string;
    /** Initial signed legal standing per government ID. */
    readonly legalRecords: Readonly<Record<string, number>>;
    /** Number of initial hyperlink hops revealed on the starmap around start. */
    readonly startingExploredHops: number;
}

/**
 * Four distinct Freelancer Sandbox starting careers using verified retail
 * EV Nova resource IDs (ships, outfits, systems, planets).
 *
 * Verified retail IDs:
 * - Ships: nova:136 (Terrapin), nova:135 (Lightning), nova:167 (Viper),
 *   nova:187 (Fed Scout Ship), nova:133 (Starbridge), nova:132 (Pegasus),
 *   nova:129 (Heavy Shuttle), nova:128 (Shuttle).
 * - Outfits: nova:129 (Light Blaster Turret), nova:130 (Medium Blaster),
 *   nova:134 (IR Missile Launcher), nova:135 (IR Missile),
 *   nova:179 (Fission Reactor), nova:186 (Auto-recharger),
 *   nova:188 (Escape Pod), nova:190 (Mass Expansion),
 *   nova:193 (Shield Recharger), nova:199 (Overdrive),
 *   nova:227 (Marine Platoon), nova:228 (Solar Panels / Fuel Scoop),
 *   nova:256 (Battery Pack), nova:262 (Ion Dissipator / Jammer),
 *   nova:271 (Asteroid Scoop).
 * - Systems / Planets: nova:130 / nova:128 (Sol / Earth),
 *   nova:171 (Frontier Rebellion Hub), nova:157 (Pirate Haven),
 *   nova:217 (Outer-Rim Polaris Border Hub), nova:315 (Aurora).
 */
export const SANDBOX_ORIGINS: Readonly<Record<SandboxOriginId, SandboxOriginConfig>> = {
    merchant: {
        id: 'merchant',
        name: 'Merchant Hauler',
        tagline: 'Terrapin Freighter · 65,000 cr · Core Trade Hub',
        description:
            'Begin in a cargo-rigged Terrapin with generous trading capital, mass expansion, and defensive turret at Earth (Sol).',
        shipId: 'nova:136', // Terrapin
        fallbackShipIds: ['nova:129', 'nova:128'],
        defaultShipName: 'Free Trader',
        startingCredits: 65_000,
        startingOutfits: {
            'nova:190': 1, // Mass Expansion
            'nova:129': 1, // Light Blaster Turret
            'nova:188': 1, // Escape Pod
        },
        bonusFuel: 0,
        preferredSystemId: 'nova:130', // Sol
        preferredPlanetId: 'nova:128', // Earth
        fallbackSystemId: 'nova:130',
        fallbackPlanetId: 'nova:128',
        startingLocationLabel: 'Sol (Earth)',
        legalRecords: {
            'nova:128': 10, // Good standing with Federation trade authorities
        },
        startingExploredHops: 1,
    },
    bounty_hunter: {
        id: 'bounty_hunter',
        name: 'Bounty Hunter',
        tagline: 'Lightning Fighter · 35,000 cr · Frontier Hub',
        description:
            'Fast Lightning interceptor fitted with medium blasters, IR missiles, shield recharger, and overdrive on the lawless frontier.',
        shipId: 'nova:135', // Lightning
        fallbackShipIds: ['nova:133', 'nova:128'],
        defaultShipName: 'Iron Talon',
        startingCredits: 35_000,
        startingOutfits: {
            'nova:130': 1, // Medium Blaster
            'nova:134': 1, // IR Missile Launcher
            'nova:135': 6, // IR Missiles
            'nova:193': 1, // Shield Recharger
            'nova:199': 1, // Overdrive / Afterburner boost
        },
        bonusFuel: 0,
        preferredSystemId: 'nova:137', // Frontier system (resolved dynamically from planet nova:171)
        preferredPlanetId: 'nova:171', // Frontier bounty hub
        fallbackSystemId: 'nova:130',
        fallbackPlanetId: 'nova:128',
        startingLocationLabel: 'Frontier Bounty Hub',
        legalRecords: {
            'nova:128': 5,
            'nova:130': -15, // Pirates know your reputation
        },
        startingExploredHops: 1,
    },
    pirate: {
        id: 'pirate',
        name: 'Pirate Raider',
        tagline: 'Viper Raider · 25,000 cr · Pirate Haven',
        description:
            'Agile Viper armed for boarding raids with marine platoons, ion dissipator jammer gear, and black-market contacts.',
        shipId: 'nova:167', // Viper
        fallbackShipIds: ['nova:133', 'nova:128'],
        defaultShipName: 'Black Corsair',
        startingCredits: 25_000,
        startingOutfits: {
            'nova:227': 2, // Marine Platoons for boarding
            'nova:262': 1, // Ion Dissipator / Jammer
            'nova:130': 1, // Medium Blaster
            'nova:199': 1, // Overdrive
        },
        bonusFuel: 0,
        preferredSystemId: 'nova:157', // Pirate haven (resolved dynamically from planet nova:157)
        preferredPlanetId: 'nova:157', // Pirate haven spaceport
        fallbackSystemId: 'nova:130',
        fallbackPlanetId: 'nova:128',
        startingLocationLabel: 'Pirate Haven',
        legalRecords: {
            'nova:128': -20, // Minor notoriety with Federation patrols
            'nova:130': 25,  // Respected among pirates
        },
        startingExploredHops: 1,
    },
    explorer: {
        id: 'explorer',
        name: 'Deep-Space Explorer',
        tagline: 'Scout Ship · 40,000 cr · Outer Rim',
        description:
            'Long-range scout outfitted with solar fuel scoop, reactor upgrades, asteroid scoop, and charted outer-rim starlanes.',
        shipId: 'nova:187', // Fed Scout Ship
        fallbackShipIds: ['nova:132', 'nova:128'],
        defaultShipName: 'Starfarer',
        startingCredits: 40_000,
        startingOutfits: {
            'nova:228': 2, // Solar Panels / Fuel Scoop
            'nova:179': 1, // Fission Reactor
            'nova:256': 1, // Battery Pack / Extra Fuel Reserve
            'nova:271': 1, // Asteroid Scoop
            'nova:186': 1, // Auto-recharger
        },
        bonusFuel: 200,
        preferredSystemId: 'nova:315', // Outer rim (resolved dynamically from planet nova:217 or Aurora)
        preferredPlanetId: 'nova:217', // Outer-rim border hub
        fallbackSystemId: 'nova:130',
        fallbackPlanetId: 'nova:128',
        startingLocationLabel: 'Outer-Rim Frontier',
        legalRecords: {},
        startingExploredHops: 2,
    },
};

export const SANDBOX_ORIGIN_LIST: readonly SandboxOriginConfig[] = [
    SANDBOX_ORIGINS.merchant,
    SANDBOX_ORIGINS.bounty_hunter,
    SANDBOX_ORIGINS.pirate,
    SANDBOX_ORIGINS.explorer,
];

export const DEFAULT_SANDBOX_ORIGIN: SandboxOriginId = 'merchant';

export function normalizeSandboxOrigin(value: unknown): SandboxOriginId {
    if (
        value === 'merchant'
        || value === 'bounty_hunter'
        || value === 'pirate'
        || value === 'explorer'
    ) {
        return value;
    }
    return DEFAULT_SANDBOX_ORIGIN;
}

export function getSandboxOrigin(
    originId: SandboxOriginId | string | undefined,
): SandboxOriginConfig {
    return SANDBOX_ORIGINS[normalizeSandboxOrigin(originId)];
}

export function isSandboxMode(
    state: Pick<PlayerState, 'gameMode'> | { gameMode?: string } | undefined,
): boolean {
    return state?.gameMode === 'sandbox';
}

export const SANDBOX_ROOM_PREFIX = 'sandbox:';

/**
 * Namespace multiplayer rooms by game mode when playing Freelancer Sandbox so
 * Sandbox pilots share their own open-galaxy realm separate from Story and
 * Conquest rooms. Default/Story/Conquest callers keep bare `systemId` rooms
 * for full backward compatibility.
 */
export function roomIdForSystem(
    systemId: string,
    gameMode?: 'story' | 'sandbox' | 'conquest' | string,
): string {
    if (gameMode === 'sandbox') {
        return systemId.startsWith(SANDBOX_ROOM_PREFIX)
            ? systemId
            : `${SANDBOX_ROOM_PREFIX}${systemId}`;
    }
    return systemId;
}

export function parseRoomSystemId(roomId: string): {
    gameMode?: 'sandbox';
    systemId: string;
} {
    if (roomId.startsWith(SANDBOX_ROOM_PREFIX)) {
        return {
            gameMode: 'sandbox',
            systemId: roomId.slice(SANDBOX_ROOM_PREFIX.length),
        };
    }
    return { systemId: roomId };
}

/**
 * Filters a sandbox origin's bonus outfits against the loaded game catalog so
 * no missing outfit resource can ever be attached to a ship.
 */
export function resolveSandboxOriginOutfits(
    originId: SandboxOriginId | undefined,
    availableOutfitIds?: readonly string[],
): Record<string, number> {
    if (!originId) {
        return {};
    }
    const config = getSandboxOrigin(originId);
    const result: Record<string, number> = {};
    const validSet = availableOutfitIds ? new Set(availableOutfitIds) : undefined;
    for (const [outfitId, count] of Object.entries(config.startingOutfits)) {
        if (count <= 0) continue;
        if (!validSet || validSet.has(outfitId)) {
            result[outfitId] = count;
        }
    }
    return result;
}

async function resolveOriginStartLocation(
    config: SandboxOriginConfig,
    gameData: GameDataInterface | undefined,
): Promise<{ systemId: string; planetId: string; explored: string[] }> {
    const fallback = {
        systemId: config.fallbackSystemId,
        planetId: config.fallbackPlanetId,
        explored: [config.fallbackSystemId],
    };
    if (!gameData) {
        return {
            systemId: config.preferredSystemId,
            planetId: config.preferredPlanetId,
            explored: [config.preferredSystemId],
        };
    }
    try {
        const ids = await gameData.ids;
        const systemIds = ids.System ?? [];
        const planetIds = new Set(ids.Planet ?? []);

        let chosenSystemId: string | undefined;
        let chosenPlanetId: string | undefined;

        // 1. Prefer the exact system containing preferredPlanetId so docked
        // planet and system are always 100% consistent in any data set.
        if (planetIds.has(config.preferredPlanetId)) {
            for (const sysId of systemIds) {
                try {
                    const sys = await gameData.data.System.get(sysId);
                    if (sys.planets.some(p => sameResourceId(p, config.preferredPlanetId))) {
                        chosenSystemId = sys.id;
                        chosenPlanetId = config.preferredPlanetId;
                        break;
                    }
                } catch {
                    // Skip unreadable system records.
                }
            }
        }

        // 2. Fall back to preferredSystemId's first landable inhabited planet.
        if (!chosenSystemId && systemIds.includes(config.preferredSystemId)) {
            try {
                const sys = await gameData.data.System.get(config.preferredSystemId);
                chosenSystemId = sys.id;
                for (const pId of sys.planets) {
                    try {
                        const planet = await gameData.data.Planet.get(pId);
                        if (planet.canLand !== false) {
                            chosenPlanetId = planet.id;
                            break;
                        }
                    } catch {
                        // Skip unreadable planet records.
                    }
                }
            } catch {
                // Fall through to fallback system.
            }
        }

        // 3. Fall back to Sol / Earth or the first valid system in catalog.
        if (!chosenSystemId) {
            chosenSystemId = systemIds.includes(config.fallbackSystemId)
                ? config.fallbackSystemId
                : (systemIds[0] ?? config.fallbackSystemId);
        }
        if (!chosenPlanetId) {
            try {
                const sys = await gameData.data.System.get(chosenSystemId);
                if (sys.planets.some(p => sameResourceId(p, config.fallbackPlanetId))) {
                    chosenPlanetId = config.fallbackPlanetId;
                } else {
                    chosenPlanetId = sys.planets[0] ?? config.fallbackPlanetId;
                }
            } catch {
                chosenPlanetId = config.fallbackPlanetId;
            }
        }

        // Reveal initial neighborhood hops (explorers start with a wider map).
        const explored = new Set<string>([chosenSystemId]);
        let frontier = [chosenSystemId];
        for (let hop = 0; hop < config.startingExploredHops; hop++) {
            const nextFrontier: string[] = [];
            for (const sysId of frontier) {
                try {
                    const sys = await gameData.data.System.get(sysId);
                    for (const link of sys.links ?? []) {
                        if (!explored.has(link) && systemIds.includes(link)) {
                            explored.add(link);
                            nextFrontier.push(link);
                        }
                    }
                } catch {
                    // Ignore unreadable linked system.
                }
            }
            frontier = nextFrontier;
        }

        return {
            systemId: chosenSystemId,
            planetId: chosenPlanetId,
            explored: [...explored],
        };
    } catch {
        return fallback;
    }
}

/**
 * Initialize a pilot's `PlayerState` with their chosen Freelancer Sandbox
 * starting career (ship, credits, system, docked planet, legal standing, and
 * initial explored systems). Validates IDs against `gameData` when available
 * so no pilot ever spawns with missing artwork.
 */
export async function applySandboxOrigin(
    state: PlayerState,
    originId: SandboxOriginId | string | undefined,
    gameData?: GameDataInterface,
): Promise<SandboxOriginConfig> {
    const config = getSandboxOrigin(originId);
    state.gameMode = 'sandbox';
    state.sandboxOrigin = config.id;
    state.credits = config.startingCredits;
    if (!state.shipName || state.shipName === 'Enterprise' || state.shipName === 'Shuttle') {
        state.shipName = config.defaultShipName;
    }

    let chosenShipId = config.shipId;
    if (gameData) {
        try {
            const ids = await gameData.ids;
            const shipIds = new Set(ids.Ship ?? []);
            const candidates = [config.shipId, ...config.fallbackShipIds];
            const found = candidates.find(id => shipIds.has(id));
            if (found) {
                chosenShipId = found;
            } else if (ids.Ship.length > 0) {
                chosenShipId = ids.Ship[0]!;
            }
        } catch {
            // Keep configured shipId if ids lookup fails.
        }
    }
    state.shipId = chosenShipId;

    if (gameData) {
        try {
            const ship = await gameData.data.Ship.get(chosenShipId);
            setCargoCapacity(state, ship.cargoCapacity);
            const baseFuel = Number.isFinite(ship.fuelCapacity) && ship.fuelCapacity >= 0
                ? ship.fuelCapacity
                : (state.fuel ?? 300);
            state.fuel = baseFuel + config.bonusFuel;
        } catch {
            // Keep default capacity/fuel when ship data is unavailable.
        }
    } else if (config.bonusFuel > 0) {
        state.fuel = (state.fuel ?? 300) + config.bonusFuel;
    }

    const location = await resolveOriginStartLocation(config, gameData);
    state.currentSystem = location.systemId;
    state.lastLandedSystem = location.systemId;
    state.lastLandedPlanet = location.planetId;
    state.lastLandedPosition = [0, 0];
    state.exploredSystems = [...new Set([...(state.exploredSystems ?? []), ...location.explored])];

    if (Object.keys(config.legalRecords).length > 0) {
        state.legalRecords = {
            ...(state.legalRecords ?? {}),
            ...config.legalRecords,
        };
    }

    state.sandboxBounties = state.sandboxBounties ?? [];
    return config;
}
