import { GameDataInterface } from 'novadatainterface/GameDataInterface';
import { UUID } from 'nova_ecs/arg_types';
import { Optional } from 'nova_ecs/optional';
import { MovementStateComponent } from 'nova_ecs/plugins/movement_plugin';
import { TimeResource } from 'nova_ecs/plugins/time_plugin';
import { Query } from 'nova_ecs/query';
import { Resource } from 'nova_ecs/resource';
import { System } from 'nova_ecs/system';
import { SingletonComponent } from 'nova_ecs/world';
import * as PIXI from 'pixi.js';
import type { GameData } from '../client/gamedata/GameData';
import { AsteroidComponent } from '../nova_plugin/asteroid_plugin';
import { CloakStateComponent } from '../nova_plugin/cloaking_plugin';
import {
    classifyStellarRole,
    getPlanetHangarInventory,
    isSpaceStationStellar,
    isStellarInhabited,
    MEGA_STATION_BONUS_PERCENT,
    planetaryHarvestYieldForPlanet,
    StellarRole,
    totalPlanetHangarTons,
} from '../nova_plugin/conquest_cargo';
import {
    ConquestBotComponent,
    estimateHullCombatTier,
    isFfaMegaMode,
    MegaMapSensorCapability,
    resolveMegaMapSensorCapability,
} from '../nova_plugin/conquest_config';
import { ConquestWorldStateComponent } from '../nova_plugin/conquest_match';
import { getTopMarketTrendsForPort, MarketPortSnapshot } from '../nova_plugin/conquest_market';
import { EcsControlEvent } from '../nova_plugin/controls_plugin';
import { DisabledComponent, PlayerDeathComponent } from '../nova_plugin/death_plugin';
import { DestructionStartedComponent } from '../nova_plugin/destruction_state';
import { HiredEscortComponent } from '../nova_plugin/escort_plugin';
import { GameDataResource } from '../nova_plugin/game_data_resource';
import { getMegaHubSpec, MegaHubFaction } from '../nova_plugin/mega_system_hubs';
import {
    ALIEN_GUARDIAN_GOVT,
    getMegaMoonSpecForStellar,
    isMegaDwarfPlanetId,
    isMegaMoonName,
    isMegaSolMoonId,
    MEGA_DWARF_ASTRONOMY_NOTES,
    MEGA_SOL_ASTRONOMY_NOTES,
    megaCustomPlanetSubtitle,
    MEGA_SAFE_RADIUS,
    resolveMegaPlanetaryHubKey,
} from '../nova_plugin/mega_system_layout';
import { AlienGuardianComponent } from '../nova_plugin/mega_system_plugin';
import { GovtComponent } from '../nova_plugin/npc_components';
import { OutfitsStateComponent } from '../nova_plugin/outfit_plugin';
import {
    PlanetComponent,
    PlanetDataComponent,
    PlanetTargetComponent,
} from '../nova_plugin/planet_plugin';
import { PlayerShipSelector } from '../nova_plugin/player_ship_plugin';
import { PlanetHangar, PlayerStateComponent } from '../nova_plugin/player_state';
import { isFfaMegaRealmMode, RealmModeResource } from '../nova_plugin/realm';
import { ShipComponent, ShipDataComponent } from '../nova_plugin/ship_plugin';
import { targetableStellars } from '../nova_plugin/stellar_visibility';
import { SystemIdResource } from '../nova_plugin/system_id_resource';
import { TargetComponent } from '../nova_plugin/target_component';
import { Button } from '../spaceport/button';
import { MAP_WELL, mapWellOrigin, STARMAP_LAYOUT } from '../spaceport/starmap_layout';
import { domModalManager } from '../ui/dom_modal_manager';
import { AnimationGraphicComponent } from './animation_graphic_plugin';
import { createGraphicHandle, ManagedGraphic } from './managed_graphic';
import { MEGA_STAR_ASSET_URL } from './mega_system_display_plugin';
import { ScreenSize } from './screen_size_plugin';
import { Stage } from './stage_resource';
import { STAGE_Z } from './stage_layers';
import {
    computeMapPlanetIconSize,
    extractPlanetThumbnailTexture,
    StatusBarResource,
} from './status_bar';
import { isRadarTargetBlinkOn } from './status_bar_content';

/** World radius shown from the central star out to the edge of the Mega-System overview map. */
export const MEGA_MAP_WORLD_RADIUS = 5_850;
/** Retail EV Nova PICT 8509 (601x513) map frame. */
export const MEGA_MAP_BACKGROUND = 'nova:8509';
/** Maximum display scale factor for PICT 8509 on large screens. */
export const MEGA_MAP_MAX_SCALE = 1.35;
/** Native map well dimensions inside PICT 8509 (462x425). */
export const MEGA_MAP_WELL_SIZE = MAP_WELL.size;

const REDRAW_INTERVAL_MS = 66;
const WELL_WIDTH = MAP_WELL.size.x;
const WELL_HEIGHT = MAP_WELL.size.y;
const WELL_CENTER_X = WELL_WIDTH * 0.5;
const WELL_CENTER_Y = WELL_HEIGHT * 0.5;
const WELL_RADIUS_PX = Math.min(WELL_WIDTH, WELL_HEIGHT) * 0.46;
const WELL_WORLD_SCALE = WELL_RADIUS_PX / MEGA_MAP_WORLD_RADIUS;

const RIGHT_COLUMN_REGION = {
    x: STARMAP_LAYOUT.rightColumn.x,
    y: STARMAP_LAYOUT.rightColumn.y,
    width: STARMAP_LAYOUT.rightColumn.width,
    height: STARMAP_LAYOUT.doneButton.y - 8 - STARMAP_LAYOUT.rightColumn.y,
} as const;

const BOTTOM_LEFT_REGION = {
    x: STARMAP_LAYOUT.bottomFacts.x,
    y: STARMAP_LAYOUT.bottomFacts.y,
    width: STARMAP_LAYOUT.bottomFacts.width,
    height: STARMAP_LAYOUT.bottomFacts.height,
} as const;

const BOTTOM_RIGHT_REGION = {
    x: STARMAP_LAYOUT.bottomFacts.x + STARMAP_LAYOUT.bottomFacts.width + 12,
    y: STARMAP_LAYOUT.bottomFacts.y,
    width: MAP_WELL.frame.x / 2 - (STARMAP_LAYOUT.bottomFacts.x + STARMAP_LAYOUT.bottomFacts.width + 12) - 12,
    height: STARMAP_LAYOUT.bottomFacts.height,
} as const;

let nextMegaMapModalId = 1;
const lastMegaMapDrawAt = new WeakMap<MegaSystemMap, number>();

function hasPixiPictSupport(gameData: GameDataInterface | GameData | undefined): gameData is GameData {
    return Boolean(
        gameData
        && typeof (gameData as Partial<GameData>).spriteFromPict === 'function'
        && typeof (gameData as Partial<GameData>).textureFromPict === 'function'
        && typeof (gameData as Partial<GameData>).textureFromPictAsync === 'function',
    );
}

function measureTextHeight(node: PIXI.Text, wrapWidth: number, lineHeight: number): number {
    if (typeof document !== 'undefined') {
        const measured = node.height;
        if (Number.isFinite(measured) && measured > 0) {
            return measured;
        }
    }
    const charsPerLine = Math.max(8, Math.floor(wrapWidth / 5.6));
    const paragraphs = (node.text || '').split('\n');
    let lines = 0;
    for (const para of paragraphs) {
        lines += Math.max(1, Math.ceil(para.length / charsPerLine));
    }
    return Math.max(1, lines) * lineHeight;
}

/** Projects a Sol world position into PICT 8509's 462x425 map-well local pixel space. */
export function projectWorldToMegaMapWell(pos: { x: number; y: number }): { x: number; y: number } {
    return {
        x: WELL_CENTER_X + pos.x * WELL_WORLD_SCALE,
        y: WELL_CENTER_Y + pos.y * WELL_WORLD_SCALE,
    };
}

/** Converts a PICT 8509 map-well local pixel coordinate back into Sol world coordinates. */
export function unprojectMegaMapWellToWorld(localPos: { x: number; y: number }): { x: number; y: number } {
    return {
        x: Math.round((localPos.x - WELL_CENTER_X) / WELL_WORLD_SCALE),
        y: Math.round((localPos.y - WELL_CENTER_Y) / WELL_WORLD_SCALE),
    };
}

export interface MegaMapPlanetEntry {
    readonly uuid: string;
    readonly planetId?: string;
    readonly name: string;
    readonly pos: { x: number; y: number };
    readonly texture?: PIXI.Texture;
    readonly isStation: boolean;
    readonly isInhabited: boolean;
    readonly systemId?: string;
}

export interface MegaMapCometEntry {
    readonly uuid: string;
    readonly pos: { x: number; y: number };
    readonly vel: { x: number; y: number };
}

export interface PlanetInspectorSummary {
    readonly title: string;
    readonly role: StellarRole;
    readonly roleLabel: string;
    readonly roleColor: number;
    readonly distanceText: string;
    readonly lines: ReadonlyArray<{ text: string; color: number }>;
}

export function buildPlanetInspectorSummary(params: {
    planet: MegaMapPlanetEntry;
    playerPos: { x: number; y: number };
    marketPorts?: readonly MarketPortSnapshot[];
    playerHangar?: PlanetHangar;
}): PlanetInspectorSummary {
    const { planet, playerPos, marketPorts, playerHangar } = params;
    const role = classifyStellarRole({
        name: planet.name,
        flags: planet.isStation ? 0x0011 : (planet.isInhabited ? 0x0001 : 0x0021),
        inhabited: planet.isInhabited,
    });
    const dist = Math.round(Math.hypot(planet.pos.x - playerPos.x, planet.pos.y - playerPos.y));
    const distanceText = `${dist.toLocaleString()}u away`;

    const moonSpec = getMegaMoonSpecForStellar(planet.planetId, planet.name);
    if (role === 'extraction_site') {
        const yieldSpec = planetaryHarvestYieldForPlanet(
            planet.planetId ?? planet.uuid,
            planet.systemId,
            planet.name,
            false,
        );
        const rarityLabel = yieldSpec.rarity.charAt(0).toUpperCase() + yieldSpec.rarity.slice(1);
        const astroNote = (planet.planetId
            ? (MEGA_DWARF_ASTRONOMY_NOTES[planet.planetId] ?? MEGA_SOL_ASTRONOMY_NOTES[planet.planetId])
            : undefined) ?? moonSpec?.note;
        const customKind = megaCustomPlanetSubtitle(planet.planetId)
            ?? (moonSpec ? `Moon of ${moonSpec.parentName}` : undefined);
        const lines: Array<{ text: string; color: number }> = [];
        if (astroNote) {
            lines.push({ text: astroNote, color: 0xb8b8b8 });
        }
        lines.push({ text: `Yield: ${yieldSpec.name} (${rarityLabel})`, color: 0xe8e2cc });
        const hubKey = resolveMegaPlanetaryHubKey(planet.planetId, planet.name);
        const localHubPort = hubKey === 'earth'
            ? 'Earth'
            : hubKey === 'mars'
                ? 'Mars'
                : hubKey === 'jupiter'
                    ? 'Europa'
                    : hubKey === 'saturn'
                        ? 'Titan'
                        : hubKey === 'neptune'
                            ? 'Triton'
                            : undefined;
        lines.push({
            text: localHubPort
                ? `No market — export past ${localHubPort} for full value (-90% local)`
                : 'No market — haul cargo to an inhabited port across Sol',
            color: 0x9a9a9a,
        });
        return {
            title: planet.name,
            role,
            roleLabel: customKind
                ? `${customKind.toUpperCase()} • PRESS G IN ORBIT`
                : 'EXTRACTION SITE • PRESS G IN ORBIT',
            roleColor: 0xb8b8b8,
            distanceText,
            lines,
        };
    }

    const hubSpec = planet.isInhabited ? getMegaHubSpec(planet.planetId) : undefined;
    const roleLabel = hubSpec
        ? (role === 'trade_station'
            ? `${hubSpec.mapBadge} • TRADE STATION (+${MEGA_STATION_BONUS_PERCENT}%)`
            : !hubSpec.hasShipyard
                ? `${hubSpec.mapBadge} • OUTPOST (NO SHIPYARD)`
                : !hubSpec.isMajorHub
                    ? `${hubSpec.mapBadge} • LIGHT SHIPYARD`
                    : `${hubSpec.mapBadge} • MAJOR HUB`)
        : (role === 'trade_station'
            ? `TRADE STATION • +${MEGA_STATION_BONUS_PERCENT}% SALE BONUS`
            : moonSpec
                ? `MOON OF ${moonSpec.parentName.toUpperCase()} • INHABITED PORT`
                : 'INHABITED PORT • MARKET ONLY');
    const roleColor = hubSpec ? 0xe8df7a : 0xd4d4d8;
    const lines: Array<{ text: string; color: number }> = [];
    if (moonSpec) {
        lines.push({ text: moonSpec.note, color: 0xb8b8b8 });
    }
    const trends = getTopMarketTrendsForPort(marketPorts, planet.planetId ?? planet.uuid, 3);
    for (const up of trends.highDemand) {
        const pct = Math.round((up.multiplier - 1) * 100);
        lines.push({ text: `▲ ${up.commodity}: +${pct}% demand`, color: 0xe8df7a });
    }
    for (const down of trends.oversupplied) {
        const pct = Math.round((down.multiplier - 1) * 100);
        lines.push({ text: `▼ ${down.commodity}: ${pct}% oversupply`, color: 0xb8b8b8 });
    }
    if (trends.highDemand.length === 0 && trends.oversupplied.length === 0) {
        lines.push({ text: 'Market balanced (standard rates)', color: 0xb8b8b8 });
    }
    const stored = getPlanetHangarInventory(playerHangar, planet.planetId ?? planet.uuid);
    if (stored.length > 0) {
        const summary = stored.slice(0, 4).map(s => `${s.tons}t ${s.profile?.symbol ?? s.commodity}`).join(', ')
            + (stored.length > 4 ? ` +${stored.length - 4}` : '');
        lines.push({ text: `Hangar: ${summary}`, color: 0xe8df7a });
    }
    lines.push({ text: 'Mining disabled — mine moons, belts, or comets', color: 0x8c8c94 });
    return {
        title: planet.name,
        role,
        roleLabel,
        roleColor,
        distanceText,
        lines,
    };
}

export interface MegaMapShipEntry {
    readonly uuid: string;
    readonly label?: string;
    readonly pos: { x: number; y: number };
    readonly isPlayer: boolean;
    readonly isAlienGuardian: boolean;
    readonly isHostile: boolean;
    readonly isEscort: boolean;
    readonly tier: number;
}

export interface MegaMapHitTarget {
    readonly kind: 'planet' | 'ship';
    readonly uuid: string;
    readonly name: string;
    readonly x: number;
    readonly y: number;
    readonly hitRadius: number;
}

export interface MegaMapLayout {
    readonly x: number;
    readonly y: number;
    readonly width: number;
    readonly height: number;
    readonly scale: number;
    readonly centerX: number;
    readonly centerY: number;
    readonly wellOrigin: { readonly x: number; readonly y: number };
    readonly wellSize: { readonly x: number; readonly y: number };
}

export interface MegaMapRenderParams {
    screenSize: { x: number; y: number };
    statusBarWidth: number;
    playerPos: { x: number; y: number };
    playerRotation: number;
    sensor: MegaMapSensorCapability;
    targetUuid?: string;
    navTargetUuid?: string;
    planets: readonly MegaMapPlanetEntry[];
    ships: readonly MegaMapShipEntry[];
    comets?: readonly MegaMapCometEntry[];
    marketPorts?: readonly MarketPortSnapshot[];
    playerHangar?: PlanetHangar;
    now: number;
}

export function computeMegaMapLayout(
    screenSize: { x: number; y: number },
    statusBarWidth = 0,
): MegaMapLayout {
    const playableW = Math.max(320, screenSize.x - Math.max(0, statusBarWidth));
    const availW = Math.max(300, playableW - 24);
    const availH = Math.max(260, screenSize.y - 24);
    const scale = Math.max(
        0.5,
        Math.min(
            MEGA_MAP_MAX_SCALE,
            availW / MAP_WELL.frame.x,
            availH / MAP_WELL.frame.y,
        ),
    );
    const width = Math.round(MAP_WELL.frame.x * scale);
    const height = Math.round(MAP_WELL.frame.y * scale);
    const x = Math.max(8, Math.floor((playableW - width) / 2));
    const y = Math.max(8, Math.floor((screenSize.y - height) / 2));
    const wellOrigin = mapWellOrigin(MAP_WELL);
    return {
        x,
        y,
        width,
        height,
        scale,
        centerX: x + width / 2,
        centerY: y + height / 2,
        wellOrigin,
        wellSize: MAP_WELL.size,
    };
}

/**
 * Filters live system contacts by the player's Mega-System sensor suite:
 * full-system telemetry sees every non-cloaked ship across the Mega-System,
 * while basic local sensors only resolve contacts within `sensor.range` (1,800u).
 */
export function filterMegaMapShipsBySensors<T extends { pos: { x: number; y: number } }>(
    playerPos: { x: number; y: number },
    ships: readonly T[],
    sensor: MegaMapSensorCapability,
): T[] {
    if (sensor.fullSystem || !Number.isFinite(sensor.range)) {
        return [...ships];
    }
    const maxDistSq = sensor.range * sensor.range;
    const visible: T[] = [];
    for (let i = 0; i < ships.length; i++) {
        const ship = ships[i]!;
        const dx = ship.pos.x - playerPos.x;
        const dy = ship.pos.y - playerPos.y;
        if (dx * dx + dy * dy <= maxDistSq) {
            visible.push(ship);
        }
    }
    return visible;
}

export class MegaSystemMap {
    readonly modalId = `nova-mega-map-${nextMegaMapModalId++}`;
    readonly container = new PIXI.Container();
    readonly managed: ManagedGraphic = createGraphicHandle(this.container);
    onSelectPlanet?: (uuid: string, name: string) => void;
    onSelectShip?: (uuid: string, name: string) => void;

    private readonly backdrop = new PIXI.Graphics();
    private readonly frameContainer = new PIXI.Container();
    private readonly fallbackFrame = new PIXI.Graphics();
    private readonly frameSprite = new PIXI.Sprite(PIXI.Texture.EMPTY);
    private readonly viewportContainer = new PIXI.Container();
    private readonly wellBg = new PIXI.Graphics();
    private readonly viewportMask = new PIXI.Graphics();
    private readonly gridGraphics = new PIXI.Graphics();
    private readonly iconLayer = new PIXI.Container();
    private readonly overlayGraphics = new PIXI.Graphics();
    private readonly labelLayer = new PIXI.Container();
    private readonly perimeterLabel: PIXI.Text;

    private readonly rightColumnContainer = new PIXI.Container();
    private readonly rightColumnMask = new PIXI.Graphics();
    private readonly rightHeadingText: PIXI.Text;
    private readonly rightRoleText: PIXI.Text;
    private readonly rightDistText: PIXI.Text;
    private readonly rightDivider = new PIXI.Graphics();
    private readonly rightLines: PIXI.Text[] = [];

    private readonly bottomLeftMask = new PIXI.Graphics();
    private readonly bottomLeftText: PIXI.Text;
    private readonly bottomRightMask = new PIXI.Graphics();
    private readonly bottomRightText: PIXI.Text;

    private readonly fallbackDoneContainer = new PIXI.Container();
    private doneButton?: Button;
    private boundGameData?: GameData;
    private frameLoadSeq = 0;

    private starSprite?: PIXI.Sprite;
    private starLoadStarted = false;
    private planetSprites: PIXI.Sprite[] = [];
    private labelsPool: PIXI.Text[] = [];
    private hitTargets: MegaMapHitTarget[] = [];
    private selectedPlanetUuid?: string;
    private hoverWorldPos?: { x: number; y: number };
    private lastRenderParams?: MegaMapRenderParams;
    private layout: MegaMapLayout = computeMegaMapLayout({ x: 1024, y: 768 }, 0);
    private lastStatusNotice = '';
    private lastStatusNoticeUntil = 0;

    constructor(gameData?: GameDataInterface | GameData) {
        this.container.zIndex = STAGE_Z.MODALS;
        this.container.visible = false;
        this.container.label = 'MegaSystemMap';

        this.backdrop.eventMode = 'static';
        this.backdrop.on('pointerdown', () => {
            this.hide();
        });

        // Retail PICT 8509 (601x513) centered container, scaled cleanly per viewport
        this.frameContainer.label = 'MegaMapFrame';
        this.frameContainer.position.set(this.layout.centerX, this.layout.centerY);
        this.frameContainer.scale.set(this.layout.scale);
        this.drawFallbackFrame();
        this.fallbackFrame.eventMode = 'static';
        this.fallbackFrame.on('pointerdown', (event: PIXI.FederatedPointerEvent) => {
            event.stopPropagation();
        });

        this.frameSprite.anchor.set(0.5);
        this.frameSprite.visible = false;
        this.frameSprite.eventMode = 'static';
        this.frameSprite.on('pointerdown', (event: PIXI.FederatedPointerEvent) => {
            event.stopPropagation();
        });

        // Masked orbital map strictly inside PICT 8509's 462x425 pure #000000 MAP_WELL
        const wellOrigin = mapWellOrigin(MAP_WELL);
        this.viewportContainer.label = 'MegaMapWell';
        this.viewportContainer.position.set(wellOrigin.x, wellOrigin.y);
        this.viewportContainer.eventMode = 'static';
        this.viewportContainer.hitArea = new PIXI.Rectangle(0, 0, WELL_WIDTH, WELL_HEIGHT);
        this.viewportContainer.on('pointerdown', (event: PIXI.FederatedPointerEvent) => {
            event.stopPropagation();
            const local = event.getLocalPosition(this.viewportContainer);
            this.handleMapClick(local.x, local.y);
        });
        this.viewportContainer.on('pointermove', (event: PIXI.FederatedPointerEvent) => {
            const local = event.getLocalPosition(this.viewportContainer);
            if (local.x >= 0 && local.x <= WELL_WIDTH && local.y >= 0 && local.y <= WELL_HEIGHT) {
                this.hoverWorldPos = unprojectMegaMapWellToWorld({ x: local.x, y: local.y });
                this.updateBottomRightReadout();
            } else if (this.hoverWorldPos) {
                this.hoverWorldPos = undefined;
                this.updateBottomRightReadout();
            }
        });
        this.viewportContainer.on('pointerout', () => {
            if (this.hoverWorldPos) {
                this.hoverWorldPos = undefined;
                this.updateBottomRightReadout();
            }
        });

        this.wellBg.rect(0, 0, WELL_WIDTH, WELL_HEIGHT).fill(0x000000);
        this.viewportMask.rect(0, 0, WELL_WIDTH, WELL_HEIGHT).fill(0xffffff);

        this.perimeterLabel = new PIXI.Text({
            text: 'OUTER PERIMETER (4,600u) — ALIEN SPACE',
            style: {
                fontFamily: 'Geneva, Monaco, Arial, sans-serif',
                fontSize: 8,
                fontWeight: 'bold',
                fill: 0xb8a678,
                stroke: { color: 0x000000, width: 2 },
            },
        });
        this.perimeterLabel.anchor.set(0.5, 1);

        this.viewportContainer.addChild(
            this.wellBg,
            this.viewportMask,
            this.gridGraphics,
            this.iconLayer,
            this.overlayGraphics,
            this.labelLayer,
            this.perimeterLabel,
        );
        this.viewportContainer.mask = this.viewportMask;

        // Native right-hand CRT column inside PICT 8509 (above Done button)
        this.rightColumnContainer.label = 'MegaMapRightColumn';
        this.rightColumnMask
            .rect(
                RIGHT_COLUMN_REGION.x,
                RIGHT_COLUMN_REGION.y,
                RIGHT_COLUMN_REGION.width,
                RIGHT_COLUMN_REGION.height,
            )
            .fill(0xffffff);
        this.rightColumnContainer.mask = this.rightColumnMask;

        this.rightHeadingText = new PIXI.Text({
            text: 'SOL SYSTEM',
            style: {
                fontFamily: 'Geneva, Chicago, Arial, sans-serif',
                fontSize: 11,
                fontWeight: 'bold',
                fill: 0xffffff,
                align: 'left',
                wordWrap: true,
                wordWrapWidth: RIGHT_COLUMN_REGION.width,
                lineHeight: 13,
            },
        });
        this.rightRoleText = new PIXI.Text({
            text: '',
            style: {
                fontFamily: 'Geneva, Monaco, Arial, sans-serif',
                fontSize: 8.5,
                fontWeight: 'bold',
                fill: 0xe8df7a,
                align: 'left',
                wordWrap: true,
                wordWrapWidth: RIGHT_COLUMN_REGION.width,
                lineHeight: 11,
            },
        });
        this.rightDistText = new PIXI.Text({
            text: '',
            style: {
                fontFamily: 'Geneva, Monaco, Arial, sans-serif',
                fontSize: 8.5,
                fill: 0x9a9a9a,
                align: 'left',
                wordWrap: true,
                wordWrapWidth: RIGHT_COLUMN_REGION.width,
                lineHeight: 11,
            },
        });
        this.rightColumnContainer.addChild(
            this.rightHeadingText,
            this.rightRoleText,
            this.rightDistText,
            this.rightDivider,
        );
        for (let i = 0; i < 7; i++) {
            const line = new PIXI.Text({
                text: '',
                style: {
                    fontFamily: 'Geneva, Monaco, Arial, sans-serif',
                    fontSize: 8.5,
                    fill: 0xc8ccd2,
                    align: 'left',
                    wordWrap: true,
                    wordWrapWidth: RIGHT_COLUMN_REGION.width,
                    lineHeight: 11.5,
                },
            });
            line.visible = false;
            this.rightLines.push(line);
            this.rightColumnContainer.addChild(line);
        }

        // Bottom strip inside PICT 8509 (system summary left, coordinates right)
        this.bottomLeftMask
            .rect(
                BOTTOM_LEFT_REGION.x,
                BOTTOM_LEFT_REGION.y,
                BOTTOM_LEFT_REGION.width,
                BOTTOM_LEFT_REGION.height,
            )
            .fill(0xffffff);
        this.bottomLeftText = new PIXI.Text({
            text: '',
            style: {
                fontFamily: 'Geneva, Monaco, Arial, sans-serif',
                fontSize: 9.5,
                fill: 0xc8ccd2,
                align: 'left',
                wordWrap: true,
                wordWrapWidth: BOTTOM_LEFT_REGION.width,
                lineHeight: 14,
            },
        });
        this.bottomLeftText.position.set(BOTTOM_LEFT_REGION.x, BOTTOM_LEFT_REGION.y);
        this.bottomLeftText.mask = this.bottomLeftMask;

        this.bottomRightMask
            .rect(
                BOTTOM_RIGHT_REGION.x,
                BOTTOM_RIGHT_REGION.y,
                BOTTOM_RIGHT_REGION.width,
                BOTTOM_RIGHT_REGION.height,
            )
            .fill(0xffffff);
        this.bottomRightText = new PIXI.Text({
            text: '',
            style: {
                fontFamily: 'Geneva, Monaco, Arial, sans-serif',
                fontSize: 9.5,
                fill: 0x9a9a9a,
                align: 'right',
                wordWrap: true,
                wordWrapWidth: BOTTOM_RIGHT_REGION.width,
                lineHeight: 14,
            },
        });
        this.bottomRightText.anchor.set(1, 0);
        this.bottomRightText.position.set(
            BOTTOM_RIGHT_REGION.x + BOTTOM_RIGHT_REGION.width,
            BOTTOM_RIGHT_REGION.y,
        );
        this.bottomRightText.mask = this.bottomRightMask;

        // Weathered-steel fallback Done button (replaced by retail PICT 7500-7508 Button when GameData binds)
        this.buildFallbackDoneButton();

        this.frameContainer.addChild(
            this.fallbackFrame,
            this.frameSprite,
            this.viewportContainer,
            this.rightColumnMask,
            this.rightColumnContainer,
            this.bottomLeftMask,
            this.bottomLeftText,
            this.bottomRightMask,
            this.bottomRightText,
            this.fallbackDoneContainer,
        );

        this.container.addChild(this.backdrop, this.frameContainer);

        if (gameData) {
            this.setGameData(gameData);
        }
    }

    private drawFallbackFrame(): void {
        const left = -MAP_WELL.frame.x / 2;
        const top = -MAP_WELL.frame.y / 2;
        const w = MAP_WELL.frame.x;
        const h = MAP_WELL.frame.y;
        const well = mapWellOrigin(MAP_WELL);

        this.fallbackFrame.clear();
        // Outer weathered-steel chassis matching PICT 8509 proportions
        this.fallbackFrame
            .rect(left, top, w, h)
            .fill(0x282725)
            .stroke({ width: 1, color: 0x5a5753 });
        // Recessed bevel lines
        this.fallbackFrame
            .moveTo(left + 1, top + h - 1)
            .lineTo(left + w - 1, top + h - 1)
            .lineTo(left + w - 1, top + 1)
            .stroke({ width: 1, color: 0x1a1918 });
        // Pure #000000 map well
        this.fallbackFrame
            .rect(well.x - 1, well.y - 1, WELL_WIDTH + 2, WELL_HEIGHT + 2)
            .fill(0x000000)
            .stroke({ width: 1, color: 0x444850 });
        // Pure #000000 right-hand CRT details well
        this.fallbackFrame
            .rect(
                RIGHT_COLUMN_REGION.x - 5,
                RIGHT_COLUMN_REGION.y - 5,
                RIGHT_COLUMN_REGION.width + 10,
                RIGHT_COLUMN_REGION.height + 10,
            )
            .fill(0x000000)
            .stroke({ width: 1, color: 0x444850 });
        // Pure #000000 bottom status strip
        this.fallbackFrame
            .rect(
                BOTTOM_LEFT_REGION.x - 5,
                BOTTOM_LEFT_REGION.y - 4,
                w - 18,
                BOTTOM_LEFT_REGION.height + 6,
            )
            .fill(0x000000)
            .stroke({ width: 1, color: 0x444850 });
    }

    private buildFallbackDoneButton(): void {
        const physicalWidth = STARMAP_LAYOUT.doneButton.width + 26;
        const height = STARMAP_LAYOUT.doneButton.height;
        this.fallbackDoneContainer.label = 'MegaMapDoneFallback';
        this.fallbackDoneContainer.position.set(
            STARMAP_LAYOUT.doneButton.x,
            STARMAP_LAYOUT.doneButton.y,
        );
        this.fallbackDoneContainer.eventMode = 'static';
        this.fallbackDoneContainer.cursor = 'pointer';
        this.fallbackDoneContainer.hitArea = new PIXI.Rectangle(0, 0, physicalWidth, height);
        this.fallbackDoneContainer.on('pointerdown', (event: PIXI.FederatedPointerEvent) => {
            event.stopPropagation();
            this.hide();
        });

        const bg = new PIXI.Graphics()
            .rect(0, 0, physicalWidth, height)
            .fill(0x571515)
            .stroke({ width: 1, color: 0x8a3434 });
        const label = new PIXI.Text({
            text: 'Done',
            style: {
                fontFamily: 'Charcoal, Geneva, Arial, sans-serif',
                fontSize: 12,
                fill: 0xffffff,
                align: 'center',
            },
        });
        label.anchor.set(0.5);
        label.position.set(physicalWidth / 2, height / 2);
        this.fallbackDoneContainer.addChild(bg, label);
    }

    /**
     * Binds retail GameData so the Sol Map renders inside authentic PICT 8509
     * with a real retail Done Button (PICT 7500-7508). Safe to call repeatedly.
     */
    setGameData(gameData: GameDataInterface | GameData | undefined): void {
        if (this.managed.disposed || !hasPixiPictSupport(gameData)) {
            return;
        }
        if (this.boundGameData === gameData) {
            return;
        }
        this.boundGameData = gameData;
        const seq = ++this.frameLoadSeq;

        // Apply cached PICT 8509 synchronously if available, otherwise load asynchronously.
        const applyFrameTexture = (tex: PIXI.Texture | undefined) => {
            if (this.managed.disposed || seq !== this.frameLoadSeq) return;
            if (tex && tex !== PIXI.Texture.EMPTY && tex.width > 1 && tex.height > 1) {
                this.frameSprite.texture = tex;
                this.frameSprite.visible = true;
                this.fallbackFrame.visible = false;
            }
        };
        const cached = gameData.textureFromPict(MEGA_MAP_BACKGROUND);
        if (cached && cached !== PIXI.Texture.EMPTY && cached.width > 1 && cached.height > 1) {
            applyFrameTexture(cached);
        } else {
            void gameData.textureFromPictAsync(MEGA_MAP_BACKGROUND)
                .then(applyFrameTexture)
                .catch(() => {
                    // Keep weathered-steel fallback frame if PICT 8509 is unavailable.
                });
        }

        // Mount real retail EV Nova Done Button (PICT 7500-7508) at STARMAP_LAYOUT.doneButton.
        if (!this.doneButton) {
            const done = new Button(
                gameData,
                'Done',
                STARMAP_LAYOUT.doneButton.width,
                {
                    x: STARMAP_LAYOUT.doneButton.x,
                    y: STARMAP_LAYOUT.doneButton.y,
                },
            );
            done.container.label = 'MegaMapDoneButton';
            done.click.subscribe(() => this.hide());
            this.doneButton = done;
            this.frameContainer.addChild(done.container);
            this.fallbackDoneContainer.visible = false;
        }
    }

    getDoneButton(): Button | undefined {
        return this.doneButton;
    }

    private mountParent?: PIXI.Container;

    get visible(): boolean {
        return this.container.visible;
    }

    show(): void {
        if (this.container.visible) return;
        if (this.mountParent && !this.mountParent.destroyed && !this.container.destroyed) {
            if (this.container.parent !== this.mountParent) {
                this.mountParent.addChild(this.container);
            }
        }
        this.container.visible = true;
        lastMegaMapDrawAt.delete(this);
        this.ensureStarSprite();
        domModalManager.open({
            id: this.modalId,
            blockFlightKeys: false,
            trapFocus: false,
            onEscape: () => this.hide(),
        });
    }

    hide(): void {
        if (!this.container.visible) return;
        this.container.visible = false;
        if (this.mountParent && !this.container.destroyed) {
            this.container.removeFromParent();
        }
        this.hoverWorldPos = undefined;
        domModalManager.close(this.modalId);
    }

    toggle(): void {
        if (this.visible) this.hide();
        else this.show();
    }

    attachTo(parent: PIXI.Container): void {
        if (this.managed.disposed) return;
        this.mountParent = parent;
        if (this.container.visible) {
            if (this.container.parent !== parent) {
                parent.addChild(this.container);
            }
        } else {
            this.container.removeFromParent();
        }
    }

    dispose(): void {
        this.mountParent = undefined;
        domModalManager.close(this.modalId);
        this.frameLoadSeq++;
        for (const sprite of this.planetSprites) {
            sprite.texture = PIXI.Texture.EMPTY;
        }
        this.planetSprites = [];
        this.starSprite = undefined;
        this.doneButton = undefined;
        this.boundGameData = undefined;
        this.hitTargets = [];
        this.lastRenderParams = undefined;
        this.managed.dispose();
    }

    clearSelection(): void {
        this.selectedPlanetUuid = undefined;
        if (this.lastRenderParams) {
            this.renderRightColumn(this.lastRenderParams);
        }
    }

    getSelectedPlanetUuid(): string | undefined {
        return this.selectedPlanetUuid;
    }

    private ensureStarSprite(): void {
        if (this.starLoadStarted || this.managed.disposed || typeof document === 'undefined') {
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
                sprite.label = 'MegaMapSun';
                this.iconLayer.addChildAt(sprite, 0);
                this.starSprite = sprite;
            })
            .catch(() => {
                // Keep golden vector fallback if texture cannot be loaded.
            });
    }

    private getPlanetSprite(index: number): PIXI.Sprite {
        if (index < this.planetSprites.length) {
            return this.planetSprites[index]!;
        }
        const sprite = new PIXI.Sprite();
        sprite.anchor.set(0.5, 0.5);
        sprite.visible = false;
        this.iconLayer.addChild(sprite);
        this.planetSprites.push(sprite);
        return sprite;
    }

    private getLabel(index: number): PIXI.Text {
        if (index < this.labelsPool.length) {
            return this.labelsPool[index]!;
        }
        const label = new PIXI.Text({
            text: '',
            style: {
                fontFamily: 'Geneva, Monaco, Arial, sans-serif',
                fontSize: 9,
                fill: 0xffffff,
                stroke: { color: 0x000000, width: 2.5 },
                align: 'center',
            },
        });
        label.anchor.set(0.5, 0);
        label.visible = false;
        this.labelLayer.addChild(label);
        this.labelsPool.push(label);
        return label;
    }

    private getRightLine(index: number): PIXI.Text {
        while (this.rightLines.length <= index) {
            const extraLine = new PIXI.Text({
                text: '',
                style: {
                    fontFamily: 'Geneva, Monaco, Arial, sans-serif',
                    fontSize: 8.5,
                    fill: 0xc8ccd2,
                    align: 'left',
                    wordWrap: true,
                    wordWrapWidth: RIGHT_COLUMN_REGION.width,
                    lineHeight: 11.5,
                },
            });
            extraLine.visible = false;
            this.rightLines.push(extraLine);
            this.rightColumnContainer.addChild(extraLine);
        }
        return this.rightLines[index]!;
    }

    handleMapClick(localX: number, localY: number, now = Date.now()): MegaMapHitTarget | undefined {
        let best: MegaMapHitTarget | undefined;
        let bestDistSq = Infinity;
        for (let i = 0; i < this.hitTargets.length; i++) {
            const target = this.hitTargets[i]!;
            const dx = localX - target.x;
            const dy = localY - target.y;
            const distSq = dx * dx + dy * dy;
            if (distSq <= target.hitRadius * target.hitRadius && distSq < bestDistSq) {
                bestDistSq = distSq;
                best = target;
            }
        }
        if (!best) {
            this.clearSelection();
            return undefined;
        }
        if (best.kind === 'planet') {
            this.selectedPlanetUuid = best.uuid;
            this.onSelectPlanet?.(best.uuid, best.name);
            this.lastStatusNotice = `Nav locked: ${best.name}`;
            this.lastStatusNoticeUntil = now + 3_000;
            if (this.lastRenderParams) {
                this.renderRightColumn(this.lastRenderParams);
            }
        } else {
            this.onSelectShip?.(best.uuid, best.name);
            this.lastStatusNotice = `Target locked: ${best.name}`;
            this.lastStatusNoticeUntil = now + 3_000;
        }
        return best;
    }

    private renderRightColumn(params: MegaMapRenderParams): void {
        const {
            playerPos,
            sensor,
            navTargetUuid,
            planets,
            marketPorts,
            playerHangar,
        } = params;
        const x = RIGHT_COLUMN_REGION.x;
        let y = RIGHT_COLUMN_REGION.y;
        const wrapW = RIGHT_COLUMN_REGION.width;

        const selectedPlanet = this.selectedPlanetUuid
            ? planets.find(p => p.uuid === this.selectedPlanetUuid)
            : undefined;

        this.rightDivider.clear();
        if (selectedPlanet) {
            const summary = buildPlanetInspectorSummary({
                planet: selectedPlanet,
                playerPos,
                marketPorts,
                playerHangar,
            });
            const isNavLocked = selectedPlanet.uuid === navTargetUuid
                || selectedPlanet.uuid === this.selectedPlanetUuid;
            if (this.rightHeadingText.text !== summary.title) {
                this.rightHeadingText.text = summary.title;
            }
            this.rightHeadingText.position.set(x, y);
            y += measureTextHeight(this.rightHeadingText, wrapW, 13) + 3;

            if (this.rightRoleText.text !== summary.roleLabel) {
                this.rightRoleText.text = summary.roleLabel;
            }
            if (this.rightRoleText.style.fill !== summary.roleColor) {
                this.rightRoleText.style.fill = summary.roleColor;
            }
            this.rightRoleText.position.set(x, y);
            this.rightRoleText.visible = true;
            y += measureTextHeight(this.rightRoleText, wrapW, 11) + 3;

            const distLine = isNavLocked
                ? `${summary.distanceText} • NAV LOCKED`
                : summary.distanceText;
            if (this.rightDistText.text !== distLine) {
                this.rightDistText.text = distLine;
            }
            this.rightDistText.style.fill = isNavLocked ? 0xe8df7a : 0x9a9a9a;
            this.rightDistText.position.set(x, y);
            this.rightDistText.visible = true;
            y += measureTextHeight(this.rightDistText, wrapW, 11) + 5;

            this.rightDivider
                .moveTo(x, y)
                .lineTo(x + wrapW, y)
                .stroke({ width: 1, color: 0x444850, alpha: 0.9 });
            y += 6;

            for (let i = 0; i < summary.lines.length; i++) {
                const entry = summary.lines[i]!;
                const lineEl = this.getRightLine(i);
                if (lineEl.text !== entry.text) lineEl.text = entry.text;
                if (lineEl.style.fill !== entry.color) lineEl.style.fill = entry.color;
                lineEl.position.set(x, y);
                lineEl.visible = true;
                y += measureTextHeight(lineEl, wrapW, 11.5) + 4;
            }
            for (let i = summary.lines.length; i < this.rightLines.length; i++) {
                this.rightLines[i]!.visible = false;
            }
            return;
        }

        // Default Sol tactical overview inside PICT 8509's right-hand CRT column
        if (this.rightHeadingText.text !== 'SOL SYSTEM') {
            this.rightHeadingText.text = 'SOL SYSTEM';
        }
        this.rightHeadingText.position.set(x, y);
        y += measureTextHeight(this.rightHeadingText, wrapW, 13) + 3;

        const sensorLabel = sensor.fullSystem
            ? (sensor.source === 'outfit' ? 'DEEP-SPACE SCANNER' : 'CAPITAL SENSORS')
            : `LOCAL SENSORS (${Math.round(sensor.range)}u)`;
        const sensorColor = sensor.fullSystem ? 0xe8df7a : 0x9a9a9a;
        if (this.rightRoleText.text !== sensorLabel) {
            this.rightRoleText.text = sensorLabel;
        }
        if (this.rightRoleText.style.fill !== sensorColor) {
            this.rightRoleText.style.fill = sensorColor;
        }
        this.rightRoleText.position.set(x, y);
        this.rightRoleText.visible = true;
        y += measureTextHeight(this.rightRoleText, wrapW, 11) + 4;

        const overviewSub = 'Click world to inspect & lock Nav. Click contact to target.';
        if (this.rightDistText.text !== overviewSub) {
            this.rightDistText.text = overviewSub;
        }
        this.rightDistText.style.fill = 0xb8b8b8;
        this.rightDistText.position.set(x, y);
        this.rightDistText.visible = true;
        y += measureTextHeight(this.rightDistText, wrapW, 11) + 5;

        this.rightDivider
            .moveTo(x, y)
            .lineTo(x + wrapW, y)
            .stroke({ width: 1, color: 0x444850, alpha: 0.9 });
        y += 6;

        const overviewLines: Array<{ text: string; color: number }> = [
            { text: 'MAP KEY', color: 0xffffff },
            { text: '◆ Trade Station (+bonus)', color: 0xe8df7a },
            { text: '○ Major Faction Hub', color: 0xd4d4d8 },
            { text: '□ Extraction Site', color: 0x9a9a9a },
            { text: '■ Stored Hangar Vault', color: 0xe8df7a },
            { text: '▲ Alien Guardian', color: 0xd94848 },
            { text: '· Rings: Inner / Main / Kuiper Belts', color: 0x7c828c },
        ];
        if (!sensor.fullSystem) {
            overviewLines.push({
                text: 'Install Deep-Space Scanner or T4+ hull for full tracking.',
                color: 0x8c8c94,
            });
        }
        for (let i = 0; i < overviewLines.length; i++) {
            const entry = overviewLines[i]!;
            const lineEl = this.getRightLine(i);
            if (lineEl.text !== entry.text) lineEl.text = entry.text;
            if (lineEl.style.fill !== entry.color) lineEl.style.fill = entry.color;
            lineEl.position.set(x, y);
            lineEl.visible = true;
            y += measureTextHeight(lineEl, wrapW, 11.5) + 4;
        }
        for (let i = overviewLines.length; i < this.rightLines.length; i++) {
            this.rightLines[i]!.visible = false;
        }
    }

    private updateBottomRightReadout(): void {
        if (this.hoverWorldPos) {
            const { x, y } = this.hoverWorldPos;
            const range = Math.round(Math.hypot(x, y));
            const sx = x >= 0 ? `+${x.toLocaleString()}` : x.toLocaleString();
            const sy = y >= 0 ? `+${y.toLocaleString()}` : y.toLocaleString();
            const text = `Cursor: (${sx}, ${sy})\nSol range: ${range.toLocaleString()}u`;
            if (this.bottomRightText.text !== text) this.bottomRightText.text = text;
            return;
        }
        const playerPos = this.lastRenderParams?.playerPos;
        if (playerPos) {
            const px = Math.round(playerPos.x);
            const py = Math.round(playerPos.y);
            const sx = px >= 0 ? `+${px.toLocaleString()}` : px.toLocaleString();
            const sy = py >= 0 ? `+${py.toLocaleString()}` : py.toLocaleString();
            const text = `Ship: (${sx}, ${sy})\nPress M or Esc to close`;
            if (this.bottomRightText.text !== text) this.bottomRightText.text = text;
            return;
        }
        if (this.bottomRightText.text !== 'Press M or Esc to close') {
            this.bottomRightText.text = 'Press M or Esc to close';
        }
    }

    renderState(params: MegaMapRenderParams): void {
        const {
            screenSize,
            statusBarWidth,
            playerPos,
            playerRotation,
            sensor,
            targetUuid,
            navTargetUuid,
            planets,
            ships,
            comets = [],
            now,
        } = params;
        this.lastRenderParams = params;

        const layout = computeMegaMapLayout(screenSize, statusBarWidth);
        this.layout = layout;

        this.backdrop.clear();
        this.backdrop
            .rect(0, 0, Math.max(1, screenSize.x - Math.max(0, statusBarWidth)), Math.max(1, screenSize.y))
            .fill({ color: 0x000000, alpha: 0.55 });

        this.frameContainer.position.set(layout.centerX, layout.centerY);
        this.frameContainer.scale.set(layout.scale);

        const cx = WELL_CENTER_X;
        const cy = WELL_CENTER_Y;
        const scale = WELL_WORLD_SCALE;

        // Draw Sol's 3 mining belt bands (Inner Rare 720-1420u, Main Belt 1750-2820u, Kuiper Belt 3000-4200u)
        // plus orbital crosshairs and outer safe perimeter ring
        this.gridGraphics.clear();
        const beltBands: ReadonlyArray<{ inner: number; outer: number; color: number; alpha: number }> = [
            { inner: 720, outer: 1_420, color: 0x4b4232, alpha: 0.14 },
            { inner: 1_750, outer: 2_820, color: 0x2d3440, alpha: 0.12 },
            { inner: 3_000, outer: 4_200, color: 0x25323d, alpha: 0.14 },
        ];
        for (const band of beltBands) {
            const midR = ((band.inner + band.outer) * 0.5) * scale;
            const bandWidth = Math.max(2, (band.outer - band.inner) * scale);
            this.gridGraphics
                .circle(cx, cy, midR)
                .stroke({ width: bandWidth, color: band.color, alpha: band.alpha });
            this.gridGraphics
                .circle(cx, cy, band.inner * scale)
                .stroke({ width: 0.8, color: 0x2a2f38, alpha: 0.55 });
            this.gridGraphics
                .circle(cx, cy, band.outer * scale)
                .stroke({ width: 0.8, color: 0x2a2f38, alpha: 0.55 });
        }
        const safePx = MEGA_SAFE_RADIUS * scale;
        const playerDist = Math.hypot(playerPos.x, playerPos.y);
        const outsideSafe = playerDist >= MEGA_SAFE_RADIUS;
        const perimeterColor = outsideSafe ? 0xd94848 : 0x7c6a4a;
        this.gridGraphics
            .circle(cx, cy, safePx)
            .stroke({ width: 1.2, color: perimeterColor, alpha: outsideSafe ? 0.92 : 0.72 });

        this.gridGraphics
            .moveTo(cx - WELL_RADIUS_PX, cy)
            .lineTo(cx + WELL_RADIUS_PX, cy)
            .stroke({ width: 1, color: 0x1d2026, alpha: 0.55 });
        this.gridGraphics
            .moveTo(cx, cy - WELL_RADIUS_PX)
            .lineTo(cx, cy + WELL_RADIUS_PX)
            .stroke({ width: 1, color: 0x1d2026, alpha: 0.55 });

        this.perimeterLabel.position.set(cx, Math.max(12, cy - safePx - 3));
        if (this.perimeterLabel.style.fill !== perimeterColor) {
            this.perimeterLabel.style.fill = perimeterColor;
        }

        this.overlayGraphics.clear();
        this.hitTargets = [];

        // Soft central star glow + miniature blazing Sun sprite
        this.overlayGraphics.circle(cx, cy, 20).fill({ color: 0xff8c1a, alpha: 0.14 });
        this.overlayGraphics.circle(cx, cy, 12).fill({ color: 0xffc857, alpha: 0.24 });
        if (this.starSprite) {
            this.starSprite.visible = true;
            this.starSprite.position.set(cx, cy);
            const maxDim = Math.max(1, this.starSprite.texture.width, this.starSprite.texture.height);
            this.starSprite.scale.set(36 / maxDim);
        } else {
            this.overlayGraphics.circle(cx, cy, 10).fill({ color: 0xff981a, alpha: 0.92 });
            this.overlayGraphics.circle(cx, cy, 5.5).fill({ color: 0xfff5c0, alpha: 1 });
        }

        const targetBlink = isRadarTargetBlinkOn(now);
        let spriteIdx = 0;
        let labelIdx = 0;

        // Index parent planet positions so Sol moons draw subtle local orbit rings around their parent.
        const planetById = new Map<string, MegaMapPlanetEntry>();
        const planetByLowerName = new Map<string, MegaMapPlanetEntry>();
        for (let i = 0; i < planets.length; i++) {
            const p = planets[i]!;
            if (p.planetId) planetById.set(p.planetId, p);
            if (p.name) planetByLowerName.set(p.name.trim().toLowerCase(), p);
        }
        for (let i = 0; i < planets.length; i++) {
            const moon = planets[i]!;
            const moonSpec = getMegaMoonSpecForStellar(moon.planetId, moon.name);
            if (!moonSpec) continue;
            const parent = planetByLowerName.get(moonSpec.parentName.toLowerCase())
                ?? planetById.get(moonSpec.parentIdHint);
            if (!parent) continue;
            const parentX = cx + parent.pos.x * scale;
            const parentY = cy + parent.pos.y * scale;
            const orbitR = Math.hypot(moon.pos.x - parent.pos.x, moon.pos.y - parent.pos.y) * scale;
            if (orbitR >= 3 && orbitR <= 100) {
                this.gridGraphics
                    .circle(parentX, parentY, orbitR)
                    .stroke({ width: 0.75, color: 0x3a4048, alpha: 0.5 });
            }
        }

        // Track placed label boxes so closely orbiting planet+moon labels avoid overlapping.
        const placedLabelBoxes: Array<{ x1: number; y1: number; x2: number; y2: number }> = [];

        // Render major planets/stations before moons so parent planet labels always claim priority.
        const orderedPlanets = [
            ...planets.filter(p => !(isMegaSolMoonId(p.planetId) || isMegaMoonName(p.name))),
            ...planets.filter(p => isMegaSolMoonId(p.planetId) || isMegaMoonName(p.name)),
        ];

        // Planets, Moons, and Space Stations with crisp shape-coded markers and clean names
        for (let i = 0; i < orderedPlanets.length; i++) {
            const planet = orderedPlanets[i]!;
            const px = cx + planet.pos.x * scale;
            const py = cy + planet.pos.y * scale;
            const isNav = planet.uuid === navTargetUuid || planet.uuid === targetUuid;
            const isSelected = planet.uuid === this.selectedPlanetUuid;
            const isDwarf = isMegaDwarfPlanetId(planet.planetId);
            const isMoon = isMegaSolMoonId(planet.planetId) || isMegaMoonName(planet.name);
            const isMinorBody = isDwarf || isMoon;
            const hubSpec = planet.isInhabited ? getMegaHubSpec(planet.planetId) : undefined;
            const factionAccent = (faction: MegaHubFaction | undefined): number | undefined => {
                switch (faction) {
                    case 'federation': return 0x8db8e8;
                    case 'auroran': return 0xd9735a;
                    case 'polaris': return 0x7ac7c4;
                    case 'pirate': return 0xd9a84e;
                    case 'rebel': return 0x8cc285;
                    case 'frontier_outpost': return 0xb0b5be;
                    default: return undefined;
                }
            };
            const accent = factionAccent(hubSpec?.faction)
                ?? (planet.isStation
                    ? 0xe8df7a
                    : planet.isInhabited
                        ? 0xd4d4d8
                        : 0x8c929a);
            const hangarTonsHere = planet.isInhabited
                ? totalPlanetHangarTons(params.playerHangar, planet.planetId ?? planet.uuid)
                : 0;
            const tex = planet.texture;
            const hasTex = Boolean(tex && tex !== PIXI.Texture.EMPTY && tex.width > 1 && tex.height > 1);
            let iconRadius = isMinorBody ? 3.8 : (planet.isStation ? 5.5 : 6.8);

            if (hasTex && tex) {
                const sprite = this.getPlanetSprite(spriteIdx++);
                if (sprite.texture !== tex) sprite.texture = tex;
                const maxDim = Math.max(1, tex.width, tex.height);
                const iconSize = computeMapPlanetIconSize(
                    maxDim,
                    15,
                    isMoon ? 4.8 : 6.5,
                    22,
                    planet.isStation,
                    isMinorBody,
                );
                iconRadius = iconSize * 0.5;
                sprite.scale.set(iconSize / maxDim);
                sprite.position.set(px, py);
                sprite.visible = true;

                // Crisp shape-coded border around thumbnail:
                // diamond for Trade Stations, circle for Inhabited Ports, square for Extraction Sites
                if (planet.isStation) {
                    const d = iconRadius + 2.5;
                    this.overlayGraphics
                        .poly([px, py - d, px + d, py, px, py + d, px - d, py])
                        .stroke({ width: 1.25, color: accent, alpha: 0.9 });
                } else if (planet.isInhabited) {
                    this.overlayGraphics
                        .circle(px, py, iconRadius + 1.6)
                        .stroke({ width: 1.15, color: accent, alpha: 0.85 });
                } else {
                    const s = iconRadius + 1.4;
                    this.overlayGraphics
                        .rect(px - s, py - s, s * 2, s * 2)
                        .stroke({ width: 0.9, color: accent, alpha: isMinorBody ? 0.55 : 0.78 });
                }
            } else {
                // Distinct geometric shapes when planet texture is unavailable
                const fill = isNav && targetBlink ? 0xffffff : accent;
                if (planet.isStation) {
                    this.overlayGraphics
                        .poly([px, py - iconRadius, px + iconRadius, py, px, py + iconRadius, px - iconRadius, py])
                        .fill({ color: fill, alpha: 0.95 });
                } else if (planet.isInhabited) {
                    this.overlayGraphics
                        .circle(px, py, iconRadius)
                        .fill({ color: fill, alpha: 0.95 });
                } else {
                    const half = iconRadius * 0.85;
                    this.overlayGraphics
                        .rect(px - half, py - half, half * 2, half * 2)
                        .fill({ color: fill, alpha: 0.9 });
                }
            }

            if (hangarTonsHere > 0) {
                const vx = px + iconRadius + 2;
                const vy = py - iconRadius - 2;
                this.overlayGraphics
                    .rect(vx - 2.5, vy - 2.5, 5, 5)
                    .fill({ color: 0xe8df7a, alpha: 0.96 })
                    .stroke({ width: 0.8, color: 0x181716, alpha: 1 });
            }

            if (isNav && targetBlink) {
                this.overlayGraphics
                    .circle(px, py, iconRadius + 3.2)
                    .stroke({ width: 1.8, color: 0xffff00, alpha: 1 });
            } else if (isSelected) {
                const r = iconRadius + 3.4;
                this.overlayGraphics
                    .rect(px - r, py - r, r * 2, r * 2)
                    .stroke({ width: 1.1, color: 0xe8df7a, alpha: 0.95 });
            }

            // Clean planet name only (no [MINE] or (+25%) bracket clutter)
            const labelText = planet.name;
            const estW = Math.max(24, labelText.length * 5.2);
            const estH = 10.5;
            const belowY = py + iconRadius + 3;
            const aboveY = py - iconRadius - estH - 2.5;
            const overlaps = (lx: number, ly: number) => {
                const x1 = lx - estW * 0.5;
                const x2 = lx + estW * 0.5;
                const y1 = ly;
                const y2 = ly + estH;
                for (let b = 0; b < placedLabelBoxes.length; b++) {
                    const box = placedLabelBoxes[b]!;
                    if (x1 < box.x2 && x2 > box.x1 && y1 < box.y2 && y2 > box.y1) {
                        return true;
                    }
                }
                return false;
            };
            const belowBlocked = overlaps(px, belowY);
            const aboveBlocked = overlaps(px, aboveY);
            const suppressMoonLabel = isMoon && !isNav && !isSelected && !planet.isInhabited && belowBlocked && aboveBlocked;
            if (!suppressMoonLabel) {
                const label = this.getLabel(labelIdx++);
                if (label.text !== labelText) label.text = labelText;
                const labelFill = isNav
                    ? 0xffff00
                    : isSelected
                        ? 0xe8df7a
                        : planet.isStation || planet.isInhabited
                            ? 0xffffff
                            : isMinorBody
                                ? 0x9a9a9a
                                : 0xc8ccd2;
                if (label.style.fill !== labelFill) label.style.fill = labelFill;
                const labelY = belowBlocked && !aboveBlocked ? aboveY : belowY;
                placedLabelBoxes.push({
                    x1: px - estW * 0.5,
                    y1: labelY,
                    x2: px + estW * 0.5,
                    y2: labelY + estH,
                });
                label.position.set(px, labelY);
                label.visible = true;
            }

            this.hitTargets.push({
                kind: 'planet',
                uuid: planet.uuid,
                name: planet.name,
                x: px,
                y: py,
                hitRadius: Math.max(isMinorBody ? 13 : 16, iconRadius + 7),
            });
        }
        for (let i = spriteIdx; i < this.planetSprites.length; i++) {
            this.planetSprites[i]!.visible = false;
        }

        // Local sensor bubble when full-system scanner isn't unlocked yet
        const pScreenX = cx + playerPos.x * scale;
        const pScreenY = cy + playerPos.y * scale;
        if (!sensor.fullSystem) {
            const sensorPx = sensor.range * scale;
            this.overlayGraphics
                .circle(pScreenX, pScreenY, sensorPx)
                .fill({ color: 0xffffff, alpha: 0.03 })
                .stroke({ width: 1, color: 0x525864, alpha: 0.55 });
        }

        // Live ships (filtered by sensor suite)
        const visibleShips = filterMegaMapShipsBySensors(playerPos, ships, sensor);
        for (let i = 0; i < visibleShips.length; i++) {
            const ship = visibleShips[i]!;
            const sx = cx + ship.pos.x * scale;
            const sy = cy + ship.pos.y * scale;
            if (sx < 5 || sx > WELL_WIDTH - 5 || sy < 5 || sy > WELL_HEIGHT - 5) continue;

            const isTarget = ship.uuid === targetUuid;
            if (ship.isAlienGuardian) {
                this.overlayGraphics
                    .poly([sx, sy - 5.5, sx + 5, sy + 4, sx - 5, sy + 4])
                    .fill({ color: isTarget && targetBlink ? 0xffffff : 0xd94848, alpha: 0.96 });
            } else if (ship.isPlayer) {
                this.overlayGraphics
                    .poly([sx, sy - 5, sx + 5, sy, sx, sy + 5, sx - 5, sy])
                    .fill({ color: 0xffffff, alpha: 1 });
                if (ship.label) {
                    const pLabel = this.getLabel(labelIdx++);
                    if (pLabel.text !== ship.label) pLabel.text = ship.label;
                    if (pLabel.style.fill !== 0xe6e8ec) pLabel.style.fill = 0xe6e8ec;
                    pLabel.position.set(sx, sy + 6);
                    pLabel.visible = true;
                }
            } else {
                const radius = ship.tier >= 5 ? 4 : ship.tier >= 3 ? 3.2 : 2.3;
                const fill = ship.isHostile
                    ? 0xe05252
                    : ship.isEscort
                        ? 0xa8d8a8
                        : ship.tier >= 4
                            ? 0xd4c4a0
                            : 0x9096a0;
                this.overlayGraphics
                    .circle(sx, sy, isTarget && targetBlink ? radius + 1.4 : radius)
                    .fill({ color: isTarget && targetBlink ? 0xffffff : fill, alpha: 0.92 });
            }

            if (isTarget && targetBlink) {
                this.overlayGraphics
                    .rect(sx - 6.5, sy - 6.5, 13, 13)
                    .stroke({ width: 1.4, color: 0xffff00 });
            }

            this.hitTargets.push({
                kind: 'ship',
                uuid: ship.uuid,
                name: ship.label || (ship.isAlienGuardian ? 'Alien Guardian' : 'Contact'),
                x: sx,
                y: sy,
                hitRadius: 11,
            });
        }
        for (let i = labelIdx; i < this.labelsPool.length; i++) {
            this.labelsPool[i]!.visible = false;
        }

        // Active icy comets (filtered by sensor suite) with crisp streaking silver tail ticks
        const visibleComets = filterMegaMapShipsBySensors(playerPos, comets, sensor);
        for (let i = 0; i < visibleComets.length; i++) {
            const comet = visibleComets[i]!;
            const kx = cx + comet.pos.x * scale;
            const ky = cy + comet.pos.y * scale;
            if (kx < 5 || kx > WELL_WIDTH - 5 || ky < 5 || ky > WELL_HEIGHT - 5) continue;
            const spd = Math.hypot(comet.vel.x, comet.vel.y);
            const bx = spd > 1 ? -comet.vel.x / spd : -1;
            const by = spd > 1 ? -comet.vel.y / spd : 0;
            this.overlayGraphics
                .moveTo(kx, ky)
                .lineTo(kx + bx * 12, ky + by * 12)
                .stroke({ width: 1.4, color: 0xb8c4d0, alpha: 0.65 });
            this.overlayGraphics
                .circle(kx, ky, 2.3)
                .fill({ color: 0xffffff, alpha: 0.95 });
        }

        // Player directional chevron on top
        const fwdX = Math.sin(playerRotation);
        const fwdY = -Math.cos(playerRotation);
        const rightX = Math.cos(playerRotation);
        const rightY = Math.sin(playerRotation);
        this.overlayGraphics
            .poly([
                pScreenX + fwdX * 7,
                pScreenY + fwdY * 7,
                pScreenX - fwdX * 4.5 - rightX * 4.5,
                pScreenY - fwdY * 4.5 - rightY * 4.5,
                pScreenX - fwdX * 1.3,
                pScreenY - fwdY * 1.3,
                pScreenX - fwdX * 4.5 + rightX * 4.5,
                pScreenY - fwdY * 4.5 + rightY * 4.5,
            ])
            .fill(0xffffff);

        // Native right-hand CRT column inspector / overview
        this.renderRightColumn(params);

        // Native PICT 8509 bottom strip summary + cursor/ship coordinates
        const distLabel = `Star dist: ${Math.round(playerDist).toLocaleString()}u • Contacts: ${visibleShips.length}`;
        const line1 = now < this.lastStatusNoticeUntil && this.lastStatusNotice
            ? `${this.lastStatusNotice} • ${distLabel}`
            : `SOL MEGA-SYSTEM • ${distLabel}`;
        const sensorSummary = sensor.fullSystem
            ? (sensor.source === 'outfit' ? 'Deep-Space Scanner' : 'Capital Sensors')
            : `Local Sensors (${Math.round(sensor.range)}u)`;
        const line2 = outsideSafe
            ? `${sensorSummary} • OUTER PERIMETER (ALIEN SPACE)`
            : sensorSummary;
        const bottomLeft = `${line1}\n${line2}`;
        if (this.bottomLeftText.text !== bottomLeft) {
            this.bottomLeftText.text = bottomLeft;
        }
        this.updateBottomRightReadout();
    }

    getLayout(): MegaMapLayout {
        return this.layout;
    }
}

export const MegaSystemMapResource = new Resource<MegaSystemMap>('MegaSystemMap');

const MegaMapShipsQuery = new Query([
    UUID,
    MovementStateComponent,
    ShipComponent,
    Optional(ShipDataComponent),
    Optional(TargetComponent),
    Optional(CloakStateComponent),
    Optional(PlayerStateComponent),
    Optional(ConquestBotComponent),
    Optional(AlienGuardianComponent),
    Optional(GovtComponent),
    Optional(HiredEscortComponent),
    Optional(DisabledComponent),
    Optional(DestructionStartedComponent),
    Optional(PlayerDeathComponent),
] as const);

const MegaMapPlanetsQuery = new Query([
    UUID,
    MovementStateComponent,
    PlanetDataComponent,
    Optional(PlanetComponent),
    Optional(AnimationGraphicComponent),
] as const);

const MegaMapCometsQuery = new Query([
    UUID,
    AsteroidComponent,
    MovementStateComponent,
] as const);

const MegaMapWorldStateQuery = new Query([
    ConquestWorldStateComponent,
] as const);

const MegaMapLocalPlayersQuery = new Query([
    PlayerShipSelector,
    Optional(PlayerDeathComponent),
] as const);

function isOtherModalBlockingMegaMap(
    megaMap: MegaSystemMap,
    stage: PIXI.Container | undefined,
): boolean {
    if (domModalManager.hasOpenModal()) {
        return true;
    }
    if (!stage) {
        return false;
    }
    for (const child of stage.children) {
        if (
            child !== megaMap.container
            && child.visible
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
}

export const MegaSystemMapVisibilitySystem = new System({
    name: 'MegaSystemMapVisibilitySystem',
    args: [
        SingletonComponent,
        MegaSystemMapResource,
        MegaMapLocalPlayersQuery,
        Optional(Stage),
    ] as const,
    step(_singleton, megaMap, localPlayers, stage) {
        if (!megaMap.visible) {
            return;
        }
        const playerDead = localPlayers.length === 0
            || Boolean(localPlayers[0]?.[1])
            || Boolean(stage?.getChildByLabel('PlayerDeathOverlay')?.visible);
        if (playerDead) {
            megaMap.hide();
        }
    },
});

export const MegaSystemMapControlSystem = new System({
    name: 'MegaSystemMapControlSystem',
    events: [EcsControlEvent],
    args: [
        EcsControlEvent,
        MegaSystemMapResource,
        PlayerShipSelector,
        Optional(PlayerStateComponent),
        Optional(RealmModeResource),
        Optional(GameDataResource),
        Optional(Stage),
    ] as const,
    step(controlEvents, megaMap, _playerShip, playerState, realmMode, gameData, stage) {
        if (gameData) {
            megaMap.setGameData(gameData);
        }
        const inMega = isFfaMegaRealmMode(realmMode)
            || Boolean(playerState && isFfaMegaMode(playerState));
        if (!inMega) {
            if (megaMap.visible) megaMap.hide();
            return;
        }
        for (const event of controlEvents) {
            if (event.action === 'map' && event.state === 'start') {
                if (megaMap.visible) {
                    megaMap.hide();
                } else if (!isOtherModalBlockingMegaMap(megaMap, stage)) {
                    megaMap.show();
                }
                break;
            }
        }
    },
});

export const DrawMegaSystemMapSystem: System = new System({
    name: 'DrawMegaSystemMapSystem',
    args: [
        MegaSystemMapResource,
        ScreenSize,
        MovementStateComponent,
        PlayerShipSelector,
        UUID,
        Optional(ShipComponent),
        Optional(OutfitsStateComponent),
        Optional(TargetComponent),
        Optional(PlanetTargetComponent),
        Optional(PlayerStateComponent),
        Optional(RealmModeResource),
        Optional(SystemIdResource),
        Optional(StatusBarResource),
        Optional(TimeResource),
        Optional(GameDataResource),
        MegaMapShipsQuery,
        MegaMapPlanetsQuery,
        MegaMapCometsQuery,
        MegaMapWorldStateQuery,
    ] as const,
    step(
        megaMap,
        screenSize,
        playerMov,
        _playerShip,
        playerUuid,
        playerShipComp,
        playerOutfits,
        playerTarget,
        planetTarget,
        localState,
        realmMode,
        systemId,
        statusBar,
        time,
        gameData,
        ships,
        allPlanets,
        allAsteroids,
        worldStates,
    ) {
        if (gameData) {
            megaMap.setGameData(gameData);
        }
        if (!megaMap.visible) {
            return;
        }
        const inMega = isFfaMegaRealmMode(realmMode)
            || Boolean(localState && isFfaMegaMode(localState));
        if (!inMega) {
            megaMap.hide();
            return;
        }

        const now = time?.time ?? Date.now();
        const prev = lastMegaMapDrawAt.get(megaMap) ?? -Infinity;
        if (now >= prev && now - prev < REDRAW_INTERVAL_MS) {
            return;
        }
        lastMegaMapDrawAt.set(megaMap, now);

        const shipId = playerShipComp?.id ?? localState?.shipId;
        const sensor = resolveMegaMapSensorCapability(shipId, playerOutfits);

        const planets = targetableStellars(allPlanets, row => row[2].id, localState);
        const planetEntries: MegaMapPlanetEntry[] = [];
        for (const [uuid, movement, planetData, planet, graphic] of planets) {
            planetEntries.push({
                uuid,
                planetId: planet?.id ?? planetData.id,
                name: planetData.name || planet?.name || uuid,
                pos: { x: movement.position.x, y: movement.position.y },
                texture: extractPlanetThumbnailTexture(graphic),
                isStation: isSpaceStationStellar(planet ?? planetData),
                isInhabited: isStellarInhabited(planet ?? planetData),
                systemId,
            });
        }

        const cometEntries: MegaMapCometEntry[] = [];
        for (const [uuid, ast, movement] of allAsteroids) {
            if (!ast.isComet) continue;
            cometEntries.push({
                uuid,
                pos: { x: movement.position.x, y: movement.position.y },
                vel: { x: movement.velocity.x, y: movement.velocity.y },
            });
        }

        const marketPorts = worldStates[0]?.[0].marketPorts;

        const shipEntries: MegaMapShipEntry[] = [];
        for (const [
            uuid,
            movement,
            shipComp,
            shipData,
            target,
            cloak,
            peerPlayer,
            bot,
            guardian,
            govt,
            escort,
            disabled,
            dying,
            dead,
        ] of ships) {
            if (uuid === playerUuid || dying || dead) continue;
            if (cloak?.cloaked && (cloak.alpha ?? 1) < 0.5) continue;
            const isGuardian = Boolean(guardian || govt?.id === ALIEN_GUARDIAN_GOVT);
            const isPlayer = Boolean(peerPlayer);
            const isEscort = Boolean(escort && escort.ownerUuid === playerUuid);
            const isHostile = target?.target === playerUuid || isGuardian;
            const tier = estimateHullCombatTier(shipComp.id, bot?.tier);
            const label = peerPlayer?.pilotName
                ?? guardian?.callsign
                ?? bot?.callsign
                ?? shipData?.name;
            shipEntries.push({
                uuid,
                label: disabled ? `${label ?? 'Ship'} (Disabled)` : label,
                pos: { x: movement.position.x, y: movement.position.y },
                isPlayer,
                isAlienGuardian: isGuardian,
                isHostile,
                isEscort,
                tier,
            });
        }

        megaMap.renderState({
            screenSize,
            statusBarWidth: statusBar?.width ?? 0,
            playerPos: playerMov.position,
            playerRotation: playerMov.rotation.angle,
            sensor,
            targetUuid: playerTarget?.target,
            navTargetUuid: planetTarget?.target,
            planets: planetEntries,
            ships: shipEntries,
            comets: cometEntries,
            marketPorts,
            playerHangar: localState?.planetHangar,
            now,
        });
    },
});
