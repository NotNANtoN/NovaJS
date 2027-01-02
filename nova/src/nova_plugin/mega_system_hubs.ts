import { NovaDataType } from 'novadatainterface/NovaDataInterface';
import type { PlanetData } from 'novadatainterface/PlanetData';
import { bareResourceId, sameResourceId } from '../common/resource_id';

export type MegaHubFaction =
    | 'federation'
    | 'auroran'
    | 'polaris'
    | 'pirate'
    | 'rebel'
    | 'frontier_outpost';

/**
 * Per-bot faction purchasing & home-hub doctrine in `ffa_mega`.
 * Spreads the 16 persistent Sol bots across all 6 EV Nova factions
 * (Federation, Auroran, Rebel, Pirate, Polaris, Vell-os) while keeping
 * universal starter & mining hulls accessible to every bot.
 */
export type MegaBotDoctrine =
    | 'federation'
    | 'auroran'
    | 'rebel'
    | 'pirate'
    | 'polaris'
    | 'vellos';

/** Universal starter, hauler & mining hulls allowed for every bot doctrine. */
export const MEGA_UNIVERSAL_STARTER_SHIP_NUMS: ReadonlySet<number> = new Set<number>([
    128, // Shuttle
    129, // Heavy Shuttle
    136, // Terrapin (125t hauler)
    379, // Asteroid Miner (100t + 4 mining lasers)
]);

/** Vell-os psychic ships (exclusively manifested by `vellos` doctrine bots). */
export const MEGA_VELLOS_SHIP_NUMS: ReadonlySet<number> = new Set<number>([
    173, // Vell-os Dart
    174, // Vell-os Arrow
    175, // Vell-os Javelin
]);

/**
 * Sigma/civilian stepping-stone hulls on Earth available to `vellos` bots while
 * accumulating credits for Dart (950k) / Arrow (3.6M) / Javelin (7.5M) licenses.
 */
const MEGA_VELLOS_CIVILIAN_STEP_SHIP_NUMS: ReadonlySet<number> = new Set<number>([
    132, // Pegasus
    133, // Starbridge
    134, // Star Liner
    135, // Lightning
    137, // Valkyrie
    165, // Mod Starbridge
    167, // Viper
]);

// Deterministic balanced 16-bot Sol mix:
// 3 Federation (0,6,12), 3 Auroran (1,7,13), 3 Rebel (2,8,14),
// 3 Pirate (3,9,15), 2 Polaris (4,10), 2 Vell-os (5,11).
const MEGA_BOT_DOCTRINE_RING: readonly MegaBotDoctrine[] = [
    'federation', 'auroran', 'rebel', 'pirate', 'polaris', 'vellos',
    'federation', 'auroran', 'rebel', 'pirate', 'polaris', 'vellos',
    'federation', 'auroran', 'rebel', 'pirate',
] as const;

const FFA_BOT_ID_RE = /^ffa-(\d+)$/i;
const doctrineByBotIdCache = new Map<string, MegaBotDoctrine | undefined>();

/**
 * Maps a Sol `ffa_mega` bot ID (`ffa-0`..`ffa-15`, etc.) to its faction
 * doctrine. Returns `undefined` for non-`ffa-<n>` IDs so unit tests and
 * custom bots retain unrestricted shopping.
 */
export function resolveMegaBotDoctrine(botId: string | undefined): MegaBotDoctrine | undefined {
    if (!botId) return undefined;
    const hit = doctrineByBotIdCache.get(botId);
    if (hit !== undefined || doctrineByBotIdCache.has(botId)) return hit;
    const m = FFA_BOT_ID_RE.exec(botId.trim());
    let res: MegaBotDoctrine | undefined;
    if (m) {
        const idx = Number(m[1]);
        if (Number.isFinite(idx) && idx >= 0) {
            res = MEGA_BOT_DOCTRINE_RING[idx % MEGA_BOT_DOCTRINE_RING.length];
        }
    }
    if (doctrineByBotIdCache.size > 256) doctrineByBotIdCache.clear();
    doctrineByBotIdCache.set(botId, res);
    return res;
}

export function doctrineHomePlanetId(doctrine: MegaBotDoctrine): string {
    switch (doctrine) {
        case 'federation':
        case 'vellos':
            return 'nova:128'; // Earth
        case 'auroran':
            return 'nova:158'; // Mars
        case 'polaris':
            return 'nova:160'; // Europa
        case 'pirate':
            return 'conquest:dwarf_ceres'; // Ceres
        case 'rebel':
            return 'conquest:moon_titan'; // Titan
    }
}

export function isDoctrineHomeHub(
    hub: MegaHubSpec | undefined,
    doctrine: MegaBotDoctrine | undefined,
): boolean {
    if (!hub || !doctrine) return false;
    return doctrine === 'vellos' ? hub.allowsVellos : hub.faction === doctrine;
}

export function isVellosAllowedForDoctrine(doctrine: MegaBotDoctrine | undefined): boolean {
    return doctrine === undefined || doctrine === 'vellos';
}

export function isMegaShipAllowedForDoctrine(
    hub: MegaHubSpec,
    shipNum: number,
    doctrine: MegaBotDoctrine | undefined,
): boolean {
    if (!doctrine) return true;
    if (MEGA_UNIVERSAL_STARTER_SHIP_NUMS.has(shipNum)) return true;
    if (MEGA_VELLOS_SHIP_NUMS.has(shipNum)) return doctrine === 'vellos';
    if (doctrine === 'vellos') {
        return hub.faction === 'federation' && MEGA_VELLOS_CIVILIAN_STEP_SHIP_NUMS.has(shipNum);
    }
    return hub.faction === doctrine;
}

export interface MegaHubSpec {
    readonly planetId: string;
    /** Optional fallback planet IDs (e.g. `conquest:sol_mars` when retail `nova:158` is absent). */
    readonly aliasPlanetIds?: readonly string[];
    readonly name: string;
    readonly faction: MegaHubFaction;
    /** Short faction badge displayed on the M Tactical Map Inspector Card (no emojis). */
    readonly mapBadge: string;
    /** Full hub subtitle displayed in the Spaceport header for Sol Mega-System hubs. */
    readonly subtitle: string;
    /** Optional landing description override for custom/inhabited Sol bodies in `ffa_mega`. */
    readonly landingDesc?: string;
    readonly isMajorHub: boolean;
    readonly isStation: boolean;
    readonly hasShipyard: boolean;
    readonly hasOutfitter: boolean;
    readonly hasBar: boolean;
    readonly hasCommodity: boolean;
    /** Authoritative low-byte spöb service & status bitmask in `ffa_mega`. */
    readonly flags: number;
    /** Retail numeric ship IDs (`nova:<n>`) purchasable at this hub in `ffa_mega`. */
    readonly shipNums: ReadonlySet<number>;
    /** Retail numeric outfit IDs (`nova:<n>`) stocked exclusively by this hub in `ffa_mega`. */
    readonly outfitNums: ReadonlySet<number>;
    /** Whether Vell-os attunement licenses & ships are unlocked here (`Earth` only). */
    readonly allowsVellos: boolean;
    /** True for Minor Frontier Outposts (stocks utility/mining/basic defense outfits only). */
    readonly outpostUtilityOnly?: boolean;
    /** Preferred retail landing landscape PICT ID (used only when present in `ids.PictImage`). */
    readonly customLandingPict?: string;
    /** Optional fallback retail landing landscape PICT ID if primary is missing. */
    readonly fallbackLandingPict?: string;
    /** Optional custom orbital SpriteSheet ID hook (activates only when present in `ids.SpriteSheet`). */
    readonly customSpriteId?: string;
}

const FLAG_CAN_LAND = 0x0001;
const FLAG_COMMODITY = 0x0002;
const FLAG_OUTFITTER = 0x0004;
const FLAG_SHIPYARD = 0x0008;
const FLAG_IS_STATION = 0x0010;
const FLAG_UNINHABITED = 0x0020;
const FLAG_BAR = 0x0040;

const HUB_CONTROLLED_FLAG_MASK =
    FLAG_CAN_LAND
    | FLAG_COMMODITY
    | FLAG_OUTFITTER
    | FLAG_SHIPYARD
    | FLAG_IS_STATION
    | FLAG_UNINHABITED
    | FLAG_BAR;

const MAJOR_PLANET_HUB_FLAGS =
    FLAG_CAN_LAND | FLAG_COMMODITY | FLAG_OUTFITTER | FLAG_SHIPYARD | FLAG_BAR;

const MAJOR_STATION_HUB_FLAGS =
    FLAG_CAN_LAND | FLAG_COMMODITY | FLAG_OUTFITTER | FLAG_SHIPYARD | FLAG_IS_STATION | FLAG_BAR;

const OUTPOST_NO_SHIPYARD_FLAGS =
    FLAG_CAN_LAND | FLAG_COMMODITY | FLAG_OUTFITTER | FLAG_BAR;

/**
 * Utility, mining, basic defense, and basic resupply outfits stocked at Minor
 * Frontier Outposts (`Venus`, `Triton`) in Sol Mega-System (`ffa_mega`).
 */
export const MEGA_OUTPOST_UTILITY_OUTFITS = new Set<number>([
    128, 129, 131,      // Light/Medium Blaster, Medium Blaster Turret
    134, 135, 136, 137, // IR & Radar Missile Launchers + Ammo
    177, 179, 228,      // Fusion/Fission Reactors, Solar Panels
    180, 182,           // Carbon Fiber, Titanium Lattice
    188,                // Escape Pod
    190, 192,           // Mass Expansion & Mass Retool
    193, 195,           // Shield Recharger & Shield Buffer
    199,                // Overdrive
    262,                // Ion Dissipator
    270,                // Asteroid Mining Laser
    437,                // Repair Droids
]);

/**
 * Single-Source-of-Truth Sol Mega-System (`ffa_mega`) Faction Hub & Minor
 * Frontier Outpost registry. Strictly scoped to `ffa_mega`; never alters
 * Story Co-op or Team Conquest.
 */
export const MEGA_HUB_SPECS: readonly MegaHubSpec[] = [
    // --- 5 Major Faction Hubs ---
    {
        planetId: 'nova:128',
        name: 'Earth',
        faction: 'federation',
        mapBadge: 'FEDERATION CORE',
        subtitle: 'FEDERATION CORE — KANE BAND & VELL-OS CONCLAVE',
        landingDesc: "Homeworld of humanity and seat of the post-Bureau Sol Free-Trade Charter. Encircled by the Kane Band — Omata Kane's immense orbital shipyard ring dominated by Sigma Shipyards — Earth fields Federation naval hulls while the liberated Vell-os Conclave attunes third- through first-order telepaths free of Bureau collars.",
        isMajorHub: true,
        isStation: false,
        hasShipyard: true,
        hasOutfitter: true,
        hasBar: true,
        hasCommodity: true,
        flags: MAJOR_PLANET_HUB_FLAGS,
        shipNums: new Set<number>([
            // Civilian / Sigma Shipyards + Asteroid Miner
            128, 129, 131, 132, 133, 134, 135, 136, 137, 165, 167, 379,
            // Federation Military
            140, 141, 142, 143, 144, 145, 172, 187,
            // Vell-os (gated behind existing attunement licenses)
            173, 174, 175,
        ]),
        outfitNums: new Set<number>([
            142, 143, 144,      // Raven Rocket Pod, Rocket, Rocket Turret
            145, 146,           // Stellar Grenade Launcher & Grenade
            157, 158, 159, 160, // Viper Bay & Anaconda Bay
            175, 176,           // EMP Torpedo Tube & Torpedo
            211,                // Federation Cloaking Device
            235,                // Matter/Antimatter Reactor
            333, 334, 340,      // Sigma Tune-ups (Engine, Electrical, Mass; excludes 335 Mounts no-op)
            435, 436, 438,      // Hellhound Missile Launcher/Ammo, Light Cannon
        ]),
        allowsVellos: true,
        customLandingPict: 'conquest:land_earth',
        fallbackLandingPict: 'nova:10000',
    },
    {
        planetId: 'nova:158',
        aliasPlanetIds: ['conquest:sol_mars'],
        name: 'Mars',
        faction: 'auroran',
        mapBadge: 'AURORAN FOUNDRY',
        subtitle: 'AURORAN IMPERIAL FOUNDRY',
        landingDesc: "Eight and a half centuries after humanity's failed terraforming attempt left Mars blanketed in mutated toxic algae, the Five Auroran Houses lease orbital Matrix Steel foundries and warship gantries overhead under the Sol Free-Trade Charter. Surface domes stay sealed while Imperial yards forge railguns, Fusion Pulse batteries, and heavy battle hulls in low orbit.",
        isMajorHub: true,
        isStation: false,
        hasShipyard: true,
        hasOutfitter: true,
        hasBar: true,
        hasCommodity: true,
        flags: MAJOR_PLANET_HUB_FLAGS,
        shipNums: new Set<number>([
            // Universal civilian starters, hauler & Asteroid Miner
            128, 129, 136, 379,
            // Full Auroran Empire line + Thunderhead (157) + Auroran Thunderforge (380)
            138, 139, 152, 153, 154, 155, 156, 157, 380,
        ]),
        outfitNums: new Set<number>([
            149, 150, 216,      // Fusion Pulse Cannon, Turret & Battery
            161, 162, 163, 164, // Firebird Bay & Phoenix Bay
            165, 166,           // Thunderhead Bay
            169, 170, 215,      // Hail Chaingun, Ammo, Storm Chaingun
            171, 172, 173, 174, // 100mm / 150mm / 200mm Railguns
            181,                // Matrix Steel
            217,                // Thunderhead Lance
            328, 329, 330,      // Disabling Fusion Pulse Turret, Disabling Radar Launcher & Missile
        ]),
        allowsVellos: false,
        customLandingPict: 'conquest:land_mars',
        fallbackLandingPict: 'nova:11002',
        customSpriteId: 'conquest:hub_mars',
    },
    {
        planetId: 'nova:160',
        name: 'Europa',
        faction: 'polaris',
        mapBadge: 'POLARIS ENCLAVE',
        subtitle: 'POLARIS BIO-ENCLAVE',
        landingDesc: "A Polaris Mu'hari and Nil'kemorya bio-enclave grown within the repurposed Colonial Council early-warning garrison above Europa's fractured ice crust and subsurface ocean. Arriving via the outer Sol Wormhole under the Sol Free-Trade Charter, its amniotic yards maintain a +15% orbital trade station exchange while quietly supplying BioRelay tech and Dragon designs toward Titan.",
        isMajorHub: true,
        isStation: true,
        hasShipyard: true,
        hasOutfitter: true,
        hasBar: true,
        hasCommodity: true,
        flags: MAJOR_STATION_HUB_FLAGS,
        shipNums: new Set<number>([
            // Universal civilian starters, hauler & Asteroid Miner
            128, 129, 136, 379,
            // Full Polaris line (Arachnid, Dragon, Cambrian, Manta, Scarab, Striker, Raven, Sprite, Zephyr)
            158, 159, 160, 161, 162, 163, 164, 182, 256,
        ]),
        outfitNums: new Set<number>([
            147,                // Polaron Cannon
            151, 152,           // Wraith Cannon & Wraithii
            153,                // Capacitor Pulse Laser
            154, 220,           // BioRelay Laser & Turreted BioRelay Laser
            155, 156,           // Polaron Torpedo Tube & Polaron Torpedo
            167, 168,           // Manta Bay & Manta
            183,                // Spun Diamond
            194, 196,           // Organic Shield & Shield Organelles
            235,                // Matter/Antimatter Reactor
            269,                // Cloaking Organ (upgraded; omits duplicate mk0 268)
            276, 277,           // Polaron Multi-Torpedo Tube & Polaron Multi-Torpedo
        ]),
        allowsVellos: false,
        customLandingPict: 'conquest:land_europa',
        fallbackLandingPict: 'nova:11003',
        customSpriteId: 'conquest:hub_europa',
    },
    {
        planetId: 'conquest:dwarf_ceres',
        name: 'Ceres',
        faction: 'pirate',
        mapBadge: 'PIRATE FREEPORT',
        subtitle: 'PIRATE FREEPORT — CERES DRYDOCK',
        landingDesc: 'Unpoliced Main Asteroid Belt freeport carved beneath the bright salt flats of Occator Crater beyond the Sol Free-Trade Charter patrol lanes. Smuggler drydocks, black-market ordnance bays, and outlaw shipwrights refit raiders and mercenaries across Sol.',
        isMajorHub: true,
        isStation: false,
        hasShipyard: true,
        hasOutfitter: true,
        hasBar: true,
        hasCommodity: true,
        flags: MAJOR_PLANET_HUB_FLAGS,
        shipNums: new Set<number>([
            // Universal civilian starters, hauler & Asteroid Miner
            128, 129, 136, 379,
            // Full Pirate line + Kestrel (378)
            146, 147, 148, 149, 150, 151, 166, 275, 378,
        ]),
        outfitNums: new Set<number>([
            142, 143, 144,      // Raven Rocket Pod, Rocket, Rocket Turret
            145, 146,           // Stellar Grenade Launcher & Grenade
            148,                // Ionic Particle Cannon
            149, 150,           // Fusion Pulse Cannon & Turret
            169, 170,           // Hail Chaingun & Ammo
            171, 172,           // 100mm / 150mm Railguns
            181,                // Matrix Steel
            198, 200,           // Port & Polish, Vectored Thrust
            218, 219,           // Pirate Viper Bay & Pirate Viper
            284, 285,           // Pirate Thunderhead Bay & Pirate Thunderhead
            347,                // Illegal Cloaking Device
            435, 436, 438,      // Hellhound Missile Launcher/Ammo, Light Cannon
        ]),
        allowsVellos: false,
        customLandingPict: 'conquest:land_ceres',
        fallbackLandingPict: 'nova:11000',
        customSpriteId: 'conquest:hub_ceres',
    },
    {
        planetId: 'conquest:moon_titan',
        name: 'Titan',
        faction: 'rebel',
        mapBadge: 'REBEL HAVEN',
        subtitle: 'REBEL & WILD GEESE HAVEN',
        landingDesc: "Hidden beneath Titan's dense amber nitrogen haze above liquid methane seas, this fortified Rebellion and Wild Geese sanctuary refits stolen Federation frames alongside experimental stealth systems and covert Nil'kemorya bio-tech supplied from Europa.",
        isMajorHub: true,
        isStation: false,
        hasShipyard: true,
        hasOutfitter: true,
        hasBar: true,
        hasCommodity: true,
        flags: MAJOR_PLANET_HUB_FLAGS,
        shipNums: new Set<number>([
            // Universal civilian starters, hauler & Asteroid Miner
            128, 129, 136, 379,
            // Full Rebel & Wild Geese line
            177, 178, 179, 180, 181, 191, 274, 276, 412,
        ]),
        outfitNums: new Set<number>([
            138, 139, 140, 141, // Gravimetric & Etheric Wake Missile Launchers + Ammo
            147, 148,           // Polaron Cannon & Ionic Particle Cannon
            154, 220,           // BioRelay Laser & Turreted BioRelay Laser
            175, 176,           // EMP Torpedo Tube & Torpedo
            198, 200,           // Port & Polish, Vectored Thrust
            234,                // Rebel Cloaking Device
            235,                // Matter/Antimatter Reactor
            298, 299,           // Rebel Viper Bay & Rebel Viper
            345, 346,           // Wraith Cannon & Wraithii
            435, 436, 438,      // Hellhound Missile Launcher/Ammo, Light Cannon
        ]),
        allowsVellos: false,
        customLandingPict: 'conquest:land_titan',
        fallbackLandingPict: 'nova:10028',
        customSpriteId: 'conquest:hub_titan',
    },

    // --- 2 Minor Frontier Outposts (No Capital Warships) ---
    {
        planetId: 'conquest:sol_venus',
        name: 'Venus',
        faction: 'frontier_outpost',
        mapBadge: 'FRONTIER OUTPOST',
        subtitle: 'VENUS CLOUD AEROSTAT',
        landingDesc: "Buoyant Sol Charter cloud aerostat suspended 55 km above Venus's crushing surface. Offers hull repair, fuel, Hangar storage, a local trade desk, utility mining gear, and light civilian hulls.",
        isMajorHub: false,
        isStation: false,
        hasShipyard: true,
        hasOutfitter: true,
        hasBar: true,
        hasCommodity: true,
        flags: MAJOR_PLANET_HUB_FLAGS,
        shipNums: new Set<number>([
            // Light civilian & mining hulls ONLY
            128, 129, 136, 379,
        ]),
        outfitNums: new Set<number>(),
        allowsVellos: false,
        outpostUtilityOnly: true,
        customLandingPict: 'conquest:land_venus',
        customSpriteId: 'conquest:hub_venus',
    },
    {
        planetId: 'conquest:moon_triton',
        name: 'Triton',
        faction: 'frontier_outpost',
        mapBadge: 'FRONTIER OUTPOST',
        subtitle: 'TRITON RIM RESEARCH STATION',
        landingDesc: "Cryogenic outer-Sol Charter research and refit outpost anchored on Triton's nitrogen-geyser plains. No shipyard facilities, but offers emergency hull repair, fuel, Hangar storage, Bar comms, and frontier utility resupply.",
        isMajorHub: false,
        isStation: false,
        hasShipyard: false,
        hasOutfitter: true,
        hasBar: true,
        hasCommodity: true,
        flags: OUTPOST_NO_SHIPYARD_FLAGS,
        shipNums: new Set<number>(),
        outfitNums: new Set<number>(),
        allowsVellos: false,
        outpostUtilityOnly: true,
        customLandingPict: 'conquest:land_triton',
        customSpriteId: 'conquest:hub_triton',
    },
] as const;

/** Custom injected Sol bodies that act as inhabited hubs/outposts in `ffa_mega`. */
export const MEGA_HUB_CUSTOM_PLANET_IDS: readonly string[] = [
    'conquest:dwarf_ceres',
    'conquest:moon_titan',
    'conquest:sol_venus',
    'conquest:moon_triton',
] as const;

const MEGA_HUB_CUSTOM_ID_SET = new Set<string>([
    ...MEGA_HUB_CUSTOM_PLANET_IDS,
    'conquest:sol_mars',
]);

const MEGA_HUB_SPEC_BY_ID = new Map<string, MegaHubSpec>();
const MEGA_HUB_SPEC_BY_BARE_ID = new Map<string, MegaHubSpec>();
for (let i = 0; i < MEGA_HUB_SPECS.length; i++) {
    const spec = MEGA_HUB_SPECS[i]!;
    MEGA_HUB_SPEC_BY_ID.set(spec.planetId, spec);
    const bare = bareResourceId(spec.planetId);
    if (!MEGA_HUB_SPEC_BY_BARE_ID.has(bare)) {
        MEGA_HUB_SPEC_BY_BARE_ID.set(bare, spec);
    }
    if (spec.aliasPlanetIds) {
        for (let j = 0; j < spec.aliasPlanetIds.length; j++) {
            const alias = spec.aliasPlanetIds[j]!;
            MEGA_HUB_SPEC_BY_ID.set(alias, spec);
            const aliasBare = bareResourceId(alias);
            if (!MEGA_HUB_SPEC_BY_BARE_ID.has(aliasBare)) {
                MEGA_HUB_SPEC_BY_BARE_ID.set(aliasBare, spec);
            }
        }
    }
}

/**
 * Resolves a planet ID to its declarative `MegaHubSpec` in Sol Mega-System
 * (`ffa_mega`). Matches strictly by resource ID (including `aliasPlanetIds`)
 * so synthetic test planets reusing retail names never falsely collide.
 */
export function getMegaHubSpec(planetId: string | undefined): MegaHubSpec | undefined {
    if (!planetId) {
        return undefined;
    }
    const direct = MEGA_HUB_SPEC_BY_ID.get(planetId);
    if (direct) {
        return direct;
    }
    const trimmed = planetId.trim();
    if (!trimmed) {
        return undefined;
    }
    return MEGA_HUB_SPEC_BY_ID.get(trimmed) ?? MEGA_HUB_SPEC_BY_BARE_ID.get(bareResourceId(trimmed));
}

export function isMegaHubCustomPlanetId(planetId: string | undefined): boolean {
    if (!planetId) {
        return false;
    }
    return MEGA_HUB_CUSTOM_ID_SET.has(planetId.trim().toLowerCase());
}

/**
 * Merges a hub's authoritative `ffa_mega` service/habitation/station flags
 * onto a planet's existing raw spöb flags while preserving upper non-service bits.
 */
export function computeMegaHubFlags(
    baseFlags: number | undefined,
    hub: MegaHubSpec,
): number {
    const cleanBase = typeof baseFlags === 'number' && Number.isFinite(baseFlags)
        ? (baseFlags & ~HUB_CONTROLLED_FLAG_MASK)
        : 0;
    return cleanBase | hub.flags;
}

export interface MegaHubOverrideOptions {
    readonly availablePictIds?: ReadonlySet<string>;
    readonly availableSpriteIds?: ReadonlySet<string>;
}

/**
 * Returns a fresh cloned `PlanetData` with `ffa_mega` hub overrides applied
 * (flags, habitation, landing, spaceport services, optional landing landscape
 * when present in `availablePictIds`, optional landingDesc, and optional
 * `customSpriteId` when present in `availableSpriteIds`).
 * Never mutates the input `PlanetData` object.
 */
export function applyMegaHubPlanetOverrides<T extends PlanetData>(
    planet: T,
    options?: MegaHubOverrideOptions,
): T {
    const hub = getMegaHubSpec(planet.id);
    if (!hub) {
        return planet;
    }
    const flags = computeMegaHubFlags(planet.flags, hub);
    let landingPict = planet.landingPict;
    let hasCustomLandingPict = planet.hasCustomLandingPict;
    if (hub.customLandingPict && options?.availablePictIds) {
        if (options.availablePictIds.has(hub.customLandingPict)) {
            landingPict = hub.customLandingPict;
            hasCustomLandingPict = true;
        } else if (
            hub.fallbackLandingPict
            && options.availablePictIds.has(hub.fallbackLandingPict)
        ) {
            landingPict = hub.fallbackLandingPict;
            hasCustomLandingPict = true;
        }
    }
    let animation = planet.animation;
    if (
        hub.customSpriteId
        && options?.availableSpriteIds?.has(hub.customSpriteId)
        && planet.animation?.images?.baseImage
    ) {
        animation = {
            ...planet.animation,
            id: hub.customSpriteId,
            images: {
                ...planet.animation.images,
                baseImage: {
                    ...planet.animation.images.baseImage,
                    id: hub.customSpriteId,
                    dataType: NovaDataType.SpriteSheetImage,
                    frames: {
                        normal: { start: 0, length: 1 },
                    },
                },
            },
        };
    }
    return {
        ...planet,
        flags,
        canLand: true,
        inhabited: true,
        hasCommodityExchange: hub.hasCommodity,
        hasOutfitter: hub.hasOutfitter,
        hasShipyard: hub.hasShipyard,
        hasBar: hub.hasBar,
        landingPict,
        hasCustomLandingPict,
        ...(hub.landingDesc ? { landingDesc: hub.landingDesc } : {}),
        animation,
    };
}
