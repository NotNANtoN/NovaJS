import "jasmine";
import { readResourceFork, Resource, ResourceMap } from "resource_fork";
import { RledResource } from "../../src/resource_parsers/RledResource";
import { PNG } from "pngjs";
import { getPNG, getFrames, applyMask, PNGCustomMatchers } from "./PNGCompare"
import { defaultIDSpace } from "./DefaultIDSpace";
import { fixturePath } from "../../../test/fixture_path";

declare global {
    namespace jasmine {
        interface Matchers<T> {
            toEqualPNG(expected: unknown): boolean
        }
    }
}

jasmine.DEFAULT_TIMEOUT_INTERVAL = 30000; // 30 seconds

describe("RledResource", function() {
    let rf: ResourceMap;
    let starbridge: RledResource;
    let leviathan: RledResource;
    let starbridgePNG: PNG;
    let starbridgeMask: PNG;
    let leviathanPNG: PNG;
    let leviathanMask: PNG;

    // Rleds don't depend on other resources.
    const idSpace = defaultIDSpace;

    beforeEach(async function() {
        jasmine.addMatchers(PNGCustomMatchers);

        starbridgePNG = await getPNG(fixturePath(
            "novajs/novaparse/test/resource_parsers/files/rleds/starbridge.png"));
        starbridgeMask = await getPNG(fixturePath(
            "novajs/novaparse/test/resource_parsers/files/rleds/starbridge_mask.png"));
        leviathanPNG = await getPNG(fixturePath(
            "novajs/novaparse/test/resource_parsers/files/rleds/leviathan.png"));
        leviathanMask = await getPNG(fixturePath(
            "novajs/novaparse/test/resource_parsers/files/rleds/leviathan_mask.png"));

        const dataPath = fixturePath("novaparse/test/resource_parsers/files/rled.ndat");
        rf = await readResourceFork(dataPath, false);

        const rleds = rf.rlëD;
        starbridge = new RledResource(rleds[1010], idSpace);
        leviathan = new RledResource(rleds[1006], idSpace);
        expect(starbridge).toBeDefined();
        expect(leviathan).toBeDefined();
    });

    it("should produce an ordered array of frames", function() {
        const starbridgeApplied = applyMask(starbridgePNG, starbridgeMask);
        const leviathanApplied = applyMask(leviathanPNG, leviathanMask);

        const expectedStarbridgeFrames = getFrames(starbridgeApplied, { width: 48, height: 48 });
        const expectedLeviathanFrames = getFrames(leviathanApplied, { width: 144, height: 144 });

        const parsedStarbridgeFrames = starbridge.frames;
        const parsedLeviathanFrames = leviathan.frames

        expect(parsedStarbridgeFrames.length).toEqual(expectedStarbridgeFrames.length);
        expect(parsedLeviathanFrames.length).toEqual(expectedLeviathanFrames.length);

        for (let i = 0; i < parsedStarbridgeFrames.length; i++) {
            expect(expectedStarbridgeFrames[i]).toEqualPNG(parsedStarbridgeFrames[i]);
        }

        for (let i = 0; i < parsedLeviathanFrames.length; i++) {
            expect(expectedLeviathanFrames[i]).toEqualPNG(parsedLeviathanFrames[i]);
        }
    });

    it("decodes opcode 4 (RLEOpCode_PixelRun) using pixelRun colors rather than stale pixel", function() {
        // Synthesize a 6x2 16-bit RLE sprite with 1 frame:
        // Row 0: opcode 2 writes 1 pure-blue pixel (0x001F), padded to 4 bytes,
        //        then opcode 4 writes a 4-pixel run (8 bytes) alternating pure red (0x7C00)
        //        and pure green (0x03E0), then opcode 3 skips 1 transparent pixel.
        // Row 1: opcode 4 writes an odd-count 3-pixel run (6 bytes) of red/green/red
        //        followed by opcode 3 skipping 3 pixels.
        const words: number[] = [];
        const pushU16 = (v: number) => words.push((v >>> 8) & 0xff, v & 0xff);
        const pushU32 = (v: number) => words.push(
            (v >>> 24) & 0xff,
            (v >>> 16) & 0xff,
            (v >>> 8) & 0xff,
            v & 0xff,
        );

        // Header (16 bytes): width=6, height=2, depth=16, palette=0, frames=1, reserved=6 bytes
        pushU16(6);
        pushU16(2);
        pushU16(16);
        pushU16(0);
        pushU16(1);
        pushU16(0);
        pushU16(0);
        pushU16(0);

        const BLUE_555 = 0x001f;
        const RED_555 = 0x7c00;
        const GREEN_555 = 0x03e0;
        const RED_GREEN_RUN = ((RED_555 << 16) | GREEN_555) >>> 0;

        // Row 0
        pushU32(0x01000000); // opcode 1: LineStart
        pushU32(0x02000002); // opcode 2: PixelData, count = 2 bytes (1 pixel)
        pushU16(BLUE_555);
        pushU16(0x0000); // 4-byte alignment padding
        pushU32(0x04000008); // opcode 4: PixelRun, count = 8 bytes (4 pixels: R, G, R, G)
        pushU32(RED_GREEN_RUN);
        pushU32(0x03000002); // opcode 3: TransparentRun, count = 2 bytes (1 pixel)

        // Row 1
        pushU32(0x01000000); // opcode 1: LineStart
        pushU32(0x04000006); // opcode 4: PixelRun, count = 6 bytes (3 pixels: R, G, R)
        pushU32(RED_GREEN_RUN);
        pushU32(0x03000006); // opcode 3: TransparentRun, count = 6 bytes (3 pixels)

        // EndOfFrame
        pushU32(0x00000000);

        const bytes = new Uint8Array(words);
        const res = new Resource("rlëD", 9999, "Opcode4Test", new DataView(bytes.buffer));
        const rled = new RledResource(res, idSpace);
        const frames = rled.frames;
        expect(frames.length).toBe(1);

        const png = frames[0];
        const px = (x: number, y: number) => {
            const idx = (y * 6 + x) << 2;
            return [png.data[idx], png.data[idx + 1], png.data[idx + 2], png.data[idx + 3]];
        };

        // Row 0: [Blue, Red, Green, Red, Green, Transparent]
        expect(px(0, 0)).toEqual([0, 0, 255, 255]);
        expect(px(1, 0)).toEqual([255, 0, 0, 255]);
        expect(px(2, 0)).toEqual([0, 255, 0, 255]);
        expect(px(3, 0)).toEqual([255, 0, 0, 255]);
        expect(px(4, 0)).toEqual([0, 255, 0, 255]);
        expect(px(5, 0)).toEqual([0, 0, 0, 0]);

        // Row 1: [Red, Green, Red, Transparent, Transparent, Transparent]
        expect(px(0, 1)).toEqual([255, 0, 0, 255]);
        expect(px(1, 1)).toEqual([0, 255, 0, 255]);
        expect(px(2, 1)).toEqual([255, 0, 0, 255]);
        expect(px(3, 1)).toEqual([0, 0, 0, 0]);
    });
});
