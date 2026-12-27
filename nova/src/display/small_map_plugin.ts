import { UUID } from "nova_ecs/arg_types";
import { Optional } from "nova_ecs/optional";
import { Plugin } from "nova_ecs/plugin";
import { MovementStateComponent } from "nova_ecs/plugins/movement_plugin";
import { TimeResource } from "nova_ecs/plugins/time_plugin";
import { Query } from "nova_ecs/query";
import { Resource } from "nova_ecs/resource";
import { System } from "nova_ecs/system";
import { SingletonComponent } from "nova_ecs/world";
import * as PIXI from "pixi.js";
import { EcsControlEvent } from "../nova_plugin/controls_plugin";
import { CloakStateComponent } from "../nova_plugin/cloaking_plugin";
import {
    ArenaProtectionComponent,
    isPlanetHostileToStatus,
    isPlanetWarningStatus,
} from "../nova_plugin/arena_protection";
import { HiredEscortComponent } from "../nova_plugin/escort_plugin";
import { JumpRouteComponent } from "../nova_plugin/jump_plugin";
import {
    PlanetComponent,
    PlanetDataComponent,
    PlanetTargetComponent,
} from "../nova_plugin/planet_plugin";
import { PlayerShipSelector } from "../nova_plugin/player_ship_plugin";
import { PlayerStateComponent } from "../nova_plugin/player_state";
import { targetableStellars } from "../nova_plugin/stellar_visibility";
import { ShipDataComponent } from "../nova_plugin/ship_plugin";
import { TargetComponent } from "../nova_plugin/target_component";
import { SystemIdResource } from "../nova_plugin/system_id_resource";
import { GameDataResource } from "../nova_plugin/game_data_resource";
import { OreComponent } from "../nova_plugin/asteroid_plugin";
import { MissionShipComponent } from "../nova_plugin/mission_ship_plugin";
import { isSpaceStationStellar, isStellarInhabited } from "../nova_plugin/conquest_cargo";
import { isConquestMode, isFfaMegaMode } from "../nova_plugin/conquest_config";
import {
    isMegaDwarfPlanetId,
    isMegaMoonName,
    isMegaSolMoonId,
    MEGA_SAFE_RADIUS,
} from "../nova_plugin/mega_system_layout";
import { isFfaMegaRealmMode, RealmModeResource } from "../nova_plugin/realm";
import { AnimationGraphicComponent } from "./animation_graphic_plugin";
import { CLASSIC_HUD_HEX, CLASSIC_HUD_MONO_FONT } from "./classic_hud_theme";
import { createGraphicHandle, ManagedGraphic } from "./managed_graphic";
import { MEGA_STAR_ASSET_URL } from "./mega_system_display_plugin";
import { ScreenSize } from "./screen_size_plugin";
import { STAGE_Z } from "./stage_layers";
import { Stage } from "./stage_resource";
import {
    computeMapPlanetIconSize,
    extractPlanetThumbnailTexture,
    RadarPlanetLabelCandidate,
    selectRadarPlanetLabels,
    StatusBarResource,
} from "./status_bar";
import { isRadarTargetBlinkOn } from "./status_bar_content";

const MAP_SIZE = 240;
const HALF_SIZE = MAP_SIZE / 2;
export const SMALL_MAP_SIZE = MAP_SIZE;
export const SMALL_MAP_MARGIN = 14;
export const RADAR_RANGE_LEVELS = [5_000, 10_000, 25_000] as const;

export interface SmallMapPlanetEntry {
    uuid: string;
    planetId?: string;
    name: string;
    pos: { x: number; y: number };
    texture?: PIXI.Texture;
    isStation?: boolean;
    isInhabited?: boolean;
    isHostilePort?: boolean;
    isWarningPort?: boolean;
}

/** Top clearance when Team Conquest's flush 520x38 tactical strip is shown on narrow screens. */
const CONQUEST_STRIP_TOP_CLEARANCE = 46;
const CONQUEST_STRIP_NARROW_PLAYABLE_WIDTH = 1040;

/**
 * Computes the top-left Stage coordinates for SmallMap so its entire
 * `MAP_SIZE × MAP_SIZE` panel stays inside the visible play area to the left
 * of the right-hand StatusBar (and below the Team Conquest top tactical strip
 * on narrower viewports).
 */
export function computeSmallMapPosition(
    screenSize: { x: number; y: number },
    statusBarWidth = 0,
    topClearance = 0,
): { x: number; y: number } {
    const safeBarWidth = Math.max(0, statusBarWidth);
    const playableWidth = Math.max(0, screenSize.x - safeBarWidth);
    const maxX = Math.max(0, playableWidth - MAP_SIZE);
    const maxY = Math.max(0, screenSize.y - MAP_SIZE);
    const x = Math.min(maxX, Math.max(0, playableWidth - MAP_SIZE - SMALL_MAP_MARGIN));
    const desiredY = Math.max(SMALL_MAP_MARGIN, topClearance);
    const y = Math.min(maxY, Math.max(0, desiredY));
    return { x, y };
}

const VIEWPORT_X = 4;
const VIEWPORT_Y = 25;
const VIEWPORT_W = MAP_SIZE - 8;
const VIEWPORT_H = MAP_SIZE - 29;

export class SmallMap {
    readonly container = new PIXI.Container();
    readonly managed: ManagedGraphic = createGraphicHandle(this.container);
    private readonly bgGraphics = new PIXI.Graphics();
    private readonly gridGraphics = new PIXI.Graphics();
    readonly viewportContainer = new PIXI.Container();
    private readonly viewportMask = new PIXI.Graphics();
    private readonly planetIconContainer = new PIXI.Container();
    private readonly blipsGraphics = new PIXI.Graphics();
    private readonly labelContainer = new PIXI.Container();
    private readonly titleText: PIXI.Text;
    private labelsPool: PIXI.Text[] = [];
    private planetSpritesPool: PIXI.Sprite[] = [];
    private starSprite?: PIXI.Sprite;
    private starLoadStarted = false;
    private rangeIndex = 1;

    constructor() {
        this.container.label = "SmallMap";
        this.container.zIndex = STAGE_Z.MINIMAP;
        this.container.visible = false;

        this.titleText = new PIXI.Text({
            text: "TACTICAL GRID (H) [10k u]",
            style: {
                fontFamily: CLASSIC_HUD_MONO_FONT,
                fontSize: 9,
                fontWeight: "bold",
                fill: CLASSIC_HUD_HEX.accentGold,
                align: "center",
            },
        });
        this.titleText.anchor.set(0.5, 0);
        this.titleText.position.set(HALF_SIZE, 8);
        this.titleText.eventMode = 'static';
        (this.titleText as any).interactive = true;
        this.titleText.cursor = 'pointer';
        this.titleText.on('pointerdown', () => this.cycleRange());

        this.viewportMask.rect(VIEWPORT_X, VIEWPORT_Y, VIEWPORT_W, VIEWPORT_H).fill(0xffffff);
        this.viewportContainer.label = "SmallMapViewport";
        this.viewportContainer.addChild(this.viewportMask);
        this.viewportContainer.addChild(this.planetIconContainer);
        this.viewportContainer.addChild(this.blipsGraphics);
        this.viewportContainer.addChild(this.labelContainer);
        this.viewportContainer.mask = this.viewportMask;

        this.container.addChild(this.bgGraphics);
        this.container.addChild(this.gridGraphics);
        this.container.addChild(this.viewportContainer);
        this.container.addChild(this.titleText);

        this.drawBackground();
    }

    get currentRange(): number {
        return RADAR_RANGE_LEVELS[this.rangeIndex] ?? 10_000;
    }

    cycleRange(): number {
        this.rangeIndex = (this.rangeIndex + 1) % RADAR_RANGE_LEVELS.length;
        this.drawBackground();
        return this.currentRange;
    }

    isMaxRange(): boolean {
        return this.rangeIndex === RADAR_RANGE_LEVELS.length - 1;
    }

    resetRange(): void {
        this.rangeIndex = 1;
        this.drawBackground();
    }

    get visible(): boolean {
        return this.container.visible;
    }

    set visible(v: boolean) {
        this.container.visible = v;
    }

    toggle(): void {
        this.visible = !this.visible;
    }

    attachTo(parent: PIXI.Container): void {
        if (!this.managed.disposed && this.container.parent !== parent) {
            parent.addChild(this.container);
        }
    }

    dispose(): void {
        for (const sprite of this.planetSpritesPool) {
            sprite.texture = PIXI.Texture.EMPTY;
        }
        this.planetSpritesPool = [];
        this.starSprite = undefined;
        this.managed.dispose();
    }

    private ensureStarSprite(): void {
        if (this.starLoadStarted || this.managed.disposed || typeof document === "undefined") {
            return;
        }
        this.starLoadStarted = true;
        void PIXI.Assets.load<PIXI.Texture>(MEGA_STAR_ASSET_URL)
            .then((texture) => {
                if (this.managed.disposed || !texture || texture === PIXI.Texture.EMPTY) {
                    return;
                }
                const sprite = new PIXI.Sprite(texture);
                sprite.anchor.set(0.5, 0.5);
                sprite.visible = false;
                this.planetIconContainer.addChildAt(sprite, 0);
                this.starSprite = sprite;
            })
            .catch(() => {
                // Keep golden vector star fallback if the texture cannot be loaded.
            });
    }

    private getPlanetSprite(index: number): PIXI.Sprite {
        if (index < this.planetSpritesPool.length) {
            return this.planetSpritesPool[index];
        }
        const sprite = new PIXI.Sprite();
        sprite.anchor.set(0.5, 0.5);
        sprite.visible = false;
        this.planetIconContainer.addChild(sprite);
        this.planetSpritesPool.push(sprite);
        return sprite;
    }

    private drawBackground(): void {
        this.bgGraphics.clear();
        // Outer classic EV Nova charcoal panel (crisp 0px EV Nova corners)
        this.bgGraphics
            .rect(0, 0, MAP_SIZE, MAP_SIZE)
            .fill({ color: CLASSIC_HUD_HEX.bg, alpha: 0.9 })
            .stroke({ width: 1.5, color: CLASSIC_HUD_HEX.border, alpha: 0.95 });

        // Header bar
        this.bgGraphics
            .rect(2, 2, MAP_SIZE - 4, 22)
            .fill({ color: CLASSIC_HUD_HEX.bgHeader, alpha: 0.96 });

        // Radar grid
        this.gridGraphics.clear();
        const center = HALF_SIZE;
        const cy = HALF_SIZE + 10;
        const r1 = (HALF_SIZE - 25) * 0.35;
        const r2 = (HALF_SIZE - 25) * 0.7;
        const r3 = HALF_SIZE - 25;

        // Concentric distance rings
        this.gridGraphics.circle(center, cy, r1).stroke({ width: 1, color: CLASSIC_HUD_HEX.gridRing, alpha: 0.7 });
        this.gridGraphics.circle(center, cy, r2).stroke({ width: 1, color: CLASSIC_HUD_HEX.gridRing, alpha: 0.7 });
        this.gridGraphics.circle(center, cy, r3).stroke({ width: 1, color: CLASSIC_HUD_HEX.gridRingOuter, alpha: 0.8 });

        // Crosshairs
        this.gridGraphics.moveTo(center - r3, cy).lineTo(center + r3, cy).stroke({ width: 1, color: CLASSIC_HUD_HEX.gridCrosshair, alpha: 0.7 });
        this.gridGraphics.moveTo(center, cy - r3).lineTo(center, cy + r3).stroke({ width: 1, color: CLASSIC_HUD_HEX.gridCrosshair, alpha: 0.7 });
    }

    private getLabel(index: number): PIXI.Text {
        if (index < this.labelsPool.length) {
            return this.labelsPool[index];
        }
        const label = new PIXI.Text({
            text: "",
            style: {
                fontFamily: CLASSIC_HUD_MONO_FONT,
                fontSize: 8,
                fill: CLASSIC_HUD_HEX.textSecondary,
                stroke: { color: 0x050507, width: 2 },
                align: "center",
            },
        });
        label.anchor.set(0.5, 0);
        this.labelContainer.addChild(label);
        this.labelsPool.push(label);
        return label;
    }

    renderTacticalState(
        playerPos: { x: number; y: number },
        playerRotation: number,
        targetUuid: string | undefined,
        jumpRoute: string[] | undefined,
        ships: Array<{ uuid: string; pos: { x: number; y: number }; isPlayer: boolean; isEscort: boolean; isHostile: boolean; isMission?: boolean }>,
        planets: SmallMapPlanetEntry[],
        interference = 0,
        oreChunks: Array<{ uuid: string; pos: { x: number; y: number } }> = [],
        now = 0,
        inMegaSystem = false,
    ): void {
        this.blipsGraphics.clear();
        const currentRadius = this.currentRange;
        const mapScale = (HALF_SIZE - 20) / currentRadius;
        const rangeLabel = `${Math.round(currentRadius / 1000)}k u`;
        const isTargetBlinkOn = isRadarTargetBlinkOn(now);

        const nextTitle = interference > 0
            ? `TACTICAL GRID [${rangeLabel}] [STATIC ${interference}%]`
            : `TACTICAL GRID (H) [${rangeLabel}]`;
        if (this.titleText.text !== nextTitle) {
            this.titleText.text = nextTitle;
        }
        if (interference > 0) {
            const staticCount = Math.floor((interference / 100) * 20);
            for (let i = 0; i < staticCount; i++) {
                const sx = Math.random() * MAP_SIZE;
                const sy = 30 + Math.random() * (MAP_SIZE - 30);
                this.blipsGraphics.rect(sx, sy, 1, 1).fill({ color: 0x608090, alpha: 0.4 });
            }
        }
        const cx = HALF_SIZE;
        const cy = HALF_SIZE + 10;

        if (inMegaSystem) {
            this.ensureStarSprite();
            const safePxRadius = MEGA_SAFE_RADIUS * mapScale;
            if (safePxRadius <= HALF_SIZE - 8) {
                const playerDist = Math.hypot(playerPos.x, playerPos.y);
                const ringColor = playerDist >= MEGA_SAFE_RADIUS ? 0xff453a : 0xd97706;
                this.blipsGraphics
                    .circle(cx, cy, safePxRadius)
                    .stroke({ width: 1.25, color: ringColor, alpha: 0.7 });
            }
            if (this.starSprite) {
                this.starSprite.visible = true;
                this.starSprite.position.set(cx, cy);
                const maxDim = Math.max(1, this.starSprite.texture.width, this.starSprite.texture.height);
                this.starSprite.scale.set(18 / maxDim);
            } else {
                this.blipsGraphics.circle(cx, cy, 5.5).fill({ color: 0xff981a, alpha: 0.9 });
                this.blipsGraphics.circle(cx, cy, 3).fill({ color: 0xfff3b0, alpha: 1 });
            }
        } else if (this.starSprite) {
            this.starSprite.visible = false;
        }

        let planetSpriteIdx = 0;
        const labelCandidates: RadarPlanetLabelCandidate[] = [];
        const alertAlpha = 0.52 + 0.48 * Math.abs(Math.sin(now / 160));
        const warnAlpha = 0.55 + 0.45 * Math.abs(Math.sin(now / 220));

        // Draw planets and spobs with miniature icons
        for (const planet of planets) {
            const px = cx + planet.pos.x * mapScale;
            const py = cy + planet.pos.y * mapScale;
            if (px < VIEWPORT_X + 6 || px > MAP_SIZE - VIEWPORT_X - 6 || py < VIEWPORT_Y + 5 || py > MAP_SIZE - VIEWPORT_X - 6) continue;

            const isTarget = planet.uuid === targetUuid;
            const isHostilePort = Boolean(planet.isHostilePort);
            const isWarningPort = !isHostilePort && Boolean(planet.isWarningPort);
            const isDwarf = isMegaDwarfPlanetId(planet.planetId);
            const isMoon = isMegaSolMoonId(planet.planetId) || isMegaMoonName(planet.name);
            const isMinorBody = isDwarf || isMoon;
            const accentColor = isHostilePort
                ? 0xef4444
                : isWarningPort
                    ? 0xf5b82e
                    : planet.isStation
                        ? 0xd4d4d8
                        : planet.isInhabited === false
                            ? 0x808088
                            : 0xa8b4c2;
            const tex = planet.texture;
            const hasTex = Boolean(tex && tex !== PIXI.Texture.EMPTY && tex.width > 1 && tex.height > 1);
            let iconRadius = planet.isStation ? 3.5 : 4;

            if (hasTex && tex) {
                const sprite = this.getPlanetSprite(planetSpriteIdx++);
                if (sprite.texture !== tex) {
                    sprite.texture = tex;
                }
                const maxDim = Math.max(1, tex.width, tex.height);
                const iconSize = computeMapPlanetIconSize(maxDim, 13, 7.5, 18, Boolean(planet.isStation), isMinorBody);
                iconRadius = iconSize * 0.5;
                sprite.scale.set(iconSize / maxDim);
                sprite.position.set(px, py);
                sprite.visible = true;

                if (isHostilePort) {
                    this.blipsGraphics.circle(px, py, iconRadius + 2.0)
                        .stroke({ width: 1.7, color: 0xef4444, alpha: alertAlpha });
                } else if (isWarningPort) {
                    this.blipsGraphics.circle(px, py, iconRadius + 1.8)
                        .stroke({ width: 1.4, color: 0xf5b82e, alpha: warnAlpha });
                } else if (isTarget && isTargetBlinkOn) {
                    this.blipsGraphics.circle(px, py, iconRadius + 1.8).stroke({ width: 1.6, color: 0xffea00 });
                } else {
                    this.blipsGraphics.circle(px, py, iconRadius + 1.2).stroke({ width: 0.9, color: accentColor, alpha: 0.72 });
                }
                if (isTarget && isTargetBlinkOn && (isHostilePort || isWarningPort)) {
                    this.blipsGraphics.circle(px, py, iconRadius + 3.4).stroke({ width: 1.3, color: 0xffea00 });
                }
            } else {
                if (planet.isStation) {
                    this.blipsGraphics
                        .poly([px, py - iconRadius, px + iconRadius, py, px, py + iconRadius, px - iconRadius, py])
                        .fill(isTarget && isTargetBlinkOn ? 0xffffff : accentColor);
                } else {
                    this.blipsGraphics
                        .circle(px, py, isTarget && isTargetBlinkOn ? iconRadius + 0.8 : iconRadius)
                        .fill(isTarget && isTargetBlinkOn ? 0xffffff : accentColor);
                }
                if (isHostilePort) {
                    this.blipsGraphics.circle(px, py, iconRadius + 2.6)
                        .stroke({ width: 1.7, color: 0xef4444, alpha: alertAlpha });
                } else if (isWarningPort) {
                    this.blipsGraphics.circle(px, py, iconRadius + 2.4)
                        .stroke({ width: 1.4, color: 0xf5b82e, alpha: warnAlpha });
                } else if (isTarget && isTargetBlinkOn) {
                    this.blipsGraphics.circle(px, py, iconRadius + 2.5).stroke({ width: 1.5, color: 0xffea00 });
                }
            }

            const dxWorld = planet.pos.x - playerPos.x;
            const dyWorld = planet.pos.y - playerPos.y;
            const distWorldSq = dxWorld * dxWorld + dyWorld * dyWorld;
            const labelFill = isHostilePort
                ? 0xff6b6b
                : isWarningPort
                    ? 0xf5c852
                    : isTarget
                        ? CLASSIC_HUD_HEX.accentGold
                        : planet.isStation || planet.isInhabited !== false
                            ? CLASSIC_HUD_HEX.textPrimary
                            : CLASSIC_HUD_HEX.textMuted;
            const priority = isTarget
                ? 100
                : isHostilePort
                    ? 95
                    : isWarningPort
                        ? 90
                        : planet.isStation
                            ? 80
                            : planet.isInhabited !== false
                                ? 70
                                : !isMinorBody
                                    ? 50
                                    : 25;
            if (planet.name) {
                labelCandidates.push({
                    text: planet.name,
                    px: px - VIEWPORT_X,
                    py: py - VIEWPORT_Y,
                    iconRadius,
                    fill: labelFill,
                    priority,
                    distWorldSq,
                });
            }
        }

        const placedLabels = selectRadarPlanetLabels(labelCandidates, VIEWPORT_W, VIEWPORT_H);
        let labelIdx = 0;
        for (let i = 0; i < placedLabels.length; i++) {
            const placed = placedLabels[i]!;
            const label = this.getLabel(labelIdx++);
            if (label.text !== placed.text) {
                label.text = placed.text;
            }
            if (label.style.fill !== placed.fill) {
                label.style.fill = placed.fill;
            }
            label.position.set(placed.x + VIEWPORT_X, placed.y + VIEWPORT_Y);
            label.visible = true;
        }

        // Hide unused planet sprites and labels
        for (let i = planetSpriteIdx; i < this.planetSpritesPool.length; i++) {
            this.planetSpritesPool[i].visible = false;
        }
        for (let i = labelIdx; i < this.labelsPool.length; i++) {
            this.labelsPool[i].visible = false;
        }

        // Draw ships
        for (const ship of ships) {
            const sx = cx + ship.pos.x * mapScale;
            const sy = cy + ship.pos.y * mapScale;
            if (sx < 6 || sx > MAP_SIZE - 6 || sy < 26 || sy > MAP_SIZE - 6) continue;

            const isTarget = ship.uuid === targetUuid;
            let color = 0x90a4ae;
            let size = 2;

            if (ship.isMission) {
                color = 0xffa000;
                size = 3.5;
            } else if (ship.isHostile) {
                color = 0xff3333;
                size = 3;
            } else if (ship.isEscort) {
                color = 0x38ff75;
                size = 2.5;
            } else if (ship.isPlayer) {
                color = 0x00f0ff;
                size = 3;
            }

            const drawSize = isTarget && isTargetBlinkOn ? size + 1.5 : size;
            const drawColor = isTarget && isTargetBlinkOn ? 0xffffff : color;
            this.blipsGraphics.circle(sx, sy, drawSize).fill(drawColor);
            if (isTarget && isTargetBlinkOn) {
                this.blipsGraphics.rect(sx - 5, sy - 5, 10, 10).stroke({ width: 1.5, color: 0xffea00 });
            }
        }

        // Draw floating ore and cargo canisters
        for (const ore of oreChunks) {
            const ox = cx + ore.pos.x * mapScale;
            const oy = cy + ore.pos.y * mapScale;
            if (ox < 6 || ox > MAP_SIZE - 6 || oy < 26 || oy > MAP_SIZE - 6) continue;
            const isTarget = ore.uuid === targetUuid;
            this.blipsGraphics.rect(ox - 1, oy - 1, 2.5, 2.5)
                .fill(isTarget && isTargetBlinkOn ? 0xffffff : 0x80e5ff);
            if (isTarget && isTargetBlinkOn) {
                this.blipsGraphics.rect(ox - 3, oy - 3, 6, 6).stroke({ width: 1.5, color: 0xffea00 });
            }
        }

        // Draw Player flagship marker
        const pScreenX = cx + playerPos.x * mapScale;
        const pScreenY = cy + playerPos.y * mapScale;
        // Directional arrow/chevron pointing along playerRotation
        const forwardX = Math.sin(playerRotation);
        const forwardY = -Math.cos(playerRotation);
        const rightX = Math.cos(playerRotation);
        const rightY = Math.sin(playerRotation);

        const tipX = pScreenX + forwardX * 6;
        const tipY = pScreenY + forwardY * 6;
        const leftX = pScreenX - forwardX * 4 - rightX * 3.5;
        const leftY = pScreenY - forwardY * 4 - rightY * 3.5;
        const rightTailX = pScreenX - forwardX * 4 + rightX * 3.5;
        const rightTailY = pScreenY - forwardY * 4 + rightY * 3.5;

        this.blipsGraphics.poly([tipX, tipY, leftX, leftY, pScreenX, pScreenY, rightTailX, rightTailY]).fill(0xffffff);

        // Draw hyperspace jump vector if destination planned
        if (jumpRoute && jumpRoute.length > 0) {
            this.blipsGraphics.moveTo(pScreenX, pScreenY).lineTo(pScreenX + forwardX * 22, pScreenY + forwardY * 22)
                .stroke({ width: 1.5, color: CLASSIC_HUD_HEX.accentGold, alpha: 0.85 });
        }
    }
}

export const SmallMapResource = new Resource<SmallMap>("SmallMapResource");

const ShipsQuery = new Query([
    UUID,
    MovementStateComponent,
    ShipDataComponent,
    Optional(TargetComponent),
    Optional(PlayerStateComponent),
    Optional(HiredEscortComponent),
    Optional(MissionShipComponent),
    Optional(CloakStateComponent),
] as const);

const PlanetsQuery = new Query([
    UUID,
    MovementStateComponent,
    PlanetDataComponent,
    Optional(PlanetComponent),
    Optional(AnimationGraphicComponent),
] as const);

const OreQuery = new Query([
    UUID,
    MovementStateComponent,
    OreComponent,
] as const);

export const SmallMapControlSystem = new System({
    name: "SmallMapControlSystem",
    events: [EcsControlEvent],
    args: [EcsControlEvent, SmallMapResource, SingletonComponent] as const,
    step(events, smallMap) {
        for (const event of events) {
            if (event.action === "smallMap" && event.state === "start") {
                smallMap.toggle();
            }
        }
    },
});

const SMALL_MAP_REDRAW_INTERVAL_MS = 66;
const lastSmallMapDrawAt = new WeakMap<SmallMap, { time: number; target?: string; range: number }>();

export const DrawSmallMapSystem: System = new System({
    name: "DrawSmallMapSystem",
    args: [
        SmallMapResource,
        ScreenSize,
        MovementStateComponent,
        PlayerShipSelector,
        UUID,
        Optional(TargetComponent),
        Optional(JumpRouteComponent),
        ShipsQuery,
        PlanetsQuery,
        OreQuery,
        Optional(SystemIdResource),
        Optional(GameDataResource),
        Optional(TimeResource),
        Optional(PlanetTargetComponent),
        Optional(PlayerStateComponent),
        Optional(StatusBarResource),
        Optional(RealmModeResource),
        Optional(ArenaProtectionComponent),
    ] as const,
    step(smallMap, screenSize, playerMovement, _selector, playerUuid, playerTarget, jumpRoute, ships, allPlanets, ores, systemId, gameData, time, planetTarget, localState, statusBar, realmMode, localProtection) {
        if (!smallMap.visible) {
            return;
        }

        // Position in top-right of the playable area, to the left of StatusBar,
        // clearing the 520x38 Team Conquest tactical strip on narrower viewports.
        const safeBarWidth = statusBar?.width ?? 0;
        const playableWidth = Math.max(0, screenSize.x - safeBarWidth);
        const conquestStripActive = realmMode === 'conquest' || isConquestMode(localState);
        const topClearance = conquestStripActive && playableWidth < CONQUEST_STRIP_NARROW_PLAYABLE_WIDTH
            ? CONQUEST_STRIP_TOP_CLEARANCE
            : 0;
        const pos = computeSmallMapPosition(screenSize, safeBarWidth, topClearance);
        smallMap.container.position.set(pos.x, pos.y);

        const now = time?.time ?? 0;
        const activeTarget = playerTarget?.target ?? planetTarget?.target;
        const prev = lastSmallMapDrawAt.get(smallMap);
        if (prev
            && prev.target === activeTarget
            && prev.range === smallMap.currentRange
            && now - prev.time >= 0
            && now - prev.time < SMALL_MAP_REDRAW_INTERVAL_MS) {
            return;
        }
        lastSmallMapDrawAt.set(smallMap, { time: now, target: activeTarget, range: smallMap.currentRange });

        const planets = targetableStellars(allPlanets, row => row[2].id, localState);
        const interference = (systemId && gameData)
            ? (gameData.data.System.getCached(systemId)?.interference ?? 0)
            : 0;
        const inMegaSystem = isFfaMegaRealmMode(realmMode)
            || Boolean(localState && isFfaMegaMode(localState));

        const shipEntries: Array<{ uuid: string; pos: { x: number; y: number }; isPlayer: boolean; isEscort: boolean; isHostile: boolean; isMission?: boolean }> = [];
        for (const [uuid, movement, , target, playerState, escort, missionShip, cloak] of ships) {
            if (uuid === playerUuid) continue;
            if (cloak?.cloaked && cloak.alpha < 0.5) continue;
            const isPlayer = Boolean(playerState);
            const isEscort = Boolean(escort && escort.ownerUuid === playerUuid);
            const isMission = Boolean(missionShip);
            const isHostile = target?.target === playerUuid || isMission;
            shipEntries.push({
                uuid,
                pos: { x: movement.position.x, y: movement.position.y },
                isPlayer,
                isEscort,
                isHostile,
                isMission,
            });
        }

        const planetEntries: SmallMapPlanetEntry[] = [];
        for (const [uuid, movement, planetData, planet, graphic] of planets) {
            const planetId = planetData.id || planet?.id;
            planetEntries.push({
                uuid,
                planetId,
                name: planetData.name,
                pos: { x: movement.position.x, y: movement.position.y },
                texture: extractPlanetThumbnailTexture(graphic),
                isStation: isSpaceStationStellar(planet ?? planetData),
                isInhabited: isStellarInhabited(planet ?? planetData),
                isHostilePort: isPlanetHostileToStatus(localProtection, planetId),
                isWarningPort: isPlanetWarningStatus(localProtection, planetId),
            });
        }

        const oreEntries: Array<{ uuid: string; pos: { x: number; y: number } }> = [];
        for (const [uuid, movement] of ores) {
            oreEntries.push({
                uuid,
                pos: { x: movement.position.x, y: movement.position.y },
            });
        }

        smallMap.renderTacticalState(
            playerMovement.position,
            playerMovement.rotation.angle,
            activeTarget,
            jumpRoute?.route,
            shipEntries,
            planetEntries,
            interference,
            oreEntries,
            now,
            inMegaSystem,
        );
    },
});

export const SmallMapPlugin: Plugin = {
    name: "SmallMapPlugin",
    build(world) {
        const stage = world.resources.get(Stage);
        if (!stage) {
            throw new Error("Expected Stage resource to exist");
        }

        const smallMap = new SmallMap();
        smallMap.attachTo(stage);
        world.resources.set(SmallMapResource, smallMap);

        world.addSystem(SmallMapControlSystem);
        world.addSystem(DrawSmallMapSystem);
    },
    remove(world) {
        world.removeSystem(SmallMapControlSystem);
        world.removeSystem(DrawSmallMapSystem);
        const smallMap = world.resources.get(SmallMapResource);
        if (smallMap) {
            smallMap.dispose();
        }
        world.resources.delete(SmallMapResource);
    },
};
