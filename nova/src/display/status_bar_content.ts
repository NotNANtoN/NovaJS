import type { ShipData } from 'novadatainterface/ShipData';
import { bareResourceId } from '../common/resource_id';
import { COMBAT_RATING_LADDER, combatRating } from '../nova_plugin/legal_record';
import {
    getFreeSpace,
    PlayerState,
} from '../nova_plugin/player_state';
import { cargoHoldLabel } from '../spaceport/ship_info_content';

export type StatusBarCargoState = Pick<
    PlayerState,
    'credits' | 'cargoCapacity' | 'holds' | 'activeMissions'
>;

export interface StatusBarCargoText {
    free: string;
    special?: string;
    credits: string;
}

export interface StatusBarNavigationText {
    heading: 'Hyperspace';
    destination: string;
}

export interface StatusBarTargetHealth {
    label?: 'Shield:' | 'Armor:';
    percent?: string;
    status?: string;
}

function formatNumber(value: number): string {
    return value.toLocaleString('en-US');
}

export function formatCredits(credits: number): string {
    return formatNumber(credits);
}

export function formatCompactCredits(amount: number): string {
    const rounded = Math.max(0, Math.round(amount));
    if (rounded >= 1_000_000) {
        return `${(rounded / 1_000_000).toFixed(1)}M`;
    }
    if (rounded >= 1_000) {
        return `${Math.round(rounded / 1_000)}k`;
    }
    return String(rounded);
}

export function formatCargo(used: number, capacity: number): string {
    return `${formatNumber(used)} / ${formatNumber(capacity)} tons`;
}

export function formatSecondaryWeaponLabel(
    weaponName: string | undefined,
    ammoCount?: number,
): string | undefined {
    const trimmed = weaponName?.trim();
    if (!trimmed) {
        return undefined;
    }
    if (ammoCount !== undefined && Number.isFinite(ammoCount)) {
        return `${trimmed} (${Math.max(0, Math.floor(ammoCount))})`;
    }
    return trimmed;
}

export function statusBarCargoText(
    state: StatusBarCargoState,
    cargoNames: readonly string[] = [],
): StatusBarCargoText {
    const special = state.holds
        .filter(hold => hold.isMissionCargo && hold.tons > 0)
        .map(hold => ({
            commodity: hold.commodity,
            label: cargoHoldLabel(hold, state.activeMissions, cargoNames),
        }))
        .sort((left, right) => left.label.localeCompare(right.label)
            || left.commodity.localeCompare(right.commodity))[0]?.label;
    return {
        free: formatNumber(getFreeSpace(state)),
        special,
        credits: formatCredits(state.credits),
    };
}

export function statusBarNavigationText(
    route: readonly string[],
    destinationName: string | undefined,
): StatusBarNavigationText | undefined {
    const destination = destinationName?.trim();
    return route[0] && destination
        ? { heading: 'Hyperspace', destination }
        : undefined;
}

export function statusBarTargetStatus(
    disabled: boolean,
): string | undefined {
    return disabled ? 'Disabled' : undefined;
}

export function statusBarTargetHealth(
    disabled: boolean,
    shield?: number,
    armor?: number,
): StatusBarTargetHealth {
    const status = statusBarTargetStatus(disabled);
    if (status) {
        return { status };
    }
    if (typeof shield === 'number' && Number.isFinite(shield) && shield > 0) {
        return { label: 'Shield:', percent: `${shield}%` };
    }
    if (typeof armor === 'number' && Number.isFinite(armor)) {
        return { label: 'Armor:', percent: `${armor}%` };
    }
    return {};
}

/**
 * What a completed boarding took. A hull with nothing left to take is a real
 * outcome and has to read as one, or the pilot cannot tell it from a failure.
 */
export function boardingOutcomeText(
    cargo: number,
    credits: number,
    capturedShip?: string,
    resisted?: boolean,
    fleetFull?: boolean,
    selfDestruct?: boolean,
    commandeered?: boolean,
): string {
    if (selfDestruct) {
        return 'Boarded: derelict core breach! Self-destruct triggered!';
    }
    const taken: string[] = [];
    if (cargo > 0) {
        taken.push(`${formatNumber(cargo)} tons of cargo`);
    }
    if (credits > 0) {
        taken.push(`${formatCredits(credits)} cr`);
    }

    if (capturedShip) {
        if (commandeered) {
            return `Boarded: took over ${capturedShip} as new flagship!`;
        }
        const extra = taken.length > 0 ? ` (plundered ${taken.join(' and ')})` : '';
        return `Boarded: captured ${capturedShip} into fleet!${extra}`;
    }

    if (fleetFull) {
        return 'Capture failed: escort fleet is full (6 max).';
    }

    if (resisted) {
        const extra = taken.length > 0 ? ` Plundered ${taken.join(' and ')}.` : '';
        return `Boarded: crew resisted capture.${extra}`;
    }

    return taken.length === 0
        ? 'Boarded: nothing worth taking.'
        : `Boarded: took ${taken.join(' and ')}.`;
}

export const RADAR_TARGET_BLINK_PERIOD_MS = 300;

export function isRadarTargetBlinkOn(
    nowMs: number,
    periodMs = RADAR_TARGET_BLINK_PERIOD_MS,
): boolean {
    if (nowMs <= 0) {
        return true;
    }
    const halfPeriod = periodMs / 2;
    return Math.floor(nowMs / halfPeriod) % 2 === 0;
}

/** Retail EV Nova status bar PICT IDs by faction console. */
export const FACTION_CONSOLE_PICTS = {
    civilian: 'nova:700',
    polaris: 'nova:701',
    federation: 'nova:702',
    rebel: 'nova:703',
    auroran: 'nova:704',
    pirate: 'nova:705',
    vellos: 'nova:706',
} as const;

const CIVILIAN_SHIP_NUMS = new Set([128, 129, 131, 132, 133, 134, 135, 136, 137, 165, 167, 379]);
const POLARIS_SHIP_NUMS = new Set([158, 159, 160, 161, 162, 163, 164, 182, 256]);
const FEDERATION_SHIP_NUMS = new Set([140, 141, 142, 143, 144, 145, 172, 187]);
const REBEL_SHIP_NUMS = new Set([177, 178, 179, 180, 181, 191, 274, 276, 412]);
const AURORAN_SHIP_NUMS = new Set([138, 139, 152, 153, 154, 155, 156, 157, 380]);
const PIRATE_SHIP_NUMS = new Set([146, 147, 148, 149, 150, 151, 166, 275, 378]);
const VELLOS_SHIP_NUMS = new Set([173, 174, 175]);

/**
 * Maps a retail EV Nova ship to its matching faction status bar console PICT
 * (`nova:700` Civilian through `nova:706` Vell-os) without touching server-only
 * modules. Falls back safely to `fallbackPictId` (`nova:700`).
 */
export function resolveFactionConsolePictId(
    shipData: Pick<ShipData, 'id' | 'name' | 'inherentGovt'> | undefined,
    fallbackPictId: string = FACTION_CONSOLE_PICTS.civilian,
): string {
    if (!shipData) {
        return fallbackPictId;
    }
    const numericId = Number(bareResourceId(shipData.id));
    if (Number.isFinite(numericId)) {
        if (VELLOS_SHIP_NUMS.has(numericId)) return FACTION_CONSOLE_PICTS.vellos;
        if (POLARIS_SHIP_NUMS.has(numericId)) return FACTION_CONSOLE_PICTS.polaris;
        if (FEDERATION_SHIP_NUMS.has(numericId)) return FACTION_CONSOLE_PICTS.federation;
        if (REBEL_SHIP_NUMS.has(numericId)) return FACTION_CONSOLE_PICTS.rebel;
        if (AURORAN_SHIP_NUMS.has(numericId)) return FACTION_CONSOLE_PICTS.auroran;
        if (PIRATE_SHIP_NUMS.has(numericId)) return FACTION_CONSOLE_PICTS.pirate;
        if (CIVILIAN_SHIP_NUMS.has(numericId)) return FACTION_CONSOLE_PICTS.civilian;
    }

    const name = shipData.name?.trim() ?? '';
    if (name) {
        if (/\bvell-?os\b|\bjavelin\b|\b(?:vell-?os\s+)?dart\b/i.test(name)) {
            return FACTION_CONSOLE_PICTS.vellos;
        }
        if (/\bpirate\b|\bmanticore\b/i.test(name)) {
            return FACTION_CONSOLE_PICTS.pirate;
        }
        if (/\brebel\b|\bwild geese\b/i.test(name)) {
            return FACTION_CONSOLE_PICTS.rebel;
        }
        if (/\bpolaris\b|\barachnid\b|\bcambrian\b|\bscarab\b|\bzephyr\b|\bmanta\b|\braven\b/i.test(name)) {
            return FACTION_CONSOLE_PICTS.polaris;
        }
        if (/\bauror|\bfirebird\b|\bphoenix\b|\babomination\b|\bthunderforge\b|\bthunderhead\b/i.test(name)) {
            return FACTION_CONSOLE_PICTS.auroran;
        }
        if (/\bfed\b|\bfederation\b|\bida frigate\b|\brage\b/i.test(name)) {
            return FACTION_CONSOLE_PICTS.federation;
        }
    }

    switch (shipData.inherentGovt) {
        case 128: return FACTION_CONSOLE_PICTS.federation;
        case 129: return FACTION_CONSOLE_PICTS.auroran;
        case 130:
        case 135: return FACTION_CONSOLE_PICTS.pirate;
        case 131: return FACTION_CONSOLE_PICTS.polaris;
        case 132: return FACTION_CONSOLE_PICTS.rebel;
        case 133: return FACTION_CONSOLE_PICTS.vellos;
        default: return fallbackPictId;
    }
}

export interface AuxTacticalLine {
    readonly text: string;
    readonly fill: number;
}

export interface AuxTacticalPanelContent {
    readonly header: string;
    readonly lines: readonly AuxTacticalLine[];
    readonly footerLeft?: string;
    readonly footerRight?: string;
}

export interface AuxWingMemberSummary {
    readonly pilotName: string;
    readonly systemName: string;
    readonly inSystem: boolean;
    readonly shieldRatio?: number;
    readonly armorRatio?: number;
}

export interface AuxEscortSummary {
    readonly count: number;
    readonly avgHealthPct?: number;
}

export type AuxCloakStatus = 'active' | 'ready' | 'no_fuel';

export interface AuxTacticalPanelInput {
    readonly mode: 'story' | 'conquest' | 'ffa' | 'ffa_mega';
    readonly matchNumber?: number;
    readonly playerRank?: number;
    readonly totalContenders?: number;
    readonly leaderName?: string;
    readonly kills: number;
    readonly combatLadder?: readonly string[];
    readonly bounty?: number;
    readonly hullInsured?: boolean;
    readonly cloakStatus?: AuxCloakStatus;
    readonly escortSummary?: AuxEscortSummary;
    readonly federationScore?: number;
    readonly auroranScore?: number;
    readonly targetScore?: number;
    readonly sectors?: ReadonlyArray<{ label: string; owner: 'federation' | 'auroran' | 'neutral' }>;
    readonly systemName?: string;
    readonly wingId?: string;
    readonly wingMembers?: readonly AuxWingMemberSummary[];
}

export interface NavigationSectorStatusInput {
    readonly safeOrbit: boolean;
    readonly spawnProtected: boolean;
    readonly portAggroSec?: number;
    readonly portAggroPlanetIds?: readonly string[];
    readonly portAggroSecByPlanet?: Readonly<Record<string, number>>;
    readonly portWarnPlanetId?: string;
    readonly portWarnSec?: number;
    readonly weaponsJammedSec?: number;
}

export interface FormattedNavigationSectorStatus {
    readonly heading: string;
    readonly value: string;
    readonly headingColor: number;
    readonly valueColor: number;
}

/**
 * Formats the sidebar Navigation CRT well when no hyperspace route is plotted:
 * shows named port hostility/caution timers and preserves port hostility alongside
 * EMP weapon disruption so players always know which port is hostile and why.
 */
export function formatNavigationSectorStatus(
    sectorStatus: NavigationSectorStatusInput | undefined,
    resolvePortName: (planetId: string) => string | undefined,
    dimColor: number,
    brightColor: number,
): FormattedNavigationSectorStatus | undefined {
    if (!sectorStatus) {
        return undefined;
    }
    const jammedSec = sectorStatus.weaponsJammedSec && sectorStatus.weaponsJammedSec > 0
        ? Math.ceil(sectorStatus.weaponsJammedSec)
        : 0;
    const aggroIds = sectorStatus.portAggroPlanetIds ?? [];
    const aggroSec = sectorStatus.portAggroSec && sectorStatus.portAggroSec > 0
        ? Math.ceil(sectorStatus.portAggroSec)
        : 0;
    const warnSec = sectorStatus.portWarnSec && sectorStatus.portWarnSec > 0
        ? Math.ceil(sectorStatus.portWarnSec)
        : 0;

    const primaryAggroName = aggroIds.length === 1
        ? (resolvePortName(aggroIds[0]!) ?? 'PORT').toUpperCase()
        : aggroIds.length > 1
            ? `${aggroIds.length} PORTS`
            : 'PORT';

    if (jammedSec > 0 && aggroSec > 0) {
        return {
            heading: `EMP JAM ${jammedSec}s`,
            value: `${clipText(primaryAggroName, 8)} HOSTILE ${aggroSec}s`,
            headingColor: 0xe8df7a,
            valueColor: 0xf4b4b4,
        };
    }
    if (jammedSec > 0) {
        const warnPort = sectorStatus.portWarnPlanetId
            ? resolvePortName(sectorStatus.portWarnPlanetId)
            : undefined;
        return {
            heading: 'EMP DISRUPTED',
            value: warnPort
                ? `WEAPONS OFF ${jammedSec}s (${clipText(warnPort, 6)})`
                : `WEAPONS OFF ${jammedSec}s`,
            headingColor: 0xe8df7a,
            valueColor: 0xffffff,
        };
    }
    if (aggroSec > 0) {
        return {
            heading: `${clipText(primaryAggroName, 10)} HOSTILE`,
            value: `NO DOCKING ${aggroSec}s`,
            headingColor: 0xe05252,
            valueColor: 0xf4b4b4,
        };
    }
    if (warnSec > 0) {
        const warnPort = sectorStatus.portWarnPlanetId
            ? (resolvePortName(sectorStatus.portWarnPlanetId) ?? 'PORT').toUpperCase()
            : 'PORT';
        return {
            heading: `${clipText(warnPort, 10)} CAUTION`,
            value: `HOLD FIRE ${warnSec}s`,
            headingColor: 0xe8df7a,
            valueColor: 0xfde68a,
        };
    }
    if (sectorStatus.safeOrbit && sectorStatus.spawnProtected) {
        return {
            heading: 'SECTOR STATUS',
            value: 'SAFE / PROT',
            headingColor: dimColor,
            valueColor: brightColor,
        };
    }
    if (sectorStatus.safeOrbit) {
        return {
            heading: 'SECTOR STATUS',
            value: 'SAFE ORBIT',
            headingColor: dimColor,
            valueColor: brightColor,
        };
    }
    if (sectorStatus.spawnProtected) {
        return {
            heading: 'SECTOR STATUS',
            value: 'PROTECTED',
            headingColor: dimColor,
            valueColor: brightColor,
        };
    }
    return undefined;
}

function clipText(value: string, maxLen: number): string {
    const trimmed = value.trim();
    if (trimmed.length <= maxLen) return trimmed;
    return `${trimmed.slice(0, Math.max(1, maxLen - 1)).trimEnd()}…`;
}

function formatCompactWingSummary(members: readonly AuxWingMemberSummary[]): string {
    if (members.length === 0) {
        return 'Wing: Solo (awaiting pilots)';
    }
    const first = members[0]!;
    const suffix = members.length > 1 ? ` +${members.length - 1}` : '';
    const status = first.inSystem
        ? (first.shieldRatio !== undefined ? `${Math.round(first.shieldRatio * 100)}%` : 'Here')
        : clipText(first.systemName, 8);
    return `Wing: ${clipText(first.pilotName, 11)} (${status})${suffix}`;
}

function formatCloakAuxLine(status: AuxCloakStatus): AuxTacticalLine {
    if (status === 'active') {
        return { text: 'Cloak: ACTIVE [C]', fill: 0xe8df7a };
    }
    if (status === 'no_fuel') {
        return { text: 'Cloak: NO FUEL [C]', fill: 0xe05858 };
    }
    return { text: 'Cloak: READY [C]', fill: 0x90d8a8 };
}

function formatEscortAuxLine(summary: AuxEscortSummary): AuxTacticalLine {
    const pct = summary.avgHealthPct !== undefined ? ` (${Math.round(summary.avgHealthPct)}%)` : '';
    return {
        text: `Escorts: ${summary.count}${pct}`,
        fill: 0xb8d4c8,
    };
}

/**
 * Pure formatter for the Sidebar Extension Auxiliary Tactical CRT well
 * (`175x143` inside `/assets/evn_ui_sidebar_ext.webp`).
 */
export function formatAuxTacticalPanel(
    input: AuxTacticalPanelInput,
): AuxTacticalPanelContent {
    const rating = combatRating(
        input.kills,
        input.combatLadder && input.combatLadder.length > 0
            ? input.combatLadder
            : COMBAT_RATING_LADDER,
    );

    if (input.mode === 'ffa' || input.mode === 'ffa_mega') {
        const header = input.mode === 'ffa_mega'
            ? `SOL ARENA · R#${input.matchNumber ?? 1}`
            : `FFA ARENA · R#${input.matchNumber ?? 1}`;
        const rankText = input.playerRank !== undefined && input.playerRank > 0
            ? `#${input.playerRank}${input.totalContenders ? `/${input.totalContenders}` : ''}`
            : '—';
        const leaderText = input.leaderName ? clipText(input.leaderName, 12) : 'None';
        const lines: AuxTacticalLine[] = [
            { text: `Rank: ${rankText}   Ldr: ${leaderText}`, fill: 0xffffff },
            { text: `Kills: ${input.kills} · ${clipText(rating, 16)}`, fill: 0xd4d4d8 },
            {
                text: `Bounty: ${formatCompactCredits(input.bounty ?? 0)} cr`,
                fill: 0xd4d4d8,
            },
            {
                text: input.hullInsured ? 'Hull: INSURED' : 'Hull: UNINSURED',
                fill: input.hullInsured ? 0x90d8a8 : 0xe05858,
            },
        ];
        if (input.cloakStatus) {
            lines.push(formatCloakAuxLine(input.cloakStatus));
        } else if (input.escortSummary && input.escortSummary.count > 0) {
            lines.push(formatEscortAuxLine(input.escortSummary));
        } else if (input.wingId) {
            lines.push({
                text: formatCompactWingSummary(input.wingMembers ?? []),
                fill: 0xe8df7a,
            });
        }
        return {
            header,
            lines,
            footerLeft: '[F2] Standings',
            footerRight: '[F3] Roster',
        };
    }

    if (input.mode === 'conquest') {
        const header = `CONQUEST · MATCH #${input.matchNumber ?? 1}`;
        const sectorCode = (owner: 'federation' | 'auroran' | 'neutral') =>
            owner === 'federation' ? 'FED' : owner === 'auroran' ? 'AUR' : 'NEU';
        const sectorText = (input.sectors ?? [])
            .slice(0, 3)
            .map(s => `${s.label.slice(0, 3).toUpperCase()}:${sectorCode(s.owner)}`)
            .join(' ');
        const lines: AuxTacticalLine[] = [
            {
                text: `FED ${input.federationScore ?? 0} — ${input.auroranScore ?? 0} AUR`,
                fill: 0xffffff,
            },
            {
                text: sectorText || 'SOL:FED FRN:NEU AUR:AUR',
                fill: 0xd4d4d8,
            },
            {
                text: `Kills: ${input.kills} · ${clipText(rating, 14)}`,
                fill: 0xd4d4d8,
            },
            {
                text: input.hullInsured ? 'Hull: INSURED' : 'Hull: UNINSURED',
                fill: input.hullInsured ? 0x90d8a8 : 0xe05858,
            },
        ];
        if (input.cloakStatus) {
            lines.push(formatCloakAuxLine(input.cloakStatus));
        } else if (input.escortSummary && input.escortSummary.count > 0) {
            lines.push(formatEscortAuxLine(input.escortSummary));
        } else if (input.wingId) {
            lines.push({
                text: formatCompactWingSummary(input.wingMembers ?? []),
                fill: 0xe8df7a,
            });
        }
        return {
            header,
            lines,
            footerLeft: '[F2] Standings',
            footerRight: '[F3] Roster',
        };
    }

    // Story Co-op: show live Wingmates when in a Wing, otherwise concise Ship Status
    if (input.wingId) {
        const members = input.wingMembers ?? [];
        const lines: AuxTacticalLine[] = members.length === 0
            ? [{ text: 'Awaiting wingmates...', fill: 0x8c8c94 }]
            : members.slice(0, 4).map((m) => {
                const status = m.inSystem
                    ? `S:${Math.round((m.shieldRatio ?? 1) * 100)}% A:${Math.round((m.armorRatio ?? 1) * 100)}%`
                    : clipText(m.systemName, 11);
                return {
                    text: `${clipText(m.pilotName, 12)} · ${status}`,
                    fill: m.inSystem ? 0xffffff : 0x9ca3af,
                };
            });
        if (input.cloakStatus && lines.length < 5) {
            lines.push(formatCloakAuxLine(input.cloakStatus));
        }
        return {
            header: `WING (${members.length + 1})`,
            lines,
            footerLeft: '[F1] Controls',
            footerRight: '[F3] Roster',
        };
    }

    const storyLines: AuxTacticalLine[] = [
        { text: `System: ${clipText(input.systemName || 'Deep Space', 16)}`, fill: 0xffffff },
        { text: `Kills: ${input.kills}`, fill: 0xd4d4d8 },
        { text: `Rating: ${clipText(rating, 16)}`, fill: 0xd4d4d8 },
    ];
    if (input.cloakStatus) {
        storyLines.push(formatCloakAuxLine(input.cloakStatus));
    }
    if (input.escortSummary && input.escortSummary.count > 0) {
        storyLines.push(formatEscortAuxLine(input.escortSummary));
    }
    return {
        header: 'TACTICAL STATUS',
        lines: storyLines,
        footerLeft: '[F1] Controls',
        footerRight: '[F3] Roster',
    };
}
