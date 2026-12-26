import { Animation, getDefaultAnimationImage, getDefaultExitPoints } from "novadatainterface/Animation";
import { BaseData } from "novadatainterface/BaseData";
import { NovaDataType } from "novadatainterface/NovaDataInterface";
import { getDefaultPictData } from "novadatainterface/PictData";
import { PlanetData } from "novadatainterface/PlanetData";
import { DamageType } from "novadatainterface/WeaponData";
import { BLEND_MODES } from "novadatainterface/BlendModes";
import { SpobResource } from "../resource_parsers/SpobResource";
import { BaseParse } from "./BaseParse";


export async function PlanetParse(spob: SpobResource, notFoundFunction: (m: string) => void): Promise<PlanetData> {
    var base: BaseData = await BaseParse(spob, notFoundFunction);

    const defaultPictData = getDefaultPictData();
    const defaultAnimationImage = getDefaultAnimationImage();

    var desc: string;
    var descResource = spob.idSpace.dësc[spob.landingDescID];
    if (descResource) {
        desc = descResource.text;
    }
    else {
        // Retail placeholder / empty spöbs 1400..1419 have no descriptions
        if (spob.id >= 1400 && spob.id < 1500) {
            desc = "";
        } else {
            desc = "No matching dësc for spöb of id " + base.id;
            notFoundFunction(desc);
        }
    }

    const canLand = (spob.flags & 0x00000001) !== 0;
    // Hypergates (0x1000) and wormholes (0x2000) set the landable bit to
    // trigger transit, never open a planetary Spaceport, and repurpose
    // CustPicID (e.g. hypergate transition frame index).
    const isGate = (spob.flags2 & 0x3000) !== 0;
    // The Bible reserves CustPicID values below 128 for the standard
    // landscape, which retail EV Nova resolves via PICT (10000 + graphicIndex)
    // across the 256 stellar graphic classes (rlëD 2000..2255 -> PICT 10000..10255).
    const defaultLandscapePictID =
        !isGate && canLand && spob.graphic >= 2000 && spob.graphic <= 2255
            ? spob.graphic + 8000
            : -1;
    var pictID: string;
    var pict = isGate
        ? undefined
        : spob.landingPictID >= 128
            ? spob.idSpace.PICT[spob.landingPictID]
            : (defaultLandscapePictID >= 10000
                ? spob.idSpace.PICT[defaultLandscapePictID]
                : undefined);
    if (pict) {
        pictID = pict.globalID;
    }
    else {
        if (!isGate && spob.landingPictID >= 128) {
            // A custom picture was requested but is absent from the data.
            notFoundFunction("No matching PICT for spöb of id " + base.id);
        }
        // Otherwise no standard landscape PICT applies (e.g. unlandable
        // worlds, hypergates/wormholes, or minimal test fixtures).
        pictID = defaultPictData.id;
    }

    // CustSndID. Hypergates and wormholes reuse this field as an exit angle
    // (0-359), so only resolve it when it names an existing snd resource.
    const ambientSound = spob.ambientSoundID >= 128
        ? spob.idSpace["snd "]?.[spob.ambientSoundID]?.globalID
        : undefined;

    var rledResource = spob.idSpace.rlëD[spob.graphic];
    var rledID: string;
    if (rledResource) {
        rledID = rledResource.globalID;
    }
    else {
        // Fall back to a valid planet sprite if spob.graphic is invalid (e.g. ATMOS retail typo 2033 on spob 472)
        const fallback = spob.idSpace.rlëD[2000] ?? Object.values(spob.idSpace.rlëD)[0];
        if (fallback) {
            rledID = fallback.globalID;
        } else {
            rledID = defaultAnimationImage.id;
        }
        notFoundFunction("No matching rlëd id " + spob.graphic + " for spöb of id " + base.id + " (fell back to " + rledID + ")");
    }

    const animation: Animation = {
        exitPoints: getDefaultExitPoints(),
        id: base.id,
        name: base.name,
        prefix: base.prefix,
        images: {
            baseImage: {
                id: rledID,
                dataType: NovaDataType.SpriteSheetImage,
                blendMode: BLEND_MODES.NORMAL,
                frames: {
                    normal: { start: 0, length: 1 }
                }
            }

        }
    };

    // DeadType is a stellär graphic index like spob.graphic (see
    // SpobResource): rëD 2000+, skipping the missing 2058.
    let deadAnimation: Animation | undefined;
    if (spob.deadType >= 0) {
        let deadGraphic = spob.deadType + 2000;
        if (deadGraphic > 2058) deadGraphic -= 1;
        const deadRled = spob.idSpace.rlëD[deadGraphic];
        if (deadRled) {
            deadAnimation = {
                ...animation,
                images: {
                    baseImage: {
                        ...animation.images.baseImage,
                        id: deadRled.globalID,
                    },
                },
            };
        } else {
            notFoundFunction("No matching rlëD id " + deadGraphic
                + " for DeadType of spöb id " + base.id);
        }
    }

    // ExplodType 0-63 names bööm 128-191; 1000+ adds type-0 explosions.
    let explosion: string | undefined;
    let secondaryExplosion: string | undefined;
    if (spob.explodType >= 0) {
        const boom = spob.idSpace.bööm?.[(spob.explodType % 1000) + 128];
        explosion = boom?.globalID;
        if (spob.explodType >= 1000) {
            secondaryExplosion = spob.idSpace.bööm?.[128]?.globalID;
        }
    }

    return {
        ...base,
        landingDesc: desc,
        landingPict: pictID,
        hasCustomLandingPict: Boolean(pict),
        animation,
        vulnerableTo: <Array<DamageType>>["planetBuster"],
        physics: {
            shield: 1000,
            shieldRecharge: 1000,
            armor: 1000,
            armorRecharge: 1000,
            acceleration: 0,
            speed: 0,
            deionize: 0,
            energy: 0,
            energyRecharge: 0,
            ionization: 0,
            mass: 0,
            turnRate: 0,
            inertialess: true,
        },
        position: [spob.position[0], spob.position[1]],
        flags: spob.flags,
        flags2: spob.flags2,
        strength: spob.strength,
        deadType: spob.deadType,
        deadTime: spob.deadTime,
        explodType: spob.explodType,
        ...(deadAnimation ? { deadAnimation } : {}),
        ...(explosion ? { explosion } : {}),
        ...(secondaryExplosion ? { secondaryExplosion } : {}),
        techLevel: spob.techLevel,
        tribute: spob.tribute,
        ...(spob.defDude >= 128 && spob.idSpace.düde?.[spob.defDude]
            ? { defenseFleet: spob.idSpace.düde[spob.defDude].globalID }
            : {}),
        ...(spob.defCount > 0 ? { defenseCount: spob.defCount } : {}),
        specialTech: [...spob.specialTech],
        canLand,
        government: spob.government,
        inhabited: (spob.flags & 0x20) === 0,
        hasCommodityExchange: (spob.flags & 0x00000002) !== 0,
        hasOutfitter: (spob.flags & 0x00000004) !== 0,
        hasShipyard: (spob.flags & 0x00000008) !== 0,
        hasBar: (spob.flags & 0x00000040) !== 0,
        tradeCommodities: spob.tradeCommodities,
        onDominate: spob.onDominate,
        onRelease: spob.onRelease,
        onDestroy: spob.onDestroy,
        onRegen: spob.onRegen,
        ...(ambientSound ? { ambientSound } : {}),
    }
}
