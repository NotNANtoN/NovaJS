import 'jasmine';
import * as PIXI from 'pixi.js';
import { Angle } from 'nova_ecs/datatypes/angle';
import { Position } from 'nova_ecs/datatypes/position';
import { Vector } from 'nova_ecs/datatypes/vector';
import { Entity } from 'nova_ecs/entity';
import { MovementStateComponent } from 'nova_ecs/plugins/movement_plugin';
import { TimePlugin, TimeResource } from 'nova_ecs/plugins/time_plugin';
import { World } from 'nova_ecs/world';
import { OreComponent } from '../nova_plugin/asteroid_plugin';
import { CONQUEST_SOL_PLANET, CONQUEST_SOL_SYSTEM } from '../nova_plugin/conquest_config';
import { PlanetComponent } from '../nova_plugin/planet_plugin';
import { PlayerShipSelector } from '../nova_plugin/player_ship_plugin';
import { createInitialPlayerState, PlayerStateComponent } from '../nova_plugin/player_state';
import { SystemIdResource } from '../nova_plugin/system_id_resource';
import { AnimationGraphic } from './animation_graphic';
import { AnimationGraphicComponent } from './animation_graphic_plugin';
import { OreDisplayPlugin, oreVisualSpec } from './ore_display_plugin';
import { PlanetaryHarvestDisplayPlugin } from './planetary_harvest_display_plugin';
import { Space } from './space_resource';
import { Stage } from './stage_resource';

function makeMockGraphic(): AnimationGraphic {
    const container = new PIXI.Container();
    const sprite = new PIXI.Sprite();
    container.addChild(sprite);
    return {
        container,
        sprites: new Map([['baseImage', { pixiSprite: sprite }]]),
        managed: { disposed: false },
        built: true,
    } as unknown as AnimationGraphic;
}

describe('OreDisplayPlugin & PlanetaryHarvestDisplayPlugin', () => {
    it('assigns distinct tints, scales, halos, shimmers, and sparkle rings across all 4 rarity tiers', () => {
        const common = oreVisualSpec('Water Ice', 'common');
        const industrial = oreVisualSpec('Refined Metal', 'industrial');
        const rare = oreVisualSpec('Rare Crystals', 'rare');
        const jackpot = oreVisualSpec('Salvage Core', 'jackpot');

        expect(common.hasGlow).toBeFalse();
        expect(common.hasShimmer).toBeFalse();
        expect(common.hasSparkleRing).toBeFalse();
        expect(common.scale).toBeLessThan(industrial.scale);

        expect(industrial.hasGlow).toBeTrue();
        expect(industrial.hasShimmer).toBeFalse();
        expect(industrial.hasSparkleRing).toBeFalse();

        expect(rare.hasGlow).toBeTrue();
        expect(rare.hasShimmer).toBeTrue();
        expect(rare.hasSparkleRing).toBeFalse();
        expect(rare.scale).toBeGreaterThan(industrial.scale);

        expect(jackpot.hasGlow).toBeTrue();
        expect(jackpot.hasShimmer).toBeTrue();
        expect(jackpot.hasSparkleRing).toBeTrue();
        expect(jackpot.scale).toBeGreaterThan(rare.scale);

        // Distinct tints across tiers
        expect(new Set([common.tint, industrial.tint, rare.tint, jackpot.tint]).size).toBe(4);
    });

    it('attaches visual layers once (zero per-frame allocations), rebuilds on container replacement, and disposes cleanly on DeleteEvent', () => {
        const world = new World('ore-display-test');
        world.addPlugin(TimePlugin);
        world.addPlugin(OreDisplayPlugin);

        const time = world.resources.get(TimeResource)!;
        time.time = 1_000;

        const graphic = makeMockGraphic();
        const oreEntity = new Entity('ore-jackpot')
            .addComponent(OreComponent, {
                asteroidId: 'nova:140',
                commodity: 'Salvage Core',
                tons: 3,
                spin: 0.4,
                rarity: 'jackpot',
            })
            .addComponent(AnimationGraphicComponent, graphic);
        world.entities.set('ore-jackpot', oreEntity);

        world.step();
        // Base sprite + halo + shimmer + sparkle ring = 4 children
        expect(graphic.container.children.length).toBe(4);
        const halo = graphic.container.children[0] as PIXI.Graphics;
        const ring = graphic.container.children[3] as PIXI.Graphics;
        const initialRingRot = ring.rotation;

        // Stepping again does NOT allocate additional children and animates rotation
        time.time = 1_500;
        world.step();
        expect(graphic.container.children.length).toBe(4);
        expect(ring.rotation).not.toBe(initialRingRot);
        expect(halo.destroyed).toBeFalse();

        // Replacing AnimationGraphic with a new container disposes old graphics and rebuilds on the new container
        const replacementGraphic = makeMockGraphic();
        oreEntity.components.set(AnimationGraphicComponent, replacementGraphic);
        world.step();
        expect(halo.destroyed).toBeTrue();
        expect(replacementGraphic.container.children.length).toBe(4);
        const replacementHalo = replacementGraphic.container.children[0] as PIXI.Graphics;

        // Deleting entity cleanly disposes attached graphics
        world.entities.delete('ore-jackpot');
        world.step();
        expect(replacementHalo.destroyed).toBeTrue();
    });

    it('hides the PlanetaryHarvestDisplayPlugin prompt HUD immediately when the player ship is removed on landing', () => {
        const world = new World('harvest-hud-test');
        const stage = new PIXI.Container();
        const space = new PIXI.Container();
        stage.addChild(space);
        world.resources.set(Stage, stage);
        world.resources.set(Space, space);
        world.resources.set(SystemIdResource, CONQUEST_SOL_SYSTEM);
        world.addPlugin(TimePlugin);
        world.addPlugin(PlanetaryHarvestDisplayPlugin);

        const earth = new Entity('planet-earth')
            .addComponent(PlanetComponent, { id: CONQUEST_SOL_PLANET, name: 'Earth', canLand: true, inhabited: true })
            .addComponent(MovementStateComponent, {
                position: new Position(0, 0),
                velocity: new Vector(0, 0),
                rotation: new Angle(0),
                accelerating: 0,
                turning: 0,
                turnBack: false,
            });
        world.entities.set('planet-earth', earth);

        const state = createInitialPlayerState();
        state.gameMode = 'conquest';
        state.cargoCapacity = 10;
        const player = new Entity('player')
            .addComponent(PlayerShipSelector, undefined)
            .addComponent(PlayerStateComponent, state)
            .addComponent(MovementStateComponent, {
                position: new Position(120, 0),
                velocity: new Vector(0, 0),
                rotation: new Angle(0),
                accelerating: 0,
                turning: 0,
                turnBack: false,
            });
        world.entities.set('player', player);

        world.step();
        const hudPrompt = stage.children.find(c => c.label === 'PlanetaryHarvestPrompt');
        expect(hudPrompt).toBeDefined();
        expect(hudPrompt!.visible).toBeTrue();

        // Landing removes the player ship entity from the world -> HUD prompt MUST hide immediately!
        world.entities.delete('player');
        world.step();
        expect(hudPrompt!.visible).toBeFalse();
    });
});
