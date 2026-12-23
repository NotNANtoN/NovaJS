import 'jasmine';
import * as PIXI from 'pixi.js';
import { Entity } from 'nova_ecs/entity';
import { Subject } from 'rxjs';
import { MockGameData } from 'novadatainterface/MockGameData';
import { getDefaultMissionData, MissionOfferLocation } from 'novadatainterface/MissionData';
import { getDefaultPlanetData } from 'novadatainterface/PlanetData';
import { getDefaultSystemData } from 'novadatainterface/SystemData';
import { getDefaultShipData } from 'novadatainterface/ShipData';
import { createInitialPlayerState, PlayerStateComponent } from '../nova_plugin/player_state';
import { ShipDataComponent } from '../nova_plugin/ship_plugin';
import { OutfitsStateComponent } from '../nova_plugin/outfit_plugin';
import { ControlEvent } from '../nova_plugin/controls_plugin';
import { MissionBbs, MissionInfo } from './mission_bbs';
import { TradeCenter } from './trade_center';
import { Spaceport } from './spaceport';
import { statusBarCargoText } from '../display/status_bar_content';

describe('spaceport sidebar status bar synchronization', () => {
    let gameData: MockGameData;
    let controlEvents: Subject<ControlEvent>;

    beforeEach(() => {
        gameData = new MockGameData();
        controlEvents = new Subject<ControlEvent>();

        // Provide sprite stubs required by Menu and Button components
        (gameData as any).spriteFromPict = () => new PIXI.Sprite(PIXI.Texture.EMPTY);
        (gameData as any).spriteFromPictAsync = async () => new PIXI.Sprite(PIXI.Texture.EMPTY);
        (gameData as any).textureFromPict = () => PIXI.Texture.EMPTY;
        (gameData as any).textureFromPictAsync = async () => PIXI.Texture.EMPTY;

        spyOn(PIXI.CanvasTextMetrics, 'measureText').and.returnValue({
            width: 50,
            height: 12,
            lines: ['test'],
            lineHeight: 12,
            maxLineWidth: 50,
            fontProperties: { ascent: 10, descent: 2, fontSize: 12 },
        } as any);

        // Set up minimal system and planets
        const earth = { ...getDefaultPlanetData(), id: 'nova:earth', name: 'Earth', canLand: true, inhabited: true };
        const mars = { ...getDefaultPlanetData(), id: 'nova:mars', name: 'Mars', canLand: true, inhabited: true };
        gameData.data.Planet.map.set('nova:earth', earth);
        gameData.data.Planet.map.set('nova:mars', mars);

        const sol = {
            ...getDefaultSystemData(),
            id: 'nova:sol',
            name: 'Sol',
            planets: ['nova:earth', 'nova:mars'],
        };
        gameData.data.System.map.set('nova:sol', sol);

        gameData.data.Ship.map.set('nova:128', {
            ...getDefaultShipData(),
            id: 'nova:128',
            cargoCapacity: 50,
        });
    });

    it('immediately calls onUpdateShip and updates free cargo when accepting a mission in MissionBbs', () => {
        const bbs = new MissionBbs(gameData as any, 'nova:earth', controlEvents);
        const state = createInitialPlayerState();
        state.currentSystem = 'nova:sol';
        state.cargoCapacity = 50;
        state.credits = 10_000;

        const ship = new Entity()
            .addComponent(PlayerStateComponent, state)
            .addComponent(OutfitsStateComponent, new Map());

        (bbs as any).setInput(ship);
        (bbs as any).world = {
            systems: [gameData.data.System.map.get('nova:sol')],
            planets: [gameData.data.Planet.map.get('nova:earth'), gameData.data.Planet.map.get('nova:mars')],
            governments: [],
            planetNames: new Map([['nova:earth', 'Earth'], ['nova:mars', 'Mars']]),
            systemNames: new Map([['nova:sol', 'Sol']]),
        };

        const mission1 = {
            ...getDefaultMissionData(),
            id: 'nova:cargo_mission_1',
            name: 'Deliver Medical Supplies',
            cargoType: 3,
            cargoQty: 30,
            payVal: 50_000,
            travelStel: 2, // Mars
            returnStel: -1,
        };

        const mission2 = {
            ...getDefaultMissionData(),
            id: 'nova:cargo_mission_2',
            name: 'Deliver Machine Parts',
            cargoType: 4,
            cargoQty: 25,
            payVal: 40_000,
            travelStel: 2, // Mars
            returnStel: -1,
        };

        (bbs as any).offers = [
            {
                mission: mission1,
                resolved: { travelDestination: 'nova:mars', returnDestination: 'nova:mars' },
                available: true,
            },
            {
                mission: mission2,
                resolved: { travelDestination: 'nova:mars', returnDestination: 'nova:mars' },
                available: true,
            },
        ];
        (bbs as any).selectionIndex = 0;

        let updateCallCount = 0;
        let lastUpdatedShip: Entity | undefined;
        bbs.onUpdateShip = (updatedShip) => {
            updateCallCount++;
            lastUpdatedShip = updatedShip;
        };

        // Accept the first mission (30 tons)
        (bbs as any).acceptSelected();

        expect(updateCallCount).toBeGreaterThanOrEqual(1);
        expect(lastUpdatedShip).toBe(ship);

        const updatedState = ship.components.get(PlayerStateComponent)!;
        expect(updatedState.holds.length).toBe(1);
        expect(updatedState.holds[0].tons).toBe(30);

        // Status bar cargo reading should immediately reflect 20 tons free
        const cargoText = statusBarCargoText(updatedState);
        expect(cargoText.free).toBe('20');

        // Remaining mission requires 25 tons, which exceeds the 20 tons now free,
        // so its available flag must have been updated to false
        const remainingOffers = (bbs as any).offers;
        expect(remainingOffers.length).toBe(1);
        expect(remainingOffers[0].mission.id).toBe('nova:cargo_mission_2');
        expect(remainingOffers[0].available).toBe(false);
    });

    it('immediately calls onUpdateShip when buying and selling commodities in TradeCenter', () => {
        const trade = new TradeCenter(gameData as any, 'nova:earth', controlEvents);
        const state = createInitialPlayerState();
        state.cargoCapacity = 50;
        state.credits = 10_000;

        const ship = new Entity().addComponent(PlayerStateComponent, state);
        (trade as any).setInput(ship);

        (trade as any).offers = [
            { commodity: 'Food', price: 100, priceLevel: 'medium', canBuy: true, canSell: true },
        ];
        (trade as any).selectionIndex = 0;

        let updateCount = 0;
        trade.onUpdateShip = () => {
            updateCount++;
        };

        // Buy 10 tons of Food
        (trade as any).buySelected(10);
        expect(updateCount).toBe(1);
        expect(state.credits).toBe(9_000);
        expect(statusBarCargoText(state).free).toBe('40');

        // Sell 5 tons of Food
        (trade as any).sellSelected(5);
        expect(updateCount).toBe(2);
        expect(state.credits).toBe(9_500);
        expect(statusBarCargoText(state).free).toBe('45');
    });

    it('immediately calls onUpdateShip when aborting a mission in MissionInfo', () => {
        const info = new MissionInfo(gameData as any, controlEvents);
        const state = createInitialPlayerState();
        state.cargoCapacity = 50;
        state.holds = [
            { commodity: 'nova:cargo_mission', tons: 20, isMissionCargo: true },
        ];
        state.activeMissions = [
            {
                missionId: 'nova:cargo_mission',
                missionUuid: 'uuid-1',
                state: 'active',
                destination: 'nova:mars',
                cargo: { type: 1, quantity: 20 },
            },
        ];

        const ship = new Entity().addComponent(PlayerStateComponent, state);
        (info as any).setInput(ship);

        const missionData = {
            ...getDefaultMissionData(),
            id: 'nova:cargo_mission',
            canAbort: true,
        };

        (info as any).entries = [
            {
                entry: state.activeMissions[0],
                mission: missionData,
            },
        ];
        (info as any).selectionIndex = 0;

        let updateCalled = false;
        info.onUpdateShip = () => {
            updateCalled = true;
        };

        (info as any).abortSelected();
        expect(updateCalled).toBe(true);
        expect(statusBarCargoText(state).free).toBe('50');
    });

    it('displays passenger transport objective and clean title in MissionInfo', () => {
        const info = new MissionInfo(gameData as any, controlEvents);
        const state = createInitialPlayerState();
        state.activeMissions = [
            {
                missionId: 'nova:200',
                missionUuid: 'uuid-ferry',
                state: 'active',
                destination: 'nova:mars',
            },
        ];

        const ship = new Entity().addComponent(PlayerStateComponent, state);
        (info as any).setInput(ship);
        (info as any).missionWorld = {
            systems: [gameData.data.System.map.get('nova:sol')],
            planets: [gameData.data.Planet.map.get('nova:earth'), gameData.data.Planet.map.get('nova:mars')],
            governments: [],
            planetNames: new Map([['nova:earth', 'Earth'], ['nova:mars', 'Mars']]),
            systemNames: new Map([['nova:sol', 'Sol']]),
        };

        const ferryMission = {
            ...getDefaultMissionData(),
            id: 'nova:200',
            name: 'Ferry Passengers to Mars',
            cargo: '*passengers',
            cargoQty: -1,
            shipGoal: 1, // Retail default in mïsn
            shipCount: -1, // No ships to destroy
            canAbort: true,
            quickBrief: 'These passengers need to get to Mars.',
        };

        (info as any).entries = [
            {
                entry: state.activeMissions[0],
                mission: ferryMission,
            },
        ];
        (info as any).selectionIndex = 0;

        (info as any).render();

        // The list row should only have the selection arrow and mission name, without [active] or redundant destination
        expect((info as any).list.text).toBe('▶ Ferry Passengers to Mars');

        // The detail should correctly state passenger transport, NOT destroying target vessel
        expect((info as any).detail.text).toContain('Objective: Transport passenger(s) to Mars');
        expect((info as any).detail.text).not.toContain('Destroy target vessel');
        // Unnecessary clutter like hops, plotted, and hold should not be present
        expect((info as any).detail.text).not.toContain('Hops:');
        expect((info as any).detail.text).not.toContain('Plotted:');
        expect((info as any).detail.text).not.toContain('Hold:');
    });

    it('wires sub-dialog onUpdateShip handlers in Spaceport', () => {
        spyOn(Spaceport.prototype, 'build').and.returnValue(Promise.resolve());
        const planet = { ...getDefaultPlanetData(), id: 'nova:earth', name: 'Earth', services: ['bar', 'trade'] };
        gameData.data.Planet.map.set('nova:earth', planet);

        const spaceport = new Spaceport(gameData as any, planet, controlEvents);
        let spaceportUpdateCalled = false;
        spaceport.onUpdateShip = () => {
            spaceportUpdateCalled = true;
        };

        const ship = new Entity().addComponent(PlayerStateComponent, createInitialPlayerState());

        // Calling sub-dialog onUpdateShip propagates to spaceport.onUpdateShip
        (spaceport as any).missionBbs.onUpdateShip(ship);
        expect(spaceportUpdateCalled).toBe(true);

        spaceportUpdateCalled = false;
        (spaceport as any).tradeCenter.onUpdateShip(ship);
        expect(spaceportUpdateCalled).toBe(true);

        spaceportUpdateCalled = false;
        (spaceport as any).missionInfo.onUpdateShip(ship);
        expect(spaceportUpdateCalled).toBe(true);

        spaceportUpdateCalled = false;
        (spaceport as any).bar.onUpdateShip(ship);
        expect(spaceportUpdateCalled).toBe(true);
    });

    it('makes spaceport container visible immediately when displaying landing notices', async () => {
        spyOn(Spaceport.prototype, 'build').and.returnValue(Promise.resolve());
        const planet = { ...getDefaultPlanetData(), id: 'nova:earth', name: 'Earth' };
        gameData.data.Planet.map.set('nova:earth', planet);

        const spaceport = new Spaceport(gameData as any, planet, controlEvents);
        const ship = new Entity().addComponent(PlayerStateComponent, createInitialPlayerState());

        let noticeShown = false;
        let containerVisibleDuringNotice = false;
        spyOn((spaceport as any).landingNoticeDialog, 'show').and.callFake(async () => {
            noticeShown = true;
            containerVisibleDuringNotice = spaceport.container.visible;
        });

        // Trigger done() after notice to complete super.show
        setTimeout(() => (spaceport as any).done(), 10);

        await spaceport.show(ship, [{ kind: 'success', text: 'Passenger delivered.', missionId: 'nova:200' }], true);

        expect(noticeShown).toBe(true);
        expect(containerVisibleDuringNotice).toBe(true);
    });

    it('checks and presents service-specific mission offers when opening trade center', async () => {
        spyOn(Spaceport.prototype, 'build').and.returnValue(Promise.resolve());
        const planet = {
            ...getDefaultPlanetData(),
            id: 'nova:earth',
            name: 'Earth',
            services: ['trade', 'commodity'],
        };
        gameData.data.Planet.map.set('nova:earth', planet);

        const spaceport = new Spaceport(gameData as any, planet, controlEvents);
        const ship = new Entity()
            .addComponent(PlayerStateComponent, createInitialPlayerState())
            .addComponent(ShipDataComponent, getDefaultShipData());
        (spaceport as any).input = ship;
        (spaceport as any).data = planet;
        (spaceport as any).tradeCenterAvailable = true;

        const presentedLocations: MissionOfferLocation[] = [];
        spyOn(spaceport as any, 'presentServiceMissionOffers').and.callFake(async (location: MissionOfferLocation) => {
            presentedLocations.push(location);
        });

        // Trigger showTradeCenter
        spyOn((spaceport as any).tradeCenter, 'show').and.returnValue(Promise.resolve(ship));
        await (spaceport as any).controls.controls.tradeCenter();

        expect(presentedLocations).toContain(MissionOfferLocation.Trading);
    });

    it('pops CARGO SOLD landing receipt in Conquest mode, updates status bar immediately, and blocks Trade Center hotkey', async () => {
        spyOn(Spaceport.prototype, 'build').and.returnValue(Promise.resolve());
        const planet = {
            ...getDefaultPlanetData(),
            id: 'nova:128',
            name: 'Earth',
            canLand: true,
            inhabited: true,
            flags: 0x0000_0001,
        };
        gameData.data.Planet.map.set('nova:128', planet);

        const spaceport = new Spaceport(gameData as any, planet, controlEvents);
        (spaceport as any).data = planet;
        (spaceport as any).tradeCenterAvailable = true;

        const conquestState = createInitialPlayerState();
        conquestState.gameMode = 'conquest';
        conquestState.credits = 23_800;
        conquestState.holds = [
            { commodity: 'Water Ice', tons: 4, isMissionCargo: false, originPlanetId: 'nova:128' },
        ];
        const ship = new Entity()
            .addComponent(PlayerStateComponent, conquestState)
            .addComponent(ShipDataComponent, getDefaultShipData());

        const onUpdateSpy = jasmine.createSpy('onUpdateShip');
        spaceport.onUpdateShip = onUpdateSpy;

        // Simulate server auto-sell report attached during authorizeLanding
        (spaceport as any).pendingAutoSellReport = {
            landedPlanetId: 'nova:128',
            soldItems: [
                { commodity: 'Rare Crystals', tons: 3, credits: 13_800, rarity: 'rare' },
            ],
            heldOriginItems: [
                { commodity: 'Water Ice', tons: 4, originPlanetId: 'nova:128' },
            ],
            totalTonsSold: 3,
            totalCredits: 13_800,
        };

        const shownNotices: Array<{ title?: string; text: string }> = [];
        spyOn((spaceport as any).landingNoticeDialog, 'show').and.callFake(
            async (notice: { title?: string; text: string }) => {
                shownNotices.push(notice);
            },
        );

        const tradeCenterShowSpy = spyOn((spaceport as any).tradeCenter, 'show')
            .and.returnValue(Promise.resolve(ship));

        setTimeout(() => {
            void (spaceport as any).controls.controls.tradeCenter();
            (spaceport as any).done();
        }, 10);

        await spaceport.show(ship, [], true);

        expect(onUpdateSpy).toHaveBeenCalledWith(ship);
        expect(shownNotices.length).toBe(1);
        expect(shownNotices[0]!.title).toBe('CARGO SOLD');
        expect(shownNotices[0]!.text).toContain('Rare Crystals');
        expect(shownNotices[0]!.text).toContain('cannot sell at origin planet');
        expect(tradeCenterShowSpy).not.toHaveBeenCalled();
    });

    it('blocks Mission BBS hotkey (KeyN) and prevents MissionBoard from loading retail Storyline missions in FFA', async () => {
        spyOn(Spaceport.prototype, 'build').and.returnValue(Promise.resolve());
        const planet = {
            ...getDefaultPlanetData(),
            id: 'nova:128',
            name: 'Earth',
            services: ['missionBBS', 'bar', 'outfitter', 'shipyard'],
        };
        gameData.data.Planet.map.set('nova:128', planet);
        const storyMission = {
            ...getDefaultMissionData(),
            id: 'nova:700',
            name: 'Retail Story Mission',
            availLoc: MissionOfferLocation.MissionComputer,
            availStel: -1,
            travelStel: -1,
            returnStel: -1,
        };
        gameData.data.Mission.map.set(storyMission.id, storyMission);

        const spaceport = new Spaceport(gameData as any, planet, controlEvents);
        const ffaState = createInitialPlayerState();
        ffaState.gameMode = 'ffa';
        const ship = new Entity()
            .addComponent(PlayerStateComponent, ffaState)
            .addComponent(ShipDataComponent, getDefaultShipData());
        (spaceport as any).input = ship;
        (spaceport as any).data = planet;

        const bbsShowSpy = spyOn((spaceport as any).missionBbs, 'show')
            .and.returnValue(Promise.resolve(ship));
        await (spaceport as any).controls.controls.missionBBS();
        expect(bbsShowSpy).not.toHaveBeenCalled();

        // Direct MissionBoard refreshOffers in FFA yields zero offers for both MissionComputer and Bar
        (spaceport as any).missionBbs.input = ship;
        await (spaceport as any).missionBbs.refreshOffers();
        expect((spaceport as any).missionBbs.offers).toEqual([]);

        (spaceport as any).bar.input = ship;
        await (spaceport as any).bar.refreshOffers();
        expect((spaceport as any).bar.offers).toEqual([]);
    });

    it('rebuilds a docked ship to starter Shuttle with stock outfits when Spaceport.done() receives a round-reset receipt', async () => {
        const { OutfitsStateComponent } = await import('../nova_plugin/outfit_plugin');
        const { ShipComponent } = await import('../nova_plugin/ship_plugin');

        spyOn(Spaceport.prototype, 'build').and.returnValue(Promise.resolve());
        const shuttle = {
            ...getDefaultShipData(),
            id: 'nova:128',
            name: 'Shuttle',
            fuelCapacity: 300,
            cargoCapacity: 15,
            outfits: {},
        };
        const kestrel = {
            ...getDefaultShipData(),
            id: 'nova:381',
            name: 'Kestrel',
            fuelCapacity: 200,
            cargoCapacity: 60,
            outfits: { 'nova:150': 2 },
        };
        gameData.data.Ship.map.set(shuttle.id, shuttle);
        gameData.data.Ship.map.set(kestrel.id, kestrel);
        const planet = { ...getDefaultPlanetData(), id: 'nova:128', name: 'Earth' };
        gameData.data.Planet.map.set(planet.id, planet);

        const spaceport = new Spaceport(gameData as any, planet, controlEvents);
        const ffaState = createInitialPlayerState();
        ffaState.gameMode = 'ffa';
        ffaState.shipId = 'nova:381';
        ffaState.credits = 900_000;
        ffaState.kills = 12;
        ffaState.holds = [{ commodity: 'Metals', tons: 10, isMissionCargo: false }];
        ffaState.combatResources = { shipId: 'nova:381', fuel: 200, ammo: {}, revision: 4 };

        const ship = new Entity()
            .addComponent(PlayerStateComponent, ffaState)
            .addComponent(ShipComponent, { id: 'nova:381' })
            .addComponent(ShipDataComponent, kestrel)
            .addComponent(OutfitsStateComponent, new Map([['nova:150', { count: 2 }]]));
        (spaceport as any).input = ship;
        (spaceport as any).data = planet;

        const prevFetch = globalThis.fetch;
        (globalThis as { fetch?: typeof fetch }).fetch = (async (_url: string | URL | Request, init?: RequestInit) => {
            const body = JSON.parse(String(init?.body)) as { action: string };
            if (body.action === 'close') {
                return { ok: false, status: 409, text: async () => 'Stale combat transaction' } as Response;
            }
            // 'sync' returns the authoritative post-round-reset Shuttle state
            return {
                ok: true,
                status: 200,
                text: async () => '',
                json: async () => ({
                    balance: { shipId: 'nova:128', fuel: 300, ammo: {}, revision: 6 },
                    credits: 10_000,
                    landed: null,
                    roundReset: true,
                    kills: 0,
                    holds: [],
                    cargoCapacity: 15,
                    activeMissions: [],
                }),
            } as Response;
        }) as typeof fetch;

        try {
            await (spaceport as any).done();
            expect(ship.components.get(ShipComponent)?.id).toBe('nova:128');
            expect(ship.components.get(ShipDataComponent)?.id).toBe('nova:128');
            expect(ship.components.get(OutfitsStateComponent)?.has('nova:150')).toBeFalse();
            expect(ffaState.shipId).toBe('nova:128');
            expect(ffaState.credits).toBe(10_000);
            expect(ffaState.kills).toBe(0);
            expect(ffaState.holds).toEqual([]);
        } finally {
            globalThis.fetch = prevFetch;
        }
    });

    it('mounts every dialog container including Hangar inside Spaceport.container after build()', async () => {
        const planet = {
            ...getDefaultPlanetData(),
            id: 'nova:128',
            name: 'Earth',
            flags: 0x0001 | 0x0002 | 0x0004 | 0x0008,
            inhabited: true,
            canLand: true,
        };
        gameData.data.Planet.map.set(planet.id, planet);

        const spaceport = new Spaceport(gameData as any, planet, controlEvents);
        await spaceport.buildPromise;

        const dialogContainers = (spaceport as any).dialogContainers as Set<unknown>;
        const hangar = (spaceport as any).hangar;
        expect(dialogContainers.has(hangar.container)).toBeTrue();
        for (const container of dialogContainers) {
            expect(spaceport.container.children).toContain(container as any);
        }

        const ffaState = createInitialPlayerState();
        ffaState.gameMode = 'ffa_mega';
        ffaState.planetHangar = { [planet.id]: { 'Exotic Matter': 2 } };
        const ship = new Entity()
            .addComponent(PlayerStateComponent, ffaState)
            .addComponent(ShipDataComponent, getDefaultShipData());
        (spaceport as any).input = ship;
        (spaceport as any).data = planet;

        const hangarDonePromise = hangar.show(ship);
        await Promise.resolve();
        expect(hangar.container.visible).toBeTrue();
        expect((hangar as any).entries.length).toBe(1);
        expect((hangar as any).entries[0].commodity).toBe('Exotic Matter');
        (hangar as any).done();
        await hangarDonePromise;
        expect(hangar.container.visible).toBeFalse();
    });
});
