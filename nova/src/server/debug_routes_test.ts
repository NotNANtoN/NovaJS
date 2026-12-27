import 'jasmine';
import express from 'express';
import { Server } from 'node:http';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Entity } from 'nova_ecs/entity';
import { MultiplayerData } from 'nova_ecs/plugins/multiplayer_plugin';
import { MockGameData } from 'novadatainterface/MockGameData';
import { getDefaultOutfitData } from 'novadatainterface/OutfitData';
import { getDefaultPlanetData } from 'novadatainterface/PlanetData';
import { getDefaultShipData } from 'novadatainterface/ShipData';
import { getDefaultSystemData } from 'novadatainterface/SystemData';
import { getDefaultProjectileWeaponData } from 'novadatainterface/WeaponData';
import { combatLedger } from '../nova_plugin/combat_resources';
import { makeShip } from '../nova_plugin/make_ship';
import { OutfitsStateComponent } from '../nova_plugin/outfit_plugin';
import { createInitialPlayerState, isStellarDestroyed, PlayerStateComponent } from '../nova_plugin/player_state';
import { ShipComponent } from '../nova_plugin/ship_plugin';
import {
    arenaAdminForWorld,
    debugTokenMatches,
    parseDebugAction,
    PilotLocator,
    resolveDebugToken,
} from './debug_routes';
import { PlayerStore } from './player_store';
import { redactPilotToken } from './server_log_buffer';
import { setupRoutes } from './setupRoutes';

describe('debug token helpers', () => {
    it('is disabled unless a non-blank token is configured', () => {
        expect(resolveDebugToken({})).toBeUndefined();
        expect(resolveDebugToken({ NOVA_DEBUG_TOKEN: '   ' })).toBeUndefined();
        expect(resolveDebugToken({}, '')).toBeUndefined();
        expect(resolveDebugToken({}, 'from-settings')).toBe('from-settings');
        expect(resolveDebugToken({ NOVA_DEBUG_TOKEN: ' env ' }, 'from-settings')).toBe('env');
    });

    it('compares tokens exactly', () => {
        expect(debugTokenMatches('secret-token', 'secret-token')).toBeTrue();
        expect(debugTokenMatches('secret-token', 'secret-tokeN')).toBeFalse();
        expect(debugTokenMatches('secret-token', 'secret')).toBeFalse();
        expect(debugTokenMatches('secret-token', '')).toBeFalse();
        expect(debugTokenMatches('secret-token', undefined)).toBeFalse();
        expect(debugTokenMatches('secret-token', ['secret-token'])).toBeFalse();
    });

    it('validates action bodies', () => {
        expect(parseDebugAction({ action: 'ship', shipId: 'nova:128' }))
            .toEqual({ action: 'ship', shipId: 'nova:128' });
        expect(parseDebugAction({ action: 'ship', shipId: '../etc' })).toBeUndefined();
        expect(parseDebugAction({ action: 'credits', mode: 'set', amount: 1.5 })).toBeUndefined();
        expect(parseDebugAction({ action: 'credits', mode: 'mint', amount: 5 })).toBeUndefined();
        expect(parseDebugAction({ action: 'ammo', outfitId: 'nova:139', count: -1 })).toBeUndefined();
        expect(parseDebugAction({ action: 'stellar', planetId: 'nova:128', destroyed: 'yes' })).toBeUndefined();
        expect(parseDebugAction({ action: 'eval', code: 'x' })).toBeUndefined();
        expect(parseDebugAction(null)).toBeUndefined();
    });
});

describe('/debug routes', () => {
    const TOKEN = 'test-debug-token-123';
    let directory: string;
    let playerStore: PlayerStore;
    let server: Server | undefined;
    let baseUrl: string;
    let gameData: MockGameData;
    let logs: string[];
    let pilot: { entities: Map<string, Entity>; uuid: string; entity: Entity } | undefined;

    async function start(token: string | undefined) {
        const app = express();
        logs = [];
        const locatePilot: PilotLocator = playerToken =>
            playerToken === 'pilot' ? pilot : undefined;
        setupRoutes(gameData, app, '/dev/null', '/dev/null', '/dev/null', '/dev/null',
            undefined, playerStore, { token, locatePilot, log: message => logs.push(message) });
        await new Promise<void>(resolve => {
            server = app.listen(0, '127.0.0.1', () => resolve());
        });
        const address = server!.address();
        if (!address || typeof address === 'string') throw new Error('No TCP port');
        baseUrl = `http://127.0.0.1:${address.port}`;
    }

    const action = (body: Record<string, unknown>) => fetch(`${baseUrl}/debug/action`, {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ token: TOKEN, playerToken: 'pilot', ...body }),
    });

    beforeEach(async () => {
        directory = await mkdtemp(join(tmpdir(), 'novajs-debug-'));
        playerStore = new PlayerStore(join(directory, 'players.json'));
        await playerStore.ready;
        gameData = new MockGameData();
        gameData.data.Ship.map.set('nova:128', { ...getDefaultShipData(), id: 'nova:128',
            name: 'Shuttle', fuelCapacity: 300, cargoCapacity: 10, outfits: {} });
        gameData.data.Ship.map.set('nova:381', { ...getDefaultShipData(), id: 'nova:381',
            name: 'Kestrel', fuelCapacity: 200, cargoCapacity: 60, outfits: { 'nova:139': 4, 'nova:138': 1 } });
        gameData.data.Outfit.map.set('nova:138', { ...getDefaultOutfitData(), id: 'nova:138', weapons: { 'nova:136': 1 } });
        gameData.data.Outfit.map.set('nova:139', { ...getDefaultOutfitData(), id: 'nova:139' });
        gameData.data.Weapon.map.set('nova:136', { ...getDefaultProjectileWeaponData(), id: 'nova:136',
            ammoType: ['outfit', 'nova:139'] });
        gameData.data.Planet.map.set('nova:300', { ...getDefaultPlanetData(), id: 'nova:300',
            name: 'Target', strength: 100, deadTime: 4, onDestroy: 'b50', onRegen: 'b51' });
        pilot = undefined;
    });

    afterEach(async () => {
        if (server) {
            await new Promise<void>((resolve, reject) =>
                server!.close(error => error ? reject(error) : resolve()));
            server = undefined;
        }
        await playerStore.flush();
        await rm(directory, { recursive: true, force: true });
    });

    it('is 404 when NOVA_DEBUG_TOKEN is unset', async () => {
        await start(undefined);
        expect((await fetch(`${baseUrl}/debug/status?token=${TOKEN}`)).status).toBe(404);
        expect((await action({ action: 'refuel' })).status).toBe(404);
        // The index.html catch-all must not answer instead.
        expect((await fetch(`${baseUrl}/debug/anything`)).status).toBe(404);
    });

    it('requires the debug token', async () => {
        await start(TOKEN);
        expect((await fetch(`${baseUrl}/debug/status`)).status).toBe(403);
        expect((await fetch(`${baseUrl}/debug/status?token=wrong`)).status).toBe(403);
        const ok = await fetch(`${baseUrl}/debug/status?token=${TOKEN}`);
        expect(ok.status).toBe(200);
        expect(await ok.json()).toEqual({ ok: true });
        expect((await action({ action: 'refuel', token: 'wrong' })).status).toBe(403);
        expect(logs.some(line => line.startsWith('[DEBUG] Rejected debug token'))).toBeTrue();
    });

    it('requires the pilot token and a valid action', async () => {
        await start(TOKEN);
        expect((await action({ action: 'refuel', playerToken: undefined })).status).toBe(400);
        expect((await action({ action: 'nope' })).status).toBe(400);
        // Never initializes a pilot from HTTP.
        expect((await action({ action: 'refuel' })).status).toBe(409);
        expect(await playerStore.get('pilot')).toBeUndefined();
    });

    it('throttles repeated bad tokens', async () => {
        const app = express();
        setupRoutes(gameData, app, '/dev/null', '/dev/null', '/dev/null', '/dev/null',
            undefined, playerStore, { token: TOKEN, maxFailures: 2, log: () => undefined });
        await new Promise<void>(resolve => { server = app.listen(0, '127.0.0.1', () => resolve()); });
        const address = server!.address();
        if (!address || typeof address === 'string') throw new Error('No TCP port');
        const url = `http://127.0.0.1:${address.port}/debug/status`;
        expect((await fetch(`${url}?token=a`)).status).toBe(403);
        expect((await fetch(`${url}?token=b`)).status).toBe(403);
        expect((await fetch(`${url}?token=${TOKEN}`)).status).toBe(429);
    });

    it('switches the combat authority hull with fuel clamp and hull ammo', async () => {
        await start(TOKEN);
        const authority = await combatLedger(playerStore, gameData).get('pilot');
        expect(authority.balance.shipId).toBe('nova:128');
        authority.balance.fuel = 300;
        authority.balance.ammo['nova:139'] = 50;
        authority.installedOutfits.set('pre-switch-launcher', 2);
        const prevBayEpoch = authority.bayResetEpoch;
        const entity = makeShip(gameData.data.Ship.map.get('nova:128')!);
        entity.components.set(PlayerStateComponent, createInitialPlayerState());
        entity.components.set(MultiplayerData, { owner: 'peer' });
        pilot = { entities: new Map([['ship', entity]]), uuid: 'ship', entity };

        const response = await action({ action: 'ship', shipId: 'nova:381' });
        expect(response.status).toBe(200);
        const body = await response.json() as { balance: { shipId: string; fuel: number; ammo: Record<string, number> } };
        expect(body.balance.shipId).toBe('nova:381');
        expect(body.balance.fuel).toBe(200);
        expect(body.balance.ammo['nova:139']).toBe(4);
        expect(authority.balance.shipId).toBe('nova:381');
        expect(authority.installedOutfits.has('pre-switch-launcher')).toBeFalse();
        expect(authority.installedOutfits.get('nova:138')).toBe(1);
        expect(authority.bayResetEpoch).toBe(prevBayEpoch + 1);
        expect(entity.components.get(ShipComponent)?.id).toBe('nova:381');
        expect(entity.components.get(PlayerStateComponent)?.shipId).toBe('nova:381');
        expect(entity.components.get(OutfitsStateComponent)?.get('nova:138')?.count).toBe(1);
        expect((await playerStore.get('pilot'))?.shipId).toBe('nova:381');
        const expectedTag = `[${redactPilotToken('pilot')}]`;
        expect(logs.some(line => line.includes(`[DEBUG] ${expectedTag} ship {"shipId":"nova:381"} ok`))).toBeTrue();
        expect(logs.some(line => line.includes('[pilot:pilot]'))).toBeFalse();

        expect((await action({ action: 'ship', shipId: 'nova:999' })).status).toBe(400);
        authority.landed = 'port';
        expect((await action({ action: 'ship', shipId: 'nova:128' })).status).toBe(409);
    });

    it('sets and adds credits in the ledger and the store', async () => {
        await start(TOKEN);
        const authority = await combatLedger(playerStore, gameData).get('pilot');
        let response = await action({ action: 'credits', mode: 'set', amount: 1_000_000 });
        expect(response.status).toBe(200);
        expect((await response.json() as { credits: number }).credits).toBe(1_000_000);
        response = await action({ action: 'credits', mode: 'add', amount: -2_000_000 });
        expect((await response.json() as { credits: number }).credits).toBe(0);
        response = await action({ action: 'credits', mode: 'add', amount: 250 });
        expect((await response.json() as { credits: number }).credits).toBe(250);
        expect(authority.state.credits).toBe(250);
        expect((await playerStore.get('pilot'))?.credits).toBe(250);
    });

    it('sets ledger ammo and refuels', async () => {
        await start(TOKEN);
        const authority = await combatLedger(playerStore, gameData).get('pilot');
        authority.balance.fuel = 10;
        let response = await action({ action: 'ammo', outfitId: 'nova:139', count: 25 });
        expect(response.status).toBe(200);
        expect(authority.balance.ammo['nova:139']).toBe(25);
        expect((await action({ action: 'ammo', outfitId: 'nova:138', count: 1 })).status).toBe(400);
        response = await action({ action: 'refuel' });
        expect((await response.json() as { balance: { fuel: number } }).balance.fuel).toBe(300);
    });

    it('records stellar destruction and regeneration on the server copy of the pilot', async () => {
        await start(TOKEN);
        await combatLedger(playerStore, gameData).get('pilot');
        const entity = makeShip(gameData.data.Ship.map.get('nova:128')!);
        const state = createInitialPlayerState();
        state.gameDate = 7;
        entity.components.set(PlayerStateComponent, state);
        entity.components.set(MultiplayerData, { owner: 'peer' });
        const entities = new Map([['ship', entity]]);
        pilot = { entities, uuid: 'ship', entity };

        let response = await action({ action: 'stellar', planetId: 'nova:300', destroyed: true });
        expect(response.status).toBe(200);
        expect((await response.json() as { destroyed: boolean }).destroyed).toBeTrue();
        let live = entities.get('ship')!.components.get(PlayerStateComponent)!;
        expect(isStellarDestroyed(live, 'nova:300')).toBeTrue();
        expect(live.stellarRegen).toEqual({ 'nova:300': 11 });
        expect(live.missionBits[50]).toBeTrue();

        response = await action({ action: 'stellar', planetId: 'nova:300', destroyed: true });
        expect((await response.json() as { message?: string }).message).toContain('Already');

        response = await action({ action: 'stellar', planetId: 'nova:300', destroyed: false });
        expect((await response.json() as { destroyed: boolean }).destroyed).toBeFalse();
        live = entities.get('ship')!.components.get(PlayerStateComponent)!;
        expect(isStellarDestroyed(live, 'nova:300')).toBeFalse();
        expect(live.missionBits[51]).toBeTrue();

        expect((await action({ action: 'stellar', planetId: 'nova:9999', destroyed: true })).status).toBe(400);
    });

    it('logs client-applied notes without leaking raw player tokens', async () => {
        await start(TOKEN);
        const secretToken = 'secret-pilot-token-do-not-leak';
        const response = await fetch(`${baseUrl}/debug/action`, {
            method: 'POST', headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ token: TOKEN, playerToken: secretToken, action: 'note', what: 'bit', detail: 'b100=1' }),
        });
        expect(response.status).toBe(200);
        const expectedTag = `[${redactPilotToken(secretToken)}]`;
        expect(logs.some(line => line.includes(`[DEBUG] ${expectedTag} note`) && line.includes('b100=1'))).toBeTrue();
        expect(logs.some(line => line.includes(secretToken.slice(0, 8)))).toBeFalse();
    });

    it('keeps flight persistence active after startNewRound instead of stalling in conflicted state', async () => {
        const { World } = await import('nova_ecs/world');
        const { DeltaPlugin } = await import('nova_ecs/plugins/delta_plugin');
        const { ConquestMatchController } = await import('../nova_plugin/conquest_match');
        const { ConquestBotTransferQueue } = await import('../nova_plugin/conquest_config');
        const { SystemComponent } = await import('../nova_plugin/nova_plugin');
        const { RealmModeResource } = await import('../nova_plugin/realm');
        const { SystemIdResource } = await import('../nova_plugin/system_id_resource');
        const { PlayerStatePlugin, PlayerStoreResource } = await import('../nova_plugin/player_state');
        const {
            ArenaRealmHandlesResource,
            PersistPlayerStateSystem,
            PlayerStateSnapshots,
        } = await import('../nova_plugin/server_plugin');
        const { CombatAuthorityComponent } = await import('../nova_plugin/combat_resources');
        const {
            ArenaProtectionComponent,
            ArenaProtectionStateResource,
            createArenaProtectionState,
        } = await import('../nova_plugin/arena_protection_component');

        const ffaPilot = createInitialPlayerState();
        ffaPilot.gameMode = 'ffa';
        ffaPilot.credits = 500_000;
        ffaPilot.kills = 12;
        await playerStore.save('ffa-pilot', ffaPilot);
        playerStore.bindPeer('peer-ffa', 'ffa-pilot');

        const ledger = combatLedger(playerStore, gameData);
        const authority = await ledger.get('ffa-pilot');
        authority.installedOutfits.set('nova:138', 2);
        authority.setPortHostilePlanets([{ planetId: 'nova:300', remainingMs: 15_000 }]);
        const prevBayEpoch = authority.bayResetEpoch;

        const roomWorld = new World('ffa-room');
        await roomWorld.addPlugin(DeltaPlugin);
        await roomWorld.addPlugin(PlayerStatePlugin);
        roomWorld.resources.set(PlayerStoreResource, playerStore);
        roomWorld.resources.set(SystemIdResource, 'nova:128');
        roomWorld.resources.set(RealmModeResource, 'ffa');
        roomWorld.resources.set(PlayerStateSnapshots, new Map());
        const roomProtState = createArenaProtectionState();
        roomWorld.resources.set(ArenaProtectionStateResource, roomProtState);
        roomWorld.addSystem(PersistPlayerStateSystem);

        const entity = makeShip(gameData.data.Ship.map.get('nova:128')!);
        entity.components.set(MultiplayerData, { owner: 'peer-ffa' });
        entity.components.set(PlayerStateComponent, { ...ffaPilot });
        entity.components.set(CombatAuthorityComponent, authority);
        entity.components.set(ArenaProtectionComponent, {
            spawnProtected: false,
            safeOrbit: true,
            portAggroSec: 15,
            portAggroPlanetIds: ['nova:300'],
        });
        roomProtState.portAggroByKey.set('nova:300:ship-ffa', {
            planetId: 'nova:300',
            planetName: 'Earth',
            planetX: 0,
            planetY: 0,
            offenderUuid: 'ship-ffa',
            expiresAt: Date.now() + 15_000,
            lastFiredAt: 0,
        });
        authority.project(entity);
        roomWorld.entities.set('ship-ffa', entity);

        // Initial flight save establishes flightPersistence record for authority.
        roomWorld.step();
        const snapshots = roomWorld.resources.get(PlayerStateSnapshots)!;
        await snapshots.get('ship-ffa')?.pending;

        const rootWorld = new World('root');
        const controller = new ConquestMatchController({ ruleset: 'ffa' });
        const transferQueue = new ConquestBotTransferQueue();
        const makeHandle = (realm: 'conquest' | 'ffa' | 'ffa_mega') => ({
            realm,
            controller,
            transferQueue,
            resetBots: () => ({ realm, botResetGeneration: 1 }),
            resetMatch: (now = Date.now(), inc = true, alert?: string) => {
                controller.resetMatch(now, inc, alert);
                return {
                    realm,
                    matchNumber: controller.getState().matchNumber,
                    matchGeneration: controller.getMatchGeneration(),
                };
            },
        });
        rootWorld.resources.set(ArenaRealmHandlesResource, {
            conquest: makeHandle('conquest'),
            ffa: makeHandle('ffa'),
            ffa_mega: makeHandle('ffa_mega'),
        });
        rootWorld.entities.set('ffa:nova:128', new Entity().addComponent(SystemComponent, roomWorld));

        const admin = arenaAdminForWorld(() => rootWorld, playerStore, gameData);
        await admin.startNewRound('ffa');

        // Round wipe MUST reset installedOutfits to starter hull stock, bump bayResetEpoch,
        // and clear all port hostility on both CombatAuthority and the live room so pilots
        // aren't immediately blasted by Earth sentries or denied docking in the new round!
        expect(authority.installedOutfits.has('nova:138')).toBeFalse();
        expect(authority.bayResetEpoch).toBe(prevBayEpoch + 1);
        expect(authority.portHostileRemainingMs('nova:300')).toBe(0);
        expect(roomProtState.portAggroByKey.size).toBe(0);
        expect(entity.components.has(ArenaProtectionComponent)).toBeFalse();
        const portPlanet = {
            ...getDefaultPlanetData(),
            id: 'nova:300',
            name: 'Earth',
            canLand: true,
            inhabited: true,
            hasOutfitter: true,
        };
        gameData.data.Planet.map.set(portPlanet.id, portPlanet);
        gameData.data.System.map.set(authority.state.currentSystem, {
            ...getDefaultSystemData(),
            id: authority.state.currentSystem,
            planets: [portPlanet.id],
        });
        authority.position = undefined;
        const openedAfterWipe = await ledger.transact('ffa-pilot', {
            action: 'open',
            planet: portPlanet.id,
            state: authority.state,
            revision: authority.balance.revision,
        });
        await expectAsync(ledger.transact('ffa-pilot', {
            action: 'sell',
            planet: portPlanet.id,
            item: 'nova:138',
            outfits: [['nova:138', 2]],
            state: { ...authority.state, credits: openedAfterWipe.credits, combatResources: openedAfterWipe.balance },
            revision: authority.balance.revision,
        })).toBeRejectedWithError(/Cannot sell outfit/);
        authority.clearLandingState();

        // Post-round mutation MUST still persist cleanly without hitting conflicted=true!
        // Note: Arena gameDate & kills are server-authoritative (persisted via CombatAuthority.commit()),
        // so flight saves persist exploredSystems while preserving authoritative kills & gameDate.
        authority.state.kills = 3;
        authority.commit();
        const liveState = entity.components.get(PlayerStateComponent)!;
        liveState.kills = 99;
        liveState.exploredSystems = ['nova:128', 'nova:129'];
        liveState.gameDate = 42;
        roomWorld.step();
        await snapshots.get('ship-ffa')?.pending;

        expect(snapshots.get('ship-ffa')?.conflicted).toBeFalsy();
        const persisted = await playerStore.get('ffa-pilot');
        expect(persisted?.kills).toBe(3);
        expect(persisted?.exploredSystems).toEqual(['nova:128', 'nova:129']);
        expect(persisted?.gameDate).toBe(openedAfterWipe.gameDate);
    });
});
