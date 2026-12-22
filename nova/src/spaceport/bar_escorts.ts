import { GameDataInterface } from 'novadatainterface/GameDataInterface';
import { PlanetData } from 'novadatainterface/PlanetData';
import { ShipData } from 'novadatainterface/ShipData';
import { availableEscortOffers } from '../nova_plugin/escort_plugin';
import { escortTerms } from '../nova_plugin/escort_terms';
import { PlayerState } from '../nova_plugin/player_state';
import { hasRequiredTechnology } from './availability';
import { EscortCandidate } from './hire_escort_dialog';

export const MAX_BAR_ESCORT_CANDIDATES = 6;

function isPlanetCompatibleShip(ship: ShipData, planet: PlanetData | undefined): boolean {
    if (!planet) {
        return true;
    }
    if (hasRequiredTechnology(ship.techLevel, planet)) {
        return true;
    }
    if (planet.techLevel !== undefined && ship.techLevel >= 0 && ship.techLevel <= planet.techLevel + 2) {
        return true;
    }
    return false;
}

function isGovernmentCompatibleShip(ship: ShipData, planet: PlanetData | undefined): boolean {
    if (!planet || planet.government === undefined || planet.government < 0) {
        return true;
    }
    return ship.inherentGovt === planet.government || ship.inherentGovt < 0;
}

function hashRank(seed: string): number {
    let hash = 2166136261;
    for (let i = 0; i < seed.length; i++) {
        hash ^= seed.charCodeAt(i);
        hash = Math.imul(hash, 16777619);
    }
    return hash >>> 0;
}

export function shipDataToEscortCandidate(ship: ShipData): EscortCandidate {
    const cost = Math.max(10_000, Math.floor(ship.cost));
    return {
        id: ship.id,
        shipType: ship.name || ship.longName || ship.id,
        terms: escortTerms(ship.id, { cost }),
        shields: Math.round(ship.physics?.shield ?? 0),
        armor: Math.round(ship.physics?.armor ?? 0),
        speed: Math.round(ship.physics?.speed ?? 0),
        pictId: ship.targetPict ?? ship.pict,
    };
}

/**
 * Resolve real hireable escort mercenaries for a Spaceport Bar using retail
 * ShipData matching the planet's technology level, government, and daily
 * `HireRandom` rolls.
 */
export async function resolveBarEscortCandidates(
    gameData: GameDataInterface,
    planetId: string,
    playerState?: Pick<PlayerState, 'gameDate' | 'gameMode'>,
    maxCandidates = MAX_BAR_ESCORT_CANDIDATES,
): Promise<EscortCandidate[]> {
    const [planet, ids] = await Promise.all([
        gameData.data.Planet.get(planetId).catch(() => undefined),
        gameData.ids,
    ]);
    const isConquest = playerState?.gameMode === 'conquest'
        || playerState?.gameMode === 'ffa'
        || playerState?.gameMode === 'ffa_mega';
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

    const gameDate = playerState?.gameDate ?? 0;
    const localTech = validShips.filter(s => isPlanetCompatibleShip(s, planet));
    const localPool = localTech.length > 0 ? localTech : validShips;
    const localGovt = localPool.filter(s => isGovernmentCompatibleShip(s, planet));
    const preferredPool = localGovt.length > 0 ? localGovt : localPool;

    // 1. Authentic daily shïp/HireRandom offers from local government & tech pool
    const hireablePool = preferredPool.filter(s => s.hireRandom > 0);
    const dailyOffers = availableEscortOffers(hireablePool, planetId, gameDate);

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
                hashRank(`${planetId}:${Math.floor(gameDate)}:${a.id}`)
                - hashRank(`${planetId}:${Math.floor(gameDate)}:${b.id}`),
            );
        for (const ship of supplementalSource) {
            addUnique(ship);
            if (chosen.length >= Math.min(4, maxCandidates)) break;
        }
    }

    chosen.sort((a, b) => a.cost - b.cost);
    return chosen.map(shipDataToEscortCandidate);
}
