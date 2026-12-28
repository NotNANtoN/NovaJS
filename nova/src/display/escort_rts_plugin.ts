import * as PIXI from 'pixi.js';
import { Emit, Entities, GetWorld, RunQuery, UUID } from 'nova_ecs/arg_types';
import { Optional } from 'nova_ecs/optional';
import { Plugin } from 'nova_ecs/plugin';
import { MovementStateComponent } from 'nova_ecs/plugins/movement_plugin';
import { TimeResource } from 'nova_ecs/plugins/time_plugin';
import { Query } from 'nova_ecs/query';
import { Resource } from 'nova_ecs/resource';
import { System } from 'nova_ecs/system';
import { SingletonComponent, World } from 'nova_ecs/world';
import { wrappedDelta } from '../nova_plugin/ai_steering';
import { CloakStateComponent } from '../nova_plugin/cloaking_plugin';
import { ConquestBotComponent, isConquestMode, playerConquestFaction } from '../nova_plugin/conquest_config';
import { DisabledComponent } from '../nova_plugin/damage_events';
import { DestructionStartedComponent } from '../nova_plugin/destruction_state';
import {
    applyPerEscortOrderOverrides,
    EscortMode,
    EscortOrderComponent,
    EscortOrderData,
    EscortOrderNoticeComponent,
    EscortRetreatComponent,
    EscortRosterComponent,
    EscortSelectionComponent,
    HiredEscortComponent,
    resolveEffectiveEscortOrder,
} from '../nova_plugin/escort_plugin';
import { areSameFleet } from '../nova_plugin/fleet_lineage';
import { GovtComponent } from '../nova_plugin/npc_components';
import { PlayerShipSelector } from '../nova_plugin/player_ship_plugin';
import { PlayerStateComponent } from '../nova_plugin/player_state';
import { ShipComponent, ShipDataComponent } from '../nova_plugin/ship_plugin';
import { SoundEvent } from '../nova_plugin/sound_event';
import { CLASSIC_HUD_FONT } from './classic_hud_theme';
import { ObjectDrawSystem } from './animation_graphic_plugin';
import { isFlightCursorBlocked, isPointerOverFlightHud } from './flight_cursor_plugin';
import { PixiAppResource } from './pixi_app_resource';
import { ScreenSize } from './screen_size_plugin';
import { SMALL_MAP_SIZE, SmallMapResource } from './small_map_plugin';
import { Space } from './space_resource';
import { STAGE_Z } from './stage_layers';
import { Stage } from './stage_resource';
import { StatusBarResource } from './status_bar';

export const RTS_DRAG_THRESHOLD_PX = 10;
export const RTS_RIGHT_CLICK_SHIP_RADIUS = 44;
export const RTS_ESCORT_CLICK_RADIUS = 30;
const RTS_ORDER_PULSE_MS = 1_100;
const RTS_ORDER_SOUND_ID = 'nova:601';

const COLOR_GOLD = 0xe8df7a;
const COLOR_HOSTILE = 0xe05050;

export interface ScreenBox {
    readonly x1: number;
    readonly y1: number;
    readonly x2: number;
    readonly y2: number;
}

export interface OwnedEscortScreenEntry {
    readonly uuid: string;
    readonly contractId: string;
    readonly screenX: number;
    readonly screenY: number;
    readonly worldX: number;
    readonly worldY: number;
}

export interface TargetableShipWorldEntry {
    readonly uuid: string;
    readonly worldX: number;
    readonly worldY: number;
    readonly name?: string;
}

export function screenToWorldCoords(
    clientX: number,
    clientY: number,
    canvasRect: { readonly left: number; readonly top: number },
    spaceX: number,
    spaceY: number,
): [number, number] {
    const localX = clientX - canvasRect.left;
    const localY = clientY - canvasRect.top;
    return [localX - spaceX, localY - spaceY];
}

export function worldToScreenCoords(
    worldX: number,
    worldY: number,
    spaceX: number,
    spaceY: number,
): [number, number] {
    return [worldX + spaceX, worldY + spaceY];
}

export function selectOwnedEscortsInBox(
    escorts: readonly OwnedEscortScreenEntry[],
    box: ScreenBox,
    existingSelectedIds: readonly string[] = [],
    additive = false,
): string[] {
    const minX = Math.min(box.x1, box.x2);
    const maxX = Math.max(box.x1, box.x2);
    const minY = Math.min(box.y1, box.y2);
    const maxY = Math.max(box.y1, box.y2);

    const out = additive ? new Set<string>(existingSelectedIds) : new Set<string>();
    for (const es of escorts) {
        if (es.screenX >= minX && es.screenX <= maxX && es.screenY >= minY && es.screenY <= maxY) {
            out.add(es.contractId);
        }
    }
    return [...out];
}

export function pickHostileShipAtPoint(
    ships: readonly TargetableShipWorldEntry[],
    worldX: number,
    worldY: number,
    hitRadius = RTS_RIGHT_CLICK_SHIP_RADIUS,
): TargetableShipWorldEntry | undefined {
    let best: TargetableShipWorldEntry | undefined;
    let bestDistSq = hitRadius * hitRadius;
    for (const ship of ships) {
        const dx = wrappedDelta(worldX, ship.worldX);
        const dy = wrappedDelta(worldY, ship.worldY);
        const dSq = dx * dx + dy * dy;
        if (dSq <= bestDistSq) {
            bestDistSq = dSq;
            best = ship;
        }
    }
    return best;
}

export function escortOrderModeTag(mode: EscortMode): string {
    switch (mode) {
        case 'attack': return 'ATK';
        case 'defend': return 'DEF';
        case 'hold': return 'HOLD';
        case 'move': return 'MOVE';
        case 'formation': return 'FORM';
    }
}

export interface RightClickOrderResolution {
    readonly nextOrder: EscortOrderData;
    readonly noticeText: string;
    readonly kind: 'attack' | 'move';
    readonly targetX: number;
    readonly targetY: number;
    readonly targetUuid?: string;
    readonly orderedCount: number;
}

export function resolveRightClickEscortOrder(params: {
    readonly currentOrder: EscortOrderData | undefined;
    readonly selectedContractIds: readonly string[];
    readonly totalOwnedEscorts: number;
    readonly worldX: number;
    readonly worldY: number;
    readonly hostileTarget?: TargetableShipWorldEntry;
}): RightClickOrderResolution {
    const {
        currentOrder,
        selectedContractIds,
        totalOwnedEscorts,
        worldX,
        worldY,
        hostileTarget,
    } = params;
    const orderedCount = selectedContractIds.length > 0 ? selectedContractIds.length : totalOwnedEscorts;
    const prefix = selectedContractIds.length > 0
        ? `Escorts (${selectedContractIds.length})`
        : 'Escorts';

    if (hostileTarget) {
        const nextOrder = applyPerEscortOrderOverrides(
            currentOrder,
            selectedContractIds,
            { mode: 'attack', targetUuid: hostileTarget.uuid },
        );
        const label = hostileTarget.name ? hostileTarget.name : 'target';
        return {
            nextOrder,
            noticeText: `${prefix}: Focus fire on ${label}`,
            kind: 'attack',
            targetX: hostileTarget.worldX,
            targetY: hostileTarget.worldY,
            targetUuid: hostileTarget.uuid,
            orderedCount,
        };
    }

    const wx = Math.round(worldX);
    const wy = Math.round(worldY);
    const nextOrder = applyPerEscortOrderOverrides(
        currentOrder,
        selectedContractIds,
        { mode: 'move', waypoint: [wx, wy] },
    );
    return {
        nextOrder,
        noticeText: `${prefix}: Moving to waypoint`,
        kind: 'move',
        targetX: wx,
        targetY: wy,
        orderedCount,
    };
}

interface PendingRightClick {
    clientX: number;
    clientY: number;
}

interface PendingLeftRelease {
    startX: number;
    startY: number;
    endX: number;
    endY: number;
    shiftKey: boolean;
    wasDrag: boolean;
}

interface OrderPulseVisual {
    kind: 'attack' | 'move';
    worldX: number;
    worldY: number;
    targetUuid?: string;
    startedAt: number;
}

interface EscortRtsRuntime {
    canvas?: HTMLCanvasElement;
    world?: World;
    stage?: PIXI.Container;
    unbind?: () => void;

    dragging: boolean;
    dragArmed: boolean;
    dragStartX: number;
    dragStartY: number;
    dragCurX: number;
    dragCurY: number;
    pendingLeftRelease?: PendingLeftRelease;
    pendingRightClick?: PendingRightClick;

    /** Screen-space overlay (drag box) mounted on Stage at STAGE_Z.HUD */
    screenLayer: PIXI.Container;
    dragBoxGfx: PIXI.Graphics;

    /** World-space overlay (selection brackets, waypoint diamond, dashed vectors) mounted on Space */
    worldLayer: PIXI.Container;
    worldGfx: PIXI.Graphics;
    labelPool: PIXI.Text[];
    pulses: OrderPulseVisual[];
}

const EscortRtsResource = new Resource<EscortRtsRuntime>('EscortRtsResource');

function drawDashedLine(
    gfx: PIXI.Graphics,
    x1: number,
    y1: number,
    x2: number,
    y2: number,
    dashLen: number,
    gapLen: number,
    color: number,
    alpha: number,
    width = 1,
): void {
    const dx = x2 - x1;
    const dy = y2 - y1;
    const dist = Math.hypot(dx, dy);
    if (dist < 1) return;
    const ux = dx / dist;
    const uy = dy / dist;
    const step = dashLen + gapLen;
    for (let d = 0; d < dist; d += step) {
        const end = Math.min(dist, d + dashLen);
        gfx.moveTo(x1 + ux * d, y1 + uy * d)
            .lineTo(x1 + ux * end, y1 + uy * end);
    }
    gfx.stroke({ width, color, alpha });
}

function drawCornerBrackets(
    gfx: PIXI.Graphics,
    cx: number,
    cy: number,
    radius: number,
    arm: number,
    color: number,
    alpha = 0.92,
): void {
    gfx
        .moveTo(cx - radius, cy - radius + arm).lineTo(cx - radius, cy - radius).lineTo(cx - radius + arm, cy - radius)
        .moveTo(cx + radius - arm, cy - radius).lineTo(cx + radius, cy - radius).lineTo(cx + radius, cy - radius + arm)
        .moveTo(cx - radius, cy + radius - arm).lineTo(cx - radius, cy + radius).lineTo(cx - radius + arm, cy + radius)
        .moveTo(cx + radius - arm, cy + radius).lineTo(cx + radius, cy + radius).lineTo(cx + radius, cy + radius - arm)
        .stroke({ width: 1.2, color, alpha });
}

function drawWaypointDiamond(
    gfx: PIXI.Graphics,
    x: number,
    y: number,
    color: number,
    alpha: number,
    radius = 9,
): void {
    gfx
        .poly([x, y - radius, x + radius, y, x, y + radius, x - radius, y])
        .fill({ color, alpha: alpha * 0.12 })
        .stroke({ width: 1.1, color, alpha });
    gfx
        .moveTo(x, y - radius - 6).lineTo(x, y - radius - 2)
        .moveTo(x, y + radius + 2).lineTo(x, y + radius + 6)
        .moveTo(x - radius - 6, y).lineTo(x - radius - 2, y)
        .moveTo(x + radius + 2, y).lineTo(x + radius + 6, y)
        .stroke({ width: 1.1, color, alpha });
    gfx.circle(x, y, 1.5).fill({ color, alpha });
}

function createRtsLabel(): PIXI.Text {
    const label = new PIXI.Text({
        text: '',
        style: {
            fontFamily: CLASSIC_HUD_FONT,
            fontSize: 8.5,
            fontWeight: 'bold',
            fill: COLOR_GOLD,
            align: 'center',
            dropShadow: {
                alpha: 0.9,
                angle: Math.PI / 4,
                blur: 0,
                color: 0x000000,
                distance: 1,
            },
        },
    });
    label.anchor.set(0.5, 0);
    label.visible = false;
    return label;
}

const PlayerQuery = new Query([
    UUID,
    PlayerShipSelector,
    MovementStateComponent,
    Optional(EscortRosterComponent),
    Optional(EscortOrderComponent),
    Optional(EscortSelectionComponent),
    Optional(PlayerStateComponent),
    Optional(ShipComponent),
] as const);

const AllShipsQuery = new Query([
    UUID,
    ShipComponent,
    MovementStateComponent,
    Optional(HiredEscortComponent),
    Optional(ShipDataComponent),
    Optional(DisabledComponent),
    Optional(DestructionStartedComponent),
    Optional(CloakStateComponent),
    Optional(ConquestBotComponent),
    Optional(PlayerStateComponent),
    Optional(GovtComponent),
    Optional(EscortRetreatComponent),
] as const);

function bindRtsListeners(rt: EscortRtsRuntime): void {
    if (rt.unbind) {
        rt.unbind();
        rt.unbind = undefined;
    }
    if (typeof window === 'undefined') return;
    const win = window;

    const isSpaceEventAllowed = (e: MouseEvent | PointerEvent): boolean => {
        if (rt.canvas && e.target && e.target !== rt.canvas) {
            return false;
        }
        if (rt.world && isFlightCursorBlocked(rt.world, rt.stage)) {
            return false;
        }
        const statusBar = rt.world?.resources.get(StatusBarResource);
        const smallMap = rt.world?.resources.get(SmallMapResource);
        const screenSize = rt.world?.resources.get(ScreenSize);
        const rect = rt.canvas?.getBoundingClientRect() ?? { left: 0, top: 0, width: win.innerWidth, height: win.innerHeight };
        const localX = e.clientX - rect.left;
        const localY = e.clientY - rect.top;
        const viewW = screenSize?.x ?? rect.width ?? win.innerWidth;
        const smallMapRect = smallMap ? {
            visible: Boolean(smallMap.container?.visible),
            x: smallMap.container?.position.x ?? 0,
            y: smallMap.container?.position.y ?? 0,
            width: SMALL_MAP_SIZE,
            height: SMALL_MAP_SIZE,
        } : undefined;
        return !isPointerOverFlightHud(localX, localY, viewW, statusBar?.width ?? 0, smallMapRect);
    };

    const onPointerDown = (e: PointerEvent) => {
        if (e.defaultPrevented || !isSpaceEventAllowed(e)) {
            return;
        }
        if (e.button === 0) {
            rt.dragArmed = true;
            rt.dragging = false;
            rt.dragStartX = e.clientX;
            rt.dragStartY = e.clientY;
            rt.dragCurX = e.clientX;
            rt.dragCurY = e.clientY;
        } else if (e.button === 2) {
            rt.pendingRightClick = { clientX: e.clientX, clientY: e.clientY };
        }
    };

    const onPointerMove = (e: PointerEvent) => {
        if (!rt.dragArmed) return;
        rt.dragCurX = e.clientX;
        rt.dragCurY = e.clientY;
        if (!rt.dragging && Math.hypot(rt.dragCurX - rt.dragStartX, rt.dragCurY - rt.dragStartY) >= RTS_DRAG_THRESHOLD_PX) {
            rt.dragging = true;
        }
    };

    const onPointerUp = (e: PointerEvent) => {
        if (e.button !== 0 || !rt.dragArmed) return;
        const wasDrag = rt.dragging
            || Math.hypot(e.clientX - rt.dragStartX, e.clientY - rt.dragStartY) >= RTS_DRAG_THRESHOLD_PX;
        rt.dragArmed = false;
        rt.dragging = false;
        if (rt.world && isFlightCursorBlocked(rt.world, rt.stage)) {
            return;
        }
        rt.pendingLeftRelease = {
            startX: rt.dragStartX,
            startY: rt.dragStartY,
            endX: e.clientX,
            endY: e.clientY,
            shiftKey: e.shiftKey,
            wasDrag,
        };
    };

    const onContextMenu = (e: MouseEvent) => {
        if (isSpaceEventAllowed(e)) {
            e.preventDefault();
        }
    };

    const onBlur = () => {
        rt.dragArmed = false;
        rt.dragging = false;
        rt.pendingLeftRelease = undefined;
        rt.pendingRightClick = undefined;
    };

    win.addEventListener('pointerdown', onPointerDown, true);
    win.addEventListener('pointermove', onPointerMove);
    win.addEventListener('pointerup', onPointerUp, true);
    win.addEventListener('contextmenu', onContextMenu, true);
    win.addEventListener('blur', onBlur);

    rt.unbind = () => {
        win.removeEventListener('pointerdown', onPointerDown, true);
        win.removeEventListener('pointermove', onPointerMove);
        win.removeEventListener('pointerup', onPointerUp, true);
        win.removeEventListener('contextmenu', onContextMenu, true);
        win.removeEventListener('blur', onBlur);
    };
}

const EscortRtsSystem = new System({
    name: 'EscortRtsSystem',
    after: [ObjectDrawSystem],
    args: [
        SingletonComponent,
        EscortRtsResource,
        Space,
        Stage,
        Entities,
        RunQuery,
        Emit,
        TimeResource,
        GetWorld,
        Optional(PixiAppResource),
    ] as const,
    step(_singleton, rt, space, stage, entities, runQuery, emit, time, world, pixiApp) {
        rt.world = world;
        rt.stage = stage;
        const nextCanvas = pixiApp?.canvas;
        if (nextCanvas && rt.canvas !== nextCanvas) {
            rt.canvas = nextCanvas;
        }

        const blocked = isFlightCursorBlocked(world, stage);
        const players = runQuery(PlayerQuery);
        if (players.length === 0 || blocked) {
            rt.dragBoxGfx.clear();
            rt.worldGfx.clear();
            for (const lbl of rt.labelPool) lbl.visible = false;
            if (blocked) {
                rt.dragArmed = false;
                rt.dragging = false;
                rt.pendingLeftRelease = undefined;
                rt.pendingRightClick = undefined;
            }
            return;
        }

        const [playerUuid, , , roster, currentOrder, selection, playerState, playerShipComp] = players[0]!;
        const playerEntity = entities.get(playerUuid);
        if (!playerEntity) return;

        const canvasRect = rt.canvas?.getBoundingClientRect() ?? { left: 0, top: 0 };
        const spaceX = space.position.x;
        const spaceY = space.position.y;
        const ownerConquestFaction = playerState && isConquestMode(playerState)
            ? playerConquestFaction(playerState, playerShipComp?.id)
            : undefined;

        // Collect all living owned escorts + hostile ships in world
        const ships = runQuery(AllShipsQuery);
        const ownedEscorts: Array<OwnedEscortScreenEntry & { readonly retreating: boolean }> = [];
        const hostileShips: TargetableShipWorldEntry[] = [];
        const activeContractIds = new Set<string>();

        for (let i = 0; i < ships.length; i++) {
            const [
                shipUuid,
                shipComp,
                mov,
                hired,
                shipData,
                disabled,
                destroying,
                cloak,
                bot,
                otherPlayer,
                govt,
                retreat,
            ] = ships[i]!;
            if (shipUuid === playerUuid || destroying) continue;
            if (hired && hired.ownerUuid === playerUuid) {
                const [sx, sy] = worldToScreenCoords(mov.position.x, mov.position.y, spaceX, spaceY);
                ownedEscorts.push({
                    uuid: shipUuid,
                    contractId: hired.contractId,
                    screenX: sx,
                    screenY: sy,
                    worldX: mov.position.x,
                    worldY: mov.position.y,
                    retreating: Boolean(retreat),
                });
                activeContractIds.add(hired.contractId);
                continue;
            }
            if (disabled || cloak?.cloaked) continue;
            if (areSameFleet(playerUuid, shipUuid, entities)) continue;
            if (ownerConquestFaction !== undefined) {
                const targetFaction = bot?.factionGovt
                    ?? (otherPlayer && isConquestMode(otherPlayer)
                        ? playerConquestFaction(otherPlayer, shipComp.id)
                        : govt?.id);
                if (targetFaction !== undefined && targetFaction === ownerConquestFaction) {
                    continue;
                }
            }
            hostileShips.push({
                uuid: shipUuid,
                worldX: mov.position.x,
                worldY: mov.position.y,
                name: bot?.callsign ?? otherPlayer?.pilotName ?? shipData?.name,
            });
        }

        // Prune dead/docked contractIds from EscortSelectionComponent
        let selectedIds = (selection?.contractIds ?? []).filter(cid => activeContractIds.has(cid));
        if (selection && selectedIds.length !== selection.contractIds.length) {
            if (selectedIds.length > 0) {
                playerEntity.components.set(EscortSelectionComponent, { contractIds: selectedIds });
            } else {
                playerEntity.components.delete(EscortSelectionComponent);
            }
        }

        // Handle completed left-drag box-select or Shift-click escort toggle
        const leftRel = rt.pendingLeftRelease;
        rt.pendingLeftRelease = undefined;
        if (leftRel) {
            if (leftRel.wasDrag) {
                const box: ScreenBox = {
                    x1: leftRel.startX - canvasRect.left,
                    y1: leftRel.startY - canvasRect.top,
                    x2: leftRel.endX - canvasRect.left,
                    y2: leftRel.endY - canvasRect.top,
                };
                selectedIds = selectOwnedEscortsInBox(ownedEscorts, box, selectedIds, leftRel.shiftKey);
                if (selectedIds.length > 0) {
                    playerEntity.components.set(EscortSelectionComponent, { contractIds: selectedIds });
                    const prevSeq = playerEntity.components.get(EscortOrderNoticeComponent)?.sequence ?? 0;
                    playerEntity.components.set(EscortOrderNoticeComponent, {
                        text: `Selected ${selectedIds.length} escort${selectedIds.length === 1 ? '' : 's'} — Right-click space to move, enemy to attack, or V/D/F/K`,
                        sequence: prevSeq + 1,
                    });
                    emit(SoundEvent, { id: RTS_ORDER_SOUND_ID });
                } else if (!leftRel.shiftKey && selection) {
                    playerEntity.components.delete(EscortSelectionComponent);
                }
            } else if (ownedEscorts.length > 0) {
                const clickScreenX = leftRel.endX - canvasRect.left;
                const clickScreenY = leftRel.endY - canvasRect.top;
                let clickedEscort: OwnedEscortScreenEntry | undefined;
                let bestD = RTS_ESCORT_CLICK_RADIUS;
                for (const es of ownedEscorts) {
                    const d = Math.hypot(es.screenX - clickScreenX, es.screenY - clickScreenY);
                    if (d <= bestD) {
                        bestD = d;
                        clickedEscort = es;
                    }
                }
                if (clickedEscort && leftRel.shiftKey) {
                    const set = new Set(selectedIds);
                    if (set.has(clickedEscort.contractId)) set.delete(clickedEscort.contractId);
                    else set.add(clickedEscort.contractId);
                    selectedIds = [...set];
                    if (selectedIds.length > 0) {
                        playerEntity.components.set(EscortSelectionComponent, { contractIds: selectedIds });
                    } else {
                        playerEntity.components.delete(EscortSelectionComponent);
                    }
                    emit(SoundEvent, { id: RTS_ORDER_SOUND_ID });
                } else if (!clickedEscort && selectedIds.length > 0 && !leftRel.shiftKey) {
                    // Plain left-click on open space clears RTS escort selection
                    const [wx, wy] = screenToWorldCoords(leftRel.endX, leftRel.endY, canvasRect, spaceX, spaceY);
                    const clickedHostile = pickHostileShipAtPoint(hostileShips, wx, wy, RTS_RIGHT_CLICK_SHIP_RADIUS);
                    if (!clickedHostile) {
                        selectedIds = [];
                        playerEntity.components.delete(EscortSelectionComponent);
                    }
                }
            }
        }

        // Handle right-click tactical Move / Attack order
        const rightClick = rt.pendingRightClick;
        rt.pendingRightClick = undefined;
        const totalFleetEscorts = Math.max(ownedEscorts.length, roster?.contracts.length ?? 0);
        if (rightClick && totalFleetEscorts > 0) {
            const [wx, wy] = screenToWorldCoords(rightClick.clientX, rightClick.clientY, canvasRect, spaceX, spaceY);
            const hostile = pickHostileShipAtPoint(hostileShips, wx, wy, RTS_RIGHT_CLICK_SHIP_RADIUS);
            const resolved = resolveRightClickEscortOrder({
                currentOrder,
                selectedContractIds: selectedIds,
                totalOwnedEscorts: ownedEscorts.length || totalFleetEscorts,
                worldX: wx,
                worldY: wy,
                hostileTarget: hostile,
            });
            playerEntity.components.set(EscortOrderComponent, resolved.nextOrder);
            playerEntity.components.set(EscortOrderNoticeComponent, {
                text: resolved.noticeText,
                sequence: resolved.nextOrder.sequence,
            });
            rt.pulses.push({
                kind: resolved.kind,
                worldX: resolved.targetX,
                worldY: resolved.targetY,
                targetUuid: resolved.targetUuid,
                startedAt: time.time,
            });
            if (rt.pulses.length > 6) {
                rt.pulses.splice(0, rt.pulses.length - 6);
            }
            emit(SoundEvent, { id: RTS_ORDER_SOUND_ID });
        }

        // --- Render screen-space drag box ---
        rt.dragBoxGfx.clear();
        if (rt.dragging) {
            const x1 = rt.dragStartX - canvasRect.left;
            const y1 = rt.dragStartY - canvasRect.top;
            const x2 = rt.dragCurX - canvasRect.left;
            const y2 = rt.dragCurY - canvasRect.top;
            const minX = Math.min(x1, x2);
            const minY = Math.min(y1, y2);
            const w = Math.abs(x2 - x1);
            const h = Math.abs(y2 - y1);
            rt.dragBoxGfx.rect(minX, minY, w, h).fill({ color: COLOR_GOLD, alpha: 0.06 });
            drawDashedLine(rt.dragBoxGfx, minX, minY, minX + w, minY, 4, 3, COLOR_GOLD, 0.9, 1);
            drawDashedLine(rt.dragBoxGfx, minX + w, minY, minX + w, minY + h, 4, 3, COLOR_GOLD, 0.9, 1);
            drawDashedLine(rt.dragBoxGfx, minX + w, minY + h, minX, minY + h, 4, 3, COLOR_GOLD, 0.9, 1);
            drawDashedLine(rt.dragBoxGfx, minX, minY + h, minX, minY, 4, 3, COLOR_GOLD, 0.9, 1);
        }

        // --- Render world-space brackets, course vectors, waypoints, and order pulses ---
        rt.worldGfx.clear();
        let labelIdx = 0;
        const placeLabel = (text: string, x: number, y: number, color: number) => {
            while (rt.labelPool.length <= labelIdx) {
                const lbl = createRtsLabel();
                rt.worldLayer.addChild(lbl);
                rt.labelPool.push(lbl);
            }
            const lbl = rt.labelPool[labelIdx++]!;
            lbl.text = text;
            lbl.style.fill = color;
            lbl.position.set(x, y);
            lbl.visible = true;
        };

        const latestOrder = playerEntity.components.get(EscortOrderComponent);
        const selectedSet = new Set(selectedIds);
        const waypointGroups = new Map<string, { x: number; y: number; count: number }>();

        for (const es of ownedEscorts) {
            const eff = resolveEffectiveEscortOrder(latestOrder, es.contractId);
            const isSel = selectedSet.has(es.contractId);
            if (!isSel) continue;

            drawCornerBrackets(rt.worldGfx, es.worldX, es.worldY, 20, 6, COLOR_GOLD, 0.95);
            const tag = es.retreating ? 'RETREAT' : escortOrderModeTag(eff.mode);
            placeLabel(tag, es.worldX, es.worldY + 23, eff.mode === 'attack' ? COLOR_HOSTILE : COLOR_GOLD);

            if (!es.retreating && eff.mode === 'move' && eff.waypoint) {
                const [wx, wy] = eff.waypoint;
                drawDashedLine(rt.worldGfx, es.worldX, es.worldY, wx, wy, 5, 4, COLOR_GOLD, 0.42, 1);
                const key = `${Math.round(wx)},${Math.round(wy)}`;
                const prev = waypointGroups.get(key);
                if (prev) prev.count++;
                else waypointGroups.set(key, { x: wx, y: wy, count: 1 });
            } else if (!es.retreating && eff.mode === 'attack' && eff.targetUuid) {
                const tgtMov = entities.get(eff.targetUuid)?.components.get(MovementStateComponent);
                if (tgtMov) {
                    drawDashedLine(
                        rt.worldGfx,
                        es.worldX,
                        es.worldY,
                        tgtMov.position.x,
                        tgtMov.position.y,
                        5,
                        4,
                        COLOR_HOSTILE,
                        0.45,
                        1,
                    );
                }
            }
        }

        // Draw active waypoints for selected escorts (and any fleet-wide move waypoint)
        if (waypointGroups.size === 0 && latestOrder?.mode === 'move' && latestOrder.waypoint && ownedEscorts.length > 0) {
            const [wx, wy] = latestOrder.waypoint;
            waypointGroups.set(`${Math.round(wx)},${Math.round(wy)}`, { x: wx, y: wy, count: ownedEscorts.length });
        }
        for (const wp of waypointGroups.values()) {
            drawWaypointDiamond(rt.worldGfx, wp.x, wp.y, COLOR_GOLD, 0.9, 9);
            placeLabel(`WAYPOINT (${wp.count})`, wp.x, wp.y - 25, COLOR_GOLD);
        }

        // Draw transient right-click tactical confirmation pulses
        for (let i = rt.pulses.length - 1; i >= 0; i--) {
            const pulse = rt.pulses[i]!;
            const age = time.time - pulse.startedAt;
            if (age < 0 || age > RTS_ORDER_PULSE_MS) {
                rt.pulses.splice(i, 1);
                continue;
            }
            const tNorm = age / RTS_ORDER_PULSE_MS;
            const alpha = Math.max(0, 1 - tNorm);
            let px = pulse.worldX;
            let py = pulse.worldY;
            if (pulse.targetUuid) {
                const tgtMov = entities.get(pulse.targetUuid)?.components.get(MovementStateComponent);
                if (tgtMov) {
                    px = tgtMov.position.x;
                    py = tgtMov.position.y;
                }
            }
            if (pulse.kind === 'attack') {
                const r = 18 + tNorm * 12;
                drawCornerBrackets(rt.worldGfx, px, py, r, 7, COLOR_HOSTILE, alpha * 0.95);
            } else {
                const r = 10 + tNorm * 14;
                drawWaypointDiamond(rt.worldGfx, px, py, COLOR_GOLD, alpha * 0.75, r);
            }
        }

        for (let i = labelIdx; i < rt.labelPool.length; i++) {
            rt.labelPool[i]!.visible = false;
        }
    },
});

export const EscortRtsPlugin: Plugin = {
    name: 'EscortRtsPlugin',
    build(world) {
        const space = world.resources.get(Space);
        const stage = world.resources.get(Stage);
        if (!space || !stage) {
            return;
        }
        const screenLayer = new PIXI.Container();
        screenLayer.label = 'EscortRtsScreenLayer';
        screenLayer.zIndex = STAGE_Z.HUD + 5;
        screenLayer.eventMode = 'none';
        const dragBoxGfx = new PIXI.Graphics();
        screenLayer.addChild(dragBoxGfx);
        stage.addChild(screenLayer);

        const worldLayer = new PIXI.Container();
        worldLayer.label = 'EscortRtsWorldLayer';
        worldLayer.zIndex = 950;
        worldLayer.eventMode = 'none';
        const worldGfx = new PIXI.Graphics();
        worldLayer.addChild(worldGfx);
        space.addChild(worldLayer);

        const runtime: EscortRtsRuntime = {
            canvas: world.resources.get(PixiAppResource)?.canvas,
            world,
            stage,
            dragging: false,
            dragArmed: false,
            dragStartX: 0,
            dragStartY: 0,
            dragCurX: 0,
            dragCurY: 0,
            screenLayer,
            dragBoxGfx,
            worldLayer,
            worldGfx,
            labelPool: [],
            pulses: [],
        };
        bindRtsListeners(runtime);
        world.resources.set(EscortRtsResource, runtime);
        world.addSystem(EscortRtsSystem);
    },
    remove(world) {
        const rt = world.resources.get(EscortRtsResource);
        if (rt) {
            rt.unbind?.();
            rt.unbind = undefined;
            if (rt.screenLayer.parent) rt.screenLayer.parent.removeChild(rt.screenLayer);
            if (!rt.screenLayer.destroyed) rt.screenLayer.destroy({ children: true });
            if (rt.worldLayer.parent) rt.worldLayer.parent.removeChild(rt.worldLayer);
            if (!rt.worldLayer.destroyed) rt.worldLayer.destroy({ children: true });
            world.resources.delete(EscortRtsResource);
        }
        world.removeSystem(EscortRtsSystem);
    },
};
