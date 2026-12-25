import "jasmine";
import { PNG } from "pngjs";
import { readResourceFork, ResourceMap } from "resource_fork";
import { NovaResources } from "../../src/resource_parsers/ResourceHolderBase";
import { PICTParse } from "../../src/resource_parsers/PICTParse";
import { PictResource } from "../../src/resource_parsers/PictResource";
import { getPNG, PNGCustomMatchers } from "./PNGCompare";
import { defaultIDSpace } from "./DefaultIDSpace";
import { fixturePath } from "../../../test/fixture_path";


declare global {
    namespace jasmine {
        interface Matchers<T> {
            toEqualPNG(expected: unknown): boolean
        }
    }
}

describe("PictResource", function() {
    let ship: PictResource;
    let landed: PictResource;
    let statusBar: PictResource;
    let targetImage: PictResource;

    let shipPNG: PNG;
    let landedPNG: PNG;
    let statusBarPNG: PNG;
    let targetImagePNG: PNG;
    let rf: ResourceMap;

    // Picts don't depend on other resources.
    const idSpace: NovaResources = defaultIDSpace;

    beforeEach(async function() {
        jasmine.addMatchers(PNGCustomMatchers);

        shipPNG = await getPNG(fixturePath(
            "novajs/novaparse/test/resource_parsers/files/picts/ship.png"));
        landedPNG = await getPNG(fixturePath(
            "novajs/novaparse/test/resource_parsers/files/picts/landed.png"));
        statusBarPNG = await getPNG(fixturePath(
            "novajs/novaparse/test/resource_parsers/files/picts/statusBar.png"));
        targetImagePNG = await getPNG(fixturePath(
            "novajs/novaparse/test/resource_parsers/files/picts/targetImage.png"));

        const dataPath = fixturePath("novaparse/test/resource_parsers/files/pict.ndat");
        rf = await readResourceFork(dataPath, false);

        const picts = rf.PICT;
        ship = new PictResource(picts[20158], idSpace);
        landed = new PictResource(picts[10034], idSpace);
        statusBar = new PictResource(picts[700], idSpace);
        targetImage = new PictResource(picts[3000], idSpace);
    });

    it("should parse pict into a png", function() {
        expect(ship.png).toEqualPNG(shipPNG);
        expect(landed.png).toEqualPNG(landedPNG);
        expect(statusBar.png).toEqualPNG(statusBarPNG);
        expect(targetImage.png).toEqualPNG(targetImagePNG);
    });

    it("decodes 24-bit (cmpCount=3) and 32-bit (cmpCount=4) PackBits PICT scanlines without truncating channels", function() {
        function buildSyntheticDirectBitsPict(
            width: number,
            height: number,
            cmpCount: 3 | 4,
            scanlines: number[][],
        ): DataView {
            const bytes: number[] = [];
            const pushU8 = (v: number) => bytes.push(v & 0xff);
            const pushU16 = (v: number) => bytes.push((v >>> 8) & 0xff, v & 0xff);
            const pushU32 = (v: number) => bytes.push(
                (v >>> 24) & 0xff,
                (v >>> 16) & 0xff,
                (v >>> 8) & 0xff,
                v & 0xff,
            );
            const pushRect = (y1: number, x1: number, y2: number, x2: number) => {
                pushU16(y1);
                pushU16(x1);
                pushU16(y2);
                pushU16(x2);
            };

            // Unused size word + frame rect
            pushU16(0);
            pushRect(0, 0, height, width);

            // Version 2 marker (0x0011, 0x02FF)
            pushU32(0x001102ff);

            // Extended header opcode (0x0C00) with version 0xFFFE0000
            pushU16(0x0c00);
            pushU32(0xfffe0000);
            pushU32(0x00480000); // hRes 72 dpi
            pushU32(0x00480000); // vRes 72 dpi
            pushRect(0, 0, height, width);

            // DirectBitsRect opcode (0x009A)
            pushU16(0x009a);
            pushU32(0x000000ff); // baseAddress
            pushU16((width * 4) | 0x8000); // rowBytes >= 8 with pixMap flag
            pushRect(0, 0, height, width); // bounds
            pushU16(0); // pmVersion
            pushU16(4); // packType = 4 (PackBits per component)
            pushU32(0); // packSize
            pushU32(0x00480000); // hRes
            pushU32(0x00480000); // vRes
            pushU16(16); // pixelType = RGBDirect
            pushU16(32); // pixelSize
            pushU16(cmpCount);
            pushU16(8); // cmpSize
            pushU32(0); // planeBytes
            pushU32(0); // pmTable
            pushU32(0); // pmReserved

            pushRect(0, 0, height, width); // sourceRect
            pushRect(0, 0, height, width); // destRect
            pushU16(0); // mode

            for (const packed of scanlines) {
                pushU8(packed.length);
                for (const b of packed) {
                    pushU8(b);
                }
            }

            if (bytes.length % 2 === 1) {
                pushU8(0);
            }
            pushU16(0x00ff); // EOF

            return new DataView(new Uint8Array(bytes).buffer);
        }

        // 4x1 24-bit RGB image with PackBits repeat runs for R, G, B planes:
        // Repeat 4 times (count = 256 - 3 = 253): R=0x12, G=0x56, B=0x9A
        const rgb24Packed = [253, 0x12, 253, 0x56, 253, 0x9a];
        const rgb24 = new PICTParse(buildSyntheticDirectBitsPict(4, 1, 3, [rgb24Packed])).PNG;
        expect(rgb24.width).toBe(4);
        expect(rgb24.height).toBe(1);
        for (let x = 0; x < 4; x++) {
            const idx = x << 2;
            expect([rgb24.data[idx], rgb24.data[idx + 1], rgb24.data[idx + 2], rgb24.data[idx + 3]])
                .toEqual([0x12, 0x56, 0x9a, 0xff]);
        }

        // 3x1 32-bit ARGB image with literal PackBits run (count = 11 -> 12 bytes):
        // A=[0x80, 0xA0, 0xFF], R=[0x10, 0x20, 0x30], G=[0x40, 0x50, 0x60], B=[0x70, 0x80, 0x90]
        const argb32Packed = [
            11,
            0x80, 0xa0, 0xff,
            0x10, 0x20, 0x30,
            0x40, 0x50, 0x60,
            0x70, 0x80, 0x90,
        ];
        const argb32 = new PICTParse(buildSyntheticDirectBitsPict(3, 1, 4, [argb32Packed])).PNG;
        expect(argb32.width).toBe(3);
        expect(argb32.height).toBe(1);
        expect([...argb32.data.slice(0, 4)]).toEqual([0x10, 0x40, 0x70, 0x80]);
        expect([...argb32.data.slice(4, 8)]).toEqual([0x20, 0x50, 0x80, 0xa0]);
        expect([...argb32.data.slice(8, 12)]).toEqual([0x30, 0x60, 0x90, 0xff]);
    });
});
