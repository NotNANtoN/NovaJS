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
import { Space } from './space_resource';

export const MEGA_STAR_ASSET_URL = '/assets/mega_star.webp';
/** Diameter in world units so the 54%-width solar disc aligns cleanly with MEGA_STAR_RADIUS (175u). */
const MEGA_STAR_SPRITE_SIZE = Math.round(MEGA_STAR_RADIUS * 3.76);

interface MegaSystemDisplayState {
    starContainer?: PIXI.Container;
    starAtmosphere?: PIXI.Sprite;
    starSprite?: PIXI.Sprite;
    starTurbulenceA?: PIXI.Sprite;
    starTurbulenceB?: PIXI.Sprite;
    perimeterGraphics?: PIXI.Graphics;
    cometTailGraphics?: PIXI.Graphics;
    perimeterAlertMode?: 'normal' | 'warning' | 'danger';
    warningBannerEl?: HTMLDivElement;
    lastWarningText?: string;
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

function redrawPerimeterRing(
    graphics: PIXI.Graphics,
    mode: 'normal' | 'warning' | 'danger',
): void {
    graphics.clear();
    const color = mode === 'danger'
        ? 0xff3040
        : mode === 'warning'
            ? 0xf59e0b
            : 0xd97706;
    const alpha = mode === 'danger'
        ? 0.72
        : mode === 'warning'
            ? 0.52
            : 0.30;
    const width = mode === 'danger' ? 7 : 5;
    const segments = 96;
    const arcStep = (Math.PI * 2) / segments;
    const dashSpan = arcStep * 0.58;

    for (let i = 0; i < segments; i++) {
        const start = i * arcStep;
        const end = start + dashSpan;
        graphics.moveTo(Math.cos(start) * MEGA_SAFE_RADIUS, Math.sin(start) * MEGA_SAFE_RADIUS);
        graphics.lineTo(Math.cos(end) * MEGA_SAFE_RADIUS, Math.sin(end) * MEGA_SAFE_RADIUS);
    }
    graphics.stroke({ width, color, alpha });
}

function setBannerState(
    state: MegaSystemDisplayState,
    text: string | undefined,
    danger: boolean,
): void {
    if (typeof document === 'undefined' || !document.body) {
        return;
    }
    if (!text) {
        if (state.warningBannerEl) {
            state.warningBannerEl.style.display = 'none';
        }
        state.lastWarningText = undefined;
        return;
    }
    if (!state.warningBannerEl) {
        const el = document.createElement('div');
        el.dataset.megaSystemWarning = '';
        el.style.cssText = `
            position: fixed;
            top: 86px;
            left: 50%;
            transform: translateX(-50%);
            z-index: 120;
            pointer-events: none;
            padding: 6px 14px;
            border-radius: 5px;
            font-family: Geneva, Monaco, Arial, sans-serif;
            font-size: 11px;
            font-weight: 700;
            letter-spacing: 0.08em;
            text-transform: uppercase;
            text-align: center;
            background: rgba(18, 8, 12, 0.9);
            border: 1px solid #f59e0b;
            color: #fde68a;
            box-shadow: 0 4px 16px rgba(0, 0, 0, 0.55);
        `;
        document.body.appendChild(el);
        state.warningBannerEl = el;
    }
    const key = `${danger ? 'D' : 'W'}:${text}`;
    if (state.lastWarningText !== key) {
        state.lastWarningText = key;
        state.warningBannerEl.textContent = text;
        state.warningBannerEl.style.borderColor = danger ? '#ef4444' : '#f59e0b';
        state.warningBannerEl.style.color = danger ? '#fecaca' : '#fde68a';
        state.warningBannerEl.style.background = danger
            ? 'rgba(42, 8, 14, 0.94)'
            : 'rgba(26, 16, 6, 0.90)';
    }
    state.warningBannerEl.style.display = 'block';
}

const MegaSystemDisplaySystem = new System({
    name: 'MegaSystemDisplaySystem',
    args: [
        SingletonComponent,
        Space,
        TimeResource,
        MegaDisplayPlayerQuery,
        MegaDisplayCometsQuery,
        MegaSystemDisplayResource,
        Optional(RealmModeResource),
    ] as const,
    step(_singleton, space, time, players, comets, state, realmMode) {
        const playerRow = players[0];
        const inMega = isFfaMegaRealmMode(realmMode)
            || Boolean(playerRow && isFfaMegaMode(playerRow[2]));

        if (!inMega) {
            if (state.starContainer) state.starContainer.visible = false;
            if (state.perimeterGraphics) state.perimeterGraphics.visible = false;
            if (state.cometTailGraphics) state.cometTailGraphics.visible = false;
            setBannerState(state, undefined, false);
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
        state.starContainer.visible = true;
        const twoPi = Math.PI * 2;
        const t = time.time;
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

        // 2. Deep-Space Perimeter Ring at r = MEGA_SAFE_RADIUS
        if (!state.perimeterGraphics) {
            const ring = new PIXI.Graphics();
            ring.label = 'MegaSystemPerimeterRing';
            ring.zIndex = -9;
            space.addChild(ring);
            state.perimeterGraphics = ring;
        }
        state.perimeterGraphics.visible = true;

        let warningText: string | undefined;
        let warningDanger = false;
        let ringMode: 'normal' | 'warning' | 'danger' = 'normal';

        if (playerRow) {
            const pos = playerRow[1].position;
            const dist = Math.hypot(pos.x, pos.y);
            if (dist <= MEGA_STAR_CORONA_RADIUS) {
                warningText = 'SOLAR CORONA HEAT — PULL AWAY FROM THE STAR!';
                warningDanger = true;
            } else if (dist >= MEGA_GUARDIAN_RADIUS) {
                ringMode = 'danger';
                warningText = 'DEEP-SPACE ALIEN GUARDIAN TERRITORY — RETURN INSIDE PERIMETER!';
                warningDanger = true;
            } else if (dist >= MEGA_SAFE_RADIUS) {
                ringMode = 'danger';
                warningText = 'SECTOR PERIMETER BREACHED — ALIEN GUARDIANS BEYOND 5,100u!';
                warningDanger = true;
            } else if (dist >= MEGA_SAFE_RADIUS - 450) {
                ringMode = 'warning';
                warningText = 'APPROACHING DEEP-SPACE PERIMETER';
                warningDanger = false;
            }
        }

        if (state.perimeterAlertMode !== ringMode) {
            state.perimeterAlertMode = ringMode;
            redrawPerimeterRing(state.perimeterGraphics, ringMode);
        }
        if (ringMode === 'danger') {
            state.perimeterGraphics.alpha = 0.65 + 0.35 * Math.abs(Math.sin(t / 220));
        } else {
            state.perimeterGraphics.alpha = 1;
        }
        setBannerState(state, warningText, warningDanger);

        // 3. Streaking icy comet coma & dust tails (oriented opposite velocity vector)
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
        for (let i = 0; i < comets.length; i++) {
            const [ast, mov] = comets[i]!;
            if (!ast.isComet) continue;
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
            if (state.perimeterGraphics && !state.perimeterGraphics.destroyed) {
                state.perimeterGraphics.destroy();
            }
            if (state.cometTailGraphics && !state.cometTailGraphics.destroyed) {
                state.cometTailGraphics.destroy();
            }
            state.warningBannerEl?.remove();
        }
        world.resources.delete(MegaSystemDisplayResource);
    },
};
