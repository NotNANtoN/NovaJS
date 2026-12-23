import { MockGameData } from 'novadatainterface/MockGameData';
import { getDefaultSystemData } from 'novadatainterface/SystemData';
import { makeBrowserSystem } from './make_browser_system';
import { makeSystem } from './make_system';
import { PlatformResource } from './platform_plugin';
import { createInitialPlayerState, PlayerStorePort } from './player_state';

function makeTestGameData(): MockGameData {
    const gameData = new MockGameData();
    gameData.data.System.map.set('nova:130', {
        ...getDefaultSystemData(),
        id: 'nova:130',
        planets: [],
        links: [],
    });
    return gameData;
}

function makeStubPlayerStore(): PlayerStorePort {
    return {
        ready: Promise.resolve(),
        getTokenForPeer: () => 'test-token',
        get: async () => undefined,
        getOrCreate: async () => createInitialPlayerState(),
        save: async () => undefined,
        bindPeer: () => {},
        flush: async () => undefined,
        getSnapshots: async () => [],
        snapshot: async () => {
            throw new Error('not used in system graph test');
        },
        archiveSnapshot: async () => {
            throw new Error('not used in system graph test');
        },
        restoreSnapshot: async () => undefined,
    };
}

export function buildTestSystemWorld(platform: 'node' | 'browser') {
    const gameData = makeTestGameData();
    const world = platform === 'node'
        ? makeSystem('nova:130', gameData, makeStubPlayerStore())
        : makeBrowserSystem('nova:130', gameData);
    world.resources.set(PlatformResource, platform);
    return world;
}
