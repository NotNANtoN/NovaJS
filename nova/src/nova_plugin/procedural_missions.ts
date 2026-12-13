import {
    STANDARD_COMMODITIES,
    StandardCommodity,
} from 'novadatainterface/CommodityData';
import {
    getDefaultMissionData,
    MissionData,
} from 'novadatainterface/MissionData';
import { clampRandom } from '../common/random';

export type ProceduralMissionType =
    | 'cargo'
    | 'rush'
    | 'passenger'
    | 'bounty'
    | 'bulk_cargo'
    | 'vip_passenger'
    | 'pirate_sweep'
    | 'rare_ore';

const OUTLAW_NAMES = [
    "Vance 'Reaper' Stone",
    "Captain Silas Drake",
    "Kallum the Red",
    "Dread Corsair Vane",
    "Renegade Ace Hawke",
    "Syndicate Raider Jax",
    "Baron Von Kroll",
    "Black Nova Marauder",
];

const OUTLAW_SHIPS = [
    { dudeId: 198, name: 'Pirate Viper' },
    { dudeId: 252, name: 'Pirate Valkyrie' },
    { dudeId: 253, name: 'Pirate Starbridge' },
    { dudeId: 133, name: 'Pirate Raider' },
    { dudeId: 261, name: 'Marauder' },
];

const RARE_ORES = [
    'Refined Platinum',
    'Neodymium Crystals',
    'Hyper-Dense Opals',
    'Zero-G Titanium',
    'Auroran Void-Ore',
    'Polaris Bio-Alloys',
] as const;

const VIP_CLIENTS = [
    'Guild Factor',
    'Trade Envoy',
    'Sector Inspector',
    'High Archivist',
    'Industrial Magnate',
    'Diplomatic Attaché',
] as const;

export interface ProceduralSystem {
    id: string;
    name?: string;
    links: readonly string[];
    planets?: readonly string[];
}

export interface ProceduralPlanet {
    id: string;
    name?: string;
    inhabited?: boolean;
    systemId?: string;
}

export interface ProceduralMissionOffer {
    mission: MissionData;
    destinationPlanetId: string;
    destinationSystemId: string;
    jumpDistance: number;
    type: ProceduralMissionType;
    available: boolean;
}

export interface ProceduralMissionInput {
    currentSystemId: string;
    currentPlanetId?: string;
    gameDate: number;
    systems: readonly ProceduralSystem[];
    planets: readonly ProceduralPlanet[];
    freeSpace?: number;
    seed?: string;
    /** When 'sandbox', generates enriched Freelancer Sandbox contracts. */
    gameMode?: 'story' | 'sandbox' | 'conquest';
    /** Pilot combat kills used to scale risk & reward on sandbox combat contracts. */
    kills?: number;
}

function normalizedId(id: string): string {
    return id.replace(/^.*:/, '');
}

function sameId(a: string, b: string): boolean {
    return a === b || normalizedId(a) === normalizedId(b);
}

function hashString(value: string): number {
    let hash = 2166136261;
    for (let index = 0; index < value.length; index++) {
        hash ^= value.charCodeAt(index);
        hash = Math.imul(hash, 16777619);
    }
    return hash >>> 0;
}

/**
 * Small deterministic PRNG used for mission boards. Board generation is
 * intentionally a pure function of stellar, pilot/date and sorted catalogs,
 * so reopening a board cannot reroll it.
 */
export function seededRandom(seed: string): () => number {
    let value = hashString(seed) || 0x6d2b79f5;
    return () => {
        value = Math.imul(value ^ (value >>> 15), value | 1);
        value ^= value + Math.imul(value ^ (value >>> 7), value | 61);
        return ((value ^ (value >>> 14)) >>> 0) / 4294967296;
    };
}

function systemForId(
    systems: readonly ProceduralSystem[],
    id: string,
): ProceduralSystem | undefined {
    return systems.find(system => sameId(system.id, id));
}

/**
 * Return the shortest hyperjump distance from one system to every reachable
 * system. Links are treated as directed because that mirrors the resource
 * data; retail links are normally reciprocal.
 */
export function calculateJumpDistances(
    startSystemId: string,
    systems: readonly ProceduralSystem[],
): Map<string, number> {
    const distances = new Map<string, number>();
    const start = systemForId(systems, startSystemId);
    if (!start) {
        return distances;
    }

    const queue: ProceduralSystem[] = [start];
    distances.set(start.id, 0);
    while (queue.length > 0) {
        const current = queue.shift()!;
        const currentDistance = distances.get(current.id)!;
        for (const link of current.links) {
            const next = systemForId(systems, link);
            if (!next || distances.has(next.id)) {
                continue;
            }
            distances.set(next.id, currentDistance + 1);
            queue.push(next);
        }
    }
    return distances;
}

export function jumpDistanceBFS(
    startSystemId: string,
    destinationSystemId: string,
    systems: readonly ProceduralSystem[],
): number | undefined {
    const destination = systemForId(systems, destinationSystemId);
    if (!destination) {
        return undefined;
    }
    return calculateJumpDistances(startSystemId, systems).get(destination.id);
}

function planetSystemId(
    planet: ProceduralPlanet,
    systems: readonly ProceduralSystem[],
): string | undefined {
    if (planet.systemId) {
        return systemForId(systems, planet.systemId)?.id;
    }
    return systems.find(system =>
        system.planets?.some(planetId => sameId(planetId, planet.id)))?.id;
}

function destinationCandidates(input: ProceduralMissionInput) {
    const distances = calculateJumpDistances(input.currentSystemId, input.systems);
    const candidates: Array<{
        planet: ProceduralPlanet;
        systemId: string;
        systemName?: string;
        distance: number;
    }> = [];
    for (const planet of input.planets) {
        if (planet.inhabited === false
            || (input.currentPlanetId && sameId(planet.id, input.currentPlanetId))) {
            continue;
        }
        const systemId = planetSystemId(planet, input.systems);
        if (!systemId) {
            continue;
        }
        const distance = distances.get(systemId);
        if (distance !== undefined && distance >= 1 && distance <= 4) {
            const sys = systemForId(input.systems, systemId);
            const systemName = sys?.name ?? systemId.replace(/^.*:/, '');
            candidates.push({ planet, systemId, systemName, distance });
        }
    }
    return candidates.sort((a, b) =>
        a.planet.id.localeCompare(b.planet.id));
}

function randomCommodity(random: () => number): StandardCommodity {
    const index = Math.floor(
        clampRandom(random()) * STANDARD_COMMODITIES.length);
    return STANDARD_COMMODITIES[index]!;
}

/**
 * Generate the engine-created Mission Computer board.
 *
 * The EVN Bible documents the mission computer as AvailLoc 0 and documents
 * random mission destinations, but does not specify this generator's exact
 * templates. This implementation follows the documented community template
 * categories (passenger ferry, cargo delivery, and rush delivery) from
 * https://evnova.miraheze.org/wiki/Nova:Standard_Deliveries, with the
 * requested Wave 4 distance/tonnage scaling. The stable 6-12 offer board and
 * 1-4 jump range are approximations so a future data-driven generator can
 * replace them.
 */
export function generateSandboxFreelancerMissions(
    input: ProceduralMissionInput,
): ProceduralMissionOffer[] {
    const seed = input.seed
        ?? `sandbox:${input.currentSystemId}:${input.currentPlanetId ?? ''}:${input.gameDate}`;
    const random = seededRandom(seed);
    const candidates = destinationCandidates(input);
    if (candidates.length === 0) {
        return [];
    }

    const freeSpace = Math.max(0, Math.floor(input.freeSpace ?? 0));
    const kills = Math.max(0, Math.floor(input.kills ?? 0));
    const ratingScale = 1 + Math.min(2.5, kills * 0.04);
    const count = 8 + Math.floor(clampRandom(random()) * 5); // 8-12 rich freelancer contracts
    const boardSeed = hashString(seed).toString(16);
    const offers: ProceduralMissionOffer[] = [];
    const guaranteedOrder: readonly ('bulk_cargo' | 'vip_passenger' | 'pirate_sweep' | 'rare_ore')[] = [
        'bulk_cargo',
        'vip_passenger',
        'pirate_sweep',
        'rare_ore',
    ];

    for (let index = 0; index < count; index++) {
        const candidate = candidates[
            Math.floor(clampRandom(random()) * candidates.length)]!;
        const destinationName = candidate.planet.name ?? candidate.planet.id;

        let kind: 'bulk_cargo' | 'vip_passenger' | 'pirate_sweep' | 'rare_ore' | 'rush';
        if (index < guaranteedOrder.length) {
            kind = guaranteedOrder[index]!;
        } else {
            const roll = clampRandom(random());
            kind = roll < 0.28
                ? 'bulk_cargo'
                : roll < 0.50
                    ? 'vip_passenger'
                    : roll < 0.72
                        ? 'pirate_sweep'
                        : roll < 0.90
                            ? 'rare_ore'
                            : 'rush';
        }

        if (kind === 'pirate_sweep') {
            const shipCount = Math.min(4, 2 + Math.floor(clampRandom(random()) * 2 + Math.min(1, kills / 15)));
            const outlawShip = OUTLAW_SHIPS[Math.floor(clampRandom(random()) * OUTLAW_SHIPS.length)]!;
            const threatMultiplier = 1 + (shipCount - 1) * 0.45;
            const pay = Math.max(25_000, Math.round(
                (22_000 + candidate.distance * 10_000 + clampRandom(random()) * 14_000)
                * threatMultiplier
                * ratingScale,
            ));
            const title = `SWEEP: Clear ${shipCount} ${outlawShip.name}s in ${candidate.systemName}`;
            const briefText = `Local shipping lanes around ${candidate.systemName} are under raid by ${shipCount} hostile ${outlawShip.name}s. Eliminate the raiders and report to ${destinationName} for ${pay.toLocaleString()} credits.`;
            const compText = `Sector sweep in ${candidate.systemName} verified! Local merchants wire ${pay.toLocaleString()} credits to your account.`;
            const deadline = Math.max(7, candidate.distance * 4 + 3);
            const mission: MissionData = {
                ...getDefaultMissionData(),
                id: `proc:sbx:${boardSeed}:${index}`,
                prefix: 'proc',
                name: title,
                availStel: -1,
                availLoc: 0,
                availRandom: 100,
                travelStel: -1,
                returnStel: -1,
                destination: -1,
                returnDestination: -1,
                payVal: pay,
                pay,
                briefText,
                compText,
                quickBrief: `Pirate Sweep: ${shipCount}x ${outlawShip.name} in ${candidate.systemName} (${pay.toLocaleString()} cr)`,
                offerText: briefText,
                timeLimit: deadline,
                shipGoal: 0, // Destroy all target ships
                shipCount,
                shipSyst: parseInt(candidate.systemId.replace(/^.*:/, ''), 10) || -6,
                shipDude: outlawShip.dudeId,
                shipBehav: 2,
                canAbort: true,
                displayWeight: 2,
            };
            offers.push({
                mission,
                destinationPlanetId: candidate.planet.id,
                destinationSystemId: candidate.systemId,
                jumpDistance: candidate.distance,
                type: 'pirate_sweep',
                available: true,
            });
            continue;
        }

        if (kind === 'vip_passenger') {
            const client = VIP_CLIENTS[Math.floor(clampRandom(random()) * VIP_CLIENTS.length)]!;
            const seats = 1 + Math.floor(clampRandom(random()) * Math.min(4, Math.max(1, freeSpace || 2)));
            const pay = Math.max(8_000, Math.round(
                (3_200 + candidate.distance * 2_800 + clampRandom(random()) * 3_500)
                * seats
                * (1 + Math.min(0.8, kills * 0.015)),
            ));
            const title = `VIP Charter: ${client} (${seats}t) to ${destinationName}`;
            const briefText = `A ${client} and entourage (${seats} cabins) require swift discreet passage to ${destinationName} in ${candidate.systemName}. Payout: ${pay.toLocaleString()} credits.`;
            const compText = `The ${client} thanks you for the smooth transit to ${destinationName} and transfers ${pay.toLocaleString()} credits.`;
            const deadline = Math.max(3, candidate.distance * 2 + 1);
            const mission: MissionData = {
                ...getDefaultMissionData(),
                id: `proc:sbx:${boardSeed}:${index}`,
                prefix: 'proc',
                name: title,
                availStel: -1,
                availLoc: 0,
                availRandom: 100,
                travelStel: -1,
                returnStel: -1,
                destination: -1,
                returnDestination: -1,
                cargoType: 1001,
                cargoQty: seats,
                cargo: 'VIP passengers',
                pickupMode: 0,
                dropOffMode: 0,
                payVal: pay,
                pay,
                briefText,
                compText,
                quickBrief: `VIP Charter to ${destinationName} (${pay.toLocaleString()} cr)`,
                offerText: briefText,
                timeLimit: deadline,
                canAbort: true,
                displayWeight: 2,
            };
            offers.push({
                mission,
                destinationPlanetId: candidate.planet.id,
                destinationSystemId: candidate.systemId,
                jumpDistance: candidate.distance,
                type: 'vip_passenger',
                available: seats <= freeSpace,
            });
            continue;
        }

        if (kind === 'rare_ore') {
            const ore = RARE_ORES[Math.floor(clampRandom(random()) * RARE_ORES.length)]!;
            const maxTons = Math.max(4, Math.min(25, freeSpace > 0 ? freeSpace : 10));
            const tons = Math.max(2, Math.min(maxTons, 3 + Math.floor(clampRandom(random()) * Math.max(1, maxTons - 2))));
            const perTon = 650 + Math.floor(clampRandom(random()) * 450);
            const pay = Math.max(12_000, Math.round(
                perTon * tons * (1 + candidate.distance * 0.55),
            ));
            const title = `Rare Ore: ${tons}t ${ore} to ${destinationName}`;
            const briefText = `Industrial foundries on ${destinationName} (${candidate.systemName}) urgently need ${tons} tons of ${ore}. High-value freight bonus: ${pay.toLocaleString()} credits.`;
            const compText = `Foundry inspectors sign off on the ${tons}t shipment of ${ore} at ${destinationName}. ${pay.toLocaleString()} credits credited.`;
            const deadline = Math.max(4, candidate.distance * 3 + 1);
            const mission: MissionData = {
                ...getDefaultMissionData(),
                id: `proc:sbx:${boardSeed}:${index}`,
                prefix: 'proc',
                name: title,
                availStel: -1,
                availLoc: 0,
                availRandom: 100,
                travelStel: -1,
                returnStel: -1,
                destination: -1,
                returnDestination: -1,
                cargoType: 1, // Industrial / Ore slot
                cargoQty: tons,
                cargo: ore,
                pickupMode: 0,
                dropOffMode: 0,
                payVal: pay,
                pay,
                briefText,
                compText,
                quickBrief: `Rare Ore: ${tons}t ${ore} -> ${destinationName} (${pay.toLocaleString()} cr)`,
                offerText: briefText,
                timeLimit: deadline,
                canAbort: true,
                displayWeight: 2,
            };
            offers.push({
                mission,
                destinationPlanetId: candidate.planet.id,
                destinationSystemId: candidate.systemId,
                jumpDistance: candidate.distance,
                type: 'rare_ore',
                available: tons <= freeSpace,
            });
            continue;
        }

        // bulk_cargo or rush freight
        const commodity = randomCommodity(random);
        const isBulk = kind === 'bulk_cargo';
        const targetTons = isBulk
            ? Math.max(8, Math.min(Math.max(12, freeSpace), Math.round(Math.max(10, freeSpace) * (0.55 + clampRandom(random()) * 0.45))))
            : Math.max(2, 1 + Math.floor(clampRandom(random()) * Math.max(1, Math.min(20, freeSpace || 8))));
        const rate = isBulk
            ? 240 + Math.floor(clampRandom(random()) * 160)
            : 320 + Math.floor(clampRandom(random()) * 180);
        const pay = Math.max(5_000, Math.round(
            rate * targetTons * (0.8 + candidate.distance * 0.65) * (isBulk ? 1.15 : 1.55),
        ));
        const title = isBulk
            ? `Bulk Freight: ${targetTons}t ${commodity} to ${destinationName}`
            : `Express Rush: ${targetTons}t ${commodity} to ${destinationName}`;
        const briefText = isBulk
            ? `Commercial guild contract: haul ${targetTons} tons of ${commodity} to ${destinationName} (${candidate.systemName}) for ${pay.toLocaleString()} credits.`
            : `Priority express shipment: deliver ${targetTons} tons of ${commodity} to ${destinationName} (${candidate.systemName}) before deadline for ${pay.toLocaleString()} credits.`;
        const compText = `Your ${targetTons}t cargo of ${commodity} has been unloaded at ${destinationName}. ${pay.toLocaleString()} credits transferred.`;
        const deadline = isBulk
            ? Math.max(5, candidate.distance * 4)
            : Math.max(2, candidate.distance * 2);
        const mission: MissionData = {
            ...getDefaultMissionData(),
            id: `proc:sbx:${boardSeed}:${index}`,
            prefix: 'proc',
            name: title,
            availStel: -1,
            availLoc: 0,
            availRandom: 100,
            travelStel: -1,
            returnStel: -1,
            destination: -1,
            returnDestination: -1,
            cargoType: STANDARD_COMMODITIES.indexOf(commodity),
            cargoQty: targetTons,
            cargo: commodity,
            pickupMode: 0,
            dropOffMode: 0,
            payVal: pay,
            pay,
            briefText,
            compText,
            quickBrief: title,
            offerText: briefText,
            timeLimit: deadline,
            canAbort: true,
            displayWeight: 1,
        };
        offers.push({
            mission,
            destinationPlanetId: candidate.planet.id,
            destinationSystemId: candidate.systemId,
            jumpDistance: candidate.distance,
            type: isBulk ? 'bulk_cargo' : 'rush',
            available: targetTons <= freeSpace,
        });
    }
    return offers;
}

export function generateProceduralMissions(
    input: ProceduralMissionInput,
): ProceduralMissionOffer[] {
    if (input.gameMode === 'sandbox') {
        return generateSandboxFreelancerMissions(input);
    }
    const seed = input.seed
        ?? `${input.currentSystemId}:${input.currentPlanetId ?? ''}:${input.gameDate}`;
    const random = seededRandom(seed);
    const candidates = destinationCandidates(input);
    if (candidates.length === 0) {
        return [];
    }

    const count = 6 + Math.floor(clampRandom(random()) * 7);
    const freeSpace = Math.max(0, Math.floor(input.freeSpace ?? 0));
    const boardSeed = hashString(seed).toString(16);
    const offers: ProceduralMissionOffer[] = [];

    for (let index = 0; index < count; index++) {
        const candidate = candidates[
            Math.floor(clampRandom(random()) * candidates.length)]!;
        const kindRoll = clampRandom(random());
        if (kindRoll < 0.15) {
            const outlaw = OUTLAW_NAMES[Math.floor(clampRandom(random()) * OUTLAW_NAMES.length)];
            const outlawShip = OUTLAW_SHIPS[Math.floor(clampRandom(random()) * OUTLAW_SHIPS.length)];
            const pay = Math.max(15_000, Math.round(
                20_000 + candidate.distance * 12_000 + clampRandom(random()) * 25_000));
            const title = `BOUNTY: ${outlaw} (${outlawShip.name})`;
            const briefText = `A bounty of ${pay} credits has been posted for the destruction of ${outlaw}, piloting a ${outlawShip.name} last sighted in the ${candidate.systemName} system. Terminate the target to collect.`;
            const compText = `The bounty on ${outlaw} has been confirmed. ${pay.toLocaleString()} credits have been transferred to your account.`;
            const deadline = Math.max(6, candidate.distance * 5);
            const mission: MissionData = {
                ...getDefaultMissionData(),
                id: `proc:${boardSeed}:${index}`,
                prefix: 'proc',
                name: title,
                availStel: -1,
                availLoc: 0,
                availRandom: 100,
                travelStel: -1,
                returnStel: -1,
                destination: -1,
                returnDestination: -1,
                payVal: pay,
                pay,
                briefText,
                compText,
                quickBrief: `Bounty: ${outlaw} (${pay} cr)`,
                offerText: briefText,
                timeLimit: deadline,
                shipGoal: 1,
                shipCount: 1,
                shipSyst: parseInt(candidate.systemId.replace(/^.*:/, ''), 10) || -6,
                shipDude: outlawShip.dudeId,
                shipBehav: 2,
                canAbort: true,
                displayWeight: 1,
            };
            offers.push({
                mission,
                destinationPlanetId: candidate.planet.id,
                destinationSystemId: candidate.systemId,
                jumpDistance: candidate.distance,
                type: 'bounty',
                available: true,
            });
            continue;
        }
        const type: ProceduralMissionType = kindRoll < 0.35
            ? 'passenger'
            : kindRoll < 0.65 ? 'rush' : 'cargo';
        const commodity = randomCommodity(random);
        const normalMaximum = type === 'passenger'
            ? Math.min(4, Math.max(1, freeSpace))
            : Math.max(1, freeSpace);
        const oversized = index % 5 === 0 || clampRandom(random()) < 0.15;
        const tons = oversized
            ? freeSpace + 1
                + Math.floor(clampRandom(random())
                    * Math.max(1, Math.floor(freeSpace * 0.5) + 2))
            : 1 + Math.floor(clampRandom(random()) * normalMaximum);
        const rate = 100 + Math.floor(clampRandom(random()) * 151);
        const rushMultiplier = type === 'rush'
            ? 1.5 + clampRandom(random()) * 0.5
            : 1;
        const pay = Math.max(1, Math.round(
            rate * tons * candidate.distance * rushMultiplier));
        const destinationName = candidate.planet.name ?? candidate.planet.id;
        const title = type === 'passenger'
            ? `Ferry ${tons} passengers to ${destinationName}`
            : type === 'rush'
                ? `Rush: ${tons} tons of ${commodity} to ${destinationName}`
                : `Take ${tons} tons of ${commodity} to ${destinationName}`;
        const compText = type === 'passenger'
            ? `The ${tons} passenger${tons === 1 ? '' : 's'} disembark safely at ${destinationName}. You receive your payment of ${pay.toLocaleString()} credits.`
            : `The shipment of ${tons} tons of ${commodity} has been delivered to ${destinationName}. You receive your payment of ${pay.toLocaleString()} credits.`;
        const deadline = type === 'rush'
            ? Math.max(2, candidate.distance * 2)
            : type === 'passenger'
                ? Math.max(3, candidate.distance * 3)
                : Math.max(3, candidate.distance * 4);
        const mission: MissionData = {
            ...getDefaultMissionData(),
            id: `proc:${boardSeed}:${index}`,
            prefix: 'proc',
            name: title,
            availStel: -1,
            availLoc: 0,
            availRandom: 100,
            travelStel: -1,
            returnStel: -1,
            destination: -1,
            returnDestination: -1,
            cargoType: STANDARD_COMMODITIES.indexOf(commodity),
            cargoQty: tons,
            cargo: type === 'passenger' ? 'passengers' : commodity,
            pickupMode: 0,
            dropOffMode: 0,
            payVal: pay,
            pay,
            briefText: `${title}. Payment: ${pay} credits.`,
            compText,
            quickBrief: title,
            offerText: title,
            timeLimit: deadline,
            canAbort: true,
            displayWeight: 1,
        };
        offers.push({
            mission,
            destinationPlanetId: candidate.planet.id,
            destinationSystemId: candidate.systemId,
            jumpDistance: candidate.distance,
            type,
            available: tons <= freeSpace,
        });
    }
    return offers;
}

