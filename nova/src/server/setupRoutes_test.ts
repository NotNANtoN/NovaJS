import 'jasmine';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { MockGameData } from 'novadatainterface/MockGameData';
import { getDefaultShipData } from 'novadatainterface/ShipData';
import { getDefaultPlanetData } from 'novadatainterface/PlanetData';
import { getDefaultSystemData } from 'novadatainterface/SystemData';
import { getDefaultMissionData } from 'novadatainterface/MissionData';
import { getDefaultOutfitData } from 'novadatainterface/OutfitData';
import { getDefaultProjectileWeaponData } from 'novadatainterface/WeaponData';
import { combatLedger, MAX_SHOP_BATCH_QUANTITY } from '../nova_plugin/combat_resources';
import { EncodedEntity } from 'nova_ecs/plugins/serializer_plugin';
import { createInitialPlayerState } from '../nova_plugin/player_state';
import { BunServer } from './bun_runtime';
import { HttpApp } from './http_app';
import { PlayerStore } from './player_store';
import { brotliDecompressSync, gunzipSync } from 'node:zlib';
import { mkdir, writeFile } from 'node:fs/promises';
import {
    gameDataCacheControl,
    ifNoneMatchMatches,
    IMMUTABLE_ASSET_CACHE,
    negotiateEncoding,
    REVALIDATE_METADATA_CACHE,
    setupRoutes,
} from './setupRoutes';
import { clearServerLogs, getServerLogs } from './server_log_buffer';

describe('game-data cache policy', () => {
    it('revalidates stable JSON metadata URLs', () => {
        expect(gameDataCacheControl('/Planet/nova%3A128.json'))
            .toBe(REVALIDATE_METADATA_CACHE);
        expect(gameDataCacheControl('/System/nova%3A130.json'))
            .toBe(REVALIDATE_METADATA_CACHE);
        expect(gameDataCacheControl('/Planet/nova%3A128'))
            .toBe(REVALIDATE_METADATA_CACHE);
    });

    it('keeps large version-stable binary assets immutable', () => {
        expect(gameDataCacheControl('/PictImage/nova%3A128.png'))
            .toBe(IMMUTABLE_ASSET_CACHE);
        expect(gameDataCacheControl('/PictImage/nova%3A128.webp'))
            .toBe(IMMUTABLE_ASSET_CACHE);
        expect(gameDataCacheControl('/SoundFile/nova%3A128.mp3'))
            .toBe(IMMUTABLE_ASSET_CACHE);
    });

    it('prefers brotli over gzip when negotiating Accept-Encoding', () => {
        expect(negotiateEncoding('gzip, deflate, br')).toBe('br');
        expect(negotiateEncoding('gzip, deflate')).toBe('gzip');
        expect(negotiateEncoding('identity')).toBeUndefined();
    });
});

describe('HTTP wire compression and immutable bundle caching', () => {
    let directory: string;
    let server: BunServer;
    let baseUrl: string;
    let bundleVersion: number;
    const sampleJs = 'export const payload = ' + JSON.stringify('nova-js-wire-bytes-'.repeat(400)) + ';\n';
    const sampleChunk = 'export function debugPanel() { return ' + JSON.stringify('debug-ui-'.repeat(200)) + '; }\n';

    beforeEach(async () => {
        directory = await mkdtemp(join(tmpdir(), 'novajs-http-compress-'));
        const bundlePath = join(directory, 'browser_bundle.js');
        const mapPath = join(directory, 'browser_bundle.js.map');
        const htmlPath = join(directory, 'index.html');
        const chunksDir = join(directory, 'chunks');
        await mkdir(chunksDir, { recursive: true });
        await writeFile(bundlePath, sampleJs);
        await writeFile(mapPath, '{}');
        await writeFile(htmlPath, '<script type="module" src="browser_bundle.js"></script>');
        await writeFile(join(chunksDir, 'debug_menu-TEST1234.js'), sampleChunk);
        const fsMod = await import('node:fs');
        bundleVersion = Math.floor(fsMod.statSync(bundlePath).mtimeMs);

        const app = new HttpApp();
        const gameData = new MockGameData();
        setupRoutes(gameData, app, htmlPath, bundlePath, mapPath, '/dev/null');
        server = app.listen(0, { hostname: '127.0.0.1' });
        baseUrl = `http://127.0.0.1:${server.port}`;
    });

    afterEach(async () => {
        server.stop(true);
        await rm(directory, { recursive: true, force: true });
    });

    it('serves /browser_bundle.js with Brotli, Gzip, immutable versioned Cache-Control, and 304 ETag', async () => {
        const httpMod = await import('node:http');
        const getRaw = (pathStr: string, headers: Record<string, string> = {}) =>
            new Promise<{ status: number; headers: Record<string, string | string[] | undefined>; body: Buffer }>((resolve, reject) => {
                httpMod.get(`${baseUrl}${pathStr}`, { headers }, res => {
                    const chunks: Buffer[] = [];
                    res.on('data', c => chunks.push(c));
                    res.on('end', () => resolve({
                        status: res.statusCode ?? 0,
                        headers: res.headers,
                        body: Buffer.concat(chunks),
                    }));
                }).on('error', reject);
            });

        const brRes = await getRaw(`/browser_bundle.js?v=${bundleVersion}`, { 'Accept-Encoding': 'gzip, br' });
        expect(brRes.status).toBe(200);
        expect(brRes.headers['content-encoding']).toBe('br');
        expect(brRes.headers['cache-control']).toBe(IMMUTABLE_ASSET_CACHE);
        expect(brRes.body.length).toBeLessThan(Buffer.byteLength(sampleJs) * 0.15);
        expect(brotliDecompressSync(brRes.body).toString('utf8')).toBe(sampleJs);

        const gzRes = await getRaw('/browser_bundle.js', { 'Accept-Encoding': 'gzip' });
        expect(gzRes.status).toBe(200);
        expect(gzRes.headers['content-encoding']).toBe('gzip');
        expect(gzRes.headers['cache-control']).toBe('no-cache');
        expect(gunzipSync(gzRes.body).toString('utf8')).toBe(sampleJs);

        const etag = String(brRes.headers['etag']);
        const notMod = await getRaw(`/browser_bundle.js?v=${bundleVersion}`, {
            'Accept-Encoding': 'br',
            'If-None-Match': etag,
        });
        expect(notMod.status).toBe(304);
        expect(notMod.body.length).toBe(0);

        const chunkRes = await getRaw('/chunks/debug_menu-TEST1234.js', { 'Accept-Encoding': 'br' });
        expect(chunkRes.status).toBe(200);
        expect(chunkRes.headers['content-encoding']).toBe('br');
        expect(chunkRes.headers['cache-control']).toBe(IMMUTABLE_ASSET_CACHE);
        expect(brotliDecompressSync(chunkRes.body).toString('utf8')).toBe(sampleChunk);

        const badChunk = await getRaw('/chunks/..%2Fsecret.js', { 'Accept-Encoding': 'br' });
        expect(badChunk.status).toBe(400);

        // /gameData/ids.json must emit ETag + Cache-Control and support HEAD + RFC 9110 weak/multi If-None-Match 304
        const idsRes = await getRaw('/gameData/ids.json', { 'Accept-Encoding': 'br' });
        expect(idsRes.status).toBe(200);
        expect(idsRes.headers['cache-control']).toBe(REVALIDATE_METADATA_CACHE);
        expect(typeof idsRes.headers['etag']).toBe('string');
        const idsEtag = String(idsRes.headers['etag']);
        const headIds = await fetch(`${baseUrl}/gameData/ids.json`, { method: 'HEAD' });
        expect(headIds.status).toBe(200);
        expect(headIds.headers.get('etag')).toBe(idsEtag);
        expect(await headIds.text()).toBe('');

        const weakTag = idsEtag.startsWith('W/') ? idsEtag.slice(2) : `W/${idsEtag}`;
        expect((await getRaw('/gameData/ids.json', { 'If-None-Match': idsEtag })).status).toBe(304);
        expect((await getRaw('/gameData/ids.json', { 'If-None-Match': weakTag })).status).toBe(304);
        expect((await getRaw('/gameData/ids.json', { 'If-None-Match': `"other", ${weakTag}` })).status).toBe(304);
        expect((await getRaw('/gameData/ids.json', { 'If-None-Match': '*' })).status).toBe(304);
        expect(ifNoneMatchMatches('"other"', idsEtag)).toBeFalse();
    });

    it('rejects path traversal on /settings/* and malformed percent-encoding, and logs unhandled 500s via access wrapper', async () => {
        expect((await fetch(`${baseUrl}/settings/..%2Fbrowser_bundle.js`)).status).toBe(404);
        expect((await fetch(`${baseUrl}/settings/%2Fetc%2Fpasswd`)).status).toBe(404);
        expect((await fetch(`${baseUrl}/settings/foo%00bar.json`)).status).toBe(404);
        expect((await fetch(`${baseUrl}/gameData/data/Ship/%ZZ.json`)).status).toBe(400);

        // Verify unhandled route exceptions flow through setupRoutes' access logger & recordServerLog
        clearServerLogs();
        const brokenGameData = {
            data: new MockGameData().data,
            get ids(): Promise<never> {
                return Promise.reject(new Error('simulated ids failure'));
            },
        };
        const crashApp = new HttpApp();
        setupRoutes(brokenGameData, crashApp, '/dev/null', '/dev/null', '/dev/null', '/dev/null');
        const crashServer = crashApp.listen(0, { hostname: '127.0.0.1' });
        try {
            const res = await fetch(`http://127.0.0.1:${crashServer.port}/gameData/ids.json`);
            expect(res.status).toBe(500);
            const entries = getServerLogs(20);
            expect(entries.some(e => e.level === 'error' && e.source === 'http' && e.message.includes('/gameData/ids.json') && e.message.includes('500'))).toBeTrue();
        } finally {
            crashServer.stop(true);
        }
    });
});

describe('/player/state', () => {
    let directory: string;
    let playerStore: PlayerStore;
    let server: BunServer;
    let baseUrl: string;
    let gameData: MockGameData;

    beforeEach(async () => {
        directory = await mkdtemp(join(tmpdir(), 'novajs-routes-'));
        playerStore = new PlayerStore(join(directory, 'players.json'));
        await playerStore.ready;
        const app = new HttpApp();
        gameData = new MockGameData();
        setupRoutes(
            gameData,
            app,
            '/dev/null',
            '/dev/null',
            '/dev/null',
            '/dev/null',
            undefined,
            playerStore,
        );
        server = app.listen(0, { hostname: '127.0.0.1' });
        baseUrl = `http://127.0.0.1:${server.port}`;
    });

    afterEach(async () => {
        server.stop(true);
        await playerStore.flush();
        await rm(directory, { recursive: true, force: true });
    });

    it('fences a delayed HTTP open before acknowledging recovery', async () => {
        gameData.data.Ship.map.set('nova:128', { ...getDefaultShipData(), id: 'nova:128', fuelCapacity: 300 });
        gameData.data.Planet.map.set('port', { ...getDefaultPlanetData(), id: 'port', canLand: true, position: [0, 0] });
        const system = { ...getDefaultSystemData(), id: 'nova:130', planets: ['port'] };
        gameData.data.System.map.set('nova:130', system);
        const authority = await combatLedger(playerStore, gameData).get('pilot');
        authority.position = [0, 0];
        authority.system = 'nova:130';
        let entered!: () => void;
        let release!: () => void;
        const waiting = new Promise<void>(resolve => { entered = resolve; });
        const gate = new Promise<void>(resolve => { release = resolve; });
        spyOn(gameData.data.System, 'get').and.callFake(async () => {
            entered(); await gate; return system;
        });
        const request = { token: 'pilot', action: 'open', planet: 'port',
            revision: authority.balance.revision, state: createInitialPlayerState() };
        const post = (body: unknown) => fetch(`${baseUrl}/player/combat/shop`, {
            method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
        });
        const delayed = post(request);
        await waiting;
        try {
            const recovery = await post({ ...request, action: 'recover' });
            expect(recovery.status).toBe(200);
            expect((await recovery.json() as { landed: unknown }).landed).toBeNull();
        } finally { release(); }
        expect((await delayed).status).toBe(409);
        expect(authority.landed).toBeUndefined();
    });

    it('routes validated ship grants and rejects malformed grant sources', async () => {
        gameData.data.Ship.map.set('nova:128', { ...getDefaultShipData(), id: 'nova:128', fuelCapacity: 300 });
        gameData.data.Ship.map.set('nova:381', { ...getDefaultShipData(), id: 'nova:381', fuelCapacity: 200 });
        gameData.data.Planet.map.set('port', { ...getDefaultPlanetData(), id: 'port' });
        gameData.data.Mission!.map.set('nova:197', { ...getDefaultMissionData(), id: 'nova:197', onAccept: 'H381' });
        const authority = await combatLedger(playerStore, gameData).get('pilot');
        const state = createInitialPlayerState();
        state.activeMissions = [{ missionId: 'nova:197', state: 'active' }];
        const post = (body: unknown) => fetch(`${baseUrl}/player/combat/shop`, {
            method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
        });
        const request = { token: 'pilot', action: 'grant', planet: 'port', item: 'nova:381',
            revision: authority.balance.revision, state, source: { kind: 'mission', id: 'nova:197' } };
        expect((await post({ ...request, source: undefined })).status).toBe(400);
        expect((await post({ ...request, source: { kind: 'planet', id: 'x' } })).status).toBe(400);
        expect((await post({ ...request, item: 'nova:128' })).status).toBe(409);
        const granted = await post(request);
        expect(granted.status).toBe(200);
        expect((await granted.json() as { balance: { shipId: string } }).balance.shipId).toBe('nova:381');
        expect((await playerStore.get('pilot'))?.shipId).toBe('nova:381');
    });

    it('rejects combat transactions before server flight initialization', async () => {
        const response = await fetch(`${baseUrl}/player/combat/shop`, {
            method: 'POST', headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ token: 'pilot', action: 'refuel', planet: 'port', revision: 0,
                state: createInitialPlayerState() }),
        });
        expect(response.status).toBe(409);
        expect(await playerStore.get('pilot')).toBeUndefined();
    });

    it('routes bulk buy and sell quantities over /player/combat/shop and rejects excessive quantities with 400', async () => {
        const missileWeapon = {
            ...getDefaultProjectileWeaponData(),
            id: 'nova:134',
            name: 'IR Missile',
            ammoType: ['outfit', 'nova:135'] as ['outfit', string],
        };
        const missileAmmo = {
            ...getDefaultOutfitData(),
            id: 'nova:135',
            name: 'IR Missiles',
            price: 100,
            max: 50,
            flags: 0,
            techLevel: 0,
            displayWeight: 1,
            availabilityNCB: '',
            physics: { freeMass: 1 },
        };
        gameData.data.Ship.map.set('nova:128', {
            ...getDefaultShipData(),
            id: 'nova:128',
            fuelCapacity: 300,
            physics: { ...getDefaultShipData().physics, freeMass: 100 },
            outfits: {},
        });
        gameData.data.Planet.map.set('port', {
            ...getDefaultPlanetData(),
            id: 'port',
            canLand: true,
            inhabited: true,
            hasOutfitter: true,
            techLevel: 10,
            position: [0, 0],
        });
        gameData.data.System.map.set('nova:130', { ...getDefaultSystemData(), id: 'nova:130', planets: ['port'] });
        gameData.data.Weapon.map.set(missileWeapon.id, missileWeapon);
        gameData.data.Outfit.map.set(missileAmmo.id, missileAmmo);
        const baseIds = Object.getOwnPropertyDescriptor(Object.getPrototypeOf(gameData), 'ids')!.get!;
        Object.defineProperty(gameData, 'ids', {
            get: async () => ({
                ...await baseIds.call(gameData),
                Weapon: [missileWeapon.id],
                Outfit: [missileAmmo.id],
                Planet: ['port'],
                System: ['nova:130'],
                Ship: ['nova:128'],
            }),
        });

        const authority = await combatLedger(playerStore, gameData).get('pilot');
        authority.position = [0, 0];
        authority.system = 'nova:130';
        const state = {
            ...createInitialPlayerState(),
            credits: 10_000,
            combatResources: { ...authority.balance, ammo: { ...authority.balance.ammo } },
        };
        const post = (body: unknown) => fetch(`${baseUrl}/player/combat/shop`, {
            method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
        });

        // Open spaceport
        const openResp = await post({
            token: 'pilot', action: 'open', planet: 'port',
            revision: state.combatResources.revision, state,
        });
        expect(openResp.status).toBe(200);
        const openReceipt = await openResp.json() as { balance: typeof state.combatResources; credits: number };
        state.combatResources = openReceipt.balance;
        state.credits = openReceipt.credits;

        // Quantity above MAX_SHOP_BATCH_QUANTITY rejected immediately with 400
        const tooBig = await post({
            token: 'pilot', action: 'buy', planet: 'port', item: missileAmmo.id,
            quantity: MAX_SHOP_BATCH_QUANTITY + 1,
            revision: state.combatResources.revision, state,
        });
        expect(tooBig.status).toBe(400);

        // Bulk buy 15 missiles over HTTP
        const buyResp = await post({
            token: 'pilot', action: 'buy', planet: 'port', item: missileAmmo.id,
            quantity: 15,
            revision: state.combatResources.revision, state,
        });
        expect(buyResp.status).toBe(200);
        const buyReceipt = await buyResp.json() as { balance: typeof state.combatResources; credits: number };
        expect(buyReceipt.balance.ammo[missileAmmo.id]).toBe(15);
        expect(buyReceipt.credits).toBe(8_500);
        state.combatResources = buyReceipt.balance;
        state.credits = buyReceipt.credits;

        // Bulk sell 6 missiles over HTTP
        const sellResp = await post({
            token: 'pilot', action: 'sell', planet: 'port', item: missileAmmo.id,
            quantity: 6,
            revision: state.combatResources.revision, state,
        });
        expect(sellResp.status).toBe(200);
        const sellReceipt = await sellResp.json() as { balance: typeof state.combatResources; credits: number };
        expect(sellReceipt.balance.ammo[missileAmmo.id]).toBe(9);
        expect(sellReceipt.credits).toBe(8_650);
    });

    it('does not let HTTP snapshots seed or refill combat balances', async () => {
        const state = createInitialPlayerState();
        await playerStore.save('pilot', state);
        playerStore.saveCombatResources('pilot', { shipId: state.shipId, fuel: 10,
            ammo: { ammo: 1 }, revision: 5 });
        const forged = { ...state, fuel: 10000, combatResources: {
            shipId: 'forged', fuel: 10000, ammo: { ammo: 999 }, revision: 100,
        } };
        const response = await fetch(`${baseUrl}/player/snapshots`, {
            method: 'POST', headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ token: 'pilot', state: forged, replaceCurrent: forged }),
        });
        expect(response.status).toBe(200);
        const saved = await playerStore.get('pilot');
        expect(saved?.fuel).toBe(10);
        expect(saved?.combatResources?.ammo.ammo).toBe(1);
        expect(saved?.snapshots[0].state.combatResources?.ammo.ammo).toBe(1);
    });

    it('returns only PlayerData fields and includes the stored ship',
        async () => {
        const state = createInitialPlayerState();
        state.pilotName = 'Payload Captain';
        const ship: EncodedEntity = {
            name: 'Shuttle',
            components: [['Ship', { id: state.shipId }]],
        };
        await playerStore.snapshot('pilot', state, ship, 'manual');

        const response = await fetch(
            `${baseUrl}/player/state?token=pilot`);
        const body = await response.json() as Record<string, any>;

        expect(response.status).toBe(200);
        expect(Object.keys(body).sort()).toEqual([
            'pilotId',
            'playerState',
            'savedAt',
            'ship',
            'snapshots',
            'system',
            'uuid',
        ]);
        expect(body.pilotId).toBe(playerStore.getPublicPilotId('pilot'));
        expect(body.revision).toBeUndefined();
        expect(body.playerState.ship).toBeUndefined();
        expect(body.playerState.snapshots).toBeUndefined();
        expect(body.playerState.savedAt).toBeUndefined();
        expect(body.playerState.revision).toBeUndefined();
        expect(Object.keys(body.playerState).sort()).toEqual(
            Object.keys(createInitialPlayerState()).sort());
        expect(body.ship.components).toEqual([
            ['Ship', { id: state.shipId }],
        ]);
        expect(body.snapshots).toEqual([
            jasmine.objectContaining({
                reason: 'manual',
                pilotName: 'Payload Captain',
                currentSystem: state.currentSystem,
            }),
        ]);
        expect(body.snapshots[0].state).toBeUndefined();
        expect(body.snapshots[0].ship).toBeUndefined();
    });

    it('archives a pilot without replacing the active save unless asked',
        async () => {
        const active = createInitialPlayerState();
        active.pilotName = 'Active Captain';
        active.gameDate = 5;
        await playerStore.save('pilot', active);

        const archived = createInitialPlayerState();
        archived.pilotName = 'Archived Captain';
        archived.gameDate = 9;
        const response = await fetch(`${baseUrl}/player/snapshots`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
                token: 'pilot',
                state: archived,
                reason: 'manual',
            }),
        });
        const summaries = await response.json() as Array<Record<string, unknown>>;

        expect(response.status).toBe(200);
        expect(summaries).toEqual([
            jasmine.objectContaining({
                pilotName: 'Archived Captain',
                reason: 'manual',
            }),
        ]);

        const current = await fetch(`${baseUrl}/player/state?token=pilot`);
        const body = await current.json() as Record<string, any>;
        expect(body.playerState.pilotName).toBe('Active Captain');
        expect(body.playerState.gameDate).toBe(5);
    });

    it('can archive one pilot and replace the active save in one request',
        async () => {
        const previous = createInitialPlayerState();
        previous.pilotName = 'Previous Captain';
        await playerStore.save('pilot', previous);
        const replacement = createInitialPlayerState();
        replacement.pilotName = 'Replacement Captain';

        const response = await fetch(`${baseUrl}/player/snapshots`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
                token: 'pilot',
                state: previous,
                replaceCurrent: replacement,
                reason: 'manual',
            }),
        });

        expect(response.status).toBe(200);
        const current = await fetch(`${baseUrl}/player/state?token=pilot`);
        const body = await current.json() as Record<string, any>;
        expect(body.playerState.pilotName).toBe('Replacement Captain');
        expect(body.playerState.credits).toBe(createInitialPlayerState().credits);
        expect(body.playerState.combatResources).toBeDefined();
        expect(body.snapshots).toEqual([
            jasmine.objectContaining({ pilotName: 'Previous Captain' }),
        ]);
    });

    it('returns the snapshot ship in the restore response', async () => {
        const state = createInitialPlayerState();
        state.gameDate = 22;
        const ship: EncodedEntity = {
            components: [['Ship', { id: state.shipId }]],
        };
        const snapshot = await playerStore.snapshot(
            'pilot', state, ship, 'landing');
        state.gameDate = 99;
        await playerStore.save('pilot', state);

        const response = await fetch(
            `${baseUrl}/player/snapshots/${
                encodeURIComponent(snapshot.id)}/restore`,
            {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ token: 'pilot' }),
            },
        );
        const body = await response.json() as Record<string, any>;

        expect(response.status).toBe(200);
        expect(body.playerState.gameDate).toBe(22);
        expect(body.ship.components).toEqual([
            ['Ship', { id: state.shipId }],
        ]);
    });

    it('returns quarantine instead of 404 for an unreadable pilot',
        async () => {
        spyOn(playerStore, 'get').and.resolveTo(undefined);
        spyOn(playerStore, 'quarantine').and.resolveTo('record');

        const response = await fetch(
            `${baseUrl}/player/state?token=quarantined`);
        const body = await response.json() as Record<string, unknown>;

        expect(response.status).toBe(200);
        expect(body).toEqual({
            uuid: 'persisted',
            pilotId: playerStore.getPublicPilotId('quarantined'),
            quarantine: 'record',
        });
    });

    it('keeps returning 404 for an unknown pilot', async () => {
        const response = await fetch(
            `${baseUrl}/player/state?token=unknown`);

        expect(response.status).toBe(404);
        expect(await response.text()).toBe('Player not found');
    });

    it('normalizes legacy or unrecognized gameMode query params on /api/galaxy/pilots to story',
        async () => {
        const storyPilot = createInitialPlayerState();
        storyPilot.pilotName = 'Story Pilot';
        storyPilot.gameMode = 'story';
        const conquestPilot = createInitialPlayerState();
        conquestPilot.pilotName = 'Conquest Pilot';
        conquestPilot.gameMode = 'conquest';

        await playerStore.save('tok-story', storyPilot);
        await playerStore.save('tok-conquest', conquestPilot);

        const sandboxRes = await fetch(`${baseUrl}/api/galaxy/pilots?gameMode=sandbox`);
        expect(sandboxRes.status).toBe(200);
        const sandboxList = await sandboxRes.json() as Array<{ pilotName: string; gameMode: string }>;
        expect(sandboxList.map(p => p.pilotName)).toEqual(['Story Pilot']);
        expect(sandboxList[0].gameMode).toBe('story');

        const unknownRes = await fetch(`${baseUrl}/api/galaxy/pilots?gameMode=legacy_invalid`);
        expect(unknownRes.status).toBe(200);
        const unknownList = await unknownRes.json() as Array<{ pilotName: string }>;
        expect(unknownList.map(p => p.pilotName)).toEqual(['Story Pilot']);

        const conquestRes = await fetch(`${baseUrl}/api/galaxy/pilots?gameMode=conquest`);
        expect(conquestRes.status).toBe(200);
        const conquestList = await conquestRes.json() as Array<{ pilotName: string }>;
        expect(conquestList.map(p => p.pilotName)).toEqual(['Conquest Pilot']);

        const allRes = await fetch(`${baseUrl}/api/galaxy/pilots`);
        expect(allRes.status).toBe(200);
        const allList = await allRes.json() as Array<{ pilotName: string }>;
        expect(allList.length).toBe(2);
    });

    it('never leaks raw player tokens in /api/galaxy/pilots responses', async () => {
        const secretToken = 'secret-auth-token-0000-deadbeef';
        const pilot = createInitialPlayerState();
        pilot.pilotName = 'Commander Redacted';
        pilot.gameMode = 'story';
        await playerStore.save(secretToken, pilot);
        playerStore.bindPeer('peer-online', secretToken);

        const res = await fetch(`${baseUrl}/api/galaxy/pilots`);
        expect(res.status).toBe(200);
        const bodyText = await res.text();
        expect(bodyText).not.toContain(secretToken);

        const parsed = JSON.parse(bodyText) as Array<Record<string, unknown>>;
        expect(parsed.length).toBe(1);
        expect(parsed[0].pilotName).toBe('Commander Redacted');
        expect(typeof parsed[0].pilotId).toBe('string');
        expect((parsed[0].pilotId as string).length).toBe(16);
        expect('token' in parsed[0]).toBeFalse();
        expect(parsed[0].isOnline).toBeTrue();

        playerStore.unbindPeer('peer-online');
        const resOffline = await fetch(`${baseUrl}/api/galaxy/pilots`);
        const parsedOffline = await resOffline.json() as Array<Record<string, unknown>>;
        expect(parsedOffline[0].isOnline).toBeFalse();
    });

    it('rejects malformed ship payloads on POST /player/snapshots and protects authoritative credits/kills/gameMode', async () => {
        gameData.data.Ship.map.set('nova:128', { ...getDefaultShipData(), id: 'nova:128', fuelCapacity: 300, cargoCapacity: 10 });
        const initial = createInitialPlayerState();
        initial.gameMode = 'ffa';
        initial.credits = 2_500;
        initial.kills = 4;
        initial.gameDate = 10;
        await playerStore.save('pilot-guard', initial);
        playerStore.saveCombatResources(
            'pilot-guard',
            { shipId: initial.shipId, fuel: 120, ammo: {}, revision: 2 },
            2_500,
            [],
        );

        // Malformed ship object MUST be rejected with 400 (cannot quarantine pilot on restart).
        const badShipRes = await fetch(`${baseUrl}/player/snapshots`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
                token: 'pilot-guard',
                state: initial,
                ship: { components: 'not-an-array' },
            }),
        });
        expect(badShipRes.status).toBe(400);

        const badReplaceShipRes = await fetch(`${baseUrl}/player/snapshots`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
                token: 'pilot-guard',
                state: initial,
                replaceCurrent: { ...initial, gameDate: 20 },
                replaceShip: { invalid: true },
            }),
        });
        expect(badReplaceShipRes.status).toBe(400);

        // Non-fresh replaceCurrent cannot mint credits, inflate kills, switch gameMode, forge Arena escorts, or spoof gameDate.
        const liveAuth = await combatLedger(playerStore, gameData).get('pilot-guard', 'ffa');
        const tampered = {
            ...initial,
            gameDate: 25,
            credits: 99_999_999,
            kills: 500,
            gameMode: 'story',
            cargoCapacity: 999,
            escorts: [{ id: 'forged-carrier', shipId: 'nova:999', dailyPay: 0 }],
        };
        const replaceRes = await fetch(`${baseUrl}/player/snapshots`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
                token: 'pilot-guard',
                state: initial,
                replaceCurrent: tampered,
            }),
        });
        expect(replaceRes.status).toBe(200);
        const saved = await playerStore.get('pilot-guard');
        expect(saved?.credits).toBe(2_500);
        expect(saved?.kills).toBe(4);
        expect(saved?.gameMode).toBe('ffa');
        expect(saved?.gameDate).toBe(10);
        expect(saved?.escorts ?? []).toEqual([]);
        expect(liveAuth.state.escorts ?? []).toEqual([]);
        expect(liveAuth.state.gameDate).toBe(10);
    });

    it('syncs live CombatAuthority and flight revision on snapshot restore so flight saves keep working', async () => {
        gameData.data.Ship.map.set('nova:128', { ...getDefaultShipData(), id: 'nova:128', fuelCapacity: 300 });
        const state = createInitialPlayerState();
        state.gameDate = 3;
        state.credits = 5_000;
        const snap = await playerStore.snapshot('pilot-restore-sync', state, undefined, 'manual');

        const authority = await combatLedger(playerStore, gameData).get('pilot-restore-sync');
        const beforeRev = authority.storeRevision ?? 0;

        const res = await fetch(
            `${baseUrl}/player/snapshots/${encodeURIComponent(snap.id)}/restore`,
            {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ token: 'pilot-restore-sync' }),
            },
        );
        expect(res.status).toBe(200);
        expect(authority.storeRevision).toBeGreaterThan(beforeRev);
        // A flight save using the synced authority.storeRevision succeeds without conflict.
        const nextRev = await playerStore.saveFlightState(
            'pilot-restore-sync',
            { ...state, gameDate: 9 },
            authority.storeRevision,
        );
        expect(nextRev).toBeGreaterThan(authority.storeRevision!);
    });

    it('returns 404 for unknown game-data item IDs without calling Gettable.get', async () => {
        gameData.data.Ship.map.set('nova:128', { ...getDefaultShipData(), id: 'nova:128' });
        const getSpy = spyOn(gameData.data.Ship, 'get').and.callThrough();

        const missing = await fetch(`${baseUrl}/gameData/data/Ship/nova%3A999999.json`);
        expect(missing.status).toBe(404);
        expect(getSpy).not.toHaveBeenCalled();

        const unknownType = await fetch(`${baseUrl}/gameData/data/NoSuchType/nova%3A128.json`);
        expect(unknownType.status).toBe(404);

        const existing = await fetch(`${baseUrl}/gameData/data/Ship/nova%3A128.json`);
        expect(existing.status).toBe(200);
        expect(getSpy).toHaveBeenCalledOnceWith('nova:128');
    });
});
