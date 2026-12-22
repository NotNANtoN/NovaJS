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
import {
    MEGA_GUARDIAN_RADIUS,
    MEGA_SAFE_RADIUS,
    MEGA_STAR_CORONA_RADIUS,
    MEGA_STAR_RADIUS,
} from '../nova_plugin/mega_system_layout';
import { AlienGuardianComponent } from '../nova_plugin/mega_system_plugin';
import { PlayerShipSelector } from '../nova_plugin/player_ship_plugin';
import { PlayerStateComponent } from '../nova_plugin/player_state';
import { isFfaMegaRealmMode, RealmModeResource } from '../nova_plugin/realm';
import { Space } from './space_resource';

const MEGA_STAR_ASSET_URL = '/assets/mega_star.webp';
/** Diameter in world units so the 54%-width solar disc aligns cleanly with MEGA_STAR_RADIUS (175u). */
const MEGA_STAR_SPRITE_SIZE = Math.round(MEGA_STAR_RADIUS * 3.76);

interface MegaSystemDisplayState {
    starContainer?: PIXI.Container;
    starCorona?: PIXI.Graphics;
    starSprite?: PIXI.Sprite;
    starGlowSprite?: PIXI.Sprite;
    perimeterGraphics?: PIXI.Graphics;
    perimeterAlertMode?: 'normal' | 'warning' | 'danger';
    guardianAuras: Map<string, PIXI.Graphics>;
    warningBannerEl?: HTMLDivElement;
    lastWarningText?: string;
}

const MegaSystemDisplayResource =
    new Resource<MegaSystemDisplayState>('MegaSystemDisplayResource');

const MegaDisplayPlayerQuery = new Query([
    PlayerShipSelector,
    MovementStateComponent,
    Optional(PlayerStateComponent),
] as const, 'MegaDisplayPlayer');

const MegaDisplayGuardiansQuery = new Query([
    UUID,
    AlienGuardianComponent,
    MovementStateComponent,
] as const, 'MegaDisplayGuardians');

function buildCentralStarContainer(): {
    container: PIXI.Container;
    corona: PIXI.Graphics;
    starSprite?: PIXI.Sprite;
    starGlowSprite?: PIXI.Sprite;
} {
    const container = new PIXI.Container();
    container.label = 'MegaSystemCentralStar';
    container.zIndex = -10;
    container.position.set(0, 0);

    // Subtle outer corona heat hazard boundary ring
    const corona = new PIXI.Graphics();
    corona.circle(0, 0, MEGA_STAR_CORONA_RADIUS).fill({ color: 0xff6b1a, alpha: 0.06 });
    corona.circle(0, 0, MEGA_STAR_CORONA_RADIUS).stroke({ width: 1.5, color: 0xff9b3d, alpha: 0.24 });
    container.addChild(corona);

    // Lightweight procedural fallback shown only until /assets/mega_star.webp loads (or in headless tests)
    const fallbackCore = new PIXI.Graphics();
    fallbackCore.label = 'MegaSystemStarFallback';
    fallbackCore.circle(0, 0, MEGA_STAR_RADIUS * 1.28).fill({ color: 0xff8c24, alpha: 0.22 });
    fallbackCore.circle(0, 0, MEGA_STAR_RADIUS).fill({ color: 0xffc64b, alpha: 0.96 });
    fallbackCore.circle(0, 0, MEGA_STAR_RADIUS * 0.80).fill({ color: 0xffe484, alpha: 0.96 });
    fallbackCore.circle(0, 0, MEGA_STAR_RADIUS * 0.50).fill({ color: 0xfff8d6, alpha: 0.98 });
    container.addChild(fallbackCore);

    let starSprite: PIXI.Sprite | undefined;
    let starGlowSprite: PIXI.Sprite | undefined;

    if (typeof window !== 'undefined' && typeof Image !== 'undefined') {
        starGlowSprite = new PIXI.Sprite();
        starGlowSprite.label = 'MegaSystemStarGlow';
        starGlowSprite.anchor.set(0.5, 0.5);
        starGlowSprite.width = MEGA_STAR_SPRITE_SIZE * 1.14;
        starGlowSprite.height = MEGA_STAR_SPRITE_SIZE * 1.14;
        starGlowSprite.alpha = 0.34;
        starGlowSprite.blendMode = 'add';
        starGlowSprite.visible = false;
        container.addChild(starGlowSprite);

        starSprite = new PIXI.Sprite();
        starSprite.label = 'MegaSystemStarSprite';
        starSprite.anchor.set(0.5, 0.5);
        starSprite.width = MEGA_STAR_SPRITE_SIZE;
        starSprite.height = MEGA_STAR_SPRITE_SIZE;
        starSprite.visible = false;
        container.addChild(starSprite);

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
            if (starGlowSprite && !starGlowSprite.destroyed) {
                starGlowSprite.texture = tex;
                starGlowSprite.width = MEGA_STAR_SPRITE_SIZE * 1.14;
                starGlowSprite.height = MEGA_STAR_SPRITE_SIZE * 1.14;
                starGlowSprite.visible = true;
            }
            if (!fallbackCore.destroyed) {
                fallbackCore.visible = false;
            }
        }).catch(() => {
            // Keep procedural fallback visible if asset fetch fails
        });
    }

    return { container, corona, starSprite, starGlowSprite };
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
        MegaDisplayGuardiansQuery,
        MegaSystemDisplayResource,
        Optional(RealmModeResource),
    ] as const,
    step(_singleton, space, time, players, guardians, state, realmMode) {
        const playerRow = players[0];
        const inMega = isFfaMegaRealmMode(realmMode)
            || Boolean(playerRow && isFfaMegaMode(playerRow[2]));

        if (!inMega) {
            if (state.starContainer) state.starContainer.visible = false;
            if (state.perimeterGraphics) state.perimeterGraphics.visible = false;
            for (const aura of state.guardianAuras.values()) {
                aura.visible = false;
            }
            setBannerState(state, undefined, false);
            return;
        }

        // 1. Central Star at (0, 0)
        if (!state.starContainer) {
            const built = buildCentralStarContainer();
            state.starContainer = built.container;
            state.starCorona = built.corona;
            state.starSprite = built.starSprite;
            state.starGlowSprite = built.starGlowSprite;
            space.addChild(built.container);
        }
        state.starContainer.visible = true;
        const twoPi = Math.PI * 2;
        if (state.starCorona) {
            const pulse = 1 + 0.025 * Math.sin(time.time / 580);
            state.starCorona.scale.set(pulse);
            state.starCorona.rotation = (time.time * 0.00004) % twoPi;
        }
        if (state.starSprite && state.starSprite.visible && !state.starSprite.destroyed) {
            state.starSprite.rotation = (time.time * 0.000018) % twoPi;
        }
        if (state.starGlowSprite && state.starGlowSprite.visible && !state.starGlowSprite.destroyed) {
            const glowPulse = 1.13 + 0.03 * Math.sin(time.time / 640);
            state.starGlowSprite.width = MEGA_STAR_SPRITE_SIZE * glowPulse;
            state.starGlowSprite.height = MEGA_STAR_SPRITE_SIZE * glowPulse;
            state.starGlowSprite.alpha = 0.28 + 0.08 * Math.sin(time.time / 480);
            const rev = -(time.time * 0.000026);
            state.starGlowSprite.rotation = ((rev % twoPi) + twoPi) % twoPi;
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
            state.perimeterGraphics.alpha = 0.65 + 0.35 * Math.abs(Math.sin(time.time / 220));
        } else {
            state.perimeterGraphics.alpha = 1;
        }
        setBannerState(state, warningText, warningDanger);

        // 3. Pulsing Alien Boundary Guardian auras
        const activeGuardianIds = new Set<string>();
        const auraPulse = 1 + 0.12 * Math.sin(time.time / 180);
        for (let i = 0; i < guardians.length; i++) {
            const [gUuid, , mov] = guardians[i]!;
            activeGuardianIds.add(gUuid);
            let aura = state.guardianAuras.get(gUuid);
            if (!aura) {
                aura = new PIXI.Graphics();
                aura.label = `AlienGuardianAura:${gUuid}`;
                aura.zIndex = 2;
                aura.circle(0, 0, 56).stroke({ width: 3, color: 0xe879f9, alpha: 0.72 });
                aura.circle(0, 0, 68).stroke({ width: 2, color: 0xff2a55, alpha: 0.55 });
                space.addChild(aura);
                state.guardianAuras.set(gUuid, aura);
            }
            aura.visible = true;
            aura.position.set(mov.position.x, mov.position.y);
            aura.scale.set(auraPulse);
        }
        for (const [gUuid, aura] of state.guardianAuras) {
            if (!activeGuardianIds.has(gUuid)) {
                aura.destroy();
                state.guardianAuras.delete(gUuid);
            }
        }
    },
});

export const MegaSystemDisplayPlugin: Plugin = {
    name: 'MegaSystemDisplayPlugin',
    build(world) {
        world.resources.set(MegaSystemDisplayResource, {
            guardianAuras: new Map(),
        });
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
            for (const aura of state.guardianAuras.values()) {
                if (!aura.destroyed) {
                    aura.destroy();
                }
            }
            state.guardianAuras.clear();
            state.warningBannerEl?.remove();
        }
        world.resources.delete(MegaSystemDisplayResource);
    },
};
