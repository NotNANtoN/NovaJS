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
import { createEntityBudget, EntityBudgetResource } from './entity_budget';
import { GameDataResource } from './game_data_resource';
import { ArmorComponent, ShieldComponent } from './health_plugin';
import { MultiRoomResource, SystemComponent } from './nova_plugin';
import { PlanetComponent } from './planet_plugin';
import { PlatformResource } from './platform_plugin';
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

        const rootWorld = new World('persistent-conquest-server-test');
        rootWorld.resources.set(GameDataResource, gameData);
        rootWorld.resources.set(MultiRoomResource, serverMultiRoom);
        rootWorld.resources.set(PlayerStoreResource, store as any);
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

        // 3. Last Conquest player disconnects -> after idle timeout (60ms), all 3 Conquest rooms shut down cleanly!
        clientMultiRoom.leave(frontierRoomId);
        await new Promise(resolve => setTimeout(resolve, 140));

        expect(rootWorld.entities.has(solRoomId)).toBeFalse();
        expect(rootWorld.entities.has(frontierRoomId)).toBeFalse();
        expect(rootWorld.entities.has(auroraRoomId)).toBeFalse();

        await rootWorld.removeAllPlugins();
    });
});
