import { GameDataInterface } from 'novadatainterface/GameDataInterface';
import { ShipData } from 'novadatainterface/ShipData';
import {
    barEscortHireTerms,
    MAX_BAR_ESCORT_CANDIDATES,
    selectBarEscortShips,
    shipBaseCargoCapacity,
} from '../nova_plugin/escort_terms';
import { PlayerState } from '../nova_plugin/player_state';
import { EscortCandidate } from './hire_escort_dialog';

export { MAX_BAR_ESCORT_CANDIDATES };

export function shipDataToEscortCandidate(ship: ShipData): EscortCandidate {
    return {
        id: ship.id,
        shipType: ship.name || ship.longName || ship.id,
        terms: barEscortHireTerms(ship),
        shields: Math.round(ship.physics?.shield ?? 0),
        armor: Math.round(ship.physics?.armor ?? 0),
        speed: Math.round(ship.physics?.speed ?? 0),
        cargoCapacity: shipBaseCargoCapacity(ship),
        pictId: ship.targetPict ?? ship.pict,
    };
}

/**
 * Resolve real hireable escort mercenaries for a Spaceport Bar using retail
 * ShipData matching the planet's technology level, government, and daily
 * `HireRandom` rolls via the same deterministic selector used by CombatLedger.
 */
export async function resolveBarEscortCandidates(
    gameData: GameDataInterface,
    planetId: string,
    playerState?: Pick<PlayerState, 'gameDate' | 'gameMode'>,
    maxCandidates = MAX_BAR_ESCORT_CANDIDATES,
): Promise<EscortCandidate[]> {
    const ships = await selectBarEscortShips(gameData, planetId, playerState, maxCandidates);
    return ships.map(shipDataToEscortCandidate);
}
