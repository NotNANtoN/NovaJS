import 'jasmine';
import { Database } from 'bun:sqlite';
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { MockGameData } from 'novadatainterface/MockGameData';
import { getDefaultShipData } from 'novadatainterface/ShipData';
import { getDefaultSystemData } from 'novadatainterface/SystemData';
import { MockCommunicator } from 'nova_ecs/plugins/mock_communicator';
import { multiplayer } from 'nova_ecs/plugins/multiplayer_plugin';
import { World } from 'nova_ecs/world';
import { MultiRoom } from '../communication/multi_room_communicator';
import {
    CONQUEST_SOL_SYSTEM,
    ConquestBotComponent,
    FEDERATION_GOVT,
} from '../nova_plugin/conquest_config';
import {
    ArenaStateStoreResource,
    ConquestMatchController,
} from '../nova_plugin/conquest_match';
import { GameDataResource } from '../nova_plugin/game_data_resource';
import { MultiRoomResource, SystemComponent } from '../nova_plugin/nova_plugin';
import { PlayerStoreResource } from '../nova_plugin/player_state';
import {
    ArenaAutoWarmRealmsResource,
    ArenaRealmHandlesResource,
    ConquestIdleShutdownMsResource,
    realmRoomId,
    ServerPlugin,
} from '../nova_plugin/server_plugin';
import { ArenaStateStore } from './arena_state_store';
import { PlayerStore } from './player_store';

function makeMinimalFfaGameData(): MockGameData {
    const gameData = new MockGameData();
    gameData.data.System.map.set(CONQUEST_SOL_SYSTEM, {
        ...getDefaultSystemData(),
        id: CONQUEST_SOL_SYSTEM,
        name: 'Sol',
        planets: [],
        links: [],
    });
    for (const id of ['nova:128', 'nova:129', 'nova:140', 'nova:173', 'nova:174', 'nova:175']) {
        gameData.data.Ship.map.set(id, {
            ...getDefaultShipData(),
            id,
            name: `Ship ${id}`,
        });
    }
    return gameData;
}

describe('ArenaStateStore and persistent FFA worlds', () => {
    let tmpDir: string;

    beforeEach(async () => {
        tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'novajs-arena-store-'));
    });

    afterEach(async () => {
        await fs.rm(tmpDir, { recursive: true, force: true });
    });

    it('persists and restores upgraded FFA bot rosters, cargo, outfits, and leaderboard atomically on disk', async () => {
        const filePath = path.join(tmpDir, 'arena_state.json');
        const store = new ArenaStateStore(filePath);
        await store.ready;

        const controller = new ConquestMatchController({ ruleset: 'ffa_mega' }, 1_000);
        const due = controller.claimDueHomeLaunch(CONQUEST_SOL_SYSTEM, 1_000)!;
        expect(due).toBeDefined();
        controller.markBotSpawned(due.botId, CONQUEST_SOL_SYSTEM, 'bot-entity-1', 'nova:174');
        controller.syncRosterBotProgress(
            due.botId,
            CONQUEST_SOL_SYSTEM,
            6,
            185_000,
            'bot-entity-1',
            { 'nova:193': 2, 'nova:270': 1 },
            'nova:174',
            [{ commodity: 'Precious Metals', tons: 14, originPlanetId: 'nova:128', originSystemId: CONQUEST_SOL_SYSTEM }],
        );
        controller.recordKill({
            killerId: due.botId,
            killerName: due.callsign,
            killerFaction: due.faction,
            killerTier: 6,
            systemId: CONQUEST_SOL_SYSTEM,
            isBot: true,
            victimTier: 4,
            bounty: 60_000,
            now: 2_000,
        });

        store.saveRealm('ffa_mega', controller.exportPersistentState(2_500));
        await store.flush();

        // Reload in a brand-new ArenaStateStore + ConquestMatchController (simulating server restart/redeploy)
        const reloadedStore = new ArenaStateStore(filePath);
        await reloadedStore.ready;
        const saved = reloadedStore.getRealm('ffa_mega');
        expect(saved).toBeDefined();

        const restored = new ConquestMatchController({ ruleset: 'ffa_mega' }, 5_000);
        expect(restored.restorePersistentState(saved!, 5_000)).toBeTrue();

        const restoredBot = restored.getRosterBot(due.botId)!;
        expect(restoredBot.pendingResume).toBeTrue();
        expect(restoredBot.tier).toBe(6);
        expect(restoredBot.gatheredCredits).toBe(185_000);
        expect(restoredBot.kills).toBe(1);
        expect(restoredBot.shipId).toBe('nova:174');
        expect(restoredBot.ownedOutfits).toEqual({ 'nova:193': 2, 'nova:270': 1 });
        expect(restoredBot.carriedCargo?.length).toBe(1);
        expect(restoredBot.carriedCargo?.[0]?.tons).toBe(14);
        expect(restored.getState().topPilots[0]?.id).toBe(due.botId);
        expect(restored.getState().topPilots[0]?.tier).toBe(6);

        // Claiming via claimDueResumeLaunch MUST preserve tier/outfits/credits/cargo (not wipe to Tier 0!)
        const resumed = restored.claimDueResumeLaunch(CONQUEST_SOL_SYSTEM, 5_000)!;
        expect(resumed.botId).toBe(due.botId);
        expect(resumed.tier).toBe(6);
        expect(resumed.gatheredCredits).toBe(185_000);
        expect(resumed.ownedOutfits).toEqual({ 'nova:193': 2, 'nova:270': 1 });
        expect(resumed.carriedCargo?.[0]?.tons).toBe(14);
        expect(resumed.pendingResume).toBeFalse();
    });

    it('recovers gracefully from corrupt arena_state.json without crashing startup', async () => {
        const filePath = path.join(tmpDir, 'corrupt_arena_state.json');
        await fs.writeFile(filePath, '{ not valid json', 'utf8');
        const warnSpy = spyOn(console, 'warn');

        const store = new ArenaStateStore(filePath);
        await store.ready;
        expect(store.getRealm('ffa_mega')).toBeUndefined();
        expect(warnSpy).toHaveBeenCalled();
    });

    it('auto-warms ffa_mega on startup, hibernates without wiping bots on idle timeout, and resumes upgraded bots across server restart until admin reset', async () => {
        const gameData = makeMinimalFfaGameData();
        const playerStore = new PlayerStore(path.join(tmpDir, 'players.json'));
        const arenaPath = path.join(tmpDir, 'arena_state.json');
        const arenaStore1 = new ArenaStateStore(arenaPath);
        await Promise.all([playerStore.ready, arenaStore1.ready]);

        const createServerWorld = async (arenaStore: ArenaStateStore) => {
            const serverComm = new MockCommunicator('server');
            serverComm.servers.value.add('server');
            const serverMultiRoom = new MultiRoom(serverComm);
            const rootWorld = new World('ffa-persistence-root');
            rootWorld.resources.set(GameDataResource, gameData);
            rootWorld.resources.set(MultiRoomResource, serverMultiRoom);
            rootWorld.resources.set(PlayerStoreResource, playerStore);
            rootWorld.resources.set(ArenaStateStoreResource, arenaStore);
            rootWorld.resources.set(ArenaAutoWarmRealmsResource, ['ffa_mega']);
            rootWorld.resources.set(ConquestIdleShutdownMsResource, 180);
            await rootWorld.addPlugin(multiplayer(serverComm));
            await rootWorld.addPlugin(ServerPlugin);
            return { rootWorld, serverComm, serverMultiRoom };
        };

        const waitForRoom = async (rootWorld: World, roomId: string, present: boolean) => {
            const deadline = Date.now() + 2_000;
            while (Date.now() < deadline) {
                if (rootWorld.entities.has(roomId) === present) return;
                await new Promise(resolve => setTimeout(resolve, 10));
            }
        };

        // 1. Boot Server #1 -> ffa_mega auto-warms immediately even with 0 human players!
        const s1 = await createServerWorld(arenaStore1);
        const megaRoomId = realmRoomId('ffa_mega', CONQUEST_SOL_SYSTEM);
        await waitForRoom(s1.rootWorld, megaRoomId, true);
        expect(s1.rootWorld.entities.has(megaRoomId)).toBeTrue();

        // Advance a bot (already launched by initial room step or fresh slot) to Tier 5 with credits & outfits
        const handles1 = s1.rootWorld.resources.get(ArenaRealmHandlesResource)!;
        const bot0 = handles1.ffa_mega.controller.getRoster()[0]!;
        const activeUuid = bot0.entityUuid ?? 'live-bot-1';
        handles1.ffa_mega.controller.markBotSpawned(bot0.botId, CONQUEST_SOL_SYSTEM, activeUuid, 'nova:174');
        handles1.ffa_mega.controller.syncRosterBotProgress(
            bot0.botId,
            CONQUEST_SOL_SYSTEM,
            5,
            120_000,
            activeUuid,
            { 'nova:193': 1 },
            'nova:174',
        );
        handles1.ffa_mega.controller.recordKill({
            killerId: bot0.botId,
            killerName: bot0.callsign,
            killerFaction: bot0.faction,
            killerTier: 5,
            systemId: CONQUEST_SOL_SYSTEM,
            isBot: true,
            victimTier: 2,
            bounty: 25_000,
            now: Date.now(),
        });

        // 2. Idle hibernation fires -> room closes to save CPU, BUT bot tier & leaderboard stay intact!
        await waitForRoom(s1.rootWorld, megaRoomId, false);
        expect(s1.rootWorld.entities.has(megaRoomId)).toBeFalse();
        const hibernatedBot = handles1.ffa_mega.controller.getRosterBot(bot0.botId)!;
        expect(hibernatedBot.pendingResume).toBeTrue();
        expect(hibernatedBot.tier).toBe(5);
        expect(hibernatedBot.gatheredCredits).toBe(120_000);
        expect(handles1.ffa_mega.controller.getState().topPilots[0]?.id).toBe(bot0.botId);

        await s1.rootWorld.removeAllPlugins();
        await arenaStore1.flush();

        // 3. Boot Server #2 from the same disk file -> restored Tier 5 bot resumes directly into the live world!
        const arenaStore2 = new ArenaStateStore(arenaPath);
        await arenaStore2.ready;
        const s2 = await createServerWorld(arenaStore2);
        await waitForRoom(s2.rootWorld, megaRoomId, true);

        const handles2 = s2.rootWorld.resources.get(ArenaRealmHandlesResource)!;
        const restoredBot = handles2.ffa_mega.controller.getRosterBot(bot0.botId)!;
        expect(restoredBot.tier).toBe(5);
        expect(restoredBot.gatheredCredits).toBe(120_000);

        const megaWorld = s2.rootWorld.entities.get(megaRoomId)?.components.get(SystemComponent);
        expect(megaWorld).toBeDefined();
        // Step the mega system room a few ticks so the resumed Tier 5 bot launches from its planet!
        for (let i = 0; i < 6; i++) {
            megaWorld!.step();
        }
        const spawnedTier5 = [...megaWorld!.entities.values()].find(
            e => e.components.get(ConquestBotComponent)?.botId === bot0.botId,
        );
        expect(spawnedTier5).toBeDefined();
        expect(spawnedTier5!.components.get(ConquestBotComponent)?.tier).toBe(5);
        expect(spawnedTier5!.components.get(ConquestBotComponent)?.gatheredCredits).toBe(120_000);
        expect(spawnedTier5!.components.get(ConquestBotComponent)?.factionGovt).toBe(
            bot0.faction === 'federation' ? FEDERATION_GOVT : bot0.factionGovt,
        );

        // 4. Explicit Admin resetBots wipes bots and persists the clean Tier 0 reset to disk!
        handles2.ffa_mega.resetBots(Date.now(), 'Admin reset');
        await arenaStore2.flush();

        const arenaStore3 = new ArenaStateStore(arenaPath);
        await arenaStore3.ready;
        const afterAdminReset = arenaStore3.getRealm('ffa_mega')!;
        expect(afterAdminReset.roster.every(b => b.tier === 0 && b.gatheredCredits === 0)).toBeTrue();

        await s2.rootWorld.removeAllPlugins();
        await arenaStore3.close();
        await arenaStore2.close();
        await arenaStore1.close();
        await playerStore.close();
    });

    it('migrates legacy arena_state.json once, writes only dirty realms, and checkpoints WAL on close()', async () => {
        const filePath = path.join(tmpDir, 'arena_state.json');
        const megaCtrl = new ConquestMatchController({ ruleset: 'ffa_mega' }, 1_000);
        const conquestCtrl = new ConquestMatchController({ ruleset: 'conquest' }, 1_000);
        const megaState = megaCtrl.exportPersistentState(2_000);
        const conquestState = conquestCtrl.exportPersistentState(2_000);
        conquestState.matchNumber = 7;

        await fs.writeFile(filePath, JSON.stringify({
            schemaVersion: megaState.schemaVersion,
            realms: {
                ffa_mega: megaState,
                conquest: conquestState,
            },
        }), 'utf8');

        const store = new ArenaStateStore(filePath);
        await store.ready;
        expect(store.filePath).toBe(filePath);
        expect(store.dbPath).toBe(path.join(tmpDir, 'arena_state.sqlite'));
        expect(store.getRealm('conquest')?.matchNumber).toBe(7);
        expect(store.getRealm('ffa_mega')?.ruleset).toBe('ffa_mega');

        // Legacy JSON was archived after atomic migration into SQLite.
        const files = await fs.readdir(tmpDir);
        expect(files).not.toContain('arena_state.json');
        expect(files.some(f => f.startsWith('arena_state.json.migrated.'))).toBeTrue();

        // Install an AFTER UPDATE audit trigger to prove saving only ffa_mega does not touch conquest row.
        const auditDb = new Database(store.dbPath);
        auditDb.exec(`
            CREATE TABLE arena_update_audit (realm TEXT NOT NULL);
            CREATE TRIGGER audit_arena_updates
            AFTER UPDATE ON arena_realms
            BEGIN
                INSERT INTO arena_update_audit (realm) VALUES (NEW.realm);
            END;
        `);
        auditDb.close();

        const updatedMega = megaCtrl.exportPersistentState(9_000);
        updatedMega.matchNumber = 3;
        store.saveRealm('ffa_mega', updatedMega);
        await store.flush();
        await store.close();

        const walStat = await fs.stat(`${store.dbPath}-wal`).catch(() => undefined);
        expect(walStat === undefined || walStat.size === 0).toBeTrue();

        const verifyDb = new Database(store.dbPath, { readonly: true });
        try {
            const updatedRealms = verifyDb
                .query<{ realm: string }>('SELECT realm FROM arena_update_audit')
                .all()
                .map(r => r.realm);
            expect(updatedRealms).toEqual(['ffa_mega']);
        } finally {
            verifyDb.close();
        }

        const reopened = new ArenaStateStore(filePath);
        await reopened.ready;
        expect(reopened.getRealm('ffa_mega')?.matchNumber).toBe(3);
        expect(reopened.getRealm('conquest')?.matchNumber).toBe(7);
        await reopened.close();
    });

    it('self-heals a corrupt arena_state.sqlite by quarantining it and remaining writable', async () => {
        const filePath = path.join(tmpDir, 'arena_state.json');
        const dbPath = path.join(tmpDir, 'arena_state.sqlite');
        await fs.writeFile(dbPath, 'corrupt non-sqlite bytes', 'utf8');
        const warnSpy = spyOn(console, 'warn');

        const store = new ArenaStateStore(filePath);
        await store.ready;
        expect(warnSpy).toHaveBeenCalled();
        expect(store.getRealm('ffa_mega')).toBeUndefined();

        const filesAfterRecover = await fs.readdir(tmpDir);
        expect(filesAfterRecover.some(f => f.startsWith('arena_state.sqlite.corrupt.'))).toBeTrue();

        // Store MUST remain fully writable and persist future realm saves cleanly!
        const ctrl = new ConquestMatchController({ ruleset: 'ffa_mega' }, 1_000);
        const state = ctrl.exportPersistentState(3_000);
        state.matchNumber = 11;
        store.saveRealm('ffa_mega', state);
        await store.flush();
        await store.close();

        const reopened = new ArenaStateStore(filePath);
        await reopened.ready;
        expect(reopened.getRealm('ffa_mega')?.matchNumber).toBe(11);
        await reopened.close();
    });
});
