import 'jasmine';
import { Entity } from 'nova_ecs/entity';
import { World } from 'nova_ecs/world';
import { MockGameData } from 'novadatainterface/MockGameData';
import { getDefaultShipData } from 'novadatainterface/ShipData';
import { getDefaultPlanetData } from 'novadatainterface/PlanetData';
import { getDefaultSystemData } from 'novadatainterface/SystemData';
import { createInitialPlayerState, PlayerStateComponent, PlayerStorePort } from '../nova_plugin/player_state';
import { CombatLedger, COMBAT_SHOP_TIMEOUT_MS, combatShopTransaction } from '../nova_plugin/combat_resources';
import { OutfitsStateComponent } from '../nova_plugin/outfit_plugin';
import { PlanetDataComponent } from '../nova_plugin/planet_plugin';
import { Spaceport } from '../spaceport/spaceport';
import { LandSystem, runLandingSession } from './spaceport_plugin';

async function setupLanding() {
    const data = new MockGameData();
    data.data.Ship.map.set('nova:128', { ...getDefaultShipData(), id: 'nova:128', fuelCapacity: 300 });
    const planet = { ...getDefaultPlanetData(), id: 'port', canLand: true, inhabited: true, position: [0, 0] as [number, number] };
    data.data.Planet.map.set('port', planet);
    data.data.System.map.set('nova:130', { ...getDefaultSystemData(), id: 'nova:130', planets: ['port'] });
    const ledger = new CombatLedger({ get: async () => createInitialPlayerState() } as unknown as PlayerStorePort, data);
    const authority = await ledger.get('pilot');
    authority.position = [0, 0];
    authority.system = 'nova:130';
    const ship = new Entity().addComponent(PlayerStateComponent, createInitialPlayerState())
        .addComponent(OutfitsStateComponent, new Map());
    authority.project(ship);
    const state = ship.components.get(PlayerStateComponent)!;
    const world = new World();
    world.entities.set('player', ship);
    world.entities.set('planet', new Entity().addComponent(PlanetDataComponent, planet));
    const fetchSpy = spyOn(globalThis, 'fetch').and.callFake(async (_url, options) => {
        try {
            const receipt = await ledger.transact('pilot', JSON.parse(String(options?.body)));
            return new Response(JSON.stringify(receipt), { status: 200 });
        } catch (error) { return new Response(String(error), { status: 409 }); }
    });
    const spaceport = {
        container: { position: { x: 0, y: 0 } },
        authorizeLanding: () => combatShopTransaction(state, 'port', 'open'),
        show: jasmine.createSpy('show').and.resolveTo(ship),
        setFrontierOwner: jasmine.createSpy('setFrontierOwner'),
        cancelLandingPresentation: jasmine.createSpy('cancelLandingPresentation'),
    };
    const land = () => (LandSystem.step as (...args: any[]) => void)(
        { id: 'port', uuid: 'planet' }, 'player', world.entities, () => [[spaceport]],
        { x: 800, y: 600 }, ship, jasmine.createSpy('emit'), {}, undefined, undefined,
        undefined, world, state, undefined, {},
    );
    const settle = () => new Promise<void>(resolve => setTimeout(resolve, 0));
    return { ledger, authority, ship, state, world, spaceport, land, fetchSpy, settle };
}

describe('spaceport landing recovery', () => {
    beforeAll(async () => {
        // Pre-warm lazy chunks imported inside CombatLedger.transact so
        // synchronous jasmine.clock() and single-tick settle() specs do not
        // race first-time ESM chunk loading when code-splitting is enabled.
        await Promise.all([
            import('../nova_plugin/availability_core'),
            import('../nova_plugin/player_contribute'),
            import('../nova_plugin/cron_plugin'),
        ]);
    });

    it('restores the actual LandSystem entity after an open rejection without running landing side effects', async () => {
        const { authority, world, spaceport, land, state, settle } = await setupLanding();
        authority.position = [1000, 0];
        const date = state.gameDate;
        const landings = state.landingCount;
        land();
        expect(world.entities.has('player')).toBeFalse();
        await settle();
        expect(world.entities.has('player')).toBeTrue();
        expect(authority.landed).toBeUndefined();
        expect(spaceport.show).not.toHaveBeenCalled();
        expect(state.gameDate).toBe(date);
        expect(state.landingCount).toBe(landings);
    });

    it('does not restore flight after a lost successful open until recovery is acknowledged', async () => {
        const { authority, ledger, world, spaceport, land, fetchSpy, settle } = await setupLanding();
        const authorize = spaceport.authorizeLanding;
        spaceport.authorizeLanding = async () => { await authorize(); throw new Error('Lost open response'); };

        let release!: () => void;
        const gate = new Promise<void>(resolve => { release = resolve; });
        fetchSpy.and.callFake(async (_url, options) => {
            const request = JSON.parse(String(options?.body));
            if (request.action === 'recover') await gate;
            const receipt = await ledger.transact('pilot', request);
            return new Response(JSON.stringify(receipt));
        });
        land();
        await settle();
        expect(authority.landed).toBe('port');
        expect(world.entities.has('player')).toBeFalse();
        release();
        await settle();
        expect(authority.landed).toBeUndefined();
        expect(world.entities.has('player')).toBeTrue();
        expect(spaceport.show).not.toHaveBeenCalled();
    });

    it('offers a retry while recovery is unavailable instead of restoring an ambiguously landed ship', async () => {
        const { authority, ledger, ship, state, world } = await setupLanding();
        world.entities.delete('player');
        let retry: (() => Promise<void>) | undefined;
        let offline = true;
        await runLandingSession({
            authorize: async () => {
                await ledger.transact('pilot', { action: 'open', planet: 'port', revision: authority.balance.revision, state });
                throw new Error('Lost response');
            },
            land: async () => ship,
            recover: async () => {
                if (offline) throw new Error('Offline');
                await ledger.transact('pilot', { action: 'recover', planet: 'port', revision: -1, state });
                return ship;
            },
            restore: entity => {
                expect(authority.landed).toBeUndefined();
                world.entities.set('player', entity);
            },
            abort: () => {},
            failed: (_error, attempt) => { retry = attempt; },
        });
        expect(retry).toBeDefined();
        expect(world.entities.has('player')).toBeFalse();
        expect(authority.landed).toBe('port');
        offline = false;
        await retry!();
        expect(world.entities.has('player')).toBeTrue();
    });

    it('renders the EV Nova styled recovery alertdialog with aria-describedby and themed buttons when recovery fails', async () => {
        const { installFakeDom } = await import('../ui/dom_test_harness');
        const dom = installFakeDom();
        try {
            const { spaceport, land, fetchSpy, settle } = await setupLanding();
            spaceport.authorizeLanding = async () => { throw new Error('Lost open response'); };
            fetchSpy.and.callFake(async () => new Response('Unavailable', { status: 503 }));

            land();
            await settle();
            await settle();

            const dialog = dom.body.querySelector('[role="alertdialog"]')!;
            expect(dialog).toBeTruthy();
            expect(dialog.className).toContain('nova-panel');
            expect(dialog.className).toContain('nova-dialog-framed');
            expect(dialog.className).toContain('nova-dialog-recovery');
            expect(dialog.getAttribute('aria-labelledby')).toBe('nova-recovery-heading');
            expect(dialog.getAttribute('aria-describedby')).toBe('nova-recovery-message');

            const message = dialog.querySelector('#nova-recovery-message')!;
            expect(message).toBeTruthy();
            expect(message.textContent).toContain('Landing recovery is waiting for the server');

            const buttons = dialog.querySelectorAll('button');
            expect(buttons.map(b => b.textContent)).toEqual(['Retry recovery', 'Reload / return to menu']);
            expect(buttons.every(b => b.className.includes('nova-btn'))).toBeTrue();
            expect(dom.head.querySelector('#nova-start-menu-styles')).toBeTruthy();
        } finally {
            dom.cleanup();
        }
    });

    it('releases the real departure combatBusy guard when requests never settle', async () => {
        const { ship, fetchSpy } = await setupLanding();
        fetchSpy.and.callFake(() => new Promise<Response>(() => {}));
        const menu = Object.assign(Object.create(Spaceport.prototype), {
            input: ship, id: 'port', combatBusy: false, container: { visible: true },
        });
        jasmine.clock().install();
        try {
            const done = menu.done() as Promise<void>;
            expect(menu.combatBusy).toBeTrue();
            for (let request = 0; request < 3; request++) {
                jasmine.clock().tick(COMBAT_SHOP_TIMEOUT_MS + 1);
                for (let microtask = 0; microtask < 20; microtask++) await Promise.resolve();
            }
            await done;
            expect(menu.combatBusy).toBeFalse();
            expect(menu.container.visible).toBeTrue();
        } finally { jasmine.clock().uninstall(); }
    });

    it('builds real Spaceport without a custom landing pict and opens it', async () => {
        const PIXI = await import('pixi.js');
        const { Subject } = await import('rxjs');
        const data = new MockGameData();
        const trusaPlanet = {
            ...getDefaultPlanetData(),
            id: 'nova:155',
            name: 'Trusa',
            landingDesc: 'Trusa description.',
            landingPict: 'default',
            hasCustomLandingPict: false,
            animation: {
                id: 'nova:155',
                name: 'Trusa',
                prefix: 'nova',
                exitPoints: { gun: [], turret: [], guided: [], beam: [], upCompress: [0, 0] as [number, number], downCompress: [0, 0] as [number, number] },
                images: {
                    baseImage: {
                        id: 'nova:2009',
                        dataType: 0 as any,
                        blendMode: 0,
                        frames: { normal: { start: 0, length: 1 } },
                    }
                }
            },
        };
        data.data.Planet.map.set('nova:155', trusaPlanet);
        (data as any).spriteFromPict = () => new PIXI.Sprite(PIXI.Texture.EMPTY);
        (data as any).textureFromPict = () => PIXI.Texture.EMPTY;
        (data as any).textureFromPictAsync = async () => PIXI.Texture.EMPTY;
        (data as any).spriteFromPictAsync = async () => new PIXI.Sprite(PIXI.Texture.EMPTY);

        spyOn(PIXI.CanvasTextMetrics, 'measureText').and.returnValue({ width: 50, height: 12 } as any);

        const controlEvents = new Subject<any>();
        const spaceport = new Spaceport(data as any, trusaPlanet, controlEvents);
        await expectAsync(spaceport.buildPromise).toBeResolved();
        expect(spaceport.built).toBeTrue();

        // The concourse offer check, auto-recharge and the service buttons
        // all read the landed ship before Menu.show() runs. On the first
        // landing there was no previous ship, so the Trade Center step of the
        // tutorial was never offered.
        const offers: unknown[] = [];
        (spaceport as any).presentServiceMissionOffers = async () => {
            offers.push((spaceport as any).input);
        };
        const ship = new Entity().addComponent(PlayerStateComponent, createInitialPlayerState())
            .addComponent(OutfitsStateComponent, new Map());
        void spaceport.show(ship, [], true);
        await new Promise(resolve => setTimeout(resolve, 0));
        expect(offers).toEqual([ship]);
        spaceport.destroy();
    });

    it('ticks gradual landed repair on Spaceport HUD and departs with partial health on early Leave', async () => {
        const PIXI = await import('pixi.js');
        const { Subject } = await import('rxjs');
        const { ArmorComponent, IonizationComponent, ShieldComponent } = await import('../nova_plugin/health_plugin');
        const { Stat } = await import('../nova_plugin/stat');
        const data = new MockGameData();
        const planet = {
            ...getDefaultPlanetData(),
            id: 'port',
            name: 'Port',
            canLand: true,
            inhabited: true,
            position: [0, 0] as [number, number],
            hasCustomLandingPict: true,
        };
        data.data.Planet.map.set('port', planet);
        data.data.Ship.map.set('nova:128', {
            ...getDefaultShipData(),
            id: 'nova:128',
            fuelCapacity: 300,
            physics: { ...getDefaultShipData().physics, shield: 100, armor: 100, ionization: 100 },
        });
        data.data.System.map.set('nova:130', { ...getDefaultSystemData(), id: 'nova:130', planets: ['port'] });
        (data as any).spriteFromPict = () => new PIXI.Sprite(PIXI.Texture.EMPTY);
        (data as any).textureFromPict = () => PIXI.Texture.EMPTY;
        (data as any).textureFromPictAsync = async () => PIXI.Texture.EMPTY;
        (data as any).spriteFromPictAsync = async () => new PIXI.Sprite(PIXI.Texture.EMPTY);
        spyOn(PIXI.CanvasTextMetrics, 'measureText').and.returnValue({ width: 50, height: 12 } as any);

        const ledger = new CombatLedger({ get: async () => createInitialPlayerState() } as unknown as PlayerStorePort, data);
        const authority = await ledger.get('pilot');
        authority.position = [0, 0];
        authority.system = 'nova:130';
        const ship = new Entity()
            .addComponent(PlayerStateComponent, createInitialPlayerState())
            .addComponent(OutfitsStateComponent, new Map())
            .addComponent(ShieldComponent, new Stat({ current: 0, max: 100, recharge: 0 }))
            .addComponent(ArmorComponent, new Stat({ current: 10, max: 100, recharge: 0 }))
            .addComponent(IonizationComponent, new Stat({ current: 60, max: 100, recharge: 0 }));
        authority.project(ship);
        authority.capture(ship);

        spyOn(globalThis, 'fetch').and.callFake(async (_url, options) => {
            const receipt = await ledger.transact('pilot', JSON.parse(String(options?.body)));
            return new Response(JSON.stringify(receipt), { status: 200 });
        });

        const spaceport = new Spaceport(data as any, planet, new Subject<any>());
        await spaceport.buildPromise;
        (spaceport as any).presentServiceMissionOffers = async () => {};

        const hudUpdates: Array<{ shield: number; armor: number }> = [];
        spaceport.onUpdateShip = (updated) => {
            hudUpdates.push({
                shield: updated.components.get(ShieldComponent)!.current,
                armor: updated.components.get(ArmorComponent)!.current,
            });
        };

        jasmine.clock().install();
        try {
            jasmine.clock().mockDate(new Date(100_000));
            const showPromise = spaceport.show(ship, [], false);
            for (let i = 0; i < 100; i++) await Promise.resolve();

            expect((spaceport as any).repairNotice.text).toContain('Repairing ship...');

            // Advance 1 second (20 x 50ms ticks) -> +25% shield (25), +25% armor (35)
            jasmine.clock().tick(1_000);
            expect(ship.components.get(ShieldComponent)!.current).toBeCloseTo(25, 2);
            expect(ship.components.get(ArmorComponent)!.current).toBeCloseTo(35, 2);
            expect(ship.components.get(IonizationComponent)!.current).toBeCloseTo(10, 2);
            expect(hudUpdates.length).toBeGreaterThanOrEqual(20);
            expect((spaceport as any).repairNotice.text).toContain('Shields 25%');
            expect((spaceport as any).repairNotice.text).toContain('Armor 35%');

            // Undock early at 1s -> ship leaves with partial health, NOT snapped to 100%!
            const donePromise = (spaceport as any).done() as Promise<void>;
            for (let i = 0; i < 30; i++) await Promise.resolve();
            await donePromise;
            const departedShip = await showPromise;

            expect(departedShip.components.get(ShieldComponent)!.current).toBeCloseTo(25, 2);
            expect(departedShip.components.get(ArmorComponent)!.current).toBeCloseTo(35, 2);
            expect(departedShip.components.get(IonizationComponent)!.current).toBeCloseTo(10, 2);
            expect((spaceport as any).repairInterval).toBeUndefined();
            expect((spaceport as any).repairNotice.text).toBe('');
        } finally {
            spaceport.destroy();
            jasmine.clock().uninstall();
        }
    });

    it('reaches 100% after 4s docked, shows Repairs complete, and auto-clears notice after 1.5s', async () => {
        const PIXI = await import('pixi.js');
        const { Subject } = await import('rxjs');
        const { ArmorComponent, IonizationComponent, ShieldComponent } = await import('../nova_plugin/health_plugin');
        const { Stat } = await import('../nova_plugin/stat');
        const data = new MockGameData();
        const planet = {
            ...getDefaultPlanetData(),
            id: 'port',
            name: 'Port',
            canLand: true,
            inhabited: true,
            position: [0, 0] as [number, number],
            hasCustomLandingPict: true,
        };
        data.data.Planet.map.set('port', planet);
        (data as any).spriteFromPict = () => new PIXI.Sprite(PIXI.Texture.EMPTY);
        (data as any).textureFromPict = () => PIXI.Texture.EMPTY;
        (data as any).textureFromPictAsync = async () => PIXI.Texture.EMPTY;
        (data as any).spriteFromPictAsync = async () => new PIXI.Sprite(PIXI.Texture.EMPTY);
        spyOn(PIXI.CanvasTextMetrics, 'measureText').and.returnValue({ width: 50, height: 12 } as any);

        const ship = new Entity()
            .addComponent(PlayerStateComponent, createInitialPlayerState())
            .addComponent(OutfitsStateComponent, new Map())
            .addComponent(ShieldComponent, new Stat({ current: 0, max: 100, recharge: 0 }))
            .addComponent(ArmorComponent, new Stat({ current: 0, max: 100, recharge: 0 }))
            .addComponent(IonizationComponent, new Stat({ current: 100, max: 100, recharge: 0 }));

        const spaceport = new Spaceport(data as any, planet, new Subject<any>());
        await spaceport.buildPromise;
        (spaceport as any).presentServiceMissionOffers = async () => {};

        jasmine.clock().install();
        try {
            jasmine.clock().mockDate(new Date(200_000));
            void spaceport.show(ship, [], true);
            for (let i = 0; i < 30; i++) await Promise.resolve();

            jasmine.clock().tick(4_000);
            expect(ship.components.get(ShieldComponent)!.current).toBe(100);
            expect(ship.components.get(ArmorComponent)!.current).toBe(100);
            expect(ship.components.get(IonizationComponent)!.current).toBe(0);
            expect((spaceport as any).repairInterval).toBeUndefined();
            expect((spaceport as any).repairNotice.text).toBe('Repairs complete.');

            jasmine.clock().tick(1_500);
            expect((spaceport as any).repairNotice.text).toBe('');
            expect((spaceport as any).repairBanner.visible).toBeFalse();
        } finally {
            spaceport.destroy();
            jasmine.clock().uninstall();
        }
    });

    it('destroys active Spaceport repair intervals cleanly on SpaceportPlugin.remove(world) and DeleteEvent', async () => {
        const PIXI = await import('pixi.js');
        const { Subject } = await import('rxjs');
        const { GameDataResource } = await import('../nova_plugin/game_data_resource');
        const { ControlsSubject } = await import('../nova_plugin/controls_plugin');
        const { Stage } = await import('./stage_resource');
        const { PlanetComponent } = await import('../nova_plugin/planet_plugin');
        const { ArmorComponent, ShieldComponent } = await import('../nova_plugin/health_plugin');
        const { Stat } = await import('../nova_plugin/stat');
        const { getOrCreateSpaceport, SpaceportPlugin } = await import('./spaceport_plugin');

        const data = new MockGameData();
        const planet = {
            ...getDefaultPlanetData(),
            id: 'port',
            name: 'Port',
            canLand: true,
            inhabited: true,
            position: [0, 0] as [number, number],
            hasCustomLandingPict: true,
        };
        data.data.Planet.map.set('port', planet);
        (data as any).spriteFromPict = () => new PIXI.Sprite(PIXI.Texture.EMPTY);
        (data as any).textureFromPict = () => PIXI.Texture.EMPTY;
        (data as any).textureFromPictAsync = async () => PIXI.Texture.EMPTY;
        (data as any).spriteFromPictAsync = async () => new PIXI.Sprite(PIXI.Texture.EMPTY);
        spyOn(PIXI.CanvasTextMetrics, 'measureText').and.returnValue({ width: 50, height: 12 } as any);

        const { ScreenSize } = await import('./screen_size_plugin');
        const { SerializerResource } = await import('nova_ecs/plugins/serializer_plugin');
        const { NcbRuntime, NcbRuntimeResource } = await import('../nova_plugin/ncb_runtime');
        const world = new World('spaceport-teardown');
        world.resources.set(GameDataResource, data as any);
        world.resources.set(ControlsSubject, new Subject<any>());
        world.resources.set(Stage, new PIXI.Container());
        world.resources.set(ScreenSize, { x: 800, y: 600 } as any);
        world.resources.set(SerializerResource, {} as any);
        world.resources.set(NcbRuntimeResource, new NcbRuntime(data as any));
        await world.addPlugin(SpaceportPlugin);

        const planetEntity = new Entity('port-entity').addComponent(PlanetComponent, planet);
        world.entities.set('port-entity', planetEntity);
        world.step();

        const spaceport = getOrCreateSpaceport(world, planetEntity)!;
        expect(spaceport).toBeDefined();
        await spaceport.buildPromise;
        (spaceport as any).presentServiceMissionOffers = async () => {};

        const ship = new Entity()
            .addComponent(PlayerStateComponent, createInitialPlayerState())
            .addComponent(OutfitsStateComponent, new Map())
            .addComponent(ShieldComponent, new Stat({ current: 0, max: 100, recharge: 0 }))
            .addComponent(ArmorComponent, new Stat({ current: 10, max: 100, recharge: 0 }));

        const updateSpy = jasmine.createSpy('onUpdateShip');
        spaceport.onUpdateShip = updateSpy;

        jasmine.clock().install();
        try {
            jasmine.clock().mockDate(new Date(300_000));
            void spaceport.show(ship, [], true);
            for (let i = 0; i < 30; i++) await Promise.resolve();
            expect((spaceport as any).repairInterval).toBeDefined();

            updateSpy.calls.reset();
            await world.removePlugin(SpaceportPlugin);
            expect((spaceport as any).repairInterval).toBeUndefined();
            expect(spaceport.onUpdateShip).toBeUndefined();

            // Advancing clock after plugin removal must invoke zero callbacks and throw zero errors.
            expect(() => jasmine.clock().tick(2_000)).not.toThrow();
            expect(updateSpy).not.toHaveBeenCalled();

            // Re-add plugin and verify DeleteEvent on a planet entity destroys its Spaceport cleanly.
            await world.addPlugin(SpaceportPlugin);
            const planetEntity2 = new Entity('port-entity-2').addComponent(PlanetComponent, planet);
            world.entities.set('port-entity-2', planetEntity2);
            world.step();
            const spaceport2 = getOrCreateSpaceport(world, planetEntity2)!;
            await spaceport2.buildPromise;
            (spaceport2 as any).presentServiceMissionOffers = async () => {};
            void spaceport2.show(ship, [], true);
            for (let i = 0; i < 30; i++) await Promise.resolve();
            expect((spaceport2 as any).repairInterval).toBeDefined();

            world.entities.delete('port-entity-2');
            world.step();
            expect((spaceport2 as any).repairInterval).toBeUndefined();
            expect(spaceport2.onUpdateShip).toBeUndefined();
        } finally {
            jasmine.clock().uninstall();
        }
    });

    it('starts repair ticker when buying a Shield Buffer in Outfitter while landed and stops it on NCB hull swap', async () => {
        const PIXI = await import('pixi.js');
        const { Subject } = await import('rxjs');
        const { ArmorComponent, ShieldComponent } = await import('../nova_plugin/health_plugin');
        const { Stat } = await import('../nova_plugin/stat');
        const data = new MockGameData();
        const planet = {
            ...getDefaultPlanetData(),
            id: 'port',
            name: 'Port',
            canLand: true,
            inhabited: true,
            hasOutfitter: true,
            position: [0, 0] as [number, number],
            hasCustomLandingPict: true,
        };
        data.data.Planet.map.set('port', planet);
        (data as any).spriteFromPict = () => new PIXI.Sprite(PIXI.Texture.EMPTY);
        (data as any).textureFromPict = () => PIXI.Texture.EMPTY;
        (data as any).textureFromPictAsync = async () => PIXI.Texture.EMPTY;
        (data as any).spriteFromPictAsync = async () => new PIXI.Sprite(PIXI.Texture.EMPTY);
        spyOn(PIXI.CanvasTextMetrics, 'measureText').and.returnValue({ width: 50, height: 12 } as any);

        const state = createInitialPlayerState();
        state.shipId = 'nova:128';
        const ship = new Entity()
            .addComponent(PlayerStateComponent, state)
            .addComponent(OutfitsStateComponent, new Map())
            .addComponent(ShieldComponent, new Stat({ current: 100, max: 100, recharge: 0 }))
            .addComponent(ArmorComponent, new Stat({ current: 100, max: 100, recharge: 0 }));

        const spaceport = new Spaceport(data as any, planet, new Subject<any>());
        await spaceport.buildPromise;
        (spaceport as any).presentServiceMissionOffers = async () => {};

        jasmine.clock().install();
        try {
            jasmine.clock().mockDate(new Date(400_000));
            void spaceport.show(ship, [], true);
            for (let i = 0; i < 30; i++) await Promise.resolve();

            // Ship landed at 100%: no repair ticker active, banner hidden.
            expect((spaceport as any).repairInterval).toBeUndefined();
            expect((spaceport as any).repairBanner.visible).toBeFalse();

            // Buying a Shield Buffer expands shield max from 100 -> 200 while current stays 100.
            ship.components.set(ShieldComponent, new Stat({ current: 100, max: 200, recharge: 0 }));
            (spaceport as any).reconcileRepairAfterOutfitter('nova:128');
            expect((spaceport as any).repairInterval).toBeDefined();
            expect((spaceport as any).repairBanner.visible).toBeTrue();
            expect((spaceport as any).repairNotice.text).toContain('Shields 50%');

            // An NCB hull swap in Outfitter stops the ticker and restores full health.
            state.shipId = 'nova:131';
            (spaceport as any).reconcileRepairAfterOutfitter('nova:128');
            expect((spaceport as any).repairInterval).toBeUndefined();
            expect(ship.components.get(ShieldComponent)!.current).toBe(200);
            expect((spaceport as any).repairBanner.visible).toBeFalse();
        } finally {
            spaceport.destroy();
            jasmine.clock().uninstall();
        }
    });

    it('clears stale LandingStateComponent on rejected landing so ship restores full scale', async () => {
        const { LANDING_DESCENT_DURATION_MS, LandingStateComponent } =
            await import('../nova_plugin/landing_state');

        const rejectedSetup = await setupLanding();
        rejectedSetup.ship.components.set(LandingStateComponent, {
            phase: 'descending' as const,
            planetId: 'port',
            planetUuid: 'planet',
            planetX: 0,
            planetY: 0,
            startX: 100,
            startY: 0,
            startedAt: 0,
            elapsedMs: LANDING_DESCENT_DURATION_MS,
            durationMs: LANDING_DESCENT_DURATION_MS,
        });
        (LandSystem.step as (...args: any[]) => void)(
            { id: 'port', uuid: 'planet' }, 'player', rejectedSetup.world.entities, () => [],
            { x: 800, y: 600 }, rejectedSetup.ship, jasmine.createSpy('emit'), {}, undefined, undefined,
            undefined, rejectedSetup.world, rejectedSetup.state, undefined, {},
        );
        expect(rejectedSetup.ship.components.has(LandingStateComponent)).toBeFalse();
        expect(rejectedSetup.world.entities.has('player')).toBeTrue();
    });

    it('persists clean departure state without LandingStateComponent before attaching ascending takeoff', async () => {
        const { LANDING_ASCENT_DURATION_MS, LANDING_DESCENT_DURATION_MS, LandingStateComponent } =
            await import('../nova_plugin/landing_state');
        const { PlayerStoreResource } = await import('../nova_plugin/player_state');

        const okSetup = await setupLanding();
        let sawLandingStateDuringEncode: boolean | undefined;
        const mockSerializer = {
            encode: (entity: Entity) => {
                sawLandingStateDuringEncode = entity.components.has(LandingStateComponent);
                return { name: entity.name, components: [] };
            },
        };
        const mockStore = {
            getTokenForPeer: () => 'pilot-token',
            snapshot: jasmine.createSpy('snapshot').and.resolveTo(undefined),
            save: jasmine.createSpy('save').and.resolveTo(undefined),
        };
        okSetup.world.resources.set(PlayerStoreResource, mockStore as any);
        okSetup.ship.components.set(LandingStateComponent, {
            phase: 'descending' as const,
            planetId: 'port',
            planetUuid: 'planet',
            planetX: 0,
            planetY: 0,
            startX: 100,
            startY: 0,
            startedAt: 0,
            elapsedMs: LANDING_DESCENT_DURATION_MS,
            durationMs: LANDING_DESCENT_DURATION_MS,
        });
        (LandSystem.step as (...args: any[]) => void)(
            { id: 'port', uuid: 'planet' }, 'player', okSetup.world.entities, () => [[okSetup.spaceport]],
            { x: 800, y: 600 }, okSetup.ship, jasmine.createSpy('emit'), mockSerializer, { uuid: 'peer-1' }, undefined,
            { owner: 'peer-1' }, okSetup.world, okSetup.state, undefined, {},
        );
        await okSetup.settle();
        expect(mockStore.save).toHaveBeenCalled();
        expect(sawLandingStateDuringEncode).toBeFalse();
        const postDepart = okSetup.ship.components.get(LandingStateComponent);
        expect(postDepart?.phase).toBe('ascending');
        expect(postDepart?.durationMs).toBe(LANDING_ASCENT_DURATION_MS);
    });

    it('recovers without attaching a bogus ascending animation when spaceport.show rejects', async () => {
        const { LandingStateComponent } = await import('../nova_plugin/landing_state');
        const failSetup = await setupLanding();
        failSetup.spaceport.show.and.rejectWith(new Error('UI crash'));
        spyOn(console, 'error');
        failSetup.land();
        await failSetup.settle();
        expect(failSetup.world.entities.has('player')).toBeTrue();
        expect(failSetup.ship.components.has(LandingStateComponent)).toBeFalse();
    });

    it('departs from the planet’s live orbital position instead of stale retail coordinates (0, 0) in the sun', async () => {
        const { MovementStateComponent } = await import('nova_ecs/plugins/movement_plugin');
        const { Position } = await import('nova_ecs/datatypes/position');
        const { Vector } = await import('nova_ecs/datatypes/vector');
        const { Angle } = await import('nova_ecs/datatypes/angle');
        const { LandingStateComponent } = await import('../nova_plugin/landing_state');

        const setup = await setupLanding();
        const europaOrbit: [number, number] = [-1_950, 1_100];
        setup.ship.components.set(MovementStateComponent, {
            position: new Position(europaOrbit[0] + 15, europaOrbit[1] - 10),
            velocity: new Vector(0, 0),
            rotation: new Angle(0),
            accelerating: 0,
            turning: 0,
            turnBack: false,
        });
        const planetEntity = setup.world.entities.get('planet')!;
        // Live planet entity was repositioned by MegaSystemPlanetLayoutSystem to Europa's orbit,
        // while static retail PlanetData still holds [0, 0] (inside the central sun!).
        planetEntity.components.set(MovementStateComponent, {
            position: new Position(europaOrbit[0], europaOrbit[1]),
            velocity: new Vector(0, 0),
            rotation: new Angle(0),
            accelerating: 0,
            turning: 0,
            turnBack: false,
        });

        let receivedDeparturePos: [number, number] | undefined;
        (setup.spaceport as any).setDeparturePosition = (pos: [number, number]) => {
            receivedDeparturePos = pos;
        };
        // Even if spaceport.show simulates stale Spaceport.done() or buying a new ship at [0, 0]:
        setup.spaceport.show.and.callFake(async (ship: Entity) => {
            const mov = ship.components.get(MovementStateComponent);
            if (mov) {
                mov.position = new Position(0, 0);
            }
            return ship;
        });

        setup.land();
        await setup.settle();

        expect(receivedDeparturePos).toEqual(europaOrbit);
        const departedMov = setup.ship.components.get(MovementStateComponent)!;
        expect(departedMov.position.x).toBe(europaOrbit[0]);
        expect(departedMov.position.y).toBe(europaOrbit[1]);
        expect(setup.state.lastLandedPosition).toEqual(europaOrbit);
        const ascent = setup.ship.components.get(LandingStateComponent);
        expect(ascent?.phase).toBe('ascending');
        expect(ascent?.planetX).toBe(europaOrbit[0]);
        expect(ascent?.planetY).toBe(europaOrbit[1]);
    });
});
