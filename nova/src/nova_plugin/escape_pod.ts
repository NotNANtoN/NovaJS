import { OutfitData } from 'novadatainterface/OutfitData';
import { ShipData } from 'novadatainterface/ShipData';
import { OutfitsState, outfitsStateFromRecord } from './outfit_plugin';
import { PersistentPlayerState } from './player_state';

export const BASIC_ESCAPE_POD_SHIP_ID = 'nova:128';

/**
 * Arena (`ffa_mega` / Conquest) Escape Pod 1-tier downgrade map.
 * Every retail hull steps down strictly 1 tier along its own faction family
 * (acyclic, terminating at `nova:128` Shuttle). Dying WITH an Escape Pod
 * consumes the pod, preserves credits & permanent Vell-os licenses, and issues
 * the stock 1-tier-lower hull instead of keeping the full warship or wiping all
 * the way back to a Shuttle.
 */
export const ARENA_ESCAPE_POD_TIER_DROP_BY_SHIP_ID: Readonly<Record<string, string>> = {
    // Civilian / Sigma Shipyards
    'nova:128': 'nova:128', // Shuttle (floor)
    'nova:129': 'nova:128', // Heavy Shuttle -> Shuttle
    'nova:136': 'nova:129', // Terrapin -> Heavy Shuttle
    'nova:379': 'nova:129', // Asteroid Miner -> Heavy Shuttle
    'nova:167': 'nova:129', // Viper -> Heavy Shuttle
    'nova:135': 'nova:167', // Lightning -> Viper
    'nova:137': 'nova:135', // Valkyrie -> Lightning
    'nova:133': 'nova:137', // Starbridge -> Valkyrie
    'nova:165': 'nova:133', // Mod Starbridge -> Starbridge
    'nova:134': 'nova:136', // Star Liner -> Terrapin
    'nova:132': 'nova:134', // Pegasus -> Star Liner
    'nova:131': 'nova:132', // Leviathan -> Pegasus

    // Federation Military
    'nova:144': 'nova:128', // Fed Viper -> Shuttle
    'nova:145': 'nova:144', // Fed Anaconda -> Fed Viper
    'nova:187': 'nova:145', // Fed Scout Ship -> Fed Anaconda
    'nova:142': 'nova:187', // Fed Patrol Boat -> Fed Scout Ship
    'nova:172': 'nova:142', // RAGE Gunboat -> Fed Patrol Boat
    'nova:140': 'nova:142', // IDA Frigate -> Fed Patrol Boat
    'nova:141': 'nova:140', // Fed Destroyer -> IDA Frigate
    'nova:143': 'nova:141', // Fed Carrier -> Fed Destroyer

    // Vell-os Psychic (permanent attunement licenses are preserved across death)
    'nova:173': 'nova:128', // Vell-os Dart -> Shuttle
    'nova:174': 'nova:173', // Vell-os Arrow -> Vell-os Dart
    'nova:175': 'nova:174', // Vell-os Javelin -> Vell-os Arrow

    // Auroran Empire
    'nova:155': 'nova:128', // Firebird -> Shuttle
    'nova:156': 'nova:155', // Phoenix -> Firebird
    'nova:138': 'nova:156', // Argosy -> Phoenix
    'nova:157': 'nova:138', // Thunderhead -> Argosy
    'nova:152': 'nova:157', // Abomination -> Thunderhead
    'nova:139': 'nova:152', // Enterprise -> Abomination
    'nova:154': 'nova:139', // Aurora Cruiser -> Enterprise
    'nova:153': 'nova:154', // Aurora Carrier -> Aurora Cruiser
    'nova:380': 'nova:153', // Auroran Thunderforge -> Aurora Carrier

    // Polaris
    'nova:161': 'nova:128', // Polaris Manta -> Shuttle
    'nova:182': 'nova:161', // Polaris Sprite -> Polaris Manta
    'nova:160': 'nova:182', // Polaris Cambrian -> Polaris Sprite
    'nova:163': 'nova:161', // Polaris Striker -> Polaris Manta
    'nova:159': 'nova:163', // Polaris Dragon -> Polaris Striker
    'nova:256': 'nova:159', // Polaris Zephyr -> Polaris Dragon
    'nova:158': 'nova:159', // Polaris Arachnid -> Polaris Dragon
    'nova:162': 'nova:158', // Polaris Scarab -> Polaris Arachnid
    'nova:164': 'nova:162', // Polaris Raven -> Polaris Scarab

    // Pirate / Outlaw
    'nova:166': 'nova:128', // Pirate Viper -> Shuttle
    'nova:150': 'nova:166', // Pirate Argosy -> Pirate Viper
    'nova:275': 'nova:150', // Pirate Thunderhead -> Pirate Argosy
    'nova:149': 'nova:275', // Pirate Valkyrie -> Pirate Thunderhead
    'nova:151': 'nova:149', // Pirate Enterprise -> Pirate Valkyrie
    'nova:148': 'nova:151', // Pirate Starbridge -> Pirate Enterprise
    'nova:146': 'nova:148', // Manticore -> Pirate Starbridge
    'nova:147': 'nova:146', // Pirate Carrier -> Manticore
    'nova:378': 'nova:147', // Kestrel -> Pirate Carrier

    // Rebel & Wild Geese
    'nova:177': 'nova:128', // Rebel Viper -> Shuttle
    'nova:274': 'nova:177', // Rebel Lightning -> Rebel Viper
    'nova:191': 'nova:274', // Wild Geese Lightning -> Rebel Lightning
    'nova:179': 'nova:191', // Rebel Valkyrie -> Wild Geese Lightning
    'nova:276': 'nova:179', // Rebel Thunderhead -> Rebel Valkyrie
    'nova:178': 'nova:276', // Rebel Starbridge -> Rebel Thunderhead
    'nova:181': 'nova:178', // Rebel Destroyer -> Rebel Starbridge
    'nova:180': 'nova:181', // Rebel Dragon -> Rebel Destroyer
    'nova:412': 'nova:180', // Rebel IDA Frigate -> Rebel Dragon
};

/**
 * Resolve the 1-tier-lower replacement hull issued when an Arena pilot dies
 * with an installed Escape Pod (`nova:188`).
 */
export function resolveArenaEscapePodTierDropShipId(
    currentShipId: string | undefined,
    options?: {
        readonly fallbackTiers?: readonly string[];
        readonly fallbackTier?: number;
    },
): string {
    if (currentShipId) {
        const mapped = ARENA_ESCAPE_POD_TIER_DROP_BY_SHIP_ID[currentShipId];
        if (mapped) {
            return mapped;
        }
    }
    const tiers = options?.fallbackTiers;
    if (tiers && tiers.length > 0) {
        const directIdx = currentShipId ? tiers.indexOf(currentShipId) : -1;
        const idx = directIdx >= 0
            ? directIdx
            : Math.max(0, Math.min(tiers.length - 1, Math.round(options?.fallbackTier ?? 0)));
        return tiers[Math.max(0, idx - 1)] ?? BASIC_ESCAPE_POD_SHIP_ID;
    }
    return BASIC_ESCAPE_POD_SHIP_ID;
}

/**
 * The Bible reserves dësc 13999 as the "Message shown after the player uses
 * an escape pod." This is the unpadded text of retail resource 13999.
 */
export const ESCAPE_POD_RETAIL_MESSAGE =
    'After several weeks of sensory deprivation as you drift aimlessly in '
    + 'space, trying to stay sane in the tiny little cabin of your escape pod, '
    + 'a passing prospector picks up your distress beacon and is kind enough '
    + 'to come to your rescue.  You slowly make your way back to civilization, '
    + 'where you work several dreary odd jobs to scratch up enough money to '
    + 'buy a new ship and once again begin roaming the spaceways...';

export function findEscapePodOutfit(
    outfits: ReadonlyMap<string, { readonly count: number }>,
    getOutfit: (id: string) =>
        Pick<OutfitData, 'isEscapePod'> | undefined,
): string | undefined {
    for (const [id, state] of outfits) {
        if (state.count > 0 && getOutfit(id)?.isEscapePod) {
            return id;
        }
    }
    return undefined;
}

export interface EscapePodRecovery {
    readonly playerState: PersistentPlayerState;
    readonly outfits: OutfitsState;
}

/**
 * Return the persisted pilot and ship inventory after an escape-pod rescue.
 * Pilot history is copied unchanged; ship cargo, including mission cargo, is
 * gone. Zeroing mission cargo metadata prevents legacy-save migration from
 * recreating destroyed cargo on the next load.
 */
export function recoverPilotAfterEscapePod(
    state: PersistentPlayerState,
    basicHull: Pick<
        ShipData,
        'id' | 'cargoCapacity' | 'fuelCapacity' | 'outfits'
    >,
): EscapePodRecovery {
    return {
        playerState: {
            ...state,
            shipId: basicHull.id,
            cargoCapacity: basicHull.cargoCapacity,
            holds: [],
            fuel: basicHull.fuelCapacity,
            activeMissions: state.activeMissions.map(mission => mission.cargo
                ? {
                    ...mission,
                    cargo: {
                        ...mission.cargo,
                        quantity: 0,
                    },
                }
                : { ...mission }),
        },
        outfits: outfitsStateFromRecord(basicHull.outfits),
    };
}

export const PERS_ESCAPE_POD_FLAG = 0x0002;
export const GOVERNMENT_SUPPRESS_PERS_ESCAPE_POD_FLAG = 0x0100;

export type PersEscapePodDisposition = 'none' | 'launch' | 'suppress';

/**
 * Bible: "'pers' ships of this govt won't use escape pod, but will act as if
 * they did." Suppression hides the launch; it does not kill the persistent
 * pilot.
 */
export function persEscapePodDisposition(
    persFlags: number,
    governmentFlags: number,
): PersEscapePodDisposition {
    if (!(persFlags & PERS_ESCAPE_POD_FLAG)) {
        return 'none';
    }
    return governmentFlags & GOVERNMENT_SUPPRESS_PERS_ESCAPE_POD_FLAG
        ? 'suppress' : 'launch';
}
