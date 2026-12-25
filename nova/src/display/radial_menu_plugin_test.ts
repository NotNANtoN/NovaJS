import "jasmine";
import { domModalManager } from "../ui/dom_modal_manager";
import { installFakeDom } from "../ui/dom_test_harness";
import {
    computeRadialSelection,
    cycleRadialIndex,
    drawActionIcon,
    gamepadRadialSelection,
    RADIAL_BAY_INNER_RADIUS,
    RADIAL_BAY_OUTER_RADIUS,
    RADIAL_CONSOLE_ASSET_URL,
    RADIAL_HUB_INNER_RADIUS,
    RADIAL_MENU_MODAL_ID,
    RADIAL_OPTIONS,
    RADIAL_OUTER_RADIUS,
    RadialMenu,
} from "./radial_menu_plugin";

describe("Radial menu pure helpers", () => {
    const NUM_OPTIONS = 8;

    describe("computeRadialSelection", () => {
        it("returns -1 when within deadzone or too far", () => {
            expect(computeRadialSelection(0, 0, NUM_OPTIONS, 45, 145)).toBe(-1);
            expect(computeRadialSelection(20, 20, NUM_OPTIONS, 45, 145)).toBe(-1);
            expect(computeRadialSelection(300, 300, NUM_OPTIONS, 45, 145)).toBe(-1);
        });

        it("computes exact 45-degree bays centered at N, NE, E, SE, S, SW, W, NW matching evn_ui_radial_console.webp", () => {
            expect(RADIAL_CONSOLE_ASSET_URL).toBe("/assets/evn_ui_radial_console.webp");
            expect(RADIAL_OUTER_RADIUS).toBeCloseTo(172.6, 1);
            expect(RADIAL_BAY_INNER_RADIUS).toBeCloseTo(73.1, 1);
            expect(RADIAL_BAY_OUTER_RADIUS).toBeCloseTo(140.6, 1);
            expect(RADIAL_HUB_INNER_RADIUS).toBeCloseTo(61.9, 1);

            expect(computeRadialSelection(0, -100, NUM_OPTIONS, 45, 145)).toBe(0);   // N
            expect(computeRadialSelection(80, -80, NUM_OPTIONS, 45, 145)).toBe(1);   // NE
            expect(computeRadialSelection(100, 0, NUM_OPTIONS, 45, 145)).toBe(2);    // E
            expect(computeRadialSelection(80, 80, NUM_OPTIONS, 45, 145)).toBe(3);    // SE
            expect(computeRadialSelection(0, 100, NUM_OPTIONS, 45, 145)).toBe(4);    // S
            expect(computeRadialSelection(-80, 80, NUM_OPTIONS, 45, 145)).toBe(5);   // SW
            expect(computeRadialSelection(-100, 0, NUM_OPTIONS, 45, 145)).toBe(6);   // W
            expect(computeRadialSelection(-80, -80, NUM_OPTIONS, 45, 145)).toBe(7);  // NW
        });

        it("renders backdrop scrim from passed ScreenSize without requiring window globals", () => {
            const menu = new RadialMenu();
            try {
                expect(() => menu.show(640, 360, 1280, 720)).not.toThrow();
                expect(menu.container.visible).toBeTrue();
                menu.selectIndex(2);
                expect((menu as any).centerTitle.text).toBe("ENERGY TRANSFER");
            } finally {
                menu.dispose();
            }
        });

        it("registers with domModalManager so Escape closes only RadialMenu and resets hover cleanly on reopen", () => {
            const dom = installFakeDom();
            const menu = new RadialMenu();
            try {
                let escapeLeaked = false;
                const outerEsc = (e: KeyboardEvent) => {
                    if (e.key === "Escape") escapeLeaked = true;
                };
                window.addEventListener("keydown", outerEsc);
                try {
                    menu.show(640, 360, 1280, 720);
                    expect(domModalManager.top()?.id).toBe(RADIAL_MENU_MODAL_ID);
                    expect(domModalManager.isBlockingFlightKeys()).toBeTrue();
                    expect((menu as any).selectedIndex).toBe(-1);

                    // Select a bay, then close via Escape -> must close RadialMenu without leaking Escape
                    menu.selectIndex(3);
                    dom.dispatchKey("keydown", { key: "Escape", code: "Escape" });
                    expect(menu.container.visible).toBeFalse();
                    expect(domModalManager.isOpen(RADIAL_MENU_MODAL_ID)).toBeFalse();
                    expect(escapeLeaked).toBeFalse();

                    // Reopening starts fresh at -1 (zero stale hover)
                    menu.show(640, 360, 1280, 720);
                    expect((menu as any).selectedIndex).toBe(-1);
                } finally {
                    window.removeEventListener("keydown", outerEsc);
                }
            } finally {
                menu.dispose();
                domModalManager.clear();
                dom.cleanup();
            }
        });
    });

    describe("cycleRadialIndex", () => {
        it("cycles forward and wraps", () => {
            expect(cycleRadialIndex(-1, 1, NUM_OPTIONS)).toBe(0);
            expect(cycleRadialIndex(0, 1, NUM_OPTIONS)).toBe(1);
            expect(cycleRadialIndex(7, 1, NUM_OPTIONS)).toBe(0);
        });

        it("cycles backward and wraps", () => {
            expect(cycleRadialIndex(-1, -1, NUM_OPTIONS)).toBe(7);
            expect(cycleRadialIndex(0, -1, NUM_OPTIONS)).toBe(7);
            expect(cycleRadialIndex(3, -1, NUM_OPTIONS)).toBe(2);
        });
    });

    describe("gamepadRadialSelection", () => {
        it("ignores stick inputs within deadzone threshold", () => {
            expect(gamepadRadialSelection(0, 0, NUM_OPTIONS, 0.4)).toBeUndefined();
            expect(gamepadRadialSelection(0.2, -0.2, NUM_OPTIONS, 0.4)).toBeUndefined();
        });

        it("selects sector when stick pushed past threshold", () => {
            expect(gamepadRadialSelection(0, -0.9, NUM_OPTIONS, 0.4)).toBe(0);
            const rightSector = gamepadRadialSelection(0.9, 0, NUM_OPTIONS, 0.4);
            expect(rightSector).toBeDefined();
            expect(rightSector).toBeGreaterThan(0);
        });
    });

    describe("RADIAL_OPTIONS & custom icon rendering", () => {
        it("defines all 8 tactical in-flight actions with custom icon identifiers", () => {
            expect(RADIAL_OPTIONS.length).toBe(8);
            const expectedIds = ["hail", "board", "transfer", "sos", "coords", "jettison", "map", "directory"];
            expect(RADIAL_OPTIONS.map(o => o.id)).toEqual(expectedIds);
        });

        it("invokes Pixi v8 stroke/circle vector commands for all action icons without throwing", () => {
            const recordedCalls: string[] = [];
            const mockGraphics = {
                stroke(..._args: any[]) { recordedCalls.push("stroke"); return this; },
                fill(..._args: any[]) { recordedCalls.push("fill"); return this; },
                moveTo(..._args: any[]) { recordedCalls.push("moveTo"); return this; },
                lineTo(..._args: any[]) { recordedCalls.push("lineTo"); return this; },
                arc(..._args: any[]) { recordedCalls.push("arc"); return this; },
                circle(..._args: any[]) { recordedCalls.push("circle"); return this; },
                rect(..._args: any[]) { recordedCalls.push("rect"); return this; },
                closePath(..._args: any[]) { recordedCalls.push("closePath"); return this; },
            } as any;

            for (const opt of RADIAL_OPTIONS) {
                recordedCalls.length = 0;
                expect(() => drawActionIcon(mockGraphics, opt.id, 100, 100, 0xffcc88, false)).not.toThrow();
                expect(recordedCalls).toContain("stroke");

                recordedCalls.length = 0;
                expect(() => drawActionIcon(mockGraphics, opt.id, 100, 100, 0xffea00, true)).not.toThrow();
                expect(recordedCalls).toContain("stroke");
            }
        });
    });
});
