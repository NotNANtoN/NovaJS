import { Resource } from "resource_fork";
import { NovaResources } from "./ResourceHolderBase";
import { BaseResource } from "./NovaResourceBase";
import { readMacRomanCString } from "./macroman";

export class OopsResource extends BaseResource {
    readonly stellar: number;
    readonly commodity: number;
    readonly priceDelta: number;
    readonly duration: number;
    readonly freq: number;
    readonly activateOn: string;

    constructor(resource: Resource, idSpace: NovaResources) {
        super(resource, idSpace);
        const d = this.data;

        this.stellar = d.getInt16(0);
        this.commodity = d.getInt16(2);
        this.priceDelta = d.getInt16(4);
        this.duration = d.getInt16(6);
        this.freq = d.getInt16(8);

        this.activateOn = readMacRomanCString(d, 10, 272);
    }
}
