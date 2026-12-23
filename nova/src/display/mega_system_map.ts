import { UUID } from 'nova_ecs/arg_types';
import { Optional } from 'nova_ecs/optional';
import { MovementStateComponent } from 'nova_ecs/plugins/movement_plugin';
import { TimeResource } from 'nova_ecs/plugins/time_plugin';
import { Query } from 'nova_ecs/query';
import { Resource } from 'nova_ecs/resource';
import { System } from 'nova_ecs/system';
import * as PIXI from 'pixi.js';
import { AsteroidComponent } from '../nova_plugin/asteroid_plugin';
import { CloakStateComponent } from '../nova_plugin/cloaking_plugin';
import {
    classifyStellarRole,
    getPlanetHangarInventory,
    isSpaceStationStellar,
    isStellarInhabited,
    planetaryHarvestYieldForPlanet,
    StellarRole,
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
import {
    ALIEN_GUARDIAN_GOVT,
    isMegaDwarfPlanetId,
    MEGA_DWARF_ASTRONOMY_NOTES,
    MEGA_SOL_ASTRONOMY_NOTES,
    megaCustomPlanetSubtitle,
    MEGA_SAFE_RADIUS,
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
import { AnimationGraphicComponent } from './animation_graphic_plugin';
import { createGraphicHandle, ManagedGraphic } from './managed_graphic';
import { MEGA_STAR_ASSET_URL } from './mega_system_display_plugin';
import { ScreenSize } from './screen_size_plugin';
import {
    computeMapPlanetIconSize,
    extractPlanetThumbnailTexture,
    StatusBarResource,
} from './status_bar';
import { isRadarTargetBlinkOn } from './status_bar_content';

/** World radius shown from the central star out to the edge of the Mega-System overview map. */
export const MEGA_MAP_WORLD_RADIUS = 5_850;
const HEADER_HEIGHT = 38;
const FOOTER_HEIGHT = 34;
const REDRAW_INTERVAL_MS = 66;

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

    if (role === 'extraction_site') {
        const yieldSpec = planetaryHarvestYieldForPlanet(
            planet.planetId ?? planet.uuid,
            planet.systemId,
            planet.name,
            false,
        );
        const rarityLabel = yieldSpec.rarity.charAt(0).toUpperCase() + yieldSpec.rarity.slice(1);
        const astroNote = planet.planetId
            ? (MEGA_DWARF_ASTRONOMY_NOTES[planet.planetId] ?? MEGA_SOL_ASTRONOMY_NOTES[planet.planetId])
            : undefined;
        const customKind = megaCustomPlanetSubtitle(planet.planetId);
        const lines: Array<{ text: string; color: number }> = [];
        if (astroNote) {
            lines.push({ text: astroNote, color: 0xbae6fd });
        }
        lines.push({ text: `Yield: ${yieldSpec.name} (${rarityLabel})`, color: 0xfde68a });
        lines.push({ text: 'No market — haul cargo to an inhabited port', color: 0x94a3b8 });
        return {
            title: planet.name,
            role,
            roleLabel: customKind
                ? `${customKind.toUpperCase()} • PRESS G IN ORBIT`
                : 'EXTRACTION SITE • PRESS G IN ORBIT',
            roleColor: 0xf59e0b,
            distanceText,
            lines,
        };
    }

    const roleLabel = role === 'trade_station'
        ? 'TRADE STATION • +25% SALE BONUS'
        : 'INHABITED PORT • MARKET ONLY';
    const roleColor = role === 'trade_station' ? 0x38e8ff : 0x60c8ff;
    const lines: Array<{ text: string; color: number }> = [];
    const trends = getTopMarketTrendsForPort(marketPorts, planet.planetId ?? planet.uuid, 3);
    for (const up of trends.highDemand) {
        const pct = Math.round((up.multiplier - 1) * 100);
        lines.push({ text: `▲ ${up.commodity}: +${pct}% demand`, color: 0x4ade80 });
    }
    for (const down of trends.oversupplied) {
        const pct = Math.round((down.multiplier - 1) * 100);
        lines.push({ text: `▼ ${down.commodity}: ${pct}% oversupply`, color: 0xfb923c });
    }
    if (lines.length === 0) {
        lines.push({ text: 'Market balanced (standard rates)', color: 0xcbd5e1 });
    }
    const stored = getPlanetHangarInventory(playerHangar, planet.planetId ?? planet.uuid);
    if (stored.length > 0) {
        const summary = stored.slice(0, 2).map(s => `${s.tons}t ${s.commodity}`).join(', ')
            + (stored.length > 2 ? ` +${stored.length - 2}` : '');
        lines.push({ text: `Hangar: ${summary}`, color: 0xfde047 });
    }
    lines.push({ text: 'Mining disabled — mine moons, belts, or comets', color: 0x94a3b8 });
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

export function computeMegaMapLayout(
    screenSize: { x: number; y: number },
    statusBarWidth = 0,
): { x: number; y: number; width: number; height: number } {
    const playableW = Math.max(320, screenSize.x - Math.max(0, statusBarWidth));
    const width = Math.max(360, Math.min(760, Math.floor(playableW - 36)));
    const height = Math.max(360, Math.min(680, Math.floor(screenSize.y - 36)));
    const x = Math.max(8, Math.floor((playableW - width) / 2));
    const y = Math.max(8, Math.floor((screenSize.y - height) / 2));
    return { x, y, width, height };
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
    readonly container = new PIXI.Container();
    readonly managed: ManagedGraphic = createGraphicHandle(this.container);
    onSelectPlanet?: (uuid: string, name: string) => void;
    onSelectShip?: (uuid: string, name: string) => void;

    private readonly backdrop = new PIXI.Graphics();
    private readonly frameGraphics = new PIXI.Graphics();
    private readonly viewportContainer = new PIXI.Container();
    private readonly viewportMask = new PIXI.Graphics();
    private readonly gridGraphics = new PIXI.Graphics();
    private readonly iconLayer = new PIXI.Container();
    private readonly overlayGraphics = new PIXI.Graphics();
    private readonly labelLayer = new PIXI.Container();

    private readonly titleText: PIXI.Text;
    private readonly sensorBadgeText: PIXI.Text;
    private readonly closeText: PIXI.Text;
    private readonly footerLeftText: PIXI.Text;
    private readonly footerRightText: PIXI.Text;
    private readonly perimeterLabel: PIXI.Text;
    private readonly inspectorContainer = new PIXI.Container();
    private readonly inspectorBg = new PIXI.Graphics();
    private readonly inspectorTitleText: PIXI.Text;
    private readonly inspectorCloseText: PIXI.Text;
    private readonly inspectorRoleText: PIXI.Text;
    private readonly inspectorDistText: PIXI.Text;
    private readonly inspectorLines: PIXI.Text[] = [];

    private starSprite?: PIXI.Sprite;
    private starLoadStarted = false;
    private planetSprites: PIXI.Sprite[] = [];
    private labelsPool: PIXI.Text[] = [];
    private hitTargets: MegaMapHitTarget[] = [];
    private selectedPlanetUuid?: string;
    private layout = { x: 0, y: 0, width: 640, height: 600 };
    private lastStatusNotice = '';
    private lastStatusNoticeUntil = 0;
    private keydownHandler?: (event: KeyboardEvent) => void;

    constructor() {
        this.container.zIndex = 960;
        this.container.visible = false;
        this.container.label = 'MegaSystemMap';

        this.backdrop.eventMode = 'static';
        this.backdrop.on('pointerdown', () => {
            this.hide();
        });

        this.frameGraphics.eventMode = 'static';
        this.frameGraphics.on('pointerdown', (event: PIXI.FederatedPointerEvent) => {
            event.stopPropagation();
            const local = event.getLocalPosition(this.viewportContainer);
            this.handleMapClick(local.x, local.y);
        });

        this.titleText = new PIXI.Text({
            text: 'SOL MEGA-SYSTEM — TACTICAL OVERVIEW',
            style: {
                fontFamily: 'Geneva, Monaco, Arial, sans-serif',
                fontSize: 12,
                fontWeight: 'bold',
                fill: 0x7dd3fc,
            },
        });
        this.titleText.anchor.set(0, 0.5);

        this.sensorBadgeText = new PIXI.Text({
            text: '',
            style: {
                fontFamily: 'Geneva, Monaco, Arial, sans-serif',
                fontSize: 10,
                fontWeight: 'bold',
                fill: 0xfbbf24,
            },
        });
        this.sensorBadgeText.anchor.set(1, 0.5);

        this.closeText = new PIXI.Text({
            text: '✕ CLOSE (M)',
            style: {
                fontFamily: 'Geneva, Monaco, Arial, sans-serif',
                fontSize: 10,
                fontWeight: 'bold',
                fill: 0xe2e8f0,
            },
        });
        this.closeText.anchor.set(1, 0.5);
        this.closeText.eventMode = 'static';
        this.closeText.cursor = 'pointer';
        this.closeText.on('pointerdown', (event: PIXI.FederatedPointerEvent) => {
            event.stopPropagation();
            this.hide();
        });

        this.footerLeftText = new PIXI.Text({
            text: '',
            style: {
                fontFamily: 'Geneva, Monaco, Arial, sans-serif',
                fontSize: 9.5,
                fill: 0xcbd5e1,
            },
        });
        this.footerLeftText.anchor.set(0, 0.5);

        this.footerRightText = new PIXI.Text({
            text: '',
            style: {
                fontFamily: 'Geneva, Monaco, Arial, sans-serif',
                fontSize: 9.5,
                fill: 0x93c5fd,
            },
        });
        this.footerRightText.anchor.set(1, 0.5);

        this.perimeterLabel = new PIXI.Text({
            text: 'OUTER PERIMETER (4,600u) — ALIEN SPACE',
            style: {
                fontFamily: 'Geneva, Monaco, Arial, sans-serif',
                fontSize: 8.5,
                fontWeight: 'bold',
                fill: 0xf59e0b,
                stroke: { color: 0x030712, width: 2 },
            },
        });
        this.perimeterLabel.anchor.set(0.5, 1);

        // Compact corner Inspector Card (hidden until a planet/station is clicked)
        this.inspectorContainer.visible = false;
        this.inspectorContainer.eventMode = 'static';
        this.inspectorContainer.on('pointerdown', (event: PIXI.FederatedPointerEvent) => {
            event.stopPropagation();
        });
        this.inspectorTitleText = new PIXI.Text({
            text: '',
            style: {
                fontFamily: 'Geneva, Monaco, Arial, sans-serif',
                fontSize: 11.5,
                fontWeight: 'bold',
                fill: 0xf8fafc,
            },
        });
        this.inspectorCloseText = new PIXI.Text({
            text: '✕',
            style: {
                fontFamily: 'Geneva, Monaco, Arial, sans-serif',
                fontSize: 10.5,
                fontWeight: 'bold',
                fill: 0x94a3b8,
            },
        });
        this.inspectorCloseText.anchor.set(1, 0);
        this.inspectorCloseText.eventMode = 'static';
        this.inspectorCloseText.cursor = 'pointer';
        this.inspectorCloseText.on('pointerdown', (event: PIXI.FederatedPointerEvent) => {
            event.stopPropagation();
            this.clearSelection();
        });
        this.inspectorRoleText = new PIXI.Text({
            text: '',
            style: {
                fontFamily: 'Geneva, Monaco, Arial, sans-serif',
                fontSize: 8.5,
                fontWeight: 'bold',
                fill: 0x60c8ff,
            },
        });
        this.inspectorDistText = new PIXI.Text({
            text: '',
            style: {
                fontFamily: 'Geneva, Monaco, Arial, sans-serif',
                fontSize: 8.5,
                fill: 0x94a3b8,
            },
        });
        this.inspectorContainer.addChild(
            this.inspectorBg,
            this.inspectorTitleText,
            this.inspectorCloseText,
            this.inspectorRoleText,
            this.inspectorDistText,
        );
        for (let i = 0; i < 6; i++) {
            const line = new PIXI.Text({
                text: '',
                style: {
                    fontFamily: 'Geneva, Monaco, Arial, sans-serif',
                    fontSize: 9,
                    fill: 0xe2e8f0,
                },
            });
            line.visible = false;
            this.inspectorLines.push(line);
            this.inspectorContainer.addChild(line);
        }

        this.viewportContainer.addChild(
            this.viewportMask,
            this.gridGraphics,
            this.iconLayer,
            this.overlayGraphics,
            this.labelLayer,
            this.perimeterLabel,
        );
        this.viewportContainer.mask = this.viewportMask;

        this.container.addChild(
            this.backdrop,
            this.frameGraphics,
            this.viewportContainer,
            this.inspectorContainer,
            this.titleText,
            this.sensorBadgeText,
            this.closeText,
            this.footerLeftText,
            this.footerRightText,
        );
    }

    get visible(): boolean {
        return this.container.visible;
    }

    show(): void {
        if (this.container.visible) return;
        this.container.visible = true;
        this.ensureStarSprite();
        this.attachEscapeListener();
    }

    hide(): void {
        if (!this.container.visible) return;
        this.container.visible = false;
        this.detachEscapeListener();
    }

    toggle(): void {
        if (this.visible) this.hide();
        else this.show();
    }

    attachTo(parent: PIXI.Container): void {
        if (!this.managed.disposed && this.container.parent !== parent) {
            parent.addChild(this.container);
        }
    }

    dispose(): void {
        this.detachEscapeListener();
        for (const sprite of this.planetSprites) {
            sprite.texture = PIXI.Texture.EMPTY;
        }
        this.planetSprites = [];
        this.starSprite = undefined;
        this.hitTargets = [];
        this.managed.dispose();
    }

    clearSelection(): void {
        this.selectedPlanetUuid = undefined;
        this.inspectorContainer.visible = false;
    }

    getSelectedPlanetUuid(): string | undefined {
        return this.selectedPlanetUuid;
    }

    private attachEscapeListener(): void {
        if (this.keydownHandler || typeof window === 'undefined') return;
        this.keydownHandler = (event: KeyboardEvent) => {
            if (event.key === 'Escape' && this.visible) {
                event.preventDefault();
                event.stopPropagation();
                if (this.selectedPlanetUuid) {
                    this.clearSelection();
                } else {
                    this.hide();
                }
            }
        };
        window.addEventListener('keydown', this.keydownHandler, true);
    }

    private detachEscapeListener(): void {
        if (this.keydownHandler && typeof window !== 'undefined') {
            window.removeEventListener('keydown', this.keydownHandler, true);
            this.keydownHandler = undefined;
        }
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
                fontSize: 9.5,
                fill: 0xe2e8f0,
                stroke: { color: 0x030712, width: 2.5 },
                align: 'center',
            },
        });
        label.anchor.set(0.5, 0);
        label.visible = false;
        this.labelLayer.addChild(label);
        this.labelsPool.push(label);
        return label;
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
        } else {
            this.onSelectShip?.(best.uuid, best.name);
            this.lastStatusNotice = `Target locked: ${best.name}`;
            this.lastStatusNoticeUntil = now + 3_000;
        }
        return best;
    }

    renderState(params: {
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
    }): void {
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
            marketPorts,
            playerHangar,
            now,
        } = params;

        const layout = computeMegaMapLayout(screenSize, statusBarWidth);
        this.layout = layout;
        const mapW = layout.width - 12;
        const mapH = layout.height - HEADER_HEIGHT - FOOTER_HEIGHT - 8;
        const mapOriginX = layout.x + 6;
        const mapOriginY = layout.y + HEADER_HEIGHT + 4;
        const cx = mapW * 0.5;
        const cy = mapH * 0.5;
        const mapRadiusPx = Math.min(mapW, mapH) * 0.46;
        const scale = mapRadiusPx / MEGA_MAP_WORLD_RADIUS;

        this.backdrop.clear();
        this.backdrop
            .rect(0, 0, Math.max(1, screenSize.x - statusBarWidth), Math.max(1, screenSize.y))
            .fill({ color: 0x02050c, alpha: 0.45 });

        this.frameGraphics.clear();
        this.frameGraphics
            .roundRect(layout.x, layout.y, layout.width, layout.height, 10)
            .fill({ color: 0x050b16, alpha: 0.94 })
            .stroke({ width: 1.5, color: 0x2a6999, alpha: 0.92 });
        // Header strip
        this.frameGraphics
            .roundRect(layout.x + 2, layout.y + 2, layout.width - 4, HEADER_HEIGHT - 2, 8)
            .fill({ color: 0x0d2138, alpha: 0.96 });
        // Footer strip
        this.frameGraphics
            .roundRect(
                layout.x + 2,
                layout.y + layout.height - FOOTER_HEIGHT,
                layout.width - 4,
                FOOTER_HEIGHT - 2,
                8,
            )
            .fill({ color: 0x0a192b, alpha: 0.96 });

        this.viewportContainer.position.set(mapOriginX, mapOriginY);
        this.viewportMask.clear();
        this.viewportMask.rect(0, 0, mapW, mapH).fill(0xffffff);

        this.titleText.position.set(layout.x + 14, layout.y + HEADER_HEIGHT * 0.5);
        this.closeText.position.set(layout.x + layout.width - 12, layout.y + HEADER_HEIGHT * 0.5);
        this.sensorBadgeText.position.set(layout.x + layout.width - 102, layout.y + HEADER_HEIGHT * 0.5);

        if (sensor.fullSystem) {
            const badge = sensor.source === 'outfit'
                ? 'DEEP-SPACE SCANNER ONLINE'
                : 'CAPITAL SENSOR SUITE ONLINE';
            if (this.sensorBadgeText.text !== badge) this.sensorBadgeText.text = badge;
            if (this.sensorBadgeText.style.fill !== 0x38f2ff) this.sensorBadgeText.style.fill = 0x38f2ff;
        } else {
            const badge = `LOCAL SENSORS (${Math.round(sensor.range)}u)`;
            if (this.sensorBadgeText.text !== badge) this.sensorBadgeText.text = badge;
            if (this.sensorBadgeText.style.fill !== 0xfbbf24) this.sensorBadgeText.style.fill = 0xfbbf24;
        }

        // Draw orbital reference rings, crosshairs, and outer perimeter ring
        this.gridGraphics.clear();
        for (const ringWorld of [1_500, 3_000]) {
            this.gridGraphics
                .circle(cx, cy, ringWorld * scale)
                .stroke({ width: 1, color: 0x17395c, alpha: 0.55 });
        }
        const safePx = MEGA_SAFE_RADIUS * scale;
        const playerDist = Math.hypot(playerPos.x, playerPos.y);
        const outsideSafe = playerDist >= MEGA_SAFE_RADIUS;
        const perimeterColor = outsideSafe ? 0xff453a : 0xd97706;
        this.gridGraphics
            .circle(cx, cy, safePx)
            .stroke({ width: 1.8, color: perimeterColor, alpha: outsideSafe ? 0.92 : 0.72 });

        this.gridGraphics
            .moveTo(cx - mapRadiusPx, cy)
            .lineTo(cx + mapRadiusPx, cy)
            .stroke({ width: 1, color: 0x13304f, alpha: 0.4 });
        this.gridGraphics
            .moveTo(cx, cy - mapRadiusPx)
            .lineTo(cx, cy + mapRadiusPx)
            .stroke({ width: 1, color: 0x13304f, alpha: 0.4 });

        this.perimeterLabel.position.set(cx, Math.max(14, cy - safePx - 4));
        if (this.perimeterLabel.style.fill !== perimeterColor) {
            this.perimeterLabel.style.fill = perimeterColor;
        }

        this.overlayGraphics.clear();
        this.hitTargets = [];

        // Soft central star glow + miniature blazing Sun sprite (no hard orange border!)
        this.overlayGraphics.circle(cx, cy, 26).fill({ color: 0xff8c1a, alpha: 0.14 });
        this.overlayGraphics.circle(cx, cy, 16).fill({ color: 0xffc857, alpha: 0.24 });
        if (this.starSprite) {
            this.starSprite.visible = true;
            this.starSprite.position.set(cx, cy);
            const maxDim = Math.max(1, this.starSprite.texture.width, this.starSprite.texture.height);
            this.starSprite.scale.set(46 / maxDim);
        } else {
            this.overlayGraphics.circle(cx, cy, 13).fill({ color: 0xff981a, alpha: 0.92 });
            this.overlayGraphics.circle(cx, cy, 7).fill({ color: 0xfff5c0, alpha: 1 });
        }

        const targetBlink = isRadarTargetBlinkOn(now);
        let spriteIdx = 0;
        let labelIdx = 0;

        // Planets and Space Stations with proportionally scaled live miniature sprites
        for (let i = 0; i < planets.length; i++) {
            const planet = planets[i]!;
            const px = cx + planet.pos.x * scale;
            const py = cy + planet.pos.y * scale;
            const isNav = planet.uuid === navTargetUuid || planet.uuid === targetUuid;
            const accent = planet.isStation
                ? 0x38e8ff
                : planet.isInhabited
                    ? 0x60c8ff
                    : 0xf59e0b;
            const tex = planet.texture;
            const hasTex = Boolean(tex && tex !== PIXI.Texture.EMPTY && tex.width > 1 && tex.height > 1);
            let iconRadius = planet.isStation ? 6.5 : 8;

            if (hasTex && tex) {
                const sprite = this.getPlanetSprite(spriteIdx++);
                if (sprite.texture !== tex) sprite.texture = tex;
                const maxDim = Math.max(1, tex.width, tex.height);
                const isDwarf = isMegaDwarfPlanetId(planet.planetId);
                const iconSize = computeMapPlanetIconSize(maxDim, 19, 7.5, 28, planet.isStation, isDwarf);
                iconRadius = iconSize * 0.5;
                sprite.scale.set(iconSize / maxDim);
                sprite.position.set(px, py);
                sprite.visible = true;

                if (isNav && targetBlink) {
                    this.overlayGraphics.circle(px, py, iconRadius + 2.5).stroke({ width: 2.2, color: 0xffea00, alpha: 1 });
                } else {
                    this.overlayGraphics.circle(px, py, iconRadius + 1.6).stroke({ width: 1.15, color: accent, alpha: 0.8 });
                }
            } else {
                if (planet.isStation) {
                    this.overlayGraphics
                        .poly([px, py - iconRadius, px + iconRadius, py, px, py + iconRadius, px - iconRadius, py])
                        .fill({ color: isNav && targetBlink ? 0xffffff : accent, alpha: 0.95 });
                } else {
                    this.overlayGraphics
                        .circle(px, py, iconRadius)
                        .fill({ color: isNav && targetBlink ? 0xffffff : accent, alpha: 0.95 });
                }
                if (isNav && targetBlink) {
                    this.overlayGraphics.circle(px, py, iconRadius + 3.5).stroke({ width: 2, color: 0xffea00, alpha: 1 });
                }
            }

            const tag = planet.isStation ? ' (+25%)' : (!planet.isInhabited ? ' [MINE]' : '');
            const label = this.getLabel(labelIdx++);
            const labelText = `${planet.name}${tag}`;
            if (label.text !== labelText) label.text = labelText;
            const labelFill = isNav
                ? 0xfff3a0
                : planet.isStation
                    ? 0x99f6ff
                    : planet.isInhabited
                        ? 0xe0f2fe
                        : 0xfde68a;
            if (label.style.fill !== labelFill) label.style.fill = labelFill;
            label.position.set(px, py + iconRadius + 3.5);
            label.visible = true;

            this.hitTargets.push({
                kind: 'planet',
                uuid: planet.uuid,
                name: planet.name,
                x: px,
                y: py,
                hitRadius: Math.max(18, iconRadius + 8),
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
                .fill({ color: 0x38bdf8, alpha: 0.05 })
                .stroke({ width: 1.2, color: 0x38bdf8, alpha: 0.48 });
        }

        // Live ships (filtered by sensor suite)
        const visibleShips = filterMegaMapShipsBySensors(playerPos, ships, sensor);
        for (let i = 0; i < visibleShips.length; i++) {
            const ship = visibleShips[i]!;
            const sx = cx + ship.pos.x * scale;
            const sy = cy + ship.pos.y * scale;
            if (sx < 6 || sx > mapW - 6 || sy < 6 || sy > mapH - 6) continue;

            const isTarget = ship.uuid === targetUuid;
            if (ship.isAlienGuardian) {
                this.overlayGraphics
                    .poly([sx, sy - 6, sx + 5.5, sy + 4.5, sx - 5.5, sy + 4.5])
                    .fill({ color: isTarget && targetBlink ? 0xffffff : 0xff3b3b, alpha: 0.96 });
            } else if (ship.isPlayer) {
                this.overlayGraphics
                    .poly([sx, sy - 5.5, sx + 5.5, sy, sx, sy + 5.5, sx - 5.5, sy])
                    .fill({ color: isTarget && targetBlink ? 0xffffff : 0x00f5ff, alpha: 1 });
                if (ship.label) {
                    const pLabel = this.getLabel(labelIdx++);
                    if (pLabel.text !== ship.label) pLabel.text = ship.label;
                    if (pLabel.style.fill !== 0x67e8f9) pLabel.style.fill = 0x67e8f9;
                    pLabel.position.set(sx, sy + 7);
                    pLabel.visible = true;
                }
            } else {
                const radius = ship.tier >= 5 ? 4.4 : ship.tier >= 3 ? 3.4 : 2.5;
                const fill = ship.isHostile
                    ? 0xff453a
                    : ship.isEscort
                        ? 0x4ade80
                        : ship.tier >= 4
                            ? 0xfb923c
                            : 0x94a3b8;
                this.overlayGraphics
                    .circle(sx, sy, isTarget && targetBlink ? radius + 1.5 : radius)
                    .fill({ color: isTarget && targetBlink ? 0xffffff : fill, alpha: 0.92 });
            }

            if (isTarget && targetBlink) {
                this.overlayGraphics
                    .rect(sx - 7, sy - 7, 14, 14)
                    .stroke({ width: 1.5, color: 0xffea00 });
            }

            this.hitTargets.push({
                kind: 'ship',
                uuid: ship.uuid,
                name: ship.label || (ship.isAlienGuardian ? 'Alien Guardian' : 'Contact'),
                x: sx,
                y: sy,
                hitRadius: 12,
            });
        }
        for (let i = labelIdx; i < this.labelsPool.length; i++) {
            this.labelsPool[i]!.visible = false;
        }

        // Player directional chevron on top
        const fwdX = Math.sin(playerRotation);
        const fwdY = -Math.cos(playerRotation);
        const rightX = Math.cos(playerRotation);
        const rightY = Math.sin(playerRotation);
        this.overlayGraphics
            .poly([
                pScreenX + fwdX * 8,
                pScreenY + fwdY * 8,
                pScreenX - fwdX * 5 - rightX * 5,
                pScreenY - fwdY * 5 - rightY * 5,
                pScreenX - fwdX * 1.5,
                pScreenY - fwdY * 1.5,
                pScreenX - fwdX * 5 + rightX * 5,
                pScreenY - fwdY * 5 + rightY * 5,
            ])
            .fill(0xffffff);

        // Footer status & upgrade guidance
        const distLabel = `Star dist: ${Math.round(playerDist).toLocaleString()}u  •  Contacts: ${visibleShips.length}`;
        const leftText = now < this.lastStatusNoticeUntil && this.lastStatusNotice
            ? `${this.lastStatusNotice}  •  ${distLabel}`
            : distLabel;
        if (this.footerLeftText.text !== leftText) this.footerLeftText.text = leftText;
        this.footerLeftText.position.set(layout.x + 14, layout.y + layout.height - FOOTER_HEIGHT * 0.5);

        // Active icy comets (filtered by sensor suite) with crisp streaking cyan tail ticks
        const visibleComets = filterMegaMapShipsBySensors(playerPos, comets, sensor);
        for (let i = 0; i < visibleComets.length; i++) {
            const comet = visibleComets[i]!;
            const kx = cx + comet.pos.x * scale;
            const ky = cy + comet.pos.y * scale;
            if (kx < 6 || kx > mapW - 6 || ky < 6 || ky > mapH - 6) continue;
            const spd = Math.hypot(comet.vel.x, comet.vel.y);
            const bx = spd > 1 ? -comet.vel.x / spd : -1;
            const by = spd > 1 ? -comet.vel.y / spd : 0;
            this.overlayGraphics
                .moveTo(kx, ky)
                .lineTo(kx + bx * 14, ky + by * 14)
                .stroke({ width: 2, color: 0x38bdf8, alpha: 0.72 });
            this.overlayGraphics
                .circle(kx, ky, 3)
                .fill({ color: 0xe0f2fe, alpha: 0.96 });
        }

        // Compact Corner Inspector Card when a planet/station is selected
        const selectedPlanet = this.selectedPlanetUuid
            ? planets.find(p => p.uuid === this.selectedPlanetUuid)
            : undefined;
        if (selectedPlanet) {
            const summary = buildPlanetInspectorSummary({
                planet: selectedPlanet,
                playerPos,
                marketPorts,
                playerHangar,
            });
            const cardW = Math.min(250, Math.max(200, Math.floor(layout.width * 0.36)));
            const cardH = 54 + summary.lines.length * 14;
            const cardX = layout.x + 14;
            const cardY = layout.y + HEADER_HEIGHT + 12;

            this.inspectorContainer.position.set(cardX, cardY);
            this.inspectorBg.clear();
            this.inspectorBg
                .roundRect(0, 0, cardW, cardH, 7)
                .fill({ color: 0x071224, alpha: 0.95 })
                .stroke({ width: 1.25, color: summary.roleColor, alpha: 0.9 });

            if (this.inspectorTitleText.text !== summary.title) {
                this.inspectorTitleText.text = summary.title;
            }
            this.inspectorTitleText.position.set(10, 8);
            this.inspectorCloseText.position.set(cardW - 8, 8);

            if (this.inspectorRoleText.text !== summary.roleLabel) {
                this.inspectorRoleText.text = summary.roleLabel;
            }
            if (this.inspectorRoleText.style.fill !== summary.roleColor) {
                this.inspectorRoleText.style.fill = summary.roleColor;
            }
            this.inspectorRoleText.position.set(10, 24);

            if (this.inspectorDistText.text !== summary.distanceText) {
                this.inspectorDistText.text = summary.distanceText;
            }
            this.inspectorDistText.position.set(10, 36);

            for (let i = 0; i < this.inspectorLines.length; i++) {
                const lineEl = this.inspectorLines[i]!;
                const entry = summary.lines[i];
                if (!entry) {
                    lineEl.visible = false;
                    continue;
                }
                if (lineEl.text !== entry.text) lineEl.text = entry.text;
                if (lineEl.style.fill !== entry.color) lineEl.style.fill = entry.color;
                lineEl.position.set(10, 50 + i * 14);
                lineEl.visible = true;
            }
            this.inspectorContainer.visible = true;
        } else {
            this.inspectorContainer.visible = false;
        }

        const rightText = sensor.fullSystem
            ? 'Click world to inspect & lock Nav • Click ship to target'
            : 'Buy Deep-Space Scanner (Upgrades → Systems) or T4+ ship for full map tracking';
        if (this.footerRightText.text !== rightText) this.footerRightText.text = rightText;
        this.footerRightText.position.set(
            layout.x + layout.width - 14,
            layout.y + layout.height - FOOTER_HEIGHT * 0.5,
        );
    }

    getLayout() {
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

export const MegaSystemMapControlSystem = new System({
    name: 'MegaSystemMapControlSystem',
    events: [EcsControlEvent],
    args: [
        EcsControlEvent,
        MegaSystemMapResource,
        PlayerShipSelector,
        Optional(PlayerStateComponent),
        Optional(RealmModeResource),
    ] as const,
    step(controlEvents, megaMap, _playerShip, playerState, realmMode) {
        const inMega = isFfaMegaRealmMode(realmMode)
            || Boolean(playerState && isFfaMegaMode(playerState));
        if (!inMega) {
            if (megaMap.visible) megaMap.hide();
            return;
        }
        for (const event of controlEvents) {
            if (event.action === 'map' && event.state === 'start') {
                megaMap.toggle();
                break;
            }
        }
    },
});

const lastMegaMapDrawAt = new WeakMap<MegaSystemMap, number>();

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
        ships,
        allPlanets,
        allAsteroids,
        worldStates,
    ) {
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
