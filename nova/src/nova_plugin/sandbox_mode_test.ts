import 'jasmine';
import { Entity } from 'nova_ecs/entity';
import { Position } from 'nova_ecs/datatypes/position';
import { Vector } from 'nova_ecs/datatypes/vector';
import { Angle } from 'nova_ecs/datatypes/angle';
import { MovementPlugin, MovementStateComponent, MovementType } from 'nova_ecs/plugins/movement_plugin';
import { DeltaPlugin } from 'nova_ecs/plugins/delta_plugin';
import { TimePlugin, TimeResource } from 'nova_ecs/plugins/time_plugin';
import { MockCommunicator } from 'nova_ecs/plugins/mock_communicator';
import { multiplayer, MultiplayerData } from 'nova_ecs/plugins/multiplayer_plugin';
import { World } from 'nova_ecs/world';
import { MockGameData } from 'novadatainterface/MockGameData';
import { getDefaultGovtData } from 'novadatainterface/GovtData';
import { getDefaultJunkData } from 'novadatainterface/JunkData';
import { getDefaultOutfitData } from 'novadatainterface/OutfitData';
import { getDefaultPlanetData } from 'novadatainterface/PlanetData';
import { getDefaultShipData } from 'novadatainterface/ShipData';
import { getDefaultSystemData } from 'novadatainterface/SystemData';
import { MultiRoom } from '../communication/multi_room_communicator';
import {
    isPurchaseAvailable,
    isPurchaseUnlocked,
    meetsSandboxStandingGates,
    SANDBOX_HEAVY_CAPITAL_KILLS,
    SANDBOX_SUPER_CAPITAL_KILLS,
} from '../spaceport/availability';
import { getMissionDestinationMarkers, getSystemMissionDetails } from '../spaceport/starmap';
import { tradeOfferRows, tradeSelectionText } from '../spaceport/trade_center_content';
import { BoardingNoticeComponent } from './boarding_notice';
import { BoardingOutcomeEvent } from './boarding_plugin';
import { DeathEvent, DeathPlugin, LastAttackerComponent } from './death_plugin';
import { GameDataResource } from './game_data_resource';
import { GovernmentRelationResource, GovernmentRelationStore } from './govt_relations';
import { ArmorComponent, ShieldComponent } from './health_plugin';
import { GovtComponent, NpcCombatRoleComponent } from './npc_components';
import { MultiRoomResource } from './nova_plugin';
import { PlatformResource } from './platform_plugin';
import {
    createInitialPlayerState,
    decodePlayerState,
    PlayerStateComponent,
    PlayerStatePlugin,
    PlayerStoreResource,
    toPersistentPlayerState,
} from './player_state';
import { generateProceduralMissions } from './procedural_missions';
import {
    acceptSandboxBounty,
    BOUNTY_CAPTURE_BONUS_MULTIPLIER,
    bountyTargetDisplayLabel,
    generateSandboxBountyBoard,
    MAX_ACTIVE_SANDBOX_BOUNTIES,
    SANDBOX_BOUNTY_SHIP_ARCHETYPES,
    SandboxBountyPlugin,
    SandboxBountyTargetComponent,
} from './sandbox_bounty';
import {
    applySandboxOrigin,
    parseRoomSystemId,
    resolveSandboxOriginOutfits,
    roomIdForSystem,
    SANDBOX_ORIGIN_LIST,
    SANDBOX_ORIGINS,
} from './sandbox_config';
import {
    applySandboxMarketPricing,
    CONTRABAND_GRACE_WINDOW_MS,
    ContrabandResolutionRequestComponent,
    ContrabandScanComponent,
    countContrabandTons,
    getSandboxMarketEvents,
    isContrabandCommodity,
    isPirateOrAnarchicSpaceport,
    SandboxEconomyPlugin,
} from './sandbox_economy';
import { ServerPlugin } from './server_plugin';
import { SystemIdResource } from './system_id_resource';
import { TargetComponent } from './target_component';

function makeMockSandboxGameData(): MockGameData {
    const data = new MockGameData();
    const ships: Array<[string, string, number, number]> = [
        ['nova:128', 'Shuttle', 15, 300],
        ['nova:129', 'Heavy Shuttle', 30, 300],
        ['nova:133', 'Starbridge', 25, 400],
        ['nova:135', 'Lightning', 12, 300],
        ['nova:136', 'Terrapin', 60, 400],
        ['nova:137', 'Valkyrie', 20, 400],
        ['nova:140', 'IDA Frigate', 45, 500],
        ['nova:152', 'Abomination', 35, 500],
        ['nova:155', 'Firebird', 18, 400],
        ['nova:156', 'Phoenix', 22, 400],
        ['nova:165', 'Mod Starbridge', 25, 500],
        ['nova:167', 'Viper', 10, 300],
        ['nova:187', 'Fed Scout Ship', 18, 500],
    ];
    for (const [id, name, cargoCapacity, fuelCapacity] of ships) {
        data.data.Ship.map.set(id, {
            ...getDefaultShipData(),
            id,
            name,
            cargoCapacity,
            fuelCapacity,
            physics: {
                ...getDefaultShipData().physics,
                shield: 150,
                armor: 100,
            },
        });
    }

    const outfitIds = [
        'nova:129', 'nova:130', 'nova:134', 'nova:135', 'nova:177',
        'nova:179', 'nova:180', 'nova:182', 'nova:186', 'nova:188',
        'nova:190', 'nova:193', 'nova:195', 'nova:199', 'nova:227',
        'nova:228', 'nova:256', 'nova:262', 'nova:271',
    ];
    for (const id of outfitIds) {
        data.data.Outfit.map.set(id, { ...getDefaultOutfitData(), id, name: `Outfit ${id}` });
    }

    data.data.Planet.map.set('nova:128', { ...getDefaultPlanetData(), id: 'nova:128', name: 'Earth', government: 128, canLand: true });
    data.data.Planet.map.set('nova:171', { ...getDefaultPlanetData(), id: 'nova:171', name: 'Frontier Station', government: 128, canLand: true });
    data.data.Planet.map.set('nova:157', { ...getDefaultPlanetData(), id: 'nova:157', name: 'New Tortuga', government: 130, canLand: true });
    data.data.Planet.map.set('nova:217', { ...getDefaultPlanetData(), id: 'nova:217', name: 'Outer Rim Outpost', government: -1, canLand: true });

    data.data.System.map.set('nova:130', {
        ...getDefaultSystemData(),
        id: 'nova:130',
        name: 'Sol',
        government: 128,
        planets: ['nova:128'],
        links: ['nova:137', 'nova:157'],
    });
    data.data.System.map.set('nova:137', {
        ...getDefaultSystemData(),
        id: 'nova:137',
        name: 'Frontier Reach',
        government: 128,
        planets: ['nova:171'],
        links: ['nova:130', 'nova:315'],
    });
    data.data.System.map.set('nova:157', {
        ...getDefaultSystemData(),
        id: 'nova:157',
        name: 'Tortuga Haven',
        government: 130,
        planets: ['nova:157'],
        links: ['nova:130', 'nova:315'],
    });
    data.data.System.map.set('nova:315', {
        ...getDefaultSystemData(),
        id: 'nova:315',
        name: 'Outer Rim',
        government: -1,
        planets: ['nova:217'],
        links: ['nova:137', 'nova:157'],
    });

    data.data.Govt.map.set('nova:128', {
        ...getDefaultGovtData(),
        id: 'nova:128',
        name: 'Federation',
        scanFine: 3_000,
        crimeTolerance: 25,
        penalties: { smuggling: 30, disabling: 20, boarding: 30, killing: 50, shooting: 0 },
    });
    data.data.Govt.map.set('nova:130', {
        ...getDefaultGovtData(),
        id: 'nova:130',
        name: 'Pirates',
        scanFine: 0,
        crimeTolerance: 1000,
    });

    data.data.Junk.map.set('nova:128', {
        ...getDefaultJunkData(),
        id: 'nova:128',
        name: 'Kestrel Narcotics',
        lcName: 'Kestrel Narcotics',
        basePrice: 1_500,
        scanMask: 0x0001,
        flags: 0x0001,
    });

    return data;
}

describe('Freelancer Sandbox Realm Isolation', () => {
    it('namespaces sandbox rooms while keeping story/conquest/unscoped callers backward-compatible', () => {
        expect(roomIdForSystem('nova:130', 'sandbox')).toBe('sandbox:nova:130');
        expect(roomIdForSystem('sandbox:nova:130', 'sandbox')).toBe('sandbox:nova:130');
        expect(roomIdForSystem('nova:130', 'story')).toBe('nova:130');
        expect(roomIdForSystem('nova:130', 'conquest')).toBe('nova:130');
        expect(roomIdForSystem('nova:130', undefined)).toBe('nova:130');

        expect(parseRoomSystemId('sandbox:nova:130')).toEqual({
            gameMode: 'sandbox',
            systemId: 'nova:130',
        });
        expect(parseRoomSystemId('nova:130')).toEqual({
            systemId: 'nova:130',
        });
    });

    it('isolates Sandbox and Story clients in separate ServerPlugin system worlds', async () => {
        const peers = new Map<string, MockCommunicator>();
        const server = new MockCommunicator('server', peers) as MockCommunicator & {
            getPlayerToken(peer: string): string | undefined;
        };
        server.getPlayerToken = peer => `token-${peer}`;
        const storyClient = new MockCommunicator('story-peer', peers);
        const sandboxClient = new MockCommunicator('sandbox-peer', peers);
        peers.set('server', server);
        peers.set('story-peer', storyClient);
        peers.set('sandbox-peer', sandboxClient);

        const data = makeMockSandboxGameData();
        const store = {
            ready: Promise.resolve(),
            bindPeer: () => {},
            getTokenForPeer: (peer: string) => `token-${peer}`,
            get: async () => undefined,
            getSnapshots: async () => [],
            save: async () => {},
            flush: async () => {},
        };
        const serverWorld = new World('server realm test');
        serverWorld.resources.set(GameDataResource, data);
        serverWorld.resources.set(MultiRoomResource, new MultiRoom(server));
        serverWorld.resources.set(PlayerStoreResource, store as any);
        await serverWorld.addPlugin(multiplayer(server));
        await serverWorld.addPlugin(ServerPlugin);

        const storyRooms = new MultiRoom(storyClient);
        const sandboxRooms = new MultiRoom(sandboxClient);
        const storyRoom = storyRooms.join('nova:130');
        const sandboxRoom = sandboxRooms.join('sandbox:nova:130');

        await new Promise(resolve => setTimeout(resolve, 20));

        expect(storyRoom.peers.current.value.has('server')).toBeTrue();
        expect(sandboxRoom.peers.current.value.has('server')).toBeTrue();
        expect(storyRoom.peers.current.value.has('sandbox-peer')).toBeFalse();
        expect(sandboxRoom.peers.current.value.has('story-peer')).toBeFalse();
        expect(serverWorld.entities.has('nova:130')).toBeTrue();
        expect(serverWorld.entities.has('sandbox:nova:130')).toBeTrue();

        // Leaving Sandbox closes only the sandbox room, leaving Story intact.
        sandboxRooms.leave('sandbox:nova:130');
        await new Promise(resolve => setTimeout(resolve, 20));
        expect(serverWorld.entities.has('sandbox:nova:130')).toBeFalse();
        expect(serverWorld.entities.has('nova:130')).toBeTrue();
    });
});

describe('Freelancer Sandbox Career Origins', () => {
    it('defines all 4 distinct careers with verified retail IDs and initializes PlayerState cleanly', async () => {
        const gameData = makeMockSandboxGameData();
        const ids = await gameData.ids;

        expect(SANDBOX_ORIGIN_LIST.length).toBe(4);
        const seenShips = new Set<string>();
        const seenPlanets = new Set<string>();

        for (const origin of SANDBOX_ORIGIN_LIST) {
            expect(ids.Ship).toContain(origin.shipId);
            seenShips.add(origin.shipId);
            seenPlanets.add(origin.preferredPlanetId);

            const outfits = resolveSandboxOriginOutfits(origin.id, ids.Outfit);
            expect(Object.keys(outfits).length).toBeGreaterThan(0);

            const state = createInitialPlayerState();
            await applySandboxOrigin(state, origin.id, gameData);
            expect(state.gameMode).toBe('sandbox');
            expect(state.sandboxOrigin).toBe(origin.id);
            expect(state.shipId).toBe(origin.shipId);
            expect(state.credits).toBe(origin.startingCredits);
            expect(state.lastLandedSystem).toBe(state.currentSystem);
            expect(state.exploredSystems).toContain(state.currentSystem);

            // Docked planet must belong to the resolved starting system.
            const startSystem = await gameData.data.System.get(state.currentSystem);
            expect(startSystem.planets).toContain(state.lastLandedPlanet);

            // Round-trip persistence codec preserves sandboxOrigin.
            const persisted = toPersistentPlayerState(state);
            const decoded = decodePlayerState(persisted);
            expect(decoded._tag).toBe('Right');
            if (decoded._tag === 'Right') {
                expect(decoded.right.sandboxOrigin).toBe(origin.id);
                expect(decoded.right.gameMode).toBe('sandbox');
            }
        }

        expect(seenShips.size).toBe(4);
        expect(seenPlanets.size).toBe(4);
        expect(SANDBOX_ORIGINS.merchant.startingCredits).toBeGreaterThan(SANDBOX_ORIGINS.pirate.startingCredits);

        // Explorer starts with bonus jump fuel and wider 2-hop explored starlanes.
        const explorerState = createInitialPlayerState();
        await applySandboxOrigin(explorerState, 'explorer', gameData);
        expect(explorerState.fuel).toBeGreaterThan(500);
        expect(explorerState.exploredSystems.length).toBeGreaterThanOrEqual(3);
    });
});

describe('Freelancer Sandbox Galaxy Unlocks & Procedural Contracts', () => {
    it('bypasses storyline NCB and require locks in sandbox while keeping story mode gated', () => {
        const highTechFedPlanet = {
            ...getDefaultPlanetData(),
            id: 'nova:128',
            techLevel: 10,
            government: 128,
        };
        const lowTechPlanet = {
            ...getDefaultPlanetData(),
            id: 'nova:129',
            techLevel: 2,
            government: 128,
        };
        const storyLockedWarship = {
            id: 'nova:141',
            techLevel: 7,
            cost: 2_500_000,
            displayWeight: 10,
            buyRandom: 100,
            availabilityNCB: 'b100 & b512',
            require: [0, 0x10],
        };
        const storyState = {
            ...createInitialPlayerState(),
            gameMode: 'story' as const,
            kills: 0,
        };
        const sandboxState = {
            ...createInitialPlayerState(),
            gameMode: 'sandbox' as const,
            kills: 0,
        };

        // Story mode stays strictly locked without NCB bits and require flags.
        expect(isPurchaseAvailable(storyLockedWarship, highTechFedPlanet, storyState, undefined, [0, 0])).toBeFalse();
        expect(isPurchaseUnlocked(storyLockedWarship, highTechFedPlanet, storyState, undefined, [0, 0])).toBeFalse();

        // Sandbox mode unlocks it on high-tech worlds without needing story NCB bits or licenses.
        expect(isPurchaseAvailable(storyLockedWarship, highTechFedPlanet, sandboxState, undefined, [0, 0])).toBeTrue();
        expect(isPurchaseUnlocked(storyLockedWarship, highTechFedPlanet, sandboxState, undefined, [0, 0])).toBeTrue();

        // Planet tech level is still respected in Sandbox mode.
        expect(isPurchaseAvailable(storyLockedWarship, lowTechPlanet, sandboxState)).toBeFalse();

        // Combat rating gates heavy cruisers & super-capitals cleanly in Sandbox mode.
        const heavyCruiser = { id: 'nova:154', techLevel: 8, cost: 5_000_000, displayWeight: 10, buyRandom: 100, availabilityNCB: 'b200' };
        const superCarrier = { id: 'nova:143', techLevel: 9, cost: 15_000_000, displayWeight: 10, buyRandom: 100, availabilityNCB: 'b200' };
        expect(meetsSandboxStandingGates(heavyCruiser, highTechFedPlanet, { kills: 0 })).toBeFalse();
        expect(meetsSandboxStandingGates(heavyCruiser, highTechFedPlanet, { kills: SANDBOX_HEAVY_CAPITAL_KILLS })).toBeTrue();
        expect(meetsSandboxStandingGates(superCarrier, highTechFedPlanet, { kills: SANDBOX_HEAVY_CAPITAL_KILLS })).toBeFalse();
        expect(meetsSandboxStandingGates(superCarrier, highTechFedPlanet, { kills: SANDBOX_SUPER_CAPITAL_KILLS })).toBeTrue();

        // Severe criminal standing with a planet's government blocks restricted military hardware there.
        const huntedSandboxPilot = {
            ...sandboxState,
            legalRecords: { 'nova:128': -120 },
        };
        expect(isPurchaseAvailable(storyLockedWarship, highTechFedPlanet, huntedSandboxPilot)).toBeFalse();
    });

    it('generates enriched Freelancer Sandbox contracts with scaling payouts', () => {
        const systems = [
            { id: 'nova:130', name: 'Sol', links: ['nova:137', 'nova:157'], planets: ['nova:128'] },
            { id: 'nova:137', name: 'Frontier', links: ['nova:130', 'nova:315'], planets: ['nova:171'] },
            { id: 'nova:157', name: 'Tortuga', links: ['nova:130'], planets: ['nova:157'] },
            { id: 'nova:315', name: 'Outer Rim', links: ['nova:137'], planets: ['nova:217'] },
        ];
        const planets = [
            { id: 'nova:128', name: 'Earth', inhabited: true, systemId: 'nova:130' },
            { id: 'nova:171', name: 'Frontier Station', inhabited: true, systemId: 'nova:137' },
            { id: 'nova:157', name: 'New Tortuga', inhabited: true, systemId: 'nova:157' },
            { id: 'nova:217', name: 'Outer Rim Outpost', inhabited: true, systemId: 'nova:315' },
        ];

        const rookieBoard = generateProceduralMissions({
            currentSystemId: 'nova:130',
            currentPlanetId: 'nova:128',
            gameDate: 10,
            freeSpace: 40,
            gameMode: 'sandbox',
            kills: 0,
            systems,
            planets,
        });
        const aceBoard = generateProceduralMissions({
            currentSystemId: 'nova:130',
            currentPlanetId: 'nova:128',
            gameDate: 10,
            freeSpace: 40,
            gameMode: 'sandbox',
            kills: 40,
            systems,
            planets,
        });

        expect(rookieBoard.length).toBeGreaterThanOrEqual(8);
        const types = new Set(rookieBoard.map(o => o.type));
        expect(types.has('bulk_cargo')).toBeTrue();
        expect(types.has('vip_passenger')).toBeTrue();
        expect(types.has('pirate_sweep')).toBeTrue();
        expect(types.has('rare_ore')).toBeTrue();

        const rookieSweep = rookieBoard.find(o => o.type === 'pirate_sweep')!;
        const aceSweep = aceBoard.find(o => o.type === 'pirate_sweep')!;
        expect(aceSweep.mission.payVal).toBeGreaterThan(rookieSweep.mission.payVal);
    });
});

describe('Freelancer Sandbox Spaceport Bar Bounty Board & Server Spawn/Payout', () => {
    it('generates 3-5 nearby bounties, accepts contracts with cap, and marks starmap targets', async () => {
        const gameData = makeMockSandboxGameData();
        const ids = await gameData.ids;
        const systems = await Promise.all(ids.System.map(id => gameData.data.System.get(id)));

        const offers = generateSandboxBountyBoard({
            currentSystemId: 'nova:130',
            currentPlanetId: 'nova:128',
            gameDate: 12,
            kills: 15,
            availableShipIds: ids.Ship,
            systems,
        });
        expect(offers.length).toBeGreaterThanOrEqual(3);
        expect(offers.length).toBeLessThanOrEqual(5);
        for (const offer of offers) {
            expect(ids.Ship).toContain(offer.shipId);
            expect(offer.reward).toBeGreaterThanOrEqual(15_000);
            expect(offer.ratingBonus).toBeGreaterThan(0);
            expect(offer.systemId).not.toBe('nova:130');
        }
        expect(SANDBOX_BOUNTY_SHIP_ARCHETYPES.every(a => ids.Ship.includes(a.shipId))).toBeTrue();

        const state = createInitialPlayerState();
        state.gameMode = 'sandbox';
        expect(acceptSandboxBounty(state, offers[0]!).accepted).toBeTrue();
        expect(acceptSandboxBounty(state, offers[0]!).accepted).toBeFalse(); // duplicate blocked

        // Starmap highlights the tracked bounty system and shows [BOUNTY] details.
        const markers = getMissionDestinationMarkers([], systems, state.missionBits, state.sandboxBounties);
        expect(markers.get(offers[0]!.systemId)).toBe('storyline');
        const details = getSystemMissionDetails(offers[0]!.systemId, [], systems, state.missionBits, state.sandboxBounties);
        expect(details.some(line => line.includes('[BOUNTY]') && line.includes(offers[0]!.targetName))).toBeTrue();

        // Enforce MAX_ACTIVE_SANDBOX_BOUNTIES limit.
        for (let i = 1; i < MAX_ACTIVE_SANDBOX_BOUNTIES; i++) {
            expect(acceptSandboxBounty(state, { ...offers[0]!, id: `extra-${i}` }).accepted).toBeTrue();
        }
        expect(acceptSandboxBounty(state, { ...offers[0]!, id: 'overflow' }).accepted).toBeFalse();
    });

    it('spawns tracked bounty ship on server entry and pays out on kill or live capture', async () => {
        const gameData = makeMockSandboxGameData();
        const world = new World('sandbox bounty server test');
        world.resources.set(GameDataResource, gameData);
        world.resources.set(SystemIdResource, 'nova:137');
        world.resources.set(PlatformResource, 'node');
        world.addPlugin(TimePlugin);
        world.addPlugin(DeltaPlugin);
        world.addPlugin(MovementPlugin);
        world.addPlugin(PlayerStatePlugin);
        world.addPlugin(DeathPlugin);
        world.addPlugin(SandboxBountyPlugin);

        const state = createInitialPlayerState();
        state.gameMode = 'sandbox';
        state.credits = 10_000;
        state.kills = 2;
        state.currentSystem = 'nova:137';
        state.sandboxBounties = [
            {
                id: 'bounty:kill-test',
                targetName: "Vex 'Ironfang' Korr",
                callsign: 'Ironfang',
                shipId: 'nova:133',
                shipName: 'Outlaw Starbridge',
                systemId: 'nova:137',
                systemName: 'Frontier Reach',
                tier: 2,
                reward: 60_000,
                ratingBonus: 5,
                acceptedDate: 1,
                status: 'active',
            },
            {
                id: 'bounty:capture-test',
                targetName: "Nyx 'Ghostfire' Voss",
                callsign: 'Ghostfire',
                shipId: 'nova:167',
                shipName: 'Pirate Viper',
                systemId: 'nova:137',
                systemName: 'Frontier Reach',
                tier: 3,
                reward: 80_000,
                ratingBonus: 8,
                acceptedDate: 1,
                status: 'active',
            },
        ];

        const player = new Entity('hunter')
            .addComponent(MultiplayerData, { owner: 'peer-1' })
            .addComponent(PlayerStateComponent, state)
            .addComponent(MovementStateComponent, {
                position: new Position(0, 0),
                velocity: new Vector(0, 0),
                rotation: new Angle(0),
                accelerating: 0,
                turning: 0,
                turnBack: false,
            });
        world.entities.set('player-1', player);

        world.step();
        await new Promise(resolve => setTimeout(resolve, 20));
        world.step();

        const spawnedBounties = [...world.entities.entries()].filter(([, e]) =>
            e.components.has(SandboxBountyTargetComponent));
        expect(spawnedBounties.length).toBe(2);

        const killEntry = spawnedBounties.find(([, e]) =>
            e.components.get(SandboxBountyTargetComponent)?.bountyId === 'bounty:kill-test')!;
        const captureEntry = spawnedBounties.find(([, e]) =>
            e.components.get(SandboxBountyTargetComponent)?.bountyId === 'bounty:capture-test')!;

        expect(bountyTargetDisplayLabel(killEntry[1].components.get(SandboxBountyTargetComponent)!))
            .toContain('[BOUNTY]');
        expect(killEntry[1].components.get(ShieldComponent)!.max).toBeGreaterThan(150);
        expect(killEntry[1].components.get(ArmorComponent)!.max).toBeGreaterThan(100);

        // 1. Destroy first bounty target -> awards reward + combat rating + notice.
        killEntry[1].components.set(LastAttackerComponent, 'player-1');
        world.emit(DeathEvent, world.resources.get(TimeResource)!, [killEntry[0]]);
        world.step();

        const afterKill = player.components.get(PlayerStateComponent)!;
        expect(afterKill.credits).toBe(70_000);
        expect(afterKill.kills).toBe(7);
        expect(afterKill.sandboxBounties!.find(b => b.id === 'bounty:kill-test')?.status).toBe('completed');
        expect(player.components.get(BoardingNoticeComponent)?.text).toContain('BOUNTY ELIMINATED');

        // 2. Capture second bounty target -> awards +25% live capture bonus!
        world.emit(BoardingOutcomeEvent, {
            boarder: 'player-1',
            target: captureEntry[0],
            sequence: 1,
            cargo: 0,
            credits: 0,
            capturedShip: 'nova:167',
        });
        world.step();

        const afterCapture = player.components.get(PlayerStateComponent)!;
        const expectedCapturePayout = Math.round(80_000 * BOUNTY_CAPTURE_BONUS_MULTIPLIER);
        expect(afterCapture.credits).toBe(70_000 + expectedCapturePayout);
        expect(afterCapture.kills).toBe(15);
        expect(afterCapture.sandboxBounties!.find(b => b.id === 'bounty:capture-test')?.status).toBe('completed');
        expect(player.components.get(BoardingNoticeComponent)?.text).toContain('CAPTURED ALIVE');
    });
});

describe('Freelancer Sandbox Dynamic Trade Market & Contraband Smuggling', () => {
    it('rotates BOOM/SURPLUS commodity modifiers with date and pays black-market premiums at pirate ports', () => {
        const fedPlanet = { ...getDefaultPlanetData(), id: 'nova:128', name: 'Earth', government: 128 };
        const piratePlanet = { ...getDefaultPlanetData(), id: 'nova:157', name: 'New Tortuga', government: 130 };
        const junk = {
            ...getDefaultJunkData(),
            id: 'nova:128',
            name: 'Kestrel Narcotics',
            lcName: 'Kestrel Narcotics',
            basePrice: 1_500,
            scanMask: 0x1,
            flags: 0x1,
        };
        const baseOffers = [
            { commodity: 'Food', price: 200, priceLevel: 'medium' as const },
            { commodity: 'Industrial', price: 400, priceLevel: 'medium' as const },
            { commodity: 'Medical', price: 600, priceLevel: 'medium' as const },
            { commodity: 'Luxury', price: 900, priceLevel: 'medium' as const },
        ];

        // Story mode leaves base prices completely untouched.
        const storyOffers = applySandboxMarketPricing(baseOffers, {
            gameMode: 'story',
            planet: fedPlanet,
            systemId: 'nova:130',
            gameDate: 10,
        });
        expect(storyOffers.map(o => o.price)).toEqual([200, 400, 600, 900]);
        expect(storyOffers.every(o => o.marketBadge === undefined)).toBeTrue();

        // Sandbox mode applies rotating BOOM and SURPLUS events with explicit badges.
        const day0Events = getSandboxMarketEvents(fedPlanet.id, 'nova:130', 0, baseOffers.map(o => o.commodity));
        const day20Events = getSandboxMarketEvents(fedPlanet.id, 'nova:130', 20, baseOffers.map(o => o.commodity));
        expect(day0Events.some(e => e.kind === 'boom' && e.badge.startsWith('[BOOM +'))).toBeTrue();
        expect(day0Events.some(e => e.kind === 'surplus' && e.badge.startsWith('[SURPLUS -'))).toBeTrue();
        expect(day0Events).not.toEqual(day20Events);

        const sandboxFed = applySandboxMarketPricing(baseOffers, {
            gameMode: 'sandbox',
            planet: fedPlanet,
            systemId: 'nova:130',
            gameDate: 0,
        });
        const boomOffer = sandboxFed.find(o => o.marketBadge?.startsWith('[BOOM'))!;
        const surplusOffer = sandboxFed.find(o => o.marketBadge?.startsWith('[SURPLUS'))!;
        expect(boomOffer).toBeDefined();
        expect(surplusOffer).toBeDefined();
        expect(boomOffer.price).toBeGreaterThan(baseOffers.find(b => b.commodity === boomOffer.commodity)!.price);
        expect(surplusOffer.price).toBeLessThan(baseOffers.find(b => b.commodity === surplusOffer.commodity)!.price);

        const rows = tradeOfferRows(sandboxFed, 0, () => 0);
        expect(rows.commodities).toContain('[BOOM');
        expect(tradeSelectionText(boomOffer)).toContain(boomOffer.marketBadge!);

        // Pirate/anarchic spaceports pay lucrative black-market premiums on contraband.
        expect(isPirateOrAnarchicSpaceport(piratePlanet)).toBeTrue();
        expect(isPirateOrAnarchicSpaceport(fedPlanet)).toBeFalse();
        expect(isContrabandCommodity('Kestrel Narcotics', [junk])).toBeTrue();
        expect(isContrabandCommodity('Food', [junk])).toBeFalse();

        const pirateOffers = applySandboxMarketPricing(
            [{ commodity: 'Kestrel Narcotics', cargoKey: 'Kestrel Narcotics', price: 1_500, canBuy: false, canSell: true }],
            {
                gameMode: 'sandbox',
                planet: piratePlanet,
                systemId: 'nova:157',
                gameDate: 0,
                junkGoods: [junk],
            },
        );
        const narcotics = pirateOffers.find(o => o.commodity === 'Kestrel Narcotics')!;
        expect(narcotics.price).toBeGreaterThanOrEqual(2_250); // >= +50% premium
        expect(narcotics.marketBadge).toMatch(/^\[BLACK MKT \+\d+%\]$/);
    });

    it('triggers lawful patrol cargo scans and resolves bribe, fine, or smuggling enforcement', () => {
        const gameData = makeMockSandboxGameData();
        const world = new World('sandbox smuggling test');
        world.resources.set(GameDataResource, gameData);
        world.resources.set(SystemIdResource, 'nova:130'); // Lawful Federation Sol
        world.resources.set(PlatformResource, 'node');
        const govStore = new GovernmentRelationStore(gameData);
        // Prime cached government data via MockGameData
        (gameData.data.Govt as any).getCached = (id: string) => gameData.data.Govt.map.get(id);
        (gameData.data.System as any).getCached = (id: string) => gameData.data.System.map.get(id);
        world.resources.set(GovernmentRelationResource, govStore);
        const time = { time: 10_000, delta_ms: 16, delta_s: 0.016, frameStart: 10_000 };
        world.resources.set(TimeResource, time as any);
        world.addPlugin(DeltaPlugin);
        world.addPlugin(MovementPlugin);
        world.addPlugin(PlayerStatePlugin);
        world.addPlugin(SandboxEconomyPlugin);

        const patrol = new Entity('fed-patrol')
            .addComponent(MultiplayerData, { owner: 'server' })
            .addComponent(GovtComponent, { id: 128 })
            .addComponent(NpcCombatRoleComponent, 'military')
            .addComponent(TargetComponent, { target: undefined })
            .addComponent(MovementStateComponent, {
                position: new Position(400, 0),
                velocity: new Vector(0, 0),
                rotation: new Angle(0),
                accelerating: 0,
                turning: 0,
                turnBack: false,
            });
        world.entities.set('patrol-1', patrol);

        const state = createInitialPlayerState();
        state.gameMode = 'sandbox';
        state.credits = 20_000;
        state.holds = [{ commodity: 'Contraband Spice', tons: 5, isMissionCargo: false }];
        const smuggler = new Entity('smuggler')
            .addComponent(MultiplayerData, { owner: 'peer-smuggler' })
            .addComponent(PlayerStateComponent, state)
            .addComponent(MovementStateComponent, {
                position: new Position(0, 0),
                velocity: new Vector(0, 0),
                rotation: new Angle(0),
                accelerating: 0,
                turning: 0,
                turnBack: false,
            });
        world.entities.set('player-smuggler', smuggler);

        // 1. Lawful patrol detects contraband and issues scan warning.
        world.step();
        const scan1 = smuggler.components.get(ContrabandScanComponent)!;
        expect(scan1?.active).toBeTrue();
        expect(scan1.patrolUuid).toBe('patrol-1');
        expect(scan1.contrabandTons).toBe(5);
        expect(smuggler.components.get(BoardingNoticeComponent)?.text).toContain('CUSTOMS SCAN');

        // 2. Player bribes patrol on hail -> credits deducted, contraband KEPT!
        const creditsBeforeBribe = smuggler.components.get(PlayerStateComponent)!.credits;
        smuggler.components.set(ContrabandResolutionRequestComponent, {
            action: 'bribe' as const,
            patrolUuid: scan1.patrolUuid,
            sequence: 1,
        });
        world.step();
        expect(smuggler.components.get(ContrabandScanComponent)?.active).toBeFalse();
        expect(smuggler.components.get(PlayerStateComponent)!.credits)
            .toBe(creditsBeforeBribe - scan1.bribeAmount);
        expect(countContrabandTons(smuggler.components.get(PlayerStateComponent)!)).toBe(5);

        // 3. After bribe cooldown expires, next scan -> player pays fine -> contraband confiscated!
        time.time += 60_000;
        world.step();
        const scan2 = smuggler.components.get(ContrabandScanComponent)!;
        expect(scan2.active).toBeTrue();
        smuggler.components.set(ContrabandResolutionRequestComponent, {
            action: 'pay_fine' as const,
            patrolUuid: scan2.patrolUuid,
            sequence: 2,
        });
        world.step();
        expect(smuggler.components.get(ContrabandScanComponent)?.active).toBeFalse();
        expect(countContrabandTons(smuggler.components.get(PlayerStateComponent)!)).toBe(0);

        // 4. Reload contraband and ignore warning past grace window -> legal penalty & patrol attacks!
        smuggler.components.get(PlayerStateComponent)!.holds.push({
            commodity: 'Illegal Munitions',
            tons: 3,
            isMissionCargo: false,
        });
        time.time += 30_000;
        world.step();
        const scan3 = smuggler.components.get(ContrabandScanComponent)!;
        expect(scan3.active).toBeTrue();

        time.time += CONTRABAND_GRACE_WINDOW_MS + 1_000;
        world.step();
        expect(smuggler.components.get(ContrabandScanComponent)?.active).toBeFalse();
        expect(patrol.components.get(TargetComponent)?.target).toBe('player-smuggler');
        expect(smuggler.components.get(PlayerStateComponent)!.legalRecords?.['nova:128']).toBeLessThan(0);
        expect(smuggler.components.get(BoardingNoticeComponent)?.text).toContain('SMUGGLING VIOLATION');
    });
});
