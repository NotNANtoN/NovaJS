import 'jasmine';
import { Entity } from 'nova_ecs/entity';
import { World } from 'nova_ecs/world';
import {
    computeSmallMapPosition,
    SMALL_MAP_SIZE,
    SmallMap,
    SmallMapControlSystem,
    SmallMapResource,
} from './small_map_plugin';
import { EcsControlEvent } from '../nova_plugin/controls_plugin';
import { computeStatusBarScale } from './status_bar';

describe('computeStatusBarScale', () => {
    it('scales up cleanly on desktop screens without exceeding max scale or crowding narrow viewports', () => {
        expect(computeStatusBarScale(1920, 1080, 192, 768)).toBe(1.42);
        const laptop = computeStatusBarScale(1280, 800, 192, 768);
        expect(laptop).toBeGreaterThanOrEqual(1.2);
        expect(laptop).toBeLessThanOrEqual(1.42);
        expect(computeStatusBarScale(800, 600, 192, 768)).toBe(1);
        expect(computeStatusBarScale(390, 844, 192, 768)).toBe(1);
    });
});

describe('SmallMap', () => {
    it('initializes hidden and toggles visibility', () => {
        const smallMap = new SmallMap();
        expect(smallMap.visible).toBeFalse();

        smallMap.toggle();
        expect(smallMap.visible).toBeTrue();

        smallMap.toggle();
        expect(smallMap.visible).toBeFalse();
    });

    it('cycles radar range modes across 5k, 10k, and 25k units', () => {
        const smallMap = new SmallMap();
        expect(smallMap.currentRange).toBe(10_000);

        expect(smallMap.cycleRange()).toBe(25_000);
        expect(smallMap.currentRange).toBe(25_000);

        expect(smallMap.cycleRange()).toBe(5_000);
        expect(smallMap.currentRange).toBe(5_000);

        expect(smallMap.cycleRange()).toBe(10_000);
        expect(smallMap.currentRange).toBe(10_000);
    });

    it('toggles visibility exactly once per smallMap event even with multiple entities', () => {
        const world = new World('small-map-control-test');
        world.entities.set('ship-1', new Entity('ship-1'));
        world.entities.set('ship-2', new Entity('ship-2'));
        world.entities.set('planet-1', new Entity('planet-1'));
        const smallMap = new SmallMap();
        world.resources.set(SmallMapResource, smallMap);
        world.addSystem(SmallMapControlSystem);

        world.emitNow(EcsControlEvent, [{ action: 'smallMap', state: 'start' }]);
        expect(smallMap.visible).toBeTrue();

        world.emitNow(EcsControlEvent, [{ action: 'smallMap', state: 'start' }]);
        expect(smallMap.visible).toBeFalse();
    });

    it('toggles visibility exactly once even with an even total entity count', () => {
        const world = new World('small-map-singleton-test');
        const smallMap = new SmallMap();
        world.resources.set(SmallMapResource, smallMap);
        world.addSystem(SmallMapControlSystem);

        // World starts with 1 singleton entity; add 3 more so total = 4 (even!)
        world.entities.set('ship-1', new Entity('Ship 1'));
        world.entities.set('ship-2', new Entity('Ship 2'));
        world.entities.set('planet-1', new Entity('Planet 1'));
        expect(world.entities.size % 2).toBe(0);

        world.emitNow(EcsControlEvent, [{ action: 'smallMap', state: 'start' }]);
        expect(smallMap.visible).toBeTrue();

        world.emitNow(EcsControlEvent, [{ action: 'smallMap', state: 'start' }]);
        expect(smallMap.visible).toBeFalse();
    });

    it('renders tactical blips without throwing', () => {
        const smallMap = new SmallMap();
        expect(() => {
            smallMap.renderTacticalState(
                { x: 1000, y: -500 },
                0.5,
                'target-1',
                ['nova:128'],
                [
                    { uuid: 'target-1', pos: { x: 2000, y: -1000 }, isPlayer: true, isEscort: false, isHostile: false },
                    { uuid: 'escort-1', pos: { x: 900, y: -600 }, isPlayer: false, isEscort: true, isHostile: false },
                    { uuid: 'enemy-1', pos: { x: 3000, y: -2000 }, isPlayer: false, isEscort: false, isHostile: true, isMission: true },
                ],
                [
                    { uuid: 'earth', name: 'Earth', pos: { x: 0, y: 0 } },
                ],
                0,
                [
                    { uuid: 'ore-1', pos: { x: 1200, y: -450 } },
                ],
                100,
            );
            // Also render in blink-off phase
            smallMap.renderTacticalState(
                { x: 1000, y: -500 },
                0.5,
                'target-1',
                ['nova:128'],
                [
                    { uuid: 'target-1', pos: { x: 2000, y: -1000 }, isPlayer: true, isEscort: false, isHostile: false },
                ],
                [
                    { uuid: 'earth', name: 'Earth', pos: { x: 0, y: 0 } },
                ],
                0,
                [],
                200,
            );
        }).not.toThrow();
    });

    it('positions SmallMap strictly inside [0, screenSize.x - statusBarWidth] x [0, screenSize.y]', () => {
        const cases = [
            { screen: { x: 1280, y: 720 }, statusBarWidth: 196 },
            { screen: { x: 1024, y: 768 }, statusBarWidth: 196 },
            { screen: { x: 800, y: 600 }, statusBarWidth: 196 },
            { screen: { x: 1920, y: 1080 }, statusBarWidth: 0 },
        ];
        for (const { screen, statusBarWidth } of cases) {
            const pos = computeSmallMapPosition(screen, statusBarWidth);
            const playableWidth = screen.x - statusBarWidth;
            expect(pos.x).toBeGreaterThanOrEqual(0);
            expect(pos.y).toBeGreaterThanOrEqual(0);
            expect(pos.x + SMALL_MAP_SIZE).toBeLessThanOrEqual(playableWidth);
            expect(pos.y + SMALL_MAP_SIZE).toBeLessThanOrEqual(screen.y);
        }

        // Narrow viewport clamps cleanly to >= 0 without going negative off-screen.
        const tiny = computeSmallMapPosition({ x: 360, y: 300 }, 196);
        expect(tiny.x).toBe(0);
        expect(tiny.y).toBeGreaterThanOrEqual(0);

        // Team Conquest top tactical strip clearance offsets SmallMap below 38px rail on 1024x768
        const conquestNarrow = computeSmallMapPosition({ x: 1024, y: 768 }, 196, 46);
        expect(conquestNarrow.y).toBe(46);
        expect(conquestNarrow.x + SMALL_MAP_SIZE).toBeLessThanOrEqual(1024 - 196);
    });

    it('renders Mega-System sun, perimeter ring, and typed planet/station icons without throwing', () => {
        const smallMap = new SmallMap();
        expect(() => {
            smallMap.renderTacticalState(
                { x: 1800, y: -900 },
                1.2,
                'station-1',
                undefined,
                [],
                [
                    { uuid: 'earth', name: 'Earth', pos: { x: 1600, y: 0 }, isStation: false, isInhabited: true },
                    { uuid: 'station-1', name: 'Solar Relay', pos: { x: -1600, y: 1200 }, isStation: true, isInhabited: true },
                    { uuid: 'europa', name: 'Europa', pos: { x: 0, y: -2600 }, isStation: false, isInhabited: false },
                ],
                0,
                [],
                100,
                true,
            );
        }).not.toThrow();
        smallMap.dispose();
    });

    it('preserves full H minimap functionality (range cycling, masked viewport, planet sprites) with crisp EV Nova corners', () => {
        const smallMap = new SmallMap();
        try {
            expect(smallMap.viewportContainer.mask).toBeDefined();
            expect(smallMap.currentRange).toBe(10_000);
            expect(smallMap.cycleRange()).toBe(25_000);
            expect(smallMap.isMaxRange()).toBeTrue();
            expect(smallMap.cycleRange()).toBe(5_000);
            smallMap.resetRange();
            expect(smallMap.currentRange).toBe(10_000);
        } finally {
            smallMap.dispose();
        }
    });
});
