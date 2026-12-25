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
import { getOre3DMesh } from './ore_3d_mesh';
import {
    ORE_3D_FRAME_COUNT,
    ore3DFrameIndex,
    OreDisplayPlugin,
    OreShapeKind,
    oreVisualSpec,
    shouldOptimisticallyCollectOre,
} from './ore_display_plugin';
import { CommStatusBarResource, CommStatusBarState } from './comm_status_bar_plugin';
import { PlanetaryHarvestDisplayPlugin } from './planetary_harvest_display_plugin';
import { Space } from './space_resource';
import { Stage } from './stage_resource';

function makeMockGraphic(): { graphic: AnimationGraphic; baseSprite: PIXI.Sprite } {
    const container = new PIXI.Container();
    const baseSprite = new PIXI.Sprite();
    baseSprite.label = 'RetailAsteroidSprite';
    container.addChild(baseSprite);
    const graphic = {
        container,
        sprites: new Map([['baseImage', { pixiSprite: baseSprite }]]),
        managed: { disposed: false },
        built: true,
    } as unknown as AnimationGraphic;
    return { graphic, baseSprite };
}

describe('OreDisplayPlugin & PlanetaryHarvestDisplayPlugin', () => {
    it('maps commodities cleanly to all 6 distinct 3D shape archetypes with compact display sizes and understated glints', () => {
        const waterIce = oreVisualSpec('Water Ice', 'common');
        const silicates = oreVisualSpec('Silicates', 'common');
        const refinedMetal = oreVisualSpec('Refined Metal', 'industrial');
        const fuelIsotopes = oreVisualSpec('Fuel Isotopes', 'industrial');
        const rareCrystals = oreVisualSpec('Rare Crystals', 'rare');
        const quantumDust = oreVisualSpec('Quantum Dust', 'rare');
        const exoticMinerals = oreVisualSpec('Exotic Minerals', 'rare');
        const salvageCore = oreVisualSpec('Salvage Core', 'jackpot');

        expect(waterIce.shape).toBe('ice_shard');
        expect(silicates.shape).toBe('ore_nugget');
        expect(refinedMetal.shape).toBe('alloy_crate');
        expect(fuelIsotopes.shape).toBe('fuel_cell');
        expect(rareCrystals.shape).toBe('crystal_cluster');
        expect(quantumDust.shape).toBe('crystal_cluster');
        expect(exoticMinerals.shape).toBe('crystal_cluster');
        expect(salvageCore.shape).toBe('salvage_core');

        const allShapes = new Set<OreShapeKind>([
            waterIce.shape,
            silicates.shape,
            refinedMetal.shape,
            fuelIsotopes.shape,
            rareCrystals.shape,
            salvageCore.shape,
        ]);
        expect(allShapes.size).toBe(6);

        // Compact 13-19px world sizes ascending cleanly by rarity tier
        expect(waterIce.displaySize).toBe(13);
        expect(silicates.displaySize).toBe(13);
        expect(refinedMetal.displaySize).toBe(15);
        expect(fuelIsotopes.displaySize).toBe(15);
        expect(rareCrystals.displaySize).toBe(17);
        expect(salvageCore.displaySize).toBe(19);

        // Common & industrial have zero glow/halo; rare & jackpot have compact subtle glint only (alpha <= 0.28, no giant ring)
        for (const plain of [waterIce, silicates, refinedMetal, fuelIsotopes]) {
            expect(plain.hasGlow).toBeFalse();
            expect(plain.hasShimmer).toBeFalse();
            expect(plain.hasSparkleRing).toBeFalse();
            expect(plain.haloRadius).toBe(0);
        }
        for (const special of [rareCrystals, quantumDust, exoticMinerals, salvageCore]) {
            expect(special.hasGlow).toBeTrue();
            expect(special.hasSparkleRing).toBeFalse();
            expect(special.maxGlowAlpha).toBeLessThanOrEqual(0.28);
            expect(special.haloRadius).toBeLessThanOrEqual(special.displaySize * 0.65);
        }

        // Distinct rare crystal palettes across cyan / emerald / amethyst
        expect(new Set([rareCrystals.primaryColor, exoticMinerals.primaryColor, quantumDust.primaryColor]).size).toBe(3);
    });

    it('triggers optimistic local ore pickup only on valid hull contact past scatter delay with free cargo space', () => {
        // Past scatter delay, Arena mode, free space, touching hull (+6u cushion)
        expect(shouldOptimisticallyCollectOre({
            distance: 26,
            pickupRadius: 22,
            freeSpace: 5,
            isArena: true,
            hasEnabledScoop: false,
            spawnedAt: 1_000,
            nowMs: 2_500,
        })).toBeTrue();

        // Too early (still in scatter burst)
        expect(shouldOptimisticallyCollectOre({
            distance: 10,
            pickupRadius: 22,
            freeSpace: 5,
            isArena: true,
            hasEnabledScoop: false,
            spawnedAt: 1_000,
            nowMs: 1_050,
        })).toBeFalse();

        // Hold full -> never hide optimistically
        expect(shouldOptimisticallyCollectOre({
            distance: 10,
            pickupRadius: 22,
            freeSpace: 0,
            isArena: true,
            hasEnabledScoop: false,
            nowMs: 2_500,
        })).toBeFalse();

        // Story mode requires enabled Cargo Scoop
        expect(shouldOptimisticallyCollectOre({
            distance: 10,
            pickupRadius: 22,
            freeSpace: 5,
            isArena: false,
            hasEnabledScoop: false,
            nowMs: 2_500,
        })).toBeFalse();
        expect(shouldOptimisticallyCollectOre({
            distance: 10,
            pickupRadius: 22,
            freeSpace: 5,
            isArena: false,
            hasEnabledScoop: true,
            nowMs: 2_500,
        })).toBeTrue();
    });

    it('replaces oversized retail asteroid sprite with a compact 3D collectible sprite, keeps glow subtle, and disposes cleanly on DeleteEvent', () => {
        const world = new World('ore-display-test');
        world.addPlugin(TimePlugin);
        world.addPlugin(OreDisplayPlugin);

        const time = world.resources.get(TimeResource)!;
        time.fixedDelta_ms = 500;
        time.time = 1_000;

        const { graphic, baseSprite } = makeMockGraphic();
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
        // Original retail asteroid sprite MUST be hidden
        expect(baseSprite.visible).toBeFalse();
        // Base (hidden) + subtle glint + 3D body + compact specular shimmer = 4 children
        expect(graphic.container.children.length).toBe(4);
        const glint = graphic.container.children.find(c => c.label === 'OreGlint:jackpot') as PIXI.Graphics;
        const body = graphic.container.children.find(c => c.label.includes('salvage_core'))!;
        const shimmer = graphic.container.children.find(c => c.label === 'OreSpecularGlint:jackpot') as PIXI.Graphics;
        expect(glint).toBeDefined();
        expect(body).toBeDefined();
        expect(shimmer).toBeDefined();
        expect(glint.alpha).toBeLessThanOrEqual(0.28);
        expect(shimmer.alpha).toBeLessThanOrEqual(0.28);

        const initialShimmerRot = shimmer.rotation;

        // Stepping again does NOT allocate additional children and animates gently within alpha cap
        time.time = 1_500;
        world.step();
        expect(graphic.container.children.length).toBe(4);
        expect(shimmer.rotation).not.toBe(initialShimmerRot);
        expect(glint.alpha).toBeLessThanOrEqual(0.28);
        expect(glint.destroyed).toBeFalse();
        expect(body.destroyed).toBeFalse();

        // Common pickup creates ONLY the compact 3D body (zero glow/glint children)
        const { graphic: commonGraphic, baseSprite: commonBase } = makeMockGraphic();
        world.entities.set('ore-common', new Entity('ore-common')
            .addComponent(OreComponent, {
                asteroidId: 'nova:140',
                commodity: 'Water Ice',
                tons: 2,
                spin: 0.2,
                rarity: 'common',
            })
            .addComponent(AnimationGraphicComponent, commonGraphic));
        world.step();
        expect(commonBase.visible).toBeFalse();
        // Hidden base sprite + 1 compact ice_shard body = 2 children (zero glow!)
        expect(commonGraphic.container.children.length).toBe(2);
        expect(commonGraphic.container.children.some(c => c.label.includes('ice_shard'))).toBeTrue();

        // Replacing AnimationGraphic with a new container disposes old graphics and rebuilds cleanly
        const { graphic: replacementGraphic, baseSprite: replacementBase } = makeMockGraphic();
        oreEntity.components.set(AnimationGraphicComponent, replacementGraphic);
        world.step();
        expect(glint.destroyed).toBeTrue();
        expect(body.destroyed).toBeTrue();
        expect(replacementBase.visible).toBeFalse();
        expect(replacementGraphic.container.children.length).toBe(4);
        const replacementGlint = replacementGraphic.container.children
            .find(c => c.label === 'OreGlint:jackpot') as PIXI.Graphics;

        // Deleting entity cleanly disposes attached graphics
        world.entities.delete('ore-jackpot');
        world.step();
        expect(replacementGlint.destroyed).toBeTrue();
    });

    it('hides late async retail sprites attached to graphic.container after tick 1 while keeping the 3D sprite visible', () => {
        const world = new World('ore-display-late-sprite-test');
        world.addPlugin(TimePlugin);
        world.addPlugin(OreDisplayPlugin);

        const time = world.resources.get(TimeResource)!;
        time.time = 500;

        // Tick 1: AnimationGraphic exists before async retail sprites finish loading
        const container = new PIXI.Container();
        const sprites = new Map<string, { pixiSprite: PIXI.Sprite }>();
        const graphic = {
            container,
            sprites,
            managed: { disposed: false },
            built: false,
        } as unknown as AnimationGraphic;

        const oreEntity = new Entity('ore-late')
            .addComponent(OreComponent, {
                asteroidId: 'nova:140',
                commodity: 'Rare Crystals',
                tons: 2,
                spin: 0.3,
                rarity: 'rare',
            })
            .addComponent(AnimationGraphicComponent, graphic);
        world.entities.set('ore-late', oreEntity);

        world.step();
        const body = container.children.find(c => c.label.includes('crystal_cluster'))!;
        expect(body).toBeDefined();
        expect(body.visible).toBeTrue();

        // Tick 2: async retail asteroid sprite arrives late into container & sprites map
        const lateRetailSprite = new PIXI.Sprite();
        lateRetailSprite.label = 'LateAsyncRetailAsteroid';
        lateRetailSprite.visible = true;
        container.addChild(lateRetailSprite);
        sprites.set('baseImage', { pixiSprite: lateRetailSprite });

        time.time = 600;
        world.step();

        expect(lateRetailSprite.visible).toBeFalse();
        expect(body.visible).toBeTrue();
    });

    it('routes the PlanetaryHarvestDisplayPlugin prompt to CommStatusBar and clears immediately when the player ship is removed on landing', () => {
        const world = new World('harvest-hud-test');
        const stage = new PIXI.Container();
        const space = new PIXI.Container();
        stage.addChild(space);
        const commBar = new CommStatusBarState();
        world.resources.set(Stage, stage);
        world.resources.set(Space, space);
        world.resources.set(CommStatusBarResource, commBar);
        world.resources.set(SystemIdResource, CONQUEST_SOL_SYSTEM);
        world.addPlugin(TimePlugin);
        world.addPlugin(PlanetaryHarvestDisplayPlugin);

        const earth = new Entity('planet-earth')
            .addComponent(PlanetComponent, { id: CONQUEST_SOL_PLANET, name: 'Luna', canLand: true, inhabited: false, flags: 0x0021 })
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
        expect(stage.children.find(c => c.label === 'PlanetaryHarvestPrompt')).toBeUndefined();
        const active = commBar.resolve(0);
        expect(active?.priority).toBe('harvest');
        expect(active?.text).toContain('Luna');

        // Landing removes the player ship entity from the world -> CommStatusBar harvest slot MUST clear immediately!
        world.entities.delete('player');
        world.step();
        expect(commBar.resolve(0)).toBeUndefined();
    });

    it('builds valid 3D meshes for all 6 collectible shapes and continuously advances 3D rotation over time', () => {
        const shapes: readonly OreShapeKind[] = [
            'ice_shard',
            'ore_nugget',
            'alloy_crate',
            'fuel_cell',
            'crystal_cluster',
            'salvage_core',
        ];
        for (const shape of shapes) {
            const mesh = getOre3DMesh(shape);
            expect(mesh.vertices.length).toBeGreaterThanOrEqual(8);
            expect(mesh.faces.length).toBeGreaterThanOrEqual(12);
            for (const face of mesh.faces) {
                expect(face.indices.length).toBeGreaterThanOrEqual(3);
                for (const idx of face.indices) {
                    expect(idx).toBeGreaterThanOrEqual(0);
                    expect(idx).toBeLessThan(mesh.vertices.length);
                }
            }
        }

        // 24-frame 3D tumble index covers the full loop cleanly as time advances
        const seenFrames = new Set<number>();
        for (let ms = 0; ms < 6_000; ms += 100) {
            seenFrames.add(ore3DFrameIndex(ms * 0.001, 0, 1.5, ORE_3D_FRAME_COUNT));
        }
        expect(seenFrames.size).toBe(ORE_3D_FRAME_COUNT);

        // Headless fallback graphic also continuously rotates on tick updates
        const world = new World('ore-3d-rotation-test');
        world.addPlugin(TimePlugin);
        world.addPlugin(OreDisplayPlugin);
        const time = world.resources.get(TimeResource)!;
        time.fixedDelta_ms = 500;
        time.time = 100;
        const { graphic } = makeMockGraphic();
        world.entities.set('ore-spin', new Entity('ore-spin')
            .addComponent(OreComponent, {
                asteroidId: 'nova:140',
                commodity: 'Rare Crystals',
                tons: 2,
                spin: 0.5,
                rarity: 'rare',
            })
            .addComponent(AnimationGraphicComponent, graphic));

        world.step();
        const body = graphic.container.children.find(c => c.label.includes('crystal_cluster'))!;
        const rot1 = body.rotation;
        world.step();
        expect(body.rotation).not.toBeCloseTo(rot1, 3);
    });

    it('does not show the orbital harvest HUD prompt when orbiting a Space Station', () => {
        const world = new World('harvest-hud-station-test');
        const stage = new PIXI.Container();
        const space = new PIXI.Container();
        stage.addChild(space);
        const commBar = new CommStatusBarState();
        world.resources.set(Stage, stage);
        world.resources.set(Space, space);
        world.resources.set(CommStatusBarResource, commBar);
        world.resources.set(SystemIdResource, CONQUEST_SOL_SYSTEM);
        world.addPlugin(TimePlugin);
        world.addPlugin(PlanetaryHarvestDisplayPlugin);

        const station = new Entity('station-sol')
            .addComponent(PlanetComponent, {
                id: 'nova:250',
                name: 'Sol Orbital Station',
                flags: 0x0011, // canLand + isStation
                canLand: true,
                inhabited: true,
            })
            .addComponent(MovementStateComponent, {
                position: new Position(0, 0),
                velocity: new Vector(0, 0),
                rotation: new Angle(0),
                accelerating: 0,
                turning: 0,
                turnBack: false,
            });
        world.entities.set('station-sol', station);

        const state = createInitialPlayerState();
        state.gameMode = 'ffa_mega';
        state.cargoCapacity = 10;
        world.entities.set('player', new Entity('player')
            .addComponent(PlayerShipSelector, undefined)
            .addComponent(PlayerStateComponent, state)
            .addComponent(MovementStateComponent, {
                position: new Position(100, 0),
                velocity: new Vector(0, 0),
                rotation: new Angle(0),
                accelerating: 0,
                turning: 0,
                turnBack: false,
            }));

        world.step();
        expect(stage.children.find(c => c.label === 'PlanetaryHarvestPrompt')).toBeUndefined();
        expect(commBar.resolve(0)).toBeUndefined();
    });
});
