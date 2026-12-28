import { Emit, GetEntity, UUID } from 'nova_ecs/arg_types';
import { DeleteEvent } from 'nova_ecs/events';
import { Optional } from 'nova_ecs/optional';
import { Plugin } from 'nova_ecs/plugin';
import { MovementStateComponent } from 'nova_ecs/plugins/movement_plugin';
import { TimeResource } from 'nova_ecs/plugins/time_plugin';
import { Query } from 'nova_ecs/query';
import { Resource } from 'nova_ecs/resource';
import { System } from 'nova_ecs/system';
import * as PIXI from 'pixi.js';
import { artworkUrl } from '../client/artwork_url';
import {
    CargoScoopOutfitComponent,
    computeShipPickupRadius,
    OreComponent,
} from '../nova_plugin/asteroid_plugin';
import {
    ConquestCargoRarity,
    conquestCargoRarity,
    getRareMaterialProfile,
} from '../nova_plugin/conquest_cargo';
import { CONQUEST_ORE_SCATTER_DELAY_MS, isArenaMode } from '../nova_plugin/conquest_config';
import { PlayerDeathComponent } from '../nova_plugin/death_plugin';
import { DestructionStartedComponent } from '../nova_plugin/destruction_state';
import { ArmorComponent } from '../nova_plugin/health_plugin';
import { PlatformResource } from '../nova_plugin/platform_plugin';
import { PlayerShipSelector } from '../nova_plugin/player_ship_plugin';
import { getFreeSpace, PlayerStateComponent } from '../nova_plugin/player_state';
import { SoundEvent } from '../nova_plugin/sound_event';
import { AnimationGraphicComponent, ObjectDrawSystem } from './animation_graphic_plugin';
import { isPointInViewport, ViewportBoundsResource } from './viewport_culling';
import { OreShapeKind, renderOre3DToCanvas } from './ore_3d_mesh';

export type { OreShapeKind };
export { renderOre3DToCanvas };

const collectibleTextureCache = new Map<string, PIXI.Texture>();
const collectibleTexturePending = new Set<string>();

/**
 * Resolves the custom generated RGBA sprite texture for a rare/jackpot Hard-SF
 * collectible (`conquest:ore_*`). Starts loading asynchronously on first request
 * and returns `undefined` in headless environments or until the asset arrives.
 */
export function getCollectibleSpriteTexture(commodity: string): PIXI.Texture | undefined {
    const profile = getRareMaterialProfile(commodity);
    if (!profile) {
        return undefined;
    }
    const cached = collectibleTextureCache.get(profile.iconId);
    if (cached) {
        return cached;
    }
    if (typeof document !== 'undefined' && !collectibleTexturePending.has(profile.iconId)) {
        collectibleTexturePending.add(profile.iconId);
        const url = artworkUrl('PictImage', profile.iconId);
        void PIXI.Assets.load<PIXI.Texture>(url).then(tex => {
            if (tex && tex !== PIXI.Texture.EMPTY && tex.width > 1 && tex.height > 1) {
                collectibleTextureCache.set(profile.iconId, tex);
            }
        }).catch(() => {
            collectibleTexturePending.delete(profile.iconId);
        });
    }
    return undefined;
}

/**
 * Evaluates whether the local player ship should optimistically start a client-side
 * pickup pop animation for a floating ore chunk (without mutating server-owned cargo).
 */
export function shouldOptimisticallyCollectOre(params: {
    readonly distance: number;
    readonly pickupRadius: number;
    readonly freeSpace: number;
    readonly isArena: boolean;
    readonly hasEnabledScoop: boolean;
    readonly spawnedAt?: number;
    readonly nowMs: number;
}): boolean {
    const { distance, pickupRadius, freeSpace, isArena, hasEnabledScoop, spawnedAt, nowMs } = params;
    if (spawnedAt !== undefined && nowMs - spawnedAt < CONQUEST_ORE_SCATTER_DELAY_MS) {
        return false;
    }
    if (freeSpace <= 0) {
        return false;
    }
    if (!isArena && !hasEnabledScoop) {
        return false;
    }
    return distance <= pickupRadius + 6;
}

export interface OreVisualSpec {
    readonly rarity: ConquestCargoRarity;
    readonly shape: OreShapeKind;
    readonly displaySize: number;
    readonly tint: number;
    readonly primaryColor: number;
    readonly secondaryColor: number;
    readonly highlightColor: number;
    readonly shadowColor: number;
    readonly glowColor: number;
    readonly ringColor: number;
    readonly scale: number;
    readonly haloRadius: number;
    readonly maxGlowAlpha: number;
    readonly hasGlow: boolean;
    readonly hasShimmer: boolean;
    readonly hasSparkleRing: boolean;
}

const SUPERSAMPLED_TEXTURE_SIZE = 64;

/**
 * Pure visual style lookup per Conquest rarity tier & commodity so floating
 * pickups have compact, distinct 3D silhouettes and refined, understated glints
 * for rare/jackpot tiers without oversized blurry neon halos.
 */
export function oreVisualSpec(
    commodity: string,
    explicitRarity?: ConquestCargoRarity,
): OreVisualSpec {
    const rarity = explicitRarity ?? conquestCargoRarity(commodity);
    const lower = commodity.trim().toLowerCase();

    if (rarity === 'jackpot') {
        const isExotic = lower.includes('exotic matter') || lower.includes('relic') || lower.includes('artifact');
        const isLattice = lower.includes('lattice') || lower.includes('superconduct');
        if (isLattice) {
            return {
                rarity,
                shape: 'crystal_cluster',
                displaySize: 19,
                tint: 0x7df9ff,
                primaryColor: 0x67e8f9,
                secondaryColor: 0xfbbf24,
                highlightColor: 0xf0fdfa,
                shadowColor: 0x164e63,
                glowColor: 0x38bdf8,
                ringColor: 0xfef08a,
                scale: 1,
                haloRadius: 12,
                maxGlowAlpha: 0.28,
                hasGlow: true,
                hasShimmer: true,
                hasSparkleRing: false,
            };
        }
        return {
            rarity,
            shape: 'salvage_core',
            displaySize: 19,
            tint: isExotic ? 0xd946ef : 0xffcc42,
            primaryColor: isExotic ? 0xc026d3 : 0xffc838,
            secondaryColor: isExotic ? 0xf59e0b : 0x4f5a69,
            highlightColor: isExotic ? 0xfae8ff : 0xfff6cf,
            shadowColor: isExotic ? 0x3b0764 : 0x1e242d,
            glowColor: isExotic ? 0xd946ef : 0xffc62e,
            ringColor: isExotic ? 0xfde68a : 0xfff2ba,
            scale: 1,
            haloRadius: 12,
            maxGlowAlpha: 0.28,
            hasGlow: true,
            hasShimmer: true,
            hasSparkleRing: false,
        };
    }

    if (rarity === 'rare') {
        if (lower.includes('hydrogen') || lower.includes('quantum') || lower.includes('dust')) {
            return {
                rarity,
                shape: 'crystal_cluster',
                displaySize: 17,
                tint: 0x818cf8,
                primaryColor: 0x6366f1,
                secondaryColor: 0x3730a3,
                highlightColor: 0xe0e7ff,
                shadowColor: 0x1e1b4b,
                glowColor: 0x818cf8,
                ringColor: 0xc7d2fe,
                scale: 1,
                haloRadius: 10,
                maxGlowAlpha: 0.24,
                hasGlow: true,
                hasShimmer: false,
                hasSparkleRing: false,
            };
        }
        if (lower.includes('platinum') || lower.includes('exotic') || lower.includes('mineral')) {
            return {
                rarity,
                shape: 'crystal_cluster',
                displaySize: 17,
                tint: 0x45e89a,
                primaryColor: 0x3ce092,
                secondaryColor: 0x18965c,
                highlightColor: 0xd4ffea,
                shadowColor: 0x0b4228,
                glowColor: 0x2de08a,
                ringColor: 0xbfffe0,
                scale: 1,
                haloRadius: 10,
                maxGlowAlpha: 0.24,
                hasGlow: true,
                hasShimmer: false,
                hasSparkleRing: false,
            };
        }
        return {
            rarity,
            shape: 'crystal_cluster',
            displaySize: 17,
            tint: 0x48e0ff,
            primaryColor: 0x38d8ff,
            secondaryColor: 0x1684b5,
            highlightColor: 0xdafaff,
            shadowColor: 0x0b3c57,
            glowColor: 0x2ad6ff,
            ringColor: 0xc2f6ff,
            scale: 1,
            haloRadius: 10,
            maxGlowAlpha: 0.24,
            hasGlow: true,
            hasShimmer: false,
            hasSparkleRing: false,
        };
    }

    if (rarity === 'industrial') {
        if (lower.includes('fuel') || lower.includes('isotope')) {
            return {
                rarity,
                shape: 'fuel_cell',
                displaySize: 15,
                tint: 0x5cd8c8,
                primaryColor: 0x44cbb8,
                secondaryColor: 0xb6c4d2,
                highlightColor: 0xdcfff9,
                shadowColor: 0x1d4d4a,
                glowColor: 0x48c9b8,
                ringColor: 0xb8f4ec,
                scale: 1,
                haloRadius: 0,
                maxGlowAlpha: 0,
                hasGlow: false,
                hasShimmer: false,
                hasSparkleRing: false,
            };
        }
        const isAlloy = lower.includes('alloy');
        return {
            rarity,
            shape: 'alloy_crate',
            displaySize: 15,
            tint: isAlloy ? 0xe5a55d : 0xc8b08a,
            primaryColor: isAlloy ? 0xd4924c : 0x8f9aa8,
            secondaryColor: isAlloy ? 0x7c8694 : 0xdca04e,
            highlightColor: isAlloy ? 0xffe2be : 0xe8eff7,
            shadowColor: isAlloy ? 0x4d3116 : 0x303740,
            glowColor: isAlloy ? 0xe09440 : 0xd4a458,
            ringColor: isAlloy ? 0xffd7a4 : 0xf4dfb4,
            scale: 1,
            haloRadius: 0,
            maxGlowAlpha: 0,
            hasGlow: false,
            hasShimmer: false,
            hasSparkleRing: false,
        };
    }

    // common
    const isWaterIce = lower.includes('water') || lower.includes('ice');
    if (isWaterIce) {
        return {
            rarity: 'common',
            shape: 'ice_shard',
            displaySize: 13,
            tint: 0x9cd3f2,
            primaryColor: 0x95d0f2,
            secondaryColor: 0x579cd1,
            highlightColor: 0xe8f8ff,
            shadowColor: 0x255178,
            glowColor: 0x8cc4eb,
            ringColor: 0xd8eefc,
            scale: 1,
            haloRadius: 0,
            maxGlowAlpha: 0,
            hasGlow: false,
            hasShimmer: false,
            hasSparkleRing: false,
        };
    }
    return {
        rarity: 'common',
        shape: 'ore_nugget',
        displaySize: 13,
        tint: 0xa4aebc,
        primaryColor: 0x99a4b3,
        secondaryColor: 0x677282,
        highlightColor: 0xdbe2ec,
        shadowColor: 0x303844,
        glowColor: 0x9aa5b2,
        ringColor: 0xd4dce6,
        scale: 1,
        haloRadius: 0,
        maxGlowAlpha: 0,
        hasGlow: false,
        hasShimmer: false,
        hasSparkleRing: false,
    };
}

export const ORE_3D_FRAME_COUNT = 24;

const cachedOre3DFrames = new Map<string, readonly PIXI.Texture[]>();

function oreTextureCacheKey(spec: OreVisualSpec): string {
    return `${spec.shape}:${spec.primaryColor.toString(16)}:${spec.secondaryColor.toString(16)}:${spec.highlightColor.toString(16)}:${spec.shadowColor.toString(16)}`;
}

/**
 * Lazily renders and caches a 24-frame seamless 3D tumble loop for a given
 * collectible shape & palette (`64x64` supersampled frames, zero per-frame
 * canvas drawing or allocation during flight).
 */
function getOrCreateOre3DFrames(spec: OreVisualSpec): readonly PIXI.Texture[] | undefined {
    if (typeof document === 'undefined' || typeof document.createElement !== 'function') {
        return undefined;
    }
    const key = oreTextureCacheKey(spec);
    const existing = cachedOre3DFrames.get(key);
    if (existing && existing.length === ORE_3D_FRAME_COUNT && !existing[0]!.destroyed) {
        return existing;
    }

    const frames: PIXI.Texture[] = [];
    for (let i = 0; i < ORE_3D_FRAME_COUNT; i++) {
        const canvas = document.createElement('canvas');
        canvas.width = SUPERSAMPLED_TEXTURE_SIZE;
        canvas.height = SUPERSAMPLED_TEXTURE_SIZE;
        const ctx = canvas.getContext('2d');
        if (!ctx) {
            for (const tex of frames) {
                tex.destroy(true);
            }
            return undefined;
        }
        const phase = (i / ORE_3D_FRAME_COUNT) * Math.PI * 2;
        const yaw = phase;
        const pitchOffset = Math.sin(phase) * 0.24;
        const rollOffset = Math.cos(phase) * 0.14;
        renderOre3DToCanvas(ctx, SUPERSAMPLED_TEXTURE_SIZE, spec, yaw, pitchOffset, rollOffset);
        frames.push(PIXI.Texture.from(canvas));
    }

    cachedOre3DFrames.set(key, frames);
    return frames;
}

export function ore3DFrameIndex(
    timeSec: number,
    phase: number,
    spinRate: number,
    frameCount = ORE_3D_FRAME_COUNT,
): number {
    const rate = Number.isFinite(spinRate) && Math.abs(spinRate) > 0.05 ? spinRate : 1.15;
    const raw = ((timeSec * rate + phase) / (Math.PI * 2)) % 1;
    const norm = raw < 0 ? raw + 1 : raw;
    return Math.floor(norm * frameCount) % frameCount;
}

/**
 * Clean headless fallback (`PIXI.Graphics` faceted polygon) with a distinct
 * silhouette per `OreShapeKind` when running in Node unit tests without DOM.
 */
function createHeadlessOreGraphic(spec: OreVisualSpec): PIXI.Graphics {
    const g = new PIXI.Graphics();
    g.label = `Ore3DFallback:${spec.shape}`;
    const r = spec.displaySize * 0.5;
    switch (spec.shape) {
        case 'ice_shard':
            g.poly([0, -r, r * 0.72, -r * 0.25, r * 0.45, r, -r * 0.65, r * 0.55, -r * 0.7, -r * 0.35])
                .fill({ color: spec.primaryColor })
                .stroke({ width: 1, color: spec.highlightColor });
            break;
        case 'ore_nugget':
            g.poly([-r * 0.5, -r * 0.85, r * 0.55, -r * 0.75, r, -r * 0.1, r * 0.7, r * 0.8, -r * 0.25, r * 0.9, -r * 0.95, r * 0.2])
                .fill({ color: spec.primaryColor })
                .stroke({ width: 1, color: spec.shadowColor });
            break;
        case 'alloy_crate':
            g.roundRect(-r * 0.92, -r * 0.74, r * 1.84, r * 1.48, 2)
                .fill({ color: spec.primaryColor })
                .stroke({ width: 1.2, color: spec.secondaryColor });
            break;
        case 'fuel_cell':
            g.roundRect(-r, -r * 0.52, r * 2, r * 1.04, r * 0.45)
                .fill({ color: spec.secondaryColor })
                .rect(-r * 0.48, -r * 0.45, r * 0.96, r * 0.9)
                .fill({ color: spec.primaryColor });
            break;
        case 'crystal_cluster':
            g.poly([0, -r, r * 0.5, -r * 0.2, r * 0.42, r * 0.85, -r * 0.42, r * 0.85, -r * 0.5, -r * 0.2])
                .fill({ color: spec.primaryColor })
                .poly([r * 0.2, r * 0.5, r * 0.85, -r * 0.55, r, -r * 0.1, r * 0.65, r * 0.8])
                .fill({ color: spec.secondaryColor });
            break;
        case 'salvage_core': {
            const oct: number[] = [];
            for (let i = 0; i < 8; i++) {
                const a = (i * Math.PI) / 4 + Math.PI / 8;
                oct.push(Math.cos(a) * r, Math.sin(a) * r);
            }
            g.poly(oct)
                .fill({ color: spec.secondaryColor })
                .stroke({ width: 1.2, color: spec.primaryColor })
                .circle(0, 0, r * 0.45)
                .fill({ color: spec.highlightColor });
            break;
        }
    }
    return g;
}

const OPTIMISTIC_PICKUP_POP_MS = 140;
const OPTIMISTIC_PICKUP_ROLLBACK_MS = 1_200;

interface OreVisualEntry {
    readonly container: PIXI.Container;
    readonly spec: OreVisualSpec;
    readonly phase: number;
    readonly spinRate: number;
    readonly body: PIXI.Sprite | PIXI.Graphics;
    readonly frames?: readonly PIXI.Texture[];
    readonly managedObjects: ReadonlySet<PIXI.ContainerChild>;
    readonly glint?: PIXI.Graphics;
    readonly shimmer?: PIXI.Graphics;
    usingCustomSprite: boolean;
    optimisticPickedAt?: number;
    optimisticTargetX?: number;
    optimisticTargetY?: number;
    lastFrameIndex: number;
    hiddenChildCount: number;
}

const OreVisualStoreResource =
    new Resource<Map<string, OreVisualEntry>>('OreVisualStore');

const LocalOreCollectorQuery = new Query([
    PlayerShipSelector,
    MovementStateComponent,
    PlayerStateComponent,
    GetEntity,
    Optional(CargoScoopOutfitComponent),
    Optional(DestructionStartedComponent),
    Optional(PlayerDeathComponent),
    Optional(ArmorComponent),
] as const, 'LocalOreCollector');

let lastOptimisticChimeAt = -Infinity;

function createOreVisualEntry(
    spec: OreVisualSpec,
    container: PIXI.Container,
    seed: number,
    spinRate: number,
    commodity: string,
): OreVisualEntry {
    let glint: PIXI.Graphics | undefined;
    let shimmer: PIXI.Graphics | undefined;
    const managedObjects = new Set<PIXI.ContainerChild>();

    // Refined, tight specular glint/rim ONLY for rare & jackpot tiers (alpha <= 0.28)
    if (spec.hasGlow && spec.haloRadius > 0) {
        glint = new PIXI.Graphics();
        glint.label = `OreGlint:${spec.rarity}`;
        const r = Math.min(spec.haloRadius, spec.displaySize * 0.68);
        glint.circle(0, 0, r).fill({ color: spec.glowColor, alpha: 0.16 });
        glint.circle(0, 0, r * 0.78).stroke({ width: 1, color: spec.ringColor, alpha: 0.24 });
        glint.alpha = spec.maxGlowAlpha;
        container.addChild(glint);
        managedObjects.add(glint);
    }

    const customTex = getCollectibleSpriteTexture(commodity);
    const frames = getOrCreateOre3DFrames(spec);
    let body: PIXI.Sprite | PIXI.Graphics;
    let usingCustomSprite = false;
    if (customTex) {
        const sprite = new PIXI.Sprite(customTex);
        sprite.label = `OreCustomSprite:${spec.rarity}`;
        sprite.anchor.set(0.5, 0.5);
        const size = spec.displaySize * 1.38;
        sprite.width = size;
        sprite.height = size;
        body = sprite;
        usingCustomSprite = true;
    } else if (frames && frames.length > 0) {
        const sprite = new PIXI.Sprite(frames[0]!);
        sprite.label = `Ore3DSprite:${spec.shape}`;
        sprite.anchor.set(0.5, 0.5);
        sprite.width = spec.displaySize;
        sprite.height = spec.displaySize;
        body = sprite;
    } else {
        body = createHeadlessOreGraphic(spec);
    }
    container.addChild(body);
    managedObjects.add(body);

    // Compact specular star glint for jackpot relics/cores (no giant orbital ring!)
    if (spec.hasShimmer) {
        shimmer = new PIXI.Graphics();
        shimmer.label = `OreSpecularGlint:${spec.rarity}`;
        const arm = Math.min(spec.displaySize * 0.52, 9.5);
        const inner = 1.6;
        shimmer.poly([
            0, -arm,
            inner, -inner,
            arm, 0,
            inner, inner,
            0, arm,
            -inner, inner,
            -arm, 0,
            -inner, -inner,
        ]).fill({ color: spec.ringColor, alpha: 0.9 });
        shimmer.alpha = 0.22;
        container.addChild(shimmer);
        managedObjects.add(shimmer);
    }

    return {
        container,
        spec,
        phase: seed,
        spinRate,
        body,
        frames,
        managedObjects,
        glint,
        shimmer,
        usingCustomSprite,
        lastFrameIndex: -1,
        hiddenChildCount: -1,
    };
}

function hideRetailAsteroidChildren(
    entry: OreVisualEntry,
    graphic: { container: PIXI.Container; sprites: Map<string, { pixiSprite: PIXI.Sprite }> },
): void {
    const childCount = graphic.container.children.length;
    if (entry.hiddenChildCount === childCount) {
        return;
    }
    for (let i = 0; i < childCount; i++) {
        const child = graphic.container.children[i]!;
        if (!entry.managedObjects.has(child)) {
            child.visible = false;
        }
    }
    for (const sprite of graphic.sprites.values()) {
        sprite.pixiSprite.visible = false;
    }
    entry.hiddenChildCount = childCount;
}

function disposeOreVisualEntry(entry: OreVisualEntry): void {
    if (!entry.body.destroyed) {
        entry.body.removeFromParent();
        if (entry.body instanceof PIXI.Sprite) {
            // Never destroy shared cached 3D/custom textures on per-entity disposal
            entry.body.destroy({ texture: false });
        } else {
            entry.body.destroy();
        }
    }
    if (entry.glint && !entry.glint.destroyed) {
        entry.glint.removeFromParent();
        entry.glint.destroy();
    }
    if (entry.shimmer && !entry.shimmer.destroyed) {
        entry.shimmer.removeFromParent();
        entry.shimmer.destroy();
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
        LocalOreCollectorQuery,
        Optional(MovementStateComponent),
        Optional(PlatformResource),
        Emit,
        Optional(ViewportBoundsResource),
    ] as const,
    step(ore, graphic, time, entityUuid, store, localCollectors, oreMovement, platform, emit, viewport) {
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
            const hashSeed = ((entityUuid.charCodeAt(0) || 0) * 0.37 + (entityUuid.charCodeAt(entityUuid.length - 1) || 0) * 0.19) % (Math.PI * 2);
            const rawSpin = Number.isFinite(ore.spin) && Math.abs(ore.spin) > 0.05 ? ore.spin : 0.65;
            const sign = rawSpin < 0 ? -1 : 1;
            const spinRate = sign * Math.max(1.05, Math.min(2.2, Math.abs(rawSpin) * 2.4));
            entry = createOreVisualEntry(spec, graphic.container, hashSeed, spinRate, ore.commodity);
            graphic.container.scale.set(1);
            graphic.container.zIndex = 6;
            store.set(entityUuid, entry);
        }

        // Upgrade procedural mesh to high-detail generated RGBA sprite once async load finishes
        if (!entry.usingCustomSprite && entry.body instanceof PIXI.Sprite) {
            const customTex = getCollectibleSpriteTexture(ore.commodity);
            if (customTex) {
                entry.body.texture = customTex;
                const size = entry.spec.displaySize * 1.38;
                entry.body.width = size;
                entry.body.height = size;
                entry.usingCustomSprite = true;
            }
        }

        // Keep oversized retail asteroid sprites hidden even if async sprites attach later
        hideRetailAsteroidChildren(entry, graphic);

        const nowMs = time.time;
        // Optimistic local pickup prediction on browser clients: immediately pop & hide
        // floating ore on hull contact instead of waiting a full network round-trip.
        if (platform !== 'node' && oreMovement) {
            if (entry.optimisticPickedAt !== undefined) {
                const elapsed = nowMs - entry.optimisticPickedAt;
                if (elapsed >= OPTIMISTIC_PICKUP_ROLLBACK_MS) {
                    // Server did not confirm deletion (e.g. race/full hold): restore cleanly.
                    entry.optimisticPickedAt = undefined;
                    entry.optimisticTargetX = undefined;
                    entry.optimisticTargetY = undefined;
                    graphic.container.visible = true;
                    graphic.container.scale.set(1);
                    graphic.container.alpha = 1;
                } else if (elapsed >= OPTIMISTIC_PICKUP_POP_MS) {
                    graphic.container.visible = false;
                    return;
                } else {
                    const p = Math.max(0, Math.min(1, elapsed / OPTIMISTIC_PICKUP_POP_MS));
                    graphic.container.visible = true;
                    graphic.container.scale.set(1 - p * 0.85);
                    graphic.container.alpha = 1 - p;
                    if (entry.optimisticTargetX !== undefined && entry.optimisticTargetY !== undefined) {
                        graphic.container.position.x = oreMovement.position.x + (entry.optimisticTargetX - oreMovement.position.x) * p;
                        graphic.container.position.y = oreMovement.position.y + (entry.optimisticTargetY - oreMovement.position.y) * p;
                    }
                    return;
                }
            } else {
                const collector = localCollectors[0];
                if (collector) {
                    const [, colMove, colState, colEnt, scoop, destructionStarted, playerDeath, armor] = collector;
                    if (!destructionStarted && !playerDeath && (!armor || armor.current > 0)) {
                        const dx = colMove.position.x - oreMovement.position.x;
                        const dy = colMove.position.y - oreMovement.position.y;
                        const dist = Math.hypot(dx, dy);
                        const pickupRadius = computeShipPickupRadius(colEnt);
                        if (shouldOptimisticallyCollectOre({
                            distance: dist,
                            pickupRadius,
                            freeSpace: getFreeSpace(colState),
                            isArena: isArenaMode(colState),
                            hasEnabledScoop: Boolean(scoop?.enabled),
                            spawnedAt: ore.spawnedAt,
                            nowMs,
                        })) {
                            entry.optimisticPickedAt = nowMs;
                            entry.optimisticTargetX = colMove.position.x;
                            entry.optimisticTargetY = colMove.position.y;
                            if (nowMs - lastOptimisticChimeAt >= 65) {
                                lastOptimisticChimeAt = nowMs;
                                SoundEvent.emit(emit, {
                                    id: 'nova:150',
                                    position: colMove.position,
                                });
                            }
                            return;
                        }
                    }
                }
            }
        }

        graphic.container.visible = true;
        if (oreMovement && viewport?.valid && !isPointInViewport(viewport, oreMovement.position.x, oreMovement.position.y, 120)) {
            if (graphic.container.renderable) {
                graphic.container.renderable = false;
            }
            return;
        }
        if (!graphic.container.renderable) {
            graphic.container.renderable = true;
        }
        graphic.container.scale.set(1);
        graphic.container.alpha = 1;

        const tSec = nowMs * 0.001;
        const spec = entry.spec;
        const twoPi = Math.PI * 2;
        if (!entry.body.destroyed) {
            if (entry.usingCustomSprite && entry.body instanceof PIXI.Sprite) {
                // Smooth pseudo-3D tumble & slight wobble for the high-detail generated RGBA sprite
                const baseSize = spec.displaySize * 1.38;
                const yawWave = Math.cos(tSec * 1.45 + entry.phase);
                entry.body.scale.set(
                    (baseSize / Math.max(1, entry.body.texture.width)) * (0.86 + 0.14 * Math.abs(yawWave)),
                    baseSize / Math.max(1, entry.body.texture.height),
                );
                entry.body.rotation = Math.sin(tSec * 0.95 + entry.phase) * 0.28 + (tSec * entry.spinRate * 0.22 + entry.phase);
            } else if (entry.frames && entry.body instanceof PIXI.Sprite) {
                const frameIdx = ore3DFrameIndex(tSec, entry.phase, entry.spinRate, entry.frames.length);
                if (frameIdx !== entry.lastFrameIndex) {
                    entry.lastFrameIndex = frameIdx;
                    entry.body.texture = entry.frames[frameIdx]!;
                }
            } else {
                const rawRot = tSec * entry.spinRate + entry.phase;
                entry.body.rotation = ((rawRot % twoPi) + twoPi) % twoPi;
            }
        }

        if (entry.glint && !entry.glint.destroyed) {
            const maxAlpha = Math.min(0.28, spec.maxGlowAlpha);
            const minAlpha = maxAlpha * 0.55;
            const wave = 0.5 + 0.5 * Math.sin(tSec * (spec.rarity === 'jackpot' ? 3.8 : 2.8) + entry.phase);
            entry.glint.alpha = minAlpha + (maxAlpha - minAlpha) * wave;
            const s = 0.94 + 0.08 * wave;
            entry.glint.scale.set(s);
        }

        if (entry.shimmer && !entry.shimmer.destroyed) {
            const rawShimmerRot = tSec * -1.4 + entry.phase;
            entry.shimmer.rotation = ((rawShimmerRot % twoPi) + twoPi) % twoPi;
            const wave = 0.5 + 0.5 * Math.sin(tSec * 4.0 + entry.phase);
            entry.shimmer.alpha = 0.12 + 0.16 * wave;
            entry.shimmer.scale.set(0.85 + 0.18 * wave);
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
