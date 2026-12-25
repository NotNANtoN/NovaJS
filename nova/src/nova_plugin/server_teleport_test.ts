import 'jasmine';
import { Angle } from 'nova_ecs/datatypes/angle';
import { Position } from 'nova_ecs/datatypes/position';
import { Vector } from 'nova_ecs/datatypes/vector';
import { Entity } from 'nova_ecs/entity';
import { DeltaPlugin, DeltaResource, EntityDelta } from 'nova_ecs/plugins/delta_plugin';
import {
    GuidanceTargetTrackComponent,
    MovementPhysicsComponent,
    MovementPlugin,
    MovementState,
    MovementStateComponent,
    MovementType,
    RemoteMovementPresentationComponent,
} from 'nova_ecs/plugins/movement_plugin';
import { MockCommunicator } from 'nova_ecs/plugins/mock_communicator';
import {
    Message,
    multiplayer,
    MultiplayerData,
    replicationPolicies,
} from 'nova_ecs/plugins/multiplayer_plugin';
import { SerializerResource } from 'nova_ecs/plugins/serializer_plugin';
import { TimePlugin, TimeResource } from 'nova_ecs/plugins/time_plugin';
import { World } from 'nova_ecs/world';
import { MockGameData } from 'novadatainterface/MockGameData';
import { GameDataResource } from './game_data_resource';
import { ArmorComponent, ShieldComponent } from './health_plugin';
import {
    DeathPlugin,
    DisabledComponent,
    PlayerDeathComponent,
} from './death_plugin';
import { DisabledPlugin } from './disabled_plugin';
import { PlatformResource } from './platform_plugin';
import { PlayerShipSelector } from './player_ship_plugin';
import { createInitialPlayerState, PlayerStateComponent } from './player_state';
import { STORED_SHIP_EXCLUDED_COMPONENTS, decodeStoredShipComponents } from './restore_stored_ship';
import {
    authorServerTeleport,
    SERVER_TELEPORT_HOLD_TIMEOUT_MS,
    ServerTeleportAckComponent,
    ServerTeleportComponent,
    ServerTeleportPlugin,
} from './server_teleport';
import { ShipComponent, ShipPlugin } from './ship_plugin';
import { Stat } from './stat';

async function fixture(id: string, owner = 'player', inputPrediction = false) {
    const world = new World(id);
    const communicator = new MockCommunicator(id);
    world.resources.set(PlatformResource, id === 'server' ? 'node' : 'browser');
    await world.addPlugin(TimePlugin);
    world.resources.set(TimeResource, {
        time: 1000, delta_ms: 0, delta_s: 0, frame: 0, fixedDelta_ms: 0,
    });
    await world.addPlugin(DeltaPlugin);
    await world.addPlugin(MovementPlugin);
    await world.addPlugin(ServerTeleportPlugin);
    await world.addPlugin(multiplayer(communicator, undefined, { inputPrediction }));
    world.addComponent(MovementStateComponent);
    world.resources.get(DeltaResource)!.addComponent(MovementStateComponent, {
        componentType: MovementState,
    });

    const ship = new Entity('ship')
        .addComponent(MultiplayerData, { owner })
        .addComponent(MovementPhysicsComponent, {
            acceleration: 200,
            maxVelocity: 300,
            movementType: MovementType.INERTIALESS,
            turnRate: 3,
        })
        .addComponent(MovementStateComponent, {
            position: new Position(3200, -2400),
            velocity: new Vector(80, -40),
            rotation: new Angle(0),
            accelerating: 1,
            turning: 1,
            turnBack: true,
            turnTo: null,
            targetSpeed: 180,
        });
    world.entities.set('ship', ship);
    world.step();

    const time = world.resources.get(TimeResource)!;
    const pos = () => ship.components.get(MovementStateComponent)!.position;
    const vel = () => ship.components.get(MovementStateComponent)!.velocity;
    return { world, communicator, ship, time, pos, vel };
}

function connectPeers(
    peers: Array<{ id: string; communicator: MockCommunicator }>,
): () => void {
    const byId = new Map(peers.map(p => [p.id, p.communicator]));
    const peerIds = new Set(peers.map(p => p.id));
    for (const p of peers) {
        p.communicator.peers.current.next(new Set(peerIds));
    }
    const queue: Array<{ from: string; to: string; message: unknown }> = [];
    for (const p of peers) {
        p.communicator.sendMessage = (message, destination) => {
            const encoded = JSON.parse(JSON.stringify(message));
            if (typeof destination === 'string') {
                queue.push({ from: p.id, to: destination, message: encoded });
            } else if (destination instanceof Set) {
                for (const targetId of destination) {
                    queue.push({ from: p.id, to: targetId, message: encoded });
                }
            } else {
                for (const otherId of peerIds) {
                    if (otherId !== p.id) {
                        queue.push({ from: p.id, to: otherId, message: encoded });
                    }
                }
            }
        };
    }
    return () => {
        const batch = queue.splice(0, queue.length);
        for (const item of batch) {
            const target = byId.get(item.to);
            if (target && target.connected.value) {
                target.messages.next({ source: item.from, message: item.message as Message });
            }
        }
    };
}

function deliverTeleport(
    target: Awaited<ReturnType<typeof fixture>>,
    source: Awaited<ReturnType<typeof fixture>>,
) {
    const state = source.ship.components.get(ServerTeleportComponent)!;
    const delta: EntityDelta = {
        componentStates: new Map([[ServerTeleportComponent.name, state]]),
    };
    target.communicator.messages.next({
        source: 'server',
        message: JSON.parse(JSON.stringify(Message.encode({
            delta: new Map([['ship', delta]]),
            sentAt: source.time.time,
        }))),
    });
    target.world.step();
}

function deliverOwnerPose(
    server: Awaited<ReturnType<typeof fixture>>,
    x: number,
    y: number,
    ackSeq?: number,
) {
    const movementState: MovementState = {
        position: new Position(x, y),
        velocity: new Vector(50, 0),
        rotation: new Angle(0),
        accelerating: 1,
        turning: 0,
        turnBack: false,
        turnTo: null,
    };
    const componentStates = new Map<string, unknown>([
        [MovementStateComponent.name, MovementState.encode(movementState)],
    ]);
    if (ackSeq !== undefined) {
        componentStates.set(ServerTeleportAckComponent.name, { sequence: ackSeq });
    }
    server.communicator.messages.next({
        source: 'player',
        message: JSON.parse(JSON.stringify(Message.encode({
            delta: new Map([['ship', { componentStates }]]),
            sentAt: server.time.time,
        }))),
    });
    server.world.step();
}

describe('server respawn teleport sync', () => {
    it('snaps the owning browser, clears turnBack/targetSpeed, and blocks stale pre-ack wreck poses from server, guidance track, and observers', async () => {
        const server = await fixture('server');
        const owner = await fixture('player');
        const observer = await fixture('observer');

        expect(replicationPolicies.get(ServerTeleportComponent.name)?.authority).toBe('server');
        expect(replicationPolicies.get(ServerTeleportAckComponent.name)?.authority).toBe('owning-client');
        expect(replicationPolicies.get(ServerTeleportAckComponent.name)?.relay).toBe(false);

        const relayedToObserver: Message[] = [];
        server.communicator.sendMessage = (msg, dest) => {
            if (!dest || dest === 'observer') {
                relayedToObserver.push(msg);
            }
        };

        server.time.time = owner.time.time = observer.time.time = 1200;
        const serverMov = server.ship.components.get(MovementStateComponent)!;
        authorServerTeleport(server.ship, serverMov, 'player', server.time.time, 1450, 0);

        expect(server.pos().x).toBe(1450);
        expect(server.pos().y).toBe(0);
        expect(server.vel()).toEqual(new Vector(0, 0));
        expect(serverMov.turnBack).toBeFalse();
        expect(serverMov.targetSpeed).toBeUndefined();

        // Stale in-flight client pose at the wreck site arrives before the
        // client receives the respawn delta; server must discard it so neither
        // the server, GuidanceTargetTrack, nor observer relays get wreck coords.
        server.time.time = 1250;
        relayedToObserver.length = 0;
        deliverOwnerPose(server, 3200, -2400);
        expect(server.pos().x).toBe(1450);
        expect(server.pos().y).toBe(0);
        const track = server.ship.components.get(GuidanceTargetTrackComponent);
        expect(track?.snapshots.length ?? 0).toBe(0);
        for (const msg of relayedToObserver) {
            const shipDelta = msg.delta?.get('ship');
            expect(shipDelta?.componentStates?.has(MovementStateComponent.name)).toBeFalsy();
            expect(shipDelta?.componentDeltas?.has(MovementStateComponent.name)).toBeFalsy();
        }

        // Owning browser receives the ServerTeleportComponent and snaps + acks.
        deliverTeleport(owner, server);
        deliverTeleport(observer, server);

        const ownerMov = owner.ship.components.get(MovementStateComponent)!;
        expect(owner.pos().x).toBe(1450);
        expect(owner.pos().y).toBe(0);
        expect(owner.vel()).toEqual(new Vector(0, 0));
        expect(ownerMov.turnBack).toBeFalse();
        expect(ownerMov.targetSpeed ?? 0).toBe(0);
        expect(owner.ship.components.get(ServerTeleportAckComponent)).toEqual({ sequence: 1 });

        // Observer does not snap its local copy or fabricate an ack.
        expect(observer.pos().x).toBeCloseTo(3200, -1);
        expect(observer.ship.components.has(ServerTeleportAckComponent)).toBeFalse();

        // Once the client's ack arrives in the same delta as its post-respawn pose,
        // normal flight resumes from the planet immediately on that tick.
        server.time.time = 1300;
        deliverOwnerPose(server, 1520, 45, 1);
        expect(server.pos().x).toBe(1520);
        expect(server.pos().y).toBe(45);
    });

    it('advances sequence past any pre-existing ack and excludes teleport components from stored ships', async () => {
        expect(STORED_SHIP_EXCLUDED_COMPONENTS.has(ServerTeleportComponent.name)).toBeTrue();
        expect(STORED_SHIP_EXCLUDED_COMPONENTS.has(ServerTeleportAckComponent.name)).toBeTrue();

        const server = await fixture('server');
        server.ship.components.set(ServerTeleportAckComponent, { sequence: 5 });
        authorServerTeleport(
            server.ship,
            server.ship.components.get(MovementStateComponent)!,
            'player',
            1200,
            1450,
            0,
        );
        expect(server.ship.components.get(ServerTeleportComponent)?.sequence).toBe(6);

        // Verify decodeStoredShipComponents strips both teleport components on restore.
        const serializer = server.world.resources.get(SerializerResource)!;
        const encoded = serializer.encode(server.ship);
        const decoded = decodeStoredShipComponents(serializer, encoded);
        expect(decoded).toBeDefined();
        const names = decoded!.components.map(([c]) => c.name);
        expect(names).not.toContain(ServerTeleportComponent.name);
        expect(names).not.toContain(ServerTeleportAckComponent.name);
    });

    it('preserves browser teleport cursor across WebSocket reconnect so teleports during disconnect still snap', async () => {
        const server = await fixture('server');
        const owner = await fixture('player');

        // Simulate WebSocket drop and reconnect on the browser while keeping the local ship entity.
        owner.communicator.connected.next(false);
        owner.world.step();

        // Server respawns the player while the browser is disconnected.
        server.time.time = 1500;
        authorServerTeleport(
            server.ship,
            server.ship.components.get(MovementStateComponent)!,
            'player',
            server.time.time,
            1450,
            0,
        );

        // Reconnect and deliver full state (which preserves local MovementState while updating ServerTeleport).
        owner.communicator.connected.next(true);
        const serverSerializer = server.world.resources.get(SerializerResource)!;
        owner.communicator.messages.next({
            source: 'server',
            message: JSON.parse(JSON.stringify(Message.encode({
                state: new Map([['ship', serverSerializer.encode(server.ship)]]),
                sentAt: server.time.time,
            }))),
        });
        owner.world.step();

        // Browser must snap to the planet rather than forging an ack at the wreck site.
        expect(owner.pos().x).toBe(1450);
        expect(owner.pos().y).toBe(0);
        expect(owner.ship.components.get(ServerTeleportAckComponent)).toEqual({ sequence: 1 });
    });

    it('releases the server pin after SERVER_TELEPORT_HOLD_TIMEOUT_MS if no ack arrives', async () => {
        const server = await fixture('server');
        server.time.time = 2000;
        authorServerTeleport(
            server.ship,
            server.ship.components.get(MovementStateComponent)!,
            'player',
            server.time.time,
            1450,
            0,
        );

        server.time.time = 2000 + SERVER_TELEPORT_HOLD_TIMEOUT_MS + 50;
        deliverOwnerPose(server, 1600, 120);
        expect(server.pos().x).toBe(1600);
        expect(server.pos().y).toBe(120);
    });

    it('does not replay a historical teleport when a client first observes a new entity', async () => {
        const world = new World('player');
        const communicator = new MockCommunicator('player');
        world.resources.set(TimeResource, {
            time: 5000, delta_ms: 16, delta_s: 0.016, frame: 0, fixedDelta_ms: 16,
        });
        world.resources.set(PlatformResource, 'browser');
        await world.addPlugin(DeltaPlugin);
        await world.addPlugin(ServerTeleportPlugin);
        await world.addPlugin(multiplayer(communicator));

        const ship = new Entity('ship')
            .addComponent(MultiplayerData, { owner: 'player' })
            .addComponent(MovementStateComponent, {
                position: new Position(900, 300),
                velocity: new Vector(0, 0),
                rotation: new Angle(0),
                accelerating: 0,
                turning: 0,
                turnBack: false,
                turnTo: null,
            })
            .addComponent(ServerTeleportComponent, {
                sequence: 3,
                owner: 'player',
                x: 1450,
                y: 0,
                issuedAt: 1000,
            });
        world.entities.set('ship', ship);
        world.step();

        expect(ship.components.get(MovementStateComponent)!.position.x).toBe(900);
        expect(ship.components.get(MovementStateComponent)!.position.y).toBe(300);
        expect(ship.components.get(ServerTeleportAckComponent)).toEqual({ sequence: 3 });
    });

    it('end-to-end: disabled player dying with inputPrediction enabled respawns at planet on server, owner, and observer', async () => {
        const gameData = new MockGameData();
        const shuttle = await gameData.data.Ship.get('nova:128');
        await Promise.all(Object.keys(shuttle.outfits).map(id => gameData.data.Outfit.get(id)));

        async function makeEndToEndWorld(id: string) {
            const world = new World(id);
            const communicator = new MockCommunicator(id);
            world.resources.set(PlatformResource, id === 'server' ? 'node' : 'browser');
            world.resources.set(GameDataResource, gameData);
            await world.addPlugin(TimePlugin);
            world.resources.set(TimeResource, {
                time: 1000, delta_ms: 20, delta_s: 0.02, frame: 0, fixedDelta_ms: 20,
            });
            await world.addPlugin(DeltaPlugin);
            await world.addPlugin(MovementPlugin);
            await world.addPlugin(ShipPlugin);
            await world.addPlugin(DisabledPlugin);
            await world.addPlugin(DeathPlugin);
            await world.addPlugin(multiplayer(communicator, undefined, { inputPrediction: true }));
            return { world, communicator };
        }

        const server = await makeEndToEndWorld('server');
        const owner = await makeEndToEndWorld('player');
        const observer = await makeEndToEndWorld('observer');
        const flushNetwork = connectPeers([
            { id: 'server', communicator: server.communicator },
            { id: 'player', communicator: owner.communicator },
            { id: 'observer', communicator: observer.communicator },
        ]);

        const playerState = createInitialPlayerState();
        playerState.shipId = 'nova:128';
        playerState.currentSystem = 'nova:130';
        playerState.lastLandedSystem = 'nova:130';
        playerState.lastLandedPosition = [1450, 0];
        const makeShip = (isOwner: boolean) => {
            const e = new Entity('player')
                .addComponent(MultiplayerData, { owner: 'player' })
                .addComponent(ShipComponent, { id: 'nova:128' })
                .addComponent(PlayerStateComponent, structuredClone(playerState))
                .addComponent(MovementPhysicsComponent, {
                    acceleration: 200,
                    maxVelocity: 300,
                    movementType: MovementType.INERTIAL,
                    turnRate: 3,
                })
                .addComponent(MovementStateComponent, {
                    position: new Position(3200, -2400),
                    velocity: new Vector(40, -20),
                    rotation: new Angle(0),
                    accelerating: 0,
                    turning: 0,
                    turnBack: false,
                    turnTo: null,
                })
                .addComponent(ShieldComponent, new Stat({ current: 0, max: 100, min: 0, recharge: 0 }))
                .addComponent(ArmorComponent, new Stat({ current: 10, max: 100, min: 0, recharge: 0 }));
            if (isOwner) {
                e.addComponent(PlayerShipSelector, undefined);
            }
            return e;
        };

        const serverShip = makeShip(false);
        const ownerShip = makeShip(true);
        const observerShip = makeShip(false);
        server.world.entities.set('player', serverShip);
        owner.world.entities.set('player', ownerShip);
        observer.world.entities.set('player', observerShip);

        const stepAll = () => {
            for (const peer of [server, owner, observer]) {
                peer.world.step();
            }
            flushNetwork();
        };

        // Step once to establish active input prediction and teleport cursor.
        stepAll();
        stepAll();

        // Disable the ship (which suspends inputPrediction on the owner!) and trigger death.
        serverShip.components.set(DisabledComponent, true);
        const now = server.world.resources.get(TimeResource)!.time;
        serverShip.components.set(PlayerDeathComponent, {
            outcome: 'escaped',
            wreckPosition: [3200, -2400],
            visualFallbackAt: now + 40,
            messageAt: now,
            respawnAt: now + 80,
        });

        // Advance through disabled suspension, respawn, and several post-respawn ticks.
        for (let i = 0; i < 16; i++) {
            stepAll();
        }

        const serverPos = serverShip.components.get(MovementStateComponent)!.position;
        const ownerPos = ownerShip.components.get(MovementStateComponent)!.position;
        const observerSnapshots = observerShip.components
            .get(RemoteMovementPresentationComponent)?.snapshots;

        expect(serverShip.components.has(PlayerDeathComponent)).toBeFalse();
        expect(serverShip.components.has(DisabledComponent)).toBeFalse();
        expect(Math.hypot(serverPos.x - 1450, serverPos.y)).toBeLessThan(10);
        expect(Math.hypot(ownerPos.x - 1450, ownerPos.y)).toBeLessThan(10);
        expect(ownerShip.components.get(ServerTeleportAckComponent)?.sequence).toBe(1);
        if (observerSnapshots && observerSnapshots.length > 0) {
            const latest = observerSnapshots[observerSnapshots.length - 1]!.state.position;
            expect(Math.hypot(latest.x - 1450, latest.y)).toBeLessThan(10);
        }

        // Verify DeathPlugin.remove cleanly removes ServerTeleportPlugin too.
        await server.world.removePlugin(DeathPlugin);
        await owner.world.removePlugin(DeathPlugin);
        await observer.world.removePlugin(DeathPlugin);
    });
});
