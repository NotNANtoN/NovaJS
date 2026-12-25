import 'jasmine';
import * as PIXI from 'pixi.js';
import { Entity } from 'nova_ecs/entity';
import { World } from 'nova_ecs/world';
import { Angle } from 'nova_ecs/datatypes/angle';
import { Position } from 'nova_ecs/datatypes/position';
import { Vector } from 'nova_ecs/datatypes/vector';
import { MovementPlugin, MovementStateComponent } from 'nova_ecs/plugins/movement_plugin';
import { TimePlugin, TimeResource } from 'nova_ecs/plugins/time_plugin';
import { getDefaultAnimation } from 'novadatainterface/Animation';
import { AnimationComponent } from '../nova_plugin/animation_plugin';
import { CloakStateComponent, CLOAKED_ALPHA } from '../nova_plugin/cloaking_plugin';
import { PlayerDeathComponent } from '../nova_plugin/death_plugin';
import { GameDataResource } from '../nova_plugin/game_data_resource';
import { ShieldComponent } from '../nova_plugin/health_plugin';
import { MEGA_STAR_CORONA_RADIUS, MEGA_STAR_RADIUS } from '../nova_plugin/mega_system_layout';
import { RealmModeResource } from '../nova_plugin/realm';
import { ShipComponent } from '../nova_plugin/ship_plugin';
import { Stat } from '../nova_plugin/stat';
import { AnimationGraphicComponent, AnimationGraphicPlugin } from './animation_graphic_plugin';
import {
    computeSolarHeatIntensity,
    SOLAR_HEAT_VISUAL_RADIUS,
    SolarHeatDisplayPlugin,
    SolarHeatDisplayResource,
    SolarHeatFilterHandle,
} from './solar_heat_display_plugin';
import { Space } from './space_resource';
import { Stage } from './stage_resource';

class StubSolarHeatFilter implements SolarHeatFilterHandle {
    lastSunDirX = 0;
    lastSunDirY = 0;
    lastHeat = 0;
    lastShielded = false;
    lastTimeSec = 0;
    updateCalls = 0;
    destroyed = false;

    update(sunDirX: number, sunDirY: number, heat: number, shielded: boolean, timeSec: number): void {
        this.lastSunDirX = sunDirX;
        this.lastSunDirY = sunDirY;
        this.lastHeat = heat;
        this.lastShielded = shielded;
        this.lastTimeSec = timeSec;
        this.updateCalls += 1;
    }

    destroy(): void {
        this.destroyed = true;
    }
}

describe('solar heat display VFX', () => {
    let world: World;
    let space: PIXI.Container;
    let createdFilters: StubSolarHeatFilter[];

    async function setupWorld(realmMode: 'ffa_mega' | 'story' = 'ffa_mega') {
        createdFilters = [];
        world = new World('solar-heat-test');
        const stage = new PIXI.Container();
        space = new PIXI.Container();
        stage.addChild(space);
        world.resources.set(Stage, stage);
        world.resources.set(Space, space);
        world.resources.set(RealmModeResource, realmMode);
        world.resources.set(TimeResource, { time: 1000, delta_ms: 16, delta_s: 0.016, frame: 0 });
        world.resources.set(GameDataResource, {
            data: {
                SpriteSheetFrames: { get: async () => ({ frames: {}, meta: { image: 'test.png' } }) },
            },
        } as never);
        world.addPlugin(TimePlugin);
        world.addPlugin(MovementPlugin);
        await world.addPlugin(AnimationGraphicPlugin);
        await world.addPlugin(SolarHeatDisplayPlugin);
        const state = world.resources.get(SolarHeatDisplayResource)!;
        state.createFilter = () => {
            const f = new StubSolarHeatFilter();
            createdFilters.push(f);
            return f as unknown as PIXI.Filter & SolarHeatFilterHandle;
        };
    }

    beforeEach(() => {
        spyOn(PIXI.Assets, 'load').and.callFake(async () => PIXI.Texture.WHITE);
    });

    it('computes a smooth 0..1 heat ramp between visual radius and star radius', () => {
        expect(computeSolarHeatIntensity(SOLAR_HEAT_VISUAL_RADIUS + 50)).toBe(0);
        expect(computeSolarHeatIntensity(SOLAR_HEAT_VISUAL_RADIUS)).toBe(0);
        const outerCorona = computeSolarHeatIntensity(MEGA_STAR_CORONA_RADIUS);
        const midCorona = computeSolarHeatIntensity((MEGA_STAR_CORONA_RADIUS + MEGA_STAR_RADIUS) * 0.5);
        expect(outerCorona).toBeGreaterThan(0.1);
        expect(midCorona).toBeGreaterThan(outerCorona);
        expect(computeSolarHeatIntensity(MEGA_STAR_RADIUS)).toBe(1);
        expect(computeSolarHeatIntensity(50)).toBe(1);
    });

    it('attaches rim filter with sunward direction, swaps filter cleanly on hull change, streams anti-sunward embers, and detaches on exit', async () => {
        await setupWorld('ffa_mega');

        const ship = new Entity('ship-1')
            .addComponent(ShipComponent, { id: 'nova:133' })
            .addComponent(AnimationComponent, { ...getDefaultAnimation(), id: 'nova:133' })
            .addComponent(MovementStateComponent, {
                position: new Position(260, 0),
                velocity: new Vector(0, 0),
                rotation: new Angle(0),
                accelerating: 0,
                turning: 0,
                turnBack: false,
            })
            .addComponent(ShieldComponent, new Stat({ current: 80, max: 100, min: 0, recharge: 0 }));

        world.entities.set('ship-1', ship);
        world.step();

        const state = world.resources.get(SolarHeatDisplayResource)!;
        const firstGraphic = ship.components.get(AnimationGraphicComponent)!;
        expect(state.activeShipCount).toBe(1);
        expect(createdFilters.length).toBe(1);
        const firstFilter = createdFilters[0]!;
        expect(firstGraphic.container.filters).toContain(firstFilter as unknown as PIXI.Filter);
        // Ship sits at (+260, 0), so sunDir toward (0, 0) is (-1, 0)
        expect(firstFilter.lastSunDirX).toBeCloseTo(-1, 5);
        expect(firstFilter.lastSunDirY).toBeCloseTo(0, 5);
        expect(firstFilter.lastShielded).toBeTrue();
        expect(firstFilter.lastHeat).toBeCloseTo(computeSolarHeatIntensity(260), 5);

        // Swap hull in-place while heated; old filter must be destroyed and new graphic receives a fresh filter
        ship.components.set(AnimationComponent, { ...getDefaultAnimation(), id: 'nova:128' });
        world.step();
        for (let i = 0; i < 10; i++) await Promise.resolve();
        world.step();

        const swappedGraphic = ship.components.get(AnimationGraphicComponent)!;
        expect(swappedGraphic).not.toBe(firstGraphic);
        expect(firstFilter.destroyed).toBeTrue();
        expect(createdFilters.length).toBe(2);
        const secondFilter = createdFilters[1]!;
        expect(swappedGraphic.container.filters).toContain(secondFilter as unknown as PIXI.Filter);

        // Drop shields and step several frames to spawn fiery flame streaks, scorched smoke, and embers blowing away from (0, 0)
        ship.components.get(ShieldComponent)!.current = 0;
        const time = world.resources.get(TimeResource)!;
        for (let i = 0; i < 20; i++) {
            time.time += 16;
            time.delta_s = 0.016;
            world.step();
        }
        expect(secondFilter.lastShielded).toBeFalse();
        expect(state.wasDrawn).toBeTrue();
        expect(state.smokeWasDrawn).toBeTrue();
        expect(state.flames.length).toBeGreaterThan(0);
        expect(state.smoke.length).toBeGreaterThan(0);
        expect(state.embers.length).toBeGreaterThan(0);
        // Ship sits at (+260, 0), so anti-sunward solar wind blows toward +X
        for (const flame of state.flames) {
            expect(flame.vx).toBeGreaterThan(0);
        }
        for (const puff of state.smoke) {
            expect(puff.vx).toBeGreaterThan(0);
        }
        for (const ember of state.embers) {
            expect(ember.vx).toBeGreaterThan(0);
        }

        // Flying outside the solar heating radius detaches and destroys the filter cleanly
        ship.components.get(MovementStateComponent)!.position = new Position(1450, 0);
        for (let i = 0; i < 60; i++) {
            time.time += 32;
            time.delta_s = 0.032;
            world.step();
        }
        expect(state.activeShipCount).toBe(0);
        expect(state.flames.length).toBe(0);
        expect(state.smoke.length).toBe(0);
        expect(state.embers.length).toBe(0);
        expect(state.wasDrawn).toBeFalse();
        expect(state.smokeWasDrawn).toBeFalse();
        expect(secondFilter.destroyed).toBeTrue();
        expect(swappedGraphic.container.filters).toBeNull();
    });

    it('ignores fully cloaked enemies, dead ships, and non-ffa_mega worlds', async () => {
        await setupWorld('ffa_mega');

        // Fully cloaked remote/NPC ship near the star must stay hidden (no shield arc or embers!)
        const cloakedShip = new Entity('ship-cloaked')
            .addComponent(ShipComponent, { id: 'nova:128' })
            .addComponent(AnimationComponent, getDefaultAnimation())
            .addComponent(CloakStateComponent, {
                cloaked: true,
                alpha: CLOAKED_ALPHA,
                transitionStartedAt: 0,
            })
            .addComponent(MovementStateComponent, {
                position: new Position(220, 0),
                velocity: new Vector(0, 0),
                rotation: new Angle(0),
                accelerating: 0,
                turning: 0,
                turnBack: false,
            })
            .addComponent(ShieldComponent, new Stat({ current: 100, max: 100, min: 0, recharge: 0 }));

        const deadShip = new Entity('ship-dead')
            .addComponent(ShipComponent, { id: 'nova:128' })
            .addComponent(AnimationComponent, getDefaultAnimation())
            .addComponent(MovementStateComponent, {
                position: new Position(-220, 0),
                velocity: new Vector(0, 0),
                rotation: new Angle(0),
                accelerating: 0,
                turning: 0,
                turnBack: false,
            })
            .addComponent(PlayerDeathComponent, {
                outcome: 'escaped',
                wreckPosition: [-220, 0],
                visualFallbackAt: 9999,
                respawnAt: 5000,
            });

        world.entities.set('ship-cloaked', cloakedShip);
        world.entities.set('ship-dead', deadShip);
        world.step();

        const state = world.resources.get(SolarHeatDisplayResource)!;
        expect(state.activeShipCount).toBe(0);
        expect(state.wasDrawn).toBeFalse();
        expect(createdFilters.length).toBe(0);

        await world.removePlugin(SolarHeatDisplayPlugin);
        expect(world.resources.has(SolarHeatDisplayResource)).toBeFalse();

        // Story mode should never activate solar heating VFX near (0, 0)
        await setupWorld('story');
        const storyShip = new Entity('story-ship')
            .addComponent(ShipComponent, { id: 'nova:128' })
            .addComponent(AnimationComponent, getDefaultAnimation())
            .addComponent(MovementStateComponent, {
                position: new Position(200, 0),
                velocity: new Vector(0, 0),
                rotation: new Angle(0),
                accelerating: 0,
                turning: 0,
                turnBack: false,
            });
        world.entities.set('story-ship', storyShip);
        world.step();
        expect(world.resources.get(SolarHeatDisplayResource)!.activeShipCount).toBe(0);
    });
});
