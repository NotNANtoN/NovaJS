import { sameResourceId } from '../common/resource_id';
import { isVellosHullId } from './fuel';

export const VELLOS_AUTUMN_PETAL_ID = 'conquest:vellos_autumn_petal';
export const VELLOS_WINTER_TEMPEST_ID = 'conquest:vellos_winter_tempest';
export const VELLOS_CREATE_DART_ID = 'conquest:vellos_create_dart';
export const VELLOS_SHIELD_CLARITY_ID = 'conquest:vellos_shield_clarity';
export const VELLOS_FLOW_DRIVE_ID = 'conquest:vellos_flow_drive';
export const VELLOS_ASTRAL_VEIL_ID = 'conquest:vellos_astral_veil';
export const VELLOS_MATTER_SIEVE_ID = 'conquest:vellos_matter_sieve';

export const VELLOS_DART_AMMO_OUTFIT_ID = 'nova:226';
export const VELLOS_NATIVE_CREATE_DART_OUTFIT_ID = 'nova:225';
export const VELLOS_CREATE_DART_INITIAL_CHARGES = 2;

export const VELLOS_ATTUNEMENT_LICENSE_IDS = [
    'conquest:vellos_dart_license',
    'conquest:vellos_arrow_license',
    'conquest:vellos_javelin_license',
] as const;

export const VELLOS_PSYCHIC_DISCIPLINE_IDS = [
    VELLOS_AUTUMN_PETAL_ID,
    VELLOS_WINTER_TEMPEST_ID,
    VELLOS_CREATE_DART_ID,
    VELLOS_SHIELD_CLARITY_ID,
    VELLOS_FLOW_DRIVE_ID,
    VELLOS_ASTRAL_VEIL_ID,
    VELLOS_MATTER_SIEVE_ID,
] as const;

const VELLOS_PSYCHIC_DISCIPLINE_SET = new Set<string>(VELLOS_PSYCHIC_DISCIPLINE_IDS);

export interface VellosOffensiveDisciplineSpec {
    readonly outfitId: string;
    readonly weaponName: string;
    readonly weaponIds: readonly string[];
    readonly nativeOutfitId: string;
    readonly nativeHullIds: readonly string[];
}

export const VELLOS_OFFENSIVE_DISCIPLINE_BY_ID: Readonly<Record<string, VellosOffensiveDisciplineSpec>> = {
    [VELLOS_AUTUMN_PETAL_ID]: {
        outfitId: VELLOS_AUTUMN_PETAL_ID,
        weaponName: 'Autumn Petal',
        weaponIds: ['nova:173'],
        nativeOutfitId: 'nova:223',
        nativeHullIds: ['nova:175', 'nova:383'],
    },
    [VELLOS_WINTER_TEMPEST_ID]: {
        outfitId: VELLOS_WINTER_TEMPEST_ID,
        weaponName: 'Winter Tempest',
        weaponIds: ['nova:174'],
        nativeOutfitId: 'nova:224',
        nativeHullIds: ['nova:175', 'nova:383'],
    },
    [VELLOS_CREATE_DART_ID]: {
        outfitId: VELLOS_CREATE_DART_ID,
        weaponName: 'Create Dart',
        weaponIds: ['nova:175', 'nova:207'],
        nativeOutfitId: VELLOS_NATIVE_CREATE_DART_OUTFIT_ID,
        nativeHullIds: ['nova:175', 'nova:383'],
    },
};

export const VELLOS_HARDWARE_REJECTION_MSG =
    'Vell-os psychic projections cannot mount physical ship hardware.';

export const PHYSICAL_HULL_DISCIPLINE_REJECTION_MSG =
    'Only Vell-os psychic projections can channel Earth Conclave telepathic disciplines.';

export function isVellosPsychicDisciplineId(id: string | undefined): boolean {
    return id !== undefined && VELLOS_PSYCHIC_DISCIPLINE_SET.has(id);
}

/**
 * Permanent Vell-os attunement licenses (`conquest:vellos_*_license` and legacy
 * test fixtures like `conquest:vellos_2`) persist across hull swaps and death.
 * Equipped hull-bound psychic disciplines (`conquest:vellos_autumn_petal`, etc.)
 * do not carry over onto new hulls.
 */
export function isVellosPersistentLicenseId(id: string | undefined): boolean {
    return id !== undefined
        && id.startsWith('conquest:vellos_')
        && !VELLOS_PSYCHIC_DISCIPLINE_SET.has(id);
}

export function isVellosDartAmmoOutfitId(id: string | undefined): boolean {
    return id !== undefined && sameResourceId(id, VELLOS_DART_AMMO_OUTFIT_ID);
}

export function isJavelinHullId(shipId: string | undefined): boolean {
    return shipId !== undefined
        && (sameResourceId(shipId, 'nova:175') || sameResourceId(shipId, 'nova:383'));
}

type OutfitCountMap =
    | ReadonlyMap<string, number | { readonly count: number }>
    | Readonly<Record<string, number>>
    | Iterable<readonly [string, number | { readonly count: number }]>;

function readOutfitCount(outfits: OutfitCountMap | undefined, targetId: string): number {
    if (!outfits) {
        return 0;
    }
    if (outfits instanceof Map) {
        const direct = outfits.get(targetId);
        if (direct !== undefined) {
            return typeof direct === 'number' ? direct : direct.count;
        }
        for (const [id, val] of outfits) {
            if (sameResourceId(id, targetId)) {
                return typeof val === 'number' ? val : val.count;
            }
        }
        return 0;
    }
    if (Symbol.iterator in Object(outfits)) {
        for (const [id, val] of outfits as Iterable<readonly [string, number | { readonly count: number }]>) {
            if (sameResourceId(id, targetId)) {
                return typeof val === 'number' ? val : val.count;
            }
        }
        return 0;
    }
    const rec = outfits as Readonly<Record<string, number>>;
    if (Object.prototype.hasOwnProperty.call(rec, targetId)) {
        return rec[targetId] ?? 0;
    }
    for (const [id, val] of Object.entries(rec)) {
        if (sameResourceId(id, targetId)) {
            return val;
        }
    }
    return 0;
}

export function hasCreateDartCapability(
    outfits?: OutfitCountMap,
    hullId?: string,
): boolean {
    if (isJavelinHullId(hullId)) {
        return true;
    }
    return readOutfitCount(outfits, VELLOS_CREATE_DART_ID) > 0
        || readOutfitCount(outfits, VELLOS_NATIVE_CREATE_DART_OUTFIT_ID) > 0;
}

export function isOutfitAllowedOnVellosHull(
    outfitId: string,
    installedOutfits?: OutfitCountMap,
    hullId?: string,
): boolean {
    if (outfitId.startsWith('conquest:vellos_')) {
        return true;
    }
    if (isVellosDartAmmoOutfitId(outfitId) && hasCreateDartCapability(installedOutfits, hullId)) {
        return true;
    }
    return false;
}

export interface InstalledOutfitWeaponInfo {
    readonly id: string;
    readonly count: number;
    readonly weapons?: Readonly<Record<string, number>>;
}

export function getVellosDuplicateNativeWeaponRejection(
    outfitId: string,
    hull?: { readonly id?: string; readonly outfits?: Readonly<Record<string, number>> },
    installedOutfits?: Iterable<InstalledOutfitWeaponInfo>,
): string | undefined {
    const spec = VELLOS_OFFENSIVE_DISCIPLINE_BY_ID[outfitId];
    if (!spec) {
        return undefined;
    }
    if (hull?.id && spec.nativeHullIds.some(nativeHullId => sameResourceId(hull.id!, nativeHullId))) {
        return `This Vell-os projection already manifests ${spec.weaponName} natively.`;
    }
    if (hull?.outfits) {
        for (const [stockId, count] of Object.entries(hull.outfits)) {
            if (count > 0 && sameResourceId(stockId, spec.nativeOutfitId)) {
                return `This Vell-os projection already manifests ${spec.weaponName} natively.`;
            }
        }
    }
    if (installedOutfits) {
        for (const entry of installedOutfits) {
            if (entry.count <= 0 || sameResourceId(entry.id, outfitId)) {
                continue;
            }
            if (sameResourceId(entry.id, spec.nativeOutfitId)) {
                return `This Vell-os projection already manifests ${spec.weaponName} natively.`;
            }
            if (entry.weapons) {
                for (const [wId, wCount] of Object.entries(entry.weapons)) {
                    if (wCount > 0 && spec.weaponIds.some(targetWId => sameResourceId(wId, targetWId))) {
                        return `This Vell-os projection already manifests ${spec.weaponName} natively.`;
                    }
                }
            }
        }
    }
    return undefined;
}

export function getVellosOutfitPurchaseRejection(params: {
    readonly outfitId: string;
    readonly hullId: string | undefined;
    readonly hull?: { readonly id?: string; readonly outfits?: Readonly<Record<string, number>> };
    readonly installedCounts?: OutfitCountMap;
    readonly installedDetails?: Iterable<InstalledOutfitWeaponInfo>;
    readonly arenaMode: boolean;
}): string | undefined {
    if (!params.arenaMode) {
        return undefined;
    }
    const isVellos = isVellosHullId(params.hullId);
    if (isVellos) {
        if (!isOutfitAllowedOnVellosHull(params.outfitId, params.installedCounts, params.hullId)) {
            return VELLOS_HARDWARE_REJECTION_MSG;
        }
        return getVellosDuplicateNativeWeaponRejection(
            params.outfitId,
            params.hull ?? (params.hullId ? { id: params.hullId } : undefined),
            params.installedDetails,
        );
    }
    if (isVellosPsychicDisciplineId(params.outfitId) || isVellosDartAmmoOutfitId(params.outfitId)) {
        return PHYSICAL_HULL_DISCIPLINE_REJECTION_MSG;
    }
    return undefined;
}
