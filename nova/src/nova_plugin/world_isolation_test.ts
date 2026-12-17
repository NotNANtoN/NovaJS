import 'jasmine';
import { applyPatches, enablePatches, produceWithPatches } from 'immer';
import { getDefaultPlanetData } from 'novadatainterface/PlanetData';
import { getDefaultShipData } from 'novadatainterface/ShipData';
import { getDefaultSystemData } from 'novadatainterface/SystemData';
import { getDefaultProjectileWeaponData } from 'novadatainterface/WeaponData';
import { MockGameData } from 'novadatainterface/MockGameData';
import { Entity } from 'nova_ecs/entity';
import { Angle } from 'nova_ecs/datatypes/angle';
import { Position } from 'nova_ecs/datatypes/position';
import { Vector } from 'nova_ecs/datatypes/vector';
import { MovementPhysicsComponent, MovementStateComponent, MovementType } from 'nova_ecs/plugins/movement_plugin';
import { MultiplayerData } from 'nova_ecs/plugins/multiplayer_plugin';
import { TimeResource } from 'nova_ecs/plugins/time_plugin';
import { World } from 'nova_ecs/world';
import { BayPlugin, BayReplenishStateResource } from './bay_plugin';
import { DudeSourceComponent } from './boarding_plugin';
import {
    bindCombatOwner,
    CombatAuthorityComponent,
    combatLedger,
    hasCombatOwnerBinding,
    mergeCombatPlayerState,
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
import { GameDataResource } from './game_data_resource';
import { ArmorComponent, ShieldComponent } from './health_plugin';
import { JumpStateComponent } from './jump_plugin';
import { makeBrowserSystem } from './make_browser_system';
import { makeNpc } from './make_npc';
import { makeSystem } from './make_system';
import { MissionShipComponent } from './mission_ship_plugin';
import { executeSetOperations, parseSetExpression } from './ncb';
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
    PlayerStorePort,
    PlayerStoreResource,
    projectPlayerStateForObserver,
    setMissionBit,
    toPersistentPlayerState,
} from './player_state';
import {
    ManageClientsSystem,
    PlayerStateSnapshots,
    RemovedPeerEvent,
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

enablePatches();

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

    it('regenerates Vell-os and reactor fuel in makeBrowserSystem across all game modes', () => {
        const gameData = new MockGameData();
        gameData.data.System.map.set('nova:130', { ...getDefaultSystemData(), id: 'nova:130', planets: [] });
        const browserWorld = makeBrowserSystem('nova:130', gameData);
        const time = browserWorld.resources.get(TimeResource)!;
        time.fixedDelta_ms = 500;

        const vellosState = createInitialPlayerState();
        vellosState.gameMode = 'story';
        vellosState.shipId = 'nova:173';
        vellosState.fuel = 100;
        vellosState.combatResources = { shipId: 'nova:173', fuel: 100, ammo: {}, revision: 1 };
        const vellosShip = new Entity('vellos')
            .addComponent(PlayerStateComponent, vellosState)
            .addComponent(ShipComponent, { id: 'nova:173' })
            .addComponent(ShipDataComponent, { ...getDefaultShipData(), id: 'nova:173', fuelCapacity: 500 });

        const reactorState = createInitialPlayerState();
        reactorState.shipId = 'nova:128';
        reactorState.fuel = 100;
        const reactorShip = new Entity('reactor')
            .addComponent(PlayerStateComponent, reactorState)
            .addComponent(ShipComponent, { id: 'nova:128' })
            .addComponent(ShipDataComponent, { ...getDefaultShipData(), id: 'nova:128', fuelCapacity: 400 })
            .addComponent(ShipPhysicsComponent, {
                ...getDefaultShipData().physics,
                energy: 400,
                energyRecharge: 60,
            });

        const normalState = createInitialPlayerState();
        normalState.shipId = 'nova:128';
        normalState.fuel = 100;
        const normalShip = new Entity('normal')
            .addComponent(PlayerStateComponent, normalState)
            .addComponent(ShipComponent, { id: 'nova:128' })
            .addComponent(ShipDataComponent, { ...getDefaultShipData(), id: 'nova:128', fuelCapacity: 400 })
            .addComponent(ShipPhysicsComponent, {
                ...getDefaultShipData().physics,
                energy: 400,
                energyRecharge: 0,
            });

        browserWorld.entities.set('vellos', vellosShip);
        browserWorld.entities.set('reactor', reactorShip);
        browserWorld.entities.set('normal', normalShip);
        browserWorld.step();

        expect(vellosShip.components.get(PlayerStateComponent)!.fuel).toBeGreaterThan(100);
        expect(vellosShip.components.get(PlayerStateComponent)!.combatResources?.fuel)
            .toBe(vellosShip.components.get(PlayerStateComponent)!.fuel);
        expect(reactorShip.components.get(PlayerStateComponent)!.fuel).toBeGreaterThan(100);
        expect(normalShip.components.get(PlayerStateComponent)!.fuel).toBe(100);
    });

    it('isolates concurrent server worlds with overlapping peer IDs and unbinds combat owners on disconnect', async () => {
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

        const authA = await combatLedger(storeA, gameData).get('tok-shared');
        const authB = await combatLedger(storeB, gameData).get('tok-shared');
        authA.balance.fuel = 400;
        authA.commit();
        authB.balance.fuel = 400;
        authB.commit();
        // Deliberately bind overlapping peer ID 'peer-1' to authB last to prove worldA
        // still uses entityA's CombatAuthorityComponent and worldA's ServerReconciliationResource.
        bindCombatOwner('peer-1', authA);
        bindCombatOwner('peer-1', authB);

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

        // ManageClientsSystem removes the disconnected entity and unbinds its combat owner.
        worldB.resources.set(PlayerStoreResource, storeB);
        worldB.resources.set(PlayerStateSnapshots, new Map());
        worldB.addSystem(ManageClientsSystem);
        expect(hasCombatOwnerBinding('peer-1')).toBeTrue();
        worldB.emit(RemovedPeerEvent, 'peer-1');
        worldB.step();
        expect(worldB.entities.has('pB')).toBeFalse();
        expect(hasCombatOwnerBinding('peer-1')).toBeFalse();
        unbindCombatOwner('peer-1');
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

        // Set high bit 50 on subject -> Immer produces patches; filter for wingmate & applyPatches.
        const [afterSet, setPatches] = produceWithPatches(subject, draft => {
            setMissionBit(draft.missionBits, 50, true);
        });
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
        const [afterClear, clearPatches] = produceWithPatches(afterSet, draft => {
            setMissionBit(draft.missionBits, 50, false);
        });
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
