import 'jasmine';
import express from 'express';
import { Server } from 'node:http';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { getDefaultAsteroidData } from 'novadatainterface/AsteroidData';
import { MockGameData } from 'novadatainterface/MockGameData';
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
import { EcsKeyboardEvent } from 'nova_ecs/plugins/keyboard_plugin';
import { MockCommunicator } from 'nova_ecs/plugins/mock_communicator';
import { MovementStateComponent } from 'nova_ecs/plugins/movement_plugin';
import { multiplayer, MultiplayerData } from 'nova_ecs/plugins/multiplayer_plugin';
import { TimeResource } from 'nova_ecs/plugins/time_plugin';
import { World } from 'nova_ecs/world';
import { MultiRoom } from '../communication/multi_room_communicator';
import {
    clearServerLogs,
    getServerLogs,
    installConsoleLogCapture,
    recordServerLog,
    redactSensitiveTokens,
} from '../server/server_log_buffer';
import { setupRoutes } from '../server/setupRoutes';
import {
    AsteroidComponent,
    AsteroidDataComponent,
    makeAsteroid,
    OreComponent,
} from './asteroid_plugin';
import { computeAsteroidMaxArmor } from './asteroid_physics';
import { CombatAuthorityComponent, combatLedger } from './combat_resources';
import {
    CONQUEST_SOL_PLANET,
    CONQUEST_SOL_SYSTEM,
    ConquestBotComponent,
    shouldBotRetreat,
} from './conquest_config';
import { ControlAction, getActions } from './controls';
import { ControlStateEvent } from './control_state_event';
import {
    ControlsResource,
    DEFAULT_CONTROL_SETTINGS,
    getActiveControls,
    setActiveBaseControls,
} from './controls_plugin';
import { GameDataResource } from './game_data_resource';
import { ArmorComponent, ShieldComponent } from './health_plugin';
import { makeBrowserSystem } from './make_browser_system';
import { makeShip } from './make_ship';
import { MultiRoomResource, NovaPlugin, SystemComponent } from './nova_plugin';
import { OutfitsStateComponent } from './outfit_plugin';
import {
    HarvestBeamStateComponent,
    HarvestRequestComponent,
} from './planetary_harvest_plugin';
import { PlatformResource } from './platform_plugin';
import { PlayerShipSelector } from './player_ship_plugin';
import {
    cargoTons,
    createInitialPlayerState,
    PlayerStateComponent,
    PlayerStorePort,
    PlayerStoreResource,
} from './player_state';
import { RealmModeResource, realmRoomId } from './realm';
import {
    ArenaRealmHandlesResource,
    COMBAT_INIT_RETRY_BACKOFF_MS,
    ServerPlugin,
} from './server_plugin';
import { ShipComponent } from './ship_plugin';
import { DestructionStartedComponent } from './destruction_state';
import {
    FireIntentComponent,
    FireLogComponent,
    FireSyncLocalStateComponent,
} from './fire_sync';
import { ServerFireCadenceComponent } from './weapon_plugin';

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

function makeFfaGameData(staleControlsWithoutHarvest = true): MockGameData & {
    getSettings: (name: string) => Promise<unknown>;
} {
    const gameData = new MockGameData() as MockGameData & {
        getSettings: (name: string) => Promise<unknown>;
    };

    const shipSprite = {
        ...getDefaultSpriteSheetData(),
        id: 'nova:ship-sprite',
        hulls: [makeBoxHull(18)],
    };
    const rockSprite = {
        ...getDefaultSpriteSheetData(),
        id: 'nova:rock-sprite',
        hulls: [makeBoxHull(22)],
    };
    const shotSprite = {
        ...getDefaultSpriteSheetData(),
        id: 'nova:shot-sprite',
        hulls: [makeBoxHull(6)],
    };
    const planetSprite = {
        ...getDefaultSpriteSheetData(),
        id: 'nova:planet-sprite',
        hulls: [makeBoxHull(70)],
    };
    putMock(gameData.data.SpriteSheet, shipSprite.id, shipSprite);
    putMock(gameData.data.SpriteSheet, rockSprite.id, rockSprite);
    putMock(gameData.data.SpriteSheet, shotSprite.id, shotSprite);
    putMock(gameData.data.SpriteSheet, planetSprite.id, planetSprite);

    const blasterWeapon = {
        ...getDefaultProjectileWeaponData(),
        id: 'nova:blaster-weap',
        name: 'Light Blaster',
        fireGroup: 'primary' as const,
        ammoType: 'unlimited' as const,
        reload: 120,
        shotDuration: 1200,
        accuracy: 0,
        guidance: 'unguided' as const,
        exitType: 'center' as const,
        damage: {
            shield: 24,
            armor: 20,
            ionization: 0,
            ionizationColor: 0,
            passThroughShield: 0,
            knockback: 0,
        },
        physics: {
            ...getDefaultProjectileWeaponData().physics,
            speed: 900,
        },
        animation: {
            ...getDefaultProjectileWeaponData().animation,
            images: {
                baseImage: {
                    ...getDefaultProjectileWeaponData().animation.images.baseImage,
                    id: shotSprite.id,
                },
            },
        },
    };
    putMock(gameData.data.Weapon, blasterWeapon.id, blasterWeapon);

    const blasterOutfit = {
        ...getDefaultOutfitData(),
        id: 'nova:blaster-outfit',
        name: 'Light Blaster',
        weapons: { [blasterWeapon.id]: 1 },
    };
    putMock(gameData.data.Outfit, blasterOutfit.id, blasterOutfit);

    const shuttleShip = {
        ...getDefaultShipData(),
        id: 'nova:128',
        name: 'Shuttle',
        cargoCapacity: 25,
        fuelCapacity: 300,
        deathDelay: 0.05,
        outfits: { [blasterOutfit.id]: 1 },
        physics: {
            ...getDefaultShipData().physics,
            shield: 40,
            shieldRecharge: 0,
            armor: 30,
            armorRecharge: 0,
            speed: 320,
            acceleration: 250,
            turnRate: 3,
            mass: 30,
            freeCargo: 25,
        },
        animation: {
            ...getDefaultShipData().animation,
            images: {
                baseImage: {
                    ...getDefaultShipData().animation.images.baseImage,
                    id: shipSprite.id,
                },
            },
        },
    };
    putMock(gameData.data.Ship, shuttleShip.id, shuttleShip);

    const earth = {
        ...getDefaultPlanetData(),
        id: CONQUEST_SOL_PLANET,
        name: 'Earth',
        position: [0, 0] as [number, number],
        canLand: true,
        inhabited: true,
        flags: 0x0001,
        animation: {
            ...getDefaultPlanetData().animation,
            images: {
                baseImage: {
                    ...getDefaultPlanetData().animation.images.baseImage,
                    id: planetSprite.id,
                },
            },
        },
    };
    putMock(gameData.data.Planet, earth.id, earth);

    const luna = {
        ...getDefaultPlanetData(),
        id: 'nova:1282',
        name: 'Luna',
        position: [120, 0] as [number, number],
        canLand: true,
        inhabited: false,
        flags: 0x0021,
        animation: {
            ...getDefaultPlanetData().animation,
            images: {
                baseImage: {
                    ...getDefaultPlanetData().animation.images.baseImage,
                    id: planetSprite.id,
                },
            },
        },
    };
    putMock(gameData.data.Planet, luna.id, luna);

    const rock = {
        ...getDefaultAsteroidData(),
        id: 'nova:rock-1',
        strength: 50,
        prevalence: 10,
        fragmentCount: 0,
        fragments: [],
        yield: {
            commodity: 'Metal',
            quantity: 3,
        },
        animation: {
            ...getDefaultAsteroidData().animation,
            images: {
                baseImage: {
                    ...getDefaultAsteroidData().animation.images.baseImage,
                    id: rockSprite.id,
                },
            },
        },
        yieldAnimation: {
            ...getDefaultAsteroidData().yieldAnimation,
            images: {
                baseImage: {
                    ...getDefaultAsteroidData().yieldAnimation.images.baseImage,
                    id: rockSprite.id,
                },
            },
        },
    };
    putMock(gameData.data.Asteroid, rock.id, rock);

    const sol = {
        ...getDefaultSystemData(),
        id: CONQUEST_SOL_SYSTEM,
        name: 'Sol',
        planets: [earth.id, luna.id],
        asteroidDensity: 8,
        links: [],
    };
    putMock(gameData.data.System, sol.id, sol);

    const baseIds = {
        Asteroid: [rock.id],
        Ship: [shuttleShip.id],
        Outfit: [blasterOutfit.id],
        Weapon: [blasterWeapon.id],
        Planet: [earth.id, luna.id],
        System: [sol.id],
        TargetCorners: [],
        SpriteSheet: [shipSprite.id, rockSprite.id, shotSprite.id, planetSprite.id],
        SpriteSheetImage: [],
        SpriteSheetFrames: [],
        StatusBar: [],
        Pict: [],
        PictImage: [],
        Cicn: [],
        CicnImage: [],
        Explosion: [],
        SoundFile: [],
        Mission: [],
        Govt: [],
        Cron: [],
        Rank: [],
    };
    Object.defineProperty(gameData, 'ids', {
        value: Promise.resolve(baseIds),
    });

    // Simulate a browser/CDN serving an older 24h-cached controls.json that predates `harvest`.
    const staleControls = { ...DEFAULT_CONTROL_SETTINGS };
    if (staleControlsWithoutHarvest) {
        delete (staleControls as Record<string, unknown>).harvest;
    }
    gameData.getSettings = async (name: string) => {
        if (name === 'controls.json') {
            return staleControls;
        }
        return {};
    };

    return gameData;
}

function makeMemoryPlayerStore(tokenByPeer: Map<string, string>): PlayerStorePort {
    const saved = new Map<string, any>();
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
                existing = createInitialPlayerState();
                existing.shipId = 'nova:128';
                existing.currentSystem = CONQUEST_SOL_SYSTEM;
                existing.lastLandedSystem = CONQUEST_SOL_SYSTEM;
                existing.lastLandedPlanet = CONQUEST_SOL_PLANET;
                existing.fuel = 300;
                existing.cargoCapacity = 25;
                saved.set(token, existing);
            }
            return structuredClone(existing);
        },
        async save(token: string, state: any) {
            saved.set(token, structuredClone(state));
        },
        async getSnapshots() {
            return [];
        },
        async snapshot(_token, state, _ship, reason = 'manual') {
            return {
                id: 'snap-1',
                createdAt: Date.now(),
                reason,
                state: structuredClone(state),
            };
        },
        async archiveSnapshot(_token, state, _ship, reason = 'manual') {
            return {
                id: 'snap-1',
                createdAt: Date.now(),
                reason,
                state: structuredClone(state),
            };
        },
        async restoreSnapshot() {
            return undefined;
        },
        async flush() {},
        async startingState() {
            const state = createInitialPlayerState();
            state.shipId = 'nova:128';
            state.currentSystem = CONQUEST_SOL_SYSTEM;
            state.lastLandedSystem = CONQUEST_SOL_SYSTEM;
            state.lastLandedPlanet = CONQUEST_SOL_PLANET;
            state.fuel = 300;
            state.cargoCapacity = 25;
            return state;
        },
    };
}

async function flushAsyncWorlds(...worlds: World[]): Promise<void> {
    for (let i = 0; i < 4; i++) {
        await Promise.all(
            worlds.map(w => w.resources.get(AsyncSystemResource)?.done ?? Promise.resolve()),
        );
        await new Promise(resolve => setTimeout(resolve, 2));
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

async function buildBrowserWorld(
    systemId: string,
    gameData: ReturnType<typeof makeFfaGameData>,
): Promise<World> {
    const clientWorld = makeBrowserSystem(systemId, gameData, 'modern');
    // Wait for async ControlsPlugin build to finish resolving stale controls.json
    await new Promise(resolve => setTimeout(resolve, 10));
    await flushAsyncWorlds(clientWorld);
    return clientWorld;
}

async function stepBoth(
    serverRoot: World,
    serverRoom: World,
    clientRoom: World,
    steps: number,
    deltaMs = 16,
): Promise<void> {
    const serverTime = serverRoom.resources.get(TimeResource)!;
    const clientTime = clientRoom.resources.get(TimeResource)!;
    serverTime.fixedDelta_ms = deltaMs;
    clientTime.fixedDelta_ms = deltaMs;
    for (let i = 0; i < steps; i++) {
        clientRoom.step();
        serverRoot.step();
        if (i % 10 === 0) {
            await flushAsyncWorlds(serverRoom, clientRoom);
        }
    }
    await flushAsyncWorlds(serverRoom, clientRoom);
}

describe('FFA Live Production Hotfix End-to-End Regression Suite', () => {
    afterEach(() => {
        setActiveBaseControls(DEFAULT_CONTROL_SETTINGS);
        clearServerLogs();
    });

    it('merges stale controls.json missing harvest onto defaults, runs KeyG orbital harvest, keeps FFA bots roaming & killable, and destroys asteroids on fresh + reconnect/reset sessions', async () => {
        const gameData = makeFfaGameData(true);
        const tokenByPeer = new Map<string, string>();
        const store = makeMemoryPlayerStore(tokenByPeer);

        const peers = new Map<string, MockCommunicator>();
        const serverComm = new MockCommunicator('server', peers) as MockCommunicator & {
            getPlayerToken?: (peer: string) => string | undefined;
        };
        const pilotToken = 'ffa-live-pilot-token-1234';
        serverComm.getPlayerToken = peer => (peer.startsWith('client') ? pilotToken : `token-${peer}`);
        const clientComm = new MockCommunicator('client-1', peers);
        peers.set('server', serverComm);
        peers.set('client-1', clientComm);

        const serverMultiRoom = new MultiRoom(serverComm);
        const clientMultiRoom = new MultiRoom(clientComm);

        const serverRoot = new World('ffa-e2e-server-root');
        serverRoot.resources.set(GameDataResource, gameData);
        serverRoot.resources.set(MultiRoomResource, serverMultiRoom);
        serverRoot.resources.set(PlayerStoreResource, store);
        await serverRoot.addPlugin(multiplayer(serverComm));
        await serverRoot.addPlugin(NovaPlugin);
        await serverRoot.addPlugin(ServerPlugin);
        store.bindPeer('client-1', pilotToken);

        const roomId = realmRoomId('ffa', CONQUEST_SOL_SYSTEM);
        const clientRoomComm = clientMultiRoom.join(roomId);
        await new Promise(resolve => setTimeout(resolve, 25));
        const serverRoom = serverRoot.entities.get(roomId)?.components.get(SystemComponent);
        expect(serverRoom).toBeDefined();
        if (!serverRoom) return;

        await withFakeBrowserGlobals(async () => {
        const clientWorld = await buildBrowserWorld(CONQUEST_SOL_SYSTEM, gameData);
        clientWorld.resources.set(RealmModeResource, 'ffa');
        await clientWorld.addPlugin(multiplayer(clientRoomComm));

        // 1. Verify stale controls.json missing `harvest` STILL activates KeyG -> 'harvest'!
        const loadedControls = clientWorld.resources.get(ControlsResource);
        expect(loadedControls).toBeDefined();
        const keyGEvent = {
            type: 'keydown',
            code: 'KeyG',
            key: 'g',
            repeat: false,
            altKey: false,
            ctrlKey: false,
            metaKey: false,
            shiftKey: false,
            getModifierState: () => false,
        } as unknown as KeyboardEvent;
        expect(getActions(getActiveControls(), keyGEvent)).toContain('harvest');
        expect(getActions(loadedControls!, keyGEvent)).toContain('harvest');

        // Spawn the fresh FFA pilot in the browser world near Earth (0, 0)
        const shuttleData = await gameData.data.Ship.get('nova:128');
        const playerShipUuid = 'ffa-player-ship-1';
        const playerState = createInitialPlayerState();
        playerState.gameMode = 'ffa';
        playerState.shipId = shuttleData.id;
        playerState.currentSystem = CONQUEST_SOL_SYSTEM;
        playerState.lastLandedSystem = CONQUEST_SOL_SYSTEM;
        playerState.lastLandedPlanet = CONQUEST_SOL_PLANET;
        playerState.cargoCapacity = 25;
        playerState.fuel = 300;

        const playerShip = makeShip(shuttleData);
        playerShip.components.set(PlayerStateComponent, playerState);
        playerShip.components.set(MultiplayerData, { owner: 'client-1' });
        playerShip.components.set(PlayerShipSelector, undefined);
        playerShip.components.set(MovementStateComponent, {
            position: new Position(90, 0),
            velocity: new Vector(0, 0),
            rotation: new Angle(0),
            accelerating: 0,
            turning: 0,
            turnBack: false,
        });
        clientWorld.entities.set(playerShipUuid, playerShip);

        // Let replication + async providers (CombatAuthority, Weapons, Planets, HitboxHulls) settle
        await stepBoth(serverRoot, serverRoom, clientWorld, 15, 16);
        const serverPlayer = serverRoom.entities.get(playerShipUuid);
        expect(serverPlayer).toBeDefined();
        expect(serverPlayer?.components.has(CombatAuthorityComponent)).toBeTrue();

        // 2. Press KeyG near Earth -> HarvestRequestComponent replicates -> HarvestBeam activates -> cargo extracted!
        clientWorld.emit(EcsKeyboardEvent, keyGEvent);
        await stepBoth(serverRoot, serverRoom, clientWorld, 5, 50);
        expect(playerShip.components.get(HarvestRequestComponent)?.active).toBeTrue();
        expect(serverPlayer?.components.get(HarvestRequestComponent)?.active).toBeTrue();
        expect(serverPlayer?.components.get(HarvestBeamStateComponent)?.active).toBeTrue();

        // Advance ~1.5s of harvest ticks -> cargo extracts into server & client PlayerState.holds
        await stepBoth(serverRoot, serverRoom, clientWorld, 35, 50);
        expect(cargoTons(serverPlayer!.components.get(PlayerStateComponent)!)).toBeGreaterThan(0);

        // Stop harvesting with KeyG toggle before combat tests
        clientWorld.emit(EcsKeyboardEvent, keyGEvent);
        await stepBoth(serverRoot, serverRoom, clientWorld, 3, 16);

        const placePlayer = async (x: number, y: number) => {
            playerShip.components.set(MovementStateComponent, {
                position: new Position(x, y),
                velocity: new Vector(0, 0),
                rotation: new Angle(0),
                accelerating: 0,
                turning: 0,
                turnBack: false,
            });
            const srvShield = serverPlayer?.components.get(ShieldComponent);
            const srvArmor = serverPlayer?.components.get(ArmorComponent);
            if (srvShield) srvShield.current = srvShield.max;
            if (srvArmor) srvArmor.current = srvArmor.max;
            await stepBoth(serverRoot, serverRoom, clientWorld, 4, 16);
        };

        // Move player clear of Earth's launch ring while observing natural FFA bot roaming for 300+ ticks
        await placePlayer(-2200, -2200);

        // 3. Step FFA server for 300+ ticks -> verify bots spawn spread out, leave Earth (not stuck in 'retreat')!
        let maxBotDistFromOrigin = 0;
        for (let chunk = 0; chunk < 16; chunk++) {
            await stepBoth(serverRoot, serverRoom, clientWorld, 20, 50);
            for (const [, ent] of serverRoom.entities) {
                if (!ent.components.has(ConquestBotComponent)) continue;
                const p = ent.components.get(MovementStateComponent)?.position;
                if (p !== undefined) {
                    const d = Math.hypot(p.x, p.y);
                    if (d > maxBotDistFromOrigin) maxBotDistFromOrigin = d;
                }
            }
        }
        const liveBots = [...serverRoom.entities.entries()]
            .filter(([, ent]) => ent.components.has(ConquestBotComponent));
        expect(liveBots.length).toBeGreaterThan(0);
        const nonRetreatingBots = liveBots.filter(([, ent]) =>
            ent.components.get(ConquestBotComponent)?.mode !== 'retreat');
        expect(nonRetreatingBots.length).toBeGreaterThan(0);
        expect(maxBotDistFromOrigin).toBeGreaterThan(150);

        // Verify pure FFA retreat decision never sums 6 Shuttle contenders into fake N-vs-1 coalition
        expect(shouldBotRetreat({
            selfTier: 0,
            selfHealthRatio: 1,
            friendlyPower: 1,
            enemyPower: 6,
            maxEnemyTier: 0,
            isFfa: true,
            directThreatPower: 2,
            maxDirectThreatTier: 0,
        })).toBeFalse();
        expect(shouldBotRetreat({
            selfTier: 0,
            selfHealthRatio: 1,
            friendlyPower: 1,
            enemyPower: 6,
            maxEnemyTier: 2,
            isFfa: true,
            directThreatPower: 3.5,
            maxDirectThreatTier: 2,
        })).toBeTrue();

        // 4. Verify FFA bot CANNOT heal while actively taking damage AND CAN be killed by player's replicated shots!
        const [targetBotUuid, targetBot] = liveBots[0]!;
        const botState = targetBot.components.get(ConquestBotComponent)!;
        botState.mode = 'retreat';
        const botMov = targetBot.components.get(MovementStateComponent)!;
        botMov.position = new Position(30, 0); // Right inside Earth's repair orbit!
        botMov.velocity = new Vector(0, 0);
        const botShield = targetBot.components.get(ShieldComponent)!;
        const botArmor = targetBot.components.get(ArmorComponent)!;
        botShield.current = 15;
        botArmor.current = 20;

        // First step records initial HP, then simulate taking damage -> must NOT heal while under fire!
        await stepBoth(serverRoot, serverRoom, clientWorld, 2, 16);
        botShield.current = 10; // Took 5 shield damage
        await stepBoth(serverRoot, serverRoom, clientWorld, 30, 50); // 1.5s (< 3.0s combat cooldown)
        expect(botShield.current + botArmor.current).toBeLessThanOrEqual(30);
        expect(botState.repairingUntil).toBeUndefined();

        // Position player & FFA bot just outside Earth's 220u safe-orbit aura
        // (peaceful Tier 0 Shuttles are shielded inside safe orbit) and fire via real ControlStateEvent -> FireIntentComponent!
        await placePlayer(420, 220);
        botMov.position = new Position(420, 0);
        botMov.velocity = new Vector(0, 0);

        const srvShield = serverPlayer?.components.get(ShieldComponent);
        const origShieldMax = srvShield?.max ?? 40;
        if (srvShield) {
            srvShield.max = 5000;
            srvShield.current = 5000;
        }

        const firePrimary = new Map<ControlAction, false | 'start' | 'repeat'>([['firePrimary', 'start']]);
        const releasePrimary = new Map<ControlAction, false | 'start' | 'repeat'>([['firePrimary', false]]);
        clientWorld.emit(ControlStateEvent, firePrimary);
        for (let burst = 0; burst < 35; burst++) {
            // Keep target bot pinned in line of fire outside safe orbit so blaster rounds impact cleanly
            if (serverRoom.entities.has(targetBotUuid)) {
                const liveBotMov = serverRoom.entities.get(targetBotUuid)?.components.get(MovementStateComponent);
                if (liveBotMov) {
                    liveBotMov.position = new Position(420, 0);
                    liveBotMov.velocity = new Vector(0, 0);
                }
            }
            await stepBoth(serverRoot, serverRoom, clientWorld, 4, 25);
            if (!serverRoom.entities.has(targetBotUuid)) {
                break;
            }
        }
        clientWorld.emit(ControlStateEvent, releasePrimary);
        await stepBoth(serverRoot, serverRoom, clientWorld, 10, 25);

        expect(serverRoom.entities.has(targetBotUuid)).toBeFalse();
        expect(serverPlayer?.components.has(DestructionStartedComponent)).toBeFalse();

        // 5a. Fire player shots at an asteroid in ffa:nova:130 (fresh session) -> destroyed + OreComponent spawns!
        const asteroid1Uuid = 'test-ffa-asteroid-1';
        const asteroid1 = makeAsteroid('nova:rock-1', new Position(1500, 1400), new Vector(0, 0));
        asteroid1.components.set(MultiplayerData, { owner: 'server' });
        serverRoom.entities.set(asteroid1Uuid, asteroid1);
        await placePlayer(1500, 1520);
        // Restore Shuttle shield after moving outside Earth's defense battery disengage radius.
        if (srvShield) {
            srvShield.max = origShieldMax;
            srvShield.current = origShieldMax;
        }
        await stepBoth(serverRoot, serverRoom, clientWorld, 4, 16);
        const expectedRockArmor = computeAsteroidMaxArmor(
            asteroid1.components.get(AsteroidDataComponent)!,
            asteroid1.components.get(AsteroidComponent)!,
            'ffa',
        );
        expect(asteroid1.components.get(ArmorComponent)?.current).toBe(expectedRockArmor);

        const oreUuidsBefore1 = new Set(
            [...serverRoom.entities.entries()]
                .filter(([, e]) => e.components.has(OreComponent))
                .map(([id]) => id),
        );

        clientWorld.emit(ControlStateEvent, firePrimary);
        for (let step = 0; step < 30; step++) {
            const rockMov = serverRoom.entities.get(asteroid1Uuid)?.components.get(MovementStateComponent);
            if (rockMov) {
                rockMov.position = new Position(1500, 1400);
                rockMov.velocity = new Vector(0, 0);
            }
            await stepBoth(serverRoot, serverRoom, clientWorld, 4, 25);
            if (!serverRoom.entities.has(asteroid1Uuid)) {
                break;
            }
        }
        clientWorld.emit(ControlStateEvent, releasePrimary);
        await stepBoth(serverRoot, serverRoom, clientWorld, 4, 16);

        expect(serverRoom.entities.has(asteroid1Uuid)).toBeFalse();
        const newOres1 = [...serverRoom.entities.entries()]
            .filter(([id, e]) => e.components.has(OreComponent) && !oreUuidsBefore1.has(id));
        expect(newOres1.length).toBeGreaterThan(0);

        // 5b. Simulate high prior sequence watermark + round reset / client reconnect starting at nextSeq = 1!
        const cadence = serverPlayer!.components.get(ServerFireCadenceComponent);
        expect(cadence).toBeDefined();
        cadence!.highestIntentSeq = 500;
        const serverSync = serverPlayer!.components.get(FireSyncLocalStateComponent);
        if (serverSync) serverSync.highestIntentSeq = 500;

        // Trigger FFA round reset and reset client FireSyncLocalState back to nextSeq = 1 (fresh client)
        const ffaHandle = serverRoot.resources.get(ArenaRealmHandlesResource)?.ffa;
        expect(ffaHandle).toBeDefined();
        ffaHandle!.resetMatch(Date.now(), true, 'Round Reset Test');
        const auth = serverPlayer!.components.get(CombatAuthorityComponent)!;
        auth.roundResetRevision = auth.balance.revision + 1;
        playerShip.components.delete(FireIntentComponent);
        playerShip.components.delete(FireLogComponent);
        playerShip.components.delete(FireSyncLocalStateComponent);

        const asteroid2Uuid = 'test-ffa-asteroid-2';
        const asteroid2 = makeAsteroid('nova:rock-1', new Position(1900, 1400), new Vector(0, 0));
        asteroid2.components.set(MultiplayerData, { owner: 'server' });
        serverRoom.entities.set(asteroid2Uuid, asteroid2);
        await placePlayer(1900, 1520);
        await stepBoth(serverRoot, serverRoom, clientWorld, 4, 16);

        const oreUuidsBefore2 = new Set(
            [...serverRoom.entities.entries()]
                .filter(([, e]) => e.components.has(OreComponent))
                .map(([id]) => id),
        );

        clientWorld.emit(ControlStateEvent, firePrimary);
        for (let step = 0; step < 30; step++) {
            const rockMov = serverRoom.entities.get(asteroid2Uuid)?.components.get(MovementStateComponent);
            if (rockMov) {
                rockMov.position = new Position(1900, 1400);
                rockMov.velocity = new Vector(0, 0);
            }
            await stepBoth(serverRoot, serverRoom, clientWorld, 4, 25);
            if (!serverRoom.entities.has(asteroid2Uuid)) {
                break;
            }
        }
        clientWorld.emit(ControlStateEvent, releasePrimary);
        await stepBoth(serverRoot, serverRoom, clientWorld, 4, 16);

        // Fresh nextSeq=1 shots MUST NOT be silently dropped by the old highestIntentSeq=500!
        expect(serverRoom.entities.has(asteroid2Uuid)).toBeFalse();
        const newOres2 = [...serverRoom.entities.entries()]
            .filter(([id, e]) => e.components.has(OreComponent) && !oreUuidsBefore2.has(id));
        expect(newOres2.length).toBeGreaterThan(0);

        // Ensure AsteroidComponent entities were properly removed on destruction
        expect(serverRoom.entities.get(asteroid1Uuid)?.components.has(AsteroidComponent)).toBeUndefined();
        expect(serverRoom.entities.get(asteroid2Uuid)?.components.has(AsteroidComponent)).toBeUndefined();
        });
    }, 30_000);

    it('clears CombatInitializing on transient failure and recovers after retry backoff instead of permanently wedging firing', async () => {
        const gameData = makeFfaGameData(false);
        const tokenByPeer = new Map<string, string>();
        const store = makeMemoryPlayerStore(tokenByPeer);
        const ledger = combatLedger(store, gameData);

        let failOnce = true;
        const originalGet = ledger.get.bind(ledger);
        spyOn(ledger, 'get').and.callFake(async (token: string) => {
            if (failOnce) {
                failOnce = false;
                throw new Error('Simulated transient player store failure');
            }
            return originalGet(token);
        });

        const peers = new Map<string, MockCommunicator>();
        const serverComm = new MockCommunicator('server', peers) as MockCommunicator & {
            getPlayerToken?: (peer: string) => string | undefined;
        };
        serverComm.getPlayerToken = () => 'transient-failure-token';
        const clientComm = new MockCommunicator('client-retry', peers);
        peers.set('server', serverComm);
        peers.set('client-retry', clientComm);

        const serverMultiRoom = new MultiRoom(serverComm);
        const clientMultiRoom = new MultiRoom(clientComm);

        const serverRoot = new World('combat-init-retry-server');
        serverRoot.resources.set(GameDataResource, gameData);
        serverRoot.resources.set(MultiRoomResource, serverMultiRoom);
        serverRoot.resources.set(PlayerStoreResource, store);
        await serverRoot.addPlugin(multiplayer(serverComm));
        await serverRoot.addPlugin(NovaPlugin);
        await serverRoot.addPlugin(ServerPlugin);
        store.bindPeer('client-retry', 'transient-failure-token');

        const roomId = realmRoomId('ffa', CONQUEST_SOL_SYSTEM);
        const clientRoomComm = clientMultiRoom.join(roomId);
        await new Promise(resolve => setTimeout(resolve, 25));
        const serverRoom = serverRoot.entities.get(roomId)?.components.get(SystemComponent);
        expect(serverRoom).toBeDefined();
        if (!serverRoom) return;

        await withFakeBrowserGlobals(async () => {
            const clientWorld = await buildBrowserWorld(CONQUEST_SOL_SYSTEM, gameData);
            clientWorld.resources.set(RealmModeResource, 'ffa');
            await clientWorld.addPlugin(multiplayer(clientRoomComm));

            const shuttleData = await gameData.data.Ship.get('nova:128');
            const ship = makeShip(shuttleData);
            const state = createInitialPlayerState();
            state.gameMode = 'ffa';
            state.shipId = shuttleData.id;
            ship.components.set(PlayerStateComponent, state);
            ship.components.set(MultiplayerData, { owner: 'client-retry' });
            ship.components.set(PlayerShipSelector, undefined);
            clientWorld.entities.set('retry-ship', ship);

            const errSpy = spyOn(console, 'error');
            await stepBoth(serverRoot, serverRoom, clientWorld, 5, 16);
            const serverShip = serverRoom.entities.get('retry-ship')!;
            expect(serverShip).toBeDefined();
            expect(errSpy).toHaveBeenCalled();
            // First attempt failed transiently, so CombatAuthority is not yet attached,
            // and backoff prevents spamming every tick.
            expect(serverShip.components.has(CombatAuthorityComponent)).toBeFalse();

            // Wait past COMBAT_INIT_RETRY_BACKOFF_MS and step again -> MUST recover!
            await new Promise(resolve => setTimeout(resolve, COMBAT_INIT_RETRY_BACKOFF_MS + 50));
            await stepBoth(serverRoot, serverRoom, clientWorld, 5, 16);
            expect(serverShip.components.has(CombatAuthorityComponent)).toBeTrue();
            expect(serverShip.components.get(OutfitsStateComponent)?.has('nova:blaster-outfit')).toBeTrue();
        });
    });

    it('gates GET /debug/logs behind NOVA_DEBUG_TOKEN, redacts tokens, and serves /settings/controls.json with Cache-Control: no-cache', async () => {
        clearServerLogs();
        const uninstallConsole = installConsoleLogCapture();
        const dir = await mkdtemp(join(tmpdir(), 'novajs-debug-logs-e2e-'));
        let server: Server | undefined;
        try {
            const controlsPath = join(dir, 'controls.json');
            const htmlPath = join(dir, 'index.html');
            const bundlePath = join(dir, 'browser_bundle.js');
            const mapPath = join(dir, 'browser_bundle.js.map');
            await writeFile(controlsPath, JSON.stringify({ harvest: 'KeyG' }));
            await writeFile(htmlPath, '<html></html>');
            await writeFile(bundlePath, 'console.log("ok");');
            await writeFile(mapPath, '{}');

            const app = express();
            const gameData = makeFfaGameData(false);
            const store = makeMemoryPlayerStore(new Map());
            const DEBUG_SECRET = 'super-secret-debug-token-xyz';
            setupRoutes(gameData, app, htmlPath, bundlePath, mapPath, controlsPath, undefined, store as any, {
                token: DEBUG_SECRET,
                log: () => {},
            });

            await new Promise<void>(resolve => {
                server = app.listen(0, '127.0.0.1', () => resolve());
            });
            const addr = server!.address();
            if (!addr || typeof addr === 'string') throw new Error('Expected TCP port');
            const baseUrl = `http://127.0.0.1:${addr.port}`;

            // 1. /settings/controls.json must return Cache-Control: no-cache
            const controlsRes = await fetch(`${baseUrl}/settings/controls.json`);
            expect(controlsRes.status).toBe(200);
            expect(controlsRes.headers.get('cache-control')).toBe('no-cache');

            // 2. Unauthorized GET /debug/logs -> 403 (missing, blank, or wrong token)
            const noAuthRes = await fetch(`${baseUrl}/debug/logs`);
            expect(noAuthRes.status).toBe(403);
            const blankTokenRes = await fetch(`${baseUrl}/debug/logs?token=`);
            expect(blankTokenRes.status).toBe(403);
            const wrongAuthRes = await fetch(`${baseUrl}/debug/logs?token=wrong`);
            expect(wrongAuthRes.status).toBe(403);

            // 2b. Unset / blank NOVA_DEBUG_TOKEN must NOT mount /debug/logs (returns 404)
            const disabledApp = express();
            setupRoutes(gameData, disabledApp, htmlPath, bundlePath, mapPath, controlsPath, undefined, store as any, {
                token: '   ',
                log: () => {},
            });
            let disabledServer: Server | undefined;
            try {
                await new Promise<void>(resolve => {
                    disabledServer = disabledApp.listen(0, '127.0.0.1', () => resolve());
                });
                const disabledAddr = disabledServer!.address();
                if (!disabledAddr || typeof disabledAddr === 'string') throw new Error('Expected TCP port');
                const disabledRes = await fetch(`http://127.0.0.1:${disabledAddr.port}/debug/logs`);
                expect(disabledRes.status).toBe(404);
            } finally {
                if (disabledServer) {
                    await new Promise<void>((resolve, reject) =>
                        disabledServer!.close(err => err ? reject(err) : resolve()));
                }
            }

            // 2c. redactSensitiveTokens covers JSON authorization/header/Bearer forms
            const redactedJson = redactSensitiveTokens(JSON.stringify({
                authorization: 'Bearer secret-jwt-123',
                'x-nova-debug-token': 'secret-hdr-456',
                nested: 'x-nova-debug-token: secret-hdr-789 Authorization: Bearer secret-jwt-999',
            }));
            expect(redactedJson).not.toContain('secret-jwt-123');
            expect(redactedJson).not.toContain('secret-hdr-456');
            expect(redactedJson).not.toContain('secret-hdr-789');
            expect(redactedJson).not.toContain('secret-jwt-999');
            expect(redactedJson).toContain('"authorization":"***"');
            expect(redactedJson).toContain('"x-nova-debug-token":"***"');

            // 2d. Console capture survives circular Object.create(null) and Symbol('x') without throwing
            const nullProtoCircular = Object.create(null) as Record<string, unknown>;
            nullProtoCircular.self = nullProtoCircular;
            expect(() => console.warn('exotic-log-check', nullProtoCircular, Symbol('x'))).not.toThrow();
            const logsAfterExotic = getServerLogs(20);
            expect(logsAfterExotic.some(
                e => e.source === 'console'
                    && e.message.includes('exotic-log-check')
                    && e.message.includes('[Unserializable]')
                    && e.message.includes('Symbol(x)'),
            )).toBeTrue();

            // 3. Record server log + client-error with sensitive tokens and verify strict redaction
            const secretPilot = 'pilot-secret-raw-token-9999';
            recordServerLog('warn', 'test', `Sample warning for /player/state?token=${secretPilot}`);
            await fetch(`${baseUrl}/client-error`, {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({
                    message: `Crash at /debug/logs?token=${DEBUG_SECRET}`,
                    context: 'ffa-e2e',
                    systemId: 'nova:130',
                    playerToken: secretPilot,
                }),
            });

            const authRes = await fetch(`${baseUrl}/debug/logs?token=${encodeURIComponent(DEBUG_SECRET)}`);
            expect(authRes.status).toBe(200);
            const body = await authRes.json() as {
                ok: boolean;
                entries: Array<{ ts: string; level: string; source: string; message: string }>;
            };
            expect(body.ok).toBeTrue();
            expect(body.entries.length).toBeGreaterThanOrEqual(2);
            const serialized = JSON.stringify(body.entries);
            expect(serialized).not.toContain(secretPilot);
            expect(serialized).not.toContain(DEBUG_SECRET);
            expect(body.entries.some(e => e.source === 'client-error' && e.level === 'error')).toBeTrue();
            expect(body.entries.some(e => e.source === 'http' && e.level === 'warn')).toBeTrue();
        } finally {
            uninstallConsole();
            if (server) {
                await new Promise<void>((resolve, reject) =>
                    server!.close(err => err ? reject(err) : resolve()));
            }
            await rm(dir, { recursive: true, force: true });
        }
    });

    it('enforces FireCadence reload cooldown and ammo debit on malicious seq rewind (100 -> 1) and latches pendingSeqReset cleanly', async () => {
        const gameData = makeFfaGameData(false);
        // Configure an ammo-consuming weapon with an explicit 667ms reload cooldown (20 frames)
        const baseWeapon = getDefaultProjectileWeaponData();
        const missileWeapon = {
            ...baseWeapon,
            id: 'nova:test-missile',
            name: 'Test Missile',
            fireGroup: 'primary' as const,
            reload: 700, // 700ms cooldown
            speed: 900,
            duration: 600,
            shieldDamage: 25,
            armorDamage: 25,
            ammoType: ['outfit', 'nova:test-missile-ammo'] as ['outfit', string],
            exitType: 'center' as const,
            inaccuracy: 0,
            sound: undefined,
        };
        const launcherOutfit = {
            ...getDefaultOutfitData(),
            id: 'nova:test-missile-launcher',
            name: 'Test Missile Launcher',
            weapons: { 'nova:test-missile': 1 },
        };
        const ammoOutfit = {
            ...getDefaultOutfitData(),
            id: 'nova:test-missile-ammo',
            name: 'Test Missile Ammo',
            weapons: {},
        };
        putMock(gameData.data.Weapon, missileWeapon.id, missileWeapon);
        putMock(gameData.data.Outfit, launcherOutfit.id, launcherOutfit);
        putMock(gameData.data.Outfit, ammoOutfit.id, ammoOutfit);
        const existingIds = await gameData.ids;
        existingIds.Weapon.push(missileWeapon.id);
        existingIds.Outfit.push(launcherOutfit.id, ammoOutfit.id);

        const shuttle = await gameData.data.Ship.get('nova:128');
        const armedShuttle = {
            ...shuttle,
            outfits: {
                'nova:test-missile-launcher': 1,
                'nova:test-missile-ammo': 2,
            },
        };
        putMock(gameData.data.Ship, armedShuttle.id, armedShuttle);

        const tokenByPeer = new Map<string, string>();
        const store = makeMemoryPlayerStore(tokenByPeer);
        const peers = new Map<string, MockCommunicator>();
        const serverComm = new MockCommunicator('server', peers) as MockCommunicator & {
            getPlayerToken?: (peer: string) => string | undefined;
        };
        serverComm.getPlayerToken = () => 'rewind-abuse-token';
        const clientComm = new MockCommunicator('client-rewind', peers);
        peers.set('server', serverComm);
        peers.set('client-rewind', clientComm);

        const serverMultiRoom = new MultiRoom(serverComm);
        const clientMultiRoom = new MultiRoom(clientComm);

        const serverRoot = new World('rewind-abuse-server');
        serverRoot.resources.set(GameDataResource, gameData);
        serverRoot.resources.set(MultiRoomResource, serverMultiRoom);
        serverRoot.resources.set(PlayerStoreResource, store);
        await serverRoot.addPlugin(multiplayer(serverComm));
        await serverRoot.addPlugin(NovaPlugin);
        await serverRoot.addPlugin(ServerPlugin);
        store.bindPeer('client-rewind', 'rewind-abuse-token');

        const roomId = realmRoomId('ffa', CONQUEST_SOL_SYSTEM);
        clientMultiRoom.join(roomId);
        await new Promise(resolve => setTimeout(resolve, 25));
        const serverRoom = serverRoot.entities.get(roomId)?.components.get(SystemComponent);
        expect(serverRoom).toBeDefined();
        if (!serverRoom) return;

        // Spawn server-side copy of client-owned ship directly in the room to drive
        // exact FireIntentComponent packets (simulating a malicious client).
        const ship = makeShip(armedShuttle);
        const pState = createInitialPlayerState();
        pState.gameMode = 'ffa';
        pState.shipId = armedShuttle.id;
        ship.components.set(PlayerStateComponent, pState);
        ship.components.set(MultiplayerData, { owner: 'client-rewind' });
        ship.components.set(MovementStateComponent, {
            position: new Position(-1500, -1500),
            velocity: new Vector(0, 0),
            rotation: new Angle(0),
            accelerating: 0,
            turning: 0,
            turnBack: false,
        });
        serverRoom.entities.set('rewind-ship', ship);

        const stepServer = async (steps: number, dtMs: number) => {
            const time = serverRoom.resources.get(TimeResource)!;
            const rootTime = serverRoot.resources.get(TimeResource)!;
            for (let i = 0; i < steps; i++) {
                time.time += dtMs;
                time.delta_ms = dtMs;
                time.delta_s = dtMs / 1000;
                rootTime.time = time.time;
                rootTime.delta_ms = dtMs;
                rootTime.delta_s = dtMs / 1000;
                serverRoot.step();
                await flushAsyncWorlds(serverRoot, serverRoom);
            }
        };

        await stepServer(8, 16);
        const auth = ship.components.get(CombatAuthorityComponent);
        expect(auth).toBeDefined();
        expect(auth?.balance.ammo['nova:test-missile-ammo']).toBe(2);

        const mkShot = (seq: number) => ({
            seq,
            weaponId: missileWeapon.id,
            seed: seq + 10,
            exitIndex: 0,
        });

        // 1. Fire seq=100 -> succeeds and debits ammo 2 -> 1
        ship.components.set(FireIntentComponent, { shots: [mkShot(100)] });
        await stepServer(1, 16);
        expect(ship.components.get(FireLogComponent)?.shots.length).toBe(1);
        expect(auth?.balance.ammo['nova:test-missile-ammo']).toBe(1);

        // 2. Malicious client rewinds seq 100 -> 1 immediately (only 16ms later, < 667ms reload!)
        // FireCadence MUST hold reload cooldown — shot 1 must NOT fire early and ammo must stay 1!
        ship.components.set(FireIntentComponent, { shots: [mkShot(1)] });
        await stepServer(5, 16); // +80ms total (< 667ms reload)
        expect(ship.components.get(FireLogComponent)?.shots.length).toBe(1);
        expect(auth?.balance.ammo['nova:test-missile-ammo']).toBe(1);

        // 3. Advance past the 667ms reload cooldown -> now seq=1 fires and debits last ammo 1 -> 0!
        await stepServer(15, 50); // +750ms
        expect(ship.components.get(FireLogComponent)?.shots.length).toBe(2);
        expect(auth?.balance.ammo['nova:test-missile-ammo']).toBe(0);

        // 4. Rewind again with 0 ammo remaining -> MUST be rejected (cannot fire for free!)
        const cadence = ship.components.get(ServerFireCadenceComponent)!;
        cadence.highestIntentSeq = 100;
        const sync = ship.components.get(FireSyncLocalStateComponent);
        if (sync) sync.highestIntentSeq = 100;
        ship.components.set(FireIntentComponent, { shots: [mkShot(1)] });
        await stepServer(15, 50);
        expect(ship.components.get(FireLogComponent)?.shots.length).toBe(2);
        expect(ship.components.get(FireLogComponent)?.rejectedSeqs).toContain(1);
        expect(auth?.balance.ammo['nova:test-missile-ammo']).toBe(0);

        // 5. Boundary change while pre-boundary intent is still attached -> latches pendingSeqReset,
        // then clears rejectedSeqs & resets watermark on the subsequent lower seq / empty intent!
        auth!.balance.ammo['nova:test-missile-ammo'] = 2;
        ship.components.get(OutfitsStateComponent)?.set('nova:test-missile-ammo', { count: 2 });
        cadence.highestIntentSeq = 20;
        if (sync) sync.highestIntentSeq = 20;
        ship.components.set(FireIntentComponent, { shots: [mkShot(20)] });
        auth!.roundResetRevision = (auth!.roundResetRevision ?? 0) + 1; // Triggers boundaryChanged with pre-boundary intent still present
        await stepServer(1, 50);
        expect(cadence.pendingSeqReset).toBeTrue();

        // Subsequent fresh client sends seq=1 -> pendingSeqReset triggers, clears rejectedSeqs, and fires!
        ship.components.set(FireIntentComponent, { shots: [mkShot(1)] });
        await stepServer(18, 50);
        expect(cadence.pendingSeqReset).toBeFalse();
        expect(ship.components.get(FireLogComponent)?.rejectedSeqs ?? []).toEqual([]);
        expect(cadence.nextLogSeq).toBe(4); // 3 shots fired total (logSeq 1, 2, 3)
        expect(auth?.balance.ammo['nova:test-missile-ammo']).toBe(1);
    }, 15_000);
});
