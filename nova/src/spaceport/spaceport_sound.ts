import type { GameData } from '../client/gamedata/GameData';
import { getMasterVolume } from '../display/music';
import { playSpaceportCueViaDspBus } from '../display/sound_dsp';

/**
 * Play a one-shot UI/spaceport sound effect at the current master volume,
 * routing through the shared WebAudio docking-bay reverb bus when available
 * and swallowing missing/failed audio loads silently.
 */
export function playSpaceportSound(
    gameData: Pick<GameData, 'data'> | undefined,
    id: string,
): void {
    void gameData?.data?.Sound?.get(id).then(sound => {
        const vol = getMasterVolume();
        if (!playSpaceportCueViaDspBus(sound, id, vol)) {
            sound.play({ volume: vol });
        }
    }).catch(() => undefined);
}
