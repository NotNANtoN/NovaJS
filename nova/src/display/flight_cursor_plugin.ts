import * as PIXI from 'pixi.js';
import { Emit, GetWorld, RunQuery, UUID } from 'nova_ecs/arg_types';
import { Optional } from 'nova_ecs/optional';
import { Plugin } from 'nova_ecs/plugin';
import { MovementStateComponent } from 'nova_ecs/plugins/movement_plugin';
import { Query } from 'nova_ecs/query';
import { Resource } from 'nova_ecs/resource';
import { SingletonComponent, World } from 'nova_ecs/world';
import { System } from 'nova_ecs/system';
import { OreComponent } from '../nova_plugin/asteroid_plugin';
import { CloakStateComponent } from '../nova_plugin/cloaking_plugin';
import { GovernmentRelationResource, relation } from '../nova_plugin/govt_relations';
import { DisabledComponent } from '../nova_plugin/death_plugin';
import { GovtComponent } from '../nova_plugin/npc_components';
import {
    PlanetComponent,
    PlanetDataComponent,
    PlanetTargetComponent,
} from '../nova_plugin/planet_plugin';
import { PlayerShipSelector } from '../nova_plugin/player_ship_plugin';
import { ShipComponent } from '../nova_plugin/ship_plugin';
import {
    CLICK_TARGET_SHIP_SOUND_ID, SELECT_STELLAR_SOUND_ID, SoundEvent,
} from '../nova_plugin/sound_event';
import { TargetComponent } from '../nova_plugin/target_component';
import { PlayerStateComponent } from '../nova_plugin/player_state';
import { targetableStellars } from '../nova_plugin/stellar_visibility';
import { domModalManager } from '../ui/dom_modal_manager';
import { hasOpenPixiModal } from './modal_guards';
import { oreVisualSpec } from './ore_display_plugin';
import { PixiAppResource } from './pixi_app_resource';
import { ScreenSize } from './screen_size_plugin';
import { SMALL_MAP_SIZE, SmallMapResource } from './small_map_plugin';
import { Space } from './space_resource';
import { STAGE_Z } from './stage_layers';
import { Stage } from './stage_resource';
import { StatusBarResource } from './status_bar';

export const CURSOR_COLOR_DEFAULT = 0xd4d4d8;
export const CURSOR_COLOR_PLANET = 0xd4d4d8;
export const CURSOR_COLOR_HOSTILE = 0xe05050;
export const CURSOR_COLOR_NEUTRAL = 0xe8df7a;
export const CURSOR_COLOR_FRIENDLY = 0x62d982;
export const CURSOR_COLOR_DISABLED = 0x8c8c94;

/**
 * Minimal static 11x11 1px EV Nova hover crosshair. Leaves the native OS
 * pointer intact at all times (never hides `document.body.style.cursor`),
 * stays invisible over empty vacuum, and appears without rotation strictly
 * while hovering a targetable ship, collectible, or planet.
 */
export class FlightCursor {
    readonly container: PIXI.Container;
    private readonly reticleGraphics: PIXI.Graphics;
    private currentColor = CURSOR_COLOR_DEFAULT;

    constructor() {
        this.container = new PIXI.Container();
        this.container.label = 'FlightCursor';
        this.container.zIndex = STAGE_Z.CURSOR;
        this.container.eventMode = 'none';
        this.container.visible = false;

        this.reticleGraphics = new PIXI.Graphics();
        this.container.addChild(this.reticleGraphics);
        this.drawReticle(CURSOR_COLOR_DEFAULT);
    }

    drawReticle(color: number) {
        this.currentColor = color;
        this.reticleGraphics.clear();
        // Crisp static 11x11 1px EVN crosshair (4 ticks with 2px center gap)
        this.reticleGraphics
            .moveTo(0, -5).lineTo(0, -2)
            .moveTo(0, 2).lineTo(0, 5)
            .moveTo(-5, 0).lineTo(-2, 0)
            .moveTo(2, 0).lineTo(5, 0)
            .stroke({ width: 1, color, alpha: 0.88 });
    }

    update(hoverColor: number, isHovering: boolean) {
        if (!this.container || (this.container as any).destroyed) {
            return;
        }
        this.container.visible = isHovering;
        if (!isHovering) {
            return;
        }
        if (this.currentColor !== hoverColor) {
            this.drawReticle(hoverColor);
        }
    }
}

export const FlightCursorResource = new Resource<FlightCursor>('FlightCursorResource');

interface PointerState {
    x: number;
    y: number;
    inWindow: boolean;
    overDom: boolean;
    pendingClick: boolean;
    clickX: number;
    clickY: number;
}

const pointerState: PointerState = {
    x: -9999,
    y: -9999,
    inWindow: false,
    overDom: false,
    pendingClick: false,
    clickX: 0,
    clickY: 0,
};

let activeCanvas: HTMLCanvasElement | undefined;
let activeWorld: World | undefined;
let activeStage: PIXI.Container | undefined;
let unbindPointerListeners: (() => void) | undefined;

function resetPointerPresence() {
    pointerState.inWindow = false;
    pointerState.overDom = false;
    pointerState.pendingClick = false;
}

function bindPointerListeners() {
    if (unbindPointerListeners) {
        unbindPointerListeners();
        unbindPointerListeners = undefined;
    }
    if (typeof window === 'undefined') return;
    const win = window;
    const doc = typeof document !== 'undefined' ? document : undefined;

    const onPointerMove = (e: PointerEvent) => {
        pointerState.x = e.clientX;
        pointerState.y = e.clientY;
        pointerState.inWindow = true;
        pointerState.overDom = Boolean(activeCanvas && e.target && e.target !== activeCanvas);
    };

    // Capture phase runs BEFORE PixiJS canvas listeners can close a modal
    // (such as MegaSystemMap's backdrop or Done button), preventing modal
    // dismissal clicks from arming a stale space click-to-target.
    const onPointerDown = (e: PointerEvent) => {
        if (
            e.defaultPrevented
            || domModalManager.isBlockingFlightKeys()
            || (activeWorld && isFlightCursorBlocked(activeWorld, activeStage))
        ) {
            return;
        }
        if (e.button === 0 && (!activeCanvas || e.target === activeCanvas)) {
            pointerState.pendingClick = true;
            pointerState.clickX = e.clientX;
            pointerState.clickY = e.clientY;
        }
    };

    win.addEventListener('pointermove', onPointerMove);
    win.addEventListener('pointerdown', onPointerDown, true);
    doc?.addEventListener('pointerleave', resetPointerPresence);
    win.addEventListener('blur', resetPointerPresence);

    unbindPointerListeners = () => {
        win.removeEventListener('pointermove', onPointerMove);
        win.removeEventListener('pointerdown', onPointerDown, true);
        doc?.removeEventListener('pointerleave', resetPointerPresence);
        win.removeEventListener('blur', resetPointerPresence);
    };
}

/**
 * True when screen coordinates `(x, y)` fall inside an interactive Pixi HUD
 * panel (`StatusBar` + Sidebar Extension or visible `SmallMap`), preventing
 * space hover crosshairs and click-to-target from firing through HUD panels.
 */
export function isPointerOverFlightHud(
    x: number,
    y: number,
    viewportWidth: number,
    statusBarWidth: number,
    smallMapRect?: { visible: boolean; x: number; y: number; width: number; height: number },
): boolean {
    if (statusBarWidth > 0 && x >= viewportWidth - statusBarWidth) {
        return true;
    }
    if (
        smallMapRect?.visible
        && x >= smallMapRect.x
        && x <= smallMapRect.x + smallMapRect.width
        && y >= smallMapRect.y
        && y <= smallMapRect.y + smallMapRect.height
    ) {
        return true;
    }
    return false;
}

export function isFlightCursorBlocked(world: World, stage?: PIXI.Container): boolean {
    if (domModalManager.isBlockingFlightKeys()) {
        return true;
    }
    return hasOpenPixiModal(world, stage);
}

const ShipsQuery = new Query([
    UUID,
    MovementStateComponent,
    ShipComponent,
    Optional(DisabledComponent),
    Optional(GovtComponent),
    Optional(TargetComponent),
    Optional(CloakStateComponent),
] as const);

const PlanetsQuery = new Query([
    UUID,
    MovementStateComponent,
    PlanetComponent,
    Optional(PlanetDataComponent),
] as const);

const OresQuery = new Query([
    UUID,
    MovementStateComponent,
    OreComponent,
] as const);

const PlayerShipTargetQuery = new Query([
    UUID,
    PlayerShipSelector,
    TargetComponent,
    PlanetTargetComponent,
    MovementStateComponent,
    Optional(GovtComponent),
    Optional(PlayerStateComponent),
] as const);

const cursorGlobalPoint = new PIXI.Point();
const cursorWorldPoint = new PIXI.Point();

export const FlightCursorSystem = new System({
    name: 'FlightCursorSystem',
    args: [
        SingletonComponent,
        GetWorld,
        Stage,
        Space,
        FlightCursorResource,
        Emit,
        RunQuery,
        Optional(GovernmentRelationResource),
        Optional(ScreenSize),
        Optional(StatusBarResource),
        Optional(SmallMapResource),
    ] as const,
    step(
        _singleton,
        world,
        stage,
        space,
        cursor,
        emit,
        runQuery,
        govts,
        screenSize,
        statusBar,
        smallMap,
    ) {
        const modalOpen = isFlightCursorBlocked(world, stage);
        if (!cursor?.container || (cursor.container as any).destroyed || !cursor.container.position) {
            return;
        }

        const viewW = screenSize?.x ?? (typeof window !== 'undefined' ? window.innerWidth : 1280);
        const statusBarW = statusBar?.width ?? 0;
        const smallMapRect = smallMap
            ? {
                visible: smallMap.visible,
                x: smallMap.container.position.x,
                y: smallMap.container.position.y,
                width: SMALL_MAP_SIZE,
                height: SMALL_MAP_SIZE,
            }
            : undefined;
        const overHud = isPointerOverFlightHud(
            pointerState.x,
            pointerState.y,
            viewW,
            statusBarW,
            smallMapRect,
        );

        if (modalOpen || !pointerState.inWindow || pointerState.overDom || overHud) {
            cursor.container.visible = false;
            pointerState.pendingClick = false;
            return;
        }

        cursor.container.position.set(pointerState.x, pointerState.y);

        if (!space || (space as any).destroyed || typeof space.toLocal !== 'function') {
            cursor.container.visible = false;
            return;
        }

        cursorGlobalPoint.set(pointerState.x, pointerState.y);
        const worldPos = space.toLocal(cursorGlobalPoint, undefined, cursorWorldPoint);

        const playerShipMatches = runQuery(PlayerShipTargetQuery);
        const playerShip = playerShipMatches[0];
        const playerUuid = playerShip ? playerShip[0] : undefined;
        const playerTarget = playerShip ? playerShip[2] : undefined;
        const playerPlanetTarget = playerShip ? playerShip[3] : undefined;
        const playerGovt = playerShip ? playerShip[5] : undefined;
        const localState = playerShip ? playerShip[6] : undefined;

        let hoveredColor = CURSOR_COLOR_DEFAULT;
        let isHovering = false;

        // 1. Check ship under cursor
        const allShips = runQuery(ShipsQuery);
        let closestShip: (typeof allShips)[number] | undefined;
        let closestShipDistSq = Infinity;

        for (const shipRow of allShips) {
            const [shipUuid, shipMovement, , , , , cloak] = shipRow;
            if (shipUuid === playerUuid) continue;
            if (cloak?.cloaked && cloak.alpha < 0.5) continue;

            const dx = shipMovement.position.x - worldPos.x;
            const dy = shipMovement.position.y - worldPos.y;
            const distSq = dx * dx + dy * dy;
            const hitRadius = 36;
            if (distSq <= hitRadius * hitRadius && distSq < closestShipDistSq) {
                closestShip = shipRow;
                closestShipDistSq = distSq;
            }
        }

        // 2. Check floating collectibles under cursor
        const allOres = runQuery(OresQuery);
        let closestOre: (typeof allOres)[number] | undefined;
        let closestOreDistSq = Infinity;
        for (const oreRow of allOres) {
            const [, oreMovement] = oreRow;
            const dx = oreMovement.position.x - worldPos.x;
            const dy = oreMovement.position.y - worldPos.y;
            const distSq = dx * dx + dy * dy;
            const hitRadius = 22;
            if (distSq <= hitRadius * hitRadius && distSq < closestOreDistSq) {
                closestOre = oreRow;
                closestOreDistSq = distSq;
            }
        }

        // 3. Check planet under cursor
        const allPlanets = targetableStellars(runQuery(PlanetsQuery),
            row => row[2].id, localState);
        let closestPlanet: (typeof allPlanets)[number] | undefined;
        let closestPlanetDistSq = Infinity;

        for (const planetRow of allPlanets) {
            const [, planetMovement, , planetData] = planetRow;
            const dx = planetMovement.position.x - worldPos.x;
            const dy = planetMovement.position.y - worldPos.y;
            const distSq = dx * dx + dy * dy;
            const hitRadius = Math.max(45, ((planetData as any)?.size ?? 60) * 0.5);
            if (distSq <= hitRadius * hitRadius && distSq < closestPlanetDistSq) {
                closestPlanet = planetRow;
                closestPlanetDistSq = distSq;
            }
        }

        if (closestShip) {
            isHovering = true;
            const [, , , disabled, targetGovt, targetLock] = closestShip;
            if (disabled) {
                hoveredColor = CURSOR_COLOR_DISABLED;
            } else if (targetLock?.target === playerUuid) {
                hoveredColor = CURSOR_COLOR_HOSTILE;
            } else if (targetGovt && playerGovt && govts) {
                const targetGovtData = govts.getCached(targetGovt.id);
                const playerGovtData = govts.getCached(playerGovt.id);
                if (targetGovtData && playerGovtData) {
                    const rel = relation(playerGovtData, targetGovtData);
                    if (rel === 'enemy') hoveredColor = CURSOR_COLOR_HOSTILE;
                    else if (rel === 'ally') hoveredColor = CURSOR_COLOR_FRIENDLY;
                    else hoveredColor = CURSOR_COLOR_NEUTRAL;
                } else {
                    hoveredColor = CURSOR_COLOR_NEUTRAL;
                }
            } else {
                hoveredColor = CURSOR_COLOR_NEUTRAL;
            }
        } else if (closestOre) {
            isHovering = true;
            hoveredColor = oreVisualSpec(closestOre[2].commodity, closestOre[2].rarity).tint;
        } else if (closestPlanet) {
            isHovering = true;
            hoveredColor = CURSOR_COLOR_PLANET;
        }

        cursor.update(hoveredColor, isHovering);

        // Click-to-target handling
        if (pointerState.pendingClick) {
            pointerState.pendingClick = false;
            if (isPointerOverFlightHud(
                pointerState.clickX,
                pointerState.clickY,
                viewW,
                statusBarW,
                smallMapRect,
            )) {
                return;
            }

            const clickWorldPos = space.toLocal(
                new PIXI.Point(pointerState.clickX, pointerState.clickY),
            );

            let clickShip: (typeof allShips)[number] | undefined;
            let clickShipDistSq = Infinity;
            for (const shipRow of allShips) {
                const [shipUuid, shipMovement, , , , , cloak] = shipRow;
                if (shipUuid === playerUuid) continue;
                if (cloak?.cloaked && cloak.alpha < 0.5) continue;

                const dx = shipMovement.position.x - clickWorldPos.x;
                const dy = shipMovement.position.y - clickWorldPos.y;
                const distSq = dx * dx + dy * dy;
                const hitRadius = 38;
                if (distSq <= hitRadius * hitRadius && distSq < clickShipDistSq) {
                    clickShip = shipRow;
                    clickShipDistSq = distSq;
                }
            }

            if (clickShip && playerTarget) {
                playerTarget.target = clickShip[0];
                emit(SoundEvent, { id: CLICK_TARGET_SHIP_SOUND_ID });
                return;
            }

            let clickOre: (typeof allOres)[number] | undefined;
            let clickOreDistSq = Infinity;
            for (const oreRow of allOres) {
                const [, oreMovement] = oreRow;
                const dx = oreMovement.position.x - clickWorldPos.x;
                const dy = oreMovement.position.y - clickWorldPos.y;
                const distSq = dx * dx + dy * dy;
                const hitRadius = 24;
                if (distSq <= hitRadius * hitRadius && distSq < clickOreDistSq) {
                    clickOre = oreRow;
                    clickOreDistSq = distSq;
                }
            }

            if (clickOre && playerTarget) {
                playerTarget.target = clickOre[0];
                emit(SoundEvent, { id: CLICK_TARGET_SHIP_SOUND_ID });
                return;
            }

            let clickPlanet: (typeof allPlanets)[number] | undefined;
            let clickPlanetDistSq = Infinity;
            for (const planetRow of allPlanets) {
                const [, planetMovement, , planetData] = planetRow;
                const dx = planetMovement.position.x - clickWorldPos.x;
                const dy = planetMovement.position.y - clickWorldPos.y;
                const distSq = dx * dx + dy * dy;
                const hitRadius = Math.max(45, ((planetData as any)?.size ?? 60) * 0.5);
                if (distSq <= hitRadius * hitRadius && distSq < clickPlanetDistSq) {
                    clickPlanet = planetRow;
                    clickPlanetDistSq = distSq;
                }
            }

            if (clickPlanet && playerPlanetTarget) {
                const [planetUuid] = clickPlanet;
                playerPlanetTarget.target = planetUuid;
                emit(SoundEvent, { id: SELECT_STELLAR_SOUND_ID });
            }
        }
    },
});

export const FlightCursorPlugin: Plugin = {
    name: 'FlightCursorPlugin',
    build(world) {
        bindPointerListeners();
        const stage = world.resources.get(Stage);
        if (!stage) {
            throw new Error('Expected Stage resource to exist');
        }
        const app = world.resources.get(PixiAppResource);
        activeCanvas = app?.canvas;
        activeWorld = world;
        activeStage = stage;
        pointerState.pendingClick = false;
        pointerState.overDom = false;

        const cursor = new FlightCursor();
        stage.addChild(cursor.container);
        world.resources.set(FlightCursorResource, cursor);

        world.addSystem(FlightCursorSystem);
    },
    remove(world) {
        world.removeSystem(FlightCursorSystem);
        const cursor = world.resources.get(FlightCursorResource);
        if (cursor) {
            if (!(cursor.container as any).destroyed) {
                cursor.container.destroy({ children: true });
            }
        }
        world.resources.delete(FlightCursorResource);
        unbindPointerListeners?.();
        unbindPointerListeners = undefined;
        activeCanvas = undefined;
        activeWorld = undefined;
        activeStage = undefined;
        resetPointerPresence();
    },
};
