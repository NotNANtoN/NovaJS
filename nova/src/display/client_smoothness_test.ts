import 'jasmine';
import * as PIXI from 'pixi.js';
import { Subject } from 'rxjs';
import { Angle } from 'nova_ecs/datatypes/angle';
import { Position } from 'nova_ecs/datatypes/position';
import { Vector } from 'nova_ecs/datatypes/vector';
import { Entity } from 'nova_ecs/entity';
import { MovementState } from 'nova_ecs/plugins/movement_plugin';
import { SerializerPlugin } from 'nova_ecs/plugins/serializer_plugin';
import { World } from 'nova_ecs/world';
import { getDefaultPlanetData } from 'novadatainterface/PlanetData';
import { getDefaultSystemData } from 'novadatainterface/SystemData';
import { MockGameData } from 'novadatainterface/MockGameData';
import { ClientSystemPlugin } from '../nova_plugin/client_system_plugin';
import { ControlsSubject } from '../nova_plugin/controls_plugin';
import { GameDataResource } from '../nova_plugin/game_data_resource';
import { NcbRuntime, NcbRuntimeResource } from '../nova_plugin/ncb_runtime';
import { PlanetComponent } from '../nova_plugin/planet_plugin';
import { PlayerShipSelector } from '../nova_plugin/player_ship_plugin';
import { PlayerStateComponent, createInitialPlayerState } from '../nova_plugin/player_state';
import { OutfitsStateComponent } from '../nova_plugin/outfit_plugin';
import { createBaseSystemWorld } from '../nova_plugin/shared_system_plugins';
import { SystemPlugin } from '../nova_plugin/system_plugin';
import { Comms } from '../spaceport/comms_panel';
import { Starmap } from '../spaceport/starmap';
import { domModalManager } from '../ui/dom_modal_manager';
import { AnimationGraphic } from './animation_graphic';
import { ObjectDrawSystem } from './animation_graphic_plugin';
import { MegaSystemMap } from './mega_system_map';
import { RadialMenu } from './radial_menu_plugin';
import { ScreenSize } from './screen_size_plugin';
import { getOrCreateSpaceport, SpaceportComponent, SpaceportPlugin } from './spaceport_plugin';
import { Stage } from './stage_resource';
import {
    createViewportBounds,
    isPointInViewport,
    isSegmentInViewport,
    updateViewportBounds,
} from './viewport_culling';

function makeMockPixiGameData(): MockGameData {
    const data = new MockGameData();
    (data as any).spriteFromPict = () => new PIXI.Sprite(PIXI.Texture.EMPTY);
    (data as any).spriteFromPictAsync = async () => new PIXI.Sprite(PIXI.Texture.EMPTY);
    (data as any).textureFromPict = () => PIXI.Texture.EMPTY;
    (data as any).textureFromPictAsync = async () => PIXI.Texture.EMPTY;
    return data;
}

describe('Client smoothness optimizations', () => {
    describe('viewport frustum culling', () => {
        it('evaluates point and segment visibility against Space camera bounds', () => {
            const bounds = createViewportBounds();
            // Uninitialized viewport never culls (safe fallback for tests).
            expect(isPointInViewport(bounds, 50_000, 50_000, 10)).toBeTrue();
            expect(isSegmentInViewport(bounds, 50_000, 50_000, 60_000, 60_000, 10)).toBeTrue();

            // Camera centered on world (1000, 500) in a 1440x900 viewport => space pos = (-280, -50).
            updateViewportBounds(bounds, -280, -50, 1440, 900);
            expect(bounds.valid).toBeTrue();
            expect(bounds.minX).toBe(280);
            expect(bounds.maxX).toBe(1720);
            expect(bounds.minY).toBe(50);
            expect(bounds.maxY).toBe(950);

            expect(isPointInViewport(bounds, 1000, 500, 32)).toBeTrue();
            expect(isPointInViewport(bounds, 260, 500, 30)).toBeTrue();
            expect(isPointInViewport(bounds, 100, 500, 30)).toBeFalse();
            expect(isPointInViewport(bounds, 5000, 5000, 200)).toBeFalse();

            // Segment crossing the viewport is visible even if both endpoints are outside.
            expect(isSegmentInViewport(bounds, 0, 500, 3000, 500, 20)).toBeTrue();
            expect(isSegmentInViewport(bounds, 4000, 4000, 4200, 4200, 50)).toBeFalse();
        });

        it('culls off-screen non-player AnimationGraphics while keeping positions fresh and player renderable', () => {
            const viewport = createViewportBounds();
            updateViewportBounds(viewport, 0, 0, 1440, 900);

            const makeGraphic = (): AnimationGraphic => ({
                container: new PIXI.Container(),
                id: 1,
                managed: { disposed: false, detach() {}, dispose() {} },
                sprites: new Map(),
                built: true,
                size: { x: 64, y: 64 },
                rotation: 0,
                glowAlpha: 0,
                setFramesToUse: jasmine.createSpy('setFramesToUse'),
            } as unknown as AnimationGraphic);

            const offscreenGraphic = makeGraphic();
            const offscreenMove: MovementState = {
                position: new Position(4500, -3200),
                velocity: new Vector(0, 0),
                rotation: new Angle(1.2),
                turning: 1,
                turnBack: false,
                accelerating: 1,
            };

            const offscreenEntity = new Entity('offscreen');
            ObjectDrawSystem.step(
                offscreenMove,
                offscreenGraphic,
                undefined,
                undefined,
                undefined,
                viewport,
                offscreenEntity,
            );
            expect(offscreenGraphic.container.renderable).toBeFalse();
            // Position stays updated so off-screen target chevrons stay accurate.
            expect(offscreenGraphic.container.position.x).toBe(4500);
            expect(offscreenGraphic.container.position.y).toBe(-3200);
            // Skipped sprite-frame/rotation work while off-screen.
            expect(offscreenGraphic.setFramesToUse).not.toHaveBeenCalled();

            // Moving back inside viewport restores renderable & animation updates.
            offscreenMove.position = new Position(700, 450);
            ObjectDrawSystem.step(
                offscreenMove,
                offscreenGraphic,
                undefined,
                undefined,
                undefined,
                viewport,
                offscreenEntity,
            );
            expect(offscreenGraphic.container.renderable).toBeTrue();
            expect(offscreenGraphic.setFramesToUse).toHaveBeenCalledWith('right');
            expect(offscreenGraphic.rotation).toBeCloseTo(1.2, 5);

            // Player ship is never culled even if temporarily outside viewport bounds.
            const playerGraphic = makeGraphic();
            const playerEntity = new Entity('player').addComponent(PlayerShipSelector, undefined);
            ObjectDrawSystem.step(
                { ...offscreenMove, position: new Position(9000, 9000) },
                playerGraphic,
                undefined,
                undefined,
                undefined,
                viewport,
                playerEntity,
            );
            expect(playerGraphic.container.renderable).toBeTrue();
        });
    });

    describe('lazy-mount & lazy-build hidden UI subtrees', () => {
        it('does not eagerly build Spaceports on system entry, mounts on show(), and detaches on close', async () => {
            const data = makeMockPixiGameData();
            const planet = {
                ...getDefaultPlanetData(),
                id: 'nova:128',
                name: 'Earth',
                canLand: true,
                inhabited: true,
                position: [0, 0] as [number, number],
                hasCustomLandingPict: true,
            };
            data.data.Planet.map.set(planet.id, planet);
            spyOn(PIXI.CanvasTextMetrics, 'measureText').and.returnValue({ width: 50, height: 12 } as any);

            const stage = new PIXI.Container();
            const world = new World('lazy-spaceport-test');
            world.resources.set(GameDataResource, data as any);
            world.resources.set(ControlsSubject, new Subject<any>());
            world.resources.set(Stage, stage);
            world.resources.set(ScreenSize, { x: 1440, y: 900 } as any);
            world.resources.set(NcbRuntimeResource, new NcbRuntime(data as any));
            await world.addPlugin(SerializerPlugin);
            await world.addPlugin(SpaceportPlugin);

            const planetEntity = new Entity('earth').addComponent(PlanetComponent, planet);
            world.entities.set('earth', planetEntity);
            world.step();

            // Zero Spaceport nodes allocated or mounted during spaceflight!
            expect(planetEntity.components.get(SpaceportComponent)).toBeUndefined();
            expect(stage.children.length).toBe(0);

            const spaceport = getOrCreateSpaceport(world, planetEntity)!;
            expect(spaceport).toBeDefined();
            // Still detached from stage while closed!
            expect(spaceport.container.parent).toBeNull();
            expect(stage.children.length).toBe(0);

            await spaceport.buildPromise;
            (spaceport as any).presentServiceMissionOffers = async () => {};

            const ship = new Entity()
                .addComponent(PlayerStateComponent, createInitialPlayerState())
                .addComponent(OutfitsStateComponent, new Map());

            const showPromise = spaceport.show(ship, [], true);
            for (let i = 0; i < 25; i++) await Promise.resolve();
            expect(spaceport.container.visible).toBeTrue();
            expect(spaceport.container.parent).toBe(stage);

            await (spaceport as any).done();
            await showPromise;
            expect(spaceport.container.visible).toBeFalse();
            expect(spaceport.container.parent).toBeNull();

            await world.removePlugin(SpaceportPlugin);
        });

        it('lazily builds and mounts Starmap only when shown, detaching on done()', async () => {
            const data = makeMockPixiGameData();
            const sys = { ...getDefaultSystemData(), id: 'nova:128', name: 'Sol' };
            data.data.System.map.set(sys.id, sys);
            const getSystemSpy = spyOn(data.data.System, 'get').and.callThrough();
            spyOn(PIXI.CanvasTextMetrics, 'measureText').and.returnValue({ width: 50, height: 12 } as any);

            const stage = new PIXI.Container();
            const starmap = new Starmap(data as any, 'nova:128', new Subject(), undefined, { lazyBuild: true });
            starmap.attachTo(stage);

            // While closed, Starmap neither fetches systems nor mounts onto stage.
            expect(starmap.built).toBeFalse();
            expect(getSystemSpy).not.toHaveBeenCalled();
            expect(starmap.container.parent).toBeNull();
            expect(stage.children.length).toBe(0);

            const showPromise = starmap.show([]);
            for (let i = 0; i < 20; i++) await Promise.resolve();
            expect(starmap.built).toBeTrue();
            expect(starmap.container.visible).toBeTrue();
            expect(starmap.container.parent).toBe(stage);

            starmap.done();
            await showPromise;
            expect(starmap.container.visible).toBeFalse();
            expect(starmap.container.parent).toBeNull();

            starmap.dispose();
        });

        it('mounts Comms onto stage on show() and detaches on done()', async () => {
            const data = makeMockPixiGameData();
            spyOn(PIXI.CanvasTextMetrics, 'measureText').and.returnValue({ width: 50, height: 12 } as any);

            const stage = new PIXI.Container();
            const comms = new Comms(data as any, new Subject());
            comms.setMountParent(stage);

            expect(comms.container.parent).toBeNull();
            expect(stage.children.length).toBe(0);

            comms.setTarget({
                name: 'Federation Freighter',
                relation: 'neutral',
                record: 0,
                hostile: false,
            });
            const ship = new Entity('player-ship')
                .addComponent(PlayerStateComponent, createInitialPlayerState());

            const showPromise = comms.show(ship);
            for (let i = 0; i < 25; i++) await Promise.resolve();
            expect(comms.container.visible).toBeTrue();
            expect(comms.container.parent).toBe(stage);

            (comms as any).done();
            await showPromise;
            expect(comms.container.visible).toBeFalse();
            expect(comms.container.parent).toBeNull();

            comms.destroy();
        });

        it('replays cached conquest sectors, mission markers, and player markers on first lazy Starmap build and guards disposal during build', async () => {
            const data = makeMockPixiGameData();
            const sol = { ...getDefaultSystemData(), id: 'nova:128', name: 'Sol', position: [0, 0] as [number, number], links: ['nova:129'] };
            const wolf = { ...getDefaultSystemData(), id: 'nova:129', name: 'Wolf 359', position: [50, 20] as [number, number], links: ['nova:128'] };
            data.data.System.map.set(sol.id, sol);
            data.data.System.map.set(wolf.id, wolf);
            spyOn(PIXI.CanvasTextMetrics, 'measureText').and.returnValue({ width: 50, height: 12 } as any);

            const stage = new PIXI.Container();
            const starmap = new Starmap(data as any, 'nova:128', new Subject(), undefined, { lazyBuild: true });
            starmap.attachTo(stage);

            // Populate cached state before the first show() (before SystemGraph exists).
            starmap.setPlayerState({
                ...createInitialPlayerState(),
                gameMode: 'conquest',
                conquestSectors: [
                    { systemId: 'nova:129', owner: 'auroran', captureProgress: 80, contested: true },
                ],
                activeMissions: [
                    {
                        id: 'nova:200',
                        name: 'Deliver Supplies',
                        state: 'active',
                        destination: 'nova:129',
                        cargo: { type: 0, amount: 5 },
                    } as any,
                ],
            });
            starmap.setPlayerMarkers([
                { name: 'Wingman', systemId: 'nova:129', kind: 'coords' },
            ]);
            expect(starmap.built).toBeFalse();

            const showPromise = starmap.show([]);
            for (let i = 0; i < 25; i++) await Promise.resolve();

            const graph = (starmap as any).systemGraph;
            expect(graph).toBeDefined();
            expect(graph.conquestSectors?.length).toBe(1);
            expect(graph.conquestSectors?.[0]?.systemId).toBe('nova:129');
            expect(graph.missionMarkers.get('nova:129')).toBe('cargo');
            expect(graph.playerMarkers.get('nova:129')?.length).toBe(1);
            expect(graph.playerMarkers.get('nova:129')?.[0]?.name).toBe('Wingman');

            starmap.done();
            await showPromise;
            starmap.dispose();

            // Verify disposing while a lazy build is in-flight does not attach a leaked SystemGraph.
            const deferredData = makeMockPixiGameData();
            deferredData.data.System.map.set(sol.id, sol);
            let resolveSystem!: (value: typeof sol) => void;
            spyOn(deferredData.data.System, 'get').and.callFake(() => new Promise(res => {
                resolveSystem = res;
            }));
            const disposedMap = new Starmap(deferredData as any, 'nova:128', new Subject(), undefined, { lazyBuild: true });
            disposedMap.attachTo(stage);

            const pendingShow = disposedMap.show(['nova:129']);
            for (let i = 0; i < 5; i++) await Promise.resolve();
            disposedMap.dispose();
            resolveSystem(sol);
            const disposedRoute = await pendingShow;
            expect(disposedRoute).toEqual(['nova:129']);
            expect((disposedMap as any).systemGraph).toBeUndefined();
            expect(stage.children.length).toBe(0);
        });

        it('cancels an in-flight lazy Starmap.show() when done() is called before buildPromise resolves', async () => {
            const data = makeMockPixiGameData();
            const sol = { ...getDefaultSystemData(), id: 'nova:128', name: 'Sol', position: [0, 0] as [number, number] };
            data.data.System.map.set(sol.id, sol);
            let resolveSystem!: (value: typeof sol) => void;
            spyOn(data.data.System, 'get').and.callFake(() => new Promise(res => {
                resolveSystem = res;
            }));
            spyOn(PIXI.CanvasTextMetrics, 'measureText').and.returnValue({ width: 50, height: 12 } as any);

            const stage = new PIXI.Container();
            const starmap = new Starmap(data as any, 'nova:128', new Subject(), undefined, { lazyBuild: true });
            starmap.attachTo(stage);

            const showPromise = starmap.show(['nova:128']);
            for (let i = 0; i < 5; i++) await Promise.resolve();
            // Close before build finishes (e.g. player landed or toggled map off).
            starmap.done();

            resolveSystem(sol);
            const resultRoute = await showPromise;
            expect(resultRoute).toEqual(['nova:128']);
            expect(starmap.container.visible).toBeFalse();
            expect(starmap.container.parent).toBeNull();
            expect(stage.children.length).toBe(0);
            expect(domModalManager.isOpen(starmap.modalId)).toBeFalse();
            expect((starmap as any).systemGraph?.wheelBound).toBeFalse();

            // Subsequent open still works cleanly after the cancelled open.
            const reopenPromise = starmap.show([]);
            for (let i = 0; i < 20; i++) await Promise.resolve();
            expect(starmap.container.visible).toBeTrue();
            expect(starmap.container.parent).toBe(stage);

            starmap.done();
            await reopenPromise;
            expect(starmap.container.visible).toBeFalse();
            expect(starmap.container.parent).toBeNull();
            starmap.dispose();
        });

        it('mounts MegaSystemMap and RadialMenu only while visible', () => {
            const stage = new PIXI.Container();

            const megaMap = new MegaSystemMap();
            megaMap.attachTo(stage);
            expect(megaMap.container.parent).toBeNull();

            megaMap.show();
            expect(megaMap.container.parent).toBe(stage);
            expect(megaMap.visible).toBeTrue();

            megaMap.hide();
            expect(megaMap.container.parent).toBeNull();
            expect(megaMap.visible).toBeFalse();
            megaMap.dispose();

            const radial = new RadialMenu();
            radial.setMountParent(stage);
            expect(radial.container.parent).toBeNull();

            radial.show(720, 450, 1440, 900);
            expect(radial.container.parent).toBe(stage);
            expect(radial.container.visible).toBeTrue();

            radial.hide();
            expect(radial.container.parent).toBeNull();
            expect(radial.container.visible).toBeFalse();
            radial.dispose();
        });
    });

    describe('client server-system guards', () => {
        it('omits ServerFireIntentSystem and NpcWeaponFuelRechargeSystem in ClientSystemPlugin while keeping them in SystemPlugin', async () => {
            const browserWorld = createBaseSystemWorld('nova:130', makeMockPixiGameData());
            await browserWorld.addPlugin(ClientSystemPlugin);
            expect(browserWorld.systemNames).not.toContain('ServerFireIntentSystem');
            expect(browserWorld.systemNames).not.toContain('NpcWeaponFuelRecharge');
            expect(browserWorld.systemNames).toContain('WeaponsSystem');
            expect(browserWorld.systemNames).toContain('FireLogSpawnSystem');

            const serverWorld = createBaseSystemWorld('nova:130', makeMockPixiGameData());
            await serverWorld.addPlugin(SystemPlugin);
            expect(serverWorld.systemNames).toContain('ServerFireIntentSystem');
            expect(serverWorld.systemNames).toContain('NpcWeaponFuelRecharge');
        });
    });
});
