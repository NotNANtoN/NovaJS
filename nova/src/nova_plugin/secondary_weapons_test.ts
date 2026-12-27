import 'jasmine';
import * as fs from 'fs/promises';
import * as os from 'os';
import * as path from 'path';
import { MockGameData } from 'novadatainterface/MockGameData';
import { getDefaultGovtData } from 'novadatainterface/GovtData';
import { getDefaultOutfitData, OutfitData } from 'novadatainterface/OutfitData';
import { getDefaultPlanetData } from 'novadatainterface/PlanetData';
import { getDefaultShipData, ShipData } from 'novadatainterface/ShipData';
import { getDefaultSpriteSheetData } from 'novadatainterface/SpriteSheetData';
import { getDefaultSystemData } from 'novadatainterface/SystemData';
import {
    getDefaultBayWeaponData,
    getDefaultProjectileWeaponData,
} from 'novadatainterface/WeaponData';
import { AsyncSystemResource } from 'nova_ecs/async_system';
import { Angle } from 'nova_ecs/datatypes/angle';
import { Position } from 'nova_ecs/datatypes/position';
import { Vector } from 'nova_ecs/datatypes/vector';
import { Entity } from 'nova_ecs/entity';
import { DeterministicDelayedNetwork } from 'nova_ecs/plugins/delayed_network';
import { KeyboardPlugin } from 'nova_ecs/plugins/keyboard_plugin';
import { MovementStateComponent } from 'nova_ecs/plugins/movement_plugin';
import {
    Comms,
    multiplayer,
    MultiplayerData,
    NewOwnedEntityEvent,
} from 'nova_ecs/plugins/multiplayer_plugin';
import { TimeResource } from 'nova_ecs/plugins/time_plugin';
import { World } from 'nova_ecs/world';
import { PlayerStore } from '../server/player_store';
import { BayWeaponIdComponent, isLiveCombatTarget, ReturnComponent } from './bay_plugin';
import { BoardingNoticeComponent } from './boarding_notice';
import { CloakStateComponent } from './cloak_state';
import { ClientSystemPlugin } from './client_system_plugin';
import { CombatAuthorityComponent, CombatLedger } from './combat_resources';
import { ConquestBotComponent, playerConquestFaction } from './conquest_config';
import { DEFAULT_CONTROL_SETTINGS, EcsControlEvent } from './controls_plugin';
import { LastAttackerComponent } from './death_plugin';
import { HiredEscortComponent, OwnerComponent, SourceComponent } from './fleet_lineage';
import { FireIntentComponent, FireLogComponent } from './fire_sync';
import { ArmorComponent, ShieldComponent } from './health_plugin';
import { makeShip } from './make_ship';
import { makeSystem } from './make_system';
import { GovtComponent, NpcAIComponent } from './npc_components';
import { OutfitsStateComponent, outfitsStateFromRecord } from './outfit_plugin';
import { PlatformPlugin, PlatformResource } from './platform_plugin';
import { PlayerShipPlugin, PlayerShipSelector } from './player_ship_plugin';
import {
    createInitialPlayerState,
    PlayerStateComponent,
    toPersistentPlayerState,
} from './player_state';
import { ProjectileDataComponent } from './projectile_data';
import { RealmModeResource } from './realm';
import { createBaseSystemWorld } from './shared_system_plugins';
import { ShipComponent, ShipDataComponent } from './ship_plugin';
import { TargetComponent } from './target_component';
import {
    ActiveSecondary,
    ActiveSecondaryWeapon,
    BAY_WEAPON_FIGHTER_OUTFIT,
    BayAmmoComponent,
    ChangeSecondaryEvent,
    getBayMaxCapacity,
} from './weapon_plugin';
import { WeaponsStateComponent } from './weapons_state';

function makeBoxHull(halfSize: number): [number, number][][] {
    return [[
        [-halfSize, -halfSize],
        [halfSize, -halfSize],
        [halfSize, halfSize],
        [-halfSize, halfSize],
    ]];
}

function buildSecondaryGameData() {
    const gameData = new MockGameData();
    (gameData as unknown as { getSettings: () => Promise<unknown> }).getSettings = async () =>
        DEFAULT_CONTROL_SETTINGS;

    const shipSprite = {
        ...getDefaultSpriteSheetData(),
        id: 'nova:sec-ship-sprite',
        hulls: [makeBoxHull(24)],
    };
    const shotSprite = {
        ...getDefaultSpriteSheetData(),
        id: 'nova:sec-shot-sprite',
        hulls: [makeBoxHull(8)],
    };
    gameData.data.SpriteSheet.map.set(shipSprite.id, shipSprite);
    gameData.data.SpriteSheet.gotten[shipSprite.id] = shipSprite;
    gameData.data.SpriteSheet.map.set(shotSprite.id, shotSprite);
    gameData.data.SpriteSheet.gotten[shotSprite.id] = shotSprite;

    const standardExitPoints = {
        ...getDefaultShipData().animation.exitPoints,
        gun: [[0, 10, 0] as [number, number, number]],
        turret: [[0, 0, 0] as [number, number, number]],
        guided: [[0, 10, 0] as [number, number, number]],
        beam: [[0, 10, 0] as [number, number, number]],
    };

    const shipAnimation = {
        ...getDefaultShipData().animation,
        exitPoints: standardExitPoints,
        images: {
            baseImage: {
                ...getDefaultShipData().animation.images.baseImage,
                id: shipSprite.id,
            },
        },
    };
    const shotAnimation = {
        ...getDefaultProjectileWeaponData().animation,
        images: {
            baseImage: {
                ...getDefaultProjectileWeaponData().animation.images.baseImage,
                id: shotSprite.id,
            },
        },
    };

    const lightBlaster = {
        ...getDefaultProjectileWeaponData(),
        id: 'nova:128',
        name: 'Light Blaster',
        fireGroup: 'primary' as const,
        guidance: 'unguided' as const,
        ammoType: 'unlimited' as const,
        exitType: 'center' as const,
        accuracy: 0,
        reload: 120,
        shotDuration: 1500,
        shotSpeed: 650,
        animation: shotAnimation,
        physics: {
            ...getDefaultProjectileWeaponData().physics,
            speed: 650,
        },
        damage: {
            shield: 15,
            armor: 15,
            ionization: 0,
            ionizationColor: 0,
            passThroughShield: 0,
            knockback: 0,
        },
    };

    const irMissile = {
        ...getDefaultProjectileWeaponData(),
        id: 'nova:134',
        name: 'IR Missile',
        fireGroup: 'secondary' as const,
        guidance: 'guided' as const,
        ammoType: ['outfit', 'nova:135'] as ['outfit', string],
        reload: 300,
        shotDuration: 2000,
        shotSpeed: 500,
        physics: {
            ...getDefaultProjectileWeaponData().physics,
            speed: 500,
        },
    };

    const radarMissile = {
        ...getDefaultProjectileWeaponData(),
        id: 'nova:136',
        name: 'Radar Missile',
        fireGroup: 'secondary' as const,
        guidance: 'guided' as const,
        ammoType: ['outfit', 'nova:137'] as ['outfit', string],
        reload: 300,
        shotDuration: 2000,
        shotSpeed: 550,
        physics: {
            ...getDefaultProjectileWeaponData().physics,
            speed: 550,
        },
    };

    const viperBay = {
        ...getDefaultBayWeaponData(),
        id: 'nova:149',
        name: 'Viper Bay',
        fireGroup: 'secondary' as const,
        shipID: 'nova:144',
        accuracy: 0,
        reload: 300,
        shotSpeed: 80,
    };

    const thunderheadBay = {
        ...getDefaultBayWeaponData(),
        id: 'nova:153',
        name: 'Thunderhead Bay',
        fireGroup: 'secondary' as const,
        shipID: 'nova:144',
        reload: 300,
        shotSpeed: 80,
    };

    const createDartBay = {
        ...getDefaultBayWeaponData(),
        id: 'nova:207',
        name: 'Create Dart',
        fireGroup: 'secondary' as const,
        shipID: 'nova:144',
        reload: 300,
        shotSpeed: 80,
    };

    const burstPod = {
        ...getDefaultProjectileWeaponData(),
        id: 'nova:139',
        name: 'Burst Pod',
        fireGroup: 'secondary' as const,
        guidance: 'unguided' as const,
        ammoType: ['outfit', 'nova:140'] as ['outfit', string],
        exitType: 'center' as const,
        accuracy: 0,
        reload: 33,
        burstCount: 3,
        burstReload: 1500,
        oneAmmoPerBurst: true,
        shotDuration: 2000,
        shotSpeed: 550,
        animation: shotAnimation,
        physics: {
            ...getDefaultProjectileWeaponData().physics,
            speed: 550,
        },
    };

    for (const w of [lightBlaster, irMissile, radarMissile, burstPod, viperBay, thunderheadBay, createDartBay]) {
        gameData.data.Weapon.map.set(w.id, w);
        gameData.data.Weapon.gotten[w.id] = w;
    }

    const outfits: OutfitData[] = [
        { ...getDefaultOutfitData(), id: 'nova:128', name: 'Light Blaster', weapons: { 'nova:128': 1 } },
        { ...getDefaultOutfitData(), id: 'nova:134', name: 'IR Missile Launcher', weapons: { 'nova:134': 1 } },
        { ...getDefaultOutfitData(), id: 'nova:135', name: 'IR Missile', weapons: {}, max: 50 },
        { ...getDefaultOutfitData(), id: 'nova:136', name: 'Radar Missile Launcher', weapons: { 'nova:136': 1 } },
        { ...getDefaultOutfitData(), id: 'nova:137', name: 'Radar Missile', weapons: {}, max: 50 },
        { ...getDefaultOutfitData(), id: 'nova:139', name: 'Burst Pod Launcher', weapons: { 'nova:139': 1 } },
        { ...getDefaultOutfitData(), id: 'nova:140', name: 'Burst Pod Ammo', weapons: {}, max: 50 },
        { ...getDefaultOutfitData(), id: 'nova:157', name: 'Viper Bay', weapons: { 'nova:149': 1 } },
        { ...getDefaultOutfitData(), id: 'nova:158', name: 'Viper', weapons: {}, max: 12 },
        { ...getDefaultOutfitData(), id: 'nova:165', name: 'Thunderhead Bay', weapons: { 'nova:153': 1 } },
        { ...getDefaultOutfitData(), id: 'nova:166', name: 'Thunderhead', weapons: {}, max: 12 },
        { ...getDefaultOutfitData(), id: 'nova:225', name: 'Create Dart', weapons: { 'nova:207': 1 } },
        { ...getDefaultOutfitData(), id: 'nova:226', name: 'Dart', weapons: {}, max: 6 },
    ];
    for (const o of outfits) {
        gameData.data.Outfit.map.set(o.id, o);
    }

    const carrierHull: ShipData = {
        ...getDefaultShipData(),
        id: 'nova:143',
        name: 'Fed Carrier',
        fuelCapacity: 500,
        animation: shipAnimation,
        physics: {
            ...getDefaultShipData().physics,
            shield: 500,
            armor: 500,
            speed: 250,
            acceleration: 200,
            turnRate: 2.5,
            mass: 400,
        },
        outfits: { 'nova:128': 1 },
    };

    const viperHull: ShipData = {
        ...getDefaultShipData(),
        id: 'nova:144',
        name: 'Fed Viper',
        fuelCapacity: 200,
        inherentAI: 3,
        animation: shipAnimation,
        physics: {
            ...getDefaultShipData().physics,
            shield: 120,
            armor: 80,
            speed: 450,
            acceleration: 450,
            turnRate: 5,
            mass: 50,
        },
        outfits: { 'nova:128': 2 },
    };

    const pirateTargetHull: ShipData = {
        ...getDefaultShipData(),
        id: 'nova:132',
        name: 'Pirate Target',
        fuelCapacity: 200,
        animation: shipAnimation,
        physics: {
            ...getDefaultShipData().physics,
            shield: 150,
            armor: 150,
            shieldRecharge: 0,
            armorRecharge: 0,
            speed: 0,
            acceleration: 0,
            turnRate: 0,
            mass: 300,
        },
        outfits: {},
    };

    for (const s of [carrierHull, viperHull, pirateTargetHull]) {
        gameData.data.Ship.map.set(s.id, s);
    }

    const earth = {
        ...getDefaultPlanetData(),
        id: 'nova:128',
        name: 'Earth',
        position: [0, 0] as [number, number],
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
    gameData.data.Govt.map.set('nova:128', { ...getDefaultGovtData(), id: 'nova:128', name: 'Federation' });

    return { gameData, carrierHull, viperHull, pirateTargetHull };
}

async function createMultiplayerHarness(
    storePath: string,
    playerOutfits: Record<string, number>,
    ammoBalance: Record<string, number> = {},
    gameMode: 'story' | 'conquest' = 'story',
) {
    const serverFx = buildSecondaryGameData();
    const clientFx = buildSecondaryGameData();

    const store = new PlayerStore(storePath);
    const token = 'sec-pilot';
    const initial = createInitialPlayerState();
    initial.gameMode = gameMode;
    if (gameMode === 'conquest') {
        initial.conquestFaction = 'federation';
    }
    initial.shipId = serverFx.carrierHull.id;
    initial.fuel = serverFx.carrierHull.fuelCapacity;
    initial.currentSystem = 'nova:130';
    if (gameMode === 'conquest') {
        initial.installedOutfits = { ...serverFx.carrierHull.outfits, ...playerOutfits };
    }
    await store.save(token, toPersistentPlayerState(initial));

    const ledger = new CombatLedger(store, serverFx.gameData);
    await ledger.ready;
    const authority = await ledger.get(token);
    for (const [id, count] of Object.entries(ammoBalance)) {
        authority.balance.ammo[id] = count;
    }
    authority.commit();

    const network = new DeterministicDelayedNetwork({ delays: [20], frameMs: 1000 / 30 });
    const server = makeSystem('nova:130', serverFx.gameData, store);
    server.resources.set(PlatformResource, 'node');
    await server.addPlugin(multiplayer(network.connect('server')));

    const client = createBaseSystemWorld('nova:130', clientFx.gameData);
    client.plugins.add(PlatformPlugin);
    client.resources.set(PlatformResource, 'browser');
    client.plugins.add(KeyboardPlugin);
    await client.addPlugin(ClientSystemPlugin);
    await client.addPlugin(multiplayer(network.connect('pilot'), undefined, {
        inputPrediction: true,
    }));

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

    const ship = makeShip(clientFx.carrierHull);
    ship.components.set(ShipDataComponent, clientFx.carrierHull);
    ship.components.set(OutfitsStateComponent, outfitsStateFromRecord({
        ...clientFx.carrierHull.outfits,
        ...playerOutfits,
    }));
    ship.components.set(PlayerStateComponent, initial);
    ship.components.set(MultiplayerData, { owner: 'pilot' });
    ship.components.set(PlayerShipSelector, undefined);
    ship.components.get(MovementStateComponent)!.position = new Position(1_500, 0);
    client.entities.set('player', ship);

    await step(12);
    const serverPlayer = server.entities.get('player')!;
    expect(serverPlayer).toBeDefined();
    serverPlayer.components.set(CombatAuthorityComponent, authority);
    authority.project(serverPlayer);
    await step(8);

    const countProjectiles = (world: World, weaponId: string) => {
        let count = 0;
        for (const ent of world.entities.values()) {
            if (ent.components.get(ProjectileDataComponent)?.id === weaponId) {
                count++;
            }
        }
        return count;
    };

    return {
        client,
        server,
        clientFx,
        serverFx,
        authority,
        store,
        step,
        countProjectiles,
    };
}

describe('secondary weapon selection, dry-fire protection, and player fighter bays', () => {
    let tmpDir: string;
    const hadWindow = 'window' in globalThis;
    const prevWindow = (globalThis as { window?: unknown }).window;
    const hadDocument = 'document' in globalThis;
    const prevDocument = (globalThis as { document?: unknown }).document;
    const stores: PlayerStore[] = [];

    beforeEach(async () => {
        tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'novajs-secondary-weapons-'));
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
        for (const s of stores.splice(0)) {
            await s.flush();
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

    it('auto-selects a non-Vell-os secondary with ammo on spawn, recovers after KeyS reset on Shift, and updates on weapon removal/ship swap', async () => {
        const h = await createMultiplayerHarness(
            path.join(tmpDir, 'auto-select.json'),
            {
                'nova:134': 1, // IR Missile Launcher (0 ammo)
                'nova:136': 1, // Radar Missile Launcher (5 ammo)
                'nova:137': 5,
            },
            { 'nova:135': 0, 'nova:137': 5 },
        );
        stores.push(h.store);

        const clientShip = h.client.entities.get('player')!;
        // Must have auto-selected Radar Missile (which has ammo) over empty IR Missile!
        expect(clientShip.components.get(ActiveSecondaryWeapon)?.secondary).toBe('nova:136');

        // Pressing fireSecondary (Shift) immediately fires Radar Missile without pressing W first!
        h.client.emit(EcsControlEvent, [{ action: 'fireSecondary', state: 'start' }]);
        let clientRadarProjs = 0;
        let serverRadarProjs = 0;
        for (let i = 0; i < 6; i++) {
            await h.step(1);
            clientRadarProjs += h.countProjectiles(h.client, 'nova:136');
            serverRadarProjs += h.countProjectiles(h.server, 'nova:136');
        }
        h.client.emit(EcsControlEvent, [{ action: 'fireSecondary', state: false }]);
        await h.step(4);
        expect(clientRadarProjs).toBeGreaterThan(0);
        expect(serverRadarProjs).toBeGreaterThan(0);
        expect(h.authority.balance.ammo['nova:137']).toBeLessThan(5);

        // Press KeyS (resetSecondary) -> clears selection to null
        h.client.emit(EcsControlEvent, [{ action: 'resetSecondary', state: 'start' }]);
        await h.step(1);
        h.client.emit(EcsControlEvent, [{ action: 'resetSecondary', state: false }]);
        await h.step(1);
        expect(clientShip.components.get(ActiveSecondaryWeapon)?.secondary).toBeNull();

        // Press Shift (fireSecondary) right after KeyS -> IMMEDIATELY re-selects and fires!
        const ammoBeforeAfterS = h.authority.balance.ammo['nova:137'];
        h.client.emit(EcsControlEvent, [{ action: 'fireSecondary', state: 'start' }]);
        await h.step(8);
        h.client.emit(EcsControlEvent, [{ action: 'fireSecondary', state: false }]);
        await h.step(4);
        expect(clientShip.components.get(ActiveSecondaryWeapon)?.secondary).toBe('nova:136');
        expect(h.authority.balance.ammo['nova:137']).toBeLessThan(ammoBeforeAfterS);

        // Removing/selling the selected secondary weapon immediately switches to the remaining secondary and emits ChangeSecondaryEvent!
        const events: ActiveSecondary[] = [];
        h.client.events.get(ChangeSecondaryEvent).subscribe(ev => events.push({ ...ev }));
        const serverPlayer = h.server.entities.get('player')!;
        clientShip.components.set(OutfitsStateComponent, outfitsStateFromRecord({
            'nova:128': 1,
            'nova:134': 1,
        }));
        serverPlayer.components.set(OutfitsStateComponent, outfitsStateFromRecord({
            'nova:128': 1,
            'nova:134': 1,
        }));
        await h.step(4);
        expect(clientShip.components.get(ActiveSecondaryWeapon)?.secondary).toBe('nova:134');
        expect(events.some(ev => ev.secondary === 'nova:134')).toBeTrue();

        // Removing the last secondary clears selection to null, and adding a new one auto-selects it again!
        clientShip.components.set(OutfitsStateComponent, outfitsStateFromRecord({ 'nova:128': 1 }));
        serverPlayer.components.set(OutfitsStateComponent, outfitsStateFromRecord({ 'nova:128': 1 }));
        await h.step(4);
        expect(clientShip.components.get(ActiveSecondaryWeapon)?.secondary).toBeNull();

        clientShip.components.set(OutfitsStateComponent, outfitsStateFromRecord({
            'nova:128': 1,
            'nova:157': 1, // Viper Bay
        }));
        serverPlayer.components.set(OutfitsStateComponent, outfitsStateFromRecord({
            'nova:128': 1,
            'nova:157': 1,
        }));
        await h.step(4);
        expect(clientShip.components.get(ActiveSecondaryWeapon)?.secondary).toBe('nova:149');
    });

    it('blocks ghost predicted projectiles and posts a throttled dry-fire notice when firing a zero-ammo secondary on browser', async () => {
        const h = await createMultiplayerHarness(
            path.join(tmpDir, 'zero-ammo.json'),
            { 'nova:134': 1 }, // IR Missile Launcher with 0 IR Missiles!
            { 'nova:135': 0 },
        );
        stores.push(h.store);

        const clientShip = h.client.entities.get('player')!;
        expect(clientShip.components.get(ActiveSecondaryWeapon)?.secondary).toBe('nova:134');

        h.client.emit(EcsControlEvent, [{ action: 'fireSecondary', state: 'start' }]);
        let clientGhostProjs = 0;
        let serverProjs = 0;
        for (let i = 0; i < 6; i++) {
            await h.step(1);
            clientGhostProjs += h.countProjectiles(h.client, 'nova:134');
            serverProjs += h.countProjectiles(h.server, 'nova:134');
        }
        h.client.emit(EcsControlEvent, [{ action: 'fireSecondary', state: false }]);
        await h.step(2);

        expect(clientGhostProjs).toBe(0);
        expect(serverProjs).toBe(0);
        expect(clientShip.components.get(FireIntentComponent)?.shots ?? []).toEqual([]);
        expect(clientShip.components.get(BoardingNoticeComponent)?.text).toBe('Out of ammo: IR Missile');

        // Clearing the notice within the 2s throttle window must NOT immediately re-spam it.
        clientShip.components.delete(BoardingNoticeComponent);
        h.client.emit(EcsControlEvent, [{ action: 'fireSecondary', state: 'start' }]);
        await h.step(2);
        h.client.emit(EcsControlEvent, [{ action: 'fireSecondary', state: false }]);
        expect(clientShip.components.has(BoardingNoticeComponent)).toBeFalse();
    });

    it('maps Thunderhead Bay and Create Dart fighter outfits in BAY_WEAPON_FIGHTER_OUTFIT', () => {
        expect(BAY_WEAPON_FIGHTER_OUTFIT['nova:153']).toBe('nova:166');
        expect(BAY_WEAPON_FIGHTER_OUTFIT['nova:207']).toBe('nova:226');

        const thunderheadCarrier = new Entity()
            .addComponent(OutfitsStateComponent, new Map([['nova:166', { count: 6 }]]));
        expect(getBayMaxCapacity(thunderheadCarrier, 'nova:153')).toBe(6);

        // Owner-writable OutfitsStateComponent inflation must be clamped to strict server ceiling (12 / 6).
        const inflatedCarrier = new Entity()
            .addComponent(OutfitsStateComponent, new Map([
                ['nova:158', { count: 999 }],
                ['nova:226', { count: 99 }],
            ]));
        expect(getBayMaxCapacity(inflatedCarrier, 'nova:149')).toBe(12);
        expect(getBayMaxCapacity(inflatedCarrier, 'nova:207')).toBe(6);

        const javelin = new Entity()
            .addComponent(OutfitsStateComponent, new Map([['nova:226', { count: 3 }]]));
        expect(getBayMaxCapacity(javelin, 'nova:207')).toBe(3);
    });

    it('prevents SetControlledShip from hijacking PlayerShipSelector onto a bay fighter or hired escort', async () => {
        const world = new World('controlled-ship-guard-test');
        await world.addPlugin(PlayerShipPlugin);

        const flagship = new Entity('flagship')
            .addComponent(ShipComponent, { id: 'nova:143' })
            .addComponent(PlayerShipSelector, undefined);
        const bayFighter = new Entity('bay-fighter')
            .addComponent(ShipComponent, { id: 'nova:144' })
            .addComponent(OwnerComponent, { owner: 'flagship' })
            .addComponent(SourceComponent, 'flagship');
        const replicatedBayFighter = new Entity('replicated-bay-fighter')
            .addComponent(ShipComponent, { id: 'nova:144' })
            .addComponent(OwnerComponent, { owner: 'flagship' });
        const hiredEscort = new Entity('escort')
            .addComponent(ShipComponent, { id: 'nova:144' })
            .addComponent(HiredEscortComponent, { ownerUuid: 'flagship', contractId: 'c1', slot: 0 });

        world.entities.set('flagship', flagship);
        world.entities.set('bay-fighter', bayFighter);
        world.entities.set('replicated-bay-fighter', replicatedBayFighter);
        world.entities.set('escort', hiredEscort);

        world.emit(NewOwnedEntityEvent, 'bay-fighter');
        world.step();
        expect(flagship.components.has(PlayerShipSelector)).toBeTrue();
        expect(bayFighter.components.has(PlayerShipSelector)).toBeFalse();

        world.emit(NewOwnedEntityEvent, 'replicated-bay-fighter');
        world.step();
        expect(flagship.components.has(PlayerShipSelector)).toBeTrue();
        expect(replicatedBayFighter.components.has(PlayerShipSelector)).toBeFalse();

        world.emit(NewOwnedEntityEvent, 'escort');
        world.step();
        expect(flagship.components.has(PlayerShipSelector)).toBeTrue();
        expect(hiredEscort.components.has(PlayerShipSelector)).toBeFalse();
    });

    it('launches server-owned player bay fighters that deal real authoritative damage, keep PlayerShipSelector intact, and recall/refund ammo when target dies', async () => {
        const h = await createMultiplayerHarness(
            path.join(tmpDir, 'player-bay-fighters.json'),
            { 'nova:157': 1, 'nova:158': 4 }, // Viper Bay + 4 Vipers
        );
        stores.push(h.store);

        const clientShip = h.client.entities.get('player')!;
        const serverShip = h.server.entities.get('player')!;
        expect(clientShip.components.get(ActiveSecondaryWeapon)?.secondary).toBe('nova:149');

        // 1. Firing bay with NO target posts a helpful notice and launches nothing.
        h.client.emit(EcsControlEvent, [{ action: 'fireSecondary', state: 'start' }]);
        await h.step(4);
        h.client.emit(EcsControlEvent, [{ action: 'fireSecondary', state: false }]);
        await h.step(2);
        expect(clientShip.components.get(BoardingNoticeComponent)?.text).toBe('Target required to launch fighters');
        expect([...h.server.entities.values()].filter(e => e.components.has(BayWeaponIdComponent)).length).toBe(0);

        // 2. Spawn an enemy ship 260u ahead of the player carrier on the server and replicate to client.
        const enemy = makeShip(h.serverFx.pirateTargetHull);
        enemy.components.set(ShipDataComponent, h.serverFx.pirateTargetHull);
        enemy.components.set(OutfitsStateComponent, new Map());
        enemy.components.set(MultiplayerData, { owner: 'server' });
        enemy.components.set(NpcAIComponent, undefined);
        enemy.components.get(MovementStateComponent)!.position = new Position(1_500, -260);
        enemy.components.get(MovementStateComponent)!.velocity = new Vector(0, 0);
        h.server.entities.set('enemy-target', enemy);
        await h.step(12);

        expect(h.client.entities.has('enemy-target')).toBeTrue();
        const serverEnemy = h.server.entities.get('enemy-target')!;
        const initialShield = serverEnemy.components.get(ShieldComponent)!.current;
        const initialArmor = serverEnemy.components.get(ArmorComponent)!.current;
        expect(initialShield).toBeGreaterThan(0);

        // Target enemy and launch 1 Viper via Shift (fireSecondary)
        clientShip.components.set(TargetComponent, { target: 'enemy-target' });
        clientShip.components.get(MovementStateComponent)!.rotation = new Angle(0);
        await h.step(2);

        h.client.emit(EcsControlEvent, [{ action: 'fireSecondary', state: 'start' }]);
        await h.step(2);
        h.client.emit(EcsControlEvent, [{ action: 'fireSecondary', state: false }]);
        await h.step(12);

        // Verify server spawned a SERVER-OWNED fighter supervised by BayFighterSupervisorSystem!
        const serverFighters = [...h.server.entities.entries()]
            .filter(([, ent]) => ent.components.get(BayWeaponIdComponent) === 'nova:149');
        expect(serverFighters.length).toBe(1);
        const [fighterUuid, serverFighter] = serverFighters[0]!;
        expect(serverFighter.components.get(MultiplayerData)?.owner).toBe('server');
        expect(serverFighter.components.get(SourceComponent)).toBe('player');
        expect(serverFighter.components.get(OwnerComponent)?.owner).toBe('player');
        expect(serverShip.components.get(BayAmmoComponent)?.['nova:149']).toBe(3);

        // Replicated to client: PlayerShipSelector MUST stay on the flagship and bay ammo must read 3!
        expect(h.client.entities.has(fighterUuid)).toBeTrue();
        expect(clientShip.components.has(PlayerShipSelector)).toBeTrue();
        expect(h.client.entities.get(fighterUuid)!.components.has(PlayerShipSelector)).toBeFalse();
        expect(clientShip.components.get(BayAmmoComponent)?.['nova:149']).toBe(3);

        // 3. Step combat so the server-owned bay fighter engages and deals REAL authoritative damage!
        let dealtDamage = false;
        for (let i = 0; i < 180; i++) {
            await h.step(1);
            const shieldNow = serverEnemy.components.get(ShieldComponent)?.current ?? 0;
            const armorNow = serverEnemy.components.get(ArmorComponent)?.current ?? 0;
            if (shieldNow < initialShield || armorNow < initialArmor) {
                dealtDamage = true;
                break;
            }
        }
        expect(dealtDamage).toBeTrue();
        expect(serverEnemy.components.get(LastAttackerComponent)).toBe('player');

        // 4. Remove the enemy target -> BayFighterSupervisorSystem recalls fighter -> docks & refunds ammo!
        h.server.entities.delete('enemy-target');
        clientShip.components.set(TargetComponent, { target: undefined });
        serverShip.components.set(TargetComponent, { target: undefined });
        await h.step(4);
        expect(serverFighter.components.has(ReturnComponent)).toBeTrue();

        // Bring returning fighter near carrier to verify deterministic docking & refund (4 -> 3 -> 4)
        const carrierPos = serverShip.components.get(MovementStateComponent)!.position;
        serverFighter.components.get(MovementStateComponent)!.position = new Position(
            carrierPos.x + 20,
            carrierPos.y,
        );
        await h.step(6);

        expect(h.server.entities.has(fighterUuid)).toBeFalse();
        expect(serverShip.components.get(BayAmmoComponent)?.['nova:149']).toBe(4);
        expect(clientShip.components.get(BayAmmoComponent)?.['nova:149']).toBe(4);

        // 5. Owner-writable PlayerState landingCount/diedAt MUST NOT clear server BayAmmoComponent!
        serverShip.components.set(BayAmmoComponent, { 'nova:149': 1 });
        const srvState = serverShip.components.get(PlayerStateComponent)!;
        srvState.landingCount = (srvState.landingCount ?? 0) + 1;
        srvState.diedAt = 12345;
        await h.step(4);
        expect(serverShip.components.get(BayAmmoComponent)?.['nova:149']).toBe(1);

        // Only server-authoritative bayResetEpoch (e.g. CombatLedger open/replaceHull/respawn) clears BayAmmoComponent!
        h.authority.bayResetEpoch++;
        await h.step(4);
        expect(serverShip.components.has(BayAmmoComponent)).toBeFalse();
    });

    it('enforces live bay fighter ceiling across resets and avoids 2s head-of-line stall on dead bay targets', async () => {
        const h = await createMultiplayerHarness(
            path.join(tmpDir, 'bay-cap-hol.json'),
            { 'nova:157': 1 }, // Viper Bay (cap 4)
        );
        stores.push(h.store);

        const serverShip = h.server.entities.get('player')!;
        const enemy = makeShip(h.serverFx.pirateTargetHull);
        enemy.components.set(ShipDataComponent, h.serverFx.pirateTargetHull);
        enemy.components.set(OutfitsStateComponent, new Map());
        enemy.components.set(MultiplayerData, { owner: 'server' });
        enemy.components.set(NpcAIComponent, undefined);
        enemy.components.get(MovementStateComponent)!.position = new Position(1_500, -400);
        h.server.entities.set('live-enemy', enemy);
        await h.step(6);
        const enemyShield = enemy.components.get(ShieldComponent);
        if (enemyShield) {
            enemyShield.max = 10_000;
            enemyShield.current = 10_000;
        }

        // Send a bay intent targeting a non-existent/dead target (seq 1) followed immediately by
        // a valid live target (seq 2): seq 1 must be discarded immediately (no 2s head-of-line stall!).
        serverShip.components.set(FireIntentComponent, {
            shots: [{ seq: 1, weaponId: 'nova:149', seed: 11, exitIndex: 0, target: 'dead-target' }],
        });
        await h.step(1);
        expect(serverShip.components.get(FireLogComponent)?.rejectedSeqs).toContain(1);

        // Immediately send seq 2 targeting live-enemy -> spawns right away without waiting 2s!
        serverShip.components.set(FireIntentComponent, {
            shots: [{ seq: 2, weaponId: 'nova:149', seed: 12, exitIndex: 0, target: 'live-enemy' }],
        });
        await h.step(2);
        const countLiveFighters = () => [...h.server.entities.values()]
            .filter(e => e.components.get(SourceComponent) === 'player'
                && e.components.get(BayWeaponIdComponent) === 'nova:149').length;
        expect(countLiveFighters()).toBe(1);

        // Launch 3 more fighters (reaches cap 4), then force a server bayResetEpoch reset while
        // all 4 fighters are still alive: attempting a 5th launch MUST be blocked by activeCount < maxCap!
        let seq = 3;
        for (let i = 0; i < 3; i++) {
            await h.step(12); // > 300ms reload
            serverShip.components.set(FireIntentComponent, {
                shots: [{ seq: seq++, weaponId: 'nova:149', seed: 20 + i, exitIndex: 0, target: 'live-enemy' }],
            });
            await h.step(2);
        }
        expect(countLiveFighters()).toBe(4);

        h.authority.bayResetEpoch++;
        await h.step(12);
        expect(serverShip.components.has(BayAmmoComponent)).toBeFalse();

        // Try to stack a 5th fighter while 4 are still flying -> blocked!
        serverShip.components.set(FireIntentComponent, {
            shots: [{ seq: seq++, weaponId: 'nova:149', seed: 99, exitIndex: 0, target: 'live-enemy' }],
        });
        await h.step(4);
        expect(countLiveFighters()).toBe(4);
    });

    it('blocks Team Conquest friendly fire and cloaked bay launches, and sets faction GovtComponent on player bay fighters', async () => {
        const h = await createMultiplayerHarness(
            path.join(tmpDir, 'bay-conquest-team.json'),
            { 'nova:157': 1 },
            {},
            'conquest',
        );
        stores.push(h.store);

        h.server.resources.set(RealmModeResource, 'conquest');
        h.client.resources.set(RealmModeResource, 'conquest');

        const clientShip = h.client.entities.get('player')!;
        const serverShip = h.server.entities.get('player')!;
        const clientPlayerState = clientShip.components.get(PlayerStateComponent)!;
        const serverPlayerState = serverShip.components.get(PlayerStateComponent)!;
        clientPlayerState.conquestFaction = 'federation';
        serverPlayerState.conquestFaction = 'federation';
        // Carrier has NO GovtComponent -> fighter must still inherit player's Conquest faction!
        serverShip.components.delete(GovtComponent);
        const fedGovt = playerConquestFaction(serverPlayerState, serverShip.components.get(ShipComponent)?.id);

        const makeBotState = (callsign: string, factionGovt: number) => ({
            callsign,
            mode: 'attack' as const,
            factionGovt,
            homeSystem: 'nova:130',
            tier: 1,
            gatheredCredits: 0,
            lastModeSwitchAt: 0,
            upgradePending: false,
        });

        // Spawn same-team Conquest ally, cloaked enemy, and visible enemy.
        const ally = makeShip(h.serverFx.pirateTargetHull);
        ally.components.set(ShipDataComponent, h.serverFx.pirateTargetHull);
        ally.components.set(MultiplayerData, { owner: 'server' });
        ally.components.set(ConquestBotComponent, makeBotState('Fed Ally', fedGovt));
        ally.components.get(MovementStateComponent)!.position = new Position(1_500, -250);
        h.server.entities.set('conquest-ally', ally);

        const cloakedEnemy = makeShip(h.serverFx.pirateTargetHull);
        cloakedEnemy.components.set(ShipDataComponent, h.serverFx.pirateTargetHull);
        cloakedEnemy.components.set(MultiplayerData, { owner: 'server' });
        cloakedEnemy.components.set(ConquestBotComponent, makeBotState('Auroran Ghost', fedGovt + 1));
        cloakedEnemy.components.set(CloakStateComponent, {
            cloaked: true,
            transitionStartedAt: 0,
            alpha: 0.12,
        });
        cloakedEnemy.components.get(MovementStateComponent)!.position = new Position(1_500, -250);
        h.server.entities.set('cloaked-enemy', cloakedEnemy);

        const visibleEnemy = makeShip(h.serverFx.pirateTargetHull);
        visibleEnemy.components.set(ShipDataComponent, h.serverFx.pirateTargetHull);
        visibleEnemy.components.set(MultiplayerData, { owner: 'server' });
        visibleEnemy.components.set(ConquestBotComponent, makeBotState('Auroran Raider', fedGovt + 1));
        visibleEnemy.components.get(MovementStateComponent)!.position = new Position(1_500, -250);
        h.server.entities.set('visible-enemy', visibleEnemy);
        await h.step(10);
        expect(h.client.entities.has('conquest-ally')).toBeTrue();
        expect(h.client.entities.has('cloaked-enemy')).toBeTrue();
        expect(h.client.entities.has('visible-enemy')).toBeTrue();

        // Server isLiveCombatTarget must reject same-team ally AND cloaked enemy, and accept visible enemy!
        expect(isLiveCombatTarget(
            h.server.entities, 'conquest-ally', '', 'player', serverShip, undefined, 0, 'conquest',
        )).toBeFalse();
        expect(isLiveCombatTarget(
            h.server.entities, 'cloaked-enemy', '', 'player', serverShip, undefined, 0, 'conquest',
        )).toBeFalse();
        expect(isLiveCombatTarget(
            h.server.entities, 'visible-enemy', '', 'player', serverShip, undefined, 0, 'conquest',
        )).toBeTrue();

        // Browser attempt to launch at same-team ally must NOT emit FireIntent or spawn a fighter!
        clientShip.components.set(TargetComponent, { target: 'conquest-ally' });
        h.client.emit(EcsControlEvent, [{ action: 'fireSecondary', state: 'start' }]);
        await h.step(4);
        h.client.emit(EcsControlEvent, [{ action: 'fireSecondary', state: false }]);
        await h.step(4);
        expect([...h.server.entities.values()].filter(e => e.components.has(BayWeaponIdComponent)).length).toBe(0);

        // Browser attempt to launch at cloaked enemy must NOT emit FireIntent or spawn a fighter!
        clientShip.components.set(TargetComponent, { target: 'cloaked-enemy' });
        h.client.emit(EcsControlEvent, [{ action: 'fireSecondary', state: 'start' }]);
        await h.step(4);
        h.client.emit(EcsControlEvent, [{ action: 'fireSecondary', state: false }]);
        await h.step(4);
        expect([...h.server.entities.values()].filter(e => e.components.has(BayWeaponIdComponent)).length).toBe(0);

        // Direct server intent against visible enemy spawns fighter WITH player's Team Conquest GovtComponent!
        clientShip.components.set(TargetComponent, { target: 'visible-enemy' });
        h.client.emit(EcsControlEvent, [{ action: 'fireSecondary', state: 'start' }]);
        await h.step(2);
        h.client.emit(EcsControlEvent, [{ action: 'fireSecondary', state: false }]);
        await h.step(10);
        const fighters = [...h.server.entities.values()].filter(
            e => e.components.get(BayWeaponIdComponent) === 'nova:149',
        );
        expect(fighters.length).toBe(1);
        expect(fighters[0]!.components.get(GovtComponent)?.id).toBe(fedGovt);
    });

    it('completes a full oneAmmoPerBurst secondary burst on its final 1 ammo unit on browser', async () => {
        const h = await createMultiplayerHarness(
            path.join(tmpDir, 'burst-final-ammo.json'),
            { 'nova:139': 1, 'nova:140': 1 }, // Burst Pod (burstCount=3, oneAmmoPerBurst=true) with ONLY 1 ammo!
            { 'nova:140': 1 },
        );
        stores.push(h.store);

        const clientShip = h.client.entities.get('player')!;
        expect(clientShip.components.get(ActiveSecondaryWeapon)?.secondary).toBe('nova:139');

        // Hold fireSecondary across the 3-shot burst (reload=33ms -> 1 shot per tick for 3 ticks).
        // All 3 shots of the final burst MUST predict & fire cleanly for 1 ammo unit!
        h.client.emit(EcsControlEvent, [{ action: 'fireSecondary', state: 'start' }]);
        await h.step(6);
        h.client.emit(EcsControlEvent, [{ action: 'fireSecondary', state: false }]);
        await h.step(6);

        const intentShots = clientShip.components.get(FireIntentComponent)?.shots ?? [];
        expect(intentShots.filter(s => s.weaponId === 'nova:139').length).toBe(3);
        expect(h.authority.balance.ammo['nova:140']).toBe(0);
    });
});
