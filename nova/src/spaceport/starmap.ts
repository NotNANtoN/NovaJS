import { NebulaData } from "novadatainterface/NebulaData";
import { PlanetData } from "novadatainterface/PlanetData";
import { SystemData } from "novadatainterface/SystemData";
import { GovtData } from "novadatainterface/GovtData";
import * as PIXI from 'pixi.js';
import { Observable } from "rxjs";
import { GameData } from "../client/gamedata/GameData";
import { ControlEvent } from "../nova_plugin/controls_plugin";
import { bareResourceId, resourceId } from "../common/resource_id";
import { Button } from "./button";
import { Menu } from "./menu";
import { MenuControls } from "./menu_controls";
import { formatGameDate } from "../nova_plugin/player_state";
import { shortestRoutes } from "./route_planning";
import {
    MAP_WELL,
    mapWellOrigin,
    STARMAP_LAYOUT,
} from "./starmap_layout";
import { createGraphicHandle, ManagedGraphic } from "../display/managed_graphic";
import {
    consumeInitialCenter,
    MissionMarkerType,
    StarmapPlayerState,
    StarmapViewState,
    systemMarkerStyle,
} from "./starmap_state";
import type { ActiveMission } from "../nova_plugin/player_state";
import {
    starmapPanelData,
    starmapPanelText,
    STARMAP_LEGEND,
} from './starmap_content';
import {
    clampMapScale,
    MAP_SCALE_DEFAULT,
    mapScaleForWheel,
    zoomedMapPosition,
} from './starmap_zoom';
import {
    computeTerritoryField,
    TerritoryField,
    TerritoryPoint,
} from "./territory_field";
import { isSystemVisible, variantIndexFor } from "../nova_plugin/system_variants";
import {
    applyConquestPocketSystems,
    ConquestSectorOwner,
} from "../nova_plugin/conquest_config";
import type { StarmapConquestSector } from "./starmap_state";
import { domModalManager } from "../ui/dom_modal_manager";

let nextStarmapModalId = 1;

export { shortestRoute, shortestRoutes } from "./route_planning";


const GREY = 0x666666;
/** Keeps the political overlay readable without hiding links or markers. */
const TERRITORY_ALPHA = 0.55;
const BLUE = 0x0000BB;
const SYSTEM_TEXT = new PIXI.TextStyle({
    fontFamily: 'Geneva',
    fontSize: 10,
    align: 'left',
    fill: 0xffffff,
});
const STARMAP_HEADING = new PIXI.TextStyle({
    fontFamily: 'Geneva',
    fontSize: 12,
    align: 'left',
    fill: 0xffffff,
});
const STARMAP_BODY = new PIXI.TextStyle({
    fontFamily: 'Geneva',
    fontSize: 10,
    align: 'left',
    fill: 0xffffff,
    wordWrap: true,
});
const STARMAP_BOTTOM = new PIXI.TextStyle({
    fontFamily: 'Geneva',
    fontSize: 10,
    align: 'left',
    fill: 0xffffff,
    wordWrap: true,
});
const STARMAP_DATE = new PIXI.TextStyle({
    fontFamily: 'Geneva',
    fontSize: 10,
    align: 'right',
    fill: 0xffffff,
});

function addMaskedText(
    owner: PIXI.Container,
    region: { x: number; y: number; width: number; height: number },
    style: PIXI.TextStyle,
): PIXI.Text {
    const text = new PIXI.Text({ text: '', style });
    text.position.set(region.x, region.y);
    text.style.wordWrapWidth = region.width;
    const mask = new PIXI.Graphics();
    mask.rect(region.x, region.y, region.width, region.height).fill(0xffffff);
    text.mask = mask;
    owner.addChild(mask, text);
    return text;
}

/**
 * Filters territory points down to currently live system variants so changing
 * mission bits immediately swaps political borders on the galaxy map.
 */
export function filterLiveTerritoryPoints(
    points: readonly TerritoryPoint[],
    systems: ReadonlyMap<string, SystemData>,
    missionBits?: ReadonlySet<number> | readonly boolean[],
): TerritoryPoint[] {
    if (points.length === 0) {
        return [];
    }
    const index = variantIndexFor(systems);
    return points.filter(point =>
        !point.systemId || index.isLive(point.systemId, missionBits),
    );
}

export function resolveActiveSystem(
    systemIdOrSystem: string | SystemData | undefined,
    systems: readonly SystemData[] | ReadonlyMap<string, SystemData>,
    missionBits?: ReadonlySet<number> | readonly boolean[],
): SystemData | undefined {
    if (!systemIdOrSystem) return undefined;
    const sysMap = systems instanceof Map
        ? systems
        : new Map((systems as readonly SystemData[]).map(s => [s.id, s]));
    const target = typeof systemIdOrSystem === 'string'
        ? sysMap.get(systemIdOrSystem)
        : systemIdOrSystem;
    if (!target) return undefined;
    // One rule for the whole game (see system_variants.ts), so the map never
    // plots a route to a copy that jumps, landings or missions disagree with.
    const live = variantIndexFor(sysMap).visibleVariant(target.id, missionBits);
    return sysMap.get(live) ?? target;
}

export function resolveActiveSystemId(
    systemId: string | undefined,
    systems: readonly SystemData[] | ReadonlyMap<string, SystemData>,
    missionBits?: ReadonlySet<number> | readonly boolean[],
): string | undefined {
    return resolveActiveSystem(systemId, systems, missionBits)?.id ?? systemId;
}

function buildSystemLookupIndex(systems: readonly SystemData[]) {
    const planetToSystem = new Map<string, string>();
    const systemIds = new Set<string>();
    const bareSystemIds = new Map<string, string>();
    for (const sys of systems) {
        systemIds.add(sys.id);
        bareSystemIds.set(bareResourceId(sys.id), sys.id);
        for (const planetId of sys.planets ?? []) {
            planetToSystem.set(planetId, sys.id);
            planetToSystem.set(bareResourceId(planetId), sys.id);
        }
    }
    return { planetToSystem, systemIds, bareSystemIds };
}

export function resolveMissionTargetSystem(
    mission: ActiveMission,
    planetToSystem: ReadonlyMap<string, string>,
    systemIds: ReadonlySet<string>,
    bareSystemIds: ReadonlyMap<string, string>,
): string | undefined {
    const resolveTarget = (
        id: string | undefined,
        preferSystem: boolean,
    ): string | undefined => {
        if (!id || id === '*') return undefined;
        const bare = bareResourceId(id);
        const byPlanet = planetToSystem.get(id) ?? planetToSystem.get(bare);
        const bySystem = systemIds.has(id) ? id : bareSystemIds.get(bare);
        return preferSystem ? (bySystem ?? byPlanet) : (byPlanet ?? bySystem);
    };

    // In EV Nova, missions target planets (spöbs) first because planet and system IDs overlap numerically.
    return (!mission.travelVisited ? resolveTarget(mission.travelDestination, false) : undefined)
        ?? resolveTarget(mission.returnDestination, false)
        ?? resolveTarget(mission.destination, false)
        ?? resolveTarget(mission.shipSystem, true);
}

export function getMissionDestinationMarkers(
    activeMissions: readonly ActiveMission[] | undefined,
    systems: readonly SystemData[],
    missionBits?: ReadonlySet<number> | readonly boolean[],
): Map<string, MissionMarkerType> {
    const markers = new Map<string, MissionMarkerType>();
    if (!activeMissions || activeMissions.length === 0) {
        return markers;
    }

    const { planetToSystem, systemIds, bareSystemIds } = buildSystemLookupIndex(systems);

    for (const mission of activeMissions) {
        if (mission.state !== 'active') {
            continue;
        }
        let targetSystem = resolveMissionTargetSystem(
            mission, planetToSystem, systemIds, bareSystemIds);

        if (!targetSystem) {
            continue;
        }

        targetSystem = resolveActiveSystemId(targetSystem, systems, missionBits) ?? targetSystem;

        const isPassenger = mission.cargo?.type === 1001
            || mission.missionData?.cargoType === 1001
            || String(mission.missionData?.cargo).toLowerCase().includes('passenger');
        const isCargo = !isPassenger && (
            Boolean(mission.cargo)
            || (mission.missionData?.cargoType !== undefined && mission.missionData?.cargoType >= 0)
        );
        const markerType: MissionMarkerType = isPassenger
            ? 'passenger'
            : (isCargo ? 'cargo' : 'storyline');

        const existing = markers.get(targetSystem);
        if (!existing
            || markerType === 'storyline'
            || (markerType === 'cargo' && existing === 'passenger')) {
            markers.set(targetSystem, markerType);
        }
    }

    return markers;
}

export function getSystemMissionDetails(
    systemId: string,
    activeMissions: readonly ActiveMission[] | undefined,
    systems: readonly SystemData[],
    missionBits?: ReadonlySet<number> | readonly boolean[],
): string[] {
    const details: string[] = [];
    if (!activeMissions || activeMissions.length === 0) {
        return details;
    }

    const activeSystemId = resolveActiveSystemId(systemId, systems, missionBits) ?? systemId;
    const { planetToSystem, systemIds, bareSystemIds } = buildSystemLookupIndex(systems);

    for (const mission of activeMissions) {
        if (mission.state !== 'active') continue;
        let targetSystem = resolveMissionTargetSystem(
            mission, planetToSystem, systemIds, bareSystemIds);

        if (!targetSystem) continue;
        targetSystem = resolveActiveSystemId(targetSystem, systems, missionBits) ?? targetSystem;

        if (targetSystem !== activeSystemId) continue;

        const isPassenger = mission.cargo?.type === 1001
            || mission.missionData?.cargoType === 1001
            || String(mission.missionData?.cargo).toLowerCase().includes('passenger');
        const isCargo = !isPassenger && (
            Boolean(mission.cargo)
            || (mission.missionData?.cargoType !== undefined && mission.missionData?.cargoType >= 0)
        );

        const icon = isPassenger ? '◆ [Passenger]' : (isCargo ? '▼ [Cargo]' : '▲ [Priority]');
        const title = mission.missionData?.title || mission.missionData?.name || `Mission #${mission.missionId}`;
        const pay = mission.missionData?.payVal ? ` (${mission.missionData.payVal.toLocaleString()} cr)` : '';
        const cargo = isCargo && mission.cargo?.quantity ? ` - ${mission.cargo.quantity}t cargo` : '';
        details.push(`${icon} ${title}${pay}${cargo}`);
    }

    return details;
}

export interface StarmapPlayerMarker {
    name: string;
    systemId: string;
    kind?: 'coords' | 'sos' | 'normal';
}

function drawSystem(
    system: SystemData,
    graphics: PIXI.Graphics,
    scale: number,
    currentSystem: string,
    missionMarker?: MissionMarkerType,
    playerMarkers?: readonly StarmapPlayerMarker[],
) {
    // Use blue if the system has a planet. Otherwise, grey.
    // TODO: Check if the planet is inhabited.
    const inhabited = system.planets.length > 0;
    const outColor = inhabited ? BLUE : GREY;
    const inColor = inhabited ? 0x000044 : 0x000000;
    const marker = systemMarkerStyle(system.id, currentSystem);
    if (marker.current) {
        graphics.circle(0, 0, 4.5 * scale).stroke({
            width: marker.ringWidth ?? 2,
            color: marker.ringColor ?? 0xffffff,
            cap: 'round',
            join: 'round',
        });
    }
    graphics.circle(0, 0, 2.7 * scale).fill(outColor);
    graphics.circle(0, 0, 1.8 * scale).fill(inColor);

    if (playerMarkers && playerMarkers.length > 0) {
        const hasSos = playerMarkers.some(p => p.kind === 'sos');
        const markerColor = hasSos ? 0xff4400 : 0x28ffaa;
        // Draw player chevron / beacon symbol on top right of the system circle
        graphics.moveTo(5 * scale, -5 * scale);
        graphics.lineTo(8.5 * scale, -8.5 * scale);
        graphics.lineTo(8.5 * scale, -2.5 * scale);
        graphics.closePath();
        graphics.fill({ color: markerColor, alpha: 0.95 }).stroke({ width: 1.2, color: markerColor, cap: 'round', join: 'round' });
    }

    if (missionMarker) {
        const markerColor = missionMarker === 'passenger'
            ? 0x00d4ff   // Cyan / Sky Blue for passengers
            : (missionMarker === 'cargo'
                ? 0xffaa00 // Amber Orange for cargo / delivery
                : 0xff2222); // Vivid Red for storyline / special
        if (missionMarker === 'passenger') {
            // Diamond for passenger
            graphics.moveTo(0, -9.5 * scale);
            graphics.lineTo(3.5 * scale, -6.5 * scale);
            graphics.lineTo(0, -3.5 * scale);
            graphics.lineTo(-3.5 * scale, -6.5 * scale);
            graphics.closePath();
        } else if (missionMarker === 'cargo') {
            // Downward pointing triangle for cargo delivery
            graphics.moveTo(0, -3.8 * scale);
            graphics.lineTo(-4 * scale, -9.2 * scale);
            graphics.lineTo(4 * scale, -9.2 * scale);
            graphics.closePath();
        } else {
            // Sharp chevron / inverted triangle for main storyline
            graphics.moveTo(0, -3.2 * scale);
            graphics.lineTo(-4.5 * scale, -9.8 * scale);
            graphics.lineTo(0, -7.5 * scale);
            graphics.lineTo(4.5 * scale, -9.8 * scale);
            graphics.closePath();
        }
        graphics.fill({ color: markerColor, alpha: 0.95 }).stroke({ width: 1.2, color: markerColor, cap: 'round', join: 'round' });
    }
}

function normalizeKnownSystems(
    exploredSystems: readonly string[] | undefined,
    currentSystem: string,
): Set<string> | undefined {
    if (!exploredSystems || exploredSystems.length === 0) {
        return;
    }
    const known = new Set(exploredSystems);
    known.add(currentSystem);
    return known;
}

function sameSystemSet(
    first: Set<string> | undefined,
    second: Set<string> | undefined,
): boolean {
    if (first?.size !== second?.size) {
        return false;
    }
    if (!first || !second) {
        return true;
    }
    return [...first].every(system => second.has(system));
}

/**
 * Retail stores three pre-scaled copies of each nebula's artwork. Pick the
 * one closest to the map's current scale so the background is not visibly
 * resampled.
 */
export function nebulaImageForScale(
    images: NebulaData['images'], scale: number,
): string | null {
    if (scale > 0.75) {
        return images.zoom100 ?? images.zoom50 ?? images.zoom25;
    }
    if (scale > 0.375) {
        return images.zoom50 ?? images.zoom100 ?? images.zoom25;
    }
    return images.zoom25 ?? images.zoom50 ?? images.zoom100;
}

export class SystemGraph {
    readonly container = new PIXI.Container();
    private readonly nebulaContainer = new PIXI.Container();
    private readonly nebulaSprites: [NebulaData, PIXI.Sprite][] = [];
    private readonly territoryContainer = new PIXI.Container();
    private territoryField?: TerritoryField;
    private territorySprite?: PIXI.Sprite;
    private territoryPoints: TerritoryPoint[] = [];
    private readonly graphics: PIXI.Graphics;
    private readonly baseSystems: Map<string, SystemData>;
    private systems: Map<string, SystemData>;
    private gameMode?: 'story' | 'ffa' | 'ffa_mega' | 'conquest';
    private links: [SystemData, SystemData][];
    private scale = 1;
    private dragData?: {
        offset: PIXI.Point,
    };
    private dragMoved = false;
    private dragStartPos = { x: 0, y: 0 };
    private wrappedRoute: string[] = [];
    private routes: Map<string, string[]>;
    private knownSystems?: Set<string>;
    private missionBits?: ReadonlySet<number> | readonly boolean[];
    private systemCircles: Map<string, [PIXI.Container, PIXI.Graphics]>;
    private mapContainer: PIXI.Container;
    private maskedContainer: PIXI.Container;
    private missionMarkers = new Map<string, MissionMarkerType>();
    private wheelBound = false;

    constructor(
        systems: SystemData[],
        private currentSystem: string,
        exploredSystems?: readonly string[],
        private readonly onSystemSelected: (systemId: string) => void = () => {},
        private readonly isVisible: () => boolean = () => true,
        private size = MAP_WELL.size,
        missionBits?: ReadonlySet<number> | readonly boolean[]) {
        this.missionBits = missionBits;
        this.baseSystems = new Map(systems.map(s => [s.id, s]));
        this.systems = new Map(this.baseSystems);
        this.knownSystems = normalizeKnownSystems(
            exploredSystems, this.currentSystem);
        this.routes = this.computeShortestPaths();

        this.graphics = new PIXI.Graphics();

        this.container.eventMode = 'static';
        this.container.hitArea = new PIXI.Rectangle(
            0, 0, size.x, size.y);
        const onDragStart = this.onDragStart.bind(this);
        const onDragMove = this.onDragMove.bind(this);
        const onDragEnd = this.onDragEnd.bind(this);
        this.container.on('pointerdown', onDragStart)
            .on('pointerup', onDragEnd)
            .on('pointerupoutside', onDragEnd)
            .on('pointermove', onDragMove);

        this.mapContainer = new PIXI.Container();
        // Nebulae are background artwork, so they go under the territory
        // shading, the links, the route and the system markers.
        this.mapContainer.addChild(this.nebulaContainer);
        // Government territory is background shading, so it goes under the
        // links, the route and the system markers.
        this.mapContainer.addChild(this.territoryContainer);
        this.mapContainer.addChild(this.graphics);

        this.maskedContainer = new PIXI.Container();
        const mask = new PIXI.Graphics();
        mask.rect(0, 0, size.x, size.y).fill(0xff0000);
        this.maskedContainer.mask = mask;
        this.container.addChild(mask);

        this.maskedContainer.addChild(this.mapContainer);
        this.container.addChild(this.maskedContainer);

        this.links = [...this.getUniqueLinks()];

        this.systemCircles = new Map(systems.map(s => {
            const graphics = new PIXI.Graphics();
            drawSystem(s, graphics, this.scale, this.currentSystem);
            const container = new PIXI.Container();
            const circleContainer = new PIXI.Container();
            container.addChild(circleContainer);
            circleContainer.eventMode = 'static';
            circleContainer.cursor = 'pointer';
            circleContainer.hitArea = new PIXI.Circle(0, 0, Math.max(14, 4.5 * this.scale + 5));

            const onSelect = (e: PIXI.FederatedPointerEvent) => {
                if (this.dragMoved) return;
                e.stopPropagation();
                this.onClickSystem(s.id);
            };

            circleContainer.on('pointertap', onSelect);
            circleContainer.addChild(graphics);

            const nameText = new PIXI.Text({ text: s.name, style: SYSTEM_TEXT });
            nameText.position.x = 10;
            nameText.anchor.y = 0.5;
            nameText.eventMode = 'static';
            nameText.cursor = 'pointer';
            nameText.on('pointertap', onSelect);
            container.addChild(nameText);

            this.mapContainer.addChild(container);
            return [s.id, [container, graphics]];
        }));

        this.draw();
    }

    getAllSystems(): SystemData[] {
        return [...this.systems.values()];
    }

    center() {
        const system = this.systems.get(this.currentSystem);
        if (system) {
            const pos = this.scalePos(system.position);
            this.mapContainer.position.set(
                this.size.x / 2 - pos[0],
                this.size.y / 2 - pos[1]
            );
            this.updateTransform();
        }
    }

    set route(route: string[]) {
        this.wrappedRoute = route;
        this.draw();
    }

    setCurrentSystem(currentSystem: string, redraw = true) {
        if (this.currentSystem === currentSystem) {
            return;
        }
        this.currentSystem = currentSystem;
        this.routes = this.computeShortestPaths();
        if (redraw) {
            this.draw();
        }
    }

    setMissionBits(missionBits?: ReadonlySet<number> | readonly boolean[], redraw = true) {
        this.missionBits = missionBits;
        this.routes = this.computeShortestPaths();
        if (this.activeMissions) {
            this.missionMarkers = getMissionDestinationMarkers(
                this.activeMissions,
                [...this.systems.values()],
                this.missionBits,
            );
        }
        if (this.territoryPoints.length > 0) {
            this.rebuildTerritory(false);
        }
        if (redraw) {
            this.draw();
        }
    }

    setKnownSystems(exploredSystems?: readonly string[], redraw = true) {
        const knownSystems = normalizeKnownSystems(
            exploredSystems, this.currentSystem);
        if (sameSystemSet(this.knownSystems, knownSystems)) {
            return;
        }
        this.knownSystems = knownSystems;
        this.routes = this.computeShortestPaths();
        if (this.territoryPoints.length > 0) {
            this.rebuildTerritory();
        }
        if (redraw) {
            this.draw();
        }
    }

    private playerMarkers = new Map<string, StarmapPlayerMarker[]>();

    setPlayerMarkers(markers: readonly StarmapPlayerMarker[] | undefined, redraw = true) {
        const bySystem = new Map<string, StarmapPlayerMarker[]>();
        for (const m of markers ?? []) {
            let list = bySystem.get(m.systemId);
            if (!list) {
                list = [];
                bySystem.set(m.systemId, list);
            }
            list.push(m);
        }
        this.playerMarkers = bySystem;
        if (redraw) {
            this.draw();
        }
    }

    private activeMissions?: readonly ActiveMission[];

    setMissionMarkers(
        activeMissions?: readonly ActiveMission[],
        redraw = true,
    ) {
        this.activeMissions = activeMissions;
        this.missionMarkers = getMissionDestinationMarkers(
            activeMissions,
            [...this.systems.values()],
            this.missionBits,
        );
        if (redraw) {
            this.draw();
        }
    }

    private conquestSectors?: readonly StarmapConquestSector[];

    private buildConquestTerritoryPoints(): TerritoryPoint[] {
        const ownerBySystem = new Map<string, ConquestSectorOwner>();
        for (const s of this.conquestSectors ?? []) {
            ownerBySystem.set(s.systemId, s.owner);
        }
        const points: TerritoryPoint[] = [];
        for (const sys of this.systems.values()) {
            const owner = ownerBySystem.get(sys.id)
                ?? (sys.government === 128
                    ? 'federation'
                    : sys.government === 129
                        ? 'auroran'
                        : 'neutral');
            const color = owner === 'federation'
                ? 0x2563eb
                : owner === 'auroran'
                    ? 0xdc2626
                    : 0xd97706;
            points.push({
                x: sys.position[0],
                y: sys.position[1],
                color,
                systemId: sys.id,
            });
        }
        return points;
    }

    setConquestSectors(
        sectors: readonly StarmapConquestSector[] | undefined,
        redraw = true,
    ) {
        this.conquestSectors = sectors;
        if (this.gameMode !== 'conquest') {
            return;
        }
        const ownerRecord: Record<string, ConquestSectorOwner> = {};
        for (const s of sectors ?? []) {
            ownerRecord[s.systemId] = s.owner;
        }
        const effective = applyConquestPocketSystems(
            [...this.baseSystems.values()],
            'conquest',
            ownerRecord,
        );
        this.systems = new Map(effective.map(s => [s.id, s]));
        this.links = [...this.getUniqueLinks()];
        this.routes = this.computeShortestPaths();
        this.territoryPoints = this.buildConquestTerritoryPoints();
        this.rebuildTerritory(redraw);
    }

    setGameMode(
        gameMode: 'story' | 'ffa' | 'ffa_mega' | 'conquest' | undefined,
        redraw = true,
    ) {
        if (this.gameMode === gameMode) {
            return;
        }
        this.gameMode = gameMode;
        const ownerRecord: Record<string, ConquestSectorOwner> = {};
        for (const s of this.conquestSectors ?? []) {
            ownerRecord[s.systemId] = s.owner;
        }
        const effective = applyConquestPocketSystems(
            [...this.baseSystems.values()],
            gameMode,
            gameMode === 'conquest' ? ownerRecord : undefined,
        );
        this.systems = new Map(effective.map(s => [s.id, s]));
        this.links = [...this.getUniqueLinks()];
        this.routes = this.computeShortestPaths();
        if (gameMode === 'conquest') {
            this.territoryPoints = this.buildConquestTerritoryPoints();
            this.rebuildTerritory(redraw);
            return;
        }
        if (gameMode === 'ffa' || gameMode === 'ffa_mega') {
            this.territoryPoints = [];
            this.rebuildTerritory(redraw);
            return;
        }
        if (redraw) {
            this.draw();
        }
    }

    get route() {
        return this.wrappedRoute;
    }

    draw(scale = this.scale) {
        this.scale = clampMapScale(scale);
        this.graphics.clear();
        this.placeNebulae();
        this.placeTerritory();
        this.drawLinks();
        this.drawRoute();
        this.placeSystems();
    }

    bindWheel() {
        if (this.wheelBound) {
            return;
        }
        this.container.on('wheel', this.onWheel, this);
        this.wheelBound = true;
    }

    unbindWheel() {
        if (!this.wheelBound) {
            return;
        }
        this.container.off('wheel', this.onWheel, this);
        this.wheelBound = false;
    }

    private onDragStart(event: PIXI.FederatedPointerEvent) {
        const dragPos = this.container.toLocal(event.global);
        this.dragStartPos = { x: dragPos.x, y: dragPos.y };
        this.dragMoved = false;
        const offset = new PIXI.Point(
            this.mapContainer.position.x - dragPos.x,
            this.mapContainer.position.y - dragPos.y,
        );
        this.dragData = {
            offset,
        };
    }

    private onDragMove(event: PIXI.FederatedPointerEvent) {
        if (this.dragData) {
            const dragPos = this.container.toLocal(event.global);
            if (Math.hypot(dragPos.x - this.dragStartPos.x, dragPos.y - this.dragStartPos.y) > 8) {
                this.dragMoved = true;
            }
            this.mapContainer.position.set(
                dragPos.x + this.dragData.offset.x,
                dragPos.y + this.dragData.offset.y,
            );
        }
    }

    private updateTransform() {
    }

    private onDragEnd() {
        this.dragData = undefined;
    }

    private onWheel(event: PIXI.FederatedWheelEvent) {
        if (!this.isVisible()) {
            return;
        }
        try {
            if (event.cancelable) {
                event.preventDefault();
            }
        } catch {
            // Passive wheel event in modern browser
        }
        event.stopPropagation();
        const native = event.nativeEvent as Event | undefined;
        if (native && native.cancelable) {
            try {
                native.preventDefault();
            } catch {
                // Passive wheel event in modern browser
            }
        }
        const nextScale = mapScaleForWheel(this.scale, event.deltaY);
        if (nextScale === this.scale) {
            return;
        }
        const pointer = this.container.toLocal(event.global);
        const nextPosition = zoomedMapPosition(
            this.mapContainer.position,
            pointer,
            this.scale,
            nextScale,
        );
        this.draw(nextScale);
        this.mapContainer.position.set(nextPosition.x, nextPosition.y);
        this.updateTransform();
    }

    /** The one copy of each place that exists for the pilot's bits. */
    private isLive(system: SystemData): boolean {
        if (!this.systems.has(system.id)) {
            return false;
        }
        return variantIndexFor(this.systems).isLive(system.id, this.missionBits);
    }

    private onClickSystem(system: string) {
        const activeTarget = resolveActiveSystem(system, this.systems, this.missionBits);
        if (!activeTarget || !this.isLive(activeTarget)) {
            return;
        }
        const activeId = activeTarget.id;
        this.route = this.routes.get(activeId) ?? [];
        this.onSystemSelected(activeId);
    }

    isKnown(systemId: string): boolean {
        const activeSys = resolveActiveSystem(systemId, this.systems, this.missionBits);
        return Boolean(activeSys && this.isLive(activeSys));
    }

    getSystem(systemId: string): SystemData | undefined {
        return resolveActiveSystem(systemId, this.systems, this.missionBits)
            ?? this.systems.get(systemId);
    }

    private getUniqueLinks() {
        const linksMap = new Map<string, [SystemData, SystemData]>();
        for (const [source, sourceSystem] of this.systems) {
            for (const dest of sourceSystem.links) {
                const linkEntry = [source, dest].sort().join('<->');
                if (this.systems.has(dest)) {
                    linksMap.set(linkEntry, [sourceSystem, this.systems.get(dest)!]);
                }
            }
        }
        return linksMap.values();
    }

    /**
     * Colours in the space controlled by each government. Only systems the
     * pilot has visited contribute, so the overlay cannot reveal unexplored
     * space.
     */
    setTerritory(points: readonly TerritoryPoint[]) {
        this.territoryPoints = [...points];
        this.rebuildTerritory();
    }

    private rebuildTerritory(redraw = true) {
        const livePoints = filterLiveTerritoryPoints(
            this.territoryPoints,
            this.systems,
            this.missionBits,
        );
        this.territoryField = computeTerritoryField(livePoints);
        if (this.territorySprite) {
            this.territoryContainer.removeChild(this.territorySprite);
            this.territorySprite.destroy({ texture: true, textureSource: true });
            this.territorySprite = undefined;
        }
        const field = this.territoryField;
        if (field) {
            const source = new PIXI.BufferImageSource({
                resource: new Uint8Array(field.pixels),
                width: field.width,
                height: field.height,
            });
            // Linear filtering is what turns the coarse field into the
            // smooth gradient between neighbouring governments.
            source.style.scaleMode = 'linear';
            const texture = new PIXI.Texture({ source });
            const sprite = new PIXI.Sprite(texture);
            sprite.alpha = TERRITORY_ALPHA;
            this.territorySprite = sprite;
            this.territoryContainer.addChild(sprite);
        }
        // The map is cached as a bitmap, so it has to be redrawn once the
        // asynchronously loaded colours arrive.
        if (redraw) {
            this.draw();
        }
    }

    private placeTerritory() {
        const field = this.territoryField;
        const sprite = this.territorySprite;
        if (!field || !sprite) {
            return;
        }
        const [x, y] = this.scalePos([field.origin.x, field.origin.y]);
        sprite.position.set(x, y);
        sprite.width = field.size.x * this.scale;
        sprite.height = field.size.y * this.scale;
    }

    private placeSystems() {
        for (const [id, [container, graphics]] of this.systemCircles) {
            const system = this.systems.get(id);
            if (!system || !this.isLive(system)) {
                container.visible = false;
                container.eventMode = 'none';
                continue;
            }
            container.visible = true;
            container.eventMode = 'static';
            const pos = this.scalePos(system.position);
            graphics.clear();
            drawSystem(system, graphics, this.scale, this.currentSystem, this.missionMarkers.get(id), this.playerMarkers.get(id));
            container.position.set(...pos);
            const circleContainer = container.children[0] as PIXI.Container | undefined;
            if (circleContainer && circleContainer.hitArea instanceof PIXI.Circle) {
                circleContainer.hitArea.radius = Math.max(14, 4.5 * this.scale + 5);
            }
        }
    }

    addNebula(nebula: NebulaData, sprite: PIXI.Sprite) {
        this.nebulaSprites.push([nebula, sprite]);
        this.nebulaContainer.addChild(sprite);
        this.placeNebulae();
        // The map is cached as a bitmap, so it must be redrawn once the
        // asynchronously loaded artwork arrives.
        this.draw();
    }

    private placeNebulae() {
        for (const [nebula, sprite] of this.nebulaSprites) {
            const [x, y] = this.scalePos(
                [nebula.position.x, nebula.position.y]);
            sprite.position.set(x, y);
            sprite.width = nebula.size.x * this.scale;
            sprite.height = nebula.size.y * this.scale;
        }
    }

    private scalePos(pos: [number, number]): [number, number] {
        return pos.map(p => p * this.scale) as [number, number];
    }

    private drawLinks() {
        for (const [source, dest] of this.links) {
            if (!this.isLive(source) || !this.isLive(dest)) {
                continue;
            }
            this.drawLink(source, dest);
        }
    }

    private drawRoute() {
        let prev = this.systems.get(this.currentSystem);
        for (const system of this.route.map(id => this.systems.get(id))) {
            if (system) {
                if (prev) {
                    this.drawLink(prev, system, 0x00ff00, 3);
                }
                prev = system;
            }
        }
    }

    private drawLink(a: SystemData, b: SystemData,
        color = GREY, thickness = 1) {
        const posA = this.scalePos(a.position);
        const posB = this.scalePos(b.position);
        this.graphics.moveTo(posA[0], posA[1]);
        this.graphics.lineTo(posB[0], posB[1]);
        this.graphics.stroke({ width: thickness, color, cap: 'round', join: 'round' });
    }

    dispose() {
        this.unbindWheel();
        if (this.territorySprite) {
            this.territoryContainer.removeChild(this.territorySprite);
            if (!this.territorySprite.destroyed) {
                this.territorySprite.destroy({ texture: true, textureSource: true });
            }
            this.territorySprite = undefined;
        }
    }

    private computeShortestPaths() {
        const activeSystems = [...this.systems.values()].filter(
            s => this.isLive(s));
        const activeCurrent = resolveActiveSystemId(
            this.currentSystem, this.systems, this.missionBits) ?? this.currentSystem;
        return shortestRoutes(
            activeSystems,
            activeCurrent,
            undefined,
            this.systems,
        );
    }
}

export class Starmap extends Menu<string[] /* route list of systems */> {
    readonly modalId = `nova-starmap-${nextStarmapModalId++}`;
    private systemGraph?: SystemGraph;
    private readonly viewState: StarmapViewState = { centeredOnce: false };
    private readonly planetDataCache =
        new Map<string, Promise<readonly PlanetData[]>>();
    private readonly governmentDataCache =
        new Map<string, Promise<GovtData | undefined>>();
    private selectedSystemId?: string;
    private playerState?: StarmapPlayerState;
    private openGeneration = 0;
    private opening = false;
    private panelRequest = 0;
    private readonly panelHeading: PIXI.Text;
    private readonly panelBody: PIXI.Text;
    private readonly panelBottom: PIXI.Text;
    private readonly panelDate: PIXI.Text;
    readonly managed: ManagedGraphic = createGraphicHandle(this.container);

    constructor(gameData: GameData, private systemId: string,
        controlEvents: Observable<ControlEvent>,
        private exploredSystems?: readonly string[],
        options?: { lazyBuild?: boolean }) {
        super(gameData, "nova:8509", controlEvents, options);
        this.container.label = "StarMap";
        this.panelHeading = addMaskedText(
            this.container,
            STARMAP_LAYOUT.rightHeading,
            STARMAP_HEADING,
        );
        this.panelBody = addMaskedText(
            this.container,
            STARMAP_LAYOUT.rightBody,
            STARMAP_BODY,
        );
        this.panelBottom = addMaskedText(
            this.container,
            STARMAP_LAYOUT.bottomFacts,
            STARMAP_BOTTOM,
        );
        this.panelDate = addMaskedText(
            this.container,
            STARMAP_LAYOUT.date,
            STARMAP_DATE,
        );
        //this.container.alpha = 0.5;
        const buttons = {
            done: new Button(gameData, "Done", STARMAP_LAYOUT.doneButton.width, {
                x: STARMAP_LAYOUT.doneButton.x,
                y: STARMAP_LAYOUT.doneButton.y,
            }),
        };
        this.addButtons(buttons);

        buttons.done.click.subscribe(this.done.bind(this));

        this.controls = new MenuControls(controlEvents, {
            // TODO: Bind tab to cycle destinations
            depart: this.done.bind(this),
            map: this.done.bind(this),
        });

    }
    public onRouteSelected?: (route: readonly string[]) => void;

    override async build() {
        await super.build();
        if (this.managed.disposed) {
            return;
        }
        const systemIds = (await this.gameData.ids).System;
        if (this.managed.disposed) {
            return;
        }
        const settled = await Promise.allSettled(
            systemIds.map(s => this.gameData.data.System.get(s, 10)));
        if (this.managed.disposed) {
            return;
        }
        const systems = settled
            .filter((r): r is PromiseFulfilledResult<SystemData> => r.status === 'fulfilled' && Boolean(r.value))
            .map(r => r.value);
        this.systemGraph = new SystemGraph(
            systems,
            this.systemId,
            this.exploredSystems,
            this.selectSystem.bind(this),
            () => this.container.visible,
            MAP_WELL.size,
            this.playerState?.missionBits,
        );
        this.systemGraph.setGameMode(this.playerState?.gameMode, false);
        if (this.playerState?.gameMode === 'conquest') {
            this.systemGraph.setConquestSectors(this.playerState.conquestSectors, false);
        }
        this.systemGraph.setMissionMarkers(this.playerState?.activeMissions, false);
        if (this.playerMarkersList.length > 0) {
            this.systemGraph.setPlayerMarkers(this.playerMarkersList, false);
        }
        const well = mapWellOrigin();
        this.systemGraph.container.position.set(well.x, well.y);
        this.container.addChild(this.systemGraph.container);
        // Nebula artwork is large and purely decorative, so it is loaded
        // after the map itself is usable.
        void this.loadNebulae();
        // The overlay needs a government lookup per claimed system, so it is
        // filled in after the map itself is usable.
        void this.loadTerritory(systems);
    }

    private async loadNebulae() {
        const nebulaData = this.gameData.data.Nebula;
        if (!nebulaData) {
            return;
        }
        const ids = (await this.gameData.ids).Nebula ?? [];
        await Promise.all(ids.map(async id => {
            try {
                const nebula = await nebulaData.get(id);
                // Keep one cached nebula asset while zooming; the sprite is
                // rescaled with the map instead of reloading on every wheel.
                const image = nebulaImageForScale(
                    nebula.images, MAP_SCALE_DEFAULT);
                if (!image || !this.systemGraph) {
                    return;
                }
                const sprite = await this.gameData.spriteFromPictAsync(image);
                if (!this.systemGraph || this.managed.disposed) {
                    return;
                }
                this.systemGraph.addNebula(nebula, sprite);
            } catch (e) {
                console.warn(`Could not load nebula ${id}`, e);
            }
        }));
    }

    /**
     * Territory colours come from each controlling government's `gövt` map
     * colour, which is the colour retail uses for that empire.
     */
    private async loadTerritory(systems: readonly SystemData[]) {
        const govtData = this.gameData.data.Govt;
        if (!govtData) {
            return;
        }
        const claimed = systems.filter(system =>
            system.government !== undefined && system.government >= 128);
        const colors = new Map<number, number | undefined>();
        const governments = [...new Set(claimed.map(
            system => system.government as number))];
        await Promise.all(governments.map(async government => {
            try {
                const govt = await govtData.get(resourceId(government));
                colors.set(government, govt.color);
            } catch (error) {
                console.warn(`Could not load government ${government}`, error);
                colors.set(government, undefined);
            }
        }));
        if (!this.systemGraph || this.managed.disposed) {
            return;
        }
        if (this.playerState?.gameMode === 'conquest') {
            this.systemGraph.setConquestSectors(this.playerState.conquestSectors);
            return;
        }
        if (this.playerState?.gameMode === 'ffa' || this.playerState?.gameMode === 'ffa_mega') {
            this.systemGraph.setTerritory([]);
            return;
        }
        const points: TerritoryPoint[] = [];
        for (const system of claimed) {
            const color = colors.get(system.government as number);
            if (color === undefined) {
                continue;
            }
            points.push({
                x: system.position[0],
                y: system.position[1],
                color,
                systemId: system.id,
            });
        }
        this.systemGraph.setTerritory(points);
    }

    override async show(route: string[]) {
        const generation = ++this.openGeneration;
        this.opening = true;
        try {
            await this.buildPromise;
            if (this.managed.disposed || this.openGeneration !== generation) {
                return route;
            }
            if (!this.systemGraph) {
                throw new Error('Expected system graph to be built');
            }
            const currentSystem = this.currentSystemId();
            this.systemGraph.setCurrentSystem(currentSystem, false);
            // A newly constructed system world centers once after the asynchronous
            // graph build. Reopening in that same world preserves the player's pan.
            if (consumeInitialCenter(this.viewState)) {
                this.systemGraph.center();
            }
            this.selectedSystemId ??= currentSystem;
            void this.renderPanel(this.selectedSystemId);
            this.systemGraph.route = route;
            this.systemGraph.bindWheel();
            domModalManager.open({
                id: this.modalId,
                blockFlightKeys: false,
                trapFocus: false,
                onEscape: () => this.done(),
            });
            try {
                return await super.show(route);
            } finally {
                domModalManager.close(this.modalId);
                this.systemGraph.unbindWheel();
            }
        } finally {
            if (this.openGeneration === generation) {
                this.opening = false;
            }
        }
    }

    private playerMarkersList: readonly StarmapPlayerMarker[] = [];

    setPlayerMarkers(markers?: readonly StarmapPlayerMarker[]) {
        this.playerMarkersList = markers ?? [];
        this.systemGraph?.setPlayerMarkers(markers);
        if (this.container.visible && this.selectedSystemId) {
            void this.renderPanel(this.selectedSystemId);
        }
    }

    setPlayerState(playerState?: StarmapPlayerState) {
        this.playerState = playerState
            ? {
                ...playerState,
                legalRecords: playerState.legalRecords
                    ? { ...playerState.legalRecords } : undefined,
                activeMissions: playerState.activeMissions
                    ? [...playerState.activeMissions] : undefined,
                missionBits: playerState.missionBits
                    ? [...playerState.missionBits] : undefined,
                conquestSectors: playerState.conquestSectors
                    ? playerState.conquestSectors.map(s => ({ ...s })) : undefined,
            }
            : undefined;
        if (this.systemId && this.playerState) {
            this.playerState.currentSystem = this.systemId;
        }
        const currentSystem = this.currentSystemId();
        this.systemGraph?.setGameMode(this.playerState?.gameMode, false);
        if (this.playerState?.gameMode === 'conquest') {
            this.systemGraph?.setConquestSectors(this.playerState.conquestSectors, false);
        }
        this.systemGraph?.setCurrentSystem(currentSystem, false);
        // Use the copies: the caller's arrays may be drafts that are revoked
        // while the map is open, and an unreadable bit list would make every
        // hidden storyline clone look visible.
        this.systemGraph?.setMissionBits(this.playerState?.missionBits, false);
        this.systemGraph?.setMissionMarkers(
            this.playerState?.activeMissions,
            false,
        );
        if (this.container.visible && this.selectedSystemId) {
            void this.renderPanel(this.selectedSystemId);
        }
    }

    setExploredSystems(exploredSystems?: readonly string[]) {
        this.exploredSystems = exploredSystems;
        this.systemGraph?.setKnownSystems(exploredSystems);
        if (this.container.visible && this.selectedSystemId) {
            void this.renderPanel(this.selectedSystemId);
        }
    }

    attachTo(parent: PIXI.Container): void {
        if (!this.managed.disposed) {
            this.setMountParent(parent);
        }
    }

    dispose(): void {
        if (this.opening) {
            this.openGeneration++;
            this.opening = false;
        }
        domModalManager.close(this.modalId);
        this.setMountParent(undefined);
        this.systemGraph?.dispose();
        this.managed.dispose();
    }

    setSystemId(systemId: string) {
        this.systemId = systemId;
        if (this.playerState) {
            this.playerState.currentSystem = systemId;
        }
        this.systemGraph?.setCurrentSystem(systemId, false);
        if (this.container.visible && this.selectedSystemId) {
            void this.renderPanel(this.selectedSystemId);
        }
    }

    override done() {
        if (this.opening) {
            this.openGeneration++;
            this.opening = false;
        }
        domModalManager.close(this.modalId);
        if (this.systemGraph) {
            this.input = this.systemGraph.route;
        }
        super.done();
    }

    private currentSystemId(): string {
        return this.systemId || this.playerState?.currentSystem || '';
    }

    private selectSystem(systemId: string) {
        const activeId = resolveActiveSystemId(
            systemId, this.systemGraph?.getAllSystems() ?? [], this.playerState?.missionBits) ?? systemId;
        this.selectedSystemId = activeId;
        if (this.systemGraph) {
            this.input = this.systemGraph.route;
            this.onRouteSelected?.(this.input);
        }
        void this.renderPanel(activeId);
    }

    private setPanelLoading(
        system: SystemData | undefined,
        known: boolean,
    ) {
        const heading = system?.id === this.currentSystemId()
            ? 'Current System' : 'Selected System';
        this.panelHeading.text = `${heading}:`;
        this.panelBody.text = known ? system?.name ?? '' : '';
        this.panelBottom.text = '';
        this.panelDate.text = formatGameDate(
            this.playerState?.gameDate ?? 0);
    }

    private setPanelData(panel: ReturnType<typeof starmapPanelData>) {
        const text = starmapPanelText(panel);
        this.panelHeading.text = text.heading;
        this.panelBody.text = text.body;
        this.panelBottom.text = text.bottom;
        this.panelDate.text = text.date;
    }

    private async planetsFor(
        system: SystemData,
    ): Promise<readonly PlanetData[]> {
        const cached = this.planetDataCache.get(system.id);
        if (cached) {
            return cached;
        }
        const load = Promise.all(system.planets.map(async id => {
            try {
                return await this.gameData.data.Planet.get(id);
            } catch {
                return undefined;
            }
        })).then(planets => planets.filter(
            (planet): planet is PlanetData => planet !== undefined));
        this.planetDataCache.set(system.id, load);
        return load;
    }

    private async governmentFor(
        system: SystemData,
    ): Promise<GovtData | undefined> {
        if (system.government === undefined || system.government < 0) {
            return undefined;
        }
        const id = resourceId(system.government);
        const cached = this.governmentDataCache.get(id);
        if (cached) {
            return cached;
        }
        const load = (async () => {
            try {
                return await this.gameData.data.Govt?.get(id);
            } catch {
                return undefined;
            }
        })();
        this.governmentDataCache.set(id, load);
        return load;
    }

    private async renderPanel(systemId: string) {
        const request = ++this.panelRequest;
        const graph = this.systemGraph;
        if (!graph) {
            return;
        }
        const system = graph.getSystem(systemId);
        const known = !!system && graph.isKnown(systemId);
        this.setPanelLoading(system, known);
        if (!system || !known) {
            return;
        }
        const [planets, government] = await Promise.all([
            this.planetsFor(system),
            this.governmentFor(system),
        ]);
        if (request !== this.panelRequest
            || this.selectedSystemId !== systemId) {
            return;
        }
        const transmissions = this.playerMarkersList
            .filter(p => p.systemId === systemId)
            .map(p => `[${p.kind === 'sos' ? 'SOS' : 'PILOT'}] ${p.name}`);

        const conquestSector = this.playerState?.conquestSectors?.find(
            s => s.systemId === systemId,
        );
        if (conquestSector) {
            const ownerLabel = conquestSector.owner === 'federation'
                ? 'Federation'
                : conquestSector.owner === 'auroran'
                    ? 'Auroran Empire'
                    : 'Neutral / Contested';
            const pct = Math.abs(Math.round(conquestSector.captureProgress));
            const contestedTag = conquestSector.contested ? ' [CONTESTED]' : '';
            transmissions.unshift(`[WAR] Control: ${ownerLabel} (${pct}%)${contestedTag}`);
        }

        const markerInfo = getSystemMissionDetails(
            systemId,
            this.playerState?.activeMissions,
            graph.getAllSystems(),
            this.playerState?.missionBits,
        );

        this.setPanelData(starmapPanelData({
            system,
            currentSystemId: this.currentSystemId(),
            known,
            planets,
            government,
            legalRecords: this.playerState?.legalRecords,
            gameDate: this.playerState?.gameDate ?? 0,
            transmissions,
            markerInfo,
            legend: markerInfo.length > 0 || transmissions.length > 0 ? [...STARMAP_LEGEND] : undefined,
        }));
    }
}
