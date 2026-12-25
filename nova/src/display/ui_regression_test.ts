import 'jasmine';
import * as PIXI from 'pixi.js';
import { Subject } from 'rxjs';
import { MockGameData } from 'novadatainterface/MockGameData';
import { getDefaultPlanetData } from 'novadatainterface/PlanetData';
import { getDefaultStatusBarData } from 'novadatainterface/StatusBarData';
import { Angle } from 'nova_ecs/datatypes/angle';
import { Position } from 'nova_ecs/datatypes/position';
import { Vector } from 'nova_ecs/datatypes/vector';
import { Entity } from 'nova_ecs/entity';
import { MovementStateComponent } from 'nova_ecs/plugins/movement_plugin';
import { ChatMessageEntry, ChatMessageEvent, Comms } from 'nova_ecs/plugins/multiplayer_plugin';
import { SerializerResource } from 'nova_ecs/plugins/serializer_plugin';
import { World } from 'nova_ecs/world';
import { ControlsSubject } from '../nova_plugin/controls_plugin';
import { GameDataResource } from '../nova_plugin/game_data_resource';
import { NcbRuntime, NcbRuntimeResource } from '../nova_plugin/ncb_runtime';
import { PlanetComponent } from '../nova_plugin/planet_plugin';
import { PlayerShipSelector } from '../nova_plugin/player_ship_plugin';
import { createInitialPlayerState, PlayerStateComponent } from '../nova_plugin/player_state';
import { domModalManager } from '../ui/dom_modal_manager';
import { installFakeDom } from '../ui/dom_test_harness';
import { buildFlightGuideEntries } from './flight_guide_plugin';
import {
    FlightCursor,
    FlightCursorPlugin,
    FlightCursorResource,
    isFlightCursorBlocked,
} from './flight_cursor_plugin';
import { MegaSystemMap } from './mega_system_map';
import { CommsResource } from './pilot_dialogs_plugin';
import {
    RadialMenu,
    RadialMenuPlugin,
    RadialMenuResource,
    sendDistressBeacon,
    shareLocation,
} from './radial_menu_plugin';
import { ScreenSize } from './screen_size_plugin';
import { SmallMap } from './small_map_plugin';
import { Space } from './space_resource';
import { SpaceportComponent, SpaceportPlugin } from './spaceport_plugin';
import { STAGE_Z } from './stage_layers';
import { Stage } from './stage_resource';
import { StatusBar } from './status_bar';
import { TargetCorners } from './target_corners_plugin';
import { EcsControlEvent } from '../nova_plugin/controls_plugin';

describe('STAGE_Z layer ordering', () => {
    it('enforces strict monotonic z-order from starfield through cursor', () => {
        expect(STAGE_Z.STARFIELD).toBeLessThan(STAGE_Z.SPACE);
        expect(STAGE_Z.SPACE).toBeLessThan(STAGE_Z.HUD);
        expect(STAGE_Z.HUD).toBeLessThan(STAGE_Z.MINIMAP);
        expect(STAGE_Z.MINIMAP).toBeLessThan(STAGE_Z.RADIAL_MENU);
        expect(STAGE_Z.RADIAL_MENU).toBeLessThan(STAGE_Z.MODALS);
        expect(STAGE_Z.MODALS).toBeLessThan(STAGE_Z.DEATH_AND_FLASH);
        expect(STAGE_Z.DEATH_AND_FLASH).toBeLessThan(STAGE_Z.CURSOR);

        const smallMap = new SmallMap();
        const radial = new RadialMenu();
        const megaMap = new MegaSystemMap();
        const cursor = new FlightCursor();
        try {
            expect(smallMap.container.zIndex).toBe(STAGE_Z.MINIMAP);
            expect(radial.container.zIndex).toBe(STAGE_Z.RADIAL_MENU);
            expect(megaMap.container.zIndex).toBe(STAGE_Z.MODALS);
            expect(cursor.container.zIndex).toBe(STAGE_Z.CURSOR);
            expect(smallMap.container.zIndex).toBeLessThan(megaMap.container.zIndex);
            expect(radial.container.zIndex).toBeLessThan(megaMap.container.zIndex);
        } finally {
            smallMap.dispose();
            radial.dispose();
            megaMap.dispose();
            cursor.container.destroy({ children: true });
        }
    });
});

describe('FlightCursor modal blocking & post-jump cursor reset', () => {
    it('blocks flight cursor when planet #2 spaceport, a pilot dialog, or a DOM modal is open', async () => {
        const data = new MockGameData();
        const p1 = { ...getDefaultPlanetData(), id: 'nova:128', name: 'Earth', canLand: true };
        const p2 = { ...getDefaultPlanetData(), id: 'nova:129', name: 'Luna', canLand: true };
        data.data.Planet.map.set(p1.id, p1);
        data.data.Planet.map.set(p2.id, p2);
        (data as any).spriteFromPict = () => new PIXI.Sprite(PIXI.Texture.EMPTY);
        (data as any).spriteFromPictAsync = async () => new PIXI.Sprite(PIXI.Texture.EMPTY);
        (data as any).textureFromPict = () => PIXI.Texture.EMPTY;
        (data as any).textureFromPictAsync = async () => PIXI.Texture.EMPTY;
        spyOn(PIXI.CanvasTextMetrics, 'measureText').and.returnValue({ width: 50, height: 12 } as any);

        const stage = new PIXI.Container();
        const world = new World('cursor-block-test');
        world.resources.set(GameDataResource, data as any);
        world.resources.set(ControlsSubject, new Subject());
        world.resources.set(Stage, stage);
        world.resources.set(ScreenSize, { x: 1024, y: 768 } as any);
        world.resources.set(SerializerResource, {} as any);
        world.resources.set(NcbRuntimeResource, new NcbRuntime(data as any));
        await world.addPlugin(SpaceportPlugin);

        const ent1 = new Entity('p1').addComponent(PlanetComponent, p1);
        const ent2 = new Entity('p2').addComponent(PlanetComponent, p2);
        world.entities.set('p1', ent1);
        world.entities.set('p2', ent2);
        world.step();

        const sp1 = ent1.components.get(SpaceportComponent)!;
        const sp2 = ent2.components.get(SpaceportComponent)!;
        expect(isFlightCursorBlocked(world, stage)).toBeFalse();

        // Planet #1 hidden, planet #2 visible — must still report blocked!
        sp1.container.visible = false;
        sp2.container.visible = true;
        expect(isFlightCursorBlocked(world, stage)).toBeTrue();
        sp2.container.visible = false;
        expect(isFlightCursorBlocked(world, stage)).toBeFalse();

        // Open pilot dialog (Comms) blocks cursor
        const fakeComms = { container: { visible: true } } as any;
        world.resources.set(CommsResource, fakeComms);
        expect(isFlightCursorBlocked(world, stage)).toBeTrue();
        fakeComms.container.visible = false;
        expect(isFlightCursorBlocked(world, stage)).toBeFalse();

        // Non-blocking DOM panels (e.g. auto-opened FlightGuide) must NOT block the flight cursor!
        domModalManager.open({ id: 'test-flight-guide', blockFlightKeys: false });
        try {
            expect(isFlightCursorBlocked(world, stage)).toBeFalse();
        } finally {
            domModalManager.close('test-flight-guide');
        }

        // Blocking DOM modal blocks cursor
        domModalManager.open({ id: 'test-cursor-modal', blockFlightKeys: true });
        try {
            expect(isFlightCursorBlocked(world, stage)).toBeTrue();
        } finally {
            domModalManager.close('test-cursor-modal');
        }
        expect(isFlightCursorBlocked(world, stage)).toBeFalse();

        await world.removePlugin(SpaceportPlugin);
    });

    it('resets lastBodyCursor on FlightCursorPlugin.remove() so post-jump flight hides OS cursor again', async () => {
        const dom = installFakeDom();
        try {
            const makeWorld = async () => {
                const stage = new PIXI.Container();
                const space = new PIXI.Container();
                stage.addChild(space);
                const world = new World('cursor-jump-test');
                world.resources.set(Stage, stage);
                world.resources.set(Space, space);
                await world.addPlugin(FlightCursorPlugin);
                return world;
            };

            const world1 = await makeWorld();
            // Trigger a pointermove so pointerState.inWindow becomes true
            window.dispatchEvent(new Event('pointermove'));
            world1.step();
            expect(dom.body.style.cursor).toBe('none');

            // Hyperjump tears down the old system world
            await world1.removePlugin(FlightCursorPlugin);
            expect(dom.body.style.cursor).toBe('');

            // New system world mounts FlightCursorPlugin and steps — OS cursor must become 'none' again!
            const world2 = await makeWorld();
            world2.step();
            expect(world2.resources.get(FlightCursorResource)?.container.visible).toBeTrue();
            expect(dom.body.style.cursor).toBe('none');

            await world2.removePlugin(FlightCursorPlugin);
        } finally {
            dom.cleanup();
        }
    });
});

describe('RadialMenu player ship lookup', () => {
    it('broadcasts actual player ship pilotName, system, and coordinates for SOS and Share Coords', async () => {
        const world = new World('radial-player-lookup');
        const stage = new PIXI.Container();
        world.resources.set(Stage, stage);
        world.resources.set(ScreenSize, { x: 1280, y: 720 } as any);
        world.singletonEntity.components.set(Comms, {
            uuid: 'peer-local',
            outboundChat: [],
        } as any);

        const state = createInitialPlayerState();
        state.pilotName = 'Cmdr Vega';
        state.currentSystem = 'nova:145';
        const playerShip = new Entity('player-ship')
            .addComponent(PlayerShipSelector, undefined)
            .addComponent(PlayerStateComponent, state)
            .addComponent(MovementStateComponent, {
                position: new Position(412, -889),
                velocity: new Vector(0, 0),
                rotation: new Angle(0),
                accelerating: 0,
                turning: 0,
                turnBack: false,
            });
        world.entities.set('player-1', playerShip);

        const received: ChatMessageEntry[] = [];
        world.events.get(ChatMessageEvent).subscribe(entry => received.push(entry));

        // Even when called with singletonEntity (as RadialMenuSystem previously did), resolves player ship!
        sendDistressBeacon(world, world.singletonEntity);
        shareLocation(world, world.singletonEntity);

        expect(received.length).toBe(2);
        expect(received[0].kind).toBe('sos');
        expect(received[0].fromName).toBe('Cmdr Vega');
        expect(received[0].system).toBe('nova:145');
        expect(received[0].coords).toEqual([412, -889]);
        expect(received[0].text).toContain('(412, -889)');

        expect(received[1].kind).toBe('coords');
        expect(received[1].fromName).toBe('Cmdr Vega');
        expect(received[1].coords).toEqual([412, -889]);

        // Also verify via RadialMenuPlugin control event
        await world.addPlugin(RadialMenuPlugin);
        world.emitNow(EcsControlEvent, [{ action: 'sos', state: 'start' }]);
        expect(received.length).toBe(3);
        expect(received[2].fromName).toBe('Cmdr Vega');
        expect(received[2].coords).toEqual([412, -889]);

        expect(world.resources.get(RadialMenuResource)).toBeDefined();
        await world.removePlugin(RadialMenuPlugin);
    });
});

describe('SmallMap masking & label collision avoidance', () => {
    it('places planets, blips, and labels inside a single masked viewport container', () => {
        const smallMap = new SmallMap();
        try {
            expect(smallMap.viewportContainer.mask).toBeDefined();
            expect(smallMap.container.children).toContain(smallMap.viewportContainer);
            // Three closely clustered planets at nearly identical coordinates must not stack labels on top of each other
            smallMap.renderTacticalState(
                { x: 0, y: 0 },
                0,
                'p1',
                ['nova:131'],
                [],
                [
                    { uuid: 'p1', name: 'Earth', pos: { x: 1000, y: 0 }, isInhabited: true },
                    { uuid: 'p2', name: 'Luna', pos: { x: 1020, y: 10 }, isInhabited: false },
                    { uuid: 'p3', name: 'Moonlet', pos: { x: 1030, y: 15 }, isInhabited: false },
                ],
                0,
                [],
                100,
                true,
            );
            const labelPool = (smallMap as any).labelsPool as PIXI.Text[];
            const visibleLabels = labelPool.filter(l => l.visible);
            expect(visibleLabels.length).toBeGreaterThanOrEqual(1);
            // Primary target 'Earth' must always be placed
            expect(visibleLabels.some(l => l.text === 'Earth')).toBeTrue();
        } finally {
            smallMap.dispose();
        }
    });
});

describe('StatusBar rotation reset & destroy cleanup', () => {
    it('resets targetSprite rotation when switching from rotated ore preview to targetPict and destroys textures/container', async () => {
        const data = new MockGameData();
        let resolvePict!: (tex: PIXI.Texture) => void;
        const pictPromise = new Promise<PIXI.Texture>(resolve => { resolvePict = resolve; });
        (data as any).spriteFromPictAsync = async () => new PIXI.Sprite(PIXI.Texture.EMPTY);
        (data as any).textureFromPictAsync = () => pictPromise;

        const renderer = { render: jasmine.createSpy('render') } as unknown as PIXI.Renderer;
        const statusBar = new StatusBar(getDefaultStatusBarData(), data as any, renderer);
        await statusBar.buildPromise;

        // Simulate rotated ore target sprite
        (statusBar as any).targetSprite.rotation = 0.08;
        statusBar.drawTarget({ name: 'Shuttle' }, 1, 1, 'nova:3000', undefined, false);
        resolvePict(PIXI.Texture.WHITE);
        await Promise.resolve();
        await Promise.resolve();

        expect((statusBar as any).targetSprite.rotation).toBe(0);

        // Attach a fake renderTexture spy to ensure destroy(true) is called
        const destroySpy = jasmine.createSpy('destroy');
        (statusBar as any).targetRenderTexture = { destroy: destroySpy };

        statusBar.destroy();
        expect(destroySpy).toHaveBeenCalledWith(true);
        expect(statusBar.container.destroyed).toBeTrue();
    });
});

describe('FlightGuide ffa_mega mode entries', () => {
    it('shows Sol Mega-System Map and Orbital Planet Harvest instead of disabled Hyperspace Jump in ffa_mega', () => {
        const megaEntries = buildFlightGuideEntries(undefined, undefined, { gameMode: 'ffa_mega' });
        expect(megaEntries.some(e => e.label === 'Hyperspace Jump')).toBeFalse();
        expect(megaEntries.some(e => e.label === 'Sol Mega-System Map')).toBeTrue();
        expect(megaEntries.some(e => e.key === 'G' && e.label === 'Orbital Planet Harvest')).toBeTrue();

        const storyEntries = buildFlightGuideEntries(undefined, undefined, { gameMode: 'story' });
        expect(storyEntries.some(e => e.label === 'Hyperspace Jump')).toBeTrue();
    });
});

describe('TargetCorners disposal & async build guard', () => {
    it('guards async build completion after dispose without throwing', async () => {
        const data = new MockGameData();
        let resolveCorners!: (val: any) => void;
        spyOn(data.data.TargetCorners, 'get').and.returnValue(
            new Promise(resolve => { resolveCorners = resolve; }),
        );
        const corners = new TargetCorners(data as any, 'targetCorners');
        corners.dispose();
        expect(corners.managed.disposed).toBeTrue();

        resolveCorners({ images: { neutral: 'nova:100' } });
        await expectAsync(corners.built).toBeResolved();
    });
});
