import { bareResourceId } from '../common/resource_id';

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

export const FACTION_RUMORS: Record<string, string[]> = {
    // Federation / Core & Sol Charter Earth
    federation: [
        "A naval officer mutters: 'Command is tightening security around the core hypergates. Too many rebel sympathizers slipping contraband through the network.'",
        "A supply sergeant talks quietly: 'The fleet is dispatching heavy destroyers to the border. The Auroran Houses have been testing our patrol perimeters again.'",
        "A civil administrator sighs: 'The Bureau of Internal Investigation is running full diagnostic audits on all incoming shipping containers. Expect delays at customs.'",
        "A Sigma Shipyards foreman taps his glass: 'Half the Kane Band gantries are back on civilian refits under the Sol Free-Trade Charter, though the navy still reserves the inner slips.'",
        "A retired courier lowers his voice: 'With the Bureau collars finally broken, Earth's Vell-os Conclave answers to no intelligence director — they accept outer-Sol Exotic Matter tributes on their own terms.'",
    ],
    // Auroran / Five Houses & Mars Foundry
    auroran: [
        "A House warrior slams his gauntlet on the bar: 'Houses Moash and Tekel trade sharp words in Council, but honor is proven in the void with railguns and Matrix Steel.'",
        "A weapon smith grins fiercely: 'Our hulls may not carry Polaris shielding, but our Matrix Steel armor plates take a barrage that would vaporize a Federation scout.'",
        "A House elder speaks with measured pride: 'The Federation sends diplomats with paper treaties. True Aurorans respect only strength and unwavering loyalty to their House.'",
        "A House Heraan quartermaster checks a freight manifest: 'Mars below is still choked with eight-century-old toxic algae, yet the orbital Matrix Steel foundries we leased under the Sol Charter forge Thunderheads faster than half the Rim.'",
    ],
    // Polaris / Castes & Europa Bio-Enclave
    polaris: [
        "A cloaked Polaris observer murmurs: 'The Nil'kemorya watch the outer stars. Those who tamper with stolen bioship tech invite the reckoning of the Raven.'",
        "A black-clad Mu'hari envoy speaks quietly: 'Our enclave inside Europa's old Colonial Council garrison came through the outer Sol Wormhole under the Charter — we hold the +15% station exchange, and what the Nil'kemorya share with Titan stays between friends.'",
        "A technician speaks softly: 'Polaris capacitor banks replenish organic shields faster than any standard human generator. Outsiders rarely appreciate the symbiosis.'",
        "A quiet scholar observes: 'Graviton ripples have been detected along the outer Kuiper perimeter. Deep-space Wraiths are circling beyond the nav buoys.'",
    ],
    // Rebel / Wild Geese & Titan Haven
    rebel: [
        "A freedom fighter whispers: 'The Federation Senate claims peace, but out here we see the cost of the Bureau's shadow games. Every liberated shipment counts.'",
        "A Wild Geese pilot checks a methane-haze radar plot: 'Between refurbished Federation frames and the BioRelay conduits slipping over from Europa's Nil'kemorya enclave, Titan can outrun half the core patrols.'",
        "A scout reports: 'Underground cells have established safe waypoints for friendly commanders. Keep your eyes open for encrypted beacon frequencies.'",
        "A rebel technician smiles: 'We just retrofitted a captured gunship with military-grade blasters. The core fleets are in for a surprise.'",
    ],
    // Pirate / Outlaw & Ceres Freeport
    pirate: [
        "A scarred drydock rigger laughs: 'Under Occator Crater's salt flats on Ceres, nobody checks Sol Charter manifests — bring enough salvage and our bays will bolt illegal cloaks onto anything that flies.'",
        "A scarred corsair laughs: 'The fat ore convoys coming out of the refinery worlds have half-strength escort wings this rotation. Time to collect a tax.'",
        "A smuggler winks: 'If you know how to mask your cargo hold emissions, you can slip right past the patrol scans and make triple on contraband.'",
        "A mercenary grunts: 'Watch out for local bounty hunters. If you have a price on your hull, stay away from the primary stellar nav-buoys.'",
    ],
    // Minor Frontier Outposts (Venus Aerostat & Triton Rim Station)
    frontier_outpost: [
        "A Venus aerostat deckhand wipes sulfuric condensation from a datapad: 'Up at fifty-five kilometers we patch hulls, top off fusion tanks, and sell Asteroid Miners — if you want a capital warship, burn for Earth or Mars.'",
        "A Triton cryogenic technician nurses a mug of hot broth: 'Out on Neptune's rim we keep no shipyard slips, just repair bays, Hangar lockers, and long-range warnings when Void Wraiths drift inside the Kuiper perimeter.'",
        "An independent belt hauler mutters: 'Port Authority local mass-drivers wreck short-hop moon prices, so haul Saturn Helium-3 or Kuiper lattices across Sol if you want real Charter margins.'",
    ],
};

const CUSTOM_HUB_FACTION_BY_PLANET_ID: Readonly<Record<string, keyof typeof FACTION_RUMORS>> = {
    'conquest:sol_mars': 'auroran',
    'conquest:dwarf_ceres': 'pirate',
    'conquest:moon_titan': 'rebel',
    'conquest:sol_venus': 'frontier_outpost',
    'conquest:moon_triton': 'frontier_outpost',
};

function resolveBarFactionPool(context: BarRumorContext): string[] | undefined {
    const govtKey = bareResourceId((context.governmentId || '').trim().toLowerCase());
    if (govtKey && FACTION_RUMORS[govtKey]) {
        return FACTION_RUMORS[govtKey];
    }
    const govtName = (context.governmentName || '').trim().toLowerCase();
    if (govtName && FACTION_RUMORS[govtName]) {
        return FACTION_RUMORS[govtName];
    }
    const combined = `${govtKey} ${govtName}`.trim();
    if (combined.length > 0) {
        if (combined.includes('frontier') || combined.includes('outpost') || combined.includes('aerostat')) {
            return FACTION_RUMORS.frontier_outpost;
        }
        if (
            combined.includes('auror')
            || combined.includes('moash')
            || combined.includes('vella')
            || combined.includes('tekel')
            || combined.includes('dani')
            || combined.includes('heraan')
        ) {
            return FACTION_RUMORS.auroran;
        }
        if (
            combined.includes('polar')
            || combined.includes("mu'hari")
            || combined.includes("nil'kemorya")
        ) {
            return FACTION_RUMORS.polaris;
        }
        if (combined.includes('rebel') || combined.includes('wild geese')) {
            return FACTION_RUMORS.rebel;
        }
        if (
            combined.includes('pirat')
            || combined.includes('freeport')
            || combined.includes('corsair')
            || combined.includes('syndicate')
        ) {
            return FACTION_RUMORS.pirate;
        }
        if (combined.includes('fed') || combined.includes('bureau') || combined.includes('vell-os')) {
            return FACTION_RUMORS.federation;
        }
    }
    const planetKey = (context.planetName || '').trim().toLowerCase();
    const customHubFaction = CUSTOM_HUB_FACTION_BY_PLANET_ID[planetKey];
    return customHubFaction ? FACTION_RUMORS[customHubFaction] : undefined;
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
