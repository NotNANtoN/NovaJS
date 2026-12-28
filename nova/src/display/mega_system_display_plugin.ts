import { Optional } from 'nova_ecs/optional';
import { Plugin } from 'nova_ecs/plugin';
import { MovementStateComponent } from 'nova_ecs/plugins/movement_plugin';
import { TimeResource } from 'nova_ecs/plugins/time_plugin';
import { Query } from 'nova_ecs/query';
import { Resource } from 'nova_ecs/resource';
import { System } from 'nova_ecs/system';
import { SingletonComponent } from 'nova_ecs/world';
import * as PIXI from 'pixi.js';
import { AsteroidComponent } from '../nova_plugin/asteroid_plugin';
import { isFfaMegaMode } from '../nova_plugin/conquest_config';
import {
    MEGA_GUARDIAN_RADIUS,
    MEGA_SAFE_RADIUS,
    MEGA_STAR_CORONA_RADIUS,
    MEGA_STAR_RADIUS,
} from '../nova_plugin/mega_system_layout';
import { PlayerShipSelector } from '../nova_plugin/player_ship_plugin';
import { PlayerStateComponent } from '../nova_plugin/player_state';
import { isFfaMegaRealmMode, RealmModeResource } from '../nova_plugin/realm';
import { ObjectDrawSystem } from './animation_graphic_plugin';
import { Space } from './space_resource';
import { isPointInViewport, ViewportBoundsResource } from './viewport_culling';
import {
    COMM_COLOR_HAZARD,
    COMM_COLOR_WARNING,
    CommStatusBarResource,
    CommStatusBarState,
} from './comm_status_bar_plugin';

export const MEGA_STAR_ASSET_URL = '/assets/mega_star.webp';
/** Diameter in world units so the 54%-width solar disc aligns cleanly with MEGA_STAR_RADIUS (175u). */
const MEGA_STAR_SPRITE_SIZE = Math.round(MEGA_STAR_RADIUS * 3.76);

interface PerimeterBuoy {
    container: PIXI.Container;
    beacon: PIXI.Graphics;
    halo: PIXI.Graphics;
    phase: number;
}

interface KuiperMote {
    angle: number;
    radiusOffset: number;
    driftAngularSpeed: number;
    radialOscSpeed: number;
    radialOscAmp: number;
    size: number;
    phase: number;
    tint: number;
}

interface MegaSystemDisplayState {
    starContainer?: PIXI.Container;
    starAtmosphere?: PIXI.Sprite;
    starSprite?: PIXI.Sprite;
    starTurbulenceA?: PIXI.Sprite;
    starTurbulenceB?: PIXI.Sprite;
    perimeterBuoysContainer?: PIXI.Container;
    perimeterBuoys?: PerimeterBuoy[];
    kuiperDustGraphics?: PIXI.Graphics;
    kuiperMotes?: KuiperMote[];
    cometTailGraphics?: PIXI.Graphics;
    hadCometTails?: boolean;
    perimeterAlertMode?: 'normal' | 'warning' | 'danger';
}

const MegaSystemDisplayResource =
    new Resource<MegaSystemDisplayState>('MegaSystemDisplayResource');

const MegaDisplayCometsQuery = new Query([
    AsteroidComponent,
    MovementStateComponent,
] as const, 'MegaDisplayComets');

const MegaDisplayPlayerQuery = new Query([
    PlayerShipSelector,
    MovementStateComponent,
    Optional(PlayerStateComponent),
] as const, 'MegaDisplayPlayer');

let cachedSoftCoronaTexture: PIXI.Texture | undefined;

function getSoftCoronaTexture(): PIXI.Texture | undefined {
    if (cachedSoftCoronaTexture) {
        return cachedSoftCoronaTexture;
    }
    if (typeof document === 'undefined') {
        return undefined;
    }
    const size = 256;
    const canvas = document.createElement('canvas');
    canvas.width = size;
    canvas.height = size;
    const ctx = canvas.getContext('2d');
    if (!ctx) {
        return undefined;
    }
    const half = size * 0.5;
    const grad = ctx.createRadialGradient(half, half, half * 0.18, half, half, half);
    grad.addColorStop(0.0, 'rgba(255, 224, 130, 0.52)');
    grad.addColorStop(0.32, 'rgba(255, 148, 36, 0.30)');
    grad.addColorStop(0.62, 'rgba(255, 92, 18, 0.11)');
    grad.addColorStop(0.84, 'rgba(220, 58, 12, 0.03)');
    grad.addColorStop(1.0, 'rgba(0, 0, 0, 0)');
    ctx.fillStyle = grad;
    ctx.fillRect(0, 0, size, size);
    cachedSoftCoronaTexture = PIXI.Texture.from(canvas);
    return cachedSoftCoronaTexture;
}

function buildCentralStarContainer(): {
    container: PIXI.Container;
    starAtmosphere?: PIXI.Sprite;
    starSprite?: PIXI.Sprite;
    starTurbulenceA?: PIXI.Sprite;
    starTurbulenceB?: PIXI.Sprite;
} {
    const container = new PIXI.Container();
    container.label = 'MegaSystemCentralStar';
    container.zIndex = -10;
    container.position.set(0, 0);

    // Soft, borderless atmospheric corona haze — no hard orange boundary line so pilots judge heat organically
    let starAtmosphere: PIXI.Sprite | undefined;
    const coronaTex = getSoftCoronaTexture();
    if (coronaTex) {
        starAtmosphere = new PIXI.Sprite(coronaTex);
        starAtmosphere.label = 'MegaSystemStarAtmosphere';
        starAtmosphere.anchor.set(0.5, 0.5);
        starAtmosphere.width = MEGA_STAR_CORONA_RADIUS * 2.45;
        starAtmosphere.height = MEGA_STAR_CORONA_RADIUS * 2.45;
        starAtmosphere.blendMode = 'add';
        starAtmosphere.alpha = 0.72;
        container.addChild(starAtmosphere);
    }

    // Lightweight procedural fallback shown only until /assets/mega_star.webp loads (or in headless tests)
    const fallbackCore = new PIXI.Graphics();
    fallbackCore.label = 'MegaSystemStarFallback';
    fallbackCore.circle(0, 0, MEGA_STAR_RADIUS * 1.32).fill({ color: 0xff8c24, alpha: 0.16 });
    fallbackCore.circle(0, 0, MEGA_STAR_RADIUS).fill({ color: 0xffc64b, alpha: 0.96 });
    fallbackCore.circle(0, 0, MEGA_STAR_RADIUS * 0.80).fill({ color: 0xffe484, alpha: 0.96 });
    fallbackCore.circle(0, 0, MEGA_STAR_RADIUS * 0.50).fill({ color: 0xfff8d6, alpha: 0.98 });
    container.addChild(fallbackCore);

    let starSprite: PIXI.Sprite | undefined;
    let starTurbulenceA: PIXI.Sprite | undefined;
    let starTurbulenceB: PIXI.Sprite | undefined;

    if (typeof window !== 'undefined' && typeof Image !== 'undefined') {
        starTurbulenceA = new PIXI.Sprite();
        starTurbulenceA.label = 'MegaSystemStarTurbulenceA';
        starTurbulenceA.anchor.set(0.5, 0.5);
        starTurbulenceA.width = MEGA_STAR_SPRITE_SIZE * 1.12;
        starTurbulenceA.height = MEGA_STAR_SPRITE_SIZE * 1.12;
        starTurbulenceA.alpha = 0.30;
        starTurbulenceA.blendMode = 'add';
        starTurbulenceA.visible = false;
        container.addChild(starTurbulenceA);

        starSprite = new PIXI.Sprite();
        starSprite.label = 'MegaSystemStarSprite';
        starSprite.anchor.set(0.5, 0.5);
        starSprite.width = MEGA_STAR_SPRITE_SIZE;
        starSprite.height = MEGA_STAR_SPRITE_SIZE;
        starSprite.visible = false;
        container.addChild(starSprite);

        // Second counter-rotating plasma/flare veil slightly shifted in phase for organic boiling movement
        starTurbulenceB = new PIXI.Sprite();
        starTurbulenceB.label = 'MegaSystemStarTurbulenceB';
        starTurbulenceB.anchor.set(0.5, 0.5);
        starTurbulenceB.width = MEGA_STAR_SPRITE_SIZE * 1.04;
        starTurbulenceB.height = MEGA_STAR_SPRITE_SIZE * 1.04;
        starTurbulenceB.alpha = 0.22;
        starTurbulenceB.blendMode = 'add';
        starTurbulenceB.visible = false;
        container.addChild(starTurbulenceB);

        void PIXI.Assets.load<PIXI.Texture>(MEGA_STAR_ASSET_URL).then(tex => {
            if (!tex || container.destroyed) {
                return;
            }
            if (starSprite && !starSprite.destroyed) {
                starSprite.texture = tex;
                starSprite.width = MEGA_STAR_SPRITE_SIZE;
                starSprite.height = MEGA_STAR_SPRITE_SIZE;
                starSprite.visible = true;
            }
            if (starTurbulenceA && !starTurbulenceA.destroyed) {
                starTurbulenceA.texture = tex;
                starTurbulenceA.width = MEGA_STAR_SPRITE_SIZE * 1.12;
                starTurbulenceA.height = MEGA_STAR_SPRITE_SIZE * 1.12;
                starTurbulenceA.visible = true;
            }
            if (starTurbulenceB && !starTurbulenceB.destroyed) {
                starTurbulenceB.texture = tex;
                starTurbulenceB.width = MEGA_STAR_SPRITE_SIZE * 1.04;
                starTurbulenceB.height = MEGA_STAR_SPRITE_SIZE * 1.04;
                starTurbulenceB.visible = true;
            }
            if (!fallbackCore.destroyed) {
                fallbackCore.visible = false;
            }
        }).catch(() => {
            // Keep procedural fallback visible if asset fetch fails
        });
    }

    return { container, starAtmosphere, starSprite, starTurbulenceA, starTurbulenceB };
}

export const PERIMETER_BUOY_COUNT = 32;
export const KUIPER_FROST_INNER_RADIUS = MEGA_SAFE_RADIUS - 420;
export const KUIPER_FROST_OUTER_RADIUS = MEGA_SAFE_RADIUS + 680;
export const KUIPER_MOTE_COUNT = 220;

function seededUnit(seed: number): number {
    const x = Math.sin(seed * 12.9898 + 78.233) * 43758.5453;
    return x - Math.floor(x);
}

function buildPerimeterBuoys(): {
    container: PIXI.Container;
    buoys: PerimeterBuoy[];
} {
    const container = new PIXI.Container();
    container.label = 'MegaSystemPerimeterBuoys';
    container.zIndex = -8;
    const buoys: PerimeterBuoy[] = [];

    for (let i = 0; i < PERIMETER_BUOY_COUNT; i++) {
        const angle = (i / PERIMETER_BUOY_COUNT) * Math.PI * 2;
        const bx = Math.cos(angle) * MEGA_SAFE_RADIUS;
        const by = Math.sin(angle) * MEGA_SAFE_RADIUS;

        const buoy = new PIXI.Container();
        buoy.label = `PerimeterBuoy_${i}`;
        buoy.position.set(bx, by);
        buoy.rotation = angle;

        // Compact metallic transponder hull (orienting arms tangent/radial)
        const hull = new PIXI.Graphics();
        hull.rect(-1.5, -9, 3, 18).fill({ color: 0x64748b, alpha: 0.92 });
        hull.rect(-6, -1.5, 12, 3).fill({ color: 0x94a3b8, alpha: 0.92 });
        hull.circle(0, 0, 3.2).fill({ color: 0x262930, alpha: 1 });
        buoy.addChild(hull);

        // Soft blinking beacon halo
        const halo = new PIXI.Graphics();
        const isAmber = i % 2 === 0;
        halo.circle(0, 0, 14).fill({ color: isAmber ? 0xd9a038 : 0xc4544c, alpha: 0.24 });
        halo.circle(0, 0, 8).fill({ color: isAmber ? 0xfbbf24 : 0xf87171, alpha: 0.42 });
        buoy.addChild(halo);

        // Crisp transponder pip
        const beacon = new PIXI.Graphics();
        beacon.circle(0, 0, 2.2).fill({ color: isAmber ? 0xfef08a : 0xfecaca, alpha: 1 });
        buoy.addChild(beacon);

        container.addChild(buoy);
        buoys.push({
            container: buoy,
            beacon,
            halo,
            phase: i * 0.57,
        });
    }

    return { container, buoys };
}

function buildKuiperMotes(): KuiperMote[] {
    const motes: KuiperMote[] = [];
    const palette = [0x93c5fd, 0xbae6fd, 0xe0f2fe, 0xcbd5e1, 0x7dd3fc];
    for (let i = 0; i < KUIPER_MOTE_COUNT; i++) {
        const u1 = seededUnit(i * 3 + 1);
        const u2 = seededUnit(i * 3 + 2);
        const u3 = seededUnit(i * 3 + 3);
        const u4 = seededUnit(i * 3 + 4);
        const span = KUIPER_FROST_OUTER_RADIUS - KUIPER_FROST_INNER_RADIUS;
        motes.push({
            angle: u1 * Math.PI * 2,
            // Slightly denser past MEGA_SAFE_RADIUS so the heliopause rim feels organic
            radiusOffset: (KUIPER_FROST_INNER_RADIUS - MEGA_SAFE_RADIUS) + Math.pow(u2, 0.78) * span,
            driftAngularSpeed: (u3 - 0.5) * 0.000018,
            radialOscSpeed: 0.00018 + u4 * 0.00024,
            radialOscAmp: 18 + u1 * 36,
            size: 1.4 + u2 * 3.2,
            phase: u3 * Math.PI * 2,
            tint: palette[i % palette.length]!,
        });
    }
    return motes;
}

function publishMegaPerimeterWarning(
    commBar: CommStatusBarState | undefined,
    text: string | undefined,
    danger: boolean,
): void {
    commBar?.setHazard(
        'mega_perimeter',
        text,
        danger ? COMM_COLOR_HAZARD : COMM_COLOR_WARNING,
        danger ? 2 : 1,
    );
}

const MegaSystemDisplaySystem = new System({
    name: 'MegaSystemDisplaySystem',
    after: [ObjectDrawSystem],
    args: [
        SingletonComponent,
        Space,
        TimeResource,
        MegaDisplayPlayerQuery,
        MegaDisplayCometsQuery,
        MegaSystemDisplayResource,
        Optional(RealmModeResource),
        Optional(CommStatusBarResource),
        Optional(ViewportBoundsResource),
    ] as const,
    step(_singleton, space, time, players, comets, state, realmMode, commBar, viewport) {
        const playerRow = players[0];
        const inMega = isFfaMegaRealmMode(realmMode)
            || Boolean(playerRow && isFfaMegaMode(playerRow[2]));

        if (!inMega) {
            if (state.starContainer) state.starContainer.visible = false;
            if (state.perimeterBuoysContainer) state.perimeterBuoysContainer.visible = false;
            if (state.kuiperDustGraphics) state.kuiperDustGraphics.visible = false;
            if (state.cometTailGraphics) state.cometTailGraphics.visible = false;
            publishMegaPerimeterWarning(commBar, undefined, false);
            return;
        }

        // 1. Central Star at (0, 0) — organically breathing multi-layer solar plasma without hard borders
        if (!state.starContainer) {
            const built = buildCentralStarContainer();
            state.starContainer = built.container;
            state.starAtmosphere = built.starAtmosphere;
            state.starSprite = built.starSprite;
            state.starTurbulenceA = built.starTurbulenceA;
            state.starTurbulenceB = built.starTurbulenceB;
            space.addChild(built.container);
        }
        const twoPi = Math.PI * 2;
        const t = time.time;
        const starInView = isPointInViewport(viewport, 0, 0, MEGA_STAR_CORONA_RADIUS * 1.4);
        state.starContainer.visible = starInView;
        if (starInView) {
            if (state.starAtmosphere && !state.starAtmosphere.destroyed) {
                const atmoScale = 1 + 0.045 * Math.sin(t / 1_150) + 0.02 * Math.sin(t / 470);
                state.starAtmosphere.width = MEGA_STAR_CORONA_RADIUS * 2.45 * atmoScale;
                state.starAtmosphere.height = MEGA_STAR_CORONA_RADIUS * 2.45 * atmoScale;
                state.starAtmosphere.alpha = 0.68 + 0.10 * Math.sin(t / 830);
            }
            if (state.starSprite && state.starSprite.visible && !state.starSprite.destroyed) {
                state.starSprite.rotation = (t * 0.000016) % twoPi;
            }
            if (state.starTurbulenceA && state.starTurbulenceA.visible && !state.starTurbulenceA.destroyed) {
                const sx = 1.11 + 0.032 * Math.sin(t / 710);
                const sy = 1.11 + 0.032 * Math.cos(t / 890);
                state.starTurbulenceA.width = MEGA_STAR_SPRITE_SIZE * sx;
                state.starTurbulenceA.height = MEGA_STAR_SPRITE_SIZE * sy;
                state.starTurbulenceA.alpha = 0.26 + 0.09 * Math.sin(t / 530);
                const revA = -(t * 0.000024);
                state.starTurbulenceA.rotation = ((revA % twoPi) + twoPi) % twoPi;
            }
            if (state.starTurbulenceB && state.starTurbulenceB.visible && !state.starTurbulenceB.destroyed) {
                const sx = 1.03 + 0.028 * Math.cos(t / 610);
                const sy = 1.03 + 0.028 * Math.sin(t / 790);
                state.starTurbulenceB.width = MEGA_STAR_SPRITE_SIZE * sx;
                state.starTurbulenceB.height = MEGA_STAR_SPRITE_SIZE * sy;
                state.starTurbulenceB.alpha = 0.18 + 0.08 * Math.sin(t / 430 + 1.4);
                state.starTurbulenceB.rotation = ((t * 0.000037) + 2.1) % twoPi;
            }
        }

        // 2. Diegetic Deep-Space Transponder Buoys & Drifting Kuiper Frost/Dust Motes (no dashed lines!)
        if (!state.kuiperDustGraphics) {
            const dust = new PIXI.Graphics();
            dust.label = 'MegaSystemKuiperFrost';
            dust.zIndex = -9;
            space.addChild(dust);
            state.kuiperDustGraphics = dust;
            state.kuiperMotes = buildKuiperMotes();
        }
        const dust = state.kuiperDustGraphics;

        let warningText: string | undefined;
        let warningDanger = false;
        let ringMode: 'normal' | 'warning' | 'danger' = 'normal';
        let playerDist = 0;

        if (playerRow) {
            const pos = playerRow[1].position;
            playerDist = Math.hypot(pos.x, pos.y);
            if (playerDist <= MEGA_STAR_CORONA_RADIUS) {
                warningText = 'SOLAR CORONA HEAT — PULL AWAY FROM THE STAR!';
                warningDanger = true;
            } else if (playerDist >= MEGA_GUARDIAN_RADIUS) {
                ringMode = 'danger';
                warningText = 'DEEP-SPACE ALIEN GUARDIAN TERRITORY — RETURN INSIDE PERIMETER!';
                warningDanger = true;
            } else if (playerDist >= MEGA_SAFE_RADIUS) {
                ringMode = 'danger';
                warningText = 'SECTOR PERIMETER BREACHED — ALIEN GUARDIANS BEYOND 5,100u!';
                warningDanger = true;
            } else if (playerDist >= MEGA_SAFE_RADIUS - 450) {
                ringMode = 'warning';
                warningText = 'APPROACHING DEEP-SPACE PERIMETER';
                warningDanger = false;
            }
        }
        state.perimeterAlertMode = ringMode;

        // Subtle asynchronous blinking transponder beacons on visible navigation buoys only
        // (lazily created only once the pilot approaches the outer perimeter)
        const nearPerimeterBuoys = !viewport?.valid
            || !playerRow
            || playerDist >= MEGA_SAFE_RADIUS - 1_600;
        if (!nearPerimeterBuoys) {
            if (state.perimeterBuoysContainer) {
                state.perimeterBuoysContainer.visible = false;
            }
        } else {
            if (!state.perimeterBuoysContainer) {
                const built = buildPerimeterBuoys();
                state.perimeterBuoysContainer = built.container;
                state.perimeterBuoys = built.buoys;
                space.addChild(built.container);
            }
            const buoys = state.perimeterBuoys ?? [];
            const blinkSpeed = ringMode === 'danger' ? 190 : ringMode === 'warning' ? 420 : 880;
            const haloBoost = ringMode === 'danger' ? 0.95 : ringMode === 'warning' ? 0.72 : 0.48;
            let anyBuoyVisible = false;
            for (let i = 0; i < buoys.length; i++) {
                const buoy = buoys[i]!;
                const visible = isPointInViewport(
                    viewport,
                    buoy.container.position.x,
                    buoy.container.position.y,
                    80,
                );
                if (buoy.container.visible !== visible) {
                    buoy.container.visible = visible;
                }
                if (!visible) {
                    continue;
                }
                anyBuoyVisible = true;
                const pulse = 0.5 + 0.5 * Math.sin(t / blinkSpeed + buoy.phase);
                buoy.beacon.alpha = 0.25 + 0.75 * pulse;
                buoy.halo.alpha = (0.12 + 0.68 * pulse) * haloBoost;
                const haloScale = 0.85 + 0.35 * pulse;
                buoy.halo.scale.set(haloScale);
            }
            state.perimeterBuoysContainer.visible = anyBuoyVisible;
        }

        // Render drifting Kuiper frost motes softly — skip entirely far from the rim (0 clear/rebuild cost!)
        const motes = state.kuiperMotes ?? [];
        const nearKuiperRim = Boolean(playerRow && playerDist >= KUIPER_FROST_INNER_RADIUS - 1_200);
        if (!nearKuiperRim) {
            if (dust.visible) {
                dust.clear();
                dust.visible = false;
            }
        } else {
            dust.visible = true;
            dust.clear();
            const proximity = Math.max(
                0,
                Math.min(1, (playerDist - (KUIPER_FROST_INNER_RADIUS - 650)) / 1_100),
            );
            const moteAlphaBase = 0.14 + 0.46 * proximity;
            const px = playerRow![1].position.x;
            const py = playerRow![1].position.y;
            for (let i = 0; i < motes.length; i++) {
                const mote = motes[i]!;
                const ang = mote.angle + t * mote.driftAngularSpeed;
                const rad = MEGA_SAFE_RADIUS + mote.radiusOffset + Math.sin(t * mote.radialOscSpeed + mote.phase) * mote.radialOscAmp;
                const mx = Math.cos(ang) * rad;
                const my = Math.sin(ang) * rad;
                if (Math.abs(mx - px) > 1_100 || Math.abs(my - py) > 850) {
                    continue;
                }
                const twinkle = 0.6 + 0.4 * Math.sin(t / 700 + mote.phase);
                dust.circle(mx, my, mote.size * 2.2).fill({ color: mote.tint, alpha: moteAlphaBase * 0.22 * twinkle });
                dust.circle(mx, my, mote.size).fill({ color: mote.tint, alpha: moteAlphaBase * twinkle });
            }
        }
        publishMegaPerimeterWarning(commBar, warningText, warningDanger);

        // 3. Streaking icy comet coma & dust tails (oriented opposite velocity vector)
        let hasActiveComet = false;
        for (let i = 0; i < comets.length; i++) {
            const [ast, mov] = comets[i]!;
            if (ast.isComet && isPointInViewport(viewport, mov.position.x, mov.position.y, 240)) {
                hasActiveComet = true;
                break;
            }
        }
        if (!hasActiveComet) {
            if (state.hadCometTails && state.cometTailGraphics) {
                state.cometTailGraphics.clear();
                state.cometTailGraphics.visible = false;
                state.hadCometTails = false;
            }
            return;
        }
        if (!state.cometTailGraphics) {
            const tails = new PIXI.Graphics();
            tails.label = 'MegaSystemCometTails';
            tails.zIndex = -2;
            space.addChild(tails);
            state.cometTailGraphics = tails;
        }
        const tails = state.cometTailGraphics;
        tails.visible = true;
        tails.clear();
        state.hadCometTails = true;
        for (let i = 0; i < comets.length; i++) {
            const [ast, mov] = comets[i]!;
            if (!ast.isComet || !isPointInViewport(viewport, mov.position.x, mov.position.y, 240)) continue;
            const speed = Math.hypot(mov.velocity.x, mov.velocity.y);
            const backX = speed > 1 ? -mov.velocity.x / speed : -1;
            const backY = speed > 1 ? -mov.velocity.y / speed : 0;
            const px = -backY;
            const py = backX;
            const cx = mov.position.x;
            const cy = mov.position.y;
            const tailLen = 90 + Math.min(80, speed * 0.45);
            // Soft outer tail cone
            tails.poly([
                cx + px * 11,
                cy + py * 11,
                cx + backX * tailLen + px * 2,
                cy + backY * tailLen + py * 2,
                cx + backX * tailLen - px * 2,
                cy + backY * tailLen - py * 2,
                cx - px * 11,
                cy - py * 11,
            ]).fill({ color: 0x38bdf8, alpha: 0.22 });
            // Bright inner ionized streak
            tails.poly([
                cx + px * 5,
                cy + py * 5,
                cx + backX * tailLen * 0.68,
                cy + backY * tailLen * 0.68,
                cx - px * 5,
                cy - py * 5,
            ]).fill({ color: 0xbae6fd, alpha: 0.42 });
            // Luminous icy coma around rock nucleus
            tails.circle(cx, cy, 22).fill({ color: 0x7dd3fc, alpha: 0.24 });
            tails.circle(cx, cy, 12).fill({ color: 0xe0f2fe, alpha: 0.48 });
        }
    },
});

export const MegaSystemDisplayPlugin: Plugin = {
    name: 'MegaSystemDisplayPlugin',
    build(world) {
        world.resources.set(MegaSystemDisplayResource, {});
        world.addSystem(MegaSystemDisplaySystem);
    },
    remove(world) {
        world.removeSystem(MegaSystemDisplaySystem);
        const state = world.resources.get(MegaSystemDisplayResource);
        if (state) {
            if (state.starContainer && !state.starContainer.destroyed) {
                state.starContainer.destroy({ children: true });
            }
            if (state.perimeterBuoysContainer && !state.perimeterBuoysContainer.destroyed) {
                state.perimeterBuoysContainer.destroy({ children: true });
            }
            if (state.kuiperDustGraphics && !state.kuiperDustGraphics.destroyed) {
                state.kuiperDustGraphics.destroy();
            }
            if (state.cometTailGraphics && !state.cometTailGraphics.destroyed) {
                state.cometTailGraphics.destroy();
            }
        }
        world.resources.get(CommStatusBarResource)?.setHazard('mega_perimeter', undefined);
        world.resources.delete(MegaSystemDisplayResource);
    },
};
