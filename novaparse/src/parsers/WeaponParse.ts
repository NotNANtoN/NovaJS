import { Animation, getDefaultAnimation, getDefaultExitPoints } from "novadatainterface/Animation";
import { BaseData } from "novadatainterface/BaseData";
import { NovaDataType } from "novadatainterface/NovaDataInterface";
import { getDefaultShipData } from "novadatainterface/ShipData";
import { AmmoType, BaseWeaponData, BayGuidanceSet, BayWeaponData, BeamGuidanceSet, BeamGuidanceType, BeamWeaponData, DamageType, NotBayWeaponData, ProjectileGuidanceSet, ProjectileGuidanceType, ProjectileWeaponData, SubmunitionType, WeaponDamage, WeaponData } from "novadatainterface/WeaponData";
import { BLEND_MODES } from "novadatainterface/BlendModes";
import { WeapResource } from "../resource_parsers/WeapResource";
import { BaseParse } from "./BaseParse";
import { FPS, framesToMilliseconds, ShipTurnRateConversionFactor } from "./Constants";

export const WEAP_SPEED_FACTOR = 3 / 10;

function parseAmmoType(weap: WeapResource): AmmoType {
    // EVN_Bible.pdf, p. 65: bays use AmmoType as a ship ID, not an ammo code.
    if (BayGuidanceSet.has(weap.guidance) || weap.ammoType === -1 || weap.ammoType === -999) {
        return "unlimited";
    }
    if (weap.ammoType <= -1000) {
        // Fuel units per shot, NOT per second (Bible p. 65). The data interface
        // calls fuel "energy"; do not scale beam costs by duration or frame rate.
        // The documented range is "-1000 & below", so -1000 explicitly costs zero.
        return ["energy", Math.abs(weap.ammoType + 1000) / 10];
    }
    if (weap.ammoType >= 0 && weap.ammoType <= 255) {
        const weaponID = weap.ammoType + 128;
        // AmmoType indexes a weapon's supply, not an outfit. oütf ModType 3
        // points back to that full weapon ID, including in alternate mod slots.
        const supplyID = weap.idSpace.wëap[weaponID]?.globalID;
        const outfits = [...new Set(Object.values(weap.idSpace.oütf).filter(outfit =>
            outfit.functions.some(([type, value]) => type === "ammunition" && value === weaponID
                // The same numeric supply ID can belong to unrelated plug-ins.
                && outfit.idSpace.wëap[value]?.globalID === supplyID))
            .map(outfit => outfit.globalID))].sort();
        if (outfits.length === 1) {
            return ["outfit", outfits[0]];
        }
        const context = `wëap ${weap.globalID} (AmmoType ${weap.ammoType}, ammo supply wëap ${weaponID})`;
        if (outfits.length === 0) {
            throw new Error(`Missing ammunition oütf for ${context}: expected an oütf with ModType 3 and ModVal ${weaponID}; restore the missing outfit or correct AmmoType/ModVal`);
        }
        return ["outfits", outfits];
    }
    throw new Error(`Unsupported AmmoType ${weap.ammoType} for wëap ${weap.globalID}: expected -1 (unlimited), -999 (self-destruct), <= -1000 (fuel), or 0..255 (weapon ammo supply); correct the resource AmmoType`);
}

async function BaseWeaponParse(weap: WeapResource, notFoundFunction: (m: string) => void, base: BaseData): Promise<BaseWeaponData> {

    // Parse the weapon's sound
    let sound: string | undefined;
    if (weap.sound !== null) {
        sound = weap.idSpace["snd "][weap.sound]?.globalID;
        if (!sound) {
            notFoundFunction(`Missing snd ${weap.sound} for wëap ${base.id}`);
        }
    }

    return {
        ...base,
        accuracy: weap.accuracy,
        ammoType: parseAmmoType(weap),
        burstCount: Math.max(weap.burstCount, 0),
        burstReload: framesToMilliseconds(weap.burstReload),
        destroyShipWhenFiring: !BayGuidanceSet.has(weap.guidance) && weap.ammoType === -999,
        exitType: weap.exitType,
        fireGroup: weap.fireGroup,
        reload: framesToMilliseconds(weap.reload),
        fireSimultaneously: weap.fireSimultaneously,
        shotSpeed: weap.speed * WEAP_SPEED_FACTOR,
        sound,
        loopSound: weap.loopSound,
        useFiringAnimation: weap.useFiringAnimation,
        planetType: weap.planetType,
        turretBlindSpots: weap.turretBlindSpots,
    }
}


async function NotBayWeaponParse(weap: WeapResource, notFoundFunction: (m: string) => void, baseWeapon: BaseWeaponData): Promise<NotBayWeaponData> {
    let primaryExplosion = null;
    if (weap.explosion !== null) {
        let primaryExplosionResource = weap.idSpace.bööm[weap.explosion];
        if (primaryExplosionResource) {
            primaryExplosion = primaryExplosionResource.globalID;
        }
        else {
            notFoundFunction("Missing primary explosion " + weap.explosion + " for wëap id " + baseWeapon.id);
        }
    }

    let secondaryExplosion = null;
    if (weap.explosion128sparks) {
        let secondaryExplosionResource = weap.idSpace.bööm[128];
        if (secondaryExplosionResource) {
            secondaryExplosion = secondaryExplosionResource.globalID;
        }
        else {
            notFoundFunction("Missing secondary explosion 128 for wëap id " + baseWeapon.id);
        }
    }

    let damageType: DamageType;
    if (weap.fireGroup == "pointDefense") {
        damageType = "pointDefense";
    }
    else {
        damageType = "normal";
    }

    const damage: WeaponDamage = {
        shield: weap.shieldDamage,
        armor: weap.armorDamage,
        ionization: weap.ionization,
        ionizationColor: weap.ionizeColor,
        passThroughShield: weap.passThroughShields ? 1 : 0,
        knockback: weap.impact,
    }

    // Parse Submunition if it exists
    const submunitions: Array<SubmunitionType> = [];
    if (weap.submunition) {
        var subResource = weap.idSpace.wëap[weap.submunition.id];
        if (subResource) {
            submunitions.push({
                count: weap.submunition.count,
                fireAtNearest: weap.submunition.fireAtNearest,
                id: subResource.globalID,
                limit: weap.submunition.limit,
                subIfExpire: weap.submunition.subIfExpire,
                theta: weap.submunition.theta * 2 * Math.PI / 360,
            });
        }
        else {
            notFoundFunction("Missing submunition id " + weap.submunition.id + " for wëap " + baseWeapon.id);
        }
    }

    return {
        ...baseWeapon,
        submunitions,
        damage,
        // Bible p. 69: Flags3 0x0001 consumes ammo at the END of a burst.
        // Preserve the bit; payment timing belongs to the runtime.
        oneAmmoPerBurst: weap.oneAmmoPerBurst,
        shotDuration: framesToMilliseconds(weap.duration),
        primaryExplosion,
        secondaryExplosion,
        blastRadius: weap.blastRadius,
        blastHurtsFiringShip: weap.hitsFiringShip,
        detonateWhenShotExpires: weap.flak,
        damageType,
        asteroidMiner: weap.asteroidMiner,
    }
}


async function ProjectileWeaponParse(weap: WeapResource, notFoundFunction: (m: string) => void, baseWeapon: BaseWeaponData): Promise<ProjectileWeaponData> {
    var notBayBase = await NotBayWeaponParse(weap, notFoundFunction, baseWeapon);


    if (!weap.graphic) {
        throw new Error("ProjectileWeapon " + baseWeapon.id + " had no graphic listed");
    }

    // Parse the weapon's animation (the projectile it fires)
    var animation: Animation;
    let spinResource = weap.idSpace.spïn[weap.graphic];
    if (spinResource) {
        let rledResource = spinResource.idSpace.rlëD[spinResource.spriteID];
        if (rledResource) {

            // There should be an animationFromSpin function
            // because spins will eventually allow picts to be used
            // instead of rleds
            animation = {
                exitPoints: getDefaultExitPoints(),
                id: baseWeapon.id,
                name: baseWeapon.name,
                prefix: baseWeapon.prefix,
                images: {
                    baseImage: {
                        id: rledResource.globalID,
                        dataType: NovaDataType.SpriteSheetImage,
                        blendMode: weap.translucent ? BLEND_MODES.ADD : BLEND_MODES.NORMAL,
                        frames: {
                            normal: { start: 0, length: rledResource.numberOfFrames }
                        }
                    }
                }
            }
        }
        else {
            notFoundFunction("Missing rlëD id " + spinResource.spriteID + " for spïn " + weap.graphic);
            animation = getDefaultAnimation()
        }
    }
    else {
        notFoundFunction("Missing spïn id " + weap.graphic + " for wëap " + notBayBase.id);
        animation = getDefaultAnimation()
    }


    // Verify that guidance is correct for a projectile-type weapon
    var guidance: ProjectileGuidanceType;
    if (!ProjectileGuidanceSet.has(weap.guidance)) {
        throw new Error("Wrong guidance type " + weap.guidance + " for ProjectileWeapon");
    }
    else {
        guidance = <ProjectileGuidanceType>weap.guidance;
    }

    // Get if the weapon is vulnerable to Point Defense
    var vulnerableTo: Array<DamageType>;
    if (weap.vulnerableToPD && guidance === "guided") {
        vulnerableTo = ["pointDefense"];
    }
    else {
        vulnerableTo = [];
    }

    return {
        ...notBayBase,
        type: "ProjectileWeaponData",
        guidance,
        proxRadius: weap.proxRadius,
        proxSafety: weap.proxSafety / FPS,
        trailParticles: weap.trailParticles,
        hitParticles: weap.hitParticles,
        animation,
        vulnerableTo,
        physics: {
            acceleration: 0,
            armorRecharge: 0,
            deionize: 0,
            energy: 0,
            energyRecharge: 0,
            ionization: 0,
            mass: 0,
            shieldRecharge: 0,
            speed: baseWeapon.shotSpeed,
            turnRate: weap.turnRate * ShipTurnRateConversionFactor,
            shield: 0,
            armor: weap.durability,
            inertialess: guidance === 'guided',
        }
    }
}


async function BeamWeaponParse(weap: WeapResource, notFoundFunction: (m: string) => void, baseWeapon: BaseWeaponData): Promise<BeamWeaponData> {
    const notBayBase = await NotBayWeaponParse(weap, notFoundFunction, baseWeapon);
    let guidance: BeamGuidanceType;
    if (!BeamGuidanceSet.has(weap.guidance)) {
        throw new Error("Wrong guidance type " + weap.guidance + " for BeamWeapon");
    }
    else {
        guidance = <BeamGuidanceType>weap.guidance;
    }

    return {
        ...notBayBase,
        type: "BeamWeaponData",
        guidance,
        beamAnimation: {
            lightningAmplitude: weap.lightningAmplitude,
            lightningDensity: weap.lightningDensity,
            beamColor: weap.beamColor,
            coronaColor: weap.coronaColor,
            coronaFalloff: weap.coronaFalloff,
            length: weap.beamLength,
            width: weap.beamWidth,
        }
    }
}

async function BayWeaponParse(weap: WeapResource, notFoundFunction: (m: string) => void, baseWeapon: BaseWeaponData): Promise<BayWeaponData> {
    const ship = weap.idSpace.shïp[weap.ammoType];
    let shipID: string;
    if (ship) {
        shipID = ship.globalID;
    }
    else {
        notFoundFunction("Missing shïp " + weap.ammoType + " for bay weapon " + baseWeapon.id);
        shipID = getDefaultShipData().id;
    }

    return {
        ...baseWeapon,
        type: "BayWeaponData",
        guidance: "bay",
        shipID
    }
}

export async function WeaponParse(weap: WeapResource, notFoundFunction: (m: string) => void): Promise<WeaponData> {
    const base: BaseData = await BaseParse(weap, notFoundFunction);
    const baseWeapon: BaseWeaponData = await BaseWeaponParse(weap, notFoundFunction, base);
    let parseFunc: (w: WeapResource, nff: (m: string) => void, baseWeapon: BaseWeaponData) => Promise<WeaponData>

    if (ProjectileGuidanceSet.has(weap.guidance)) {
        parseFunc = ProjectileWeaponParse;
    }
    else if (BeamGuidanceSet.has(weap.guidance)) {
        parseFunc = BeamWeaponParse;
    }
    else if (BayGuidanceSet.has(weap.guidance)) {
        parseFunc = BayWeaponParse;
    }
    else {
        throw new Error("Unknown guidance type " + weap.guidance + " for wëap id " + weap.globalID);
    }

    return await parseFunc(weap, notFoundFunction, baseWeapon);
}
