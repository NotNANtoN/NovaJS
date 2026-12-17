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

    it('releases the real departure combatBusy guard when requests never settle', async () => {
        const { ship, fetchSpy } = await setupLanding();
        fetchSpy.and.callFake(() => new Promise<Response>(() => {}));
        const menu = Object.assign(Object.create(Spaceport.prototype), {
            input: ship, id: 'port', combatBusy: false, readyToDepart: true, subDialogOpen: false, container: { visible: true },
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
        const { Subject } = await import('rxjs');
        const { installFakeDom } = await import('../ui/dom_test_harness');
        const { domModalManager } = await import('../ui/dom_modal_manager');
        const dom = installFakeDom();
        try {
            const data = new MockGameData();
            const trusaPlanet = {
                ...getDefaultPlanetData(),
                id: 'nova:155',
                name: 'Trusa',
                landingDesc: 'Trusa description.',
                landingPict: 'default',
                hasCustomLandingPict: false,
            };
            data.data.Planet.map.set('nova:155', trusaPlanet);

            const controlEvents = new Subject<any>();
            const spaceport = new Spaceport(data as any, trusaPlanet, controlEvents);
            await expectAsync(spaceport.buildPromise).toBeResolved();
            expect(spaceport.built).toBeTrue();

            const offers: unknown[] = [];
            (spaceport as any).presentServiceMissionOffers = async () => {
                offers.push((spaceport as any).input);
            };
            const ship = new Entity().addComponent(PlayerStateComponent, createInitialPlayerState())
                .addComponent(OutfitsStateComponent, new Map());
            void spaceport.show(ship, [], true);
            await new Promise(resolve => setTimeout(resolve, 0));
            expect(offers).toEqual([ship]);
            expect(dom.body.querySelector('[data-nova-dialog="spaceport"]')?.textContent).toContain('Trusa');
        } finally {
            domModalManager.clear();
            dom.cleanup();
        }
    });

    it('disposes Spaceport DOM nodes and clears domModalManager when SpaceportPlugin is removed', async () => {
        const { Subject } = await import('rxjs');
        const { installFakeDom } = await import('../ui/dom_test_harness');
        const { domModalManager } = await import('../ui/dom_modal_manager');
        const { SpaceportComponent, SpaceportPlugin } = await import('./spaceport_plugin');
        const { GameDataResource } = await import('../nova_plugin/game_data_resource');
        const { ControlsSubject } = await import('../nova_plugin/controls_plugin');
        const { ScreenSize } = await import('./screen_size_plugin');
        const { SerializerResource } = await import('nova_ecs/plugins/serializer_plugin');
        const { NcbRuntime, NcbRuntimeResource } = await import('../nova_plugin/ncb_runtime');
        const dom = installFakeDom();
        try {
            const data = new MockGameData();
            const planet = {
                ...getDefaultPlanetData(),
                id: 'nova:155',
                name: 'Trusa',
                landingDesc: 'Trusa description.',
            };
            data.data.Planet.map.set('nova:155', planet);

            const controlEvents = new Subject<any>();
            const spaceport = new Spaceport(data as any, planet, controlEvents);
            await spaceport.buildPromise;
            (spaceport as any).presentServiceMissionOffers = async () => {};

            const world = new World();
            world.resources.set(GameDataResource, data as any);
            world.resources.set(ControlsSubject, controlEvents);
            world.resources.set(ScreenSize, { x: 800, y: 600 } as any);
            world.resources.set(SerializerResource, {} as any);
            world.resources.set(NcbRuntimeResource, new NcbRuntime(data as any));
            SpaceportPlugin.build(world);
            world.entities.set('planet-1', new Entity().addComponent(SpaceportComponent, spaceport));

            const ship = new Entity()
                .addComponent(PlayerStateComponent, createInitialPlayerState())
                .addComponent(OutfitsStateComponent, new Map());
            void spaceport.show(ship, [], true);
            await new Promise(resolve => setTimeout(resolve, 0));

            expect(dom.body.querySelector('[data-nova-dialog="spaceport"]')).toBeTruthy();
            expect(domModalManager.isOpen(spaceport.modalId)).toBeTrue();

            SpaceportPlugin.remove!(world);

            expect(dom.body.querySelector('[data-nova-dialog="spaceport"]')).toBeNull();
            expect(domModalManager.isOpen(spaceport.modalId)).toBeFalse();
            expect(domModalManager.hasOpenModal()).toBeFalse();
        } finally {
            domModalManager.clear();
            dom.cleanup();
        }
    });

    it('blocks premature departure while landing notices are still open', async () => {
        const { Subject } = await import('rxjs');
        const { installFakeDom } = await import('../ui/dom_test_harness');
        const { domModalManager } = await import('../ui/dom_modal_manager');
        const dom = installFakeDom();
        try {
            const data = new MockGameData();
            const planet = {
                ...getDefaultPlanetData(),
                id: 'nova:155',
                name: 'Trusa',
                landingDesc: 'Trusa description.',
            };
            data.data.Planet.map.set('nova:155', planet);

            const controlEvents = new Subject<any>();
            const spaceport = new Spaceport(data as any, planet, controlEvents);
            await spaceport.buildPromise;
            (spaceport as any).presentServiceMissionOffers = async () => {};

            const ship = new Entity()
                .addComponent(PlayerStateComponent, createInitialPlayerState())
                .addComponent(OutfitsStateComponent, new Map());
            let departed = false;
            const showPromise = spaceport.show(
                ship,
                [{ missionId: 'm1', kind: 'success', text: 'Delivery complete.' }],
                true,
            ).then(result => {
                departed = true;
                return result;
            });
            await new Promise(resolve => setTimeout(resolve, 0));

            // While landing notice is open, Leave button is disabled and done() is a no-op
            const leaveBtn = dom.body.querySelector('[data-test-id="spaceport-leave"]') as any;
            expect(leaveBtn?.disabled).toBeTrue();
            await (spaceport as any).done();
            expect(departed).toBeFalse();

            // Dismiss landing notice -> Spaceport becomes ready to depart
            const okBtn = dom.body.querySelector('[data-test-id="landing-notice-ok"]') as any;
            expect(okBtn).toBeTruthy();
            okBtn.click();
            await new Promise(resolve => setTimeout(resolve, 0));

            expect(leaveBtn?.disabled).toBeFalse();
            leaveBtn.click();
            const returned = await showPromise;
            expect(departed).toBeTrue();
            expect(returned).toBe(ship);
        } finally {
            domModalManager.clear();
            dom.cleanup();
        }
    });

    it('removes LANDING RECOVERY backdrop DOM element and modal entry on SpaceportPlugin.remove()', async () => {
        const { installFakeDom } = await import('../ui/dom_test_harness');
        const { domModalManager } = await import('../ui/dom_modal_manager');
        const { SpaceportPlugin } = await import('./spaceport_plugin');
        const dom = installFakeDom();
        try {
            const { world, spaceport, land, fetchSpy, settle } = await setupLanding();
            spaceport.authorizeLanding = async () => {
                throw new Error('Lost open response');
            };
            fetchSpy.and.callFake(async () => new Response('Server offline', { status: 503 }));

            land();
            await settle();
            await settle();

            expect(domModalManager.isOpen('nova-landing-recovery')).toBeTrue();
            expect(dom.body.querySelector('[data-nova-modal-id="nova-landing-recovery"]')).toBeTruthy();
            expect(dom.body.querySelector('[role="alertdialog"]')?.textContent).toContain('LANDING RECOVERY');

            SpaceportPlugin.remove!(world);

            expect(domModalManager.isOpen('nova-landing-recovery')).toBeFalse();
            expect(domModalManager.hasOpenModal()).toBeFalse();
            expect(dom.body.querySelector('[data-nova-modal-id="nova-landing-recovery"]')).toBeNull();
            expect(dom.body.querySelector('[role="alertdialog"]')).toBeNull();
        } finally {
            domModalManager.clear();
            dom.cleanup();
        }
    });

    it('does not mount LANDING RECOVERY backdrop if an in-flight recover() fails after SpaceportPlugin.remove()', async () => {
        const { installFakeDom } = await import('../ui/dom_test_harness');
        const { domModalManager } = await import('../ui/dom_modal_manager');
        const { SpaceportPlugin } = await import('./spaceport_plugin');
        const dom = installFakeDom();
        try {
            const { world, spaceport, land, fetchSpy, settle } = await setupLanding();
            spaceport.authorizeLanding = async () => {
                throw new Error('Lost open response');
            };

            let rejectRecover!: () => void;
            fetchSpy.and.callFake(() => new Promise<Response>(resolve => {
                rejectRecover = () => resolve(new Response('Server offline', { status: 503 }));
            }));

            land();
            await settle();

            // Plugin is removed (e.g. returning to Main Menu) while recover() is still in flight
            SpaceportPlugin.remove!(world);

            // In-flight recover() now fails -> must NOT mount an orphaned zIndex:10000 backdrop
            rejectRecover();
            await settle();
            await settle();

            expect(domModalManager.isOpen('nova-landing-recovery')).toBeFalse();
            expect(domModalManager.hasOpenModal()).toBeFalse();
            expect(dom.body.querySelector('[data-nova-modal-id="nova-landing-recovery"]')).toBeNull();
            expect(dom.body.querySelector('[role="alertdialog"]')).toBeNull();
            expect(world.entities.has('player')).toBeFalse();
        } finally {
            domModalManager.clear();
            dom.cleanup();
        }
    });

    it('does not restore the ship entity if an in-flight recover() succeeds after SpaceportPlugin.remove()', async () => {
        const { SpaceportPlugin } = await import('./spaceport_plugin');
        const { ledger, world, spaceport, land, fetchSpy, settle } = await setupLanding();
        spaceport.authorizeLanding = async () => {
            throw new Error('Lost open response');
        };

        let releaseRecover!: () => void;
        const recoverGate = new Promise<void>(resolve => { releaseRecover = resolve; });
        fetchSpy.and.callFake(async (_url, options) => {
            const request = JSON.parse(String(options?.body));
            if (request.action === 'recover') await recoverGate;
            const receipt = await ledger.transact('pilot', request);
            return new Response(JSON.stringify(receipt), { status: 200 });
        });

        land();
        await settle();

        SpaceportPlugin.remove!(world);
        releaseRecover();
        await settle();
        await settle();

        expect(world.entities.has('player')).toBeFalse();
    });

    it('blocks premature service clicks and departure while MainSpaceport mission offers are pending', async () => {
        const { Subject } = await import('rxjs');
        const { installFakeDom } = await import('../ui/dom_test_harness');
        const { domModalManager } = await import('../ui/dom_modal_manager');
        const dom = installFakeDom();
        try {
            const data = new MockGameData();
            const planet = {
                ...getDefaultPlanetData(),
                id: 'nova:155',
                name: 'Trusa',
                landingDesc: 'Trusa description.',
                hasOutfitter: true,
                hasShipyard: true,
                hasBar: true,
                services: ['outfitter', 'shipyard', 'bar'],
            };
            data.data.Planet.map.set('nova:155', planet);

            const controlEvents = new Subject<any>();
            const spaceport = new Spaceport(data as any, planet, controlEvents);
            await spaceport.buildPromise;

            let releaseOffer!: () => void;
            const offerGate = new Promise<void>(resolve => { releaseOffer = resolve; });
            (spaceport as any).presentServiceMissionOffers = async () => {
                await offerGate;
            };
            const outfitterShowSpy = spyOn((spaceport as any).outfitter, 'show').and.callThrough();

            const ship = new Entity()
                .addComponent(PlayerStateComponent, createInitialPlayerState())
                .addComponent(OutfitsStateComponent, new Map());

            let departed = false;
            const showPromise = spaceport.show(ship, [], true).then(result => {
                departed = true;
                return result;
            });
            await new Promise(resolve => setTimeout(resolve, 0));

            // While MainSpaceport offers are pending, readyToDepart is false and subDialogOpen is true
            expect((spaceport as any).subDialogOpen).toBeTrue();
            const outfitterBtn = dom.body.querySelector('[data-test-id="spaceport-outfitter"]') as any;
            const leaveBtn = dom.body.querySelector('[data-test-id="spaceport-leave"]') as any;
            expect(leaveBtn?.disabled).toBeTrue();
            outfitterBtn?.click();
            await (spaceport as any).done();
            expect(outfitterShowSpy).not.toHaveBeenCalled();
            expect(departed).toBeFalse();

            // Once MainSpaceport offers finish, Spaceport becomes ready to depart
            releaseOffer();
            await new Promise(resolve => setTimeout(resolve, 0));
            expect((spaceport as any).subDialogOpen).toBeFalse();
            expect(leaveBtn?.disabled).toBeFalse();

            leaveBtn.click();
            const returned = await showPromise;
            expect(departed).toBeTrue();
            expect(returned).toBe(ship);
        } finally {
            domModalManager.clear();
            dom.cleanup();
        }
    });

    it('disposes Spaceport DOM backdrops and modal entries even when non-singleton entities are deleted before SpaceportPlugin.remove()', async () => {
        const { Subject } = await import('rxjs');
        const { installFakeDom } = await import('../ui/dom_test_harness');
        const { domModalManager } = await import('../ui/dom_modal_manager');
        const { SpaceportComponent, SpaceportPlugin } = await import('./spaceport_plugin');
        const { ControlsSubject } = await import('../nova_plugin/controls_plugin');
        const { PlanetComponent } = await import('../nova_plugin/planet_plugin');
        const { GameDataResource } = await import('../nova_plugin/game_data_resource');
        const { ScreenSize } = await import('./screen_size_plugin');
        const { SerializerPlugin } = await import('nova_ecs/plugins/serializer_plugin');
        const { NcbRuntimeResource } = await import('../nova_plugin/ncb_runtime');
        const dom = installFakeDom();
        try {
            const world = new World();
            const data = new MockGameData();
            const planet = {
                ...getDefaultPlanetData(),
                id: 'nova:160',
                name: 'New Ireland',
                landingDesc: 'New Ireland landing.',
                hasOutfitter: true,
                services: ['outfitter'],
            };
            data.data.Planet.map.set('nova:160', planet);
            world.addPlugin(SerializerPlugin);
            world.resources.set(GameDataResource, data);
            world.resources.set(ControlsSubject, new Subject());
            world.resources.set(ScreenSize, { x: 1280, y: 800 });
            world.resources.set(NcbRuntimeResource, {} as any);
            world.addPlugin(SpaceportPlugin);

            const planetEntity = new Entity().addComponent(PlanetComponent, planet);
            world.entities.set('planet-160', planetEntity);
            // Step once so SpaceportProvider attaches SpaceportComponent and tracks it
            world.step();

            const spaceport = planetEntity.components.get(SpaceportComponent)!;
            expect(spaceport).toBeDefined();
            await spaceport.buildPromise;
            // Mount visible backdrop and open modal entry
            spaceport.container.visible = true;
            expect(domModalManager.hasOpenModal()).toBeTrue();
            expect(dom.body.querySelector('.nova-ui-backdrop')).not.toBeNull();

            // Simulate leaveGameWorld(): delete all non-singleton entities BEFORE removeAllPlugins()
            for (const uuid of [...world.entities.keys()]) {
                if (uuid !== 'singleton') {
                    world.entities.delete(uuid);
                }
            }
            SpaceportPlugin.remove!(world);

            expect(domModalManager.hasOpenModal()).toBeFalse();
            expect(dom.body.querySelector('.nova-ui-backdrop')).toBeNull();
        } finally {
            domModalManager.clear();
            dom.cleanup();
        }
    });

    it('does not leak domModalManager entry or wheel listener if Starmap.dispose() runs while buildPromise is pending', async () => {
        const { Subject } = await import('rxjs');
        const PIXI = await import('pixi.js');
        const { installFakeDom } = await import('../ui/dom_test_harness');
        const { domModalManager } = await import('../ui/dom_modal_manager');
        const { Starmap } = await import('../spaceport/starmap');
        const dom = installFakeDom();
        try {
            const data = new MockGameData() as any;
            let releaseBuild!: () => void;
            const buildGate = new Promise<void>(resolve => { releaseBuild = resolve; });
            const originalIds = data.ids;
            Object.defineProperty(data, 'ids', {
                value: buildGate.then(() => originalIds),
                configurable: true,
            });
            data.spriteFromPict = () => new PIXI.Sprite();
            data.textureFromPict = async () => PIXI.Texture.EMPTY;

            const controlEvents = new Subject<any>();
            const starmap = new Starmap(data, 'nova:128', controlEvents);

            const showPromise = starmap.show(['nova:128']);
            // Dispose Starmap before buildPromise resolves
            starmap.dispose();
            releaseBuild();
            const result = await showPromise;

            expect(result).toEqual(['nova:128']);
            expect(domModalManager.hasOpenModal()).toBeFalse();
        } finally {
            domModalManager.clear();
            dom.cleanup();
        }
    });
});
