import * as t from 'io-ts';
import 'jasmine';
import { isRight } from 'nova_ecs/either';
import { BehaviorSubject, Subject } from 'rxjs';
import { Entities, UUID } from '../arg_types';
import { Component } from '../component';
import { Entity } from '../entity';
import { System } from '../system';
import { SingletonComponent, World } from '../world';
import { Angle } from '../datatypes/angle';
import { Position } from '../datatypes/position';
import { Vector } from '../datatypes/vector';
import { DeltaResource } from './delta_plugin';
import { MockCommunicator } from './mock_communicator';
import { DeterministicDelayedNetwork } from './delayed_network';
import { SerializerResource } from './serializer_plugin';
import {
    applyMovementStateDelta,
    copyMovementState,
    MovementDriverComponent,
    MovementPhysicsComponent,
    MovementPlugin,
    RemoteMovementPresentationComponent,
    MovementState,
    MovementStateComponent,
    MovementStateDelta,
    MovementType,
} from './movement_plugin';
import { mergeEntityDeltas } from './multiplayer/delta_filters';
import { TimePlugin, TimeResource } from './time_plugin';
import { NetworkTimingResource } from './network_timing';
import {
    WeaponsState,
    WeaponsStateComponent,
} from '../../nova/src/nova_plugin/weapons_state';
import {
    broadcastChat,
    AlwaysRelevantComponent,
    ChatMessageEvent,
    Comms,
    Communicator,
    Message,
    multiplayer,
    MultiplayerData,
    MultiplayerMessageEvent,
    MultiplayerPhase,
    Peers,
} from './multiplayer_plugin';

const BarComponent = new Component<{ y: string }>("Bar");
const NonMultiplayer = new Component<{ z: string }>('NonMultiplayer');
const ServerAuthComponent = new Component<{ value: string }>('ServerAuth');

function addWeaponsReplication(world: World): void {
    world.addComponent(WeaponsStateComponent);
    world.resources.get(DeltaResource)!.addComponent(WeaponsStateComponent, {
        componentType: WeaponsState,
    });
}

function weaponEntity(owner: string, firing: boolean, count = 10): Entity {
    return new Entity()
        .addComponent(MultiplayerData, { owner })
        .addComponent(WeaponsStateComponent, new Map([
            ['test-primary', { count, firing }],
        ]));
}

class DeferredSerializeCommunicator implements Communicator {
    readonly peers = new Peers(new BehaviorSubject(
        new Set(['server', 'owner'])));
    readonly servers = new BehaviorSubject(new Set(['server']));
    readonly messages =
        new Subject<{ source: string; message: unknown }>();
    readonly connected = new BehaviorSubject(true);
    readonly sent: unknown[] = [];
    readonly uuid = 'server';

    sendMessage(message: unknown): void {
        // Model a real transport that serializes after the ECS step has
        // completed and subsequent mutations may occur.
        this.sent.push(message);
    }
}

describe('Multiplayer Plugin', () => {
    let world1: World;
    let world2: World;
    let world1Communicator: MockCommunicator;
    let world2Communicator: MockCommunicator;

    beforeEach(() => {
        world1Communicator = new MockCommunicator('world1 uuid');
        world2Communicator = new MockCommunicator('world2 uuid');

        const mockPeers = new Map([
            [world1Communicator.uuid as string, world1Communicator],
            [world2Communicator.uuid as string, world2Communicator],
        ]);
        world1Communicator.mockPeers = mockPeers;
        world2Communicator.mockPeers = mockPeers;

        const peers = new Set([...mockPeers.keys()]);

        function error(message: string) {
            throw new Error(message);
        }
        world1 = new World('world1');
        world1.addPlugin(multiplayer(world1Communicator, error));

        world2 = new World('world2');
        world2.addPlugin(multiplayer(world2Communicator, error));

        world1Communicator.peers.current.next(peers);
        world2Communicator.peers.current.next(peers);

        world1.addComponent(BarComponent);
        world2.addComponent(BarComponent);

        const world1delta = world1.resources.get(DeltaResource)!;
        const world2delta = world2.resources.get(DeltaResource)!;

        world1delta.addComponent(BarComponent, { componentType: t.type({ y: t.string }) });
        world2delta.addComponent(BarComponent, { componentType: t.type({ y: t.string }) });
        world1.addComponent(MovementStateComponent);
        world2.addComponent(MovementStateComponent);
        world1.addComponent(ServerAuthComponent);
        world2.addComponent(ServerAuthComponent);
        world1delta.addComponent(MovementStateComponent, { componentType: MovementState });
        world2delta.addComponent(MovementStateComponent, { componentType: MovementState });
        world1delta.addComponent(ServerAuthComponent, {
            componentType: t.type({ value: t.string }),
        });
        world2delta.addComponent(ServerAuthComponent, {
            componentType: t.type({ value: t.string }),
        });
    });

    it('adds the comms component to the singleton entity', () => {
        expect([...world1.singletonEntity.components.keys()]
            .map(component => component.name)).toContain('Comms');
    });

    it('keeps movement metadata optional for legacy peers', () => {
        const decoded = Message.decode({});

        expect(isRight(decoded)).toBeTrue();
        if (isRight(decoded)) {
            expect(decoded.right.movementSequences).toBeUndefined();
        }
    });

    it('sends new entities that it owns', async () => {
        const reports: [string, string][] = [];

        const barSystem = new System({
            name: 'BarSystem',
            args: [BarComponent] as const,
            step: () => { },
            after: [MultiplayerPhase],
        });
        world1.addSystem(barSystem);

        const reportSystem = new System({
            name: 'ReportSystem',
            args: [BarComponent, UUID] as const,
            step: (bar, uuid) => {
                reports.push([bar.y, uuid]);
            },
            after: [MultiplayerPhase],
        });
        world2.addSystem(reportSystem);

        world1.entities.set('test entity uuid', new Entity()
            .addComponent(MultiplayerData, {
                owner: 'world1 uuid',
            })
            .addComponent(BarComponent, {
                y: 'a test component',
            }));

        world1.step();
        world2.step();

        expect(reports).toEqual([['a test component', 'test entity uuid']]);
    });

    it('sends updates when an entity changes', () => {
        const reports: string[] = [];

        const barSystem = new System({
            name: 'BarSystem',
            args: [BarComponent] as const,
            step: (bar) => {
                bar.y = bar.y + ' stepped';
            },
            after: [MultiplayerPhase],
        });
        world1.addSystem(barSystem);

        const reportSystem = new System({
            name: 'ReportSystem',
            args: [BarComponent] as const,
            after: [MultiplayerPhase],
            step: (bar) => {
                reports.push(bar.y);
            }
        });
        world2.addSystem(reportSystem);

        world1.entities.set('test entity uuid', new Entity()
            .addComponent(MultiplayerData, {
                owner: 'world1 uuid',
            })
            .addComponent(BarComponent, {
                y: 'a test component',
            }));

        world1.step();
        world2.step();

        world1.step();
        world2.step();

        world1.step();
        world2.step();

        expect(reports).toEqual([
            'a test component',
            'a test component stepped',
            'a test component stepped stepped',
        ]);
    });

    it('sends nothing if nothing has changed', () => {
        world1.step();
        world2.step();
        world1.step();
        world2.step();
        world1.step();
        world2.step();

        expect(world1Communicator.allMessages).toEqual([]);
        expect(world2Communicator.allMessages).toEqual([]);
    });

    it('stops forwarding communicator messages after plugin removal', async () => {
        const communicator = new MockCommunicator('teardown uuid');
        const world = new World('teardown');
        const plugin = multiplayer(communicator);
        let forwarded = 0;
        world.events.get(MultiplayerMessageEvent).subscribe(() => forwarded++);

        await world.addPlugin(plugin);
        communicator.messages.next({
            source: 'peer',
            message: {},
        });
        expect(forwarded).toBe(1);

        await world.removePlugin(plugin);
        communicator.messages.next({
            source: 'peer',
            message: {},
        });
        expect(forwarded).toBe(1);
    });

    it('survives the server removing an entity in the step it appeared', () => {
        // A client builds its own planets, so the server can order one removed
        // in the very step it first exists. This used to throw, and because it
        // throws inside world.step() the whole game stopped advancing.
        world2.singletonEntity.components.get(Comms)!.admins =
            new Set(['world1 uuid']);
        const uuid = 'planet nova:465';
        world2.entities.set(uuid, new Entity()
            .addComponent(MultiplayerData, { owner: 'world2 uuid' })
            .addComponent(BarComponent, { y: 'a planet' }));
        world2.singletonEntity.components.get(Comms)!.messages.push({
            source: 'world1 uuid',
            message: { remove: [uuid] } as never,
        });

        expect(() => world2.step()).not.toThrow();
        expect(world2.entities.has(uuid)).toBeFalse();

        // The world keeps running afterwards.
        expect(() => world2.step()).not.toThrow();
    });

    it('does not let admin deltas overwrite client-owned movement state', () => {
        world1.singletonEntity.components.get(Comms)!.admins =
            new Set(['world1 uuid']);
        world2.singletonEntity.components.get(Comms)!.admins =
            new Set(['world1 uuid']);

        const movement = (rotation: number, turning: number): MovementState => ({
            position: new Position(0, 0),
            velocity: new Vector(0, 0),
            rotation: new Angle(rotation),
            turning,
            turnBack: false,
            accelerating: 0,
        });
        const uuid = 'client-owned ship';
        world2.entities.set(uuid, new Entity()
            .addComponent(MultiplayerData, { owner: 'world2 uuid' })
            .addComponent(MovementStateComponent, movement(0, 0)));

        // Establish the entity on the admin and let it send its initial state.
        world2.step();
        world1.step();
        world1.step();
        world2.step();
        for (let i = 0; i < 3; i++) {
            world1.step();
            world2.step();
        }

        const serverEntity = world1.entities.get(uuid)!;
        const clientEntity = world2.entities.get(uuid)!;
        const serverMovement = serverEntity.components.get(MovementStateComponent)!;
        const clientMovement = clientEntity.components.get(MovementStateComponent)!;

        clientMovement.rotation = new Angle(1);
        clientMovement.turning = 1;
        serverMovement.rotation = new Angle(2);
        serverMovement.turning = -1;
        serverEntity.components.set(ServerAuthComponent, {
            value: 'server-authored update',
        });
        world1.step();
        world2.step();
        world1.step();
        world2.step();

        expect(clientEntity.components.get(MovementStateComponent)!.rotation.angle)
            .toBeCloseTo(1);
        expect(clientEntity.components.get(ServerAuthComponent)!.value)
            .toBe('server-authored update');
    });

    it('does not let full-state resync overwrite client-owned movement', () => {
        world1.singletonEntity.components.get(Comms)!.admins =
            new Set(['world1 uuid']);
        world2.singletonEntity.components.get(Comms)!.admins =
            new Set(['world1 uuid']);

        const movement = (rotation: number): MovementState => ({
            position: new Position(0, 0),
            velocity: new Vector(0, 0),
            rotation: new Angle(rotation),
            turning: rotation,
            turnBack: false,
            accelerating: 0,
        });
        const uuid = 'full-state-client-owned ship';
        world2.entities.set(uuid, new Entity()
            .addComponent(MultiplayerData, { owner: 'world2 uuid' })
            .addComponent(MovementStateComponent, movement(1)));

        world2.step();
        world1.step();
        for (let i = 0; i < 4; i++) {
            world1.step();
            world2.step();
        }

        const serverEntity = world1.entities.get(uuid)!;
        serverEntity.components.set(MovementStateComponent, movement(2));
        serverEntity.components.set(ServerAuthComponent, {
            value: 'full-state server update',
        });
        const serializer = world1.resources.get(SerializerResource)!;
        const fullState = Message.encode({
            state: new Map([[uuid, serializer.encode(serverEntity)]]),
        }) as unknown as Message;
        world1Communicator.sendMessage(fullState, 'world2 uuid');
        world2.step();

        expect(world2.entities.get(uuid)!.components
            .get(MovementStateComponent)!.rotation.angle).toBeCloseTo(1);
        expect(world2.entities.get(uuid)!.components
            .get(ServerAuthComponent)!.value)
            .toBe('full-state server update');
    });

    it('preserves held weapon firing through a stale server full state', () => {
        world1.singletonEntity.components.get(Comms)!.admins =
            new Set(['world1 uuid']);
        world2.singletonEntity.components.get(Comms)!.admins =
            new Set(['world1 uuid']);
        addWeaponsReplication(world1);
        addWeaponsReplication(world2);

        const uuid = 'full-state-weapon-owner';
        world2.entities.set(uuid, weaponEntity('world2 uuid', true));
        world2.step();

        const serverState = weaponEntity('world2 uuid', false, 7);
        serverState.components.set(ServerAuthComponent, {
            value: 'server cooldown update',
        });
        const serializer = world1.resources.get(SerializerResource)!;
        world1Communicator.sendMessage(Message.encode({
            state: new Map([[uuid, serializer.encode(serverState)]]),
        }) as Message, 'world2 uuid');
        world2.step();

        const state = world2.entities.get(uuid)!.components
            .get(WeaponsStateComponent)!;
        expect(state.get('test-primary')!.firing).toBeTrue();
        expect(state.get('test-primary')!.count).toBe(7);
        expect(world2.entities.get(uuid)!.components
            .get(ServerAuthComponent)!.value)
            .toBe('server cooldown update');
    });

    it('preserves held weapon firing through a stale server delta', () => {
        world1.singletonEntity.components.get(Comms)!.admins =
            new Set(['world1 uuid']);
        world2.singletonEntity.components.get(Comms)!.admins =
            new Set(['world1 uuid']);
        addWeaponsReplication(world1);
        addWeaponsReplication(world2);

        const uuid = 'delta-weapon-owner';
        world2.entities.set(uuid, weaponEntity('world2 uuid', true));
        world2.step();

        world1Communicator.sendMessage(Message.encode({
            delta: new Map([[uuid, {
                componentDeltas: new Map([
                    [WeaponsStateComponent.name, [
                        {
                            op: 'replace',
                            path: ['test-primary', 'count'],
                            value: 6,
                        },
                        {
                            op: 'replace',
                            path: ['test-primary', 'firing'],
                            value: false,
                        },
                    ]],
                ]),
            }]]),
        }) as Message, 'world2 uuid');
        world2.step();

        const state = world2.entities.get(uuid)!.components
            .get(WeaponsStateComponent)!;
        expect(state.get('test-primary')!.firing).toBeTrue();
        expect(state.get('test-primary')!.count).toBe(6);
    });

    it('retains and sends a local weapon keyup intent', () => {
        world1.singletonEntity.components.get(Comms)!.admins =
            new Set(['world1 uuid']);
        world2.singletonEntity.components.get(Comms)!.admins =
            new Set(['world1 uuid']);
        addWeaponsReplication(world1);
        addWeaponsReplication(world2);

        const uuid = 'keyup-weapon-owner';
        world2.entities.set(uuid, weaponEntity('world2 uuid', true));
        world2.step();
        world1.step();
        // A real server derives this component from the authoritative outfit
        // provider after rejecting the client's initial result fields.
        world1.entities.get(uuid)!.components.set(
            WeaponsStateComponent,
            new Map([['test-primary', { count: 10, firing: false }]]),
        );
        world1.step();
        world2.step();

        world2.entities.get(uuid)!.components
            .get(WeaponsStateComponent)!.get('test-primary')!.firing = false;
        world2.step();
        world1.step();

        expect(world1.entities.get(uuid)!.components
            .get(WeaponsStateComponent)!.get('test-primary')!.firing)
            .toBeFalse();
        expect(JSON.stringify(world1Communicator.allMessages))
            .toContain('"firing":false');
    });

    it('accepts only owner firing and relays authoritative weapon state', () => {
        const observerCommunicator = new MockCommunicator('observer uuid');
        const peers = world1Communicator.mockPeers;
        peers.set('observer uuid', observerCommunicator);
        observerCommunicator.mockPeers = peers;
        const peerUuids = new Set(peers.keys());
        world1Communicator.peers.current.next(peerUuids);
        world2Communicator.peers.current.next(peerUuids);
        observerCommunicator.peers.current.next(peerUuids);

        const observer = new World('observer');
        observer.addPlugin(multiplayer(observerCommunicator));
        observer.singletonEntity.components.get(Comms)!.admins =
            new Set(['world1 uuid']);
        world1.singletonEntity.components.get(Comms)!.admins =
            new Set(['world1 uuid']);
        world2.singletonEntity.components.get(Comms)!.admins =
            new Set(['world1 uuid']);
        addWeaponsReplication(world1);
        addWeaponsReplication(world2);
        addWeaponsReplication(observer);

        const uuid = 'mixed-authority-weapon';
        world1.entities.set(
            uuid,
            weaponEntity('world2 uuid', false, 10),
        );
        world1.step();
        world2.step();
        observer.step();
        world1.step();
        world2.step();
        observer.step();

        const ownerState = world2.entities.get(uuid)!.components
            .get(WeaponsStateComponent)!;
        ownerState.get('test-primary')!.count = 999;
        ownerState.get('test-primary')!.target = 'client-forged-target';
        ownerState.get('test-primary')!.firing = true;
        world2.step();
        world1.step();
        observer.step();

        const serverState = world1.entities.get(uuid)!.components
            .get(WeaponsStateComponent)!.get('test-primary')!;
        const observerState = observer.entities.get(uuid)!.components
            .get(WeaponsStateComponent)!.get('test-primary')!;
        expect(serverState.firing).toBeTrue();
        expect(observerState.firing).toBeTrue();
        expect(serverState.count).toBe(10);
        expect(observerState.count).toBe(10);
        expect(serverState.target).toBeUndefined();
        expect(observerState.target).toBeUndefined();

        world2.entities.get(uuid)!.components
            .get(WeaponsStateComponent)!.get('test-primary')!.firing = false;
        world2.step();
        world1.step();
        observer.step();

        expect(world1.entities.get(uuid)!.components
            .get(WeaponsStateComponent)!.get('test-primary')!.firing)
            .toBeFalse();
        expect(observer.entities.get(uuid)!.components
            .get(WeaponsStateComponent)!.get('test-primary')!.firing)
            .toBeFalse();
    });

    it('relays weapon intent without retaining revoked Immer proxies', () => {
        const communicator = new DeferredSerializeCommunicator();
        const server = new World('deferred-serialization-server');
        server.addPlugin(multiplayer(communicator));
        server.singletonEntity.components.get(Comms)!.admins =
            new Set(['server']);
        addWeaponsReplication(server);

        const uuid = 'deferred-weapon-relay';
        server.entities.set(uuid, weaponEntity('owner', false, 10));
        server.step();
        communicator.sent.length = 0;

        communicator.messages.next({
            source: 'owner',
            message: Message.encode({
                delta: new Map([[uuid, {
                    componentDeltas: new Map([[
                        WeaponsStateComponent.name,
                        [{
                            op: 'replace',
                            path: ['test-primary', 'firing'],
                            value: true,
                        }],
                    ]]),
                }]]),
            }),
        });
        server.step();

        expect(() => JSON.stringify(communicator.sent)).not.toThrow();
        expect(server.entities.get(uuid)!.components
            .get(WeaponsStateComponent)!.get('test-primary')!.firing)
            .toBeTrue();
    });

    it('applies server weapon results to observers while relaying firing intent', () => {
        world1.singletonEntity.components.get(Comms)!.admins =
            new Set(['world1 uuid']);
        world2.singletonEntity.components.get(Comms)!.admins =
            new Set(['world1 uuid']);
        addWeaponsReplication(world1);
        addWeaponsReplication(world2);

        const uuid = 'observer-weapon-state';
        world2.entities.set(uuid, weaponEntity('other owner', false));
        world2.step();

        const serverState = weaponEntity('other owner', true, 4);
        const serializer = world1.resources.get(SerializerResource)!;
        world1Communicator.sendMessage(Message.encode({
            state: new Map([[uuid, serializer.encode(serverState)]]),
        }) as Message, 'world2 uuid');
        world2.step();

        const state = world2.entities.get(uuid)!.components
            .get(WeaponsStateComponent)!;
        expect(state.get('test-primary')!.firing).toBeTrue();
        expect(state.get('test-primary')!.count).toBe(4);
    });

    it('preserves the client/server gameplay authority contract over time', () => {
        world1.singletonEntity.components.get(Comms)!.admins =
            new Set(['world1 uuid']);
        world2.singletonEntity.components.get(Comms)!.admins =
            new Set(['world1 uuid']);

        world1.addPlugin(TimePlugin);
        world2.addPlugin(TimePlugin);
        world1.addPlugin(MovementPlugin);
        world2.addPlugin(MovementPlugin);
        world1.resources.get(TimeResource)!.fixedDelta_ms = 1000 / 60;
        world2.resources.get(TimeResource)!.fixedDelta_ms = 1000 / 60;

        const world1Delta = world1.resources.get(DeltaResource)!;
        const world2Delta = world2.resources.get(DeltaResource)!;
        world1.addComponent(WeaponsStateComponent);
        world2.addComponent(WeaponsStateComponent);
        world1Delta.addComponent(WeaponsStateComponent, {
            componentType: WeaponsState,
        });
        world2Delta.addComponent(WeaponsStateComponent, {
            componentType: WeaponsState,
        });

        const physics = {
            maxVelocity: 100,
            turnRate: 0.25,
            acceleration: 10,
            movementType: MovementType.INERTIAL,
        };
        const movement = (x = 0): MovementState => ({
            position: new Position(x, 0),
            velocity: new Vector(10, 0),
            rotation: new Angle(0),
            turning: 0,
            turnBack: false,
            accelerating: 0,
        });
        const playerUuid = 'authority-player';
        world2.entities.set(playerUuid, new Entity()
            .addComponent(MultiplayerData, { owner: 'world2 uuid' })
            .addComponent(MovementStateComponent, movement())
            .addComponent(MovementPhysicsComponent, physics)
            .addComponent(WeaponsStateComponent, new Map([
                ['test-primary', { count: 10, firing: false }],
            ])));

        // Establish the client-owned ship on the authoritative server.
        world2.step();
        world1.step();
        world1.entities.get(playerUuid)!.components.set(
            WeaponsStateComponent,
            new Map([['test-primary', { count: 10, firing: false }]]),
        );
        world1.step();
        world2.step();
        expect(world1.entities.has(playerUuid)).toBeTrue();
        const messagesBeforeInput = world1Communicator.allMessages.length;
        const serverMessagesBeforeInput =
            world2Communicator.allMessages.length;

        const clientRotations: number[] = [];
        const clientMovement = world2.entities.get(playerUuid)!.components
            .get(MovementStateComponent)!;
        clientMovement.turning = 1;
        for (let step = 0; step < 120; step++) {
            world2.step();
            clientRotations.push(world2.entities.get(playerUuid)!.components
                .get(MovementStateComponent)!.rotation.angle);
            world1.step();
        }

        for (let i = 1; i < clientRotations.length; i++) {
            expect(clientRotations[i]).toBeGreaterThan(clientRotations[i - 1]);
        }
        const serverRotation = world1.entities.get(playerUuid)!.components
            .get(MovementStateComponent)!.rotation.angle;
        expect(serverRotation).toBeCloseTo(clientRotations.at(-1)!, 2);
        // Two seconds at 60 Hz plus bounded clock probes.
        expect(world1Communicator.allMessages.length - messagesBeforeInput)
            .toBeLessThanOrEqual(135);
        expect(JSON.stringify(world2Communicator.allMessages
            .slice(serverMessagesBeforeInput))).toContain('MovementState');

        const clientWeapons = world2.entities.get(playerUuid)!.components
            .get(WeaponsStateComponent)!;
        clientWeapons.get('test-primary')!.firing = true;
        world2.step();
        world1.step();
        expect(world1.entities.get(playerUuid)!.components
            .get(WeaponsStateComponent)!.get('test-primary')!.firing).toBeTrue();

        const npcUuid = 'authority-npc';
        world1.entities.set(npcUuid, new Entity()
            .addComponent(MultiplayerData, { owner: 'world1 uuid' })
            .addComponent(MovementStateComponent, movement(20))
            .addComponent(MovementPhysicsComponent, physics));
        world1.step();
        world2.step();
        expect(world2.entities.has(npcUuid)).toBeTrue();

        const clientNpcPositions: number[] = [];
        for (let step = 0; step < 120; step++) {
            world1.step();
            world2.step();
            clientNpcPositions.push(world2.entities.get(npcUuid)!.components
                .get(MovementStateComponent)!.position.x);
        }
        for (let i = 1; i < clientNpcPositions.length; i++) {
            expect(clientNpcPositions[i])
                .toBeGreaterThanOrEqual(clientNpcPositions[i - 1]);
        }
        expect(clientNpcPositions.at(-1)!)
            .toBeGreaterThan(clientNpcPositions[0]);
    });

    for (const profile of [
        { name: 'stable 25ms per hop', delays: [25] },
        { name: '35-65ms jitter per hop', delays: [40, 50, 65, 35, 50] },
    ]) {
        it(`measures low-latency owner/server/observer movement on ${profile.name}`, () => {
            const network = new DeterministicDelayedNetwork({ delays: profile.delays });
            const peers = [network.connect('server'), network.connect('owner'), network.connect('observer')];
            const worlds = peers.map((peer, index) => {
                const world = new World(peer.uuid);
                world.addPlugin(multiplayer(peer));
                world.addPlugin(TimePlugin);
                world.addPlugin(MovementPlugin);
                const time = world.resources.get(TimeResource)!;
                time.time = index * 10000;
                time.fixedDelta_ms = 1000 / 60;
                return world;
            });
            const [server, owner, observer] = worlds;
            const movement = (): MovementState => ({
                position: new Position(0, 0), velocity: new Vector(100, 0),
                rotation: new Angle(0), accelerating: 0, turning: 0, turnBack: false,
            });
            const physics = { maxVelocity: 100, turnRate: 1, acceleration: 0, movementType: MovementType.INERTIAL };
            owner.entities.set('pilot', new Entity()
                .addComponent(MultiplayerData, { owner: 'owner' })
                .addComponent(MovementStateComponent, movement())
                .addComponent(MovementPhysicsComponent, physics));
            server.entities.set('npc', new Entity()
                .addComponent(MultiplayerData, { owner: 'server' })
                .addComponent(MovementStateComponent, movement())
                .addComponent(MovementPhysicsComponent, physics));
            const lags: number[] = [];
            let previousX = -Infinity;
            let maxBackward = 0;
            let turnSeenAt: number | undefined;
            let bytesAtWarmup = 0;
            for (let frame = 0; frame < 600; frame++) {
                const local = owner.entities.get('pilot')!.components.get(MovementStateComponent)!;
                if (frame === 180) local.turning = 1;
                if (frame === 200) local.turning = 0;
                if (frame === 480) local.velocity = new Vector(0, 0);
                owner.step();
                if (frame === 180) expect(owner.entities.get('pilot')!.components.get(MovementStateComponent)!.rotation.angle).toBeGreaterThan(0);
                server.step();
                network.advance();
                observer.step();
                if (frame === 120) bytesAtWarmup = network.sentBytes.get('server->observer') ?? 0;
                const remote = observer.entities.get('pilot')?.components.get(MovementStateComponent);
                if (!remote) continue;
                if (frame > 120 && frame < 480) {
                    const actual = owner.entities.get('pilot')!.components.get(MovementStateComponent)!;
                    lags.push((actual.position.x - remote.position.x) / 100 * 1000);
                    maxBackward = Math.max(maxBackward, previousX - remote.position.x);
                    previousX = remote.position.x;
                }
                if (frame >= 180 && turnSeenAt === undefined && remote.rotation.angle > 0.001) turnSeenAt = frame;
            }
            lags.sort((a, b) => a - b);
            const p95 = lags[Math.floor(lags.length * 0.95)];
            const timing = observer.resources.get(NetworkTimingResource)!;
            const bytesPerSecond = ((network.sentBytes.get('server->observer') ?? 0) - bytesAtWarmup) / 8;
            console.info(`[low-latency] ${profile.name}: buffer=${timing.delayMs.toFixed(1)}ms p95-pose-age=${p95.toFixed(1)}ms turn-observed=${((turnSeenAt! - 180) * 1000 / 60).toFixed(1)}ms egress=${bytesPerSecond.toFixed(0)}B/s`);
            expect(timing.stats.synchronized).toBeTrue();
            expect(lags.length).toBeGreaterThan(300);
            expect(maxBackward).toBeLessThan(0.1);
            expect(p95).toBeLessThan(profile.delays.length === 1 ? 70 : 160);
            expect(turnSeenAt).toBeDefined();
            expect((turnSeenAt! - 180) * 1000 / 60).toBeLessThan(profile.delays.length === 1 ? 120 : 220);
            if (profile.delays.length === 1) expect(timing.delayMs).toBeLessThanOrEqual(50);
            expect(bytesPerSecond).toBeLessThan(50000);
            // The last zero-velocity snapshot must arrive, even though there is
            // no longer an active movement control to trigger a delta.
            expect(observer.entities.get('pilot')!.components.get(MovementStateComponent)!.position.x)
                .toBeCloseTo(owner.entities.get('pilot')!.components.get(MovementStateComponent)!.position.x, 1);
        });
    }

    it('relays owner-authored component changes to observers through the server', () => {
        const network = new DeterministicDelayedNetwork({ delays: [20] });
        const worlds = ['server', 'owner', 'observer'].map(uuid => {
            const world = new World(`relay ${uuid}`);
            world.addPlugin(multiplayer(network.connect(uuid)));
            world.addPlugin(TimePlugin);
            world.resources.get(TimeResource)!.fixedDelta_ms = 1000 / 60;
            world.singletonEntity.components.get(Comms)!.admins = new Set(['server']);
            world.addComponent(BarComponent);
            world.resources.get(DeltaResource)!.addComponent(BarComponent, {
                componentType: t.type({ y: t.string }),
            });
            return world;
        });
        const [server, owner, observer] = worlds;
        owner.entities.set('ship', new Entity()
            .addComponent(MultiplayerData, { owner: 'owner' })
            .addComponent(BarComponent, { y: 'initial' }));
        const step = () => { for (const w of worlds) w.step(); network.advance(); };
        for (let i = 0; i < 30; i++) step();
        expect(observer.entities.get('ship')?.components.get(BarComponent)?.y).toBe('initial');
        owner.entities.get('ship')!.components.get(BarComponent)!.y = 'changed by owner';
        for (let i = 0; i < 30; i++) step();
        expect(server.entities.get('ship')?.components.get(BarComponent)?.y).toBe('changed by owner');
        expect(observer.entities.get('ship')?.components.get(BarComponent)?.y).toBe('changed by owner');
    });

    it('heals component state lost to dropped packets', () => {
        // Every third message is lost in both directions for the first two
        // seconds, including the one carrying a server-authored change.
        let dropping = true;
        const network = new DeterministicDelayedNetwork({
            delays: [40],
            drop: (_source, _message, index) => dropping && index % 3 === 1,
        });
        const serverCommunicator = network.connect('server');
        const clientCommunicator = network.connect('client');
        const server = new World('loss server');
        const client = new World('loss client');
        for (const [world, communicator] of [
            [server, serverCommunicator], [client, clientCommunicator],
        ] as const) {
            world.addPlugin(multiplayer(communicator));
            world.addPlugin(TimePlugin);
            world.resources.get(TimeResource)!.fixedDelta_ms = 1000 / 60;
            world.singletonEntity.components.get(Comms)!.admins = new Set(['server']);
            world.addComponent(BarComponent);
            world.resources.get(DeltaResource)!.addComponent(BarComponent, {
                componentType: t.type({ y: t.string }),
            });
        }
        const Cargo = new Component<{ items: string[], credits: number }>('LossCargo');
        for (const world of [server, client]) {
            world.addComponent(Cargo);
            // Default Immer patch deltas: incremental, base-dependent.
            world.resources.get(DeltaResource)!.addComponent(Cargo, {
                componentType: t.type({ items: t.array(t.string), credits: t.number }),
            });
        }
        server.entities.set('npc', new Entity()
            .addComponent(MultiplayerData, { owner: 'server' })
            .addComponent(BarComponent, { y: 'v0' })
            .addComponent(Cargo, { items: [], credits: 0 }));
        const step = () => { server.step(); network.advance(); client.step(); };
        for (let i = 0; i < 30; i++) step();
        for (let version = 1; version <= 20; version++) {
            const npc = server.entities.get('npc')!;
            npc.components.get(BarComponent)!.y = `v${version}`;
            const cargo = npc.components.get(Cargo)!;
            cargo.items.push(`item${version}`);
            cargo.credits += 10;
            for (let i = 0; i < 6; i++) step();
        }
        dropping = false;
        for (let i = 0; i < 180; i++) step();
        const npc = client.entities.get('npc');
        expect(npc?.components.get(BarComponent)?.y).toBe('v20');
        expect(npc?.components.get(Cargo)?.credits).toBe(200);
        expect(npc?.components.get(Cargo)?.items.length).toBe(20);
    });

    it('restamps client movement in the server clock domain before relaying', () => {
        const network = new DeterministicDelayedNetwork();
        const serverCommunicator = network.connect('server');
        const ownerCommunicator = network.connect('owner');
        const observerCommunicator = network.connect('observer');
        const server = new World('restamp server');
        const owner = new World('restamp owner');
        const observer = new World('restamp observer');
        for (const [world, communicator, timeValue] of [
            [server, serverCommunicator, 0],
            [owner, ownerCommunicator, 10_000],
            [observer, observerCommunicator, 20_000],
        ] as const) {
            world.addPlugin(multiplayer(communicator));
            world.addPlugin(TimePlugin);
            world.addPlugin(MovementPlugin);
            const time = world.resources.get(TimeResource)!;
            time.time = timeValue;
            time.fixedDelta_ms = 1000 / 60;
        }

        const uuid = 'restamped-player';
        owner.entities.set(uuid, new Entity()
            .addComponent(MultiplayerData, { owner: 'owner' })
            .addComponent(MovementStateComponent, {
                position: new Position(0, 0),
                velocity: new Vector(30, 0),
                rotation: new Angle(0),
                turning: 0,
                turnBack: false,
                accelerating: 0,
            })
            .addComponent(MovementPhysicsComponent, {
                maxVelocity: 100,
                turnRate: 0.5,
                acceleration: 10,
                movementType: MovementType.INERTIAL,
            }));

        let relayedSentAt: number | undefined;
        let relayedMovementTime: number | undefined;
        network.onDeliver = (destination, rawMessage) => {
            if (destination !== 'observer') {
                return;
            }
            const decoded = Message.decode(rawMessage);
            if (!isRight(decoded)
                || decoded.right.sentAt === undefined
                || decoded.right.sentAt >= 5_000
                || !decoded.right.movementTimestamps?.has(uuid)) {
                return;
            }
            const movement = decoded.right.delta?.get(uuid)
                ?.componentDeltas?.has(MovementStateComponent.name)
                || decoded.right.delta?.get(uuid)
                    ?.componentStates?.has(MovementStateComponent.name);
            if (movement) {
                relayedSentAt = decoded.right.sentAt;
                relayedMovementTime = decoded.right.movementTimestamps!.get(uuid);
            }
        };

        // Deliver the initial owner state and establish the server entity.
        for (let frame = 0; frame < 60; frame++) {
            owner.step();
            server.step();
            observer.step();
            network.advance();
        }
        owner.entities.get(uuid)!.components
            .get(MovementStateComponent)!.turning = 1;

        for (let frame = 0; frame < 90; frame++) {
            owner.step();
            server.step();
            observer.step();
            network.advance();
        }

        expect(server.entities.has(uuid)).toBeTrue();
        expect(relayedSentAt).toBeDefined();
        expect(relayedMovementTime).toBeDefined();
        expect(relayedSentAt!).toBeLessThan(5_000);
        expect(relayedMovementTime!).toBeLessThan(5_000);
        expect(relayedMovementTime!).not.toBe(10_000);
    });

    it('interpolates every remote frame across delayed jittered snapshots', () => {
        const network = new DeterministicDelayedNetwork();
        const serverCommunicator = network.connect('server');
        const clientCommunicator = network.connect('client');
        const server = new World('delayed server');
        const client = new World('delayed client');
        server.addPlugin(multiplayer(serverCommunicator));
        client.addPlugin(multiplayer(clientCommunicator));
        server.addPlugin(TimePlugin);
        client.addPlugin(TimePlugin);
        server.addPlugin(MovementPlugin);
        client.addPlugin(MovementPlugin);
        for (const world of [server, client]) {
            const time = world.resources.get(TimeResource)!;
            time.time = 0;
            time.fixedDelta_ms = 1000 / 60;
        }

        const physics = {
            maxVelocity: 120,
            turnRate: 0.35,
            acceleration: 18,
            movementType: MovementType.INERTIAL,
        };
        const npcUuid = 'delayed-authoritative-npc';
        server.entities.set(npcUuid, new Entity()
            .addComponent(MultiplayerData, { owner: 'server' })
            .addComponent(MovementStateComponent, {
                position: new Position(0, 0),
                velocity: new Vector(60, 0),
                rotation: new Angle(Math.PI / 2),
                turning: 0,
                turnBack: false,
                accelerating: 0,
            })
            .addComponent(MovementPhysicsComponent, physics));

        let directApplicationBackwardEstimate = 0;
        let deliveredMovement: MovementState | undefined;
        network.onDeliver = (destination, rawMessage) => {
            if (destination !== 'client') {
                return;
            }
            const decodedMessage = Message.decode(rawMessage);
            if (!isRight(decodedMessage)) {
                return;
            }
            const encodedState = decodedMessage.right.state?.get(npcUuid)
                ?.components.find(
                    ([name]) => name === MovementStateComponent.name)?.[1];
            const decodedState = MovementState.decode(encodedState);
            if (isRight(decodedState)) {
                deliveredMovement = decodedState.right;
            }
            const delta = decodedMessage.right.delta?.get(npcUuid);
            const encodedMovement = delta?.componentDeltas
                ?.get(MovementStateComponent.name);
            const decodedMovement = MovementStateDelta.decode(encodedMovement);
            const timestamp = decodedMessage.right.movementTimestamps
                ?.get(npcUuid);
            if (isRight(decodedMovement) && deliveredMovement
                && timestamp !== undefined) {
                deliveredMovement = copyMovementState(deliveredMovement);
                applyMovementStateDelta(
                    deliveredMovement, decodedMovement.right);
                const age = client.resources.get(TimeResource)!.time - timestamp;
                directApplicationBackwardEstimate = Math.max(
                    directApplicationBackwardEstimate,
                    Math.max(0, deliveredMovement.velocity.x * age / 1000),
                );
            }
        };

        const samples: number[] = [];
        for (let frame = 0; frame < 360; frame++) {
            const serverMovement = server.entities.get(npcUuid)!.components
                .get(MovementStateComponent)!;
            if (frame === 90) {
                serverMovement.turning = 0.5;
                serverMovement.accelerating = 0.5;
            } else if (frame === 210) {
                serverMovement.turning = 0;
                serverMovement.accelerating = 0;
            }
            server.step();
            network.advance();
            client.step();
            const clientMovement = client.entities.get(npcUuid)?.components
                .get(MovementStateComponent);
            if (clientMovement) {
                samples.push(clientMovement.position.x);
            }
        }

        let maxBackwardFrame = 0;
        let directionChanges = 0;
        let previousDirection = 0;
        for (let i = 1; i < samples.length; i++) {
            const displacement = samples[i] - samples[i - 1];
            maxBackwardFrame = Math.max(maxBackwardFrame, -displacement);
            const direction = Math.abs(displacement) < 1e-9
                ? 0 : Math.sign(displacement);
            if (direction !== 0 && previousDirection !== 0
                && direction !== previousDirection) {
                directionChanges++;
            }
            if (direction !== 0) {
                previousDirection = direction;
            }
        }
        console.info(
            `[remote-motion-profile] direct-snap-estimate=${
                directApplicationBackwardEstimate.toFixed(3)}px `
            + `buffered-max-backward=${maxBackwardFrame.toFixed(6)}px `
            + `frames=${samples.length}`,
        );

        expect(samples.length).toBeGreaterThan(300);
        expect(directApplicationBackwardEstimate).toBeGreaterThan(3);
        expect(maxBackwardFrame).toBeLessThan(0.01);
        expect(directionChanges).toBe(0);
        expect(client.entities.get(npcUuid)!.components
            .has(RemoteMovementPresentationComponent)).toBeTrue();
    });

    it('stops interpolating an entity once the client owns it', () => {
        const network = new DeterministicDelayedNetwork();
        const serverCommunicator = network.connect('server');
        const clientCommunicator = network.connect('client');
        const server = new World('handoff server');
        const client = new World('handoff client');
        server.addPlugin(multiplayer(serverCommunicator));
        client.addPlugin(multiplayer(clientCommunicator));
        server.addPlugin(TimePlugin);
        client.addPlugin(TimePlugin);
        server.addPlugin(MovementPlugin);
        client.addPlugin(MovementPlugin);
        for (const world of [server, client]) {
            const time = world.resources.get(TimeResource)!;
            time.time = 0;
            time.fixedDelta_ms = 1000 / 60;
        }

        const uuid = 'handoff-ship';
        server.entities.set(uuid, new Entity()
            .addComponent(MultiplayerData, { owner: 'server' })
            .addComponent(MovementStateComponent, {
                position: new Position(0, 0),
                velocity: new Vector(60, 0),
                rotation: new Angle(0),
                turning: 0,
                turnBack: false,
                accelerating: 0,
            })
            .addComponent(MovementPhysicsComponent, {
                maxVelocity: 120,
                turnRate: 0.35,
                acceleration: 18,
                movementType: MovementType.INERTIAL,
            }));

        for (let frame = 0; frame < 60; frame++) {
            server.step();
            client.step();
            network.advance();
        }
        expect(client.entities.get(uuid)!.components
            .has(RemoteMovementPresentationComponent)).toBeTrue();

        server.entities.get(uuid)!.components
            .set(MultiplayerData, { owner: 'client' });
        for (let frame = 0; frame < 60; frame++) {
            server.step();
            client.step();
            network.advance();
        }

        // A stale snapshot buffer would keep MovementSystem from integrating
        // this entity, leaving the newly owned ship stepping between old
        // server samples instead of responding to local input.
        expect(client.entities.get(uuid)!.components
            .has(RemoteMovementPresentationComponent)).toBeFalse();
    });

    it('keeps remote movement ordered across skew, jitter, duplication, and loss', () => {
        for (const clockSkew of [-500, 500]) {
            let movementPacket = 0;
            let droppedMovementPackets = 0;
            const network = new DeterministicDelayedNetwork({
                reorder: true,
                duplicate: (source, rawMessage) => {
                    if (source !== 'server') {
                        return false;
                    }
                    const decoded = Message.decode(rawMessage);
                    return isRight(decoded)
                        && (decoded.right.movementSequences?.size ?? 0) > 0;
                },
                drop: (source, rawMessage) => {
                    if (source !== 'server') {
                        return false;
                    }
                    const decoded = Message.decode(rawMessage);
                    if (!isRight(decoded)
                        || (decoded.right.movementSequences?.size ?? 0) === 0) {
                        return false;
                    }
                    const packet = movementPacket++;
                    // Lose a bounded three-packet burst after the initial
                    // state, while retaining later recovery snapshots.
                    const dropped = packet >= 6 && packet < 9;
                    if (dropped) {
                        droppedMovementPackets++;
                    }
                    return dropped;
                },
            });
            const serverCommunicator = network.connect('server');
            const clientCommunicator = network.connect('client');
            const server = new World(`skewed server ${clockSkew}`);
            const client = new World(`skewed client ${clockSkew}`);
            for (const world of [server, client]) {
                world.addPlugin(multiplayer(
                    world === server ? serverCommunicator : clientCommunicator));
                world.addPlugin(TimePlugin);
                world.addPlugin(MovementPlugin);
                const time = world.resources.get(TimeResource)!;
                time.time = world === server ? 0 : clockSkew;
                time.fixedDelta_ms = 1000 / 60;
            }

            const physics = {
                maxVelocity: 120,
                turnRate: 0.35,
                acceleration: 18,
                movementType: MovementType.INERTIAL,
            };
            const npcUuid = `ordered-remote-${clockSkew}`;
            server.entities.set(npcUuid, new Entity()
                .addComponent(MultiplayerData, { owner: 'server' })
                .addComponent(MovementStateComponent, {
                    position: new Position(0, 0),
                    velocity: new Vector(60, 0),
                    rotation: new Angle(Math.PI / 2),
                    turning: 0,
                    turnBack: false,
                    accelerating: 0,
                })
                .addComponent(MovementPhysicsComponent, physics));

            const samples: number[] = [];
            for (let frame = 0; frame < 720; frame++) {
                server.step();
                network.advance();
                client.step();
                const movement = client.entities.get(npcUuid)?.components
                    .get(MovementStateComponent);
                if (movement) {
                    samples.push(movement.position.x);
                }
            }

            let maxBackward = 0;
            let maxForward = 0;
            for (let index = 1; index < samples.length; index++) {
                const displacement = samples[index] - samples[index - 1];
                maxBackward = Math.max(maxBackward, -displacement);
                maxForward = Math.max(maxForward, displacement);
            }
            expect(samples.length).toBeGreaterThan(600);
            expect(droppedMovementPackets).toBe(3);
            expect(maxBackward).toBeLessThan(0.01);
            // A lost burst may temporarily hold the last extrapolated sample,
            // but must not create an unbounded catch-up jump.
            expect(maxForward).toBeLessThan(20);
            expect(samples.at(-1)!).toBeGreaterThan(samples[0]);
        }
    });

    it('removes entities that have been removed', () => {
        let remove = false;
        const removeBarSystem = new System({
            name: 'RemoveBarSystem',
            args: [Entities, UUID, BarComponent] as const,
            step: (entities, uuid) => {
                if (remove) {
                    entities.delete(uuid);
                }
            },
            before: [MultiplayerPhase],
        });

        world1.addSystem(removeBarSystem);
        const testUuid = 'test entity uuid';
        world1.entities.set(testUuid, new Entity()
            .addComponent(MultiplayerData, {
                owner: 'world1 uuid',
            })
            .addComponent(BarComponent, {
                y: 'a test component',
            }));

        world1.step();
        world2.step();

        world1.step();
        world2.step();

        expect(world2.entities.get(testUuid)!.components.get(BarComponent))
            .toEqual(world1.entities.get(testUuid)!.components.get(BarComponent))

        remove = true;
        world1.step();
        world2.step();

        expect(world2.entities.get(testUuid)).toBeUndefined();
    });

    it('resets per-entity movement sequencing after removal and re-add', () => {
        const uuid = 'reused-movement-entity';
        const movement = (): MovementState => ({
            position: new Position(0, 0),
            velocity: new Vector(1, 0),
            rotation: new Angle(0),
            turning: 0,
            turnBack: false,
            accelerating: 0,
        });
        const readSequence = () => [...world2Communicator.allMessages]
            .reverse()
            .map(raw => Message.decode(
                (raw as { message: unknown }).message))
            .filter(isRight)
            .map(decoded => decoded.right.movementSequences?.get(uuid))
            .find(sequence => sequence !== undefined);

        world1.entities.set(uuid, new Entity()
            .addComponent(MultiplayerData, { owner: 'world1 uuid' })
            .addComponent(MovementStateComponent, movement()));
        world1.step();
        expect(readSequence()).toBe(1);

        world1.entities.delete(uuid);
        world1.step();

        world1.entities.set(uuid, new Entity()
            .addComponent(MultiplayerData, { owner: 'world1 uuid' })
            .addComponent(MovementStateComponent, movement()));
        world1.step();

        expect(readSequence()).toBe(1);
    });


    it('tracks deltas on components of entities it owns without proxies', () => {
        const testUuid = 'test entity uuid';
        const entity = new Entity()
            .addComponent(MultiplayerData, {
                owner: 'world1 uuid',
            }).addComponent(BarComponent, {
                y: 'a test component',
            });
        world1.entities.set(testUuid, entity);

        world1.step();

        const bar = world1.entities.get(testUuid)?.components.get(BarComponent);
        expect(bar).toEqual({ y: 'a test component' });
        const deltaMaker = world1.resources.get(DeltaResource)!;
        expect(deltaMaker.isComponentDirty(entity, BarComponent)).toBeFalse();
        bar!.y = 'mutated';
        expect(deltaMaker.isComponentDirty(entity, BarComponent)).toBeTrue();
    });

    it('does not track outbound deltas for entities it does not own', () => {
        const testUuid = 'test entity uuid';
        const entity = new Entity()
            .addComponent(MultiplayerData, {
                owner: 'not me',
            }).addComponent(BarComponent, {
                y: 'a test component',
            });
        world1.entities.set(testUuid, entity);

        world1.step();

        const bar = world1.entities.get(testUuid)?.components.get(BarComponent);
        expect(bar).toEqual({ y: 'a test component' });
    });

    it('does not track non-multiplayer components', () => {
        const testUuid = 'test entity uuid';
        const entity = new Entity()
            .addComponent(MultiplayerData, {
                owner: 'world1 uuid',
            }).addComponent(BarComponent, {
                y: 'a test component',
            }).addComponent(NonMultiplayer, {
                z: 'not multiplayer'
            });
        world1.entities.set(testUuid, entity);

        world1.step();

        const deltaMaker = world1.resources.get(DeltaResource)!;
        expect(deltaMaker.isComponentDirty(entity, NonMultiplayer)).toBeFalse();
        entity.components.get(NonMultiplayer)!.z = 'changed locally';
        expect(deltaMaker.isComponentDirty(entity, NonMultiplayer)).toBeFalse();
    });

    it('sends full state on interest entry and removes state on exit', () => {
        world1.singletonEntity.components.get(Comms)!.admins =
            new Set(['world1 uuid']);
        world2.singletonEntity.components.get(Comms)!.admins =
            new Set(['world1 uuid']);
        const movementAt = (x: number): MovementState => ({
            position: new Position(x, 0),
            velocity: new Vector(0, 0),
            rotation: new Angle(0),
            turning: 0,
            turnBack: false,
            accelerating: 0,
        });
        world1.entities.set('client-centre', new Entity()
            .addComponent(MultiplayerData, { owner: 'world2 uuid' })
            .addComponent(MovementStateComponent, movementAt(0)));
        world1.entities.set('inside', new Entity()
            .addComponent(MultiplayerData, { owner: 'world1 uuid' })
            .addComponent(MovementStateComponent, movementAt(5_900))
            .addComponent(BarComponent, { y: 'complete inside state' }));
        world1.entities.set('outside', new Entity()
            .addComponent(MultiplayerData, { owner: 'world1 uuid' })
            .addComponent(MovementStateComponent, movementAt(6_100))
            .addComponent(BarComponent, { y: 'complete entering state' }));

        world1.step();
        world2.step();

        expect(world2.entities.has('inside')).toBeTrue();
        expect(world2.entities.has('outside')).toBeFalse();

        world1.entities.get('outside')!.components
            .get(MovementStateComponent)!.position = new Position(5_999, 0);
        world1.step();
        world2.step();

        expect(world2.entities.get('outside')?.components.get(BarComponent))
            .toEqual({ y: 'complete entering state' });

        // Hysteresis: crossing back over the entry radius keeps it.
        world1.entities.get('outside')!.components
            .get(MovementStateComponent)!.position = new Position(6_100, 0);
        world1.step();
        world2.step();

        expect(world2.entities.has('outside')).toBeTrue();

        world1.entities.get('outside')!.components
            .get(MovementStateComponent)!.position = new Position(7_100, 0);
        world1.step();
        world2.step();

        expect(world2.entities.has('outside')).toBeFalse();
    });

    it('keeps navigation landmarks outside interest in updates and requested snapshots', () => {
        world1.singletonEntity.components.get(Comms)!.admins = new Set(['world1 uuid']);
        world2.singletonEntity.components.get(Comms)!.admins = new Set(['world1 uuid']);
        const movement = (x: number): MovementState => ({
            position: new Position(x, 0), velocity: new Vector(0, 0),
            rotation: new Angle(0), accelerating: 0, turning: 0, turnBack: false,
        });
        world1.entities.set('player', new Entity()
            .addComponent(MultiplayerData, { owner: 'world2 uuid' })
            .addComponent(MovementStateComponent, movement(0)));
        world1.entities.set('landmark', new Entity()
            .addComponent(MultiplayerData, { owner: 'world1 uuid' })
            .addComponent(MovementStateComponent, movement(9000))
            .addComponent(AlwaysRelevantComponent, undefined)
            .addComponent(BarComponent, { y: 'planet' }));
        expect(world2.singletonEntity.components.get(Comms)!.initialStateReceived).toBeFalsy();
        world1.step();
        world2.step();
        expect(world2.entities.has('landmark')).toBeTrue();
        expect(world2.singletonEntity.components.get(Comms)!.initialStateReceived).toBeTrue();
        world2.entities.delete('landmark');
        world1Communicator.messages.next({ source: 'world2 uuid', message: Message.encode({
            requestState: { uuids: new Set(['landmark']), invert: false },
        }) });
        world1.step();
        world2.step();
        expect(world2.entities.get('landmark')?.components.get(BarComponent)).toEqual({ y: 'planet' });
    });

    it('never filters an entity owned by the receiving peer', () => {
        world1.singletonEntity.components.get(Comms)!.admins =
            new Set(['world1 uuid']);
        world2.singletonEntity.components.get(Comms)!.admins =
            new Set(['world1 uuid']);
        const movementAt = (x: number): MovementState => ({
            position: new Position(x, 0),
            velocity: new Vector(0, 0),
            rotation: new Angle(0),
            turning: 0,
            turnBack: false,
            accelerating: 0,
        });
        world1.entities.set('client-centre', new Entity()
            .addComponent(MultiplayerData, { owner: 'world2 uuid' })
            .addComponent(MovementStateComponent, movementAt(0)));
        world1.entities.set('far-owned', new Entity()
            .addComponent(MultiplayerData, { owner: 'world2 uuid' })
            .addComponent(MovementStateComponent, movementAt(9_000))
            .addComponent(BarComponent, { y: 'owned at any distance' }));

        world1.step();
        world2.step();

        expect(world2.entities.get('far-owned')?.components.get(BarComponent))
            .toEqual({ y: 'owned at any distance' });
    });

    it('removes entities owned by a leaving peer and accepts re-introduced state', () => {
        world1.singletonEntity.components.get(Comms)!.admins =
            new Set(['world1 uuid']);
        world2.singletonEntity.components.get(Comms)!.admins =
            new Set(['world1 uuid']);

        world2.entities.set('player2', new Entity()
            .addComponent(MultiplayerData, { owner: 'world2 uuid' })
            .addComponent(BarComponent, { y: 'player two' }));

        world2.step();
        world1.step();

        expect(world1.entities.has('player2')).toBeTrue();

        // Simulate world2 leaving the room
        world2.entities.delete('player2');
        world1Communicator.peers.leave.next('world2 uuid');
        expect(world1.entities.has('player2')).toBeFalse();

        // Re-introduce player2 from a fresh world session
        world1.step();
        world1Communicator.peers.join.next('world2 uuid');
        const world2Fresh = new World('world2Fresh');
        world2Fresh.addPlugin(multiplayer(world2Communicator, err => { throw new Error(err); }));
        world2Fresh.addComponent(BarComponent);
        const world2FreshDelta = world2Fresh.resources.get(DeltaResource)!;
        world2FreshDelta.addComponent(BarComponent, { componentType: t.type({ y: t.string }) });
        world2Fresh.singletonEntity.components.get(Comms)!.admins =
            new Set(['world1 uuid']);

        world2Fresh.entities.set('player2', new Entity()
            .addComponent(MultiplayerData, { owner: 'world2 uuid' })
            .addComponent(BarComponent, { y: 'player two returned' }));
        world2Fresh.step();
        world1.step();

        expect(world1.entities.has('player2')).toBeTrue();
        expect(world1.entities.get('player2')?.components.get(BarComponent))
            .toEqual({ y: 'player two returned' });
    });

    it('queues outbound chat without throwing and delivers it to the peer', () => {
        const received: string[] = [];
        world1.addSystem(new System({
            name: 'ChatReport',
            events: [ChatMessageEvent],
            args: [ChatMessageEvent] as const,
            step(entry) {
                received.push(entry.text);
            },
        }));

        expect(() => broadcastChat(world2, {
            to: 'world1 uuid',
            fromName: 'Anton',
            text: 'hello there',
        })).not.toThrow();

        const queued = world2.singletonEntity.components.get(Comms)!.outboundChat;
        expect(queued?.map(entry => entry.text)).toEqual(['hello there']);
        expect(queued?.[0].id).toBeTruthy();

        world2.step();
        world1.step();

        expect(received).toEqual(['hello there']);
        expect(world2.singletonEntity.components.get(Comms)!.outboundChat)
            .toEqual([]);
    });

    it('drains failing inbound messages without wedging subsequent requestState snapshots', () => {
        const warnings: string[] = [];
        const serverWorld = new World('serverWorld');
        serverWorld.addPlugin(multiplayer(world1Communicator, msg => warnings.push(msg)));
        serverWorld.addComponent(BarComponent);
        serverWorld.resources.get(DeltaResource)!.addComponent(
            BarComponent, { componentType: t.type({ y: t.string }) });
        serverWorld.singletonEntity.components.get(Comms)!.admins =
            new Set(['world1 uuid']);
        serverWorld.entities.set('planet-1', new Entity()
            .addComponent(MultiplayerData, { owner: 'world1 uuid' })
            .addComponent(BarComponent, { y: 'Terra' }));

        // Inject a malformed message object whose getter throws during processing,
        // followed by a valid requestState from world2.
        const serverComms = serverWorld.singletonEntity.components.get(Comms)!;
        const poison = {} as any;
        Object.defineProperty(poison, 'state', {
            get() {
                throw new Error('simulated corrupt inbound payload');
            },
        });
        serverComms.messages.push({ source: 'world2 uuid', message: poison });
        serverComms.messages.push({
            source: 'world2 uuid',
            message: { requestState: { uuids: new Set(), invert: true } },
        });

        world2.singletonEntity.components.get(Comms)!.admins =
            new Set(['world1 uuid']);

        expect(() => serverWorld.step()).not.toThrow();
        expect(serverComms.messages.length).toBe(0);
        expect(warnings.some(w => w.includes('simulated corrupt inbound payload'))).toBeTrue();

        world2.step();
        expect(world2.singletonEntity.components.get(Comms)!.initialStateReceived).toBeTrue();
        expect(world2.entities.get('planet-1')?.components.get(BarComponent))
            .toEqual({ y: 'Terra' });
    });

    it('retries requestState when the first request is missed before admin is ready', () => {
        world1.singletonEntity.components.get(Comms)!.admins =
            new Set(['world1 uuid']);
        world2.singletonEntity.components.get(Comms)!.admins =
            new Set(['world1 uuid']);
        world1.entities.set('planet-2', new Entity()
            .addComponent(MultiplayerData, { owner: 'world1 uuid' })
            .addComponent(BarComponent, { y: 'Pollux' }));

        // First client step sends initial requestState; drop it before server steps
        // to simulate joining a cold room before ServerPlugin finishes building.
        world2.step();
        world1.singletonEntity.components.get(Comms)!.messages = [];
        expect(world2.singletonEntity.components.get(Comms)!.initialStateReceived)
            .toBeFalsy();

        // Advance client clock past INITIAL_STATE_RETRY_MS and step again.
        const time2 = world2.resources.get(TimeResource)!;
        time2.fixedDelta_ms = 600;
        time2.time += 600;
        world2.step();
        world1.step();
        world2.step();

        expect(world2.singletonEntity.components.get(Comms)!.initialStateReceived)
            .toBeTrue();
        expect(world2.entities.get('planet-2')?.components.get(BarComponent))
            .toEqual({ y: 'Pollux' });
    });

    it('invokes beforePeerLeave right before deleting a leaving peer\'s entities', async () => {
        const serverComm = new MockCommunicator('server');
        const server = new World('server-leave-hook');
        const captured: Array<{ peer: string; hadShip: boolean; y: string | undefined }> = [];

        await server.addPlugin(multiplayer(serverComm, {
            beforePeerLeave(peer, world) {
                const ship = world.entities.get('pilot-ship');
                captured.push({
                    peer,
                    hadShip: ship !== undefined,
                    y: ship?.components.get(BarComponent)?.y,
                });
            },
        }));
        server.entities.set('pilot-ship', new Entity()
            .addComponent(MultiplayerData, { owner: 'pilot-1' })
            .addComponent(BarComponent, { y: 'unsaved-state' }));

        serverComm.peers.leave.next('pilot-1');

        expect(captured).toEqual([{ peer: 'pilot-1', hadShip: true, y: 'unsaved-state' }]);
        expect(server.entities.has('pilot-ship')).toBeFalse();
    });

    it('clears latestInboundMovement on disconnect so reconnecting after room restart does not freeze remote entities', async () => {
        const clientComm = new MockCommunicator('client');
        const serverComm = new MockCommunicator('server');
        const peersMap = new Map([['server', serverComm], ['client', clientComm]]);
        clientComm.mockPeers = peersMap;
        serverComm.mockPeers = peersMap;
        clientComm.peers.current.next(new Set(['server', 'client']));
        serverComm.peers.current.next(new Set(['server', 'client']));

        const client = new World('client-reconnect');
        await client.addPlugin(multiplayer(clientComm));
        client.addComponent(MovementStateComponent);
        client.resources.get(DeltaResource)!.addComponent(MovementStateComponent, {
            componentType: MovementState,
        });
        client.singletonEntity.components.get(Comms)!.admins = new Set(['server']);

        const makeMove = (x: number): MovementState => ({
            position: new Position(x, 0),
            velocity: new Vector(0, 0),
            rotation: new Angle(0),
            turning: 0,
            turnBack: false,
            accelerating: 0,
        });
        const npc = new Entity()
            .addComponent(MultiplayerData, { owner: 'server' })
            .addComponent(MovementStateComponent, makeMove(100));
        client.entities.set('npc-1', npc);

        // High sequence number received before room restart (e.g., sequence = 500).
        client.singletonEntity.components.get(Comms)!.messages.push({
            source: 'server',
            message: {
                sentAt: 5000,
                delta: new Map([['npc-1', {
                    componentStates: new Map([[MovementStateComponent.name, MovementState.encode(makeMove(200))]]),
                }]]),
                movementSequences: new Map([['npc-1', 500]]),
                movementTimestamps: new Map([['npc-1', 5000]]),
            },
        });
        client.step();
        expect(npc.components.get(RemoteMovementPresentationComponent)?.snapshots.at(-1)?.state.position.x)
            .toBe(200);

        // Simulate disconnect + room restart (sequences reset to 1).
        clientComm.connected.next(false);
        clientComm.connected.next(true);

        client.singletonEntity.components.get(Comms)!.messages.push({
            source: 'server',
            message: {
                sentAt: 100,
                delta: new Map([['npc-1', {
                    componentStates: new Map([[MovementStateComponent.name, MovementState.encode(makeMove(350))]]),
                }]]),
                movementSequences: new Map([['npc-1', 1]]),
                movementTimestamps: new Map([['npc-1', 100]]),
            },
        });
        client.step();
        expect(npc.components.get(RemoteMovementPresentationComponent)?.snapshots.at(-1)?.state.position.x)
            .toBe(350);
    });

    it('merges entity deltas cleanly across state replacement, removal, and patch array concatenation', () => {
        // 1. second.componentStates clears stale componentDeltas and removeComponents for that component.
        const replaced = mergeEntityDeltas(
            {
                componentDeltas: new Map([['A', [{ op: 'replace', path: ['x'], value: 1 }]]]),
                removeComponents: new Set(['A', 'B']),
            },
            {
                componentStates: new Map([['A', { x: 99 }]]),
            },
        );
        expect(replaced.componentStates?.get('A')).toEqual({ x: 99 });
        expect(replaced.componentDeltas).toBeUndefined();
        expect(replaced.removeComponents).toEqual(new Set(['B']));

        // 2. second.removeComponents clears stale componentStates and componentDeltas for that component.
        const removed = mergeEntityDeltas(
            {
                componentStates: new Map([['A', { x: 1 }]]),
                componentDeltas: new Map([['A', [{ op: 'replace', path: ['x'], value: 2 }]]]),
            },
            {
                removeComponents: new Set(['A']),
            },
        );
        expect(removed.componentStates).toBeUndefined();
        expect(removed.componentDeltas).toBeUndefined();
        expect(removed.removeComponents).toEqual(new Set(['A']));

        // 3. Patch arrays for the same component are concatenated in order.
        const concatenated = mergeEntityDeltas(
            {
                componentDeltas: new Map([['A', [{ op: 'replace', path: ['a'], value: 1 }]]]),
            },
            {
                componentDeltas: new Map([['A', [{ op: 'replace', path: ['b'], value: 2 }]]]),
            },
        );
        expect(concatenated.componentDeltas?.get('A')).toEqual([
            { op: 'replace', path: ['a'], value: 1 },
            { op: 'replace', path: ['b'], value: 2 },
        ]);
    });

    it('sanitizes relayed chat entries, overwrites spoofed sender, and rejects non-admin client state injection', () => {
        const warnings: string[] = [];
        const serverComm = new MockCommunicator('server');
        const clientComm = new MockCommunicator('client');
        const attackerComm = new MockCommunicator('attacker');
        const peersMap = new Map([
            ['server', serverComm],
            ['client', clientComm],
            ['attacker', attackerComm],
        ]);
        const peerSet = new Set(['server', 'client', 'attacker']);
        for (const c of peersMap.values()) {
            c.mockPeers = peersMap;
            c.peers.current.next(peerSet);
        }

        const server = new World('server-sec');
        server.addPlugin(multiplayer(serverComm, msg => warnings.push(msg)));
        server.addComponent(BarComponent);
        server.resources.get(DeltaResource)!.addComponent(BarComponent, { componentType: t.type({ y: t.string }) });
        server.singletonEntity.components.get(Comms)!.admins = new Set(['server']);

        const client = new World('client-sec');
        client.addPlugin(multiplayer(clientComm, msg => warnings.push(msg)));
        client.addComponent(BarComponent);
        client.resources.get(DeltaResource)!.addComponent(BarComponent, { componentType: t.type({ y: t.string }) });
        client.singletonEntity.components.get(Comms)!.admins = new Set(['server']);

        const receivedChat: Array<{ from: string; kind?: string; text: string }> = [];
        client.addSystem(new System({
            name: 'ObserveChat',
            events: [ChatMessageEvent],
            args: [ChatMessageEvent] as const,
            step(entry) {
                receivedChat.push({ from: entry.from, kind: entry.kind, text: entry.text });
            },
        }));

        // Attacker tries to spoof chat from 'server' with kind='security' and oversized text.
        server.singletonEntity.components.get(Comms)!.messages.push({
            source: 'attacker',
            message: {
                chat: [{
                    id: 'spoof-1',
                    from: 'server',
                    fromName: 'Admin\nFake',
                    to: 'all',
                    text: 'X'.repeat(600),
                    time: 1000,
                    kind: 'security',
                }],
            },
        });
        server.step();
        client.step();

        expect(receivedChat.length).toBe(1);
        expect(receivedChat[0].from).toBe('attacker');
        expect(receivedChat[0].kind).toBe('chat');
        expect(receivedChat[0].text.length).toBe(500);

        // Attacker tries to inject entity state directly to client in a server-managed room.
        const fakeEntity = new Entity()
            .addComponent(MultiplayerData, { owner: 'attacker' })
            .addComponent(BarComponent, { y: 'injected' });
        const encodedFake = client.resources.get(SerializerResource)!.encode(fakeEntity);
        client.singletonEntity.components.get(Comms)!.messages.push({
            source: 'attacker',
            message: {
                state: new Map([['injected-entity', encodedFake]]),
            },
        });
        client.step();
        expect(client.entities.has('injected-entity')).toBeFalse();
        expect(warnings.some(w => w.includes('Non-admin'))).toBeTrue();
    });

    it('stops prediction drivers and server input queues when multiplayer plugin is removed', async () => {
        const serverComm = new MockCommunicator('server');
        const clientComm = new MockCommunicator('client');
        const peersMap = new Map([['server', serverComm], ['client', clientComm]]);
        serverComm.mockPeers = peersMap;
        clientComm.mockPeers = peersMap;
        serverComm.peers.current.next(new Set(['server', 'client']));
        clientComm.peers.current.next(new Set(['server', 'client']));

        const client = new World('client-remove');
        const clientMp = multiplayer(clientComm, { inputPrediction: true });
        await client.addPlugin(clientMp);
        client.addComponent(MovementStateComponent);
        client.addComponent(MovementPhysicsComponent);
        client.resources.get(DeltaResource)!.addComponent(MovementStateComponent, {
            componentType: MovementState,
        });
        client.singletonEntity.components.get(Comms)!.admins = new Set(['server']);

        const ship = new Entity()
            .addComponent(MultiplayerData, { owner: 'client' })
            .addComponent(MovementStateComponent, {
                position: new Position(0, 0),
                velocity: new Vector(0, 0),
                rotation: new Angle(0),
                turning: 0,
                turnBack: false,
                accelerating: 0,
            })
            .addComponent(MovementPhysicsComponent, {
                maxVelocity: 300,
                turnRate: 3,
                acceleration: 200,
                movementType: MovementType.INERTIAL,
            });
        client.entities.set('ship-1', ship);
        client.step();
        expect(ship.components.has(MovementDriverComponent)).toBeTrue();

        await client.removePlugin(clientMp);
        expect(ship.components.has(MovementDriverComponent)).toBeFalse();
    });

    it('requests full state when applyRemoteDelta encounters a missing component on an existing entity', () => {
        world1.singletonEntity.components.get(Comms)!.admins = new Set(['world1 uuid']);
        world2.singletonEntity.components.get(Comms)!.admins = new Set(['world1 uuid']);

        const entityOnServer = new Entity()
            .addComponent(MultiplayerData, { owner: 'world1 uuid' })
            .addComponent(BarComponent, { y: 'initial' });
        world1.entities.set('e-heal', entityOnServer);
        world1.step();
        world2.step();

        // Simulate missing component on client (e.g., dropped add or unhashed component).
        const entityOnClient = world2.entities.get('e-heal')!;
        entityOnClient.components.delete(BarComponent);
        expect(entityOnClient.components.has(BarComponent)).toBeFalse();

        // Server sends an incremental patch delta for BarComponent.
        entityOnServer.components.get(BarComponent)!.y = 'updated';
        world1.step();
        // Client applies delta -> detects missing BarComponent -> requests full state.
        world2.step();
        // Server answers requestState -> client self-heals BarComponent.
        world1.step();
        world2.step();

        expect(world2.entities.get('e-heal')?.components.get(BarComponent)).toEqual({ y: 'updated' });
    });

    it('clears server movement lifecycle and input queues even when beforePeerLeave deletes the leaving peer entity', async () => {
        const serverComm = new MockCommunicator('server');
        const clientComm = new MockCommunicator('client');
        const peersMap = new Map([['server', serverComm], ['client', clientComm]]);
        serverComm.mockPeers = peersMap;
        clientComm.mockPeers = peersMap;
        serverComm.peers.current.next(new Set(['server', 'client']));
        clientComm.peers.current.next(new Set(['server', 'client']));

        const server = new World('server-before-leave');
        let deletedInHook = false;
        await server.addPlugin(multiplayer(serverComm, {
            inputPrediction: true,
            beforePeerLeave: (peer, w) => {
                for (const [uuid, ent] of [...w.entities]) {
                    if (ent.components.get(MultiplayerData)?.owner === peer) {
                        deletedInHook = true;
                        w.entities.delete(uuid);
                    }
                }
            },
        }));
        server.addComponent(MovementStateComponent);
        server.addComponent(MovementPhysicsComponent);
        server.resources.get(DeltaResource)!.addComponent(MovementStateComponent, {
            componentType: MovementState,
        });
        server.singletonEntity.components.get(Comms)!.admins = new Set(['server']);

        const ship = new Entity()
            .addComponent(MultiplayerData, { owner: 'client' })
            .addComponent(MovementStateComponent, {
                position: new Position(0, 0),
                velocity: new Vector(0, 0),
                rotation: new Angle(0),
                turning: 0,
                turnBack: false,
                accelerating: 0,
            })
            .addComponent(MovementPhysicsComponent, {
                maxVelocity: 300,
                turnRate: 3,
                acceleration: 200,
                movementType: MovementType.INERTIAL,
            });
        server.entities.set('ship-leave', ship);
        // Prime server input queue + movement driver for ship-leave
        server.singletonEntity.components.get(Comms)!.messages.push({
            source: 'client',
            message: {
                inputs: new Map([['ship-leave', [{
                    seq: 1,
                    dtMs: 16,
                    accelerating: 1,
                    turning: 0,
                    turnBack: false,
                    turnTo: null,
                }]]]),
            },
        });
        server.step();
        expect(ship.components.has(MovementDriverComponent)).toBeTrue();

        // Trigger peer leave where beforePeerLeave deletes ship-leave before multiplayer_plugin's cleanup loop!
        serverComm.peers.leave.next('client');
        expect(deletedInHook).toBeTrue();
        expect(server.entities.has('ship-leave')).toBeFalse();
        // MovementDriverComponent must have been cleared by session.clearMovementLifecycle('ship-leave')!
        expect(ship.components.has(MovementDriverComponent)).toBeFalse();
    });

    it('enforces server-authoritative chat pilotName, server timestamps, and per-peer spam rate limits', () => {
        const warnings: string[] = [];
        const serverComm = new MockCommunicator('server');
        const clientComm = new MockCommunicator('client');
        const spammerComm = new MockCommunicator('spammer');
        const peersMap = new Map([
            ['server', serverComm],
            ['client', clientComm],
            ['spammer', spammerComm],
        ]);
        const peerSet = new Set(['server', 'client', 'spammer']);
        for (const c of peersMap.values()) {
            c.mockPeers = peersMap;
            c.peers.current.next(peerSet);
        }

        const PlayerStateStub = new Component<{ pilotName: string }>('PlayerStateComponent');
        const server = new World('server-chat-sec');
        server.addPlugin(multiplayer(serverComm, msg => warnings.push(msg)));
        server.addComponent(PlayerStateStub);
        server.singletonEntity.components.get(Comms)!.admins = new Set(['server']);
        server.entities.set('spammer-ship', new Entity()
            .addComponent(MultiplayerData, { owner: 'spammer' })
            .addComponent(PlayerStateStub, { pilotName: 'Real Pilot' }));

        const client = new World('client-chat-sec');
        client.addPlugin(multiplayer(clientComm, msg => warnings.push(msg)));
        client.singletonEntity.components.get(Comms)!.admins = new Set(['server']);

        const receivedChat: Array<{ from: string; fromName: string; time: number; text: string }> = [];
        client.addSystem(new System({
            name: 'ObserveHardenedChat',
            events: [ChatMessageEvent],
            args: [ChatMessageEvent, SingletonComponent] as const,
            step(entry) {
                receivedChat.push({
                    from: entry.from,
                    fromName: entry.fromName,
                    time: entry.time,
                    text: entry.text,
                });
            },
        }));

        // Spammer sends 8 messages in a burst with forged fromName and forged future timestamp.
        const burst = Array.from({ length: 8 }, (_, idx) => ({
            id: `burst-${idx}`,
            from: 'server',
            fromName: 'Impersonated Admin',
            to: 'all',
            text: `msg-${idx}`,
            time: 99_999_999_999,
            kind: 'chat' as const,
        }));
        server.singletonEntity.components.get(Comms)!.messages.push({
            source: 'spammer',
            message: { chat: burst },
        });
        server.step();
        client.step();

        // Sliding-window cap allows at most 5 messages per 3s window.
        expect(receivedChat.length).toBe(5);
        for (const msg of receivedChat) {
            expect(msg.from).toBe('spammer');
            expect(msg.fromName).toBe('Real Pilot');
            expect(msg.time).not.toBe(99_999_999_999);
        }
        expect(warnings.some(w => w.includes('Rate-limited chat spam'))).toBeTrue();
    });
});
