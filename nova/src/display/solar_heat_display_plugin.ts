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
const MAX_SOLAR_EMBERS = 180;
const MAX_SOLAR_FLAMES = 96;
const MAX_SOLAR_SMOKE = 96;

const HULL_EMBER_COLORS = [0xfff2b2, 0xffc857, 0xff7b1c, 0xff4514] as const;
const FLAME_STREAK_COLORS = [0xffe47a, 0xffa024, 0xff5a12, 0xe82a08] as const;
const SMOKE_PUFF_COLORS = [0x26140e, 0x3b1f14, 0x522816] as const;

/**
 * Smooth 0..1 thermal intensity for a ship at `distFromStar` world units from
 * the central star `(0, 0)`. Ramps smoothly from `SOLAR_HEAT_VISUAL_RADIUS`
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
    return Math.min(1, Math.max(0, linear * (0.45 + 0.55 * linear)));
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
  let px = gfu.uInputSize.zw;
  let sunDir = solarHeatUniforms.uSunDir;
  let perp = vec2<f32>(-sunDir.y, sunDir.x);
  let heat = solarHeatUniforms.uHeat;
  let shielded = clamp(solarHeatUniforms.uShielded, 0.0, 1.0);
  let t = solarHeatUniforms.uTime;

  // Wide multi-tap sunward silhouette depth sampling in uniform control flow
  // so heating penetrates deeply into the sun-facing 35-45% of the ship sprite.
  let aNearC = sampleClampedAlpha(uv + sunDir * (1.5 * px));
  let aNearL = sampleClampedAlpha(uv + (sunDir * 1.5 + perp * 0.8) * px);
  let aNearR = sampleClampedAlpha(uv + (sunDir * 1.5 - perp * 0.8) * px);
  let aMid = sampleClampedAlpha(uv + sunDir * (4.5 * px));
  let aWarm = sampleClampedAlpha(uv + sunDir * (9.0 * px));
  let aDeep = sampleClampedAlpha(uv + sunDir * (15.0 * px));
  let aFar = sampleClampedAlpha(uv + sunDir * (23.0 * px));

  let outerA = min(aNearC, 0.5 * (aNearL + aNearR));
  let edgeBlaze = clamp(1.0 - outerA, 0.0, 1.0);
  let edgeMolten = clamp(1.0 - aMid, 0.0, 1.0);
  let edgeCrimson = clamp(1.0 - aWarm, 0.0, 1.0);
  let edgeSoak = clamp(1.0 - 0.5 * (aDeep + aFar), 0.0, 1.0);

  // Subtle thermal heat-haze shimmer/deformation strictly on the hot sun-facing side
  let texCoordPx = uv * gfu.uInputSize.xy;
  let alongPerp = dot(texCoordPx, perp);
  let alongSun = dot(texCoordPx, sunDir);
  let intensity = heat * mix(1.0, 0.76, shielded);
  let warpMask = (edgeCrimson * 0.65 + edgeBlaze * 0.35) * intensity;
  let warpPx = sin(t * 19.0 + alongPerp * 0.48 + alongSun * 0.24) * 1.45 * warpMask;
  let warpedUv = clamp(uv + perp * (warpPx * px), gfu.uInputClamp.xy, gfu.uInputClamp.zw);
  let base = textureSample(uTexture, uSampler, warpedUv);

  let flicker = 0.86 + 0.14 * sin(t * 13.0 + alongPerp * 0.32 + alongSun * 0.18);

  // Shift heated hull plating itself redder/hotter before adding incandescent glow
  let tintAmount = clamp(edgeSoak * intensity * 0.78, 0.0, 0.78);
  let heatedBase = mix(base.rgb, base.rgb * vec3<f32>(1.22, 0.54, 0.28), tintAmount);

  let glow = (
    vec3<f32>(0.88, 0.14, 0.02) * (edgeSoak * 0.58)
    + vec3<f32>(1.0, 0.34, 0.04) * (edgeCrimson * 0.78)
    + vec3<f32>(1.0, 0.66, 0.14) * (edgeMolten * 0.92)
    + vec3<f32>(1.0, 0.95, 0.76) * (edgeBlaze * 1.15)
  ) * (intensity * flicker);

  let litRgb = min(vec3<f32>(base.a), heatedBase + glow * base.a);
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
    vec2 px = uInputSize.zw;
    vec2 perp = vec2(-uSunDir.y, uSunDir.x);
    float shielded = clamp(uShielded, 0.0, 1.0);

    float aNearC = sampleClampedAlpha(vTextureCoord + uSunDir * (1.5 * px));
    float aNearL = sampleClampedAlpha(vTextureCoord + (uSunDir * 1.5 + perp * 0.8) * px);
    float aNearR = sampleClampedAlpha(vTextureCoord + (uSunDir * 1.5 - perp * 0.8) * px);
    float aMid = sampleClampedAlpha(vTextureCoord + uSunDir * (4.5 * px));
    float aWarm = sampleClampedAlpha(vTextureCoord + uSunDir * (9.0 * px));
    float aDeep = sampleClampedAlpha(vTextureCoord + uSunDir * (15.0 * px));
    float aFar = sampleClampedAlpha(vTextureCoord + uSunDir * (23.0 * px));

    float outerA = min(aNearC, 0.5 * (aNearL + aNearR));
    float edgeBlaze = clamp(1.0 - outerA, 0.0, 1.0);
    float edgeMolten = clamp(1.0 - aMid, 0.0, 1.0);
    float edgeCrimson = clamp(1.0 - aWarm, 0.0, 1.0);
    float edgeSoak = clamp(1.0 - 0.5 * (aDeep + aFar), 0.0, 1.0);

    vec2 texCoordPx = vTextureCoord * uInputSize.xy;
    float alongPerp = dot(texCoordPx, perp);
    float alongSun = dot(texCoordPx, uSunDir);
    float intensity = uHeat * mix(1.0, 0.76, shielded);
    float warpMask = (edgeCrimson * 0.65 + edgeBlaze * 0.35) * intensity;
    float warpPx = sin(uTime * 19.0 + alongPerp * 0.48 + alongSun * 0.24) * 1.45 * warpMask;
    vec2 warpedUv = clamp(vTextureCoord + perp * (warpPx * px), uInputClamp.xy, uInputClamp.zw);
    vec4 base = texture(uTexture, warpedUv);

    float flicker = 0.86 + 0.14 * sin(uTime * 13.0 + alongPerp * 0.32 + alongSun * 0.18);
    float tintAmount = clamp(edgeSoak * intensity * 0.78, 0.0, 0.78);
    vec3 heatedBase = mix(base.rgb, base.rgb * vec3(1.22, 0.54, 0.28), tintAmount);

    vec3 glow = (
        vec3(0.88, 0.14, 0.02) * (edgeSoak * 0.58)
        + vec3(1.0, 0.34, 0.04) * (edgeCrimson * 0.78)
        + vec3(1.0, 0.66, 0.14) * (edgeMolten * 0.92)
        + vec3(1.0, 0.95, 0.76) * (edgeBlaze * 1.15)
    ) * (intensity * flicker);

    vec3 litRgb = min(vec3(base.a), heatedBase + glow * base.a);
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
            padding: 14,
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

interface SolarFlameStreak {
    x: number;
    y: number;
    vx: number;
    vy: number;
    length: number;
    width: number;
    color: number;
    life: number;
    maxLife: number;
}

interface SolarSmokePuff {
    x: number;
    y: number;
    vx: number;
    vy: number;
    radius: number;
    growRate: number;
    color: number;
    life: number;
    maxLife: number;
}

export interface SolarHeatDisplayState {
    overlay?: PIXI.Graphics;
    smokeOverlay?: PIXI.Graphics;
    attachedFilters: Map<string, AttachedFilterEntry>;
    embers: SolarEmber[];
    flames: SolarFlameStreak[];
    smoke: SolarSmokePuff[];
    emberAccum: Map<string, number>;
    flameAccum: Map<string, number>;
    smokeAccum: Map<string, number>;
    activeShipCount: number;
    wasDrawn: boolean;
    smokeWasDrawn: boolean;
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
    state.flameAccum.clear();
    state.smokeAccum.clear();
}

function shipVisualRadius(graphic: AnimationGraphic): number {
    const span = Math.max(graphic.size.x, graphic.size.y);
    if (span <= 0) {
        return 22;
    }
    return Math.max(14, Math.min(58, span * 0.46));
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
            if (state.embers.length > 0) state.embers.length = 0;
            if (state.flames.length > 0) state.flames.length = 0;
            if (state.smoke.length > 0) state.smoke.length = 0;
            state.emberAccum.clear();
            state.flameAccum.clear();
            state.smokeAccum.clear();
            if (state.overlay && state.wasDrawn && !state.overlay.destroyed) {
                state.overlay.clear();
                state.wasDrawn = false;
            }
            if (state.smokeOverlay && state.smokeWasDrawn && !state.smokeOverlay.destroyed) {
                state.smokeOverlay.clear();
                state.smokeWasDrawn = false;
            }
            state.activeShipCount = 0;
            return;
        }

        const dt = Math.min(0.1, Math.max(0.001, time.delta_s || 0.016));
        const timeSec = (time.time * 0.001) % 1000;
        const activeThisFrame = new Set<string>();
        let drewFire = false;
        let drewSmoke = false;

        const ensureOverlay = (): PIXI.Graphics => {
            if (!state.overlay || state.overlay.destroyed) {
                const gfx = new PIXI.Graphics();
                gfx.label = 'SolarHeatFireOverlay';
                gfx.zIndex = 11;
                gfx.blendMode = 'add';
                space.addChild(gfx);
                state.overlay = gfx;
            }
            return state.overlay;
        };

        const ensureSmokeOverlay = (): PIXI.Graphics => {
            if (!state.smokeOverlay || state.smokeOverlay.destroyed) {
                const gfx = new PIXI.Graphics();
                gfx.label = 'SolarHeatSmokeOverlay';
                gfx.zIndex = 10.5;
                gfx.blendMode = 'normal';
                space.addChild(gfx);
                state.smokeOverlay = gfx;
            }
            return state.smokeOverlay;
        };

        if (state.overlay && state.wasDrawn && !state.overlay.destroyed) {
            state.overlay.clear();
            state.wasDrawn = false;
        }
        if (state.smokeOverlay && state.smokeWasDrawn && !state.smokeOverlay.destroyed) {
            state.smokeOverlay.clear();
            state.smokeWasDrawn = false;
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
            const intensity = shielded ? heat * 0.76 : heat;

            // Layer 1: Directional ship-sprite heating, reddening & thermal shimmer shader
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

            const radius = shipVisualRadius(graphic);
            const antiSunAngle = Math.atan2(-sunDirY, -sunDirX);

            // Layer 2: Fiery licking plasma streaks peeling off the sun-facing hull edge
            const flameRate = 6 + intensity * 30;
            if (state.flames.length < MAX_SOLAR_FLAMES) {
                let fAccum = (state.flameAccum.get(uuid) ?? 0) + flameRate * dt;
                while (fAccum >= 1 && state.flames.length < MAX_SOLAR_FLAMES) {
                    fAccum -= 1;
                    const lateral = (Math.random() - 0.5) * radius * 1.2;
                    const edgeDist = radius * (0.35 + Math.random() * 0.32);
                    const fx = px + sunDirX * edgeDist + perpX * lateral;
                    const fy = py + sunDirY * edgeDist + perpY * lateral;
                    const angle = antiSunAngle + (Math.random() - 0.5) * 0.55;
                    const speed = 55 + Math.random() * (65 + intensity * 75);
                    const maxLife = 0.14 + Math.random() * 0.16;
                    state.flames.push({
                        x: fx,
                        y: fy,
                        vx: movement.velocity.x * 0.35 + Math.cos(angle) * speed,
                        vy: movement.velocity.y * 0.35 + Math.sin(angle) * speed,
                        length: 5 + Math.random() * (6 + intensity * 6),
                        width: 1.5 + Math.random() * 1.4,
                        color: FLAME_STREAK_COLORS[Math.floor(Math.random() * FLAME_STREAK_COLORS.length)]!,
                        life: maxLife,
                        maxLife,
                    });
                }
                state.flameAccum.set(uuid, fAccum);
            }

            // Layer 3: Scorched charcoal/amber smoke wisps trailing off the hot side
            const smokeRate = 4 + intensity * 18;
            if (state.smoke.length < MAX_SOLAR_SMOKE) {
                let sAccum = (state.smokeAccum.get(uuid) ?? 0) + smokeRate * dt;
                while (sAccum >= 1 && state.smoke.length < MAX_SOLAR_SMOKE) {
                    sAccum -= 1;
                    const lateral = (Math.random() - 0.5) * radius * 1.1;
                    const edgeDist = radius * (0.28 + Math.random() * 0.28);
                    const sx = px + sunDirX * edgeDist + perpX * lateral;
                    const sy = py + sunDirY * edgeDist + perpY * lateral;
                    const angle = antiSunAngle + (Math.random() - 0.5) * 0.65;
                    const speed = 28 + Math.random() * (34 + intensity * 35);
                    const maxLife = 0.34 + Math.random() * 0.32;
                    state.smoke.push({
                        x: sx,
                        y: sy,
                        vx: movement.velocity.x * 0.25 + Math.cos(angle) * speed,
                        vy: movement.velocity.y * 0.25 + Math.sin(angle) * speed,
                        radius: 2.8 + Math.random() * 2.2,
                        growRate: 8 + Math.random() * 6,
                        color: SMOKE_PUFF_COLORS[Math.floor(Math.random() * SMOKE_PUFF_COLORS.length)]!,
                        life: maxLife,
                        maxLife,
                    });
                }
                state.smokeAccum.set(uuid, sAccum);
            }

            // Layer 4: Crisp EV Nova 1-2px glowing sparks whipping anti-sunward
            const emberRate = 7 + intensity * 34;
            if (state.embers.length < MAX_SOLAR_EMBERS) {
                let eAccum = (state.emberAccum.get(uuid) ?? 0) + emberRate * dt;
                while (eAccum >= 1 && state.embers.length < MAX_SOLAR_EMBERS) {
                    eAccum -= 1;
                    const lateral = (Math.random() - 0.5) * radius * 1.3;
                    const edgeDist = radius * (0.40 + Math.random() * 0.28);
                    const ex = px + sunDirX * edgeDist + perpX * lateral;
                    const ey = py + sunDirY * edgeDist + perpY * lateral;
                    const angle = antiSunAngle + (Math.random() - 0.5) * 0.7;
                    const speed = 60 + Math.random() * (75 + intensity * 80);
                    const maxLife = 0.18 + Math.random() * 0.24;
                    state.embers.push({
                        x: ex,
                        y: ey,
                        vx: movement.velocity.x * 0.3 + Math.cos(angle) * speed,
                        vy: movement.velocity.y * 0.3 + Math.sin(angle) * speed,
                        size: 1.4 + Math.random() * 1.0,
                        color: HULL_EMBER_COLORS[Math.floor(Math.random() * HULL_EMBER_COLORS.length)]!,
                        life: maxLife,
                        maxLife,
                    });
                }
                state.emberAccum.set(uuid, eAccum);
            }
        }

        // Detach and destroy filters on any ship that left the solar zone or died
        for (const [uuid, entry] of [...state.attachedFilters]) {
            if (!activeThisFrame.has(uuid)) {
                releaseFilterEntry(entry);
                state.attachedFilters.delete(uuid);
            }
        }
        // Prune spawn accumulators independently of attachedFilters so shader creation
        // failures cannot leak stale ship UUIDs.
        for (const uuid of state.emberAccum.keys()) {
            if (!activeThisFrame.has(uuid)) state.emberAccum.delete(uuid);
        }
        for (const uuid of state.flameAccum.keys()) {
            if (!activeThisFrame.has(uuid)) state.flameAccum.delete(uuid);
        }
        for (const uuid of state.smokeAccum.keys()) {
            if (!activeThisFrame.has(uuid)) state.smokeAccum.delete(uuid);
        }

        // Advance and render scorched smoke puffs (normal blend, behind fire)
        if (state.smoke.length > 0) {
            const smokeOverlay = ensureSmokeOverlay();
            let writeIdx = 0;
            for (let i = 0; i < state.smoke.length; i++) {
                const puff = state.smoke[i]!;
                puff.life -= dt;
                if (puff.life <= 0) continue;
                puff.x += puff.vx * dt;
                puff.y += puff.vy * dt;
                puff.radius += puff.growRate * dt;
                const lifeFrac = Math.min(1, Math.max(0, puff.life / puff.maxLife));
                smokeOverlay.circle(puff.x, puff.y, puff.radius).fill({
                    color: puff.color,
                    alpha: lifeFrac * 0.42,
                });
                state.smoke[writeIdx++] = puff;
                drewSmoke = true;
            }
            state.smoke.length = writeIdx;
        }

        // Advance and render fiery plasma licks & crisp EV Nova pixel embers
        if (state.flames.length > 0 || state.embers.length > 0) {
            const overlay = ensureOverlay();

            let flameWrite = 0;
            for (let i = 0; i < state.flames.length; i++) {
                const flame = state.flames[i]!;
                flame.life -= dt;
                if (flame.life <= 0) continue;
                flame.x += flame.vx * dt;
                flame.y += flame.vy * dt;
                const lifeFrac = Math.min(1, Math.max(0, flame.life / flame.maxLife));
                const speed = Math.hypot(flame.vx, flame.vy);
                const dirX = speed > 1 ? flame.vx / speed : 1;
                const dirY = speed > 1 ? flame.vy / speed : 0;
                const tailLen = flame.length * (0.45 + 0.55 * lifeFrac);
                overlay.moveTo(flame.x, flame.y);
                overlay.lineTo(flame.x - dirX * tailLen, flame.y - dirY * tailLen).stroke({
                    width: flame.width * (0.6 + 0.4 * lifeFrac),
                    color: flame.color,
                    alpha: lifeFrac * 0.85,
                    cap: 'round',
                });
                state.flames[flameWrite++] = flame;
                drewFire = true;
            }
            state.flames.length = flameWrite;

            let emberWrite = 0;
            for (let i = 0; i < state.embers.length; i++) {
                const ember = state.embers[i]!;
                ember.life -= dt;
                if (ember.life <= 0) continue;
                ember.x += ember.vx * dt;
                ember.y += ember.vy * dt;
                const alpha = Math.min(1, Math.max(0, ember.life / ember.maxLife));
                const half = ember.size * 0.5;
                overlay.rect(ember.x - half, ember.y - half, ember.size, ember.size).fill({
                    color: ember.color,
                    alpha: alpha * 0.94,
                });
                state.embers[emberWrite++] = ember;
                drewFire = true;
            }
            state.embers.length = emberWrite;
        }

        state.activeShipCount = activeThisFrame.size;
        state.wasDrawn = drewFire;
        state.smokeWasDrawn = drewSmoke;
    },
});

export const SolarHeatDisplayPlugin: Plugin = {
    name: 'SolarHeatDisplayPlugin',
    build(world) {
        world.resources.set(SolarHeatDisplayResource, {
            attachedFilters: new Map(),
            embers: [],
            flames: [],
            smoke: [],
            emberAccum: new Map(),
            flameAccum: new Map(),
            smokeAccum: new Map(),
            activeShipCount: 0,
            wasDrawn: false,
            smokeWasDrawn: false,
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
            state.flames.length = 0;
            state.smoke.length = 0;
            if (state.overlay && !state.overlay.destroyed) {
                state.overlay.destroy();
            }
            if (state.smokeOverlay && !state.smokeOverlay.destroyed) {
                state.smokeOverlay.destroy();
            }
        }
        world.resources.delete(SolarHeatDisplayResource);
    },
};
