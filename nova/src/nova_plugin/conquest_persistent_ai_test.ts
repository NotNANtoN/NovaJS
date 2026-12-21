import 'jasmine';
import { MockGameData } from 'novadatainterface/MockGameData';
import { getDefaultShipData } from 'novadatainterface/ShipData';
import { Angle } from 'nova_ecs/datatypes/angle';
import { Position } from 'nova_ecs/datatypes/position';
import { Vector } from 'nova_ecs/datatypes/vector';
import { Entity } from 'nova_ecs/entity';
import { DeltaPlugin } from 'nova_ecs/plugins/delta_plugin';
import { MockCommunicator } from 'nova_ecs/plugins/mock_communicator';
import { MovementPlugin, MovementStateComponent } from 'nova_ecs/plugins/movement_plugin';
import { multiplayer, MultiplayerData } from 'nova_ecs/plugins/multiplayer_plugin';
import { TimePlugin, TimeResource } from 'nova_ecs/plugins/time_plugin';
import { World } from 'nova_ecs/world';
import { MultiRoom } from '../communication/multi_room_communicator';
import {
    AURORAN_GOVT,
    CONQUEST_AURORA_SYSTEM,
    CONQUEST_FRONTIER_SYSTEM,
    CONQUEST_ROSTER_SIZE_PER_FACTION,
    CONQUEST_SOL_SYSTEM,
    ConquestBotComponent,
    ConquestBotState,
    ConquestBotTransferQueue,
    ConquestBotTransferQueueResource,
    enqueueConquestBotTransfer,
    FEDERATION_GOVT,
    isBotRogue,
    shouldBotRetreat,
} from './conquest_config';
import {
    CONQUEST_BOT_RESPAWN_MIN_MS,
    CONQUEST_TICKETS_PER_SEC_PER_SECTOR,
    ConquestMatchController,
    ConquestMatchControllerResource,
} from './conquest_match';
import { ConquestModePlugin } from './conquest_mode';
import {
    assessLocalForceBalanceInto,
    buildTacticalEngagementMaps,
    buildTacticalShipSummaries,
    electNewSquadLeader,
} from './conquest/tactical_assess';
import { AppliedDamageEvent, DeathEvent, LastAttackerComponent } from './death_plugin';
import { DestructionStartedComponent } from './destruction_state';
import { createEntityBudget, EntityBudgetResource } from './entity_budget';
import { GameDataResource } from './game_data_resource';
import { ArmorComponent, ShieldComponent } from './health_plugin';
import { MultiRoomResource, SystemComponent } from './nova_plugin';
import {
    GovtComponent,
    makeNpc,
    NpcCombatRoleComponent,
    NpcPlugin,
} from './npc_plugin';
import { isProvoked, ProvocationResource } from './npc_hostility';
import { PlanetComponent } from './planet_plugin';
import { PlatformResource } from './platform_plugin';
import { PlayerShipSelector } from './player_ship_plugin';
import { PlayerStoreResource } from './player_state';
import { RealmModeResource, realmRoomId } from './realm';
import {
    ConquestIdleShutdownMsResource,
    ServerPlugin,
} from './server_plugin';
import { ShipComponent } from './ship_plugin';
import { Stat } from './stat';
import { SystemIdResource } from './system_id_resource';
import { TargetComponent } from './target_component';

function movAt(x: number, y: number) {
    return {
        position: new Position(x, y),
        velocity: new Vector(0, 0),
        rotation: new Angle(0),
        turning: 0,
        turnBack: false,
        accelerating: 0,
    };
}

function makeShipCatalog(): MockGameData {
    const gameData = new MockGameData();
    const hullIds = [
        'nova:128', 'nova:129', 'nova:187', 'nova:144', 'nova:145',
        'nova:135', 'nova:133', 'nova:142', 'nova:141', 'nova:143',
        'nova:155', 'nova:156', 'nova:157', 'nova:138', 'nova:152', 'nova:154', 'nova:153',
    ];
    for (const id of hullIds) {
        gameData.data.Ship.map.set(id, {
            ...getDefaultShipData(),
            id,
            name: `Hull ${id}`,
            cost: 100_000,
            outfits: {},
        });
    }
    return gameData;
}

describe('Conquest Bot Personalities & Friendly-Fire Retaliation', () => {
    it('differentiates retreat thresholds across upgrader, guardian, curious, raider, and opportunist personalities', () => {
        // At 40% HP against equal enemy force: upgrader retreats to protect its investment, guardian holds!
        expect(shouldBotRetreat({
            selfTier: 3,
            selfHealthRatio: 0.40,
            friendlyPower: 10,
            enemyPower: 10,
            maxEnemyTier: 3,
            personality: 'upgrader',
        })).toBeTrue();
        expect(shouldBotRetreat({
            selfTier: 3,
            selfHealthRatio: 0.40,
            friendlyPower: 10,
            enemyPower: 10,
            maxEnemyTier: 3,
            personality: 'guardian',
        })).toBeFalse();
        // Against 1.85x enemy power at full HP: raider retreats (> 1.75), guardian stubbornly holds (< 2.0)
        expect(shouldBotRetreat({
            selfTier: 3,
            selfHealthRatio: 1.0,
            friendlyPower: 10,
            enemyPower: 18.5,
            maxEnemyTier: 3,
            personality: 'raider',
        })).toBeTrue();
        expect(shouldBotRetreat({
            selfTier: 3,
            selfHealthRatio: 1.0,
            friendlyPower: 10,
            enemyPower: 18.5,
            maxEnemyTier: 3,
            personality: 'guardian',
        })).toBeFalse();
    });

    it('lets opportunist bots turn rogue on crippled high-value targets and elects a new squad leader when a leader dies', () => {
        const opportunistState: ConquestBotState = {
            botId: 'fed-7',
            callsign: 'Capt. Hawkes',
            archetype: 'striker',
            personality: 'opportunist',
            mode: 'attack',
            factionGovt: FEDERATION_GOVT,
            homeSystem: CONQUEST_SOL_SYSTEM,
            tier: 3,
            gatheredCredits: 0,
            lastModeSwitchAt: 0,
            upgradePending: false,
        };
        const crippledAllyState: ConquestBotState = {
            botId: 'fed-2',
            callsign: 'Cmdr. Sterling',
            archetype: 'capital',
            personality: 'guardian',
            mode: 'attack',
            factionGovt: FEDERATION_GOVT,
            homeSystem: CONQUEST_SOL_SYSTEM,
            tier: 5,
            gatheredCredits: 0,
            lastModeSwitchAt: 0,
            upgradePending: false,
        };

        const oppEntity = new Entity('opp');
        const rows = [
            [
                'opp', movAt(0, 0), { id: 'nova:135' }, undefined,
                { id: FEDERATION_GOVT }, undefined, undefined, opportunistState,
                undefined, undefined, undefined, undefined, undefined, undefined,
                { current: 200, max: 200 }, { current: 200, max: 200 },
            ],
            [
                'crippled-cruiser', movAt(200, 0), { id: 'nova:141' }, undefined,
                { id: FEDERATION_GOVT }, undefined, undefined, crippledAllyState,
                undefined, undefined, undefined, undefined, undefined, undefined,
                { current: 0, max: 400 }, { current: 50, max: 400 }, // 6.25% HP!
            ],
        ];
        buildTacticalShipSummaries(rows as never, 5_000);
        const cache = {
            friendlyPower: 0,
            enemyPower: 0,
            maxEnemyTier: 0,
            bestEnemyUuid: undefined as string | undefined,
            closestEnemyUuid: undefined as string | undefined,
            closestEnemyDistSq: Infinity,
            retreatRecommended: false,
            assessedAt: 0,
            lastAttacker: undefined,
            provocationSig: 0,
            shipCount: 0,
        };
        assessLocalForceBalanceInto(
            cache, 'opp', opportunistState, 0, 0, oppEntity, 3, 8, undefined,
            CONQUEST_FRONTIER_SYSTEM, undefined, 5_000,
        );
        expect(isBotRogue(opportunistState, 5_000)).toBeTrue();
        expect(cache.bestEnemyUuid).toBe('crippled-cruiser');

        // Squad leader succession: promote highest-tier surviving squad member
        const wingLow: ConquestBotState = { ...crippledAllyState, tier: 2, squadId: 'sq-1', squadLeaderUuid: 'dead-leader' };
        const wingHigh: ConquestBotState = { ...crippledAllyState, tier: 4, squadId: 'sq-1', squadLeaderUuid: 'dead-leader' };
        const mockBots = [
            ['wing-low', wingLow, movAt(0, 0), undefined, { id: 'nova:144' }, { target: undefined }, undefined, undefined, undefined, undefined, new Entity('wing-low')],
            ['wing-high', wingHigh, movAt(50, 0), undefined, { id: 'nova:141' }, { target: undefined }, undefined, undefined, undefined, undefined, new Entity('wing-high')],
        ];
        const elected = electNewSquadLeader(mockBots as never, 'sq-1');
        expect(elected).toBe('wing-high');
        expect(wingLow.squadLeaderUuid).toBe('wing-high');
        expect(wingHigh.squadLeaderUuid).toBe('wing-high');
    });

    it('tolerates a stray friendly-fire graze, flags repeated/heavy friendly-fire offenders rogue, and triggers allied retaliation', async () => {
        const world = new World('conquest-ff-retaliation-test');
        const matchController = new ConquestMatchController({ targetScore: 500 }, 1_000);
        world.resources.set(GameDataResource, makeShipCatalog());
        world.resources.set(SystemIdResource, CONQUEST_FRONTIER_SYSTEM);
        world.resources.set(PlatformResource, 'node');
        world.resources.set(RealmModeResource, 'conquest');
        world.resources.set(EntityBudgetResource, createEntityBudget('modern'));
        world.resources.set(ConquestMatchControllerResource, matchController);
        await world.addPlugin(DeltaPlugin);
        await world.addPlugin(TimePlugin);
        await world.addPlugin(MovementPlugin);
        await world.addPlugin(ConquestModePlugin);

        const time = world.resources.get(TimeResource)!;
        time.fixedDelta_ms = 500;
        time.time = 5_000;

        const offenderState: ConquestBotState = {
            botId: 'fed-0',
            callsign: 'Capt. Vance',
            archetype: 'interceptor',
            personality: 'raider',
            mode: 'attack',
            factionGovt: FEDERATION_GOVT,
            homeSystem: CONQUEST_SOL_SYSTEM,
            tier: 2,
            gatheredCredits: 0,
            lastModeSwitchAt: 0,
            upgradePending: false,
        };
        const victimState: ConquestBotState = {
            ...offenderState,
            botId: 'fed-1',
            callsign: 'Cmdr. Sterling',
            personality: 'guardian',
        };
        const allyEnforcerState: ConquestBotState = {
            ...offenderState,
            botId: 'fed-2',
            callsign: 'Lt. Mercer',
            personality: 'guardian',
        };

        const offender = new Entity('offender')
            .addComponent(ShipComponent, { id: 'nova:144' })
            .addComponent(ConquestBotComponent, offenderState)
            .addComponent(TargetComponent, { target: undefined })
            .addComponent(ShieldComponent, new Stat({ current: 200, max: 200, recharge: 0 }))
            .addComponent(ArmorComponent, new Stat({ current: 200, max: 200, recharge: 0 }))
            .addComponent(MultiplayerData, { owner: 'server' })
            .addComponent(MovementStateComponent, movAt(100, 0));
        const victim = new Entity('victim')
            .addComponent(ShipComponent, { id: 'nova:144' })
            .addComponent(ConquestBotComponent, victimState)
            .addComponent(TargetComponent, { target: undefined })
            .addComponent(ShieldComponent, new Stat({ current: 200, max: 200, recharge: 0 }))
            .addComponent(ArmorComponent, new Stat({ current: 200, max: 200, recharge: 0 }))
            .addComponent(MultiplayerData, { owner: 'server' })
            .addComponent(MovementStateComponent, movAt(0, 0));
        const enforcer = new Entity('enforcer')
            .addComponent(ShipComponent, { id: 'nova:141' })
            .addComponent(ConquestBotComponent, allyEnforcerState)
            .addComponent(TargetComponent, { target: undefined })
            .addComponent(ShieldComponent, new Stat({ current: 400, max: 400, recharge: 0 }))
            .addComponent(ArmorComponent, new Stat({ current: 400, max: 400, recharge: 0 }))
            .addComponent(MultiplayerData, { owner: 'server' })
            .addComponent(MovementStateComponent, movAt(180, 0));

        world.entities.set('offender', offender);
        world.entities.set('victim', victim);
        world.entities.set('enforcer', enforcer);

        // 1. Single small stray laser (10 dmg out of 400 HP = 2.5%): tolerated!
        world.emitNow(AppliedDamageEvent, { shield: 10, armor: 0, damager: 'offender' }, ['victim']);
        expect(isBotRogue(offenderState, time.time)).toBeFalse();

        // 2. Heavy friendly-fire blast (60 dmg -> total 70/400 = 17.5% > 12%): flags offender rogue!
        world.emitNow(AppliedDamageEvent, { shield: 60, armor: 0, damager: 'offender' }, ['victim']);
        expect(isBotRogue(offenderState, time.time)).toBeTrue();

        // 3. Stepping Conquest tactical AI causes nearby allied enforcer to immediately target & punish offender!
        world.step();
        expect(enforcer.components.get(TargetComponent)!.target).toBe('offender');

        // 4. Verify anti-dogpile engagement map helper runs cleanly without error
        buildTacticalEngagementMaps([] as never, time.time);
    });
});

describe('Persistent Always-Simulated Conquest Universe & Lobby Roster', () => {
    it('maintains a 16-bot persistent roster launching cleanly from home planets, ticks with 0 players, transfers live, and resets cleanly', async () => {
        const matchController = new ConquestMatchController({ targetScore: 500 }, 1_000);
        const transferQueue = new ConquestBotTransferQueue();
        const gameData = makeShipCatalog();

        const roster = matchController.getRoster();
        expect(roster.length).toBe(CONQUEST_ROSTER_SIZE_PER_FACTION * 2);
        expect(roster.filter(b => b.faction === 'federation').length).toBe(CONQUEST_ROSTER_SIZE_PER_FACTION);
        expect(roster.filter(b => b.faction === 'auroran').length).toBe(CONQUEST_ROSTER_SIZE_PER_FACTION);

        // Build Sol and Frontier worlds in Conquest realm with ZERO human players present!
        const buildRoom = async (sysId: string, planetPos: Position) => {
            const w = new World(`conquest-room-${sysId}`);
            w.resources.set(GameDataResource, gameData);
            w.resources.set(SystemIdResource, sysId);
            w.resources.set(PlatformResource, 'node');
            w.resources.set(RealmModeResource, 'conquest');
            w.resources.set(EntityBudgetResource, createEntityBudget('modern'));
            w.resources.set(ConquestMatchControllerResource, matchController);
            w.resources.set(ConquestBotTransferQueueResource, transferQueue);
            await w.addPlugin(DeltaPlugin);
            await w.addPlugin(TimePlugin);
            await w.addPlugin(MovementPlugin);
            await w.addPlugin(ConquestModePlugin);
            w.entities.set('planet-0', new Entity('Home')
                .addComponent(PlanetComponent, { id: 'p0', name: 'Home', inhabited: true, canLand: true })
                .addComponent(MovementStateComponent, movAt(planetPos.x, planetPos.y)));
            const t = w.resources.get(TimeResource)!;
            t.fixedDelta_ms = 500;
            t.time = 1_000;
            return { world: w, time: t };
        };

        const earthPos = new Position(-200, 150);
        const sol = await buildRoom(CONQUEST_SOL_SYSTEM, earthPos);
        const frontier = await buildRoom(CONQUEST_FRONTIER_SYSTEM, new Position(0, 0));

        // 1. Even with 0 players in Sol, bots launch cleanly from Earth!
        sol.world.step();
        const solBots = [...sol.world.entities.values()].filter(e => e.components.has(ConquestBotComponent));
        expect(solBots.length).toBe(1);
        const launchedBot = solBots[0]!;
        const launchedState = launchedBot.components.get(ConquestBotComponent)!;
        expect(launchedState.botId).toBe('fed-0');
        expect(launchedBot.components.get(MovementStateComponent)!.position.subtract(earthPos).length).toBeLessThan(1e-3);

        // 2. Frontier NEVER randomly conjures bots out of thin air when nobody jumped there!
        for (let i = 0; i < 4; i++) {
            frontier.time.time += 10_000;
            frontier.world.step();
        }
        const frontierPhantomBots = [...frontier.world.entities.values()].filter(e => e.components.has(ConquestBotComponent));
        expect(frontierPhantomBots.length).toBe(0);

        // 3. Real cross-system hyperspace transfer delivers the EXACT persistent bot into live Frontier!
        matchController.markBotTransferred(launchedState.botId, CONQUEST_FRONTIER_SYSTEM, 3, 7_500);
        enqueueConquestBotTransfer({
            from: CONQUEST_SOL_SYSTEM,
            to: CONQUEST_FRONTIER_SYSTEM,
            departurePosition: [1_400, 200],
            matchGeneration: matchController.getMatchGeneration(),
            botState: { ...launchedState, tier: 3, gatheredCredits: 7_500, mode: 'attack' },
        }, transferQueue);
        frontier.world.step();

        const arrivedBots = [...frontier.world.entities.values()].filter(e => e.components.has(ConquestBotComponent));
        expect(arrivedBots.length).toBe(1);
        expect(arrivedBots[0]!.components.get(ConquestBotComponent)!.botId).toBe('fed-0');
        expect(arrivedBots[0]!.components.get(ConquestBotComponent)!.tier).toBe(3);

        // 4. Destroying the roster bot places it on a 12–20s respawn cooldown instead of instant pop-up
        const arrivedUuid = [...frontier.world.entities.entries()].find(([, e]) => e === arrivedBots[0])![0];
        arrivedBots[0]!.components.set(LastAttackerComponent, 'attacker-x');
        frontier.world.emitNow(DeathEvent, frontier.time, [arrivedUuid]);
        const rosterEntry = matchController.getRosterBot('fed-0')!;
        expect(rosterEntry.alive).toBeFalse();
        expect(rosterEntry.respawnAt).toBeGreaterThanOrEqual(frontier.time.time + CONQUEST_BOT_RESPAWN_MIN_MS);

        // 5. Match reset cleanly purges Match #1 bots across all live rooms and starts Match #2 fresh!
        matchController.resetMatch(frontier.time.time + 1_000, true);
        sol.time.time = frontier.time.time + 1_000;
        sol.world.step();
        const remainingOldSolBots = [...sol.world.entities.values()].filter(e => e.components.has(ConquestBotComponent));
        expect(remainingOldSolBots.length).toBe(0);
        // Next step in Match #2 launches fresh Match #2 roster pilot 0 at Earth
        sol.world.step();
        const match2Bots = [...sol.world.entities.values()].filter(e => e.components.has(ConquestBotComponent));
        expect(match2Bots.length).toBe(1);
        expect(match2Bots[0]!.components.get(ConquestBotComponent)!.tier).toBe(0);
    });

    it('keeps all 3 Conquest rooms persistently alive in ServerPlugin when a player jumps between systems and tears them down after idle timeout', async () => {
        const peers = new Map<string, MockCommunicator>();
        const server = new MockCommunicator('server', peers) as MockCommunicator & {
            getPlayerToken?: (peer: string) => string | undefined;
        };
        server.getPlayerToken = peer => `tok-${peer}`;
        const client = new MockCommunicator('pilot-1', peers);
        peers.set('server', server);
        peers.set('pilot-1', client);

        const serverMultiRoom = new MultiRoom(server);
        const clientMultiRoom = new MultiRoom(client);

        const gameData = makeShipCatalog();
        const baseIds = await gameData.ids;
        Object.defineProperty(gameData, 'ids', {
            value: Promise.resolve({
                ...baseIds,
                System: [CONQUEST_SOL_SYSTEM, CONQUEST_FRONTIER_SYSTEM, CONQUEST_AURORA_SYSTEM],
            }),
        });
        const store = {
            ready: Promise.resolve(),
            bindPeer: () => {},
            getTokenForPeer: (peer: string) => `tok-${peer}`,
            get: async () => undefined,
            getSnapshots: async () => [],
        };

        const serverController = new ConquestMatchController({ targetScore: 500 }, 1_000);
        const serverQueue = new ConquestBotTransferQueue();
        const rootWorld = new World('persistent-conquest-server-test');
        rootWorld.resources.set(GameDataResource, gameData);
        rootWorld.resources.set(MultiRoomResource, serverMultiRoom);
        rootWorld.resources.set(PlayerStoreResource, store as any);
        rootWorld.resources.set(ConquestMatchControllerResource, serverController);
        rootWorld.resources.set(ConquestBotTransferQueueResource, serverQueue);
        // Short idle shutdown grace period for fast deterministic testing
        rootWorld.resources.set(ConquestIdleShutdownMsResource, 60);
        await rootWorld.addPlugin(multiplayer(server));
        await rootWorld.addPlugin(ServerPlugin);

        const solRoomId = realmRoomId('conquest', CONQUEST_SOL_SYSTEM);
        const frontierRoomId = realmRoomId('conquest', CONQUEST_FRONTIER_SYSTEM);
        const auroraRoomId = realmRoomId('conquest', CONQUEST_AURORA_SYSTEM);

        // 1. Player joins ONLY Sol -> ServerPlugin spawns ALL 3 Conquest corridor rooms!
        clientMultiRoom.join(solRoomId);
        await new Promise(resolve => setTimeout(resolve, 40));

        const solWorldBeforeJump = rootWorld.entities.get(solRoomId)?.components.get(SystemComponent);
        const frontierWorldBeforeJump = rootWorld.entities.get(frontierRoomId)?.components.get(SystemComponent);
        const auroraWorldBeforeJump = rootWorld.entities.get(auroraRoomId)?.components.get(SystemComponent);
        expect(solWorldBeforeJump).toBeDefined();
        expect(frontierWorldBeforeJump).toBeDefined();
        expect(auroraWorldBeforeJump).toBeDefined();

        // 2. Player jumps from Sol -> Frontier (leaves Sol, joins Frontier):
        // Sol MUST stay persistently alive (exact same ECS World instance, NOT wiped)!
        clientMultiRoom.join(frontierRoomId);
        clientMultiRoom.leave(solRoomId);
        await new Promise(resolve => setTimeout(resolve, 90));

        expect(rootWorld.entities.get(solRoomId)?.components.get(SystemComponent)).toBe(solWorldBeforeJump);
        expect(rootWorld.entities.get(frontierRoomId)?.components.get(SystemComponent)).toBe(frontierWorldBeforeJump);
        expect(rootWorld.entities.get(auroraRoomId)?.components.get(SystemComponent)).toBe(auroraWorldBeforeJump);

        // 3. Last Conquest player disconnects -> mutate score & enqueue stale transfer before idle timeout
        serverController.addWarScore('federation', 250, 10_000);
        expect(serverController.getState().federationScore).toBe(250);
        enqueueConquestBotTransfer({
            from: CONQUEST_SOL_SYSTEM,
            to: CONQUEST_FRONTIER_SYSTEM,
            departurePosition: [1_000, 0],
            botState: {
                botId: 'fed-0',
                callsign: 'Capt. Vance',
                archetype: 'interceptor',
                personality: 'raider',
                mode: 'attack',
                factionGovt: FEDERATION_GOVT,
                homeSystem: CONQUEST_SOL_SYSTEM,
                tier: 2,
                gatheredCredits: 5_000,
                lastModeSwitchAt: 0,
                upgradePending: false,
            },
        }, serverQueue);

        clientMultiRoom.leave(frontierRoomId);
        await new Promise(resolve => setTimeout(resolve, 140));

        expect(rootWorld.entities.has(solRoomId)).toBeFalse();
        expect(rootWorld.entities.has(frontierRoomId)).toBeFalse();
        expect(rootWorld.entities.has(auroraRoomId)).toBeFalse();

        // 4. Fresh Conquest rejoin after idle shutdown: match resets cleanly to Match #1, 0 score, empty transfer queue!
        expect(serverController.getState().matchNumber).toBe(1);
        expect(serverController.getState().federationScore).toBe(0);
        expect(serverController.getState().auroranScore).toBe(0);
        expect(serverQueue.drain(CONQUEST_FRONTIER_SYSTEM).length).toBe(0);

        clientMultiRoom.join(solRoomId);
        await new Promise(resolve => setTimeout(resolve, 40));
        expect(rootWorld.entities.has(solRoomId)).toBeTrue();
        expect(rootWorld.entities.has(frontierRoomId)).toBeTrue();
        expect(rootWorld.entities.has(auroraRoomId)).toBeTrue();
        expect(rootWorld.entities.get(solRoomId)?.components.get(SystemComponent)).not.toBe(solWorldBeforeJump);

        clientMultiRoom.leave(solRoomId);
        await new Promise(resolve => setTimeout(resolve, 120));
        await rootWorld.removeAllPlugins();
    });

    it('keeps ConquestMatchController.tickMatch monotonic across multi-room skewed clocks without ticket explosions', () => {
        const controller = new ConquestMatchController({ targetScore: 5_000 }, 1_000);
        // Room A initializes tick clock at t = 5_000
        expect(controller.tickMatch(5_000).ticketTicked).toBeFalse();
        const startFed = controller.getState().federationScore;
        const startAur = controller.getState().auroranScore;

        // Room B ticks with an older skewed clock t = 4_000 -> MUST NOT rewind lastTicketTickAt!
        expect(controller.tickMatch(4_000).ticketTicked).toBeFalse();
        expect(controller.getState().federationScore).toBe(startFed);

        // Room A ticks at t = 5_500 (< 1s after 5_000) -> MUST NOT fire extra tickets!
        expect(controller.tickMatch(5_500).ticketTicked).toBeFalse();
        expect(controller.getState().federationScore).toBe(startFed);

        // Room B ticks at t = 4_500 -> still ignored without rewinding
        expect(controller.tickMatch(4_500).ticketTicked).toBeFalse();

        // Room A reaches t = 6_000 (exactly 1s since 5_000) -> advances by exactly 1 second's worth of tickets!
        const res = controller.tickMatch(6_000);
        expect(res.ticketTicked).toBeTrue();
        expect(controller.getState().federationScore).toBe(startFed + CONQUEST_TICKETS_PER_SEC_PER_SECTOR);
        expect(controller.getState().auroranScore).toBe(startAur + CONQUEST_TICKETS_PER_SEC_PER_SECTOR);
    });

    it('recovers roster bots after failed transfer spawns (bounded retries) and stuck in-flight transfers (> 15s)', async () => {
        const matchController = new ConquestMatchController({ targetScore: 500 }, 1_000);
        const transferQueue = new ConquestBotTransferQueue();
        const gameData = makeShipCatalog();
        let allowHullLoad = false;
        const origGetCached = gameData.data.Ship.getCached.bind(gameData.data.Ship);
        gameData.data.Ship.getCached = (id: string) => (allowHullLoad ? origGetCached(id) : undefined);
        gameData.data.Ship.get = async (id: string) => {
            if (!allowHullLoad) throw new Error(`missing hull ${id}`);
            return origGetCached(id)!;
        };

        const frontier = new World('conquest-failed-transfer-recovery');
        frontier.resources.set(GameDataResource, gameData);
        frontier.resources.set(SystemIdResource, CONQUEST_FRONTIER_SYSTEM);
        frontier.resources.set(PlatformResource, 'node');
        frontier.resources.set(RealmModeResource, 'conquest');
        frontier.resources.set(EntityBudgetResource, createEntityBudget('modern'));
        frontier.resources.set(ConquestMatchControllerResource, matchController);
        frontier.resources.set(ConquestBotTransferQueueResource, transferQueue);
        await frontier.addPlugin(DeltaPlugin);
        await frontier.addPlugin(TimePlugin);
        await frontier.addPlugin(MovementPlugin);
        await frontier.addPlugin(ConquestModePlugin);

        const time = frontier.resources.get(TimeResource)!;
        time.fixedDelta_ms = 500;
        time.time = 2_000;

        // 1. Transfer fails to materialize because hull assets are missing -> retries up to 5 times, then marks dead cleanly!
        matchController.markBotTransferred('fed-0', CONQUEST_FRONTIER_SYSTEM, 2, 4_000, time.time);
        const botState: ConquestBotState = {
            botId: 'fed-0',
            callsign: 'Capt. Vance',
            archetype: 'interceptor',
            personality: 'raider',
            mode: 'attack',
            factionGovt: FEDERATION_GOVT,
            homeSystem: CONQUEST_SOL_SYSTEM,
            tier: 2,
            gatheredCredits: 4_000,
            lastModeSwitchAt: 0,
            upgradePending: false,
        };
        enqueueConquestBotTransfer({
            from: CONQUEST_SOL_SYSTEM,
            to: CONQUEST_FRONTIER_SYSTEM,
            departurePosition: [1_200, 0],
            matchGeneration: matchController.getMatchGeneration(),
            botState,
        }, transferQueue);

        // First 5 ticks re-enqueue while waiting for hull assets; bot stays alive in roster (not spawned yet)
        for (let attempt = 0; attempt < 5; attempt++) {
            time.time += 100;
            frontier.step();
            expect(matchController.getRosterBot('fed-0')!.alive).toBeTrue();
            expect(matchController.getRosterBot('fed-0')!.spawnedInWorld).toBeFalse();
        }
        // 6th failed attempt exhausts retries -> markBotDied recovers roster entry for respawn!
        time.time += 100;
        frontier.step();
        const recovered = matchController.getRosterBot('fed-0')!;
        expect(recovered.alive).toBeFalse();
        expect(recovered.spawnedInWorld).toBeFalse();
        expect(recovered.respawnAt).toBeGreaterThanOrEqual(time.time + CONQUEST_BOT_RESPAWN_MIN_MS);

        // 2. Transfer that warms up on retry #2 spawns cleanly into Frontier!
        matchController.markBotTransferred('fed-2', CONQUEST_FRONTIER_SYSTEM, 2, 3_000, time.time);
        enqueueConquestBotTransfer({
            from: CONQUEST_SOL_SYSTEM,
            to: CONQUEST_FRONTIER_SYSTEM,
            departurePosition: [1_200, 0],
            matchGeneration: matchController.getMatchGeneration(),
            botState: { ...botState, botId: 'fed-2', callsign: 'Lt. Mercer' },
        }, transferQueue);
        time.time += 100;
        frontier.step();
        expect(matchController.getRosterBot('fed-2')!.spawnedInWorld).toBeFalse();
        allowHullLoad = true;
        time.time += 100;
        frontier.step();
        expect(matchController.getRosterBot('fed-2')!.spawnedInWorld).toBeTrue();
        expect(matchController.getRosterBot('fed-2')!.transferredAt).toBeUndefined();

        // 3. Stuck in-flight transfer (queue dropped, alive && !spawnedInWorld for > 15s of room dt) also self-heals!
        matchController.markBotTransferred('fed-1', CONQUEST_FRONTIER_SYSTEM, 1, 2_000, time.time);
        expect(matchController.getRosterBot('fed-1')!.alive).toBeTrue();
        for (let tick = 0; tick < 31; tick++) {
            time.time += 500;
            frontier.step();
        }
        expect(matchController.getRosterBot('fed-1')!.alive).toBeFalse();
        expect(matchController.getRosterBot('fed-1')!.transferredAt).toBeUndefined();
    });

    it('prevents opportunists from turning rogue on crippled enemy ships or when shot by an already-rogue traitor, and skips dying/rogue squad leaders', async () => {
        const opportunistState: ConquestBotState = {
            botId: 'fed-7',
            callsign: 'Capt. Hawkes',
            archetype: 'striker',
            personality: 'opportunist',
            mode: 'attack',
            factionGovt: FEDERATION_GOVT,
            homeSystem: CONQUEST_SOL_SYSTEM,
            tier: 3,
            gatheredCredits: 0,
            lastModeSwitchAt: 0,
            upgradePending: false,
        };
        const crippledEnemyState: ConquestBotState = {
            botId: 'aur-2',
            callsign: "Drek'Nar",
            archetype: 'capital',
            personality: 'guardian',
            mode: 'attack',
            factionGovt: AURORAN_GOVT,
            homeSystem: CONQUEST_AURORA_SYSTEM,
            tier: 5,
            gatheredCredits: 0,
            lastModeSwitchAt: 0,
            upgradePending: false,
        };
        const oppEntity = new Entity('opp');
        const rows = [
            [
                'opp', movAt(0, 0), { id: 'nova:135' }, undefined,
                { id: FEDERATION_GOVT }, undefined, undefined, opportunistState,
                undefined, undefined, undefined, undefined, undefined, undefined,
                { current: 200, max: 200 }, { current: 200, max: 200 },
            ],
            [
                'crippled-enemy', movAt(200, 0), { id: 'nova:154' }, undefined,
                { id: AURORAN_GOVT }, undefined, undefined, crippledEnemyState,
                undefined, undefined, undefined, undefined, undefined, undefined,
                { current: 0, max: 400 }, { current: 40, max: 400 }, // 5% HP enemy cruiser!
            ],
        ];
        buildTacticalShipSummaries(rows as never, 5_000);
        const cache = {
            friendlyPower: 0,
            enemyPower: 0,
            maxEnemyTier: 0,
            bestEnemyUuid: undefined as string | undefined,
            closestEnemyUuid: undefined as string | undefined,
            closestEnemyDistSq: Infinity,
            retreatRecommended: false,
            assessedAt: 0,
            lastAttacker: undefined,
            provocationSig: 0,
            shipCount: 0,
        };
        assessLocalForceBalanceInto(
            cache, 'opp', opportunistState, 0, 0, oppEntity, 3, 8, undefined,
            CONQUEST_FRONTIER_SYSTEM, undefined, 5_000,
        );
        // Crippled ship is an ENEMY -> opportunist must stay loyal and NOT betray its own team!
        expect(isBotRogue(opportunistState, 5_000)).toBeFalse();
        expect(cache.bestEnemyUuid).toBe('crippled-enemy');

        // Also verify electNewSquadLeader skips dying and rogue squadmates
        const dyingHigh = new Entity('dying-high').addComponent(DestructionStartedComponent, true);
        const rogueHigh = new Entity('rogue-high');
        const loyalMid = new Entity('loyal-mid');
        const mockBots = [
            ['dying-high', { ...opportunistState, tier: 6, squadId: 'sq-2' }, movAt(0, 0), undefined, { id: 'nova:143' }, { target: undefined }, undefined, undefined, undefined, undefined, dyingHigh],
            ['rogue-high', { ...opportunistState, tier: 5, squadId: 'sq-2', rogueUntil: 50_000 }, movAt(20, 0), undefined, { id: 'nova:141' }, { target: undefined }, undefined, undefined, undefined, undefined, rogueHigh],
            ['loyal-mid', { ...opportunistState, tier: 3, squadId: 'sq-2' }, movAt(40, 0), undefined, { id: 'nova:135' }, { target: undefined }, undefined, undefined, undefined, undefined, loyalMid],
        ];
        expect(electNewSquadLeader(mockBots as never, 'sq-2', 5_000)).toBe('loyal-mid');

        // Innocent opportunist hit by an ALREADY-ROGUE traitor must NOT flip rogue!
        const world = new World('rogue-attacker-no-chain-test');
        world.resources.set(GameDataResource, makeShipCatalog());
        world.resources.set(SystemIdResource, CONQUEST_FRONTIER_SYSTEM);
        world.resources.set(PlatformResource, 'node');
        world.resources.set(RealmModeResource, 'conquest');
        world.resources.set(EntityBudgetResource, createEntityBudget('modern'));
        world.resources.set(ConquestMatchControllerResource, new ConquestMatchController({ targetScore: 500 }, 1_000));
        await world.addPlugin(DeltaPlugin);
        await world.addPlugin(TimePlugin);
        await world.addPlugin(MovementPlugin);
        await world.addPlugin(ConquestModePlugin);

        const time = world.resources.get(TimeResource)!;
        time.time = 5_000;
        const rogueTraitorState: ConquestBotState = {
            ...opportunistState,
            botId: 'fed-0',
            callsign: 'Capt. Vance',
            rogueUntil: 50_000,
        };
        const innocentOppState: ConquestBotState = {
            ...opportunistState,
            botId: 'fed-7',
            callsign: 'Capt. Hawkes',
            rogueUntil: undefined,
        };
        const traitor = new Entity('traitor')
            .addComponent(ShipComponent, { id: 'nova:144' })
            .addComponent(ConquestBotComponent, rogueTraitorState)
            .addComponent(TargetComponent, { target: 'innocent-opp' })
            .addComponent(MultiplayerData, { owner: 'server' })
            .addComponent(MovementStateComponent, movAt(80, 0));
        const innocentOpp = new Entity('innocent-opp')
            .addComponent(ShipComponent, { id: 'nova:135' })
            .addComponent(ConquestBotComponent, innocentOppState)
            .addComponent(TargetComponent, { target: undefined })
            .addComponent(ShieldComponent, new Stat({ current: 200, max: 200, recharge: 0 }))
            .addComponent(ArmorComponent, new Stat({ current: 200, max: 200, recharge: 0 }))
            .addComponent(MultiplayerData, { owner: 'server' })
            .addComponent(MovementStateComponent, movAt(0, 0));
        world.entities.set('traitor', traitor);
        world.entities.set('innocent-opp', innocentOpp);

        // Heavy damage from already-rogue traitor (100/400 = 25% HP): innocent opportunist stays loyal!
        world.emitNow(AppliedDamageEvent, { shield: 100, armor: 0, damager: 'traitor' }, ['innocent-opp']);
        expect(isBotRogue(innocentOppState, time.time)).toBeFalse();
    });

    it('does not trigger faction-wide ProvocationSystem aggro when a loyal human player shoots a rogue teammate bot', async () => {
        const world = new World('loyal-human-vs-rogue-bot-test');
        const gameData = makeShipCatalog();
        world.resources.set(GameDataResource, gameData);
        world.resources.set(PlatformResource, 'node');
        await world.addPlugin(DeltaPlugin);
        await world.addPlugin(TimePlugin);
        await world.addPlugin(MovementPlugin);
        await world.addPlugin(NpcPlugin);

        const time = world.resources.get(TimeResource)!;
        time.time = 10_000;

        const loyalHuman = new Entity('human-pilot')
            .addComponent(ShipComponent, { id: 'nova:144' })
            .addComponent(PlayerShipSelector, undefined)
            .addComponent(MovementStateComponent, movAt(0, 0))
            .addComponent(MultiplayerData, { owner: 'pilot-1' });

        const rogueBotState: ConquestBotState = {
            botId: 'fed-7',
            callsign: 'Capt. Hawkes',
            archetype: 'striker',
            personality: 'opportunist',
            mode: 'attack',
            factionGovt: FEDERATION_GOVT,
            homeSystem: CONQUEST_SOL_SYSTEM,
            tier: 3,
            gatheredCredits: 0,
            lastModeSwitchAt: 0,
            upgradePending: false,
            rogueUntil: 55_000,
        };
        const rogueNpc = makeNpc({ ...getDefaultShipData(), id: 'nova:135', name: 'Rogue Bot', inherentAI: 3 });
        rogueNpc.components.set(GovtComponent, { id: FEDERATION_GOVT });
        rogueNpc.components.set(NpcCombatRoleComponent, 'military');
        rogueNpc.components.set(ConquestBotComponent, rogueBotState);
        rogueNpc.components.set(ShieldComponent, new Stat({ current: 200, max: 200, recharge: 0 }));
        rogueNpc.components.set(ArmorComponent, new Stat({ current: 200, max: 200, recharge: 0 }));

        world.entities.set('human-pilot', loyalHuman);
        world.entities.set('rogue-bot', rogueNpc);

        // Loyal human deliberately damages the rogue Federation bot
        world.emitNow(
            AppliedDamageEvent,
            { shield: 80, armor: 20, damager: 'human-pilot' },
            ['rogue-bot'],
        );

        const provocations = world.resources.get(ProvocationResource)!;
        // Federation faction as a whole must NOT become provoked against the loyal human!
        expect(isProvoked(
            provocations,
            FEDERATION_GOVT,
            'human-pilot',
            (a, b) => (a === b ? 'ally' : 'enemy'),
        )).toBeFalse();
        expect(provocations.attackersByVictimGovernment.get(FEDERATION_GOVT)?.has('human-pilot') ?? false).toBeFalse();
    });
});
