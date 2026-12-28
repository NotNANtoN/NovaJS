import 'jasmine';
import * as path from 'path';
import * as PIXI from 'pixi.js';
import { Subject } from 'rxjs';
import { MockGameData } from 'novadatainterface/MockGameData';
import { getDefaultOutfitData, OutfitData } from 'novadatainterface/OutfitData';
import { getDefaultPlanetData } from 'novadatainterface/PlanetData';
import { getDefaultShipData, ShipData } from 'novadatainterface/ShipData';
import { getDefaultSystemData } from 'novadatainterface/SystemData';
import {
    getDefaultBayWeaponData,
    getDefaultBeamWeaponData,
    getDefaultProjectileWeaponData,
} from 'novadatainterface/WeaponData';
import { Angle } from 'nova_ecs/datatypes/angle';
import { Position } from 'nova_ecs/datatypes/position';
import { Vector } from 'nova_ecs/datatypes/vector';
import { Entity } from 'nova_ecs/entity';
import { DeltaPlugin } from 'nova_ecs/plugins/delta_plugin';
import { MovementStateComponent } from 'nova_ecs/plugins/movement_plugin';
import { MultiplayerData } from 'nova_ecs/plugins/multiplayer_plugin';
import { TimePlugin, TimeResource } from 'nova_ecs/plugins/time_plugin';
import { World } from 'nova_ecs/world';
import { FilesystemData } from '../server/parsing/FilesystemData';
import { Outfitter } from '../spaceport/outfitter';
import { AnimationComponent } from './animation_plugin';
import { AsteroidPlugin, makeOre } from './asteroid_plugin';
import {
    classifyOutfitCategory,
    classifyUpgradeSubcategory,
    classifyWeaponSubcategory,
    isPurchaseAvailable,
} from './availability_core';
import { BayPlugin } from './bay_plugin';
import {
    CloakDeviceComponent,
    CloakDeviceProvider,
    CloakingPlugin,
} from './cloaking_plugin';
import {
    CombatAuthorityComponent,
    CombatLedger,
} from './combat_resources';
import {
    effectiveArenaOutfitPrice,
    effectiveArenaOutfitSellRefund,
    isCloakOutfitData,
} from './conquest_cargo';
import { ControlEvent } from './controls_plugin';
import { computeUnshieldedTargetArmorDamage } from './death_plugin';
import { EntityBudgetPlugin } from './entity_budget';
import { FireWeaponPlugin, WeaponEntries } from './fire_weapon_plugin';
import { effectiveFuelCapacity } from './fuel';
import { FuelRegenPlugin } from './fuel_regen_plugin';
import { GameDataResource } from './game_data_resource';
import { applyMegaHubPlanetOverrides, MEGA_HUB_SPECS } from './mega_system_hubs';
import { applyOutfitPhysics, loadOutfitWeapons, OutfitsStateComponent } from './outfit_plugin';
import { harvestIntervalMs } from './planetary_harvest_plugin';
import { PlatformPlugin, PlatformResource } from './platform_plugin';
import {
    createInitialPlayerState,
    PlayerState,
    PlayerStateComponent,
    PlayerStorePort,
} from './player_state';
import { ShipComponent, ShipDataComponent, ShipPhysicsComponent } from './ship_plugin';
import {
    PHYSICAL_HULL_DISCIPLINE_REJECTION_MSG,
    VELLOS_ASTRAL_VEIL_ID,
    VELLOS_AUTUMN_PETAL_ID,
    VELLOS_CREATE_DART_ID,
    VELLOS_DART_AMMO_OUTFIT_ID,
    VELLOS_FLOW_DRIVE_ID,
    VELLOS_HARDWARE_REJECTION_MSG,
    VELLOS_MATTER_SIEVE_ID,
    VELLOS_PSYCHIC_DISCIPLINE_IDS,
    VELLOS_SHIELD_CLARITY_ID,
    VELLOS_WINTER_TEMPEST_ID,
} from './vellos_disciplines';
import {
    fireScheduledIntent,
    getBayMaxCapacity,
    WeaponPlugin,
} from './weapon_plugin';

async function loadDiskDisciplines(): Promise<Map<string, OutfitData>> {
    const objectsRoot = path.resolve(process.cwd(), 'nova/objects');
    const fsData = new FilesystemData(objectsRoot, { excludeIdPrefixes: ['debug:'] });
    const loaded = new Map<string, OutfitData>();
    for (const id of [
        ...VELLOS_PSYCHIC_DISCIPLINE_IDS,
        'conquest:vellos_dart_license',
        'conquest:vellos_arrow_license',
        'conquest:vellos_javelin_license',
        'conquest:mining_tractor',
        'conquest:seismic_drill',
        'conquest:hull_nanites',
    ]) {
        loaded.set(id, await fsData.data.Outfit.get(id));
    }
    return loaded;
}

async function createVellosTestFixture() {
    const diskOutfits = await loadDiskDisciplines();
    const gameData = new MockGameData();
    (gameData as any).spriteFromPict = () => new PIXI.Sprite(PIXI.Texture.EMPTY);
    (gameData as any).spriteFromPictAsync = async () => new PIXI.Sprite(PIXI.Texture.EMPTY);
    (gameData as any).textureFromPict = () => PIXI.Texture.EMPTY;
    (gameData as any).textureFromPictAsync = async () => PIXI.Texture.EMPTY;

    for (const outfit of diskOutfits.values()) {
        gameData.data.Outfit.map.set(outfit.id, outfit);
        gameData.data.Outfit.gotten[outfit.id] = outfit;
    }

    // Retail Vell-os weapons & physical hardware fixtures
    const autumnPetalWeapon = {
        ...getDefaultBeamWeaponData(),
        id: 'nova:173',
        name: 'Autumn Petal',
        fireGroup: 'secondary' as const,
        guidance: 'beam' as const,
        ammoType: ['energy', 1.2] as ['energy', number],
    };
    const winterTempestWeapon = {
        ...getDefaultBeamWeaponData(),
        id: 'nova:174',
        name: 'Winter Tempest',
        fireGroup: 'secondary' as const,
        guidance: 'beam' as const,
        ammoType: ['energy', 6] as ['energy', number],
        damage: {
            shield: 30,
            armor: 30,
            ionization: 0,
            ionizationColor: 0,
            passThroughShield: 10,
            knockback: 0,
        },
    };
    const createDartWeapon = {
        ...getDefaultBayWeaponData(),
        id: 'nova:175',
        name: 'Create Dart',
        fireGroup: 'secondary' as const,
        shipID: 'nova:173',
        reload: 300,
        shotSpeed: 100,
    };
    const mediumBlasterWeapon = {
        ...getDefaultProjectileWeaponData(),
        id: 'nova:129',
        name: 'Medium Blaster',
        fireGroup: 'primary' as const,
    };
    const irMissileWeapon = {
        ...getDefaultProjectileWeaponData(),
        id: 'nova:134',
        name: 'IR Missile',
        fireGroup: 'secondary' as const,
        ammoType: ['outfit', 'nova:135'] as ['outfit', string],
    };
    for (const w of [
        autumnPetalWeapon,
        winterTempestWeapon,
        createDartWeapon,
        mediumBlasterWeapon,
        irMissileWeapon,
    ]) {
        gameData.data.Weapon.map.set(w.id, w);
        gameData.data.Weapon.gotten[w.id] = w;
    }

    const retailOutfits: OutfitData[] = [
        {
            ...getDefaultOutfitData(),
            id: 'nova:129',
            name: 'Medium Blaster',
            weapons: { 'nova:129': 1 },
            price: 15_000,
            max: 4,
            flags: 1,
            physics: { freeMass: 4 },
        },
        {
            ...getDefaultOutfitData(),
            id: 'nova:134',
            name: 'IR Missile Launcher',
            weapons: { 'nova:134': 1 },
            price: 20_000,
            max: 2,
            physics: { freeMass: 4 },
        },
        {
            ...getDefaultOutfitData(),
            id: 'nova:135',
            name: 'IR Missile',
            weapons: {},
            price: 750,
            max: 50,
            physics: { freeMass: 0 },
        },
        {
            ...getDefaultOutfitData(),
            id: 'nova:211',
            name: 'Federation Cloaking Device',
            weapons: {},
            cloak: true,
            price: 1_000_000,
            max: 1,
            physics: { freeMass: 10 },
        },
        {
            ...getDefaultOutfitData(),
            id: 'nova:223',
            name: 'Autumn Petal',
            weapons: { 'nova:173': 1 },
            price: 0,
            max: 1,
            flags: 0x0008,
            physics: { freeMass: 0 },
        },
        {
            ...getDefaultOutfitData(),
            id: 'nova:224',
            name: 'Winter Tempest',
            weapons: { 'nova:174': 1 },
            price: 0,
            max: 1,
            flags: 0x0008,
            physics: { freeMass: 0 },
        },
        {
            ...getDefaultOutfitData(),
            id: 'nova:225',
            name: 'Create Dart',
            weapons: { 'nova:175': 1 },
            price: 0,
            max: 1,
            flags: 0x0008,
            physics: { freeMass: 0 },
        },
        {
            ...getDefaultOutfitData(),
            id: 'nova:226',
            name: 'Dart',
            weapons: {},
            price: 0,
            max: 6,
            flags: 0,
            physics: { freeMass: 0 },
        },
        {
            ...getDefaultOutfitData(),
            id: 'nova:336',
            name: 'Vell-os T1 Strength',
            weapons: {},
            price: 0,
            max: 1,
            flags: 0x0008,
            physics: { freeMass: 0 },
        },
    ];
    for (const o of retailOutfits) {
        gameData.data.Outfit.map.set(o.id, o);
        gameData.data.Outfit.gotten[o.id] = o;
    }

    const shuttle: ShipData = {
        ...getDefaultShipData(),
        id: 'nova:128',
        name: 'Shuttle',
        cost: 10_000,
        fuelCapacity: 300,
        maxGuns: 2,
        maxTurrets: 1,
        physics: {
            ...getDefaultShipData().physics,
            freeMass: 40,
            mass: 50,
            energy: 300,
        },
        outfits: {},
    };
    const dart: ShipData = {
        ...getDefaultShipData(),
        id: 'nova:173',
        name: 'Vell-os Dart',
        cost: 0,
        fuelCapacity: 500,
        maxGuns: 2,
        maxTurrets: 1,
        physics: {
            ...getDefaultShipData().physics,
            shield: 400,
            shieldRecharge: 10,
            armor: 1,
            speed: 600,
            acceleration: 400,
            turnRate: 4,
            inertialess: true,
            mass: 40,
            freeMass: 10,
            energy: 500,
            energyRecharge: 5,
        },
        outfits: {},
    };
    const arrow: ShipData = {
        ...dart,
        id: 'nova:174',
        name: 'Vell-os Arrow',
        fuelCapacity: 700,
        physics: {
            ...dart.physics,
            shield: 990,
            shieldRecharge: 18,
            speed: 480,
            acceleration: 350,
            turnRate: 3.6,
            mass: 100,
            freeMass: 20,
            energy: 700,
            energyRecharge: 7.5,
        },
        outfits: {},
    };
    const javelin: ShipData = {
        ...arrow,
        id: 'nova:175',
        name: 'Vell-os Javelin',
        fuelCapacity: 1000,
        physics: {
            ...arrow.physics,
            shield: 1800,
            shieldRecharge: 30,
            speed: 420,
            acceleration: 300,
            turnRate: 3.0,
            mass: 220,
            freeMass: 50,
            energy: 1000,
            energyRecharge: 12,
        },
        outfits: {
            'nova:223': 1,
            'nova:224': 1,
            'nova:225': 1,
            'nova:226': 3,
            'nova:336': 1,
        },
    };
    for (const s of [shuttle, dart, arrow, javelin]) {
        gameData.data.Ship.map.set(s.id, s);
        gameData.data.Ship.gotten[s.id] = s;
    }

    const earth = applyMegaHubPlanetOverrides({
        ...getDefaultPlanetData(),
        id: 'nova:128',
        name: 'Earth',
        position: [0, 0] as [number, number],
        techLevel: 10,
    });
    gameData.data.Planet.map.set(earth.id, earth);
    gameData.data.System.map.set('nova:130', {
        ...getDefaultSystemData(),
        id: 'nova:130',
        name: 'Sol',
        planets: [earth.id],
    });

    const baseIds = Object.getOwnPropertyDescriptor(Object.getPrototypeOf(gameData), 'ids')!.get!;
    Object.defineProperty(gameData, 'ids', {
        configurable: true,
        get: async () => ({
            ...await baseIds.call(gameData),
            Ship: [shuttle.id, dart.id, arrow.id, javelin.id],
            Outfit: [...gameData.data.Outfit.map.keys()],
            Weapon: [...gameData.data.Weapon.map.keys()],
            Planet: [earth.id],
            System: ['nova:130'],
        }),
    });

    return { gameData, diskOutfits, shuttle, dart, arrow, javelin, earth };
}

async function createLedgerSession(
    gameData: MockGameData,
    shipId: string,
    credits = 5_000_000,
    extraInstalled: Record<string, number> = {},
) {
    const hull = await gameData.data.Ship.get(shipId);
    const initial: PlayerState = {
        ...createInitialPlayerState(),
        gameMode: 'ffa_mega',
        currentSystem: 'nova:130',
        shipId,
        credits,
        fuel: hull.fuelCapacity,
        installedOutfits: { ...hull.outfits, ...extraInstalled },
    };
    const store = {
        get: async () => initial,
        saveCombatResources: () => undefined,
    } as unknown as PlayerStorePort;
    const ledger = new CombatLedger(store, gameData);
    await ledger.ready;
    const token = `pilot-${shipId}-${Math.random()}`;
    const authority = await ledger.get(token, 'ffa_mega');
    authority.position = undefined;
    const opened = await ledger.transact(token, {
        action: 'open',
        planet: 'nova:128',
        revision: authority.balance.revision,
        state: authority.state,
    });
    return {
        ledger,
        token,
        authority,
        buy: (item: string, quantity?: number) => ledger.transact(token, {
            action: 'buy',
            planet: 'nova:128',
            item,
            ...(quantity !== undefined ? { quantity } : {}),
            revision: authority.balance.revision,
            state: authority.state,
        }),
        sell: (item: string, quantity?: number) => ledger.transact(token, {
            action: 'sell',
            planet: 'nova:128',
            item,
            ...(quantity !== undefined ? { quantity } : {}),
            revision: authority.balance.revision,
            state: authority.state,
        }),
        buyShip: (item: string) => ledger.transact(token, {
            action: 'ship',
            planet: 'nova:128',
            item,
            revision: authority.balance.revision,
            state: authority.state,
        }),
        opened,
    };
}

describe('Vell-os Earth Conclave psychic upgrade disciplines', () => {
    it('bundles all 7 Outfit JSONs and 4 custom Pict/PictImage assets cleanly in nova/objects', async () => {
        const objectsRoot = path.resolve(process.cwd(), 'nova/objects');
        const fsData = new FilesystemData(objectsRoot, { excludeIdPrefixes: ['debug:'] });
        const ids = await fsData.ids;

        for (const id of VELLOS_PSYCHIC_DISCIPLINE_IDS) {
            expect(ids.Outfit).withContext(`${id} in FilesystemData.ids.Outfit`).toContain(id);
            const outfit = await fsData.data.Outfit.get(id);
            expect(outfit.id).toBe(id);
            expect(outfit.prefix).toBe('conquest');
            expect(outfit.desc.length).toBeGreaterThan(40);
            expect(outfit.desc).not.toMatch(/[\u{1F300}-\u{1FAFF}]/u);
            expect(outfit.desc).not.toMatch(/\[T\d/i);
        }

        const autumn = await fsData.data.Outfit.get(VELLOS_AUTUMN_PETAL_ID);
        expect(autumn.physics.freeMass).toBe(10);
        expect(autumn.max).toBe(1);
        expect(autumn.price).toBe(180_000);
        expect(autumn.weapons).toEqual({ 'nova:173': 1 });
        expect(autumn.pict).toBe('nova:6095');

        const winter = await fsData.data.Outfit.get(VELLOS_WINTER_TEMPEST_ID);
        expect(winter.physics.freeMass).toBe(16);
        expect(winter.max).toBe(1);
        expect(winter.price).toBe(450_000);
        expect(winter.weapons).toEqual({ 'nova:174': 1 });
        expect(winter.pict).toBe('nova:6096');

        const createDart = await fsData.data.Outfit.get(VELLOS_CREATE_DART_ID);
        expect(createDart.physics.freeMass).toBe(14);
        expect(createDart.max).toBe(1);
        expect(createDart.price).toBe(320_000);
        expect(createDart.weapons).toEqual({ 'nova:175': 1 });
        expect(createDart.pict).toBe('nova:6097');

        const clarity = await fsData.data.Outfit.get(VELLOS_SHIELD_CLARITY_ID);
        expect(clarity.physics).toEqual({
            freeMass: 5,
            shield: 120,
            shieldRecharge: 1.2,
            energy: 100,
        });
        expect(clarity.max).toBe(4);
        expect(clarity.price).toBe(95_000);
        expect(clarity.pict).toBe(VELLOS_SHIELD_CLARITY_ID);

        const flow = await fsData.data.Outfit.get(VELLOS_FLOW_DRIVE_ID);
        expect(flow.physics).toEqual({
            freeMass: 4,
            speed: 20,
            acceleration: 45,
            turnRate: 0.55,
            energyRecharge: 1.5,
        });
        expect(flow.max).toBe(3);
        expect(flow.price).toBe(110_000);
        expect(flow.pict).toBe(VELLOS_FLOW_DRIVE_ID);

        const veil = await fsData.data.Outfit.get(VELLOS_ASTRAL_VEIL_ID);
        expect(veil.physics.freeMass).toBe(8);
        expect(veil.max).toBe(1);
        expect(veil.price).toBe(400_000);
        expect(veil.cloak).toBeTrue();
        expect(veil.pict).toBe(VELLOS_ASTRAL_VEIL_ID);

        const sieve = await fsData.data.Outfit.get(VELLOS_MATTER_SIEVE_ID);
        expect(sieve.physics.freeMass).toBe(5);
        expect(sieve.max).toBe(3);
        expect(sieve.price).toBe(75_000);
        expect(sieve.cargoScoop).toBeTrue();
        expect(sieve.pict).toBe(VELLOS_MATTER_SIEVE_ID);

        for (const customPictId of [
            VELLOS_SHIELD_CLARITY_ID,
            VELLOS_FLOW_DRIVE_ID,
            VELLOS_ASTRAL_VEIL_ID,
            VELLOS_MATTER_SIEVE_ID,
        ]) {
            expect(ids.Pict).toContain(customPictId);
            expect(ids.PictImage).toContain(customPictId);
            const pictMeta = await fsData.data.Pict.get(customPictId);
            expect(pictMeta.id).toBe(customPictId);
            const pngBytes = Buffer.from(await fsData.data.PictImage.get(customPictId));
            expect(pngBytes.subarray(0, 8).toString('hex')).toBe('89504e470d0a1a0a');
        }
    });

    it('stocks all 7 psychic disciplines exclusively at Earth Conclave in Arena modes and never leaks into Story Co-op', async () => {
        const diskOutfits = await loadDiskDisciplines();
        const ffaState = { ...createInitialPlayerState(), gameMode: 'ffa_mega' as const };
        const storyState = { ...createInitialPlayerState(), gameMode: 'story' as const };

        for (const hub of MEGA_HUB_SPECS) {
            const planet = applyMegaHubPlanetOverrides({
                ...getDefaultPlanetData(),
                id: hub.planetId,
                name: hub.name,
                techLevel: 10,
            });
            for (const id of VELLOS_PSYCHIC_DISCIPLINE_IDS) {
                const outfit = diskOutfits.get(id)!;
                expect(isPurchaseAvailable(outfit, planet, ffaState))
                    .withContext(`${id} on ${hub.name} (ffa_mega)`)
                    .toBe(hub.allowsVellos);
                expect(isPurchaseAvailable(outfit, planet, storyState))
                    .withContext(`${id} on ${hub.name} (story)`)
                    .toBeFalse();
            }
        }

        // Outfitter tab categorization
        expect(classifyOutfitCategory(diskOutfits.get(VELLOS_AUTUMN_PETAL_ID)!)).toBe('weapons');
        expect(classifyWeaponSubcategory(diskOutfits.get(VELLOS_AUTUMN_PETAL_ID)!)).toBe('blasters');
        expect(classifyOutfitCategory(diskOutfits.get(VELLOS_WINTER_TEMPEST_ID)!)).toBe('weapons');
        expect(classifyOutfitCategory(diskOutfits.get(VELLOS_CREATE_DART_ID)!)).toBe('weapons');
        expect(classifyWeaponSubcategory(diskOutfits.get(VELLOS_CREATE_DART_ID)!)).toBe('bays');
        expect(classifyOutfitCategory(diskOutfits.get(VELLOS_SHIELD_CLARITY_ID)!)).toBe('defenses');
        expect(classifyUpgradeSubcategory(diskOutfits.get(VELLOS_SHIELD_CLARITY_ID)!)).toBe('defenses');
        expect(classifyOutfitCategory(diskOutfits.get(VELLOS_ASTRAL_VEIL_ID)!)).toBe('defenses');
        expect(classifyUpgradeSubcategory(diskOutfits.get(VELLOS_ASTRAL_VEIL_ID)!)).toBe('defenses');
        expect(classifyOutfitCategory(diskOutfits.get(VELLOS_FLOW_DRIVE_ID)!)).toBe('upgrades');
        expect(classifyUpgradeSubcategory(diskOutfits.get(VELLOS_FLOW_DRIVE_ID)!)).toBe('systems');
        expect(classifyOutfitCategory(diskOutfits.get(VELLOS_MATTER_SIEVE_ID)!)).toBe('upgrades');
        expect(classifyUpgradeSubcategory(diskOutfits.get(VELLOS_MATTER_SIEVE_ID)!)).toBe('mining');
        expect(classifyUpgradeSubcategory(diskOutfits.get('conquest:vellos_arrow_license')!)).toBe('licenses');
    });

    it('enforces mass limits and buy/sell across Dart (10t), Arrow (20t), and Javelin (50t) server-authoritatively', async () => {
        const { gameData } = await createVellosTestFixture();

        // Dart (10t): fits Autumn Petal (10t), rejects Winter Tempest (16t) & Create Dart (14t)
        const dartSession = await createLedgerSession(gameData, 'nova:173', 2_000_000, {
            'conquest:vellos_dart_license': 1,
        });
        await expectAsync(dartSession.buy(VELLOS_WINTER_TEMPEST_ID)).toBeRejectedWithError(/No outfit capacity/);
        await expectAsync(dartSession.buy(VELLOS_CREATE_DART_ID)).toBeRejectedWithError(/No outfit capacity/);

        await dartSession.buy(VELLOS_AUTUMN_PETAL_ID);
        expect(dartSession.authority.installedOutfits.get(VELLOS_AUTUMN_PETAL_ID)).toBe(1);
        await expectAsync(dartSession.buy(VELLOS_FLOW_DRIVE_ID)).toBeRejectedWithError(/No outfit capacity/);

        // Sell Autumn Petal -> 10t free -> fit 2x Conclave Clarity Focus (5t each = 10t)
        await dartSession.sell(VELLOS_AUTUMN_PETAL_ID);
        expect(dartSession.authority.installedOutfits.has(VELLOS_AUTUMN_PETAL_ID)).toBeFalse();
        await dartSession.buy(VELLOS_SHIELD_CLARITY_ID, 2);
        expect(dartSession.authority.installedOutfits.get(VELLOS_SHIELD_CLARITY_ID)).toBe(2);
        await expectAsync(dartSession.buy(VELLOS_SHIELD_CLARITY_ID)).toBeRejectedWithError(/No outfit capacity/);

        // Swapping to Shuttle strips psychic disciplines while keeping permanent attunement license
        await dartSession.buyShip('nova:128');
        expect(dartSession.authority.balance.shipId).toBe('nova:128');
        expect(dartSession.authority.installedOutfits.get('conquest:vellos_dart_license')).toBe(1);
        expect(dartSession.authority.installedOutfits.has(VELLOS_SHIELD_CLARITY_ID)).toBeFalse();

        // Arrow (20t): fits Winter Tempest (16t) + Flow-State (4t) = 20t
        const arrowSession = await createLedgerSession(gameData, 'nova:174', 3_000_000);
        await arrowSession.buy(VELLOS_WINTER_TEMPEST_ID);
        await arrowSession.buy(VELLOS_FLOW_DRIVE_ID);
        expect(arrowSession.authority.installedOutfits.get(VELLOS_WINTER_TEMPEST_ID)).toBe(1);
        expect(arrowSession.authority.installedOutfits.get(VELLOS_FLOW_DRIVE_ID)).toBe(1);
        await expectAsync(arrowSession.buy(VELLOS_FLOW_DRIVE_ID)).toBeRejectedWithError(/No outfit capacity/);

        // Sell both and fit Create Dart (14t) + Clarity (5t) = 19t
        await arrowSession.sell(VELLOS_WINTER_TEMPEST_ID);
        await arrowSession.sell(VELLOS_FLOW_DRIVE_ID);
        await arrowSession.buy(VELLOS_CREATE_DART_ID);
        await arrowSession.buy(VELLOS_SHIELD_CLARITY_ID);
        expect(arrowSession.authority.installedOutfits.get(VELLOS_CREATE_DART_ID)).toBe(1);
        expect(arrowSession.authority.balance.ammo[VELLOS_DART_AMMO_OUTFIT_ID]).toBe(2);
        expect(arrowSession.authority.installedOutfits.get(VELLOS_SHIELD_CLARITY_ID)).toBe(1);

        // Arrow with Create Dart can buy additional Dart charges (nova:226) up to max 6
        await arrowSession.buy(VELLOS_DART_AMMO_OUTFIT_ID, 2);
        expect(arrowSession.authority.balance.ammo[VELLOS_DART_AMMO_OUTFIT_ID]).toBe(4);
        await expectAsync(arrowSession.buy('nova:135')).toBeRejectedWithError(/cannot mount physical ship hardware/);

        // Selling Create Dart clears seeded Dart charges cleanly
        await arrowSession.sell(VELLOS_CREATE_DART_ID);
        expect(arrowSession.authority.balance.ammo[VELLOS_DART_AMMO_OUTFIT_ID]).toBe(0);
        expect(arrowSession.authority.installedOutfits.has(VELLOS_DART_AMMO_OUTFIT_ID)).toBeFalse();

        // Javelin (50t): stacks Astral Veil (8t) + 4x Clarity (20t) + 3x Flow (12t) + 2x Matter-Sieve (10t) = 50t
        const javelinSession = await createLedgerSession(gameData, 'nova:175', 5_000_000);
        const beforeVeilCredits = javelinSession.authority.state.credits;
        await javelinSession.buy(VELLOS_ASTRAL_VEIL_ID);
        expect(beforeVeilCredits - javelinSession.authority.state.credits).toBe(400_000);
        await javelinSession.buy(VELLOS_SHIELD_CLARITY_ID, 4);
        await javelinSession.buy(VELLOS_FLOW_DRIVE_ID, 3);
        await javelinSession.buy(VELLOS_MATTER_SIEVE_ID, 2);
        await expectAsync(javelinSession.buy(VELLOS_MATTER_SIEVE_ID)).toBeRejectedWithError(/No outfit capacity/);
        // Duplicate cloak rejected
        await expectAsync(javelinSession.buy(VELLOS_ASTRAL_VEIL_ID)).toBeRejectedWithError(/Outfit unavailable|already installed/);
    });

    it('rejects physical hulls from buying psychic disciplines, rejects Vell-os from physical hardware, and blocks Javelin duplicate stock weapons (server & Outfitter UI)', async () => {
        const { gameData, shuttle, dart, javelin, earth } = await createVellosTestFixture();

        // Server-side checks
        const shuttleSession = await createLedgerSession(gameData, 'nova:128', 5_000_000);
        for (const id of VELLOS_PSYCHIC_DISCIPLINE_IDS) {
            await expectAsync(shuttleSession.buy(id))
                .withContext(`Shuttle buying ${id}`)
                .toBeRejectedWithError(/Only Vell-os psychic projections/);
        }
        // Shuttle CAN still buy Vell-os attunement licenses
        await shuttleSession.buy('conquest:vellos_dart_license');
        expect(shuttleSession.authority.installedOutfits.get('conquest:vellos_dart_license')).toBe(1);

        // Vell-os Dart STILL blocked from physical steel hardware & unowned Dart ammo
        const dartSession = await createLedgerSession(gameData, 'nova:173', 5_000_000);
        for (const physicalId of [
            'nova:129',
            'nova:135',
            'nova:211',
            'conquest:mining_tractor',
            'conquest:seismic_drill',
            'conquest:hull_nanites',
            VELLOS_DART_AMMO_OUTFIT_ID,
        ]) {
            await expectAsync(dartSession.buy(physicalId))
                .withContext(`Dart buying ${physicalId}`)
                .toBeRejectedWithError(/cannot mount physical ship hardware/);
        }

        // Javelin rejected from double-buying Autumn Petal, Winter Tempest, and Create Dart
        const javelinSession = await createLedgerSession(gameData, 'nova:175', 5_000_000);
        await expectAsync(javelinSession.buy(VELLOS_AUTUMN_PETAL_ID))
            .toBeRejectedWithError(/already manifests Autumn Petal natively/);
        await expectAsync(javelinSession.buy(VELLOS_WINTER_TEMPEST_ID))
            .toBeRejectedWithError(/already manifests Winter Tempest natively/);
        await expectAsync(javelinSession.buy(VELLOS_CREATE_DART_ID))
            .toBeRejectedWithError(/already manifests Create Dart natively/);

        // Client Outfitter UI checks (Shuttle vs Javelin vs Dart)
        spyOn(PIXI.CanvasTextMetrics, 'measureText').and.returnValue({
            width: 50,
            height: 12,
            lines: ['test'],
            lineHeight: 12,
            maxLineWidth: 50,
            fontProperties: { ascent: 10, descent: 2, fontSize: 12 },
        } as any);
        const controlEvents = new Subject<ControlEvent>();
        const testOutfitterRejection = async (
            ship: ShipData,
            installed: Map<string, { count: number }>,
            targetId: string,
            expectedFeedback: string,
        ) => {
            const state: PlayerState = {
                ...createInitialPlayerState(),
                gameMode: 'ffa_mega',
                shipId: ship.id,
                credits: 5_000_000,
            };
            const outfitter = new Outfitter(gameData as any, controlEvents);
            outfitter.setPlanetData(earth);
            outfitter.setPlayerState(state);
            outfitter.setShipData(ship);
            const shopSpy = spyOn(outfitter as any, 'executeCombatShopTransaction');
            const p = outfitter.show(installed);
            await new Promise(resolve => setTimeout(resolve, 20));
            expect((outfitter as any).itemGrid.selectId(targetId)).toBeTrue();
            await (outfitter as any).buyOutfit(1);
            expect((outfitter as any).text.feedback.text).toBe(expectedFeedback);
            expect(shopSpy).not.toHaveBeenCalled();
            expect(state.credits).toBe(5_000_000);
            (outfitter as any).done();
            await p;
            outfitter.destroy();
        };

        await testOutfitterRejection(
            shuttle,
            new Map(),
            VELLOS_AUTUMN_PETAL_ID,
            PHYSICAL_HULL_DISCIPLINE_REJECTION_MSG,
        );
        await testOutfitterRejection(
            shuttle,
            new Map(),
            VELLOS_ASTRAL_VEIL_ID,
            PHYSICAL_HULL_DISCIPLINE_REJECTION_MSG,
        );
        await testOutfitterRejection(
            dart,
            new Map(),
            'nova:129',
            VELLOS_HARDWARE_REJECTION_MSG,
        );
        await testOutfitterRejection(
            javelin,
            new Map([['nova:223', { count: 1 }], ['nova:224', { count: 1 }], ['nova:225', { count: 1 }]]),
            VELLOS_AUTUMN_PETAL_ID,
            'This Vell-os projection already manifests Autumn Petal natively.',
        );
        await testOutfitterRejection(
            javelin,
            new Map([['nova:223', { count: 1 }], ['nova:224', { count: 1 }], ['nova:225', { count: 1 }]]),
            VELLOS_WINTER_TEMPEST_ID,
            'This Vell-os projection already manifests Winter Tempest natively.',
        );
        await testOutfitterRejection(
            javelin,
            new Map([['nova:223', { count: 1 }], ['nova:224', { count: 1 }], ['nova:225', { count: 1 }]]),
            VELLOS_CREATE_DART_ID,
            'This Vell-os projection already manifests Create Dart natively.',
        );
    });

    it('mounts retail weapons on Arrow and launches psychic Dart wingmen with Create Dart Focus', async () => {
        const { gameData, arrow } = await createVellosTestFixture();
        const arrowOutfits = new Map([
            [VELLOS_AUTUMN_PETAL_ID, { count: 1 }],
            [VELLOS_WINTER_TEMPEST_ID, { count: 1 }],
            [VELLOS_CREATE_DART_ID, { count: 1 }],
            [VELLOS_DART_AMMO_OUTFIT_ID, { count: 2 }],
        ]);
        const weaponsState = await loadOutfitWeapons(arrowOutfits, gameData);
        expect(weaponsState.get('nova:173')?.count).toBe(1);
        expect(weaponsState.get('nova:174')?.count).toBe(1);
        expect(weaponsState.get('nova:175')?.count).toBe(1);

        // Live server BayWeaponData launch test on Arrow
        const world = new World('arrow-create-dart');
        world.resources.set(GameDataResource, gameData);
        world.addPlugin(TimePlugin);
        world.addPlugin(DeltaPlugin);
        world.addPlugin(PlatformPlugin);
        world.resources.set(PlatformResource, 'node');
        world.addPlugin(EntityBudgetPlugin);
        world.addPlugin(FireWeaponPlugin);
        world.addPlugin(WeaponPlugin);
        world.addPlugin(BayPlugin);

        const session = await createLedgerSession(gameData, 'nova:174', 2_000_000);
        await session.buy(VELLOS_CREATE_DART_ID);
        session.authority.clearLandingState();

        const arrowEnt = new Entity('arrow');
        arrowEnt.components.set(ShipComponent, { id: arrow.id });
        arrowEnt.components.set(ShipDataComponent, arrow);
        arrowEnt.components.set(AnimationComponent, arrow.animation);
        arrowEnt.components.set(OutfitsStateComponent, new Map([
            [VELLOS_CREATE_DART_ID, { count: 1 }],
            [VELLOS_DART_AMMO_OUTFIT_ID, { count: 2 }],
        ]));
        arrowEnt.components.set(PlayerStateComponent, session.authority.state);
        arrowEnt.components.set(CombatAuthorityComponent, session.authority);
        arrowEnt.components.set(MultiplayerData, { owner: 'pilot-arrow' });
        arrowEnt.components.set(MovementStateComponent, {
            accelerating: 0,
            position: new Position(0, 0),
            rotation: new Angle(0),
            turnBack: false,
            turning: 0,
            velocity: new Vector(0, 0),
        });

        const enemy = new Entity('hostile');
        enemy.components.set(ShipComponent, { id: 'nova:128' });
        enemy.components.set(MultiplayerData, { owner: 'enemy-pilot' });
        enemy.components.set(MovementStateComponent, {
            accelerating: 0,
            position: new Position(300, 0),
            rotation: new Angle(0),
            turnBack: false,
            turning: 0,
            velocity: new Vector(0, 0),
        });

        world.entities.set('arrow', arrowEnt);
        world.entities.set('hostile', enemy);

        expect(getBayMaxCapacity(arrowEnt, 'nova:175')).toBe(2);

        const createDartEntry = (await world.resources.get(WeaponEntries)!.get('nova:175'))!;
        expect(createDartEntry).toBeDefined();

        const launched1 = fireScheduledIntent(
            arrowEnt,
            createDartEntry,
            'arrow',
            { seq: 1, weaponId: 'nova:175', seed: 11, exitIndex: 0, target: 'hostile' },
            { burstToken: 1, copy: 0, firstInBurst: true, lastInBurst: true },
            1000,
        );
        const launched2 = fireScheduledIntent(
            arrowEnt,
            createDartEntry,
            'arrow',
            { seq: 2, weaponId: 'nova:175', seed: 12, exitIndex: 0, target: 'hostile' },
            { burstToken: 2, copy: 0, firstInBurst: true, lastInBurst: true },
            1500,
        );
        const launched3 = fireScheduledIntent(
            arrowEnt,
            createDartEntry,
            'arrow',
            { seq: 3, weaponId: 'nova:175', seed: 13, exitIndex: 0, target: 'hostile' },
            { burstToken: 3, copy: 0, firstInBurst: true, lastInBurst: true },
            2000,
        );
        expect(launched1).toBeDefined();
        expect(launched2).toBeDefined();
        expect(launched3).toBeUndefined(); // Cap of 2 psychic Dart charges enforced!
        expect(launched1!.entity.components.get(ShipComponent)?.id).toBe('nova:173');
    });

    it('recognizes Astral Veil as a valid cloak outfit across cloak rules, pricing, and CloakDeviceProvider', async () => {
        const { gameData, diskOutfits } = await createVellosTestFixture();
        const veil = diskOutfits.get(VELLOS_ASTRAL_VEIL_ID)!;

        expect(isCloakOutfitData(veil)).toBeTrue();
        expect(isCloakOutfitData({ id: VELLOS_ASTRAL_VEIL_ID, name: 'Astral Veil' })).toBeTrue();
        expect(effectiveArenaOutfitPrice(veil, true)).toBe(400_000);
        expect(effectiveArenaOutfitSellRefund(veil, true)).toBe(100_000);

        const world = new World('astral-veil-cloak');
        world.resources.set(GameDataResource, gameData);
        world.addPlugin(TimePlugin);
        world.addPlugin(DeltaPlugin);
        world.addPlugin(PlatformPlugin);
        world.resources.set(PlatformResource, 'node');
        world.addPlugin(CloakingPlugin);

        const ship = new Entity('vellos-arrow');
        ship.components.set(OutfitsStateComponent, new Map([[VELLOS_ASTRAL_VEIL_ID, { count: 1 }]]));
        world.entities.set('vellos-arrow', ship);
        world.step();

        expect(CloakDeviceProvider).toBeDefined();
        expect(ship.components.get(CloakDeviceComponent)?.canCloak).toBeTrue();
    });

    it('stacks Telekinetic Matter-Sieve ore pull range, planetary harvest speed, and asteroid fracture damage', async () => {
        const { gameData } = await createVellosTestFixture();

        // 1. Planetary harvest interval accelerates with 1..3 stacks (down to HARVEST_MIN_INTERVAL_MS 600ms)
        const baseInterval = harvestIntervalMs(new Map());
        const stack1 = harvestIntervalMs(new Map([[VELLOS_MATTER_SIEVE_ID, { count: 1 }]]));
        const stack2 = harvestIntervalMs(new Map([[VELLOS_MATTER_SIEVE_ID, { count: 2 }]]));
        const stack3 = harvestIntervalMs(new Map([[VELLOS_MATTER_SIEVE_ID, { count: 3 }]]));
        expect(baseInterval).toBe(1200);
        expect(stack1).toBeLessThan(baseInterval);
        expect(stack2).toBeLessThan(stack1);
        expect(stack3).toBe(600);

        // 2. Asteroid armor damage scales with Telekinetic Matter-Sieve (1 + 1.5 * count)
        const makeShooter = (sieveCount: number) => {
            const e = new Entity('vellos-miner');
            e.components.set(PlayerStateComponent, { ...createInitialPlayerState(), gameMode: 'ffa_mega' });
            e.components.set(OutfitsStateComponent, sieveCount > 0
                ? new Map([[VELLOS_MATTER_SIEVE_ID, { count: sieveCount }]])
                : new Map());
            return e;
        };
        const dmgInput = { shield: 0, armor: 10, ionization: 0, ionizationColor: 0, passThroughShield: 0, knockback: 0 };
        const dmg0 = computeUnshieldedTargetArmorDamage(dmgInput, { isProjectile: false, isShip: false, shooter: makeShooter(0) });
        const dmg1 = computeUnshieldedTargetArmorDamage(dmgInput, { isProjectile: false, isShip: false, shooter: makeShooter(1) });
        const dmg3 = computeUnshieldedTargetArmorDamage(dmgInput, { isProjectile: false, isShip: false, shooter: makeShooter(3) });
        expect(dmg1).toBeCloseTo(dmg0 * 2.5, 5);
        expect(dmg3).toBeCloseTo(dmg0 * 5.5, 5);

        // 3. OrePickupSystem pulls floating ore at 220u with 3x Telekinetic Matter-Sieve (245u radius), not at 0 stacks (95u radius)
        const runOrePullCheck = (sieveCount: number) => {
            const world = new World(`ore-pull-${sieveCount}`);
            world.resources.set(GameDataResource, gameData);
            world.addPlugin(TimePlugin);
            world.addPlugin(DeltaPlugin);
            world.addPlugin(PlatformPlugin);
            world.resources.set(PlatformResource, 'node');
            world.addPlugin(EntityBudgetPlugin);
            world.addPlugin(AsteroidPlugin);
            world.resources.get(TimeResource)!.fixedDelta_ms = 50;

            const collector = new Entity('arrow-collector');
            collector.components.set(PlayerStateComponent, {
                ...createInitialPlayerState(),
                gameMode: 'ffa_mega',
                cargoCapacity: 20,
            });
            collector.components.set(MultiplayerData, { owner: 'pilot-collector' });
            collector.components.set(OutfitsStateComponent, sieveCount > 0
                ? new Map([[VELLOS_MATTER_SIEVE_ID, { count: sieveCount }]])
                : new Map());
            collector.components.set(MovementStateComponent, {
                accelerating: 0,
                position: new Position(0, 0),
                rotation: new Angle(0),
                turnBack: false,
                turning: 0,
                velocity: new Vector(0, 0),
            });
            world.entities.set('collector', collector);

            const ore = makeOre('nova:128', 'Refined Metal', 1, new Position(220, 0), new Vector(0, 0), 0);
            ore.components.set(MultiplayerData, { owner: 'server' });
            world.entities.set('ore', ore);

            world.resources.get(TimeResource)!.time = 5_000;
            world.step();
            return ore.components.get(MovementStateComponent)!.velocity.x;
        };

        expect(runOrePullCheck(0)).toBe(0);
        expect(runOrePullCheck(3)).toBeLessThan(0); // Pulled inward toward x=0!
    });

    it('applies Conclave Clarity Focus and Flow-State Acceleration physics & energy regen cleanly', async () => {
        const { diskOutfits, arrow } = await createVellosTestFixture();
        const clarity = diskOutfits.get(VELLOS_SHIELD_CLARITY_ID)!;
        const flow = diskOutfits.get(VELLOS_FLOW_DRIVE_ID)!;

        const upgraded = applyOutfitPhysics(arrow.physics, [
            [clarity, 2],
            [flow, 3],
        ]);
        expect(upgraded.freeMass).toBe(arrow.physics.freeMass - 2 * 5 - 3 * 4);
        expect(upgraded.shield).toBe(arrow.physics.shield + 240);
        expect(upgraded.shieldRecharge).toBeCloseTo(arrow.physics.shieldRecharge + 2.4, 5);
        expect(upgraded.energy).toBe(arrow.physics.energy + 200);
        expect(upgraded.speed).toBe(arrow.physics.speed + 60);
        expect(upgraded.acceleration).toBe(arrow.physics.acceleration + 135);
        expect(upgraded.turnRate).toBeCloseTo(arrow.physics.turnRate + 1.65, 5);
        expect(upgraded.energyRecharge).toBeCloseTo(arrow.physics.energyRecharge + 4.5, 5);
        expect(effectiveFuelCapacity(arrow, upgraded, arrow.id)).toBe(900);

        // Verify VellosFuelRegenSystem regenerates faster (+4.5/s) AND charges past base 700 up to 900!
        const world = new World('vellos-regen');
        world.addPlugin(TimePlugin);
        world.addPlugin(PlatformPlugin);
        world.resources.set(PlatformResource, 'node');
        world.addPlugin(FuelRegenPlugin);
        world.resources.get(TimeResource)!.fixedDelta_ms = 1000;

        const state = {
            ...createInitialPlayerState(),
            shipId: arrow.id,
            fuel: 700,
        };
        const ship = new Entity('arrow-regen');
        ship.components.set(PlayerStateComponent, state);
        ship.components.set(ShipComponent, { id: arrow.id });
        ship.components.set(ShipDataComponent, arrow);
        ship.components.set(ShipPhysicsComponent, upgraded);
        world.entities.set('arrow-regen', ship);

        world.step();
        // Base Arrow regen (7.5/s) + 3x Flow-State (+4.5/s) = +12.0 units over 1.0s => 712!
        expect(state.fuel).toBeCloseTo(712, 3);
    });

    it('clears stale nova:226 Dart ammo across ship swaps and death respawns (no free Dart leak)', async () => {
        const { gameData, shuttle, arrow } = await createVellosTestFixture();
        const session = await createLedgerSession(gameData, 'nova:174', 5_000_000, {
            'conquest:vellos_arrow_license': 1,
            'conquest:vellos_javelin_license': 1,
        });

        // Buy Dart Projection Focus (seeds 2 Darts) and top up to 6 Darts.
        await session.buy(VELLOS_CREATE_DART_ID);
        await session.buy(VELLOS_DART_AMMO_OUTFIT_ID, 4);
        expect(session.authority.balance.ammo[VELLOS_DART_AMMO_OUTFIT_ID]).toBe(6);

        // 1. Swapping to a Shuttle must zero nova:226 and omit it from authoritativeOutfitEntries.
        await session.buyShip(shuttle.id);
        expect(session.authority.balance.ammo[VELLOS_DART_AMMO_OUTFIT_ID]).toBe(0);
        expect(Object.fromEntries(session.authority.authoritativeOutfitEntries())[VELLOS_DART_AMMO_OUTFIT_ID]).toBeUndefined();

        // 2. Swapping back to an Arrow and buying 6 Darts, then buying a Javelin must reset to 3 (not 6).
        await session.buyShip(arrow.id);
        await session.buy(VELLOS_CREATE_DART_ID);
        await session.buy(VELLOS_DART_AMMO_OUTFIT_ID, 4);
        expect(session.authority.balance.ammo[VELLOS_DART_AMMO_OUTFIT_ID]).toBe(6);
        await session.buyShip('nova:175');
        expect(session.authority.balance.ammo[VELLOS_DART_AMMO_OUTFIT_ID]).toBe(3);

        // 3. Death respawn via replaceHull onto a fresh Arrow must zero nova:226 so re-buying grants 2 (not 6).
        await session.buyShip(arrow.id);
        await session.buy(VELLOS_CREATE_DART_ID);
        await session.buy(VELLOS_DART_AMMO_OUTFIT_ID, 4);
        expect(session.authority.balance.ammo[VELLOS_DART_AMMO_OUTFIT_ID]).toBe(6);

        session.authority.replaceHull(arrow, {
            cargoCapacity: arrow.physics.freeCargo,
            holds: [],
            fuel: arrow.fuelCapacity,
            activeMissions: [],
        });
        expect(session.authority.balance.ammo[VELLOS_DART_AMMO_OUTFIT_ID]).toBe(0);
        expect(Object.fromEntries(session.authority.authoritativeOutfitEntries())[VELLOS_DART_AMMO_OUTFIT_ID]).toBeUndefined();

        // Re-opening and re-buying Create Dart on respawned Arrow seeds exactly 2 Darts.
        await session.ledger.transact(session.token, {
            action: 'open',
            planet: 'nova:128',
            revision: session.authority.balance.revision,
            state: session.authority.state,
        });
        await session.buy(VELLOS_CREATE_DART_ID);
        expect(session.authority.balance.ammo[VELLOS_DART_AMMO_OUTFIT_ID]).toBe(2);
    });

    it('classifies nova:226 Dart under Weapons -> Bays and unlocks it on Javelin even without nova:225 in outfits', async () => {
        const { gameData, earth } = await createVellosTestFixture();
        const dartAmmo = await gameData.data.Outfit.get(VELLOS_DART_AMMO_OUTFIT_ID);
        expect(classifyOutfitCategory(dartAmmo)).toBe('weapons');
        expect(classifyWeaponSubcategory(dartAmmo)).toBe('bays');

        const javelinState: PlayerState = {
            ...createInitialPlayerState(),
            gameMode: 'ffa_mega',
            shipId: 'nova:175',
        };
        expect(isPurchaseAvailable(dartAmmo, earth, javelinState, new Map())).toBeTrue();

        const arrowState: PlayerState = {
            ...createInitialPlayerState(),
            gameMode: 'ffa_mega',
            shipId: 'nova:174',
        };
        expect(isPurchaseAvailable(dartAmmo, earth, arrowState, new Map())).toBeFalse();

        // Server-authority defense: a physical Shuttle spoofing state.shipId = 'nova:175' (Javelin)
        // cannot bypass nova:226 gating in CombatLedger.transact.
        const shuttleSession = await createLedgerSession(gameData, 'nova:128', 5_000_000);
        await expectAsync(
            shuttleSession.ledger.transact(shuttleSession.token, {
                action: 'buy',
                planet: 'nova:128',
                item: VELLOS_DART_AMMO_OUTFIT_ID,
                revision: shuttleSession.authority.balance.revision,
                state: { ...shuttleSession.authority.state, shipId: 'nova:175' },
            }),
        ).toBeRejectedWithError(/Only Vell-os psychic projections/);
        expect(shuttleSession.authority.balance.ammo[VELLOS_DART_AMMO_OUTFIT_ID] ?? 0).toBe(0);
    });

    it('batch Shift+click buy/sell (quantity > 1) on Dart Projection Focus syncs and clears nova:226 in Outfitter', async () => {
        const { gameData, arrow, earth } = await createVellosTestFixture();
        spyOn(PIXI.CanvasTextMetrics, 'measureText').and.returnValue({
            width: 50,
            height: 12,
            lines: ['test'],
            lineHeight: 12,
            maxLineWidth: 50,
            fontProperties: { ascent: 10, descent: 2, fontSize: 12 },
        } as any);
        const controls = new Subject<ControlEvent>();
        const outfitter = new Outfitter(gameData as any, controls);
        const state: PlayerState = {
            ...createInitialPlayerState(),
            gameMode: 'ffa_mega',
            currentSystem: 'nova:130',
            shipId: arrow.id,
            credits: 2_000_000,
        };
        outfitter.setPlanetData(earth);
        outfitter.setPlayerState(state);
        outfitter.setShipData(arrow);

        const initialOutfits = new Map<string, { count: number }>(
            Object.entries(arrow.outfits).map(([id, count]) => [id, { count }]),
        );
        const showPromise = outfitter.show(initialOutfits);
        await new Promise(resolve => setTimeout(resolve, 20));

        expect(outfitter.itemGrid!.selectId(VELLOS_CREATE_DART_ID)).toBeTrue();
        await (outfitter as any).buyOutfit(5);
        expect((outfitter as any).text.feedback.text).toBe('');
        expect((outfitter as any).outfits.get(VELLOS_CREATE_DART_ID)).toBe(1);
        expect((outfitter as any).outfits.get(VELLOS_DART_AMMO_OUTFIT_ID)).toBe(2);

        await (outfitter as any).sellOutfit(5);
        expect((outfitter as any).outfits.get(VELLOS_CREATE_DART_ID)).toBeUndefined();
        expect((outfitter as any).outfits.get(VELLOS_DART_AMMO_OUTFIT_ID)).toBeUndefined();

        (outfitter as any).done();
        await showPromise;
        outfitter.destroy();
    });
});
