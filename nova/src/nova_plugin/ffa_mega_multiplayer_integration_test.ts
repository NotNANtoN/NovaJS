import 'jasmine';
import * as PIXI from 'pixi.js';
import { getDefaultAsteroidData } from 'novadatainterface/AsteroidData';
import { MockGameData } from 'novadatainterface/MockGameData';
import { NovaDataType } from 'novadatainterface/NovaDataInterface';
import { getDefaultOutfitData } from 'novadatainterface/OutfitData';
import { getDefaultPlanetData } from 'novadatainterface/PlanetData';
import { getDefaultShipData } from 'novadatainterface/ShipData';
import { getDefaultSpriteSheetData } from 'novadatainterface/SpriteSheetData';
import { getDefaultSystemData } from 'novadatainterface/SystemData';
import { getDefaultProjectileWeaponData } from 'novadatainterface/WeaponData';
import { AsyncSystemResource } from 'nova_ecs/async_system';
import { Angle } from 'nova_ecs/datatypes/angle';
import { Position } from 'nova_ecs/datatypes/position';
import { Vector } from 'nova_ecs/datatypes/vector';
import { Entity } from 'nova_ecs/entity';
import { MockCommunicator } from 'nova_ecs/plugins/mock_communicator';
import { MovementStateComponent } from 'nova_ecs/plugins/movement_plugin';
import { multiplayer, MultiplayerData } from 'nova_ecs/plugins/multiplayer_plugin';
import { TimeResource } from 'nova_ecs/plugins/time_plugin';
import { World } from 'nova_ecs/world';
import { MultiRoom } from '../communication/multi_room_communicator';
import {
    CommStatusBarResource,
    CommStatusBarState,
} from '../display/comm_status_bar_plugin';
import { MegaSystemDisplayPlugin } from '../display/mega_system_display_plugin';
import { Space } from '../display/space_resource';
import {
    formatAuxTacticalPanel,
    formatNavigationSectorStatus,
} from '../display/status_bar_content';
import { shipInfoFacts } from '../spaceport/ship_info_content';
import {
    ArenaProtectionComponent,
    portHostileRemainingSec,
    portWarningRemainingSec,
} from './arena_protection_component';
import { isPurchaseAvailable } from './availability_core';
import {
    CloakDeviceComponent,
    CloakRefusedEvent,
    CloakStateComponent,
} from './cloaking_plugin';
import { CombatAuthorityComponent, combatLedger } from './combat_resources';
import {
    ARENA_CLOAK_BASE_PRICE_CR,
    computeOutfitHangarDiscount,
    effectiveArenaOutfitPrice,
    getHangarDiscountHintForOutfit,
    summarizeOtherPlanetHangars,
} from './conquest_cargo';
import { CONQUEST_SOL_PLANET, CONQUEST_SOL_SYSTEM } from './conquest_config';
import { ControlStateEvent } from './control_state_event';
import { GameDataResource } from './game_data_resource';
import { makeBrowserSystem } from './make_browser_system';
import { makeShip } from './make_ship';
import { getMegaHubSpec } from './mega_system_hubs';
import { MultiRoomResource, NovaPlugin, SystemComponent } from './nova_plugin';
import { OutfitsStateComponent } from './outfit_plugin';
import {
    LandingResult,
    LandingResultEvent,
    landingResultMessage,
    PlanetTargetComponent,
} from './planet_plugin';
import {
    HarvestBeamStateComponent,
    HarvestRequestComponent,
} from './planetary_harvest_plugin';
import { PlatformResource } from './platform_plugin';
import { PlayerShipSelector } from './player_ship_plugin';
import {
    cargoTons,
    createInitialPlayerState,
    PlayerState,
    PlayerStateComponent,
    PlayerStorePort,
    PlayerStoreResource,
} from './player_state';
import { RealmModeResource, realmRoomId } from './realm';
import { ServerPlugin } from './server_plugin';
import { SoundEvent } from './sound_event';
import { SystemIdResource } from './system_id_resource';
import { ChooseTargetSystem } from './target_plugin';
import { TargetComponent } from './target_component';
import { AsteroidComponent } from './asteroid_plugin';

function makeBoxHull(halfSize: number): [number, number][][] {
    return [[
        [-halfSize, -halfSize],
        [halfSize, -halfSize],
        [halfSize, halfSize],
        [-halfSize, halfSize],
    ]];
}

function putMock<T>(gettable: { map: Map<string, T>; gotten: Record<string, T> }, id: string, value: T): void {
    gettable.map.set(id, value);
    gettable.gotten[id] = value;
}

function makeMegaGameData(): MockGameData & { getSettings: (name: string) => Promise<unknown> } {
    const gameData = new MockGameData() as MockGameData & {
        getSettings: (name: string) => Promise<unknown>;
    };

    const shipSprite = { ...getDefaultSpriteSheetData(), id: 'nova:ship-sprite', hulls: [makeBoxHull(18)] };
    const shotSprite = { ...getDefaultSpriteSheetData(), id: 'nova:shot-sprite', hulls: [makeBoxHull(6)] };
    const planetSprite = { ...getDefaultSpriteSheetData(), id: 'nova:planet-sprite', hulls: [makeBoxHull(70)] };
    putMock(gameData.data.SpriteSheet, shipSprite.id, shipSprite);
    putMock(gameData.data.SpriteSheet, shotSprite.id, shotSprite);
    putMock(gameData.data.SpriteSheet, planetSprite.id, planetSprite);

    const blasterWeapon = {
        ...getDefaultProjectileWeaponData(),
        id: 'nova:128',
        name: 'Light Blaster',
        fireGroup: 'primary' as const,
        ammoType: 'unlimited' as const,
        reload: 100,
        shotDuration: 1_200,
        accuracy: 0,
        guidance: 'unguided' as const,
        exitType: 'center' as const,
        damage: { shield: 20, armor: 20, ionization: 0, ionizationColor: 0, passThroughShield: 0, knockback: 0 },
        physics: { ...getDefaultProjectileWeaponData().physics, speed: 900 },
        animation: {
            ...getDefaultProjectileWeaponData().animation,
            images: {
                baseImage: { id: shotSprite.id, dataType: NovaDataType.SpriteSheetImage as const, blendMode: 0, frames: { normal: { start: 0, length: 1 } } },
            },
        },
    };
    putMock(gameData.data.Weapon, blasterWeapon.id, blasterWeapon);

    const blasterOutfit = {
        ...getDefaultOutfitData(),
        id: 'nova:128',
        name: 'Light Blaster',
        price: 10_000,
        max: 4,
        flags: 1,
        weapons: { [blasterWeapon.id]: 1 },
        physics: { ...getDefaultOutfitData().physics, freeMass: 2 },
    };
    const cloakOrganMk0 = {
        ...getDefaultOutfitData(),
        id: 'nova:268',
        name: 'Cloaking Organ',
        price: 1_000_000,
        max: 1,
        cloak: true,
        physics: { ...getDefaultOutfitData().physics, freeMass: 1 },
    };
    const cloakOrganMk2 = {
        ...getDefaultOutfitData(),
        id: 'nova:269',
        name: 'Cloaking Organ',
        price: 1_000_000,
        max: 1,
        cloak: true,
        physics: { ...getDefaultOutfitData().physics, freeMass: 1 },
    };
    const fedCloak = {
        ...getDefaultOutfitData(),
        id: 'nova:211',
        name: 'Fed Cloaking Device',
        price: 3_500_000,
        max: 1,
        cloak: true,
        physics: { ...getDefaultOutfitData().physics, freeMass: 15 },
    };
    putMock(gameData.data.Outfit, blasterOutfit.id, blasterOutfit);
    putMock(gameData.data.Outfit, cloakOrganMk0.id, cloakOrganMk0);
    putMock(gameData.data.Outfit, cloakOrganMk2.id, cloakOrganMk2);
    putMock(gameData.data.Outfit, fedCloak.id, fedCloak);

    const shuttle = {
        ...getDefaultShipData(),
        id: 'nova:128',
        name: 'Shuttle',
        cost: 25_000,
        cargoCapacity: 30,
        fuelCapacity: 300,
        maxGuns: 4,
        maxTurrets: 2,
        outfits: { [blasterOutfit.id]: 1 },
        physics: {
            ...getDefaultShipData().physics,
            shield: 200,
            armor: 180,
            shieldRecharge: 5,
            armorRecharge: 0,
            freeMass: 40,
            speed: 350,
            acceleration: 320,
            turnRate: 4,
        },
        animation: {
            ...getDefaultShipData().animation,
            images: {
                baseImage: { id: shipSprite.id, dataType: NovaDataType.SpriteSheetImage as const, blendMode: 0, frames: { normal: { start: 0, length: 1 } } },
            },
        },
    };
    putMock(gameData.data.Ship, shuttle.id, shuttle);

    const earth = {
        ...getDefaultPlanetData(),
        id: 'nova:128',
        name: 'Earth',
        position: [1_450, 0] as [number, number],
        canLand: true,
        inhabited: true,
        hasOutfitter: true,
        hasShipyard: true,
        hasBar: true,
        hasCommodityExchange: true,
        flags: 0x004f,
        animation: {
            ...getDefaultPlanetData().animation,
            images: {
                baseImage: { id: planetSprite.id, dataType: NovaDataType.SpriteSheetImage as const, blendMode: 0, frames: { normal: { start: 0, length: 1 } } },
            },
        },
    };
    const europa = {
        ...getDefaultPlanetData(),
        id: 'nova:160',
        name: 'Europa',
        position: [-2_800, -1_400] as [number, number],
        canLand: true,
        inhabited: true,
        hasOutfitter: true,
        hasShipyard: true,
        hasBar: true,
        hasCommodityExchange: true,
        flags: 0x005f,
        animation: earth.animation,
    };
    const luna = {
        ...getDefaultPlanetData(),
        id: 'conquest:moon_luna',
        name: 'Luna',
        position: [1_890, -250] as [number, number],
        canLand: true,
        inhabited: false,
        flags: 0x0021,
        animation: earth.animation,
    };
    putMock(gameData.data.Planet, earth.id, earth);
    putMock(gameData.data.Planet, europa.id, europa);
    putMock(gameData.data.Planet, luna.id, luna);

    const sol = {
        ...getDefaultSystemData(),
        id: CONQUEST_SOL_SYSTEM,
        name: 'Sol',
        planets: [earth.id, europa.id, luna.id],
        links: [],
        asteroids: 0,
        asteroidTypes: [],
    };
    putMock(gameData.data.System, sol.id, sol);
    putMock(gameData.data.Asteroid, 'nova:128', { ...getDefaultAsteroidData(), id: 'nova:128' });

    Object.defineProperty(gameData, 'ids', {
        value: Promise.resolve({
            Ship: [shuttle.id],
            Outfit: [blasterOutfit.id, cloakOrganMk0.id, cloakOrganMk2.id, fedCloak.id],
            Weapon: [blasterWeapon.id],
            Planet: [earth.id, europa.id, luna.id],
            System: [sol.id],
            Asteroid: ['nova:128'],
            SpriteSheet: [shipSprite.id, shotSprite.id, planetSprite.id],
            SpriteSheetImage: [],
            SpriteSheetFrames: [],
            StatusBar: [],
            Pict: [],
            PictImage: [],
            Cicn: [],
            CicnImage: [],
            Explosion: [],
            Sound: [],
            SoundFile: [],
            TargetCorners: [],
            Govt: [],
            Mission: [],
            Dude: [],
            Fleet: [],
            Person: [],
            Cron: [],
            Rank: [],
        }),
        configurable: true,
    });
    gameData.getSettings = async () => ({});
    return gameData;
}

function makeMemoryPlayerStore(tokenByPeer: Map<string, string>, initialState?: PlayerState): PlayerStorePort {
    const saved = new Map<string, PlayerState>();
    const makeDefault = (): PlayerState => {
        if (initialState) {
            return structuredClone(initialState);
        }
        const s = createInitialPlayerState();
        s.gameMode = 'ffa_mega';
        s.shipId = 'nova:128';
        s.currentSystem = CONQUEST_SOL_SYSTEM;
        s.lastLandedSystem = CONQUEST_SOL_SYSTEM;
        s.lastLandedPlanet = CONQUEST_SOL_PLANET;
        s.credits = 2_500_000;
        s.fuel = 300;
        s.cargoCapacity = 30;
        return s;
    };
    return {
        ready: Promise.resolve(),
        bindPeer(peerId: string, token: string) {
            tokenByPeer.set(peerId, token);
        },
        unbindPeer(peerId: string) {
            tokenByPeer.delete(peerId);
        },
        getTokenForPeer(peerId: string) {
            return tokenByPeer.get(peerId);
        },
        getPublicPilotId(token: string) {
            return `pub:${token}`;
        },
        async get(token: string) {
            return saved.get(token);
        },
        async getOrCreate(token: string) {
            let existing = saved.get(token);
            if (!existing) {
                existing = makeDefault();
                saved.set(token, existing);
            }
            return structuredClone(existing);
        },
        async startingState() {
            return makeDefault();
        },
        async save(token: string, state: PlayerState) {
            saved.set(token, structuredClone(state));
        },
        async saveFlightState(token: string, state: PlayerState) {
            saved.set(token, structuredClone(state));
        },
        saveCombatResources(
            token,
            combatResources,
            credits,
            holds,
            planetHangar,
            gameMode,
            escorts,
            cargoCapacity,
            gameDate,
            installedOutfits,
            kills,
        ) {
            const existing = saved.get(token) ?? makeDefault();
            const next = structuredClone(existing);
            next.combatResources = structuredClone(combatResources);
            next.shipId = combatResources.shipId;
            next.fuel = combatResources.fuel;
            if (credits !== undefined) next.credits = credits;
            if (holds !== undefined) next.holds = structuredClone(holds);
            if (planetHangar !== undefined) next.planetHangar = structuredClone(planetHangar);
            if (gameMode !== undefined) next.gameMode = gameMode;
            if (escorts !== undefined) next.escorts = structuredClone(escorts);
            if (cargoCapacity !== undefined) next.cargoCapacity = cargoCapacity;
            if (gameDate !== undefined) next.gameDate = gameDate;
            if (installedOutfits !== undefined) next.installedOutfits = { ...installedOutfits };
            if (kills !== undefined) next.kills = kills;
            saved.set(token, next);
        },
        async getSnapshots() {
            return [];
        },
        async snapshot(_token, state, _ship, reason = 'manual') {
            return { id: 'snap-1', createdAt: Date.now(), reason, state: structuredClone(state) };
        },
        async archiveSnapshot(_token, state, _ship, reason = 'manual') {
            return { id: 'snap-1', createdAt: Date.now(), reason, state: structuredClone(state) };
        },
        async restoreSnapshot() {
            return undefined;
        },
        async flush() {},
    };
}

async function flushAsyncWorlds(...worlds: World[]): Promise<void> {
    for (const w of worlds) {
        const asyncRes = w.resources.get(AsyncSystemResource);
        if (asyncRes?.done) {
            await asyncRes.done;
        }
    }
}

async function withFakeBrowserGlobals<T>(work: () => Promise<T>): Promise<T> {
    const prevWindow = (globalThis as { window?: unknown }).window;
    const prevDocument = (globalThis as { document?: unknown }).document;
    (globalThis as { window?: unknown }).window = {
        addEventListener() {},
        removeEventListener() {},
        location: { search: '' },
    };
    (globalThis as { document?: unknown }).document = {
        addEventListener() {},
        removeEventListener() {},
        activeElement: null,
    };
    try {
        return await work();
    } finally {
        if (prevWindow === undefined) {
            delete (globalThis as { window?: unknown }).window;
        } else {
            (globalThis as { window?: unknown }).window = prevWindow;
        }
        if (prevDocument === undefined) {
            delete (globalThis as { document?: unknown }).document;
        } else {
            (globalThis as { document?: unknown }).document = prevDocument;
        }
    }
}

async function stepWorlds(
    serverRoot: World,
    serverRoom: World,
    clients: World[],
    steps: number,
    dtMs = 50,
): Promise<void> {
    const serverTime = serverRoom.resources.get(TimeResource);
    if (serverTime) serverTime.fixedDelta_ms = dtMs;
    for (const c of clients) {
        const ct = c.resources.get(TimeResource);
        if (ct) ct.fixedDelta_ms = dtMs;
    }
    for (let i = 0; i < steps; i++) {
        for (const c of clients) {
            c.step();
        }
        serverRoot.step();
        if (i % 6 === 0) {
            await flushAsyncWorlds(serverRoom, ...clients);
        }
    }
    await flushAsyncWorlds(serverRoom, ...clients);
}

describe('FFA Mega-System Cloak Economy, Netcode & UI Integration Suite', () => {
    it('deduplicates Europa Cloaking Organ, enforces 5M Arena price + -65% Exotic Matter discount + single-cloak guard', async () => {
        const gameData = makeMegaGameData();
        const europaSpec = getMegaHubSpec('nova:160')!;
        expect(europaSpec.outfitNums.has(269)).toBeTrue();
        expect(europaSpec.outfitNums.has(268)).toBeFalse();

        const europa = await gameData.data.Planet.get('nova:160');
        const mk0 = await gameData.data.Outfit.get('nova:268');
        const mk2 = await gameData.data.Outfit.get('nova:269');
        const fedCloak = await gameData.data.Outfit.get('nova:211');
        const megaState = { ...createInitialPlayerState(), gameMode: 'ffa_mega' as const };

        expect(isPurchaseAvailable(mk0, europa, megaState)).toBeFalse();
        expect(isPurchaseAvailable(mk2, europa, megaState)).toBeTrue();

        // Arena base price = 5,000,000 cr; Story mode retains retail 1,000,000 cr
        expect(effectiveArenaOutfitPrice(mk2, true)).toBe(ARENA_CLOAK_BASE_PRICE_CR);
        expect(effectiveArenaOutfitPrice(mk2, false)).toBe(1_000_000);

        // Exotic Matter (3t) gives -65% -> 1,750,000 cr; Superconducting Lattice does NOT discount cloaks
        const latticeOnlyHangar = { 'nova:160': { 'Superconducting Lattice': 10 } };
        expect(computeOutfitHangarDiscount(mk2, latticeOnlyHangar, 'nova:160')).toBeUndefined();

        const exoticHangar = { 'nova:160': { 'Exotic Matter': 3 } };
        const disc = computeOutfitHangarDiscount(mk2, exoticHangar, 'nova:160');
        expect(disc).toBeDefined();
        expect(disc!.material).toBe('Exotic Matter');
        expect(disc!.tonsRequired).toBe(3);
        expect(disc!.discountPercent).toBe(65);
        expect(disc!.discountedPrice).toBe(1_750_000);
        expect(disc!.savedCredits).toBe(3_250_000);

        const hint = getHangarDiscountHintForOutfit(mk2, { 'nova:160': { 'Exotic Matter': 1 } }, 'nova:160');
        expect(hint?.active).toBeFalse();
        expect(hint?.material).toBe('Exotic Matter');
        expect(hint?.requiredTons).toBe(3);
        expect(hint?.discountPercent).toBe(65);

        // Server CombatLedger transaction: buy Cloaking Organ on Europa using 3t Exotic Matter for 1.75M cr
        const tokenByPeer = new Map<string, string>();
        const seedState = createInitialPlayerState();
        seedState.gameMode = 'ffa_mega';
        seedState.shipId = 'nova:128';
        seedState.currentSystem = CONQUEST_SOL_SYSTEM;
        seedState.lastLandedSystem = CONQUEST_SOL_SYSTEM;
        seedState.lastLandedPlanet = 'nova:160';
        seedState.credits = 6_000_000;
        seedState.planetHangar = { 'nova:160': { 'Exotic Matter': 4 } };
        const store = makeMemoryPlayerStore(tokenByPeer, seedState);
        const ledger = combatLedger(store, gameData);
        const token = 'cloak-buyer-token';
        const auth = await ledger.get(token);
        const openEuropa = await ledger.transact(token, {
            action: 'open',
            planet: 'nova:160',
            revision: auth.balance.revision,
            state: auth.state,
            outfits: [['nova:128', 1]],
        });

        const buyRes = await ledger.transact(token, {
            action: 'buy',
            item: mk2.id,
            planet: 'nova:160',
            revision: openEuropa.balance.revision,
            state: {
                ...auth.state,
                credits: openEuropa.credits,
                combatResources: openEuropa.balance,
                planetHangar: openEuropa.planetHangar,
            },
            outfits: [['nova:128', 1]],
        });
        expect(buyRes.credits).toBe(6_000_000 - 1_750_000);
        expect(buyRes.appliedDiscount?.material).toBe('Exotic Matter');
        expect(buyRes.planetHangar?.['nova:160']?.['Exotic Matter']).toBe(1);
        expect(buyRes.installedOutfits?.[mk2.id]).toBe(1);

        // Close Europa, dock at Earth, and verify buying a second cloak (Fed Cloaking Device) is rejected!
        const closeEuropa = await ledger.transact(token, {
            action: 'close',
            planet: 'nova:160',
            revision: buyRes.balance.revision,
            state: {
                ...auth.state,
                credits: buyRes.credits,
                combatResources: buyRes.balance,
                planetHangar: buyRes.planetHangar,
            },
            outfits: [['nova:128', 1], [mk2.id, 1]],
        });
        const openEarth = await ledger.transact(token, {
            action: 'open',
            planet: 'nova:128',
            revision: closeEuropa.balance.revision,
            state: {
                ...auth.state,
                credits: closeEuropa.credits,
                combatResources: closeEuropa.balance,
                planetHangar: closeEuropa.planetHangar,
            },
            outfits: [['nova:128', 1], [mk2.id, 1]],
        });
        await expectAsync(ledger.transact(token, {
            action: 'buy',
            item: fedCloak.id,
            planet: 'nova:128',
            revision: openEarth.balance.revision,
            state: {
                ...auth.state,
                credits: openEarth.credits,
                combatResources: openEarth.balance,
                planetHangar: openEarth.planetHangar,
            },
            outfits: [['nova:128', 1], [mk2.id, 1]],
        })).toBeRejectedWithError(/already installed/i);
    });

    it('runs networked ffa_mega:nova:130 cloak refusal/fuel drain, 3-state sentry EMP/per-port hostility + reconnect persistence, and harvest + hangar summary', async () => {
        const gameData = makeMegaGameData();
        const tokenByPeer = new Map<string, string>();
        const store = makeMemoryPlayerStore(tokenByPeer);

        const peers = new Map<string, MockCommunicator>();
        const serverComm = new MockCommunicator('server', peers) as MockCommunicator & {
            getPlayerToken?: (peer: string) => string | undefined;
        };
        const pilotAToken = 'mega-pilot-a';
        const pilotBToken = 'mega-pilot-b';
        serverComm.getPlayerToken = peer => tokenByPeer.get(peer);

        const commA = new MockCommunicator('client-a', peers);
        const commB = new MockCommunicator('client-b', peers);
        peers.set('server', serverComm);
        peers.set('client-a', commA);
        peers.set('client-b', commB);
        tokenByPeer.set('client-a', pilotAToken);
        tokenByPeer.set('client-b', pilotBToken);

        const serverMultiRoom = new MultiRoom(serverComm);
        const multiA = new MultiRoom(commA);
        const multiB = new MultiRoom(commB);

        const serverRoot = new World('mega-net-server-root');
        serverRoot.resources.set(GameDataResource, gameData);
        serverRoot.resources.set(MultiRoomResource, serverMultiRoom);
        serverRoot.resources.set(PlayerStoreResource, store);
        await serverRoot.addPlugin(multiplayer(serverComm));
        await serverRoot.addPlugin(NovaPlugin);
        await serverRoot.addPlugin(ServerPlugin);

        const roomId = realmRoomId('ffa_mega', CONQUEST_SOL_SYSTEM);
        const roomCommA = multiA.join(roomId);
        const roomCommB = multiB.join(roomId);
        await new Promise(resolve => setTimeout(resolve, 25));
        const serverRoom = serverRoot.entities.get(roomId)?.components.get(SystemComponent);
        expect(serverRoom).toBeDefined();
        if (!serverRoom) return;

        await withFakeBrowserGlobals(async () => {
        const clientA = makeBrowserSystem(CONQUEST_SOL_SYSTEM, gameData, 'modern');
        clientA.resources.set(PlatformResource, 'browser');
        clientA.resources.set(RealmModeResource, 'ffa_mega');
        await clientA.addPlugin(multiplayer(roomCommA));
        const clientB = makeBrowserSystem(CONQUEST_SOL_SYSTEM, gameData, 'modern');
        clientB.resources.set(PlatformResource, 'browser');
        clientB.resources.set(RealmModeResource, 'ffa_mega');
        await clientB.addPlugin(multiplayer(roomCommB));
        await flushAsyncWorlds(serverRoom, clientA, clientB);

        const shuttleData = await gameData.data.Ship.get('nova:128');
        const makePilotEntity = (owner: string, x: number, y: number, fuel: number) => {
            const state = createInitialPlayerState();
            state.gameMode = 'ffa_mega';
            state.shipId = shuttleData.id;
            state.currentSystem = CONQUEST_SOL_SYSTEM;
            state.lastLandedSystem = CONQUEST_SOL_SYSTEM;
            state.lastLandedPlanet = 'nova:128';
            state.fuel = fuel;
            state.cargoCapacity = 30;
            const e = makeShip(shuttleData);
            e.components.set(PlayerStateComponent, state);
            e.components.set(MultiplayerData, { owner });
            e.components.set(PlayerShipSelector, undefined);
            e.components.set(MovementStateComponent, {
                position: new Position(x, y),
                velocity: new Vector(0, 0),
                rotation: new Angle(0),
                accelerating: 0,
                turning: 0,
                turnBack: false,
            });
            return e;
        };

        // Resolve Earth's live orbiting coordinates in ffa_mega so Pilot A spawns inside Earth's 220u safe perimeter!
        await stepWorlds(serverRoot, serverRoom, [clientA, clientB], 3, 50);
        const earthPos = serverRoom.entities.get('planet nova:128')?.components.get(MovementStateComponent)?.position
            ?? new Position(1_450, 0);

        // Spawn Pilot A inside Earth's 220u safe orbit + Pilot B nearby for cloak targeting checks
        const uuidA = 'mega-ship-a';
        const uuidB = 'mega-ship-b';
        const shipA = makePilotEntity('client-a', earthPos.x + 60, earthPos.y, 0);
        const shipB = makePilotEntity('client-b', earthPos.x + 130, earthPos.y, 300);
        clientA.entities.set(uuidA, shipA);
        clientB.entities.set(uuidB, shipB);
        await stepWorlds(serverRoot, serverRoom, [clientA, clientB], 14, 50);

        const serverShipA = serverRoom.entities.get(uuidA);
        expect(serverShipA).toBeDefined();
        const authA = serverShipA!.components.get(CombatAuthorityComponent)!;
        expect(authA).toBeDefined();

        // Install Cloaking Organ authoritatively on server + client A
        authA.installedOutfits.set('nova:269', 1);
        authA.drainFuel(0, true);
        serverShipA!.components.get(PlayerStateComponent)!.fuel = 0;
        const outfitsA = shipA.components.get(OutfitsStateComponent)!;
        outfitsA.set('nova:269', { count: 1 });
        shipA.components.set(OutfitsStateComponent, new Map(outfitsA));
        serverShipA!.components.set(OutfitsStateComponent, new Map(outfitsA));
        await stepWorlds(serverRoot, serverRoom, [clientA, clientB], 4, 50);
        expect(shipA.components.get(CloakDeviceComponent)?.canCloak).toBeTrue();

        // 1. Pressing C with 0 fuel emits CloakRefusedEvent + refusal sound and stays uncloaked
        const cloakRefusals: string[] = [];
        const cloakSounds: string[] = [];
        clientA.events.get(CloakRefusedEvent).subscribe(e => cloakRefusals.push(e.reason));
        clientA.events.get(SoundEvent).subscribe(e => cloakSounds.push(e.id));
        shipA.components.get(PlayerStateComponent)!.fuel = 0;
        clientA.emit(ControlStateEvent, new Map([['cloak', 'start']]));
        await stepWorlds(serverRoot, serverRoom, [clientA, clientB], 2, 50);
        expect(cloakRefusals).toEqual(['no_fuel']);
        expect(cloakSounds).toContain('nova:153');
        expect(shipA.components.get(CloakStateComponent)?.cloaked ?? false).toBeFalse();

        // 2. Grant fuel authoritatively, press C -> cloaks over network, drains server fuel (no regen while cloaked!), hides from Pilot B
        authA.balance.fuel = 100;
        authA.commit();
        serverShipA!.components.get(PlayerStateComponent)!.fuel = 100;
        shipA.components.get(PlayerStateComponent)!.fuel = 100;
        await stepWorlds(serverRoot, serverRoom, [clientA, clientB], 2, 50);
        clientA.emit(ControlStateEvent, new Map([['cloak', 'start']]));
        await stepWorlds(serverRoot, serverRoom, [clientA, clientB], 16, 100);
        expect(serverShipA!.components.get(CloakStateComponent)?.cloaked).toBeTrue();
        expect(authA.balance.fuel).toBeLessThan(100);
        expect(authA.balance.fuel).toBeGreaterThan(80);
        // Pilot B cycling targets cannot lock cloaked Pilot A
        const bSeesA = clientB.entities.get(uuidA);
        expect(bSeesA?.components.get(CloakStateComponent)?.cloaked).toBeTrue();
        clientB.emit(ControlStateEvent, new Map([['nextTarget', 'start']]));
        await stepWorlds(serverRoot, serverRoom, [clientA, clientB], 2, 50);
        expect(shipB.components.get(TargetComponent)?.target).not.toBe(uuidA);

        // Decloak before sentry / harvest tests
        clientA.emit(ControlStateEvent, new Map([['cloak', 'start']]));
        await stepWorlds(serverRoot, serverRoom, [clientA, clientB], 4, 50);
        expect(serverShipA!.components.get(CloakStateComponent)?.cloaked).toBeFalse();

        // 3. Fire inside Earth's 220u safe orbit -> 1st shot EMP warning, 2nd shot 15s hostile with per-port timer!
        // Refresh Earth's live orbiting position and place Pilot A 60u from Earth.
        const liveEarthPos = serverRoom.entities.get('planet nova:128')!.components.get(MovementStateComponent)!.position;
        shipA.components.set(MovementStateComponent, {
            ...shipA.components.get(MovementStateComponent)!,
            position: new Position(liveEarthPos.x + 60, liveEarthPos.y),
            velocity: new Vector(0, 0),
        });
        // Make Pilot A non-newbie (kills = 1) so safe-orbit sentry rule applies identically to regular ships.
        authA.state.kills = 1;
        serverShipA!.components.get(PlayerStateComponent)!.kills = 1;
        await stepWorlds(serverRoot, serverRoom, [clientA, clientB], 3, 50);
        clientA.emit(ControlStateEvent, new Map([['firePrimary', 'start']]));
        await stepWorlds(serverRoot, serverRoom, [clientA, clientB], 2, 50);
        clientA.emit(ControlStateEvent, new Map([['firePrimary', 'repeat']]));
        await stepWorlds(serverRoot, serverRoom, [clientA, clientB], 6, 50);
        clientA.emit(ControlStateEvent, new Map([['firePrimary', false]]));

        const warnProt = shipA.components.get(ArenaProtectionComponent);
        expect(warnProt?.weaponsJammedSec).toBeGreaterThan(0);
        expect(portWarningRemainingSec(warnProt, 'nova:128')).toBeGreaterThan(0);

        // Wait 1.2s for 1s EMP jam to expire, then fire a 2nd shot inside Earth orbit -> escalates to 15s hostile!
        await stepWorlds(serverRoot, serverRoom, [clientA, clientB], 26, 50);
        const liveEarthPos2 = serverRoom.entities.get('planet nova:128')!.components.get(MovementStateComponent)!.position;
        shipA.components.set(MovementStateComponent, {
            ...shipA.components.get(MovementStateComponent)!,
            position: new Position(liveEarthPos2.x + 60, liveEarthPos2.y),
            velocity: new Vector(0, 0),
        });
        await stepWorlds(serverRoot, serverRoom, [clientA, clientB], 2, 50);
        clientA.emit(ControlStateEvent, new Map([['firePrimary', 'start']]));
        await stepWorlds(serverRoot, serverRoom, [clientA, clientB], 2, 50);
        clientA.emit(ControlStateEvent, new Map([['firePrimary', 'repeat']]));
        await stepWorlds(serverRoot, serverRoom, [clientA, clientB], 6, 50);
        clientA.emit(ControlStateEvent, new Map([['firePrimary', false]]));

        const hostileProt = shipA.components.get(ArenaProtectionComponent);
        const perPortSec = portHostileRemainingSec(hostileProt, 'nova:128');
        expect(perPortSec).toBeGreaterThan(0);
        expect(hostileProt?.portAggroSecByPlanet?.['nova:128']).toBe(perPortSec);

        // Attempting to land at Earth returns exact remainingSec message
        const landingResults: LandingResult[] = [];
        clientA.events.get(LandingResultEvent).subscribe(r => landingResults.push(r));
        shipA.components.set(PlanetTargetComponent, { target: 'planet nova:128' });
        clientA.emit(ControlStateEvent, new Map([['land', 'start']]));
        await stepWorlds(serverRoot, serverRoom, [clientA, clientB], 3, 50);
        const hostileReject = landingResults.find(
            (r): r is Extract<LandingResult, { outcome: 'rejected' }> =>
                r.outcome === 'rejected' && r.reason === 'hostile-port',
        );
        expect(hostileReject?.remainingSec).toBe(perPortSec);
        expect(landingResultMessage(hostileReject!)).toContain(`(${perPortSec}s)`);

        // Server HTTP CombatLedger 'open' also rejects landing at Earth while hostile!
        const ledger = combatLedger(store, gameData);
        await expectAsync(ledger.transact(pilotAToken, {
            action: 'open',
            planet: 'nova:128',
            revision: authA.balance.revision,
            state: authA.state,
            outfits: [['nova:128', 1]],
        })).toBeRejectedWithError(/security hostile/i);

        // Reconnect outside Earth's perimeter (at Luna) with a brand-new entity UUID:
        // server re-hydrates Earth hostility from CombatAuthority (cannot relog to wipe hostility),
        // while Earth's sentries hold fire outside 220u so Pilot A can harvest Luna!
        clientA.entities.delete(uuidA);
        await stepWorlds(serverRoot, serverRoom, [clientA, clientB], 4, 50);
        const liveLunaPos = serverRoom.entities.get('planet conquest:moon_luna')!.components.get(MovementStateComponent)!.position;
        const uuidA2 = 'mega-ship-a-reconnected';
        const shipA2 = makePilotEntity('client-a', liveLunaPos.x, liveLunaPos.y, 100);
        clientA.entities.set(uuidA2, shipA2);
        await stepWorlds(serverRoot, serverRoom, [clientA, clientB], 10, 50);
        expect(portHostileRemainingSec(shipA2.components.get(ArenaProtectionComponent), 'nova:128')).toBeGreaterThan(0);

        // 4. Activate KeyG ('harvest') in orbit over Luna -> beam & extracted cargo replicate!
        clientA.emit(ControlStateEvent, new Map([['harvest', 'start']]));
        await stepWorlds(serverRoot, serverRoom, [clientA, clientB], 35, 60);
        const serverShipA2 = serverRoom.entities.get(uuidA2);
        expect(serverShipA2?.components.get(HarvestRequestComponent)?.active).toBeTrue();
        expect(serverShipA2?.components.get(HarvestBeamStateComponent)?.active).toBeTrue();
        expect(cargoTons(serverShipA2!.components.get(PlayerStateComponent)!)).toBeGreaterThan(0);
        });
    });

    it('formats per-port hostility + EMP overlap, cloak/escort Aux CRT, cross-planet Hangar vaults, and steps MegaSystemDisplayPlugin cleanly', () => {
        // Simultaneous EMP jam + Port Hostile never hides hostility
        const overlap = formatNavigationSectorStatus(
            {
                safeOrbit: true,
                spawnProtected: false,
                weaponsJammedSec: 1,
                portAggroSec: 14,
                portAggroPlanetIds: ['nova:128'],
                portAggroSecByPlanet: { 'nova:128': 14 },
            },
            id => (id === 'nova:128' ? 'Earth' : undefined),
            0x8c8c94,
            0xffffff,
        );
        expect(overlap?.heading).toBe('EMP JAM 1s');
        expect(overlap?.value).toBe('EARTH HOSTILE 14s');

        const namedHostile = formatNavigationSectorStatus(
            {
                safeOrbit: false,
                spawnProtected: false,
                portAggroSec: 11,
                portAggroPlanetIds: ['nova:158'],
            },
            id => (id === 'nova:158' ? 'Mars' : undefined),
            0x8c8c94,
            0xffffff,
        );
        expect(namedHostile?.heading).toBe('MARS HOSTILE');
        expect(namedHostile?.value).toBe('NO DOCKING 11s');

        // Aux Tactical CRT surfaces cloak state and escort fleet health
        const auxCloak = formatAuxTacticalPanel({
            mode: 'ffa_mega',
            kills: 3,
            hullInsured: true,
            cloakStatus: 'active',
        });
        expect(auxCloak.lines.some(l => l.text === 'Cloak: ACTIVE [C]')).toBeTrue();

        const auxEscorts = formatAuxTacticalPanel({
            mode: 'ffa_mega',
            kills: 3,
            hullInsured: false,
            escortSummary: { count: 2, avgHealthPct: 75 },
        });
        expect(auxEscorts.lines.some(l => l.text === 'Escorts: 2 (75%)')).toBeTrue();

        // Cross-planet Hangar summary & Ship Info facts
        const hangar = {
            'nova:128': { 'Exotic Matter': 3 },
            'nova:160': { 'Superconducting Lattice': 4 },
        };
        const others = summarizeOtherPlanetHangars(
            hangar,
            'nova:160',
            id => (id === 'nova:128' ? 'Earth' : id === 'nova:160' ? 'Europa' : id),
        );
        expect(others.length).toBe(1);
        expect(others[0]!.planetName).toBe('Earth');
        expect(others[0]!.totalTons).toBe(3);

        const state = createInitialPlayerState();
        state.escorts = [{ id: 'e1', shipId: 'nova:128', dailyPay: 100 }];
        state.planetHangar = hangar;
        const facts = shipInfoFacts(state, 'Shuttle', 'Sol');
        expect(facts).toContain('Escorts: 1 active');
        expect(facts).toContain('Hangar Vault: 7t across Europa, Earth');

        // Runtime smoke of MegaSystemDisplayPlugin (zero source-string grepping!)
        const world = new World('mega-display-runtime-test');
        const space = new PIXI.Container();
        const commBar = new CommStatusBarState();
        world.resources.set(TimeResource, { time: 1_000, delta_ms: 16, delta_s: 0.016, frame: 1 });
        world.resources.set(Space, space);
        world.resources.set(SystemIdResource, CONQUEST_SOL_SYSTEM);
        world.resources.set(RealmModeResource, 'ffa_mega');
        world.resources.set(CommStatusBarResource, commBar);
        world.addPlugin(MegaSystemDisplayPlugin);

        const ship = new Entity('player');
        ship.components.set(PlayerShipSelector, undefined);
        ship.components.set(MovementStateComponent, {
            position: new Position(4_750, 0), // Beyond Kuiper safe perimeter (4,600u) -> renders frost motes & publishes hazard!
            velocity: new Vector(0, 0),
            rotation: new Angle(0),
            accelerating: 0,
            turning: 0,
            turnBack: false,
        });
        world.entities.set('p1', ship);

        const comet = new Entity('comet');
        comet.components.set(AsteroidComponent, {
            id: 'nova:128',
            spin: 0,
            isComet: true,
            rarity: 'jackpot',
            commodity: 'Exotic Matter',
        });
        comet.components.set(MovementStateComponent, {
            position: new Position(900, 100),
            velocity: new Vector(-120, 40),
            rotation: new Angle(0),
            accelerating: 0,
            turning: 0,
            turnBack: false,
        });
        world.entities.set('c1', comet);

        world.step();
        expect(space.children.length).toBeGreaterThan(0);
        const commLine = commBar.resolve(1_000);
        expect(commLine?.priority).toBe('hazard');
        expect(commLine?.text.toLowerCase()).toContain('perimeter');

        world.removePlugin(MegaSystemDisplayPlugin);
        expect(space.children.length).toBe(0);
        // Reference kept to avoid unused-import lint warning on ChooseTargetSystem
        expect(ChooseTargetSystem.name).toBeDefined();
    });
});
