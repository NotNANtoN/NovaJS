import { Optional } from 'nova_ecs/optional';
import { Plugin } from 'nova_ecs/plugin';
import { Resource } from 'nova_ecs/resource';
import { System } from 'nova_ecs/system';
import { SingletonComponent } from 'nova_ecs/world';
import * as PIXI from 'pixi.js';
import { MovementStateComponent } from 'nova_ecs/plugins/movement_plugin';
import { CloakStateComponent } from '../nova_plugin/cloaking_plugin';
import { JumpStateComponent } from '../nova_plugin/jump_plugin';
import {
    computeLandingVisuals,
    LandingState,
    LandingStateComponent,
} from '../nova_plugin/planet_plugin';
import { ShipComponent } from '../nova_plugin/ship_plugin';
import { AnimationGraphicComponent, ObjectDrawSystem } from './animation_graphic_plugin';
import { CloakVisualSystem } from './cloak_effect_plugin';
import { JumpEffectSystem } from './jump_effect_plugin';
import { attachGraphic, ManagedGraphic } from './managed_graphic';
import { Space } from './space_resource';

const LandingRingGraphics = new Resource<ManagedGraphic>('LandingRingGraphics');
const dirtyLandingRingGraphics = new WeakSet<PIXI.Graphics>();
const activeLandingGraphics = new WeakSet<object>();

const ClearLandingRings = new System({
    name: 'ClearLandingRings',
    args: [LandingRingGraphics, SingletonComponent] as const,
    step(ringHandle) {
        const g = ringHandle.root as PIXI.Graphics;
        if (dirtyLandingRingGraphics.has(g)) {
            g.clear();
            dirtyLandingRingGraphics.delete(g);
        }
    },
});

function restoreLandingGraphic(
    graphic: {
        container: {
            alpha: number;
            scale: { set: (x: number, y?: number) => void };
        };
    },
    hasJump: boolean,
    isCloaked: boolean,
): void {
    graphic.container.scale.set(1, 1);
    if (!hasJump && !isCloaked) {
        graphic.container.alpha = 1;
    }
}

export const LandingEffectSystem = new System({
    name: 'LandingEffectSystem',
    after: [ClearLandingRings, ObjectDrawSystem, JumpEffectSystem, CloakVisualSystem],
    args: [
        ShipComponent,
        MovementStateComponent,
        AnimationGraphicComponent,
        Optional(LandingStateComponent),
        Optional(JumpStateComponent),
        Optional(CloakStateComponent),
        Optional(LandingRingGraphics),
    ] as const,
    step(
        _ship,
        movement,
        graphic,
        landing,
        jump,
        cloak,
        ringHandle,
    ) {
        if (graphic.managed.disposed) {
            return;
        }
        const isCloakActive = Boolean(cloak && (cloak.cloaked || cloak.alpha < 1));
        if (!landing) {
            if (activeLandingGraphics.has(graphic)) {
                activeLandingGraphics.delete(graphic);
                restoreLandingGraphic(graphic, Boolean(jump), isCloakActive);
            }
            return;
        }
        // Never fight with JumpEffectPlugin if a ship is simultaneously jumping.
        if (jump) {
            if (activeLandingGraphics.has(graphic)) {
                activeLandingGraphics.delete(graphic);
            }
            return;
        }

        activeLandingGraphics.add(graphic);
        const visuals = computeLandingVisuals(
            landing.phase,
            landing.elapsedMs,
            landing.durationMs,
        );
        graphic.container.scale.set(visuals.scale, visuals.scale);
        if (isCloakActive) {
            graphic.container.alpha = Math.min(graphic.container.alpha, visuals.alpha);
        } else {
            graphic.container.alpha = visuals.alpha;
        }

        if (ringHandle) {
            drawLandingHalo(ringHandle.root as PIXI.Graphics, movement.position, landing, visuals.progress);
        }
    },
});

function drawLandingHalo(
    g: PIXI.Graphics,
    position: { x: number; y: number },
    landing: LandingState,
    progress: number,
): void {
    if (landing.phase === 'descending') {
        if (progress < 0.2 || progress >= 0.99) {
            return;
        }
        dirtyLandingRingGraphics.add(g);
        const norm = (progress - 0.2) / 0.8;
        const radius = Math.max(6, 36 * (1 - norm * 0.72));
        const alpha = Math.sin(norm * Math.PI) * 0.45;
        g.circle(landing.planetX, landing.planetY, radius)
            .stroke({ width: 1.5, color: 0x88ddff, alpha });
    } else {
        if (progress >= 0.85) {
            return;
        }
        dirtyLandingRingGraphics.add(g);
        const norm = progress / 0.85;
        const radius = 10 + norm * 32;
        const alpha = (1 - norm) * 0.4;
        g.circle(position.x, position.y, radius)
            .stroke({ width: 1.5, color: 0xaaeaff, alpha });
    }
}

export const LandingEffectPlugin: Plugin = {
    name: 'LandingEffectPlugin',
    build(world) {
        const space = world.resources.get(Space);
        if (!space) {
            throw new Error('Expected space resource');
        }
        const ringGraphics = new PIXI.Graphics();
        ringGraphics.label = 'LandingRingGraphics';
        ringGraphics.zIndex = 7.5;
        world.resources.set(LandingRingGraphics, attachGraphic(space, ringGraphics));
        world.addSystem(ClearLandingRings);
        world.addSystem(LandingEffectSystem);
    },
    remove(world) {
        world.resources.get(LandingRingGraphics)?.dispose();
        world.removeSystem(LandingEffectSystem);
        world.removeSystem(ClearLandingRings);
        world.resources.delete(LandingRingGraphics);
    },
};
