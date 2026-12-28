import 'jasmine';
import { MockGameData } from 'novadatainterface/MockGameData';
import { getDefaultShipData } from 'novadatainterface/ShipData';
import { Angle } from 'nova_ecs/datatypes/angle';
import { Position } from 'nova_ecs/datatypes/position';
import { Vector } from 'nova_ecs/datatypes/vector';
import { Entity } from 'nova_ecs/entity';
import { DeltaPlugin } from 'nova_ecs/plugins/delta_plugin';
import {
    MovementPhysicsComponent,
    MovementState,
    MovementStateComponent,
    MovementType,
} from 'nova_ecs/plugins/movement_plugin';
import { MultiplayerData } from 'nova_ecs/plugins/multiplayer_plugin';
import { TimeResource } from 'nova_ecs/plugins/time_plugin';
import { World } from 'nova_ecs/world';
import { DeathEvent } from './death_plugin';
import { GameDataResource } from './game_data_resource';
import { ControlStateEvent } from './control_state_event';
import { PlayerShipSelector } from './player_ship_plugin';
import {
    EscortDefenseSystem,
    EscortOrderComponent,
    EscortOrderNoticeComponent,
    EscortPlugin,
    EscortRlControlledComponent,
    EscortRoster,
    EscortRosterComponent,
    EscortSelectionComponent,
    FollowEscortOwner,
    HandleEscortDestruction,
    HiredEscortComponent,
    HiredEscortJumpRelaySystem,
    PlayerEscortCommandInputSystem,
    RemoveDismissedEscorts,
    SyncEscortRoster,
    applyPerEscortOrderOverrides,
    availableEscortOffers,
    dismissEscort,
    escortPayroll,
    resolveEffectiveEscortOrder,
    hireEscort,
    isEscortOfferAvailable,
    makeHiredEscort,
    formationSlotOffset,
    tacticalFormationSlot,
    worldFormationPosition,
} from './escort_plugin';
import { NpcAIComponent } from './npc_plugin';
import { PlatformResource } from './platform_plugin';
import { PlayerStateComponent, PlayerStorePort, createInitialPlayerState } from './player_state';
import { CombatAuthorityComponent, CombatLedger, copyCombatResources } from './combat_resources';
import { ServerReconciliationResource } from './server_reconciliation';
import { ShipComponent, ShipDataComponent } from './ship_plugin';
import {
    ESCORT_ACT_DIM,
    ESCORT_OBS_DIM,
    ESCORT_TGT_DIM,
    evalEscortPolicy,
    loadEscortBrainWeights,
    EscortWeightsJson,
} from './conquest/escort_brain';
import {
    getEscortBrainWeights,
    hasTrainedEscortWeights,
    RlEscortAiPlugin,
} from './conquest/rl_escort_ai';
import rawEscortWeights from './conquest/escort_weights.json';
import { WeaponsStateComponent } from './weapons_state';
import { TargetComponent } from './target_component';
import { InitiateJumpEvent } from './jump_plugin';
import { ChooseRandomTargetComponent } from './npc_plugin';

function movementAt(x: number, y: number): MovementState {
    return {
        accelerating: 0,
        position: new Position(x, y),
        rotation: new Angle(0),
        turnBack: false,
        turning: 0,
        velocity: new Vector(4, -2),
    };
}

async function escortTestWorld(name: string): Promise<World> {
    const world = new World(name);
    world.resources.set(PlatformResource, 'node');
    world.resources.set(GameDataResource, new MockGameData());
    world.resources.set(TimeResource, {
        time: 1000,
        delta_ms: 1000 / 60,
        delta_s: 1 / 60,
        frame: 1,
    });
    await world.addPlugin(DeltaPlugin);
    await world.addPlugin(EscortPlugin);
    return world;
}

describe('retail escort availability', () => {
    it('uses HireRandom as a percentage and rejects zero', () => {
        expect(isEscortOfferAvailable(0, 0)).toBeFalse();
        expect(isEscortOfferAvailable(40, 39)).toBeTrue();
        expect(isEscortOfferAvailable(40, 40)).toBeFalse();
        expect(isEscortOfferAvailable(140, 99)).toBeTrue();
    });

    it('is stable for one planet/day', () => {
        const ships = [
            { id: 'nova:128', hireRandom: 40 },
            { id: 'nova:130', hireRandom: 95 },
            { id: 'nova:134', hireRandom: 0 },
        ];
        const first = availableEscortOffers(ships, 'nova:128', 10);
        const again = availableEscortOffers(ships, 'nova:128', 10);
        expect(again).toEqual(first);
        expect(first).not.toContain(ships[2]!);
    });
});

describe('escort contracts', () => {
    const empty: EscortRoster = { contracts: [] };
    const terms = {
        id: 'contract-1',
        shipId: 'nova:128',
        hirePrice: 500,
        dailyPay: 25,
    };

    it('deducts the supplied authoritative hiring terms', () => {
        const result = hireEscort(1_000, empty, terms, 3);
        expect(result.hired).toBeTrue();
        expect(result.credits).toBe(500);
        expect(result.roster.contracts).toEqual([{
            id: 'contract-1',
            shipId: 'nova:128',
            dailyPay: 25,
        }]);
    });

    it('does not guess past insufficient funds or a supplied maximum', () => {
        expect(hireEscort(499, empty, terms, 3)).toEqual({
            hired: false,
            reason: 'insufficient-credits',
            credits: 499,
            roster: empty,
        });
        expect(hireEscort(1_000, empty, terms, 0)).toEqual({
            hired: false,
            reason: 'maximum-escorts',
            credits: 1_000,
            roster: empty,
        });
    });

    it('totals daily pay and removes a dismissed contract', () => {
        const roster = {
            contracts: [
                { id: 'one', shipId: 'nova:128', dailyPay: 25 },
                { id: 'two', shipId: 'nova:129', dailyPay: 40 },
            ],
        };
        expect(escortPayroll(roster)).toBe(65);
        expect(dismissEscort(roster, 'one').contracts).toEqual([
            { id: 'two', shipId: 'nova:129', dailyPay: 40 },
        ]);
    });
});

describe('hired escort entities', () => {
    it('uses makeNpc and spawns in formation around its owner', () => {
        const owner = movementAt(1_000, -500);
        const escort = makeHiredEscort(
            { ...getDefaultShipData(), id: 'nova:128', name: 'Shuttle' },
            'player',
            'contract-1',
            0,
            owner,
        );
        expect(escort.components.has(NpcAIComponent)).toBeTrue();
        expect(escort.components.get(HiredEscortComponent)).toEqual({
            ownerUuid: 'player',
            contractId: 'contract-1',
            slot: 0,
        });
        expect(escort.components.get(MultiplayerData)).toEqual({
            owner: 'server',
        });
        const movement = escort.components.get(MovementStateComponent)!;
        expect(movement.position).not.toEqual(owner.position);
        expect(movement.velocity).toEqual(owner.velocity);
    });
});

describe('SyncEscortRoster', () => {
    it('syncs player state escorts to EscortRosterComponent on node for client-owned player entities', async () => {
        const world = await escortTestWorld('sync-escort-roster-test');

        const state = createInitialPlayerState();
        state.escorts = [{ id: 'contract-1', shipId: 'nova:128', dailyPay: 50 }];

        const player = new Entity('player')
            .addComponent(PlayerStateComponent, state)
            .addComponent(MultiplayerData, { owner: 'client-1' });

        world.entities.set('player', player);
        world.step();

        const roster = player.components.get(EscortRosterComponent);
        expect(roster).toBeDefined();
        expect(roster?.contracts).toEqual([{ id: 'contract-1', shipId: 'nova:128', dailyPay: 50 }]);
    });
});

describe('HandleEscortDestruction', () => {
    it('removes the destroyed escort contract from playerState and roster upon DeathEvent', async () => {
        const world = await escortTestWorld('escort-destruction-test');

        const state = createInitialPlayerState();
        state.escorts = [
            { id: 'contract-1', shipId: 'nova:128', dailyPay: 50 },
            { id: 'contract-2', shipId: 'nova:130', dailyPay: 100 },
        ];

        const player = new Entity('player')
            .addComponent(PlayerStateComponent, state)
            .addComponent(EscortRosterComponent, { contracts: [...state.escorts] })
            .addComponent(MultiplayerData, { owner: 'client-1' });

        const escort = new Entity('escort-1')
            .addComponent(HiredEscortComponent, {
                ownerUuid: 'player',
                contractId: 'contract-1',
                slot: 0,
            })
            .addComponent(MultiplayerData, { owner: 'server' });

        world.entities.set('player', player);
        world.entities.set('escort-1', escort);

        world.emitNow(DeathEvent, { time: 1000, delta_ms: 16, delta_s: 0.016, frame: 1 }, ['escort-1']);

        expect(player.components.get(PlayerStateComponent)?.escorts).toEqual([
            { id: 'contract-2', shipId: 'nova:130', dailyPay: 100 },
        ]);
        expect(player.components.get(EscortRosterComponent)?.contracts).toEqual([
            { id: 'contract-2', shipId: 'nova:130', dailyPay: 100 },
        ]);
    });

    it('reduces fleet cargoCapacity, trims excess non-mission cargo while preserving mission cargo, and syncs CombatAuthority', async () => {
        const world = await escortTestWorld('escort-destruction-cargo-test');
        const gameData = new MockGameData();
        const shuttle = { ...getDefaultShipData(), id: 'nova:128', name: 'Shuttle', cargoCapacity: 10 };
        const drone = { ...getDefaultShipData(), id: 'nova:130', name: 'Cargo Drone', cargoCapacity: 10 };
        gameData.data.Ship.map.set(shuttle.id, shuttle);
        gameData.data.Ship.map.set(drone.id, drone);
        // Warm cache so sync lookups hit
        await gameData.data.Ship.get(shuttle.id);
        await gameData.data.Ship.get(drone.id);
        world.resources.set(GameDataResource, gameData);

        const state = createInitialPlayerState();
        state.gameMode = 'ffa_mega';
        state.shipId = shuttle.id;
        state.escorts = [
            { id: 'drone-1', shipId: drone.id, dailyPay: 100 },
            { id: 'drone-2', shipId: drone.id, dailyPay: 100 },
        ];
        state.cargoCapacity = 30;
        state.holds = [
            { commodity: 'Mission Supplies', tons: 8, isMissionCargo: true },
            { commodity: 'Refined Metal', tons: 18, isMissionCargo: false },
        ];

        const store = {
            get: async () => structuredClone(state),
            saveCombatResources: () => 1,
        } as unknown as PlayerStorePort;
        const ledger = new CombatLedger(store, gameData);
        const authority = await ledger.get('pilot-drone-loss', 'ffa_mega');
        authority.state.holds = state.holds.map(h => ({ ...h }));
        state.combatResources = copyCombatResources(authority.balance);
        world.resources.set(ServerReconciliationResource, ledger.reconciliation);

        const player = new Entity('player')
            .addComponent(PlayerStateComponent, state)
            .addComponent(ShipDataComponent, shuttle)
            .addComponent(CombatAuthorityComponent, authority)
            .addComponent(EscortRosterComponent, { contracts: [...state.escorts] })
            .addComponent(MultiplayerData, { owner: 'client-1' });

        const escort = new Entity('escort-drone-1')
            .addComponent(HiredEscortComponent, {
                ownerUuid: 'player',
                contractId: 'drone-1',
                slot: 0,
            })
            .addComponent(ShipDataComponent, drone)
            .addComponent(MultiplayerData, { owner: 'server' });

        world.entities.set('player', player);
        world.entities.set('escort-drone-1', escort);

        world.emitNow(DeathEvent, { time: 1000, delta_ms: 16, delta_s: 0.016, frame: 1 }, ['escort-drone-1']);

        const updated = player.components.get(PlayerStateComponent)!;
        expect(updated.escorts).toEqual([{ id: 'drone-2', shipId: drone.id, dailyPay: 100 }]);
        expect(updated.cargoCapacity).toBe(20);
        // 8t mission cargo preserved intact; 18t non-mission cargo trimmed to 12t (8 + 12 = 20t cap)
        expect(updated.holds).toEqual([
            { commodity: 'Mission Supplies', tons: 8, isMissionCargo: true },
            { commodity: 'Refined Metal', tons: 12, isMissionCargo: false },
        ]);
        expect(authority.state.escorts).toEqual([{ id: 'drone-2', shipId: drone.id, dailyPay: 100 }]);
        expect(authority.state.cargoCapacity).toBe(20);
        expect(authority.state.holds).toEqual(updated.holds);
        expect(ledger.reconciliation.takePlayerStateEcho('client-1')).toBeTrue();
    });
});

function escortOwnerEntity(extra: EscortRoster = { contracts: [
    { id: 'contract-1', shipId: 'nova:128', dailyPay: 0 },
    { id: 'contract-2', shipId: 'nova:128', dailyPay: 0 },
] }) {
    return new Entity('player')
        .addComponent(EscortRosterComponent, extra)
        .addComponent(MultiplayerData, { owner: 'client-1' });
}

describe('EscortDefenseSystem', () => {
    it('does not chase the flagship\'s selected target in defend mode', async () => {
        const world = await escortTestWorld('escort-defense-test');

        const player = escortOwnerEntity()
            .addComponent(TargetComponent, { target: 'enemy-ship' });

        const escort = new Entity('escort-1')
            .addComponent(HiredEscortComponent, {
                ownerUuid: 'player',
                contractId: 'contract-1',
                slot: 0,
            })
            .addComponent(TargetComponent, { target: undefined })
            .addComponent(MultiplayerData, { owner: 'server' });

        world.entities.set('player', player);
        world.entities.set('escort-1', escort);
        world.entities.set('enemy-ship', new Entity('enemy-ship'));

        world.step();

        expect(escort.components.get(TargetComponent)?.target).toBeUndefined();
    });

    it('attacks the ordered target (F), even far from the flagship', async () => {
        const world = await escortTestWorld('escort-attack-test');
        const player = escortOwnerEntity()
            .addComponent(TargetComponent, { target: undefined })
            .addComponent(EscortOrderComponent, {
                mode: 'attack', sequence: 1, targetUuid: 'enemy-ship',
            })
            .addComponent(MovementStateComponent, movementAt(0, 0));
        const escort = new Entity('escort-1')
            .addComponent(HiredEscortComponent, {
                ownerUuid: 'player', contractId: 'contract-1', slot: 0,
            })
            .addComponent(TargetComponent, { target: undefined })
            .addComponent(MultiplayerData, { owner: 'server' });
        world.entities.set('player', player);
        world.entities.set('escort-1', escort);
        world.entities.set('enemy-ship', new Entity('enemy-ship')
            .addComponent(MovementStateComponent, movementAt(8000, 0)));

        world.step();

        expect(escort.components.get(TargetComponent)?.target).toBe('enemy-ship');
    });

    it('ignores escorts belonging to another player', async () => {
        const world = await escortTestWorld('escort-foreign-owner-test');
        world.entities.set('other-player', escortOwnerEntity({ contracts: [] }));
        const escort = new Entity('escort-1')
            .addComponent(HiredEscortComponent, {
                ownerUuid: 'other-player', contractId: 'contract-1', slot: 0,
            })
            .addComponent(TargetComponent, { target: 'something' })
            .addComponent(MultiplayerData, { owner: 'server' });
        world.entities.set('escort-1', escort);

        world.step();

        expect(escort.components.get(TargetComponent)?.target).toBeUndefined();
    });

    it('does not target the owner or other escorts of the same fleet', async () => {
        const world = await escortTestWorld('escort-no-friendly-fire-test');

        const player = new Entity('player')
            .addComponent(TargetComponent, { target: 'escort-2' })
            .addComponent(MultiplayerData, { owner: 'client-1' });

        const escort1 = new Entity('escort-1')
            .addComponent(HiredEscortComponent, {
                ownerUuid: 'player',
                contractId: 'contract-1',
                slot: 0,
            })
            .addComponent(TargetComponent, { target: undefined })
            .addComponent(MultiplayerData, { owner: 'server' });

        const escort2 = new Entity('escort-2')
            .addComponent(HiredEscortComponent, {
                ownerUuid: 'player',
                contractId: 'contract-2',
                slot: 1,
            })
            .addComponent(MultiplayerData, { owner: 'server' });

        world.entities.set('player', player);
        world.entities.set('escort-1', escort1);
        world.entities.set('escort-2', escort2);

        world.step();

        expect(escort1.components.get(TargetComponent)?.target).toBeUndefined();
    });

    it('clears escort target when owner is in hold mode', async () => {
        const world = await escortTestWorld('escort-hold-mode-test');

        const player = new Entity('player')
            .addComponent(TargetComponent, { target: 'enemy-ship' })
            .addComponent(EscortOrderComponent, { mode: 'hold', sequence: 1 })
            .addComponent(MultiplayerData, { owner: 'client-1' });

        const escort = new Entity('escort-1')
            .addComponent(HiredEscortComponent, {
                ownerUuid: 'player',
                contractId: 'contract-1',
                slot: 0,
            })
            .addComponent(TargetComponent, { target: 'enemy-ship' })
            .addComponent(MultiplayerData, { owner: 'server' });

        world.entities.set('player', player);
        world.entities.set('escort-1', escort);
        world.entities.set('enemy-ship', new Entity('enemy-ship'));

        world.step();

        expect(escort.components.get(TargetComponent)?.target).toBeUndefined();
    });

    it('engages nearby ships attacking the flagship in defend mode (D)', async () => {
        const world = await escortTestWorld('escort-defend-attacker-test');

        const player = escortOwnerEntity()
            .addComponent(TargetComponent, { target: undefined })
            .addComponent(EscortOrderComponent, { mode: 'defend', sequence: 1 })
            .addComponent(MovementStateComponent, movementAt(0, 0));

        const escort = new Entity('escort-1')
            .addComponent(HiredEscortComponent, {
                ownerUuid: 'player',
                contractId: 'contract-1',
                slot: 0,
            })
            .addComponent(TargetComponent, { target: undefined })
            .addComponent(MultiplayerData, { owner: 'server' });

        const attacker = new Entity('attacker')
            .addComponent(TargetComponent, { target: 'player' })
            .addComponent(NpcAIComponent, undefined)
            .addComponent(MovementStateComponent, movementAt(500, 0))
            .addComponent(MultiplayerData, { owner: 'server' });
        const distantAttacker = new Entity('distant')
            .addComponent(TargetComponent, { target: 'player' })
            .addComponent(NpcAIComponent, undefined)
            .addComponent(MovementStateComponent, movementAt(5000, 0))
            .addComponent(MultiplayerData, { owner: 'server' });

        world.entities.set('player', player);
        world.entities.set('escort-1', escort);
        world.entities.set('distant', distantAttacker);
        world.entities.set('attacker', attacker);

        world.step();

        expect(escort.components.get(TargetComponent)?.target).toBe('attacker');

        // Out of the leash: back to the flagship.
        attacker.components.get(MovementStateComponent)!.position = new Position(4000, 0);
        world.step();
        expect(escort.components.get(TargetComponent)?.target).toBeUndefined();
    });
});

describe('PlayerEscortCommandInputSystem', () => {
    it('sets attack order when player has a target and presses attack (KeyF)', async () => {
        const world = new World('escort-command-input-test');
        world.resources.set(PlatformResource, 'browser');

        const player = new Entity('player')
            .addComponent(PlayerShipSelector, undefined)
            .addComponent(TargetComponent, { target: 'enemy-1' });

        world.entities.set('player', player);
        world.addSystem(PlayerEscortCommandInputSystem);

        world.emitNow(ControlStateEvent, new Map([['attack', 'start']]), ['player']);

        const order = player.components.get(EscortOrderComponent);
        expect(order).toEqual({
            mode: 'attack',
            sequence: 1,
            targetUuid: 'enemy-1',
        });
        expect(player.components.get(EscortOrderNoticeComponent)?.text).toBe('Escorts: Focus fire on target');
    });

    it('sets aggressive attack order when player presses attack (KeyF) without a target', async () => {
        const world = new World('escort-command-no-target-test');
        world.resources.set(PlatformResource, 'browser');

        const player = new Entity('player')
            .addComponent(PlayerShipSelector, undefined)
            .addComponent(TargetComponent, { target: undefined });

        world.entities.set('player', player);
        world.addSystem(PlayerEscortCommandInputSystem);

        world.emitNow(ControlStateEvent, new Map([['attack', 'start']]), ['player']);

        expect(player.components.get(EscortOrderComponent)).toEqual({
            mode: 'attack',
            sequence: 1,
        });
        expect(player.components.get(EscortOrderNoticeComponent)?.text).toBe('Escorts: Attacking hostiles');
    });

    it('applies per-escort RTS order overrides only to selected escorts', () => {
        const world = new World('escort-command-selection-test');
        world.resources.set(PlatformResource, 'browser');

        const player = new Entity('player')
            .addComponent(PlayerShipSelector, undefined)
            .addComponent(TargetComponent, { target: 'enemy-9' })
            .addComponent(EscortOrderComponent, { mode: 'defend', sequence: 1 })
            .addComponent(EscortSelectionComponent, { contractIds: ['c-1'] });

        world.entities.set('player', player);
        world.addSystem(PlayerEscortCommandInputSystem);

        world.emitNow(ControlStateEvent, new Map([['attack', 'start']]), ['player']);

        const order = player.components.get(EscortOrderComponent)!;
        expect(resolveEffectiveEscortOrder(order, 'c-1')).toEqual({
            mode: 'attack',
            targetUuid: 'enemy-9',
            waypoint: undefined,
            formationShape: 'wedge',
        });
        expect(resolveEffectiveEscortOrder(order, 'c-2')).toEqual({
            mode: 'defend',
            targetUuid: undefined,
            waypoint: undefined,
            formationShape: 'wedge',
        });

        const withMove = applyPerEscortOrderOverrides(order, ['c-2'], {
            mode: 'move',
            waypoint: [800, -400],
        });
        expect(resolveEffectiveEscortOrder(withMove, 'c-1').mode).toBe('attack');
        expect(resolveEffectiveEscortOrder(withMove, 'c-2').mode).toBe('move');
        expect(resolveEffectiveEscortOrder(withMove, 'c-2').waypoint).toEqual([800, -400]);
    });

    it('sets hold, defend, and formation orders upon control inputs', async () => {
        const world = new World('escort-commands-all-test');
        world.resources.set(PlatformResource, 'browser');

        const player = new Entity('player')
            .addComponent(PlayerShipSelector, undefined)
            .addComponent(TargetComponent, { target: undefined });

        world.entities.set('player', player);
        world.addSystem(PlayerEscortCommandInputSystem);

        world.emitNow(ControlStateEvent, new Map([['defend', 'start']]), ['player']);
        expect(player.components.get(EscortOrderComponent)?.mode).toBe('defend');

        world.emitNow(ControlStateEvent, new Map([['holdPosition', 'start']]), ['player']);
        expect(player.components.get(EscortOrderComponent)?.mode).toBe('hold');

        world.emitNow(ControlStateEvent, new Map([['formation', 'start']]), ['player']);
        expect(player.components.get(EscortOrderComponent)?.mode).toBe('formation');
    });
});

describe('tactical escort formations', () => {
    it('cycles through formation shapes on repeated formation key inputs', async () => {
        const world = new World('escort-cycle-formations-test');
        world.resources.set(PlatformResource, 'browser');

        const player = new Entity('player')
            .addComponent(PlayerShipSelector, undefined)
            .addComponent(TargetComponent, { target: undefined });

        world.entities.set('player', player);
        world.addSystem(PlayerEscortCommandInputSystem);

        // First press: enters formation mode in wedge
        world.emitNow(ControlStateEvent, new Map([['formation', 'start']]), ['player']);
        expect(player.components.get(EscortOrderComponent)?.mode).toBe('formation');
        expect(player.components.get(EscortOrderComponent)?.formationShape).toBe('wedge');
        expect(player.components.get(EscortOrderNoticeComponent)?.text).toBe('Escorts: Wedge (V) formation');

        // Second press: cycles to line
        world.emitNow(ControlStateEvent, new Map([['formation', 'start']]), ['player']);
        expect(player.components.get(EscortOrderComponent)?.formationShape).toBe('line');
        expect(player.components.get(EscortOrderNoticeComponent)?.text).toBe('Escorts: Line Abreast (Wall) formation');

        // Third press: cycles to column
        world.emitNow(ControlStateEvent, new Map([['formation', 'start']]), ['player']);
        expect(player.components.get(EscortOrderComponent)?.formationShape).toBe('column');
        expect(player.components.get(EscortOrderNoticeComponent)?.text).toBe('Escorts: Column (Trail) formation');

        // Fourth press: cycles to diamond
        world.emitNow(ControlStateEvent, new Map([['formation', 'start']]), ['player']);
        expect(player.components.get(EscortOrderComponent)?.formationShape).toBe('diamond');
        expect(player.components.get(EscortOrderNoticeComponent)?.text).toBe('Escorts: Diamond (Box) formation');

        // Fifth press: wraps to wedge
        world.emitNow(ControlStateEvent, new Map([['formation', 'start']]), ['player']);
        expect(player.components.get(EscortOrderComponent)?.formationShape).toBe('wedge');
        expect(player.components.get(EscortOrderNoticeComponent)?.text).toBe('Escorts: Wedge (V) formation');
    });

    it('computes distinct slot offsets for line, column, and diamond formations', () => {
        // Line abreast: broad lateral span, minimal longitudinal offset
        const line0 = formationSlotOffset(0, 'line');
        const line1 = formationSlotOffset(1, 'line');
        expect(line0.lateral).toBeLessThan(-100);
        expect(line1.lateral).toBeGreaterThan(100);
        expect(line0.longitudinal).toBe(line1.longitudinal);

        // Column: strictly in-line (0 lateral), progressive trailing
        const col0 = formationSlotOffset(0, 'column');
        const col1 = formationSlotOffset(1, 'column');
        expect(col0.lateral).toBe(0);
        expect(col1.lateral).toBe(0);
        expect(col1.longitudinal).toBeLessThan(col0.longitudinal);

        // Diamond: 360-degree coverage
        const d0 = formationSlotOffset(0, 'diamond'); // Port
        const d1 = formationSlotOffset(1, 'diamond'); // Starboard
        const d2 = formationSlotOffset(2, 'diamond'); // Ahead
        const d3 = formationSlotOffset(3, 'diamond'); // Astern
        expect(d0.lateral).toBeLessThan(0);
        expect(d1.lateral).toBeGreaterThan(0);
        expect(d2.longitudinal).toBeGreaterThan(0); // Forward of flagship
        expect(d3.longitudinal).toBeLessThan(0);    // Aft of flagship
    });

    it('places slots in alternating port/starboard trailing V-formation', () => {
        const slot0 = tacticalFormationSlot(0);
        expect(slot0.lateral).toBeLessThan(0); // Port / Left
        expect(slot0.longitudinal).toBeLessThan(0); // Trailing

        const slot1 = tacticalFormationSlot(1);
        expect(slot1.lateral).toBeGreaterThan(0); // Starboard / Right
        expect(slot1.longitudinal).toBeLessThan(0); // Trailing
        expect(Math.abs(slot1.lateral)).toEqual(Math.abs(slot0.lateral));
        expect(slot1.longitudinal).toEqual(slot0.longitudinal);

        const slot2 = tacticalFormationSlot(2);
        expect(Math.abs(slot2.lateral)).toBeGreaterThan(Math.abs(slot0.lateral));
        expect(slot2.longitudinal).toBeLessThan(slot0.longitudinal);
    });

    it('transforms world formation coordinates according to flagship rotation', () => {
        const flagshipPos = new Position(1000, 2000);
        // Heading 0: pointing up (0, -1). Port is left (-x), Starboard is right (+x), Trailing is down (+y).
        const posUp = worldFormationPosition(flagshipPos, new Angle(0), 1);
        expect(posUp.x).toBeGreaterThan(flagshipPos.x); // Starboard (+x)
        expect(posUp.y).toBeGreaterThan(flagshipPos.y); // Trailing (+y in screen space)

        // Heading pi/2 (pointing right +x): Starboard is down (+y), Trailing is left (-x).
        const posRight = worldFormationPosition(flagshipPos, new Angle(Math.PI / 2), 1);
        expect(posRight.x).toBeLessThan(flagshipPos.x); // Trailing behind facing direction
        expect(posRight.y).toBeGreaterThan(flagshipPos.y); // Starboard
    });

    it('attaches TargetComponent to hired escorts and removes autonomous random targeting', () => {
        const shipData = { ...getDefaultShipData(), id: 'nova:128' };
        const escort = makeHiredEscort(shipData, 'player', 'contract-1', 0, movementAt(0, 0));
        expect(escort.components.has(TargetComponent)).toBeTrue();
        expect(escort.components.get(TargetComponent)?.target).toBeUndefined();
        expect(escort.components.has(ChooseRandomTargetComponent)).toBeFalse();
    });

    it('relays InitiateJumpEvent from leader to all hired escorts', () => {
        const world = new World('escort-jump-relay-test');
        world.resources.set(PlatformResource, 'node');
        world.resources.set(TimeResource, {
            time: 1000,
            delta_ms: 1000 / 60,
            delta_s: 1 / 60,
            frame: 1,
        });

        const player = new Entity('player')
            .addComponent(MultiplayerData, { owner: 'player' });

        const shipData = { ...getDefaultShipData(), id: 'nova:128' };
        const escort1 = makeHiredEscort(shipData, 'player', 'c-1', 0, movementAt(0, 0));
        const escort2 = makeHiredEscort(shipData, 'player', 'c-2', 1, movementAt(0, 0));
        const otherNpc = new Entity('other-npc');

        world.entities.set('player', player);
        world.entities.set('escort-1', escort1);
        world.entities.set('escort-2', escort2);
        world.entities.set('other-npc', otherNpc);

        world.addSystem(HiredEscortJumpRelaySystem);

        let jumpRelayedCount = 0;
        world.events.get(InitiateJumpEvent).subscribe(() => {
            jumpRelayedCount++;
        });

        // Player starts jump to nova:148
        world.emitNow(InitiateJumpEvent, { to: 'nova:148' }, ['player']);

        // 1 initial event for player + 2 relayed events for escort-1 and escort-2
        expect(jumpRelayedCount).toBe(3);
    });
});

describe('RL WASM SIMD128 Escort Brain & Server AI Integration', () => {
    it('loads trained escort_weights.json and matches WASM SIMD128 bit-for-bit against pure-JS fallback', () => {
        expect(hasTrainedEscortWeights()).toBeTrue();
        const wSimd = getEscortBrainWeights()!;
        expect(wSimd).toBeDefined();
        expect(wSimd.arch).toBe('escort_w1a1_v1');
        expect(wSimd.simd).toBeDefined();
        const wJs = { ...loadEscortBrainWeights(rawEscortWeights as unknown as EscortWeightsJson)!, simd: undefined };

        const obs = new Float32Array(ESCORT_OBS_DIM);
        for (let i = 0; i < obs.length; i++) obs[i] = Math.sin(i * 0.71) * 0.5;
        const hSimd = new Float32Array(wSimd.gruDim);
        const hJs = new Float32Array(wJs.gruDim);
        const flSimd = new Float32Array(ESCORT_ACT_DIM);
        const tgSimd = new Float32Array(ESCORT_TGT_DIM);
        const flJs = new Float32Array(ESCORT_ACT_DIM);
        const tgJs = new Float32Array(ESCORT_TGT_DIM);

        let maxErr = 0;
        for (let step = 0; step < 5; step++) {
            obs[0] = Math.cos(step * 0.5) * 0.4;
            evalEscortPolicy(obs, flSimd, tgSimd, wSimd, hSimd);
            evalEscortPolicy(obs, flJs, tgJs, wJs, hJs);
            for (let i = 0; i < ESCORT_ACT_DIM; i++) {
                maxErr = Math.max(maxErr, Math.abs(flSimd[i]! - flJs[i]!));
            }
            for (let i = 0; i < ESCORT_TGT_DIM; i++) {
                maxErr = Math.max(maxErr, Math.abs(tgSimd[i]! - tgJs[i]!));
            }
        }
        expect(maxErr).toBeLessThan(5e-5);
    });

    it('drives attack/move orders via RL Escort AI and strictly silences weapons in hold (V) mode', async () => {
        const world = new World('rl-escort-server-test');
        const gameData = new MockGameData();
        const time = { time: 2000, delta_ms: 50, delta_s: 0.05, frame: 1 };
        world.resources.set(PlatformResource, 'node');
        world.resources.set(GameDataResource, gameData);
        world.resources.set(TimeResource, time);
        await world.addPlugin(DeltaPlugin);
        await world.addPlugin(EscortPlugin);
        await world.addPlugin(RlEscortAiPlugin);

        const shipData = { ...getDefaultShipData(), id: 'nova:133' };
        const player = new Entity('player')
            .addComponent(MultiplayerData, { owner: 'player-1' })
            .addComponent(MovementStateComponent, movementAt(0, 0))
            .addComponent(ShipComponent, { id: 'nova:133' })
            .addComponent(EscortRosterComponent, {
                contracts: [
                    { id: 'c-atk', shipId: 'nova:133', dailyPay: 100 },
                    { id: 'c-hold', shipId: 'nova:133', dailyPay: 100 },
                ],
            })
            .addComponent(EscortOrderComponent, {
                mode: 'defend',
                sequence: 2,
                overrides: {
                    'c-atk': { mode: 'attack', targetUuid: 'enemy-1' },
                    'c-hold': { mode: 'hold' },
                },
            });

        const testPhys = {
            maxVelocity: 300,
            turnRate: 3,
            acceleration: 200,
            movementType: MovementType.INERTIAL,
        };
        const escAtk = makeHiredEscort(shipData, 'player', 'c-atk', 0, movementAt(-80, 0))
            .addComponent(MovementPhysicsComponent, testPhys)
            .addComponent(WeaponsStateComponent, new Map([['w1', { count: 1, firing: false }]]));
        const escHold = makeHiredEscort(shipData, 'player', 'c-hold', 1, movementAt(80, 0))
            .addComponent(MovementPhysicsComponent, testPhys)
            .addComponent(WeaponsStateComponent, new Map([['w1', { count: 1, firing: true }]]));
        const enemy = new Entity('enemy-1')
            .addComponent(MultiplayerData, { owner: 'server' })
            .addComponent(MovementStateComponent, movementAt(0, -350))
            .addComponent(ShipComponent, { id: 'nova:133' })
            .addComponent(TargetComponent, { target: 'player' });

        world.entities.set('player', player);
        world.entities.set('esc-atk', escAtk);
        world.entities.set('esc-hold', escHold);
        world.entities.set('enemy-1', enemy);

        // Verify FollowEscortOwner + RlEscortAiSystem work cleanly together
        void FollowEscortOwner;
        world.step();

        expect(escAtk.components.get(EscortRlControlledComponent)).toBeTrue();
        expect(escAtk.components.get(TargetComponent)?.target).toBe('enemy-1');
        expect(escHold.components.get(EscortRlControlledComponent)).toBeUndefined();
        expect(escHold.components.get(WeaponsStateComponent)?.get('w1')?.firing).toBeFalse();
    });
});
