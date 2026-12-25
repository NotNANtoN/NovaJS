import "jasmine";
import { Resource } from "resource_fork";
import { getEmptyNovaResources } from "./ResourceHolderBase";
import { CharResource } from "./CharResource";
import { CronResource } from "./CronResource";
import { DescResource } from "./DescResource";
import { FletResource } from "./FletResource";
import { GovtResource } from "./GovtResource";
import { MisnResource } from "./MisnResource";
import { OopsResource } from "./OopsResource";
import { OutfResource } from "./OutfResource";
import { RankResource } from "./RankResource";
import { ShipResource } from "./ShipResource";
import { SpobResource } from "./SpobResource";
import { StrhResource } from "./StrhResource";
import { SystResource } from "./SystResource";
import { MissionParse } from "../parsers/MissionParse";

// MacRoman sample with smart quotes (“ ” ‘ ’), em-dash (—), ellipsis (…),
// and accented characters (é, ü, ñ, ï).
const MACROMAN_SAMPLE_BYTES = [
    0xd2, // “
    0x43, 0x61, 0x66, 0x8e, // Café
    0xd1, // —
    0x64, 0xd5, 0x88, // d’à
    0x9f, 0x96, 0x95, // üñï
    0xc9, // …
    0xd3, // ”
];
const MACROMAN_SAMPLE_TEXT = "\u201cCaf\u00e9\u2014d\u2019\u00e0\u00fc\u00f1\u00ef\u2026\u201d";

function writeBytes(view: DataView, offset: number, bytes: number[], trailingNul = true): void {
    for (let i = 0; i < bytes.length; i++) {
        view.setUint8(offset + i, bytes[i]);
    }
    if (trailingNul && offset + bytes.length < view.byteLength) {
        view.setUint8(offset + bytes.length, 0);
    }
}

describe("MacRoman resource decoding", () => {
    it("decodes MacRoman high bytes accurately in DescResource and handles very long descriptions without stack overflow", () => {
        const idSpace = getEmptyNovaResources();
        const buf = new ArrayBuffer(MACROMAN_SAMPLE_BYTES.length + 3);
        const view = new DataView(buf);
        writeBytes(view, 0, MACROMAN_SAMPLE_BYTES);
        view.setInt16(MACROMAN_SAMPLE_BYTES.length + 1, 4214);

        const desc = new DescResource(new Resource("dësc", 128, "MacDesc", view), idSpace);
        expect(desc.text).toBe(MACROMAN_SAMPLE_TEXT);
        expect(desc.graphic).toBe(4214);

        // Long buffer (> 130k bytes) that would overflow Function.prototype.apply
        const longLen = 150_000;
        const longBytes = new Uint8Array(longLen + 1);
        longBytes.fill(0x8e, 0, longLen); // 'é' in MacRoman
        longBytes[longLen] = 0;
        const longDesc = new DescResource(
            new Resource("dësc", 129, "LongDesc", new DataView(longBytes.buffer)),
            idSpace,
        );
        expect(longDesc.text.length).toBe(longLen);
        expect(longDesc.text[0]).toBe("\u00e9");
        expect(longDesc.text[longLen - 1]).toBe("\u00e9");
    });

    it("decodes MacRoman high bytes in StrhResource and MissionParse STR# 4001 cargo names", async () => {
        const idSpace = getEmptyNovaResources();
        const strhBuf = new ArrayBuffer(2 + 1 + MACROMAN_SAMPLE_BYTES.length);
        const strhView = new DataView(strhBuf);
        strhView.setUint16(0, 1);
        strhView.setUint8(2, MACROMAN_SAMPLE_BYTES.length);
        writeBytes(strhView, 3, MACROMAN_SAMPLE_BYTES, false);

        const strh = new StrhResource(new Resource("STR#", 4001, "Cargo", strhView), idSpace);
        expect(strh.strings).toEqual([MACROMAN_SAMPLE_TEXT]);

        idSpace.STRH[4001] = strh;
        const misnView = new DataView(new ArrayBuffer(1960));
        misnView.setInt16(16, 0); // cargoType = 0 -> first entry in STR# 4001
        misnView.setInt16(52, -1); // briefText
        misnView.setInt16(54, -1); // quickBrief
        misnView.setInt16(56, -1);
        misnView.setInt16(58, -1);
        misnView.setInt16(60, -1);
        misnView.setInt16(62, -1);
        misnView.setInt16(68, -1);
        misnView.setInt16(88, -1);
        writeBytes(misnView, 1887, MACROMAN_SAMPLE_BYTES); // acceptButton
        writeBytes(misnView, 1919, MACROMAN_SAMPLE_BYTES); // refuseButton

        const misn = new MisnResource(new Resource("mïsn", 128, "MacMisn", misnView), idSpace);
        misn.globalID = "nova:128";
        misn.prefix = "nova";
        expect(misn.acceptButton).toBe(MACROMAN_SAMPLE_TEXT);
        expect(misn.refuseButton).toBe(MACROMAN_SAMPLE_TEXT);

        const parsed = await MissionParse(misn, () => {});
        expect(parsed.cargo).toBe(MACROMAN_SAMPLE_TEXT);
    });

    it("decodes MacRoman high bytes across Char, Cron, Flet, Govt, Oops, Outf, Rank, Ship, Spob, and Syst resources", () => {
        const idSpace = getEmptyNovaResources();

        const charView = new DataView(new ArrayBuffer(362));
        writeBytes(charView, 50, MACROMAN_SAMPLE_BYTES);
        writeBytes(charView, 314, MACROMAN_SAMPLE_BYTES);
        writeBytes(charView, 330, MACROMAN_SAMPLE_BYTES);
        const charRes = new CharResource(new Resource("chär", 128, "Char", charView), idSpace);
        expect(charRes.onStart).toBe(MACROMAN_SAMPLE_TEXT);
        expect(charRes.datePrefix).toBe(MACROMAN_SAMPLE_TEXT);
        expect(charRes.dateSuffix).toBe(MACROMAN_SAMPLE_TEXT);

        const cronView = new DataView(new ArrayBuffer(824));
        writeBytes(cronView, 24, MACROMAN_SAMPLE_BYTES);
        writeBytes(cronView, 279, MACROMAN_SAMPLE_BYTES);
        writeBytes(cronView, 534, MACROMAN_SAMPLE_BYTES);
        const cronRes = new CronResource(new Resource("crön", 128, "Cron", cronView), idSpace);
        expect(cronRes.enableOn).toBe(MACROMAN_SAMPLE_TEXT);
        expect(cronRes.onStart).toBe(MACROMAN_SAMPLE_TEXT);
        expect(cronRes.onEnd).toBe(MACROMAN_SAMPLE_TEXT);

        const fletView = new DataView(new ArrayBuffer(306));
        writeBytes(fletView, 30, MACROMAN_SAMPLE_BYTES);
        const fletRes = new FletResource(new Resource("flët", 128, "Flet", fletView), idSpace);
        expect(fletRes.appearOn).toBe(MACROMAN_SAMPLE_TEXT);

        const govtView = new DataView(new ArrayBuffer(192));
        writeBytes(govtView, 52, MACROMAN_SAMPLE_BYTES);
        writeBytes(govtView, 68, MACROMAN_SAMPLE_BYTES);
        writeBytes(govtView, 100, MACROMAN_SAMPLE_BYTES);
        const govtRes = new GovtResource(new Resource("gövt", 128, "Govt", govtView), idSpace);
        expect(govtRes.commName).toBe(MACROMAN_SAMPLE_TEXT);
        expect(govtRes.targetName).toBe(MACROMAN_SAMPLE_TEXT);
        expect(govtRes.mediumName).toBe(MACROMAN_SAMPLE_TEXT);

        const oopsView = new DataView(new ArrayBuffer(282));
        writeBytes(oopsView, 10, MACROMAN_SAMPLE_BYTES);
        const oopsRes = new OopsResource(new Resource("öops", 128, "Oops", oopsView), idSpace);
        expect(oopsRes.activateOn).toBe(MACROMAN_SAMPLE_TEXT);

        const outfView = new DataView(new ArrayBuffer(812));
        writeBytes(outfView, 46, MACROMAN_SAMPLE_BYTES);
        writeBytes(outfView, 301, MACROMAN_SAMPLE_BYTES);
        writeBytes(outfView, 556, MACROMAN_SAMPLE_BYTES);
        const outfRes = new OutfResource(new Resource("oütf", 128, "Outf", outfView), idSpace);
        expect(outfRes.availabilityNCB).toBe(MACROMAN_SAMPLE_TEXT);
        expect(outfRes.onPurchase).toBe(MACROMAN_SAMPLE_TEXT);
        expect(outfRes.onSell).toBe(MACROMAN_SAMPLE_TEXT);

        const rankView = new DataView(new ArrayBuffer(152));
        writeBytes(rankView, 24, MACROMAN_SAMPLE_BYTES);
        writeBytes(rankView, 88, MACROMAN_SAMPLE_BYTES);
        const rankRes = new RankResource(new Resource("ränk", 128, "Rank", rankView), idSpace);
        expect(rankRes.convName).toBe(MACROMAN_SAMPLE_TEXT);
        expect(rankRes.shortName).toBe(MACROMAN_SAMPLE_TEXT);

        const shipView = new DataView(new ArrayBuffer(1844));
        writeBytes(shipView, 1486, MACROMAN_SAMPLE_BYTES);
        writeBytes(shipView, 1550, MACROMAN_SAMPLE_BYTES);
        writeBytes(shipView, 1582, MACROMAN_SAMPLE_BYTES);
        writeBytes(shipView, 1766, MACROMAN_SAMPLE_BYTES);
        const shipRes = new ShipResource(new Resource("shïp", 128, "Ship", shipView), idSpace);
        expect(shipRes.shortName).toBe(MACROMAN_SAMPLE_TEXT);
        expect(shipRes.commName).toBe(MACROMAN_SAMPLE_TEXT);
        expect(shipRes.longName).toBe(MACROMAN_SAMPLE_TEXT);
        expect(shipRes.subtitle).toBe(MACROMAN_SAMPLE_TEXT);

        const spobView = new DataView(new ArrayBuffer(1094));
        writeBytes(spobView, 54, MACROMAN_SAMPLE_BYTES);
        const spobRes = new SpobResource(new Resource("spöb", 128, "Spob", spobView), idSpace);
        expect(spobRes.onDominate).toBe(MACROMAN_SAMPLE_TEXT);

        const systView = new DataView(new ArrayBuffer(200));
        writeBytes(systView, 150, MACROMAN_SAMPLE_BYTES);
        const systRes = new SystResource(new Resource("sÿst", 128, "Syst", systView), idSpace);
        expect(systRes.visibility).toBe(MACROMAN_SAMPLE_TEXT);
    });
});
