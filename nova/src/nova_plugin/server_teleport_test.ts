import 'jasmine';
import { Angle } from 'nova_ecs/datatypes/angle';
import { Position } from 'nova_ecs/datatypes/position';
import { Vector } from 'nova_ecs/datatypes/vector';
import { Entity } from 'nova_ecs/entity';
import { DeltaPlugin, DeltaResource, EntityDelta } from 'nova_ecs/plugins/delta_plugin';
import { MovementState, MovementStateComponent } from 'nova_ecs/plugins/movement_plugin';
import { MockCommunicator } from 'nova_ecs/plugins/mock_communicator';
import {
    Message,
    multiplayer,
    MultiplayerData,
    replicationPolicies,
} from 'nova_ecs/plugins/multiplayer_plugin';
import { TimeResource } from 'nova_ecs/plugins/time_plugin';
import { World } from 'nova_ecs/world';
import { PlatformResource } from './platform_plugin';
import {
    authorServerTeleport,
    SERVER_TELEPORT_HOLD_TIMEOUT_MS,
    ServerTeleportAckComponent,
    ServerTeleportComponent,
    ServerTeleportPlugin,
} from './server_teleport';

async function fixture(id: string, owner = 'player') {
    const world = new World(id);
    const communicator = new MockCommunicator(id);
    world.resources.set(TimeResource, {
        time: 1000, delta_ms: 16, delta_s: 0.016, frame: 0, fixedDelta_ms: 16,
    });
    world.resources.set(PlatformResource, id === 'server' ? 'node' : 'browser');
    await world.addPlugin(DeltaPlugin);
    await world.addPlugin(ServerTeleportPlugin);
    await world.addPlugin(multiplayer(communicator));
    world.addComponent(MovementStateComponent);
    world.resources.get(DeltaResource)!.addComponent(MovementStateComponent, {
        componentType: MovementState,
    });

    const ship = new Entity('ship')
        .addComponent(MultiplayerData, { owner })
        .addComponent(MovementStateComponent, {
            position: new Position(3200, -2400),
            velocity: new Vector(80, -40),
            rotation: new Angle(0),
            accelerating: 1,
            turning: 1,
            turnBack: false,
            turnTo: null,
        });
    world.entities.set('ship', ship);
    world.step();

    const time = world.resources.get(TimeResource)!;
    const pos = () => ship.components.get(MovementStateComponent)!.position;
    const vel = () => ship.components.get(MovementStateComponent)!.velocity;
    return { world, communicator, ship, time, pos, vel };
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
    it('snaps the owning browser and blocks stale pre-ack wreck poses on the server', async () => {
        const server = await fixture('server');
        const owner = await fixture('player');
        const observer = await fixture('observer');

        expect(replicationPolicies.get(ServerTeleportComponent.name)?.authority).toBe('server');
        expect(replicationPolicies.get(ServerTeleportAckComponent.name)?.authority).toBe('owning-client');
        expect(replicationPolicies.get(ServerTeleportAckComponent.name)?.relay).toBe(false);

        server.time.time = owner.time.time = observer.time.time = 1200;
        const serverMov = server.ship.components.get(MovementStateComponent)!;
        authorServerTeleport(server.ship, serverMov, 'player', server.time.time, 1450, 0);

        expect(server.pos().x).toBe(1450);
        expect(server.pos().y).toBe(0);
        expect(server.vel()).toEqual(new Vector(0, 0));

        // Stale in-flight client pose at the wreck site arrives before the
        // client receives the respawn delta; server must re-pin to planet coords.
        server.time.time = 1250;
        deliverOwnerPose(server, 3200, -2400);
        expect(server.pos().x).toBe(1450);
        expect(server.pos().y).toBe(0);

        // Owning browser receives the ServerTeleportComponent and snaps + acks.
        deliverTeleport(owner, server);
        deliverTeleport(observer, server);

        expect(owner.pos().x).toBe(1450);
        expect(owner.pos().y).toBe(0);
        expect(owner.vel()).toEqual(new Vector(0, 0));
        expect(owner.ship.components.get(ServerTeleportAckComponent)).toEqual({ sequence: 1 });

        // Observer does not snap its local copy or fabricate an ack.
        expect(observer.pos().x).toBe(3200);
        expect(observer.ship.components.has(ServerTeleportAckComponent)).toBeFalse();

        // Once the client's ack reaches the server, normal flight resumes from the planet.
        server.time.time = 1300;
        deliverOwnerPose(server, 1520, 45, 1);
        expect(server.pos().x).toBe(1520);
        expect(server.pos().y).toBe(45);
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

    it('does not replay a historical teleport when a client first observes an entity', async () => {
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
});
