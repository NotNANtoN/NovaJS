import { Resource } from "resource_fork";
import { NovaResources } from "./ResourceHolderBase";
import { BaseResource } from "./NovaResourceBase";
import { readMacRomanCString } from "./macroman";

const SOLD_AT_OFFSET = 0;
const BOUGHT_AT_OFFSET = 16;
const BASE_PRICE_OFFSET = 32;
const FLAGS_OFFSET = 34;
const SCAN_MASK_OFFSET = 36;
const LC_NAME_OFFSET = 38;
const ABBREVIATION_OFFSET = 102;
const BUY_ON_OFFSET = 166;
const SELL_ON_OFFSET = 421;

function int16Array(data: DataView, offset: number, count: number): number[] {
    return Array.from(
        { length: count },
        (_, index) => data.getInt16(offset + index * 2),
    );
}

class JunkResource extends BaseResource {
    soldAt: number[];
    boughtAt: number[];
    basePrice: number;
    flags: number;
    scanMask: number;
    lcName: string;
    abbreviation: string;
    buyOn: string;
    sellOn: string;

    constructor(resource: Resource, idSpace: NovaResources) {
        super(resource, idSpace);
        const d = this.data;

        // Bible, jünk: "SoldAt1-8 ID number of the stellar object where the
        // commodity is sold" and "BoughtAt1-8 ID number of the stellar object
        // where the commodity is purchased." Retail records are 676 bytes.
        this.soldAt = int16Array(d, SOLD_AT_OFFSET, 8);
        this.boughtAt = int16Array(d, BOUGHT_AT_OFFSET, 8);
        // Bible: "BasePrice The average price of the commodity".
        this.basePrice = d.getInt16(BASE_PRICE_OFFSET);
        this.flags = d.getUint16(FLAGS_OFFSET);
        this.scanMask = d.getUint16(SCAN_MASK_OFFSET);
        this.lcName = readMacRomanCString(d, LC_NAME_OFFSET, 64);
        this.abbreviation = readMacRomanCString(d, ABBREVIATION_OFFSET, 64);
        // Bible: "This jünk will only be available to be bought when this
        // expression evaluates true"; SellOn applies the equivalent sell gate.
        this.buyOn = readMacRomanCString(d, BUY_ON_OFFSET, 255);
        this.sellOn = readMacRomanCString(d, SELL_ON_OFFSET, 255);
    }
}

export { JunkResource };
