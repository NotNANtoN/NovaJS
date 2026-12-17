import { GameDataInterface } from 'novadatainterface/GameDataInterface';
import { Bits64 } from '../nova_plugin/contribute';
import { activeCronIds } from '../nova_plugin/cron_plugin';
import type { OutfitsState } from '../nova_plugin/outfit_plugin';
import { loadPlayerContribute } from '../nova_plugin/player_contribute';
import type { PlayerState } from '../nova_plugin/player_state';

/**
 * Computes the player's Contribute mask from a snapshot of player state and
 * outfits (pass cloned copies if live state may mutate while awaiting game data).
 */
export function contributeForPlayer(
    gameData: GameDataInterface,
    state: Pick<PlayerState, 'shipId'> & Partial<Pick<PlayerState, 'activeRanks' | 'crons'>>,
    outfits: OutfitsState | undefined,
): Promise<Bits64> {
    return loadPlayerContribute(gameData, {
        shipId: state.shipId,
        outfits,
        activeRanks: state.activeRanks ?? [],
        activeCrons: activeCronIds({ crons: state.crons ?? [] }),
    });
}
