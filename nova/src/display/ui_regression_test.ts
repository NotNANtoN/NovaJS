import 'jasmine';
import * as PIXI from 'pixi.js';
import { Subject } from 'rxjs';
import { MockGameData } from 'novadatainterface/MockGameData';
import { getDefaultAnimationImage } from 'novadatainterface/Animation';
import { getDefaultPlanetData } from 'novadatainterface/PlanetData';
import { getDefaultStatusBarData } from 'novadatainterface/StatusBarData';
import {
    getDefaultBayWeaponData,
    getDefaultBeamWeaponData,
    getDefaultProjectileWeaponData,
} from 'novadatainterface/WeaponData';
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
import {
    buildFlightGuideEntries,
    FLIGHT_GUIDE_HINT_TEXT,
    FlightGuidePlugin,
    FlightGuideResource,
} from './flight_guide_plugin';
import { CommStatusBarResource, CommStatusBarState, ToggleScoreboardEvent } from './comm_status_bar_plugin';
import { CombatFxPlugin, CombatFxResource, RecordDamageFxSystem } from './combat_fx_plugin';
import { MissileWarningCommSystem } from './display_plugin';
import { AppliedDamageEvent } from '../nova_plugin/death_plugin';
import { OwnerComponent, VulnerableToPD } from '../nova_plugin/fire_weapon_plugin';
import { ProjectileComponent, ProjectileDataComponent } from '../nova_plugin/projectile_data';
import { TargetComponent } from '../nova_plugin/target_component';
import { getDefaultShipData } from 'novadatainterface/ShipData';
import { ShipDataComponent } from '../nova_plugin/ship_plugin';
import { getDefaultOutfitData } from 'novadatainterface/OutfitData';
import { RealmModeResource } from '../nova_plugin/realm';
import {
    FlightCursor,
    FlightCursorPlugin,
    FlightCursorResource,
    isFlightCursorBlocked,
    isPointerOverFlightHud,
} from './flight_cursor_plugin';
import {
    MegaSystemMap,
    MegaSystemMapControlSystem,
    MegaSystemMapResource,
    MegaSystemMapVisibilitySystem,
} from './mega_system_map';
import {
    CommsResource,
    ShipInfoResource,
    ShipInfoSystem,
} from './pilot_dialogs_plugin';
import { ConquestHudController, ConquestHudSnapshot } from './conquest_hud';
import { LandEvent, PlanetTargetComponent } from '../nova_plugin/planet_plugin';
import { ShipComponent } from '../nova_plugin/ship_plugin';
import { PlayerDeathComponent } from '../nova_plugin/death_plugin';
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
import { getOrCreateSpaceport, SpaceportComponent, SpaceportPlugin } from './spaceport_plugin';
import { STAGE_Z } from './stage_layers';
import { Stage } from './stage_resource';
import { resolvePlanetTargetPict, StatusBar, StatusBarPlugin, StatusBarResource } from './status_bar';
import { PixiAppResource } from './pixi_app_resource';
import { OutfitsStateComponent } from '../nova_plugin/outfit_plugin';
import { WeaponsStateComponent } from '../nova_plugin/weapons_state';
import { ActiveSecondaryWeapon, BayAmmoComponent } from '../nova_plugin/weapon_plugin';
import { SystemIdResource } from '../nova_plugin/system_id_resource';
import { GovernmentRelationResource, GovernmentRelationStore } from '../nova_plugin/govt_relations';
import { TimePlugin, TimeResource } from 'nova_ecs/plugins/time_plugin';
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

        const sp1 = getOrCreateSpaceport(world, ent1)!;
        const sp2 = getOrCreateSpaceport(world, ent2)!;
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

    it('never hides the native OS cursor and keeps the static 11x11 crosshair hidden over empty space across hyperjumps', async () => {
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
            window.dispatchEvent(new Event('pointermove'));
            world1.step();
            // Authentic EV Nova: native OS cursor is never hidden!
            expect(dom.body.style.cursor).not.toBe('none');
            // Static hover crosshair stays invisible over empty vacuum
            const cursor1 = world1.resources.get(FlightCursorResource)!;
            expect(cursor1.container.visible).toBeFalse();
            // Hovering a targetable object makes the static crosshair visible without rotation
            cursor1.update(0xe8df7a, true);
            expect(cursor1.container.visible).toBeTrue();
            expect((cursor1 as any).reticleGraphics.rotation).toBe(0);

            await world1.removePlugin(FlightCursorPlugin);
            expect(dom.body.style.cursor).toBe('');

            const world2 = await makeWorld();
            world2.step();
            expect(dom.body.style.cursor).not.toBe('none');
            expect(world2.resources.get(FlightCursorResource)?.container.visible).toBeFalse();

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

    it('suppresses landing PICT previews in the HUD target monitor for unlandable worlds and transit gates', () => {
        const landableData = {
            ...getDefaultPlanetData(),
            canLand: true,
            hasCustomLandingPict: true,
            landingPict: 'conquest:land_mars',
        };
        expect(resolvePlanetTargetPict({ canLand: true, flags2: 0 }, landableData))
            .toBe('conquest:land_mars');
        // Unlandable worlds must keep their orbital planetGraphic even if data carries a PICT
        expect(resolvePlanetTargetPict({ canLand: false, flags2: 0 }, landableData))
            .toBeUndefined();
        expect(resolvePlanetTargetPict({}, { ...landableData, canLand: false }))
            .toBeUndefined();
        // Hypergates (0x1000) and wormholes (0x2000) must keep their live gate graphic
        expect(resolvePlanetTargetPict({ canLand: true, flags2: 0x1000 }, landableData))
            .toBeUndefined();
        expect(resolvePlanetTargetPict({ canLand: true, flags2: 0x2000 }, landableData))
            .toBeUndefined();
        expect(resolvePlanetTargetPict({ canLand: true }, { ...landableData, flags2: 0x2000 }))
            .toBeUndefined();
        // Authoritative canLand=true overrides static canLand=false (e.g. ffa_mega custom hubs)
        expect(resolvePlanetTargetPict({ canLand: true, flags2: 0 }, { ...landableData, canLand: false }))
            .toBe('conquest:land_mars');
    });

    it('syncs secondary weapon name and ammo count on StepEvent across hyperjump, ammo burn, bay launch, ship swap, and removal', async () => {
        const hadWindow = 'window' in globalThis;
        const prevWindow = (globalThis as { window?: unknown }).window;
        (globalThis as { window?: unknown }).window = { innerWidth: 1280, innerHeight: 720 };
        spyOn(PIXI.CanvasTextMetrics, 'measureText').and.returnValue({
            width: 50,
            height: 12,
            lines: ['test'],
            lineHeight: 12,
            maxLineWidth: 50,
            fontProperties: { ascent: 10, descent: 2, fontSize: 12 },
        } as any);
        try {
            const data = new MockGameData();
            data.data.StatusBar.map.set('nova:128', getDefaultStatusBarData());
            data.data.Weapon.map.set('nova:134', {
                ...getDefaultProjectileWeaponData(),
                id: 'nova:134',
                name: 'IR Missile',
                fireGroup: 'secondary',
                ammoType: ['outfit', 'nova:135'],
            });
            data.data.Weapon.map.set('nova:149', {
                ...getDefaultBayWeaponData(),
                id: 'nova:149',
                name: 'Viper Bay',
                fireGroup: 'secondary',
            });
            data.data.Weapon.map.set('nova:204', {
                ...getDefaultBeamWeaponData(),
                id: 'nova:204',
                name: 'Summer Bloom',
                fireGroup: 'secondary',
                ammoType: ['energy', 2],
            });
            // Pre-populate Weapon.gotten cache (getCached reads gotten)
            await data.data.Weapon.get('nova:134');
            await data.data.Weapon.get('nova:149');
            await data.data.Weapon.get('nova:204');
            (data as any).spriteFromPictAsync = async () => new PIXI.Sprite(PIXI.Texture.EMPTY);
            (data as any).textureFromPictAsync = async () => PIXI.Texture.EMPTY;

            const stage = new PIXI.Container();
            const world = new World('statusbar-secondary-sync-test');
            world.resources.set(GameDataResource, data as any);
            world.resources.set(SystemIdResource, 'nova:130');
            world.resources.set(GovernmentRelationResource, new GovernmentRelationStore(data as any));
            world.resources.set(Stage, stage);
            world.resources.set(PixiAppResource, {
                renderer: { render: jasmine.createSpy('render') },
            } as any);
            await world.addPlugin(TimePlugin);
            await world.addPlugin(StatusBarPlugin);

            const statusBar = world.resources.get(StatusBarResource)!;
            const playerState = createInitialPlayerState();
            playerState.combatResources = {
                shipId: 'nova:128',
                fuel: 300,
                ammo: { 'nova:135': 12 },
                revision: 1,
            };
            const ship = new Entity('player')
                .addComponent(PlayerShipSelector, undefined)
                .addComponent(PlayerStateComponent, playerState)
                .addComponent(OutfitsStateComponent, new Map([['nova:135', { count: 12 }]]))
                .addComponent(WeaponsStateComponent, new Map([
                    ['nova:134', { count: 1, firing: false }],
                    ['nova:149', { count: 1, firing: false }],
                ]))
                .addComponent(ActiveSecondaryWeapon, { secondary: 'nova:134', autoSelected: true });
            world.entities.set('player', ship);

            // Step without any ChangeSecondaryEvent (simulating hyperjump/fresh HUD mount!)
            world.step();
            expect((statusBar as any).text.weapon.visible).toBeTrue();
            expect((statusBar as any).text.noWeapon.visible).toBeFalse();
            expect((statusBar as any).text.weapon.text).toBe('IR Missile (12)');

            // Ammo drops to 0 -> updates immediately to IR Missile (0)
            playerState.combatResources.ammo['nova:135'] = 0;
            world.step();
            expect((statusBar as any).text.weapon.text).toBe('IR Missile (0)');

            // Switch to Viper Bay -> shows Viper Bay (4), then Viper Bay (3) after launch
            ship.components.set(ActiveSecondaryWeapon, { secondary: 'nova:149', autoSelected: true });
            world.step();
            expect((statusBar as any).text.weapon.text).toBe('Viper Bay (4)');
            ship.components.set(BayAmmoComponent, { 'nova:149': 3 });
            world.step();
            expect((statusBar as any).text.weapon.text).toBe('Viper Bay (3)');

            // Unlimited/energy weapon -> plain name with no count
            ship.components.get(WeaponsStateComponent)!.set('nova:204', { count: 1, firing: false });
            ship.components.set(ActiveSecondaryWeapon, { secondary: 'nova:204', autoSelected: true });
            world.step();
            expect((statusBar as any).text.weapon.text).toBe('Summer Bloom');

            // Remove weapon from ship -> immediately shows No Secondary Weapon
            ship.components.get(WeaponsStateComponent)!.delete('nova:204');
            world.step();
            expect((statusBar as any).text.weapon.visible).toBeFalse();
            expect((statusBar as any).text.noWeapon.visible).toBeTrue();

            await world.removePlugin(StatusBarPlugin);
        } finally {
            if (hadWindow) {
                (globalThis as { window?: unknown }).window = prevWindow;
            } else {
                delete (globalThis as { window?: unknown }).window;
            }
        }
    });
});

describe('FlightGuide ffa_mega mode entries & PICT 8524 dialog', () => {
    it('shows Sol Mega-System Map, Orbital Planet Harvest, and Cycle Secondary (W) right next to Fire Secondary', () => {
        const megaEntries = buildFlightGuideEntries(undefined, undefined, { gameMode: 'ffa_mega' });
        expect(megaEntries.some(e => e.label === 'Hyperspace Jump')).toBeFalse();
        expect(megaEntries.some(e => e.label === 'Sol Mega-System Map')).toBeTrue();
        expect(megaEntries.some(e => e.key === 'G' && e.label === 'Orbital Planet Harvest')).toBeTrue();
        const fireSecIdx = megaEntries.findIndex(e => e.label === 'Fire Secondary');
        expect(fireSecIdx).toBeGreaterThanOrEqual(0);
        expect(megaEntries[fireSecIdx + 1]).toEqual({ key: 'W', label: 'Cycle Secondary' });

        const storyEntries = buildFlightGuideEntries(undefined, undefined, { gameMode: 'story' });
        expect(storyEntries.some(e => e.label === 'Hyperspace Jump')).toBeTrue();
    });

    it('removes the floating circular ? FAB, hosts F1 controls in PICT 8524/8525/8526, and emits a one-time comm hint', async () => {
        const dom = installFakeDom();
        try {
            const world = new World('flight-guide-evn-test');
            const commBar = new CommStatusBarState();
            world.resources.set(CommStatusBarResource, commBar);
            await world.addPlugin(TimePlugin);
            await world.addPlugin(FlightGuidePlugin);

            const guideRoot = dom.document.getElementById('nova-flight-guide')!;
            expect(guideRoot).not.toBeNull();
            expect(guideRoot.dataset.evnPictChassis).toBe('nova:8524/8525/8526');
            // Zero circular ? FAB button anywhere inside guide
            expect(guideRoot.style.cssText).not.toContain('border-radius: 50%');
            expect(guideRoot.style.display).toBe('none');

            const newPilot = createInitialPlayerState();
            newPilot.kills = 0;
            world.entities.set('player', new Entity('player')
                .addComponent(PlayerShipSelector, undefined)
                .addComponent(PlayerStateComponent, newPilot));
            world.step();

            // Does NOT pop open a blocking card; emits one-time bottom comm line hint instead
            const guide = world.resources.get(FlightGuideResource)!;
            expect(guide.visible).toBeFalse();
            expect(commBar.resolve(0)?.text).toBe(FLIGHT_GUIDE_HINT_TEXT);

            // Pressing F1 opens the EV Nova PICT 8524/8525/8526 dialog
            dom.dispatchKey('keydown', { key: 'F1', code: 'F1' });
            expect(guide.visible).toBeTrue();
            expect(guideRoot.style.display).toBe('block');

            // Pressing F1 again closes itself cleanly
            dom.dispatchKey('keydown', { key: 'F1', code: 'F1' });
            expect(guide.visible).toBeFalse();

            // F1 must be ignored when EscapeMenu / Scoreboard modal is open
            domModalManager.open({ id: 'nova-escape-menu', blockFlightKeys: true });
            dom.dispatchKey('keydown', { key: 'F1', code: 'F1' });
            expect(guide.visible).toBeFalse();
            domModalManager.close('nova-escape-menu');

            domModalManager.open({ id: 'nova-conquest-scoreboard', blockFlightKeys: false });
            dom.dispatchKey('keydown', { key: 'F1', code: 'F1' });
            expect(guide.visible).toBeFalse();
            domModalManager.close('nova-conquest-scoreboard');

            // F1 must be ignored when a Pixi pilot dialog (ShipInfo) is open
            world.resources.set(ShipInfoResource, { container: { visible: true } } as any);
            dom.dispatchKey('keydown', { key: 'F1', code: 'F1' });
            expect(guide.visible).toBeFalse();
            world.resources.delete(ShipInfoResource);

            // F1 must be ignored when modified (Ctrl/Alt/Meta) or typing in an input
            dom.dispatchKey('keydown', { key: 'F1', code: 'F1', ctrlKey: true });
            expect(guide.visible).toBeFalse();
            const inputEl = dom.document.createElement('input');
            dom.document.activeElement = inputEl as any;
            dom.dispatchKey('keydown', { key: 'F1', code: 'F1' });
            expect(guide.visible).toBeFalse();
            dom.document.activeElement = null;

            await world.removePlugin(FlightGuidePlugin);
        } finally {
            domModalManager.clear();
            dom.cleanup();
        }
    });
});

describe('MissileWarningCommSystem landing cleanup', () => {
    it('immediately clears INCOMING MISSILE hazard when the player ship entity is removed on landing', async () => {
        const world = new World('missile-landing-cleanup-test');
        const commBar = new CommStatusBarState();
        world.resources.set(CommStatusBarResource, commBar);
        world.addSystem(MissileWarningCommSystem);

        const player = new Entity('player')
            .addComponent(PlayerShipSelector, undefined)
            .addComponent(MovementStateComponent, {
                position: new Position(0, 0),
                velocity: new Vector(0, 0),
                rotation: new Angle(0),
                accelerating: 0,
                turning: 0,
                turnBack: false,
            });
        const missile = new Entity('missile-1')
            .addComponent(ProjectileComponent, { id: 'nova:134' } as any)
            .addComponent(ProjectileDataComponent, {
                ...getDefaultProjectileWeaponData(),
                guidance: 'guided',
            } as any)
            .addComponent(TargetComponent, { target: 'player' })
            .addComponent(OwnerComponent, { owner: 'enemy-1' })
            .addComponent(VulnerableToPD, undefined)
            .addComponent(MovementStateComponent, {
                position: new Position(200, 0),
                velocity: new Vector(-250, 0),
                rotation: new Angle(Math.PI),
                accelerating: 0,
                turning: 0,
                turnBack: false,
            });
        world.entities.set('player', player);
        world.entities.set('missile-1', missile);

        world.step();
        expect(commBar.resolve(0)?.text).toBe('INCOMING MISSILE');

        // Landing removes the player ship entity -> INCOMING MISSILE MUST clear immediately!
        world.entities.delete('player');
        world.step();
        expect(commBar.resolve(0)).toBeUndefined();
    });
});

describe('FlightCursor HUD bounds guard', () => {
    it('blocks hover and click-to-target when pointer lies inside StatusBar or visible SmallMap', () => {
        // Inside StatusBar on right edge (1280 - 200 = 1080)
        expect(isPointerOverFlightHud(1100, 300, 1280, 200)).toBeTrue();
        expect(isPointerOverFlightHud(1079, 300, 1280, 200)).toBeFalse();

        // Inside visible SmallMap rect
        const mapRect = { visible: true, x: 826, y: 14, width: 240, height: 240 };
        expect(isPointerOverFlightHud(900, 100, 1280, 200, mapRect)).toBeTrue();
        expect(isPointerOverFlightHud(500, 300, 1280, 200, mapRect)).toBeFalse();
        expect(isPointerOverFlightHud(900, 100, 1280, 200, { ...mapRect, visible: false })).toBeFalse();
    });
});

describe('StatusBar sidebar extension layout across resolutions & landing preservation', () => {
    it('sizes SidebarExtension & Aux CRT cleanly across 720p, 768p, 900p, 1080p, and 1440p for both 600px and 768px PICT 700 with zero body/footer overlap', async () => {
        const makeBar = async (baseHeight: number) => {
            const data = new MockGameData();
            const fakeSprite = new PIXI.Sprite(PIXI.Texture.WHITE);
            Object.defineProperty(fakeSprite, 'width', { value: 194, configurable: true });
            Object.defineProperty(fakeSprite, 'height', { value: baseHeight, configurable: true });
            (data as any).spriteFromPictAsync = async () => fakeSprite;
            (data as any).textureFromPictAsync = async () => PIXI.Texture.EMPTY;
            const renderer = { render: jasmine.createSpy('render') } as unknown as PIXI.Renderer;
            const bar = new StatusBar(getDefaultStatusBarData(), data as any, renderer);
            await bar.buildPromise;
            bar.updateAuxTacticalPanel({
                header: 'SOL ARENA · R#1',
                lines: [
                    { text: 'Rank: #1   Ldr: Alpha', fill: 0xffffff },
                    { text: 'Kills: 4 · Average Ability', fill: 0xd4d4d8 },
                    { text: 'Bounty: 120k cr', fill: 0xd4d4d8 },
                    { text: 'Hull: INSURED', fill: 0x90d8a8 },
                    { text: 'Wing: Beta (Here)', fill: 0xe8df7a },
                ],
                footerLeft: '[F2] Standings',
                footerRight: '[F3] Roster',
            });
            return bar;
        };

        const viewports = [
            { w: 1280, h: 720 },
            { w: 1024, h: 768 },
            { w: 1440, h: 900 },
            { w: 1920, h: 1080 },
            { w: 2560, h: 1440 },
        ];

        for (const baseHeight of [600, 768]) {
            const bar = await makeBar(baseHeight);
            try {
                for (const { w, h } of viewports) {
                    bar.applyViewportLayout(w, h);
                    const ext = bar.container.getChildByLabel('SidebarExtension') as PIXI.Container;
                    if (baseHeight === 768 && h <= 768) {
                        expect(ext.visible).toBeFalse();
                    } else {
                        expect(ext.visible).toBeTrue();
                        const footerY = (bar as any).auxFooterLeftText.position.y as number;
                        const auxTopPx = (ext.position.y + 9) * bar.scale;
                        expect(auxTopPx + (footerY + 12) * bar.scale).toBeLessThanOrEqual(h + 2);
                        const bodyTexts = (bar as any).auxBodyTexts as PIXI.Text[];
                        for (let i = 0; i < bodyTexts.length; i++) {
                            if (bodyTexts[i]!.visible) {
                                expect(21 + i * 14 + 12).toBeLessThanOrEqual(footerY - 2);
                            }
                        }
                    }
                }
            } finally {
                bar.destroy();
            }
        }
    });

    it('preserves live faction console & Aux CRT stats while landed (player ship removed) and guards Aux clicks', async () => {
        const hadWindow = 'window' in globalThis;
        const prevWindow = (globalThis as { window?: unknown }).window;
        (globalThis as { window?: unknown }).window = { innerWidth: 1920, innerHeight: 1080 };
        spyOn(PIXI.CanvasTextMetrics, 'measureText').and.returnValue({
            width: 50, height: 12, lines: ['test'], lineHeight: 12, maxLineWidth: 50,
            fontProperties: { ascent: 10, descent: 2, fontSize: 12 },
        } as any);
        try {
            const data = new MockGameData();
            data.data.StatusBar.map.set('nova:128', { ...getDefaultStatusBarData(), image: 'nova:700' });
            const escapePod = { ...getDefaultOutfitData(), id: 'nova:188', name: 'Escape Pod', isEscapePod: true };
            data.data.Outfit.map.set('nova:188', escapePod);
            await data.data.Outfit.get('nova:188');

            const makeTex = () => {
                const tex = Object.create(PIXI.Texture.WHITE);
                Object.defineProperty(tex, 'width', { value: 194, configurable: true });
                Object.defineProperty(tex, 'height', { value: 600, configurable: true });
                return tex as PIXI.Texture;
            };
            const fedTex = makeTex();
            (data as any).spriteFromPictAsync = async () => {
                const sp = new PIXI.Sprite(makeTex());
                Object.defineProperty(sp, 'width', { value: 194, writable: true, configurable: true });
                Object.defineProperty(sp, 'height', { value: 600, writable: true, configurable: true });
                return sp;
            };
            (data as any).textureFromPictAsync = async (id: string) =>
                id === 'nova:702' ? fedTex : PIXI.Texture.EMPTY;

            const stage = new PIXI.Container();
            const world = new World('statusbar-landed-preserve-test');
            world.resources.set(GameDataResource, data as any);
            world.resources.set(SystemIdResource, 'nova:130');
            world.resources.set(RealmModeResource, 'ffa_mega');
            world.resources.set(GovernmentRelationResource, new GovernmentRelationStore(data as any));
            world.resources.set(Stage, stage);
            world.resources.set(PixiAppResource, {
                renderer: { render: jasmine.createSpy('render') },
            } as any);
            await world.addPlugin(TimePlugin);
            await world.addPlugin(StatusBarPlugin);

            const time = world.resources.get(TimeResource)!;
            time.fixedDelta_ms = 200;
            const statusBar = world.resources.get(StatusBarResource)!;

            const playerState = createInitialPlayerState();
            playerState.gameMode = 'ffa_mega';
            playerState.kills = 7;
            const fedShip = { ...getDefaultShipData(), id: 'nova:141', name: 'Fed Destroyer', inherentGovt: 128 };
            const player = new Entity('player')
                .addComponent(PlayerShipSelector, undefined)
                .addComponent(PlayerStateComponent, playerState)
                .addComponent(ShipDataComponent, fedShip)
                .addComponent(OutfitsStateComponent, new Map([['nova:188', { count: 1 }]]));
            world.entities.set('player', player);

            world.step();
            await Promise.resolve();
            await Promise.resolve();

            expect(statusBar.getActiveConsolePictId()).toBe('nova:702');
            const bodyTexts = (statusBar as any).auxBodyTexts as PIXI.Text[];
            expect(bodyTexts.some(t => t.text.includes('Kills: 7'))).toBeTrue();
            expect(bodyTexts.some(t => t.text === 'Hull: INSURED')).toBeTrue();

            // Aux footer clicks while a modal (e.g. Starmap) is visible on Stage must be ignored
            let toggleCount = 0;
            world.events.get(ToggleScoreboardEvent).subscribe(() => { toggleCount++; });
            const modalOverlay = new PIXI.Container();
            modalOverlay.zIndex = STAGE_Z.MODALS;
            modalOverlay.visible = true;
            stage.addChild(modalOverlay);
            (statusBar as any).onAuxFooterLeftClick?.();
            expect(toggleCount).toBe(0);
            stage.removeChild(modalOverlay);
            modalOverlay.destroy();

            // Simulate landing: player ship entity is removed from world
            world.entities.delete('player');
            world.step();

            // Must KEEP Federation console and insured/kills telemetry instead of resetting!
            expect(statusBar.getActiveConsolePictId()).toBe('nova:702');
            expect(bodyTexts.some(t => t.text.includes('Kills: 7'))).toBeTrue();
            expect(bodyTexts.some(t => t.text === 'Hull: INSURED')).toBeTrue();

            // Aux footer clicks while landed must NOT fire ToggleScoreboardEvent
            (statusBar as any).onAuxFooterLeftClick?.();
            expect(toggleCount).toBe(0);

            await world.removePlugin(StatusBarPlugin);
        } finally {
            if (hadWindow) {
                (globalThis as { window?: unknown }).window = prevWindow;
            } else {
                delete (globalThis as { window?: unknown }).window;
            }
        }
    });
});

describe('StatusBar sidebar extension, faction console fallback, and CommStatusBar routing', () => {
    it('mounts SidebarExtension + AuxTacticalCrtWell, falls back cleanly when PICT 702 is unavailable, and routes landing messages to CommStatusBar', async () => {
        const data = new MockGameData();
        (data as any).spriteFromPictAsync = async () => new PIXI.Sprite(PIXI.Texture.WHITE);
        (data as any).textureFromPictAsync = async () => PIXI.Texture.EMPTY;

        const renderer = { render: jasmine.createSpy('render') } as unknown as PIXI.Renderer;
        const statusBar = new StatusBar(getDefaultStatusBarData(), data as any, renderer);
        await statusBar.buildPromise;

        expect(statusBar.container.getChildByLabel('SidebarExtension')).not.toBeNull();
        expect(statusBar.container.getChildByLabel('LandingMessage')).toBeNull();

        const commBar = new CommStatusBarState();
        statusBar.setCommStatusBar(commBar);
        statusBar.showLandingMessage('Clearance granted', 1_000, 3_500);
        expect(commBar.resolve(1_500)?.text).toBe('Clearance granted');

        // Requesting unavailable faction PICT 702 safely falls back to default console
        statusBar.setFactionConsole('nova:702');
        await Promise.resolve();
        await Promise.resolve();
        expect(statusBar.getActiveConsolePictId()).toBe(statusBar.defaultConsolePictId);

        statusBar.destroy();
    });
});

describe('CombatFx retail shield suppression', () => {
    it('suppresses cartoon vector shield bubbles when a ship already has a retail shän shieldImage, emitting crisp impact sparks instead', async () => {
        const stage = new PIXI.Container();
        const space = new PIXI.Container();
        stage.addChild(space);
        const world = new World('combat-fx-shield-test');
        world.resources.set(Stage, stage);
        world.resources.set(Space, space);
        await world.addPlugin(TimePlugin);
        await world.addPlugin(CombatFxPlugin);

        const shipWithShield = getDefaultShipData();
        shipWithShield.animation.images.shieldImage = {
            ...getDefaultAnimationImage(),
            id: 'nova:1001',
        };
        const entity = new Entity('ship')
            .addComponent(ShipDataComponent, shipWithShield)
            .addComponent(MovementStateComponent, {
                position: new Position(0, 0),
                velocity: new Vector(0, 0),
                rotation: new Angle(0),
                accelerating: 0,
                turning: 0,
                turnBack: false,
            });
        world.entities.set('ship', entity);
        world.emitNow(AppliedDamageEvent, { shield: 25, armor: 0, damager: 'attacker' }, ['ship']);

        const fx = world.resources.get(CombatFxResource)!;
        expect(fx.shieldFlares.length).toBe(0);
        expect(fx.sparks.length).toBeGreaterThan(0);
        expect(RecordDamageFxSystem).toBeDefined();

        await world.removePlugin(CombatFxPlugin);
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

describe('Cross-track modal, landing, click-through, and Victory HUD integration seams', () => {
    it('dismisses MegaSystemMap and RadialMenu on landing or player death and releases domModalManager', async () => {
        const stage = new PIXI.Container();
        const world = new World('modal-landing-death-cleanup-test');
        world.resources.set(Stage, stage);
        world.resources.set(ScreenSize, { x: 1280, y: 720 } as any);
        world.resources.set(RealmModeResource, 'ffa_mega');
        world.resources.set(ControlsSubject, new Subject());
        const mockGameData = new MockGameData();
        world.resources.set(GameDataResource, mockGameData as any);
        world.resources.set(NcbRuntimeResource, new NcbRuntime(mockGameData));
        world.resources.set(SerializerResource, { encode: () => ({ name: 'p', components: [] }) } as any);
        world.resources.set(Comms, {} as any);

        const megaMap = new MegaSystemMap();
        megaMap.attachTo(stage);
        world.resources.set(MegaSystemMapResource, megaMap);
        world.addSystem(MegaSystemMapVisibilitySystem);
        await world.addPlugin(RadialMenuPlugin);
        await world.addPlugin(SpaceportPlugin);

        const playerState = { ...createInitialPlayerState(), gameMode: 'ffa_mega' as const };
        const player = new Entity('player')
            .addComponent(PlayerShipSelector, undefined)
            .addComponent(PlayerStateComponent, playerState);
        world.entities.set('player', player);

        // 1) Landing while MegaSystemMap and RadialMenu are open hides both immediately
        // (even while spaceport.container.visible is still false during async authorizeLanding)
        // and releases domModalManager!
        megaMap.show();
        expect(megaMap.visible).toBeTrue();
        expect(domModalManager.hasOpenModal()).toBeTrue();

        const fakeSpaceport = {
            container: new PIXI.Container(),
            authorizeLanding: async () => new Promise(() => {}),
            show: () => new Promise(() => {}),
            setDeparturePosition: () => {},
            setOnLeave: () => {},
            setFrontierOwner: () => {},
            cancelLandingPresentation: () => {},
        };
        fakeSpaceport.container.visible = false;
        const planet = new Entity('planet-1')
            .addComponent(PlanetComponent, { id: 'nova:128', name: 'Earth' } as any)
            .addComponent(SpaceportComponent, fakeSpaceport as any);
        world.entities.set('planet-1', planet);

        const radial = world.resources.get(RadialMenuResource)!;
        radial.show(640, 360, 1280, 720);
        expect(radial.container.visible).toBeTrue();

        world.emitNow(LandEvent, { id: 'nova:128', uuid: 'planet-1' }, ['player']);
        expect(megaMap.visible).toBeFalse();
        // RadialGamepadSystem hides RadialMenu immediately when player ship is detached
        // even before spaceport.container.visible flips true (covers async auth & landingRecoveryDialog).
        world.step();
        expect(radial.container.visible).toBeFalse();
        expect(domModalManager.hasOpenModal()).toBeFalse();

        // 2) PlayerDeathComponent (pre-overlay explosion window) immediately hides BOTH MegaSystemMap & RadialMenu!
        world.entities.set('player', player);
        megaMap.show();
        radial.show(640, 360, 1280, 720);
        player.components.set(PlayerDeathComponent, {
            wreckPosition: [0, 0],
            visualFallbackAt: 1000,
        });
        world.step();
        expect(megaMap.visible).toBeFalse();
        expect(radial.container.visible).toBeFalse();
        expect(domModalManager.hasOpenModal()).toBeFalse();

        megaMap.dispose();
        await world.removePlugin(RadialMenuPlugin);
        await world.removePlugin(SpaceportPlugin);
    });

    it('enforces mutual modal blocking between MegaSystemMap ([M]) and Pixi pilot dialogs ([P]/[F3])', async () => {
        const stage = new PIXI.Container();
        const world = new World('modal-mutual-block-test');
        world.resources.set(Stage, stage);
        world.resources.set(ScreenSize, { x: 1280, y: 720 } as any);
        world.resources.set(RealmModeResource, 'ffa_mega');

        const megaMap = new MegaSystemMap();
        megaMap.attachTo(stage);
        world.resources.set(MegaSystemMapResource, megaMap);

        let shipInfoShowCount = 0;
        const shipInfoContainer = new PIXI.Container();
        shipInfoContainer.zIndex = STAGE_Z.MODALS;
        shipInfoContainer.visible = false;
        stage.addChild(shipInfoContainer);
        world.resources.set(ShipInfoResource, {
            container: shipInfoContainer,
            show: async () => {
                shipInfoShowCount++;
                shipInfoContainer.visible = true;
            },
        } as any);

        world.addSystem(MegaSystemMapControlSystem);
        world.addSystem(ShipInfoSystem);

        const player = new Entity('player')
            .addComponent(PlayerShipSelector, undefined)
            .addComponent(PlayerStateComponent, { ...createInitialPlayerState(), gameMode: 'ffa_mega' });
        world.entities.set('player', player);

        // Open ShipInfo ([P]) -> pressing [M] must NOT open MegaSystemMap underneath it
        shipInfoContainer.visible = true;
        world.emitNow(EcsControlEvent, [{ action: 'map', state: 'start' }]);
        expect(megaMap.visible).toBeFalse();
        shipInfoContainer.visible = false;

        // Open MegaSystemMap ([M]) -> pressing [P] must NOT open ShipInfo over it
        world.emitNow(EcsControlEvent, [{ action: 'map', state: 'start' }]);
        expect(megaMap.visible).toBeTrue();
        world.emitNow(EcsControlEvent, [{ action: 'properties', state: 'start' }]);
        await Promise.resolve();
        expect(shipInfoShowCount).toBe(0);

        // Pressing [M] again closes MegaSystemMap cleanly
        world.emitNow(EcsControlEvent, [{ action: 'map', state: 'start' }]);
        expect(megaMap.visible).toBeFalse();
        expect(domModalManager.hasOpenModal()).toBeFalse();

        megaMap.dispose();
    });

    it('prevents MegaSystemMap backdrop dismissal clicks from leaking into FlightCursorSystem click-to-target', async () => {
        const dom = installFakeDom();
        try {
            const canvas = dom.document.createElement('canvas') as any;
            const stage = new PIXI.Container();
            const space = new PIXI.Container();
            stage.addChild(space);
            const world = new World('megamap-clickthrough-test');
            world.resources.set(Stage, stage);
            world.resources.set(Space, space);
            world.resources.set(ScreenSize, { x: 1280, y: 720 } as any);
            world.resources.set(PixiAppResource, { canvas } as any);

            const megaMap = new MegaSystemMap();
            megaMap.attachTo(stage);
            world.resources.set(MegaSystemMapResource, megaMap);

            await world.addPlugin(FlightCursorPlugin);

            const player = new Entity('player')
                .addComponent(PlayerShipSelector, undefined)
                .addComponent(TargetComponent, { target: undefined })
                .addComponent(PlanetTargetComponent, { target: undefined })
                .addComponent(MovementStateComponent, {
                    position: new Position(0, 0),
                    velocity: new Vector(0, 0),
                    rotation: new Angle(0),
                    accelerating: 0,
                    turning: 0,
                    turnBack: false,
                });
            const enemy = new Entity('enemy-1')
                .addComponent(ShipComponent, { id: 'nova:128' })
                .addComponent(MovementStateComponent, {
                    position: new Position(100, 100),
                    velocity: new Vector(0, 0),
                    rotation: new Angle(0),
                    accelerating: 0,
                    turning: 0,
                    turnBack: false,
                });
            world.entities.set('player', player);
            world.entities.set('enemy-1', enemy);

            megaMap.show();
            expect(megaMap.visible).toBeTrue();

            // Move pointer over canvas at enemy coordinates so pointerState.inWindow === true
            dom.window.dispatchEvent({
                type: 'pointermove',
                clientX: 100,
                clientY: 100,
                target: canvas,
            });

            // Simulate pointerdown on canvas at enemy coordinates while MegaSystemMap is open:
            // capture-phase FlightCursor listener runs BEFORE backdrop hides MegaSystemMap.
            dom.window.dispatchEvent({
                type: 'pointerdown',
                button: 0,
                clientX: 100,
                clientY: 100,
                target: canvas,
                defaultPrevented: false,
            });
            // Now MegaSystemMap backdrop closes synchronously on the same click:
            megaMap.hide();
            expect(megaMap.visible).toBeFalse();

            // Next tick runs FlightCursorSystem with MegaSystemMap closed: target must stay undefined!
            world.step();
            expect(player.components.get(TargetComponent)?.target).toBeUndefined();

            // Positive control: clicking the exact same coordinate when MegaSystemMap is closed DOES target enemy-1!
            dom.window.dispatchEvent({
                type: 'pointerdown',
                button: 0,
                clientX: 100,
                clientY: 100,
                target: canvas,
                defaultPrevented: false,
            });
            world.step();
            expect(player.components.get(TargetComponent)?.target).toBe('enemy-1');

            megaMap.dispose();
            await world.removePlugin(FlightCursorPlugin);
        } finally {
            dom.cleanup();
        }
    });

    it('restores ConquestHud victoryDialog immediately after hide() without waiting for a changed snapshot', () => {
        const dom = installFakeDom();
        try {
            const hud = new ConquestHudController();
            const victorySnapshot: ConquestHudSnapshot = {
                visible: true,
                ruleset: 'conquest',
                matchNumber: 2,
                playerFaction: 'federation',
                federationScore: 1000,
                auroranScore: 420,
                targetScore: 1000,
                federationPercent: 100,
                auroranPercent: 42,
                sectors: [
                    { systemId: 'nova:130', label: 'Sol', owner: 'federation', captureProgress: 1, contested: false, isCurrent: true, color: '#4672b0' },
                    { systemId: 'nova:129', label: 'Frontier', owner: 'federation', captureProgress: 1, contested: false, isCurrent: false, color: '#4672b0' },
                    { systemId: 'nova:315', label: 'Aurora', owner: 'auroran', captureProgress: -1, contested: false, isCurrent: false, color: '#9e2b27' },
                ],
                pilotTier: 3,
                pilotKills: 5,
                pilotCombatRating: 'Average Ability',
                pilotCredits: 250_000,
                pilotBounty: 15_000,
                pilotCargoUsed: 0,
                pilotCargoCapacity: 20,
                hullInsured: true,
                currentSystemLabel: 'Sol',
                victoryBanner: {
                    winner: 'federation',
                    isPlayerVictory: true,
                    title: 'FEDERATION VICTORY',
                    reason: 'Federation reached 1,000 war score',
                    resetInSec: 12,
                    federationScore: 1000,
                    auroranScore: 420,
                    topPilots: [],
                },
                federationRoster: [],
                auroranRoster: [],
                ffaLeaderboard: [],
                totalContenders: 0,
            };

            hud.update(victorySnapshot, 194, 1_000);
            const victory = dom.body.querySelector('[data-conquest-victory]')!;
            expect(victory.style.display).toBe('block');
            expect(victory.textContent).toContain('12s');

            // Opening a Pixi modal hides HUD; closing it must immediately restore victoryDialog with same snapshot!
            hud.hide();
            expect(victory.style.display).toBe('none');
            hud.update(victorySnapshot, 194, 1_020);
            expect(victory.style.display).toBe('block');

            hud.dispose();
        } finally {
            dom.cleanup();
        }
    });
});
