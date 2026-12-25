import type { GameData } from '../client/gamedata/GameData';
import { getMasterVolume } from '../display/music';

/**
 * Play a one-shot UI/spaceport sound effect at the current master volume,
 * swallowing missing/failed audio loads silently.
 */
export function playSpaceportSound(
    gameData: Pick<GameData, 'data'> | undefined,
    id: string,
): void {
    void gameData?.data?.Sound?.get(id).then(sound => {
        sound.play({ volume: getMasterVolume() });
    }).catch(() => undefined);
}
