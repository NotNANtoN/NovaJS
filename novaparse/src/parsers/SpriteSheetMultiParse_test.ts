import "jasmine";
import { PNG } from "pngjs";
import { RledResource } from "../resource_parsers/RledResource";
import { SpriteSheetMultiParse } from "./SpriteSheetMultiParse";

function makeSolidFrame(width: number, height: number, r: number, g: number, b: number, a = 255): PNG {
    const png = new PNG({ width, height });
    for (let y = 0; y < height; y++) {
        for (let x = 0; x < width; x++) {
            const idx = (width * y + x) << 2;
            png.data[idx] = r;
            png.data[idx + 1] = g;
            png.data[idx + 2] = b;
            png.data[idx + 3] = a;
        }
    }
    return png;
}

function getPixel(png: PNG, x: number, y: number): [number, number, number, number] {
    const idx = (png.width * y + x) << 2;
    return [png.data[idx], png.data[idx + 1], png.data[idx + 2], png.data[idx + 3]];
}

describe("SpriteSheetMultiParse", () => {
    it("uses frame height (not width) for tall non-square frames across multiple rows", async () => {
        const frameWidth = 8;
        const frameHeight = 16;
        const frames: PNG[] = [];
        for (let i = 0; i < 12; i++) {
            frames.push(makeSolidFrame(frameWidth, frameHeight, 10 + i * 15, 20 + i * 10, 200 - i * 10));
        }

        const mockRled = {
            globalID: "nova:9001",
            name: "TallSprite",
            prefix: "nova",
            frames,
        } as unknown as RledResource;

        const result = await SpriteSheetMultiParse(mockRled, () => {});

        // 12 frames with SHEET_LOOP=10 -> 10 cols x 2 rows = 80x32
        expect(result.spriteSheetFrames.meta.size).toEqual({ w: 80, h: 32 });
        expect(result.spriteSheetFrames.frames["nova:9001 0.png"].frame).toEqual({
            x: 0,
            y: 0,
            w: 8,
            h: 16,
        });
        expect(result.spriteSheetFrames.frames["nova:9001 10.png"].frame).toEqual({
            x: 0,
            y: 16,
            w: 8,
            h: 16,
        });
        expect(result.spriteSheetFrames.frames["nova:9001 11.png"].frame).toEqual({
            x: 8,
            y: 16,
            w: 8,
            h: 16,
        });

        const decoded = PNG.sync.read(Buffer.from(result.spriteSheetImage));
        expect(decoded.width).toBe(80);
        expect(decoded.height).toBe(32);

        // Bottom half of row 0 frame 0 (y=12) must not be clobbered by row 1 frame 10.
        expect(getPixel(decoded, 2, 12)).toEqual([10, 20, 200, 255]);
        // Row 1 frame 10 starts at y=16.
        expect(getPixel(decoded, 2, 16 + 12)).toEqual([160, 120, 100, 255]);
        // Row 1 frame 11 starts at x=8, y=16.
        expect(getPixel(decoded, 8 + 2, 16 + 12)).toEqual([175, 130, 90, 255]);
    });

    it("uses frame height (not width) for wide non-square frames", async () => {
        const frames = [
            makeSolidFrame(12, 4, 255, 0, 0),
            makeSolidFrame(12, 4, 0, 255, 0),
        ];

        const mockRled = {
            globalID: "nova:9002",
            name: "WideSprite",
            prefix: "nova",
            frames,
        } as unknown as RledResource;

        const result = await SpriteSheetMultiParse(mockRled, () => {});

        expect(result.spriteSheetFrames.meta.size).toEqual({ w: 24, h: 4 });
        expect(result.spriteSheetFrames.frames["nova:9002 0.png"].frame).toEqual({
            x: 0,
            y: 0,
            w: 12,
            h: 4,
        });
        expect(result.spriteSheetFrames.frames["nova:9002 1.png"].frame).toEqual({
            x: 12,
            y: 0,
            w: 12,
            h: 4,
        });

        const decoded = PNG.sync.read(Buffer.from(result.spriteSheetImage));
        expect(decoded.width).toBe(24);
        expect(decoded.height).toBe(4);
        expect(getPixel(decoded, 1, 3)).toEqual([255, 0, 0, 255]);
        expect(getPixel(decoded, 13, 3)).toEqual([0, 255, 0, 255]);
    });

    it("reads rled.frames only once instead of re-decoding the RLE stream three times", async () => {
        const frames = [makeSolidFrame(4, 4, 128, 64, 32)];
        let getterCalls = 0;
        const mockRled = {
            globalID: "nova:9003",
            name: "SingleDecodeSprite",
            prefix: "nova",
            get frames() {
                getterCalls++;
                return frames;
            },
        } as unknown as RledResource;

        const result = await SpriteSheetMultiParse(mockRled, () => {});
        expect(getterCalls).toBe(1);
        expect(result.spriteSheet.hulls.length).toBe(1);
        expect(Object.keys(result.spriteSheetFrames.frames)).toEqual(["nova:9003 0.png"]);
    });
});
