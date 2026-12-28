import 'jasmine';
import { MockGameData } from 'novadatainterface/MockGameData';
import { getDefaultOutfitData } from 'novadatainterface/OutfitData';
import { getDefaultPlanetData } from 'novadatainterface/PlanetData';
import { getDefaultShipData } from 'novadatainterface/ShipData';
import { getDefaultSystemData } from 'novadatainterface/SystemData';
import { getDefaultProjectileWeaponData, ProjectileWeaponData } from 'novadatainterface/WeaponData';
import { Position } from 'nova_ecs/datatypes/position';
import { Angle } from 'nova_ecs/datatypes/angle';
import { Vector } from 'nova_ecs/datatypes/vector';
import { Entity } from 'nova_ecs/entity';
import { DeltaPlugin } from 'nova_ecs/plugins/delta_plugin';
import { MovementPhysicsComponent, MovementStateComponent, MovementType } from 'nova_ecs/plugins/movement_plugin';
import { MultiplayerData } from 'nova_ecs/plugins/multiplayer_plugin';
import { TimeResource } from 'nova_ecs/plugins/time_plugin';
import { World } from 'nova_ecs/world';
import { ArenaProtectionStateResource } from './arena_protection_component';
import {
    CombatAuthorityComponent,
    CombatLedger,
    copyCombatResources,
} from './combat_resources';
import { CONQUEST_SOL_PLANET, CONQUEST_SOL_SYSTEM } from './conquest_config';
import { DeathEvent, PlayerDeathComponent } from './damage_events';
import {
    EscortPlugin,
    EscortRetreatAuthoritiesResource,
    EscortRetreatComponent,
    EscortRosterComponent,
    HiredEscortComponent,
    initiateEscortRetreatForOwner,
    makeHiredEscort,
} from './escort_plugin';
import { GameDataResource } from './game_data_resource';
import { ArmorComponent, ShieldComponent } from './health_plugin';
import { OutfitsStateComponent } from './outfit_plugin';
import { PlatformResource } from './platform_plugin';
import {
    createInitialPlayerState,
    PlayerStateComponent,
    toPersistentPlayerState,
} from './player_state';
import { ShipComponent, ShipDataComponent } from './ship_plugin';
import { TargetComponent } from './target_component';
import { WeaponsStateComponent } from './weapons_state';

function makeFleetTestFixture() {
    const gameData = new MockGameData();
    const earth = {
        ...getDefaultPlanetData(),
        id: CONQUEST_SOL_PLANET,
        name: 'Earth',
        position: [0, 0] as [number, number],
        flags: 0x0001 | 0x0002 | 0x0004 | 0x0008,
        canLand: true,
        inhabited: true,
        techLevel: 10,
        hasShipyard: true,
        hasOutfitter: true,
        hasCommodityExchange: true,
        hasBar: true,
    };
    const mars = {
        ...getDefaultPlanetData(),
        id: 'conquest:sol_mars',
        name: 'Mars',
        position: [2_000, 0] as [number, number],
        flags: 0x0001 | 0x0002 | 0x0004 | 0x0008,
        canLand: true,
        inhabited: true,
        techLevel: 10,
        hasShipyard: true,
        hasOutfitter: true,
    };
    const shuttle = {
        ...getDefaultShipData(),
        id: 'nova:128',
        name: 'Shuttle',
        cost: 20_000,
        techLevel: 1,
        cargoCapacity: 20,
        fuelCapacity: 300,
        maxGuns: 2,
        maxTurrets: 1,
        outfits: { 'nova:128': 1 },
        physics: { ...getDefaultShipData().physics, shield: 100, armor: 100, freeMass: 40, speed: 300, acceleration: 300, turnRate: 4 },
    };
    const starbridge = {
        ...getDefaultShipData(),
        id: 'nova:141',
        name: 'Starbridge',
        cost: 400_000,
        techLevel: 1,
        displayWeight: 10,
        cargoCapacity: 35,
        fuelCapacity: 500,
        maxGuns: 4,
        maxTurrets: 2,
        outfits: { 'nova:128': 2, 'nova:136': 1, 'nova:137': 10 },
        physics: { ...getDefaultShipData().physics, shield: 400, armor: 300, freeMass: 60, speed: 400, acceleration: 350, turnRate: 5 },
    };
    const dart = {
        ...getDefaultShipData(),
        id: 'nova:173',
        name: 'Vell-os Dart',
        cost: 0,
        techLevel: 1,
        physics: { ...getDefaultShipData().physics, shield: 200, armor: 100, freeMass: 0 },
    };
    const blaster = {
        ...getDefaultOutfitData(),
        id: 'nova:128',
        name: 'Light Blaster',
        price: 10_000,
        techLevel: 1,
        displayWeight: 10,
        max: 4,
        flags: 1,
        weapons: { 'nova:128': 1 },
        physics: { ...getDefaultOutfitData().physics, freeMass: 5 },
    };
    const launcher = {
        ...getDefaultOutfitData(),
        id: 'nova:136',
        name: 'Radar Missile Launcher',
        price: 30_000,
        techLevel: 1,
        displayWeight: 10,
        max: 2,
        flags: 1,
        weapons: { 'nova:136': 1 },
        physics: { ...getDefaultOutfitData().physics, freeMass: 8 },
    };
    const missileAmmo = {
        ...getDefaultOutfitData(),
        id: 'nova:137',
        name: 'Radar Missile',
        price: 500,
        techLevel: 1,
        displayWeight: 10,
        max: 20,
        flags: 0,
        physics: { ...getDefaultOutfitData().physics, freeMass: 1 },
    };
    const shieldCap = {
        ...getDefaultOutfitData(),
        id: 'nova:195',
        name: 'Shield Buffer',
        price: 25_000,
        techLevel: 1,
        displayWeight: 10,
        max: 4,
        flags: 0,
        physics: { ...getDefaultOutfitData().physics, freeMass: 6, shield: 80 },
    };
    const blasterWeapon: ProjectileWeaponData = {
        ...getDefaultProjectileWeaponData(),
        id: 'nova:128',
        ammoType: 'unlimited',
    };
    const missileWeapon: ProjectileWeaponData = {
        ...getDefaultProjectileWeaponData(),
        id: 'nova:136',
        ammoType: ['outfit', 'nova:137'],
    };
    const sol = {
        ...getDefaultSystemData(),
        id: CONQUEST_SOL_SYSTEM,
        planets: [earth.id, mars.id],
    };

    const shipMap = new Map([
        [shuttle.id, shuttle],
        [starbridge.id, starbridge],
        [dart.id, dart],
    ]);
    const outfitMap = new Map([
        [blaster.id, blaster],
        [launcher.id, launcher],
        [missileAmmo.id, missileAmmo],
        [shieldCap.id, shieldCap],
    ]);
    const planetMap = new Map([
        [earth.id, earth],
        [mars.id, mars],
    ]);
    const weaponMap = new Map([
        [blasterWeapon.id, blasterWeapon],
        [missileWeapon.id, missileWeapon],
    ]);

    gameData.data.Planet.get = async (id: string) => planetMap.get(id) ?? earth;
    gameData.data.System.get = async () => sol;
    gameData.data.Ship.get = async (id: string) => shipMap.get(id) ?? shuttle;
    gameData.data.Ship.getCached = (id: string) => shipMap.get(id);
    gameData.data.Outfit.get = async (id: string) => outfitMap.get(id) ?? blaster;
    gameData.data.Outfit.getCached = (id: string) => outfitMap.get(id);
    gameData.data.Weapon.get = async (id: string) => weaponMap.get(id) ?? blasterWeapon;
    gameData.data.Weapon.getCached = (id: string) => weaponMap.get(id);

    let savedRecord = toPersistentPlayerState({
        ...createInitialPlayerState(),
        gameMode: 'ffa_mega',
        credits: 1_000_000,
        shipId: shuttle.id,
        currentSystem: CONQUEST_SOL_SYSTEM,
        lastLandedPlanet: earth.id,
        lastLandedSystem: CONQUEST_SOL_SYSTEM,
        lastLandedPosition: [0, 0],
        cargoCapacity: 20,
    });

    const store = {
        ready: Promise.resolve(),
        get: async () => savedRecord,
        getOrCreate: async () => savedRecord,
        save: async (_t: string, st: typeof savedRecord) => { savedRecord = st; return 1; },
        saveCombatResources: (
            _t: string,
            balance: NonNullable<typeof savedRecord.combatResources>,
            credits?: number,
            holds?: typeof savedRecord.holds,
            planetHangar?: typeof savedRecord.planetHangar,
            _mode?: string,
            escorts?: typeof savedRecord.escorts,
            cargoCapacity?: number,
            gameDate?: number,
            installedOutfits?: typeof savedRecord.installedOutfits,
        ) => {
            savedRecord.combatResources = copyCombatResources(balance);
            if (credits !== undefined) savedRecord.credits = credits;
            if (holds !== undefined) savedRecord.holds = holds;
            if (planetHangar !== undefined) savedRecord.planetHangar = planetHangar;
            if (escorts !== undefined) savedRecord.escorts = escorts;
            if (cargoCapacity !== undefined) savedRecord.cargoCapacity = cargoCapacity;
            if (gameDate !== undefined) savedRecord.gameDate = gameDate;
            if (installedOutfits !== undefined) savedRecord.installedOutfits = installedOutfits;
            return 1;
        },
        snapshot: async () => ({ id: '1', createdAt: 0, reason: 'manual' as const, state: savedRecord }),
        archiveSnapshot: async () => ({ id: '1', createdAt: 0, reason: 'manual' as const, state: savedRecord }),
        getSnapshots: async () => [],
        getTokenForPeer: () => undefined,
        bindPeerToken: () => {},
        unbindPeerToken: () => {},
        flush: async () => {},
    };

    return {
        gameData,
        store,
        earth,
        mars,
        shuttle,
        starbridge,
        dart,
        blaster,
        launcher,
        missileAmmo,
        shieldCap,
        getSaved: () => savedRecord,
    };
}

describe('Milestone 3: Realistic Fleet Survival & Spaceport Fleet Hangar', () => {
    it('supports buying owned escorts, outfitting/refilling individual escorts, swapping flagships without free heals, and selling escorts', async () => {
        const fx = makeFleetTestFixture();
        const ledger = new CombatLedger(fx.store as never, fx.gameData);
        const token = 'pilot-fleet-1';
        const auth = await ledger.get(token);
        auth.system = CONQUEST_SOL_SYSTEM;
        auth.position = [1_450, 0];

        // Open Earth spaceport
        let res = await ledger.transact(token, {
            action: 'open',
            planet: fx.earth.id,
            revision: auth.balance.revision,
            state: auth.state,
        });
        expect(res.landed).toBe(fx.earth.id);

        // Reject buying Vell-os psychic projection as owned fleet ship
        await expectAsync(ledger.transact(token, {
            action: 'fleet_buy_ship',
            planet: fx.earth.id,
            item: fx.dart.id,
            revision: auth.balance.revision,
            state: auth.state,
        })).toBeRejectedWithError(/Vell-os psychic projections/);

        // Buy owned Starbridge directly into Fleet Hangar without trading in Shuttle
        res = await ledger.transact(token, {
            action: 'fleet_buy_ship',
            planet: fx.earth.id,
            item: fx.starbridge.id,
            revision: auth.balance.revision,
            state: auth.state,
        });
        expect(res.balance.shipId).toBe(fx.shuttle.id);
        expect(res.credits).toBe(600_000);
        expect(res.escorts?.length).toBe(1);
        const es = res.escorts![0]!;
        expect(es.owned).toBeTrue();
        expect(es.dailyPay).toBe(0);
        expect(es.shipId).toBe(fx.starbridge.id);
        expect(res.cargoCapacity).toBe(55); // 20 Shuttle + 35 Starbridge

        // Install a Shield Capacitor on the individual escort
        res = await ledger.transact(token, {
            action: 'fleet_buy_outfit',
            planet: fx.earth.id,
            item: fx.shieldCap.id,
            escortId: es.id,
            revision: auth.balance.revision,
            state: auth.state,
        });
        expect(res.credits).toBe(575_000);
        expect(res.escorts![0]!.outfits?.[fx.shieldCap.id]).toBe(1);
        expect(res.escorts![0]!.maxShield).toBe(480); // 400 + 80

        // Simulate real damage & depleted missiles on the escort (no free heal!)
        auth.state.escorts![0]!.shield = 120;
        auth.state.escorts![0]!.armor = 90;
        auth.state.escorts![0]!.dockedAtMs = Date.now();
        auth.state.escorts![0]!.outfits![fx.missileAmmo.id] = 4;

        // Refill missile ammo on this specific escort (4 -> 20 = 16 missiles * 500 = 8,000 cr)
        res = await ledger.transact(token, {
            action: 'fleet_refill_ammo',
            planet: fx.earth.id,
            item: es.id,
            revision: auth.balance.revision,
            state: auth.state,
        });
        expect(res.credits).toBe(567_000);
        expect(res.escorts![0]!.outfits?.[fx.missileAmmo.id]).toBe(20);

        // Swap flagship into the damaged Starbridge — must NOT grant a free full heal!
        auth.state.escorts![0]!.dockedAtMs = Date.now();
        res = await ledger.transact(token, {
            action: 'fleet_swap_flagship',
            planet: fx.earth.id,
            item: es.id,
            revision: auth.balance.revision,
            state: auth.state,
        });
        expect(res.balance.shipId).toBe(fx.starbridge.id);
        expect(res.repairedHealth?.complete).toBeFalse();
        expect(res.repairedHealth!.shield!).toBeLessThan(160);
        expect(res.repairedHealth!.armor!).toBeLessThan(120);
        expect(res.installedOutfits?.[fx.shieldCap.id]).toBe(1);
        expect(res.escorts?.length).toBe(1);
        expect(res.escorts![0]!.shipId).toBe(fx.shuttle.id);
        expect(res.escorts![0]!.owned).toBeTrue();

        // Reject swapping with an escort parked at another planet (Mars)
        auth.state.escorts![0]!.dockedAtPlanetId = fx.mars.id;
        await expectAsync(ledger.transact(token, {
            action: 'fleet_swap_flagship',
            planet: fx.earth.id,
            item: auth.state.escorts![0]!.id,
            revision: auth.balance.revision,
            state: auth.state,
        })).toBeRejectedWithError(/must be docked at this spaceport/);

        // Bring Shuttle back to Earth and sell it for 80% hull value (16,000 cr)
        auth.state.escorts![0]!.dockedAtPlanetId = fx.earth.id;
        res = await ledger.transact(token, {
            action: 'fleet_sell_ship',
            planet: fx.earth.id,
            item: auth.state.escorts![0]!.id,
            revision: auth.balance.revision,
            state: auth.state,
        });
        expect(res.escorts?.length).toBe(0);
        expect(res.credits).toBe(567_000 + 16_000);
        expect(res.cargoCapacity).toBe(35);
    });

    it('prevents free dock-undock full heals on escorts via gradual 25%/s repair', async () => {
        const fx = makeFleetTestFixture();
        const ledger = new CombatLedger(fx.store as never, fx.gameData);
        const token = 'pilot-no-free-heal';
        const auth = await ledger.get(token);
        auth.system = CONQUEST_SOL_SYSTEM;
        auth.position = [1_450, 0];
        auth.state.escorts = [{
            id: 'es-damaged',
            shipId: fx.starbridge.id,
            dailyPay: 0,
            owned: true,
            shield: 40,
            armor: 60,
            maxShield: 400,
            maxArmor: 300,
        }];

        // Open Earth spaceport and immediately depart (< 50ms)
        await ledger.transact(token, {
            action: 'open',
            planet: fx.earth.id,
            revision: auth.balance.revision,
            state: auth.state,
        });
        const closeRes = await ledger.transact(token, {
            action: 'close',
            planet: fx.earth.id,
            revision: auth.balance.revision,
            state: auth.state,
        });
        const after = closeRes.escorts![0]!;
        expect(after.dockedAtPlanetId).toBeUndefined();
        expect(after.shield!).toBeLessThan(80);
        expect(after.armor!).toBeLessThan(95);
    });

    it('retreats surviving escorts to nearest safe hub on flagship death, saves surviving HP on arrival, and permanently removes destroyed retreating escorts', async () => {
        const fx = makeFleetTestFixture();
        const ledger = new CombatLedger(fx.store as never, fx.gameData);
        const token = 'pilot-retreat-1';
        const auth = await ledger.get(token);
        auth.system = CONQUEST_SOL_SYSTEM;

        const world = new World('retreat-test');
        world.resources.set(PlatformResource, 'node');
        world.resources.set(GameDataResource, fx.gameData);
        world.resources.set(TimeResource, { time: 1_000, delta_ms: 50, delta_s: 0.05, frame: 1 });
        world.resources.set(ArenaProtectionStateResource, {
            inhabitedPorts: [
                { id: fx.earth.id, name: 'Earth', x: 0, y: 0, radius: 220 },
                { id: fx.mars.id, name: 'Mars', x: 2_000, y: 0, radius: 220 },
            ],
            spawnTimes: new Map(),
            outsideCombatPairs: new Map(),
            portHostility: new Map(),
            portWarned: new Map(),
        } as never);
        world.addPlugin(DeltaPlugin);
        world.addPlugin(EscortPlugin);

        const contractA = { id: 'es-survive', shipId: fx.starbridge.id, dailyPay: 0, owned: true, shield: 150, armor: 180, maxShield: 400, maxArmor: 300 };
        const contractB = { id: 'es-doomed', shipId: fx.shuttle.id, dailyPay: 0, owned: true, shield: 10, armor: 15, maxShield: 100, maxArmor: 100 };
        auth.state.escorts = [contractA, contractB];

        const ownerUuid = 'flagship-owner';
        const owner = new Entity(ownerUuid);
        owner.components.set(PlayerStateComponent, auth.state);
        owner.components.set(EscortRosterComponent, { contracts: [contractA, contractB] });
        owner.components.set(CombatAuthorityComponent, auth);
        owner.components.set(MultiplayerData, { owner: 'peer-1' });
        owner.components.set(ShipComponent, { id: fx.shuttle.id });
        owner.components.set(ShipDataComponent, fx.shuttle);
        owner.components.set(MovementStateComponent, {
            position: new Position(1_850, 0),
            velocity: new Vector(0, 0),
            rotation: new Angle(0),
            accelerating: 0,
            turning: 0,
            turnBack: false,
            turnTo: null,
        });
        world.entities.set(ownerUuid, owner);

        // Spawn two damaged escorts near Mars (x=1,920 -> nearest hub is Mars at x=2,000!)
        const esA = makeHiredEscort(fx.starbridge, ownerUuid, contractA.id, 0, owner.components.get(MovementStateComponent)!, 'wedge', contractA);
        esA.components.get(MovementStateComponent)!.position = new Position(1_920, 0);
        esA.components.set(MovementPhysicsComponent, {
            maxVelocity: 400, acceleration: 350, turnRate: 5, movementType: MovementType.INERTIAL,
        });
        esA.components.set(TargetComponent, { target: 'enemy-1' });
        esA.components.set(WeaponsStateComponent, new Map([['nova:128', { firing: true, count: 1, mode: 'primary', fireCount: 0, lastFired: 0 }]]) as never);
        world.entities.set('escort-a', esA);

        const esB = makeHiredEscort(fx.shuttle, ownerUuid, contractB.id, 1, owner.components.get(MovementStateComponent)!, 'wedge', contractB);
        esB.components.get(MovementStateComponent)!.position = new Position(1_100, 0);
        esB.components.set(MovementPhysicsComponent, {
            maxVelocity: 300, acceleration: 300, turnRate: 4, movementType: MovementType.INERTIAL,
        });
        world.entities.set('escort-b', esB);

        // Flagship is destroyed!
        owner.components.set(PlayerDeathComponent, {
            wreckPosition: [1_850, 0],
            visualFallbackAt: 5_000,
            outcome: 'escaped',
        });
        const count = initiateEscortRetreatForOwner(
            ownerUuid,
            owner,
            world.entities,
            world.resources.get(ArenaProtectionStateResource),
            world.resources.get(EscortRetreatAuthoritiesResource),
            1_000,
        );
        expect(count).toBe(2);

        // Both escorts broke off combat, silenced weapons, and targeted Mars (nearest hub)
        expect(esA.components.get(TargetComponent)?.target).toBeUndefined();
        expect(esA.components.get(WeaponsStateComponent)?.get('nova:128')?.firing).toBeFalse();
        expect(esA.components.get(EscortRetreatComponent)?.targetPlanetId).toBe(fx.mars.id);
        expect(esB.components.get(EscortRetreatComponent)?.targetPlanetId).toBe(fx.mars.id);

        // Simulate owner relocating / leaving world while escorts are mid-retreat!
        world.entities.delete(ownerUuid);
        world.step();

        // Escort A was within 150u of Mars -> safely docked into authority at Mars with surviving HP!
        expect(world.entities.has('escort-a')).toBeFalse();
        const savedA = auth.state.escorts?.find(c => c.id === contractA.id);
        expect(savedA).toBeDefined();
        expect(savedA?.dockedAtPlanetId).toBe(fx.mars.id);
        expect(savedA?.shield).toBeCloseTo(150, 0);
        expect(savedA?.armor).toBeCloseTo(180, 0);

        // Escort B is STILL alive in space mid-retreat (RemoveDismissedEscorts did NOT delete it!)
        expect(world.entities.has('escort-b')).toBeTrue();

        // Enemy intercepts and destroys Escort B on its way to Mars -> permanently gone from authority!
        world.emit(DeathEvent, { time: 1_050, delta_ms: 50, delta_s: 0.05, frame: 2 }, ['escort-b']);
        world.step();
        expect(auth.state.escorts?.some(c => c.id === contractB.id)).toBeFalse();
        expect(auth.state.escorts?.length).toBe(1);
    });
});
