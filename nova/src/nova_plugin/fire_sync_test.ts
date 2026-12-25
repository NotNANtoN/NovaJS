import { World } from 'nova_ecs/world';
import { DeltaPlugin } from 'nova_ecs/plugins/delta_plugin';
import { TimeResource } from 'nova_ecs/plugins/time_plugin';
import { MultiplayerData, CommunicatorResource } from 'nova_ecs/plugins/multiplayer_plugin';
import { MockCommunicator } from 'nova_ecs/plugins/mock_communicator';
import { PlatformResource } from './platform_plugin';
import { WeaponsStateComponent } from './weapons_state';
import { DefaultMap } from 'nova_ecs/utils';
import { getDefaultWeaponLocalState, WeaponsComponent, WeaponEntries, WeaponEntry } from './fire_weapon_plugin';
import { WeaponsSystem, ServerFireIntentSystem, FireLogSpawnSystem } from './weapon_plugin';
import { FireIntentComponent, FireLogComponent, FireSyncPlugin } from './fire_sync';
import { getDefaultProjectileWeaponData } from 'novadatainterface/WeaponData';
import { Gettable } from 'novadatainterface/Gettable';
import { Entity } from 'nova_ecs/entity';
import { Angle } from 'nova_ecs/datatypes/angle';
import { Position } from 'nova_ecs/datatypes/position';
import { Vector } from 'nova_ecs/datatypes/vector';
import {
    FireIntentShot,
    FIRE_BUFFER_SIZE,
    rememberSpawnedShot,
    newFireLogsAfter,
    fireLogReplayTiming,
    getFireSyncLocalState,
    loggedShotEntityId,
    makeFireLogShot,
    pushShot, appendShot, newShotsAfter,
    getFireIntentDelta,
    isFireIntentSnapshotDirty,
    applyFireIntentDelta,
    getFireLogDelta,
    isFireLogSnapshotDirty,
    isShotImpactSnapshotDirty,
    applyFireLogDelta } from './fire_sync';
import { ServerClockOffsetResource } from 'nova_ecs/plugins/multiplayer_plugin';
import { CombatAuthority, CombatAuthorityComponent, CombatLedger } from './combat_resources';
import { createInitialPlayerState, PlayerStateComponent } from './player_state';

interface TestShot {
    seq: number;
    value: string;
}

function shot(seq: number, value = `${seq}`): TestShot {
    return { seq, value };
}

describe('fire sync buffers', () => {
    it('retains only the newest entries past the bound', () => {
        let shots: TestShot[] = [];
        for (let seq = 1; seq <= 6; seq++) {
            shots = appendShot(shots, shot(seq), 4);
        }
        expect(shots.map(entry => entry.seq)).toEqual([3, 4, 5, 6]);
    });

    it('replaces a duplicate sequence without duplicating it', () => {
        const shots = appendShot(
            [shot(1), shot(2, 'old')],
            shot(2, 'new'),
        );
        expect(shots).toEqual([shot(1), shot(2, 'new')]);
        expect(newShotsAfter([...shots, shot(2, 'duplicate')], 1))
            .toEqual([shot(2, 'duplicate')]);
    });

    it('returns new entries across a sequence gap', () => {
        expect(newShotsAfter([shot(4), shot(7)], 3)
            .map(entry => entry.seq)).toEqual([4, 7]);
    });

    it('sorts an out-of-order arrival and ignores stale entries', () => {
        expect(newShotsAfter(
            [shot(8), shot(5), shot(7), shot(6)],
            5,
        ).map(entry => entry.seq)).toEqual([6, 7, 8]);
    });
});

describe('adopting a buffer a world was not watching for', () => {
    it('replays the live log tail so observers see in-flight shots', () => {
        const log = {
            shots: [4, 5, 6].map(seq => ({
                seq,
                weaponId: 'nova:128',
                seed: 0,
                exitIndex: 0,
                at: 0,
                position: undefined as never,
                rotation: undefined as never,
            })),
        };
        const state = getFireSyncLocalState(new Entity('ship'), undefined, log);

        expect(newShotsAfter(log.shots, state.highestLogSeq)
            .map(shot => shot.seq))
            .withContext('NPC FireLog is the only way observers see shots')
            .toEqual([4, 5, 6]);
        expect(state.nextSeq).toBe(7);
        expect(state.highestIntentSeq).toBe(0);
    });

    it('still starts from the beginning for a ship that has not fired', () => {
        const state = getFireSyncLocalState(new Entity('ship'));
        expect(state.highestLogSeq).toBe(0);
        expect(state.nextSeq).toBe(1);
    });
});

describe('appending a shot in place', () => {
    it('keeps the same array so the wire sees one added entry', () => {
        const shots = [{ seq: 1 }, { seq: 2 }];
        expect(pushShot(shots, { seq: 3 }, 3)).toBe(shots);
        expect(shots.map(shot => shot.seq)).toEqual([1, 2, 3]);
    });

    it('drops the oldest entry past the bound', () => {
        const shots = [{ seq: 1 }, { seq: 2 }, { seq: 3 }];
        pushShot(shots, { seq: 4 }, 3);
        expect(shots.map(shot => shot.seq)).toEqual([2, 3, 4]);
    });

    it('replaces a repeated sequence rather than growing', () => {
        const shots = [{ seq: 1 }, { seq: 2 }];
        pushShot(shots, { seq: 2 }, 3);
        expect(shots.map(shot => shot.seq)).toEqual([1, 2]);
    });
});

describe('fire log replay timing', () => {
    it('fast-forwards by the age of the logged shot', () => {
        expect(fireLogReplayTiming(1_000, 1_250, 2_000)).toEqual({
            expired: false,
            createdAt: 1_000,
            fastForwardMs: 250,
        });
    });

    it('does not rewind a shot that has not been fired yet locally', () => {
        expect(fireLogReplayTiming(1_000, 900, 2_000)).toEqual({
            expired: false,
            createdAt: 1_000,
            fastForwardMs: 0,
        });
    });

    it('skips a shot whose lifetime has already elapsed', () => {
        expect(fireLogReplayTiming(1_000, 3_000, 1_500).expired).toBeTrue();
    });
});

describe('logged shot identity', () => {
    it('is stable for the same source and sequence', () => {
        expect(loggedShotEntityId('ship-a', 7))
            .toBe(loggedShotEntityId('ship-a', 7));
        expect(loggedShotEntityId('ship-a', 7))
            .not.toBe(loggedShotEntityId('ship-b', 7));
    });

    it('records source velocity and target on the logged shot', () => {
        const logged = makeFireLogShot(
            { seq: 3, weaponId: 'nova:128', seed: 9, exitIndex: 1 },
            500,
            new Position(10, 20),
            new Angle(0.5),
            {
                sourceVelocity: new Vector(3, -4),
                target: 'victim',
                inaccuracy: 0.02,
            },
        );
        expect(logged.sourceVelocity).toEqual(new Vector(3, -4));
        expect(logged.target).toBe('victim');
        expect(logged.inaccuracy).toBe(0.02);
        expect(logged.position).toEqual(new Position(10, 20));
    });
});

describe('fire intent target', () => {
    it('decodes the optional target field', () => {
        const decoded = FireIntentShot.decode({
            seq: 4,
            weaponId: 'nova:128',
            seed: 12,
            exitIndex: 0,
            target: 'victim',
        });

        expect(decoded._tag).toBe('Right');
        if (decoded._tag === 'Right') {
            expect(decoded.right.target).toBe('victim');
        }
    });
});

describe('end-to-end shot synchronization across client, server, and observers', () => {
    function makeTestWeapon(onFire: (source: string, seed: number) => void, onFireLog: (source: string, seq: number) => void) {
        const data = getDefaultProjectileWeaponData();
        data.id = 'blaster-128';
        data.reload = 100;
        data.accuracy = 0;
        const entry = {
            data,
            syncAsFireEvent: true,
            reconcileFromLog: jasmine.createSpy('reconcileFromLog'),
            fireFromEntityDetailed: (source: string, seed: number, _inaccuracy?: boolean, _exitIndex?: number, extras?: { entityId?: string, target?: string }) => {
                onFire(source, seed);
                return {
                    entity: new Entity(extras?.entityId ?? 'shot'),
                    position: new Position(100, 200),
                    rotation: new Angle(0.5),
                    sourceVelocity: new Vector(10, 0),
                    target: extras?.target,
                    inaccuracy: 0,
                };
            },
            fireFromLog: (source: string, shot: any) => {
                onFireLog(source, shot.seq);
                return new Entity(loggedShotEntityId(source, shot.seq));
            },
        } as unknown as WeaponEntry;

        const entries = new Gettable<WeaponEntry | undefined>(async () => entry);
        entries.gotten[data.id] = entry;
        return entries;
    }

    it('correctly syncs shooter intent to server, broadcasts to observer, and avoids duplicate spawn', async () => {
        const clientShots: Array<{ source: string, seed: number }> = [];
        const serverShots: Array<{ source: string, seed: number }> = [];
        const observerSpawnedShots: Array<{ source: string, seq: number }> = [];
        const shooterSpawnedFromLog: Array<{ source: string, seq: number }> = [];

        const clientEntries = makeTestWeapon(
            (s, seed) => clientShots.push({ source: s, seed }),
            (s, seq) => shooterSpawnedFromLog.push({ source: s, seq }),
        );
        const serverEntries = makeTestWeapon(
            (s, seed) => serverShots.push({ source: s, seed }),
            () => {},
        );
        const observerEntries = makeTestWeapon(
            () => {},
            (s, seq) => observerSpawnedShots.push({ source: s, seq }),
        );

        const time = { time: 1000, delta_ms: 16.6, delta_s: 0.0166, frame: 1 };

        // 1. Client A (Shooter)
        const clientWorld = new World('client-a');
        clientWorld.resources.set(PlatformResource, 'browser');
        clientWorld.resources.set(CommunicatorResource, new MockCommunicator('client-a'));
        clientWorld.resources.set(TimeResource, time);
        clientWorld.resources.set(WeaponEntries, clientEntries);
        await clientWorld.addPlugin(DeltaPlugin);
        await clientWorld.addPlugin(FireSyncPlugin);
        clientWorld.addSystem(WeaponsSystem);
        clientWorld.addSystem(FireLogSpawnSystem);

        const shooterShip = new Entity('ship-a')
            .addComponent(MultiplayerData, { owner: 'client-a' })
            .addComponent(WeaponsStateComponent, new Map([['blaster-128', { count: 1, firing: true }]]))
            .addComponent(WeaponsComponent, new DefaultMap(getDefaultWeaponLocalState));
        clientWorld.entities.set('ship-a', shooterShip);

        // Client A steps -> fires shot locally
        clientWorld.step();
        expect(clientShots.length).toBe(1);
        const intent = shooterShip.components.get(FireIntentComponent);
        expect(intent).toBeDefined();
        expect(intent?.shots.length).toBe(1);
        const shotSeq = intent!.shots[0].seq;
        const shotSeed = intent!.shots[0].seed;

        // 2. Server
        const serverWorld = new World('server');
        serverWorld.resources.set(PlatformResource, 'node');
        serverWorld.resources.set(CommunicatorResource, new MockCommunicator('server'));
        serverWorld.resources.set(TimeResource, { time: 1020, delta_ms: 16.6, delta_s: 0.0166, frame: 2 });
        serverWorld.resources.set(WeaponEntries, serverEntries);
        await serverWorld.addPlugin(DeltaPlugin);
        await serverWorld.addPlugin(FireSyncPlugin);
        serverWorld.addSystem(ServerFireIntentSystem);
        serverWorld.addSystem(FireLogSpawnSystem);

        const serverShip = new Entity('ship-a')
            .addComponent(MultiplayerData, { owner: 'client-a' })
            .addComponent(WeaponsStateComponent, new Map([['blaster-128', { count: 1, firing: true }]]))
            .addComponent(FireIntentComponent, { shots: [...intent!.shots] });
        const player = createInitialPlayerState();
        const authority = new CombatAuthority({ persist: () => undefined } as unknown as CombatLedger,
            'pilot-a', { shipId: player.shipId, fuel: 100, ammo: {}, revision: 0 }, player);
        serverShip.components.set(PlayerStateComponent, player);
        serverShip.components.set(CombatAuthorityComponent, authority);
        authority.project(serverShip);
        serverWorld.entities.set('ship-a', serverShip);

        // Server steps -> ServerFireIntentSystem processes intent, creates authoritative shot and FireLog
        serverWorld.step();
        expect(serverShots.length).toBe(1);
        expect(serverShots[0].seed).toBe(shotSeed);
        const log = serverShip.components.get(FireLogComponent);
        expect(log).toBeDefined();
        expect(log?.shots.length).toBe(1);
        expect(log?.shots[0].seq).toBe(shotSeq);

        // 3. Observer Client B
        const observerWorld = new World('client-b');
        observerWorld.resources.set(PlatformResource, 'browser');
        observerWorld.resources.set(CommunicatorResource, new MockCommunicator('client-b'));
        observerWorld.resources.set(TimeResource, { time: 1040, delta_ms: 16.6, delta_s: 0.0166, frame: 3 });
        observerWorld.resources.set(WeaponEntries, observerEntries);
        await observerWorld.addPlugin(DeltaPlugin);
        await observerWorld.addPlugin(FireSyncPlugin);
        observerWorld.addSystem(FireLogSpawnSystem);

        const observerShip = new Entity('ship-a')
            .addComponent(MultiplayerData, { owner: 'client-a' })
            .addComponent(FireLogComponent, { shots: [...log!.shots] });
        observerWorld.entities.set('ship-a', observerShip);

        // Observer steps -> FireLogSpawnSystem spawns remote shot
        observerWorld.step();
        expect(observerSpawnedShots.length).toBe(1);
        expect(observerSpawnedShots[0].seq).toBe(shotSeq);

        // 4. Client A (Shooter) receives FireLog back from server
        // Shooter already spawned it locally (seq is in spawnedSeqs), so it must NOT spawn duplicate
        shooterShip.components.set(FireLogComponent, { shots: [...log!.shots] });
        clientWorld.step();
        expect(shooterSpawnedFromLog.length).toBe(0); // Zero duplicates spawned!
    });
});

describe('scheduled log ordering and prediction bookkeeping', () => {
    it('transmits delayed lower client sequences using server emission order', () => {
        const make = (seq: number, logSeq: number) => makeFireLogShot({
            seq, weaponId: 'laser', seed: seq, exitIndex: 0,
        }, logSeq * 500, new Position(0, 0), new Angle(0), { logSeq });
        const previous = { shots: [make(1, 1), make(3, 2)] };
        const current = { shots: [...previous.shots, make(2, 3)] };
        const delta = getFireLogDelta(previous, current)!;
        expect(delta.shots.map(s => s.seq)).toEqual([2]);
        applyFireLogDelta(previous, delta);
        expect(newFireLogsAfter(previous.shots, 2).map(s => s.seq)).toEqual([2]);
    });

    it('observers replay a delayed lower client sequence exactly once', () => {
        const replayed: number[] = [];
        const entry = { data: getDefaultProjectileWeaponData(), syncAsFireEvent: true,
            fireFromLog: (_source: string, shot: { seq: number }) => { replayed.push(shot.seq); },
        } as unknown as WeaponEntry;
        const entries = new Gettable<WeaponEntry | undefined>(async () => entry);
        entries.gotten.laser = entry;
        const world = new World('scheduled-log-observer');
        world.resources.set(TimeResource, { time: 1000, delta_ms: 0, delta_s: 0, frame: 0 });
        world.resources.set(WeaponEntries, entries);
        world.addSystem(FireLogSpawnSystem);
        const shot = (seq: number, logSeq: number) => makeFireLogShot({
            seq, weaponId: 'laser', seed: seq, exitIndex: 0,
        }, 1000, new Position(0, 0), new Angle(0), { logSeq });
        const ship = new Entity('ship').addComponent(FireLogComponent, {
            shots: [shot(1, 1), shot(3, 2)],
        });
        world.entities.set('ship', ship);
        // Taking ownership and predicting a later sequence must not suppress
        // authoritative shots that this browser never predicted.
        rememberSpawnedShot(getFireSyncLocalState(ship), 4, true);
        world.step();
        pushShot(ship.components.get(FireLogComponent)!.shots, shot(2, 3));
        world.step();
        world.step();
        expect(replayed).toEqual([1, 3, 2]);
    });

    it('bounds rejected predictions while suppressing an arbitrarily delayed echo', () => {
        const ship = new Entity('ship');
        const sync = getFireSyncLocalState(ship);
        for (let seq = 1; seq <= 10000; seq++) rememberSpawnedShot(sync, seq, true);
        expect(sync.spawnedSeqs.size).toBe(FIRE_BUFFER_SIZE);
        expect(sync.spawnedSeqs.has(1)).toBeFalse();
        const replay = jasmine.createSpy('replay');
        const entry = { data: getDefaultProjectileWeaponData(), syncAsFireEvent: true,
            fireFromLog: replay, reconcileFromLog: jasmine.createSpy('reconcileFromLog') } as unknown as WeaponEntry;
        const entries = new Gettable<WeaponEntry | undefined>(async () => entry);
        entries.gotten.laser = entry;
        const world = new World('prediction-pruning');
        world.resources.set(TimeResource, { time: 1000, delta_ms: 0, delta_s: 0, frame: 0 });
        world.resources.set(WeaponEntries, entries);
        world.addSystem(FireLogSpawnSystem);
        ship.components.set(FireLogComponent, { shots: [makeFireLogShot({
            seq: 1, weaponId: 'laser', seed: 1, exitIndex: 0,
        }, 1000, new Position(0, 0), new Angle(0), { logSeq: 1 })] });
        world.entities.set('ship', ship);
        world.step();
        expect(replay).not.toHaveBeenCalled();
        expect(sync.highestLogSeq).toBe(1);
        expect(sync.spawnedSeqs.size).toBeLessThanOrEqual(FIRE_BUFFER_SIZE);
    });
});

describe('fire delta compression and wire bandwidth', () => {
    it('generates a minimal delta containing only new intent shots instead of the entire buffer', () => {
        const prev = {
            shots: Array.from({ length: 16 }, (_, i) => ({
                seq: i + 1,
                weaponId: 'blaster-1',
                seed: 100 + i,
                exitIndex: 0,
            })),
        };

        const current = {
            shots: [...prev.shots.slice(1), {
                seq: 17,
                weaponId: 'blaster-1',
                seed: 117,
                exitIndex: 1,
            }],
        };

        const delta = getFireIntentDelta(prev, current);
        expect(delta).toBeDefined();
        expect(delta?.shots.length).toBe(1);
        expect(delta?.shots[0].seq).toBe(17);
        expect(delta?.shots[0].seed).toBe(117);

        // Applying the delta integrates into target buffer
        const target = { shots: [...prev.shots] };
        applyFireIntentDelta(target, delta!);
        expect(target.shots.length).toBe(16);
        expect(target.shots[target.shots.length - 1].seq).toBe(17);
    });

    it('generates a minimal delta containing only new log shots instead of the entire buffer', () => {
        const prev = {
            shots: Array.from({ length: 16 }, (_, i) => ({
                seq: i + 1,
                weaponId: 'blaster-1',
                seed: 100 + i,
                exitIndex: 0,
                at: 1000 + i * 20,
                position: new Position(i * 10, 0),
                rotation: new Angle(0),
            })),
        };

        const current = {
            shots: [...prev.shots.slice(1), {
                seq: 17,
                weaponId: 'blaster-1',
                seed: 117,
                exitIndex: 0,
                at: 1340,
                position: new Position(170, 0),
                rotation: new Angle(0.1),
            }],
        };

        const delta = getFireLogDelta(prev, current);
        expect(delta).toBeDefined();
        expect(delta?.shots.length).toBe(1);
        expect(delta?.shots[0].seq).toBe(17);

        const target = { shots: [...prev.shots] };
        applyFireLogDelta(target, delta!);
        expect(target.shots.length).toBe(16);
        expect(target.shots[target.shots.length - 1].seq).toBe(17);
    });

    it('returns undefined when no new shots were fired', () => {
        const state = {
            shots: [{ seq: 1, weaponId: 'blaster', seed: 1, exitIndex: 0 }],
        };
        expect(getFireIntentDelta(state, state)).toBeUndefined();
    });
});

describe('clock skew protection with ServerClockOffsetResource', () => {
    it('maps server shot.at using ServerClockOffsetResource to protect against client/server clock skew', async () => {
        let loggedShotSeenAt = 0;
        const testWeapon = {
            data: getDefaultProjectileWeaponData(),
            syncAsFireEvent: true,
            fireFromLog: (_source: string, shot: any) => {
                loggedShotSeenAt = shot.at;
                return new Entity('shot');
            },
        } as unknown as WeaponEntry;
        const entries = new Gettable<WeaponEntry | undefined>(async () => testWeapon);
        entries.gotten[testWeapon.data.id] = testWeapon;

        const world = new World('client');
        world.resources.set(PlatformResource, 'browser');
        world.resources.set(WeaponEntries, entries);
        world.resources.set(TimeResource, { time: 5000, delta_ms: 16.6, delta_s: 0.0166, frame: 1 });
        // Client clock is 3000ms ahead of server clock (e.g. server clock is 2000 while client is 5000)
        world.resources.set(ServerClockOffsetResource, { offset: 3000 });
        world.addSystem(FireLogSpawnSystem);

        const ship = new Entity('ship')
            .addComponent(MultiplayerData, { owner: 'other' })
            .addComponent(FireLogComponent, {
                shots: [{
                    seq: 1,
                    weaponId: testWeapon.data.id,
                    seed: 42,
                    exitIndex: 0,
                    at: 2010, // Fired on server at server time 2010 (age on server = 10ms)
                    position: new Position(0, 0),
                    rotation: new Angle(0),
                }],
            });
        world.entities.set('ship', ship);

        world.step();

        // 2010 (server time) + 3000 (offset) = 5010 (mapped to client clock domain)
        expect(loggedShotSeenAt).toBe(5010);
    });

    it('immediately despawns client-predicted shots when the server logs an explicit rejection', async () => {
        const testWeapon = {
            data: getDefaultProjectileWeaponData(),
            syncAsFireEvent: true,
            fireFromLog: () => new Entity('shot'),
        } as unknown as WeaponEntry;
        const entries = new Gettable<WeaponEntry | undefined>(async () => testWeapon);
        entries.gotten[testWeapon.data.id] = testWeapon;

        const world = new World('client');
        world.resources.set(PlatformResource, 'browser');
        world.resources.set(WeaponEntries, entries);
        world.resources.set(TimeResource, { time: 1000, delta_ms: 16.6, delta_s: 0.0166, frame: 1 });
        world.addSystem(FireLogSpawnSystem);

        const ship = new Entity('ship-a')
            .addComponent(MultiplayerData, { owner: 'client-a' });
        const sync = getFireSyncLocalState(ship);
        rememberSpawnedShot(sync, 5, true);
        const predictedId = loggedShotEntityId('ship-a', 5);
        world.entities.set(predictedId, new Entity('predicted-projectile'));
        world.entities.set('ship-a', ship);

        // Server rejects seq=5 (e.g. out of authoritative ammo or disabled)
        ship.components.set(FireLogComponent, {
            shots: [],
            rejectedSeqs: [5],
        });
        world.step();

        expect(world.entities.has(predictedId)).toBeFalse();
        expect(sync.spawnedSeqs.has(5)).toBeFalse();
        expect(sync.highestRejectedSeq).toBe(5);
    });

    it('emits out-of-order rejectedSeqs via set difference and tracks snapshot dirtiness without false negatives', () => {
        const prev = { shots: [], rejectedSeqs: [10] };
        const curr = { shots: [], rejectedSeqs: [8, 10] };

        expect(isFireLogSnapshotDirty(prev, prev)).toBeFalse();
        expect(isFireLogSnapshotDirty(prev, curr)).toBeTrue();

        const delta = getFireLogDelta(prev, curr);
        expect(delta).toBeDefined();
        expect(delta?.rejectedSeqs).toEqual([8]);

        const applied = applyFireLogDelta({ shots: [], rejectedSeqs: [10] }, delta!);
        expect(applied.rejectedSeqs).toEqual([8, 10]);
        expect(getFireLogDelta(applied, curr)).toBeUndefined();
        expect(isFireLogSnapshotDirty(applied, curr)).toBeFalse();

        const intentA = { shots: [{ seq: 1, weaponId: 'blaster', seed: 1, exitIndex: 0 }] };
        const intentB = { shots: [...intentA.shots, { seq: 2, weaponId: 'blaster', seed: 2, exitIndex: 0 }] };
        expect(isFireIntentSnapshotDirty(intentA, { shots: [...intentA.shots] })).toBeFalse();
        expect(isFireIntentSnapshotDirty(intentA, intentB)).toBeTrue();

        const impactA = { impacts: [{ impactSeq: 1, seq: 1, at: 10, position: new Position(0, 0) }] };
        const impactB = { impacts: [...impactA.impacts, { impactSeq: 2, seq: 2, at: 20, position: new Position(1, 1) }] };
        expect(isShotImpactSnapshotDirty(impactA, { impacts: [...impactA.impacts] })).toBeFalse();
        expect(isShotImpactSnapshotDirty(impactA, impactB)).toBeTrue();
    });
});
