import { GetWorld } from "nova_ecs/arg_types";
import { Entity } from "nova_ecs/entity";
import { Optional } from "nova_ecs/optional";
import { MovementStateComponent } from "nova_ecs/plugins/movement_plugin";
import { broadcastChat } from "nova_ecs/plugins/multiplayer_plugin";
import { Plugin } from "nova_ecs/plugin";
import { Resource } from "nova_ecs/resource";
import { System } from "nova_ecs/system";
import { SingletonComponent, World } from "nova_ecs/world";
import * as PIXI from "pixi.js";
import { CONQUEST_SYSTEM_LABELS, isFfaMegaMode } from "../nova_plugin/conquest_config";
import { EcsControlEvent } from "../nova_plugin/controls_plugin";
import { ControlStateEvent } from "../nova_plugin/control_state_event";
import { PlayerDeathComponent } from "../nova_plugin/death_plugin";
import { GameDataResource } from "../nova_plugin/game_data_resource";
import { PlayerShipSelector } from "../nova_plugin/player_ship_plugin";
import { PlayerStateComponent } from "../nova_plugin/player_state";
import { isFfaMegaRealmMode, RealmModeResource } from "../nova_plugin/realm";
import { domModalManager } from "../ui/dom_modal_manager";
import { CLASSIC_HUD_FONT } from "./classic_hud_theme";
import { ScreenSize } from "./screen_size_plugin";
import { isSpaceportOpen } from "./spaceport_plugin";
import { STAGE_Z } from "./stage_layers";
import { Stage } from "./stage_resource";
import { OpenPilotDirectoryEvent } from "./wing_hud_plugin";

export const RADIAL_CONSOLE_ASSET_URL = "/assets/evn_ui_radial_console.webp";
export const RADIAL_CONSOLE_SIZE = 360;
export const RADIAL_OUTER_RADIUS = 172.6;
export const RADIAL_BAY_INNER_RADIUS = 73.1;
export const RADIAL_BAY_OUTER_RADIUS = 140.6;
export const RADIAL_HUB_INNER_RADIUS = 61.9;
export const RADIAL_MENU_MODAL_ID = "nova-radial-menu";

export interface RadialOption {
    id: string;
    label: string;
    sublabel: string;
    icon: string;
    action: (world: World, playerEntity: any, playerUuid: string) => void;
}

export const RADIAL_OPTIONS: RadialOption[] = [
    {
        id: "hail",
        label: "HAIL / CHAT",
        sublabel: "Comms (Y)",
        icon: "hail",
        action: (world) => {
            world.emitNow(EcsControlEvent, [{ action: "hail", state: "start" }]);
        },
    },
    {
        id: "board",
        label: "BOARD / CAPTURE",
        sublabel: "Board (B)",
        icon: "board",
        action: (world) => {
            world.emitNow(ControlStateEvent, new Map([["board", "start"]]));
        },
    },
    {
        id: "transfer",
        label: "ENERGY TRANSFER",
        sublabel: "Transfer (U)",
        icon: "transfer",
        action: (world) => {
            world.emitNow(ControlStateEvent, new Map([["transferEnergy", "start"]]));
        },
    },
    {
        id: "sos",
        label: "DISTRESS SOS",
        sublabel: "Mayday (O)",
        icon: "sos",
        action: (world, playerEntity) => {
            sendDistressBeacon(world, playerEntity);
        },
    },
    {
        id: "coords",
        label: "SHARE COORDS",
        sublabel: "Broadcast Pos",
        icon: "coords",
        action: (world, playerEntity) => {
            shareLocation(world, playerEntity);
        },
    },
    {
        id: "jettison",
        label: "JETTISON CARGO",
        sublabel: "Drop 1t (X)",
        icon: "jettison",
        action: (world) => {
            world.emitNow(ControlStateEvent, new Map([["jettison", "start"]]));
        },
    },
    {
        id: "map",
        label: "GALAXY MAP",
        sublabel: "Starmap (M)",
        icon: "map",
        action: (world) => {
            world.emitNow(EcsControlEvent, [{ action: "map", state: "start" }]);
        },
    },
    {
        id: "directory",
        label: "PILOT ROSTER",
        sublabel: "Wing & Roster (F3)",
        icon: "directory",
        action: (world) => {
            world.emitNow(OpenPilotDirectoryEvent, undefined);
        },
    },
];

export type RadialActionId = typeof RADIAL_OPTIONS[number]['id'];

/**
 * Maps pointer offset `(dx, dy)` onto exact 45-degree radial bays centered at
 * N (0), NE (1), E (2), SE (3), S (4), SW (5), W (6), NW (7), matching the
 * riveted steel spoke geometry of `/assets/evn_ui_radial_console.webp`.
 */
export function computeRadialSelection(
    dx: number,
    dy: number,
    numOptions: number,
    innerRadius = RADIAL_HUB_INNER_RADIUS,
    outerRadius = RADIAL_OUTER_RADIUS,
): number {
    const dist = Math.hypot(dx, dy);
    if (dist < innerRadius || dist > outerRadius + 40) {
        return -1;
    }
    const arc = (Math.PI * 2) / numOptions;
    let angle = Math.atan2(dy, dx) + Math.PI / 2 + arc / 2;
    angle = ((angle % (Math.PI * 2)) + Math.PI * 2) % (Math.PI * 2);
    return Math.floor(angle / arc) % numOptions;
}

export function cycleRadialIndex(
    currentIndex: number,
    delta: number,
    numOptions: number,
): number {
    if (currentIndex < 0) {
        return delta > 0 ? 0 : numOptions - 1;
    }
    return (currentIndex + delta + numOptions) % numOptions;
}

export function gamepadRadialSelection(
    axisX: number,
    axisY: number,
    numOptions: number,
    threshold = 0.4,
): number | undefined {
    const dist = Math.hypot(axisX, axisY);
    if (dist <= threshold) {
        return undefined;
    }
    const arc = (Math.PI * 2) / numOptions;
    let angle = Math.atan2(axisY, axisX) + Math.PI / 2 + arc / 2;
    angle = ((angle % (Math.PI * 2)) + Math.PI * 2) % (Math.PI * 2);
    return Math.floor(angle / arc) % numOptions;
}

export function findPlayerShip(world: World): { entity: Entity; uuid: string } | undefined {
    for (const [uuid, entity] of world.entities) {
        if (entity.components.has(PlayerShipSelector)) {
            return { entity, uuid };
        }
    }
    return undefined;
}

function resolvePlayerEntity(world: World, provided?: Entity): Entity | undefined {
    if (provided && (
        provided.components.has(PlayerShipSelector)
        || provided.components.has(MovementStateComponent)
        || provided.components.has(PlayerStateComponent)
    )) {
        return provided;
    }
    return findPlayerShip(world)?.entity ?? provided;
}

function resolveSystemDisplayName(world: World, systemId: string): string {
    const cachedName = world.resources.get(GameDataResource)?.data?.System?.getCached?.(systemId)?.name;
    if (cachedName && cachedName.trim().length > 0) {
        return cachedName.trim();
    }
    return CONQUEST_SYSTEM_LABELS[systemId] ?? systemId;
}

export function sendDistressBeacon(world: World, playerEntity?: Entity) {
    const resolved = resolvePlayerEntity(world, playerEntity);
    const mov = resolved?.components.get(MovementStateComponent);
    const state = resolved?.components.get(PlayerStateComponent);
    const name = state?.pilotName || "Captain";
    const system = state?.currentSystem || "nova:130";
    const systemLabel = resolveSystemDisplayName(world, system);
    const x = Math.round(mov?.position.x ?? 0);
    const y = Math.round(mov?.position.y ?? 0);
    const text = `MAYDAY! Disabled at (${x}, ${y}) in ${systemLabel}! Requesting immediate assistance!`;

    broadcastChat(world, {
        to: "all",
        fromName: name,
        text,
        kind: "sos",
        system,
        coords: [x, y],
    });
}

export function shareLocation(world: World, playerEntity?: Entity) {
    const resolved = resolvePlayerEntity(world, playerEntity);
    const mov = resolved?.components.get(MovementStateComponent);
    const state = resolved?.components.get(PlayerStateComponent);
    const name = state?.pilotName || "Captain";
    const system = state?.currentSystem || "nova:130";
    const systemLabel = resolveSystemDisplayName(world, system);
    const x = Math.round(mov?.position.x ?? 0);
    const y = Math.round(mov?.position.y ?? 0);
    const text = `Current position in ${systemLabel}: (${x}, ${y})`;

    broadcastChat(world, {
        to: "all",
        fromName: name,
        text,
        kind: "coords",
        system,
        coords: [x, y],
    });
}

export function drawActionIcon(
    g: PIXI.Graphics,
    id: RadialActionId,
    cx: number,
    cy: number,
    color: number,
    isHovered: boolean,
) {
    const strokeWidth = isHovered ? 1.8 : 1.35;

    switch (id) {
        case "hail": {
            g.arc(cx - 3, cy + 1, 7, -Math.PI * 0.45, Math.PI * 0.45, false);
            g.moveTo(cx - 6, cy + 8);
            g.lineTo(cx - 3, cy + 1);
            g.moveTo(cx - 3, cy + 1);
            g.lineTo(cx + 3, cy + 1);
            g.stroke({ width: strokeWidth, color, alpha: 1 });
            g.arc(cx + 3, cy + 1, 4.5, -Math.PI * 0.35, Math.PI * 0.35, false)
                .stroke({ width: strokeWidth, color, alpha: 0.9 });
            g.arc(cx + 3, cy + 1, 8, -Math.PI * 0.35, Math.PI * 0.35, false)
                .stroke({ width: strokeWidth, color, alpha: 0.55 });
            break;
        }
        case "board": {
            g.circle(cx, cy, 3.5)
                .fill({ color: 0x08080a, alpha: 0.9 })
                .stroke({ width: strokeWidth, color, alpha: 1 });
            g.moveTo(cx - 4, cy - 6);
            g.lineTo(cx - 9, cy - 2);
            g.lineTo(cx - 8, cy + 4);
            g.lineTo(cx - 4, cy + 7);
            g.lineTo(cx - 2, cy + 4);
            g.moveTo(cx + 4, cy - 6);
            g.lineTo(cx + 9, cy - 2);
            g.lineTo(cx + 8, cy + 4);
            g.lineTo(cx + 4, cy + 7);
            g.lineTo(cx + 2, cy + 4);
            g.moveTo(cx - 4, cy - 1);
            g.lineTo(cx + 4, cy - 1);
            g.stroke({ width: strokeWidth, color, alpha: 1 });
            break;
        }
        case "transfer": {
            g.moveTo(cx + 2, cy - 9);
            g.lineTo(cx - 5, cy - 1);
            g.lineTo(cx - 1, cy - 1);
            g.lineTo(cx - 3, cy + 9);
            g.lineTo(cx + 5, cy + 1);
            g.lineTo(cx + 1, cy + 1);
            g.closePath();
            g.fill({ color, alpha: isHovered ? 0.3 : 0.12 })
                .stroke({ width: strokeWidth, color, alpha: 1 });
            break;
        }
        case "sos": {
            g.moveTo(cx, cy - 9);
            g.lineTo(cx + 9, cy);
            g.lineTo(cx, cy + 9);
            g.lineTo(cx - 9, cy);
            g.closePath();
            g.moveTo(cx, cy - 4.5);
            g.lineTo(cx, cy + 1);
            g.stroke({ width: strokeWidth, color, alpha: 1 });
            g.circle(cx, cy + 4, 1.2).fill({ color, alpha: 1 });
            break;
        }
        case "coords": {
            g.circle(cx, cy, 6);
            g.moveTo(cx, cy - 9);
            g.lineTo(cx, cy - 3.5);
            g.moveTo(cx, cy + 3.5);
            g.lineTo(cx, cy + 9);
            g.moveTo(cx - 9, cy);
            g.lineTo(cx - 3.5, cy);
            g.moveTo(cx + 3.5, cy);
            g.lineTo(cx + 9, cy);
            g.stroke({ width: strokeWidth, color, alpha: 1 });
            g.circle(cx, cy, 1.5).fill({ color, alpha: 0.95 });
            break;
        }
        case "jettison": {
            g.rect(cx - 6, cy - 7, 12, 9);
            g.moveTo(cx - 6, cy - 3);
            g.lineTo(cx + 6, cy - 3);
            g.moveTo(cx - 3.5, cy + 4);
            g.lineTo(cx, cy + 7.5);
            g.lineTo(cx + 3.5, cy + 4);
            g.moveTo(cx - 3.5, cy + 7);
            g.lineTo(cx, cy + 10);
            g.lineTo(cx + 3.5, cy + 7);
            g.stroke({ width: strokeWidth, color, alpha: 1 });
            break;
        }
        case "map": {
            g.moveTo(cx - 6, cy + 5);
            g.lineTo(cx - 4, cy - 4);
            g.lineTo(cx + 4, cy - 6);
            g.lineTo(cx + 7, cy + 3.5);
            g.lineTo(cx - 6, cy + 5);
            g.stroke({ width: 1, color, alpha: 0.65 });
            g.circle(cx - 6, cy + 5, 1.8);
            g.circle(cx - 4, cy - 4, 1.8);
            g.circle(cx + 7, cy + 3.5, 1.8);
            g.fill({ color: 0x08080a, alpha: 1 })
                .stroke({ width: strokeWidth, color, alpha: 1 });
            g.circle(cx + 4, cy - 6, 2.5)
                .fill({ color, alpha: 1 })
                .stroke({ width: strokeWidth, color, alpha: 1 });
            break;
        }
        case "directory": {
            g.moveTo(cx - 3.5, cy - 5.5);
            g.lineTo(cx + 3.5, cy - 5.5);
            g.lineTo(cx + 3.5, cy + 1);
            g.lineTo(cx, cy + 5.5);
            g.lineTo(cx - 3.5, cy + 1);
            g.closePath();
            g.moveTo(cx - 3.5, cy - 3.5);
            g.lineTo(cx - 9, cy - 6);
            g.moveTo(cx - 3.5, cy - 0.5);
            g.lineTo(cx - 9, cy - 2.5);
            g.moveTo(cx - 3.5, cy + 2);
            g.lineTo(cx - 8, cy + 1);
            g.moveTo(cx + 3.5, cy - 3.5);
            g.lineTo(cx + 9, cy - 6);
            g.moveTo(cx + 3.5, cy - 0.5);
            g.lineTo(cx + 9, cy - 2.5);
            g.moveTo(cx + 3.5, cy + 2);
            g.lineTo(cx + 8, cy + 1);
            g.stroke({ width: strokeWidth, color, alpha: 1 });
            break;
        }
        default: {
            g.circle(cx, cy, 5.5).stroke({ width: strokeWidth, color, alpha: 1 });
            break;
        }
    }
}

export class RadialMenu {
    readonly container = new PIXI.Container();
    private readonly bg = new PIXI.Graphics();
    private readonly consoleFallback = new PIXI.Graphics();
    private readonly consoleSprite = new PIXI.Sprite();
    private readonly wheel = new PIXI.Graphics();
    private readonly icons = new PIXI.Graphics();
    private readonly centerTitle = new PIXI.Text({
        text: "",
        style: {
            fontFamily: CLASSIC_HUD_FONT,
            fontSize: 11,
            fontWeight: "bold",
            fill: 0xe8df7a,
            align: "center",
            wordWrap: true,
            wordWrapWidth: 102,
        },
    });
    private readonly centerSub = new PIXI.Text({
        text: "",
        style: {
            fontFamily: CLASSIC_HUD_FONT,
            fontSize: 9,
            fill: 0x9ca3af,
            align: "center",
            wordWrap: true,
            wordWrapWidth: 102,
        },
    });
    private readonly optionLabels: PIXI.Text[] = [];

    private selectedIndex = -1;
    private mousePos = { x: 0, y: 0 };
    private center = { x: 400, y: 300 };
    private viewport = { width: 1280, height: 720 };
    private consoleLoaded = false;
    private disposed = false;
    private inFfaMega = false;

    setFfaMegaMode(inMega: boolean) {
        if (this.inFfaMega === inMega) return;
        this.inFfaMega = inMega;
        const mapIdx = RADIAL_OPTIONS.findIndex(opt => opt.id === "map");
        if (mapIdx >= 0 && this.optionLabels[mapIdx]) {
            this.optionLabels[mapIdx]!.text = inMega ? `${mapIdx + 1} SOL` : `${mapIdx + 1} GALAXY`;
        }
    }

    readonly innerRadius = RADIAL_HUB_INNER_RADIUS;
    readonly outerRadius = RADIAL_OUTER_RADIUS;

    constructor() {
        this.container.label = "RadialMenuContainer";
        this.container.zIndex = STAGE_Z.RADIAL_MENU;
        this.container.visible = false;

        this.consoleSprite.label = "RadialConsoleSprite";
        this.consoleSprite.anchor.set(0.5, 0.5);
        this.consoleSprite.visible = false;

        this.container.addChild(this.bg);
        this.container.addChild(this.consoleFallback);
        this.container.addChild(this.consoleSprite);
        this.container.addChild(this.wheel);
        this.container.addChild(this.icons);

        this.centerTitle.anchor.set(0.5, 1);
        this.centerSub.anchor.set(0.5, 0);
        this.container.addChild(this.centerTitle);
        this.container.addChild(this.centerSub);

        for (let i = 0; i < RADIAL_OPTIONS.length; i++) {
            const opt = RADIAL_OPTIONS[i]!;
            const text = new PIXI.Text({
                text: `${i + 1} ${opt.label.split(" ")[0]}`,
                style: {
                    fontFamily: CLASSIC_HUD_FONT,
                    fontSize: 9,
                    fill: 0xc8ccd2,
                    align: "center",
                },
            });
            text.anchor.set(0.5, 0.5);
            this.container.addChild(text);
            this.optionLabels.push(text);
        }

        this.loadConsoleAsset();

        this.onPointerMove = (e: PointerEvent) => {
            if (!this.container.visible) return;
            this.mousePos.x = e.clientX;
            this.mousePos.y = e.clientY;
            this.updateSelection();
        };
        this.onPointerDown = (e: PointerEvent) => {
            if (!this.container.visible || e.button !== 0) return;
            e.preventDefault();
            e.stopPropagation();
            this.mousePos.x = e.clientX;
            this.mousePos.y = e.clientY;
            this.updateSelection();
            this.executeCurrent();
        };

        if (typeof window !== "undefined") {
            window.addEventListener("pointermove", this.onPointerMove);
            window.addEventListener("pointerdown", this.onPointerDown, true);
        }
    }

    private handleModalKeyDown(e: KeyboardEvent): boolean {
        if (!this.container.visible) return false;

        const num = parseInt(e.key, 10);
        if (!isNaN(num) && num >= 1 && num <= RADIAL_OPTIONS.length) {
            this.executeIndex(num - 1);
            return true;
        }

        if (e.code === "ArrowDown" || e.code === "ArrowRight" || e.code === "Tab") {
            this.cycleSelection(1);
            return true;
        }

        if (e.code === "ArrowUp" || e.code === "ArrowLeft") {
            this.cycleSelection(-1);
            return true;
        }

        if (e.code === "Enter" || e.code === "Space") {
            if (this.selectedIndex >= 0) {
                this.executeCurrent();
            }
            return true;
        }

        if (e.code === "KeyQ" || e.key === "q" || e.key === "Q") {
            this.hide();
            return true;
        }

        return false;
    }

    private loadConsoleAsset() {
        if (typeof document === "undefined") {
            return;
        }
        void PIXI.Assets.load<PIXI.Texture>(RADIAL_CONSOLE_ASSET_URL)
            .then((texture) => {
                if (this.disposed || !texture || texture === PIXI.Texture.EMPTY) {
                    return;
                }
                this.consoleSprite.texture = texture;
                this.consoleSprite.width = RADIAL_CONSOLE_SIZE;
                this.consoleSprite.height = RADIAL_CONSOLE_SIZE;
                this.consoleSprite.visible = true;
                this.consoleLoaded = true;
                if (this.container.visible) {
                    this.lastDrawnIndex = -2;
                    this.drawWheel();
                }
            })
            .catch(() => {
                // Keep weathered-steel procedural fallback when asset cannot load.
            });
    }

    private readonly onPointerMove: (e: PointerEvent) => void;
    private readonly onPointerDown: (e: PointerEvent) => void;
    private lastDrawnIndex = -2;
    private lastDrawnCenterX = Number.NaN;
    private lastDrawnCenterY = Number.NaN;
    private lastDrawnViewW = 0;
    private lastDrawnViewH = 0;
    private mountParent?: PIXI.Container;

    setMountParent(parent: PIXI.Container | undefined) {
        this.mountParent = parent;
        if (!parent || parent.destroyed) {
            if (!this.container.destroyed) {
                this.container.removeFromParent();
            }
            return;
        }
        if (this.container.visible && !this.container.destroyed) {
            if (this.container.parent !== parent) {
                parent.addChild(this.container);
            }
        } else if (!this.container.destroyed) {
            this.container.removeFromParent();
        }
    }

    dispose() {
        this.disposed = true;
        this.mountParent = undefined;
        domModalManager.close(RADIAL_MENU_MODAL_ID);
        if (!this.consoleSprite.destroyed) {
            this.consoleSprite.texture = PIXI.Texture.EMPTY;
        }
        if (typeof window !== "undefined") {
            window.removeEventListener("pointermove", this.onPointerMove);
            window.removeEventListener("pointerdown", this.onPointerDown, true);
        }
        this.container.destroy({ children: true });
    }

    selectIndex(index: number) {
        const nextIndex = (index < 0 || index >= RADIAL_OPTIONS.length) ? -1 : index;
        if (nextIndex === this.selectedIndex && this.lastDrawnIndex === nextIndex) {
            return;
        }
        this.selectedIndex = nextIndex;
        this.drawWheel();
    }

    cycleSelection(delta: number) {
        const nextIndex = cycleRadialIndex(this.selectedIndex, delta, RADIAL_OPTIONS.length);
        if (nextIndex === this.selectedIndex && this.lastDrawnIndex === nextIndex) {
            return;
        }
        this.selectedIndex = nextIndex;
        this.drawWheel();
    }

    executeIndex(index: number) {
        this.selectIndex(index);
        this.executeCurrent();
    }

    show(centerX: number, centerY: number, viewportWidth?: number, viewportHeight?: number) {
        this.center = { x: centerX, y: centerY };
        this.viewport = {
            width: viewportWidth ?? Math.max(1, centerX * 2),
            height: viewportHeight ?? Math.max(1, centerY * 2),
        };
        if (this.mountParent && !this.mountParent.destroyed && !this.container.destroyed) {
            if (this.container.parent !== this.mountParent) {
                this.mountParent.addChild(this.container);
            }
        }
        this.container.position.set(0, 0);
        this.container.visible = true;
        // Start clean with no stale bay hover carried over from prior openings.
        this.selectedIndex = -1;
        this.lastDrawnIndex = -2;
        domModalManager.open({
            id: RADIAL_MENU_MODAL_ID,
            blockFlightKeys: true,
            trapFocus: false,
            onEscape: () => this.hide(),
            onKeyDown: (e) => this.handleModalKeyDown(e),
        });
        this.drawWheel();
    }

    hide() {
        this.container.visible = false;
        if (this.mountParent && !this.container.destroyed) {
            this.container.removeFromParent();
        }
        this.selectedIndex = -1;
        this.lastDrawnIndex = -2;
        domModalManager.close(RADIAL_MENU_MODAL_ID);
    }

    private updateSelection() {
        const dx = this.mousePos.x - this.center.x;
        const dy = this.mousePos.y - this.center.y;
        const nextIndex = computeRadialSelection(
            dx,
            dy,
            RADIAL_OPTIONS.length,
            this.innerRadius,
            this.outerRadius,
        );
        if (nextIndex === this.selectedIndex
            && this.lastDrawnIndex === nextIndex
            && this.lastDrawnCenterX === this.center.x
            && this.lastDrawnCenterY === this.center.y
            && this.lastDrawnViewW === this.viewport.width
            && this.lastDrawnViewH === this.viewport.height) {
            return;
        }
        this.selectedIndex = nextIndex;
        this.drawWheel();
    }

    private drawWheel() {
        this.lastDrawnIndex = this.selectedIndex;
        this.lastDrawnCenterX = this.center.x;
        this.lastDrawnCenterY = this.center.y;
        this.lastDrawnViewW = this.viewport.width;
        this.lastDrawnViewH = this.viewport.height;
        const numOptions = RADIAL_OPTIONS.length;
        const arc = (Math.PI * 2) / numOptions;

        this.bg.clear();
        this.bg.rect(0, 0, this.viewport.width, this.viewport.height)
            .fill({ color: 0x000000, alpha: 0.45 });

        this.consoleSprite.position.set(this.center.x, this.center.y);
        this.consoleFallback.clear();
        if (!this.consoleLoaded) {
            // Weathered steel procedural fallback matching evn_ui_radial_console geometry
            this.consoleFallback
                .circle(this.center.x, this.center.y, RADIAL_OUTER_RADIUS)
                .fill({ color: 0x26292f, alpha: 0.96 })
                .stroke({ width: 2, color: 0x5c6370, alpha: 0.95 });
            this.consoleFallback
                .circle(this.center.x, this.center.y, RADIAL_BAY_OUTER_RADIUS)
                .fill({ color: 0x101216, alpha: 0.98 })
                .stroke({ width: 1.5, color: 0x4b525c, alpha: 0.9 });
            for (let i = 0; i < numOptions; i++) {
                const spokeAngle = i * arc - Math.PI / 2 - arc / 2;
                this.consoleFallback
                    .moveTo(
                        this.center.x + Math.cos(spokeAngle) * RADIAL_BAY_INNER_RADIUS,
                        this.center.y + Math.sin(spokeAngle) * RADIAL_BAY_INNER_RADIUS,
                    )
                    .lineTo(
                        this.center.x + Math.cos(spokeAngle) * RADIAL_BAY_OUTER_RADIUS,
                        this.center.y + Math.sin(spokeAngle) * RADIAL_BAY_OUTER_RADIUS,
                    )
                    .stroke({ width: 5, color: 0x3b4048, alpha: 0.95 });
            }
            this.consoleFallback
                .circle(this.center.x, this.center.y, RADIAL_HUB_INNER_RADIUS)
                .fill({ color: 0x000000, alpha: 0.98 })
                .stroke({ width: 2, color: 0x5c6370, alpha: 0.95 });
        }

        this.wheel.clear();
        this.icons.clear();

        // Exact 45-degree bays centered at N, NE, E, SE, S, SW, W, NW (spokes at 22.5 deg + k*45 deg)
        const spokePad = 0.055;
        const hiInner = RADIAL_BAY_INNER_RADIUS + 2;
        const hiOuter = RADIAL_BAY_OUTER_RADIUS - 2;

        for (let i = 0; i < numOptions; i++) {
            const midAngle = i * arc - Math.PI / 2;
            const startAngle = midAngle - arc / 2 + spokePad;
            const endAngle = midAngle + arc / 2 - spokePad;
            const isHovered = i === this.selectedIndex;

            if (isHovered) {
                this.wheel.arc(this.center.x, this.center.y, hiOuter, startAngle, endAngle);
                this.wheel.arc(this.center.x, this.center.y, hiInner, endAngle, startAngle, true);
                this.wheel.closePath();
                this.wheel.fill({ color: 0x3a2f14, alpha: 0.82 });
                this.wheel.stroke({ width: 1.5, color: 0xe8df7a, alpha: 0.95 });
            }

            const iconRadius = 96;
            const labelRadius = 123;
            const iconX = this.center.x + Math.cos(midAngle) * iconRadius;
            const iconY = this.center.y + Math.sin(midAngle) * iconRadius;
            const opt = RADIAL_OPTIONS[i]!;
            const iconColor = isHovered ? 0xe8df7a : 0xc8ccd2;

            drawActionIcon(this.icons, opt.id, iconX, iconY, iconColor, isHovered);

            const label = this.optionLabels[i]!;
            label.position.set(
                this.center.x + Math.cos(midAngle) * labelRadius,
                this.center.y + Math.sin(midAngle) * labelRadius,
            );
            label.style.fill = isHovered ? 0xe8df7a : 0xc8ccd2;
            label.style.fontWeight = isHovered ? "bold" : "normal";
        }

        // Subtle amber ring inside the circular black center CRT hub when an option is armed
        if (this.selectedIndex >= 0) {
            this.wheel
                .circle(this.center.x, this.center.y, RADIAL_HUB_INNER_RADIUS - 2)
                .stroke({ width: 1.2, color: 0xe8df7a, alpha: 0.72 });
        }

        this.centerTitle.position.set(this.center.x, this.center.y - 2);
        this.centerSub.position.set(this.center.x, this.center.y + 4);

        if (this.selectedIndex >= 0) {
            const opt = RADIAL_OPTIONS[this.selectedIndex]!;
            const isMapInMega = this.inFfaMega && opt.id === "map";
            this.centerTitle.text = isMapInMega ? "SOL SYSTEM MAP" : opt.label;
            this.centerTitle.style.fill = 0xe8df7a;
            this.centerSub.text = isMapInMega ? "Sol Map (M)" : opt.sublabel;
            this.centerSub.style.fill = 0xd4d4d8;
        } else {
            this.centerTitle.text = "COMMAND DIAL";
            this.centerTitle.style.fill = 0xc8ccd2;
            this.centerSub.text = "Select Bay [1-8]";
            this.centerSub.style.fill = 0x8c8c94;
        }
    }

    executeCurrent() {
        const opt = this.selectedIndex >= 0 ? RADIAL_OPTIONS[this.selectedIndex] : undefined;
        const action = this.onAction;
        this.hide();
        if (opt && action) {
            action(opt);
        }
    }

    onAction?: (option: RadialOption) => void;
}

export const RadialMenuResource = new Resource<RadialMenu>("RadialMenuResource");

function isRadialMenuBlocked(world: World): boolean {
    if (domModalManager.hasOpenModal() || isSpaceportOpen(world)) {
        return true;
    }
    const stage = world.resources.get(Stage);
    if (!stage) {
        return false;
    }
    for (const child of stage.children) {
        if (
            child.visible
            && !child.destroyed
            && (
                (child.zIndex >= STAGE_Z.MODALS && child.zIndex < STAGE_Z.DEATH_AND_FLASH)
                || child.label === "PlayerDeathOverlay"
            )
        ) {
            return true;
        }
    }
    return false;
}

export const RadialMenuSystem = new System({
    name: "RadialMenuSystem",
    events: [EcsControlEvent],
    args: [
        EcsControlEvent,
        RadialMenuResource,
        ScreenSize,
        GetWorld,
        SingletonComponent,
    ] as const,
    step(controlEvents, menu, screenSize, world) {
        const hasRadial = controlEvents.some(e => e.action === "radialMenu" && e.state === "start");
        if (hasRadial) {
            if (menu.container.visible) {
                menu.hide();
            } else if (!isRadialMenuBlocked(world)) {
                const ship = findPlayerShip(world);
                const realmMode = world.resources.get(RealmModeResource);
                const inMega = isFfaMegaRealmMode(realmMode)
                    || Boolean(ship && isFfaMegaMode(ship.entity.components.get(PlayerStateComponent)));
                menu.setFfaMegaMode(inMega);
                menu.show(screenSize.x / 2, screenSize.y / 2, screenSize.x, screenSize.y);
                menu.onAction = (opt) => {
                    const liveShip = findPlayerShip(world);
                    opt.action(world, liveShip?.entity, liveShip?.uuid ?? '');
                };
            }
        }
        const hasSos = controlEvents.some(e => e.action === "sos" && e.state === "start");
        if (hasSos) {
            const ship = findPlayerShip(world);
            sendDistressBeacon(world, ship?.entity);
        }
    },
});

export const RadialGamepadSystem = new System({
    name: "RadialGamepadSystem",
    args: [RadialMenuResource, GetWorld, Optional(Stage), SingletonComponent] as const,
    step(menu, world, stage) {
        if (!menu.container.visible) {
            return;
        }
        const player = findPlayerShip(world);
        if (
            !player
            || player.entity.components.has(PlayerDeathComponent)
            || isSpaceportOpen(world)
            || Boolean(stage?.getChildByLabel("PlayerDeathOverlay")?.visible)
        ) {
            menu.hide();
            return;
        }
        if (typeof navigator === "undefined" || !navigator.getGamepads) {
            return;
        }
        const gamepads = navigator.getGamepads();
        for (let g = 0; g < gamepads.length; g++) {
            const pad = gamepads[g];
            if (!pad) continue;
            const axisX = pad.axes[0] ?? 0;
            const axisY = pad.axes[1] ?? 0;
            const selection = gamepadRadialSelection(axisX, axisY, RADIAL_OPTIONS.length);
            if (selection !== undefined) {
                menu.selectIndex(selection);
            }
            if (pad.buttons[0]?.pressed) {
                menu.executeCurrent();
                break;
            }
            if (pad.buttons[1]?.pressed || pad.buttons[8]?.pressed || pad.buttons[9]?.pressed) {
                menu.hide();
                break;
            }
        }
    },
});

export const RadialMenuPlugin: Plugin = {
    name: "RadialMenuPlugin",
    build(world) {
        const stage = world.resources.get(Stage);
        if (!stage) {
            throw new Error("Expected Stage resource in world");
        }
        const menu = new RadialMenu();
        menu.setMountParent(stage);
        world.resources.set(RadialMenuResource, menu);
        world.addSystem(RadialMenuSystem);
        world.addSystem(RadialGamepadSystem);
    },
    remove(world) {
        world.removeSystem(RadialMenuSystem);
        world.removeSystem(RadialGamepadSystem);
        const menu = world.resources.get(RadialMenuResource);
        if (menu) {
            menu.dispose();
        }
        world.resources.delete(RadialMenuResource);
    },
};
