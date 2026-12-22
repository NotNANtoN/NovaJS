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
import { isFfaMegaMode } from "../nova_plugin/conquest_config";
import { MEGA_SAFE_RADIUS } from "../nova_plugin/mega_system_layout";
import { isFfaMegaRealmMode, RealmModeResource } from "../nova_plugin/realm";
import { AnimationGraphicComponent } from "./animation_graphic_plugin";
import { createGraphicHandle, ManagedGraphic } from "./managed_graphic";
import { MEGA_STAR_ASSET_URL } from "./mega_system_display_plugin";
import { ScreenSize } from "./screen_size_plugin";
import { Stage } from "./stage_resource";
import {
    computeMapPlanetIconSize,
    extractPlanetThumbnailTexture,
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
    name: string;
    pos: { x: number; y: number };
    texture?: PIXI.Texture;
    isStation?: boolean;
    isInhabited?: boolean;
}

/**
 * Computes the top-left Stage coordinates for SmallMap so its entire
 * `MAP_SIZE × MAP_SIZE` panel stays inside the visible play area to the left
 * of the right-hand StatusBar.
 */
export function computeSmallMapPosition(
    screenSize: { x: number; y: number },
    statusBarWidth = 0,
): { x: number; y: number } {
    const safeBarWidth = Math.max(0, statusBarWidth);
    const playableWidth = Math.max(0, screenSize.x - safeBarWidth);
    const maxX = Math.max(0, playableWidth - MAP_SIZE);
    const maxY = Math.max(0, screenSize.y - MAP_SIZE);
    const x = Math.min(maxX, Math.max(0, playableWidth - MAP_SIZE - SMALL_MAP_MARGIN));
    const y = Math.min(maxY, Math.max(0, SMALL_MAP_MARGIN));
    return { x, y };
}

export class SmallMap {
    readonly container = new PIXI.Container();
    readonly managed: ManagedGraphic = createGraphicHandle(this.container);
    private readonly bgGraphics = new PIXI.Graphics();
    private readonly gridGraphics = new PIXI.Graphics();
    private readonly planetIconContainer = new PIXI.Container();
    private readonly planetIconMask = new PIXI.Graphics();
    private readonly blipsGraphics = new PIXI.Graphics();
    private readonly labelContainer = new PIXI.Container();
    private readonly titleText: PIXI.Text;
    private labelsPool: PIXI.Text[] = [];
    private planetSpritesPool: PIXI.Sprite[] = [];
    private starSprite?: PIXI.Sprite;
    private starLoadStarted = false;
    private rangeIndex = 1;

    constructor() {
        this.container.zIndex = 900;
        this.container.visible = false;

        this.titleText = new PIXI.Text({
            text: "TACTICAL GRID (H) [10k u]",
            style: {
                fontFamily: "Geneva, Monaco, Chicago, Arial, sans-serif",
                fontSize: 9,
                fontWeight: "bold",
                fill: 0x58c0ff,
                align: "center",
            },
        });
        this.titleText.anchor.set(0.5, 0);
        this.titleText.position.set(HALF_SIZE, 8);
        this.titleText.eventMode = 'static';
        (this.titleText as any).interactive = true;
        this.titleText.cursor = 'pointer';
        this.titleText.on('pointerdown', () => this.cycleRange());

        this.planetIconMask.rect(4, 25, MAP_SIZE - 8, MAP_SIZE - 29).fill(0xffffff);
        this.planetIconContainer.addChild(this.planetIconMask);
        this.planetIconContainer.mask = this.planetIconMask;

        this.container.addChild(this.bgGraphics);
        this.container.addChild(this.gridGraphics);
        this.container.addChild(this.planetIconContainer);
        this.container.addChild(this.blipsGraphics);
        this.container.addChild(this.labelContainer);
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
                this.planetIconContainer.addChildAt(sprite, 1);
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
        // Outer dark window panel
        this.bgGraphics
            .roundRect(0, 0, MAP_SIZE, MAP_SIZE, 8)
            .fill({ color: 0x050c18, alpha: 0.85 })
            .stroke({ width: 1.5, color: 0x225588, alpha: 0.9 });

        // Header bar
        this.bgGraphics
            .roundRect(2, 2, MAP_SIZE - 4, 22, 6)
            .fill({ color: 0x0e243d, alpha: 0.9 });

        // Radar grid
        this.gridGraphics.clear();
        const center = HALF_SIZE;
        const cy = HALF_SIZE + 10;
        const r1 = (HALF_SIZE - 25) * 0.35;
        const r2 = (HALF_SIZE - 25) * 0.7;
        const r3 = HALF_SIZE - 25;

        // Concentric distance rings
        this.gridGraphics.circle(center, cy, r1).stroke({ width: 1, color: 0x163e66, alpha: 0.5 });
        this.gridGraphics.circle(center, cy, r2).stroke({ width: 1, color: 0x163e66, alpha: 0.5 });
        this.gridGraphics.circle(center, cy, r3).stroke({ width: 1, color: 0x20558a, alpha: 0.65 });

        // Crosshairs
        this.gridGraphics.moveTo(center - r3, cy).lineTo(center + r3, cy).stroke({ width: 1, color: 0x163e66, alpha: 0.4 });
        this.gridGraphics.moveTo(center, cy - r3).lineTo(center, cy + r3).stroke({ width: 1, color: 0x163e66, alpha: 0.4 });
    }

    private getLabel(index: number): PIXI.Text {
        if (index < this.labelsPool.length) {
            return this.labelsPool[index];
        }
        const label = new PIXI.Text({
            text: "",
            style: {
                fontFamily: "Geneva, Monaco, Arial, sans-serif",
                fontSize: 8,
                fill: 0xa0c8e0,
                stroke: { color: 0x040912, width: 2 },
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

        let labelIdx = 0;
        let planetSpriteIdx = 0;

        // Draw planets and spobs with miniature icons
        for (const planet of planets) {
            const px = cx + planet.pos.x * mapScale;
            const py = cy + planet.pos.y * mapScale;
            if (px < 10 || px > MAP_SIZE - 10 || py < 30 || py > MAP_SIZE - 10) continue;

            const isTarget = planet.uuid === targetUuid;
            const accentColor = planet.isStation
                ? 0x38e8ff
                : planet.isInhabited === false
                    ? 0xf59e0b
                    : 0x38b0ff;
            const tex = planet.texture;
            const hasTex = Boolean(tex && tex !== PIXI.Texture.EMPTY && tex.width > 1 && tex.height > 1);
            let iconRadius = planet.isStation ? 3.5 : 4;

            if (hasTex && tex) {
                const sprite = this.getPlanetSprite(planetSpriteIdx++);
                if (sprite.texture !== tex) {
                    sprite.texture = tex;
                }
                const maxDim = Math.max(1, tex.width, tex.height);
                const iconSize = computeMapPlanetIconSize(maxDim, 13, 7.5, 18, Boolean(planet.isStation));
                iconRadius = iconSize * 0.5;
                sprite.scale.set(iconSize / maxDim);
                sprite.position.set(px, py);
                sprite.visible = true;

                if (isTarget && isTargetBlinkOn) {
                    this.blipsGraphics.circle(px, py, iconRadius + 1.8).stroke({ width: 1.6, color: 0xffea00 });
                } else {
                    this.blipsGraphics.circle(px, py, iconRadius + 1.2).stroke({ width: 0.9, color: accentColor, alpha: 0.72 });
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
                if (isTarget && isTargetBlinkOn) {
                    this.blipsGraphics.circle(px, py, iconRadius + 2.5).stroke({ width: 1.5, color: 0xffea00 });
                }
            }

            const label = this.getLabel(labelIdx++);
            if (label.text !== planet.name) {
                label.text = planet.name;
            }
            const labelFill = isTarget
                ? 0xfff3a0
                : planet.isStation
                    ? 0x99f6ff
                    : planet.isInhabited === false
                        ? 0xfde68a
                        : 0xa0c8e0;
            if (label.style.fill !== labelFill) {
                label.style.fill = labelFill;
            }
            label.position.set(px, py + iconRadius + 2.5);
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
                .stroke({ width: 1.5, color: 0x00e5ff, alpha: 0.8 });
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
    ] as const,
    step(smallMap, screenSize, playerMovement, _selector, playerUuid, playerTarget, jumpRoute, ships, allPlanets, ores, systemId, gameData, time, planetTarget, localState, statusBar, realmMode) {
        if (!smallMap.visible) {
            return;
        }

        // Position in top-right of the playable area, to the left of StatusBar.
        const pos = computeSmallMapPosition(screenSize, statusBar?.width ?? 0);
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
        for (const [uuid, movement, , target, playerState, escort, missionShip] of ships) {
            if (uuid === playerUuid) continue;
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
            planetEntries.push({
                uuid,
                name: planetData.name,
                pos: { x: movement.position.x, y: movement.position.y },
                texture: extractPlanetThumbnailTexture(graphic),
                isStation: isSpaceStationStellar(planet ?? planetData),
                isInhabited: isStellarInhabited(planet ?? planetData),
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
