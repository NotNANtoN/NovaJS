import 'jasmine';
import { MockGameData } from 'novadatainterface/MockGameData';
import { getDefaultOutfitData } from 'novadatainterface/OutfitData';
import { getDefaultShipData } from 'novadatainterface/ShipData';
import { Entity } from 'nova_ecs/entity';
import { World } from 'nova_ecs/world';
import { GameDataResource } from './game_data_resource';
import { OutfitsStateComponent } from './outfit_plugin';
import { PlatformResource } from './platform_plugin';
import { PlayerShipSelector } from './player_ship_plugin';
import { createInitialPlayerState, PlayerStateComponent, PlayerStorePort } from './player_state';
import { CombatAuthorityComponent, CombatLedger } from './combat_resources';
import { ShipComponent, ShipDataComponent } from './ship_plugin';
import { AdoptServerHullSystem, transferFlagship } from './flagship_swap';

describe('transferFlagship', () => {
    it('swaps the player flagship and preserves the old hull as an escort in fleet', () => {
        const state = createInitialPlayerState();
        state.shipId = 'nova:128'; // Starter Shuttle

        const playerEntity = new Entity('player')
            .addComponent(PlayerStateComponent, state)
            .addComponent(ShipComponent, { id: 'nova:128' });

        const result = transferFlagship(state, playerEntity, 'nova:130', 'player-uuid');

        expect(result.previousShipId).toBe('nova:128');
        expect(result.newShipId).toBe('nova:130');
        expect(state.shipId).toBe('nova:130');
        expect(playerEntity.components.get(ShipComponent)?.id).toBe('nova:130');
        expect(state.escorts?.length).toBe(1);
        expect(state.escorts?.[0].shipId).toBe('nova:128');
        expect(state.escorts?.[0].dailyPay).toBe(10);
    });

    it('resets CombatAuthority installedOutfits and trims excess non-mission cargo when commandeering a smaller hull at max escorts', async () => {
        const gameData = new MockGameData();
        const heavyHauler = {
            ...getDefaultShipData(),
            id: 'nova:140',
            name: 'Heavy Hauler',
            cargoCapacity: 50,
            fuelCapacity: 300,
            outfits: {},
        };
        const interceptor = {
            ...getDefaultShipData(),
            id: 'nova:131',
            name: 'Interceptor',
            cargoCapacity: 5,
            fuelCapacity: 200,
            outfits: {},
        };
        const cargoExp = {
            ...getDefaultOutfitData(),
            id: 'nova:cargo-exp',
            physics: { freeMass: 5, freeCargo: 10 },
        };
        gameData.data.Ship.map.set(heavyHauler.id, heavyHauler);
        gameData.data.Ship.map.set(interceptor.id, interceptor);
        gameData.data.Outfit.map.set(cargoExp.id, cargoExp);
        await Promise.all([
            gameData.data.Ship.get(heavyHauler.id),
            gameData.data.Ship.get(interceptor.id),
            gameData.data.Outfit.get(cargoExp.id),
        ]);

        const state = createInitialPlayerState();
        state.gameMode = 'ffa_mega';
        state.shipId = heavyHauler.id;
        state.cargoCapacity = 60;
        state.escorts = [];
        state.holds = [
            { commodity: 'Mission Packet', tons: 3, isMissionCargo: true },
            { commodity: 'Refined Metal', tons: 40, isMissionCargo: false },
        ];
        const store = {
            get: async () => structuredClone(state),
            saveCombatResources: () => 1,
        } as unknown as PlayerStorePort;
        const ledger = new CombatLedger(store, gameData);
        const authority = await ledger.get('commandeer-pilot', 'ffa_mega');
        authority.installedOutfits.set(cargoExp.id, 1);
        authority.installedOutfits.set('conquest:vellos_dart_license', 1);
        const beforeBayEpoch = authority.bayResetEpoch;

        const playerEntity = new Entity('player')
            .addComponent(PlayerStateComponent, state)
            .addComponent(ShipComponent, { id: heavyHauler.id })
            .addComponent(ShipDataComponent, heavyHauler)
            .addComponent(CombatAuthorityComponent, authority);

        // maxEscorts = 0 simulates a full fleet where the old hull cannot be added as an escort
        transferFlagship(state, playerEntity, interceptor.id, 'player-uuid', 0, {
            newShipData: interceptor,
            previousShipData: heavyHauler,
            gameData,
            reconciliation: ledger.reconciliation,
            ownerPeer: 'peer-cmd',
        });

        expect(state.shipId).toBe(interceptor.id);
        expect(state.cargoCapacity).toBe(5);
        expect(state.holds).toEqual([
            { commodity: 'Mission Packet', tons: 3, isMissionCargo: true },
            { commodity: 'Refined Metal', tons: 2, isMissionCargo: false },
        ]);
        expect(authority.installedOutfits.has(cargoExp.id)).toBeFalse();
        expect(authority.installedOutfits.get('conquest:vellos_dart_license')).toBe(1);
        expect(authority.bayResetEpoch).toBeGreaterThan(beforeBayEpoch);
        expect(authority.state.cargoCapacity).toBe(5);
        expect(authority.state.holds).toEqual(state.holds);
    });
});

describe('AdoptServerHullSystem', () => {
    it('does not clobber server-authoritative Arena cargoCapacity (including hired escorts) in flight', async () => {
        const gameData = new MockGameData();
        const shuttle = { ...getDefaultShipData(), id: 'nova:128', cargoCapacity: 10, outfits: {} };
        const drone = { ...getDefaultShipData(), id: 'nova:130', cargoCapacity: 10, outfits: {} };
        gameData.data.Ship.map.set(shuttle.id, shuttle);
        gameData.data.Ship.map.set(drone.id, drone);
        await gameData.data.Ship.get(shuttle.id);
        await gameData.data.Ship.get(drone.id);

        const world = new World();
        world.resources.set(GameDataResource, gameData);
        world.resources.set(PlatformResource, 'browser');
        world.addSystem(AdoptServerHullSystem);

        const state = createInitialPlayerState();
        state.gameMode = 'ffa_mega';
        state.shipId = shuttle.id;
        state.escorts = [{ id: 'd1', shipId: drone.id, dailyPay: 100 }];
        state.cargoCapacity = 20;

        const player = new Entity('player')
            .addComponent(PlayerShipSelector, undefined)
            .addComponent(PlayerStateComponent, state)
            .addComponent(ShipComponent, { id: shuttle.id })
            .addComponent(ShipDataComponent, shuttle)
            .addComponent(OutfitsStateComponent, new Map());
        world.entities.set('player', player);

        world.step();

        expect(state.cargoCapacity).toBe(20);
    });

    it('computes full fleet cargoCapacity (hull + outfits + escorts) in Story mode instead of bare hull', async () => {
        const gameData = new MockGameData();
        const shuttle = { ...getDefaultShipData(), id: 'nova:128', cargoCapacity: 10, outfits: {} };
        const drone = { ...getDefaultShipData(), id: 'nova:130', cargoCapacity: 10, outfits: {} };
        const cargoExp = { ...getDefaultOutfitData(), id: 'nova:cargo-exp', physics: { freeMass: 5, freeCargo: 5 } };
        gameData.data.Ship.map.set(shuttle.id, shuttle);
        gameData.data.Ship.map.set(drone.id, drone);
        gameData.data.Outfit.map.set(cargoExp.id, cargoExp);
        await gameData.data.Ship.get(shuttle.id);
        await gameData.data.Ship.get(drone.id);
        await gameData.data.Outfit.get(cargoExp.id);

        const world = new World();
        world.resources.set(GameDataResource, gameData);
        world.resources.set(PlatformResource, 'browser');
        world.addSystem(AdoptServerHullSystem);

        const state = createInitialPlayerState();
        state.gameMode = 'story';
        state.shipId = shuttle.id;
        state.escorts = [{ id: 'd1', shipId: drone.id, dailyPay: 100 }];
        state.cargoCapacity = 10;

        const player = new Entity('player')
            .addComponent(PlayerShipSelector, undefined)
            .addComponent(PlayerStateComponent, state)
            .addComponent(ShipComponent, { id: shuttle.id })
            .addComponent(ShipDataComponent, shuttle)
            .addComponent(OutfitsStateComponent, new Map([[cargoExp.id, { count: 1 }]]));
        world.entities.set('player', player);

        world.step();

        expect(state.cargoCapacity).toBe(25);
    });
});
