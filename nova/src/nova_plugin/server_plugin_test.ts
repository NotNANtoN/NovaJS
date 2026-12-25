import * as t from 'io-ts';
import 'jasmine';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PlayerStore } from '../server/player_store';
import { DeltaResource } from 'nova_ecs/plugins/delta_plugin';
import { TimeResource } from 'nova_ecs/plugins/time_plugin';
import { MockCommunicator } from 'nova_ecs/plugins/mock_communicator';
import { multiplayer, MultiplayerData } from 'nova_ecs/plugins/multiplayer_plugin';
import { Component } from 'nova_ecs/component';
import { Entity } from 'nova_ecs/entity';
import { World } from 'nova_ecs/world';
import { EncodedEntity } from 'nova_ecs/plugins/serializer_plugin';
import { MultiRoom } from '../communication/multi_room_communicator';
import {
    captureAndFlushDisconnectedPeer,
    ManageClientsSystem,
    InitializeCombatResourcesSystem,
    PersistPlayerStateSystem,
    PlayerData,
    PlayerStateSnapshots,
    RemovedPeerEvent,
    ServerPlugin,
} from './server_plugin';
import {
    createInitialPlayerState,
    PersistentPlayerState,
    PlayerStateComponent,
    PlayerStatePlugin,
    PlayerStoreResource,
} from './player_state';
import { GameDataResource } from './game_data_resource';
import { MultiRoomResource } from './nova_plugin';
import { SystemIdResource } from './system_id_resource';
import { MockGameData } from 'novadatainterface/MockGameData';
import { getDefaultShipData } from 'novadatainterface/ShipData';
import { getDefaultProjectileWeaponData } from 'novadatainterface/WeaponData';
import { AsyncSystemResource } from 'nova_ecs/async_system';
import { CombatAuthorityComponent, consumeShot } from './combat_resources';
import { OutfitsStateComponent } from './outfit_plugin';
import { ShipComponent, ShipPlugin } from './ship_plugin';
import { ArmorComponent, ShieldComponent } from './health_plugin';
import { Stat } from './stat';

const NonPersistentComponent = new Component<{ value: number }>(
    'ServerPluginTestNonPersistent');
const NonPersistentCodec = t.type({ value: t.number });

interface RecordingStore {
    readonly ready: Promise<void>;
    readonly saves: Array<{
        token: string;
        state: PersistentPlayerState;
    }>;
    flushes: number;
    save(
        token: string,
        state: PersistentPlayerState,
    ): Promise<void>;
    flush(): Promise<void>;
    bindPeer(peer: string, token: string): void;
    getTokenForPeer(peer: string): string | undefined;
}

function recordingStore(): RecordingStore {
    const tokens = new Map<string, string>();
    const store: RecordingStore = {
        ready: Promise.resolve(),
        saves: [],
        flushes: 0,
        save(token, state) {
            this.saves.push({ token, state });
            return Promise.resolve();
        },
        flush() {
            this.flushes++;
            return Promise.resolve();
        },
        bindPeer(peer, token) {
            tokens.set(peer, token);
        },
        getTokenForPeer(peer) {
            return tokens.get(peer);
        },
    };
    return store;
}

function setup(includeLeaveSystem = false) {
    const store = recordingStore();
    const communicator = new MockCommunicator('server');
    communicator.peers.current.next(new Set(['server', 'peer']));
    const world = new World('server persistence test');
    world.addPlugin(multiplayer(communicator));
    world.resources.set(
        PlayerStoreResource,
        store as any,
    );
    world.resources.set(SystemIdResource, 'nova:130');
    world.resources.set(PlayerStateSnapshots, new Map());
    world.addPlugin(PlayerStatePlugin);

    world.addComponent(NonPersistentComponent);
    const deltaMaker = world.resources.get(DeltaResource)!;
    deltaMaker.addComponent(NonPersistentComponent, {
        componentType: NonPersistentCodec,
    });

    world.addSystem(PersistPlayerStateSystem);
    if (includeLeaveSystem) {
        world.addSystem(ManageClientsSystem);
    }

    const entity = new Entity()
        .addComponent(MultiplayerData, { owner: 'peer' })
        .addComponent(PlayerStateComponent, createInitialPlayerState())
        .addComponent(NonPersistentComponent, { value: 0 });
    world.entities.set('player', entity);
    store.bindPeer('peer', 'pilot');
    return { entity, store, world };
}

describe('server player persistence', () => {
    it('does no persistent work on unchanged frames', () => {
        const { store, world } = setup();

        world.step();
        expect(store.saves.length).toBe(1);

        for (let frame = 0; frame < 5; frame++) {
            world.step();
        }

        expect(store.saves.length).toBe(1);
    });

    it('coalesces burst mutations and saves the final state once', () => {
        const { entity, store, world } = setup();

        world.step();
        const state = entity.components.get(PlayerStateComponent)!;
        state.credits++;
        state.credits++;
        state.missionBits[7] = true;
        world.step();

        expect(store.saves.length).toBe(2);
        expect(store.saves[1].state.credits).toBe(10_002);
        expect(store.saves[1].state.missionBits[7]).toBeTrue();
    });

    it('ignores non-persistent entity changes', () => {
        const { entity, store, world } = setup();

        world.step();
        entity.components.get(NonPersistentComponent)!.value++;
        world.step();

        expect(store.saves.length).toBe(1);
    });

    it('coalesces real-store snapshots without losing already-replicated changes or disconnects', async () => {
        let wallTime = 0;
        spyOn(performance, 'now').and.callFake(() => wallTime);
        const { entity, store, world } = setup(true);
        Object.assign(store, { saveFlightState: (token: string, state: PersistentPlayerState) => store.save(token, state) });
        const time = world.resources.get(TimeResource)!;
        time.fixedDelta_ms = 1000 / 60;
        time.time = 0;
        world.step();
        await world.resources.get(PlayerStateSnapshots)!.get('player')?.pending;
        for (let at = 1; at <= 100; at++) {
            entity.components.get(PlayerStateComponent)!.credits = 10000 + at;
            time.time = at;
            wallTime = at;
            world.step();
        }
        expect(store.saves.length).toBe(1);
        time.time = 250;
        wallTime = 250;
        world.step();
        await world.resources.get(PlayerStateSnapshots)!.get('player')?.pending;
        expect(store.saves.length).toBe(2);
        expect(store.saves[1].state.credits).toBe(10100);
        time.time = 500;
        wallTime = 500;
        world.step();
        expect(store.saves.length).toBe(2);
        entity.components.get(PlayerStateComponent)!.credits = 12345;
        world.emit(RemovedPeerEvent, 'peer');
        world.step();
        await Promise.resolve();
        expect(store.saves.at(-1)!.state.credits).toBe(12345);
        expect(world.entities.has('player')).toBeFalse();
    });

    it('flushes the latest mutation before removing a disconnected player', async () => {
        const { entity, store, world } = setup(true);

        world.step();
        entity.components.get(PlayerStateComponent)!.credits = 77_777;
        world.emit(RemovedPeerEvent, 'peer');
        world.step();
        await Promise.resolve();

        expect(store.saves.at(-1)?.state.credits).toBe(77_777);
        expect(store.flushes).toBe(1);
        expect(world.entities.has('player')).toBeFalse();
    });
});

describe('combat resource bootstrap', () => {
    it('queues real-store flight progress across repeated shot revisions and disconnect', async () => {
        const directory = await mkdtemp(join(tmpdir(), 'novajs-flight-persistence-'));
        const store = new PlayerStore(join(directory, 'players.json'));
        try {
            await store.ready;
            await store.save('pilot', { ...createInitialPlayerState(), fuel: 120 });
            store.bindPeer('peer', 'pilot');
            const { world } = setup(true);
            const data = new MockGameData();
            data.data.Ship.map.set('nova:128', { ...getDefaultShipData(), id: 'nova:128', fuelCapacity: 300 });
            world.resources.set(PlayerStoreResource, store);
            world.resources.set(GameDataResource, data);
            world.addSystem(InitializeCombatResourcesSystem);
            world.step();
            for (let i = 0; i < 30; i++) await Promise.resolve();
            const entity = world.entities.get('player')!;
            for (let frame = 1; frame <= 5; frame++) {
                entity.components.get(PlayerStateComponent)!.missionBits[frame] = true;
                expect(consumeShot(entity, ['energy', 1])).toBeTrue();
                entity.components.get(PlayerStateComponent)!.gameDate = frame;
                world.step();
            }
            entity.components.get(PlayerStateComponent)!.holds = [
                { commodity: 'Food', tons: 2, isMissionCargo: false },
            ];
            const pending = world.resources.get(PlayerStateSnapshots)!.get('player')?.pending;
            world.emit(RemovedPeerEvent, 'peer');
            world.step();
            await pending;
            const saved = (await store.get('pilot'))!;
            expect(saved.fuel).toBe(115);
            expect(saved.gameDate).toBe(5);
            expect(saved.missionBits.slice(1, 6)).toEqual([true, true, true, true, true]);
            expect(saved.holds[0].tons).toBe(2);
            expect(world.entities.has('player')).toBeFalse();
        } finally { await store.flush(); await rm(directory, { recursive: true, force: true }); }
    });
    it('ignores client initial balances and reuses debited balances after entity replacement', async () => {
        const { world, entity, store } = setup();
        const data = new MockGameData();
        data.data.Ship.map.set('nova:128', { ...getDefaultShipData(), id: 'nova:128', fuelCapacity: 300, outfits: { ammo: 4 } });
        data.data.Weapon.map.set('weapon', { ...getDefaultProjectileWeaponData(), id: 'weapon', ammoType: ['outfit', 'ammo'] });
        Object.assign(store, {
            get: async () => ({ ...createInitialPlayerState(), fuel: 120 }),
            saveCombatResources: jasmine.createSpy('saveCombatResources'),
        });
        world.resources.set(GameDataResource, data);
        world.addSystem(InitializeCombatResourcesSystem);
        entity.components.set(OutfitsStateComponent, new Map([['ammo', { count: 999 }]]));
        entity.components.set(ShipComponent, { id: 'forged' });
        entity.components.get(PlayerStateComponent)!.fuel = 99999;
        expect(consumeShot(entity, ['energy', 1])).toBeFalse();
        world.step();
        expect(store.saves.length).toBe(0);
        for (let i = 0; i < 20; i++) await Promise.resolve();
        const first = world.entities.get('player')!;
        expect(first.components.has(CombatAuthorityComponent)).toBeTrue();
        expect(first.components.get(PlayerStateComponent)!.fuel).toBe(120);
        expect(first.components.get(OutfitsStateComponent)!.get('ammo')?.count).toBe(4);
        expect(consumeShot(first, ['energy', 20])).toBeTrue();
        expect(consumeShot(first, ['outfit', 'ammo'])).toBeTrue();
        world.entities.delete('player');
        const replacement = new Entity().addComponent(MultiplayerData, { owner: 'peer' })
            .addComponent(PlayerStateComponent, createInitialPlayerState())
            .addComponent(OutfitsStateComponent, new Map([['ammo', { count: 999 }]]));
        world.entities.set('replacement', replacement);
        world.step();
        for (let i = 0; i < 20; i++) await Promise.resolve();
        expect(replacement.components.get(PlayerStateComponent)!.fuel).toBe(100);
        expect(replacement.components.get(OutfitsStateComponent)!.get('ammo')?.count).toBe(3);
        world.step();
        const saves = store.saves.length;
        for (let i = 0; i < 3; i++) world.step();
        expect(store.saves.length).toBe(saves);
    });

    it('preserves spent jump fuel and damaged health across room transitions', async () => {
        const { world, entity, store } = setup();
        const data = new MockGameData();
        data.data.Ship.map.set('nova:128', { ...getDefaultShipData(), id: 'nova:128', fuelCapacity: 300, shields: 200 } as any);
        Object.assign(store, {
            get: async () => ({ ...createInitialPlayerState(), fuel: 300 }),
            saveCombatResources: jasmine.createSpy('saveCombatResources'),
        });
        world.resources.set(GameDataResource, data);
        world.addSystem(InitializeCombatResourcesSystem);
        world.step();
        for (let i = 0; i < 20; i++) await Promise.resolve();
        const first = world.entities.get('player')!;
        expect(first.components.get(PlayerStateComponent)!.fuel).toBe(300);

        first.components.set(ShieldComponent, new Stat({ current: 80, max: 200, recharge: 0 }));
        first.components.set(ArmorComponent, new Stat({ current: 50, max: 150, recharge: 0 }));
        const authority = first.components.get(CombatAuthorityComponent)!;
        authority.capture(first);
        expect(authority.armor).toBe(50);
        expect(authority.shield).toBe(80);

        world.entities.delete('player');
        const arrivalState = { ...createInitialPlayerState(), fuel: 200 };
        const arriving = new Entity()
            .addComponent(MultiplayerData, { owner: 'peer' })
            .addComponent(PlayerStateComponent, arrivalState)
            .addComponent(ShieldComponent, new Stat({ current: 80, max: 200, recharge: 0 }))
            .addComponent(ArmorComponent, new Stat({ current: 50, max: 150, recharge: 0 }));
        world.entities.set('arriving', arriving);
        world.step();

        expect(arriving.components.get(PlayerStateComponent)!.fuel).toBe(200);
        expect(arriving.components.get(ArmorComponent)!.current).toBe(50);
        expect(arriving.components.get(ShieldComponent)!.current).toBe(80);
    });

    it('projects per-stat partial landed repair once per stat without reverting live combat damage while another stat is missing', async () => {
        const { world, store } = setup();
        const data = new MockGameData();
        data.data.Ship.map.set('nova:128', {
            ...getDefaultShipData(),
            id: 'nova:128',
            fuelCapacity: 300,
            physics: { ...getDefaultShipData().physics, shield: 100, armor: 100 },
        });
        Object.assign(store, {
            get: async () => ({ ...createInitialPlayerState(), fuel: 300 }),
            saveCombatResources: jasmine.createSpy('saveCombatResources'),
        });
        world.resources.set(GameDataResource, data);
        world.addSystem(InitializeCombatResourcesSystem);
        world.step();
        for (let i = 0; i < 20; i++) await Promise.resolve();
        const first = world.entities.get('player')!;
        const authority = first.components.get(CombatAuthorityComponent)!;

        // Simulate partial landed repair stored on authority after early undock.
        authority.shield = 25;
        authority.armor = 35;
        authority.armPendingHealthProjection();
        world.entities.delete('player');

        // Tick 1: Undocking entity arrives with ONLY ShieldComponent (ArmorComponent still missing).
        const undocking = new Entity()
            .addComponent(MultiplayerData, { owner: 'peer' })
            .addComponent(PlayerStateComponent, createInitialPlayerState())
            .addComponent(ShieldComponent, new Stat({ current: 100, max: 100, recharge: 0 }));
        world.entities.set('undocking', undocking);
        world.step();

        // Shield projects to 25 and clears its latch immediately; Armor stays armed.
        expect(undocking.components.get(ShieldComponent)!.current).toBe(25);
        expect(authority.pendingShieldProjection).toBeFalse();
        expect(authority.pendingArmorProjection).toBeTrue();

        // Tick 2: Live combat damages shields from 25 -> 12 while ArmorComponent is STILL missing.
        undocking.components.get(ShieldComponent)!.current = 12;
        world.step();
        expect(undocking.components.get(ShieldComponent)!.current).toBe(12);
        expect(authority.shield).toBe(12);
        expect(authority.pendingArmorProjection).toBeTrue();

        // Tick 3: Delayed ArmorComponent attaches at 100; capture() projects armor=35 BEFORE reading
        // and does NOT revert live shield damage (12).
        undocking.components.set(ArmorComponent, new Stat({ current: 100, max: 100, recharge: 0 }));
        world.step();

        expect(undocking.components.get(ShieldComponent)!.current).toBe(12);
        expect(undocking.components.get(ArmorComponent)!.current).toBe(35);
        expect(authority.pendingShieldProjection).toBeFalse();
        expect(authority.pendingArmorProjection).toBeFalse();
        expect(authority.shield).toBe(12);
        expect(authority.armor).toBe(35);
    });

    it('preserves partial landed repair through ShipPlugin async providers + InitializeCombatResourcesSystem + PersistPlayerStateSystem', async () => {
        const { world, store } = setup();
        const data = new MockGameData();
        data.data.Ship.map.set('nova:128', {
            ...getDefaultShipData(),
            id: 'nova:128',
            fuelCapacity: 300,
            outfits: {},
            physics: { ...getDefaultShipData().physics, shield: 100, armor: 100, ionization: 100 },
        });
        Object.assign(store, {
            get: async () => ({ ...createInitialPlayerState(), fuel: 300 }),
            saveCombatResources: jasmine.createSpy('saveCombatResources'),
        });
        world.resources.set(GameDataResource, data);
        await world.addPlugin(ShipPlugin);
        world.addSystem(InitializeCombatResourcesSystem);
        world.addSystem(PersistPlayerStateSystem);

        world.step();
        for (let i = 0; i < 20; i++) await Promise.resolve();
        const first = world.entities.get('player')!;
        const authority = first.components.get(CombatAuthorityComponent)!;

        // Early undock leaves partial health 25 shield / 35 armor on authority.
        authority.shield = 25;
        authority.armor = 35;
        authority.armPendingHealthProjection();
        world.entities.delete('player');

        // Re-enter world with ShipComponent + OutfitsStateComponent only (no Shield/Armor yet);
        // ShipPlugin async providers will synthesize full-health ShieldComponent & ArmorComponent later.
        const undocking = new Entity()
            .addComponent(MultiplayerData, { owner: 'peer' })
            .addComponent(PlayerStateComponent, createInitialPlayerState())
            .addComponent(ShipComponent, { id: 'nova:128' })
            .addComponent(OutfitsStateComponent, new Map());
        world.entities.set('undocking', undocking);

        for (let step = 0; step < 5; step++) {
            world.step();
            await world.resources.get(AsyncSystemResource)?.done;
        }
        world.step();

        expect(undocking.components.get(ShieldComponent)?.current).toBe(25);
        expect(undocking.components.get(ArmorComponent)?.current).toBe(35);
        expect(authority.shield).toBe(25);
        expect(authority.armor).toBe(35);
    });
});

describe('server player bootstrap', () => {
    it('sends the stored ship when a peer joins', async () => {
        const peers = new Map<string, MockCommunicator>();
        const server = new MockCommunicator('server', peers) as
            MockCommunicator & {
                getPlayerToken(peer: string): string | undefined;
            };
        server.getPlayerToken = () => 'pilot';
        const client = new MockCommunicator('client', peers);
        peers.set('server', server);
        peers.set('client', client);
        const state = createInitialPlayerState();
        const ship: EncodedEntity = {
            name: 'Shuttle',
            components: [['Ship', { id: state.shipId }]],
        };
        const store = {
            ready: Promise.resolve(),
            bindPeer: jasmine.createSpy('bindPeer'),
            getTokenForPeer: () => 'pilot',
            get: async () => ({
                ...state,
                savedAt: 123,
                ship,
            }),
            getSnapshots: async () => [],
        };
        const world = new World('server bootstrap test');
        world.resources.set(GameDataResource, new MockGameData());
        world.resources.set(MultiRoomResource, new MultiRoom(server));
        world.resources.set(PlayerStoreResource, store as any);
        await world.addPlugin(multiplayer(server));
        await world.addPlugin(ServerPlugin);

        server.peers.current.next(new Set(['client']));
        await new Promise(resolve => setTimeout(resolve, 0));

        const sent = client.allMessages
            .map(value => (value as { message?: unknown }).message)
            .map(value => PlayerData.decode(value))
            .find(decoded => decoded._tag === 'Right');
        expect(sent?._tag).toBe('Right');
        if (sent?._tag !== 'Right') {
            return;
        }
        expect(sent.right.ship).toEqual(ship);
        expect(sent.right.playerState?.shipId).toBe(state.shipId);
        expect(store.bindPeer).toHaveBeenCalledOnceWith('client', 'pilot');
    });

    it('reports a quarantined pilot when no state can be served', async () => {
        const peers = new Map<string, MockCommunicator>();
        const server = new MockCommunicator('server', peers) as
            MockCommunicator & {
                getPlayerToken(peer: string): string | undefined;
            };
        server.getPlayerToken = () => 'pilot';
        const client = new MockCommunicator('client', peers);
        peers.set('server', server);
        peers.set('client', client);
        const store = {
            ready: Promise.resolve(),
            bindPeer: jasmine.createSpy('bindPeer'),
            getTokenForPeer: () => 'pilot',
            get: async () => undefined,
            getSnapshots: async () => [],
            quarantine: async () => 'record' as const,
        };
        const world = new World('quarantined bootstrap test');
        world.resources.set(GameDataResource, new MockGameData());
        world.resources.set(MultiRoomResource, new MultiRoom(server));
        world.resources.set(PlayerStoreResource, store as any);
        await world.addPlugin(multiplayer(server));
        await world.addPlugin(ServerPlugin);

        server.peers.current.next(new Set(['client']));
        await new Promise(resolve => setTimeout(resolve, 0));

        const sent = client.allMessages
            .map(value => (value as { message?: unknown }).message)
            .map(value => PlayerData.decode(value))
            .find(decoded => decoded._tag === 'Right'
                && decoded.right.quarantine === 'record');
        expect(sent?._tag).toBe('Right');
        if (sent?._tag !== 'Right') {
            return;
        }
        expect(sent.right).toEqual({
            uuid: 'client',
            quarantine: 'record',
        });
    });

    it('unbinds disconnected peers from PlayerStore so pilots flip offline immediately', async () => {
        const peers = new Map<string, MockCommunicator>();
        const server = new MockCommunicator('server', peers) as
            MockCommunicator & {
                getPlayerToken(peer: string): string | undefined;
            };
        server.getPlayerToken = () => 'pilot-secret-token';
        const client = new MockCommunicator('client', peers);
        peers.set('server', server);
        peers.set('client', client);
        const store = {
            ready: Promise.resolve(),
            bindPeer: jasmine.createSpy('bindPeer'),
            unbindPeer: jasmine.createSpy('unbindPeer'),
            getTokenForPeer: () => 'pilot-secret-token',
            get: async () => undefined,
            getSnapshots: async () => [],
        };
        const world = new World('unbind-peer-test');
        world.resources.set(GameDataResource, new MockGameData());
        world.resources.set(MultiRoomResource, new MultiRoom(server));
        world.resources.set(PlayerStoreResource, store as any);
        await world.addPlugin(multiplayer(server));
        await world.addPlugin(ServerPlugin);

        server.peers.current.next(new Set(['client']));
        await new Promise(resolve => setTimeout(resolve, 0));
        expect(store.bindPeer).toHaveBeenCalledOnceWith('client', 'pilot-secret-token');

        server.peers.current.next(new Set());
        await new Promise(resolve => setTimeout(resolve, 0));
        expect(store.unbindPeer).toHaveBeenCalledOnceWith('client');
    });

    it('preserves system-room disconnect persistence when main room joined MultiRoom first and includes pilotId in handshake', async () => {
        const peers = new Map<string, MockCommunicator>();
        const server = new MockCommunicator('server', peers) as
            MockCommunicator & {
                getPlayerToken(peer: string): string | undefined;
            };
        server.getPlayerToken = () => 'pilot-multiroom-secret';
        const client = new MockCommunicator('client', peers);
        peers.set('server', server);
        peers.set('client', client);

        const peerTokens = new Map<string, string>();
        const leaveOrder: string[] = [];
        const store = {
            ready: Promise.resolve(),
            bindPeer: (peer: string, token: string) => { peerTokens.set(peer, token); },
            unbindPeer: (peer: string) => {
                leaveOrder.push('unbind');
                peerTokens.delete(peer);
            },
            getTokenForPeer: (peer: string) => peerTokens.get(peer),
            getPublicPilotId: (token: string) => `pub-${token.slice(-6)}`,
            get: async () => undefined,
            getSnapshots: async () => [],
        };

        const multiRoom = new MultiRoom(server);
        // Main room is joined first (matching real server startup order).
        const mainRoom = multiRoom.join('main room');
        const systemRoom = multiRoom.join('nova:130');

        const mainWorld = new World('multiroom-order-test');
        mainWorld.resources.set(GameDataResource, new MockGameData());
        mainWorld.resources.set(MultiRoomResource, multiRoom);
        mainWorld.resources.set(PlayerStoreResource, store as any);
        await mainWorld.addPlugin(multiplayer(mainRoom));
        await mainWorld.addPlugin(ServerPlugin);

        let tokenSeenBySystemRoomLeave: string | undefined;
        systemRoom.peers.leave.subscribe(peer => {
            if (peer !== 'client') return;
            leaveOrder.push('system-leave');
            tokenSeenBySystemRoomLeave = store.getTokenForPeer(peer);
        });

        // Client connects and joins main room + system room through MultiRoom wire protocol
        server.peers.current.next(new Set(['server', 'client']));
        const clientMultiRoom = new MultiRoom(client);
        clientMultiRoom.join('main room');
        clientMultiRoom.join('nova:130');
        await new Promise(resolve => setTimeout(resolve, 10));

        const handshake = client.allMessages
            .map(value => (value as { message?: { message?: unknown } }).message?.message)
            .map(value => PlayerData.decode(value))
            .find(decoded => decoded._tag === 'Right');
        expect(handshake?._tag).toBe('Right');
        if (handshake?._tag === 'Right') {
            expect(handshake.right.pilotId).toBe('pub-secret');
        }

        // Now disconnect the client at the top-level transport (MultiRoom broadcasts leaves).
        server.peers.current.next(new Set(['server']));
        await new Promise(resolve => setTimeout(resolve, 10));

        expect(tokenSeenBySystemRoomLeave).toBe('pilot-multiroom-secret');
        expect(leaveOrder).toEqual(['system-leave', 'unbind']);
        expect(store.getTokenForPeer('client')).toBeUndefined();
    });

    it('captures and flushes disconnected peer state immediately via captureAndFlushDisconnectedPeer without waiting for world.step()', async () => {
        const { entity, store, world } = setup(true);
        world.step();
        entity.components.get(PlayerStateComponent)!.credits = 88_888;

        captureAndFlushDisconnectedPeer(world, 'peer');
        await Promise.resolve();

        expect(store.saves.at(-1)?.state.credits).toBe(88_888);
        expect(store.flushes).toBe(1);
        expect(world.entities.has('player')).toBeFalse();

        // Calling again (e.g. from deferred ManageClientsSystem) is a safe idempotent no-op.
        captureAndFlushDisconnectedPeer(world, 'peer');
        expect(store.flushes).toBe(1);
    });

    it('cleans up room subscriptions and MultiRoom membership when an empty non-Arena room closes and cleanly re-attaches on re-join', async () => {
        const { getDefaultSystemData } = await import('novadatainterface/SystemData');
        const peers = new Map<string, MockCommunicator>();
        const server = new MockCommunicator('server', peers) as
            MockCommunicator & {
                getPlayerToken(peer: string): string | undefined;
            };
        server.getPlayerToken = () => 'pilot-room-lifecycle';
        const client = new MockCommunicator('client', peers);
        peers.set('server', server);
        peers.set('client', client);

        const gameData = new MockGameData();
        gameData.data.System.map.set('nova:130', { ...getDefaultSystemData(), id: 'nova:130', planets: [] });
        const store = {
            ready: Promise.resolve(),
            bindPeer: () => {},
            unbindPeer: () => {},
            getTokenForPeer: () => 'pilot-room-lifecycle',
            get: async () => undefined,
            getSnapshots: async () => [],
            flush: async () => {},
        };

        const multiRoom = new MultiRoom(server);
        const mainRoom = multiRoom.join('main room');
        const mainWorld = new World('room-lifecycle-test');
        mainWorld.resources.set(GameDataResource, gameData);
        mainWorld.resources.set(MultiRoomResource, multiRoom);
        mainWorld.resources.set(PlayerStoreResource, store as any);
        await mainWorld.addPlugin(multiplayer(mainRoom));
        await mainWorld.addPlugin(ServerPlugin);

        server.peers.current.next(new Set(['server', 'client']));
        const clientMultiRoom = new MultiRoom(client);
        clientMultiRoom.join('story:nova:130');
        await new Promise(resolve => setTimeout(resolve, 30));
        expect(mainWorld.entities.has('story:nova:130')).toBeTrue();

        // Client leaves -> room closes AND detaches from MultiRoom.
        clientMultiRoom.leave('story:nova:130');
        await new Promise(resolve => setTimeout(resolve, 30));
        expect(mainWorld.entities.has('story:nova:130')).toBeFalse();
        expect((multiRoom as any).roomMap.has('story:nova:130')).toBeFalse();

        // Client re-joins -> room re-attaches and spawns cleanly!
        clientMultiRoom.join('story:nova:130');
        await new Promise(resolve => setTimeout(resolve, 30));
        expect(mainWorld.entities.has('story:nova:130')).toBeTrue();

        await mainWorld.removeAllPlugins();
    });
});
