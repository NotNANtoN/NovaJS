import 'jasmine';
import express from 'express';
import { Server } from 'node:http';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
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
import { MockGameData } from 'novadatainterface/MockGameData';
import { getDefaultOutfitData } from 'novadatainterface/OutfitData';
import { getDefaultPlanetData } from 'novadatainterface/PlanetData';
import { getDefaultShipData } from 'novadatainterface/ShipData';
import { getDefaultSystemData } from 'novadatainterface/SystemData';
import { getDefaultProjectileWeaponData } from 'novadatainterface/WeaponData';
import { MultiRoom } from '../communication/multi_room_communicator';
import {
    CONQUEST_PLAYER_TOKEN_STORAGE_KEY,
    FFA_PLAYER_TOKEN_STORAGE_KEY,
    getPersistentPlayerToken,
    getPersistentPlayerTokenForRealm,
    PLAYER_TOKEN_STORAGE_KEY,
} from '../communication/player_identity';
import {
    CONQUEST_AURORA_PLANET,
    CONQUEST_AURORA_SYSTEM,
    CONQUEST_FRONTIER_SYSTEM,
    CONQUEST_SOL_PLANET,
    CONQUEST_SOL_SYSTEM,
    CONQUEST_STARTING_SHIP_ID,
    ConquestBotComponent,
    ConquestBotState,
    ConquestBotTransferQueue,
    ConquestBotTransferQueueResource,
    ensureConquestPocketState,
    FEDERATION_GOVT,
    isArenaMode,
    isConquestMode,
    isFfaMode,
} from './conquest_config';
import {
    CONQUEST_STATE_ENTITY_UUID,
    ConquestMatchController,
    ConquestMatchControllerResource,
    ConquestWorldStateComponent,
} from './conquest_match';
import { ConquestModePlugin } from './conquest_mode';
import {
    combatLedger,
    CombatAuthorityComponent,
    mergeCombatOutfits,
    mergeCombatPlayerState,
} from './combat_resources';
import { AppliedDamageEvent, DeathEvent, LastAttackerComponent } from './death_plugin';
import { createEntityBudget, EntityBudgetResource } from './entity_budget';
import { GameDataResource } from './game_data_resource';
import { ArmorComponent, ShieldComponent } from './health_plugin';
import { makeShip } from './make_ship';
import { MultiRoomResource, SystemComponent } from './nova_plugin';
import { GovtComponent, NpcCombatRoleComponent, NpcPlugin } from './npc_plugin';
import { isPersonallyProvoked, isProvoked, ProvocationResource } from './npc_hostility';
import { OutfitsStateComponent } from './outfit_plugin';
import { OreComponent } from './asteroid_plugin';
import { PlanetComponent } from './planet_plugin';
import { PlatformResource } from './platform_plugin';
import {
    createInitialPlayerState,
    PlayerStateComponent,
    PlayerStorePort,
    PlayerStoreResource,
} from './player_state';
import {
    normalizeRealmMode,
    parseRealmRoomId,
    RealmModeResource,
    realmRoomId,
} from './realm';
import {
    ArenaRealmHandlesResource,
    ServerPlugin,
} from './server_plugin';
import { ShipComponent } from './ship_plugin';
import { Stat } from './stat';
import { SystemIdResource } from './system_id_resource';
import { TargetComponent } from './target_component';
import { arenaAdminForWorld, parseDebugAction } from '../server/debug_routes';
import { PlayerStore } from '../server/player_store';
import { setupRoutes } from '../server/setupRoutes';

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

function makeArenaCatalog(): MockGameData {
    const gameData = new MockGameData();
    const hullIds = [
        'nova:128', 'nova:129', 'nova:187', 'nova:144', 'nova:145',
        'nova:135', 'nova:133', 'nova:142', 'nova:141', 'nova:143', 'nova:140', 'nova:137', 'nova:172',
        'nova:155', 'nova:156', 'nova:157', 'nova:138', 'nova:152', 'nova:154', 'nova:153',
        'nova:161', 'nova:162', 'nova:163', 'nova:381',
    ];
    for (const id of hullIds) {
        gameData.data.Ship.map.set(id, {
            ...getDefaultShipData(),
            id,
            name: `Hull ${id}`,
            cost: id === 'nova:128' ? 20_000 : 120_000,
            fuelCapacity: 300,
            cargoCapacity: id === 'nova:128' ? 15 : 50,
            outfits: {},
        });
    }
    gameData.data.Outfit.map.set('nova:139', { ...getDefaultOutfitData(), id: 'nova:139' });
    gameData.data.Weapon.map.set('nova:136', {
        ...getDefaultProjectileWeaponData(),
        id: 'nova:136',
        ammoType: ['outfit', 'nova:139'],
    });
    const planetsBySystem: Record<string, string[]> = {
        [CONQUEST_SOL_SYSTEM]: [CONQUEST_SOL_PLANET],
        [CONQUEST_FRONTIER_SYSTEM]: ['nova:200'],
        [CONQUEST_AURORA_SYSTEM]: [CONQUEST_AURORA_PLANET],
    };
    for (const [sysId, planets] of Object.entries(planetsBySystem)) {
        gameData.data.System.map.set(sysId, {
            ...getDefaultSystemData(),
            id: sysId,
            name: sysId,
            planets,
        });
        for (const pid of planets) {
            gameData.data.Planet.map.set(pid, {
                ...getDefaultPlanetData(),
                id: pid,
                name: `Planet ${pid}`,
                canLand: true,
                position: [0, 0],
            });
        }
    }
    return gameData;
}

describe('Three-Realm Isolation & Endless FFA Arena', () => {
    it('isolates story, ffa, and conquest modes, room IDs, helpers, and per-realm storage tokens', () => {
        expect(normalizeRealmMode('story')).toBe('story');
        expect(normalizeRealmMode('ffa')).toBe('ffa');
        expect(normalizeRealmMode('conquest')).toBe('conquest');
        expect(normalizeRealmMode('sandbox')).toBe('story');

        expect(realmRoomId('story', 'nova:130')).toBe('story:nova:130');
        expect(realmRoomId('ffa', 'nova:130')).toBe('ffa:nova:130');
        expect(realmRoomId('conquest', 'nova:130')).toBe('conquest:nova:130');
        expect(parseRealmRoomId('ffa:nova:129')).toEqual({ gameMode: 'ffa', systemId: 'nova:129' });

        expect(isConquestMode('conquest')).toBeTrue();
        expect(isConquestMode('ffa')).toBeFalse();
        expect(isFfaMode('ffa')).toBeTrue();
        expect(isFfaMode('conquest')).toBeFalse();
        expect(isArenaMode('ffa')).toBeTrue();
        expect(isArenaMode('conquest')).toBeTrue();
        expect(isArenaMode('story')).toBeFalse();

        // Storage token isolation across all 3 realms
        const backing = new Map<string, string>();
        const mockStorage = {
            getItem: (k: string) => backing.get(k) ?? null,
            setItem: (k: string, v: string) => { backing.set(k, v); },
        };
        const storyTok = getPersistentPlayerTokenForRealm('story', mockStorage);
        const ffaTok = getPersistentPlayerTokenForRealm('ffa', mockStorage);
        const conquestTok = getPersistentPlayerTokenForRealm('conquest', mockStorage);
        expect(new Set([storyTok, ffaTok, conquestTok]).size).toBe(3);
        expect(backing.get(PLAYER_TOKEN_STORAGE_KEY)).toBe(storyTok);
        expect(backing.get(FFA_PLAYER_TOKEN_STORAGE_KEY)).toBe(ffaTok);
        expect(backing.get(CONQUEST_PLAYER_TOKEN_STORAGE_KEY)).toBe(conquestTok);

        // Private-browsing fallback memory tokens stay isolated per realm
        const throwing = {
            getItem() { throw new Error('blocked'); },
            setItem() { throw new Error('blocked'); },
        };
        const memStory = getPersistentPlayerToken(throwing, 'story');
        const memFfa = getPersistentPlayerToken(throwing, 'ffa');
        const memConquest = getPersistentPlayerToken(throwing, 'conquest');
        expect(new Set([memStory, memFfa, memConquest]).size).toBe(3);
        expect(getPersistentPlayerToken(throwing, 'ffa')).toBe(memFfa);
    });

    it('runs endless FFA match controller with zero War Score, zero capture, zero auto-victory, and 16-bot escalating roster', () => {
        const controller = new ConquestMatchController({ ruleset: 'ffa' });
        expect(controller.getRuleset()).toBe('ffa');
        expect(controller.getState().ruleset).toBe('ffa');
        expect(controller.getState().matchNumber).toBe(1);
        expect(controller.getState().status).toBe('active');

        const roster = controller.getRoster();
        expect(roster.length).toBe(16);
        const systems = new Set(roster.map(b => b.currentSystem));
        expect(systems.has(CONQUEST_SOL_SYSTEM)).toBeTrue();
        expect(systems.has(CONQUEST_FRONTIER_SYSTEM)).toBeTrue();
        expect(systems.has(CONQUEST_AURORA_SYSTEM)).toBeTrue();

        // Simulate 12 hours of ticks + sector capture attempts + war score calls
        for (let hour = 1; hour <= 12; hour++) {
            const now = hour * 3_600_000;
            controller.addWarScore('federation', 500, now);
            controller.addWarScore('auroran', 500, now);
            const cap = controller.stepSectorCapture({
                systemId: CONQUEST_FRONTIER_SYSTEM,
                fedShipsInZone: 5,
                aurShipsInZone: 0,
                capturingPilotIds: { federation: [], auroran: [] },
                dtSeconds: 60,
                now,
            });
            expect(cap.flippedTo).toBeUndefined();
            const tick = controller.tickMatch(now);
            expect(tick.ticketTicked).toBeFalse();
            expect(tick.matchReset).toBeFalse();
            expect(tick.victoryTriggered).toBeUndefined();
        }

        const state = controller.getState();
        expect(state.status).toBe('active');
        expect(state.winner).toBeUndefined();
        expect(state.federationScore).toBe(0);
        expect(state.auroranScore).toBe(0);
        expect(state.matchNumber).toBe(1);

        // Recording kills populates the ranked FFA leaderboard (including bots & players)
        controller.recordKill({
            killerId: 'human-1',
            killerName: 'Captain Ace',
            killerFaction: 'federation',
            killerTier: 4,
            systemId: CONQUEST_FRONTIER_SYSTEM,
            isBot: false,
            victimTier: 5,
            bounty: 150_000,
            now: 1_000,
        });
        controller.recordKill({
            killerId: 'bot-1',
            killerName: 'Vex',
            killerFaction: 'auroran',
            killerTier: 2,
            systemId: CONQUEST_SOL_SYSTEM,
            isBot: true,
            victimTier: 2,
            bounty: 60_000,
            now: 1_000,
        });
        const ranked = controller.getState().topPilots;
        expect(ranked.length).toBeGreaterThanOrEqual(2);
        expect(ranked[0].name).toBe('Captain Ace');

        // resetBots bumps botResetGeneration without incrementing matchNumber
        const genBefore = controller.getBotResetGeneration();
        controller.resetBots(5_000, 'Admin reset bots');
        expect(controller.getBotResetGeneration()).toBe(genBefore + 1);
        expect(controller.getState().matchNumber).toBe(1);
        expect(controller.getState().lastAlert).toBe('Admin reset bots');

        // resetMatch increments matchNumber (Round #2) and clears leaderboard
        controller.resetMatch(6_000, true, 'ADMIN STARTED ROUND #2');
        expect(controller.getState().matchNumber).toBe(2);
        expect(controller.getState().topPilots.length).toBe(0);
        expect(controller.getState().lastAlert).toBe('ADMIN STARTED ROUND #2');
    });

    it('treats all contenders as independent enemies in FFA AI targeting, provocation, and salvage with zero friendly-fire lockout', async () => {
        const gameData = makeArenaCatalog();
        const controller = new ConquestMatchController({ ruleset: 'ffa' });
        const world = new World('ffa-combat-test');
        world.resources.set(PlatformResource, 'node');
        world.resources.set(GameDataResource, gameData);
        world.resources.set(SystemIdResource, CONQUEST_FRONTIER_SYSTEM);
        world.resources.set(RealmModeResource, 'ffa');
        world.resources.set(ConquestMatchControllerResource, controller);
        world.resources.set(EntityBudgetResource, createEntityBudget('modern'));
        await world.addPlugin(DeltaPlugin);
        await world.addPlugin(TimePlugin);
        await world.addPlugin(MovementPlugin);
        await world.addPlugin(NpcPlugin);
        await world.addPlugin(ConquestModePlugin);

        // Two bots sharing the SAME factionGovt (Federation) in FFA!
        const makeBotEntity = (id: string, x: number, tier: number, gatheredCredits: number) => {
            const e = new Entity(id);
            e.components.set(MultiplayerData, { owner: 'server' });
            e.components.set(MovementStateComponent, movAt(x, 0));
            e.components.set(ShipComponent, { id: 'nova:144' });
            e.components.set(GovtComponent, { id: FEDERATION_GOVT });
            e.components.set(NpcCombatRoleComponent, 'military');
            e.components.set(ShieldComponent, new Stat({ current: 100, max: 100, recharge: 1 }));
            e.components.set(ArmorComponent, new Stat({ current: 100, max: 100, recharge: 0 }));
            e.components.set(TargetComponent, { target: undefined });
            e.components.set(ConquestBotComponent, {
                botId: id,
                callsign: id,
                factionGovt: FEDERATION_GOVT,
                tier,
                gatheredCredits,
                homeSystem: CONQUEST_SOL_SYSTEM,
                archetype: 'interceptor',
                personality: 'raider',
                mode: 'attack',
                lastModeSwitchAt: 0,
                upgradePending: false,
            } satisfies ConquestBotState);
            world.entities.set(id, e);
            return e;
        };

        const botA = makeBotEntity('ffa-bot-a', 0, 2, 10_000);
        const botB = makeBotEntity('ffa-bot-b', 200, 2, 10_000);
        makeBotEntity('ffa-bot-c', 3200, 1, 0);

        // 1. Live FFA Tactical AI: botA targets botB even though both share factionGovt=FEDERATION_GOVT!
        world.resources.get(TimeResource)!.time = 2_000;
        world.step();
        expect(botA.components.get(TargetComponent)?.target).toBe('ffa-bot-b');

        // 2. Provocation in FFA: damage between two same-govt bots provokes victim personally without team propagation
        const provocations = world.resources.get(ProvocationResource)!;
        world.emit(AppliedDamageEvent, {
            shield: 10,
            armor: 10,
            damager: 'ffa-bot-a',
            fromExplosion: false,
        }, ['ffa-bot-b']);
        world.step();
        expect(isPersonallyProvoked(provocations, 'ffa-bot-b', 'ffa-bot-a')).toBeTrue();
        // Government-wide provocation was NOT propagated to botC
        expect(isProvoked(provocations, FEDERATION_GOVT, 'ffa-bot-a', () => 'ally')).toBeFalse();
        expect(isPersonallyProvoked(provocations, 'ffa-bot-c', 'ffa-bot-a')).toBeFalse();

        // 3. Salvage & kill credit in FFA: killing same-govt bot pays FULL bounty + drops Salvage Core + records kill!
        botB.components.set(LastAttackerComponent, 'ffa-bot-a');
        world.emit(DeathEvent, world.resources.get(TimeResource)!, ['ffa-bot-b']);
        world.step();

        const botAState = botA.components.get(ConquestBotComponent)!;
        expect(botAState.gatheredCredits).toBeGreaterThan(10_000);
        // Kill recorded on FFA leaderboard (not zeroed by friendly fire!)
        const botAStat = controller.getState().topPilots.find(p => p.id === 'ffa-bot-a');
        expect(botAStat?.kills).toBe(1);
        expect(botAStat?.bountyEarned).toBeGreaterThan(0);
        // Salvage/cargo ore drops spawned from piñata
        const oreDrops = [...world.entities.values()].filter(e => e.components.has(OreComponent));
        expect(oreDrops.length).toBeGreaterThan(0);

        // 4. FFA WorldState synced with zero War Score and ruleset === 'ffa'
        world.resources.get(TimeResource)!.time = 3_000;
        world.step();
        const wsEntity = world.entities.get(CONQUEST_STATE_ENTITY_UUID);
        const ws = wsEntity?.components.get(ConquestWorldStateComponent);
        expect(ws?.ruleset).toBe('ffa');
        expect(ws?.federationScore).toBe(0);
        expect(ws?.auroranScore).toBe(0);
    });

    it('spins up independent 3-room persistent simulations for FFA and Conquest in ServerPlugin without cross-realm leakage', async () => {
        const peers = new Map<string, MockCommunicator>();
        const server = new MockCommunicator('server', peers) as MockCommunicator & {
            getPlayerToken?: (peer: string) => string | undefined;
        };
        server.getPlayerToken = peer => `token-${peer}`;
        const ffaClient = new MockCommunicator('ffa-pilot', peers);
        const conquestClient = new MockCommunicator('conquest-pilot', peers);
        peers.set('server', server);
        peers.set('ffa-pilot', ffaClient);
        peers.set('conquest-pilot', conquestClient);

        const serverMultiRoom = new MultiRoom(server);
        const ffaMultiRoom = new MultiRoom(ffaClient);
        const conquestMultiRoom = new MultiRoom(conquestClient);

        const gameData = makeArenaCatalog();
        const baseIds = await gameData.ids;
        Object.defineProperty(gameData, 'ids', {
            value: Promise.resolve({
                ...baseIds,
                System: [CONQUEST_SOL_SYSTEM, CONQUEST_FRONTIER_SYSTEM, CONQUEST_AURORA_SYSTEM],
            }),
        });
        const store: PlayerStorePort = {
            ready: Promise.resolve(),
            bindPeer: () => {},
            getTokenForPeer: (peer: string) => `token-${peer}`,
            getPublicPilotId: (token: string) => `pub-${token}`,
            get: async () => undefined,
            getOrCreate: async () => createInitialPlayerState(),
            save: async () => 1,
            snapshot: async (_token, state) => ({
                id: 'snap-1',
                createdAt: 0,
                reason: 'landing',
                state,
            }),
            archiveSnapshot: async (_token, state) => ({
                id: 'snap-2',
                createdAt: 0,
                reason: 'manual',
                state,
            }),
            getSnapshots: async () => [],
            restoreSnapshot: async () => undefined,
            flush: async () => {},
        };

        const rootWorld = new World('server-dual-arena-test');
        rootWorld.resources.set(GameDataResource, gameData);
        rootWorld.resources.set(MultiRoomResource, serverMultiRoom);
        rootWorld.resources.set(PlayerStoreResource, store);
        await rootWorld.addPlugin(multiplayer(server));
        await rootWorld.addPlugin(ServerPlugin);

        // Joining FFA spins up ONLY the 3 ffa:* rooms (NOT conquest:*)
        ffaMultiRoom.join(realmRoomId('ffa', CONQUEST_SOL_SYSTEM));
        await new Promise(resolve => setTimeout(resolve, 40));

        expect(rootWorld.entities.has('ffa:nova:130')).toBeTrue();
        expect(rootWorld.entities.has('ffa:nova:129')).toBeTrue();
        expect(rootWorld.entities.has('ffa:nova:315')).toBeTrue();
        expect(rootWorld.entities.has('conquest:nova:130')).toBeFalse();

        // Joining Conquest spins up its own 3 conquest:* rooms with a completely separate controller & queue
        conquestMultiRoom.join(realmRoomId('conquest', CONQUEST_SOL_SYSTEM));
        await new Promise(resolve => setTimeout(resolve, 40));

        expect(rootWorld.entities.has('conquest:nova:130')).toBeTrue();
        expect(rootWorld.entities.has('conquest:nova:129')).toBeTrue();
        expect(rootWorld.entities.has('conquest:nova:315')).toBeTrue();

        const ffaSol = rootWorld.entities.get('ffa:nova:130')!.components.get(SystemComponent)!;
        const conqSol = rootWorld.entities.get('conquest:nova:130')!.components.get(SystemComponent)!;
        expect(ffaSol.resources.get(RealmModeResource)).toBe('ffa');
        expect(conqSol.resources.get(RealmModeResource)).toBe('conquest');

        const ffaCtrl = ffaSol.resources.get(ConquestMatchControllerResource)!;
        const conqCtrl = conqSol.resources.get(ConquestMatchControllerResource)!;
        expect(ffaCtrl).not.toBe(conqCtrl);
        expect(ffaCtrl.getRuleset()).toBe('ffa');
        expect(conqCtrl.getRuleset()).toBe('conquest');

        const ffaQueue = ffaSol.resources.get(ConquestBotTransferQueueResource)!;
        const conqQueue = conqSol.resources.get(ConquestBotTransferQueueResource)!;
        expect(ffaQueue).not.toBe(conqQueue);

        // Handles registered on rootWorld allow resetting one realm without touching the other
        const handles = rootWorld.resources.get(ArenaRealmHandlesResource)!;
        handles.ffa.resetMatch(10_000, true, 'FFA Round 2');
        expect(ffaCtrl.getState().matchNumber).toBe(2);
        expect(conqCtrl.getState().matchNumber).toBe(1);
    });
});

describe('Admin Arena Reset Controls (/debug/action)', () => {
    const DEBUG_TOKEN = 'admin-secret-token';
    let directory: string;
    let playerStore: PlayerStore;
    let gameData: MockGameData;
    let server: Server | undefined;
    let baseUrl: string;
    let rootWorld: World;
    let ffaController: ConquestMatchController;
    let conquestController: ConquestMatchController;
    let ffaRoom: World;
    let ffaEntity: Entity;
    let storyEntity: Entity;

    beforeEach(async () => {
        directory = await mkdtemp(join(tmpdir(), 'novajs-arena-admin-'));
        playerStore = new PlayerStore(join(directory, 'players.json'));
        await playerStore.ready;
        gameData = makeArenaCatalog();

        // Seed 4 persisted pilots: online FFA, offline FFA, Story, Conquest
        const ffaOnline = createInitialPlayerState();
        ffaOnline.pilotName = 'FFA Online Whale';
        ffaOnline.gameMode = 'ffa';
        ffaOnline.shipId = 'nova:381';
        ffaOnline.credits = 950_000;
        ffaOnline.kills = 14;
        ffaOnline.holds = [{ commodity: 'Rare Metals', tons: 10, isMissionCargo: false }];
        ffaOnline.currentSystem = CONQUEST_FRONTIER_SYSTEM;
        await playerStore.save('tok-ffa-online', ffaOnline);

        const ffaOffline = createInitialPlayerState();
        ffaOffline.pilotName = 'FFA Offline Whale';
        ffaOffline.gameMode = 'ffa';
        ffaOffline.shipId = 'nova:143';
        ffaOffline.credits = 2_500_000;
        ffaOffline.kills = 31;
        ffaOffline.holds = [{ commodity: 'Luxury Goods', tons: 20, isMissionCargo: false }];
        ffaOffline.currentSystem = CONQUEST_AURORA_SYSTEM;
        await playerStore.save('tok-ffa-offline', ffaOffline);

        const storyPilot = createInitialPlayerState();
        storyPilot.pilotName = 'Story Hero';
        storyPilot.gameMode = 'story';
        storyPilot.shipId = 'nova:381';
        storyPilot.credits = 7_777_777;
        storyPilot.kills = 99;
        await playerStore.save('tok-story', storyPilot);

        const conquestPilot = createInitialPlayerState();
        conquestPilot.pilotName = 'Conquest Admiral';
        conquestPilot.gameMode = 'conquest';
        conquestPilot.conquestFaction = 'auroran';
        conquestPilot.shipId = 'nova:153';
        conquestPilot.credits = 3_333_333;
        conquestPilot.kills = 42;
        await playerStore.save('tok-conquest', conquestPilot);

        // Set up live rootWorld + active FFA room + Story room + ArenaRealmHandlesResource
        rootWorld = new World('root-admin-test');
        ffaController = new ConquestMatchController({ ruleset: 'ffa' });
        conquestController = new ConquestMatchController({ ruleset: 'conquest' });
        const ffaQueue = new ConquestBotTransferQueue();
        const conquestQueue = new ConquestBotTransferQueue();

        const ffaMegaController = new ConquestMatchController({ ruleset: 'ffa_mega' });
        const ffaMegaQueue = new ConquestBotTransferQueue();

        rootWorld.resources.set(ArenaRealmHandlesResource, {
            ffa: {
                realm: 'ffa',
                controller: ffaController,
                transferQueue: ffaQueue,
                resetBots(now = Date.now(), alertMessage?: string) {
                    ffaQueue.clear();
                    ffaController.resetBots(now, alertMessage);
                    return { realm: 'ffa', botResetGeneration: ffaController.getBotResetGeneration() };
                },
                resetMatch(now = Date.now(), incrementMatchNumber = true, alertMessage?: string) {
                    ffaQueue.clear();
                    ffaController.resetMatch(now, incrementMatchNumber, alertMessage);
                    return {
                        realm: 'ffa',
                        matchNumber: ffaController.getState().matchNumber,
                        matchGeneration: ffaController.getMatchGeneration(),
                    };
                },
            },
            ffa_mega: {
                realm: 'ffa_mega',
                controller: ffaMegaController,
                transferQueue: ffaMegaQueue,
                resetBots(now = Date.now(), alertMessage?: string) {
                    ffaMegaQueue.clear();
                    ffaMegaController.resetBots(now, alertMessage);
                    return { realm: 'ffa_mega', botResetGeneration: ffaMegaController.getBotResetGeneration() };
                },
                resetMatch(now = Date.now(), incrementMatchNumber = true, alertMessage?: string) {
                    ffaMegaQueue.clear();
                    ffaMegaController.resetMatch(now, incrementMatchNumber, alertMessage);
                    return {
                        realm: 'ffa_mega',
                        matchNumber: ffaMegaController.getState().matchNumber,
                        matchGeneration: ffaMegaController.getMatchGeneration(),
                    };
                },
            },
            conquest: {
                realm: 'conquest',
                controller: conquestController,
                transferQueue: conquestQueue,
                resetBots(now = Date.now(), alertMessage?: string) {
                    conquestQueue.clear();
                    conquestController.resetBots(now, alertMessage);
                    return { realm: 'conquest', botResetGeneration: conquestController.getBotResetGeneration() };
                },
                resetMatch(now = Date.now(), incrementMatchNumber = true, alertMessage?: string) {
                    conquestQueue.clear();
                    conquestController.resetMatch(now, incrementMatchNumber, alertMessage);
                    return {
                        realm: 'conquest',
                        matchNumber: conquestController.getState().matchNumber,
                        matchGeneration: conquestController.getMatchGeneration(),
                    };
                },
            },
        });

        ffaRoom = new World('ffa:nova:129');
        ffaRoom.resources.set(RealmModeResource, 'ffa');
        ffaRoom.resources.set(SystemIdResource, CONQUEST_FRONTIER_SYSTEM);
        ffaRoom.resources.set(ConquestMatchControllerResource, ffaController);
        ffaRoom.resources.set(ConquestBotTransferQueueResource, ffaQueue);
        ffaRoom.resources.set(GameDataResource, gameData);
        ffaRoom.resources.set(PlatformResource, 'node');
        ffaRoom.resources.set(EntityBudgetResource, createEntityBudget('modern'));
        await ffaRoom.addPlugin(DeltaPlugin);
        await ffaRoom.addPlugin(TimePlugin);
        await ffaRoom.addPlugin(MovementPlugin);
        await ffaRoom.addPlugin(ConquestModePlugin);

        const planet = new Entity('planet-frontier');
        planet.components.set(PlanetComponent, { id: 'nova:200', name: 'Frontier Station', canLand: true, inhabited: true });
        planet.components.set(MovementStateComponent, movAt(0, 0));
        ffaRoom.entities.set('planet-frontier', planet);

        const ledger = combatLedger(playerStore, gameData);
        const ffaAuth = await ledger.get('tok-ffa-online');
        playerStore.bindPeer('peer-ffa', 'tok-ffa-online');
        ffaEntity = makeShip(gameData.data.Ship.map.get('nova:381')!);
        ffaEntity.components.set(MultiplayerData, { owner: 'peer-ffa' });
        ffaEntity.components.set(PlayerStateComponent, ffaOnline);
        ffaEntity.components.set(CombatAuthorityComponent, ffaAuth);
        ffaEntity.components.set(OutfitsStateComponent, new Map([['nova:139', { count: 9 }]]));
        ffaRoom.entities.set('ship-ffa', ffaEntity);

        const ffaRoomHolder = new Entity('ffa:nova:129');
        ffaRoomHolder.components.set(SystemComponent, ffaRoom);
        rootWorld.entities.set('ffa:nova:129', ffaRoomHolder);

        const storyRoom = new World('story:nova:130');
        storyRoom.resources.set(RealmModeResource, 'story');
        playerStore.bindPeer('peer-story', 'tok-story');
        storyEntity = makeShip(gameData.data.Ship.map.get('nova:381')!);
        storyEntity.components.set(MultiplayerData, { owner: 'peer-story' });
        storyEntity.components.set(PlayerStateComponent, storyPilot);
        storyRoom.entities.set('ship-story', storyEntity);
        const storyRoomHolder = new Entity('story:nova:130');
        storyRoomHolder.components.set(SystemComponent, storyRoom);
        rootWorld.entities.set('story:nova:130', storyRoomHolder);

        const app = express();
        setupRoutes(
            gameData,
            app,
            '/dev/null',
            '/dev/null',
            '/dev/null',
            '/dev/null',
            undefined,
            playerStore,
            {
                token: DEBUG_TOKEN,
                arenaAdmin: arenaAdminForWorld(() => rootWorld, playerStore, gameData),
                log: () => undefined,
            },
        );
        await new Promise<void>(resolve => {
            server = app.listen(0, '127.0.0.1', () => resolve());
        });
        const addr = server!.address();
        if (!addr || typeof addr === 'string') throw new Error('No port');
        baseUrl = `http://127.0.0.1:${addr.port}`;
    });

    afterEach(async () => {
        if (server) {
            await new Promise<void>((resolve, reject) => server!.close(e => e ? reject(e) : resolve()));
            server = undefined;
        }
        await playerStore.flush();
        await rm(directory, { recursive: true, force: true });
    });

    it('validates resetArenaBots and startNewRound payloads and rejects unauthorized calls with 403', async () => {
        expect(parseDebugAction({ action: 'resetArenaBots', realm: 'ffa' })).toEqual({ action: 'resetArenaBots', realm: 'ffa' });
        expect(parseDebugAction({ action: 'startNewRound', realm: 'conquest' })).toEqual({ action: 'startNewRound', realm: 'conquest' });
        expect(parseDebugAction({ action: 'startNewRound', realm: 'story' })).toBeUndefined();

        const unauthBots = await fetch(`${baseUrl}/debug/action`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ token: 'wrong', action: 'resetArenaBots', realm: 'ffa' }),
        });
        expect(unauthBots.status).toBe(403);

        const unauthRound = await fetch(`${baseUrl}/debug/action`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ action: 'startNewRound', realm: 'ffa' }),
        });
        expect(unauthRound.status).toBe(403);
    });

    it('resetArenaBots resets only bots in the target realm and leaves human pilots untouched', async () => {
        const genBefore = ffaController.getBotResetGeneration();
        const conqGenBefore = conquestController.getBotResetGeneration();

        // Advance one live room tick so runtime tracks the initial botResetGeneration
        ffaRoom.resources.get(TimeResource)!.time = 1_000;
        ffaRoom.step();

        const staleBot = new Entity('stale-ffa-bot');
        staleBot.components.set(ConquestBotComponent, {
            botId: 'stale-ffa-bot',
            callsign: 'OldBot',
            factionGovt: FEDERATION_GOVT,
            tier: 5,
            gatheredCredits: 500_000,
            homeSystem: CONQUEST_SOL_SYSTEM,
            archetype: 'capital',
            personality: 'raider',
            mode: 'attack',
            lastModeSwitchAt: 0,
            upgradePending: false,
        });
        ffaRoom.entities.set('stale-ffa-bot', staleBot);

        const resp = await fetch(`${baseUrl}/debug/action`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ token: DEBUG_TOKEN, action: 'resetArenaBots', realm: 'ffa' }),
        });
        expect(resp.status).toBe(200);
        const json = await resp.json() as { ok: true; realm: string; botResetGeneration: number };
        expect(json.ok).toBeTrue();
        expect(json.realm).toBe('ffa');
        expect(json.botResetGeneration).toBe(genBefore + 1);
        expect(ffaController.getState().matchNumber).toBe(1);
        expect(conquestController.getBotResetGeneration()).toBe(conqGenBefore);

        // Next room step purges the stale Tier 5 bot cleanly!
        ffaRoom.resources.get(TimeResource)!.time = 5_000;
        ffaRoom.step();
        expect(ffaRoom.entities.has('stale-ffa-bot')).toBeFalse();

        // Online FFA pilot was NOT reset
        expect(ffaEntity.components.get(ShipComponent)?.id).toBe('nova:381');
        expect(ffaEntity.components.get(PlayerStateComponent)?.credits).toBe(950_000);
        expect((await playerStore.get('tok-ffa-online'))?.credits).toBe(950_000);
    });

    it('startNewRound increments Round #, resets all online + offline FFA pilots, blocks stale client rollback, and leaves Story & Conquest 100% untouched', async () => {
        const { LANDING_DESCENT_DURATION_MS, LandingStateComponent } = await import('./landing_state');
        const { HarvestBeamStateComponent, HarvestRequestComponent } = await import('./planetary_harvest_plugin');
        ffaEntity.components.set(LandingStateComponent, {
            phase: 'descending' as const,
            planetId: 'nova:128',
            planetUuid: 'planet nova:128',
            planetX: 0,
            planetY: 0,
            startX: 100,
            startY: 0,
            startedAt: 100,
            elapsedMs: 300,
            durationMs: LANDING_DESCENT_DURATION_MS,
        });
        ffaEntity.components.set(HarvestRequestComponent, { active: true, planetId: 'nova:128', sequence: 1 });
        ffaEntity.components.set(HarvestBeamStateComponent, {
            active: true,
            planetId: 'nova:128',
            planetUuid: 'planet nova:128',
            commodity: 'Metal',
            rarity: 'common' as const,
            progress: 0.4,
        });

        const resp = await fetch(`${baseUrl}/debug/action`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
                token: DEBUG_TOKEN,
                playerToken: 'tok-ffa-online',
                action: 'startNewRound',
                realm: 'ffa',
            }),
        });
        expect(resp.status).toBe(200);
        const body = await resp.json() as {
            ok: true;
            realm: string;
            matchNumber: number;
            pilotsReset: number;
            balance?: { shipId: string; revision: number };
        };
        expect(body.ok).toBeTrue();
        expect(body.realm).toBe('ffa');
        expect(body.matchNumber).toBe(2);
        expect(body.pilotsReset).toBe(2);
        expect(body.balance?.shipId).toBe(CONQUEST_STARTING_SHIP_ID);

        // Controller advanced to Round #2 while Conquest stayed at Match #1
        expect(ffaController.getState().matchNumber).toBe(2);
        expect(ffaController.getState().lastAlert).toContain('ROUND #2');
        expect(conquestController.getState().matchNumber).toBe(1);

        // 1. Live online FFA pilot reset to starter Shuttle, empty holds, 0 kills, starting credits,
        //    AND stays anchored in active Frontier room (nova:129) so landing succeeds without HTTP 409!
        expect(ffaEntity.components.has(LandingStateComponent)).toBeFalse();
        expect(ffaEntity.components.has(HarvestRequestComponent)).toBeFalse();
        expect(ffaEntity.components.has(HarvestBeamStateComponent)).toBeFalse();
        expect(ffaEntity.components.get(ShipComponent)?.id).toBe(CONQUEST_STARTING_SHIP_ID);
        const liveFfaState = ffaEntity.components.get(PlayerStateComponent)!;
        expect(liveFfaState.shipId).toBe(CONQUEST_STARTING_SHIP_ID);
        expect(liveFfaState.holds).toEqual([]);
        expect(liveFfaState.kills).toBe(0);
        expect(liveFfaState.currentSystem).toBe(CONQUEST_FRONTIER_SYSTEM);
        expect(liveFfaState.lastLandedSystem).toBe(CONQUEST_SOL_SYSTEM);
        expect(liveFfaState.lastLandedPlanet).toBe(CONQUEST_SOL_PLANET);
        expect(liveFfaState.credits).toBeLessThan(950_000);

        // 1b. No double-commit: authority.balance.revision === authority.holdsRevision === authority.roundResetRevision
        const ffaAuthority = combatLedger(playerStore, gameData).getSync('tok-ffa-online')!;
        expect(ffaAuthority.holdsRevision).toBe(ffaAuthority.balance.revision);
        expect(ffaAuthority.roundResetRevision).toBe(ffaAuthority.balance.revision);
        expect(ffaAuthority.system).toBe(CONQUEST_FRONTIER_SYSTEM);
        expect(liveFfaState.combatResources?.revision).toBe(ffaAuthority.balance.revision);

        // 2. Stale in-flight client PlayerState AND non-ammo OutfitsState deltas cannot overwrite the round reset!
        const staleClient = createInitialPlayerState();
        staleClient.gameMode = 'ffa';
        staleClient.shipId = 'nova:381';
        staleClient.credits = 950_000;
        staleClient.kills = 14;
        staleClient.holds = [{ commodity: 'Rare Metals', tons: 10, isMissionCargo: false }];
        staleClient.combatResources = { shipId: 'nova:381', fuel: 200, ammo: {}, revision: 0 };
        const mergeCtx = {
            owner: 'peer-ffa',
            source: 'peer-ffa',
            localUuid: 'server',
            localIsAdmin: true,
            peerIsAdmin: false,
            localEntity: ffaEntity,
            world: ffaRoom,
        };
        const merged = mergeCombatPlayerState(liveFfaState, staleClient, mergeCtx);
        expect(merged.shipId).toBe(CONQUEST_STARTING_SHIP_ID);
        expect(merged.credits).toBe(liveFfaState.credits);
        expect(merged.kills).toBe(0);
        expect(merged.holds).toEqual([]);

        const serverStarterOutfits = new Map<string, { count: number }>();
        const staleNonAmmoOutfits = new Map<string, { count: number }>([
            ['nova:150', { count: 3 }], // non-ammo shield booster / escape pod
        ]);
        const mergedStaleOutfits = mergeCombatOutfits(serverStarterOutfits, staleNonAmmoOutfits, mergeCtx);
        expect(mergedStaleOutfits.has('nova:150')).toBeFalse();

        // Even after acknowledging roundResetRevision, unowned client outfit injection stays blocked in Arena;
        // only server-authorized outfits owned in authority.installedOutfits are accepted.
        const ackedClient = createInitialPlayerState();
        ackedClient.gameMode = 'ffa';
        ackedClient.combatResources = {
            shipId: CONQUEST_STARTING_SHIP_ID,
            fuel: 300,
            ammo: {},
            revision: ffaAuthority.balance.revision,
        };
        mergeCombatPlayerState(liveFfaState, ackedClient, mergeCtx);
        const mergedAckedUnowned = mergeCombatOutfits(serverStarterOutfits, staleNonAmmoOutfits, mergeCtx);
        expect(mergedAckedUnowned.has('nova:150')).toBeFalse();
        ffaAuthority.installedOutfits.set('nova:150', 3);
        const mergedAckedOwned = mergeCombatOutfits(serverStarterOutfits, staleNonAmmoOutfits, mergeCtx);
        expect(mergedAckedOwned.get('nova:150')?.count).toBe(3);
        ffaAuthority.installedOutfits.delete('nova:150');

        // 2b. Landing in Frontier (ffa:nova:129) right after startNewRound succeeds cleanly (no 409 Not at this spaceport)!
        const openReceipt = await combatLedger(playerStore, gameData).transact('tok-ffa-online', {
            action: 'open',
            planet: 'nova:200',
            revision: ffaAuthority.balance.revision,
            state: liveFfaState,
        });
        expect(openReceipt.landed).toBe('nova:200');
        expect(openReceipt.balance.shipId).toBe(CONQUEST_STARTING_SHIP_ID);

        // 3. Offline persisted FFA pilot reset cleanly to Sol homeworld too
        const storedOffline = await playerStore.get('tok-ffa-offline');
        expect(storedOffline?.shipId).toBe(CONQUEST_STARTING_SHIP_ID);
        expect(storedOffline?.holds).toEqual([]);
        expect(storedOffline?.kills).toBe(0);
        expect(storedOffline?.currentSystem).toBe(CONQUEST_SOL_SYSTEM);
        expect(storedOffline?.credits).toBeLessThan(2_500_000);

        // 4. Story pilot & Conquest pilot are 100% UNTOUCHED!
        const storedStory = await playerStore.get('tok-story');
        expect(storedStory?.shipId).toBe('nova:381');
        expect(storedStory?.credits).toBe(7_777_777);
        expect(storedStory?.kills).toBe(99);
        expect(storyEntity.components.get(PlayerStateComponent)?.credits).toBe(7_777_777);

        const storedConquest = await playerStore.get('tok-conquest');
        expect(storedConquest?.shipId).toBe('nova:153');
        expect(storedConquest?.credits).toBe(3_333_333);
        expect(storedConquest?.kills).toBe(42);
        expect(storedConquest?.conquestFaction).toBe('auroran');

        // ensureConquestPocketState for FFA puts new pilots at Sol/Earth with no conquestFaction
        const freshFfa = createInitialPlayerState();
        freshFfa.gameMode = 'ffa';
        freshFfa.conquestFaction = 'auroran';
        ensureConquestPocketState(freshFfa, true);
        expect(freshFfa.currentSystem).toBe(CONQUEST_SOL_SYSTEM);
        expect(freshFfa.lastLandedPlanet).toBe(CONQUEST_SOL_PLANET);
        expect(freshFfa.conquestFaction).toBeUndefined();
    });

    it('clears authority.landed on docked pilots during startNewRound so sync/departure cleanly hands back starter Shuttle', async () => {
        const ledger = combatLedger(playerStore, gameData);
        const ffaAuthority = ledger.getSync('tok-ffa-online')!;
        ffaAuthority.landed = 'nova:200';
        const preWipeRev = ffaAuthority.balance.revision;

        const resp = await fetch(`${baseUrl}/debug/action`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ token: DEBUG_TOKEN, action: 'startNewRound', realm: 'ffa' }),
        });
        expect(resp.status).toBe(200);
        expect(ffaAuthority.landed).toBeUndefined();

        // Docked pilot clicking Leave gets 409 on stale close, then recovers via sync with roundReset=true & landed=null
        const staleState = createInitialPlayerState();
        staleState.gameMode = 'ffa';
        staleState.shipId = 'nova:381';
        staleState.combatResources = { shipId: 'nova:381', fuel: 200, ammo: {}, revision: preWipeRev };
        await expectAsync(ledger.transact('tok-ffa-online', {
            action: 'close',
            planet: 'nova:200',
            revision: preWipeRev,
            state: staleState,
        })).toBeRejectedWithError(/Stale combat transaction/);

        const syncReceipt = await ledger.transact('tok-ffa-online', {
            action: 'sync',
            resolveAction: 'close',
            planet: 'nova:200',
            revision: preWipeRev,
            state: staleState,
        });
        expect(syncReceipt.landed).toBeNull();
        expect(syncReceipt.roundReset).toBeTrue();
        expect(syncReceipt.balance.shipId).toBe(CONQUEST_STARTING_SHIP_ID);
        expect(syncReceipt.holds).toEqual([]);
        expect(syncReceipt.kills).toBe(0);
    });

    it('re-anchors tickMatch to simulation clock cleanly after resetMatch(Date.now())', () => {
        const conq = new ConquestMatchController({ ruleset: 'conquest' });
        conq.resetMatch(Date.now(), true, 'Admin started Match #2');
        // Room simulation clock is small (e.g. 1_000ms -> 3_000ms), NOT wall-clock Date.now()
        const first = conq.tickMatch(1_000);
        expect(first.ticketTicked).toBeFalse();
        const second = conq.tickMatch(3_000);
        expect(second.ticketTicked).toBeTrue();
        expect(conq.getState().federationScore).toBeGreaterThan(0);
        expect(conq.getState().auroranScore).toBeGreaterThan(0);

        const ffa = new ConquestMatchController({ ruleset: 'ffa' });
        ffa.resetMatch(Date.now(), true, 'Admin started Round #2');
        ffa.upsertPilot({
            id: 'pub-pilot',
            name: 'Ace',
            faction: 'federation',
            tier: 3,
            systemId: CONQUEST_FRONTIER_SYSTEM,
            isBot: false,
        });
        ffa.tickMatch(1_000);
        ffa.tickMatch(2_500);
        expect(ffa.getState().topPilots.some(p => p.id === 'pub-pilot')).toBeTrue();
    });

    it('pays symmetric base auto-sell prices at Earth (Sol) and Aurora in FFA, and +25% at Frontier', async () => {
        const ledger = combatLedger(playerStore, gameData);
        const makeFfaMiner = async (token: string, systemId: string) => {
            const st = createInitialPlayerState();
            st.gameMode = 'ffa';
            st.credits = 10_000;
            st.currentSystem = systemId;
            st.holds = [{ commodity: 'Industrial Alloys', tons: 4, isMissionCargo: false }];
            await playerStore.save(token, st);
            const auth = await ledger.get(token);
            auth.state.holds = [{ commodity: 'Industrial Alloys', tons: 4, isMissionCargo: false }];
            auth.system = systemId;
            return { st, auth };
        };

        const earthCase = await makeFfaMiner('tok-ffa-earth', CONQUEST_SOL_SYSTEM);
        const auroraCase = await makeFfaMiner('tok-ffa-aurora', CONQUEST_AURORA_SYSTEM);
        const frontierCase = await makeFfaMiner('tok-ffa-frontier', CONQUEST_FRONTIER_SYSTEM);

        const earthReceipt = await ledger.transact('tok-ffa-earth', {
            action: 'open',
            planet: CONQUEST_SOL_PLANET,
            revision: earthCase.auth.balance.revision,
            state: earthCase.st,
        });
        const auroraReceipt = await ledger.transact('tok-ffa-aurora', {
            action: 'open',
            planet: CONQUEST_AURORA_PLANET,
            revision: auroraCase.auth.balance.revision,
            state: auroraCase.st,
        });
        const frontierReceipt = await ledger.transact('tok-ffa-frontier', {
            action: 'open',
            planet: 'nova:200',
            revision: frontierCase.auth.balance.revision,
            state: frontierCase.st,
        });

        expect(earthReceipt.autoSellReport?.totalCredits).toBeGreaterThan(0);
        expect(auroraReceipt.autoSellReport?.totalCredits).toBe(earthReceipt.autoSellReport?.totalCredits);
        expect(frontierReceipt.autoSellReport?.totalCredits).toBeGreaterThan(
            earthReceipt.autoSellReport!.totalCredits,
        );
    });

    it('keeps a single stable FFA leaderboard entry across ship hull swaps (new entity UUIDs)', async () => {
        ffaRoom.resources.set(PlayerStoreResource, playerStore);

        // First ship entity UUID for peer-ffa
        ffaRoom.resources.get(TimeResource)!.time = 2_000;
        ffaRoom.step();

        const stablePublicId = playerStore.getPublicPilotId('tok-ffa-online');
        const entriesBefore = ffaController.getState().topPilots.filter(p => !p.isBot);
        expect(entriesBefore.length).toBe(1);
        expect(entriesBefore[0]!.id).toBe(stablePublicId);

        // Simulate buying a new ship (brand-new entity UUID, same MultiplayerData.owner peer-ffa)
        ffaRoom.entities.delete('ship-ffa');
        const newHullState = createInitialPlayerState();
        newHullState.pilotName = 'FFA Online Whale';
        newHullState.gameMode = 'ffa';
        newHullState.shipId = 'nova:143';
        const swappedShip = makeShip(gameData.data.Ship.map.get('nova:143')!);
        swappedShip.components.set(MultiplayerData, { owner: 'peer-ffa' });
        swappedShip.components.set(PlayerStateComponent, newHullState);
        ffaRoom.entities.set('ship-ffa-swapped-uuid', swappedShip);

        // Record a kill from the swapped ship entity
        const victim = makeShip(gameData.data.Ship.map.get('nova:144')!);
        victim.components.set(MultiplayerData, { owner: 'server' });
        victim.components.set(LastAttackerComponent, 'ship-ffa-swapped-uuid');
        ffaRoom.entities.set('victim-ship', victim);
        ffaRoom.emit(DeathEvent, ffaRoom.resources.get(TimeResource)!, ['victim-ship']);
        ffaRoom.resources.get(TimeResource)!.time = 3_000;
        ffaRoom.step();

        const entriesAfter = ffaController.getState().topPilots.filter(p => !p.isBot);
        expect(entriesAfter.length).toBe(1);
        expect(entriesAfter[0]!.id).toBe(stablePublicId);
        expect(entriesAfter[0]!.kills).toBe(1);
    });
});
