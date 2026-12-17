import 'jasmine';
import { getDefaultShipData } from 'novadatainterface/ShipData';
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
import { createEntityBudget, EntityBudgetResource } from './entity_budget';
import { HiredEscortComponent } from './escort_plugin';
import { WeaponConstructors } from './fire_weapon_plugin';
import { FleetMemberComponent } from './fleet_component';
import { GameDataResource } from './game_data_resource';
import { ArmorComponent, ShieldComponent } from './health_plugin';
import { JumpStateComponent } from './jump_plugin';
import { makeNpc } from './make_npc';
import { MissionShipComponent } from './mission_ship_plugin';
import { GovtComponent } from './npc_components';
import { PatrolComponent } from './patrol_plugin';
import { PlatformResource } from './platform_plugin';
import {
    createInitialPlayerState,
    decodePlayerState,
    diffMissionBits,
    hasMissionBit,
    PlayerStateCodec,
    PlayerStateComponent,
    setMissionBit,
    toPersistentPlayerState,
} from './player_state';
import { ServerReconciliationStore } from './server_reconciliation';
import { Stat } from './stat';
import { SystemIdResource } from './system_id_resource';
import { extractTrackedNpcShip } from './system_state_tracker';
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
});
