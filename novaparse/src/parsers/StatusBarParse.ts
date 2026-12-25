import {
    StatusBarColors,
    StatusBarData,
    StatusBarDataArea,
    StatusBarDataAreas,
    getDefaultStatusBarColors,
    getDefaultStatusBarDataAreas,
} from "novadatainterface/StatusBarData";
import { BaseData } from "novadatainterface/BaseData";
import { IntfRect, IntfResource } from "../resource_parsers/IntfResource";
import { BaseParse } from "./BaseParse";

const DEFAULT_STATUS_BAR_PICT_ID = 700;
const DEFAULT_STATUS_BAR_IMAGE = "nova:700";

function toDataArea(rect: IntfRect, fallback: StatusBarDataArea): StatusBarDataArea {
    const width = rect.right - rect.left;
    const height = rect.bottom - rect.top;
    if (width <= 0 || height <= 0) {
        return fallback;
    }
    return {
        position: [rect.left, rect.top],
        size: [width, height],
    };
}

function resolveColors(intf: IntfResource): StatusBarColors {
    const rawColors: StatusBarColors = {
        brightText: intf.brightText,
        dimText: intf.dimText,
        brightRadar: intf.brightRadar,
        dimRadar: intf.dimRadar,
        shield: intf.shield,
        armor: intf.armor,
        fuelFull: intf.fuelFull,
        fuelPartial: intf.fuelPartial,
    };
    const hasAnyColor = Object.values(rawColors).some(value => value !== 0);
    return hasAnyColor ? rawColors : getDefaultStatusBarColors();
}

function resolveDataAreas(intf: IntfResource): StatusBarDataAreas {
    const defaults = getDefaultStatusBarDataAreas();
    return {
        radar: toDataArea(intf.radarArea, defaults.radar),
        shield: toDataArea(intf.shieldArea, defaults.shield),
        armor: toDataArea(intf.armorArea, defaults.armor),
        fuel: toDataArea(intf.fuelArea, defaults.fuel),
        navigation: toDataArea(intf.navArea, defaults.navigation),
        weapons: toDataArea(intf.weapArea, defaults.weapons),
        targeting: toDataArea(intf.targArea, defaults.targeting),
        cargo: toDataArea(intf.cargoArea, defaults.cargo),
    };
}

function resolveBackgroundImage(intf: IntfResource): string {
    const pictID = intf.statusBkgnd;
    if (pictID >= 128) {
        const matched = intf.idSpace.PICT[pictID];
        if (matched) {
            return matched.globalID;
        }
    }
    const defaultPict = intf.idSpace.PICT[DEFAULT_STATUS_BAR_PICT_ID];
    return defaultPict ? defaultPict.globalID : DEFAULT_STATUS_BAR_IMAGE;
}

export async function StatusBarParse(
    intf: IntfResource,
    notFoundFunction: (m: string) => void,
): Promise<StatusBarData> {
    const base: BaseData = await BaseParse(intf, notFoundFunction);
    return {
        ...base,
        image: resolveBackgroundImage(intf),
        colors: resolveColors(intf),
        dataAreas: resolveDataAreas(intf),
        ...(intf.statusFont ? { statusFont: intf.statusFont } : {}),
        ...(intf.statFontSize > 0 ? { statFontSize: intf.statFontSize } : {}),
        ...(intf.subtitleSize > 0 ? { subtitleSize: intf.subtitleSize } : {}),
    };
}
