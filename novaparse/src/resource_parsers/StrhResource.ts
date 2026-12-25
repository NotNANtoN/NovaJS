import { Resource } from "resource_fork";
import { NovaResources } from "./ResourceHolderBase";
import { BaseResource } from "./NovaResourceBase";
import { readMacRomanStringList } from "./macroman";

/**
 * A classic `STR#` list: a count followed by that many Pascal strings, each a
 * length byte followed by its Mac Roman bytes. Nova keeps its user-visible
 * word lists here, including the legal-record and combat-rating ladders.
 */
class StrhResource extends BaseResource {
    strings: string[];

    constructor(resource: Resource, idSpace: NovaResources) {
        super(resource, idSpace);
        this.strings = readMacRomanStringList(this.data);
    }
}

export { StrhResource };
