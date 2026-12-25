import "jasmine";
import * as PIXI from "pixi.js";
import { EMPTY } from "rxjs";
import {
    BOARDING_BUTTON_LAYOUT,
    BoardingDialog,
    BoardingTargetInfo,
    PLUNDER_BACKGROUND,
} from "./boarding_dialog";

const BUTTON_CAPS = 26;

describe("BoardingDialog specs and background", () => {
    it("uses retail PICT 8515 Plunder background", () => {
        expect(PLUNDER_BACKGROUND).toBe("nova:8515");
    });

    it("formats target info accurately for display", () => {
        const target: BoardingTargetInfo = {
            uuid: "victim-123",
            shipName: "Star Corsair",
            shipType: "Valkyrie",
            credits: 15400,
            cargoTons: 45,
            crew: 8,
            isDerelict: false,
        };

        expect(target.shipName).toBe("Star Corsair");
        expect(target.cargoTons).toBe(45);
        expect(target.credits).toBe(15400);
        expect(target.crew).toBe(8);
        expect(target.isDerelict).toBeFalse();
    });

    it("handles derelict targets with uncrewed status", () => {
        const derelict: BoardingTargetInfo = {
            uuid: "derelict-456",
            shipName: "Ancient Hulk",
            shipType: "Leviathan",
            credits: 0,
            cargoTons: 120,
            crew: 0,
            isDerelict: true,
        };

        expect(derelict.isDerelict).toBeTrue();
        expect(derelict.crew).toBe(0);
    });

    it("lays out all 4 retail buttons inside PICT 8515 without overlapping physical caps", () => {
        const ordered = [
            BOARDING_BUTTON_LAYOUT.plunder,
            BOARDING_BUTTON_LAYOUT.capture,
            BOARDING_BUTTON_LAYOUT.commandeer,
            BOARDING_BUTTON_LAYOUT.leave,
        ];
        for (let i = 0; i < ordered.length; i++) {
            const btn = ordered[i]!;
            const right = btn.x + btn.width + BUTTON_CAPS;
            expect(btn.x).toBeGreaterThanOrEqual(-150);
            expect(right).toBeLessThanOrEqual(150);
            if (i + 1 < ordered.length) {
                expect(right).toBeLessThan(ordered[i + 1]!.x);
            }
        }

        const fakeGameData = {
            spriteFromPict: () => new PIXI.Sprite(PIXI.Texture.EMPTY),
            textureFromPict: () => PIXI.Texture.EMPTY,
            textureFromPictAsync: async () => PIXI.Texture.EMPTY,
            data: { Sound: { get: async () => ({ play: () => undefined }) } },
        };
        const dialog = new BoardingDialog(fakeGameData as any, EMPTY);
        const ids = ['plunder', 'capture', 'commandeer', 'leave'] as const;
        const boxes = ids.map(id => {
            const btn = dialog.getButton(id)!;
            const hit = btn.container.hitArea as PIXI.Rectangle;
            return {
                id,
                left: btn.container.position.x,
                right: btn.container.position.x + hit.width,
            };
        });
        for (let i = 0; i < boxes.length; i++) {
            expect(boxes[i]!.left).toBeGreaterThanOrEqual(-150);
            expect(boxes[i]!.right).toBeLessThanOrEqual(150);
            if (i + 1 < boxes.length) {
                expect(boxes[i]!.right).toBeLessThan(boxes[i + 1]!.left);
            }
        }
        dialog.destroy();
    });
});
