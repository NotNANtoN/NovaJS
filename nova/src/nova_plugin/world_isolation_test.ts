import 'jasmine';
import { applyPatches, cloneValue, diffValues, type Patch } from 'nova_ecs/patch';
import { getDefaultPlanetData } from 'novadatainterface/PlanetData';
import { getDefaultShipData } from 'novadatainterface/ShipData';
import { getDefaultSystemData } from 'novadatainterface/SystemData';
import { getDefaultProjectileWeaponData } from 'novadatainterface/WeaponData';
import { MockGameData } from 'novadatainterface/MockGameData';
import { Entity } from 'nova_ecs/entity';
import { Angle } from 'nova_ecs/datatypes/angle';
import { Position } from 'nova_ecs/datatypes/position';
import { Vector } from 'nova_ecs/datatypes/vector';
import { DeltaPlugin, DeltaResource } from 'nova_ecs/plugins/delta_plugin';
import { MockCommunicator } from 'nova_ecs/plugins/mock_communicator';
import { MovementPhysicsComponent, MovementStateComponent, MovementType } from 'nova_ecs/plugins/movement_plugin';
import { CommunicatorResource, multiplayer, MultiplayerData } from 'nova_ecs/plugins/multiplayer_plugin';
import { TimeResource } from 'nova_ecs/plugins/time_plugin';
import { World } from 'nova_ecs/world';
import { MultiRoom } from '../communication/multi_room_communicator';
import { BayPlugin, BayReplenishStateResource } from './bay_plugin';
import { DudeSourceComponent } from './boarding_plugin';
import {
    bindCombatOwner,
    CombatAuthorityComponent,
    combatLedger,
    hasCombatOwnerBinding,
    mergeCombatPlayerState,
    noteServerMissionBits,
    noteServerStellarChanges,
    unbindCombatOwner,
} from './combat_resources';
import {
    createCombatTelemetryState,
    recordServerBayLaunchTelemetry,
    recordServerDamageTelemetry,
    recordServerShotIntentTelemetry,
    recordServerSystemStepTelemetry,
} from './combat_telemetry';
import {
    CONQUEST_FRONTIER_SYSTEM,
    CONQUEST_SOL_SYSTEM,
    ConquestBotComponent,
    ConquestBotTransferQueue,
    ConquestBotTransferQueueResource,
    drainConquestBotTransfers,
    enqueueConquestBotTransfer,
    FEDERATION_GOVT,
} from './conquest_config';
import {
    ConquestMatchController,
    ConquestMatchControllerResource,
    resolveConquestMatchController,
} from './conquest_match';
import { ConquestModePlugin, ConquestRuntimeResource } from './conquest_mode';
import { DeathEvent } from './death_plugin';
import { createEntityBudget, EntityBudgetResource } from './entity_budget';
import { HiredEscortComponent } from './escort_plugin';
import { WeaponConstructors } from './fire_weapon_plugin';
import { FleetMemberComponent } from './fleet_component';
import { FuelRegenPlugin } from './fuel_regen_plugin';
import { GameDataResource } from './game_data_resource';
import { ArmorComponent, ShieldComponent } from './health_plugin';
import { JumpStateComponent } from './jump_plugin';
import { makeBrowserSystem } from './make_browser_system';
import { makeNpc } from './make_npc';
import { makeSystem } from './make_system';
import { MissionShipComponent } from './mission_ship_plugin';
import { executeSetOperations, parseSetExpression } from './ncb';
import { MultiRoomResource } from './nova_plugin';
import {
    addNpcAIPhases,
    DeathAIComponent,
    FollowComponent,
    GovtComponent,
    ShootAllWeaponsComponent,
} from './npc_components';
import { PatrolComponent } from './patrol_plugin';
import { PlatformResource } from './platform_plugin';
import {
    createInitialPlayerState,
    decodePlayerState,
    diffMissionBits,
    filterPlayerStateDeltaForObserver,
    hasMissionBit,
    isStellarDestroyed,
    MAX_MISSION_BITS,
    MissionBitsCodec,
    PlayerStateCodec,
    PlayerStateComponent,
    PlayerStatePlugin,
    PlayerStorePort,
    PlayerStoreResource,
    projectPlayerStateForObserver,
    setMissionBit,
    toPersistentPlayerState,
} from './player_state';
import {
    InitializeCombatResourcesSystem,
    ManageClientsSystem,
    PlayerStateSnapshots,
    RemovedPeerEvent,
    ServerPlugin,
} from './server_plugin';
import {
    ServerReconciliationResource,
    ServerReconciliationStore,
} from './server_reconciliation';
import { ShipComponent, ShipDataComponent, ShipPhysicsComponent } from './ship_plugin';
import { Stat } from './stat';
import { recordPilotStellarDestruction } from './stellar_damage_plugin';
import { SystemIdResource } from './system_id_resource';
import { extractTrackedNpcShip } from './system_state_tracker';
import { TargetComponent } from './target_component';
import { NpcWeaponAmmoComponent } from './weapon_plugin';
import { WeaponsStateComponent } from './weapons_state';


describe('PR 5 world isolation, compact missionBits, and typed tracker', () => {
    it('isolates BayReplenishStateResource per world and cleans up deleted carriers', () => {
        const makeBayWorld = () => {
            const world = new World('bay-test');
            world.resources.set(WeaponConstructors, new Map());
            world.resources.set(PlatformResource, 'node');
            world.resources.set(TimeResource, { time: 1_000, delta_ms: 16, delta_s: 0.016, frame: 0 });
            world.addPlugin(BayPlugin);
            return world;
        };

        const worldA = makeBayWorld();
        const worldB = makeBayWorld();

        const carrierA = new Entity('carrierA')
            .addComponent(NpcWeaponAmmoComponent, new Map([['nova:bay', 0]]))
            .addComponent(WeaponsStateComponent, new Map([['nova:bay', { count: 1, firing: false }]]));
        worldA.entities.set('carrier-1', carrierA);
        worldA.step();

        expect(worldA.resources.get(BayReplenishStateResource)?.has('carrier-1')).toBeTrue();
        expect(worldB.resources.get(BayReplenishStateResource)?.has('carrier-1')).toBeFalse();

        // Deleting carrier-1 cleans up its replenish entry on DeleteEvent.
        worldA.entities.delete('carrier-1');
        worldA.step();
        expect(worldA.resources.get(BayReplenishStateResource)?.has('carrier-1')).toBeFalse();
    });

    it('isolates ConquestRuntimeResource, ConquestMatchControllerResource, and ConquestBotTransferQueue across worlds', () => {
        const makeConquestWorld = () => {
            const world = new World('conquest-test');
            world.resources.set(GameDataResource, new MockGameData());
            world.resources.set(SystemIdResource, CONQUEST_SOL_SYSTEM);
            world.resources.set(PlatformResource, 'node');
            world.resources.set(TimeResource, { time: 5_000, delta_ms: 16, delta_s: 0.016, frame: 0 });
            world.resources.set(EntityBudgetResource, createEntityBudget('modern'));
            world.addPlugin(ConquestModePlugin);
            return world;
        };

        const worldA = makeConquestWorld();
        const worldB = makeConquestWorld();
        const runtimeA = worldA.resources.get(ConquestRuntimeResource)!;
        const runtimeB = worldB.resources.get(ConquestRuntimeResource)!;
        expect(runtimeA).not.toBe(runtimeB);

        runtimeA.lastEnemySeenByBot.set('bot-1', 5_000);
        runtimeA.miningCreditAccumByBot.set('bot-1', 1_200);
        expect(runtimeB.lastEnemySeenByBot.has('bot-1')).toBeFalse();

        // Deleting a bot cleans its per-bot runtime entries.
        const bot = new Entity('bot-1').addComponent(ConquestBotComponent, {
            callsign: 'Capt. Test',
            mode: 'gather',
            factionGovt: FEDERATION_GOVT,
            homeSystem: CONQUEST_SOL_SYSTEM,
            tier: 0,
            gatheredCredits: 0,
            lastModeSwitchAt: 0,
            upgradePending: false,
        });
        worldA.entities.set('bot-1', bot);
        worldA.step();
        worldA.entities.delete('bot-1');
        worldA.step();
        expect(runtimeA.lastEnemySeenByBot.has('bot-1')).toBeFalse();
        expect(runtimeA.miningCreditAccumByBot.has('bot-1')).toBeFalse();

        // Injected ConquestMatchController instances stay completely isolated.
        const controllerA = new ConquestMatchController({ targetScore: 200 });
        const controllerB = new ConquestMatchController({ targetScore: 200 });
        worldA.resources.set(ConquestMatchControllerResource, controllerA);
        worldB.resources.set(ConquestMatchControllerResource, controllerB);
        resolveConquestMatchController(worldA.resources.get(ConquestMatchControllerResource))
            .addWarScore('federation', 50, 1_000);
        expect(controllerA.getState().federationScore).toBe(50);
        expect(controllerB.getState().federationScore).toBe(0);

        // Injected ConquestBotTransferQueue instances stay completely isolated.
        const queueA = new ConquestBotTransferQueue();
        const queueB = new ConquestBotTransferQueue();
        enqueueConquestBotTransfer({
            from: CONQUEST_SOL_SYSTEM,
            to: CONQUEST_FRONTIER_SYSTEM,
            departurePosition: [100, 200],
            botState: bot.components.get(ConquestBotComponent)!,
        }, queueA);
        expect(drainConquestBotTransfers(CONQUEST_FRONTIER_SYSTEM, queueB).length).toBe(0);
        expect(drainConquestBotTransfers(CONQUEST_FRONTIER_SYSTEM, queueA).length).toBe(1);
    });

    it('isolates ServerReconciliationStore instances across parallel servers', () => {
        const storeA = new ServerReconciliationStore();
        const storeB = new ServerReconciliationStore();

        storeA.recordServerMissionBits('peer-1', undefined, [[42, true]]);
        storeA.recordServerStellarChanges('peer-1', undefined, [{ id: 'nova:128', destroyed: true, regenAt: 10 }]);

        expect(storeA.hasPendingServerDestruction('peer-1', 'nova:128')).toBeTrue();
        expect(storeB.hasPendingServerDestruction('peer-1', 'nova:128')).toBeFalse();

        const local = createInitialPlayerState();
        const remote = createInitialPlayerState();
        const mergedA = storeA.mergeServerMissionProgress(local, remote, 'peer-1', undefined);
        const mergedB = storeB.mergeServerMissionProgress(local, remote, 'peer-1', undefined);

        expect(hasMissionBit(mergedA.missionBits, 42)).toBeTrue();
        expect(hasMissionBit(mergedB.missionBits, 42)).toBeFalse();
        expect(storeA.takePlayerStateEcho('peer-1')).toBeTrue();
        expect(storeB.takePlayerStateEcho('peer-1')).toBeFalse();
    });

    it('isolates CombatTelemetryState per world without shared module globals', () => {
        const telemetryA = createCombatTelemetryState();
        const telemetryB = createCombatTelemetryState();

        recordServerShotIntentTelemetry('nova:130', 'pose-accepted', 12, 30, 0, telemetryA);
        recordServerDamageTelemetry('nova:130', true, false, 15, 5, telemetryA);
        recordServerBayLaunchTelemetry('nova:130', telemetryA);
        recordServerSystemStepTelemetry('nova:130', 4, 25, telemetryA);

        expect(telemetryA.metrics.poseAccepted).toBe(1);
        expect(telemetryA.metrics.shipHitsResolved).toBe(1);
        expect(telemetryA.metrics.bayFightersLaunched).toBe(1);
        expect(telemetryA.metrics.ticks).toBe(1);

        expect(telemetryB.metrics.poseAccepted).toBe(0);
        expect(telemetryB.metrics.shipHitsResolved).toBe(0);
        expect(telemetryB.metrics.bayFightersLaunched).toBe(0);
        expect(telemetryB.metrics.ticks).toBe(0);
    });

    it('keeps missionBits compact without 10,000-element expansion and handles sparse writes & diffs', () => {
        const state = createInitialPlayerState();
        expect(state.missionBits.length).toBe(0);

        // Legacy sparse direct assignment normalizes cleanly without failing codec validation.
        state.missionBits[42] = true;
        const persisted = toPersistentPlayerState(state);
        expect(persisted.missionBits.length).toBe(43);
        expect(persisted.missionBits[0]).toBeFalse();
        expect(persisted.missionBits[42]).toBeTrue();

        const decoded = decodePlayerState(persisted);
        expect(decoded._tag).toBe('Right');
        if (decoded._tag === 'Right') {
            expect(decoded.right.missionBits.length).toBe(43);
            expect(hasMissionBit(decoded.right.missionBits, 42)).toBeTrue();
            expect(hasMissionBit(decoded.right.missionBits, 9999)).toBeFalse();
        }

        // Clearing a bit and diffing shorter/longer arrays detects both set and clear transitions.
        const before: boolean[] = [];
        setMissionBit(before, 10, true);
        setMissionBit(before, 50, true);
        const after = [...before];
        setMissionBit(after, 50, false);
        setMissionBit(after, 12, true);
        expect(diffMissionBits(before, after)).toEqual([
            [12, true],
            [50, false],
        ]);

        // Invalid non-boolean entries are still rejected by PlayerStateCodec.
        const invalid = { ...persisted, missionBits: ['not-a-bool'] };
        expect(PlayerStateCodec.decode(invalid)._tag).toBe('Left');
    });

    it('extractTrackedNpcShip uses typed component lookups rather than stringly-typed names', () => {
        const npc = makeNpc({ ...getDefaultShipData(), id: 'nova:141', name: 'Fed Destroyer' });
        npc.components.set(MultiplayerData, { owner: 'server' });
        npc.components.set(GovtComponent, { id: 128 });
        npc.components.set(MovementStateComponent, {
            position: new Position(100, 200),
            velocity: new Vector(10, -20),
            rotation: new Angle(0.5),
            accelerating: 0,
            turning: 0,
            turnBack: false,
        });
        npc.components.set(MovementPhysicsComponent, {
            acceleration: 100,
            maxVelocity: 250,
            movementType: MovementType.INERTIAL,
            turnRate: 2,
        });
        npc.components.set(ArmorComponent, new Stat({ current: 50, max: 100, recharge: 0 }));
        npc.components.set(ShieldComponent, new Stat({ current: 25, max: 100, recharge: 0 }));
        npc.components.set(DudeSourceComponent, { id: 'nova:128' });
        npc.components.set(PatrolComponent, { guardPost: [10, 20], radius: 500 });
        npc.components.set(FleetMemberComponent, {
            fleetId: 'fleet-1',
            leaderUuid: 'leader-1',
            role: 'escort' as const,
            slot: 2,
        });
        npc.components.set(JumpStateComponent, {
            from: 'nova:130',
            to: 'nova:129',
            phase: 'spooling',
            phaseStartedAt: 0,
            transitionAt: 1_000,
            requiresAdjacency: true,
        });

        const tracked = extractTrackedNpcShip('npc-1', npc);
        expect(tracked).toBeDefined();
        expect(tracked?.shipId).toBe('nova:141');
        expect(tracked?.dudeId).toBe('nova:128');
        expect(tracked?.armorRatio).toBe(0.5);
        expect(tracked?.shieldRatio).toBe(0.25);
        expect(tracked?.patrolPost).toEqual([10, 20]);
        expect(tracked?.fleetId).toBe('fleet-1');
        expect(tracked?.jumpingTo).toBe('nova:129');

        // PlayerStateComponent, MissionShipComponent, and HiredEscortComponent are excluded.
        const asPlayer = makeNpc({ ...getDefaultShipData(), id: 'nova:141' });
        asPlayer.components.set(MultiplayerData, { owner: 'server' });
        asPlayer.components.set(MovementStateComponent, npc.components.get(MovementStateComponent)!);
        asPlayer.components.set(PlayerStateComponent, createInitialPlayerState());
        expect(extractTrackedNpcShip('player-like', asPlayer)).toBeUndefined();

        const asMission = makeNpc({ ...getDefaultShipData(), id: 'nova:141' });
        asMission.components.set(MultiplayerData, { owner: 'server' });
        asMission.components.set(MovementStateComponent, npc.components.get(MovementStateComponent)!);
        asMission.components.set(MissionShipComponent, { missionUuid: 'm1', playerToken: 'p1' });
        expect(extractTrackedNpcShip('mission-like', asMission)).toBeUndefined();

        const asEscort = makeNpc({ ...getDefaultShipData(), id: 'nova:141' });
        asEscort.components.set(MultiplayerData, { owner: 'server' });
        asEscort.components.set(MovementStateComponent, npc.components.get(MovementStateComponent)!);
        asEscort.components.set(HiredEscortComponent, { ownerUuid: 'p1', contractId: 'c1', slot: 0 });
        expect(extractTrackedNpcShip('escort-like', asEscort)).toBeUndefined();
    });

    it('runs player-launched bay fighter AI (steer, fire, die) in makeBrowserSystem and server worlds', () => {
        const gameData = new MockGameData();
        gameData.data.System.map.set('nova:130', { ...getDefaultSystemData(), id: 'nova:130', planets: [] });
        const blaster = {
            ...getDefaultProjectileWeaponData(),
            id: 'nova:200',
            fireGroup: 'primary' as const,
            guidance: 'unguided' as const,
            shotDuration: 1_000,
            physics: {
                ...getDefaultProjectileWeaponData().physics,
                speed: 800,
            },
        };
        gameData.data.Weapon.map.set(blaster.id, blaster);
        const fighterHull = { ...getDefaultShipData(), id: 'nova:150', name: 'Bay Fighter' };
        gameData.data.Ship.map.set(fighterHull.id, fighterHull);

        const buildFighter = (owner: string) => new Entity('bay-fighter')
            .addComponent(MultiplayerData, { owner })
            .addComponent(ShipComponent, { id: fighterHull.id })
            .addComponent(ShipDataComponent, fighterHull)
            .addComponent(FollowComponent, undefined)
            .addComponent(ShootAllWeaponsComponent, undefined)
            .addComponent(DeathAIComponent, undefined)
            .addComponent(TargetComponent, { target: 'enemy-1' })
            .addComponent(WeaponsStateComponent, new Map([[blaster.id, { count: 1, firing: false }]]))
            .addComponent(MovementPhysicsComponent, {
                acceleration: 200,
                maxVelocity: 300,
                movementType: MovementType.INERTIAL,
                turnRate: 3,
            })
            .addComponent(MovementStateComponent, {
                position: new Position(0, 0),
                velocity: new Vector(0, 0),
                rotation: new Angle(Math.PI / 2), // Facing +X directly at enemy-1
                accelerating: 0,
                turning: 0,
                turnBack: false,
            });

        const buildTarget = () => new Entity('enemy-1')
            .addComponent(MultiplayerData, { owner: 'server' })
            .addComponent(ShipComponent, { id: fighterHull.id })
            .addComponent(MovementStateComponent, {
                position: new Position(250, 0),
                velocity: new Vector(0, 0),
                rotation: new Angle(0),
                accelerating: 0,
                turning: 0,
                turnBack: false,
            });

        // 1. Browser world: client-owned bay fighter steers, fires, and dies cleanly.
        const browserWorld = makeBrowserSystem('nova:130', gameData);
        browserWorld.resources.set(PlatformResource, 'browser');
        const browserFighter = buildFighter('player-peer');
        browserWorld.entities.set('enemy-1', buildTarget());
        browserWorld.entities.set('fighter-1', browserFighter);
        browserWorld.step();

        const browserMove = browserFighter.components.get(MovementStateComponent)!;
        expect(browserMove.turnTo).toBeInstanceOf(Angle);
        expect(browserFighter.components.get(WeaponsStateComponent)!.get(blaster.id)?.firing).toBeTrue();

        browserWorld.emit(DeathEvent, browserWorld.resources.get(TimeResource)!, ['fighter-1']);
        browserWorld.step();
        expect(browserWorld.entities.has('fighter-1')).toBeFalse();

        // 2. Server world: server-owned bay fighter steers, fires, and dies cleanly.
        const serverWorld = makeSystem('nova:130', gameData);
        serverWorld.resources.set(PlatformResource, 'node');
        const serverFighter = buildFighter('server');
        serverWorld.entities.set('enemy-1', buildTarget());
        serverWorld.entities.set('fighter-1', serverFighter);
        serverWorld.step();

        const serverMove = serverFighter.components.get(MovementStateComponent)!;
        expect(serverMove.turnTo).toBeInstanceOf(Angle);
        expect(serverFighter.components.get(WeaponsStateComponent)!.get(blaster.id)?.firing).toBeTrue();

        serverWorld.emit(DeathEvent, serverWorld.resources.get(TimeResource)!, ['fighter-1']);
        serverWorld.step();
        expect(serverWorld.entities.has('fighter-1')).toBeFalse();
    });

    it('keeps VellosFuelRegen server-authoritative across Story and Conquest and does not mutate fuel in browser worlds', () => {
        const gameData = new MockGameData();
        gameData.data.System.map.set('nova:130', { ...getDefaultSystemData(), id: 'nova:130', planets: [] });

        const makeVellosEntity = (name: string, gameMode: 'story' | 'conquest') => {
            const state = createInitialPlayerState();
            state.gameMode = gameMode;
            state.shipId = 'nova:173';
            state.fuel = 100;
            state.combatResources = { shipId: 'nova:173', fuel: 100, ammo: {}, revision: 1 };
            return new Entity(name)
                .addComponent(PlayerStateComponent, state)
                .addComponent(ShipComponent, { id: 'nova:173' })
                .addComponent(ShipDataComponent, { ...getDefaultShipData(), id: 'nova:173', fuelCapacity: 500 });
        };

        const makeReactorEntity = (name: string) => {
            const state = createInitialPlayerState();
            state.shipId = 'nova:128';
            state.fuel = 100;
            return new Entity(name)
                .addComponent(PlayerStateComponent, state)
                .addComponent(ShipComponent, { id: 'nova:128' })
                .addComponent(ShipDataComponent, { ...getDefaultShipData(), id: 'nova:128', fuelCapacity: 400 })
                .addComponent(ShipPhysicsComponent, {
                    ...getDefaultShipData().physics,
                    energy: 400,
                    energyRecharge: 60,
                });
        };

        const makeNormalEntity = (name: string) => {
            const state = createInitialPlayerState();
            state.shipId = 'nova:128';
            state.fuel = 100;
            return new Entity(name)
                .addComponent(PlayerStateComponent, state)
                .addComponent(ShipComponent, { id: 'nova:128' })
                .addComponent(ShipDataComponent, { ...getDefaultShipData(), id: 'nova:128', fuelCapacity: 400 })
                .addComponent(ShipPhysicsComponent, {
                    ...getDefaultShipData().physics,
                    energy: 400,
                    energyRecharge: 0,
                });
        };

        // 1. Server world regenerates Vell-os (Story & Conquest) and reactor ships, not normal ships.
        const serverWorld = makeSystem('nova:130', gameData);
        serverWorld.resources.set(PlatformResource, 'node');
        const serverTime = serverWorld.resources.get(TimeResource)!;
        serverTime.fixedDelta_ms = 500;

        const storyVellos = makeVellosEntity('story-vellos', 'story');
        const conquestVellos = makeVellosEntity('conquest-vellos', 'conquest');
        const reactorShip = makeReactorEntity('reactor');
        const normalShip = makeNormalEntity('normal');
        serverWorld.entities.set('story-vellos', storyVellos);
        serverWorld.entities.set('conquest-vellos', conquestVellos);
        serverWorld.entities.set('reactor', reactorShip);
        serverWorld.entities.set('normal', normalShip);
        serverWorld.step();

        expect(storyVellos.components.get(PlayerStateComponent)!.fuel).toBeGreaterThan(100);
        expect(storyVellos.components.get(PlayerStateComponent)!.combatResources?.fuel)
            .toBe(storyVellos.components.get(PlayerStateComponent)!.fuel);
        expect(conquestVellos.components.get(PlayerStateComponent)!.fuel).toBeGreaterThan(100);
        expect(reactorShip.components.get(PlayerStateComponent)!.fuel).toBeGreaterThan(100);
        expect(normalShip.components.get(PlayerStateComponent)!.fuel).toBe(100);

        // 2. Browser world does NOT register VellosFuelRegen and never mutates local or remote players' fuel.
        const browserWorld = makeBrowserSystem('nova:130', gameData);
        browserWorld.resources.set(PlatformResource, 'browser');
        const browserTime = browserWorld.resources.get(TimeResource)!;
        browserTime.fixedDelta_ms = 500;
        const browserSystems = (browserWorld as unknown as { systems: readonly { name: string }[] }).systems;
        expect(browserSystems.some(s => s.name === 'VellosFuelRegen')).toBeFalse();

        const localPlayer = makeVellosEntity('local-player', 'story')
            .addComponent(MultiplayerData, { owner: 'peer-local' });
        const remotePlayer = makeVellosEntity('remote-player', 'conquest')
            .addComponent(MultiplayerData, { owner: 'peer-remote' });
        browserWorld.entities.set('local-player', localPlayer);
        browserWorld.entities.set('remote-player', remotePlayer);
        browserWorld.step();

        expect(localPlayer.components.get(PlayerStateComponent)!.fuel).toBe(100);
        expect(remotePlayer.components.get(PlayerStateComponent)!.fuel).toBe(100);

        // Even if FuelRegenPlugin is manually added to a browser world, PlatformResource guards it.
        browserWorld.addPlugin(FuelRegenPlugin);
        browserWorld.step();
        expect(localPlayer.components.get(PlayerStateComponent)!.fuel).toBe(100);
        expect(remotePlayer.components.get(PlayerStateComponent)!.fuel).toBe(100);
    });

    it('isolates concurrent CombatLedgers with overlapping peer IDs, preserves bindings on room leave, and unbinds on server disconnect', async () => {
        const makeStore = (): PlayerStorePort => ({
            ready: Promise.resolve(),
            getTokenForPeer: () => 'tok-shared',
            get: async () => undefined,
            getOrCreate: async () => createInitialPlayerState(),
            save: async () => undefined,
            bindPeer() {},
            snapshot: async () => ({ id: 'snap', createdAt: 0, reason: 'manual' as const, state: createInitialPlayerState() }),
            archiveSnapshot: async () => ({ id: 'snap', createdAt: 0, reason: 'manual' as const, state: createInitialPlayerState() }),
            getSnapshots: async () => [],
            restoreSnapshot: async () => undefined,
            flush: async () => undefined,
        });

        const gameData = new MockGameData();
        const shuttle = { ...getDefaultShipData(), id: 'nova:128', fuelCapacity: 400 };
        const planet = { ...getDefaultPlanetData(), id: 'nova:300', name: 'Target', strength: 100, deadTime: 4, onDestroy: 'b77' };
        gameData.data.Ship.map.set(shuttle.id, shuttle);
        gameData.data.Planet.map.set(planet.id, planet);
        gameData.data.System.map.set('nova:130', { ...getDefaultSystemData(), id: 'nova:130', planets: [planet.id] });

        const storeA = makeStore();
        const storeB = makeStore();
        const worldA = makeSystem('nova:130', gameData, storeA);
        const worldB = makeSystem('nova:130', gameData, storeB);
        worldA.resources.set(PlatformResource, 'node');
        worldB.resources.set(PlatformResource, 'node');

        const ledgerA = combatLedger(storeA, gameData);
        const ledgerB = combatLedger(storeB, gameData);
        const authA = await ledgerA.get('tok-shared');
        const authB = await ledgerB.get('tok-shared');
        authA.balance.fuel = 400;
        authA.commit();
        authB.balance.fuel = 400;
        authB.commit();

        // Both concurrent ledgers bind overlapping peer ID 'peer-1' independently with zero collision.
        bindCombatOwner('peer-1', authA);
        bindCombatOwner('peer-1', authB);
        expect(ledgerA.owners.get('peer-1')).toBe(authA);
        expect(ledgerB.owners.get('peer-1')).toBe(authB);
        expect(hasCombatOwnerBinding('peer-1', ledgerA)).toBeTrue();
        expect(hasCombatOwnerBinding('peer-1', ledgerB)).toBeTrue();

        // unbindCombatOwner never unbinds when expected is undefined or belongs to another authority.
        unbindCombatOwner('peer-1', undefined);
        ledgerA.unbindOwner('peer-1', undefined);
        ledgerA.unbindOwner('peer-1', authB);
        expect(ledgerA.owners.get('peer-1')).toBe(authA);
        expect(ledgerB.owners.get('peer-1')).toBe(authB);

        const stateA = createInitialPlayerState();
        stateA.fuel = 400;
        stateA.combatResources = { shipId: shuttle.id, fuel: 400, ammo: {}, revision: authA.balance.revision };
        const entityA = new Entity('pA')
            .addComponent(MultiplayerData, { owner: 'peer-1' })
            .addComponent(PlayerStateComponent, stateA)
            .addComponent(CombatAuthorityComponent, authA);
        worldA.entities.set('pA', entityA);

        const stateB = createInitialPlayerState();
        stateB.fuel = 400;
        stateB.combatResources = { shipId: shuttle.id, fuel: 400, ammo: {}, revision: authB.balance.revision };
        const entityB = new Entity('pB')
            .addComponent(MultiplayerData, { owner: 'peer-1' })
            .addComponent(PlayerStateComponent, stateB)
            .addComponent(CombatAuthorityComponent, authB);
        worldB.entities.set('pB', entityB);

        // Destroy planet ONLY in worldA using worldA's reconciliation store.
        const reconA = worldA.resources.get(ServerReconciliationResource)!;
        const reconB = worldB.resources.get(ServerReconciliationResource)!;
        expect(reconA).not.toBe(reconB);
        expect(recordPilotStellarDestruction(worldA.entities, 'pA', planet, gameData, undefined, reconA)).toBeTrue();

        // Stale remote owner write arriving in worldA preserves bit 77 + destroyed planet and debits ONLY authA.
        const staleA = createInitialPlayerState();
        staleA.fuel = 300;
        staleA.combatResources = { shipId: shuttle.id, fuel: 300, ammo: {}, revision: authA.balance.revision - 2 };
        const mergedA = mergeCombatPlayerState(
            entityA.components.get(PlayerStateComponent)!,
            staleA,
            {
                source: 'peer-1',
                peerIsAdmin: false,
                localUuid: 'server',
                localIsAdmin: true,
                owner: 'peer-1',
                localEntity: entityA,
                world: worldA,
            },
        );
        expect(hasMissionBit(mergedA.missionBits, 77)).toBeTrue();
        expect(isStellarDestroyed(mergedA, planet.id)).toBeTrue();
        expect(reconA.takePlayerStateEcho('peer-1')).toBeTrue();

        // Same peer ID in worldB sees zero bleed from worldA.
        const staleB = createInitialPlayerState();
        staleB.fuel = 400;
        staleB.combatResources = { shipId: shuttle.id, fuel: 400, ammo: {}, revision: authB.balance.revision };
        const mergedB = mergeCombatPlayerState(
            entityB.components.get(PlayerStateComponent)!,
            staleB,
            {
                source: 'peer-1',
                peerIsAdmin: false,
                localUuid: 'server',
                localIsAdmin: true,
                owner: 'peer-1',
                localEntity: entityB,
                world: worldB,
            },
        );
        expect(hasMissionBit(mergedB.missionBits, 77)).toBeFalse();
        expect(isStellarDestroyed(mergedB, planet.id)).toBeFalse();
        expect(reconB.takePlayerStateEcho('peer-1')).toBeFalse();
        expect(authB.balance.fuel).toBe(400);

        // (a) Hyperjump room leave (ManageClientsSystem) removes the room entity
        //     but does NOT unbind the live pilot's authority or clear reconciliation.
        worldA.resources.set(PlayerStateSnapshots, new Map());
        worldA.addSystem(ManageClientsSystem);
        worldA.emit(RemovedPeerEvent, 'peer-1');
        worldA.step();
        expect(worldA.entities.has('pA')).toBeFalse();
        expect(hasCombatOwnerBinding('peer-1', ledgerA)).toBeTrue();
        expect(ledgerA.owners.get('peer-1')).toBe(authA);
        expect(reconA.hasPendingServerDestruction('peer-1', planet.id)).toBeTrue();

        // (b) Server-level peer disconnect (communicator.peers.leave in ServerPlugin)
        //     DOES unbind the peer's authority and clear reconciliation on that server's
        //     ledger, while leaving concurrent ledgerB's 'peer-1' completely untouched.
        const serverPeers = new Map<string, MockCommunicator>();
        const serverComm = new MockCommunicator('server', serverPeers) as MockCommunicator & {
            getPlayerToken(peer: string): string | undefined;
        };
        serverComm.getPlayerToken = () => 'tok-shared';
        serverPeers.set('server', serverComm);
        const serverWorldA = new World('server-a');
        serverWorldA.resources.set(GameDataResource, gameData);
        serverWorldA.resources.set(MultiRoomResource, new MultiRoom(serverComm));
        serverWorldA.resources.set(PlayerStoreResource, storeA);
        await serverWorldA.addPlugin(multiplayer(serverComm));
        await serverWorldA.addPlugin(ServerPlugin);

        serverComm.peers.current.next(new Set(['peer-1']));
        expect(hasCombatOwnerBinding('peer-1', ledgerA)).toBeTrue();

        // Disconnect peer-1 at server level -> ledgerA unbinds & clears reconciliation, ledgerB unaffected.
        serverComm.peers.current.next(new Set());
        expect(hasCombatOwnerBinding('peer-1', ledgerA)).toBeFalse();
        expect(reconA.hasPendingServerDestruction('peer-1', planet.id)).toBeFalse();
        expect(hasCombatOwnerBinding('peer-1', ledgerB)).toBeTrue();
        expect(ledgerB.owners.get('peer-1')).toBe(authB);
    });

    it('emits per-bit missionBits deltas and preserves concurrent bits on server & client merges', async () => {
        const makeDeltaWorld = (name: string) => {
            const world = new World(name);
            world.addPlugin(DeltaPlugin);
            world.addPlugin(PlayerStatePlugin);
            return world;
        };

        const makeStore = (): PlayerStorePort => ({
            ready: Promise.resolve(),
            getTokenForPeer: () => 'tok-delta',
            get: async () => undefined,
            getOrCreate: async () => createInitialPlayerState(),
            save: async () => undefined,
            bindPeer() {},
            snapshot: async () => ({ id: 'snap', createdAt: 0, reason: 'manual' as const, state: createInitialPlayerState() }),
            archiveSnapshot: async () => ({ id: 'snap', createdAt: 0, reason: 'manual' as const, state: createInitialPlayerState() }),
            getSnapshots: async () => [],
            restoreSnapshot: async () => undefined,
            flush: async () => undefined,
        });

        const gameData = new MockGameData();
        const shuttle = { ...getDefaultShipData(), id: 'nova:128', fuelCapacity: 400 };
        gameData.data.Ship.map.set(shuttle.id, shuttle);
        const store = makeStore();
        const ledger = combatLedger(store, gameData);
        const authority = await ledger.get('tok-delta');
        // Start both client and server synced at revision 5.
        authority.balance.revision = 5;
        authority.state.combatResources = { shipId: shuttle.id, fuel: authority.balance.fuel, ammo: {}, revision: 5 };
        bindCombatOwner('peer-delta', authority);

        const clientWorld = makeDeltaWorld('client-delta');
        const serverWorld = makeDeltaWorld('server-delta');
        const clientDeltaMaker = clientWorld.resources.get(DeltaResource)!;
        const serverDeltaMaker = serverWorld.resources.get(DeltaResource)!;
        const serverRecon = ledger.reconciliation;
        serverWorld.resources.set(ServerReconciliationResource, serverRecon);
        serverWorld.resources.set(PlayerStoreResource, store);

        // Client starts at revision 5 with empty missionBits [].
        const clientInitial = createInitialPlayerState();
        clientInitial.combatResources = { shipId: shuttle.id, fuel: authority.balance.fuel, ammo: {}, revision: 5 };
        const clientEntity = new Entity('pilot')
            .addComponent(PlayerStateComponent, clientInitial);
        clientDeltaMaker.getDelta(clientEntity); // Establish baseline

        // Scenario A: Server has a live CombatAuthority, records server-authored b50 = true
        // (bumping revision 5 -> 6), while an in-flight revision-5 client delta sets b10 = true.
        const serverInitial = createInitialPlayerState();
        serverInitial.combatResources = { shipId: shuttle.id, fuel: authority.balance.fuel, ammo: {}, revision: 5 };
        const serverEntity = new Entity('pilot')
            .addComponent(PlayerStateComponent, serverInitial)
            .addComponent(CombatAuthorityComponent, authority);
        serverDeltaMaker.getDelta(serverEntity); // Establish baseline

        const serverStateBeforeMerge = serverEntity.components.get(PlayerStateComponent)!;
        setMissionBit(serverStateBeforeMerge.missionBits, 50, true);
        noteServerMissionBits('peer-delta', [[50, true]], serverRecon, authority);
        expect(authority.balance.revision).toBe(6);
        authority.project(serverEntity);
        const serverUpdateDelta = serverDeltaMaker.getDelta(serverEntity)!;

        const mergeContext = {
            source: 'peer-delta',
            peerIsAdmin: false,
            localUuid: 'server',
            localIsAdmin: true,
            owner: 'peer-delta',
            localEntity: serverEntity,
            world: serverWorld,
        };
        const mergeFn = (component: any, local: unknown, remote: unknown) =>
            component === PlayerStateComponent
                ? mergeCombatPlayerState(local as any, remote as any, mergeContext)
                : remote;

        // Client sets b10 = true AND updates credits at revision 5.
        const clientState = clientEntity.components.get(PlayerStateComponent)!;
        setMissionBit(clientState.missionBits, 10, true);
        clientState.credits = 12_345;
        const setDelta = clientDeltaMaker.getDelta(clientEntity);
        expect(setDelta?.componentDeltas?.has(PlayerStateComponent.name)).toBeTrue();
        const setPatches = setDelta!.componentDeltas!.get(PlayerStateComponent.name) as Patch[];
        const setMissionBitPatches = setPatches.filter(p => p.path[0] === 'missionBits');
        expect(setMissionBitPatches).toEqual([
            { op: 'replace', path: ['missionBits', 10], value: true },
        ]);
        expect(setPatches.some(p => p.path[0] === 'credits')).toBeTrue();

        // Apply onto server whose live CombatAuthority is at revision 6 with b50 = true ->
        // BOTH b10 and b50 survive, b61 stays false, and freeSpace getter stays intact.
        serverDeltaMaker.applyRemoteDelta(serverEntity, setDelta!, mergeFn);
        const serverAfterSet = serverEntity.components.get(PlayerStateComponent)!;
        expect(serverAfterSet.freeSpace).toBe(serverAfterSet.cargoCapacity);
        expect(hasMissionBit(serverAfterSet.missionBits, 10)).toBeTrue();
        expect(hasMissionBit(serverAfterSet.missionBits, 50)).toBeTrue();
        expect(hasMissionBit(serverAfterSet.missionBits, 61)).toBeFalse();
        expect(serverAfterSet.credits).toBe(12_345);

        // Plain (untracked) applyDelta preserves the non-enumerable freeSpace getter
        // and remains compatible with full-array ['missionBits'] replace patches.
        const plainEntity = new Entity('plain-pilot')
            .addComponent(PlayerStateComponent, createInitialPlayerState());
        serverDeltaMaker.applyDelta(plainEntity, setDelta!);
        const plainAfterPerBit = plainEntity.components.get(PlayerStateComponent)!;
        expect(hasMissionBit(plainAfterPerBit.missionBits, 10)).toBeTrue();
        expect(plainAfterPerBit.freeSpace).toBe(plainAfterPerBit.cargoCapacity);
        serverDeltaMaker.applyDelta(plainEntity, {
            componentDeltas: new Map([
                [PlayerStateComponent.name, [{ op: 'replace', path: ['missionBits'], value: [false, true, false] }]],
            ]),
        });
        const plainAfterFull = plainEntity.components.get(PlayerStateComponent)!;
        expect(plainAfterFull.missionBits).toEqual([false, true]);
        expect(plainAfterFull.freeSpace).toBe(plainAfterFull.cargoCapacity);

        // Symmetry: client clears b10 -> server clears b10 while keeping b50 = true and b61 = false.
        const clientStateAfterSet = clientEntity.components.get(PlayerStateComponent)!;
        setMissionBit(clientStateAfterSet.missionBits, 10, false);
        expect(clientStateAfterSet.missionBits.length).toBe(0);
        const clearDelta = clientDeltaMaker.getDelta(clientEntity);
        const clearPatches = clearDelta!.componentDeltas!.get(PlayerStateComponent.name) as Patch[];
        expect(clearPatches.filter(p => p.path[0] === 'missionBits')).toEqual([
            { op: 'replace', path: ['missionBits', 10], value: false },
        ]);
        serverDeltaMaker.applyRemoteDelta(serverEntity, clearDelta!, mergeFn);
        const serverAfterClear = serverEntity.components.get(PlayerStateComponent)!;
        expect(hasMissionBit(serverAfterClear.missionBits, 10)).toBeFalse();
        expect(hasMissionBit(serverAfterClear.missionBits, 50)).toBeTrue();
        expect(hasMissionBit(serverAfterClear.missionBits, 61)).toBeFalse();

        // Scenario B: Client has unsent local edit b10 = true when server update arrives
        // with b50 = true + revision = 6 via applyRemoteDelta -> BOTH b10 and b50 survive,
        // and the unsent local b10 edit remains outbound on the next getDelta.
        const clientWorldB = makeDeltaWorld('client-delta-b');
        const clientDeltaMakerB = clientWorldB.resources.get(DeltaResource)!;
        const clientInitB = createInitialPlayerState();
        clientInitB.combatResources = { shipId: shuttle.id, fuel: authority.balance.fuel, ammo: {}, revision: 5 };
        const clientEntityB = new Entity('pilot')
            .addComponent(PlayerStateComponent, clientInitB);
        clientDeltaMakerB.getDelta(clientEntityB); // Establish baseline at revision 5

        // Local unsent edit before server update arrives.
        setMissionBit(clientEntityB.components.get(PlayerStateComponent)!.missionBits, 10, true);
        clientDeltaMakerB.applyRemoteDelta(clientEntityB, serverUpdateDelta);
        const clientAfterServerUpdate = clientEntityB.components.get(PlayerStateComponent)!;
        expect(hasMissionBit(clientAfterServerUpdate.missionBits, 10)).toBeTrue();
        expect(hasMissionBit(clientAfterServerUpdate.missionBits, 50)).toBeTrue();
        expect(clientAfterServerUpdate.combatResources?.revision).toBe(6);

        // The replayed local b10 edit remained draft-tracked and is emitted cleanly on next getDelta.
        const outboundAfterReplay = clientDeltaMakerB.getDelta(clientEntityB);
        const outboundPatches = outboundAfterReplay?.componentDeltas?.get(PlayerStateComponent.name) as Patch[];
        expect(outboundPatches).toEqual([
            { op: 'replace', path: ['missionBits', 10], value: true },
        ]);

        // Scenario C: Setting high bit b9000 emits 1 tiny per-bit patch (NOT a 9,001-element array),
        // and subsequently setting b10 emits only the single b10 patch.
        const clientStateBeforeHigh = clientEntity.components.get(PlayerStateComponent)!;
        setMissionBit(clientStateBeforeHigh.missionBits, 9000, true);
        const highDelta = clientDeltaMaker.getDelta(clientEntity);
        const highPatches = highDelta!.componentDeltas!.get(PlayerStateComponent.name) as Patch[];
        expect(highPatches.filter(p => p.path[0] === 'missionBits')).toEqual([
            { op: 'replace', path: ['missionBits', 9000], value: true },
        ]);

        setMissionBit(clientEntity.components.get(PlayerStateComponent)!.missionBits, 10, true);
        const followUpDelta = clientDeltaMaker.getDelta(clientEntity);
        const followUpPatches = followUpDelta!.componentDeltas!.get(PlayerStateComponent.name) as Patch[];
        expect(followUpPatches.filter(p => p.path[0] === 'missionBits')).toEqual([
            { op: 'replace', path: ['missionBits', 10], value: true },
        ]);
    });

    it('guards async InitializeCombatResourcesSystem against peer disconnect before resolution', async () => {
        const gameData = new MockGameData();
        const shuttle = { ...getDefaultShipData(), id: 'nova:128', fuelCapacity: 400 };
        gameData.data.Ship.map.set(shuttle.id, shuttle);
        gameData.data.System.map.set('nova:130', { ...getDefaultSystemData(), id: 'nova:130', planets: [] });

        let resolveDisconnected!: (state: ReturnType<typeof createInitialPlayerState>) => void;
        let resolveConnected!: (state: ReturnType<typeof createInitialPlayerState>) => void;
        const disconnectedPromise = new Promise<ReturnType<typeof createInitialPlayerState>>(resolve => {
            resolveDisconnected = resolve;
        });
        const connectedPromise = new Promise<ReturnType<typeof createInitialPlayerState>>(resolve => {
            resolveConnected = resolve;
        });

        const tokenByPeer = new Map<string, string>([
            ['peer-dc', 'tok-dc'],
            ['peer-ok', 'tok-ok'],
        ]);
        const store: PlayerStorePort = {
            ready: Promise.resolve(),
            getTokenForPeer: peer => tokenByPeer.get(peer),
            get: async token => {
                if (token === 'tok-dc') return disconnectedPromise;
                if (token === 'tok-ok') return connectedPromise;
                return undefined;
            },
            getOrCreate: async () => createInitialPlayerState(),
            save: async () => undefined,
            bindPeer() {},
            snapshot: async () => ({ id: 'snap', createdAt: 0, reason: 'manual' as const, state: createInitialPlayerState() }),
            archiveSnapshot: async () => ({ id: 'snap', createdAt: 0, reason: 'manual' as const, state: createInitialPlayerState() }),
            getSnapshots: async () => [],
            restoreSnapshot: async () => undefined,
            flush: async () => undefined,
        };

        const world = new World('async-init-dc-test');
        const roomComm = new MockCommunicator('server');
        roomComm.peers.current.next(new Set(['server', 'peer-dc', 'peer-ok']));
        world.resources.set(CommunicatorResource, roomComm);
        world.resources.set(PlayerStoreResource, store);
        world.resources.set(GameDataResource, gameData);
        world.resources.set(SystemIdResource, 'nova:130');
        world.addSystem(InitializeCombatResourcesSystem);

        const dcEntity = new Entity('dc-pilot')
            .addComponent(MultiplayerData, { owner: 'peer-dc' })
            .addComponent(PlayerStateComponent, createInitialPlayerState());
        const okEntity = new Entity('ok-pilot')
            .addComponent(MultiplayerData, { owner: 'peer-ok' })
            .addComponent(PlayerStateComponent, createInitialPlayerState());
        world.entities.set('dc-pilot', dcEntity);
        world.entities.set('ok-pilot', okEntity);

        // Kick off async initialization for both peers while both are connected.
        world.step();

        // peer-dc disconnects BEFORE ledger.get() resolves; peer-ok stays connected.
        roomComm.peers.current.next(new Set(['server', 'peer-ok']));

        const savedDc = createInitialPlayerState();
        savedDc.currentSystem = 'nova:999';
        const savedOk = createInitialPlayerState();
        savedOk.currentSystem = 'nova:999';
        resolveDisconnected(savedDc);
        resolveConnected(savedOk);

        const ledger = combatLedger(store, gameData);
        const dcAuth = await ledger.get('tok-dc');
        const okAuth = await ledger.get('tok-ok');
        await new Promise(resolve => setTimeout(resolve, 0));

        // Disconnected peer must NOT bind an owner or mutate authority or attach CombatAuthorityComponent.
        expect(hasCombatOwnerBinding('peer-dc', ledger)).toBeFalse();
        expect(dcEntity.components.has(CombatAuthorityComponent)).toBeFalse();
        expect(dcAuth.system).toBeUndefined();
        expect(dcAuth.state.currentSystem).toBe('nova:999');

        // Connected peer initializes normally.
        expect(hasCombatOwnerBinding('peer-ok', ledger)).toBeTrue();
        expect(okEntity.components.get(CombatAuthorityComponent)).toBe(okAuth);
        expect(okAuth.system).toBe('nova:130');
    });

    it('blocks destroyed-planet landing in CombatLedger.transact across all owners bound to the same authority', async () => {
        const gameData = new MockGameData();
        const shuttle = { ...getDefaultShipData(), id: 'nova:128', fuelCapacity: 400 };
        const destroyedPlanet = {
            ...getDefaultPlanetData(),
            id: 'nova:300',
            name: 'Doomed World',
            canLand: true,
            position: [0, 0] as [number, number],
        };
        const safePlanet = {
            ...getDefaultPlanetData(),
            id: 'nova:301',
            name: 'Safe Haven',
            canLand: true,
            position: [0, 0] as [number, number],
        };
        gameData.data.Ship.map.set(shuttle.id, shuttle);
        gameData.data.Planet.map.set(destroyedPlanet.id, destroyedPlanet);
        gameData.data.Planet.map.set(safePlanet.id, safePlanet);
        gameData.data.System.map.set('nova:130', {
            ...getDefaultSystemData(),
            id: 'nova:130',
            planets: [destroyedPlanet.id, safePlanet.id],
        });

        const store: PlayerStorePort = {
            ready: Promise.resolve(),
            getTokenForPeer: () => 'tok-dual',
            get: async () => undefined,
            getOrCreate: async () => createInitialPlayerState(),
            save: async () => undefined,
            bindPeer() {},
            snapshot: async () => ({ id: 'snap', createdAt: 0, reason: 'manual' as const, state: createInitialPlayerState() }),
            archiveSnapshot: async () => ({ id: 'snap', createdAt: 0, reason: 'manual' as const, state: createInitialPlayerState() }),
            getSnapshots: async () => [],
            restoreSnapshot: async () => undefined,
            flush: async () => undefined,
        };

        const ledger = combatLedger(store, gameData);
        const authority = await ledger.get('tok-dual');
        authority.system = 'nova:130';
        authority.position = [0, 0];

        // Dual-connection same-token reconnect: peer-old is first in owners map with NO
        // pending destruction, while peer-new (second) has pending destruction for nova:300.
        bindCombatOwner('peer-old', authority);
        bindCombatOwner('peer-new', authority);
        noteServerStellarChanges(
            'peer-new',
            [{ id: destroyedPlanet.id, destroyed: true, regenAt: 10 }],
            ledger.reconciliation,
            authority,
        );

        const openState = createInitialPlayerState();
        openState.currentSystem = 'nova:130';
        openState.destroyedStellars = [];

        await expectAsync(ledger.transact('tok-dual', {
            action: 'open',
            revision: authority.balance.revision,
            planet: destroyedPlanet.id,
            state: openState,
        })).toBeRejectedWithError(/Doomed World has been destroyed/);
        expect(authority.landed).toBeUndefined();

        // Non-destroyed planet in the same system remains landable.
        const okResult = await ledger.transact('tok-dual', {
            action: 'open',
            revision: authority.balance.revision,
            planet: safePlanet.id,
            state: openState,
        });
        expect(okResult.landed).toBe(safePlanet.id);
    });

    it('handles compact missionBits JSON nulls, over-limit rejection, clear trimming, and wingmate Immer deltas without holes', () => {
        // 1. Sparse array JSON round-trip produces nulls, which MissionBitsCodec decodes cleanly as false.
        const sparse: boolean[] = [];
        sparse[10] = true;
        const jsonRoundTripped: unknown = JSON.parse(JSON.stringify(sparse));
        expect(Array.isArray(jsonRoundTripped)).toBeTrue();
        expect((jsonRoundTripped as unknown[])[0]).toBeNull();
        expect(MissionBitsCodec.is(jsonRoundTripped)).toBeTrue();
        const decodedSparse = MissionBitsCodec.decode(jsonRoundTripped);
        expect(decodedSparse._tag).toBe('Right');
        if (decodedSparse._tag === 'Right') {
            expect(decodedSparse.right.length).toBe(11);
            expect(decodedSparse.right[0]).toBeFalse();
            expect(decodedSparse.right[10]).toBeTrue();
        }

        // 2. is() and decode() agree on rejecting arrays exceeding MAX_MISSION_BITS.
        const overLimit = new Array<boolean>(MAX_MISSION_BITS + 1).fill(false);
        expect(MissionBitsCodec.is(overLimit)).toBeFalse();
        expect(MissionBitsCodec.decode(overLimit)._tag).toBe('Left');

        // 3. Clearing trailing true bits trims both setMissionBit and NCB writeBit.
        const trimmedBits: boolean[] = [];
        setMissionBit(trimmedBits, 50, true);
        expect(trimmedBits.length).toBe(51);
        setMissionBit(trimmedBits, 50, false);
        expect(trimmedBits.length).toBe(0);

        const ncbBits: boolean[] = [];
        executeSetOperations(parseSetExpression('b20 !b20'), ncbBits);
        expect(ncbBits.length).toBe(0);

        // 4. Wingmate Immer delta projection coalesces missionBits patches into a hole-free compact array.
        const subject = createInitialPlayerState();
        subject.wingId = 'wing-alpha';
        setMissionBit(subject.missionBits, 1, true);
        const wingmateState = createInitialPlayerState();
        wingmateState.wingId = 'wing-alpha';
        const wingmateEntity = new Entity('wingmate')
            .addComponent(PlayerStateComponent, wingmateState);

        const observerCopy = projectPlayerStateForObserver(subject, wingmateEntity) as Record<string, any>;
        expect(observerCopy.missionBits).toEqual([false, true]);

        // Set high bit 50 on subject -> diffValues produces patches; filter for wingmate & applyPatches.
        const afterSet = cloneValue(subject);
        setMissionBit(afterSet.missionBits, 50, true);
        const setPatches = diffValues(subject, afterSet);
        const filteredSet = filterPlayerStateDeltaForObserver(
            setPatches,
            afterSet.wingId,
            wingmateEntity,
            afterSet.missionBits,
        );
        expect(Array.isArray(filteredSet)).toBeTrue();
        const observerAfterSet = applyPatches(observerCopy, filteredSet as any);
        expect(observerAfterSet.missionBits.length).toBe(51);
        for (let i = 0; i < 50; i++) {
            expect(observerAfterSet.missionBits[i]).toBe(i === 1);
        }
        expect(observerAfterSet.missionBits[50]).toBeTrue();

        // Clear bit 50 -> wingmate cleanly shrinks back to [false, true] without holes or length drift.
        const afterClear = cloneValue(afterSet);
        setMissionBit(afterClear.missionBits, 50, false);
        const clearPatches = diffValues(afterSet, afterClear);
        const filteredClear = filterPlayerStateDeltaForObserver(
            clearPatches,
            afterClear.wingId,
            wingmateEntity,
            afterClear.missionBits,
        );
        const observerAfterClear = applyPatches(observerAfterSet, filteredClear as any);
        expect(observerAfterClear.missionBits).toEqual([false, true]);
    });

    it('deduplicates markers in World.addAnyMarker and defaults per-world Conquest resources cleanly', () => {
        const markerWorld = new World('marker-dedupe-test');
        addNpcAIPhases(markerWorld);
        const firstCount = (markerWorld as unknown as { sortables: unknown[] }).sortables.length;
        addNpcAIPhases(markerWorld);
        addNpcAIPhases(markerWorld);
        addNpcAIPhases(markerWorld);
        addNpcAIPhases(markerWorld);
        const afterCount = (markerWorld as unknown as { sortables: unknown[] }).sortables.length;
        expect(afterCount).toBe(firstCount);

        const makeConquestWorld = () => {
            const world = new World('conquest-defaults-test');
            world.resources.set(GameDataResource, new MockGameData());
            world.resources.set(SystemIdResource, CONQUEST_SOL_SYSTEM);
            world.resources.set(PlatformResource, 'node');
            world.resources.set(TimeResource, { time: 1_000, delta_ms: 16, delta_s: 0.016, frame: 0 });
            world.resources.set(EntityBudgetResource, createEntityBudget('modern'));
            world.addPlugin(ConquestModePlugin);
            return world;
        };
        const world1 = makeConquestWorld();
        const world2 = makeConquestWorld();
        expect(world1.resources.get(ConquestMatchControllerResource)).toBeDefined();
        expect(world2.resources.get(ConquestMatchControllerResource)).toBeDefined();
        expect(world1.resources.get(ConquestMatchControllerResource))
            .not.toBe(world2.resources.get(ConquestMatchControllerResource));
        expect(world1.resources.get(ConquestBotTransferQueueResource)).toBeDefined();
        expect(world2.resources.get(ConquestBotTransferQueueResource)).toBeDefined();
        expect(world1.resources.get(ConquestBotTransferQueueResource))
            .not.toBe(world2.resources.get(ConquestBotTransferQueueResource));
    });
});
