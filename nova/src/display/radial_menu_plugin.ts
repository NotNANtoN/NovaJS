import { GetWorld } from "nova_ecs/arg_types";
import { Entity } from "nova_ecs/entity";
import { MovementStateComponent } from "nova_ecs/plugins/movement_plugin";
import { broadcastChat } from "nova_ecs/plugins/multiplayer_plugin";
import { Plugin } from "nova_ecs/plugin";
import { Resource } from "nova_ecs/resource";
import { System } from "nova_ecs/system";
import { SingletonComponent, World } from "nova_ecs/world";
import * as PIXI from "pixi.js";
import { EcsControlEvent } from "../nova_plugin/controls_plugin";
import { ControlStateEvent } from "../nova_plugin/control_state_event";
import { PlayerShipSelector } from "../nova_plugin/player_ship_plugin";
import { PlayerStateComponent } from "../nova_plugin/player_state";
import { ScreenSize } from "./screen_size_plugin";
import { STAGE_Z } from "./stage_layers";
import { Stage } from "./stage_resource";
import { OpenPilotDirectoryEvent } from "./wing_hud_plugin";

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
        sublabel: "Wing & Transponders",
        icon: "directory",
        action: (world) => {
            world.emitNow(OpenPilotDirectoryEvent, undefined);
        },
    },
];

export type RadialActionId = typeof RADIAL_OPTIONS[number]['id'];

export function computeRadialSelection(
    dx: number,
    dy: number,
    numOptions: number,
    innerRadius = 45,
    outerRadius = 145,
): number {
    const dist = Math.hypot(dx, dy);
    if (dist < innerRadius || dist > outerRadius + 40) {
        return -1;
    }
    const arc = (Math.PI * 2) / numOptions;
    let angle = Math.atan2(dy, dx) + Math.PI / 2;
    if (angle < 0) angle += Math.PI * 2;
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
    let angle = Math.atan2(axisY, axisX) + Math.PI / 2;
    if (angle < 0) angle += Math.PI * 2;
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

export function sendDistressBeacon(world: World, playerEntity?: Entity) {
    const resolved = resolvePlayerEntity(world, playerEntity);
    const mov = resolved?.components.get(MovementStateComponent);
    const state = resolved?.components.get(PlayerStateComponent);
    const name = state?.pilotName || "Captain";
    const system = state?.currentSystem || "nova:130";
    const x = Math.round(mov?.position.x ?? 0);
    const y = Math.round(mov?.position.y ?? 0);
    const text = `MAYDAY! Disabled at (${x}, ${y}) in ${system}! Requesting immediate assistance!`;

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
    const x = Math.round(mov?.position.x ?? 0);
    const y = Math.round(mov?.position.y ?? 0);
    const text = `Current position in ${system}: (${x}, ${y})`;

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
    const strokeWidth = isHovered ? 2 : 1.5;

    switch (id) {
        case "hail": {
            // Comms Antenna Dish & Broadcast Signal
            g.arc(cx - 3, cy + 1, 8, -Math.PI * 0.45, Math.PI * 0.45, false);
            g.moveTo(cx - 7, cy + 9);
            g.lineTo(cx - 3, cy + 1);
            g.moveTo(cx - 3, cy + 1);
            g.lineTo(cx + 4, cy + 1);
            g.stroke({ width: strokeWidth, color, alpha: 1 });
            g.arc(cx + 4, cy + 1, 5, -Math.PI * 0.35, Math.PI * 0.35, false)
                .stroke({ width: strokeWidth, color, alpha: 0.9 });
            g.arc(cx + 4, cy + 1, 9, -Math.PI * 0.35, Math.PI * 0.35, false)
                .stroke({ width: strokeWidth, color, alpha: 0.55 });
            break;
        }
        case "board": {
            // Boarding Grapple & Airlock Clamps
            g.circle(cx, cy, 4)
                .fill({ color: 0x0e0c0c, alpha: 0.8 })
                .stroke({ width: strokeWidth, color, alpha: 1 });
            // Left grappling jaw
            g.moveTo(cx - 4, cy - 7);
            g.lineTo(cx - 10, cy - 2);
            g.lineTo(cx - 9, cy + 5);
            g.lineTo(cx - 4, cy + 8);
            g.lineTo(cx - 2, cy + 5);
            // Right grappling jaw
            g.moveTo(cx + 4, cy - 7);
            g.lineTo(cx + 10, cy - 2);
            g.lineTo(cx + 9, cy + 5);
            g.lineTo(cx + 4, cy + 8);
            g.lineTo(cx + 2, cy + 5);
            // Hydraulic hinge links
            g.moveTo(cx - 4, cy - 1);
            g.lineTo(cx + 4, cy - 1);
            g.stroke({ width: strokeWidth, color, alpha: 1 });
            break;
        }
        case "transfer": {
            // Energy Lightning Bolt & Power Conduit
            g.moveTo(cx + 2, cy - 10);
            g.lineTo(cx - 6, cy - 1);
            g.lineTo(cx - 1, cy - 1);
            g.lineTo(cx - 4, cy + 10);
            g.lineTo(cx + 6, cy + 1);
            g.lineTo(cx + 1, cy + 1);
            g.closePath();
            g.fill({ color, alpha: isHovered ? 0.35 : 0.15 })
                .stroke({ width: strokeWidth, color, alpha: 1 });
            break;
        }
        case "sos": {
            // Emergency Mayday Warning Beacon
            g.moveTo(cx, cy - 10);
            g.lineTo(cx + 10, cy);
            g.lineTo(cx, cy + 10);
            g.lineTo(cx - 10, cy);
            g.closePath();
            g.moveTo(cx, cy - 5);
            g.lineTo(cx, cy + 1);
            g.stroke({ width: strokeWidth, color, alpha: 1 });
            g.circle(cx, cy + 4.5, 1.3).fill({ color, alpha: 1 });
            break;
        }
        case "coords": {
            // Navigational Waypoint & Crosshair Reticle
            g.circle(cx, cy, 7);
            g.moveTo(cx, cy - 10);
            g.lineTo(cx, cy - 4);
            g.moveTo(cx, cy + 4);
            g.lineTo(cx, cy + 10);
            g.moveTo(cx - 10, cy);
            g.lineTo(cx - 4, cy);
            g.moveTo(cx + 4, cy);
            g.lineTo(cx + 10, cy);
            g.stroke({ width: strokeWidth, color, alpha: 1 });
            g.moveTo(cx, cy - 2);
            g.lineTo(cx + 2, cy);
            g.lineTo(cx, cy + 2);
            g.lineTo(cx - 2, cy);
            g.closePath();
            g.fill({ color, alpha: 0.9 }).stroke({ width: 1, color, alpha: 1 });
            break;
        }
        case "jettison": {
            // Cargo Canister Pod with Ejection Thrust
            g.rect(cx - 7, cy - 8, 14, 10);
            g.moveTo(cx - 7, cy - 4);
            g.lineTo(cx + 7, cy - 4);
            g.moveTo(cx - 4, cy + 4);
            g.lineTo(cx, cy + 8);
            g.lineTo(cx + 4, cy + 4);
            g.moveTo(cx - 4, cy + 7);
            g.lineTo(cx, cy + 11);
            g.lineTo(cx + 4, cy + 7);
            g.stroke({ width: strokeWidth, color, alpha: 1 });
            break;
        }
        case "map": {
            // Galaxy Hyperlane Map & Constellation Nodes
            g.moveTo(cx - 7, cy + 6);
            g.lineTo(cx - 5, cy - 5);
            g.lineTo(cx + 4, cy - 7);
            g.lineTo(cx + 8, cy + 4);
            g.lineTo(cx - 7, cy + 6);
            g.stroke({ width: 1, color, alpha: 0.65 });
            g.circle(cx - 7, cy + 6, 2);
            g.circle(cx - 5, cy - 5, 2);
            g.circle(cx + 8, cy + 4, 2);
            g.fill({ color: 0x0e0c0c, alpha: 1 })
                .stroke({ width: strokeWidth, color, alpha: 1 });
            g.circle(cx + 4, cy - 7, 3)
                .fill({ color, alpha: 1 })
                .stroke({ width: strokeWidth, color, alpha: 1 });
            break;
        }
        case "directory": {
            // Pilot Roster / Commander Wings & Shield
            g.moveTo(cx - 4, cy - 6);
            g.lineTo(cx + 4, cy - 6);
            g.lineTo(cx + 4, cy + 1);
            g.lineTo(cx, cy + 6);
            g.lineTo(cx - 4, cy + 1);
            g.closePath();
            g.moveTo(cx - 4, cy - 4);
            g.lineTo(cx - 10, cy - 7);
            g.moveTo(cx - 4, cy - 1);
            g.lineTo(cx - 10, cy - 3);
            g.moveTo(cx - 4, cy + 2);
            g.lineTo(cx - 9, cy + 1);
            g.moveTo(cx + 4, cy - 4);
            g.lineTo(cx + 10, cy - 7);
            g.moveTo(cx + 4, cy - 1);
            g.lineTo(cx + 10, cy - 3);
            g.moveTo(cx + 4, cy + 2);
            g.lineTo(cx + 9, cy + 1);
            g.stroke({ width: strokeWidth, color, alpha: 1 });
            break;
        }
        default: {
            g.circle(cx, cy, 6).stroke({ width: strokeWidth, color, alpha: 1 });
            break;
        }
    }
}

export class RadialMenu {
    readonly container = new PIXI.Container();
    private readonly bg = new PIXI.Graphics();
    private readonly wheel = new PIXI.Graphics();
    private readonly icons = new PIXI.Graphics();
    private readonly centerCircle = new PIXI.Graphics();
    private readonly centerTitle = new PIXI.Text({
        text: "",
        style: {
            fontFamily: "Geneva, Arial, sans-serif",
            fontSize: 13,
            fontWeight: "bold",
            fill: 0xffd588,
            align: "center",
        },
    });
    private readonly centerSub = new PIXI.Text({
        text: "",
        style: {
            fontFamily: "Geneva, Arial, sans-serif",
            fontSize: 10,
            fill: 0xbbbbbb,
            align: "center",
        },
    });
    private readonly optionLabels: PIXI.Text[] = [];

    private selectedIndex = -1;
    private mousePos = { x: 0, y: 0 };
    private center = { x: 400, y: 300 };

    readonly innerRadius = 45;
    readonly outerRadius = 145;

    constructor() {
        this.container.label = "RadialMenuContainer";
        this.container.zIndex = STAGE_Z.RADIAL_MENU;
        this.container.visible = false;

        this.container.addChild(this.bg);
        this.container.addChild(this.wheel);
        this.container.addChild(this.icons);
        this.container.addChild(this.centerCircle);

        this.centerTitle.anchor.set(0.5, 0.7);
        this.centerSub.anchor.set(0.5, -0.4);
        this.container.addChild(this.centerTitle);
        this.container.addChild(this.centerSub);

        for (let i = 0; i < RADIAL_OPTIONS.length; i++) {
            const opt = RADIAL_OPTIONS[i];
            const text = new PIXI.Text({
                text: `[${i + 1}] ${opt.label.split(" ")[0]}`,
                style: {
                    fontFamily: "Geneva, Arial, sans-serif",
                    fontSize: 10,
                    fill: 0xd0c4b2,
                    align: "center",
                },
            });
            text.anchor.set(0.5, 0.5);
            this.container.addChild(text);
            this.optionLabels.push(text);
        }

        this.onMouseMove = (e: MouseEvent) => {
            if (!this.container.visible) return;
            this.mousePos.x = e.clientX;
            this.mousePos.y = e.clientY;
            this.updateSelection();
        };
        this.onMouseDown = (e: MouseEvent) => {
            if (!this.container.visible || e.button !== 0) return;
            this.executeCurrent();
        };
        this.onKeyDown = (e: KeyboardEvent) => {
            if (!this.container.visible) return;

            const num = parseInt(e.key, 10);
            if (!isNaN(num) && num >= 1 && num <= RADIAL_OPTIONS.length) {
                e.preventDefault();
                e.stopPropagation();
                this.executeIndex(num - 1);
                return;
            }

            if (e.code === "ArrowDown" || e.code === "ArrowRight" || e.code === "Tab") {
                e.preventDefault();
                e.stopPropagation();
                this.cycleSelection(1);
                return;
            }

            if (e.code === "ArrowUp" || e.code === "ArrowLeft") {
                e.preventDefault();
                e.stopPropagation();
                this.cycleSelection(-1);
                return;
            }

            if (e.code === "Enter" || e.code === "Space") {
                e.preventDefault();
                e.stopPropagation();
                if (this.selectedIndex >= 0) {
                    this.executeCurrent();
                }
                return;
            }

            if (e.code === "Escape" || e.code === "KeyQ") {
                e.preventDefault();
                e.stopPropagation();
                this.hide();
                return;
            }
        };

        if (typeof window !== "undefined") {
            window.addEventListener("mousemove", this.onMouseMove);
            window.addEventListener("mousedown", this.onMouseDown);
            window.addEventListener("keydown", this.onKeyDown);
        }
    }

    private readonly onMouseMove: (e: MouseEvent) => void;
    private readonly onMouseDown: (e: MouseEvent) => void;
    private readonly onKeyDown: (e: KeyboardEvent) => void;
    private lastDrawnIndex = -2;
    private lastDrawnCenterX = Number.NaN;
    private lastDrawnCenterY = Number.NaN;

    dispose() {
        if (typeof window !== "undefined") {
            window.removeEventListener("mousemove", this.onMouseMove);
            window.removeEventListener("mousedown", this.onMouseDown);
            window.removeEventListener("keydown", this.onKeyDown);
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

    show(centerX: number, centerY: number) {
        this.center = { x: centerX, y: centerY };
        this.container.position.set(0, 0);
        this.container.visible = true;
        this.lastDrawnIndex = -2;
        this.updateSelection();
    }

    hide() {
        this.container.visible = false;
        this.selectedIndex = -1;
        this.lastDrawnIndex = -2;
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
            && this.lastDrawnCenterY === this.center.y) {
            return;
        }
        this.selectedIndex = nextIndex;
        this.drawWheel();
    }

    private drawWheel() {
        this.lastDrawnIndex = this.selectedIndex;
        this.lastDrawnCenterX = this.center.x;
        this.lastDrawnCenterY = this.center.y;
        const numOptions = RADIAL_OPTIONS.length;
        const arc = (Math.PI * 2) / numOptions;

        this.bg.clear();
        this.bg.rect(0, 0, window.innerWidth, window.innerHeight).fill({ color: 0x000000, alpha: 0.4 });

        this.wheel.clear();
        this.icons.clear();
        this.centerCircle.clear();

        // Draw sectors
        for (let i = 0; i < numOptions; i++) {
            const startAngle = i * arc - Math.PI / 2;
            const endAngle = (i + 1) * arc - Math.PI / 2;
            const isHovered = i === this.selectedIndex;

            this.wheel.arc(this.center.x, this.center.y, this.outerRadius, startAngle, endAngle);
            this.wheel.arc(this.center.x, this.center.y, this.innerRadius, endAngle, startAngle, true);
            this.wheel.closePath();
            this.wheel.fill({ color: isHovered ? 0x6e201c : 0x181414, alpha: isHovered ? 0.95 : 0.85 });
            this.wheel.stroke({ width: isHovered ? 2 : 1, color: isHovered ? 0xffcc88 : 0x4d4943, alpha: 0.9 });

            const midAngle = startAngle + arc / 2;
            const iconRadius = 82;
            const labelRadius = 118;

            const iconX = this.center.x + Math.cos(midAngle) * iconRadius;
            const iconY = this.center.y + Math.sin(midAngle) * iconRadius;
            const opt = RADIAL_OPTIONS[i];
            const iconColor = isHovered ? 0xffea00 : 0xd5c8b5;

            drawActionIcon(this.icons, opt.id, iconX, iconY, iconColor, isHovered);

            const label = this.optionLabels[i];
            label.position.set(
                this.center.x + Math.cos(midAngle) * labelRadius,
                this.center.y + Math.sin(midAngle) * labelRadius,
            );
            label.style.fill = isHovered ? 0xffea00 : 0xe0d6c8;
            label.style.fontWeight = isHovered ? "bold" : "normal";
        }

        // Draw center
        this.centerCircle.circle(this.center.x, this.center.y, this.innerRadius)
            .fill({ color: 0x0e0c0c, alpha: 0.95 })
            .stroke({ width: 2, color: this.selectedIndex >= 0 ? 0xffbb55 : 0x666666, alpha: 1 });

        this.centerTitle.position.set(this.center.x, this.center.y);
        this.centerSub.position.set(this.center.x, this.center.y);

        if (this.selectedIndex >= 0) {
            const opt = RADIAL_OPTIONS[this.selectedIndex];
            this.centerTitle.text = opt.label;
            this.centerSub.text = opt.sublabel;
        } else {
            this.centerTitle.text = "ACTIONS";
            this.centerSub.text = "Hover option";
        }
    }

    executeCurrent() {
        if (this.selectedIndex >= 0 && this.onAction) {
            const opt = RADIAL_OPTIONS[this.selectedIndex];
            this.onAction(opt);
        }
        this.hide();
    }

    onAction?: (option: RadialOption) => void;
}

export const RadialMenuResource = new Resource<RadialMenu>("RadialMenuResource");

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
            } else {
                menu.show(screenSize.x / 2, screenSize.y / 2);
                menu.onAction = (opt) => {
                    const ship = findPlayerShip(world);
                    opt.action(world, ship?.entity, ship?.uuid ?? '');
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
    args: [RadialMenuResource, SingletonComponent] as const,
    step(menu) {
        if (!menu.container.visible || typeof navigator === "undefined" || !navigator.getGamepads) {
            return;
        }
        const gamepads = navigator.getGamepads();
        for (let g = 0; g < gamepads.length; g++) {
            const pad = gamepads[g];
            if (!pad) continue;
            // Left Stick direction
            const axisX = pad.axes[0] ?? 0;
            const axisY = pad.axes[1] ?? 0;
            const selection = gamepadRadialSelection(axisX, axisY, RADIAL_OPTIONS.length);
            if (selection !== undefined) {
                menu.selectIndex(selection);
            }
            // Button 0 (A / Cross) -> Execute
            if (pad.buttons[0]?.pressed) {
                menu.executeCurrent();
                break;
            }
            // Button 1 (B / Circle) -> Close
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
        stage.addChild(menu.container);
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
