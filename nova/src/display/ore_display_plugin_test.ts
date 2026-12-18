import 'jasmine';
import * as PIXI from 'pixi.js';
import { Entity } from 'nova_ecs/entity';
import { TimePlugin, TimeResource } from 'nova_ecs/plugins/time_plugin';
import { World } from 'nova_ecs/world';
import { OreComponent } from '../nova_plugin/asteroid_plugin';
import { AnimationGraphic } from './animation_graphic';
import { AnimationGraphicComponent } from './animation_graphic_plugin';
import { OreDisplayPlugin, oreVisualSpec } from './ore_display_plugin';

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

describe('OreDisplayPlugin — Tiered Floating Cargo Visuals', () => {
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

    it('attaches visual layers once (zero per-frame allocations), animates them, and disposes cleanly on DeleteEvent', () => {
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

        // Deleting entity cleanly disposes attached graphics
        world.entities.delete('ore-jackpot');
        world.step();
        expect(halo.destroyed).toBeTrue();
        expect(ring.destroyed).toBeTrue();
    });
});
