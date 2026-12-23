import 'jasmine';
import { Angle } from 'nova_ecs/datatypes/angle';
import { Position } from 'nova_ecs/datatypes/position';
import { Vector } from 'nova_ecs/datatypes/vector';
import { Entity } from 'nova_ecs/entity';
import { DeltaPlugin } from 'nova_ecs/plugins/delta_plugin';
import {
    MovementPhysicsComponent,
    MovementPlugin,
    MovementStateComponent,
    MovementType,
} from 'nova_ecs/plugins/movement_plugin';
import { MultiplayerData } from 'nova_ecs/plugins/multiplayer_plugin';
import { TimeResource } from 'nova_ecs/plugins/time_plugin';
import { World } from 'nova_ecs/world';
import {
    BOARDING_MAX_RELATIVE_SPEED,
    BOARDING_STANDOFF,
    BOARDING_TRANSFER_RANGE,
    BoardingInventory,
    BoardingInventoryComponent,
    BoardingNoticeComponent,
    BoardingOutcomeEvent,
    BoardingRequestComponent,
    BoardingStateComponent,
    bootyCommodities,
    initialNpcInventory,
    isNpcCaptureTarget,
    NpcHulkCapturedEvent,
    PlayerBoardingInputSystem,
    PlayerBoardingSystem,
    PirateBoarderComponent,
    PirateBoardingSystem,
    plundersDisabledShips,
    plunderShip,
} from './boarding_plugin';
import { ConquestBotComponent } from './conquest_config';
import { ControlStateEvent } from './control_state_event';
import { DisabledComponent } from './death_plugin';
import { DisabledLifecycleComponent, DisabledSuppressionSystem } from './disabled_plugin';
import { ArmorComponent, ShieldComponent } from './health_plugin';
import { GovtComponent, MissionShipComponent, NpcAIComponent } from './npc_components';
import { GovernmentData, GovernmentRelationResource, GovernmentRelationStore } from './govt_relations';
import { ION_FACTOR, IsIonizedComponent } from './ionization_plugin';
import { createProvocationState, ProvocationResource, recordPersonalProvocation } from './npc_hostility';
import { PersComponent } from './pers_components';
import {
    allocateCargo,
    createInitialPlayerState,
    PlayerStateComponent,
} from './player_state';
import { PlatformResource } from './platform_plugin';
import { PlayerShipSelector } from './player_ship_plugin';
import { Stat } from './stat';
import { TargetComponent } from './target_component';
import { ShipComponent, ShipDataComponent, ShipPhysicsComponent } from './ship_plugin';
import { getDefaultGovtData } from 'novadatainterface/GovtData';
import { getDefaultShipData } from 'novadatainterface/ShipData';
import { WeaponsStateComponent } from './weapons_state';
import { DerelictComponent } from './derelict_plugin';
import { DestructionStartedComponent } from './destruction_state';

function movementAt(
    position: Position,
    velocity = new Vector(0, 0),
    rotation = new Angle(0),
) {
    return {
        accelerating: 0,
        position,
        rotation,
        turnBack: false,
        turning: 0,
        velocity,
    };
}

async function makeWorld() {
    const world = new World('boarding-test');
    world.resources.set(TimeResource, {
        time: 0,
        delta_ms: 1_000 / 60,
        delta_s: 1 / 60,
        frame: 0,
    });
    world.resources.set(PlatformResource, 'node');
    await world.addPlugin(DeltaPlugin);
    await world.addPlugin(MovementPlugin);
    world.addSystem(PirateBoardingSystem);
    return world;
}

function pirateAt(position: Position, target: string) {
    const inventory: BoardingInventory = {
        cargoCapacity: 20,
        credits: 0,
        holds: [],
    };
    return new Entity('pirate')
        .addComponent(NpcAIComponent, undefined)
        .addComponent(PirateBoarderComponent, { enabled: true })
        .addComponent(BoardingStateComponent, { boarded: [] })
        .addComponent(BoardingInventoryComponent, inventory)
        .addComponent(TargetComponent, { target })
        .addComponent(MultiplayerData, { owner: 'server' })
        .addComponent(MovementStateComponent, movementAt(
            position, new Vector(0, 0), new Angle(Math.PI / 2)))
        .addComponent(MovementPhysicsComponent, {
            acceleration: 100,
            maxVelocity: 160,
            movementType: MovementType.INERTIAL,
            turnRate: 3,
        })
        .addComponent(ArmorComponent, new Stat({
            current: 100,
            max: 100,
            recharge: 0,
        }))
        .addComponent(WeaponsStateComponent, new Map([
            ['laser', { count: 1, firing: true, target }],
        ]));
}

describe('pirate boarding', () => {
    it('flies alongside a drifting disabled player before plundering', async () => {
        const world = await makeWorld();
        const playerState = createInitialPlayerState();
        playerState.credits = 100;
        playerState.cargoCapacity = 20;
        allocateCargo(playerState, {
            commodity: 'Food',
            tons: 8,
            isMissionCargo: false,
        });
        allocateCargo(playerState, {
            commodity: 'mission:rescue',
            tons: 2,
            isMissionCargo: true,
        });
        const victim = new Entity('victim')
            .addComponent(DisabledComponent, true)
            .addComponent(PlayerStateComponent, playerState)
            .addComponent(MovementStateComponent, movementAt(
                new Position(1_200, 0), new Vector(8, 0)))
            .addComponent(ArmorComponent, new Stat({
                current: 20,
                max: 100,
                recharge: 0,
            }));
        const pirate = pirateAt(new Position(0, 0), 'victim');
        world.entities.set('victim', victim);
        world.entities.set('pirate', pirate);

        let steps = 0;
        while (!pirate.components.get(BoardingStateComponent)!
            .boarded.includes('victim') && steps < 2_400) {
            world.step();
            steps++;
        }

        expect(steps).toBeLessThan(2_400);
        const pirateMovement =
            pirate.components.get(MovementStateComponent)!;
        const victimMovement =
            victim.components.get(MovementStateComponent)!;
        expect(victimMovement.position.subtract(pirateMovement.position).length)
            .toBeLessThanOrEqual(BOARDING_TRANSFER_RANGE);
        expect(victimMovement.velocity.subtract(pirateMovement.velocity).length)
            .toBeLessThanOrEqual(BOARDING_MAX_RELATIVE_SPEED);

        const playerAfter = victim.components.get(PlayerStateComponent)!;
        expect(playerAfter.credits).toBe(75);
        expect(playerAfter.holds.find(hold => hold.commodity === 'Food'))
            .toBeUndefined();
        expect(playerAfter.holds.find(
            hold => hold.commodity === 'mission:rescue')?.tons).toBe(2);
        const pirateInventory =
            pirate.components.get(BoardingInventoryComponent)!;
        expect(pirateInventory.credits).toBe(25);
        expect(pirateInventory.holds).toEqual([{
            commodity: 'Food',
            tons: 8,
            isMissionCargo: false,
        }]);
        expect(pirate.components.get(WeaponsStateComponent)!.get('laser')!
            .firing).toBeFalse();
        expect(pirate.components.get(TargetComponent)!.target).toBeUndefined();
        expect(pirateMovement.accelerating).toBe(1);
    });

    it('moves NPC cargo and credits without taking mission cargo', () => {
        const boarder: BoardingInventory = {
            cargoCapacity: 5,
            credits: 10,
            holds: [],
        };
        const victim: BoardingInventory = {
            cargoCapacity: 20,
            credits: 80,
            holds: [
                { commodity: 'Metal', tons: 7, isMissionCargo: false },
                { commodity: 'mission:aid', tons: 3, isMissionCargo: true },
            ],
        };

        expect(plunderShip(boarder, undefined, victim))
            .toEqual({ cargo: 5, credits: 20 });
        expect(boarder).toEqual({
            cargoCapacity: 5,
            credits: 30,
            holds: [
                { commodity: 'Metal', tons: 5, isMissionCargo: false },
            ],
        });
        expect(victim).toEqual({
            cargoCapacity: 20,
            credits: 60,
            holds: [
                { commodity: 'Metal', tons: 2, isMissionCargo: false },
                { commodity: 'mission:aid', tons: 3, isMissionCargo: true },
            ],
        });
    });

    it('recognises plunderers by the retail flag, not by name', () => {
        // Retail's Marauder government carries 0xf293 and boards, while it
        // never says "pirate"; the Federation's 0xe2b0 lacks the bit.
        expect(plundersDisabledShips({ flags: 0xf293 })).toBeTrue();
        expect(plundersDisabledShips({ flags: 0xf2b3 })).toBeTrue();
        expect(plundersDisabledShips({ flags: 0xe2b0 })).toBeFalse();
        expect(plundersDisabledShips({ flags: undefined })).toBeFalse();
    });

    it('derives cargo and money eligibility from the spawning düde flags',
        () => {
            expect(bootyCommodities(0x7f)).toEqual([
                'Food',
                'Industrial Goods',
                'Medical Supplies',
                'Luxury Goods',
                'Metal',
                'Equipment',
            ]);
            expect(initialNpcInventory(
                { cargoCapacity: 20, cost: 100_000 }, 0x40))
                .toEqual({ cargoCapacity: 20, credits: 100, holds: [] });
            expect(initialNpcInventory(
                { cargoCapacity: 12, cost: 100_000 }, 0x3f).holds
                .map(hold => hold.commodity))
                .toEqual(bootyCommodities(0x3f));
            expect(initialNpcInventory(
                { cargoCapacity: 20, cost: 100_000 }, 0))
                .toEqual({ cargoCapacity: 20, credits: 0, holds: [] });
        });

    it('boards a disabled target from the player board control', () => {
        const world = new World('player-boarding-test');
        world.resources.set(PlatformResource, 'browser');
        world.resources.set(TimeResource, {
            time: 0,
            delta_ms: 1_000 / 60,
            delta_s: 1 / 60,
            frame: 0,
        });
        world.addSystem(PlayerBoardingInputSystem);

        const playerState = createInitialPlayerState();
        playerState.credits = 100;
        playerState.cargoCapacity = 20;
        const player = new Entity('player')
            .addComponent(PlayerShipSelector, undefined)
            .addComponent(PlayerStateComponent, playerState)
            .addComponent(TargetComponent, { target: 'victim' })
            .addComponent(MultiplayerData, { owner: 'player' })
            .addComponent(MovementStateComponent, movementAt(
                new Position(0, 0)));
        const victimInventory: BoardingInventory = {
            cargoCapacity: 20,
            credits: 100,
            holds: [{
                commodity: 'Food',
                tons: 8,
                isMissionCargo: false,
            }],
        };
        const victim = new Entity('victim')
            .addComponent(DisabledComponent, true)
            .addComponent(MovementStateComponent, movementAt(
                new Position(BOARDING_STANDOFF, 0)))
            .addComponent(BoardingInventoryComponent, victimInventory)
            .addComponent(ArmorComponent, new Stat({
                current: 20,
                max: 100,
                recharge: 0,
            }));
        world.entities.set('player', player);
        world.entities.set('victim', victim);

        world.emitNow(ControlStateEvent, new Map([
            ['board', 'start'],
        ]));
        expect(player.components.get(BoardingRequestComponent))
            .toEqual({ target: 'victim', sequence: 1 });

        world.resources.set(PlatformResource, 'node');
        world.addSystem(PlayerBoardingSystem);
        let outcome: unknown;
        world.events.get(BoardingOutcomeEvent).subscribe(value => {
            outcome = value;
        });
        world.step();

        expect(outcome).toEqual({
            boarder: 'player',
            target: 'victim',
            sequence: 1,
            cargo: 8,
            credits: 25,
        });
        expect(playerState.credits).toBe(125);
        expect(playerState.holds).toEqual([{
            commodity: 'Food',
            tons: 8,
            isMissionCargo: false,
        }]);
        expect(victimInventory.holds).toEqual([]);
        expect(player.components.get(BoardingStateComponent))
            .toEqual({ boarded: ['victim'] });
        expect(player.components.has(BoardingRequestComponent)).toBeFalse();
    });

    it('captures a disabled NPC ship into player escorts when boarded', () => {
        const world = new World('player-capture-test');
        world.resources.set(PlatformResource, 'node');
        world.resources.set(TimeResource, {
            time: 0,
            delta_ms: 1_000 / 60,
            delta_s: 1 / 60,
            frame: 0,
        });

        const playerState = createInitialPlayerState();
        playerState.credits = 100;
        playerState.cargoCapacity = 20;
        playerState.kills = 50;
        const player = new Entity('player')
            .addComponent(PlayerShipSelector, undefined)
            .addComponent(PlayerStateComponent, playerState)
            .addComponent(MultiplayerData, { owner: 'player' })
            .addComponent(MovementStateComponent, movementAt(new Position(0, 0)))
            .addComponent(BoardingRequestComponent, { target: 'victim', sequence: 1, action: 'capture' });

        const shipData = {
            ...getDefaultShipData(),
            id: 'nova:130',
            name: 'Kestrel',
            crew: 5,
            cost: 200_000,
            onCapture: 'b8888',
        };

        const victim = new Entity('victim')
            .addComponent(DisabledComponent, true)
            .addComponent(MovementStateComponent, movementAt(new Position(BOARDING_STANDOFF, 0)))
            .addComponent(ShipComponent, { id: 'nova:130' })
            .addComponent(ShipDataComponent, shipData)
            .addComponent(ArmorComponent, new Stat({ current: 20, max: 100, recharge: 0 }));

        world.entities.set('player', player);
        world.entities.set('victim', victim);
        world.addSystem(PlayerBoardingSystem);

        let outcome: any;
        world.events.get(BoardingOutcomeEvent).subscribe(value => {
            outcome = value;
        });
        spyOn(Math, 'random').and.returnValue(0.1);
        world.step();

        expect(outcome.target).toBe('victim');
        expect(outcome.capturedShip).toBe('Kestrel');
        expect(playerState.escorts?.length).toBe(1);
        // shïp OnCapture (retail: every capturable hull sets b8888).
        expect(player.components.get(PlayerStateComponent)?.missionBits[8888]).toBeTrue();
        expect(playerState.escorts?.[0].shipId).toBe('nova:130');
        expect(world.entities.has('victim')).toBeFalse();
        expect(player.components.get(BoardingNoticeComponent)?.text)
            .toBe('Captured Kestrel into escort fleet!');
    });

    it('reports resisted when capture roll fails', () => {
        const world = new World('player-capture-resist-test');
        world.resources.set(PlatformResource, 'node');
        world.resources.set(TimeResource, {
            time: 0,
            delta_ms: 1_000 / 60,
            delta_s: 1 / 60,
            frame: 0,
        });

        const playerState = createInitialPlayerState();
        const player = new Entity('player')
            .addComponent(PlayerShipSelector, undefined)
            .addComponent(PlayerStateComponent, playerState)
            .addComponent(MultiplayerData, { owner: 'player' })
            .addComponent(MovementStateComponent, movementAt(new Position(0, 0)))
            .addComponent(BoardingRequestComponent, { target: 'victim', sequence: 1, action: 'capture' });

        const shipData = {
            ...getDefaultShipData(),
            id: 'nova:130',
            name: 'Kestrel',
            crew: 50,
            cost: 200_000,
        };

        const victim = new Entity('victim')
            .addComponent(DisabledComponent, true)
            .addComponent(MovementStateComponent, movementAt(new Position(BOARDING_STANDOFF, 0)))
            .addComponent(ShipComponent, { id: 'nova:130' })
            .addComponent(ShipDataComponent, shipData)
            .addComponent(ArmorComponent, new Stat({ current: 20, max: 100, recharge: 0 }));

        world.entities.set('player', player);
        world.entities.set('victim', victim);
        world.addSystem(PlayerBoardingSystem);

        let outcome: any;
        world.events.get(BoardingOutcomeEvent).subscribe(value => {
            outcome = value;
        });

        spyOn(Math, 'random').and.returnValue(0.99);
        world.step();

        expect(outcome.target).toBe('victim');
        expect(outcome.resisted).toBeTrue();
        expect(outcome.capturedShip).toBeUndefined();
        expect(playerState.escorts?.length ?? 0).toBe(0);
        expect(world.entities.has('victim')).toBeTrue();
        expect(player.components.get(BoardingNoticeComponent)?.text)
            .toBe('Capture failed: Boarding party was repelled!');
    });

    it('notifies player when capture fails because escort fleet is full', () => {
        const world = new World('player-capture-fleet-full-test');
        world.resources.set(PlatformResource, 'node');
        world.resources.set(TimeResource, {
            time: 0,
            delta_ms: 1_000 / 60,
            delta_s: 1 / 60,
            frame: 0,
        });

        const playerState = createInitialPlayerState();
        playerState.escorts = Array(6).fill(null).map((_, i) => ({
            id: `escort-${i}`,
            shipId: 'nova:128',
            dailyPay: 100,
        }));
        const player = new Entity('player')
            .addComponent(PlayerShipSelector, undefined)
            .addComponent(PlayerStateComponent, playerState)
            .addComponent(MultiplayerData, { owner: 'player' })
            .addComponent(MovementStateComponent, movementAt(new Position(0, 0)))
            .addComponent(BoardingRequestComponent, { target: 'victim', sequence: 1, action: 'capture' });

        const shipData = {
            ...getDefaultShipData(),
            id: 'nova:130',
            name: 'Kestrel',
            crew: 5,
            cost: 200_000,
        };

        const victim = new Entity('victim')
            .addComponent(DisabledComponent, true)
            .addComponent(MovementStateComponent, movementAt(new Position(BOARDING_STANDOFF, 0)))
            .addComponent(ShipComponent, { id: 'nova:130' })
            .addComponent(ShipDataComponent, shipData)
            .addComponent(ArmorComponent, new Stat({ current: 20, max: 100, recharge: 0 }));

        world.entities.set('player', player);
        world.entities.set('victim', victim);
        world.addSystem(PlayerBoardingSystem);

        world.step();

        expect(player.components.get(BoardingNoticeComponent)?.text)
            .toBe('Capture failed: Escort fleet is full (6 max).');
        expect(playerState.escorts.length).toBe(6);
        expect(world.entities.has('victim')).toBeTrue();
    });

    it('plunders cargo without capturing when action is plunder', () => {
        const world = new World('player-plunder-action-test');
        world.resources.set(PlatformResource, 'node');
        world.resources.set(TimeResource, {
            time: 0,
            delta_ms: 1_000 / 60,
            delta_s: 1 / 60,
            frame: 0,
        });

        const playerState = createInitialPlayerState();
        playerState.credits = 100;
        playerState.cargoCapacity = 20;
        const player = new Entity('player')
            .addComponent(PlayerShipSelector, undefined)
            .addComponent(PlayerStateComponent, playerState)
            .addComponent(MultiplayerData, { owner: 'player' })
            .addComponent(MovementStateComponent, movementAt(new Position(0, 0)))
            .addComponent(BoardingRequestComponent, { target: 'victim', sequence: 1, action: 'plunder' });

        const victimInventory: BoardingInventory = {
            cargoCapacity: 20,
            credits: 200,
            holds: [{ commodity: 'Metal', tons: 5, isMissionCargo: false }],
        };
        const victim = new Entity('victim')
            .addComponent(DisabledComponent, true)
            .addComponent(MovementStateComponent, movementAt(new Position(BOARDING_STANDOFF, 0)))
            .addComponent(BoardingInventoryComponent, victimInventory)
            .addComponent(ArmorComponent, new Stat({ current: 20, max: 100, recharge: 0 }));

        world.entities.set('player', player);
        world.entities.set('victim', victim);
        world.addSystem(PlayerBoardingSystem);

        let outcome: any;
        world.events.get(BoardingOutcomeEvent).subscribe(value => {
            outcome = value;
        });
        world.step();

        expect(outcome.cargo).toBe(5);
        expect(outcome.credits).toBe(50);
        expect(outcome.capturedShip).toBeUndefined();
        expect(playerState.holds).toEqual([{ commodity: 'Metal', tons: 5, isMissionCargo: false }]);
        expect(world.entities.has('victim')).toBeTrue();
    });

    it('does not plunder or capture when action is leave', () => {
        const world = new World('player-leave-action-test');
        world.resources.set(PlatformResource, 'node');
        world.resources.set(TimeResource, {
            time: 0,
            delta_ms: 1_000 / 60,
            delta_s: 1 / 60,
            frame: 0,
        });

        const playerState = createInitialPlayerState();
        const player = new Entity('player')
            .addComponent(PlayerShipSelector, undefined)
            .addComponent(PlayerStateComponent, playerState)
            .addComponent(MultiplayerData, { owner: 'player' })
            .addComponent(MovementStateComponent, movementAt(new Position(0, 0)))
            .addComponent(BoardingRequestComponent, { target: 'victim', sequence: 1, action: 'leave' });

        const victim = new Entity('victim')
            .addComponent(DisabledComponent, true)
            .addComponent(MovementStateComponent, movementAt(new Position(BOARDING_STANDOFF, 0)))
            .addComponent(ArmorComponent, new Stat({ current: 20, max: 100, recharge: 0 }));

        world.entities.set('player', player);
        world.entities.set('victim', victim);
        world.addSystem(PlayerBoardingSystem);

        let outcomeCalled = false;
        world.events.get(BoardingOutcomeEvent).subscribe(() => {
            outcomeCalled = true;
        });
        world.step();

        expect(outcomeCalled).toBeFalse();
        expect(world.entities.has('victim')).toBeTrue();
    });

    it('allows capturing a vessel that was previously plundered', () => {
        const world = new World('capture-plundered-test');
        world.resources.set(PlatformResource, 'node');
        world.resources.set(TimeResource, {
            time: 0,
            delta_ms: 1_000 / 60,
            delta_s: 1 / 60,
            frame: 0,
        });

        const playerState = createInitialPlayerState();
        const player = new Entity('player')
            .addComponent(PlayerShipSelector, undefined)
            .addComponent(PlayerStateComponent, playerState)
            .addComponent(MultiplayerData, { owner: 'player' })
            .addComponent(MovementStateComponent, movementAt(new Position(0, 0)))
            .addComponent(BoardingStateComponent, { boarded: ['victim'] })
            .addComponent(BoardingRequestComponent, { target: 'victim', sequence: 2, action: 'capture' });

        const shipData = {
            ...getDefaultShipData(),
            id: 'nova:130',
            name: 'Kestrel',
            crew: 5,
            cost: 100_000,
        };

        const victim = new Entity('victim')
            .addComponent(DisabledComponent, true)
            .addComponent(MovementStateComponent, movementAt(new Position(BOARDING_STANDOFF, 0)))
            .addComponent(ShipComponent, { id: 'nova:130' })
            .addComponent(ShipDataComponent, shipData)
            .addComponent(ArmorComponent, new Stat({ current: 20, max: 100, recharge: 0 }));

        world.entities.set('player', player);
        world.entities.set('victim', victim);
        world.addSystem(PlayerBoardingSystem);

        let outcome: any;
        world.events.get(BoardingOutcomeEvent).subscribe(value => {
            outcome = value;
        });
        spyOn(Math, 'random').and.returnValue(0.1);
        world.step();

        expect(outcome.target).toBe('victim');
        expect(outcome.capturedShip).toBe('Kestrel');
        expect(playerState.escorts?.length).toBe(1);
        expect(world.entities.has('victim')).toBeFalse();
    });

    it('triggers core breach and self-destruct when derelict salvage capture fails', () => {
        const world = new World('derelict-self-destruct-test');
        world.resources.set(PlatformResource, 'node');
        world.resources.set(TimeResource, {
            time: 1000,
            delta_ms: 1_000 / 60,
            delta_s: 1 / 60,
            frame: 0,
        });

        const playerState = createInitialPlayerState();
        const player = new Entity('player')
            .addComponent(PlayerShipSelector, undefined)
            .addComponent(PlayerStateComponent, playerState)
            .addComponent(MultiplayerData, { owner: 'player' })
            .addComponent(MovementStateComponent, movementAt(new Position(0, 0)))
            .addComponent(BoardingRequestComponent, { target: 'derelict', sequence: 1, action: 'capture' });

        const shipData = {
            ...getDefaultShipData(),
            id: 'nova:129',
            name: 'Viper',
            crew: 0,
            cost: 60_000,
        };

        const derelict = new Entity('derelict')
            .addComponent(DisabledComponent, true)
            .addComponent(MovementStateComponent, movementAt(new Position(BOARDING_STANDOFF, 0)))
            .addComponent(ShipComponent, { id: 'nova:129' })
            .addComponent(ShipDataComponent, shipData)
            .addComponent(DerelictComponent, { derelictId: 'd-1', shipId: 'nova:129', salvageCredits: 10000 })
            .addComponent(ArmorComponent, new Stat({ current: 20, max: 100, recharge: 0 }));

        world.entities.set('player', player);
        world.entities.set('derelict', derelict);
        world.addSystem(PlayerBoardingSystem);

        let outcome: any;
        world.events.get(BoardingOutcomeEvent).subscribe(value => {
            outcome = value;
        });
        spyOn(Math, 'random').and.returnValue(0.99); // Force failure on derelict capture
        world.step();

        expect(outcome.target).toBe('derelict');
        expect(outcome.selfDestruct).toBeTrue();
        expect(derelict.components.get(DestructionStartedComponent)).toBeTrue();
        expect(player.components.get(BoardingNoticeComponent)?.text)
            .toBe('Derelict salvage failed: Core breach and self-destruct triggered!');
    });

    it('takes over a captured vessel as new flagship and reassigns old ship to escorts', () => {
        const world = new World('commandeer-ship-test');
        world.resources.set(PlatformResource, 'node');
        world.resources.set(TimeResource, {
            time: 0,
            delta_ms: 1_000 / 60,
            delta_s: 1 / 60,
            frame: 0,
        });

        const playerState = createInitialPlayerState();
        playerState.shipId = 'nova:128'; // Initial Shuttle
        const player = new Entity('player')
            .addComponent(PlayerShipSelector, undefined)
            .addComponent(PlayerStateComponent, playerState)
            .addComponent(ShipComponent, { id: 'nova:128' })
            .addComponent(MultiplayerData, { owner: 'player' })
            .addComponent(MovementStateComponent, movementAt(new Position(0, 0)))
            .addComponent(BoardingRequestComponent, { target: 'victim', sequence: 1, action: 'commandeer' });

        const shipData = {
            ...getDefaultShipData(),
            id: 'nova:130',
            name: 'Kestrel',
            crew: 5,
            cost: 200_000,
            onCapture: 'b8888',
        };

        const victim = new Entity('victim')
            .addComponent(DisabledComponent, true)
            .addComponent(MovementStateComponent, movementAt(new Position(BOARDING_STANDOFF, 0)))
            .addComponent(ShipComponent, { id: 'nova:130' })
            .addComponent(ShipDataComponent, shipData)
            .addComponent(ArmorComponent, new Stat({ current: 20, max: 100, recharge: 0 }));

        world.entities.set('player', player);
        world.entities.set('victim', victim);
        world.addSystem(PlayerBoardingSystem);

        let outcome: any;
        world.events.get(BoardingOutcomeEvent).subscribe(value => {
            outcome = value;
        });
        spyOn(Math, 'random').and.returnValue(0.1);
        world.step();

        expect(outcome.target).toBe('victim');
        expect(outcome.commandeered).toBeTrue();
        expect(player.components.get(PlayerStateComponent)?.missionBits[8888]).toBeTrue();
        expect(outcome.capturedShip).toBe('Kestrel');
        // Player's new flagship is the captured Kestrel!
        expect(playerState.shipId).toBe('nova:130');
        expect(player.components.get(ShipComponent)?.id).toBe('nova:130');
        // Player's old Shuttle is reassigned as an escort contract
        expect(playerState.escorts?.length).toBe(1);
        expect(playerState.escorts?.[0].shipId).toBe('nova:128');
        expect(world.entities.has('victim')).toBeFalse();
    });

    it('lets 0x1000 warships capture natural disabled traders and clears locks (npcboard2)', async () => {
        const world = await makeWorld();
        const boarder = pirateAt(new Position(0, 0), 'trader')
            .addComponent(GovtComponent, { id: 176 })
            .addComponent(ShipDataComponent, {
                ...getDefaultShipData(), id: 'nova:140', crew: 20,
            });
        const traderArmor = new Stat({ current: 20, max: 100, recharge: 0 });
        const traderShield = new Stat({ current: 45, max: 100, recharge: 5 });
        const trader = new Entity('trader')
            .addComponent(NpcAIComponent, undefined)
            .addComponent(GovtComponent, { id: 128 })
            .addComponent(DisabledComponent, true)
            .addComponent(DisabledLifecycleComponent, { armorFraction: 0.33, armorCeiling: 20 })
            .addComponent(MovementStateComponent, movementAt(new Position(BOARDING_STANDOFF, 0)))
            .addComponent(ShipDataComponent, {
                ...getDefaultShipData(), id: 'nova:128', inherentAI: 1, crew: 1, flags: 0,
            })
            .addComponent(BoardingInventoryComponent, { cargoCapacity: 20, credits: 100, holds: [] })
            .addComponent(ArmorComponent, traderArmor)
            .addComponent(ShieldComponent, traderShield)
            .addComponent(TargetComponent, { target: 'boarder' });
        const bystander = new Entity('bystander')
            .addComponent(NpcAIComponent, undefined)
            .addComponent(MultiplayerData, { owner: 'server' })
            .addComponent(GovtComponent, { id: 176 })
            .addComponent(TargetComponent, { target: 'trader' })
            .addComponent(WeaponsStateComponent, new Map([
                ['laser', { count: 1, firing: true, target: 'trader' }],
            ]));
        world.entities.set('pirate', boarder);
        world.entities.set('trader', trader);
        world.entities.set('bystander', bystander);

        let capturedEvent: { captor: string; govtId: number } | undefined;
        world.events.get(NpcHulkCapturedEvent).subscribe(evt => {
            capturedEvent = evt;
        });

        spyOn(Math, 'random').and.returnValue(0.01);
        world.step();

        expect(capturedEvent).toEqual({ captor: 'pirate', govtId: 176 });
        expect(trader.components.get(GovtComponent)).toEqual({ id: 176 });
        expect(trader.components.has(DisabledComponent)).toBeFalse();
        expect(trader.components.has(DisabledLifecycleComponent)).toBeFalse();
        expect(traderArmor.current).toBe(34);
        expect(traderShield.current).toBe(0);
        expect(trader.components.get(TargetComponent)?.target).toBeUndefined();
        expect(bystander.components.get(TargetComponent)?.target).toBeUndefined();
        expect(bystander.components.get(WeaponsStateComponent)?.get('laser')?.firing).toBeFalse();
        expect(boarder.components.get(TargetComponent)?.target).toBeUndefined();
    });

    it('leaves a natural trader disabled without plundering when NPC capture fails (npcboard2)', async () => {
        const world = await makeWorld();
        const boarder = pirateAt(new Position(0, 0), 'trader')
            .addComponent(GovtComponent, { id: 176 })
            .addComponent(ShipDataComponent, {
                ...getDefaultShipData(), id: 'nova:140', crew: 2,
            });
        const traderInventory: BoardingInventory = {
            cargoCapacity: 20,
            credits: 200,
            holds: [{ commodity: 'Food', tons: 5, isMissionCargo: false }],
        };
        const trader = new Entity('trader')
            .addComponent(NpcAIComponent, undefined)
            .addComponent(GovtComponent, { id: 128 })
            .addComponent(DisabledComponent, true)
            .addComponent(MovementStateComponent, movementAt(new Position(BOARDING_STANDOFF, 0)))
            .addComponent(ShipDataComponent, {
                ...getDefaultShipData(), id: 'nova:128', inherentAI: 2, crew: 10, flags: 0,
            })
            .addComponent(BoardingInventoryComponent, traderInventory)
            .addComponent(ArmorComponent, new Stat({ current: 20, max: 100, recharge: 0 }));
        world.entities.set('pirate', boarder);
        world.entities.set('trader', trader);

        spyOn(Math, 'random').and.returnValue(0.99);
        world.step();

        expect(trader.components.has(DisabledComponent)).toBeTrue();
        expect(trader.components.get(GovtComponent)).toEqual({ id: 128 });
        expect(boarder.components.get(BoardingStateComponent)?.boarded).toEqual(['trader']);
        // No plunder taken on failed capture (matches upstream npcboard2).
        expect(traderInventory.credits).toBe(200);
        expect(traderInventory.holds[0].tons).toBe(5);
    });

    it('plunders rather than captures mission ships disabled by 0x1000 warships (npcboard2)', async () => {
        const world = await makeWorld();
        const boarder = pirateAt(new Position(0, 0), 'mission-trader')
            .addComponent(GovtComponent, { id: 176 })
            .addComponent(ShipDataComponent, {
                ...getDefaultShipData(), id: 'nova:140', crew: 20,
            });
        const traderInventory: BoardingInventory = {
            cargoCapacity: 20,
            credits: 200,
            holds: [],
        };
        const missionTrader = new Entity('mission-trader')
            .addComponent(NpcAIComponent, undefined)
            .addComponent(MissionShipComponent, { missionUuid: 'm-1' })
            .addComponent(GovtComponent, { id: 128 })
            .addComponent(DisabledComponent, true)
            .addComponent(MovementStateComponent, movementAt(new Position(BOARDING_STANDOFF, 0)))
            .addComponent(ShipDataComponent, {
                ...getDefaultShipData(), id: 'nova:128', inherentAI: 1, crew: 1, flags: 0,
            })
            .addComponent(BoardingInventoryComponent, traderInventory)
            .addComponent(ArmorComponent, new Stat({ current: 20, max: 100, recharge: 0 }));
        world.entities.set('pirate', boarder);
        world.entities.set('mission-trader', missionTrader);

        spyOn(Math, 'random').and.returnValue(0.01);
        world.step();

        expect(missionTrader.components.has(DisabledComponent)).toBeTrue();
        expect(missionTrader.components.get(GovtComponent)).toEqual({ id: 128 });
        expect(traderInventory.credits).toBe(150);
    });

    it('restores MovementPhysicsComponent after DisabledSuppressionSystem on NPC capture', async () => {
        const world = await makeWorld();
        world.addSystem(DisabledSuppressionSystem);
        const shipPhysics = {
            ...getDefaultShipData().physics,
            acceleration: 300,
            speed: 250,
            turnRate: 4,
            inertialess: true,
        };
        const boarder = pirateAt(new Position(0, 0), 'trader')
            .addComponent(GovtComponent, { id: 176 })
            .addComponent(ShipDataComponent, {
                ...getDefaultShipData(), id: 'nova:140', crew: 20,
            });
        const trader = new Entity('trader')
            .addComponent(NpcAIComponent, undefined)
            .addComponent(MultiplayerData, { owner: 'server' })
            .addComponent(GovtComponent, { id: 128 })
            .addComponent(DisabledComponent, true)
            .addComponent(DisabledLifecycleComponent, { armorFraction: 0.33, armorCeiling: 20 })
            .addComponent(MovementStateComponent, movementAt(new Position(BOARDING_STANDOFF, 0)))
            .addComponent(ShipPhysicsComponent, shipPhysics)
            .addComponent(MovementPhysicsComponent, {
                acceleration: 300,
                maxVelocity: 250,
                movementType: MovementType.INERTIALESS,
                turnRate: 4,
            })
            .addComponent(ShipDataComponent, {
                ...getDefaultShipData(), id: 'nova:128', inherentAI: 1, crew: 1, flags: 0,
                physics: shipPhysics,
            })
            .addComponent(BoardingInventoryComponent, { cargoCapacity: 20, credits: 100, holds: [] })
            .addComponent(ArmorComponent, new Stat({ current: 20, max: 100, recharge: 0 }));
        world.entities.set('pirate', boarder);
        world.entities.set('trader', trader);

        // First tick with trader still disabled: DisabledSuppressionSystem zeros physics.
        // Force capture to fail? Easier: start far away so suppression runs while approaching.
        boarder.components.get(MovementStateComponent)!.position = new Position(500, 0);
        world.step();
        expect(trader.components.get(MovementPhysicsComponent)!.acceleration).toBe(0);
        expect(trader.components.get(MovementPhysicsComponent)!.turnRate).toBe(0);
        expect(trader.components.get(MovementPhysicsComponent)!.movementType).toBe(MovementType.INERTIAL);

        // Move boarder into boarding range and capture.
        boarder.components.get(MovementStateComponent)!.position = new Position(0, 0);
        boarder.components.get(MovementStateComponent)!.velocity = new Vector(0, 0);
        spyOn(Math, 'random').and.returnValue(0.01);
        world.step();

        expect(trader.components.has(DisabledComponent)).toBeFalse();
        const restored = trader.components.get(MovementPhysicsComponent)!;
        expect(restored.acceleration).toBe(300);
        expect(restored.turnRate).toBe(4);
        expect(restored.maxVelocity).toBe(250);
        expect(restored.movementType).toBe(MovementType.INERTIALESS);
    });

    it('excludes Conquest bots, named përs characters, and same-govt NPCs from capture', () => {
        const boarderData = { crew: 20 };
        const traderData = { inherentAI: 1, crew: 1 };
        const base = () => new Entity('e')
            .addComponent(NpcAIComponent, undefined)
            .addComponent(GovtComponent, { id: 128 });

        expect(isNpcCaptureTarget(base(), undefined, traderData, undefined, 176, boarderData)).toBeTrue();

        const conquestBot = base().addComponent(ConquestBotComponent, {
            botId: 'b1', faction: 'fed', callsign: 'Bot', homeSystemId: 'nova:128',
            role: 'miner', loadoutTier: 0,
        } as any);
        expect(isNpcCaptureTarget(conquestBot, undefined, traderData, undefined, 176, boarderData)).toBeFalse();

        const pers = base().addComponent(PersComponent, {
            id: 'nova:128', name: 'Captain', flags: 0,
        } as any);
        expect(isNpcCaptureTarget(pers, undefined, traderData, undefined, 176, boarderData)).toBeFalse();

        expect(isNpcCaptureTarget(base(), undefined, traderData, undefined, 128, boarderData)).toBeFalse();
    });

    it('does not mutate player-owned or unrelated hostile entities on NPC capture and cleans provocations', async () => {
        const world = await makeWorld();
        const provocations = createProvocationState();
        world.resources.set(ProvocationResource, provocations);

        const boarder = pirateAt(new Position(0, 0), 'trader')
            .addComponent(GovtComponent, { id: 176 })
            .addComponent(ShipDataComponent, {
                ...getDefaultShipData(), id: 'nova:140', crew: 20,
            });
        const trader = new Entity('trader')
            .addComponent(NpcAIComponent, undefined)
            .addComponent(MultiplayerData, { owner: 'server' })
            .addComponent(GovtComponent, { id: 128 })
            .addComponent(DisabledComponent, true)
            .addComponent(MovementStateComponent, movementAt(new Position(BOARDING_STANDOFF, 0)))
            .addComponent(ShipDataComponent, {
                ...getDefaultShipData(), id: 'nova:128', inherentAI: 1, crew: 1, flags: 0,
            })
            .addComponent(BoardingInventoryComponent, { cargoCapacity: 20, credits: 100, holds: [] })
            .addComponent(ArmorComponent, new Stat({ current: 20, max: 100, recharge: 0 }));

        const sameGovtNpc = new Entity('ally-npc')
            .addComponent(NpcAIComponent, undefined)
            .addComponent(MultiplayerData, { owner: 'server' })
            .addComponent(GovtComponent, { id: 176 })
            .addComponent(TargetComponent, { target: 'trader' })
            .addComponent(WeaponsStateComponent, new Map([
                ['laser', { count: 1, firing: true, target: 'trader' }],
            ]));
        const player = new Entity('human-player')
            .addComponent(PlayerShipSelector, undefined)
            .addComponent(MultiplayerData, { owner: 'player-token' })
            .addComponent(TargetComponent, { target: 'trader' })
            .addComponent(WeaponsStateComponent, new Map([
                ['laser', { count: 1, firing: true, target: 'trader' }],
            ]));
        const thirdPartyHostile = new Entity('third-party')
            .addComponent(NpcAIComponent, undefined)
            .addComponent(MultiplayerData, { owner: 'server' })
            .addComponent(GovtComponent, { id: 200 })
            .addComponent(TargetComponent, { target: 'trader' })
            .addComponent(WeaponsStateComponent, new Map([
                ['laser', { count: 1, firing: true, target: 'trader' }],
            ]));

        recordPersonalProvocation(provocations, 'trader', 'pirate', 1000);
        recordPersonalProvocation(provocations, 'trader', 'ally-npc', 1000);
        recordPersonalProvocation(provocations, 'trader', 'third-party', 1000);
        recordPersonalProvocation(provocations, 'pirate', 'trader', 1000);

        world.entities.set('pirate', boarder);
        world.entities.set('trader', trader);
        world.entities.set('ally-npc', sameGovtNpc);
        world.entities.set('human-player', player);
        world.entities.set('third-party', thirdPartyHostile);

        spyOn(Math, 'random').and.returnValue(0.01);
        world.step();

        // Captor & same-govt NPC cleared; player-owned & unrelated third-party untouched.
        expect(boarder.components.get(TargetComponent)?.target).toBeUndefined();
        expect(sameGovtNpc.components.get(TargetComponent)?.target).toBeUndefined();
        expect(sameGovtNpc.components.get(WeaponsStateComponent)?.get('laser')?.firing).toBeFalse();
        expect(player.components.get(TargetComponent)?.target).toBe('trader');
        expect(player.components.get(WeaponsStateComponent)?.get('laser')?.firing).toBeTrue();
        expect(thirdPartyHostile.components.get(TargetComponent)?.target).toBe('trader');
        expect(thirdPartyHostile.components.get(WeaponsStateComponent)?.get('laser')?.firing).toBeTrue();

        // Stale provocation entries between prize and captor side are removed, third-party kept.
        expect(provocations.personalAttackersByVictim.get('trader')?.has('pirate')).toBeFalse();
        expect(provocations.personalAttackersByVictim.get('trader')?.has('ally-npc')).toBeFalse();
        expect(provocations.personalAttackersByVictim.get('trader')?.has('third-party')).toBeTrue();
        expect(provocations.personalAttackersByVictim.get('pirate')?.has('trader')).toBeFalsy();
    });

    it('uses asymmetric ally relation direction and cleans ally provocations on NPC capture', async () => {
        const world = await makeWorld();
        const provocations = createProvocationState();
        world.resources.set(ProvocationResource, provocations);

        // Class 1: captor (176). Class 2: trueAlly (180). Class 3: oneWay (190).
        // trueAlly allies with captor (176), so trueAlly MUST be cleared.
        // captor allies with oneWay (190), while oneWay does NOT ally with captor,
        // so oneWay MUST NOT be cleared.
        const captorGovt: GovernmentData = {
            ...getDefaultGovtData(),
            id: 'nova:176', name: 'Captor', classes: [1], allies: [3], enemies: [],
            flags: 0x1000,
        };
        const trueAllyGovt: GovernmentData = {
            ...captorGovt, id: 'nova:180', name: 'TrueAlly', classes: [2], allies: [1],
        };
        const oneWayGovt: GovernmentData = {
            ...captorGovt, id: 'nova:190', name: 'OneWay', classes: [3], allies: [],
        };
        const govts = {
            getCached: (id: number) => id === 176 ? captorGovt : id === 180 ? trueAllyGovt : id === 190 ? oneWayGovt : undefined,
        } as unknown as GovernmentRelationStore;
        world.resources.set(GovernmentRelationResource, govts);

        const boarder = pirateAt(new Position(0, 0), 'trader')
            .addComponent(GovtComponent, { id: 176 })
            .addComponent(ShipDataComponent, {
                ...getDefaultShipData(), id: 'nova:140', crew: 20,
            });
        const trader = new Entity('trader')
            .addComponent(NpcAIComponent, undefined)
            .addComponent(MultiplayerData, { owner: 'server' })
            .addComponent(GovtComponent, { id: 128 })
            .addComponent(DisabledComponent, true)
            .addComponent(MovementStateComponent, movementAt(new Position(BOARDING_STANDOFF, 0)))
            .addComponent(ShipDataComponent, {
                ...getDefaultShipData(), id: 'nova:128', inherentAI: 1, crew: 1, flags: 0,
            })
            .addComponent(BoardingInventoryComponent, { cargoCapacity: 20, credits: 100, holds: [] })
            .addComponent(ArmorComponent, new Stat({ current: 20, max: 100, recharge: 0 }));

        const trueAllyNpc = new Entity('true-ally')
            .addComponent(NpcAIComponent, undefined)
            .addComponent(MultiplayerData, { owner: 'server' })
            .addComponent(GovtComponent, { id: 180 })
            .addComponent(TargetComponent, { target: 'trader' })
            .addComponent(WeaponsStateComponent, new Map([
                ['laser', { count: 1, firing: true, target: 'trader' }],
            ]));
        const oneWayNpc = new Entity('one-way')
            .addComponent(NpcAIComponent, undefined)
            .addComponent(MultiplayerData, { owner: 'server' })
            .addComponent(GovtComponent, { id: 190 })
            .addComponent(TargetComponent, { target: 'trader' })
            .addComponent(WeaponsStateComponent, new Map([
                ['laser', { count: 1, firing: true, target: 'trader' }],
            ]));

        recordPersonalProvocation(provocations, 'trader', 'true-ally', 1000);
        recordPersonalProvocation(provocations, 'true-ally', 'trader', 1000);
        recordPersonalProvocation(provocations, 'trader', 'one-way', 1000);
        recordPersonalProvocation(provocations, 'one-way', 'trader', 1000);

        world.entities.set('pirate', boarder);
        world.entities.set('trader', trader);
        world.entities.set('true-ally', trueAllyNpc);
        world.entities.set('one-way', oneWayNpc);

        spyOn(Math, 'random').and.returnValue(0.01);
        world.step();

        expect(trueAllyNpc.components.get(TargetComponent)?.target).toBeUndefined();
        expect(trueAllyNpc.components.get(WeaponsStateComponent)?.get('laser')?.firing).toBeFalse();
        expect(provocations.personalAttackersByVictim.get('trader')?.has('true-ally')).toBeFalse();
        expect(provocations.personalAttackersByVictim.get('true-ally')?.has('trader')).toBeFalsy();

        expect(oneWayNpc.components.get(TargetComponent)?.target).toBe('trader');
        expect(oneWayNpc.components.get(WeaponsStateComponent)?.get('laser')?.firing).toBeTrue();
        expect(provocations.personalAttackersByVictim.get('trader')?.has('one-way')).toBeTrue();
        expect(provocations.personalAttackersByVictim.get('one-way')?.has('trader')).toBeTrue();
    });

    it('preserves ion slowness scaling when restoring MovementPhysicsComponent on an ionized prize', async () => {
        const world = await makeWorld();
        const shipPhysics = {
            ...getDefaultShipData().physics,
            acceleration: 300,
            speed: 250,
            turnRate: 4,
            inertialess: false,
        };
        const boarder = pirateAt(new Position(0, 0), 'trader')
            .addComponent(GovtComponent, { id: 176 })
            .addComponent(ShipDataComponent, {
                ...getDefaultShipData(), id: 'nova:140', crew: 20,
            });
        const trader = new Entity('trader')
            .addComponent(NpcAIComponent, undefined)
            .addComponent(MultiplayerData, { owner: 'server' })
            .addComponent(GovtComponent, { id: 128 })
            .addComponent(DisabledComponent, true)
            .addComponent(IsIonizedComponent, true)
            .addComponent(MovementStateComponent, movementAt(new Position(BOARDING_STANDOFF, 0)))
            .addComponent(ShipPhysicsComponent, shipPhysics)
            .addComponent(MovementPhysicsComponent, {
                acceleration: 0, maxVelocity: 250, movementType: MovementType.INERTIAL, turnRate: 0,
            })
            .addComponent(ShipDataComponent, {
                ...getDefaultShipData(), id: 'nova:128', inherentAI: 1, crew: 1, flags: 0,
                physics: shipPhysics,
            })
            .addComponent(BoardingInventoryComponent, { cargoCapacity: 20, credits: 100, holds: [] })
            .addComponent(ArmorComponent, new Stat({ current: 20, max: 100, recharge: 0 }));
        world.entities.set('pirate', boarder);
        world.entities.set('trader', trader);

        spyOn(Math, 'random').and.returnValue(0.01);
        world.step();

        const restored = trader.components.get(MovementPhysicsComponent)!;
        expect(restored.acceleration).toBeCloseTo(300 * ION_FACTOR, 5);
        expect(restored.maxVelocity).toBeCloseTo(250 * ION_FACTOR, 5);
        expect(restored.turnRate).toBeCloseTo(4 * ION_FACTOR, 5);
    });
});