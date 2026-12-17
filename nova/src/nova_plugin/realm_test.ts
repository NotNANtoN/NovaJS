import 'jasmine';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { MockGameData } from 'novadatainterface/MockGameData';
import { MockCommunicator } from 'nova_ecs/plugins/mock_communicator';
import { multiplayer } from 'nova_ecs/plugins/multiplayer_plugin';
import { World } from 'nova_ecs/world';
import { MultiRoom } from '../communication/multi_room_communicator';
import { PlayerStore } from '../server/player_store';
import { GameDataResource } from './game_data_resource';
import { MultiRoomResource, SystemComponent } from './nova_plugin';
import { createInitialPlayerState, PlayerStoreResource } from './player_state';
import {
    normalizeRealmMode,
    parseRealmRoomId,
    RealmModeResource,
    realmRoomId,
} from './realm';
import { ServerPlugin } from './server_plugin';
import { SystemIdResource } from './system_id_resource';

describe('Cross-Mode Realm Isolation', () => {
    it('partitions room IDs by game mode and preserves raw systemId when omitted', () => {
        expect(realmRoomId('story', 'nova:130')).toBe('story:nova:130');
        expect(realmRoomId('conquest', 'nova:130')).toBe('conquest:nova:130');
        // Legacy sandbox mode/prefix normalizes cleanly into story
        expect(realmRoomId('sandbox', 'nova:130')).toBe('story:nova:130');
        expect(realmRoomId('story', 'sandbox:nova:130')).toBe('story:nova:130');
        // Backward compatibility when gameMode is omitted
        expect(realmRoomId(undefined, 'nova:130')).toBe('nova:130');
        expect(realmRoomId('', 'nova:130')).toBe('nova:130');
        // Idempotent when already prefixed
        expect(realmRoomId('story', 'story:nova:130')).toBe('story:nova:130');
        expect(realmRoomId('conquest', 'story:nova:130')).toBe('conquest:nova:130');
    });

    it('parses realm-scoped and legacy room IDs cleanly', () => {
        expect(parseRealmRoomId('story:nova:130')).toEqual({
            gameMode: 'story',
            systemId: 'nova:130',
        });
        expect(parseRealmRoomId('conquest:nova:130')).toEqual({
            gameMode: 'conquest',
            systemId: 'nova:130',
        });
        expect(parseRealmRoomId('sandbox:nova:130')).toEqual({
            gameMode: 'story',
            systemId: 'nova:130',
        });
        expect(parseRealmRoomId('nova:130')).toEqual({
            systemId: 'nova:130',
        });
        expect(normalizeRealmMode('sandbox')).toBe('story');
        expect(normalizeRealmMode('unknown')).toBe('story');
        expect(normalizeRealmMode(42)).toBe('story');
    });

    it('spawns isolated ECS worlds per realm in ServerPlugin for the same star system', async () => {
        const peers = new Map<string, MockCommunicator>();
        const server = new MockCommunicator('server', peers) as MockCommunicator & {
            getPlayerToken?: (peer: string) => string | undefined;
        };
        server.getPlayerToken = peer => `token-${peer}`;
        const storyClient = new MockCommunicator('story-pilot', peers);
        const conquestClient = new MockCommunicator('conquest-pilot', peers);
        const legacyClient = new MockCommunicator('legacy-pilot', peers);
        peers.set('server', server);
        peers.set('story-pilot', storyClient);
        peers.set('conquest-pilot', conquestClient);
        peers.set('legacy-pilot', legacyClient);

        const serverMultiRoom = new MultiRoom(server);
        const storyMultiRoom = new MultiRoom(storyClient);
        const conquestMultiRoom = new MultiRoom(conquestClient);
        const legacyMultiRoom = new MultiRoom(legacyClient);

        const gameData = new MockGameData();
        const systemId = 'nova:130';
        const baseIds = await gameData.ids;
        Object.defineProperty(gameData, 'ids', {
            value: Promise.resolve({
                ...baseIds,
                System: [systemId],
            }),
        });
        const store = {
            ready: Promise.resolve(),
            bindPeer: () => {},
            getTokenForPeer: (peer: string) => `token-${peer}`,
            get: async () => undefined,
            getSnapshots: async () => [],
        };

        const rootWorld = new World('server-realm-isolation-test');
        rootWorld.resources.set(GameDataResource, gameData);
        rootWorld.resources.set(MultiRoomResource, serverMultiRoom);
        rootWorld.resources.set(PlayerStoreResource, store as any);
        await rootWorld.addPlugin(multiplayer(server));
        await rootWorld.addPlugin(ServerPlugin);

        const storyRoomId = realmRoomId('story', systemId);
        const conquestRoomId = realmRoomId('conquest', systemId);

        const storyRoom = storyMultiRoom.join(storyRoomId);
        const conquestRoom = conquestMultiRoom.join(conquestRoomId);
        const legacyRoom = legacyMultiRoom.join(systemId);
        await new Promise(resolve => setTimeout(resolve, 20));

        expect(storyRoom.peers.current.value.has('server')).toBeTrue();
        expect(conquestRoom.peers.current.value.has('server')).toBeTrue();
        expect(legacyRoom.peers.current.value.has('server')).toBeTrue();

        const storyWorld = rootWorld.entities.get(storyRoomId)?.components.get(SystemComponent);
        const conquestWorld = rootWorld.entities.get(conquestRoomId)?.components.get(SystemComponent);
        const legacyWorld = rootWorld.entities.get(systemId)?.components.get(SystemComponent);

        expect(storyWorld).toBeDefined();
        expect(conquestWorld).toBeDefined();
        expect(legacyWorld).toBeDefined();
        expect(storyWorld).not.toBe(conquestWorld);
        expect(storyWorld?.resources.get(SystemIdResource)).toBe(systemId);
        expect(conquestWorld?.resources.get(SystemIdResource)).toBe(systemId);
        expect(storyWorld?.resources.get(RealmModeResource)).toBe('story');
        expect(conquestWorld?.resources.get(RealmModeResource)).toBe('conquest');

        // Story and Conquest peers never appear in each other's rooms
        expect(storyRoom.peers.current.value.has('conquest-pilot')).toBeFalse();
        expect(conquestRoom.peers.current.value.has('story-pilot')).toBeFalse();
    });

    it('scopes PlayerStore.getAllPilotsSummary by gameMode', async () => {
        const dir = await mkdtemp(join(tmpdir(), 'novajs-realm-pilots-'));
        try {
            const store = new PlayerStore(join(dir, 'players.json'));
            const storyPilot = createInitialPlayerState();
            storyPilot.pilotName = 'Story Hero';
            storyPilot.gameMode = 'story';
            storyPilot.wingId = 'wing:alpha';

            const conquestPilot = createInitialPlayerState();
            conquestPilot.pilotName = 'Conquest Commander';
            conquestPilot.gameMode = 'conquest';

            await store.save('tok-story', storyPilot);
            await store.save('tok-conquest', conquestPilot);

            const storyOnly = await store.getAllPilotsSummary('story');
            expect(storyOnly.map(p => p.pilotName)).toEqual(['Story Hero']);
            expect(storyOnly[0].wingId).toBe('wing:alpha');
            expect(storyOnly[0].gameMode).toBe('story');

            const conquestOnly = await store.getAllPilotsSummary('conquest');
            expect(conquestOnly.map(p => p.pilotName)).toEqual(['Conquest Commander']);

            const all = await store.getAllPilotsSummary();
            expect(all.length).toBe(2);
        } finally {
            await rm(dir, { recursive: true, force: true });
        }
    });

    it('logs a warning instead of silently ignoring joins to unknown system rooms', async () => {
        const peers = new Map<string, MockCommunicator>();
        const server = new MockCommunicator('server', peers);
        const client = new MockCommunicator('pilot-unknown', peers);
        peers.set('server', server);
        peers.set('pilot-unknown', client);

        const serverMultiRoom = new MultiRoom(server);
        const clientMultiRoom = new MultiRoom(client);

        const gameData = new MockGameData();
        const baseIds = await gameData.ids;
        Object.defineProperty(gameData, 'ids', {
            value: Promise.resolve({
                ...baseIds,
                System: ['nova:130'],
            }),
        });
        const store = {
            ready: Promise.resolve(),
            bindPeer: () => {},
            getTokenForPeer: () => 'tok',
            get: async () => undefined,
            getSnapshots: async () => [],
        };

        const rootWorld = new World('server-unknown-room-warn-test');
        rootWorld.resources.set(GameDataResource, gameData);
        rootWorld.resources.set(MultiRoomResource, serverMultiRoom);
        rootWorld.resources.set(PlayerStoreResource, store as any);
        await rootWorld.addPlugin(multiplayer(server));
        await rootWorld.addPlugin(ServerPlugin);

        const warnSpy = spyOn(console, 'warn');
        clientMultiRoom.join('story:nova:99999');
        await new Promise(resolve => setTimeout(resolve, 20));

        expect(rootWorld.entities.has('story:nova:99999')).toBeFalse();
        expect(warnSpy).toHaveBeenCalled();
        const warningText = warnSpy.calls.allArgs().map(a => a.join(' ')).join('\n');
        expect(warningText).toContain('story:nova:99999');
        expect(warningText).toContain('nova:99999');
    });
});
