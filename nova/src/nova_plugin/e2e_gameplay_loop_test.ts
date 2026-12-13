import 'jasmine';
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { getDefaultGovtData } from 'novadatainterface/GovtData';
import { getDefaultMissionData } from 'novadatainterface/MissionData';
import { MockGameData } from 'novadatainterface/MockGameData';
import { getDefaultOutfitData } from 'novadatainterface/OutfitData';
import { getDefaultPlanetData } from 'novadatainterface/PlanetData';
import { getDefaultShipData } from 'novadatainterface/ShipData';
import { getDefaultSpriteSheetData } from 'novadatainterface/SpriteSheetData';
import { getDefaultSystemData } from 'novadatainterface/SystemData';
import { getDefaultProjectileWeaponData } from 'novadatainterface/WeaponData';
import { Angle } from 'nova_ecs/datatypes/angle';
import { Position } from 'nova_ecs/datatypes/position';
import { Vector } from 'nova_ecs/datatypes/vector';
import { isRight } from 'nova_ecs/either';
import { DeterministicDelayedNetwork } from 'nova_ecs/plugins/delayed_network';
import { MovementStateComponent } from 'nova_ecs/plugins/movement_plugin';
import { Comms, multiplayer, MultiplayerData } from 'nova_ecs/plugins/multiplayer_plugin';
import { SerializerResource } from 'nova_ecs/plugins/serializer_plugin';
import { TimeResource } from 'nova_ecs/plugins/time_plugin';
import { PlayerStore } from '../server/player_store';
import {
    BoardingInventoryComponent,
    BoardingNoticeComponent,
    BoardingOutcomeComponent,
    BoardingRequestComponent,
    BoardingStateComponent,
} from './boarding_plugin';
import {
    applyCombatReceipt,
    CombatAuthorityComponent,
    CombatLedger,
} from './combat_resources';
import { ControlStateEvent } from './control_state_event';
import { EcsControlEvent } from './controls_plugin';
import { DisabledComponent, DisableOnZeroArmorComponent } from './death_plugin';
import { DestructionStartedComponent } from './destruction_state';
import { FUEL_PER_JUMP } from './fuel';
import { ArmorComponent, ShieldComponent } from './health_plugin';
import { FinishJumpEvent, JumpRouteComponent, JumpStateComponent } from './jump_plugin';
import { makeShip } from './make_ship';
import { makeSystem } from './make_system';
import { acceptMission, MissionRuntime } from './mission_plugin';
import { makeNpc } from './npc_plugin';
import { OutfitsStateComponent } from './outfit_plugin';
import { landingDecision, PlanetComponent } from './planet_plugin';
import { PlatformResource } from './platform_plugin';
import { PlayerShipSelector } from './player_ship_plugin';
import {
    cloneDecodedPlayerState,
    createInitialPlayerState,
    decodePlayerState,
    PlayerStateComponent,
    setCargoCapacity,
    toPersistentPlayerState,
} from './player_state';
import { restoreStoredShip } from './restore_stored_ship';
import { ShipComponent, ShipDataComponent } from './ship_plugin';
import {
    ControlPlayerShip,
    ControlStateResource,
    UpdateControlState,
} from './ship_controller_plugin';
import { TargetComponent } from './target_component';
import { buyCommodity, heldCommodityTons, sellCommodity } from './trade_model';
import { WeaponEntries } from './fire_weapon_plugin';
import { WeaponsStateComponent } from './weapons_state';

function createE2EGameData() {
    const gameData = new MockGameData();

    // Provide a real convex polygon hull on the default sprite sheet so
    // CollisionsPlugin detects real projectile-to-ship impacts.
    const defaultSheet = getDefaultSpriteSheetData();
    const boxHull: [number, number][] = [[-24, -24], [24, -24], [24, 24], [-24, 24]];
    const sheetWithHull = { ...defaultSheet, hulls: [[boxHull]] };
    gameData.data.SpriteSheet.map.set(defaultSheet.id, sheetWithHull);
    gameData.data.SpriteSheet.map.set('default', sheetWithHull);

    const blasterWeapon = {
        ...getDefaultProjectileWeaponData(),
        id: 'nova:300',
        name: 'Light Blaster',
        damage: {
            shield: 50,
            armor: 50,
            ionization: 0,
            ionizationColor: 0,
            passThroughShield: 0,
            knockback: 0,
        },
        reload: 150,
        shotSpeed: 600,
        shotDuration: 1200,
        accuracy: 0,
        guidance: 'unguided' as const,
        ammoType: 'unlimited' as const,
        exitType: 'center' as const,
    };
    const rocketWeapon = {
        ...getDefaultProjectileWeaponData(),
        id: 'nova:301',
        name: 'Rocket Launcher',
        ammoType: ['outfit', 'nova:202'] as ['outfit', string],
    };
    gameData.data.Weapon.map.set(blasterWeapon.id, blasterWeapon);
    gameData.data.Weapon.map.set(rocketWeapon.id, rocketWeapon);

    const blasterOutfit = {
        ...getDefaultOutfitData(),
        id: 'nova:200',
        name: 'Light Blaster',
        price: 1500,
        mass: 2,
        max: 4,
        techLevel: 1,
        displayWeight: 10,
        weapons: { [blasterWeapon.id]: 1 },
    };
    const rocketAmmoOutfit = {
        ...getDefaultOutfitData(),
        id: 'nova:202',
        name: 'Rocket',
        price: 500,
        mass: 0,
        max: 20,
        techLevel: 1,
        displayWeight: 10,
    };
    gameData.data.Outfit.map.set(blasterOutfit.id, blasterOutfit);
    gameData.data.Outfit.map.set(rocketAmmoOutfit.id, rocketAmmoOutfit);

    const shuttle = {
        ...getDefaultShipData(),
        id: 'nova:128',
        name: 'Shuttle',
        cost: 10_000,
        techLevel: 1,
        displayWeight: 10,
        cargoCapacity: 20,
        fuelCapacity: 500,
        freeMass: 20,
        outfits: { [blasterOutfit.id]: 1 },
        physics: {
            ...getDefaultShipData().physics,
            acceleration: 300,
            maxVelocity: 350,
            turnRate: 4,
            shield: 100,
            armor: 80,
            energy: 300,
            ionization: 100,
        },
    };
    const starbridge = {
        ...getDefaultShipData(),
        id: 'nova:140',
        name: 'Starbridge',
        cost: 25_000,
        techLevel: 1,
        displayWeight: 20,
        buyRandom: 100,
        cargoCapacity: 50,
        fuelCapacity: 500,
        freeMass: 40,
        outfits: { [blasterOutfit.id]: 2 },
        physics: {
            ...getDefaultShipData().physics,
            acceleration: 420,
            maxVelocity: 480,
            turnRate: 5,
            shield: 300,
            armor: 200,
            energy: 500,
            ionization: 200,
        },
    };
    const raiderHull = {
        ...getDefaultShipData(),
        id: 'nova:141',
        name: 'Pirate Viper',
        cost: 15_000,
        cargoCapacity: 10,
        outfits: {},
        physics: {
            ...getDefaultShipData().physics,
            shield: 20,
            armor: 20,
            shieldRecharge: 0,
            armorRecharge: 0,
            acceleration: 0,
            maxVelocity: 0,
            turnRate: 0,
        },
    };
    gameData.data.Ship.map.set(shuttle.id, shuttle);
    gameData.data.Ship.map.set(starbridge.id, starbridge);
    gameData.data.Ship.map.set(raiderHull.id, raiderHull);

    const earth = {
        ...getDefaultPlanetData(),
        id: 'nova:128',
        name: 'Earth',
        position: [0, 0] as [number, number],
        techLevel: 10,
        flags: 0x0001 | 0x0002 | 0x0004 | 0x0008 | 0x0010 | 0x0020 | 0x0040 | 0x0080,
        canLand: true,
        inhabited: true,
        hasOutfitter: true,
        hasShipyard: true,
        hasTradeCenter: true,
        hasBar: true,
        hasMissionBbs: true,
    };
    const newHope = {
        ...getDefaultPlanetData(),
        id: 'nova:129',
        name: 'New Hope',
        position: [0, 0] as [number, number],
        techLevel: 10,
        canLand: true,
        inhabited: true,
    };
    gameData.data.Planet.map.set(earth.id, earth);
    gameData.data.Planet.map.set(newHope.id, newHope);

    const sol = {
        ...getDefaultSystemData(),
        id: 'nova:130',
        name: 'Sol',
        position: [0, 0] as [number, number],
        planets: [earth.id],
        links: ['nova:131'],
        npcs: [],
        asteroids: 0,
    };
    const alphaCentauri = {
        ...getDefaultSystemData(),
        id: 'nova:131',
        name: 'Alpha Centauri',
        position: [120, 0] as [number, number],
        planets: [newHope.id],
        links: ['nova:130'],
        npcs: [],
        asteroids: 0,
    };
    gameData.data.System.map.set(sol.id, sol);
    gameData.data.System.map.set(alphaCentauri.id, alphaCentauri);

    gameData.data.Govt.map.set('nova:128', {
        ...getDefaultGovtData(),
        id: 'nova:128',
        name: 'Federation',
    });

    const deliveryMission = {
        ...getDefaultMissionData(),
        id: 'nova:400',
        name: 'Medical Supplies to New Hope',
        availStel: 128,
        travelStel: 129,
        returnStel: -1,
        cargoType: 2, // Medical Supplies
        cargoQty: 5,
        dropOffMode: 0,
        payVal: 5_000,
        onAccept: 'b10',
        onSuccess: 'b11',
    };
    gameData.data.Mission.map.set(deliveryMission.id, deliveryMission);

    return {
        gameData,
        shuttle,
        starbridge,
        raiderHull,
        earth,
        newHope,
        sol,
        alphaCentauri,
        blasterOutfit,
        rocketAmmoOutfit,
        deliveryMission,
    };
}

describe('E2E core gameplay loop', () => {
    let tmpDir: string;

    beforeEach(async () => {
        tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'novajs-e2e-'));
    });

    afterEach(async () => {
        await fs.rm(tmpDir, { recursive: true, force: true });
    });

    it('runs spawn, flight, targeting, combat, boarding, landing, trade, outfitter, shipyard, missions, jump, and save/reload end-to-end', async () => {
        const fixtures = createE2EGameData();
        const { gameData, shuttle, starbridge, raiderHull, earth, newHope, deliveryMission } = fixtures;
        const storePath = path.join(tmpDir, 'players.json');
        const store = new PlayerStore(storePath);
        const token = 'e2e-pilot-token';

        const initial = createInitialPlayerState();
        initial.pilotName = 'Commander Vance';
        initial.shipName = 'Endeavour';
        initial.credits = 40_000;
        initial.fuel = 3 * FUEL_PER_JUMP;
        initial.shipId = shuttle.id;
        initial.currentSystem = 'nova:130';
        initial.cargoCapacity = shuttle.cargoCapacity;
        await store.save(token, toPersistentPlayerState(initial));

        const ledger = new CombatLedger(store, gameData);
        const authority = await ledger.get(token);

        // Build real networked server + client star system worlds via makeSystem.
        const network = new DeterministicDelayedNetwork({ delays: [20], frameMs: 1000 / 30 });
        const server = makeSystem('nova:130', gameData, store);
        server.resources.set(PlatformResource, 'node');
        await server.addPlugin(multiplayer(network.connect('server')));

        const client = makeSystem('nova:130', gameData);
        client.resources.set(PlatformResource, 'browser');
        // Attach the ship control systems directly on the headless client world
        // (skipping DOM KeyboardPlugin which requires browser `window`).
        client.resources.set(ControlStateResource, new Map());
        client.addSystem(ControlPlayerShip);
        client.addSystem(UpdateControlState);
        await client.addPlugin(multiplayer(network.connect('pilot'), undefined, {
            inputPrediction: true,
        }));

        for (const world of [server, client]) {
            world.resources.get(TimeResource)!.fixedDelta_ms = 1000 / 30;
            world.singletonEntity.components.get(Comms)!.admins = new Set(['server']);
        }
        await gameData.data.System.get('nova:130');
        await gameData.data.System.get('nova:131');
        await gameData.data.Weapon.get('nova:300');
        await gameData.data.Weapon.get('nova:301');

        let totalTicks = 0;
        const step = async (ticks = 1) => {
            for (let i = 0; i < ticks; i++) {
                client.step();
                server.step();
                network.advance();
                totalTicks++;
                if ((totalTicks & 3) === 0) {
                    await new Promise(resolve => setTimeout(resolve, 0));
                } else {
                    await Promise.resolve();
                }
            }
        };

        // 1. PILOT SPAWN & REPLICATION
        const playerShip = makeShip(shuttle);
        playerShip.components.set(PlayerStateComponent, initial);
        playerShip.components.set(MultiplayerData, { owner: 'pilot' });
        playerShip.components.set(PlayerShipSelector, undefined);
        client.entities.set('player', playerShip);
        await step(45);

        const serverPlayer = server.entities.get('player');
        expect(serverPlayer).toBeDefined();
        expect(serverPlayer!.components.get(ShipDataComponent)?.name).toBe('Shuttle');
        expect(client.entities.get('player')!.components.get(ShipDataComponent)?.name).toBe('Shuttle');
        expect(server.entities.get('planet nova:128')?.components.get(PlanetComponent)?.id).toBe('nova:128');
        expect(client.entities.get('planet nova:128')?.components.get(PlanetComponent)?.id).toBe('nova:128');

        // Bind server-side CombatAuthority (as ServerPlugin does on real sessions).
        serverPlayer!.components.set(CombatAuthorityComponent, authority);
        authority.project(serverPlayer!);
        await step(10);

        // 2. FLIGHT MOVEMENT (via EcsControlEvent -> UpdateControlState -> ControlPlayerShip -> MovementSystem)
        const startPos = {
            x: client.entities.get('player')!.components.get(MovementStateComponent)!.position.x,
            y: client.entities.get('player')!.components.get(MovementStateComponent)!.position.y,
        };
        const startAngle = client.entities.get('player')!.components.get(MovementStateComponent)!.rotation.angle;
        client.emit(EcsControlEvent, [
            { action: 'accelerate', state: 'start' },
            { action: 'turnRight', state: 'start' },
        ]);
        await step(25);
        client.emit(EcsControlEvent, [
            { action: 'accelerate', state: false },
            { action: 'turnRight', state: false },
        ]);
        await step(15);

        const movedClient = client.entities.get('player')!.components.get(MovementStateComponent)!;
        const movedServer = server.entities.get('player')!.components.get(MovementStateComponent)!;
        const movedDistance = Math.hypot(
            movedClient.position.x - startPos.x,
            movedClient.position.y - startPos.y,
        );
        expect(movedDistance).toBeGreaterThan(20);
        expect(movedClient.rotation.angle).not.toBeCloseTo(startAngle, 3);
        expect(Math.hypot(
            movedServer.position.x - startPos.x,
            movedServer.position.y - startPos.y,
        )).toBeGreaterThan(10);

        // 3. TARGET SELECTION & COMBAT (WEAPON FIRING -> DAMAGE -> KILL)
        await client.resources.get(WeaponEntries)!.get('nova:300');
        await server.resources.get(WeaponEntries)!.get('nova:300');
        // Bring player to rest and place a fragile pirate raider directly along the
        // player's nose so unguided Light Blaster bolts strike it cleanly.
        const serverPlayerMove = server.entities.get('player')!.components.get(MovementStateComponent)!;
        serverPlayerMove.velocity = new Vector(0, 0);
        serverPlayerMove.accelerating = 0;
        serverPlayerMove.turning = 0;
        const clientPlayerMove = client.entities.get('player')!.components.get(MovementStateComponent)!;
        clientPlayerMove.position = new Position(serverPlayerMove.position.x, serverPlayerMove.position.y);
        clientPlayerMove.velocity = new Vector(0, 0);
        clientPlayerMove.rotation = new Angle(serverPlayerMove.rotation.angle);
        const forward = serverPlayerMove.rotation.getUnitVector();
        const raiderPos = new Position(
            serverPlayerMove.position.x + forward.x * 110,
            serverPlayerMove.position.y + forward.y * 110,
        );

        const raider = makeNpc(raiderHull);
        raider.components.set(MultiplayerData, { owner: 'server' });
        raider.components.get(MovementStateComponent)!.position = raiderPos;
        raider.components.get(MovementStateComponent)!.velocity = new Vector(0, 0);
        server.entities.set('npc-raider', raider);
        await step(20);

        expect(client.entities.get('npc-raider')).toBeDefined();
        client.emit(EcsControlEvent, [{ action: 'nearestTarget', state: 'start' }]);
        await step(5);
        expect(client.entities.get('player')!.components.get(TargetComponent)?.target).toBe('npc-raider');
        expect(client.entities.get('player')!.components.get(WeaponsStateComponent)?.size).toBeGreaterThan(0);

        // Fire primary weapon until raider is damaged and destroyed.
        // (ControlPlayerWeapons only attaches when PlatformPlugin detects DOM `window`.)
        client.entities.get('player')!.components.get(WeaponsStateComponent)!.get('nova:300')!.firing = true;
        let raiderDamaged = false;
        let raiderDestroyed = false;
        for (let i = 0; i < 90; i++) {
            await step(1);
            const liveRaider = server.entities.get('npc-raider');
            if (!liveRaider || liveRaider.components.has(DestructionStartedComponent)) {
                raiderDestroyed = true;
                raiderDamaged = true;
                break;
            }
            const shield = liveRaider.components.get(ShieldComponent);
            const armor = liveRaider.components.get(ArmorComponent);
            if ((shield && shield.current < shield.max) || (armor && armor.current < armor.max)) {
                raiderDamaged = true;
            }
        }
        client.entities.get('player')!.components.get(WeaponsStateComponent)!.get('nova:300')!.firing = false;
        await step(10);
        expect(raiderDamaged).toBeTrue();
        expect(raiderDestroyed).toBeTrue();

        // 4. BOARDING A DISABLED VESSEL (PLUNDER CARGO & CREDITS)
        const playerPosForBoard = server.entities.get('player')!.components.get(MovementStateComponent)!;
        playerPosForBoard.velocity = new Vector(0, 0);
        const clientPosForBoard = client.entities.get('player')!.components.get(MovementStateComponent)!;
        clientPosForBoard.position = new Position(playerPosForBoard.position.x, playerPosForBoard.position.y);
        clientPosForBoard.velocity = new Vector(0, 0);

        const freighter = makeNpc(shuttle);
        freighter.components.set(MultiplayerData, { owner: 'server' });
        freighter.components.set(DisableOnZeroArmorComponent, undefined);
        freighter.components.set(BoardingInventoryComponent, {
            cargoCapacity: 20,
            credits: 1_000,
            holds: [{ commodity: 'Food', tons: 6, isMissionCargo: false }],
        });
        freighter.components.set(BoardingStateComponent, { boarded: [] });
        freighter.components.get(MovementStateComponent)!.position = new Position(
            playerPosForBoard.position.x + 65,
            playerPosForBoard.position.y,
        );
        freighter.components.get(MovementStateComponent)!.velocity = new Vector(0, 0);
        server.entities.set('npc-freighter', freighter);
        await step(15);
        // Disable freighter cleanly with low remaining armor (keeps DisabledComponent intact).
        const freighterEntity = server.entities.get('npc-freighter')!;
        freighterEntity.components.get(ArmorComponent)!.current = 10;
        freighterEntity.components.set(DisabledComponent, true);
        freighterEntity.components.get(MovementStateComponent)!.position = new Position(
            playerPosForBoard.position.x + 65,
            playerPosForBoard.position.y,
        );
        freighterEntity.components.get(MovementStateComponent)!.velocity = new Vector(0, 0);
        await step(15);

        const creditsBeforeBoard = server.entities.get('player')!.components.get(PlayerStateComponent)!.credits;
        client.entities.get('player')!.components.set(BoardingRequestComponent, {
            target: 'npc-freighter',
            sequence: 1,
            action: 'plunder',
        });
        await step(30);

        const outcome = client.entities.get('player')!.components.get(BoardingOutcomeComponent);
        const notice = client.entities.get('player')!.components.get(BoardingNoticeComponent);
        const afterBoardState = server.entities.get('player')!.components.get(PlayerStateComponent)!;
        expect(outcome?.cargo).toBe(6);
        expect(outcome?.credits).toBe(250);
        expect(notice?.text).toContain('Plundered 6 tons cargo');
        expect(afterBoardState.credits).toBe(creditsBeforeBoard + 250);
        expect(afterBoardState.holds).toEqual([{ commodity: 'Food', tons: 6, isMissionCargo: false }]);
        expect(heldCommodityTons(afterBoardState, 'Food')).toBe(6);
        server.entities.delete('npc-freighter');

        // 5. LANDING DECISION + SPACEPORT SERVICES (TRADE, OUTFITTER, SHIPYARD, MISSIONS)
        const planetDecision = landingDecision(
            'planet nova:128',
            {
                uuid: 'planet nova:128',
                id: earth.id,
                name: earth.name,
                distanceSquared: 0,
                canLand: earth.canLand,
                inhabited: earth.inhabited,
            },
            0,
        );
        expect(planetDecision).toEqual({ action: 'land' });

        // Clone detached PlayerState for spaceport transactions.
        const landedState = cloneDecodedPlayerState(afterBoardState)!;
        expect(landedState).toBeDefined();

        // 5a. Trade: buy & sell commodity and verify derived freeSpace getter.
        const foodOffer = { commodity: 'Food' as const, price: 100, priceLevel: 'low' as const };
        const buyTrade = buyCommodity(landedState, foodOffer, 4);
        expect(buyTrade.success).toBeTrue();
        expect(heldCommodityTons(landedState, 'Food')).toBe(10);
        expect(landedState.freeSpace).toBe(10);

        const sellTrade = sellCommodity(landedState, { ...foodOffer, price: 150, priceLevel: 'high' as const }, 5);
        expect(sellTrade.success).toBeTrue();
        expect(heldCommodityTons(landedState, 'Food')).toBe(5);
        expect(landedState.freeSpace).toBe(15);

        // 5b. Outfitter + Shipyard through authoritative CombatLedger.
        authority.state.credits = landedState.credits;
        const openReceipt = await ledger.transact(token, {
            action: 'open',
            planet: earth.id,
            revision: authority.balance.revision,
            state: landedState,
            outfits: [[fixtures.blasterOutfit.id, 1]],
        });
        applyCombatReceipt(landedState, openReceipt);

        const outfitReceipt = await ledger.transact(token, {
            action: 'buy',
            planet: earth.id,
            item: fixtures.rocketAmmoOutfit.id,
            revision: authority.balance.revision,
            state: landedState,
            outfits: [[fixtures.blasterOutfit.id, 1]],
        });
        applyCombatReceipt(landedState, outfitReceipt);
        expect(landedState.credits).toBe(openReceipt.credits - fixtures.rocketAmmoOutfit.price);
        expect(outfitReceipt.balance.ammo[fixtures.rocketAmmoOutfit.id]).toBe(1);

        const shipReceipt = await ledger.transact(token, {
            action: 'ship',
            planet: earth.id,
            item: starbridge.id,
            revision: authority.balance.revision,
            state: landedState,
            outfits: [[fixtures.blasterOutfit.id, 1], [fixtures.rocketAmmoOutfit.id, 1]],
        });
        applyCombatReceipt(landedState, shipReceipt);
        expect(landedState.shipId).toBe(starbridge.id);
        setCargoCapacity(landedState, starbridge.cargoCapacity);
        expect(landedState.freeSpace).toBe(45);

        const closeReceipt = await ledger.transact(token, {
            action: 'close',
            planet: earth.id,
            revision: authority.balance.revision,
            state: landedState,
        });
        applyCombatReceipt(landedState, closeReceipt);

        // Apply upgraded hull in flight and verify replication.
        client.entities.get('player')!.components.set(ShipComponent, { id: starbridge.id });
        client.entities.get('player')!.components.set(PlayerStateComponent, landedState);
        server.entities.get('player')!.components.set(ShipComponent, { id: starbridge.id });
        await step(30);
        expect(client.entities.get('player')!.components.get(ShipDataComponent)?.name).toBe('Starbridge');
        expect(server.entities.get('player')!.components.get(ShipDataComponent)?.name).toBe('Starbridge');

        // 5c. Missions: accept delivery mission at Earth and complete at New Hope.
        const missionState = cloneDecodedPlayerState(
            client.entities.get('player')!.components.get(PlayerStateComponent)!,
        )!;
        const accepted = acceptMission(missionState, deliveryMission, {
            initialPlanetId: earth.id,
            initialSystemId: 'nova:130',
        });
        expect(accepted).toBeDefined();
        expect(missionState.missionBits[10]).toBeTrue();
        expect(missionState.activeMissions.length).toBe(1);
        expect(missionState.freeSpace).toBe(40); // 5t Food + 5t mission cargo out of 50t

        const missionRuntime = new MissionRuntime(gameData);
        const creditsBeforeMission = missionState.credits;
        const notices = await missionRuntime.processLanding(missionState, newHope.id);
        expect(notices.some(n => n.kind === 'success')).toBeTrue();
        expect(missionState.missionBits[11]).toBeTrue();
        expect(missionState.activeMissions.length).toBe(0);
        expect(missionState.credits).toBe(creditsBeforeMission + deliveryMission.payVal);
        expect(missionState.freeSpace).toBe(45); // mission cargo released

        // 6. HYPERSPACE JUMP (SOL -> ALPHA CENTAURI)
        const fuelBeforeJump = missionState.fuel ?? 0;
        expect(fuelBeforeJump).toBeGreaterThan(0);
        client.entities.get('player')!.components.set(PlayerStateComponent, missionState);
        for (const world of [client, server]) {
            const movement = world.entities.get('player')!.components.get(MovementStateComponent)!;
            movement.position = new Position(3000, 0);
            movement.velocity = new Vector(0, 0);
        }
        client.entities.get('player')!.components.get(JumpRouteComponent)!.route = ['nova:131'];
        await step(10);

        let jumpedTo: string | undefined;
        let jumpedEntity: ReturnType<typeof makeShip> | undefined;
        client.events.get(FinishJumpEvent).subscribe(event => {
            jumpedTo = event.to;
            jumpedEntity = event.entity;
        });
        client.emit(ControlStateEvent, new Map([['hyperjump', 'start']]), ['player']);

        const jumpPhases: string[] = [];
        for (let i = 0; i < 420 && !jumpedTo; i++) {
            await step(1);
            const phase = client.entities.get('player')
                ?.components.get(JumpStateComponent)?.phase ?? 'none';
            if (jumpPhases.at(-1) !== phase) jumpPhases.push(phase);
        }
        expect(jumpedTo).toBe('nova:131');
        expect(jumpedEntity).toBeDefined();
        expect(jumpPhases).toContain('spooling');
        expect(jumpPhases).toContain('departing');

        const postJumpState = cloneDecodedPlayerState(
            jumpedEntity!.components.get(PlayerStateComponent)!,
        )!;
        const postJumpFuel = postJumpState.fuel ?? fuelBeforeJump;
        expect(postJumpState.fuel).toBeDefined();
        expect(postJumpFuel).toBeLessThan(fuelBeforeJump);
        postJumpState.currentSystem = jumpedTo!;
        postJumpState.lastLandedPlanet = newHope.id;
        postJumpState.lastLandedSystem = jumpedTo!;

        // 7. SAVE & RELOAD STATE INTEGRITY
        authority.balance.fuel = postJumpFuel;
        authority.commit();
        const serializer = client.resources.get(SerializerResource)!;
        const encodedShip = serializer.encode(jumpedEntity!);
        await store.save(token, toPersistentPlayerState(postJumpState), encodedShip);
        const snapshot = await store.snapshot(
            token, toPersistentPlayerState(postJumpState), encodedShip, 'landing');
        await store.flush();

        // Reload from disk in a brand-new PlayerStore instance.
        const reloadedStore = new PlayerStore(storePath);
        const reloaded = await reloadedStore.getOrCreate(token);
        const reloadedSnapshots = await reloadedStore.getSnapshots(token);

        expect(reloaded.pilotName).toBe('Commander Vance');
        expect(reloaded.shipName).toBe('Endeavour');
        expect(reloaded.shipId).toBe(starbridge.id);
        expect(reloaded.currentSystem).toBe('nova:131');
        expect(reloaded.credits).toBe(postJumpState.credits);
        expect(reloaded.fuel).toBeCloseTo(postJumpFuel, 5);
        expect(reloaded.missionBits[10]).toBeTrue();
        expect(reloaded.missionBits[11]).toBeTrue();
        expect(reloadedSnapshots.some(s => s.id === snapshot.id)).toBeTrue();

        // Restore saved ship into a fresh destination system world.
        const decodedReload = decodePlayerState(reloaded);
        expect(isRight(decodedReload)).toBeTrue();
        const destWorld = makeSystem('nova:131', gameData);
        destWorld.resources.set(PlatformResource, 'browser');
        const restored = restoreStoredShip(
            destWorld.resources.get(SerializerResource)!,
            reloaded.ship,
            makeShip(starbridge),
            starbridge.id,
        );
        expect(restored.restored).toBeTrue();
        expect(restored.entity.components.get(ShipComponent)?.id).toBe(starbridge.id);
        expect(restored.entity.components.get(OutfitsStateComponent)).toBeDefined();
        if (isRight(decodedReload)) {
            expect(decodedReload.right.freeSpace).toBe(postJumpState.freeSpace);
        }
    }, 60_000);
});
