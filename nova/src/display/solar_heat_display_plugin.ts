import { UUID } from 'nova_ecs/arg_types';
import { Optional } from 'nova_ecs/optional';
import { Plugin } from 'nova_ecs/plugin';
import { MovementStateComponent } from 'nova_ecs/plugins/movement_plugin';
import { TimeResource } from 'nova_ecs/plugins/time_plugin';
import { Query } from 'nova_ecs/query';
import { Resource } from 'nova_ecs/resource';
import { System } from 'nova_ecs/system';
import { SingletonComponent } from 'nova_ecs/world';
import * as PIXI from 'pixi.js';
import { isFfaMegaMode } from '../nova_plugin/conquest_config';
import { PlayerDeathComponent } from '../nova_plugin/death_plugin';
import { DestructionStartedComponent } from '../nova_plugin/destruction_state';
import { ShieldComponent } from '../nova_plugin/health_plugin';
import {
    MEGA_STAR_CORONA_RADIUS,
    MEGA_STAR_RADIUS,
} from '../nova_plugin/mega_system_layout';
import { PlayerShipSelector } from '../nova_plugin/player_ship_plugin';
import { PlayerStateComponent } from '../nova_plugin/player_state';
import { isFfaMegaRealmMode, RealmModeResource } from '../nova_plugin/realm';
import { ShipComponent } from '../nova_plugin/ship_plugin';
import { AnimationGraphic } from './animation_graphic';
import { AnimationGraphicComponent, ObjectDrawSystem } from './animation_graphic_plugin';
import { Space } from './space_resource';

/**
 * Outer radius where solar heating visuals begin ramping subtly before ships
 * enter the actual `MEGA_STAR_CORONA_RADIUS` (`340u`) damage zone.
 */
export const SOLAR_HEAT_VISUAL_RADIUS = MEGA_STAR_CORONA_RADIUS + 80;
const SOLAR_HEAT_MIN_ACTIVE = 0.02;
const MAX_SOLAR_EMBERS = 160;

const HULL_EMBER_COLORS = [0xfff2b2, 0xffc857, 0xff7b1c, 0xff4514] as const;
const SHIELD_FLECK_COLORS = [0xe8f9ff, 0x8be2ff, 0xffe49e] as const;

/**
 * Smooth 0..1 thermal intensity for a ship at `distFromStar` world units from
 * the central star `(0, 0)`. Ramps subtly from `SOLAR_HEAT_VISUAL_RADIUS`
 * (`420u`) into intense incandescence inside `MEGA_STAR_CORONA_RADIUS` (`340u`)
 * and peaks at `MEGA_STAR_RADIUS` (`175u`).
 */
export function computeSolarHeatIntensity(distFromStar: number): number {
    if (!Number.isFinite(distFromStar) || distFromStar >= SOLAR_HEAT_VISUAL_RADIUS) {
        return 0;
    }
    if (distFromStar <= MEGA_STAR_RADIUS) {
        return 1;
    }
    const linear = (SOLAR_HEAT_VISUAL_RADIUS - distFromStar)
        / (SOLAR_HEAT_VISUAL_RADIUS - MEGA_STAR_RADIUS);
    return Math.min(1, Math.max(0, linear * (0.35 + 0.65 * linear)));
}

const SOLAR_HEAT_WGSL = `
struct GlobalFilterUniforms {
  uInputSize: vec4<f32>,
  uInputPixel: vec4<f32>,
  uInputClamp: vec4<f32>,
  uOutputFrame: vec4<f32>,
  uGlobalFrame: vec4<f32>,
  uOutputTexture: vec4<f32>,
};

struct SolarHeatUniforms {
  uSunDir: vec2<f32>,
  uHeat: f32,
  uShielded: f32,
  uTime: f32,
};

@group(0) @binding(0) var<uniform> gfu: GlobalFilterUniforms;
@group(0) @binding(1) var uTexture: texture_2d<f32>;
@group(0) @binding(2) var uSampler: sampler;

@group(1) @binding(0) var<uniform> solarHeatUniforms: SolarHeatUniforms;

struct VSOutput {
  @builtin(position) position: vec4<f32>,
  @location(0) uv: vec2<f32>,
};

fn filterVertexPosition(aPosition: vec2<f32>) -> vec4<f32> {
  var position = aPosition * gfu.uOutputFrame.zw + gfu.uOutputFrame.xy;
  position.x = position.x * (2.0 / gfu.uOutputTexture.x) - 1.0;
  position.y = position.y * (2.0 * gfu.uOutputTexture.z / gfu.uOutputTexture.y) - gfu.uOutputTexture.z;
  return vec4<f32>(position, 0.0, 1.0);
}

fn filterTextureCoord(aPosition: vec2<f32>) -> vec2<f32> {
  return aPosition * (gfu.uOutputFrame.zw * gfu.uInputSize.zw);
}

fn sampleClampedAlpha(sampleUv: vec2<f32>) -> f32 {
  let clamped = clamp(sampleUv, gfu.uInputClamp.xy, gfu.uInputClamp.zw);
  let sampled = textureSample(uTexture, uSampler, clamped).a;
  let inBounds = sampleUv.x >= gfu.uInputClamp.x
    && sampleUv.x <= gfu.uInputClamp.z
    && sampleUv.y >= gfu.uInputClamp.y
    && sampleUv.y <= gfu.uInputClamp.w;
  return select(0.0, sampled, inBounds);
}

@vertex
fn mainVertex(@location(0) aPosition: vec2<f32>) -> VSOutput {
  return VSOutput(
    filterVertexPosition(aPosition),
    filterTextureCoord(aPosition),
  );
}

@fragment
fn mainFragment(
  @location(0) uv: vec2<f32>,
  @builtin(position) position: vec4<f32>,
) -> @location(0) vec4<f32> {
  let base = textureSample(uTexture, uSampler, uv);
  let px = gfu.uInputSize.zw;
  let sunDir = solarHeatUniforms.uSunDir;
  let perp = vec2<f32>(-sunDir.y, sunDir.x);

  // Sample strictly toward the Sun in uniform control flow to detect the exact
  // sun-facing silhouette leading edge of the 2D ship sprite.
  let aNearC = sampleClampedAlpha(uv + sunDir * (1.5 * px));
  let aNearL = sampleClampedAlpha(uv + (sunDir * 1.5 + perp * 0.7) * px);
  let aNearR = sampleClampedAlpha(uv + (sunDir * 1.5 - perp * 0.7) * px);
  let aMid = sampleClampedAlpha(uv + sunDir * (3.5 * px));
  let aDeep = sampleClampedAlpha(uv + sunDir * (6.5 * px));

  let outerA = min(aNearC, 0.5 * (aNearL + aNearR));
  let edgeHot = clamp(1.0 - outerA, 0.0, 1.0);
  let edgeWarm = clamp(1.0 - aMid, 0.0, 1.0);
  let edgeSoak = clamp(1.0 - aDeep, 0.0, 1.0);

  let heat = solarHeatUniforms.uHeat;
  let shielded = solarHeatUniforms.uShielded;
  let t = solarHeatUniforms.uTime;
  let flicker = 0.88 + 0.12 * sin(t * 11.0 + uv.x * 85.0 + uv.y * 85.0);

  let hullGlow = vec3<f32>(1.0, 0.34, 0.06) * (edgeSoak * 0.42)
    + vec3<f32>(1.0, 0.62, 0.16) * (edgeWarm * 0.72)
    + vec3<f32>(1.0, 0.94, 0.72) * (edgeHot * 0.95);
  let shieldReflect = vec3<f32>(1.0, 0.74, 0.36) * (edgeWarm * 0.24)
    + vec3<f32>(1.0, 0.92, 0.72) * (edgeHot * 0.34);

  let glow = mix(hullGlow, shieldReflect, clamp(shielded, 0.0, 1.0)) * (heat * flicker);
  let litRgb = min(vec3<f32>(base.a), base.rgb + glow * base.a);
  return vec4<f32>(litRgb, base.a);
}
`;

const SOLAR_HEAT_FRAG = `
in vec2 vTextureCoord;
out vec4 finalColor;

uniform sampler2D uTexture;
uniform vec4 uInputSize;
uniform vec4 uInputClamp;
uniform vec2 uSunDir;
uniform float uHeat;
uniform float uShielded;
uniform float uTime;

float sampleClampedAlpha(vec2 sampleUv) {
    vec2 clamped = clamp(sampleUv, uInputClamp.xy, uInputClamp.zw);
    float sampled = texture(uTexture, clamped).a;
    bool inBounds = sampleUv.x >= uInputClamp.x
        && sampleUv.x <= uInputClamp.z
        && sampleUv.y >= uInputClamp.y
        && sampleUv.y <= uInputClamp.w;
    return inBounds ? sampled : 0.0;
}

void main(void) {
    vec4 base = texture(uTexture, vTextureCoord);
    vec2 px = uInputSize.zw;
    vec2 perp = vec2(-uSunDir.y, uSunDir.x);

    float aNearC = sampleClampedAlpha(vTextureCoord + uSunDir * (1.5 * px));
    float aNearL = sampleClampedAlpha(vTextureCoord + (uSunDir * 1.5 + perp * 0.7) * px);
    float aNearR = sampleClampedAlpha(vTextureCoord + (uSunDir * 1.5 - perp * 0.7) * px);
    float aMid = sampleClampedAlpha(vTextureCoord + uSunDir * (3.5 * px));
    float aDeep = sampleClampedAlpha(vTextureCoord + uSunDir * (6.5 * px));

    float outerA = min(aNearC, 0.5 * (aNearL + aNearR));
    float edgeHot = clamp(1.0 - outerA, 0.0, 1.0);
    float edgeWarm = clamp(1.0 - aMid, 0.0, 1.0);
    float edgeSoak = clamp(1.0 - aDeep, 0.0, 1.0);

    float flicker = 0.88 + 0.12 * sin(uTime * 11.0 + vTextureCoord.x * 85.0 + vTextureCoord.y * 85.0);

    vec3 hullGlow = vec3(1.0, 0.34, 0.06) * (edgeSoak * 0.42)
        + vec3(1.0, 0.62, 0.16) * (edgeWarm * 0.72)
        + vec3(1.0, 0.94, 0.72) * (edgeHot * 0.95);
    vec3 shieldReflect = vec3(1.0, 0.74, 0.36) * (edgeWarm * 0.24)
        + vec3(1.0, 0.92, 0.72) * (edgeHot * 0.34);

    vec3 glow = mix(hullGlow, shieldReflect, clamp(uShielded, 0.0, 1.0)) * (uHeat * flicker);
    vec3 litRgb = min(vec3(base.a), base.rgb + glow * base.a);
    finalColor = vec4(litRgb, base.a);
}
`;

interface SolarHeatUniformValues {
    uSunDir: Float32Array;
    uHeat: number;
    uShielded: number;
    uTime: number;
}

export interface SolarHeatFilterHandle {
    update(sunDirX: number, sunDirY: number, heat: number, shielded: boolean, timeSec: number): void;
    destroy(): void;
}

class SolarHeatRimFilter extends PIXI.Filter implements SolarHeatFilterHandle {
    readonly uniformValues: SolarHeatUniformValues;

    constructor(glProgram: PIXI.GlProgram, gpuProgram: PIXI.GpuProgram) {
        const sunDir = new Float32Array([1, 0]);
        const solarHeatUniforms = new PIXI.UniformGroup({
            uSunDir: { value: sunDir, type: 'vec2<f32>' },
            uHeat: { value: 0, type: 'f32' },
            uShielded: { value: 0, type: 'f32' },
            uTime: { value: 0, type: 'f32' },
        });
        super({
            glProgram,
            gpuProgram,
            padding: 10,
            resolution: 'inherit',
            resources: { solarHeatUniforms },
        });
        this.uniformValues = solarHeatUniforms.uniforms as unknown as SolarHeatUniformValues;
    }

    update(sunDirX: number, sunDirY: number, heat: number, shielded: boolean, timeSec: number): void {
        this.uniformValues.uSunDir[0] = sunDirX;
        this.uniformValues.uSunDir[1] = sunDirY;
        this.uniformValues.uHeat = heat;
        this.uniformValues.uShielded = shielded ? 1 : 0;
        this.uniformValues.uTime = timeSec;
    }
}

let sharedPrograms: { glProgram: PIXI.GlProgram; gpuProgram: PIXI.GpuProgram } | null | undefined;

function getSharedSolarHeatPrograms(): { glProgram: PIXI.GlProgram; gpuProgram: PIXI.GpuProgram } | undefined {
    if (sharedPrograms !== undefined) {
        return sharedPrograms ?? undefined;
    }
    if (typeof document === 'undefined') {
        return undefined;
    }
    try {
        const glProgram = PIXI.GlProgram.from({
            vertex: PIXI.defaultFilterVert,
            fragment: SOLAR_HEAT_FRAG,
            name: 'solar-heat-rim-filter',
        });
        const gpuProgram = PIXI.GpuProgram.from({
            vertex: {
                source: SOLAR_HEAT_WGSL,
                entryPoint: 'mainVertex',
            },
            fragment: {
                source: SOLAR_HEAT_WGSL,
                entryPoint: 'mainFragment',
            },
        });
        sharedPrograms = { glProgram, gpuProgram };
        return sharedPrograms;
    } catch (err) {
        console.warn('Failed to compile solar heat rim shader programs', err);
        sharedPrograms = null;
        return undefined;
    }
}

function createSolarHeatFilter(): SolarHeatRimFilter | undefined {
    const programs = getSharedSolarHeatPrograms();
    if (!programs) {
        return undefined;
    }
    try {
        return new SolarHeatRimFilter(programs.glProgram, programs.gpuProgram);
    } catch (err) {
        console.warn('Failed to instantiate SolarHeatRimFilter', err);
        return undefined;
    }
}

function attachFilterToContainer(container: PIXI.Container, filter: PIXI.Filter): void {
    const existing = container.filters;
    if (!existing || existing.length === 0) {
        container.filters = [filter];
    } else if (!existing.includes(filter)) {
        container.filters = [...existing, filter];
    }
}

function detachFilterFromContainer(container: PIXI.Container, filter: PIXI.Filter): void {
    const existing = container.filters;
    if (!existing || existing.length === 0) {
        return;
    }
    const next = existing.filter(entry => entry !== filter);
    container.filters = next.length > 0 ? next : null;
}

interface AttachedFilterEntry {
    filter: PIXI.Filter & SolarHeatFilterHandle;
    graphic: AnimationGraphic;
}

interface SolarEmber {
    x: number;
    y: number;
    vx: number;
    vy: number;
    size: number;
    color: number;
    life: number;
    maxLife: number;
}

export interface SolarHeatDisplayState {
    overlay?: PIXI.Graphics;
    attachedFilters: Map<string, AttachedFilterEntry>;
    embers: SolarEmber[];
    emberAccum: Map<string, number>;
    activeShipCount: number;
    wasDrawn: boolean;
    createFilter: () => (PIXI.Filter & SolarHeatFilterHandle) | undefined;
}

export const SolarHeatDisplayResource =
    new Resource<SolarHeatDisplayState>('SolarHeatDisplayResource');

const SolarHeatShipsQuery = new Query([
    UUID,
    ShipComponent,
    MovementStateComponent,
    AnimationGraphicComponent,
    Optional(ShieldComponent),
    Optional(PlayerDeathComponent),
    Optional(DestructionStartedComponent),
] as const, 'SolarHeatShips');

const SolarHeatPlayerQuery = new Query([
    PlayerShipSelector,
    Optional(PlayerStateComponent),
] as const, 'SolarHeatPlayer');

function releaseFilterEntry(entry: AttachedFilterEntry): void {
    if (!entry.graphic.managed.disposed && !entry.graphic.container.destroyed) {
        detachFilterFromContainer(entry.graphic.container, entry.filter);
    }
    entry.filter.destroy();
}

function releaseAllFilters(state: SolarHeatDisplayState): void {
    for (const entry of state.attachedFilters.values()) {
        releaseFilterEntry(entry);
    }
    state.attachedFilters.clear();
    state.emberAccum.clear();
}

function shipVisualRadius(graphic: AnimationGraphic): number {
    const span = Math.max(graphic.size.x, graphic.size.y);
    if (span <= 0) {
        return 24;
    }
    return Math.max(16, Math.min(64, span * 0.56));
}

function lerpChannel(a: number, b: number, t: number): number {
    return Math.round(a + (b - a) * t);
}

function blendHex(a: number, b: number, t: number): number {
    const clamped = Math.min(1, Math.max(0, t));
    const r = lerpChannel((a >> 16) & 0xff, (b >> 16) & 0xff, clamped);
    const g = lerpChannel((a >> 8) & 0xff, (b >> 8) & 0xff, clamped);
    const bl = lerpChannel(a & 0xff, b & 0xff, clamped);
    return (r << 16) | (g << 8) | bl;
}

const SolarHeatDisplaySystem = new System({
    name: 'SolarHeatDisplaySystem',
    after: [ObjectDrawSystem],
    args: [
        SingletonComponent,
        Space,
        TimeResource,
        SolarHeatPlayerQuery,
        SolarHeatShipsQuery,
        SolarHeatDisplayResource,
        Optional(RealmModeResource),
    ] as const,
    step(_singleton, space, time, players, ships, state, realmMode) {
        const playerRow = players[0];
        const inMega = isFfaMegaRealmMode(realmMode)
            || Boolean(playerRow && isFfaMegaMode(playerRow[1]));

        if (!inMega) {
            if (state.attachedFilters.size > 0) {
                releaseAllFilters(state);
            }
            if (state.embers.length > 0) {
                state.embers.length = 0;
            }
            if (state.overlay && state.wasDrawn) {
                state.overlay.clear();
                state.wasDrawn = false;
            }
            state.activeShipCount = 0;
            return;
        }

        const dt = Math.min(0.1, Math.max(0.001, time.delta_s || 0.016));
        const timeSec = (time.time * 0.001) % 1000;
        const activeThisFrame = new Set<string>();
        let drewAnything = false;

        const ensureOverlay = (): PIXI.Graphics => {
            if (!state.overlay || state.overlay.destroyed) {
                const gfx = new PIXI.Graphics();
                gfx.label = 'SolarHeatOverlay';
                gfx.zIndex = 11;
                gfx.blendMode = 'add';
                space.addChild(gfx);
                state.overlay = gfx;
            }
            return state.overlay;
        };

        if (state.overlay && state.wasDrawn && !state.overlay.destroyed) {
            state.overlay.clear();
            state.wasDrawn = false;
        }

        for (let i = 0; i < ships.length; i++) {
            const [uuid, , movement, graphic, shield, playerDeath, destroying] = ships[i]!;
            if (
                playerDeath
                || destroying
                || graphic.managed.disposed
                || graphic.container.destroyed
                || !graphic.container.visible
                || graphic.container.alpha <= 0.01
            ) {
                continue;
            }
            const px = movement.position.x;
            const py = movement.position.y;
            const dist = Math.hypot(px, py);
            const heat = computeSolarHeatIntensity(dist);
            if (heat <= SOLAR_HEAT_MIN_ACTIVE) {
                continue;
            }

            activeThisFrame.add(uuid);
            const invDist = dist > 1e-4 ? 1 / dist : 0;
            const sunDirX = dist > 1e-4 ? -px * invDist : 1;
            const sunDirY = dist > 1e-4 ? -py * invDist : 0;
            const perpX = -sunDirY;
            const perpY = sunDirX;
            const shielded = (shield?.current ?? 0) > 0;
            const shieldRatio = shield && shield.max > 0
                ? Math.min(1, Math.max(0, shield.current / shield.max))
                : 0;

            // Layer 1: Directional 2D silhouette rim shader on the ship sprite
            let filterEntry = state.attachedFilters.get(uuid);
            if (filterEntry && filterEntry.graphic !== graphic) {
                releaseFilterEntry(filterEntry);
                state.attachedFilters.delete(uuid);
                filterEntry = undefined;
            }
            if (!filterEntry) {
                const filter = state.createFilter();
                if (filter) {
                    attachFilterToContainer(graphic.container, filter);
                    filterEntry = { filter, graphic };
                    state.attachedFilters.set(uuid, filterEntry);
                }
            }
            if (filterEntry) {
                filterEntry.filter.update(sunDirX, sunDirY, heat, shielded, timeSec);
            }

            // Layer 2: Sun-facing curved shield deflection arc when shields hold
            const radius = shipVisualRadius(graphic);
            if (shielded) {
                const overlay = ensureOverlay();
                const sunAngle = Math.atan2(sunDirY, sunDirX);
                const spread = 0.68 + 0.34 * heat;
                const stress = Math.min(1, heat * 0.65 + (1 - shieldRatio) * 0.65);
                const pulseFreq = shieldRatio < 0.35 ? 24 : 13;
                const shimmer = 0.78 + 0.22 * Math.sin(timeSec * pulseFreq + (i * 1.7));
                const outerColor = blendHex(0x4fc3ff, 0xff9b36, stress);
                const innerColor = blendHex(0xd8f6ff, 0xffe49e, stress * 0.85);

                const outerStart = sunAngle - spread;
                const outerEnd = sunAngle + spread;
                overlay.moveTo(
                    px + Math.cos(outerStart) * radius,
                    py + Math.sin(outerStart) * radius,
                );
                overlay.arc(px, py, radius, outerStart, outerEnd).stroke({
                    width: 3.4,
                    color: outerColor,
                    alpha: (0.14 + 0.30 * heat) * shimmer,
                    cap: 'round',
                });

                const coreSpread = spread * 0.68;
                const coreStart = sunAngle - coreSpread;
                const coreEnd = sunAngle + coreSpread;
                overlay.moveTo(
                    px + Math.cos(coreStart) * (radius + 0.5),
                    py + Math.sin(coreStart) * (radius + 0.5),
                );
                overlay.arc(px, py, radius + 0.5, coreStart, coreEnd).stroke({
                    width: 1.4,
                    color: innerColor,
                    alpha: (0.30 + 0.52 * heat) * shimmer,
                    cap: 'round',
                });
                drewAnything = true;
            }

            // Layer 3: Crisp EV Nova 1-2px ablation sparks streaming anti-sunward
            const spawnRate = shielded
                ? (heat > 0.42 ? (heat - 0.42) * 14 : 0)
                : 8 + heat * 36;
            if (spawnRate > 0 && state.embers.length < MAX_SOLAR_EMBERS) {
                let accum = (state.emberAccum.get(uuid) ?? 0) + spawnRate * dt;
                const palette = shielded ? SHIELD_FLECK_COLORS : HULL_EMBER_COLORS;
                while (accum >= 1 && state.embers.length < MAX_SOLAR_EMBERS) {
                    accum -= 1;
                    const lateral = (Math.random() - 0.5) * radius * 1.35;
                    const edgeDist = radius * (shielded ? 0.92 : 0.48 + Math.random() * 0.25);
                    const ex = px + sunDirX * edgeDist + perpX * lateral;
                    const ey = py + sunDirY * edgeDist + perpY * lateral;
                    const blowAngle = Math.atan2(-sunDirY, -sunDirX) + (Math.random() - 0.5) * 0.65;
                    const blowSpeed = (shielded ? 45 : 55) + Math.random() * (65 + heat * 70);
                    const maxLife = (shielded ? 0.14 : 0.20) + Math.random() * 0.24;
                    state.embers.push({
                        x: ex,
                        y: ey,
                        vx: movement.velocity.x * 0.3 + Math.cos(blowAngle) * blowSpeed,
                        vy: movement.velocity.y * 0.3 + Math.sin(blowAngle) * blowSpeed,
                        size: shielded ? 1.3 + Math.random() * 0.6 : 1.4 + Math.random() * 1.0,
                        color: palette[Math.floor(Math.random() * palette.length)]!,
                        life: maxLife,
                        maxLife,
                    });
                }
                state.emberAccum.set(uuid, accum);
            }
        }

        // Detach and destroy filters on any ship that left the solar zone or died
        for (const [uuid, entry] of [...state.attachedFilters]) {
            if (!activeThisFrame.has(uuid)) {
                releaseFilterEntry(entry);
                state.attachedFilters.delete(uuid);
                state.emberAccum.delete(uuid);
            }
        }

        // Advance and render crisp EV Nova pixel embers
        if (state.embers.length > 0) {
            const overlay = ensureOverlay();
            let writeIdx = 0;
            for (let i = 0; i < state.embers.length; i++) {
                const ember = state.embers[i]!;
                ember.life -= dt;
                if (ember.life <= 0) {
                    continue;
                }
                ember.x += ember.vx * dt;
                ember.y += ember.vy * dt;
                const alpha = Math.min(1, Math.max(0, ember.life / ember.maxLife));
                const half = ember.size * 0.5;
                overlay.rect(ember.x - half, ember.y - half, ember.size, ember.size).fill({
                    color: ember.color,
                    alpha: alpha * 0.92,
                });
                state.embers[writeIdx++] = ember;
                drewAnything = true;
            }
            state.embers.length = writeIdx;
        }

        state.activeShipCount = activeThisFrame.size;
        state.wasDrawn = drewAnything;
    },
});

export const SolarHeatDisplayPlugin: Plugin = {
    name: 'SolarHeatDisplayPlugin',
    build(world) {
        world.resources.set(SolarHeatDisplayResource, {
            attachedFilters: new Map(),
            embers: [],
            emberAccum: new Map(),
            activeShipCount: 0,
            wasDrawn: false,
            createFilter: createSolarHeatFilter,
        });
        world.addSystem(SolarHeatDisplaySystem);
    },
    remove(world) {
        world.removeSystem(SolarHeatDisplaySystem);
        const state = world.resources.get(SolarHeatDisplayResource);
        if (state) {
            releaseAllFilters(state);
            state.embers.length = 0;
            if (state.overlay && !state.overlay.destroyed) {
                state.overlay.destroy();
            }
        }
        world.resources.delete(SolarHeatDisplayResource);
    },
};
