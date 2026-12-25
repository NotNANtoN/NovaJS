import { Resource } from "resource_fork";
import { NovaResources } from "./ResourceHolderBase";
import { BaseResource } from "./NovaResourceBase";
import { readMacRomanCString } from "./macroman";

/**
 * Mac QuickDraw Rect (`top`, `left`, `bottom`, `right` as big-endian int16).
 */
export interface IntfRect {
    top: number;
    left: number;
    bottom: number;
    right: number;
}

export const INTF_MIN_BYTES = 166;

function readColor(data: DataView, offset: number): number {
    return data.byteLength >= offset + 4
        ? (data.getUint32(offset) & 0x00ffffff)
        : 0;
}

function readRect(data: DataView, offset: number): IntfRect {
    if (data.byteLength < offset + 8) {
        return { top: 0, left: 0, bottom: 0, right: 0 };
    }
    return {
        top: data.getInt16(offset),
        left: data.getInt16(offset + 2),
        bottom: data.getInt16(offset + 4),
        right: data.getInt16(offset + 6),
    };
}

/**
 * EV Nova `ïntf` resource (166 bytes; layout matches ResEdit TMPL / EVNEW
 * CIntfResource):
 *   0..3   BrightText (u32 0x00RRGGBB)
 *   4..7   DimText (u32 0x00RRGGBB)
 *   8..15  RadarArea (QuickDraw Rect: top, left, bottom, right)
 *  16..19  BrightRadar (u32 0x00RRGGBB)
 *  20..23  DimRadar (u32 0x00RRGGBB)
 *  24..31  ShieldArea (Rect)
 *  32..35  Shield (u32 0x00RRGGBB)
 *  36..43  ArmorArea (Rect)
 *  44..47  Armor (u32 0x00RRGGBB)
 *  48..55  FuelArea (Rect)
 *  56..59  FuelFull (u32 0x00RRGGBB)
 *  60..63  FuelPartial (u32 0x00RRGGBB)
 *  64..71  NavArea (Rect)
 *  72..79  WeapArea (Rect)
 *  80..87  TargArea (Rect)
 *  88..95  CargoArea (Rect)
 *  96..159 StatusFont (64-byte null-terminated MacRoman C-string)
 * 160..161 StatFontSize (i16)
 * 162..163 SubtitleSize (i16)
 * 164..165 StatusBkgnd (i16, PICT resource ID)
 */
export class IntfResource extends BaseResource {
    readonly brightText: number;
    readonly dimText: number;
    readonly radarArea: IntfRect;
    readonly brightRadar: number;
    readonly dimRadar: number;
    readonly shieldArea: IntfRect;
    readonly shield: number;
    readonly armorArea: IntfRect;
    readonly armor: number;
    readonly fuelArea: IntfRect;
    readonly fuelFull: number;
    readonly fuelPartial: number;
    readonly navArea: IntfRect;
    readonly weapArea: IntfRect;
    readonly targArea: IntfRect;
    readonly cargoArea: IntfRect;
    readonly statusFont: string;
    readonly statFontSize: number;
    readonly subtitleSize: number;
    readonly statusBkgnd: number;

    constructor(resource: Resource, idSpace: NovaResources) {
        super(resource, idSpace);
        const d = this.data;

        this.brightText = readColor(d, 0);
        this.dimText = readColor(d, 4);
        this.radarArea = readRect(d, 8);
        this.brightRadar = readColor(d, 16);
        this.dimRadar = readColor(d, 20);
        this.shieldArea = readRect(d, 24);
        this.shield = readColor(d, 32);
        this.armorArea = readRect(d, 36);
        this.armor = readColor(d, 44);
        this.fuelArea = readRect(d, 48);
        this.fuelFull = readColor(d, 56);
        this.fuelPartial = readColor(d, 60);
        this.navArea = readRect(d, 64);
        this.weapArea = readRect(d, 72);
        this.targArea = readRect(d, 80);
        this.cargoArea = readRect(d, 88);
        this.statusFont = readMacRomanCString(d, 96, 64);
        this.statFontSize = d.byteLength >= 162 ? d.getInt16(160) : 0;
        this.subtitleSize = d.byteLength >= 164 ? d.getInt16(162) : 0;
        this.statusBkgnd = d.byteLength >= 166 ? d.getInt16(164) : -1;
    }
}
