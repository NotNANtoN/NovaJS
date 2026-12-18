import { UUID } from 'nova_ecs/arg_types';
import { DeleteEvent } from 'nova_ecs/events';
import { Plugin } from 'nova_ecs/plugin';
import { TimeResource } from 'nova_ecs/plugins/time_plugin';
import { Resource } from 'nova_ecs/resource';
import { System } from 'nova_ecs/system';
import * as PIXI from 'pixi.js';
import { OreComponent } from '../nova_plugin/asteroid_plugin';
import { ConquestCargoRarity, conquestCargoRarity } from '../nova_plugin/conquest_cargo';
import { AnimationGraphicComponent, ObjectDrawSystem } from './animation_graphic_plugin';

export interface OreVisualSpec {
    readonly rarity: ConquestCargoRarity;
    readonly tint: number;
    readonly glowColor: number;
    readonly ringColor: number;
    readonly scale: number;
    readonly haloRadius: number;
    readonly hasGlow: boolean;
    readonly hasShimmer: boolean;
    readonly hasSparkleRing: boolean;
}

/**
 * Pure visual style lookup per Conquest rarity tier & commodity so floating
 * common, industrial, rare, and jackpot pickups are unmistakable in space.
 */
export function oreVisualSpec(
    commodity: string,
    explicitRarity?: ConquestCargoRarity,
): OreVisualSpec {
    const rarity = explicitRarity ?? conquestCargoRarity(commodity);
    const lower = commodity.trim().toLowerCase();

    if (rarity === 'jackpot') {
        const isRelic = lower.includes('relic') || lower.includes('artifact');
        return {
            rarity,
            tint: isRelic ? 0xffef8a : 0xffdc4e,
            glowColor: isRelic ? 0xffbb24 : 0xffcc22,
            ringColor: 0xfff6c2,
            scale: 1.24,
            haloRadius: 22,
            hasGlow: true,
            hasShimmer: true,
            hasSparkleRing: true,
        };
    }

    if (rarity === 'rare') {
        if (lower.includes('quantum') || lower.includes('dust')) {
            return {
                rarity,
                tint: 0xf466ff,
                glowColor: 0xe638ff,
                ringColor: 0xffb8ff,
                scale: 1.14,
                haloRadius: 17,
                hasGlow: true,
                hasShimmer: true,
                hasSparkleRing: false,
            };
        }
        if (lower.includes('exotic') || lower.includes('mineral')) {
            return {
                rarity,
                tint: 0x52ffa8,
                glowColor: 0x22ee88,
                ringColor: 0xb8ffda,
                scale: 1.14,
                haloRadius: 17,
                hasGlow: true,
                hasShimmer: true,
                hasSparkleRing: false,
            };
        }
        return {
            rarity,
            tint: 0x4ef6ff,
            glowColor: 0x22e4ff,
            ringColor: 0xc2fbff,
            scale: 1.12,
            haloRadius: 17,
            hasGlow: true,
            hasShimmer: true,
            hasSparkleRing: false,
        };
    }

    if (rarity === 'industrial') {
        if (lower.includes('fuel') || lower.includes('isotope')) {
            return {
                rarity,
                tint: 0x7ae2d4,
                glowColor: 0x48c9b8,
                ringColor: 0xb8f4ec,
                scale: 0.98,
                haloRadius: 12,
                hasGlow: true,
                hasShimmer: false,
                hasSparkleRing: false,
            };
        }
        if (lower.includes('alloy')) {
            return {
                rarity,
                tint: 0xf4ad5e,
                glowColor: 0xe8963e,
                ringColor: 0xffd7a4,
                scale: 1.0,
                haloRadius: 12,
                hasGlow: true,
                hasShimmer: false,
                hasSparkleRing: false,
            };
        }
        return {
            rarity,
            tint: 0xe8be78,
            glowColor: 0xdca54c,
            ringColor: 0xf8dfb0,
            scale: 0.98,
            haloRadius: 12,
            hasGlow: true,
            hasShimmer: false,
            hasSparkleRing: false,
        };
    }

    // common
    const isWaterIce = lower.includes('water') || lower.includes('ice');
    return {
        rarity: 'common',
        tint: isWaterIce ? 0xaed6f1 : 0xc0c8d2,
        glowColor: isWaterIce ? 0x8cc4eb : 0xa0aab6,
        ringColor: 0xd8e4ee,
        scale: 0.85,
        haloRadius: 9,
        hasGlow: false,
        hasShimmer: false,
        hasSparkleRing: false,
    };
}

interface OreVisualEntry {
    readonly container: PIXI.Container;
    readonly spec: OreVisualSpec;
    readonly phase: number;
    readonly halo?: PIXI.Graphics;
    readonly shimmer?: PIXI.Graphics;
    readonly ring?: PIXI.Graphics;
    tintedSpriteCount: number;
}

const OreVisualStoreResource =
    new Resource<Map<string, OreVisualEntry>>('OreVisualStore');

function createOreVisualEntry(
    spec: OreVisualSpec,
    container: PIXI.Container,
    seed: number,
): OreVisualEntry {
    let halo: PIXI.Graphics | undefined;
    let shimmer: PIXI.Graphics | undefined;
    let ring: PIXI.Graphics | undefined;

    if (spec.hasGlow) {
        halo = new PIXI.Graphics();
        halo.label = `OreHalo:${spec.rarity}`;
        // Soft multi-ring glow built once (zero per-frame allocations)
        const r = spec.haloRadius;
        halo.circle(0, 0, r * 1.35).fill({ color: spec.glowColor, alpha: 0.14 });
        halo.circle(0, 0, r * 0.92).fill({ color: spec.glowColor, alpha: 0.24 });
        halo.circle(0, 0, r * 0.5).fill({ color: spec.ringColor, alpha: 0.32 });
        container.addChildAt(halo, 0);
    }

    if (spec.hasShimmer) {
        shimmer = new PIXI.Graphics();
        shimmer.label = `OreShimmer:${spec.rarity}`;
        const arm = spec.rarity === 'jackpot' ? 14 : 11;
        const inner = spec.rarity === 'jackpot' ? 3.5 : 2.6;
        shimmer.poly([
            0, -arm,
            inner, -inner,
            arm, 0,
            inner, inner,
            0, arm,
            -inner, inner,
            -arm, 0,
            -inner, -inner,
        ]).fill({ color: spec.ringColor, alpha: 0.65 });
        container.addChild(shimmer);
    }

    if (spec.hasSparkleRing) {
        ring = new PIXI.Graphics();
        ring.label = 'OreSparkleRing:jackpot';
        const r = spec.haloRadius * 0.9;
        ring.circle(0, 0, r).stroke({ width: 1.5, color: spec.ringColor, alpha: 0.8 });
        // Four golden orbital sparkle nodes on the ring
        for (let i = 0; i < 4; i++) {
            const angle = (i * Math.PI) / 2;
            const nx = Math.cos(angle) * r;
            const ny = Math.sin(angle) * r;
            ring.circle(nx, ny, 2.4).fill({ color: 0xffffff, alpha: 0.95 });
        }
        container.addChild(ring);
    }

    return {
        container,
        spec,
        phase: seed,
        halo,
        shimmer,
        ring,
        tintedSpriteCount: 0,
    };
}

function disposeOreVisualEntry(entry: OreVisualEntry): void {
    if (entry.halo && !entry.halo.destroyed) {
        entry.halo.removeFromParent();
        entry.halo.destroy();
    }
    if (entry.shimmer && !entry.shimmer.destroyed) {
        entry.shimmer.removeFromParent();
        entry.shimmer.destroy();
    }
    if (entry.ring && !entry.ring.destroyed) {
        entry.ring.removeFromParent();
        entry.ring.destroy();
    }
}

const OreDisplayUpdateSystem = new System({
    name: 'OreDisplayUpdate',
    after: [ObjectDrawSystem],
    args: [
        OreComponent,
        AnimationGraphicComponent,
        TimeResource,
        UUID,
        OreVisualStoreResource,
    ] as const,
    step(ore, graphic, time, entityUuid, store) {
        if (graphic.managed.disposed) {
            return;
        }
        let entry = store.get(entityUuid);
        if (entry && entry.container !== graphic.container) {
            disposeOreVisualEntry(entry);
            store.delete(entityUuid);
            entry = undefined;
        }
        if (!entry) {
            const spec = oreVisualSpec(ore.commodity, ore.rarity);
            const seed = ((entityUuid.charCodeAt(0) || 0) * 0.37) % (Math.PI * 2);
            entry = createOreVisualEntry(spec, graphic.container, seed);
            graphic.container.scale.set(spec.scale);
            graphic.container.zIndex = 6;
            store.set(entityUuid, entry);
        }

        // Apply rarity tint once sprites finish attaching
        if (entry.tintedSpriteCount !== graphic.sprites.size && graphic.sprites.size > 0) {
            for (const sprite of graphic.sprites.values()) {
                sprite.pixiSprite.tint = entry.spec.tint;
            }
            entry.tintedSpriteCount = graphic.sprites.size;
        }

        const tSec = time.time * 0.001;
        const spec = entry.spec;

        if (entry.halo && !entry.halo.destroyed) {
            if (spec.rarity === 'jackpot') {
                const pulse = 0.72 + 0.28 * Math.sin(tSec * 5.2 + entry.phase);
                entry.halo.alpha = pulse;
                const s = 0.94 + 0.14 * Math.sin(tSec * 4.0 + entry.phase);
                entry.halo.scale.set(s);
            } else if (spec.rarity === 'rare') {
                const pulse = 0.6 + 0.35 * Math.sin(tSec * 3.8 + entry.phase);
                entry.halo.alpha = pulse;
                const s = 0.92 + 0.12 * Math.sin(tSec * 3.2 + entry.phase);
                entry.halo.scale.set(s);
            } else {
                // Crisp subtle metallic gleam for industrial pickups
                entry.halo.alpha = 0.42 + 0.14 * Math.sin(tSec * 2.2 + entry.phase);
            }
        }

        if (entry.shimmer && !entry.shimmer.destroyed) {
            entry.shimmer.rotation = tSec * (spec.rarity === 'jackpot' ? -1.8 : 1.35) + entry.phase;
            const pulse = 0.45 + 0.45 * Math.abs(Math.sin(tSec * 4.5 + entry.phase));
            entry.shimmer.alpha = pulse;
            const scale = 0.78 + 0.26 * pulse;
            entry.shimmer.scale.set(scale);
        }

        if (entry.ring && !entry.ring.destroyed) {
            entry.ring.rotation = tSec * 2.1 + entry.phase;
            entry.ring.alpha = 0.72 + 0.25 * Math.sin(tSec * 5.0 + entry.phase);
        }
    },
});

const OreDisplayCleanupSystem = new System({
    name: 'OreDisplayCleanup',
    events: [DeleteEvent],
    args: [UUID, OreVisualStoreResource] as const,
    step(entityUuid, store) {
        const entry = store.get(entityUuid);
        if (!entry) {
            return;
        }
        disposeOreVisualEntry(entry);
        store.delete(entityUuid);
    },
});

export const OreDisplayPlugin: Plugin = {
    name: 'OreDisplayPlugin',
    build(world) {
        world.resources.set(OreVisualStoreResource, new Map());
        world.addSystem(OreDisplayUpdateSystem);
        world.addSystem(OreDisplayCleanupSystem);
    },
    remove(world) {
        const store = world.resources.get(OreVisualStoreResource);
        if (store) {
            for (const entry of store.values()) {
                disposeOreVisualEntry(entry);
            }
            store.clear();
        }
        world.removeSystem(OreDisplayUpdateSystem);
        world.removeSystem(OreDisplayCleanupSystem);
        world.resources.delete(OreVisualStoreResource);
    },
};
