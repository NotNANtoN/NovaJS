import "jasmine";
import { NovaIDNotFoundError } from "novadatainterface/NovaDataInterface";
import {
    getDefaultStatusBarColors,
    getDefaultStatusBarDataAreas,
} from "novadatainterface/StatusBarData";
import type { NovaParse } from "../NovaParse";
import { fixturePath } from "../../test/fixture_path";

describe("NovaParse fidelity & prototype safety", () => {
    let np: NovaParse;

    beforeAll(async () => {
        for (const name of [
            "Lame", "Presets", "GainAnalysis", "QuantizePVT", "Quantize",
            "Takehiro", "Reservoir", "MPEGMode", "BitStream",
        ]) {
            (globalThis as Record<string, unknown>)[name] = undefined;
        }
        const { NovaParse: NovaParseCtor } = await import("../NovaParse");
        np = new NovaParseCtor(fixturePath("novaparse/test/novaParseTestFilesystem"), false);
        await np.ids;
    });

    it("falls back to default civilian StatusBar layout/colors/image for uninitialized fixture ïntf", async () => {
        const sb128 = await np.data.StatusBar.get("nova:128");
        expect(sb128.colors).toEqual(getDefaultStatusBarColors());
        expect(sb128.dataAreas).toEqual(getDefaultStatusBarDataAreas());
        expect(sb128.image).toBe("nova:700");
        expect(sb128.statusFont).toBe("Geneva");
        expect(sb128.statFontSize).toBe(12);
        expect(sb128.subtitleSize).toBe(10);
    });

    it("throws NovaIDNotFoundError for Object.prototype keys like constructor, toString, and __proto__", async () => {
        for (const key of ["constructor", "toString", "valueOf", "hasOwnProperty", "__proto__"]) {
            await expectAsync(np.data.Ship.get(key)).toBeRejectedWithError(NovaIDNotFoundError);
            await expectAsync(np.data.StatusBar.get(key)).toBeRejectedWithError(NovaIDNotFoundError);
        }
    });
});
