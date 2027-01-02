import { PlanetData } from "novadatainterface/PlanetData";
import { ShipData } from "novadatainterface/ShipData";
import { StatusBarData, StatusBarDataArea } from "novadatainterface/StatusBarData";
import { Emit, Entities, GetEntity, RunQuery, UUID } from "nova_ecs/arg_types";
import { Component } from "nova_ecs/component";
import { Position } from "nova_ecs/datatypes/position";
import { Vector } from "nova_ecs/datatypes/vector";
import { Optional } from "nova_ecs/optional";
import { Entity } from "nova_ecs/entity";
import { Plugin } from "nova_ecs/plugin";
import { MovementState, MovementStateComponent } from "nova_ecs/plugins/movement_plugin";
import { MultiplayerData } from "nova_ecs/plugins/multiplayer_plugin";
import { TimeResource } from "nova_ecs/plugins/time_plugin";
import { Query } from "nova_ecs/query";
import { StatusBarResource } from "./status_bar_resource";
import { System } from "nova_ecs/system";
import { SingletonComponent } from "nova_ecs/world";
import * as PIXI from "pixi.js";
import { GameData } from "../client/gamedata/GameData";
import { GameDataResource } from "../nova_plugin/game_data_resource";
import { SystemIdResource } from "../nova_plugin/system_id_resource";
import { GovernmentRelationResource } from "../nova_plugin/govt_relations";
import { ArmorComponent, ShieldComponent } from "../nova_plugin/health_plugin";
import { GovtComponent } from "../nova_plugin/npc_components";
import {
    LandingResultEvent,
    PlanetDataComponent,
    landingResultMessage,
} from "../nova_plugin/planet_plugin";
import { CAPTURE_SOUND_ID, SoundEvent } from "../nova_plugin/sound_event";
import { PlayerShipSelector } from "../nova_plugin/player_ship_plugin";
import { AsteroidComponent, AsteroidDataComponent, OreComponent } from "../nova_plugin/asteroid_plugin";
import {
    conquestOreCreditValue,
    isSpaceStationStellar,
    isStellarInhabited,
} from "../nova_plugin/conquest_cargo";
import { ShipDataComponent, ShipPhysicsComponent } from "../nova_plugin/ship_plugin";
import { effectiveFuelCapacity, shouldHideArmorBar } from "../nova_plugin/fuel_regen_plugin";
import {
    LocalPilotIdResource,
    PlayerState,
    PlayerStateComponent,
} from "../nova_plugin/player_state";
import { findEscapePodOutfit } from "../nova_plugin/escape_pod";
import {
    FuelGauge,
    fuelJumpBlocks,
    INSUFFICIENT_FUEL_MESSAGE,
} from "../nova_plugin/fuel";

import {
    JumpRefusedEvent,
    JumpRouteComponent,
    MEGA_JUMP_DISABLED_MESSAGE,
    NO_DESTINATION_MESSAGE,
    TOO_CLOSE_TO_CENTER_MESSAGE,
} from "../nova_plugin/jump_plugin";
import {
    isMegaDwarfPlanetId,
    isMegaMoonName,
    isMegaSolMoonId,
    MEGA_SAFE_RADIUS,
    megaCustomPlanetSubtitle,
} from "../nova_plugin/mega_system_layout";
import { Stat } from "../nova_plugin/stat";
import {
    CloakDeviceComponent,
    CloakRefusedEvent,
    CloakStateComponent,
} from "../nova_plugin/cloaking_plugin";
import { getMegaHubSpec } from "../nova_plugin/mega_system_hubs";
import { TargetComponent } from "../nova_plugin/target_component";
import { PlanetComponent, PlanetTargetComponent, PlanetType } from "../nova_plugin/planet_plugin";
import { targetableStellars } from "../nova_plugin/stellar_visibility";
import {
    ActiveSecondaryWeapon,
    BayAmmoComponent,
    getSecondaryWeaponAmmoCount,
} from "../nova_plugin/weapon_plugin";
import { OutfitsStateComponent } from "../nova_plugin/outfit_plugin";
import { WeaponsStateComponent } from "../nova_plugin/weapons_state";
import { AnimationGraphic } from "./animation_graphic";
import { AnimationGraphicComponent } from "./animation_graphic_plugin";
import { DisabledComponent } from "../nova_plugin/death_plugin";
import { MEGA_STAR_ASSET_URL } from "./mega_system_display_plugin";
import { renderOre3DToCanvas } from "./ore_3d_mesh";
import { getCollectibleSpriteTexture, oreVisualSpec, OreVisualSpec } from "./ore_display_plugin";
import { PixiAppResource } from "./pixi_app_resource";
import { ResizeEvent } from "./screen_size_plugin";
import { STAGE_Z } from "./stage_layers";
import { Stage } from "./stage_resource";
import {
    AuxCloakStatus,
    AuxEscortSummary,
    AuxTacticalPanelContent,
    boardingOutcomeText,
    FACTION_CONSOLE_PICTS,
    formatAuxTacticalPanel,
    formatNavigationSectorStatus,
    formatSecondaryWeaponLabel,
    isRadarTargetBlinkOn,
    NavigationSectorStatusInput,
    resolveFactionConsolePictId,
    statusBarCargoText,
    statusBarNavigationText,
    statusBarTargetHealth,
    statusBarTargetStatus,
} from "./status_bar_content";
import {
    BoardingNoticeComponent,
    BoardingOutcomeComponent,
} from "../nova_plugin/boarding_plugin";
import { EscortOrderNoticeComponent, HiredEscortComponent } from "../nova_plugin/escort_plugin";
import {
    ArenaProtectionComponent,
    ArenaProtectionStatus,
    isPlanetHostileToStatus,
    isPlanetWarningStatus,
    portHostileRemainingSec,
    portWarningRemainingSec,
} from "../nova_plugin/arena_protection_component";
import {
    CONQUEST_SYSTEM_LABELS,
    ConquestBotComponent,
    isArenaMode,
    isFfaMegaMode,
    isFfaMode,
} from "../nova_plugin/conquest_config";
import { findConquestWorldState, isFfaRuleset } from "../nova_plugin/conquest_match";
import { isArenaRealmMode, isFfaMegaRealmMode, RealmModeResource } from "../nova_plugin/realm";
import { CLASSIC_HUD_FONT, isDebugMode } from "./classic_hud_theme";
import { domModalManager } from "../ui/dom_modal_manager";
import {
    CommStatusBarResource,
    CommStatusBarState,
    ToggleFlightGuideEvent,
    ToggleScoreboardEvent,
} from "./comm_status_bar_plugin";
import { formatBotTargetSubtitle, targetLabel, TargetLabelPieces } from "./target_label";
import { OpenPilotDirectoryEvent, WingHudSummaryResource } from "./wing_hud_plugin";

const SIDEBAR_EXT_ASSET_URL = '/assets/evn_ui_sidebar_ext.webp';
const SIDEBAR_EXT_WIDTH = 194;
const SIDEBAR_EXT_HEIGHT = 260;
const AUX_CRT_RECT = { x: 9, y: 9, w: 175, h: 143 } as const;
const AUX_CRT_LAYOUT_HEIGHT = 156;
const AUX_BODY_LINE_COUNT = 5;

const STATUS_BAR_CONTENT_HEIGHT = 620;
const STATUS_BAR_MIN_SCALE = 1.0;
const STATUS_BAR_MAX_SCALE = 1.42;
const STATUS_BAR_MAX_WIDTH_FRACTION = 0.27;

/**
 * Computes a crisp responsive scale factor for the right-hand HUD StatusBar so
 * the classic 194px EV Nova sidebar scales up cleanly on modern desktop displays
 * without clipping active HUD panels or crowding narrower viewports.
 */
export function computeStatusBarScale(
    viewportWidth: number,
    viewportHeight: number,
    baseWidth: number,
    baseHeight: number,
    auxHeight = 0,
): number {
    if (baseWidth <= 0 || baseHeight <= 0 || viewportWidth <= 0 || viewportHeight <= 0) {
        return 1;
    }
    const baseEffective = Math.min(baseHeight, STATUS_BAR_CONTENT_HEIGHT);
    const effectiveHeight = auxHeight > 0
        ? Math.max(baseEffective, baseHeight + auxHeight)
        : baseEffective;
    const byHeight = (viewportHeight * 0.98) / Math.max(1, effectiveHeight);
    const byWidth = (viewportWidth * STATUS_BAR_MAX_WIDTH_FRACTION) / Math.max(1, baseWidth);
    const raw = Math.min(byHeight, byWidth, STATUS_BAR_MAX_SCALE);
    return Math.round(Math.max(STATUS_BAR_MIN_SCALE, raw) * 100) / 100;
}

export function extractPlanetThumbnailTexture(
    graphic: AnimationGraphic | undefined,
): PIXI.Texture | undefined {
    if (!graphic || graphic.managed.disposed) {
        return undefined;
    }
    const base = graphic.sprites.get('baseImage')?.pixiSprite.texture;
    if (base && base !== PIXI.Texture.EMPTY && base.width > 1 && base.height > 1) {
        return base;
    }
    for (const entry of graphic.sprites.values()) {
        const tex = entry.pixiSprite.texture;
        if (tex && tex !== PIXI.Texture.EMPTY && tex.width > 1 && tex.height > 1) {
            return tex;
        }
    }
    return undefined;
}

export function computeMapPlanetIconSize(
    textureMaxDim: number,
    basePx: number,
    minPx: number,
    maxPx: number,
    isStation = false,
    isDwarfPlanet = false,
): number {
    if (!Number.isFinite(textureMaxDim) || textureMaxDim <= 0) {
        const factor = isDwarfPlanet ? 0.5 : (isStation ? 0.78 : 1);
        return Math.round(Math.max(minPx, basePx * factor) * 10) / 10;
    }
    const ratio = Math.pow(textureMaxDim / 130, 0.9);
    const scaleFactor = isDwarfPlanet ? 0.5 : (isStation ? 0.78 : 1);
    const raw = basePx * ratio * scaleFactor;
    return Math.round(Math.max(minPx, Math.min(maxPx, raw)) * 10) / 10;
}

function shortenRadarPlanetName(name: string): string {
    const trimmed = name.trim();
    if (trimmed.length <= 11) {
        return trimmed;
    }
    return `${trimmed.slice(0, 10)}…`;
}

export interface RadarPlanetLabelCandidate {
    readonly text: string;
    readonly px: number;
    readonly py: number;
    readonly iconRadius: number;
    readonly fill: number;
    readonly priority: number;
    readonly distWorldSq: number;
}

export interface PlacedRadarPlanetLabel {
    readonly text: string;
    readonly x: number;
    readonly y: number;
    readonly fill: number;
}

/**
 * Selects non-overlapping planet/moon labels for the compact radar minimap,
 * strictly prioritizing nav-targeted stellars -> inhabited ports/stations ->
 * major planets -> nearby moons/dwarfs so dense Sol layouts stay clean.
 */
export function selectRadarPlanetLabels(
    candidates: readonly RadarPlanetLabelCandidate[],
    radarW: number,
    radarH: number,
): PlacedRadarPlanetLabel[] {
    if (candidates.length === 0) return [];
    const sorted = [...candidates].sort((a, b) => {
        if (b.priority !== a.priority) return b.priority - a.priority;
        return a.distWorldSq - b.distWorldSq;
    });
    const placed: PlacedRadarPlanetLabel[] = [];
    const boxes: Array<{ x1: number; y1: number; x2: number; y2: number }> = [];
    const labelH = 10;
    const padX = 2;
    const padY = 1;

    for (let i = 0; i < sorted.length; i++) {
        const cand = sorted[i]!;
        const halfW = Math.max(14, cand.text.length * 2.75);
        const x = Math.max(halfW + 1, Math.min(radarW - halfW - 1, cand.px));
        const yBelow = Math.min(radarH - labelH, cand.py + cand.iconRadius + 2.2);
        const yAbove = Math.max(1, cand.py - cand.iconRadius - labelH - 1.5);

        const fitsAt = (ly: number): boolean => {
            const x1 = x - halfW - padX;
            const x2 = x + halfW + padX;
            const y1 = ly - padY;
            const y2 = ly + labelH + padY;
            for (let b = 0; b < boxes.length; b++) {
                const box = boxes[b]!;
                if (x1 < box.x2 && x2 > box.x1 && y1 < box.y2 && y2 > box.y1) {
                    return false;
                }
            }
            return true;
        };

        let chosenY: number | undefined;
        if (fitsAt(yBelow)) {
            chosenY = yBelow;
        } else if (fitsAt(yAbove)) {
            chosenY = yAbove;
        } else if (cand.priority >= 100) {
            // Always show the active nav target label even in extreme crowding.
            chosenY = yBelow;
        }

        if (chosenY !== undefined) {
            boxes.push({
                x1: x - halfW - padX,
                y1: chosenY - padY,
                x2: x + halfW + padX,
                y2: chosenY + labelH + padY,
            });
            placed.push({ text: cand.text, x, y: chosenY, fill: cand.fill });
        }
    }
    return placed;
}


class StatusBar {
    readonly container = new PIXI.Container();
    readonly buildPromise: Promise<void>;
    readonly defaultConsolePictId: string;
    built = false;
    width = 0;
    baseWidth = 0;
    baseHeight = 0;
    scale = 1;
    private destroyed = false;
    private radarScale = new Vector(6000, 6000);
    private readonly megaRadarSpan = 6_800;
    private bottomFill = new PIXI.Graphics();
    private backgroundSprite?: PIXI.Sprite;
    private defaultBackgroundTexture?: PIXI.Texture;
    private activeConsolePictId: string;
    private consolePictRequest = 0;
    private availablePictIds?: Set<string>;
    private consolePictRetryAfter = new Map<string, number>();
    private sidebarExtContainer = new PIXI.Container();
    private sidebarExtFallback = new PIXI.Graphics();
    private sidebarExtSprite = new PIXI.Sprite();
    private auxCrtContainer = new PIXI.Container();
    private auxCrtMask = new PIXI.Graphics();
    private auxHeaderText?: PIXI.Text;
    private auxBodyTexts: PIXI.Text[] = [];
    private auxFooterLeftText?: PIXI.Text;
    private auxFooterRightText?: PIXI.Text;
    private lastAuxKey = '';
    private lastAuxContent?: AuxTacticalPanelContent;
    private visibleAuxHeight: number = AUX_CRT_RECT.h;
    private playerInFlight = true;
    private commStatusBar?: CommStatusBarState;
    private onAuxFooterLeftClick?: () => void;
    private onAuxFooterRightClick?: () => void;
    private combatLadder: readonly string[] = [];
    private radarOverlayContainer = new PIXI.Container();
    private radarOverlayMask = new PIXI.Graphics();
    private radarStarSprite?: PIXI.Sprite;
    private radarStarLoadStarted = false;
    private radarPlanetSprites: PIXI.Sprite[] = [];
    private radarPlanetLabels: PIXI.Text[] = [];
    private radar = new PIXI.Graphics();
    radarPeriod = 200;
    private statsGraphics = new PIXI.Graphics();
    private cargoContainer = new PIXI.Container();
    private navigationContainer = new PIXI.Container();

    private targetContainer = new PIXI.Container();
    private noTargetContainer = new PIXI.Container();
    private targetSprite = new PIXI.Sprite();
    private targetRenderTexture?: PIXI.RenderTexture;
    private targetRenderTextureSize = { width: 0, height: 0 };
    private lastLiveTargetGraphicId = -1;
    private lastLiveTargetRenderAt = -Infinity;
    private orePreviewCanvas?: HTMLCanvasElement;
    private orePreviewCtx?: CanvasRenderingContext2D | null;
    private orePreviewTexture?: PIXI.Texture;
    private lastOrePreviewRenderAt = -Infinity;
    private lastOrePreviewKey = '';
    private requestedTargetPict?: string;
    private readyTargetPict?: string;
    private targetPictRequest = 0;
    private navigationHop?: string;
    private navigationRequest = 0;
    private cargoNames: readonly string[] = [];

    private text: { [index: string]: PIXI.Text } = {};

    constructor(private statusBarData: StatusBarData, private gameData: GameData,
                private renderer: PIXI.Renderer) {
        this.defaultConsolePictId = statusBarData.image || FACTION_CONSOLE_PICTS.civilian;
        this.activeConsolePictId = this.defaultConsolePictId;
        this.buildPromise = this.build();
        this.container.label = 'StatusBar';
        this.container.zIndex = STAGE_Z.HUD;
    }

    setCommStatusBar(commStatusBar: CommStatusBarState | undefined): void {
        this.commStatusBar = commStatusBar;
    }

    setAuxFooterHandlers(handlers: {
        onLeftClick?: () => void;
        onRightClick?: () => void;
    }): void {
        this.onAuxFooterLeftClick = handlers.onLeftClick;
        this.onAuxFooterRightClick = handlers.onRightClick;
    }

    getCombatLadder(): readonly string[] {
        return this.combatLadder;
    }

    getActiveConsolePictId(): string {
        return this.activeConsolePictId;
    }

    setPlayerInFlight(inFlight: boolean): void {
        this.playerInFlight = inFlight;
    }

    isPlayerInFlight(): boolean {
        return this.playerInFlight;
    }

    private async build() {
        const background = await this.gameData.spriteFromPictAsync(this.statusBarData.image);
        if (this.destroyed) {
            background.destroy();
            return;
        }
        this.backgroundSprite = background;
        this.defaultBackgroundTexture = background.texture;
        this.baseWidth = background.width;
        this.baseHeight = background.height;
        this.width = background.width;
        this.container.addChild(this.bottomFill);
        this.container.addChild(background);
        this.buildSidebarExtension();

        const dataAreas = this.statusBarData.dataAreas;
        const [radarX, radarY] = dataAreas.radar.position;
        const [radarW, radarH] = dataAreas.radar.size;

        this.radarOverlayContainer.label = 'RadarOverlay';
        this.radarOverlayContainer.position.set(radarX, radarY);
        this.radarOverlayMask.clear();
        this.radarOverlayMask.rect(0, 0, radarW, radarH).fill(0xffffff);
        this.radarOverlayContainer.addChild(this.radarOverlayMask);
        this.radarOverlayContainer.mask = this.radarOverlayMask;
        this.container.addChild(this.radarOverlayContainer);

        [this.radar.position.x, this.radar.position.y] = dataAreas.radar.position;
        this.container.addChild(this.radar);
        this.container.addChild(this.statsGraphics);
        const [targetW, targetH] = dataAreas.targeting.size;
        const targetMask = new PIXI.Graphics();
        targetMask.rect(0, 0, targetW, targetH).fill(0xffffff);
        this.targetContainer.addChild(targetMask);
        this.targetContainer.mask = targetMask;
        this.targetContainer.addChild(this.targetSprite);
        this.targetSprite.anchor.set(0.5, 0.5);
        this.targetSprite.position.x = targetW / 2;
        this.targetSprite.position.y = targetH / 2;

        this.makeText();
        void this.loadStringLists();
        void this.loadAvailablePictIds();
        this.built = true;
    }

    private async loadAvailablePictIds(): Promise<void> {
        try {
            const ids = await this.gameData.ids;
            if (!this.destroyed && Array.isArray(ids?.PictImage) && ids.PictImage.length > 0) {
                this.availablePictIds = new Set(ids.PictImage);
            }
        } catch {
            // Leave undefined so textureFromPictAsync handles availability cleanly.
        }
    }

    /**
     * Dynamically swaps the retail EV Nova faction status bar console
     * (`nova:700` Civilian through `nova:706` Vell-os) with dimension checks,
     * transient retry backoff (never permanently blacklisting temporary load
     * errors), and safe fallback to `defaultConsolePictId` when unavailable.
     */
    setFactionConsole(pictId: string): void {
        const requested = pictId || this.defaultConsolePictId;
        const now = Date.now();
        const retryAt = this.consolePictRetryAfter.get(requested) ?? 0;
        const desired = (retryAt > now) ? this.defaultConsolePictId : requested;
        if (desired === this.activeConsolePictId || !this.backgroundSprite || this.destroyed) {
            return;
        }
        this.activeConsolePictId = desired;
        const request = ++this.consolePictRequest;

        if (desired === this.defaultConsolePictId) {
            if (this.defaultBackgroundTexture && !this.backgroundSprite.destroyed) {
                this.backgroundSprite.texture = this.defaultBackgroundTexture;
                if (this.baseWidth > 0 && this.baseHeight > 0) {
                    this.backgroundSprite.width = this.baseWidth;
                    this.backgroundSprite.height = this.baseHeight;
                }
            }
            return;
        }

        if (this.availablePictIds && !this.availablePictIds.has(desired)) {
            this.restoreDefaultConsole(request);
            return;
        }

        void this.gameData.textureFromPictAsync(desired)
            .then((texture) => {
                if (
                    this.destroyed
                    || request !== this.consolePictRequest
                    || !this.backgroundSprite
                    || this.backgroundSprite.destroyed
                ) {
                    return;
                }
                const validTexture = Boolean(
                    texture
                    && texture !== PIXI.Texture.EMPTY
                    && texture.width > 1
                    && texture.height > 1,
                );
                const compatibleGeometry = validTexture && (
                    this.baseWidth <= 0
                    || this.baseHeight <= 0
                    || (
                        Math.abs(texture.width - this.baseWidth) <= 4
                        && Math.abs(texture.height - this.baseHeight) <= 4
                    )
                );
                if (compatibleGeometry) {
                    this.consolePictRetryAfter.delete(desired);
                    this.backgroundSprite.texture = texture;
                    if (this.baseWidth > 0 && this.baseHeight > 0) {
                        this.backgroundSprite.width = this.baseWidth;
                        this.backgroundSprite.height = this.baseHeight;
                    }
                } else {
                    this.consolePictRetryAfter.set(desired, Date.now() + 15_000);
                    this.restoreDefaultConsole(request);
                }
            })
            .catch(() => {
                this.consolePictRetryAfter.set(desired, Date.now() + 15_000);
                this.restoreDefaultConsole(request);
            });
    }

    private restoreDefaultConsole(request: number): void {
        if (
            this.destroyed
            || request !== this.consolePictRequest
            || !this.backgroundSprite
            || this.backgroundSprite.destroyed
        ) {
            return;
        }
        this.activeConsolePictId = this.defaultConsolePictId;
        if (this.defaultBackgroundTexture) {
            this.backgroundSprite.texture = this.defaultBackgroundTexture;
            if (this.baseWidth > 0 && this.baseHeight > 0) {
                this.backgroundSprite.width = this.baseWidth;
                this.backgroundSprite.height = this.baseHeight;
            }
        }
    }

    private buildSidebarExtension(): void {
        const extWidth = this.baseWidth > 0 ? this.baseWidth : SIDEBAR_EXT_WIDTH;
        const extY = this.baseHeight > 0 ? this.baseHeight : 600;

        this.sidebarExtContainer.label = 'SidebarExtension';
        this.sidebarExtContainer.position.set(0, extY);

        // Weathered steel fallback matching /assets/evn_ui_sidebar_ext.webp (194x260)
        this.sidebarExtFallback.clear();
        this.sidebarExtFallback
            .rect(0, 0, extWidth, SIDEBAR_EXT_HEIGHT)
            .fill({ color: 0x26292f, alpha: 1 })
            .stroke({ width: 1, color: 0x4b525c, alpha: 1 });
        this.sidebarExtFallback
            .rect(AUX_CRT_RECT.x, AUX_CRT_RECT.y, AUX_CRT_RECT.w, AUX_CRT_RECT.h)
            .fill({ color: 0x000000, alpha: 1 })
            .stroke({ width: 1, color: 0x3b4048, alpha: 1 });
        this.sidebarExtContainer.addChild(this.sidebarExtFallback);

        this.sidebarExtSprite.label = 'SidebarExtensionSprite';
        this.sidebarExtSprite.visible = false;
        this.sidebarExtContainer.addChild(this.sidebarExtSprite);

        // Auxiliary Tactical CRT Well strictly inside x=9, y=9, w=175, h=143
        this.auxCrtContainer.label = 'AuxTacticalCrtWell';
        this.auxCrtContainer.position.set(AUX_CRT_RECT.x, AUX_CRT_RECT.y);
        this.auxCrtMask.clear();
        this.auxCrtMask.rect(0, 0, AUX_CRT_RECT.w, AUX_CRT_RECT.h).fill(0xffffff);
        this.auxCrtContainer.addChild(this.auxCrtMask);
        this.auxCrtContainer.mask = this.auxCrtMask;

        this.auxHeaderText = new PIXI.Text({
            text: '',
            style: {
                fontFamily: CLASSIC_HUD_FONT,
                fontSize: 9.5,
                fontWeight: 'bold',
                fill: 0xe8df7a,
                align: 'center',
            },
        });
        this.auxHeaderText.anchor.set(0.5, 0);
        this.auxHeaderText.position.set(AUX_CRT_RECT.w / 2, 5);
        this.auxCrtContainer.addChild(this.auxHeaderText);

        this.auxBodyTexts = [];
        for (let i = 0; i < AUX_BODY_LINE_COUNT; i++) {
            const line = new PIXI.Text({
                text: '',
                style: {
                    fontFamily: CLASSIC_HUD_FONT,
                    fontSize: 9,
                    fill: 0xd4d4d8,
                    align: 'left',
                },
            });
            line.position.set(7, 21 + i * 14);
            line.visible = false;
            this.auxCrtContainer.addChild(line);
            this.auxBodyTexts.push(line);
        }

        const footerStyle: PIXI.TextStyleOptions = {
            fontFamily: CLASSIC_HUD_FONT,
            fontSize: 8.5,
            fill: 0x9ca3af,
        };
        this.auxFooterLeftText = new PIXI.Text({ text: '', style: { ...footerStyle } });
        this.auxFooterLeftText.position.set(7, AUX_CRT_RECT.h - 15);
        this.auxFooterLeftText.eventMode = 'static';
        (this.auxFooterLeftText as any).interactive = true;
        this.auxFooterLeftText.cursor = 'pointer';
        this.auxFooterLeftText.on('pointerdown', () => this.onAuxFooterLeftClick?.());

        this.auxFooterRightText = new PIXI.Text({ text: '', style: { ...footerStyle } });
        this.auxFooterRightText.anchor.set(1, 0);
        this.auxFooterRightText.position.set(AUX_CRT_RECT.w - 7, AUX_CRT_RECT.h - 15);
        this.auxFooterRightText.eventMode = 'static';
        (this.auxFooterRightText as any).interactive = true;
        this.auxFooterRightText.cursor = 'pointer';
        this.auxFooterRightText.on('pointerdown', () => this.onAuxFooterRightClick?.());

        this.auxCrtContainer.addChild(this.auxFooterLeftText, this.auxFooterRightText);
        this.sidebarExtContainer.addChild(this.auxCrtContainer);
        this.container.addChild(this.sidebarExtContainer);

        if (typeof document !== 'undefined') {
            void PIXI.Assets.load<PIXI.Texture>(SIDEBAR_EXT_ASSET_URL)
                .then((texture) => {
                    if (
                        this.destroyed
                        || !texture
                        || texture === PIXI.Texture.EMPTY
                        || this.sidebarExtSprite.destroyed
                    ) {
                        return;
                    }
                    this.sidebarExtSprite.texture = texture;
                    this.sidebarExtSprite.width = extWidth;
                    this.sidebarExtSprite.height = SIDEBAR_EXT_HEIGHT;
                    this.sidebarExtSprite.visible = true;
                    this.sidebarExtFallback.visible = false;
                })
                .catch(() => {
                    // Keep weathered-steel fallback visible when asset cannot load.
                });
        }
    }

    updateAuxTacticalPanel(content: AuxTacticalPanelContent): void {
        this.lastAuxContent = content;
        if (!this.built || !this.auxHeaderText) {
            return;
        }
        const key = `${content.header}|${content.footerLeft ?? ''}|${content.footerRight ?? ''}|${Math.floor(this.visibleAuxHeight)}|`
            + content.lines.map(l => `${l.text}:${l.fill}`).join(';');
        if (key === this.lastAuxKey) {
            return;
        }
        this.lastAuxKey = key;

        const footerY = Math.min(
            AUX_CRT_RECT.h - 15,
            Math.max(20, Math.floor(this.visibleAuxHeight) - 15),
        );
        const hasFooter = Boolean(content.footerLeft || content.footerRight);
        const maxBodyBottom = hasFooter ? footerY - 2 : Math.floor(this.visibleAuxHeight) - 2;

        this.setTextIfChanged(this.auxHeaderText, content.header);
        for (let i = 0; i < this.auxBodyTexts.length; i++) {
            const sprite = this.auxBodyTexts[i]!;
            const line = content.lines[i];
            const lineBottom = 21 + i * 14 + 12;
            if (line && lineBottom <= maxBodyBottom) {
                this.setTextIfChanged(sprite, line.text);
                if (sprite.style.fill !== line.fill) {
                    sprite.style.fill = line.fill;
                }
                sprite.visible = true;
            } else {
                sprite.visible = false;
            }
        }

        if (this.auxFooterLeftText) {
            this.setTextIfChanged(this.auxFooterLeftText, content.footerLeft ?? '');
            this.auxFooterLeftText.position.y = footerY;
            this.auxFooterLeftText.visible = Boolean(content.footerLeft);
        }
        if (this.auxFooterRightText) {
            this.setTextIfChanged(this.auxFooterRightText, content.footerRight ?? '');
            this.auxFooterRightText.position.y = footerY;
            this.auxFooterRightText.visible = Boolean(content.footerRight);
        }
    }

    applyViewportLayout(viewportWidth: number, viewportHeight: number) {
        const auxLayoutHeight = this.baseHeight > 0 && viewportHeight >= this.baseHeight + 100
            ? AUX_CRT_LAYOUT_HEIGHT
            : 0;
        this.scale = computeStatusBarScale(
            viewportWidth,
            viewportHeight,
            this.baseWidth,
            this.baseHeight,
            auxLayoutHeight,
        );
        this.container.scale.set(this.scale);
        this.width = Math.round(this.baseWidth * this.scale);
        this.container.position.x = Math.round(viewportWidth - this.width);
        this.container.position.y = 0;

        if (this.baseHeight > 0) {
            this.sidebarExtContainer.position.y = this.baseHeight;
        }
        const localViewportHeight = this.scale > 0 ? viewportHeight / this.scale : viewportHeight;
        const auxTop = this.sidebarExtContainer.position.y + AUX_CRT_RECT.y;
        const rawAux = localViewportHeight - auxTop;

        if (rawAux < 48) {
            this.sidebarExtContainer.visible = false;
            this.visibleAuxHeight = 0;
        } else {
            this.sidebarExtContainer.visible = true;
            this.visibleAuxHeight = Math.min(AUX_CRT_RECT.h, rawAux);
            this.auxCrtMask.clear();
            this.auxCrtMask.rect(0, 0, AUX_CRT_RECT.w, this.visibleAuxHeight).fill(0xffffff);
            if (this.lastAuxContent) {
                this.lastAuxKey = '';
                this.updateAuxTacticalPanel(this.lastAuxContent);
            }
        }

        // Solid #000000 extension strictly below evn_ui_sidebar_ext (or PICT 700 when ext hidden) on tall monitors
        this.bottomFill.clear();
        const extVisibleHeight = this.sidebarExtContainer.visible ? SIDEBAR_EXT_HEIGHT : 0;
        const combinedLocalHeight = this.baseHeight + extVisibleHeight;
        const combinedHeight = combinedLocalHeight * this.scale;
        if (viewportHeight > combinedHeight && this.baseWidth > 0 && this.scale > 0) {
            const extraLocalHeight = Math.ceil((viewportHeight - combinedHeight) / this.scale) + 2;
            this.bottomFill
                .rect(0, combinedLocalHeight - 1, this.baseWidth, extraLocalHeight)
                .fill(0x000000);
        }
    }

    private ensureRadarStarSprite(): void {
        if (this.radarStarLoadStarted || this.destroyed || typeof document === 'undefined') {
            return;
        }
        this.radarStarLoadStarted = true;
        void PIXI.Assets.load<PIXI.Texture>(MEGA_STAR_ASSET_URL)
            .then((texture) => {
                if (this.destroyed || !texture || texture === PIXI.Texture.EMPTY) {
                    return;
                }
                const sprite = new PIXI.Sprite(texture);
                sprite.anchor.set(0.5, 0.5);
                sprite.visible = false;
                sprite.label = 'RadarMegaStar';
                this.radarOverlayContainer.addChildAt(sprite, 1);
                this.radarStarSprite = sprite;
            })
            .catch(() => {
                // Keep golden vector star fallback if the texture cannot be loaded.
            });
    }

    private getRadarPlanetSprite(index: number): PIXI.Sprite {
        if (index < this.radarPlanetSprites.length) {
            return this.radarPlanetSprites[index];
        }
        const sprite = new PIXI.Sprite();
        sprite.anchor.set(0.5, 0.5);
        sprite.visible = false;
        this.radarOverlayContainer.addChild(sprite);
        this.radarPlanetSprites.push(sprite);
        return sprite;
    }

    private getRadarPlanetLabel(index: number): PIXI.Text {
        if (index < this.radarPlanetLabels.length) {
            return this.radarPlanetLabels[index];
        }
        const label = new PIXI.Text({
            text: '',
            style: {
                fontFamily: 'Geneva, Monaco, Arial, sans-serif',
                fontSize: 7.5,
                fill: 0xd4d4d8,
                dropShadow: {
                    alpha: 0.9,
                    angle: Math.PI / 4,
                    blur: 0,
                    color: 0x000000,
                    distance: 1,
                },
                align: 'center',
            },
        });
        label.anchor.set(0.5, 0);
        label.visible = false;
        this.radarOverlayContainer.addChild(label);
        this.radarPlanetLabels.push(label);
        return label;
    }

    private async loadStringLists() {
        try {
            const cargoNames = await this.gameData.data.StringList?.get('nova:4000');
            if (!this.destroyed) {
                this.cargoNames = cargoNames?.strings ?? [];
            }
        } catch {
            if (!this.destroyed) {
                this.cargoNames = [];
            }
        }
        try {
            const combatList = await this.gameData.data.StringList?.get('nova:138');
            if (!this.destroyed && combatList?.strings?.length) {
                this.combatLadder = combatList.strings;
            }
        } catch {
            // Fall back to compiled-in STR# 138 ladder.
        }
    }

    private readableDimColor(): number {
        const raw = this.statusBarData.colors.dimText & 0xffffff;
        const r = (raw >> 16) & 0xff;
        const g = (raw >> 8) & 0xff;
        const b = raw & 0xff;
        const lum = 0.299 * r + 0.587 * g + 0.114 * b;
        // Boost very dark retail dimText colors so HUD labels remain crisp on dark backgrounds.
        return lum < 140 ? 0xaab4be : raw;
    }

    private makeText() {
        const font = new PIXI.TextStyle({
            fontFamily: 'Geneva',
            fontSize: 12,
            align: 'center',
            fill: this.statusBarData.colors.brightText,
        });
        const dimFont = new PIXI.TextStyle({
            fontFamily: 'Geneva',
            fontSize: 12,
            align: 'center',
            fill: this.readableDimColor(),
        });

        const navigationArea = this.statusBarData.dataAreas.navigation;
        this.navigationContainer.position.set(
            navigationArea.position[0], navigationArea.position[1]);
        this.navigationContainer.visible = false;
        this.container.addChild(this.navigationContainer);

        this.text.navigationHeading = new PIXI.Text({ text: 'Hyperspace', style: dimFont.clone() });
        this.text.navigationHeading.anchor.set(0.5, 0.5);
        this.text.navigationHeading.position.set(
            navigationArea.size[0] / 2, 8);
        this.navigationContainer.addChild(this.text.navigationHeading);

        this.text.navigationDestination = new PIXI.Text({ text: '', style: font.clone() });
        this.text.navigationDestination.anchor.set(0.5, 0.5);
        this.text.navigationDestination.position.set(
            navigationArea.size[0] / 2, 23);
        this.navigationContainer.addChild(this.text.navigationDestination);

        const cargoArea = this.statusBarData.dataAreas.cargo;
        this.cargoContainer.position.x = cargoArea.position[0];
        this.cargoContainer.position.y = cargoArea.position[1];
        this.container.addChild(this.cargoContainer);

        const cargoRows = [
            ['Free:', 'cargoFree'],
            ['Special:', 'cargoSpecial'],
            ['Credits:', 'cargoCredits'],
        ] as const;
        cargoRows.forEach(([label, valueKey], index) => {
            const labelText = new PIXI.Text({ text: label, style: dimFont });
            labelText.anchor.y = 0.5;
            labelText.position.x = 6;
            labelText.position.y = (index + 0.5) * cargoArea.size[1] / 3;
            this.cargoContainer.addChild(labelText);
            this.text[`${valueKey}Label`] = labelText;

            const valueText = new PIXI.Text({ text: '', style: font });
            valueText.anchor.x = 1;
            valueText.anchor.y = 0.5;
            valueText.position.x = cargoArea.size[0] - 6;
            valueText.position.y = labelText.position.y;
            this.cargoContainer.addChild(valueText);
            this.text[valueKey] = valueText;
        });

        const secondaryWeaponContainer = new PIXI.Container();
        this.container.addChild(secondaryWeaponContainer);
        secondaryWeaponContainer.position.x =
            this.statusBarData.dataAreas.weapons.position[0];
        secondaryWeaponContainer.position.y =
            this.statusBarData.dataAreas.weapons.position[1];

        this.text.noWeapon = new PIXI.Text({ text: "No Secondary Weapon", style: dimFont });
        this.text.noWeapon.anchor.x = 0.5;
        this.text.noWeapon.anchor.y = 0.5;
        this.text.noWeapon.position.x = this.statusBarData.dataAreas.weapons.size[0] / 2;
        this.text.noWeapon.position.y = this.statusBarData.dataAreas.weapons.size[1] / 2;;
        secondaryWeaponContainer.addChild(this.text.noWeapon);

        this.text.weapon = new PIXI.Text({ text: "", style: font.clone() });
        this.text.weapon.anchor.x = 0.5;
        this.text.weapon.anchor.y = 0.5;
        this.text.weapon.position.x = this.statusBarData.dataAreas.weapons.size[0] / 2;
        this.text.weapon.position.y = this.statusBarData.dataAreas.weapons.size[1] / 2;;
        secondaryWeaponContainer.addChild(this.text.weapon);

        this.targetContainer.visible = false;
        this.container.addChild(this.targetContainer);
        this.container.addChild(this.noTargetContainer);

        this.targetContainer.position.x = this.statusBarData.dataAreas.targeting.position[0];
        this.targetContainer.position.y = this.statusBarData.dataAreas.targeting.position[1];
        this.noTargetContainer.position.x = this.statusBarData.dataAreas.targeting.position[0];
        this.noTargetContainer.position.y = this.statusBarData.dataAreas.targeting.position[1];

        var size = [this.statusBarData.dataAreas.targeting.size[0],
        this.statusBarData.dataAreas.targeting.size[1]];

        this.text.shield = new PIXI.Text({ text: 'Shield:', style: dimFont });
        this.text.shield.anchor.y = 1;
        this.text.shield.position.x = 6;
        this.text.shield.position.y = size[1] - 3;

        this.targetContainer.addChild(this.text.shield);

        this.text.armor = new PIXI.Text({ text: 'Armor:', style: dimFont });
        this.text.armor.anchor.y = 1;
        this.text.armor.position.x = 6;
        this.text.armor.position.y = size[1] - 3;
        this.text.armor.visible = false;
        this.targetContainer.addChild(this.text.armor);


        this.text.percent = new PIXI.Text({ text: "100%", style: font });
        this.text.percent.anchor.y = 1;
        this.text.percent.position.x = 49;
        this.text.percent.position.y = size[1] - 3;

        this.targetContainer.addChild(this.text.percent);

        const middle = [this.statusBarData.dataAreas.targeting.size[0] / 2,
        this.statusBarData.dataAreas.targeting.size[1] / 2 - 15];

        this.text.disabled = new PIXI.Text({ text: "Disabled", style: font });
        this.text.disabled.anchor.x = 0.5;
        this.text.disabled.anchor.y = 1;
        this.text.disabled.position.x = middle[0];
        this.text.disabled.position.y = size[1] - 3;
        this.text.disabled.visible = false;

        this.targetContainer.addChild(this.text.disabled);

        this.text.noTarget = new PIXI.Text({ text: "No Target", style: dimFont });
        this.text.noTarget.anchor.x = 0.5;
        this.text.noTarget.anchor.y = 0.5;
        this.text.noTarget.position.x = middle[0];
        this.text.noTarget.position.y = middle[1] - 15;

        this.noTargetContainer.addChild(this.text.noTarget);

        const targetFont = font.clone();
        targetFont.wordWrap = true;
        targetFont.wordWrapWidth = Math.max(1, size[0] - 12);
        targetFont.breakWords = false;
        targetFont.lineHeight = 13;
        this.text.targetName = new PIXI.Text({ text: "Name Placeholder", style: targetFont });
        this.text.targetName.anchor.x = 0.5;
        this.text.targetName.anchor.y = 0.5;
        this.text.targetName.position.x = middle[0];
        this.text.targetName.position.y = 9;

        this.targetContainer.addChild(this.text.targetName);

        const subtitleFont = font.clone();
        subtitleFont.fontSize = 10;
        subtitleFont.wordWrap = true;
        subtitleFont.wordWrapWidth = Math.max(1, size[0] - 12);
        this.text.targetSubtitle = new PIXI.Text({ text: '', style: subtitleFont });
        this.text.targetSubtitle.anchor.set(0.5, 0.5);
        this.text.targetSubtitle.position.set(middle[0], 22);
        this.targetContainer.addChild(this.text.targetSubtitle);

        this.text.targetGovernment = new PIXI.Text({ text: '', style: dimFont });
        this.text.targetGovernment.anchor.set(1, 1);
        this.text.targetGovernment.position.set(size[0] - 6, size[1] - 3);
        this.targetContainer.addChild(this.text.targetGovernment);
    }

    drawRadar(source: Position, playerUuid: string,
        ships: Iterable<readonly [string, MovementState, ShipData, string | undefined, boolean?, boolean?]>,
        planets: Iterable<readonly [string, MovementState, PlanetData, PlanetType?, AnimationGraphic?]>,
        now = 0,
        interference = 0,
        targetUuid?: string,
        navTargetUuid?: string,
        inMegaSystem = false,
        localProtection?: ArenaProtectionStatus) {
        this.radar.clear();
        const radarW = this.statusBarData.dataAreas.radar.size[0];
        const radarH = this.statusBarData.dataAreas.radar.size[1];
        const spanX = inMegaSystem ? this.megaRadarSpan : this.radarScale.x;
        const spanY = inMegaSystem ? this.megaRadarSpan : this.radarScale.y;

        if (inMegaSystem) {
            this.ensureRadarStarSprite();
            const playerDist = Math.hypot(source.x, source.y);
            const ringColor = playerDist >= MEGA_SAFE_RADIUS ? 0xff3b3b : 0xd97706;
            const ringSegments = 64;
            for (let i = 0; i < ringSegments; i++) {
                const a = (i / ringSegments) * Math.PI * 2;
                const wx = Math.cos(a) * MEGA_SAFE_RADIUS;
                const wy = Math.sin(a) * MEGA_SAFE_RADIUS;
                const px = ((wx - source.x) * radarW) / spanX + radarW * 0.5;
                const py = ((wy - source.y) * radarH) / spanY + radarH * 0.5;
                if (px >= 1 && px <= radarW - 2 && py >= 1 && py <= radarH - 2) {
                    this.radar.rect(px, py, 1.5, 1.5).fill({ color: ringColor, alpha: 0.78 });
                }
            }

            // Central blazing sun icon at (0, 0)
            const starPx = ((0 - source.x) * radarW) / spanX + radarW * 0.5;
            const starPy = ((0 - source.y) * radarH) / spanY + radarH * 0.5;
            const starVisible = starPx >= -10 && starPx <= radarW + 10
                && starPy >= -10 && starPy <= radarH + 10;
            if (this.radarStarSprite) {
                this.radarStarSprite.visible = starVisible;
                if (starVisible) {
                    this.radarStarSprite.position.set(starPx, starPy);
                    const starTex = this.radarStarSprite.texture;
                    const maxDim = Math.max(1, starTex.width, starTex.height);
                    this.radarStarSprite.scale.set(16 / maxDim);
                }
            } else if (starVisible) {
                this.radar.circle(starPx, starPy, 4.5).fill({ color: 0xff981a, alpha: 0.9 });
                this.radar.circle(starPx, starPy, 2.5).fill({ color: 0xfff3b0, alpha: 1 });
            }
        } else if (this.radarStarSprite) {
            this.radarStarSprite.visible = false;
        }

        const alert = 0.45 + 0.55 * Math.abs(Math.sin(now / 160));
        const pulse = 0.5 + 0.5 * Math.abs(Math.sin(now / 220));
        const targetBlink = isRadarTargetBlinkOn(now);

        let planetSpriteIdx = 0;
        const labelCandidates: RadarPlanetLabelCandidate[] = [];
        for (const [uuid, { position }, planetData, planet, graphic] of planets) {
            const px = ((position.x - source.x) * radarW) / spanX + radarW * 0.5;
            const py = ((position.y - source.y) * radarH) / spanY + radarH * 0.5;
            if (px < -8 || px > radarW + 8 || py < -8 || py > radarH + 8) {
                continue;
            }
            const isNavTarget = (navTargetUuid !== undefined && uuid === navTargetUuid)
                || (targetUuid !== undefined && uuid === targetUuid);
            const isStation = isSpaceStationStellar(planet ?? planetData);
            const isInhabited = isStellarInhabited(planet ?? planetData);
            const rawName = planetData.name || planet?.name || '';
            const planetId = planetData.id || planet?.id;
            const isHostilePort = isPlanetHostileToStatus(localProtection, planetId);
            const isWarningPort = !isHostilePort && isPlanetWarningStatus(localProtection, planetId);
            const isDwarf = isMegaDwarfPlanetId(planetId);
            const isMoon = isMegaSolMoonId(planetId) || isMegaMoonName(rawName);
            const isMinorBody = isDwarf || isMoon;
            const accentColor = isHostilePort
                ? 0xef4444
                : isWarningPort
                    ? 0xf5b82e
                    : isStation ? 0xd4d4d8 : (isInhabited ? 0xa8b4c2 : 0x808088);
            const thumbTex = extractPlanetThumbnailTexture(graphic);

            let iconRadius = isMinorBody ? 2.2 : (isStation ? 3.8 : 3.4);
            if (thumbTex) {
                const sprite = this.getRadarPlanetSprite(planetSpriteIdx++);
                if (sprite.texture !== thumbTex) {
                    sprite.texture = thumbTex;
                }
                const maxDim = Math.max(1, thumbTex.width, thumbTex.height);
                const iconSize = computeMapPlanetIconSize(maxDim, 10.5, 4.2, 14.5, isStation, isMinorBody);
                iconRadius = iconSize * 0.5;
                sprite.scale.set(iconSize / maxDim);
                sprite.position.set(px, py);
                sprite.visible = true;

                const ringGap = iconSize < 7 ? 0.8 : 1.2;
                if (isHostilePort) {
                    this.radar.circle(px, py, iconRadius + ringGap + 0.9)
                        .stroke({ width: 1.5, color: 0xef4444, alpha: alert });
                } else if (isWarningPort) {
                    this.radar.circle(px, py, iconRadius + ringGap + 0.7)
                        .stroke({ width: 1.3, color: 0xf5b82e, alpha: pulse });
                } else if (isNavTarget && targetBlink) {
                    this.radar.circle(px, py, iconRadius + ringGap + 0.6).stroke({ width: 1.4, color: 0xffea00, alpha: 1 });
                } else if (!isMinorBody || isInhabited) {
                    this.radar.circle(px, py, iconRadius + ringGap).stroke({ width: 0.85, color: accentColor, alpha: 0.62 });
                }
                if (isNavTarget && targetBlink && (isHostilePort || isWarningPort)) {
                    this.radar.circle(px, py, iconRadius + ringGap + 2.4)
                        .stroke({ width: 1.2, color: 0xffea00, alpha: 1 });
                }
            } else {
                if (isStation) {
                    this.radar.poly([px, py - 3.8, px + 3.8, py, px, py + 3.8, px - 3.8, py])
                        .fill({ color: isNavTarget && targetBlink ? 0xffffff : accentColor, alpha: 0.95 });
                } else {
                    this.radar.circle(px, py, iconRadius)
                        .fill({ color: isNavTarget && targetBlink ? 0xffffff : accentColor, alpha: isMinorBody && !isInhabited ? 0.78 : 0.95 });
                }
                if (isHostilePort) {
                    this.radar.circle(px, py, iconRadius + 2.6)
                        .stroke({ width: 1.5, color: 0xef4444, alpha: alert });
                } else if (isWarningPort) {
                    this.radar.circle(px, py, iconRadius + 2.4)
                        .stroke({ width: 1.3, color: 0xf5b82e, alpha: pulse });
                } else if (isNavTarget && targetBlink) {
                    this.radar.circle(px, py, iconRadius + 2.4).stroke({ width: 1.4, color: 0xffea00, alpha: 1 });
                }
            }

            const shortName = shortenRadarPlanetName(rawName);
            const dxWorld = position.x - source.x;
            const dyWorld = position.y - source.y;
            const distWorldSq = dxWorld * dxWorld + dyWorld * dyWorld;
            // On dense Mega-System radar, only show minor body (moon/dwarf) text labels
            // when nav-targeted or nearby (<= 1,350u); their icons remain visible everywhere.
            const showLabel = Boolean(shortName) && (
                !inMegaSystem
                || isNavTarget
                || isHostilePort
                || isWarningPort
                || isInhabited
                || !isMinorBody
                || distWorldSq <= 1_350 * 1_350
            );
            if (showLabel) {
                const labelFill = isHostilePort
                    ? 0xff6b6b
                    : isWarningPort
                        ? 0xf5c852
                        : isNavTarget
                            ? 0xffff00
                            : isStation || isInhabited
                                ? 0xe2e4e8
                                : isMinorBody
                                    ? 0x9a9a9a
                                    : 0xb8b8b8;
                const priority = isNavTarget
                    ? 100
                    : isHostilePort
                        ? 95
                        : isWarningPort
                            ? 90
                            : isStation
                                ? 80
                                : isInhabited
                                    ? 70
                                    : !isMinorBody
                                        ? 50
                                        : 25;
                labelCandidates.push({
                    text: shortName,
                    px,
                    py,
                    iconRadius,
                    fill: labelFill,
                    priority,
                    distWorldSq,
                });
            }
        }
        const placedLabels = selectRadarPlanetLabels(labelCandidates, radarW, radarH);
        let planetLabelIdx = 0;
        for (let i = 0; i < placedLabels.length; i++) {
            const placed = placedLabels[i]!;
            const label = this.getRadarPlanetLabel(planetLabelIdx++);
            if (label.text !== placed.text) {
                label.text = placed.text;
            }
            if (label.style.fill !== placed.fill) {
                label.style.fill = placed.fill;
            }
            label.position.set(placed.x, placed.y);
            label.visible = true;
        }
        for (let i = planetSpriteIdx; i < this.radarPlanetSprites.length; i++) {
            this.radarPlanetSprites[i].visible = false;
        }
        for (let i = planetLabelIdx; i < this.radarPlanetLabels.length; i++) {
            this.radarPlanetLabels[i].visible = false;
        }

        if (interference > 0) {
            const staticCount = Math.floor((interference / 100) * 20);
            for (let i = 0; i < staticCount; i++) {
                const sx = Math.random() * radarW;
                const sy = Math.random() * radarH;
                const staticAlpha = 0.25 + 0.5 * Math.random();
                const staticColor = Math.random() > 0.5 ? 0x909090 : 0x404040;
                this.radar.rect(sx, sy, 1, 1).fill({ color: staticColor, alpha: staticAlpha });
            }
        }

        for (const [uuid, { position }, , locking, isPlayer, isEscort] of ships) {
            if (uuid === playerUuid) {
                continue;
            }
            if (interference >= 60 && Math.random() < 0.25) {
                continue;
            }
            let contactPos = position;
            if (interference > 20 && Math.random() < interference / 100) {
                const jitter = (interference / 100) * 120;
                contactPos = new Position(
                    position.x + (Math.random() - 0.5) * jitter,
                    position.y + (Math.random() - 0.5) * jitter,
                );
            }
            const lockingPlayer = locking === playerUuid;
            const isTarget = (targetUuid !== undefined && uuid === targetUuid)
                || (navTargetUuid !== undefined && uuid === navTargetUuid);

            if (isTarget) {
                if (!targetBlink) {
                    continue;
                }
                let targetColor: number;
                if (lockingPlayer) {
                    targetColor = 0xff2020;
                } else if (isEscort) {
                    targetColor = 0x38ff75;
                } else if (isPlayer) {
                    targetColor = 0xe8df7a;
                } else {
                    targetColor = this.statusBarData.colors.brightRadar;
                }
                this.drawDot(contactPos, targetColor, source, 3, spanX, spanY);
                continue;
            }

            let color: number;
            let dotSize: number;

            if (lockingPlayer) {
                color = 0xff2020;
                dotSize = alert > 0.7 ? 3 : 2;
            } else if (isEscort) {
                color = 0x38ff75;
                dotSize = 2;
            } else if (isPlayer) {
                color = 0xe8df7a;
                dotSize = pulse > 0.65 ? 3 : 2;
            } else {
                color = this.statusBarData.colors.dimRadar;
                dotSize = 1.5;
            }
            this.drawDot(contactPos, color, source, dotSize, spanX, spanY);
        }

        // Draw player's own blip on top at the radar center.
        this.drawDot(source, this.statusBarData.colors.brightRadar, source, 2, spanX, spanY);
    }

    private drawDot(
        dotPos: Position,
        color: number,
        source: Position,
        size = 1,
        spanX = this.radarScale.x,
        spanY = this.radarScale.y,
    ) {
        // Pure scalar math avoids 7 Vector allocations per radar contact per redraw.
        const radarW = this.statusBarData.dataAreas.radar.size[0];
        const radarH = this.statusBarData.dataAreas.radar.size[1];
        const px = ((dotPos.x - source.x) * radarW) / spanX + radarW * 0.5;
        const py = ((dotPos.y - source.y) * radarH) / spanY + radarH * 0.5;

        if (px <= radarW && px >= 0 && py <= radarH && py >= 0) {
            const offset = size * 0.5;
            const rx = Math.max(0, Math.min(radarW - size, px - offset));
            const ry = Math.max(0, Math.min(radarH - size, py - offset));
            this.radar.rect(rx, ry, size, size).fill(color);
        }
    }

    private drawLine(dataArea: StatusBarDataArea, color: number, fullness: number) {
        var pos = [dataArea.position[0], dataArea.position[1]];
        var size = [dataArea.size[0], dataArea.size[1]];
        pos[1] += size[1] / 2;

        this.statsGraphics.moveTo(pos[0], pos[1]);
        this.statsGraphics.lineTo(pos[0] + size[0] * fullness, pos[1]);
        this.statsGraphics.stroke({ width: size[1], color });
    }

    private lastStatsKey?: string;

    private setTextIfChanged(target: PIXI.Text, value: string) {
        if (target.text !== value) {
            target.text = value;
        }
    }

    drawStats(shield: Stat, armor: Stat, fuel?: FuelGauge,
        playerState?: PlayerState, hideArmor = false) {
        const shieldFullness = shield.max > 0 ? Math.max(0, shield.current / shield.max) : 0;
        const armorFullness = !hideArmor && armor.max > 0 ? Math.max(0, armor.current / armor.max) : 0;
        const statsKey = Math.round(shieldFullness * 1000) + ":"
            + (hideArmor ? "hidden" : Math.round(armorFullness * 1000)) + ":"
            + (fuel ? Math.round(fuel.fuel * 10) + "/" + fuel.capacity : "none");
        if (statsKey !== this.lastStatsKey) {
            this.lastStatsKey = statsKey;
            this.statsGraphics.clear();

            this.drawLine(this.statusBarData.dataAreas.shield,
                this.statusBarData.colors.shield, shieldFullness);

            if (!hideArmor) {
                this.drawLine(this.statusBarData.dataAreas.armor,
                    this.statusBarData.colors.armor, armorFullness);
            }

            if (fuel) {
                this.drawFuel(fuel);
            }
        }
        this.drawCargo(playerState);
    }

    /**
     * Retail draws fuel as one block per jump, which is why the interface
     * resource carries two colours: whole jumps are bright, and the fuel left
     * over from a partly spent jump is dim.
     */
    private drawFuel(fuel: FuelGauge) {
        const area = this.statusBarData.dataAreas.fuel;
        const jumps = fuelJumpBlocks(fuel);
        if (jumps.total <= 0) {
            return;
        }
        const gap = jumps.total > 1 ? 2 : 0;
        const width = (area.size[0] - gap * (jumps.total - 1)) / jumps.total;
        const y = area.position[1] + area.size[1] / 2;
        for (let index = 0; index < jumps.total; index++) {
            const filled = index < jumps.full;
            const partial = index === jumps.full && jumps.partial > 0;
            if (!filled && !partial) {
                continue;
            }
            const color = filled
                ? this.statusBarData.colors.fuelFull
                : this.statusBarData.colors.fuelPartial;
            const x = area.position[0] + index * (width + gap);
            const length = filled ? width : width * jumps.partial;
            this.statsGraphics.moveTo(x, y);
            this.statsGraphics.lineTo(x + length, y);
            this.statsGraphics.stroke({ width: area.size[1], color });
        }
    }

    private drawCargo(playerState?: PlayerState) {
        if (!playerState) {
            this.cargoContainer.visible = false;
            return;
        }
        const cargo = statusBarCargoText(playerState, this.cargoNames);
        this.setTextIfChanged(this.text.cargoFree, cargo.free);
        this.setTextIfChanged(this.text.cargoSpecial, cargo.special ?? '');
        this.text.cargoSpecial.visible = cargo.special !== undefined;
        this.text.cargoSpecialLabel.visible = cargo.special !== undefined;
        this.setTextIfChanged(this.text.cargoCredits, cargo.credits);
        this.cargoContainer.visible = true;
    }

    private navigationFinalHop?: string;
    private lastSectorStatusKey?: string;
    drawNavigation(
        route: readonly string[],
        sectorStatus?: NavigationSectorStatusInput,
    ) {
        const firstHop = route[0];
        const lastHop = route[route.length - 1];
        if (!firstHop) {
            this.navigationHop = undefined;
            this.navigationFinalHop = undefined;
            this.navigationRequest++;
            const resolvePortName = (planetId: string): string | undefined =>
                getMegaHubSpec(planetId)?.name
                ?? this.gameData.data.Planet.getCached(planetId)?.name;
            const formatted = formatNavigationSectorStatus(
                sectorStatus,
                resolvePortName,
                this.readableDimColor(),
                this.statusBarData.colors.brightText,
            );
            const statusKey = formatted ? `${formatted.heading}:${formatted.value}` : '';
            if (statusKey !== this.lastSectorStatusKey) {
                this.lastSectorStatusKey = statusKey;
                if (formatted) {
                    this.setTextIfChanged(this.text.navigationHeading, formatted.heading);
                    this.setTextIfChanged(this.text.navigationDestination, formatted.value);
                    this.text.navigationHeading.style.fill = formatted.headingColor;
                    this.text.navigationDestination.style.fill = formatted.valueColor;
                    this.navigationContainer.visible = true;
                } else {
                    this.navigationContainer.visible = false;
                }
            }
            return;
        }
        this.lastSectorStatusKey = undefined;
        this.text.navigationHeading.style.fill = this.readableDimColor();
        this.text.navigationDestination.style.fill = this.statusBarData.colors.brightText;
        if (firstHop === this.navigationHop && lastHop === this.navigationFinalHop) {
            return;
        }

        this.navigationHop = firstHop;
        this.navigationFinalHop = lastHop;
        const request = ++this.navigationRequest;
        this.navigationContainer.visible = false;

        Promise.all([
            this.gameData.data.System.get(firstHop).catch(() => undefined),
            (lastHop && lastHop !== firstHop)
                ? this.gameData.data.System.get(lastHop).catch(() => undefined)
                : undefined,
        ]).then(([nextSystem, finalSystem]) => {
            if (this.destroyed
                || request !== this.navigationRequest
                || firstHop !== this.navigationHop) {
                return;
            }
            if (!nextSystem) {
                this.navigationContainer.visible = false;
                return;
            }

            if (finalSystem?.name && finalSystem.name !== nextSystem.name) {
                this.setTextIfChanged(this.text.navigationHeading, `Route: ${route.length} hops`);
                this.setTextIfChanged(this.text.navigationDestination, `${finalSystem.name} (via ${nextSystem.name})`);
            } else {
                this.setTextIfChanged(this.text.navigationHeading, 'Hyperspace');
                this.setTextIfChanged(this.text.navigationDestination, nextSystem.name);
            }
            this.navigationContainer.visible = true;
        }).catch(() => {
            if (!this.destroyed && request === this.navigationRequest) {
                this.navigationContainer.visible = false;
            }
        });
    }

    private lastSecondaryName?: string | null;
    private lastSecondaryAmmo?: number;
    private hasDrawnSecondary = false;

    drawSecondary(name: string | null | undefined, ammoCount?: number) {
        if (!this.built) {
            return;
        }
        const normalizedName = name || null;
        const normalizedAmmo = ammoCount !== undefined && Number.isFinite(ammoCount)
            ? Math.max(0, Math.floor(ammoCount))
            : undefined;
        if (
            this.hasDrawnSecondary
            && normalizedName === this.lastSecondaryName
            && normalizedAmmo === this.lastSecondaryAmmo
        ) {
            return;
        }
        this.hasDrawnSecondary = true;
        this.lastSecondaryName = normalizedName;
        this.lastSecondaryAmmo = normalizedAmmo;
        const formatted = normalizedName
            ? formatSecondaryWeaponLabel(normalizedName, normalizedAmmo)
            : undefined;
        const empty = normalizedAmmo !== undefined && normalizedAmmo <= 0;
        if (formatted) {
            this.setTextIfChanged(this.text.weapon, formatted);
            this.text.weapon.style.fill = empty
                ? this.readableDimColor()
                : this.statusBarData.colors.brightText;
            this.text.weapon.visible = true;
            this.text.noWeapon.visible = false;
        } else {
            this.text.weapon.visible = false;
            this.text.noWeapon.visible = true;
        }
    }

    drawTarget(label: TargetLabelPieces, shield?: number, armor?: number,
        targetPict?: string, shipGraphic?: AnimationGraphic,
        disabled = false) {
        this.targetContainer.visible = true;
        this.noTargetContainer.visible = false;
        this.setTextIfChanged(this.text.targetName, label.name);
        this.setTextIfChanged(this.text.targetSubtitle, label.subtitle ?? '');
        this.text.targetSubtitle.visible = label.subtitle !== undefined;
        const desiredFill = label.isPlayer ? 0xe8df7a : 0xffffff;
        if (this.text.targetSubtitle.style.fill !== desiredFill) {
            this.text.targetSubtitle.style.fill = desiredFill;
        }
        this.setTextIfChanged(this.text.targetGovernment, label.government ?? '');
        this.text.targetGovernment.visible = label.government !== undefined;

        const health = statusBarTargetHealth(disabled, shield, armor);
        this.text.disabled.visible = health.status !== undefined;
        this.setTextIfChanged(this.text.disabled, health.status ?? '');
        this.text.shield.visible = health.label === 'Shield:';
        this.text.armor.visible = health.label === 'Armor:';
        this.text.percent.visible = health.percent !== undefined;
        this.setTextIfChanged(this.text.percent, health.percent ?? '');

        this.drawTargetImage(
            targetPict, shipGraphic, label.subtitle !== undefined);
    }

    private drawTargetImage(
        targetPict: string | undefined,
        shipGraphic: AnimationGraphic | undefined,
        hasSubtitle: boolean,
    ) {
        if (targetPict && targetPict !== this.requestedTargetPict) {
            this.requestedTargetPict = targetPict;
            this.readyTargetPict = undefined;
            const request = ++this.targetPictRequest;
            void this.gameData.textureFromPictAsync(targetPict)
                .then(texture => {
                    if (this.destroyed
                        || request !== this.targetPictRequest
                        || targetPict !== this.requestedTargetPict) {
                        return;
                    }
                    this.targetSprite.rotation = 0;
                    this.targetSprite.texture = texture;
                    this.readyTargetPict = targetPict;
                    this.layoutTargetSprite(
                        texture.width, texture.height, hasSubtitle);
                    this.targetSprite.visible = true;
                })
                .catch(() => {
                    // Keep using the live animation snapshot for this target.
                });
        } else if (!targetPict && this.requestedTargetPict) {
            this.requestedTargetPict = undefined;
            this.readyTargetPict = undefined;
            this.targetPictRequest++;
        }

        if (targetPict && this.readyTargetPict === targetPict) {
            this.targetSprite.rotation = 0;
            this.layoutTargetSprite(
                this.targetSprite.texture.width,
                this.targetSprite.texture.height,
                hasSubtitle);
            this.targetSprite.visible = true;
            return;
        }

        this.drawLiveTarget(shipGraphic, hasSubtitle);
    }

    private drawLiveTarget(
        shipGraphic: AnimationGraphic | undefined,
        hasSubtitle: boolean,
    ) {
        if (!shipGraphic || !shipGraphic.size || shipGraphic.size.x <= 0 || shipGraphic.size.y <= 0) {
            this.targetSprite.visible = false;
            return;
        }

        const now = typeof performance !== 'undefined' ? performance.now() : Date.now();
        const sameTarget = shipGraphic.id === this.lastLiveTargetGraphicId;
        const { x: rawW, y: rawH } = shipGraphic.size;
        const width = Math.max(1, Math.round(rawW));
        const height = Math.max(1, Math.round(rawH));
        if (
            sameTarget
            && this.targetRenderTexture
            && this.targetRenderTextureSize.width === width
            && this.targetRenderTextureSize.height === height
            && now - this.lastLiveTargetRenderAt < 66
        ) {
            this.targetSprite.texture = this.targetRenderTexture;
            this.layoutTargetSprite(width, height, hasSubtitle);
            this.targetSprite.visible = true;
            return;
        }
        this.lastLiveTargetGraphicId = shipGraphic.id;
        this.lastLiveTargetRenderAt = now;

        // Destroy and recreate instead of .resize() so PixiJS 8 never keeps a stale
        // texture.frame from a previously larger target (which stretched Ceres ~3x out of the HUD box).
        if (
            !this.targetRenderTexture
            || this.targetRenderTexture.destroyed
            || this.targetRenderTextureSize.width !== width
            || this.targetRenderTextureSize.height !== height
        ) {
            if (this.targetRenderTexture && !this.targetRenderTexture.destroyed) {
                this.targetSprite.texture = PIXI.Texture.EMPTY;
                this.targetRenderTexture.destroy(true);
            }
            this.targetRenderTexture = PIXI.RenderTexture.create({
                width,
                height,
                dynamic: true,
                resolution: 1,
            });
            this.targetRenderTextureSize = { width, height };
        }

        const shipContainer = shipGraphic.container;
        const prevX = shipContainer.position.x;
        const prevY = shipContainer.position.y;
        const prevScaleX = shipContainer.scale.x;
        const prevScaleY = shipContainer.scale.y;
        const prevAlpha = shipContainer.alpha;
        const prevVisible = shipContainer.visible;
        const prevRenderable = shipContainer.renderable;
        shipContainer.position.set(width / 2, height / 2);
        shipContainer.scale.set(1, 1);
        shipContainer.alpha = 1;
        shipContainer.visible = true;
        shipContainer.renderable = true;
        const renderTexture = this.targetRenderTexture;
        this.renderer.render({ container: shipContainer, target: renderTexture, clear: true });
        shipContainer.position.set(prevX, prevY);
        shipContainer.scale.set(prevScaleX, prevScaleY);
        shipContainer.alpha = prevAlpha;
        shipContainer.visible = prevVisible;
        shipContainer.renderable = prevRenderable;
        this.targetSprite.rotation = 0;
        this.targetSprite.texture = renderTexture;
        this.layoutTargetSprite(width, height, hasSubtitle);
        this.targetSprite.visible = true;
    }

    private layoutTargetSprite(
        width: number,
        height: number,
        hasSubtitle: boolean,
    ) {
        const area = this.statusBarData.dataAreas.targeting;
        const top = hasSubtitle ? 30 : 18;
        const bottom = area.size[1] - 18;
        const availableHeight = Math.max(1, bottom - top);
        const availableWidth = Math.max(1, area.size[0] - 16);
        const scale = width > 0 && height > 0
            ? Math.min(1, availableWidth / width, availableHeight / height)
            : 1;
        this.targetSprite.scale.set(scale);
        this.targetSprite.position.set(
            area.size[0] / 2, top + availableHeight / 2);
    }

    drawOreTarget(label: TargetLabelPieces, spec: OreVisualSpec, nowMs: number) {
        this.targetContainer.visible = true;
        this.noTargetContainer.visible = false;
        this.setTextIfChanged(this.text.targetName, label.name);
        this.setTextIfChanged(this.text.targetSubtitle, label.subtitle ?? '');
        this.text.targetSubtitle.visible = label.subtitle !== undefined;
        if (this.text.targetSubtitle.style.fill !== spec.ringColor) {
            this.text.targetSubtitle.style.fill = spec.ringColor;
        }
        this.setTextIfChanged(this.text.targetGovernment, label.government ?? '');
        this.text.targetGovernment.visible = label.government !== undefined;

        this.text.disabled.visible = false;
        this.text.shield.visible = false;
        this.text.armor.visible = false;
        this.text.percent.visible = false;

        if (this.requestedTargetPict) {
            this.requestedTargetPict = undefined;
            this.readyTargetPict = undefined;
            this.targetPictRequest++;
        }

        const customTex = getCollectibleSpriteTexture(label.name);
        if (customTex) {
            this.targetSprite.texture = customTex;
            this.layoutTargetSprite(customTex.width, customTex.height, label.subtitle !== undefined);
            const tSec = nowMs * 0.001;
            const sway = 0.92 + 0.08 * Math.abs(Math.cos(tSec * 1.15));
            this.targetSprite.scale.x *= sway;
            this.targetSprite.rotation = Math.sin(tSec * 0.8) * 0.08;
            this.targetSprite.visible = true;
            return;
        }
        this.targetSprite.rotation = 0;

        if (typeof document === 'undefined' || typeof document.createElement !== 'function') {
            this.targetSprite.visible = false;
            return;
        }

        const previewSize = 160;
        if (!this.orePreviewCanvas) {
            this.orePreviewCanvas = document.createElement('canvas');
            this.orePreviewCanvas.width = previewSize;
            this.orePreviewCanvas.height = previewSize;
            this.orePreviewCtx = this.orePreviewCanvas.getContext('2d');
        }
        const ctx = this.orePreviewCtx;
        if (!ctx) {
            this.targetSprite.visible = false;
            return;
        }

        const key = `${spec.shape}:${spec.primaryColor}:${spec.secondaryColor}`;
        const elapsed = nowMs - this.lastOrePreviewRenderAt;
        if (key !== this.lastOrePreviewKey || elapsed >= 33 || elapsed < 0 || !this.orePreviewTexture) {
            this.lastOrePreviewKey = key;
            this.lastOrePreviewRenderAt = nowMs;
            const tSec = nowMs * 0.001;
            const yaw = tSec * 1.35;
            const pitchOffset = Math.sin(tSec * 0.9) * 0.24;
            const rollOffset = Math.cos(tSec * 0.65) * 0.14;
            renderOre3DToCanvas(ctx, previewSize, spec, yaw, pitchOffset, rollOffset);
            if (!this.orePreviewTexture || this.orePreviewTexture.destroyed) {
                this.orePreviewTexture = PIXI.Texture.from(this.orePreviewCanvas);
            } else {
                this.orePreviewTexture.source.update();
            }
        }

        this.targetSprite.texture = this.orePreviewTexture;
        this.layoutTargetSprite(previewSize, previewSize, label.subtitle !== undefined);
        this.targetSprite.visible = true;
    }

    clearTarget() {
        this.targetContainer.visible = false;
        this.noTargetContainer.visible = true;
        this.targetSprite.visible = false;
        this.targetSprite.rotation = 0;
        this.targetSprite.texture = PIXI.Texture.EMPTY;
        this.requestedTargetPict = undefined;
        this.readyTargetPict = undefined;
        this.targetPictRequest++;
    }
    updateShip(ship: Entity) {
        const shield = ship.components.get(ShieldComponent);
        const armor = ship.components.get(ArmorComponent);
        const playerState = ship.components.get(PlayerStateComponent);
        const shipData = ship.components.get(ShipDataComponent);
        const shipPhysics = ship.components.get(ShipPhysicsComponent);
        const capacity = effectiveFuelCapacity(shipData, shipPhysics);
        const currentFuel = playerState ? (playerState.combatResources?.fuel ?? playerState.fuel ?? 0) : 0;
        const resolvedArmor = armor ?? new Stat({ current: 1, max: 1, recharge: 0 });
        const hideArmor = shouldHideArmorBar(shipData, armor);
        this.drawStats(
            shield ?? new Stat({ current: 1, max: 1, recharge: 0 }),
            resolvedArmor,
            capacity > 0 && playerState ? { fuel: currentFuel, capacity } : undefined,
            playerState,
            hideArmor,
        );
        const activeSecondary = ship.components.get(ActiveSecondaryWeapon);
        if (!activeSecondary) {
            this.drawSecondary(null);
            return;
        }
        const secondaryId = activeSecondary.secondary;
        const weaponsState = ship.components.get(WeaponsStateComponent);
        const installed = !secondaryId
            ? false
            : !weaponsState || (weaponsState.get(secondaryId)?.count ?? 0) > 0;
        const weapon = secondaryId && installed
            ? this.gameData.data.Weapon.getCached(secondaryId)
            : undefined;
        if (weapon) {
            const ammoCount = getSecondaryWeaponAmmoCount(
                weapon,
                ship.components.get(OutfitsStateComponent),
                playerState,
                ship.components.get(BayAmmoComponent),
            );
            this.drawSecondary(weapon.name, ammoCount);
        } else {
            this.drawSecondary(null);
        }
    }
    showLandingMessage(message: string, now: number, durationMs = 3_500) {
        if (!this.commStatusBar) {
            return;
        }
        if (message) {
            this.commStatusBar.showNotice(message, now, durationMs);
        } else {
            this.commStatusBar.clearNotice();
        }
    }
    updateLandingMessage(now: number) {
        this.commStatusBar?.expire(now);
    }
    destroy() {
        this.destroyed = true;
        this.clearTarget();
        this.showLandingMessage('', 0);
        this.commStatusBar = undefined;
        this.onAuxFooterLeftClick = undefined;
        this.onAuxFooterRightClick = undefined;
        this.bottomFill.clear();
        if (this.backgroundSprite && !this.backgroundSprite.destroyed) {
            this.backgroundSprite.texture = PIXI.Texture.EMPTY;
        }
        if (!this.sidebarExtSprite.destroyed) {
            this.sidebarExtSprite.texture = PIXI.Texture.EMPTY;
        }
        if (this.radarStarSprite) {
            this.radarStarSprite.visible = false;
            this.radarStarSprite.destroy();
            this.radarStarSprite = undefined;
        }
        for (const sprite of this.radarPlanetSprites) {
            sprite.texture = PIXI.Texture.EMPTY;
            sprite.destroy();
        }
        this.radarPlanetSprites = [];
        for (const label of this.radarPlanetLabels) {
            label.destroy();
        }
        this.radarPlanetLabels = [];
        if (this.targetRenderTexture) {
            this.targetSprite.texture = PIXI.Texture.EMPTY;
            this.targetRenderTexture.destroy(true);
            this.targetRenderTexture = undefined;
            this.targetRenderTextureSize = { width: 0, height: 0 };
        }
        if (this.orePreviewTexture) {
            this.targetSprite.texture = PIXI.Texture.EMPTY;
            this.orePreviewTexture.destroy(true);
            this.orePreviewTexture = undefined;
        }
        this.orePreviewCanvas = undefined;
        this.orePreviewCtx = undefined;
        if (!this.container.destroyed) {
            this.container.parent?.removeChild(this.container);
            this.container.destroy({ children: true });
        }
    }
}

export { StatusBar, StatusBarResource };

const StatusBarResize = new System({
    name: 'StatusBarResize',
    events: [ResizeEvent],
    args: [StatusBarResource, ResizeEvent, SingletonComponent] as const,
    step(statusBar, { x, y }) {
        statusBar.applyViewportLayout(x, y);
    }
});

const RadarTime = new Component<{
    lastTime: number;
    lastTargetUuid?: string;
    lastNavTargetUuid?: string;
}>('RadarTime');
const radarContactsScratch: Array<readonly [
    string, MovementState, ShipData, string | undefined, boolean?, boolean?,
]> = [];

const DrawRadar = new System({
    name: 'DrawRadar',
    args: [Optional(RadarTime), TimeResource, StatusBarResource, MovementStateComponent,
    new Query([UUID, MovementStateComponent, ShipDataComponent,
        Optional(TargetComponent), Optional(CloakStateComponent),
        Optional(PlayerStateComponent), Optional(HiredEscortComponent)] as const),
    new Query([UUID, MovementStateComponent, PlanetDataComponent,
        Optional(PlanetComponent), Optional(AnimationGraphicComponent)] as const),
        GetEntity, UUID, PlayerShipSelector,
        SystemIdResource, GameDataResource,
        Optional(TargetComponent), Optional(PlanetTargetComponent),
        Optional(PlayerStateComponent), Optional(RealmModeResource),
        Optional(ArenaProtectionComponent)] as const,
    step(radarTime, { time }, statusBar, { position }, ships, allPlanets, entity,
        playerUuid, _selector, systemId, gameData, playerTarget, planetTarget,
        localState, realmMode, localProtection) {
        if (!radarTime) {
            radarTime = { lastTime: 0 };
            entity.components.set(RadarTime, radarTime);
        }
        const targetUuid = playerTarget?.target;
        const navTargetUuid = planetTarget?.target;
        const targetChanged = radarTime.lastTargetUuid !== targetUuid
            || radarTime.lastNavTargetUuid !== navTargetUuid;
        const elapsed = time - radarTime.lastTime;
        const minPeriod = Math.min(50, statusBar.radarPeriod);
        if (!targetChanged && elapsed >= 0 && elapsed < minPeriod) {
            return;
        }

        const hasTarget = Boolean(targetUuid || navTargetUuid);
        const hasPortAlert = Boolean(
            localProtection?.portAggroPlanetIds?.length || localProtection?.portWarnPlanetId,
        );
        let lockingPlayer = false;
        let hasPlayerPeer = false;
        radarContactsScratch.length = 0;
        try {
            for (let i = 0; i < ships.length; i++) {
                const [uuid, movement, shipData, target, cloak, peerPlayer, escort] = ships[i]!;
                if (cloak?.cloaked && cloak.alpha < 0.5 && uuid !== playerUuid) {
                    continue;
                }
                const isPeer = Boolean(peerPlayer && uuid !== playerUuid);
                const isEscort = Boolean(escort && escort.ownerUuid === playerUuid);
                radarContactsScratch.push([uuid, movement, shipData, target?.target, isPeer, isEscort]);
                if (uuid !== playerUuid && target?.target === playerUuid) {
                    lockingPlayer = true;
                }
                if (isPeer) {
                    hasPlayerPeer = true;
                }
            }

            const activePeriod = (lockingPlayer || hasPlayerPeer || hasTarget || hasPortAlert)
                ? 50
                : statusBar.radarPeriod;

            if (targetChanged || elapsed >= activePeriod || elapsed < 0) {
                // Stellars this pilot destroyed are gone from their radar only.
                const planets = targetableStellars(allPlanets, row => row[2].id, localState);
                const interference = gameData.data.System.getCached(systemId)?.interference ?? 0;
                const inMegaSystem = isFfaMegaRealmMode(realmMode)
                    || Boolean(localState && isFfaMegaMode(localState));
                statusBar.drawRadar(
                    position,
                    playerUuid,
                    radarContactsScratch,
                    planets,
                    time,
                    interference,
                    targetUuid,
                    navTargetUuid,
                    inMegaSystem,
                    localProtection,
                );
                radarTime.lastTime = time;
                radarTime.lastTargetUuid = targetUuid;
                radarTime.lastNavTargetUuid = navTargetUuid;
            }
        } finally {
            radarContactsScratch.length = 0;
        }
    }
});

const DrawStatusBarStats = new System({
    name: 'DrawStatusBarStats',
    args: [StatusBarResource, ShieldComponent, ArmorComponent,
        Optional(PlayerStateComponent), Optional(ShipDataComponent),
        Optional(ShipPhysicsComponent), PlayerShipSelector] as const,
    step(statusBar, shield, armor, playerState, shipData, shipPhysics) {
        const capacity = effectiveFuelCapacity(shipData, shipPhysics);
        const currentFuel = playerState ? (playerState.combatResources?.fuel ?? playerState.fuel ?? 0) : 0;
        const hideArmor = shouldHideArmorBar(shipData, armor);
        statusBar.drawStats(
            shield,
            armor,
            capacity > 0 && playerState ? { fuel: currentFuel, capacity } : undefined,
            playerState,
            hideArmor,
        );
    }
})

const DrawStatusBarSecondaryWeapon = new System({
    name: 'DrawStatusBarSecondaryWeapon',
    args: [
        StatusBarResource,
        Optional(ActiveSecondaryWeapon),
        Optional(WeaponsStateComponent),
        Optional(OutfitsStateComponent),
        Optional(PlayerStateComponent),
        Optional(BayAmmoComponent),
        GameDataResource,
        PlayerShipSelector,
    ] as const,
    step(statusBar, activeSecondary, weaponsState, outfits, playerState, bayAmmo, gameData) {
        const secondaryId = activeSecondary?.secondary;
        if (!secondaryId) {
            statusBar.drawSecondary(null);
            return;
        }
        if (weaponsState && (weaponsState.get(secondaryId)?.count ?? 0) <= 0) {
            statusBar.drawSecondary(null);
            return;
        }
        const weapon = gameData.data.Weapon.getCached(secondaryId);
        if (!weapon) {
            statusBar.drawSecondary(null);
            return;
        }
        const ammoCount = getSecondaryWeaponAmmoCount(
            weapon,
            outfits,
            playerState,
            bayAmmo,
        );
        statusBar.drawSecondary(weapon.name, ammoCount);
    }
});

const TargetQuery = new Query([ShipDataComponent, Optional(ShieldComponent),
    Optional(ArmorComponent), Optional(AnimationGraphicComponent),
    Optional(GovtComponent), Optional(DisabledComponent),
    Optional(PlayerStateComponent), Optional(ConquestBotComponent),
    Optional(ArenaProtectionComponent)] as const);

const AsteroidTargetInfoQuery = new Query([
    AsteroidComponent,
    Optional(AsteroidDataComponent),
    Optional(ArmorComponent),
    Optional(AnimationGraphicComponent),
] as const);

const OreTargetInfoQuery = new Query([
    OreComponent,
] as const);

const PlanetTargetInfoQuery = new Query([
    PlanetComponent,
    Optional(PlanetDataComponent),
    Optional(AnimationGraphicComponent),
] as const);

const FFA_TARGET_GOVERNMENT = { name: 'FFA', targetName: 'FFA' } as const;

/**
 * Resolves the HUD targeting monitor PICT for a targeted stellar.
 * Unlandable worlds and transit gates (hypergates `0x1000` / wormholes `0x2000`)
 * return `undefined` so the targeting pane displays their live orbital sprite
 * instead of a planetary landing landscape.
 */
export function resolvePlanetTargetPict(
    planet: { canLand?: boolean; flags2?: number },
    planetData?: { canLand?: boolean; flags2?: number; hasCustomLandingPict?: boolean; landingPict?: string },
): string | undefined {
    const canLand = (planet.canLand ?? planetData?.canLand) !== false;
    const isGate = ((planet.flags2 ?? planetData?.flags2 ?? 0) & 0x3000) !== 0;
    if (!canLand || isGate) {
        return undefined;
    }
    return planetData?.hasCustomLandingPict && planetData.landingPict && planetData.landingPict !== 'default'
        ? planetData.landingPict
        : undefined;
}

const DrawStatusBarTarget = new System({
    name: 'DrawStatusBarTarget',
    args: [
        StatusBarResource,
        TargetComponent,
        RunQuery,
        GovernmentRelationResource,
        TimeResource,
        PlayerShipSelector,
        Optional(PlanetTargetComponent),
        Optional(RealmModeResource),
        Optional(PlayerStateComponent),
        Optional(ArenaProtectionComponent),
    ] as const,
    step(statusBar, { target }, runQuery, governments, time, _playerShip, planetTarget, realmMode, localPlayerState, localProtection) {
        if (target) {
            const result = runQuery(TargetQuery, target)[0];
            if (result) {
                const [shipData, shield, armor, shipGraphic, government, disabled, playerState, conquestBot, protection] = result;
                const inFfa = realmMode === 'ffa' || realmMode === 'ffa_mega' || isFfaMode(localPlayerState);
                const governmentData = inFfa
                    ? FFA_TARGET_GOVERNMENT
                    : government
                        ? governments.getCached(government.id)
                        : undefined;
                const isPlayer = Boolean(playerState);
                const debug = isDebugMode();
                const baseSubtitle = playerState?.pilotName
                    ? playerState.pilotName
                    : conquestBot?.callsign
                        ? formatBotTargetSubtitle({
                            callsign: conquestBot.callsign,
                            tier: conquestBot.tier,
                            inFfa,
                            personality: conquestBot.personality,
                            aiModel: conquestBot.aiModel,
                            debugEnabled: debug,
                        })
                        : shipData.subtitle;
                const subtitle = protection?.spawnProtected
                    ? (baseSubtitle
                        ? `${baseSubtitle.length > 26 ? baseSubtitle.slice(0, 24).trimEnd() + '…' : baseSubtitle} • PROT`
                        : 'PROTECTED')
                    : baseSubtitle;
                const targetShieldPercent = shield && shield.max > 0 ? shield.percent : undefined;
                const targetArmorPercent = (!armor || armor.max <= 0 || shouldHideArmorBar(shipData, armor))
                    ? undefined
                    : armor.percent;
                statusBar.drawTarget(
                    targetLabel(
                        shipData.name, subtitle, governmentData, isPlayer),
                    targetShieldPercent,
                    targetArmorPercent,
                    shipData.targetPict,
                    shipGraphic,
                    disabled,
                );
                return;
            }
            const oreResult = runQuery(OreTargetInfoQuery, target)[0];
            if (oreResult) {
                const [ore] = oreResult;
                const spec = oreVisualSpec(ore.commodity, ore.rarity);
                const estValue = conquestOreCreditValue(ore.commodity, ore.tons, false, false);
                statusBar.drawOreTarget(
                    {
                        name: ore.commodity,
                        subtitle: `${ore.tons}t • ~${estValue.toLocaleString()} cr`,
                        government: spec.rarity.toUpperCase(),
                    },
                    spec,
                    time.time,
                );
                return;
            }
            const asteroidResult = runQuery(AsteroidTargetInfoQuery, target)[0];
            if (asteroidResult) {
                const [asteroid, asteroidData, armor, asteroidGraphic] = asteroidResult;
                const rarity = asteroid.rarity;
                let name: string;
                if (asteroid.isComet) {
                    name = rarity === 'jackpot' ? 'Exotic Comet' : 'Comet';
                } else if (rarity === 'jackpot') {
                    name = 'Exotic Asteroid';
                } else if (rarity === 'rare') {
                    name = 'Rare Asteroid';
                } else {
                    name = asteroidData?.name || 'Asteroid';
                }
                const preRolledCommodity = asteroid.commodity;
                const dataCommodity = asteroidData?.yield.commodity;
                const yieldQty = asteroidData?.yield.quantity ?? 0;
                const subtitle = preRolledCommodity
                    ? `Yield: ${preRolledCommodity}`
                    : (dataCommodity && yieldQty > 0
                        ? `Yield: ${dataCommodity}`
                        : 'Barren Asteroid');
                const government = (asteroid.isComet || rarity === 'rare' || rarity === 'jackpot')
                    ? (rarity === 'jackpot' ? 'EXOTIC' : 'RARE')
                    : undefined;
                statusBar.drawTarget(
                    { name, subtitle, ...(government ? { government } : {}) },
                    undefined,
                    armor?.percent,
                    undefined,
                    asteroidGraphic,
                    false,
                );
                return;
            }
        }

        const navTarget = planetTarget?.target;
        if (navTarget) {
            const planetResult = runQuery(PlanetTargetInfoQuery, navTarget)[0];
            if (planetResult) {
                const [planet, planetData, planetGraphic] = planetResult;
                const name = planet.name || planetData?.name || planet.id;
                const isStation = Boolean(planet.flags && (planet.flags & 0x0010));
                const customSubtitle = megaCustomPlanetSubtitle(planet.id);
                const planetHostile = isPlanetHostileToStatus(localProtection, planet.id);
                const planetWarn = !planetHostile && isPlanetWarningStatus(localProtection, planet.id);
                const hostileSec = planetHostile ? portHostileRemainingSec(localProtection, planet.id) : 0;
                const warnSec = planetWarn ? portWarningRemainingSec(localProtection, planet.id) : 0;
                let subtitle: string;
                if (planetHostile) {
                    subtitle = hostileSec > 0
                        ? `HOSTILE (${hostileSec}s) — DOCKING DENIED`
                        : 'HOSTILE — DOCKING DENIED';
                } else if (planetWarn) {
                    subtitle = warnSec > 0
                        ? `CAUTION (${warnSec}s) — HOLD FIRE`
                        : 'SECURITY CAUTION — HOLD FIRE';
                } else if (customSubtitle) {
                    subtitle = customSubtitle;
                } else if (planet.canLand === false) {
                    subtitle = 'Unlandable World';
                } else if (isStation) {
                    subtitle = planet.inhabited ? 'Space Station' : 'Derelict Station';
                } else {
                    subtitle = planet.inhabited ? 'Inhabited Planet' : 'Uninhabited Planet';
                }
                const targetPict = resolvePlanetTargetPict(planet, planetData);
                statusBar.drawTarget(
                    {
                        name,
                        subtitle,
                    },
                    undefined,
                    undefined,
                    targetPict,
                    targetPict ? undefined : planetGraphic,
                );
                return;
            } else {
                planetTarget.target = undefined;
            }
        }

        statusBar.clearTarget();
    }
});

const DrawStatusBarNavigation = new System({
    name: 'DrawStatusBarNavigation',
    args: [StatusBarResource, JumpRouteComponent,
        PlayerShipSelector, Optional(ArenaProtectionComponent)] as const,
    step(statusBar, jumpRoute, _playerShip, protection) {
        statusBar.drawNavigation(jumpRoute.route, protection);
    },
});

const DrawLandingMessage = new System({
    name: 'DrawLandingMessage',
    events: [LandingResultEvent],
    args: [LandingResultEvent, StatusBarResource, TimeResource, SingletonComponent] as const,
    step(result, statusBar, time) {
        statusBar.showLandingMessage(landingResultMessage(result), time.time);
    },
});

const ShowJumpRefusal = new System({
    name: 'ShowJumpRefusal',
    events: [JumpRefusedEvent],
    args: [JumpRefusedEvent, StatusBarResource, TimeResource,
        PlayerShipSelector] as const,
    step(refusal, statusBar, time) {
        if (refusal.reason === 'fuel') {
            statusBar.showLandingMessage(INSUFFICIENT_FUEL_MESSAGE, time.time);
        } else if (refusal.reason === 'destination') {
            statusBar.showLandingMessage(NO_DESTINATION_MESSAGE, time.time);
        } else if (refusal.reason === 'distance') {
            statusBar.showLandingMessage(TOO_CLOSE_TO_CENTER_MESSAGE, time.time);
        } else if (refusal.reason === 'invalid-hop') {
            statusBar.showLandingMessage('Hyperjump route disrupted: replot course', time.time);
        } else if (refusal.reason === 'damage') {
            statusBar.showLandingMessage('Hyperjump aborted: damage sustained', time.time);
        } else if (refusal.reason === 'mega_disabled') {
            statusBar.showLandingMessage(MEGA_JUMP_DISABLED_MESSAGE, time.time);
        }
    },
});

const ShowCloakRefusal = new System({
    name: 'ShowCloakRefusal',
    events: [CloakRefusedEvent],
    args: [CloakRefusedEvent, StatusBarResource, TimeResource, SingletonComponent] as const,
    step(refusal, statusBar, time) {
        if (refusal.reason === 'no_fuel') {
            statusBar.showLandingMessage('Insufficient fuel to engage cloaking device.', time.time);
        }
    },
});

const ExpireLandingMessage = new System({
    name: 'ExpireLandingMessage',
    args: [StatusBarResource, TimeResource, SingletonComponent] as const,
    step(statusBar, time) {
        statusBar.updateLandingMessage(time.time);
    },
});


/**
 * Say what a boarding attempt did. Without this the pilot presses the key,
 * the ship is plundered or refused in silence, and the game looks broken.
 */
const ShowBoardingNotice = new System({
    name: 'ShowBoardingNotice',
    args: [StatusBarResource, BoardingNoticeComponent, TimeResource, GetEntity,
        PlayerShipSelector] as const,
    step(statusBar, notice, time, entity) {
        statusBar.showLandingMessage(notice.text, time.time);
        entity.components.delete(BoardingNoticeComponent);
    },
});

const ShowEscortOrderNotice = new System({
    name: 'ShowEscortOrderNotice',
    args: [StatusBarResource, EscortOrderNoticeComponent, TimeResource, GetEntity,
        PlayerShipSelector] as const,
    step(statusBar, notice, time, entity) {
        statusBar.showLandingMessage(notice.text, time.time);
        entity.components.delete(EscortOrderNoticeComponent);
    },
});

/**
 * The outcome is replicated state rather than an event, because the server
 * decides it and events do not cross the network. A new sequence number is
 * therefore the only signal that another boarding has completed.
 */
const ShownBoardingOutcome = new Component<{ sequence: number }>(
    'ShownBoardingOutcome');
const ShowBoardingOutcome = new System({
    name: 'ShowBoardingOutcome',
    args: [StatusBarResource, BoardingOutcomeComponent,
        Optional(ShownBoardingOutcome), TimeResource, GetEntity,
        Emit, PlayerShipSelector] as const,
    step(statusBar, outcome, shown, time, entity, emit) {
        if (shown && shown.sequence >= outcome.sequence) {
            return;
        }
        entity.components.set(ShownBoardingOutcome,
            { sequence: outcome.sequence });
        if (outcome.capturedShip) {
            emit(SoundEvent, { id: CAPTURE_SOUND_ID });
        } else if (outcome.selfDestruct) {
            emit(SoundEvent, { id: 'nova:153' });
        }
        statusBar.showLandingMessage(
            boardingOutcomeText(
                outcome.cargo,
                outcome.credits,
                outcome.capturedShip,
                outcome.resisted,
                outcome.fleetFull,
                outcome.selfDestruct,
                outcome.commandeered,
            ),
            time.time,
        );
    },
});

const lastStatusBarAuxScanAt = new WeakMap<StatusBar, number>();

const PlayerShipAuxQuery = new Query([PlayerShipSelector] as const);

const UpdateStatusBarAuxAndConsole = new System({
    name: 'UpdateStatusBarAuxAndConsole',
    args: [
        SingletonComponent,
        StatusBarResource,
        Entities,
        TimeResource,
        GameDataResource,
        PlayerShipAuxQuery,
        Optional(SystemIdResource),
        Optional(LocalPilotIdResource),
        Optional(RealmModeResource),
        Optional(WingHudSummaryResource),
    ] as const,
    step(
        _singleton,
        statusBar,
        entities,
        time,
        gameData,
        playerShips,
        systemId,
        localPilotId,
        realmMode,
        wingSummary,
    ) {
        // Immediately track whether the player ship is in flight BEFORE the 120ms
        // throttle so landing/death preserves the last live console & Aux CRT
        // telemetry and blocks Aux footer clicks on the very first tick.
        if (playerShips.length === 0) {
            statusBar.setPlayerInFlight(false);
            return;
        }
        statusBar.setPlayerInFlight(true);

        const lastScan = lastStatusBarAuxScanAt.get(statusBar) ?? -Infinity;
        if (time.time - lastScan >= 0 && time.time - lastScan < 120) {
            return;
        }
        lastStatusBarAuxScanAt.set(statusBar, time.time);

        let playerState: PlayerState | undefined;
        let playerShipData: ShipData | undefined;
        let playerOutfits: Map<string, { count: number }> | undefined;
        let playerOwner: string | undefined;
        let playerUuid: string | undefined;
        let playerCanCloak = false;
        let playerCloaked = false;
        for (const [uuid, entity] of entities) {
            if (entity.components.has(PlayerShipSelector)) {
                playerUuid = uuid;
                playerState = entity.components.get(PlayerStateComponent);
                playerShipData = entity.components.get(ShipDataComponent);
                playerOutfits = entity.components.get(OutfitsStateComponent);
                playerOwner = entity.components.get(MultiplayerData)?.owner;
                playerCanCloak = Boolean(entity.components.get(CloakDeviceComponent)?.canCloak);
                playerCloaked = Boolean(entity.components.get(CloakStateComponent)?.cloaked);
                break;
            }
        }

        let cloakStatus: AuxCloakStatus | undefined;
        if (playerCanCloak) {
            const fuel = playerState?.combatResources?.fuel ?? playerState?.fuel ?? 0;
            cloakStatus = playerCloaked
                ? 'active'
                : fuel > 0
                    ? 'ready'
                    : 'no_fuel';
        }

        let escortCount = 0;
        let escortHealthSum = 0;
        let escortHealthSamples = 0;
        if (playerUuid) {
            for (const entity of entities.values()) {
                const escort = entity.components.get(HiredEscortComponent);
                if (!escort || escort.ownerUuid !== playerUuid) {
                    continue;
                }
                escortCount++;
                const sh = entity.components.get(ShieldComponent);
                const ar = entity.components.get(ArmorComponent);
                const maxHp = (sh?.max ?? 0) + (ar?.max ?? 0);
                if (maxHp > 0) {
                    const curHp = Math.max(0, sh?.current ?? 0) + Math.max(0, ar?.current ?? 0);
                    escortHealthSum += (curHp / maxHp) * 100;
                    escortHealthSamples++;
                }
            }
        }
        const totalEscorts = Math.max(escortCount, playerState?.escorts?.length ?? 0);
        const escortSummary: AuxEscortSummary | undefined = totalEscorts > 0
            ? {
                count: totalEscorts,
                ...(escortHealthSamples > 0 ? { avgHealthPct: escortHealthSum / escortHealthSamples } : {}),
            }
            : undefined;

        const inArena = isArenaRealmMode(realmMode) || Boolean(playerState && isArenaMode(playerState));
        // Dynamic Faction PICT 700-706 console swapping in Arena / Sol modes
        if (inArena && playerShipData) {
            const consolePict = resolveFactionConsolePictId(
                playerShipData,
                statusBar.defaultConsolePictId,
            );
            statusBar.setFactionConsole(consolePict);
        } else {
            statusBar.setFactionConsole(statusBar.defaultConsolePictId);
        }

        const worldState = findConquestWorldState(entities);
        const mode: 'story' | 'conquest' | 'ffa' | 'ffa_mega' =
            worldState?.ruleset === 'ffa_mega' || isFfaMegaRealmMode(realmMode) || isFfaMegaMode(playerState)
                ? 'ffa_mega'
                : worldState?.ruleset === 'ffa' || realmMode === 'ffa' || isFfaMode(playerState)
                    ? 'ffa'
                    : (inArena ? 'conquest' : 'story');

        const resolvedPilotId = localPilotId
            ?? (playerOwner && playerOwner !== 'server' ? playerOwner : undefined);
        const topPilots = worldState?.topPilots ?? [];
        const selfIdx = topPilots.findIndex((p) => {
            if (p.isBot) return false;
            if (resolvedPilotId) return p.id === resolvedPilotId;
            return Boolean(playerState?.pilotName && p.name === playerState.pilotName);
        });
        const selfEntry = selfIdx >= 0 ? topPilots[selfIdx] : undefined;
        const hullInsured = Boolean(
            playerOutfits
            && findEscapePodOutfit(playerOutfits, id => gameData.data.Outfit.getCached(id)),
        );
        const resolvedSystemId = systemId ?? playerState?.currentSystem;
        const systemName = (resolvedSystemId && gameData.data.System.getCached(resolvedSystemId)?.name)
            ?? (resolvedSystemId && CONQUEST_SYSTEM_LABELS[resolvedSystemId])
            ?? resolvedSystemId;

        const totalContenders = Math.max(
            topPilots.length,
            worldState?.totalContenders ?? 0,
        );
        const auxContent = formatAuxTacticalPanel({
            mode,
            matchNumber: worldState?.matchNumber,
            playerRank: selfIdx >= 0 ? selfIdx + 1 : undefined,
            totalContenders: totalContenders > 0 ? totalContenders : undefined,
            leaderName: topPilots[0]?.name,
            kills: playerState?.kills ?? 0,
            combatLadder: statusBar.getCombatLadder(),
            bounty: selfEntry?.bountyEarned ?? 0,
            hullInsured,
            cloakStatus,
            escortSummary,
            federationScore: isFfaRuleset(worldState?.ruleset) ? 0 : Math.round(worldState?.federationScore ?? 0),
            auroranScore: isFfaRuleset(worldState?.ruleset) ? 0 : Math.round(worldState?.auroranScore ?? 0),
            targetScore: worldState?.targetScore,
            sectors: (worldState?.sectors ?? []).map(s => ({
                label: CONQUEST_SYSTEM_LABELS[s.systemId] ?? s.name,
                owner: s.owner,
            })),
            systemName,
            wingId: wingSummary?.wingId,
            wingMembers: wingSummary?.members,
        });
        statusBar.updateAuxTacticalPanel(auxContent);
    },
});

export const StatusBarPlugin: Plugin = {
    name: 'StatusBar',
    async build(world) {
        const gameData = world.resources.get(GameDataResource);
        if (!gameData) {
            throw new Error('Expected gameData resource to exist');
        }

        const stage = world.resources.get(Stage);
        if (!stage) {
            throw new Error('Expected Stage resource to exist');
        }

        const app = world.resources.get(PixiAppResource);
        if (!app) {
            throw new Error('Expected PIXI App resource to exist');
        }

        const statusBar = new StatusBar(await gameData.data.StatusBar.get("nova:128"),
            gameData as GameData, app.renderer);
        await statusBar.buildPromise;
        statusBar.setCommStatusBar(world.resources.get(CommStatusBarResource));
        const isAuxClickBlocked = (): boolean => {
            if (!statusBar.isPlayerInFlight() || domModalManager.isBlockingFlightKeys()) {
                return true;
            }
            for (const child of stage.children) {
                if (
                    child.visible
                    && !child.destroyed
                    && (
                        (child.zIndex >= STAGE_Z.RADIAL_MENU && child.zIndex <= STAGE_Z.MODALS)
                        || child.label === 'PlayerDeathOverlay'
                    )
                ) {
                    return true;
                }
            }
            return false;
        };
        statusBar.setAuxFooterHandlers({
            onLeftClick: () => {
                if (isAuxClickBlocked()) {
                    return;
                }
                const realmMode = world.resources.get(RealmModeResource);
                const worldState = findConquestWorldState(world.entities);
                if (isArenaRealmMode(realmMode) || worldState) {
                    world.emitNow(ToggleScoreboardEvent, undefined);
                } else {
                    world.emitNow(ToggleFlightGuideEvent, undefined);
                }
            },
            onRightClick: () => {
                if (isAuxClickBlocked()) {
                    return;
                }
                for (let guard = 0; guard < 4 && domModalManager.hasOpenModal() && !domModalManager.isBlockingFlightKeys(); guard++) {
                    const top = domModalManager.top();
                    if (!top?.onEscape) break;
                    top.onEscape();
                }
                if (domModalManager.hasOpenModal()) {
                    return;
                }
                world.emitNow(OpenPilotDirectoryEvent, undefined);
            },
        });
        stage.addChild(statusBar.container);
        statusBar.applyViewportLayout(window.innerWidth, window.innerHeight);

        world.resources.set(StatusBarResource, statusBar);

        world.addSystem(DrawRadar);
        world.addSystem(StatusBarResize);
        world.addSystem(DrawStatusBarStats);
        world.addSystem(DrawStatusBarSecondaryWeapon);
        world.addSystem(DrawStatusBarNavigation);
        world.addSystem(UpdateStatusBarAuxAndConsole);
        world.addComponent(ShownBoardingOutcome);
        world.addSystem(ShowBoardingNotice);
        world.addSystem(ShowEscortOrderNotice);
        world.addSystem(ShowBoardingOutcome);
        world.addSystem(DrawStatusBarTarget);
        world.addSystem(DrawLandingMessage);
        world.addSystem(ShowJumpRefusal);
        world.addSystem(ShowCloakRefusal);
        world.addSystem(ExpireLandingMessage);
    },
    remove(world) {
        world.removeSystem(DrawRadar);
        world.removeSystem(StatusBarResize);
        world.removeSystem(DrawStatusBarStats);
        world.removeSystem(DrawStatusBarSecondaryWeapon);
        world.removeSystem(DrawStatusBarNavigation);
        world.removeSystem(UpdateStatusBarAuxAndConsole);
        world.removeSystem(DrawStatusBarTarget);
        world.removeSystem(DrawLandingMessage);
        world.removeSystem(ShowJumpRefusal);
        world.removeSystem(ShowCloakRefusal);
        world.removeSystem(ExpireLandingMessage);
        // A system left behind keeps StatusBarResource in use, and removing
        // that resource then throws. A hyperjump rebuilds every plugin, so
        // forgetting one of these aborted the jump and dropped the client.
        world.removeSystem(ShowBoardingNotice);
        world.removeSystem(ShowEscortOrderNotice);
        world.removeSystem(ShowBoardingOutcome);

        const stage = world.resources.get(Stage);
        const statusBar = world.resources.get(StatusBarResource);
        if (stage && statusBar) {
            stage.removeChild(statusBar.container);
        }
        statusBar?.destroy();
        world.resources.delete(StatusBarResource);
    }
}
