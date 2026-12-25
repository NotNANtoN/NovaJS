import { bareResourceId } from '../common/resource_id';
import {
    getMegaHubSpec,
    isMegaHubCustomPlanetId,
    type MegaHubFaction,
} from '../nova_plugin/mega_system_hubs';
import type { RealmGameMode } from '../nova_plugin/realm';

/**
 * Retail bar wording. STR# 150 supplies controls, STR# 8100 is named
 * “Commercials”, and STR# 8101 is named “Generic News” in the retail fork.
 * Keeping the indices here prevents UI code from replacing missing resources
 * with invented copy.
 */
export const BAR_STRING_LISTS = {
    buttons: 150,
    messages: 2002,
    commercials: 8100,
    news: 8101,
} as const;

/** One-based STR# 150 positions, as stored by the resource fork. */
export const BAR_BUTTON_STRING_INDEX = {
    done: 5,
    bar: 10,
    gamble: 11,
    holovid: 12,
    hireEscort: 13,
    bet1000: 14,
    bet5000: 15,
    missionBbs: 16,
    info: 48,
} as const;

/** One-based STR# 2002 positions used by escort UI. */
export const ESCORT_MESSAGE_STRING_INDEX = {
    noEscorts: 51,
    maximumEscorts: 124,
    hiredEscort: 166,
    noShipsForHire: 224,
    hiringPrice: 228,
    pay: 297,
    oneDefected: 302,
    someDefected: 303,
} as const;

export type BarFlavorKind = 'news' | 'holovid' | 'rumors' | 'leads';

export interface RetailStringLists {
    buttons?: readonly string[];
    messages?: readonly string[];
    commercials?: readonly string[];
    news?: readonly string[];
}

/** Read a one-based retail STR# entry without manufacturing fallback text. */
export function retailString(
    list: readonly string[] | undefined,
    oneBasedIndex: number,
): string | undefined {
    if (!list || !Number.isInteger(oneBasedIndex) || oneBasedIndex < 1) {
        return undefined;
    }
    const value = list[oneBasedIndex - 1];
    return value && value.length > 0 ? value : undefined;
}

export function barButtonLabel(
    lists: RetailStringLists,
    button: keyof typeof BAR_BUTTON_STRING_INDEX,
): string | undefined {
    return retailString(
        lists.buttons,
        BAR_BUTTON_STRING_INDEX[button],
    );
}

/**
 * Select retail flavor cyclically. Holovid uses STR# 8100 commercials while
 * ordinary bar talk uses STR# 8101 news; both names come from the resource
 * map, not inferred prose.
 */
export function barFlavorText(
    lists: RetailStringLists,
    kind: BarFlavorKind,
    index: number,
): string | undefined {
    const source = kind === 'holovid' ? lists.commercials : lists.news;
    if (!source || source.length === 0) {
        return undefined;
    }
    const normalized = ((Math.floor(index) % source.length)
        + source.length) % source.length;
    return source[normalized];
}

export type MeasureText = (text: string) => number;

/**
 * Wrap all source text into the measured pane. Long tokens are split only
 * when a complete token cannot fit, so no retail sentence is shortened.
 */
export function wrapBarText(
    text: string,
    width: number,
    measure: MeasureText,
): string {
    if (!(width > 0) || text.length === 0) {
        return text;
    }
    return text.split(/\r?\n/).map(paragraph => {
        const words = paragraph.split(/\s+/).filter(Boolean);
        const lines: string[] = [];
        let line = '';
        for (const word of words) {
            const candidate = line ? `${line} ${word}` : word;
            if (measure(candidate) <= width) {
                line = candidate;
                continue;
            }
            if (line) {
                lines.push(line);
                line = '';
            }
            if (measure(word) <= width) {
                line = word;
                continue;
            }
            let fragment = '';
            for (const character of word) {
                if (fragment && measure(fragment + character) > width) {
                    lines.push(fragment);
                    fragment = character;
                } else {
                    fragment += character;
                }
            }
            line = fragment;
        }
        if (line || words.length === 0) {
            lines.push(line);
        }
        return lines.join('\n');
    }).join('\n');
}

export interface BarRumorContext {
    planetName?: string;
    systemName?: string;
    governmentName?: string;
    governmentId?: string;
    gameMode?: RealmGameMode;
    legalStanding?: number;
    combatRating?: number;
    missionBits?: ReadonlySet<number> | readonly boolean[];
    credits?: number;
}

export const GENERIC_RUMORS = [
    "A grizzled freighter captain takes a long drink: 'Watch the outer asteroid fields. Scanners have picked up unidentified sensor ghosts jumping near the fringe.'",
    "A free trader grumbles: 'The hyperjump fuel prices keep climbing, yet the patrol fleets never seem to arrive when the pirates drop out of hyperspace.'",
    "A cargo broker whispers: 'There is a heavy demand for industrial metals and medical supplies in the border colonies. A smart pilot could turn a serious profit.'",
    "An old asteroid miner taps his glass: 'I swear I saw a derelict cruiser drifting in the deep halo last month. Engines cold, no transponder. Somebody is going to strike gold salvage.'",
    "A pilot at the next table warns: 'Keep your shields charged even in regulated lanes. Outlaw raiders have been using ion cannons to disable solitary haulers before they can jump.'",
];

/**
 * Story-era EV Nova faction rumors (pre-armistice galactic baseline).
 * Strictly free of Sol Mega-System post-armistice Charter spoilers.
 */
export const FACTION_RUMORS: Record<string, string[]> = {
    // Federation / Core
    federation: [
        "A naval officer mutters: 'Command is tightening security around the core hypergates. Too many rebel sympathizers slipping contraband through the network.'",
        "A supply sergeant talks quietly: 'The fleet is dispatching heavy destroyers to the border. The Auroran Houses have been testing our patrol perimeters again.'",
        "A civil administrator sighs: 'The Bureau of Internal Investigation is running full diagnostic audits on all incoming shipping containers. Expect delays at customs.'",
    ],
    // Auroran / Five Houses
    auroran: [
        "A House warrior slams his gauntlet on the bar: 'Houses Moash and Tekel trade sharp words in Council, but honor is proven in the void with railguns and Matrix Steel.'",
        "A weapon smith grins fiercely: 'Our hulls may not carry Polaris shielding, but our Matrix Steel armor plates take a barrage that would vaporize a Federation scout.'",
        "A House elder speaks with measured pride: 'The Federation sends diplomats with paper treaties. True Aurorans respect only strength and unwavering loyalty to their House.'",
    ],
    // Polaris / Castes
    polaris: [
        "A cloaked Polaris observer murmurs: 'The Nil'kemorya watch the outer stars. Those who tamper with stolen bioship tech invite the reckoning of the Raven.'",
        "A black-clad Mu'hari envoy notes calmly: 'Polaris capacitor banks replenish organic shields faster than any standard human generator, yet outsiders seldom grasp the symbiosis.'",
        "A quiet scholar observes: 'Graviton ripples have been detected along the galactic rim. Deep-space Wraiths have been sighted near the outer corridors.'",
    ],
    // Rebel / Insurgency
    rebel: [
        "A freedom fighter whispers: 'The Federation Senate claims peace, but out here we see the cost of the Bureau's shadow games. Every liberated shipment counts.'",
        "A scout reports: 'Underground cells have established safe hyperlane waypoints for friendly commanders. Keep your eyes open for encrypted beacon frequencies.'",
        "A rebel technician smiles: 'We just retrofitted a captured gunship with military-grade blasters. The core fleets are in for a surprise.'",
    ],
    // Pirate / Outlaw
    pirate: [
        "A scarred corsair laughs: 'The fat ore convoys coming out of the refinery worlds have half-strength escort wings this rotation. Time to collect a tax.'",
        "A smuggler winks: 'If you know how to mask your cargo hold emissions, you can slip right past the patrol scans and make triple on contraband.'",
        "A mercenary grunts: 'Watch out for local bounty hunters. If you have a price on your hull, stay away from the primary stellar nav-buoys.'",
    ],
};

/**
 * Post-armistice Sol Free-Trade Charter rumors, strictly scoped to Sol
 * Mega-System (`ffa_mega`) and its custom Sol hubs so Story Co-op stays
 * completely uncontaminated.
 */
export const SOL_CHARTER_RUMORS: Record<MegaHubFaction, string[]> = {
    federation: [
        "A Sigma Shipyards foreman taps his glass: 'Half the Kane Band gantries are back on civilian refits under the Sol Free-Trade Charter, though the navy still reserves the inner slips.'",
        "A retired courier lowers his voice: 'With the Bureau collars finally broken, Earth's Vell-os Conclave answers to no intelligence director — they accept outer-Sol Exotic Matter tributes on their own terms.'",
        "A Federation quartermaster checks a manifest: 'Earth's orbital drydocks still stock Viper and Anaconda bays, while the Auroran Houses keep their Thunderhead foundries out over Mars.'",
    ],
    auroran: [
        "A House Heraan quartermaster checks a freight manifest: 'Mars below is still choked with eight-century-old toxic algae, yet the orbital Matrix Steel foundries we leased under the Sol Charter forge Thunderheads faster than half the Rim.'",
        "A House Moash weaponsmith grins: 'Our leased Martian gantries turn out 200mm Railguns and Fusion Pulse batteries round the clock. Let Earth keep its shiny shields.'",
        "A House Tekel captain scoffs at a Sol Charter customs notice: 'We honor the armistice over the Kane Band, pilot, but beyond Mars orbit steel still decides who keeps the ore.'",
    ],
    polaris: [
        "A black-clad Mu'hari envoy speaks quietly: 'Our enclave inside Europa's old Colonial Council garrison came through the outer Sol Wormhole under the Charter — we hold the +15% station exchange, and what the Nil'kemorya share with Titan stays between friends.'",
        "A Tre'pira bioship tender murmurs: 'Europa's subsurface ocean supplies ideal cryogenic mass for our amniotic vats. Haul distant outer-Sol alloys here for the station bonus — local Jovian rock triggers Port Authority tariffs.'",
        "A Nil'kemorya watcher gazes toward the outer nav buoys: 'Void Wraiths and Krypt Pods prowl beyond the Kuiper perimeter. Only fools stray past 5,100 units without capital shielding.'",
    ],
    rebel: [
        "A Wild Geese pilot checks a methane-haze radar plot: 'Between refurbished Federation frames and the BioRelay conduits slipping over from Europa's Nil'kemorya enclave, Titan can outrun half the core patrols.'",
        "A Rebellion deck chief wipes grease from a Rebel Dragon hull: 'Saturn's rings hide our approaches well, and Europa's bio-enclave keeps us supplied with Wraith cannons whenever Charter patrols look the other way.'",
        "A Wild Geese scout lowers his voice: 'Don't sell Saturn Helium-3 right here on Titan — Port Authority local tariffs cut it by ninety percent. Run it across Sol to Earth or Mars instead.'",
    ],
    pirate: [
        "A scarred drydock rigger laughs: 'Under Occator Crater's salt flats on Ceres, nobody checks Sol Charter manifests — bring enough salvage and our bays will bolt illegal cloaks onto anything that flies.'",
        "A Belt corsair eyes a holo-chart of the main asteroid rings: 'Every hauler burning from Saturn to Earth cuts right past Ceres. Wait outside port defense orbit and collect your toll cleanly.'",
        "A black-market armorer winks: 'Our Pirate Thunderhead and Viper bays come off stripped hulls from both sides of the armistice. Credits talk louder than Charter badges here.'",
    ],
    frontier_outpost: [
        "A Venus aerostat deckhand wipes sulfuric condensation from a datapad: 'Up at fifty-five kilometers we patch hulls, top off fusion tanks, and sell Asteroid Miners — if you want a capital warship, burn for Earth or Mars.'",
        "A Triton cryogenic technician nurses a mug of hot broth: 'Out on Neptune's rim we keep no shipyard slips, just repair bays, Hangar lockers, and long-range warnings when Void Wraiths drift inside the Kuiper perimeter.'",
        "An independent belt hauler mutters: 'Port Authority local mass-drivers wreck short-hop moon prices, so haul Saturn Helium-3 or Kuiper lattices across Sol if you want real Charter margins.'",
    ],
};

function matchFactionKey(
    governmentId?: string,
    governmentName?: string,
): MegaHubFaction | undefined {
    const govtKey = bareResourceId((governmentId || '').trim().toLowerCase());
    if (
        govtKey === 'federation'
        || govtKey === 'auroran'
        || govtKey === 'polaris'
        || govtKey === 'rebel'
        || govtKey === 'pirate'
        || govtKey === 'frontier_outpost'
    ) {
        return govtKey;
    }
    const govtName = (governmentName || '').trim().toLowerCase();
    if (
        govtName === 'federation'
        || govtName === 'auroran'
        || govtName === 'polaris'
        || govtName === 'rebel'
        || govtName === 'pirate'
        || govtName === 'frontier_outpost'
    ) {
        return govtName;
    }
    const combined = `${govtKey} ${govtName}`.trim();
    if (combined.length === 0) {
        return undefined;
    }
    if (combined.includes('frontier') || combined.includes('outpost') || combined.includes('aerostat')) {
        return 'frontier_outpost';
    }
    if (
        combined.includes('auror')
        || combined.includes('moash')
        || combined.includes('vella')
        || combined.includes('tekel')
        || combined.includes('dani')
        || combined.includes('heraan')
    ) {
        return 'auroran';
    }
    if (
        combined.includes('polar')
        || combined.includes("mu'hari")
        || combined.includes("nil'kemorya")
    ) {
        return 'polaris';
    }
    if (combined.includes('rebel') || combined.includes('wild geese')) {
        return 'rebel';
    }
    if (
        combined.includes('pirat')
        || combined.includes('freeport')
        || combined.includes('corsair')
        || combined.includes('syndicate')
    ) {
        return 'pirate';
    }
    if (combined.includes('fed') || combined.includes('bureau') || combined.includes('vell-os')) {
        return 'federation';
    }
    return undefined;
}

function resolveBarFactionPool(context: BarRumorContext): readonly string[] | undefined {
    const isSolCharter = context.gameMode === 'ffa_mega'
        || isMegaHubCustomPlanetId(context.planetName);

    if (isSolCharter) {
        const hubFaction = getMegaHubSpec(context.planetName)?.faction;
        const faction = hubFaction ?? matchFactionKey(context.governmentId, context.governmentName);
        return faction ? SOL_CHARTER_RUMORS[faction] : undefined;
    }

    const faction = matchFactionKey(context.governmentId, context.governmentName);
    if (!faction) {
        return undefined;
    }
    if (faction === 'frontier_outpost') {
        return context.gameMode === 'story' ? undefined : SOL_CHARTER_RUMORS.frontier_outpost;
    }
    return FACTION_RUMORS[faction];
}

/**
 * Generates dynamic, context-aware spaceport bar rumors based on planet,
 * government, player standing, and active mission control bitstrings.
 */
export function barRumorText(
    context: BarRumorContext = {},
    index = 0,
): string {
    const pool: string[] = [];

    // Legal status reactivity
    if (context.legalStanding !== undefined && context.legalStanding < 0) {
        pool.push(
            "A patron looks up from their glass, eyes darting to your transponder: 'Word is local security has your hull flagged for deep inspection. If you value your freedom, don't linger around the landing pads.'",
            "A shadowy mercenary smiles faintly: 'You have quite a bounty on your head, Commander. Be glad I am having a drink and not looking for work today.'"
        );
    }

    // High combat rating reactivity
    if (context.combatRating !== undefined && context.combatRating >= 4) {
        pool.push(
            "A rookie pilot stares in admiration: 'You are the ace who broke through that pirate ambush in the outer rim! Drinks are on me, Commander.'",
            "A veteran mercenary nods respectfully: 'Rare to see a combat pilot of your ranking out in this sector. People around here know better than to pick a fight with you.'"
        );
    }

    // Faction-specific rumors
    const factionPool = resolveBarFactionPool(context);

    if (factionPool && factionPool.length > 0) {
        pool.push(...factionPool);
    }

    // Mission / Story NCB bitstring leads
    if (context.missionBits) {
        const hasBit = (bit: number) => context.missionBits instanceof Set
            ? context.missionBits.has(bit)
            : Boolean((context.missionBits as readonly boolean[])[bit]);

        if (hasBit(100) || hasBit(1)) {
            pool.push("An informant whispers: 'The contacts you are seeking have relocated to the border systems. Watch for encrypted hails near the jump corridors.'");
        }
        if (hasBit(200) || hasBit(2)) {
            pool.push("A courier leans in: 'Rumors say a classified research vessel vanished near uncharted space. Major bounties are being quietly offered for its recovery.'");
        }
    }

    // Always include generic world rumors
    pool.push(...GENERIC_RUMORS);

    const normalized = ((Math.floor(index) % pool.length) + pool.length) % pool.length;
    return pool[normalized];
}
