import 'jasmine';
import { Entity } from 'nova_ecs/entity';
import { World } from 'nova_ecs/world';
import { SmallMap, SmallMapControlSystem, SmallMapResource } from './small_map_plugin';
import { EcsControlEvent } from '../nova_plugin/controls_plugin';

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
});
