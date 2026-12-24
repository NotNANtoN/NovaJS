import 'jasmine';
import {
    JUMP_ARRIVAL_END_SPEED_MULTIPLIER,
    JUMP_ARRIVAL_RADIUS,
    JUMP_ARRIVAL_SOUND_ID,
    JUMP_ARRIVAL_MS,
    JUMP_ARRIVAL_SPEED_MULTIPLIER,
    JUMP_BAM_MS,
    JUMP_BRAKE_MS,
    JUMP_DEPARTURE_MS,
    JUMP_MIN_DEPARTURE_MS,
    JUMP_DEPARTURE_SPEED_MULTIPLIER,
    JUMP_DEPARTURE_PEAK_SPEED_MULTIPLIER,
    JUMP_SPOOL_MS,
    NPC_JUMP_TIMEOUT_MS,
    SYSTEM_DEPARTURE_RADIUS,
    InitiateJumpEvent,
    JumpPlugin,
    JumpState,
    JumpStateComponent,
    applyJumpFlightMovement,
    calculateJumpArrival,
    cancelJumpFlight,
    consumeCompletedHop,
    isCurrentRouteHop,
    isValidNextHop,
    jumpFlightSpeed,
    pendingJumpTransition,
    routeChangeCancelsJump,
    takeArrivalSound,
    JUMP_MIN_DISTANCE,
    TOO_CLOSE_TO_CENTER_MESSAGE,
    NO_DESTINATION_MESSAGE,
    JumpRefusal,
    JumpRefusedEvent,
    JumpRouteComponent,
    applyJumpBrakingControls,
    advanceJumpFlight,
    FAST_JUMP_ARRIVAL_MS,
    FAST_JUMP_SPOOL_MS,
    JumpLifecycleSystem,
    usesFastDriftJump,
} from './jump_plugin';
import { ControlStateEvent } from './control_state_event';
import { ControlStateResource } from './ship_controller_plugin';
import { AppliedDamageEvent } from './death_plugin';
import { CancelJumpOnDamageSystem } from './jump_plugin';
import { PlayerStateComponent } from './player_state';
import { ShipComponent, ShipDataComponent } from './ship_plugin';
import { SoundEvent } from './sound_event';
import { DeltaPlugin } from 'nova_ecs/plugins/delta_plugin';
import { Position } from 'nova_ecs/datatypes/position';
import { Vector } from 'nova_ecs/datatypes/vector';
import { Angle } from 'nova_ecs/datatypes/angle';
import { Entity } from 'nova_ecs/entity';
import {
    MovementPhysics,
    MovementPhysicsComponent,
    MovementState,
    MovementStateComponent,
    MovementPlugin,
    RemoteMovementPresentationComponent,
    MovementType,
} from 'nova_ecs/plugins/movement_plugin';
import { MultiplayerData } from 'nova_ecs/plugins/multiplayer_plugin';
import { TimeResource } from 'nova_ecs/plugins/time_plugin';
import { World } from 'nova_ecs/world';
import { NpcAIComponent, NpcDepartureComponent } from './npc_components';
import { PlayerShipSelector } from './player_ship_plugin';
import { SystemIdResource } from './system_id_resource';
import { GameDataResource } from './game_data_resource';
import { PlatformResource } from './platform_plugin';
import { MockGameData } from 'novadatainterface/MockGameData';
import { getDefaultSystemData } from 'novadatainterface/SystemData';

const NPC_PHYSICS: MovementPhysics = {
    acceleration: 100,
    maxVelocity: 40,
    movementType: MovementType.INERTIAL,
    turnRate: 3,
};

function npcMovementAt(x: number, y: number): MovementState {
    return {
        position: new Position(x, y),
        velocity: new Vector(0, 0),
        rotation: new Angle(0),
        turning: 0,
        turnBack: false,
        accelerating: 0,
    };
}

function npcJumpEntity(
    x = 100,
    y = 0,
): Entity {
    return new Entity('npc')
        .addComponent(ShipComponent, { id: 'nova:128' })
        .addComponent(NpcAIComponent, undefined)
        .addComponent(MultiplayerData, { owner: 'server' })
        .addComponent(MovementStateComponent, npcMovementAt(x, y))
        .addComponent(MovementPhysicsComponent, NPC_PHYSICS);
}

async function npcJumpWorld() {
    const world = new World('npc-jump-test');
    world.resources.set(PlatformResource, 'node');
    world.resources.set(GameDataResource, {
        data: {
            System: {
                getCached: () => undefined,
            },
        },
    } as never);
    world.resources.set(SystemIdResource, 'nova:source');
    world.resources.set(TimeResource, {
        time: 0,
        delta_ms: 10,
        delta_s: 0.01,
        frame: 0,
    });
    await world.addPlugin(DeltaPlugin);
    await world.addPlugin(MovementPlugin);
    await world.addPlugin(JumpPlugin);
    return world;
}

describe('hyperjump lifecycle', () => {
    it('brakes, spools, performs the departure BAM, then arrives', () => {
        const braking = {
            phase: 'braking' as const,
            transitionAt: JUMP_BRAKE_MS,
        };
        expect(pendingJumpTransition(braking, JUMP_BRAKE_MS - 1))
            .toBe('none');
        expect(pendingJumpTransition(braking, JUMP_BRAKE_MS))
            .toBe('begin-spooling');

        const spooling = {
            phase: 'spooling' as const,
            transitionAt: JUMP_BRAKE_MS + JUMP_SPOOL_MS,
        };
        expect(pendingJumpTransition(spooling, spooling.transitionAt - 1))
            .toBe('none');
        expect(pendingJumpTransition(spooling, spooling.transitionAt))
            .toBe('begin-departure');

        const departing = {
            phase: 'departing' as const,
            transitionAt: spooling.transitionAt + JUMP_BAM_MS,
        };
        expect(pendingJumpTransition(
            departing, departing.transitionAt - 1)).toBe('none');
        expect(pendingJumpTransition(
            departing, departing.transitionAt)).toBe('transfer');

        const arriving = {
            phase: 'arriving' as const,
            transitionAt: departing.transitionAt + JUMP_ARRIVAL_MS,
        };
        expect(pendingJumpTransition(
            arriving, arriving.transitionAt - 1)).toBe('none');
        expect(pendingJumpTransition(
            arriving, arriving.transitionAt)).toBe('finish-arrival');
    });

    it('consumes exactly the completed route hop', () => {
        const route = ['b', 'c', 'd'];
        expect(consumeCompletedHop(route, 'b')).toEqual(['c', 'd']);
        expect(consumeCompletedHop(route, 'c')).toEqual(route);
        expect(route).toEqual(['b', 'c', 'd']);
        expect(isCurrentRouteHop(route, 'b')).toBeTrue();
        expect(isCurrentRouteHop(['c', 'd'], 'b'))
            .withContext('a route change invalidates an in-progress old hop')
            .toBeFalse();
        expect(routeChangeCancelsJump({
            phase: 'spooling',
            requiresAdjacency: true,
            to: 'b',
        }, ['c', 'd'])).toBeTrue();
        expect(routeChangeCancelsJump({
            phase: 'arriving',
            requiresAdjacency: true,
            to: 'b',
        }, ['c', 'd']))
            .withContext('consuming the completed hop must not cancel arrival')
            .toBeFalse();
    });

    it('accepts only an adjacent first route segment', () => {
        const current = { id: 'a', links: ['b', 'c'] };
        expect(isValidNextHop(current, 'b')).toBeTrue();
        expect(isValidNextHop(current, 'd')).toBeFalse();
        expect(isValidNextHop(undefined, 'b')).toBeFalse();

        // With system variants:
        const systems = new Map([
            ['nova:193', { name: 'Glimmer', position: [-60, -80] as [number, number] }],
            ['nova:759', { name: 'Glimmer', position: [-60, -80] as [number, number] }],
            ['nova:148', { name: 'Sirius', position: [-80, -70] as [number, number] }],
        ]);
        const sirius = { id: 'nova:148', links: ['nova:193'] };
        // Even if destination is clone ID nova:759, it must be recognized as valid hop from Sirius
        expect(isValidNextHop(sirius, 'nova:759', systems)).toBeTrue();
        expect(isValidNextHop(sirius, 'nova:193', systems)).toBeTrue();
        expect(isValidNextHop(sirius, 'nova:148', systems)).toBeFalse();

        // Route consumption and matching:
        expect(consumeCompletedHop(['nova:759'], 'nova:193', systems)).toEqual([]);
        expect(isCurrentRouteHop(['nova:759'], 'nova:193', systems)).toBeTrue();
    });

    it('ramps departure above cruise and eases arrival back down', () => {
        const maxVelocity = 40;
        expect(jumpFlightSpeed('braking', 0, maxVelocity)).toBe(0);
        expect(jumpFlightSpeed('spooling', 0, maxVelocity))
            .toBe(0);
        expect(jumpFlightSpeed('spooling', JUMP_SPOOL_MS, maxVelocity))
            .toBeCloseTo(
                maxVelocity * JUMP_DEPARTURE_SPEED_MULTIPLIER, 8);
        expect(jumpFlightSpeed('departing', 0, maxVelocity))
            .toBeCloseTo(
                maxVelocity * JUMP_DEPARTURE_SPEED_MULTIPLIER, 8);
        expect(jumpFlightSpeed('departing', JUMP_BAM_MS, maxVelocity))
            .toBeCloseTo(
                maxVelocity * JUMP_DEPARTURE_PEAK_SPEED_MULTIPLIER, 8);
        expect(jumpFlightSpeed('departing', JUMP_BAM_MS / 2, maxVelocity))
            .toBeGreaterThan(jumpFlightSpeed('departing', 0, maxVelocity));
        expect(jumpFlightSpeed('departing', JUMP_BAM_MS, maxVelocity))
            .toBeGreaterThan(jumpFlightSpeed('departing', JUMP_BAM_MS / 2, maxVelocity));
        expect(jumpFlightSpeed('arriving', 0, maxVelocity))
            .toBeCloseTo(
                maxVelocity * JUMP_ARRIVAL_SPEED_MULTIPLIER, 8);
        expect(jumpFlightSpeed(
            'arriving', JUMP_ARRIVAL_MS, maxVelocity,
        )).toBeCloseTo(
            maxVelocity * JUMP_ARRIVAL_END_SPEED_MULTIPLIER, 8);
        expect(jumpFlightSpeed(
            'arriving', JUMP_ARRIVAL_MS / 2, maxVelocity,
        )).toBeLessThan(
            jumpFlightSpeed('arriving', 0, maxVelocity));
    });

    it('corrects normal movement integration and locks held controls', () => {
        const movement: MovementState = {
            position: new Position(1, 0),
            velocity: new Vector(10, 0),
            rotation: new Angle(Math.PI),
            turning: -1,
            turnBack: true,
            accelerating: 0,
            turnTo: null,
        };
        applyJumpFlightMovement(
            movement, new Vector(1, 0), 30, 0.1, true, true);
        // MovementSystem already moved 1 unit at speed 10. The correction adds
        // 2 more, matching a single 0.1 s integration at jump speed 30.
        expect(movement.position.x).toBeCloseTo(3, 8);
        expect(movement.velocity).toEqual(new Vector(30, 0));
        expect(movement.rotation.angle)
            .toBeCloseTo(new Vector(1, 0).angle.angle, 8);
        expect(movement.turning).toBe(0);
        expect(movement.turnBack).toBeFalse();
        expect(movement.accelerating).toBe(1);
        expect(movement.turnTo).toEqual(new Vector(1, 0).angle);
    });

    it('turns into the spool heading before applying jump speed', () => {
        const movement = npcMovementAt(0, 0);

        applyJumpFlightMovement(
            movement, new Vector(1, 0), 30, 0.1, true, false);

        expect(movement.rotation).toEqual(new Angle(0));
        expect(movement.turnTo).toEqual(new Vector(1, 0).angle);
        expect(movement.velocity.length).toBe(0);
        expect(movement.targetSpeed).toBe(0);
    });

    it('cancels jump flight and stale remote presentation on death', () => {
        const movement: MovementState = {
            position: new Position(0, 0),
            velocity: new Vector(30, 0),
            rotation: new Angle(0),
            turning: 1,
            turnBack: true,
            accelerating: 1,
            turnTo: new Angle(0),
            targetSpeed: 140,
        };
        const entity = new Entity('player')
            .addComponent(JumpStateComponent, {
                from: 'a',
                to: 'b',
                phase: 'spooling',
                phaseStartedAt: 0,
                transitionAt: JUMP_SPOOL_MS,
                requiresAdjacency: true,
            })
            .addComponent(RemoteMovementPresentationComponent, {
                snapshots: [],
            });
        cancelJumpFlight(entity, movement);
        expect(entity.components.has(JumpStateComponent)).toBeFalse();
        expect(entity.components.has(
            RemoteMovementPresentationComponent)).toBeFalse();
        expect(movement.accelerating).toBe(0);
        expect(movement.turning).toBe(0);
        expect(movement.turnBack).toBeFalse();
        expect(movement.turnTo).toBeNull();
        expect(movement.targetSpeed).toBe(30);
    });
});

describe('arrival bang', () => {
    it('is a warp sound rather than an explosion', () => {
        // snd 302 "ShipBreaksUp" used to play here.
        expect(JUMP_ARRIVAL_SOUND_ID).toBe('nova:130');
    });

    it('sounds once and only when pending', () => {
        const state = { arrivalSoundPending: true };
        expect(takeArrivalSound(state)).toBe(JUMP_ARRIVAL_SOUND_ID);
        expect(state.arrivalSoundPending).toBeFalse();
        expect(takeArrivalSound(state)).toBeUndefined();
    });
});

describe('NPC hyperjump lifecycle', () => {
    it('brakes a moving ship before spooling', async () => {
        const world = await npcJumpWorld();
        const npc = npcJumpEntity();
        const movement = npc.components.get(MovementStateComponent)!;
        movement.velocity = new Vector(0, -20);
        world.entities.set('npc', npc);

        world.emitNow(InitiateJumpEvent, { to: 'nova:next' }, ['npc']);
        expect(npc.components.get(JumpStateComponent)?.phase)
            .toBe('braking');

        world.step();
        expect(npc.components.get(JumpStateComponent)?.phase)
            .toBe('braking');
        expect(movement.turnBack).toBeTrue();
        expect(movement.turnTo).toBeNull();

        const time = world.resources.get(TimeResource)!;
        for (let now = 10; now < JUMP_BRAKE_MS; now += 10) {
            time.time = now;
            world.step();
        }
        expect(movement.velocity.length).toBeLessThan(20);
        expect(npc.components.get(JumpStateComponent)?.phase)
            .toBe('braking');

        time.time = JUMP_BRAKE_MS;
        world.step();
        expect(npc.components.get(JumpStateComponent)?.phase)
            .toBe('spooling');
    });

    it('starts a stationary ship spooling promptly and gains speed',
        async () => {
        const world = await npcJumpWorld();
        const npc = npcJumpEntity();
        world.entities.set('npc', npc);

        world.emitNow(InitiateJumpEvent, { to: 'nova:next' }, ['npc']);
        expect(npc.components.get(JumpStateComponent)?.phase)
            .toBe('braking');

        world.step();
        expect(npc.components.get(JumpStateComponent)?.phase)
            .toBe('spooling');
        const spoolingSpeed = npc.components
            .get(MovementStateComponent)!.velocity.length;
        expect(spoolingSpeed).toBe(0);

        const time = world.resources.get(TimeResource)!;
        time.time = JUMP_SPOOL_MS;
        world.step();

        expect(npc.components.get(JumpStateComponent)?.phase)
            .toBe('departing');
        expect(npc.components.get(MovementStateComponent)!.velocity.length)
            .toBeGreaterThan(spoolingSpeed);
    });

    it('keeps departing NPCs until they exceed the system radius', async () => {
        const world = await npcJumpWorld();
        const npc = npcJumpEntity(SYSTEM_DEPARTURE_RADIUS - 1, 0);
        npc.components.set(JumpStateComponent, {
            from: 'nova:source',
            to: 'nova:next',
            phase: 'departing',
            phaseStartedAt: 0,
            transitionAt: JUMP_BAM_MS,
            requiresAdjacency: false,
            createdAt: 0,
        });
        world.entities.set('npc', npc);

        const time = world.resources.get(TimeResource)!;
        time.time = JUMP_SPOOL_MS + JUMP_BAM_MS + 1;
        time.delta_s = 0;
        world.step();
        expect(world.entities.has('npc')).toBeTrue();

        npc.components.get(MovementStateComponent)!.position =
            new Position(SYSTEM_DEPARTURE_RADIUS + 1, 0);
        world.step();
        expect(world.entities.has('npc')).toBeFalse();
    });

    it('removes a departing NPC after the timeout fallback', async () => {
        const world = await npcJumpWorld();
        const npc = npcJumpEntity();
        npc.components.set(JumpStateComponent, {
            from: 'nova:source',
            to: 'nova:next',
            phase: 'departing',
            phaseStartedAt: 0,
            transitionAt: JUMP_BAM_MS,
            requiresAdjacency: false,
            createdAt: 0,
        });
        world.entities.set('npc', npc);

        const time = world.resources.get(TimeResource)!;
        time.time = NPC_JUMP_TIMEOUT_MS;
        time.delta_s = 0;
        world.step();

        expect(world.entities.has('npc')).toBeFalse();
    });

    it('clears arrival state without applying the departure removal rule',
        async () => {
            const world = await npcJumpWorld();
            const npc = npcJumpEntity(0, -JUMP_ARRIVAL_RADIUS);
            npc.components.get(MovementStateComponent)!.rotation =
                new Angle(Math.PI);
            npc.components.set(JumpStateComponent, {
                from: '',
                to: '',
                phase: 'arriving',
                phaseStartedAt: 0,
                transitionAt: JUMP_ARRIVAL_MS,
                requiresAdjacency: false,
                arrivalSoundPending: false,
                createdAt: 0,
            });
            world.entities.set('npc', npc);

            const time = world.resources.get(TimeResource)!;
            world.step();
            expect(world.entities.has('npc')).toBeTrue();
            expect(npc.components.has(JumpStateComponent)).toBeTrue();

            time.time = JUMP_ARRIVAL_MS;
            time.delta_s = 0;
            world.step();

            expect(world.entities.has('npc')).toBeTrue();
            expect(npc.components.has(JumpStateComponent)).toBeFalse();
        });

    it('does not drive a player through the NPC lifecycle', async () => {
        const world = await npcJumpWorld();
        const player = new Entity('player')
            .addComponent(PlayerShipSelector, undefined)
            .addComponent(NpcAIComponent, undefined)
            .addComponent(MovementStateComponent, npcMovementAt(100, 0))
            .addComponent(MovementPhysicsComponent, NPC_PHYSICS)
            .addComponent(JumpStateComponent, {
                from: 'nova:source',
                to: 'nova:next',
                phase: 'departing',
                phaseStartedAt: 0,
                transitionAt: JUMP_BAM_MS,
                requiresAdjacency: false,
                createdAt: 0,
            });
        world.entities.set('player', player);

        const time = world.resources.get(TimeResource)!;
        time.time = JUMP_BAM_MS + 1;
        world.step();

        expect(player.components.get(JumpStateComponent)?.phase)
            .toBe('departing');
        expect(player.components.get(MovementStateComponent)!.velocity.length)
            .toBe(0);
    });
});

describe('hyperjump arrival geometry', () => {
    function expectDirection(
        source: [number, number],
        destination: [number, number],
        expectedPosition: [number, number],
        expectedVelocity: [number, number],
    ) {
        const arrival = calculateJumpArrival(
            source, destination, 100, 10);
        expect(arrival.position.x).toBeCloseTo(expectedPosition[0], 8);
        expect(arrival.position.y).toBeCloseTo(expectedPosition[1], 8);
        expect(arrival.velocity.x).toBeCloseTo(expectedVelocity[0], 8);
        expect(arrival.velocity.y).toBeCloseTo(expectedVelocity[1], 8);
        expect(arrival.rotation.angle)
            .toBeCloseTo(arrival.velocity.angle.angle, 8);
    }

    it('enters from the correct cardinal side', () => {
        expectDirection([0, 0], [10, 0], [-100, 0], [10, 0]);
        expectDirection([0, 0], [-10, 0], [100, 0], [-10, 0]);
        expectDirection([0, 0], [0, -10], [0, 100], [0, -10]);
        expectDirection([0, 0], [0, 10], [0, -100], [0, 10]);
    });

    it('generalizes to a diagonal galaxy-map vector', () => {
        const component = 100 / Math.sqrt(2);
        const speed = 10 / Math.sqrt(2);
        expectDirection(
            [5, 5],
            [15, 15],
            [-component, -component],
            [speed, speed],
        );
    });
});

describe('player hyperjump checks and controls', () => {
    async function playerJumpWorld(options?: {
        x?: number;
        y?: number;
        route?: string[];
        fuel?: number;
    }) {
        const world = new World('player-jump-world');
        world.resources.set(PlatformResource, 'browser');
        const system = {
            name: 'Source System',
            position: [0, 0] as const,
            links: ['nova:dest'],
        };
        const destSystem = {
            name: 'Dest System',
            position: [100, 0] as const,
            links: ['nova:source'],
        };
        world.resources.set(GameDataResource, {
            data: {
                System: {
                    getCached: (id: string) => {
                        if (id === 'nova:source') return system;
                        if (id === 'nova:dest') return destSystem;
                        return undefined;
                    },
                },
            },
        } as never);
        world.resources.set(SystemIdResource, 'nova:source');
        world.resources.set(TimeResource, {
            time: 0,
            delta_ms: 10,
            delta_s: 0.01,
            frame: 0,
        });
        await world.addPlugin(DeltaPlugin);
        await world.addPlugin(MovementPlugin);
        await world.addPlugin(JumpPlugin);

        const player = new Entity('player')
            .addComponent(PlayerShipSelector, undefined)
            .addComponent(JumpRouteComponent, { route: options?.route ?? ['nova:dest'] })
            .addComponent(MovementStateComponent, {
                position: new Position(options?.x ?? 1500, options?.y ?? 0),
                velocity: new Vector(0, 0),
                rotation: new Angle(0),
                turning: 0,
                turnBack: false,
                accelerating: 0,
            })
            .addComponent(MovementPhysicsComponent, NPC_PHYSICS)
            .addComponent(PlayerStateComponent, {
                fuel: options?.fuel ?? 300,
                currentSystem: 'nova:source',
                exploredSystems: ['nova:source'],
            } as never)
            .addComponent(ShipDataComponent, {
                fuelCapacity: 300,
            } as never);
        world.entities.set('player', player);

        return { world, player };
    }

    it('refuses jump when no destination is set', async () => {
        const { world, player } = await playerJumpWorld({ route: [] });
        let refused: JumpRefusal | undefined;
        let soundId: string | undefined;
        world.events.get(JumpRefusedEvent).subscribe(e => { refused = e; });
        world.events.get(SoundEvent).subscribe(s => { soundId = s.id; });

        world.emitNow(ControlStateEvent, new Map([['hyperjump', 'start']]), ['player']);

        expect(refused?.reason).toBe('destination');
        expect(soundId).toBe('nova:153');
        expect(player.components.has(JumpStateComponent)).toBeFalse();
    });

    it('refuses jump when within JUMP_MIN_DISTANCE from system center', async () => {
        const { world, player } = await playerJumpWorld({ x: 500, y: 0 });
        let refused: JumpRefusal | undefined;
        let soundId: string | undefined;
        world.events.get(JumpRefusedEvent).subscribe(e => { refused = e; });
        world.events.get(SoundEvent).subscribe(s => { soundId = s.id; });

        world.emitNow(ControlStateEvent, new Map([['hyperjump', 'start']]), ['player']);

        expect(refused?.reason).toBe('distance');
        expect(soundId).toBe('nova:153');
        expect(player.components.has(JumpStateComponent)).toBeFalse();
    });

    it('initiates braking jump when beyond JUMP_MIN_DISTANCE with destination', async () => {
        const { world, player } = await playerJumpWorld({ x: 1200, y: 0 });
        const bystanderShip = new Entity('bystander-ship')
            .addComponent(ShipComponent, { id: 'nova:128' });
        const planet = new Entity('planet');
        world.entities.set('bystander-ship', bystanderShip);
        world.entities.set('planet', planet);

        world.emitNow(ControlStateEvent, new Map([['hyperjump', 'start']]), ['player']);
        world.step();

        expect(player.components.has(JumpStateComponent)).toBeTrue();
        expect(player.components.get(JumpStateComponent)?.phase).toBe('braking');
        expect(bystanderShip.components.has(JumpStateComponent))
            .withContext('InitiateJumpEvent must be scoped to the jumping player')
            .toBeFalse();
        expect(planet.components.has(JumpStateComponent))
            .withContext('non-ship entities must never receive JumpStateComponent')
            .toBeFalse();

        // Direct InitiateJumpEvent on a non-ship entity must also be ignored.
        world.emitNow(InitiateJumpEvent, { to: 'nova:dest' }, ['planet']);
        expect(planet.components.has(JumpStateComponent)).toBeFalse();
    });

    it('cancels braking jump when tapping hyperjump again', async () => {
        const { world, player } = await playerJumpWorld({ x: 1200, y: 0 });

        world.emitNow(ControlStateEvent, new Map([['hyperjump', 'start']]), ['player']);
        expect(player.components.has(JumpStateComponent)).toBeTrue();

        world.emitNow(ControlStateEvent, new Map([['hyperjump', 'start']]), ['player']);
        expect(player.components.has(JumpStateComponent)).toBeFalse();
    });

    it('applyJumpBrakingControls steers towards destination heading once stopped', () => {
        const movement: MovementState = {
            position: new Position(1200, 0),
            velocity: new Vector(0, 0),
            rotation: new Angle(0),
            turning: 0,
            turnBack: false,
            accelerating: 0,
            turnTo: null,
        };
        const destVector = new Vector(1, 0); // East

        applyJumpBrakingControls(movement, 40, destVector);

        expect(movement.turnBack).toBeFalse();
        expect(movement.accelerating).toBe(0);
        expect(movement.turnTo).toEqual(destVector.angle);
    });

    it('advanceJumpFlight holds player in braking until aligned with jump heading', () => {
        const state: JumpState = {
            from: 'nova:source',
            to: 'nova:dest',
            phase: 'braking',
            phaseStartedAt: 0,
            transitionAt: JUMP_BRAKE_MS,
            requiresAdjacency: true,
        };
        const physics = { maxVelocity: 40 };
        const time = { time: 10, delta_s: 0.01 };
        const direction = new Vector(1, 0); // East (angle PI/2)

        // Case 1: Stopped but pointing North (angle 0) - dot product is 0 -> not aligned
        const misalignedMovement: MovementState = {
            position: new Position(1200, 0),
            velocity: new Vector(0, 0),
            rotation: new Angle(0), // North
            turning: 0,
            turnBack: false,
            accelerating: 0,
            turnTo: direction.angle,
        };

        const transition1 = advanceJumpFlight(state, misalignedMovement, physics, time, direction);
        expect(transition1).toBe('none');
        expect(state.phase).toBe('braking');

        // Case 2: Once aligned to East (rotation matches direction) -> transitions to spooling
        const alignedMovement: MovementState = {
            position: new Position(1200, 0),
            velocity: new Vector(0, 0),
            rotation: direction.angle, // East
            turning: 0,
            turnBack: false,
            accelerating: 0,
            turnTo: direction.angle,
        };

        let spoolingStarted = false;
        const transition2 = advanceJumpFlight(
            state,
            alignedMovement,
            physics,
            time,
            direction,
            undefined,
            () => { spoolingStarted = true; },
        );
        expect(transition2).toBe('none');
        expect(state.phase).toBe('spooling');
        expect(spoolingStarted).toBeTrue();
    });

    it('starts the warp-up sound immediately as soon as speed stops during braking and compensates spool duration for turn time', () => {
        const state: JumpState = {
            from: 'nova:source',
            to: 'nova:dest',
            phase: 'braking',
            phaseStartedAt: 0,
            transitionAt: 25_000,
            requiresAdjacency: true,
        };
        const physics = { maxVelocity: 100 };
        const direction = new Vector(1, 0); // East
        let spoolSoundCount = 0;
        const onBeginSpooling = () => { spoolSoundCount++; };

        // Frame 1 (t=100ms): Still moving fast (speed 50 > brakeSpeed 8) -> sound does not play yet
        const movingMovement: MovementState = {
            position: new Position(1200, 0),
            velocity: new Vector(-50, 0),
            rotation: new Angle(-Math.PI / 2), // West
            turning: 0,
            turnBack: true,
            accelerating: 1,
            turnTo: null,
        };
        advanceJumpFlight(state, movingMovement, physics, { time: 100, delta_s: 0.016 }, direction, undefined, onBeginSpooling);
        expect(state.phase).toBe('braking');
        expect(spoolSoundCount).toBe(0);

        // Frame 2 (t=400ms): Speed has dropped below brake threshold (speed 4 <= 8), still facing West (misaligned)
        // -> Warp-up sound starts immediately even while still turning in 'braking'!
        const stoppedMisaligned: MovementState = {
            position: new Position(1200, 0),
            velocity: new Vector(-4, 0),
            rotation: new Angle(-Math.PI / 2), // West
            turning: 1,
            turnBack: false,
            accelerating: 0,
            turnTo: direction.angle,
        };
        advanceJumpFlight(state, stoppedMisaligned, physics, { time: 400, delta_s: 0.016 }, direction, undefined, onBeginSpooling);
        expect(state.phase).toBe('braking');
        expect(spoolSoundCount).toBe(1);
        expect(state.phase === 'braking' ? state.stoppedAt : undefined).toBe(400);

        // Frame 3 (t=900ms, 500ms after stopping): Ship finishes turning East -> enters 'spooling' without re-triggering sound,
        // and deducts the 500ms turn duration from JUMP_SPOOL_MS (1200 - 500 = 700ms remaining).
        const alignedMovement: MovementState = {
            position: new Position(1200, 0),
            velocity: new Vector(0, 0),
            rotation: direction.angle,
            turning: 0,
            turnBack: false,
            accelerating: 0,
            turnTo: direction.angle,
        };
        advanceJumpFlight(state, alignedMovement, physics, { time: 900, delta_s: 0.016 }, direction, undefined, onBeginSpooling);
        expect(state.phase).toBe('spooling');
        expect(spoolSoundCount).toBe(1);
        expect(state.transitionAt).toBe(900 + (JUMP_SPOOL_MS - 500));
    });
});

describe('CancelJumpOnDamageSystem', () => {
    it('cancels braking or spooling jump when sustaining damage and posts notice', () => {
        const world = new World('cancel-jump-on-damage-test');
        world.resources.set(TimeResource, { time: 1000, delta_ms: 16, delta_s: 0.016, frame: 1 });
        world.addSystem(CancelJumpOnDamageSystem);

        const movement: MovementState = {
            accelerating: 1,
            position: new Position(100, 200),
            rotation: new Angle(0),
            turnBack: false,
            turning: 0,
            velocity: new Vector(5, 5),
        };

        const ship = new Entity('ship')
            .addComponent(MovementStateComponent, movement)
            .addComponent(JumpStateComponent, {
                from: 'nova:1',
                to: 'nova:2',
                phase: 'spooling',
                phaseStartedAt: 500,
                transitionAt: 1500,
                requiresAdjacency: true,
            });

        world.entities.set('ship', ship);

        // Zero damage does not cancel jump
        world.emitNow(AppliedDamageEvent, { shield: 0, armor: 0, damager: 'attacker' }, ['ship']);
        expect(ship.components.has(JumpStateComponent)).toBeTrue();

        let refusalReason: string | undefined;
        world.events.get(JumpRefusedEvent).subscribe(refusal => {
            refusalReason = refusal.reason;
        });

        // Damage sustains -> cancels jump immediately!
        world.emitNow(AppliedDamageEvent, { shield: 25, armor: 0, damager: 'attacker' }, ['ship']);
        expect(ship.components.has(JumpStateComponent)).toBeFalse();
        expect(refusalReason).toBe('damage');
    });

    it('cancels departing jump when sustaining damage and clamps velocity down to maxVelocity', () => {
        const world = new World('cancel-departing-jump-test');
        world.resources.set(TimeResource, { time: 2000, delta_ms: 16, delta_s: 0.016, frame: 1 });
        world.addSystem(CancelJumpOnDamageSystem);

        const movement: MovementState = {
            accelerating: 1,
            position: new Position(100, 200),
            rotation: new Angle(0),
            turnBack: false,
            turning: 0,
            velocity: new Vector(700, 0), // 3.5x maxVelocity (200)
            targetSpeed: 700,
        };

        const physics: MovementPhysics = {
            acceleration: 100,
            maxVelocity: 200,
            turnRate: 1,
            movementType: MovementType.INERTIAL,
        };

        const ship = new Entity('ship')
            .addComponent(MovementStateComponent, movement)
            .addComponent(MovementPhysicsComponent, physics)
            .addComponent(NpcDepartureComponent, undefined)
            .addComponent(JumpStateComponent, {
                from: 'nova:1',
                to: 'nova:2',
                phase: 'departing',
                phaseStartedAt: 1900,
                transitionAt: 2500,
                requiresAdjacency: true,
            });

        world.entities.set('ship', ship);

        const stoppedSounds: string[] = [];
        world.events.get(SoundEvent).subscribe(event => {
            if (event.stop && event.id) {
                stoppedSounds.push(event.id);
            }
        });

        // Shooting the ship during departure phase cancels the hyperjump!
        world.emitNow(AppliedDamageEvent, { shield: 15, armor: 0, damager: 'attacker' }, ['ship']);

        expect(ship.components.has(JumpStateComponent)).toBeFalse();
        expect(ship.components.has(NpcDepartureComponent)).toBeFalse();
        // Speed must be clamped down to maxVelocity (200)
        expect(movement.velocity.length).toBeCloseTo(200, 0.001);
        expect(movement.targetSpeed).toBeLessThanOrEqual(200);
        expect(movement.accelerating).toBe(0);
        expect(movement.turnTo).toBeNull();

        // NPC jump cancellation must NOT silence the player's hyperjump audio
        expect(stoppedSounds).toEqual([]);

        // Player ship cancelling its own departing jump DOES stop hyperjump audio
        const playerShip = new Entity('player-ship')
            .addComponent(PlayerShipSelector, undefined)
            .addComponent(MovementStateComponent, {
                ...movement,
                velocity: new Vector(700, 0),
                targetSpeed: 700,
            })
            .addComponent(MovementPhysicsComponent, physics)
            .addComponent(JumpStateComponent, {
                from: 'nova:1',
                to: 'nova:2',
                phase: 'departing',
                phaseStartedAt: 1900,
                transitionAt: 2500,
                requiresAdjacency: true,
            });
        world.entities.set('player-ship', playerShip);
        world.emitNow(AppliedDamageEvent, { shield: 15, armor: 0, damager: 'attacker' }, ['player-ship']);
        expect(stoppedSounds).toContain('nova:128');
        expect(stoppedSounds).toContain('nova:130');
    });

    it('holds player departure until reaching system departure boundary or minimum departure duration', async () => {
        expect(SYSTEM_DEPARTURE_RADIUS).toBe(7_000);
        expect(JUMP_DEPARTURE_MS).toBe(3_200);
        expect(JUMP_MIN_DEPARTURE_MS).toBe(2_200);

        const world = new World('player-departure-boundary-test');
        const gameData = new MockGameData();
        gameData.data.System.map.set('nova:source', {
            ...getDefaultSystemData(),
            id: 'nova:source',
            position: [0, 0],
            links: ['nova:dest'],
        });
        gameData.data.System.map.set('nova:dest', {
            ...getDefaultSystemData(),
            id: 'nova:dest',
            position: [1000, 0],
            links: ['nova:source'],
        });
        await gameData.data.System.get('nova:source');
        await gameData.data.System.get('nova:dest');
        world.resources.set(GameDataResource, gameData);
        world.resources.set(TimeResource, { time: 0, delta_s: 0.1, delta_ms: 100, frame: 0 });

        const player = new Entity('player')
            .addComponent(PlayerShipSelector, undefined)
            .addComponent(MovementStateComponent, {
                position: new Position(0, 0),
                velocity: new Vector(0, 0),
                rotation: new Angle(0),
                turning: 0,
                turnBack: false,
                accelerating: 0,
            })
            .addComponent(MovementPhysicsComponent, {
                acceleration: 100,
                maxVelocity: 300,
                turnRate: 3,
                movementType: MovementType.INERTIAL,
            })
            .addComponent(JumpRouteComponent, { route: ['nova:dest'] })
            .addComponent(JumpStateComponent, {
                from: 'nova:source',
                to: 'nova:dest',
                phase: 'departing',
                phaseStartedAt: 0,
                transitionAt: JUMP_DEPARTURE_MS,
                requiresAdjacency: false,
                createdAt: 0,
            });
        world.entities.set('player', player);

        world.addSystem(JumpLifecycleSystem);

        let soundsEmitted: string[] = [];
        world.events.get(SoundEvent).subscribe(e => {
            soundsEmitted.push(e.id);
        });

        // Step 1: In the middle of the system, elapsed = 500ms (< JUMP_MIN_DEPARTURE_MS),
        // position still inside system (e.g. 500, 0). Ship should NOT be removed!
        world.resources.get(TimeResource)!.time = 500;
        player.components.get(MovementStateComponent)!.position = new Position(500, 0);
        world.step();

        // Player must still exist in current system!
        expect(world.entities.has('player')).toBeTrue();
        // Departure should not have emitted arrival sound nova:130
        expect(soundsEmitted).not.toContain('nova:130');

        // Step 2: Ship crosses SYSTEM_DEPARTURE_RADIUS after minimum departure duration
        world.resources.get(TimeResource)!.time = 2_500;
        player.components.get(MovementStateComponent)!.position = new Position(SYSTEM_DEPARTURE_RADIUS + 100, 0);
        world.step();

        // Now that ship is past SYSTEM_DEPARTURE_RADIUS and minimum duration elapsed, it transfers!
        expect(world.entities.has('player')).toBeFalse();
    });

    it('ignores non-ship entities on InitiateJumpEvent and scopes player jump initiation to the player', async () => {
        const world = await npcJumpWorld();
        const sourceSystem = {
            ...getDefaultSystemData(),
            id: 'nova:source',
            name: 'Source',
            links: ['nova:next'],
        };
        const nextSystem = {
            ...getDefaultSystemData(),
            id: 'nova:next',
            name: 'Next',
            links: ['nova:source'],
        };
        world.resources.set(GameDataResource, {
            data: {
                System: {
                    getCached: (id: string) => id === 'nova:source' ? sourceSystem : id === 'nova:next' ? nextSystem : undefined,
                    get: async (id: string) => id === 'nova:source' ? sourceSystem : nextSystem,
                },
            },
        } as never);
        const nonShip = new Entity('planet-like')
            .addComponent(MovementStateComponent, npcMovementAt(0, 0));
        const bystanderNpc = npcJumpEntity(500, 0);
        const player = new Entity('player')
            .addComponent(ShipComponent, { id: 'nova:128' })
            .addComponent(PlayerShipSelector, undefined)
            .addComponent(JumpRouteComponent, { route: ['nova:next'] })
            .addComponent(MovementStateComponent, npcMovementAt(JUMP_MIN_DISTANCE + 200, 0))
            .addComponent(MovementPhysicsComponent, NPC_PHYSICS);

        world.entities.set('planet-like', nonShip);
        world.entities.set('bystander', bystanderNpc);
        world.entities.set('player', player);

        // Non-ship entity must never receive JumpStateComponent even if targeted directly.
        world.emitNow(InitiateJumpEvent, { to: 'nova:next' }, ['planet-like']);
        expect(nonShip.components.has(JumpStateComponent)).toBeFalse();

        // Triggering player hyperjump must NOT cause bystander NPCs or non-ships to jump.
        const control = new Map<string, 'start'>([['hyperjump', 'start']]);
        world.emitNow(ControlStateEvent, control as unknown as Map<never, never>, ['player']);
        world.step();

        expect(player.components.get(JumpStateComponent)?.to).toBe('nova:next');
        expect(bystanderNpc.components.has(JumpStateComponent)).toBeFalse();
        expect(nonShip.components.has(JumpStateComponent)).toBeFalse();
    });

    it('skips braking delay for Vell-os / inertialess ships and preserves forward momentum into spooling', async () => {
        expect(usesFastDriftJump({ movementType: MovementType.INERTIALESS }, 'nova:128')).toBeTrue();
        expect(usesFastDriftJump({ movementType: MovementType.INERTIAL }, 'nova:174')).toBeTrue();
        expect(usesFastDriftJump({ movementType: MovementType.INERTIAL }, 'nova:128')).toBeFalse();

        const world = new World('vellos-fast-jump-test');
        const sysA = { ...getDefaultSystemData(), id: 'nova:a', position: [0, 0] as [number, number], links: ['nova:b'] };
        const sysB = { ...getDefaultSystemData(), id: 'nova:b', position: [200, 0] as [number, number], links: ['nova:a'] };
        world.resources.set(PlatformResource, 'browser');
        world.resources.set(SystemIdResource, 'nova:a');
        world.resources.set(TimeResource, { time: 1_000, delta_s: 0.016, delta_ms: 16, frame: 1 });
        world.resources.set(GameDataResource, {
            data: {
                System: {
                    getCached: (id: string) => id === 'nova:a' ? sysA : id === 'nova:b' ? sysB : undefined,
                    get: async (id: string) => id === 'nova:a' ? sysA : sysB,
                },
            },
        } as never);
        await world.addPlugin(DeltaPlugin);
        await world.addPlugin(JumpPlugin);

        const sounds: string[] = [];
        world.events.get(SoundEvent).subscribe(e => {
            if (e.id && !e.stop) sounds.push(e.id);
        });

        const movement: MovementState = {
            position: new Position(JUMP_MIN_DISTANCE + 300, 0),
            velocity: new Vector(180, 0),
            rotation: new Angle(Math.PI / 2),
            turning: 0,
            turnBack: false,
            accelerating: 1,
        };
        const player = new Entity('vellos-arrow')
            .addComponent(ShipComponent, { id: 'nova:174' })
            .addComponent(PlayerShipSelector, undefined)
            .addComponent(JumpRouteComponent, { route: ['nova:b'] })
            .addComponent(MovementStateComponent, movement)
            .addComponent(MovementPhysicsComponent, {
                acceleration: 195,
                maxVelocity: 127.5,
                turnRate: 3,
                movementType: MovementType.INERTIALESS,
            });
        world.entities.set('vellos-arrow', player);

        world.emitNow(
            ControlStateEvent,
            new Map<string, 'start'>([['hyperjump', 'start']]) as unknown as Map<never, never>,
            ['vellos-arrow'],
        );

        const state = player.components.get(JumpStateComponent);
        expect(state?.phase).toBe('spooling');
        expect(state?.fastJump).toBeTrue();
        expect(state?.transitionAt).toBe(1_000 + FAST_JUMP_SPOOL_MS);
        expect(sounds).toContain('nova:128');

        // Stepping spooling keeps forward momentum instead of slamming to zero velocity.
        world.step();
        expect(movement.velocity.length).toBeGreaterThanOrEqual(120);
    });

    it('lets players immediately reorient during arrival and chains straight into the next hop while holding J', async () => {
        const world = new World('hold-j-chain-jump-test');
        const time = { time: 5_000, delta_s: 0.05, delta_ms: 50, frame: 1 };
        const controlState = new Map<string, boolean | 'start'>([['hyperjump', true]]);
        const sysA = { ...getDefaultSystemData(), id: 'nova:a', position: [0, 0] as [number, number], links: ['nova:b'] };
        const sysB = { ...getDefaultSystemData(), id: 'nova:b', position: [100, 0] as [number, number], links: ['nova:a', 'nova:c'] };
        const sysC = { ...getDefaultSystemData(), id: 'nova:c', position: [200, 50] as [number, number], links: ['nova:b'] };
        const map = new Map([['nova:a', sysA], ['nova:b', sysB], ['nova:c', sysC]]);
        world.resources.set(PlatformResource, 'browser');
        world.resources.set(SystemIdResource, 'nova:b');
        world.resources.set(TimeResource, time);
        world.resources.set(ControlStateResource, controlState as never);
        world.resources.set(GameDataResource, {
            data: {
                System: {
                    getCached: (id: string) => map.get(id),
                    get: async (id: string) => map.get(id)!,
                },
            },
        } as never);
        await world.addPlugin(DeltaPlugin);
        await world.addPlugin(JumpPlugin);

        const movement: MovementState = {
            position: new Position(-1_400, 0),
            velocity: new Vector(300, 0),
            rotation: new Angle(Math.PI / 2), // East
            turning: 1,
            turnBack: false,
            accelerating: 0,
        };
        const physics: MovementPhysics = {
            acceleration: 200,
            maxVelocity: 180,
            turnRate: 4,
            movementType: MovementType.INERTIALESS,
        };
        const player = new Entity('vellos-dart')
            .addComponent(ShipComponent, { id: 'nova:173' })
            .addComponent(PlayerShipSelector, undefined)
            .addComponent(JumpRouteComponent, { route: ['nova:c'] })
            .addComponent(MovementStateComponent, movement)
            .addComponent(MovementPhysicsComponent, physics)
            .addComponent(JumpStateComponent, {
                from: 'nova:a',
                to: 'nova:b',
                phase: 'arriving',
                phaseStartedAt: 5_000,
                transitionAt: 5_000 + FAST_JUMP_ARRIVAL_MS,
                requiresAdjacency: true,
                fastJump: true,
                arrivalSoundPending: true,
            });
        world.entities.set('vellos-dart', player);

        // Mid-arrival: player turns South -> JumpLifecycleSystem must NOT lock rotation back to East!
        movement.rotation = new Angle(Math.PI);
        time.time = 5_200;
        world.step();
        expect(player.components.get(JumpStateComponent)?.phase).toBe('arriving');
        expect(Math.abs(movement.rotation.angle)).toBeCloseTo(Math.PI, 4);
        // Inertialess ship carves along its new heading (South -> positive y velocity) immediately!
        expect(movement.velocity.y).toBeGreaterThan(100);

        // Finish arrival while still holding J -> immediately chain-jumps into nova:c without braking!
        time.time = 5_000 + FAST_JUMP_ARRIVAL_MS;
        world.step();
        const chained = player.components.get(JumpStateComponent);
        expect(chained?.phase).toBe('spooling');
        expect(chained?.from).toBe('nova:b');
        expect(chained?.to).toBe('nova:c');
        expect(chained?.fastJump).toBeTrue();
    });
});
