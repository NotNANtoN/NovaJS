import "jasmine";
import { Resource } from "resource_fork";
import {
    getDefaultStatusBarColors,
    getDefaultStatusBarDataAreas,
} from "novadatainterface/StatusBarData";
import { getEmptyNovaResources } from "./ResourceHolderBase";
import { INTF_MIN_BYTES, IntfRect, IntfResource } from "./IntfResource";
import { PictResource } from "./PictResource";
import { StatusBarParse } from "../parsers/StatusBarParse";

function writeRect(view: DataView, offset: number, rect: IntfRect): void {
    view.setInt16(offset, rect.top);
    view.setInt16(offset + 2, rect.left);
    view.setInt16(offset + 4, rect.bottom);
    view.setInt16(offset + 6, rect.right);
}

function makeIntfBuffer(spec: {
    brightText: number;
    dimText: number;
    radarArea: IntfRect;
    brightRadar: number;
    dimRadar: number;
    shieldArea: IntfRect;
    shield: number;
    armorArea: IntfRect;
    armor: number;
    fuelArea: IntfRect;
    fuelFull: number;
    fuelPartial: number;
    navArea: IntfRect;
    weapArea: IntfRect;
    targArea: IntfRect;
    cargoArea: IntfRect;
    statusFontBytes: number[];
    statFontSize: number;
    subtitleSize: number;
    statusBkgnd: number;
}): DataView {
    const view = new DataView(new ArrayBuffer(INTF_MIN_BYTES));
    view.setUint32(0, spec.brightText);
    view.setUint32(4, spec.dimText);
    writeRect(view, 8, spec.radarArea);
    view.setUint32(16, spec.brightRadar);
    view.setUint32(20, spec.dimRadar);
    writeRect(view, 24, spec.shieldArea);
    view.setUint32(32, spec.shield);
    writeRect(view, 36, spec.armorArea);
    view.setUint32(44, spec.armor);
    writeRect(view, 48, spec.fuelArea);
    view.setUint32(56, spec.fuelFull);
    view.setUint32(60, spec.fuelPartial);
    writeRect(view, 64, spec.navArea);
    writeRect(view, 72, spec.weapArea);
    writeRect(view, 80, spec.targArea);
    writeRect(view, 88, spec.cargoArea);
    for (let i = 0; i < spec.statusFontBytes.length && i < 64; i++) {
        view.setUint8(96 + i, spec.statusFontBytes[i]);
    }
    view.setInt16(160, spec.statFontSize);
    view.setInt16(162, spec.subtitleSize);
    view.setInt16(164, spec.statusBkgnd);
    return view;
}

describe("IntfResource & StatusBarParse", () => {
    it("parses authentic retail faction ïntf colors, QuickDraw rects, MacRoman font, and PICT background", async () => {
        const idSpace = getEmptyNovaResources();
        const fedPict = new PictResource(
            new Resource("PICT", 701, "Federation HUD", new DataView(new ArrayBuffer(0))),
            idSpace,
        );
        fedPict.globalID = "nova:701";
        fedPict.prefix = "nova";
        idSpace.PICT[701] = fedPict;

        // "Crillee é" in MacRoman
        const fontBytes = [0x43, 0x72, 0x69, 0x6c, 0x6c, 0x65, 0x65, 0x20, 0x8e, 0x00];
        const data = makeIntfBuffer({
            brightText: 0x00e0f0ff,
            dimText: 0x00507090,
            radarArea: { top: 10, left: 12, bottom: 186, right: 188 },
            brightRadar: 0x0090e0ff,
            dimRadar: 0x00305070,
            shieldArea: { top: 200, left: 36, bottom: 208, right: 186 },
            shield: 0x002080ff,
            armorArea: { top: 218, left: 36, bottom: 226, right: 186 },
            armor: 0x00a0b0c0,
            fuelArea: { top: 236, left: 36, bottom: 244, right: 186 },
            fuelFull: 0x0040c040,
            fuelPartial: 0x00206020,
            navArea: { top: 256, left: 10, bottom: 288, right: 186 },
            weapArea: { top: 302, left: 10, bottom: 318, right: 186 },
            targArea: { top: 332, left: 10, bottom: 444, right: 186 },
            cargoArea: { top: 460, left: 10, bottom: 554, right: 186 },
            statusFontBytes: fontBytes,
            statFontSize: 11,
            subtitleSize: 9,
            statusBkgnd: 701,
        });

        const intf = new IntfResource(new Resource("ïntf", 129, "Federation", data), idSpace);
        intf.globalID = "nova:129";
        intf.prefix = "nova";

        const parsed = await StatusBarParse(intf, () => {});
        expect(parsed.id).toBe("nova:129");
        expect(parsed.name).toBe("Federation");
        expect(parsed.image).toBe("nova:701");
        expect(parsed.colors).toEqual({
            brightText: 0xe0f0ff,
            dimText: 0x507090,
            brightRadar: 0x90e0ff,
            dimRadar: 0x305070,
            shield: 0x2080ff,
            armor: 0xa0b0c0,
            fuelFull: 0x40c040,
            fuelPartial: 0x206020,
        });
        expect(parsed.dataAreas).toEqual({
            radar: { position: [12, 10], size: [176, 176] },
            shield: { position: [36, 200], size: [150, 8] },
            armor: { position: [36, 218], size: [150, 8] },
            fuel: { position: [36, 236], size: [150, 8] },
            navigation: { position: [10, 256], size: [176, 32] },
            weapons: { position: [10, 302], size: [176, 16] },
            targeting: { position: [10, 332], size: [176, 112] },
            cargo: { position: [10, 460], size: [176, 94] },
        });
        expect(parsed.statusFont).toBe("Crillee \u00e9");
        expect(parsed.statFontSize).toBe(11);
        expect(parsed.subtitleSize).toBe(9);
    });

    it("respects plugin-scoped StatusBkgnd PICT IDs", async () => {
        const idSpace = getEmptyNovaResources();
        const pluginPict = new PictResource(
            new Resource("PICT", 750, "Plugin HUD", new DataView(new ArrayBuffer(0))),
            idSpace,
        );
        pluginPict.globalID = "customplug:750";
        pluginPict.prefix = "customplug";
        idSpace.PICT[750] = pluginPict;

        const view = new DataView(new ArrayBuffer(INTF_MIN_BYTES));
        view.setInt16(164, 750);
        const intf = new IntfResource(new Resource("ïntf", 140, "PluginHUD", view), idSpace);
        intf.globalID = "customplug:140";
        intf.prefix = "customplug";

        const parsed = await StatusBarParse(intf, () => {});
        expect(parsed.image).toBe("customplug:750");
    });

    it("falls back cleanly to civilian nova:700 and default layout/colors for uninitialized or truncated ïntf resources", async () => {
        const idSpace = getEmptyNovaResources();
        const emptyView = new DataView(new ArrayBuffer(INTF_MIN_BYTES));
        // Simulates EVNEW default template (all zero colors/rects, statusBkgnd=128 with no PICT 128)
        emptyView.setInt16(164, 128);
        const intf = new IntfResource(new Resource("ïntf", 128, "Blank", emptyView), idSpace);
        intf.globalID = "nova:128";
        intf.prefix = "nova";

        const parsed = await StatusBarParse(intf, () => {});
        expect(parsed.image).toBe("nova:700");
        expect(parsed.colors).toEqual(getDefaultStatusBarColors());
        expect(parsed.dataAreas).toEqual(getDefaultStatusBarDataAreas());

        const truncated = new IntfResource(
            new Resource("ïntf", 130, "Short", new DataView(new ArrayBuffer(12))),
            idSpace,
        );
        truncated.globalID = "nova:130";
        truncated.prefix = "nova";
        const parsedShort = await StatusBarParse(truncated, () => {});
        expect(parsedShort.image).toBe("nova:700");
        expect(parsedShort.colors).toEqual(getDefaultStatusBarColors());
        expect(parsedShort.dataAreas).toEqual(getDefaultStatusBarDataAreas());
    });
});
