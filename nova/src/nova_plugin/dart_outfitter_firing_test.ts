import 'jasmine';
import * as fs from 'fs/promises';
import * as os from 'os';
import * as path from 'path';
import { Gettable } from 'novadatainterface/Gettable';
import { MockGameData } from 'novadatainterface/MockGameData';
import { getDefaultOutfitData, OutfitData } from 'novadatainterface/OutfitData';
import { getDefaultPlanetData } from 'novadatainterface/PlanetData';
import { getDefaultShipData, ShipData } from 'novadatainterface/ShipData';
import { getDefaultSystemData } from 'novadatainterface/SystemData';
import {
    getDefaultBayWeaponData,
    getDefaultBeamWeaponData,
    getDefaultProjectileWeaponData,
    WeaponData,
} from 'novadatainterface/WeaponData';
import { getDefaultGovtData } from 'novadatainterface/GovtData';
import { AsyncSystemResource } from 'nova_ecs/async_system';
import { DeltaPlugin } from 'nova_ecs/plugins/delta_plugin';
import { DeterministicDelayedNetwork } from 'nova_ecs/plugins/delayed_network';
import { MovementPhysicsComponent, MovementStateComponent } from 'nova_ecs/plugins/movement_plugin';
import { Position } from 'nova_ecs/datatypes/position';
import { Comms, multiplayer, MultiplayerData } from 'nova_ecs/plugins/multiplayer_plugin';
import { KeyboardPlugin } from 'nova_ecs/plugins/keyboard_plugin';
import { TimePlugin, TimeResource } from 'nova_ecs/plugins/time_plugin';
import { DefaultMap } from 'nova_ecs/utils';
import { World } from 'nova_ecs/world';
import { PlayerStore } from '../server/player_store';
import { BeamDataComponent } from './beam_plugin';
import { ArenaProtectionComponent } from './arena_protection_component';
import { ClientSystemPlugin } from './client_system_plugin';
import {
    CombatAuthorityComponent,
    CombatLedger,
} from './combat_resources';
import { DEFAULT_CONTROL_SETTINGS, EcsControlEvent } from './controls_plugin';
import { EntityBudgetPlugin } from './entity_budget';
import {
    FireIntentComponent,
    FireLogComponent,
    FireSyncLocalStateComponent,
    getFireSyncLocalState,
} from './fire_sync';
import {
    FireWeaponPlugin,
    getDefaultWeaponLocalState,
    registerWeaponConstructor,
    WeaponEntries,
    WeaponEntry,
    WeaponsComponent,
    WeaponsLocalState,
} from './fire_weapon_plugin';
import { GameDataResource } from './game_data_resource';
import { ArmorComponent, IonizationComponent, ShieldComponent } from './health_plugin';
import { makeShip } from './make_ship';
import { makeSystem } from './make_system';
import { OutfitsState, OutfitsStateComponent, outfitsStateFromRecord } from './outfit_plugin';
import { PlatformPlugin, PlatformResource } from './platform_plugin';
import { PlayerShipSelector } from './player_ship_plugin';
import {
    createInitialPlayerState,
    PlayerStateComponent,
    toPersistentPlayerState,
} from './player_state';
import { ProjectileDataComponent } from './projectile_data';
import { createBaseSystemWorld } from './shared_system_plugins';
import {
    PLAYER_PHYSICS_MULTIPLIER,
    rebuildShipOutfitComponents,
    ShipDataComponent,
    ShipPhysicsComponent,
} from './ship_plugin';
import { Stat } from './stat';
import { shouldFireWithPrimaryTrigger } from './weapon_plugin';
import { WeaponsStateComponent } from './weapons_state';

function createDartConquestGameData(options: { asyncWeaponCatalog?: boolean } = {}) {
    const gameData = new MockGameData();
    (gameData as unknown as { getSettings: () => Promise<unknown> }).getSettings = async () =>
        DEFAULT_CONTROL_SETTINGS;

    // Flower of Spring: Vell-os Dart's built-in psychic beam (secondary, energy/fuel cost, reload 0)
    const flowerOfSpringWeapon = {
        ...getDefaultBeamWeaponData(),
        id: 'nova:203',
        name: 'Flower of Spring',
        fireGroup: 'secondary' as const,
        guidance: 'beam' as const,
        ammoType: ['energy', 0.5] as ['energy', number],
        reload: 0,
        shotDuration: 1000 / 30,
        damage: {
            shield: 12,
            armor: 12,
            ionization: 0,
            ionizationColor: 0,
            passThroughShield: 0,
            knockback: 0,
        },
        beamAnimation: {
            ...getDefaultBeamWeaponData().beamAnimation,
            length: 450,
            width: 6,
        },
    };

    // Asteroid Mining Laser: retail primary beam weapon (oütf 270 -> wëap 266)
    const miningLaserWeapon = {
        ...getDefaultBeamWeaponData(),
        id: 'nova:266',
        name: 'Asteroid Mining Laser',
        fireGroup: 'primary' as const,
        guidance: 'beamTurret' as const,
        ammoType: 'unlimited' as const,
        reload: 100,
        shotDuration: 150,
        damage: {
            shield: 2,
            armor: 8,
            ionization: 0,
            ionizationColor: 0,
            passThroughShield: 0,
            knockback: 0,
        },
        beamAnimation: {
            ...getDefaultBeamWeaponData().beamAnimation,
            length: 120,
            width: 3,
        },
    };

    // Medium Blaster: standard primary projectile weapon (for non-Vell-os outfitter test)
    const mediumBlasterWeapon = {
        ...getDefaultProjectileWeaponData(),
        id: 'nova:129',
        name: 'Medium Blaster',
        fireGroup: 'primary' as const,
        guidance: 'unguided' as const,
        ammoType: 'unlimited' as const,
        reload: 150,
        shotDuration: 1200,
        shotSpeed: 600,
    };

    // Summer Bloom: Vell-os Arrow/Javelin psychic turret beam (secondary, energy/fuel cost)
    const summerBloomWeapon = {
        ...flowerOfSpringWeapon,
        id: 'nova:204',
        name: 'Summer Bloom',
        guidance: 'beamTurret' as const,
        ammoType: ['energy', 0.8] as ['energy', number],
    };

    // Create Dart psychic bay: secondary bay weapon (must NEVER fire on Spacebar)
    const createDartBayWeapon = {
        ...getDefaultBayWeaponData(),
        id: 'nova:207',
        name: 'Create Dart',
        fireGroup: 'secondary' as const,
        shipID: 'nova:173',
        reload: 500,
    };

    // IR Missile: consumable secondary ammo weapon (must NOT fire on Spacebar when a primary exists)
    const irMissileWeapon = {
        ...getDefaultProjectileWeaponData(),
        id: 'nova:134',
        name: 'IR Missile',
        fireGroup: 'secondary' as const,
        guidance: 'guided' as const,
        ammoType: ['outfit', 'nova:135'] as ['outfit', string],
        reload: 400,
        shotDuration: 2000,
        shotSpeed: 500,
    };

    gameData.data.Weapon.map.set(flowerOfSpringWeapon.id, flowerOfSpringWeapon);
    gameData.data.Weapon.map.set(summerBloomWeapon.id, summerBloomWeapon);
    gameData.data.Weapon.map.set(createDartBayWeapon.id, createDartBayWeapon);
    gameData.data.Weapon.map.set(miningLaserWeapon.id, miningLaserWeapon);
    gameData.data.Weapon.map.set(mediumBlasterWeapon.id, mediumBlasterWeapon);
    gameData.data.Weapon.map.set(irMissileWeapon.id, irMissileWeapon);

    const flowerOfSpringOutfit: OutfitData = {
        ...getDefaultOutfitData(),
        id: 'nova:220',
        name: 'Flower of Spring',
        weapons: { 'nova:203': 1 },
        physics: { freeMass: 0 },
    };
    const summerBloomOutfit: OutfitData = {
        ...getDefaultOutfitData(),
        id: 'nova:221',
        name: 'Summer Bloom',
        weapons: { 'nova:204': 1 },
        physics: { freeMass: 0 },
    };
    const createDartBayOutfit: OutfitData = {
        ...getDefaultOutfitData(),
        id: 'nova:225',
        name: 'Create Dart',
        weapons: { 'nova:207': 1 },
        physics: { freeMass: 0 },
    };
    const miningLaserOutfit: OutfitData = {
        ...getDefaultOutfitData(),
        id: 'nova:270',
        name: 'Asteroid Mining Laser',
        weapons: { 'nova:266': 1 },
        price: 15_000,
        max: 4,
        flags: 0,
        physics: { freeMass: 5 },
    };
    const mediumBlasterOutfit: OutfitData = {
        ...getDefaultOutfitData(),
        id: 'nova:129',
        name: 'Medium Blaster',
        weapons: { 'nova:129': 1 },
        price: 20_000,
        max: 4,
        flags: 1,
        physics: { freeMass: 8 },
    };
    const irLauncherOutfit: OutfitData = {
        ...getDefaultOutfitData(),
        id: 'nova:134',
        name: 'IR Missile Launcher',
        weapons: { 'nova:134': 1 },
        price: 20_000,
        max: 2,
        flags: 0,
        physics: { freeMass: 4 },
    };
    const irAmmoOutfit: OutfitData = {
        ...getDefaultOutfitData(),
        id: 'nova:135',
        name: 'IR Missile',
        weapons: {},
        price: 750,
        max: 50,
        flags: 0,
        physics: { freeMass: 0 },
    };
    const vellosDartLicense: OutfitData = {
        ...getDefaultOutfitData(),
        id: 'conquest:vellos_dart_license',
        name: 'Vell-os T3 Attunement (Dart)',
        weapons: {},
        price: 450_000,
        max: 1,
        physics: { freeMass: 0 },
    };
    const seismicDrillOutfit: OutfitData = {
        ...getDefaultOutfitData(),
        id: 'conquest:seismic_drill',
        name: 'Seismic Mining Capacitor',
        weapons: {},
        price: 30_000,
        max: 3,
        physics: { freeMass: 3 },
    };
    const miningTractorOutfit: OutfitData = {
        ...getDefaultOutfitData(),
        id: 'conquest:mining_tractor',
        name: 'Magnetic Ore Attractor',
        weapons: {},
        cargoScoop: true,
        price: 25_000,
        max: 1,
        physics: { freeMass: 3 },
    };

    for (const outfit of [
        flowerOfSpringOutfit,
        summerBloomOutfit,
        createDartBayOutfit,
        miningLaserOutfit,
        mediumBlasterOutfit,
        irLauncherOutfit,
        irAmmoOutfit,
        vellosDartLicense,
        seismicDrillOutfit,
        miningTractorOutfit,
    ]) {
        gameData.data.Outfit.map.set(outfit.id, outfit);
    }

    const standardExitPoints = {
        ...getDefaultShipData().animation.exitPoints,
        gun: [[0, 10, 0] as [number, number, number]],
        turret: [[0, 0, 0] as [number, number, number]],
        guided: [[0, 10, 0] as [number, number, number]],
        beam: [[0, 10, 0] as [number, number, number]],
    };

    const vellosDart: ShipData = {
        ...getDefaultShipData(),
        id: 'nova:173',
        name: 'Vell-os Dart',
        cost: 0,
        fuelCapacity: 500,
        freeSpace: 10,
        maxGuns: 2,
        maxTurrets: 1,
        animation: {
            ...getDefaultShipData().animation,
            exitPoints: standardExitPoints,
        },
        physics: {
            ...getDefaultShipData().physics,
            shield: 400,
            armor: 100,
            speed: 600,
            acceleration: 400,
            turnRate: 4,
            inertialess: true,
            freeMass: 10,
            energy: 500,
            energyRecharge: 90,
        },
        outfits: { 'nova:220': 1 },
    };

    const vellosArrow: ShipData = {
        ...vellosDart,
        id: 'nova:174',
        name: 'Vell-os Arrow',
        fuelCapacity: 700,
        outfits: { 'nova:220': 1, 'nova:221': 1 },
    };

    const vellosJavelin: ShipData = {
        ...vellosDart,
        id: 'nova:175',
        name: 'Vell-os Javelin',
        fuelCapacity: 1000,
        outfits: { 'nova:220': 1, 'nova:221': 1, 'nova:225': 1 },
    };

    const shuttle: ShipData = {
        ...getDefaultShipData(),
        id: 'nova:128',
        name: 'Shuttle',
        cost: 10_000,
        fuelCapacity: 300,
        freeSpace: 20,
        maxGuns: 2,
        maxTurrets: 0,
        animation: {
            ...getDefaultShipData().animation,
            exitPoints: standardExitPoints,
        },
        physics: {
            ...getDefaultShipData().physics,
            freeMass: 20,
        },
        outfits: {},
    };

    gameData.data.Ship.map.set(vellosDart.id, vellosDart);
    gameData.data.Ship.map.set(vellosArrow.id, vellosArrow);
    gameData.data.Ship.map.set(vellosJavelin.id, vellosJavelin);
    gameData.data.Ship.map.set(shuttle.id, shuttle);

    const earth = {
        ...getDefaultPlanetData(),
        id: 'nova:128',
        name: 'Earth',
        position: [0, 0] as [number, number],
        techLevel: 10,
        canLand: true,
        inhabited: true,
        hasOutfitter: true,
        hasShipyard: true,
    };
    gameData.data.Planet.map.set(earth.id, earth);

    const sol = {
        ...getDefaultSystemData(),
        id: 'nova:130',
        name: 'Sol',
        planets: [earth.id],
        npcs: [],
        asteroids: 0,
    };
    gameData.data.System.map.set(sol.id, sol);

    gameData.data.Govt.map.set('nova:128', {
        ...getDefaultGovtData(),
        id: 'nova:128',
        name: 'Federation',
    });

    if (options.asyncWeaponCatalog) {
        const weaponMap = new Map(gameData.data.Weapon.map);
        const asyncWeaponGettable = Object.assign(
            new Gettable<WeaponData>(async (id: string) => {
                await Promise.resolve();
                const found = weaponMap.get(id);
                if (!found) {
                    throw new Error(`Unknown weapon ${id}`);
                }
                return found;
            }),
            { getIds: () => [...weaponMap.keys()] },
        );
        (gameData.data as unknown as { Weapon: Gettable<WeaponData> }).Weapon = asyncWeaponGettable;
    }

    return { gameData, vellosDart, vellosArrow, vellosJavelin, shuttle, earth, sol };
}

async function createClientServerHarness(
    shipId: 'nova:173' | 'nova:174' | 'nova:175' | 'nova:128',
    storePath: string,
    extraOutfits: Record<string, number> = {},
    prewarmClientWeapons: readonly string[] = [],
) {
    // Separate client & server GameData instances — matching production where
    // the server CombatLedger preloads all weapons while the browser starts cold.
    const serverFixtures = createDartConquestGameData({ asyncWeaponCatalog: true });
    const clientFixtures = createDartConquestGameData({ asyncWeaponCatalog: true });
    const serverGameData = serverFixtures.gameData;
    const clientGameData = clientFixtures.gameData;
    const shipMap: Record<typeof shipId, ShipData> = {
        'nova:173': clientFixtures.vellosDart,
        'nova:174': clientFixtures.vellosArrow,
        'nova:175': clientFixtures.vellosJavelin,
        'nova:128': clientFixtures.shuttle,
    };
    const shipData = shipMap[shipId];

    const store = new PlayerStore(storePath);
    const token = 'dart-pilot-token';
    const initial = createInitialPlayerState();
    initial.gameMode = 'conquest';
    initial.credits = 200_000;
    initial.fuel = shipData.fuelCapacity;
    initial.shipId = shipData.id;
    initial.currentSystem = 'nova:130';
    initial.installedOutfits = { ...shipData.outfits, ...extraOutfits };
    await store.save(token, toPersistentPlayerState(initial));

    const ledger = new CombatLedger(store, serverGameData);
    await ledger.ready;
    const authority = await ledger.get(token);

    const network = new DeterministicDelayedNetwork({ delays: [20], frameMs: 1000 / 30 });
    const server = makeSystem('nova:130', serverGameData, store);
    server.resources.set(PlatformResource, 'node');
    await server.addPlugin(multiplayer(network.connect('server')));

    // Build real browser world with ControlPlayerWeapons enabled.
    const client = createBaseSystemWorld('nova:130', clientGameData);
    client.plugins.add(PlatformPlugin);
    client.resources.set(PlatformResource, 'browser');
    client.plugins.add(KeyboardPlugin);
    await client.addPlugin(ClientSystemPlugin);
    await client.addPlugin(multiplayer(network.connect('pilot'), undefined, {
        inputPrediction: true,
    }));

    for (const weaponId of prewarmClientWeapons) {
        await clientGameData.data.Weapon.get(weaponId);
        await client.resources.get(WeaponEntries)!.get(weaponId);
    }

    for (const world of [server, client]) {
        world.resources.get(TimeResource)!.fixedDelta_ms = 1000 / 30;
        world.singletonEntity.components.get(Comms)!.admins = new Set(['server']);
    }

    const step = async (ticks = 1) => {
        for (let i = 0; i < ticks; i++) {
            client.step();
            server.step();
            network.advance();
            await Promise.resolve();
            await client.resources.get(AsyncSystemResource)?.done;
            await server.resources.get(AsyncSystemResource)?.done;
        }
    };

    const ship = makeShip(shipData);
    // Position clear of Earth's 220u orbital sentry no-fire perimeter while staying within landing range.
    const shipMov = ship.components.get(MovementStateComponent);
    if (shipMov) {
        shipMov.position = new Position(400, 0);
    }
    ship.components.set(ShipDataComponent, shipData);
    ship.components.set(OutfitsStateComponent, outfitsStateFromRecord({
        ...shipData.outfits,
        ...extraOutfits,
    }));
    ship.components.set(PlayerStateComponent, initial);
    ship.components.set(MultiplayerData, { owner: 'pilot' });
    ship.components.set(PlayerShipSelector, undefined);
    client.entities.set('player', ship);

    await step(15);
    const serverPlayer = server.entities.get('player')!;
    expect(serverPlayer).toBeDefined();
    serverPlayer.components.set(CombatAuthorityComponent, authority);
    authority.project(serverPlayer);
    await step(10);

    const countBeamsByWeapon = (world: World, weaponId: string) => {
        let count = 0;
        for (const entity of world.entities.values()) {
            if (entity.components.get(BeamDataComponent)?.id === weaponId) {
                count++;
            }
        }
        return count;
    };

    const countProjectilesByWeapon = (world: World, weaponId: string) => {
        let count = 0;
        for (const entity of world.entities.values()) {
            if (entity.components.get(ProjectileDataComponent)?.id === weaponId) {
                count++;
            }
        }
        return count;
    };

    const fireSpacebar = async (ticks = 8) => {
        const clientBeams = new Map<string, number>();
        const serverBeams = new Map<string, number>();
        const clientProjs = new Map<string, number>();
        const serverProjs = new Map<string, number>();

        client.emit(EcsControlEvent, [{ action: 'firePrimary', state: 'start' }]);
        for (let i = 0; i < ticks; i++) {
            await step(1);
            for (const wId of ['nova:203', 'nova:204', 'nova:266']) {
                clientBeams.set(wId, (clientBeams.get(wId) ?? 0) + countBeamsByWeapon(client, wId));
                serverBeams.set(wId, (serverBeams.get(wId) ?? 0) + countBeamsByWeapon(server, wId));
            }
            for (const wId of ['nova:129', 'nova:134']) {
                clientProjs.set(wId, (clientProjs.get(wId) ?? 0) + countProjectilesByWeapon(client, wId));
                serverProjs.set(wId, (serverProjs.get(wId) ?? 0) + countProjectilesByWeapon(server, wId));
            }
        }
        client.emit(EcsControlEvent, [{ action: 'firePrimary', state: false }]);
        await step(5);
        return { clientBeams, serverBeams, clientProjs, serverProjs };
    };

    /** Simulates LandSystem + Spaceport.showOutfitter + Spaceport.done + LandSystem.restore. */
    const landAndBuyOutfits = async (
        outfitIds: readonly string[],
        options: { settleTicksAfterTakeoff?: number } = {},
    ) => {
        const playerShip = client.entities.get('player')!;
        const preservedFireSync = getFireSyncLocalState(
            playerShip,
            playerShip.components.get(FireIntentComponent),
            playerShip.components.get(FireLogComponent),
        );
        playerShip.components.set(FireSyncLocalStateComponent, preservedFireSync);
        playerShip.components.delete(FireIntentComponent);
        client.entities.delete('player');
        await step(5);

        const state = playerShip.components.get(PlayerStateComponent)!;
        await ledger.transact(token, {
            action: 'open',
            planet: 'nova:128',
            revision: authority.balance.revision,
            state: toPersistentPlayerState(state) as typeof state,
        });
        state.landingCount = (state.landingCount ?? 0) + 1;

        // Exactly what Spaceport.showOutfitter does on Done (and server CombatLedger buy records):
        const currentOutfits = playerShip.components.get(OutfitsStateComponent) ?? new Map();
        const newOutfits: OutfitsState = new Map(currentOutfits);
        for (const outfitId of outfitIds) {
            newOutfits.set(outfitId, { count: (newOutfits.get(outfitId)?.count ?? 0) + 1 });
            authority.installedOutfits.set(
                outfitId,
                (authority.installedOutfits.get(outfitId) ?? 0) + 1,
            );
        }
        playerShip.components.set(OutfitsStateComponent, newOutfits);
        playerShip.components.set(PlayerStateComponent, state);
        await rebuildShipOutfitComponents(playerShip, newOutfits, clientGameData);

        await ledger.transact(token, {
            action: 'close',
            planet: 'nova:128',
            revision: authority.balance.revision,
            state: toPersistentPlayerState(state) as typeof state,
        });

        // Exactly what LandSystem.restore does:
        playerShip.components.set(MultiplayerData, { owner: 'pilot' });
        if (!playerShip.components.has(FireSyncLocalStateComponent)) {
            playerShip.components.set(FireSyncLocalStateComponent, preservedFireSync);
        }
        playerShip.components.delete(FireIntentComponent);
        playerShip.components.delete(ArenaProtectionComponent);
        client.entities.set('player', playerShip);

        const settle = options.settleTicksAfterTakeoff ?? 10;
        if (settle > 0) {
            await step(settle);
            const respawnedServer = server.entities.get('player')!;
            expect(respawnedServer).toBeDefined();
            respawnedServer.components.set(CombatAuthorityComponent, authority);
            authority.project(respawnedServer);
            await step(settle);
        }
    };

    return {
        client,
        server,
        clientGameData,
        serverGameData,
        authority,
        ledger,
        store,
        step,
        fireSpacebar,
        landAndBuyOutfits,
        countBeamsByWeapon,
    };
}

describe('Vell-os Dart & Outfitter weapon firing regression', () => {
    let tmpDir: string;
    const hadWindow = 'window' in globalThis;
    const prevWindow = (globalThis as { window?: unknown }).window;
    const hadDocument = 'document' in globalThis;
    const prevDocument = (globalThis as { document?: unknown }).document;
    const storesToFlush: PlayerStore[] = [];

    beforeEach(async () => {
        tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'novajs-dart-outfitter-'));
        (globalThis as { window?: unknown }).window = {
            addEventListener() {},
            removeEventListener() {},
        };
        (globalThis as { document?: unknown }).document = {
            addEventListener() {},
            removeEventListener() {},
        };
    });

    afterEach(async () => {
        for (const store of storesToFlush.splice(0)) {
            await store.flush();
        }
        if (hadWindow) {
            (globalThis as { window?: unknown }).window = prevWindow;
        } else {
            delete (globalThis as { window?: unknown }).window;
        }
        if (hadDocument) {
            (globalThis as { document?: unknown }).document = prevDocument;
        } else {
            delete (globalThis as { document?: unknown }).document;
        }
        await fs.rm(tmpDir, { recursive: true, force: true });
    });

    it('fires Flower of Spring on a Vell-os Dart before and after buying conquest:seismic_drill', async () => {
        const h = await createClientServerHarness(
            'nova:173',
            path.join(tmpDir, 'seismic.json'),
            { 'conquest:vellos_dart_license': 1 },
            ['nova:203'],
        );
        storesToFlush.push(h.store);

        const before = await h.fireSpacebar(8);
        expect(before.clientBeams.get('nova:203')).toBeGreaterThan(0);
        expect(before.serverBeams.get('nova:203')).toBeGreaterThan(0);

        await h.landAndBuyOutfits(['conquest:seismic_drill']);

        const after = await h.fireSpacebar(8);
        expect(after.clientBeams.get('nova:203')).toBeGreaterThan(0);
        expect(after.serverBeams.get('nova:203')).toBeGreaterThan(0);
    });

    it('fires Flower of Spring on a Vell-os Dart before and after buying conquest:mining_tractor', async () => {
        const h = await createClientServerHarness(
            'nova:173',
            path.join(tmpDir, 'tractor.json'),
            { 'conquest:vellos_dart_license': 1 },
            ['nova:203'],
        );
        storesToFlush.push(h.store);

        const before = await h.fireSpacebar(8);
        expect(before.clientBeams.get('nova:203')).toBeGreaterThan(0);
        expect(before.serverBeams.get('nova:203')).toBeGreaterThan(0);

        await h.landAndBuyOutfits(['conquest:mining_tractor']);

        const after = await h.fireSpacebar(8);
        expect(after.clientBeams.get('nova:203')).toBeGreaterThan(0);
        expect(after.serverBeams.get('nova:203')).toBeGreaterThan(0);
    });

    it('keeps firing Flower of Spring AND fires Asteroid Mining Laser when a Vell-os Dart buys nova:270', async () => {
        const h = await createClientServerHarness(
            'nova:173',
            path.join(tmpDir, 'mining-laser.json'),
            { 'conquest:vellos_dart_license': 1 },
            ['nova:203'],
        );
        storesToFlush.push(h.store);

        const before = await h.fireSpacebar(8);
        expect(before.clientBeams.get('nova:203')).toBeGreaterThan(0);
        expect(before.serverBeams.get('nova:203')).toBeGreaterThan(0);

        await h.landAndBuyOutfits(['nova:270']);

        const after = await h.fireSpacebar(8);
        // Flower of Spring MUST still fire on Spacebar!
        expect(after.clientBeams.get('nova:203')).toBeGreaterThan(0);
        expect(after.serverBeams.get('nova:203')).toBeGreaterThan(0);
        // Asteroid Mining Laser MUST also fire immediately on first Spacebar press!
        expect(after.clientBeams.get('nova:266')).toBeGreaterThan(0);
        expect(after.serverBeams.get('nova:266')).toBeGreaterThan(0);
    });

    it('fires a newly purchased primary weapon on a non-Vell-os ship on the very first Spacebar press with cold client Weapon cache', async () => {
        const h = await createClientServerHarness(
            'nova:128',
            path.join(tmpDir, 'shuttle-blaster.json'),
            {},
            [], // Cold client Weapon cache (nova:129 never fetched before Outfitter purchase!)
        );
        storesToFlush.push(h.store);

        await h.landAndBuyOutfits(['nova:129']);

        // Single Spacebar hold immediately after takeoff — nova:129 must fire on this first press.
        const after = await h.fireSpacebar(8);
        expect(after.clientProjs.get('nova:129')).toBeGreaterThan(0);
        expect(after.serverProjs.get('nova:129')).toBeGreaterThan(0);
    });

    it('lazily constructs WeaponEntries synchronously via getCached for already-loaded Weapon data without eager upfront allocation', async () => {
        const { gameData } = createDartConquestGameData({ asyncWeaponCatalog: true });
        // Preload weapons into gameData BEFORE creating the system world (just like server CombatLedger & client system jumps).
        await gameData.data.Weapon.get('nova:203');
        await gameData.data.Weapon.get('nova:266');
        await gameData.data.Weapon.get('nova:129');

        const world = makeSystem('nova:130', gameData);
        const entries = world.resources.get(WeaponEntries)!;

        // Must NOT eagerly allocate entries for all 300+ weapons on world creation.
        expect(entries.gotten['nova:203']).toBeUndefined();
        expect(entries.gotten['nova:266']).toBeUndefined();
        expect(entries.gotten['nova:129']).toBeUndefined();

        // First synchronous getCached(id) constructs & caches immediately on Tick 0.
        const flower = entries.getCached('nova:203');
        const mining = entries.getCached('nova:266');
        const blaster = entries.getCached('nova:129');
        expect(flower).toBeDefined();
        expect(mining).toBeDefined();
        expect(blaster).toBeDefined();
        expect(entries.getCached('nova:203')).toBe(flower);
    });

    it('recovers cleanly when WeaponEntries.get(id) races with weapon constructor registration and avoids wiping valid entries or double-warning on missing IDs', async () => {
        // Spy before Gettable construction because Gettable captures `console.warn` in its constructor.
        const warnSpy = spyOn(console, 'warn');
        const { gameData } = createDartConquestGameData({ asyncWeaponCatalog: true });
        const world = new World('weapon-entry-race');
        world.resources.set(GameDataResource, gameData);
        await world.addPlugin(TimePlugin);
        await world.addPlugin(DeltaPlugin);
        await world.addPlugin(EntityBudgetPlugin);
        await world.addPlugin(FireWeaponPlugin);

        class StubBeamWeaponEntry extends WeaponEntry {
            protected pointDefenseRangeSquared = 0;
            fire() {
                return undefined;
            }
        }

        const entries = world.resources.get(WeaponEntries)!;
        // Request nova:203 BEFORE its weapon constructor registers.
        expect(await entries.get('nova:203')).toBeUndefined();
        expect('nova:203' in entries.gotten).toBeFalse();
        // Synchronous getCached while Weapon.gotten['nova:203'] is loaded but
        // constructor isn't registered yet must return undefined without caching it.
        expect(entries.getCached('nova:203')).toBeUndefined();
        expect('nova:203' in entries.gotten).toBeFalse();

        // Concurrent in-flight get('nova:266') racing with registerWeaponConstructor.
        const inFlight = entries.get('nova:266');
        registerWeaponConstructor(world, 'BeamWeaponData', StubBeamWeaponEntry);
        const racedEntry = await inFlight;
        expect(racedEntry).toBeInstanceOf(StubBeamWeaponEntry);
        expect(entries.getCached('nova:266')).toBe(racedEntry);

        // Previously missed nova:203 now constructs synchronously via getCached.
        const entry = entries.getCached('nova:203');
        expect(entry).toBeInstanceOf(StubBeamWeaponEntry);
        expect(await entries.get('nova:203')).toBe(entry);

        // Missing weapon ID: must warn once (not double-warn from Weapon.getCached
        // AND WeaponEntries.getCached) and must leave valid entries intact.
        expect(entries.getCached('nova:999999')).toBeUndefined();
        await new Promise(resolve => setTimeout(resolve, 10));
        expect(warnSpy.calls.count()).toBe(1);
        expect(entries.getCached('nova:203')).toBe(entry);
    });

    it('fires immediately on Tick 0 after closing Outfitter with conquest:seismic_drill and nova:270', async () => {
        const h = await createClientServerHarness(
            'nova:173',
            path.join(tmpDir, 'tick0-takeoff.json'),
            { 'conquest:vellos_dart_license': 1 },
            ['nova:203'],
        );
        storesToFlush.push(h.store);

        // Take off with zero settle ticks before pressing Spacebar (exact Tick-0 race).
        await h.landAndBuyOutfits(['conquest:seismic_drill', 'nova:270'], {
            settleTicksAfterTakeoff: 0,
        });

        const ship = h.client.entities.get('player')!;
        expect(ship.components.has(WeaponsStateComponent)).toBeTrue();
        expect(ship.components.has(ShipPhysicsComponent)).toBeTrue();
        // Dart starts with 10 freeMass; seismic_drill (3) + mining laser (5) => 2 freeMass.
        expect(ship.components.get(ShipPhysicsComponent)!.freeMass).toBe(2);

        const after = await h.fireSpacebar(4);
        expect(after.clientBeams.get('nova:203')).toBeGreaterThan(0);
        expect(after.clientBeams.get('nova:266')).toBeGreaterThan(0);
    });

    it('fires Flower of Spring and Mining Laser on Spacebar while auto-selecting Summer Bloom on Secondary (Shift) for Vell-os Arrow', async () => {
        const h = await createClientServerHarness(
            'nova:174',
            path.join(tmpDir, 'arrow-mining-laser.json'),
            { 'conquest:vellos_dart_license': 1 },
            ['nova:203', 'nova:204'],
        );
        storesToFlush.push(h.store);

        await h.landAndBuyOutfits(['nova:270']);

        // Move outside Earth's safe-orbit port defense zone so firing at stray bots cannot trigger EMP weapon jam
        h.client.entities.get('player')!.components.get(MovementStateComponent)!.position = new Position(1_500, 0);
        h.server.entities.get('player')!.components.get(MovementStateComponent)!.position = new Position(1_500, 0);
        await h.step(2);

        const afterPrimary = await h.fireSpacebar(8);
        expect(afterPrimary.clientBeams.get('nova:203')).toBeGreaterThan(0);
        expect(afterPrimary.serverBeams.get('nova:203')).toBeGreaterThan(0);
        expect(afterPrimary.clientBeams.get('nova:266')).toBeGreaterThan(0);
        expect(afterPrimary.serverBeams.get('nova:266')).toBeGreaterThan(0);
        // Summer Bloom (magenta turret beam) stays cleanly on Secondary (Shift), not Spacebar!
        expect(afterPrimary.clientBeams.get('nova:204') ?? 0).toBe(0);
        expect(afterPrimary.serverBeams.get('nova:204') ?? 0).toBe(0);

        // Pressing fireSecondary (Shift) immediately fires auto-selected Summer Bloom without needing W first!
        h.client.emit(EcsControlEvent, [{ action: 'fireSecondary', state: 'start' }]);
        let clientBloom = 0;
        let serverBloom = 0;
        for (let i = 0; i < 8; i++) {
            await h.step(1);
            clientBloom += h.countBeamsByWeapon(h.client, 'nova:204');
            serverBloom += h.countBeamsByWeapon(h.server, 'nova:204');
        }
        h.client.emit(EcsControlEvent, [{ action: 'fireSecondary', state: false }]);
        await h.step(4);
        expect(clientBloom).toBeGreaterThan(0);
        expect(serverBloom).toBeGreaterThan(0);
    });

    it('fires fixed psychic beams and mining laser on Vell-os Javelin without auto-firing Summer Bloom or consumable IR Missiles on Spacebar', async () => {
        const h = await createClientServerHarness(
            'nova:175',
            path.join(tmpDir, 'javelin-missiles.json'),
            { 'conquest:vellos_dart_license': 1 },
            ['nova:203', 'nova:204'],
        );
        storesToFlush.push(h.store);

        await h.landAndBuyOutfits(['nova:270', 'nova:134', 'nova:135']);
        // Give the server ledger ammo for IR Missile so any accidental trigger would actually fire.
        h.authority.balance.ammo['nova:135'] = 10;
        const serverPlayer = h.server.entities.get('player')!;
        h.authority.project(serverPlayer);
        await h.step(5);

        const after = await h.fireSpacebar(8);
        expect(after.clientBeams.get('nova:203')).toBeGreaterThan(0);
        expect(after.serverBeams.get('nova:203')).toBeGreaterThan(0);
        expect(after.clientBeams.get('nova:266')).toBeGreaterThan(0);
        expect(after.serverBeams.get('nova:266')).toBeGreaterThan(0);
        // Special turret weaves & consumable secondary missiles must NOT auto-fire on Spacebar.
        expect(after.clientBeams.get('nova:204') ?? 0).toBe(0);
        expect(after.serverBeams.get('nova:204') ?? 0).toBe(0);
        expect(after.clientProjs.get('nova:134')).toBe(0);
        expect(after.serverProjs.get('nova:134')).toBe(0);
    });

    it('does not clobber fireSecondary with firePrimary=false on a Vell-os ship', async () => {
        const h = await createClientServerHarness(
            'nova:173',
            path.join(tmpDir, 'secondary-trigger.json'),
            { 'conquest:vellos_dart_license': 1 },
            ['nova:203'],
        );
        storesToFlush.push(h.store);

        // Select Flower of Spring as active secondary, then press fireSecondary WITHOUT Spacebar.
        h.client.emit(EcsControlEvent, [{ action: 'nextSecondary', state: 'start' }]);
        await h.step(1);
        h.client.emit(EcsControlEvent, [{ action: 'nextSecondary', state: false }]);
        h.client.emit(EcsControlEvent, [{ action: 'fireSecondary', state: 'start' }]);

        let clientFlowerBeams = 0;
        for (let i = 0; i < 6; i++) {
            await h.step(1);
            clientFlowerBeams += h.countBeamsByWeapon(h.client, 'nova:203');
        }
        h.client.emit(EcsControlEvent, [{ action: 'fireSecondary', state: false }]);
        await h.step(3);

        expect(clientFlowerBeams).toBeGreaterThan(0);
    });

    it('rebuilds WeaponsStateComponent, prunes sold WeaponsComponent entries, warms Weapon cache, and updates ShipPhysicsComponent', async () => {
        const { gameData, vellosDart } = createDartConquestGameData({ asyncWeaponCatalog: true });
        const ship = makeShip(vellosDart);
        ship.components.set(ShipDataComponent, vellosDart);
        const weaponsLocal: WeaponsLocalState = new DefaultMap(getDefaultWeaponLocalState);
        weaponsLocal.get('nova:203');
        weaponsLocal.get('nova:129');
        ship.components.set(WeaponsComponent, weaponsLocal);

        const newOutfits: OutfitsState = outfitsStateFromRecord({
            'nova:220': 1,
            'nova:270': 1,
            'conquest:seismic_drill': 1,
        });
        await rebuildShipOutfitComponents(ship, newOutfits, gameData);

        const rebuiltWeapons = ship.components.get(WeaponsStateComponent)!;
        expect(rebuiltWeapons.get('nova:203')?.count).toBe(1);
        expect(rebuiltWeapons.get('nova:266')?.count).toBe(1);
        expect(rebuiltWeapons.has('nova:129')).toBeFalse();
        expect(weaponsLocal.has('nova:203')).toBeTrue();
        expect(weaponsLocal.has('nova:129')).toBeFalse();
        expect(gameData.data.Weapon.getCached('nova:203')?.id).toBe('nova:203');
        expect(gameData.data.Weapon.getCached('nova:266')?.id).toBe('nova:266');
        expect(ship.components.get(ShipPhysicsComponent)!.freeMass).toBe(2);
    });

    it('updates MovementPhysicsComponent, ShieldComponent, ArmorComponent, and IonizationComponent immediately when buying/selling stat outfits in Outfitter', async () => {
        const { gameData, vellosDart } = createDartConquestGameData({ asyncWeaponCatalog: true });
        const upgradeOutfit: OutfitData = {
            ...getDefaultOutfitData(),
            id: 'test:hull_booster',
            name: 'Hull & Drive Booster',
            weapons: {},
            physics: {
                freeMass: 2,
                shield: 250,
                shieldRecharge: 5,
                armor: 75,
                armorRecharge: 2,
                speed: 120,
                acceleration: 80,
                turnRate: 1,
                ionization: 50,
                deionize: 3,
            },
        };
        gameData.data.Outfit.map.set(upgradeOutfit.id, upgradeOutfit);

        const ship = makeShip(vellosDart);
        ship.components.set(ShipDataComponent, vellosDart);
        ship.components.set(PlayerShipSelector, undefined);
        ship.components.set(ShieldComponent, new Stat({
            current: 350,
            max: vellosDart.physics.shield,
            min: 0,
            recharge: vellosDart.physics.shieldRecharge,
        }));
        ship.components.set(ArmorComponent, new Stat({
            current: 90,
            max: vellosDart.physics.armor,
            min: 0,
            recharge: vellosDart.physics.armorRecharge,
        }));
        ship.components.set(IonizationComponent, new Stat({
            current: 20,
            max: vellosDart.physics.ionization,
            min: 0,
            recharge: -vellosDart.physics.deionize,
        }));

        // Buying the booster must raise maxes & movement physics immediately (no stale provider values).
        await rebuildShipOutfitComponents(
            ship,
            outfitsStateFromRecord({ 'nova:220': 1, 'test:hull_booster': 1 }),
            gameData,
        );

        const boostedMovement = ship.components.get(MovementPhysicsComponent)!;
        expect(boostedMovement.maxVelocity).toBe(vellosDart.physics.speed + 120);
        expect(boostedMovement.acceleration).toBe(
            (vellosDart.physics.acceleration + 80) * PLAYER_PHYSICS_MULTIPLIER,
        );
        expect(boostedMovement.turnRate).toBe(
            (vellosDart.physics.turnRate + 1) * PLAYER_PHYSICS_MULTIPLIER,
        );

        const boostedShield = ship.components.get(ShieldComponent)!;
        expect(boostedShield.max).toBe(vellosDart.physics.shield + 250);
        expect(boostedShield.current).toBe(350);
        expect(boostedShield.recharge).toBe(vellosDart.physics.shieldRecharge + 5);

        const boostedArmor = ship.components.get(ArmorComponent)!;
        expect(boostedArmor.max).toBe(vellosDart.physics.armor + 75);
        expect(boostedArmor.current).toBe(90);
        expect(boostedArmor.recharge).toBe(vellosDart.physics.armorRecharge + 2);

        const boostedIon = ship.components.get(IonizationComponent)!;
        expect(boostedIon.max).toBe(vellosDart.physics.ionization + 50);
        expect(boostedIon.current).toBe(20);
        expect(boostedIon.recharge).toBe(-(vellosDart.physics.deionize + 3));

        // Refill to new maxes (as Spaceport.done() does), then sell the booster:
        // current values must clamp down to the base hull maxes immediately.
        boostedShield.current = boostedShield.max;
        boostedArmor.current = boostedArmor.max;
        await rebuildShipOutfitComponents(
            ship,
            outfitsStateFromRecord({ 'nova:220': 1 }),
            gameData,
        );

        expect(ship.components.get(ShieldComponent)!.max).toBe(vellosDart.physics.shield);
        expect(ship.components.get(ShieldComponent)!.current).toBe(vellosDart.physics.shield);
        expect(ship.components.get(ArmorComponent)!.max).toBe(vellosDart.physics.armor);
        expect(ship.components.get(ArmorComponent)!.current).toBe(vellosDart.physics.armor);
        expect(ship.components.get(MovementPhysicsComponent)!.maxVelocity).toBe(vellosDart.physics.speed);
    });

    it('evaluates shouldFireWithPrimaryTrigger accurately across weapon and hull types', () => {
        const primaryBeam = {
            ...getDefaultBeamWeaponData(),
            fireGroup: 'primary' as const,
            ammoType: 'unlimited' as const,
        };
        const fixedPsychicBeam = {
            ...getDefaultBeamWeaponData(),
            fireGroup: 'secondary' as const,
            guidance: 'beam' as const,
            ammoType: ['energy', 0.5] as ['energy', number],
        };
        const summerBloomTurret = {
            ...getDefaultBeamWeaponData(),
            fireGroup: 'secondary' as const,
            guidance: 'beamTurret' as const,
            ammoType: ['energy', 2] as ['energy', number],
        };
        const winterTempestBeam = {
            ...getDefaultBeamWeaponData(),
            fireGroup: 'secondary' as const,
            guidance: 'beam' as const,
            ammoType: ['energy', 15] as ['energy', number],
            damage: { ...getDefaultBeamWeaponData().damage, passThroughShield: 1 },
        };
        const irMissile = {
            ...getDefaultProjectileWeaponData(),
            fireGroup: 'secondary' as const,
            ammoType: ['outfit', 'nova:135'] as ['outfit', string],
        };
        const fighterBay = {
            ...getDefaultBayWeaponData(),
            fireGroup: 'secondary' as const,
        };

        // Primary weapons always fire on Spacebar.
        expect(shouldFireWithPrimaryTrigger(primaryBeam, true, false)).toBeTrue();
        expect(shouldFireWithPrimaryTrigger(primaryBeam, true, true)).toBeTrue();

        // Fixed Vell-os weaves (Flower of Spring / Autumn Petal) stay active on Spacebar even with primary weapons.
        expect(shouldFireWithPrimaryTrigger(fixedPsychicBeam, false, true, true)).toBeTrue();
        expect(shouldFireWithPrimaryTrigger(fixedPsychicBeam, true, true, true)).toBeTrue();

        // Summer Bloom & Winter Tempest stay on Secondary (Shift) when a primary or fixed weave is present,
        // and fall back to Spacebar only if the hull has no primary/fixed beam at all.
        expect(shouldFireWithPrimaryTrigger(summerBloomTurret, false, true, true)).toBeFalse();
        expect(shouldFireWithPrimaryTrigger(summerBloomTurret, true, true, false)).toBeFalse();
        expect(shouldFireWithPrimaryTrigger(summerBloomTurret, false, true, false)).toBeTrue();
        expect(shouldFireWithPrimaryTrigger(winterTempestBeam, false, true, true)).toBeFalse();
        expect(shouldFireWithPrimaryTrigger(winterTempestBeam, false, true, false)).toBeTrue();

        // Non-Vell-os hulls keep standard EV Nova behavior when a primary weapon is installed.
        expect(shouldFireWithPrimaryTrigger(fixedPsychicBeam, false, false)).toBeTrue();
        expect(shouldFireWithPrimaryTrigger(fixedPsychicBeam, true, false)).toBeFalse();

        // Finite consumable missiles never auto-fire on Spacebar once a primary weapon exists.
        expect(shouldFireWithPrimaryTrigger(irMissile, true, true, true)).toBeFalse();
        expect(shouldFireWithPrimaryTrigger(irMissile, true, false)).toBeFalse();
        expect(shouldFireWithPrimaryTrigger(irMissile, false, false)).toBeTrue();

        // Fighter bays never launch on Spacebar.
        expect(shouldFireWithPrimaryTrigger(fighterBay, false, true)).toBeFalse();
        expect(shouldFireWithPrimaryTrigger(fighterBay, true, true)).toBeFalse();
        expect(shouldFireWithPrimaryTrigger(fighterBay, false, false)).toBeFalse();
    });

    it('hides HUD armor bar on armorless / pure-shield Vell-os hulls unless armor outfits raise max > 1', async () => {
        const { shouldHideArmorBar } = await import('./fuel_regen_plugin');
        const vellosZeroArmor = {
            ...getDefaultShipData(),
            id: 'nova:173',
            physics: { ...getDefaultShipData().physics, armor: 0 },
        };
        const vellosOneArmor = {
            ...getDefaultShipData(),
            id: 'nova:174',
            physics: { ...getDefaultShipData().physics, armor: 1 },
        };
        const shuttle = {
            ...getDefaultShipData(),
            id: 'nova:128',
            physics: { ...getDefaultShipData().physics, armor: 40 },
        };

        expect(shouldHideArmorBar(vellosZeroArmor, new Stat({ current: 0, max: 0, recharge: 0 }))).toBeTrue();
        expect(shouldHideArmorBar(vellosOneArmor, new Stat({ current: 1, max: 1, recharge: 0 }))).toBeTrue();
        expect(shouldHideArmorBar(vellosOneArmor, undefined)).toBeTrue();
        expect(shouldHideArmorBar(shuttle, new Stat({ current: 1, max: 1, recharge: 0 }))).toBeTrue();

        // Installing armor plating/nanites on a Vell-os ship makes armor.max > 1 -> armor bar appears!
        expect(shouldHideArmorBar(vellosOneArmor, new Stat({ current: 120, max: 120, recharge: 0 }))).toBeFalse();
        expect(shouldHideArmorBar(shuttle, new Stat({ current: 40, max: 40, recharge: 0 }))).toBeFalse();
    });

    it('visibly drains Vell-os Dart energy during sustained firing at retail regen (5/s), pauses when empty, and recharges smoothly on release', async () => {
        const h = await createClientServerHarness(
            'nova:173',
            path.join(tmpDir, 'vellos-energy-drain.json'),
            { 'conquest:vellos_dart_license': 1 },
            ['nova:203'],
        );
        storesToFlush.push(h.store);

        const serverShip = h.server.entities.get('player')!;
        const clientShip = h.client.entities.get('player')!;
        // Move outside Earth's safe-orbit port defense zone so sustained firing cannot trigger EMP weapon jam
        clientShip.components.get(MovementStateComponent)!.position = new Position(1_500, 0);
        serverShip.components.get(MovementStateComponent)!.position = new Position(1_500, 0);
        const readFuel = (ship: typeof serverShip) => {
            const st = ship.components.get(PlayerStateComponent)!;
            return st.combatResources?.fuel ?? st.fuel ?? 0;
        };

        // Start near 20 energy so sustained Flower of Spring firing (15/s vs retail 5/s regen = -10/s net)
        // drains rapidly to empty within ~2s, then recharges cleanly at 5/s when trigger is released.
        h.authority.balance.fuel = 20;
        h.authority.commit();
        h.authority.project(serverShip);
        await h.step(6);

        const initialServerFuel = readFuel(serverShip);
        expect(initialServerFuel).toBeLessThan(26);

        // Hold Spacebar for 45 ticks (1.5s): fuel MUST visibly drop by ~15 units on server & client!
        h.client.emit(EcsControlEvent, [{ action: 'firePrimary', state: 'start' }]);
        await h.step(45);

        const midServerFuel = readFuel(serverShip);
        const midClientFuel = readFuel(clientShip);
        expect(midServerFuel).toBeLessThan(initialServerFuel - 10);
        expect(midClientFuel).toBeLessThan(initialServerFuel - 8);

        // Keep holding until depleted -> firing pauses when fuel < 0.5 cost and stays near empty
        await h.step(45);
        const depletedServerFuel = readFuel(serverShip);
        expect(depletedServerFuel).toBeLessThan(3);

        // Release Spacebar -> fuel visibly recharges smoothly at 5/s on server & client and never exceeds fuelCapacity (500)
        h.client.emit(EcsControlEvent, [{ action: 'firePrimary', state: false }]);
        await h.step(60); // 2.0s * 5/s = ~10 energy recharged
        const rechargedServerFuel = readFuel(serverShip);
        const rechargedClientFuel = readFuel(clientShip);
        expect(rechargedServerFuel).toBeGreaterThan(depletedServerFuel + 7);
        expect(rechargedClientFuel).toBeGreaterThan(depletedServerFuel + 5);
        expect(rechargedServerFuel).toBeLessThanOrEqual(500);
    });
});
