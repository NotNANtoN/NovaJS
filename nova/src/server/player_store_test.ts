import { Database } from 'bun:sqlite';
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
    MAX_PLAYER_SNAPSHOTS,
    PlayerDataFileQuarantinedError,
    PlayerRecordQuarantinedError,
    PlayerRevisionConflictError,
    PlayerStore,
    publicPilotId,
} from './player_store';
import type { EncodedEntity } from 'nova_ecs/plugins/serializer_plugin';
import {
    PersistentPlayerStateCodec,
} from '../nova_plugin/player_state';
import type { PersistentPlayerState } from '../nova_plugin/player_state';
import {
    CURRENT_PLAYER_RECORD_SCHEMA_VERSION,
} from '../nova_plugin/player_state_migrations';

function stateFor(gameDate: number): PersistentPlayerState {
    return {
        credits: 10_000,
        missionBits: [],
        gameDate,
        activeMissions: [],
        shipId: 'nova:128',
        currentSystem: 'nova:130',
        lastLandedPlanet: 'nova:128',
        lastLandedSystem: 'nova:130',
        lastLandedPosition: [0, 0],
        cargoCapacity: 10,
        holds: [],
        pilotName: 'Captain',
        shipName: 'Nova',
        gender: 'male',
        destroyedStellars: [],
        activeRanks: [],
        exploredSystems: ['nova:130'],
    };
}

describe('combat resource persistence', () => {
    it('advances the store revision for combat credits and rejects an already pending whole save', async () => {
        const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'novajs-combat-credit-race-'));
        const store = new PlayerStore(path.join(directory, 'players.json'));
        try {
            await store.ready;
            const revision = await store.save('pilot', stateFor(0));
            const pending = store.save('pilot', stateFor(1), undefined, revision);
            const combatRevision = store.saveCombatResources('pilot', {
                shipId: 'nova:128', fuel: 300, ammo: { ammo: 3 }, revision: 1,
            }, 9800);
            expect(combatRevision).toBe(revision + 1);
            await expectAsync(pending).toBeRejectedWithError(PlayerRevisionConflictError);
            expect((await store.get('pilot'))?.credits).toBe(9800);
        } finally { await store.flush(); await fs.rm(directory, { recursive: true, force: true }); }
    });

    it('rebases flight progress over combat-only revisions but never another whole-state writer', async () => {
        const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'novajs-combat-flight-race-'));
        const store = new PlayerStore(path.join(directory, 'players.json'));
        try {
            await store.ready;
            await store.save('pilot', stateFor(0));
            let revision = store.saveCombatResources('pilot', {
                shipId: 'nova:128', fuel: 200, ammo: { ammo: 3 }, revision: 1,
            }, 10000);
            for (let step = 1; step <= 3; step++) {
                const state = (await store.get('pilot'))!;
                state.gameDate = step;
                state.missionBits[0] = false;
                state.missionBits[step] = true;
                state.holds = [{ commodity: 'Food', tons: step, isMissionCargo: false }];
                const pending = store.saveFlightState('pilot', state, revision);
                store.saveCombatResources('pilot', { ...state.combatResources!,
                    fuel: 200 - step, revision: step + 1 }, 10000 - step * 100);
                revision = await pending;
                const saved = (await store.get('pilot'))!;
                expect(saved.credits).toBe(10000 - step * 100);
                expect(saved.gameDate).toBe(step);
                expect(saved.holds[0].tons).toBe(step);
                expect(saved.missionBits[step]).toBeTrue();
            }
            const newer = (await store.get('pilot'))!;
            await store.save('pilot', { ...newer, pilotName: 'Newer session' }, undefined, revision);
            await expectAsync(store.saveFlightState('pilot', newer, revision))
                .toBeRejectedWithError(PlayerRevisionConflictError);
            expect((await store.get('pilot'))?.pilotName).toBe('Newer session');
        } finally { await store.flush(); await fs.rm(directory, { recursive: true, force: true }); }
    });
    it('saves ammo-only debits and prevents whole-state saves or snapshot rollback from refilling', async () => {
        const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'novajs-combat-store-'));
        const filePath = path.join(directory, 'players.json');
        const store = new PlayerStore(filePath);
        try {
            await store.ready;
            await store.save('pilot', stateFor(0));
            const balance = { shipId: 'nova:128', fuel: 125, ammo: { ammo: 2 }, revision: 1 };
            store.saveCombatResources('pilot', balance);
            balance.ammo.ammo = 999;
            const forged = { ...stateFor(1), fuel: 9999,
                combatResources: { ...balance, fuel: 9999 } };
            const snapshot = await store.archiveSnapshot('pilot', forged);
            await store.save('pilot', forged);
            await store.restoreSnapshot('pilot', snapshot.id);
            await store.flush();
            const reloaded = new PlayerStore(filePath);
            await reloaded.ready;
            const player = await reloaded.get('pilot');
            expect(player?.fuel).toBe(125);
            expect(player?.combatResources?.ammo.ammo).toBe(2);
            expect(player?.combatResources?.revision).toBe(1);
            await reloaded.flush();
        } finally {
            await store.flush();
            await fs.rm(directory, { recursive: true, force: true });
        }
    });

    it('does not establish combat authority from a submitted PlayerState', async () => {
        const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'novajs-combat-seed-'));
        const store = new PlayerStore(path.join(directory, 'players.json'));
        try {
            await store.ready;
            await store.save('pilot', { ...stateFor(0), combatResources: {
                shipId: 'forged', fuel: 10000, ammo: { ammo: 999 }, revision: 100,
            } });
            expect((await store.get('pilot'))?.combatResources).toBeUndefined();
        } finally {
            await store.flush();
            await fs.rm(directory, { recursive: true, force: true });
        }
    });
});

describe('player snapshots', () => {
    it('round-trips encoded state and ship through a new store', async () => {
        const directory = await fs.mkdtemp(
            path.join(os.tmpdir(), 'novajs-player-store-roundtrip-'));
        const filePath = path.join(directory, 'players.json');
        const state = stateFor(42);
        const encodedState = PersistentPlayerStateCodec.encode(state);
        const decodedState = PersistentPlayerStateCodec.decode(encodedState);
        if (decodedState._tag === 'Left') {
            throw new Error('Expected encoded player state to decode');
        }
        const ship = {
            name: 'player-ship',
            components: [['ShipComponent', { id: 'nova:128' }]],
        } as EncodedEntity;
        const store = new PlayerStore(filePath);
        await store.ready;
        const snapshot = await store.snapshot(
            'pilot', decodedState.right, ship);
        await store.flush();

        const reloaded = new PlayerStore(filePath);
        await reloaded.ready;
        const restored = await reloaded.restoreSnapshot('pilot', snapshot.id);

        expect(restored).toEqual(jasmine.objectContaining({
            ...decodedState.right,
            ship,
        }));
        await reloaded.flush();
        await fs.rm(directory, { recursive: true, force: true });
    });

    it('archives a pilot without replacing the active save', async () => {
        const directory = await fs.mkdtemp(
            path.join(os.tmpdir(), 'novajs-player-store-'));
        const filePath = path.join(directory, 'players.json');
        const store = new PlayerStore(filePath);
        await store.ready;
        const active = stateFor(3);
        active.pilotName = 'Active Captain';
        await store.save('pilot', active);
        const archived = stateFor(7);
        archived.pilotName = 'Archived Captain';
        archived.diedAt = 99;

        const snapshot = await store.archiveSnapshot(
            'pilot', archived, undefined, 'manual');
        const current = await store.get('pilot');

        expect(snapshot.state.pilotName).toBe('Archived Captain');
        expect(snapshot.state.diedAt).toBe(99);
        expect(current?.pilotName).toBe('Active Captain');
        expect(current?.gameDate).toBe(3);
        await store.flush();
        await fs.rm(directory, { recursive: true, force: true });
    });

    it('rotates snapshots and restores an older retained state', async () => {
        const directory = await fs.mkdtemp(
            path.join(os.tmpdir(), 'novajs-player-store-'));
        const store = new PlayerStore(path.join(directory, 'players.json'));
        await store.ready;

        for (let gameDate = 0; gameDate < MAX_PLAYER_SNAPSHOTS + 2; gameDate++) {
            await store.snapshot('pilot', stateFor(gameDate));
        }

        const snapshots = await store.getSnapshots('pilot');
        expect(snapshots.length).toBe(MAX_PLAYER_SNAPSHOTS);
        expect(snapshots[0].createdAt).toBeDefined();

        const restored = await store.restoreSnapshot('pilot', snapshots[0].id);
        expect(restored?.gameDate).toBe(2);
        expect((await store.getSnapshots('pilot')).length)
            .toBe(MAX_PLAYER_SNAPSHOTS);

        await store.flush();
        const reloaded = new PlayerStore(path.join(directory, 'players.json'));
        await reloaded.ready;
        expect((await reloaded.getSnapshots('pilot')).length)
            .toBe(MAX_PLAYER_SNAPSHOTS);
        expect((await reloaded.restoreSnapshot('pilot', snapshots[0].id))
            ?.gameDate).toBe(2);
        await reloaded.flush();
        await fs.rm(directory, { recursive: true, force: true });
    });

    it('clears the death marker when restoring a snapshot', async () => {
        const directory = await fs.mkdtemp(
            path.join(os.tmpdir(), 'novajs-player-store-death-'));
        const store = new PlayerStore(path.join(directory, 'players.json'));
        const state = stateFor(1);
        const snapshot = await store.snapshot('pilot', state);
        await store.save('pilot', {
            ...state,
            diedAt: 12_345,
        });

        const restored = await store.restoreSnapshot('pilot', snapshot.id);

        expect(restored?.diedAt).toBeUndefined();
        expect((await store.get('pilot'))?.diedAt).toBeUndefined();
        await store.flush();
        await fs.rm(directory, { recursive: true, force: true });
    });
});

describe('new pilot template', () => {
    async function storeIn(prefix: string) {
        const directory = await fs.mkdtemp(path.join(os.tmpdir(), prefix));
        return { directory, file: path.join(directory, 'players.json') };
    }

    it('creates pilots from the starting-state factory, including New Pilot', async () => {
        const { directory, file } = await storeIn('novajs-player-store-template-');
        const store = new PlayerStore(file, () => ({ ...stateFor(0), credits: 25_000,
            currentSystem: 'nova:136', lastLandedSystem: 'nova:136' }));
        const created = await store.getOrCreate('pilot');
        expect(created.credits).toBe(25_000);
        expect(created.currentSystem).toBe('nova:136');
        await store.save('pilot', { ...stateFor(5), credits: 3 });
        await store.startNewPilot('pilot', { pilotName: 'Ann', shipName: 'Kestrel', gender: 'female' });
        const fresh = await store.get('pilot');
        expect(fresh?.credits).toBe(25_000);
        expect(fresh?.pilotName).toBe('Ann');
        expect(fresh?.gameDate).toBe(0);
        await store.flush();
        await fs.rm(directory, { recursive: true, force: true });
    });

    it('falls back to the built-in pilot without a factory or when it fails', async () => {
        const { directory, file } = await storeIn('novajs-player-store-template-');
        const store = new PlayerStore(file);
        expect((await store.getOrCreate('a')).credits).toBe(10_000);
        store.setStartingStateFactory(() => { throw new Error('no data'); });
        spyOn(console, 'error');
        expect((await store.getOrCreate('b')).credits).toBe(10_000);
        await store.flush();
        await fs.rm(directory, { recursive: true, force: true });
    });
});

describe('player state revisions', () => {
    async function freshStore() {
        const directory = await fs.mkdtemp(
            path.join(os.tmpdir(), 'novajs-player-store-revision-'));
        return new PlayerStore(path.join(directory, 'players.json'));
    }

    it('starts at revision zero and counts every accepted write', async () => {
        const store = await freshStore();
        expect(await store.revision('token')).toBe(0);
        expect(await store.save('token', stateFor(1))).toBe(1);
        expect(await store.save('token', stateFor(2))).toBe(2);
        expect(await store.revision('token')).toBe(2);
    });

    it('accepts a conditional save that presents the current revision',
        async () => {
            const store = await freshStore();
            const first = await store.save('token', stateFor(1));
            expect(await store.save('token', stateFor(2), undefined, first))
                .toBe(2);
            expect((await store.get('token'))?.gameDate).toBe(2);
        });

    it('rejects a save from a session that has fallen behind', async () => {
        const store = await freshStore();
        const stale = await store.save('token', stateFor(1));
        // Another session saves in the meantime.
        await store.save('token', stateFor(2));

        await expectAsync(store.save('token', stateFor(99), undefined, stale))
            .toBeRejectedWithError(PlayerRevisionConflictError);
        // The newer progress survives rather than being overwritten.
        expect((await store.get('token'))?.gameDate).toBe(2);
    });

    it('reports the revision it is actually at when rejecting', async () => {
        const store = await freshStore();
        await store.save('token', stateFor(1));
        await store.save('token', stateFor(2));
        try {
            await store.save('token', stateFor(3), undefined, 1);
            throw new Error('Expected a revision conflict');
        } catch (error) {
            const conflict = error as PlayerRevisionConflictError;
            expect(conflict.expected).toBe(1);
            expect(conflict.actual).toBe(2);
        }
    });

    it('advances the revision when a snapshot is restored', async () => {
        const store = await freshStore();
        await store.save('token', stateFor(1));
        const beforeRestore = await store.save('token', stateFor(2));
        const snapshot = await store.snapshot(
            'token', stateFor(2), undefined, 'manual');

        const restored = await store.restoreSnapshot('token', snapshot.id);
        expect(restored).toBeDefined();
        expect(await store.revision('token'))
            .toBeGreaterThan(beforeRestore);
        // A session that still holds the pre-restore revision must not be
        // able to write the restore away.
        await expectAsync(
            store.save('token', stateFor(99), undefined, beforeRestore))
            .toBeRejectedWithError(PlayerRevisionConflictError);
    });

    it('keeps revisions across a reload so a restart cannot lose them',
        async () => {
            const directory = await fs.mkdtemp(
                path.join(os.tmpdir(), 'novajs-player-store-reload-'));
            const filePath = path.join(directory, 'players.json');
            const store = new PlayerStore(filePath);
            await store.save('token', stateFor(1));
            await store.save('token', stateFor(2));
            await store.flush();

            const reloaded = new PlayerStore(filePath);
            expect(await reloaded.revision('token')).toBe(2);
            await expectAsync(
                reloaded.save('token', stateFor(3), undefined, 1))
                .toBeRejectedWithError(PlayerRevisionConflictError);
        });
});

describe('player data safety', () => {
    async function temporaryFile(prefix: string) {
        const directory = await fs.mkdtemp(
            path.join(os.tmpdir(), prefix));
        return {
            directory,
            filePath: path.join(directory, 'players.json'),
        };
    }

    /**
     * The records already deployed carry every current field but no version,
     * so this is the upgrade every live pilot actually goes through.
     */
    it('upgrades an unversioned record in place without losing it',
        async () => {
            const { directory, filePath } = await temporaryFile(
                'novajs-player-store-unversioned-');
            const ship: EncodedEntity = {
                components: [
                    ['Ship', { id: 'nova:200' }],
                    ['OutfitsStateComponent', [['nova:150', { count: 2 }]]],
                ],
            };
            await fs.writeFile(filePath, JSON.stringify({
                pilot: {
                    ...stateFor(77),
                    credits: 8_642,
                    fuel: 250,
                    kills: 12,
                    holds: [
                        { commodity: 'nova:1', tons: 4, isMissionCargo: false },
                    ],
                    savedAt: 1_700_000_000_000,
                    revision: 9,
                    ship,
                    snapshots: [],
                },
            }));

            const store = new PlayerStore(filePath);
            await store.ready;

            const loaded = await store.get('pilot');
            expect(loaded).toBeDefined();
            expect(loaded?.credits).toBe(8_642);
            expect(loaded?.gameDate).toBe(77);
            expect(loaded?.fuel).toBe(250);
            expect(loaded?.kills).toBe(12);
            expect(loaded?.holds).toEqual([
                { commodity: 'nova:1', tons: 4, isMissionCargo: false },
            ]);
            // The stored ship carries the outfits, so it must survive.
            expect(loaded?.ship).toEqual(ship);
            expect(await store.revision('pilot')).toBe(9);

            await store.save('pilot', stateFor(78));
            await store.flush();
            await store.close();

            const db = new Database(store.dbPath, { readonly: true });
            try {
                const row = db
                    .query<{ schema_version: number; payload_json: string }>(
                        'SELECT schema_version, payload_json FROM players WHERE token = ?',
                    )
                    .get('pilot');
                expect(row).not.toBeNull();
                expect(row!.schema_version).toBe(CURRENT_PLAYER_RECORD_SCHEMA_VERSION);
                const written = JSON.parse(row!.payload_json) as {
                    schemaVersion?: number;
                    credits?: number;
                    ship?: EncodedEntity;
                };
                expect(written.schemaVersion)
                    .toBe(CURRENT_PLAYER_RECORD_SCHEMA_VERSION);
                expect(written.ship).toEqual(ship);
            } finally {
                db.close();
            }
            await fs.rm(directory, { recursive: true, force: true });
        });

    it('reports why a pilot is being withheld', async () => {
        const record = await temporaryFile('novajs-player-store-why-record-');
        await fs.writeFile(record.filePath, JSON.stringify({
            pilot: { credits: 'not-a-number' },
        }));
        spyOn(console, 'warn');
        const recordStore = new PlayerStore(record.filePath);
        expect(await recordStore.quarantine('pilot')).toBe('record');
        expect(await recordStore.quarantine('other')).toBe('none');

        const file = await temporaryFile('novajs-player-store-why-file-');
        await fs.writeFile(file.filePath, '{"pilot":');
        spyOn(console, 'error');
        const fileStore = new PlayerStore(file.filePath);
        expect(await fileStore.quarantine('anyone')).toBe('file');

        await fs.rm(record.directory, { recursive: true, force: true });
        await fs.rm(file.directory, { recursive: true, force: true });
    });

    it('keeps malformed whole-file JSON untouched', async () => {
        const { directory, filePath } = await temporaryFile(
            'novajs-player-store-malformed-file-');
        const malformed = '{"pilot":';
        await fs.writeFile(filePath, malformed);
        spyOn(console, 'error');

        const store = new PlayerStore(filePath);
        await store.ready;

        expect(await store.get('pilot')).toBeUndefined();
        await expectAsync(store.getOrCreate('pilot'))
            .toBeRejectedWithError(PlayerDataFileQuarantinedError);
        expect(await fs.readFile(filePath, 'utf8')).toBe(malformed);
        // Must NOT create an empty shadowing players.sqlite when players.json is corrupt!
        expect(await fs.access(store.dbPath).then(() => true, () => false)).toBeFalse();
        await fs.rm(directory, { recursive: true, force: true });
    });

    it('does not serve a malformed individual record', async () => {
        const { directory, filePath } = await temporaryFile(
            'novajs-player-store-malformed-record-');
        await fs.writeFile(filePath, JSON.stringify({
            pilot: {
                credits: 'not-a-number',
            },
        }));
        spyOn(console, 'warn');

        const store = new PlayerStore(filePath);
        await store.ready;

        expect(await store.get('pilot')).toBeUndefined();
        await expectAsync(store.getOrCreate('pilot'))
            .toBeRejectedWithError(PlayerRecordQuarantinedError);
        await fs.rm(directory, { recursive: true, force: true });
    });

    it('drops only a malformed snapshot from a valid record', async () => {
        const { directory, filePath } = await temporaryFile(
            'novajs-player-store-malformed-snapshot-');
        await fs.writeFile(filePath, JSON.stringify({
            pilot: {
                ...stateFor(42),
                snapshots: [
                    {
                        id: 'broken',
                        createdAt: 1,
                        reason: 'landing',
                        state: {
                            credits: 'not-a-number',
                        },
                    },
                ],
            },
        }));
        spyOn(console, 'warn');

        const store = new PlayerStore(filePath);
        await store.ready;

        expect((await store.get('pilot'))?.gameDate).toBe(42);
        expect(await store.getSnapshots('pilot')).toEqual([]);
        await fs.rm(directory, { recursive: true, force: true });
    });

    it('preserves a quarantined record during a later save', async () => {
        const { directory, filePath } = await temporaryFile(
            'novajs-player-store-quarantine-');
        const quarantined = {
            credits: 'undecodable',
            opaqueRecoveryData: {
                keep: ['every', 'value'],
            },
        };
        await fs.writeFile(filePath, JSON.stringify({
            damagedPilot: quarantined,
        }));
        spyOn(console, 'warn');
        const store = new PlayerStore(filePath);
        await store.ready;

        await store.save('healthyPilot', stateFor(9));
        await store.flush();
        await store.close();

        const db = new Database(store.dbPath, { readonly: true });
        try {
            const quarantinedRow = db
                .query<{ raw_json: string }>('SELECT raw_json FROM quarantined_players WHERE token = ?')
                .get('damagedPilot');
            const healthyRow = db
                .query<{ payload_json: string }>('SELECT payload_json FROM players WHERE token = ?')
                .get('healthyPilot');
            expect(quarantinedRow).not.toBeNull();
            expect(JSON.parse(quarantinedRow!.raw_json)).toEqual(quarantined);
            expect(healthyRow).not.toBeNull();
            expect(JSON.parse(healthyRow!.payload_json)).toEqual(jasmine.objectContaining({
                schemaVersion: CURRENT_PLAYER_RECORD_SCHEMA_VERSION,
                gameDate: 9,
            }));
        } finally {
            db.close();
        }

        const reloaded = new PlayerStore(filePath);
        await reloaded.ready;
        expect(await reloaded.quarantine('damagedPilot')).toBe('record');
        expect((await reloaded.get('healthyPilot'))?.gameDate).toBe(9);
        await reloaded.close();
        await fs.rm(directory, { recursive: true, force: true });
    });

    it('quarantines a future schema without overwriting it', async () => {
        const { directory, filePath } = await temporaryFile(
            'novajs-player-store-future-');
        const future = {
            ...stateFor(88),
            schemaVersion: CURRENT_PLAYER_RECORD_SCHEMA_VERSION + 1,
            snapshots: [],
            futureOnlyField: {
                mustSurvive: true,
            },
        };
        await fs.writeFile(filePath, JSON.stringify({
            futurePilot: future,
        }));
        spyOn(console, 'error');
        const store = new PlayerStore(filePath);
        await store.ready;

        expect(await store.get('futurePilot')).toBeUndefined();
        await expectAsync(store.save('futurePilot', stateFor(1)))
            .toBeRejectedWithError(PlayerRecordQuarantinedError);
        await store.save('healthyPilot', stateFor(2));
        await store.flush();
        await store.close();

        const db = new Database(store.dbPath, { readonly: true });
        try {
            const row = db
                .query<{ raw_json: string }>('SELECT raw_json FROM quarantined_players WHERE token = ?')
                .get('futurePilot');
            expect(row).not.toBeNull();
            expect(JSON.parse(row!.raw_json)).toEqual(future);
        } finally {
            db.close();
        }

        const reloaded = new PlayerStore(filePath);
        await reloaded.ready;
        expect(await reloaded.quarantine('futurePilot')).toBe('record');
        expect(await reloaded.get('futurePilot')).toBeUndefined();
        expect((await reloaded.get('healthyPilot'))?.gameDate).toBe(2);
        await reloaded.close();
        await fs.rm(directory, { recursive: true, force: true });
    });

    it('recovers the write chain after a failed SQLite transaction', async () => {
        const { directory, filePath } = await temporaryFile(
            'novajs-player-store-retry-');
        const store = new PlayerStore(filePath);
        await store.ready;

        const faultDb = new Database(store.dbPath);
        faultDb.exec(`
            CREATE TRIGGER fail_player_insert
            BEFORE INSERT ON players
            BEGIN
                SELECT RAISE(ABORT, 'simulated sqlite write failure');
            END;
        `);
        faultDb.close();

        await store.save('pilot', stateFor(1));
        await expectAsync(store.flush()).toBeRejectedWithError(
            /simulated sqlite write failure/);

        const fixDb = new Database(store.dbPath);
        fixDb.exec('DROP TRIGGER fail_player_insert;');
        fixDb.close();

        // Dirty tokens were restored on failure, so flushing again persists stateFor(1).
        await store.flush();
        const reloaded1 = new PlayerStore(filePath);
        expect((await reloaded1.get('pilot'))?.gameDate).toBe(1);
        await reloaded1.close();

        await store.save('pilot', stateFor(2));
        await store.flush();
        await store.close();

        const reloaded2 = new PlayerStore(filePath);
        expect((await reloaded2.get('pilot'))?.gameDate).toBe(2);
        await reloaded2.close();
        await fs.rm(directory, { recursive: true, force: true });
    });

    it('flushes a save made while an earlier write is active', async () => {
        const { directory, filePath } = await temporaryFile(
            'novajs-player-store-drain-');
        const store = new PlayerStore(filePath);
        await store.ready;

        await store.save('pilot', stateFor(1));
        const flushing = store.flush();
        await store.save('pilot', stateFor(2));
        await flushing;
        await store.close();

        const reloaded = new PlayerStore(filePath);
        expect((await reloaded.get('pilot'))?.gameDate).toBe(2);
        await reloaded.close();
        await fs.rm(directory, { recursive: true, force: true });
    });

    it('migrates legacy v1 sandbox records and snapshots end-to-end through PlayerStore', async () => {
        const { directory, filePath } = await temporaryFile(
            'novajs-player-store-v1-sandbox-migration-');
        try {
            const storedShip: EncodedEntity = {
                components: [['Ship', { id: 'nova:131' }]],
            };
            const legacySandboxRecord = {
                ...stateFor(55),
                schemaVersion: 1,
                pilotName: 'Legacy Freelancer',
                credits: 77_500,
                shipId: 'nova:131',
                gameMode: 'sandbox',
                sandboxOrigin: 'bounty_hunter',
                sandboxBounties: [
                    {
                        id: 'bounty-42',
                        targetName: 'Blackbeard',
                        callsign: 'Pirate',
                        shipId: 'nova:128',
                        shipName: 'Viper',
                        systemId: 'nova:130',
                        systemName: 'Sol',
                        tier: 1,
                        reward: 25_000,
                        ratingBonus: 5,
                        acceptedDate: 10,
                        status: 'active',
                    },
                ],
                ship: storedShip,
                snapshots: [
                    {
                        id: 'legacy-snap-1',
                        createdAt: 1_700_000_000_000,
                        reason: 'landing',
                        ship: storedShip,
                        state: {
                            ...stateFor(40),
                            pilotName: 'Legacy Freelancer',
                            credits: 42_000,
                            shipId: 'nova:131',
                            gameMode: 'sandbox',
                            sandboxOrigin: 'pirate',
                            sandboxBounties: [],
                        },
                    },
                ],
            };
            const conquestRecord = {
                ...stateFor(10),
                schemaVersion: CURRENT_PLAYER_RECORD_SCHEMA_VERSION,
                pilotName: 'Conquest Ace',
                gameMode: 'conquest',
                snapshots: [],
            };
            await fs.writeFile(filePath, JSON.stringify({
                'legacy-sandbox': legacySandboxRecord,
                'conquest-pilot': conquestRecord,
            }));

            const store = new PlayerStore(filePath);
            await store.ready;

            expect(await store.quarantine('legacy-sandbox')).toBe('none');

            const loaded = await store.get('legacy-sandbox');
            expect(loaded).toBeDefined();
            expect(loaded?.schemaVersion).toBe(2);
            expect(loaded?.schemaVersion).toBe(CURRENT_PLAYER_RECORD_SCHEMA_VERSION);
            expect(loaded?.gameMode).toBe('story');
            expect(loaded?.credits).toBe(77_500);
            expect(loaded?.shipId).toBe('nova:131');
            expect(loaded?.ship).toEqual(storedShip);
            expect('sandboxOrigin' in (loaded as unknown as Record<string, unknown>)).toBeFalse();
            expect('sandboxBounties' in (loaded as unknown as Record<string, unknown>)).toBeFalse();

            const storySummary = await store.getAllPilotsSummary('story');
            expect(storySummary.map(p => p.pilotName)).toEqual(['Legacy Freelancer']);
            expect(storySummary[0].gameMode).toBe('story');

            const conquestSummary = await store.getAllPilotsSummary('conquest');
            expect(conquestSummary.map(p => p.pilotName)).toEqual(['Conquest Ace']);

            const restored = await store.restoreSnapshot('legacy-sandbox', 'legacy-snap-1');
            expect(restored).toBeDefined();
            expect(restored?.gameMode).toBe('story');
            expect(restored?.credits).toBe(42_000);
            expect(restored?.ship).toEqual(storedShip);
            expect('sandboxOrigin' in (restored as unknown as Record<string, unknown>)).toBeFalse();
            expect('sandboxBounties' in (restored as unknown as Record<string, unknown>)).toBeFalse();

            await store.save('legacy-sandbox', {
                ...restored!,
                credits: 88_000,
            }, storedShip);
            await store.flush();

            const reloadedStore = new PlayerStore(filePath);
            await reloadedStore.ready;
            expect(await reloadedStore.quarantine('legacy-sandbox')).toBe('none');
            const reloadedRecord = await reloadedStore.get('legacy-sandbox');
            expect(reloadedRecord?.schemaVersion).toBe(2);
            expect(reloadedRecord?.gameMode).toBe('story');
            expect(reloadedRecord?.credits).toBe(88_000);
            expect(reloadedRecord?.ship).toEqual(storedShip);
            expect('sandboxOrigin' in (reloadedRecord as unknown as Record<string, unknown>)).toBeFalse();
            expect('sandboxBounties' in (reloadedRecord as unknown as Record<string, unknown>)).toBeFalse();
        } finally {
            await fs.rm(directory, { recursive: true, force: true });
        }
    });

    it('exposes deterministic public pilotId instead of raw token and flips offline on unbindPeer', async () => {
        const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'nova-player-store-'));
        const filePath = path.join(directory, 'players.json');
        try {
            const store = new PlayerStore(filePath);
            await store.ready;
            const secretToken = 'secret-persistent-token-abc123';
            await store.save(secretToken, {
                ...stateFor(1),
                pilotName: 'Captain Safe',
                gameMode: 'story',
            });

            store.bindPeer('peer-a', secretToken);
            const online = await store.getAllPilotsSummary('story');
            expect(online.length).toBe(1);
            expect(online[0].pilotId).toBe(publicPilotId(secretToken));
            expect(online[0].pilotId).not.toBe(secretToken);
            expect('token' in (online[0] as unknown as Record<string, unknown>)).toBeFalse();
            expect(JSON.stringify(online)).not.toContain(secretToken);
            expect(online[0].isOnline).toBeTrue();

            store.unbindPeer('peer-a');
            expect(store.getTokenForPeer('peer-a')).toBeUndefined();
            const offline = await store.getAllPilotsSummary('story');
            expect(offline[0].isOnline).toBeFalse();
        } finally {
            await fs.rm(directory, { recursive: true, force: true });
        }
    });

    it('redacts raw secret player tokens from PlayerRecordQuarantinedError messages', () => {
        const secret = 'super-secret-persistent-token-999';
        const err = new PlayerRecordQuarantinedError(secret);
        expect(err.message).toContain(publicPilotId(secret));
        expect(err.message).not.toContain(secret);
    });

    it('prevents ship, credit, and Arena cargo duplication on restoreSnapshot and writes compact JSON', async () => {
        const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'nova-player-antidup-'));
        const filePath = path.join(directory, 'players.json');
        const store = new PlayerStore(filePath);
        try {
            await store.ready;
            const richOld = {
                ...stateFor(1),
                gameMode: 'conquest' as const,
                credits: 900_000,
                shipId: 'nova:200',
                holds: [{ commodity: 'Exotic Matter', tons: 20, isMissionCargo: false }],
                cargoCapacity: 30,
            };
            const oldShip: EncodedEntity = {
                name: 'old-cruiser',
                components: [['Ship', { id: 'nova:200' }]],
            };
            const snap = await store.snapshot('pilot-dup', richOld, oldShip, 'manual');

            // Live authoritative combat state moves to a starter Shuttle with 500 cr and empty holds.
            store.saveCombatResources(
                'pilot-dup',
                { shipId: 'nova:128', fuel: 80, ammo: { ammo: 1 }, revision: 4 },
                500,
                [],
            );

            const restored = await store.restoreSnapshot('pilot-dup', snap.id);
            expect(restored).toBeDefined();
            expect(restored?.credits).toBe(500);
            expect(restored?.shipId).toBe('nova:128');
            expect(restored?.fuel).toBe(80);
            expect(restored?.holds).toEqual([]);
            // Mismatched ship entity (nova:200 != nova:128) MUST be dropped to prevent hull/outfit duplication.
            expect(restored?.ship).toBeUndefined();

            // Matching hull snapshot ship IS retained cleanly.
            const matchingShip: EncodedEntity = {
                name: 'shuttle',
                components: [['Ship', { id: 'nova:128' }]],
            };
            const matchingSnap = await store.archiveSnapshot(
                'pilot-dup',
                { ...stateFor(2), gameMode: 'conquest' as const, shipId: 'nova:128', credits: 999_999 },
                matchingShip,
                'manual',
            );
            const restoredMatching = await store.restoreSnapshot('pilot-dup', matchingSnap.id);
            expect(restoredMatching?.credits).toBe(500);
            expect(restoredMatching?.ship).toEqual(matchingShip);

            await store.flush();
            await store.close();
            const db = new Database(store.dbPath, { readonly: true });
            try {
                const row = db
                    .query<{ payload_json: string }>('SELECT payload_json FROM players WHERE token = ?')
                    .get('pilot-dup');
                expect(row).not.toBeNull();
                // Compact JSON payload (no pretty-print indentation).
                expect(row!.payload_json.includes('\n')).toBeFalse();
            } finally {
                db.close();
            }
        } finally {
            await store.close();
            await fs.rm(directory, { recursive: true, force: true });
        }
    });

    it('persists authoritative Arena escorts and cargoCapacity across saves, snapshots, and disk reload', async () => {
        const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'nova-player-escorts-'));
        const filePath = path.join(directory, 'players.json');
        const store = new PlayerStore(filePath);
        try {
            await store.ready;
            await store.save('pilot-escort', {
                ...stateFor(1),
                gameMode: 'ffa_mega',
                credits: 20_000,
                cargoCapacity: 10,
                escorts: [],
            });
            const hiredEscorts = [
                { id: 'nova:130:1', shipId: 'nova:130', dailyPay: 100 },
                { id: 'nova:130:2', shipId: 'nova:130', dailyPay: 100 },
            ];
            store.saveCombatResources(
                'pilot-escort',
                { shipId: 'nova:128', fuel: 300, ammo: {}, revision: 3 },
                18_000,
                [],
                undefined,
                'ffa_mega',
                hiredEscorts,
                30,
            );

            // Client whole-state save with forged escorts/cargoCapacity MUST NOT overwrite Arena authority!
            await store.save('pilot-escort', {
                ...stateFor(2),
                gameMode: 'ffa_mega',
                credits: 999_999,
                cargoCapacity: 999,
                escorts: [{ id: 'fake', shipId: 'nova:999', dailyPay: 0 }],
            });
            const afterClientSave = await store.get('pilot-escort');
            expect(afterClientSave?.credits).toBe(18_000);
            expect(afterClientSave?.cargoCapacity).toBe(30);
            expect(afterClientSave?.escorts).toEqual(hiredEscorts);

            // Reload from disk preserves authoritative escorts & cargoCapacity
            await store.flush();
            const reloaded = new PlayerStore(filePath);
            await reloaded.ready;
            const loaded = await reloaded.get('pilot-escort');
            expect(loaded?.cargoCapacity).toBe(30);
            expect(loaded?.escorts).toEqual(hiredEscorts);

            // Story Co-op: stale saveFlightState MUST NOT resurrect pre-trim holds after HandleEscortDestruction,
            // and restoreSnapshot MUST NOT resurrect destroyed escorts!
            const storyRev0 = await reloaded.save('pilot-story-escort', {
                ...stateFor(1),
                gameMode: 'story',
                credits: 10_000,
                cargoCapacity: 30,
                escorts: hiredEscorts,
                holds: [{ commodity: 'Food', tons: 25, isMissionCargo: false }],
            });
            const preLossState = (await reloaded.get('pilot-story-escort'))!;
            preLossState.combatResources = { shipId: 'nova:128', fuel: 300, ammo: {}, revision: 2 };
            // Server destroys one drone, lowers capacity 30 -> 20, and trims holds 25t -> 20t
            reloaded.saveCombatResources(
                'pilot-story-escort',
                { shipId: 'nova:128', fuel: 300, ammo: {}, revision: 3 },
                10_000,
                [{ commodity: 'Food', tons: 20, isMissionCargo: false }],
                undefined,
                'story',
                [hiredEscorts[0]!],
                20,
            );
            const snapWith2Drones = await reloaded.archiveSnapshot(
                'pilot-story-escort',
                { ...preLossState, escorts: hiredEscorts, cargoCapacity: 30 },
                undefined,
                'manual',
            );
            // Stale flight save from rev 2 carrying 25t Food MUST keep trimmed 20t holds & 1 escort!
            await reloaded.saveFlightState(
                'pilot-story-escort',
                { ...preLossState, holds: [{ commodity: 'Food', tons: 25, isMissionCargo: false }] },
                storyRev0,
            );
            const afterStaleFlight = await reloaded.get('pilot-story-escort');
            expect(afterStaleFlight?.cargoCapacity).toBe(20);
            expect(afterStaleFlight?.escorts).toEqual([hiredEscorts[0]!]);
            expect(afterStaleFlight?.holds).toEqual([{ commodity: 'Food', tons: 20, isMissionCargo: false }]);

            // Restoring the older 2-drone snapshot MUST NOT resurrect the destroyed drone!
            const afterSnapRestore = await reloaded.restoreSnapshot('pilot-story-escort', snapWith2Drones.id);
            expect(afterSnapRestore?.cargoCapacity).toBe(20);
            expect(afterSnapRestore?.escorts).toEqual([hiredEscorts[0]!]);
            await reloaded.close();
        } finally {
            await store.close();
            await fs.rm(directory, { recursive: true, force: true });
        }
    });
});

describe('SQLite WAL persistence', () => {
    it('resolves .json paths to sibling .sqlite and opens .sqlite/.db directly with WAL mode and indexes', async () => {
        const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'novajs-sqlite-paths-'));
        try {
            const jsonConfigured = path.join(directory, 'players.json');
            const storeFromJson = new PlayerStore(jsonConfigured);
            await storeFromJson.ready;
            expect(storeFromJson.filePath).toBe(jsonConfigured);
            expect(storeFromJson.dbPath).toBe(path.join(directory, 'players.sqlite'));
            await storeFromJson.save('p1', { ...stateFor(1), pilotName: 'Alpha', credits: 50_000, kills: 7, gameMode: 'ffa_mega' });
            await storeFromJson.close();

            const db = new Database(storeFromJson.dbPath, { readonly: true });
            try {
                const journal = db.query<{ journal_mode: string }>('PRAGMA journal_mode;').get();
                expect(journal?.journal_mode.toLowerCase()).toBe('wal');

                const indexes = db
                    .query<{ name: string }>("SELECT name FROM sqlite_master WHERE type = 'index' AND tbl_name = 'players'")
                    .all()
                    .map(r => r.name);
                expect(indexes).toContain('idx_players_realm_credits');
                expect(indexes).toContain('idx_players_public_id');

                const row = db
                    .query<{
                        token: string;
                        pilot_name: string;
                        public_id: string;
                        realm_mode: string;
                        credits: number;
                        kills: number;
                        schema_version: number;
                        revision: number;
                    }>('SELECT token, pilot_name, public_id, realm_mode, credits, kills, schema_version, revision FROM players WHERE token = ?')
                    .get('p1');
                expect(row).toEqual({
                    token: 'p1',
                    pilot_name: 'Alpha',
                    public_id: publicPilotId('p1'),
                    realm_mode: 'ffa_mega',
                    credits: 50_000,
                    kills: 7,
                    schema_version: CURRENT_PLAYER_RECORD_SCHEMA_VERSION,
                    revision: 1,
                });
            } finally {
                db.close();
            }

            // Direct .sqlite and .db paths open directly without appending another suffix
            const directPath = path.join(directory, 'custom.db');
            const directStore = new PlayerStore(directPath);
            await directStore.ready;
            expect(directStore.filePath).toBe(directPath);
            expect(directStore.dbPath).toBe(directPath);
            await directStore.save('p2', stateFor(2));
            await directStore.close();

            const reopenedDirect = new PlayerStore(directPath);
            expect((await reopenedDirect.get('p2'))?.gameDate).toBe(2);
            await reopenedDirect.close();
        } finally {
            await fs.rm(directory, { recursive: true, force: true });
        }
    });

    it('batches dirty-token writes so modifying 1 pilot does not rewrite untouched rows', async () => {
        const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'novajs-sqlite-dirty-'));
        const filePath = path.join(directory, 'players.sqlite');
        const store = new PlayerStore(filePath);
        try {
            await store.ready;
            await store.save('pilot-a', { ...stateFor(1), pilotName: 'Pilot A', credits: 1_000 });
            await store.save('pilot-b', { ...stateFor(1), pilotName: 'Pilot B', credits: 2_000 });
            await store.save('pilot-c', { ...stateFor(1), pilotName: 'Pilot C', credits: 3_000 });
            await store.flush();

            // Install an SQLite AFTER UPDATE audit trigger to prove untouched rows are never updated.
            const auditDb = new Database(store.dbPath);
            auditDb.exec(`
                CREATE TABLE update_audit (token TEXT NOT NULL);
                CREATE TRIGGER audit_player_updates
                AFTER UPDATE ON players
                BEGIN
                    INSERT INTO update_audit (token) VALUES (NEW.token);
                END;
            `);
            auditDb.close();

            await store.save('pilot-b', { ...stateFor(2), pilotName: 'Pilot B', credits: 9_999 });
            await store.flush();
            await store.close();

            const verifyDb = new Database(store.dbPath, { readonly: true });
            try {
                const updatedTokens = verifyDb
                    .query<{ token: string }>('SELECT token FROM update_audit')
                    .all()
                    .map(r => r.token);
                expect(updatedTokens).toEqual(['pilot-b']);
            } finally {
                verifyDb.close();
            }
        } finally {
            await store.close();
            await fs.rm(directory, { recursive: true, force: true });
        }
    });

    it('migrates legacy players.json once, archives it, and checkpoints WAL cleanly on close()', async () => {
        const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'novajs-sqlite-migrate-once-'));
        const filePath = path.join(directory, 'players.json');
        try {
            await fs.writeFile(filePath, JSON.stringify({
                'pilot-1': { ...stateFor(12), pilotName: 'Migrated One', credits: 44_000, snapshots: [] },
                'pilot-2': { ...stateFor(15), pilotName: 'Migrated Two', credits: 88_000, snapshots: [] },
            }));

            const store = new PlayerStore(filePath);
            await store.ready;
            expect((await store.get('pilot-1'))?.credits).toBe(44_000);
            expect((await store.get('pilot-2'))?.credits).toBe(88_000);

            // Legacy JSON file was archived after atomic SQLite migration.
            const filesAfterMigrate = await fs.readdir(directory);
            expect(filesAfterMigrate).not.toContain('players.json');
            expect(filesAfterMigrate.some(f => f.startsWith('players.json.migrated.'))).toBeTrue();
            expect(filesAfterMigrate).toContain('players.sqlite');

            // Update pilot-1 and close -> WAL checkpoint truncates cleanly.
            await store.save('pilot-1', { ...stateFor(20), pilotName: 'Migrated One', credits: 99_000 });
            await store.close();

            const walPath = `${store.dbPath}-wal`;
            const walStat = await fs.stat(walPath).catch(() => undefined);
            expect(walStat === undefined || walStat.size === 0).toBeTrue();

            // Even if an old players.json is later dropped back in place, already-populated SQLite wins (no double-migration).
            await fs.writeFile(filePath, JSON.stringify({
                'pilot-1': { ...stateFor(1), pilotName: 'Stale Old JSON', credits: 1, snapshots: [] },
            }));
            const reloaded = new PlayerStore(filePath);
            await reloaded.ready;
            expect((await reloaded.get('pilot-1'))?.credits).toBe(99_000);
            expect((await reloaded.get('pilot-2'))?.credits).toBe(88_000);
            await reloaded.close();
        } finally {
            await fs.rm(directory, { recursive: true, force: true });
        }
    });

    it('quarantines a corrupt players.sqlite database without crashing startup', async () => {
        const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'novajs-sqlite-corrupt-'));
        const filePath = path.join(directory, 'players.json');
        const dbPath = path.join(directory, 'players.sqlite');
        try {
            // Case 1: Invalid non-SQLite header bytes
            await fs.writeFile(dbPath, 'this is definitely not a sqlite database', 'utf8');
            const errorSpy = spyOn(console, 'error');
            const store1 = new PlayerStore(filePath);
            await store1.ready;
            expect(await store1.quarantine('anyone')).toBe('file');
            await expectAsync(store1.getOrCreate('pilot'))
                .toBeRejectedWithError(PlayerDataFileQuarantinedError);
            expect(errorSpy).toHaveBeenCalled();
            await store1.close();

            // Case 2: Valid SQLite header with corrupted B-tree payload page
            await fs.rm(dbPath, { force: true });
            const seedStore = new PlayerStore(filePath);
            await seedStore.ready;
            for (let i = 0; i < 20; i++) {
                await seedStore.save(`pilot-${i}`, {
                    ...stateFor(i),
                    pilotName: `Pilot ${i}`,
                    credits: 10_000 + i,
                });
            }
            await seedStore.close();

            const rawBytes = await fs.readFile(dbPath);
            // Corrupt interior B-tree page data beyond the 100-byte header
            expect(rawBytes.length).toBeGreaterThan(4096);
            rawBytes.fill(0xff, rawBytes.length - 2048);
            await fs.writeFile(dbPath, rawBytes);

            const store2 = new PlayerStore(filePath);
            await store2.ready;
            expect(await store2.quarantine('pilot-0')).toBe('file');
            await expectAsync(store2.save('pilot-0', stateFor(99)))
                .toBeRejectedWithError(PlayerDataFileQuarantinedError);
            await store2.close();
        } finally {
            await fs.rm(directory, { recursive: true, force: true });
        }
    });

    it('promotes previously quarantined future-schema records automatically once readable after upgrade', async () => {
        const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'novajs-sqlite-promote-'));
        const filePath = path.join(directory, 'players.sqlite');
        try {
            const store = new PlayerStore(filePath);
            await store.ready;
            await store.close();

            // Seed quarantined_players with one record that now decodes validly
            // (simulating an upgrade that understands a previously-future schema)
            // and one record that remains genuinely malformed.
            const seedDb = new Database(filePath);
            const recoverable = {
                ...stateFor(33),
                pilotName: 'Recovered Captain',
                credits: 123_456,
                schemaVersion: CURRENT_PLAYER_RECORD_SCHEMA_VERSION,
                snapshots: [],
                revision: 5,
            };
            seedDb.run(
                'INSERT INTO quarantined_players (token, raw_json, reason, quarantined_at) VALUES (?, ?, ?, ?)',
                'upgradedPilot',
                JSON.stringify(recoverable),
                'future-schema',
                Date.now(),
            );
            seedDb.run(
                'INSERT INTO quarantined_players (token, raw_json, reason, quarantined_at) VALUES (?, ?, ?, ?)',
                'stillBrokenPilot',
                JSON.stringify({ credits: 'still-broken' }),
                'invalid-record',
                Date.now(),
            );
            seedDb.close(true);

            spyOn(console, 'warn');
            const upgraded = new PlayerStore(filePath);
            await upgraded.ready;

            expect(await upgraded.quarantine('upgradedPilot')).toBe('none');
            expect(await upgraded.quarantine('stillBrokenPilot')).toBe('record');
            const loaded = await upgraded.get('upgradedPilot');
            expect(loaded?.pilotName).toBe('Recovered Captain');
            expect(loaded?.credits).toBe(123_456);
            expect(await upgraded.revision('upgradedPilot')).toBe(5);
            await upgraded.close();

            // Verify SQLite atomically moved upgradedPilot from quarantined_players into players.
            const verifyDb = new Database(filePath, { readonly: true });
            try {
                expect(
                    verifyDb.query('SELECT token FROM quarantined_players WHERE token = ?').get('upgradedPilot'),
                ).toBeNull();
                expect(
                    verifyDb.query('SELECT token FROM quarantined_players WHERE token = ?').get('stillBrokenPilot'),
                ).not.toBeNull();
                const promoted = verifyDb
                    .query<{ pilot_name: string; credits: number }>(
                        'SELECT pilot_name, credits FROM players WHERE token = ?',
                    )
                    .get('upgradedPilot');
                expect(promoted).toEqual({ pilot_name: 'Recovered Captain', credits: 123_456 });
            } finally {
                verifyDb.close(true);
            }
        } finally {
            await fs.rm(directory, { recursive: true, force: true });
        }
    });

    it('closes cleanly with single-flight close() and forceClose() without unfinalized statement warnings', async () => {
        const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'novajs-sqlite-close-'));
        const filePath = path.join(directory, 'players.sqlite');
        try {
            const warnSpy = spyOn(console, 'warn');
            const store = new PlayerStore(filePath);
            await store.ready;
            await store.save('pilot', stateFor(1));
            // Concurrent close() calls share a single-flight teardown.
            const [c1, c2] = [store.close(), store.close()];
            expect(c1).toBe(c2);
            await Promise.all([c1, c2]);
            // forceClose() after close() is a safe synchronous no-op.
            store.forceClose();
            expect(warnSpy).not.toHaveBeenCalled();
        } finally {
            await fs.rm(directory, { recursive: true, force: true });
        }
    });

    it('handles concurrent multi-pilot SQLite saves, indexed realm directory ordering, and snapshot immutability', async () => {
        const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'novajs-sqlite-concurrent-'));
        const filePath = path.join(directory, 'players.sqlite');
        const store = new PlayerStore(filePath);
        try {
            await store.ready;
            const ship: EncodedEntity = {
                name: 'bench-ship',
                components: [['ShipComponent', { id: 'nova:128' }]],
            };

            // Seed concurrent saves across story and ffa_mega realms
            await Promise.all([
                store.save('ffa-low', { ...stateFor(1), pilotName: 'Low', gameMode: 'ffa_mega', credits: 15_000, kills: 1 }, ship),
                store.save('ffa-top', { ...stateFor(1), pilotName: 'Top', gameMode: 'ffa_mega', credits: 250_000, kills: 12 }, ship),
                store.save('ffa-mid', { ...stateFor(1), pilotName: 'Mid', gameMode: 'ffa_mega', credits: 90_000, kills: 5 }, ship),
                store.save('story-rich', { ...stateFor(1), pilotName: 'StoryRich', gameMode: 'story', credits: 999_000, kills: 30 }, ship),
            ]);

            await store.archiveSnapshot('ffa-top', { ...stateFor(2), credits: 250_000, gameMode: 'ffa_mega' }, ship, 'landing');
            // Mutating returned snapshot must never corrupt internal stored snapshots
            const readSnaps = await store.getSnapshots('ffa-top');
            readSnaps[0]!.state.credits = 1;
            if (readSnaps[0]!.ship) {
                readSnaps[0]!.ship.name = 'mutated';
            }

            // Concurrent combat + flight saves across multiple pilots
            store.saveCombatResources('ffa-low', { shipId: 'nova:128', fuel: 250, ammo: {}, revision: 1 }, 120_000, undefined, undefined, 'ffa_mega', undefined, 40, 2, undefined, 9);
            await Promise.all([
                store.saveFlightState('ffa-top', { ...stateFor(5), pilotName: 'Top', gameMode: 'ffa_mega', credits: 250_000, kills: 12 }),
                store.saveFlightState('ffa-mid', { ...stateFor(5), pilotName: 'Mid', gameMode: 'ffa_mega', credits: 90_000, kills: 5 }),
            ]);

            // Indexed directory returns ffa_mega pilots ordered by credits DESC (Low moved to #2!)
            const ffaSummary = await store.getAllPilotsSummary('ffa_mega');
            expect(ffaSummary.map(p => p.pilotName)).toEqual(['Top', 'Low', 'Mid']);
            expect(ffaSummary.map(p => p.credits)).toEqual([250_000, 120_000, 90_000]);

            // Verify stored snapshot remained uncorrupted across repeated flight saves
            const intactSnaps = await store.getSnapshots('ffa-top');
            expect(intactSnaps[0]!.state.credits).toBe(250_000);
            expect(intactSnaps[0]!.ship?.name).toBe('bench-ship');

            // Flush and verify SQLite idx_players_realm_credits index & persisted ordering match
            await store.flush();
            await store.close();

            const verifyDb = new Database(filePath, { readonly: true });
            try {
                const plan = verifyDb
                    .query<{ detail: string }>(
                        'EXPLAIN QUERY PLAN SELECT public_id, pilot_name, credits FROM players WHERE realm_mode = ? ORDER BY credits DESC LIMIT 2',
                    )
                    .all('ffa_mega')
                    .map(r => r.detail)
                    .join(' ');
                expect(plan).toContain('idx_players_realm_credits');
                const topDb = verifyDb
                    .query<{ public_id: string; pilot_name: string; credits: number }>(
                        'SELECT public_id, pilot_name, credits FROM players WHERE realm_mode = ? ORDER BY credits DESC LIMIT 2',
                    )
                    .all('ffa_mega');
                expect(topDb.map(r => r.pilot_name)).toEqual(['Top', 'Low']);
                expect(topDb.map(r => r.credits)).toEqual([250_000, 120_000]);
                expect(topDb[0]!.public_id).toBe(publicPilotId('ffa-top'));
            } finally {
                verifyDb.close();
            }

            // Reopen fresh store and verify all concurrent writes persisted cleanly
            const reopened = new PlayerStore(filePath);
            await reopened.ready;
            expect((await reopened.get('ffa-low'))?.credits).toBe(120_000);
            expect((await reopened.get('ffa-low'))?.kills).toBe(9);
            expect((await reopened.getAllPilotsSummary('ffa_mega')).map(p => p.pilotName)).toEqual(['Top', 'Low', 'Mid']);
            await reopened.close();
        } finally {
            await store.close();
            await fs.rm(directory, { recursive: true, force: true });
        }
    });
});
