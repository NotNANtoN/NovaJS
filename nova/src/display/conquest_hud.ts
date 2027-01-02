import { Entities, GetWorld } from 'nova_ecs/arg_types';
import { Optional } from 'nova_ecs/optional';
import { Plugin } from 'nova_ecs/plugin';
import { MultiplayerData } from 'nova_ecs/plugins/multiplayer_plugin';
import { TimeResource } from 'nova_ecs/plugins/time_plugin';
import { Resource } from 'nova_ecs/resource';
import { System } from 'nova_ecs/system';
import { SingletonComponent, World } from 'nova_ecs/world';
import type { GameDataInterface } from 'novadatainterface/GameDataInterface';
import {
    AURORAN_UPGRADE_TIERS,
    CONQUEST_SYSTEM_LABELS,
    ConquestBotComponent,
    ConquestFaction,
    ConquestSectorOwner,
    conquestFactionFromGovt,
    estimateHullCombatTier,
    FEDERATION_UPGRADE_TIERS,
    isArenaMode,
    isFfaMegaMode,
    isFfaMode,
    playerConquestFaction,
} from '../nova_plugin/conquest_config';
import {
    ConquestPilotStat,
    ConquestRuleset,
    ConquestSectorState,
    ConquestWorldState,
    findConquestWorldState,
    isFfaRuleset,
} from '../nova_plugin/conquest_match';
import { formatConquestContractProgress } from '../nova_plugin/conquest_contracts';
import { findEscapePodOutfit } from '../nova_plugin/escape_pod';
import { GameDataResource } from '../nova_plugin/game_data_resource';
import { COMBAT_RATING_LADDER, combatRating } from '../nova_plugin/legal_record';
import { OutfitsState, OutfitsStateComponent } from '../nova_plugin/outfit_plugin';
import { PlayerShipSelector } from '../nova_plugin/player_ship_plugin';
import {
    LocalPilotIdResource,
    PlayerState,
    PlayerStateComponent,
} from '../nova_plugin/player_state';
import { ShipComponent, ShipDataComponent } from '../nova_plugin/ship_plugin';
import { SystemIdResource } from '../nova_plugin/system_id_resource';
import { domModalManager, isTextEntryTarget } from '../ui/dom_modal_manager';
import { CLASSIC_HUD_CSS, isDebugMode } from './classic_hud_theme';
import {
    COMM_COLOR_BROADCAST,
    COMM_COLOR_WARNING,
    CommStatusBarResource,
    ToggleScoreboardEvent,
} from './comm_status_bar_plugin';
import {
    createEvn8507DialogChassis,
    createEvn8524DialogChassis,
    createEvnRetailButton,
    Evn8507DialogElements,
    Evn8524DialogElements,
    evnPictUrl,
} from './evn_pict_dialog';
import { hasOpenPixiModal } from './modal_guards';
import { StatusBarResource } from './status_bar';
import { formatCompactCredits } from './status_bar_content';
import { formatDebugAiModelTag } from './target_label';
import { OpenPilotDirectoryEvent } from './wing_hud_plugin';

export const CONQUEST_SCOREBOARD_KEY = 'F2';
export const TACTICAL_STRIP_ASSET_URL = '/assets/evn_ui_tactical_strip.webp';
const TACTICAL_STRIP_WIDTH = 520;
const TACTICAL_STRIP_HEIGHT = 38;

/** Fallback retail ship names by ID when ShipData is not yet cached in GameData. */
const RETAIL_SHIP_NAME_BY_ID: Readonly<Record<string, string>> = {
    'nova:128': 'Shuttle',
    'nova:129': 'Heavy Shuttle',
    'nova:131': 'Leviathan',
    'nova:132': 'Pegasus',
    'nova:133': 'Starbridge',
    'nova:134': 'Star Liner',
    'nova:135': 'Lightning',
    'nova:136': 'Terrapin',
    'nova:137': 'Valkyrie',
    'nova:138': 'Argosy',
    'nova:139': 'Enterprise',
    'nova:140': 'IDA Frigate',
    'nova:141': 'Fed Destroyer',
    'nova:142': 'Fed Patrol Boat',
    'nova:143': 'Fed Carrier',
    'nova:144': 'Fed Viper',
    'nova:145': 'Fed Anaconda',
    'nova:146': 'Manticore',
    'nova:147': 'Pirate Carrier',
    'nova:148': 'Pirate Starbridge',
    'nova:149': 'Pirate Valkyrie',
    'nova:150': 'Pirate Argosy',
    'nova:151': 'Pirate Enterprise',
    'nova:152': 'Abomination',
    'nova:153': 'Aurora Carrier',
    'nova:154': 'Aurora Cruiser',
    'nova:155': 'Firebird',
    'nova:156': 'Phoenix',
    'nova:157': 'Thunderhead',
    'nova:158': 'Polaris Arachnid',
    'nova:159': 'Polaris Dragon',
    'nova:160': 'Polaris Cambrian',
    'nova:161': 'Polaris Manta',
    'nova:162': 'Polaris Scarab',
    'nova:163': 'Polaris Striker',
    'nova:164': 'Polaris Raven',
    'nova:165': 'Mod Starbridge',
    'nova:166': 'Pirate Viper',
    'nova:167': 'Viper',
    'nova:168': 'Wraith (Adult)',
    'nova:169': 'Wraith (Youth)',
    'nova:170': 'Wraith (Child)',
    'nova:171': 'Hyperioid',
    'nova:172': 'RAGE Gunboat',
    'nova:173': 'Vell-os Dart',
    'nova:174': 'Vell-os Arrow',
    'nova:175': 'Vell-os Javelin',
    'nova:176': 'Krypt Pod',
    'nova:177': 'Rebel Viper',
    'nova:178': 'Rebel Starbridge',
    'nova:179': 'Rebel Valkyrie',
    'nova:180': 'Rebel Dragon',
    'nova:181': 'Rebel Destroyer',
    'nova:182': 'Polaris Sprite',
    'nova:187': 'Fed Scout Ship',
    'nova:191': 'Wild Geese Lightning',
    'nova:256': 'Polaris Zephyr',
    'nova:274': 'Rebel Lightning',
    'nova:275': 'Pirate Thunderhead',
    'nova:276': 'Rebel Thunderhead',
    'nova:378': 'Kestrel',
    'nova:379': 'Asteroid Miner',
    'nova:380': 'Auroran Thunderforge',
    'nova:383': 'Vell-os Javelin',
    'nova:412': 'Rebel IDA Frigate',
};

export interface PilotShipResolution {
    readonly shipName: string;
    readonly targetPict?: string;
}

export function resolvePilotShipClassName(
    entry: Pick<ConquestPilotStat, 'id' | 'name' | 'faction' | 'tier' | 'shipId'>,
    liveLookup?: ReadonlyMap<string, PilotShipResolution>,
    gameData?: Pick<GameDataInterface, 'data'>,
): PilotShipResolution {
    const byId = liveLookup?.get(entry.id);
    if (byId) return byId;
    if (entry.shipId) {
        const cached = gameData?.data?.Ship?.getCached?.(entry.shipId);
        if (cached) {
            return {
                shipName: cached.name || RETAIL_SHIP_NAME_BY_ID[entry.shipId] || 'Shuttle',
                targetPict: cached.targetPict,
            };
        }
        const knownName = RETAIL_SHIP_NAME_BY_ID[entry.shipId];
        if (knownName) {
            return { shipName: knownName };
        }
    }
    const byName = liveLookup?.get(`name:${entry.name.trim().toLowerCase()}`);
    if (byName) return byName;

    const tiers = entry.faction === 'auroran' ? AURORAN_UPGRADE_TIERS : FEDERATION_UPGRADE_TIERS;
    const clampedTier = Math.max(0, Math.min(tiers.length - 1, Math.round(entry.tier)));
    const hullId = tiers[clampedTier] ?? 'nova:128';
    const cached = gameData?.data?.Ship?.getCached?.(hullId);
    if (cached) {
        return {
            shipName: cached.name || RETAIL_SHIP_NAME_BY_ID[hullId] || 'Shuttle',
            targetPict: cached.targetPict,
        };
    }
    return {
        shipName: RETAIL_SHIP_NAME_BY_ID[hullId] ?? 'Shuttle',
    };
}

export function isEditableElement(element: Element | null): boolean {
    return isTextEntryTarget(element);
}

export function shouldToggleConquestScoreboard(
    event: Pick<KeyboardEvent, 'key' | 'repeat' | 'defaultPrevented' | 'ctrlKey' | 'altKey' | 'metaKey'>,
    hudVisible: boolean,
    activeElement: Element | null,
    hasOpenModal: boolean,
): boolean {
    if (
        event.key !== CONQUEST_SCOREBOARD_KEY
        || event.repeat
        || event.defaultPrevented
        || event.ctrlKey
        || event.altKey
        || event.metaKey
    ) {
        return false;
    }
    if (!hudVisible || hasOpenModal) {
        return false;
    }
    return !isEditableElement(activeElement);
}

export interface ConquestHudSectorPip {
    systemId: string;
    label: string;
    owner: ConquestSectorOwner;
    captureProgress: number;
    contested: boolean;
    isCurrent: boolean;
    color: string;
}

export interface ConquestHudCaptureBar {
    sectorName: string;
    owner: ConquestSectorOwner;
    progress: number;
    absPercent: number;
    contested: boolean;
    fedShips: number;
    aurShips: number;
    rate: number;
    statusText: string;
}

export interface ConquestHudVictoryBanner {
    winner: ConquestFaction;
    isPlayerVictory: boolean;
    title: string;
    reason: string;
    resetInSec: number;
    federationScore: number;
    auroranScore: number;
    topPilots: readonly ConquestPilotStat[];
}

export interface ConquestHudPilotRow extends ConquestPilotStat {
    shipClassName: string;
    combatRatingLabel: string;
    targetPict?: string;
    isLocalPlayer: boolean;
}

export interface ConquestHudSnapshot {
    visible: boolean;
    ruleset: ConquestRuleset;
    matchNumber: number;
    playerFaction: ConquestFaction;
    federationScore: number;
    auroranScore: number;
    targetScore: number;
    federationPercent: number;
    auroranPercent: number;
    sectors: readonly ConquestHudSectorPip[];
    activeCapture?: ConquestHudCaptureBar;
    pilotTier: number;
    pilotKills: number;
    pilotCombatRating: string;
    pilotRank?: number;
    pilotCredits: number;
    pilotBounty: number;
    pilotCargoUsed: number;
    pilotCargoCapacity: number;
    hullInsured: boolean;
    currentSystemLabel: string;
    activeContractText?: string;
    alertText?: string;
    victoryBanner?: ConquestHudVictoryBanner;
    federationRoster: readonly ConquestHudPilotRow[];
    auroranRoster: readonly ConquestHudPilotRow[];
    ffaLeaderboard: readonly ConquestHudPilotRow[];
    totalContenders: number;
    leader?: ConquestHudPilotRow;
}

const ALERT_VISIBLE_MS = 7_500;
const HUD_REFRESH_INTERVAL_MS = 100;

export function conquestOwnerColor(owner: ConquestSectorOwner): string {
    if (owner === 'federation') return CLASSIC_HUD_CSS.factionFed;
    if (owner === 'auroran') return CLASSIC_HUD_CSS.factionAur;
    return CLASSIC_HUD_CSS.factionNeutral;
}

function formatCaptureStatusText(sector: ConquestSectorState): string {
    const absPct = Math.abs(Math.round(sector.captureProgress));
    if (sector.contested && sector.capturingRate === 0) {
        return `CONTESTED ${sector.name.toUpperCase()} — ${sector.fedShipsInZone} FED vs ${sector.aurShipsInZone} AUR`;
    }
    if (sector.capturingRate > 0) {
        return `FEDERATION CAPTURING ${sector.name.toUpperCase()} — ${absPct}%`;
    }
    if (sector.capturingRate < 0) {
        return `AURORAN CAPTURING ${sector.name.toUpperCase()} — ${absPct}%`;
    }
    const ownerLabel = sector.owner === 'federation'
        ? 'FEDERATION HELD'
        : sector.owner === 'auroran'
            ? 'AURORAN HELD'
            : 'NEUTRAL ZONE';
    return `${sector.name.toUpperCase()} — ${ownerLabel} (${absPct}%)`;
}

function createDebugAiBadge(
    entry: ConquestPilotStat,
    debugEnabled: boolean,
): HTMLSpanElement | undefined {
    if (!entry.isBot) return undefined;
    const tag = formatDebugAiModelTag(entry.aiModel, debugEnabled);
    if (!tag) return undefined;
    const badge = document.createElement('span');
    badge.dataset.aiBadge = entry.aiModel ?? '';
    badge.textContent = `[${tag}]`;
    badge.style.cssText = `
        display: inline-block;
        margin-left: 5px;
        padding: 0 3px;
        border-radius: 0;
        font-size: 8px;
        font-weight: 700;
        letter-spacing: 0.03em;
        color: #e8df7a;
        background: #1c1e24;
        border: 1px solid #4b525c;
        vertical-align: middle;
    `;
    return badge;
}

/**
 * Pure, DOM-free formatter turning replicated `ConquestWorldState` + local
 * `PlayerState` into a skimmable HUD snapshot for both rendering and tests.
 */
export function formatConquestHudSnapshot(params: {
    worldState: ConquestWorldState | undefined;
    playerState: PlayerState | undefined;
    currentSystemId: string | undefined;
    shipId?: string;
    localPilotId?: string;
    hullInsured?: boolean;
    now: number;
    pilotShips?: ReadonlyMap<string, PilotShipResolution>;
    combatLadder?: readonly string[];
    gameData?: Pick<GameDataInterface, 'data'>;
}): ConquestHudSnapshot {
    const {
        worldState,
        playerState,
        currentSystemId,
        shipId,
        localPilotId,
        hullInsured,
        now,
        pilotShips,
        combatLadder,
        gameData,
    } = params;
    const visible = Boolean(playerState && isArenaMode(playerState));
    const ruleset: ConquestRuleset = worldState?.ruleset === 'ffa_mega' || isFfaMegaMode(playerState)
        ? 'ffa_mega'
        : worldState?.ruleset === 'ffa' || isFfaMode(playerState)
            ? 'ffa'
            : 'conquest';
    const isFfa = isFfaRuleset(ruleset);
    const playerFaction = conquestFactionFromGovt(
        playerConquestFaction(playerState, shipId),
    );
    const targetScore = Math.max(1, worldState?.targetScore ?? 1_000);
    const federationScore = isFfa ? 0 : Math.max(0, Math.round(worldState?.federationScore ?? 0));
    const auroranScore = isFfa ? 0 : Math.max(0, Math.round(worldState?.auroranScore ?? 0));
    const federationPercent = isFfa ? 0 : Math.min(100, Math.round((federationScore / targetScore) * 100));
    const auroranPercent = isFfa ? 0 : Math.min(100, Math.round((auroranScore / targetScore) * 100));

    const sectors: ConquestHudSectorPip[] = (worldState?.sectors ?? []).map(sector => ({
        systemId: sector.systemId,
        label: CONQUEST_SYSTEM_LABELS[sector.systemId] ?? sector.name,
        owner: sector.owner,
        captureProgress: Math.round(sector.captureProgress),
        contested: sector.contested,
        isCurrent: sector.systemId === currentSystemId,
        color: conquestOwnerColor(sector.owner),
    }));

    const currentSector = worldState?.sectors.find(s => s.systemId === currentSystemId);
    let activeCapture: ConquestHudCaptureBar | undefined;
    if (
        !isFfa
        && currentSector
        && (
            currentSector.fedShipsInZone > 0
            || currentSector.aurShipsInZone > 0
            || currentSector.contested
            || Math.abs(currentSector.captureProgress) < 100
        )
    ) {
        activeCapture = {
            sectorName: CONQUEST_SYSTEM_LABELS[currentSector.systemId] ?? currentSector.name,
            owner: currentSector.owner,
            progress: Math.round(currentSector.captureProgress),
            absPercent: Math.abs(Math.round(currentSector.captureProgress)),
            contested: currentSector.contested,
            fedShips: currentSector.fedShipsInZone,
            aurShips: currentSector.aurShipsInZone,
            rate: currentSector.capturingRate,
            statusText: formatCaptureStatusText(currentSector),
        };
    }

    let activeContractText: string | undefined;
    if (!isFfa) {
        for (const mission of playerState?.activeMissions ?? []) {
            if (mission.state !== 'active') continue;
            const formatted = formatConquestContractProgress(mission);
            if (formatted) {
                activeContractText = formatted;
                break;
            }
        }
    }

    const alertText = worldState?.lastAlert
        && worldState.lastAlertAt !== undefined
        && now - worldState.lastAlertAt <= ALERT_VISIBLE_MS
        && now >= worldState.lastAlertAt - 1_000
        ? worldState.lastAlert
        : undefined;

    let victoryBanner: ConquestHudVictoryBanner | undefined;
    if (!isFfa && worldState?.status === 'victory' && worldState.winner) {
        const isPlayerVictory = worldState.winner === playerFaction;
        const resetInSec = worldState.resetAt !== undefined
            ? Math.max(0, Math.ceil((worldState.resetAt - now) / 1_000))
            : 0;
        victoryBanner = {
            winner: worldState.winner,
            isPlayerVictory,
            title: isPlayerVictory ? 'VICTORY' : 'DEFEAT',
            reason: worldState.victoryReason
                ?? `${worldState.winner === 'federation' ? 'Federation' : 'Auroran Empire'} wins Match #${worldState.matchNumber}!`,
            resetInSec,
            federationScore,
            auroranScore,
            topPilots: worldState.topPilots.slice(0, 5),
        };
    }

    const ladder = combatLadder && combatLadder.length > 0 ? combatLadder : COMBAT_RATING_LADDER;
    const allTopPilots = worldState?.topPilots ?? [];
    const isSelfEntry = (entry: ConquestPilotStat): boolean => {
        if (entry.isBot) return false;
        if (localPilotId) return entry.id === localPilotId;
        return Boolean(playerState?.pilotName && entry.name === playerState.pilotName);
    };

    const enrichedPilots: ConquestHudPilotRow[] = allTopPilots.map((entry) => {
        const shipInfo = resolvePilotShipClassName(entry, pilotShips, gameData);
        return {
            ...entry,
            shipClassName: shipInfo.shipName,
            targetPict: shipInfo.targetPict,
            combatRatingLabel: combatRating(entry.kills, ladder),
            isLocalPlayer: isSelfEntry(entry),
        };
    });

    const federationRoster = enrichedPilots.filter(p => p.faction === 'federation');
    const auroranRoster = enrichedPilots.filter(p => p.faction === 'auroran');
    const selfIndex = enrichedPilots.findIndex(p => p.isLocalPlayer);
    const selfLeaderboardEntry = selfIndex >= 0 ? enrichedPilots[selfIndex] : undefined;

    const pilotCargoUsed = (playerState?.holds ?? []).reduce(
        (sum, hold) => sum + Math.max(0, hold.tons),
        0,
    );
    const pilotCargoCapacity = Math.max(0, Math.round(playerState?.cargoCapacity ?? 0));
    const currentSystemLabel = (currentSystemId && CONQUEST_SYSTEM_LABELS[currentSystemId])
        ?? currentSector?.name
        ?? 'Sol';
    const pilotKills = playerState?.kills ?? 0;
    const totalContenders = Math.max(
        enrichedPilots.length,
        worldState?.totalContenders ?? 0,
    );

    return {
        visible,
        ruleset,
        matchNumber: worldState?.matchNumber ?? 1,
        playerFaction,
        federationScore,
        auroranScore,
        targetScore,
        federationPercent,
        auroranPercent,
        sectors,
        activeCapture,
        pilotTier: estimateHullCombatTier(shipId ?? playerState?.shipId) + 1,
        pilotKills,
        pilotCombatRating: combatRating(pilotKills, ladder),
        pilotRank: selfIndex >= 0 ? selfIndex + 1 : undefined,
        pilotCredits: Math.round(playerState?.credits ?? 0),
        pilotBounty: Math.max(0, Math.round(selfLeaderboardEntry?.bountyEarned ?? 0)),
        pilotCargoUsed,
        pilotCargoCapacity,
        hullInsured: Boolean(hullInsured),
        currentSystemLabel,
        activeContractText,
        alertText,
        victoryBanner,
        federationRoster,
        auroranRoster,
        ffaLeaderboard: enrichedPilots,
        totalContenders,
        leader: enrichedPilots[0],
    };
}

/**
 * Exact measured pixel coordinates inside `/assets/evn_ui_tactical_strip.webp` (520x38):
 * - Left trough:  x=23,  y=9,  w=196, h=20
 * - Lamp 0 (SOL): x=229, y=12, w=16,  h=14
 * - Lamp 1 (FRN): x=252, y=12, w=16,  h=14
 * - Lamp 2 (AUR): x=276, y=12, w=15,  h=14
 * - Right trough: x=301, y=9,  w=196, h=20
 */
const TACTICAL_STRIP_LAMP_SOCKETS = [
    { left: 229, top: 12, width: 16, height: 14, code: 'S' },
    { left: 252, top: 12, width: 16, height: 14, code: 'F' },
    { left: 276, top: 12, width: 15, height: 14, code: 'A' },
] as const;

export interface ConquestHudOptions {
    onOpenRoster?: () => void;
    debugEnabled?: () => boolean;
    isBlocked?: () => boolean;
}

export class ConquestHudController {
    private root?: HTMLDivElement;
    private tacticalStripEl?: HTMLDivElement;
    private leftTroughFill?: HTMLDivElement;
    private leftTroughLabel?: HTMLSpanElement;
    private rightTroughFill?: HTMLDivElement;
    private rightTroughLabel?: HTMLSpanElement;
    private lampEls: HTMLDivElement[] = [];
    private victoryDialog?: Evn8524DialogElements;
    private scoreboardDialog?: Evn8507DialogElements;
    private scoreboardOpen = false;
    private hudActive = false;
    private lastSnapshot?: ConquestHudSnapshot;
    private lastLeaderKey = '';
    private lastRenderKey = '';
    private lastRenderAt = -Infinity;
    private keydownHandler?: (event: KeyboardEvent) => void;
    private readonly onOpenRoster?: () => void;
    private readonly debugEnabled: () => boolean;
    private readonly isBlocked: () => boolean;

    constructor(options: ConquestHudOptions = {}) {
        this.onOpenRoster = options.onOpenRoster;
        this.debugEnabled = options.debugEnabled ?? (() => isDebugMode());
        this.isBlocked = options.isBlocked ?? (() => false);
        if (typeof document === 'undefined') {
            return;
        }
        this.mount();
    }

    private mount(): void {
        // 1. Top-center instrument rail container (strictly visible ONLY in Team Conquest; zero top chrome in FFA!)
        const root = document.createElement('div');
        root.dataset.conquestHud = '';
        root.style.cssText = `
            position: fixed;
            top: 0;
            left: 0;
            right: 200px;
            z-index: 420;
            pointer-events: none;
            display: none;
            justify-content: center;
            font-family: ${CLASSIC_HUD_CSS.fontFamily};
            color: #ffffff;
            user-select: none;
        `;

        const strip = document.createElement('div');
        strip.dataset.conquestTacticalStrip = '';
        strip.title = `Open Standings [${CONQUEST_SCOREBOARD_KEY}]`;
        strip.style.cssText = `
            position: relative;
            flex-shrink: 0;
            transform-origin: top center;
            width: ${TACTICAL_STRIP_WIDTH}px;
            height: ${TACTICAL_STRIP_HEIGHT}px;
            background-color: #24272d;
            background-image: url('${TACTICAL_STRIP_ASSET_URL}'), linear-gradient(180deg, #3c4048 0%, #24272d 50%, #1a1d22 100%);
            background-size: ${TACTICAL_STRIP_WIDTH}px ${TACTICAL_STRIP_HEIGHT}px, 100% 100%;
            background-repeat: no-repeat;
            border-radius: 0;
            pointer-events: auto;
            cursor: pointer;
            box-sizing: border-box;
        `;

        // Left Federation score trough (x=23, y=9, w=196, h=20)
        const leftTrough = document.createElement('div');
        leftTrough.style.cssText = `
            position: absolute;
            left: 23px;
            top: 9px;
            width: 196px;
            height: 20px;
            background: #000000;
            overflow: hidden;
        `;
        const leftFill = document.createElement('div');
        leftFill.style.cssText = `
            position: absolute;
            left: 0;
            top: 0;
            bottom: 0;
            width: 0%;
            background: ${CLASSIC_HUD_CSS.factionFed};
            opacity: 0.78;
        `;
        const leftLabel = document.createElement('span');
        leftLabel.style.cssText = `
            position: relative;
            z-index: 1;
            display: block;
            line-height: 20px;
            padding: 0 6px;
            font-size: 10px;
            font-weight: 700;
            letter-spacing: 0.04em;
            color: #ffffff;
            text-shadow: 0 1px 0 #000000;
        `;
        leftTrough.append(leftFill, leftLabel);

        // 3 center square sector lamp sockets
        this.lampEls = TACTICAL_STRIP_LAMP_SOCKETS.map((socket) => {
            const lamp = document.createElement('div');
            lamp.dataset.sectorLamp = socket.code;
            lamp.style.cssText = `
                position: absolute;
                left: ${socket.left}px;
                top: ${socket.top}px;
                width: ${socket.width}px;
                height: ${socket.height}px;
                background: #000000;
                border-radius: 0;
                box-sizing: border-box;
                display: flex;
                align-items: center;
                justify-content: center;
                font-size: 8px;
                font-weight: 700;
                color: #ffffff;
                text-shadow: 0 1px 0 #000000;
            `;
            lamp.textContent = socket.code;
            strip.appendChild(lamp);
            return lamp;
        });

        // Right Auroran score trough (x=301, y=9, w=196, h=20)
        const rightTrough = document.createElement('div');
        rightTrough.style.cssText = `
            position: absolute;
            left: 301px;
            top: 9px;
            width: 196px;
            height: 20px;
            background: #000000;
            overflow: hidden;
        `;
        const rightFill = document.createElement('div');
        rightFill.style.cssText = `
            position: absolute;
            right: 0;
            top: 0;
            bottom: 0;
            width: 0%;
            background: ${CLASSIC_HUD_CSS.factionAur};
            opacity: 0.78;
        `;
        const rightLabel = document.createElement('span');
        rightLabel.style.cssText = `
            position: relative;
            z-index: 1;
            display: block;
            line-height: 20px;
            padding: 0 6px;
            text-align: right;
            font-size: 10px;
            font-weight: 700;
            letter-spacing: 0.04em;
            color: #ffffff;
            text-shadow: 0 1px 0 #000000;
        `;
        rightTrough.append(rightFill, rightLabel);

        strip.append(leftTrough, rightTrough);
        strip.addEventListener('click', () => {
            this.toggleScoreboard();
        });
        root.appendChild(strip);

        // 2. Retail PICT 8507 (614x537) Standings Dialog — buttons mounted once so score ticks never drop clicks
        const scoreboardDialog = createEvn8507DialogChassis('conquestScoreboard');
        scoreboardDialog.root.setAttribute('role', 'dialog');
        scoreboardDialog.root.setAttribute('aria-label', 'Arena Standings');

        const rosterBtn = createEvnRetailButton('Pilot Roster', 92, () => {
            this.setScoreboardOpen(false);
            this.onOpenRoster?.();
        }, { datasetKey: 'scoreboardPilotRoster' });
        const doneBtn = createEvnRetailButton('Done', 62, () => {
            this.setScoreboardOpen(false);
        }, { datasetKey: 'scoreboardDone' });
        scoreboardDialog.buttonTray.append(rosterBtn, doneBtn);

        // 3. Retail PICT 8524/8525/8526 (441x414) Match Victory / Round Summary Dialog
        const victoryDialog = createEvn8524DialogChassis('conquestVictory');
        victoryDialog.root.style.pointerEvents = 'none';
        victoryDialog.root.style.zIndex = '510';

        document.body.append(root, victoryDialog.root, scoreboardDialog.root);

        this.root = root;
        this.tacticalStripEl = strip;
        this.leftTroughFill = leftFill;
        this.leftTroughLabel = leftLabel;
        this.rightTroughFill = rightFill;
        this.rightTroughLabel = rightLabel;
        this.victoryDialog = victoryDialog;
        this.scoreboardDialog = scoreboardDialog;

        this.keydownHandler = (event: KeyboardEvent) => {
            if (!shouldToggleConquestScoreboard(
                event,
                this.hudActive,
                document.activeElement,
                this.isOtherModalBlocking(),
            )) {
                return;
            }
            event.preventDefault();
            this.setScoreboardOpen(!this.scoreboardOpen);
        };
        window.addEventListener('keydown', this.keydownHandler);
    }

    private readonly scoreboardModalId = 'nova-conquest-scoreboard';

    private isOtherModalBlocking(): boolean {
        return this.isBlocked()
            || (domModalManager.hasOpenModal()
                && domModalManager.top()?.id !== this.scoreboardModalId);
    }

    toggleScoreboard(): void {
        if (!this.hudActive) return;
        if (!this.scoreboardOpen && this.isOtherModalBlocking()) return;
        this.setScoreboardOpen(!this.scoreboardOpen);
    }

    setScoreboardOpen(open: boolean): void {
        if (this.scoreboardOpen === open) {
            return;
        }
        if (open && this.isOtherModalBlocking()) {
            return;
        }
        this.scoreboardOpen = open;
        this.lastRenderKey = '';
        if (open) {
            // Render synchronously from cached snapshot so F2 never flashes blank for a frame
            if (this.lastSnapshot) {
                this.renderScoreboard(this.lastSnapshot, this.debugEnabled());
            }
            domModalManager.open({
                id: this.scoreboardModalId,
                element: this.scoreboardDialog?.root,
                blockFlightKeys: false,
                trapFocus: false,
                onEscape: () => {
                    this.setScoreboardOpen(false);
                },
            });
            if (this.scoreboardDialog) {
                this.scoreboardDialog.root.style.display = 'block';
            }
        } else {
            domModalManager.close(this.scoreboardModalId);
            if (this.scoreboardDialog) {
                this.scoreboardDialog.root.style.display = 'none';
            }
        }
    }

    isScoreboardOpen(): boolean {
        return this.scoreboardOpen;
    }

    hide(): void {
        this.hudActive = false;
        this.lastRenderKey = '';
        this.lastRenderAt = -Infinity;
        if (this.root && this.root.style.display !== 'none') {
            this.root.style.display = 'none';
        }
        if (this.victoryDialog && this.victoryDialog.root.style.display !== 'none') {
            this.victoryDialog.root.style.display = 'none';
        }
        this.setScoreboardOpen(false);
    }

    update(snapshot: ConquestHudSnapshot, statusBarWidth: number, now: number): void {
        if (!this.root || !this.tacticalStripEl || !this.victoryDialog || !this.scoreboardDialog) {
            return;
        }
        if (!snapshot.visible) {
            this.hide();
            return;
        }
        this.hudActive = true;
        this.lastSnapshot = snapshot;
        if (now >= this.lastRenderAt && now - this.lastRenderAt < HUD_REFRESH_INTERVAL_MS && this.lastRenderKey !== '') {
            return;
        }
        this.lastRenderAt = now;
        const safeBarW = Math.max(0, Math.round(statusBarWidth));
        this.root.style.right = `${safeBarW}px`;
        this.root.dataset.arenaRuleset = snapshot.ruleset;

        // FFA / Sol Arena: ZERO top-center chrome! Team Conquest: single flush 520x38 rail.
        const showTopStrip = !isFfaRuleset(snapshot.ruleset);
        this.root.style.display = showTopStrip ? 'flex' : 'none';
        if (showTopStrip) {
            const viewW = typeof window !== 'undefined' && Number.isFinite(window.innerWidth) && window.innerWidth > 0
                ? window.innerWidth
                : 1280;
            const playableW = Math.max(200, viewW - safeBarW);
            if (playableW < TACTICAL_STRIP_WIDTH + 8) {
                const stripScale = Math.max(0.5, Math.round(((playableW - 8) / TACTICAL_STRIP_WIDTH) * 100) / 100);
                this.tacticalStripEl.style.transform = `scale(${stripScale})`;
            } else {
                this.tacticalStripEl.style.transform = 'none';
            }
        }

        const debug = this.debugEnabled();
        const renderKey = JSON.stringify({
            snapshot,
            scoreboardOpen: this.scoreboardOpen,
            debug,
        });
        if (renderKey === this.lastRenderKey) {
            return;
        }
        this.lastRenderKey = renderKey;

        if (showTopStrip) {
            this.renderTacticalStrip(snapshot);
        }
        this.renderVictoryDialog(snapshot);
        this.renderScoreboard(snapshot, debug);
    }

    private renderTacticalStrip(snapshot: ConquestHudSnapshot): void {
        if (this.leftTroughFill) {
            this.leftTroughFill.style.width = `${snapshot.federationPercent}%`;
        }
        if (this.leftTroughLabel) {
            this.leftTroughLabel.textContent = `FED ${snapshot.federationScore} / ${snapshot.targetScore}`;
        }
        if (this.rightTroughFill) {
            this.rightTroughFill.style.width = `${snapshot.auroranPercent}%`;
        }
        if (this.rightTroughLabel) {
            this.rightTroughLabel.textContent = `${snapshot.auroranScore} AUR`;
        }

        for (let i = 0; i < this.lampEls.length; i++) {
            const lamp = this.lampEls[i]!;
            const sector = snapshot.sectors[i];
            if (!sector) {
                lamp.style.background = '#000000';
                lamp.style.border = 'none';
                lamp.title = '';
                continue;
            }
            lamp.style.background = sector.color;
            lamp.style.border = sector.isCurrent
                ? '1px solid #ffffff'
                : sector.contested
                    ? '1px solid #e8df7a'
                    : 'none';
            lamp.title = `${sector.label}: ${sector.owner.toUpperCase()} (${Math.abs(sector.captureProgress)}%)`;
        }
    }

    private renderVictoryDialog(snapshot: ConquestHudSnapshot): void {
        const dlg = this.victoryDialog!;
        const banner = snapshot.victoryBanner;
        if (!banner) {
            dlg.root.style.display = 'none';
            return;
        }
        dlg.root.style.display = 'block';
        dlg.titleEl.textContent = banner.title;
        dlg.titleEl.style.color = banner.isPlayerVictory ? '#e8df7a' : '#e05858';

        dlg.bodyWell.replaceChildren();
        const reason = document.createElement('div');
        reason.textContent = banner.reason;
        reason.style.cssText = 'text-align: center; font-size: 12px; color: #ffffff; margin: 12px 0 8px 0;';

        const scoreLine = document.createElement('div');
        scoreLine.textContent = `Federation ${banner.federationScore}  —  ${banner.auroranScore} Auroran Empire`;
        scoreLine.style.cssText = 'text-align: center; font-size: 11px; color: #d4d4d8; margin-bottom: 14px;';

        const rosterWrap = document.createElement('div');
        rosterWrap.style.cssText = 'display: flex; flex-direction: column; gap: 4px; flex: 1; border-top: 1px solid #2b2f38; padding-top: 8px;';
        for (const pilot of banner.topPilots.slice(0, 5)) {
            const row = document.createElement('div');
            row.style.cssText = 'display: flex; justify-content: space-between; font-size: 10px; color: #d4d4d8; padding: 2px 4px;';
            const name = document.createElement('span');
            name.textContent = pilot.name;
            const stats = document.createElement('span');
            stats.textContent = `${pilot.kills}K · ${pilot.captures}C`;
            stats.style.color = '#9ca3af';
            row.append(name, stats);
            rosterWrap.appendChild(row);
        }

        const countdown = document.createElement('div');
        countdown.textContent = `Next match launching in ${banner.resetInSec}s…`;
        countdown.style.cssText = 'text-align: center; font-size: 11px; color: #e8df7a; font-weight: 700; margin-top: 10px;';

        dlg.bodyWell.append(reason, scoreLine, rosterWrap, countdown);
    }

    private renderScoreboard(snapshot: ConquestHudSnapshot, debug: boolean): void {
        const dlg = this.scoreboardDialog!;
        if (!this.scoreboardOpen) {
            dlg.root.style.display = 'none';
            return;
        }
        dlg.root.style.display = 'block';

        // 1. Upper pure-#000000 CRT well
        dlg.upperWell.replaceChildren();
        const heading = document.createElement('div');
        heading.style.cssText = `
            display: flex;
            justify-content: space-between;
            align-items: center;
            padding-bottom: 6px;
            margin-bottom: 6px;
            border-bottom: 1px solid #30343e;
            font-size: 11px;
            font-weight: 700;
            letter-spacing: 0.06em;
            color: #e8df7a;
        `;
        const titleSpan = document.createElement('span');
        titleSpan.textContent = snapshot.ruleset === 'ffa_mega'
            ? `SOL MEGA-SYSTEM STANDINGS — ROUND #${snapshot.matchNumber}`
            : snapshot.ruleset === 'ffa'
                ? `FFA ARENA STANDINGS — ROUND #${snapshot.matchNumber}`
                : `GALACTIC CONQUEST — MATCH #${snapshot.matchNumber} (TARGET ${snapshot.targetScore})`;
        const countSpan = document.createElement('span');
        countSpan.textContent = `${snapshot.totalContenders} CONTENDERS`;
        countSpan.style.cssText = 'font-size: 9px; color: #8c8c94;';
        heading.append(titleSpan, countSpan);
        dlg.upperWell.appendChild(heading);

        if (isFfaRuleset(snapshot.ruleset)) {
            const table = document.createElement('div');
            table.style.cssText = 'display: flex; flex-direction: column; gap: 2px; font-size: 10px;';

            const headRow = document.createElement('div');
            headRow.style.cssText = `
                display: grid;
                grid-template-columns: 30px 1.45fr 1.15fr 1.05fr 76px;
                gap: 6px;
                padding: 3px 6px;
                color: #8c8c94;
                font-weight: 700;
                letter-spacing: 0.05em;
                border-bottom: 1px solid #262a32;
            `;
            for (const col of ['#', 'PILOT', 'SHIP CLASS', 'RATING', 'BOUNTY']) {
                const cell = document.createElement('span');
                cell.textContent = col;
                headRow.appendChild(cell);
            }
            table.appendChild(headRow);

            if (snapshot.ffaLeaderboard.length === 0) {
                const empty = document.createElement('div');
                empty.textContent = 'No contenders deployed yet.';
                empty.style.cssText = 'color: #8c8c94; padding: 10px 6px;';
                table.appendChild(empty);
            } else {
                snapshot.ffaLeaderboard.slice(0, 12).forEach((entry, idx) => {
                    const row = document.createElement('div');
                    row.dataset.scoreboardRow = entry.isLocalPlayer ? 'self' : (entry.isBot ? 'bot' : 'pilot');
                    row.style.cssText = `
                        display: grid;
                        grid-template-columns: 30px 1.45fr 1.15fr 1.05fr 76px;
                        gap: 6px;
                        padding: 4px 6px;
                        background: ${entry.isLocalPlayer ? '#1c180c' : (idx % 2 === 0 ? '#090a0d' : '#000000')};
                        color: ${entry.isLocalPlayer ? '#e8df7a' : (entry.isBot ? '#d4d4d8' : '#ffffff')};
                        font-weight: ${entry.isLocalPlayer ? '700' : '400'};
                    `;

                    const rankCell = document.createElement('span');
                    rankCell.textContent = `#${idx + 1}`;

                    const nameCell = document.createElement('span');
                    nameCell.textContent = entry.name;
                    nameCell.style.cssText = 'min-width: 0; white-space: nowrap; overflow: hidden; text-overflow: ellipsis;';
                    const aiBadge = createDebugAiBadge(entry, debug);
                    if (aiBadge) {
                        nameCell.appendChild(aiBadge);
                    }

                    const shipCell = document.createElement('span');
                    shipCell.textContent = entry.shipClassName;
                    shipCell.style.cssText = `min-width: 0; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; color: ${entry.isLocalPlayer ? '#e8df7a' : '#b8b8b8'};`;

                    const ratingCell = document.createElement('span');
                    ratingCell.textContent = `${entry.combatRatingLabel} (${entry.kills})`;
                    ratingCell.style.cssText = 'min-width: 0; white-space: nowrap; overflow: hidden; text-overflow: ellipsis;';

                    const bountyCell = document.createElement('span');
                    bountyCell.textContent = `${formatCompactCredits(entry.bountyEarned)} cr`;
                    bountyCell.style.cssText = 'text-align: right; white-space: nowrap;';

                    row.append(rankCell, nameCell, shipCell, ratingCell, bountyCell);
                    table.appendChild(row);
                });
            }
            dlg.upperWell.appendChild(table);
        } else {
            const columns = document.createElement('div');
            columns.style.cssText = 'display: grid; grid-template-columns: 1fr 1fr; gap: 12px; flex: 1;';

            const renderTeamColumn = (
                teamTitle: string,
                titleColor: string,
                roster: readonly ConquestHudPilotRow[],
            ) => {
                const panel = document.createElement('div');
                panel.style.cssText = 'display: flex; flex-direction: column; gap: 3px;';
                const colHead = document.createElement('div');
                colHead.textContent = teamTitle;
                colHead.style.cssText = `
                    font-size: 10px;
                    font-weight: 700;
                    letter-spacing: 0.05em;
                    color: ${titleColor};
                    padding-bottom: 4px;
                    border-bottom: 1px solid #262a32;
                `;
                panel.appendChild(colHead);

                if (roster.length === 0) {
                    const empty = document.createElement('div');
                    empty.textContent = 'No pilots deployed yet.';
                    empty.style.cssText = 'font-size: 10px; color: #8c8c94; padding: 6px 2px;';
                    panel.appendChild(empty);
                } else {
                    for (const p of roster.slice(0, 10)) {
                        const row = document.createElement('div');
                        row.dataset.scoreboardRow = p.isLocalPlayer ? 'self' : (p.isBot ? 'bot' : 'pilot');
                        row.style.cssText = `
                            display: grid;
                            grid-template-columns: 1.2fr 1fr auto;
                            gap: 6px;
                            padding: 3px 5px;
                            font-size: 10px;
                            background: ${p.isLocalPlayer ? '#1c180c' : '#090a0d'};
                            color: ${p.isLocalPlayer ? '#e8df7a' : '#d4d4d8'};
                            font-weight: ${p.isLocalPlayer ? '700' : '400'};
                        `;
                        const name = document.createElement('span');
                        name.textContent = p.name;
                        name.style.cssText = 'min-width: 0; white-space: nowrap; overflow: hidden; text-overflow: ellipsis;';
                        const aiBadge = createDebugAiBadge(p, debug);
                        if (aiBadge) name.appendChild(aiBadge);

                        const ship = document.createElement('span');
                        ship.textContent = p.shipClassName;
                        ship.style.cssText = `min-width: 0; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; color: ${p.isLocalPlayer ? '#e8df7a' : '#9ca3af'};`;

                        const stats = document.createElement('span');
                        stats.textContent = `${p.kills}K · ${p.captures}C`;
                        stats.style.cssText = `white-space: nowrap; color: ${p.isLocalPlayer ? '#e8df7a' : '#b8b8b8'};`;

                        row.append(name, ship, stats);
                        panel.appendChild(row);
                    }
                }
                return panel;
            };

            columns.append(
                renderTeamColumn(
                    `FEDERATION (${snapshot.federationScore})`,
                    CLASSIC_HUD_CSS.factionFed,
                    snapshot.federationRoster,
                ),
                renderTeamColumn(
                    `AURORAN EMPIRE (${snapshot.auroranScore})`,
                    CLASSIC_HUD_CSS.factionAur,
                    snapshot.auroranRoster,
                ),
            );
            dlg.upperWell.appendChild(columns);
        }

        // 2. Divider strip (600x27 pure #000000): player rank, kills + Combat Rating, Hull Insurance
        dlg.dividerStrip.replaceChildren();
        const selfSummary = document.createElement('span');
        const rankStr = snapshot.pilotRank !== undefined ? `Rank #${snapshot.pilotRank}` : 'Unranked';
        selfSummary.textContent = `${rankStr}  ·  ${snapshot.pilotKills} Kills (${snapshot.pilotCombatRating})  ·  Bounty ${formatCompactCredits(snapshot.pilotBounty)} cr`;
        selfSummary.style.color = '#e8df7a';

        const insuranceEl = document.createElement('span');
        insuranceEl.dataset.hullInsurance = snapshot.hullInsured ? 'insured' : 'uninsured';
        insuranceEl.textContent = snapshot.hullInsured ? 'HULL INSURED' : 'HULL UNINSURED';
        insuranceEl.style.cssText = `
            font-weight: 700;
            color: ${snapshot.hullInsured ? '#90d8a8' : '#e05858'};
        `;
        dlg.dividerStrip.append(selfSummary, insuranceEl);

        // 3. Lower-left CRT well (248x82): rebuild only when leader summary actually changes (zero <img> flicker)
        const leader = snapshot.leader;
        const leaderKey = leader
            ? `${leader.id}|${leader.name}|${leader.shipClassName}|${leader.combatRatingLabel}|${leader.targetPict ?? ''}|${snapshot.totalContenders}`
            : 'empty';
        if (leaderKey !== this.lastLeaderKey) {
            this.lastLeaderKey = leaderKey;
            dlg.lowerLeftWell.replaceChildren();
            if (leader) {
                if (leader.targetPict) {
                    const img = document.createElement('img');
                    img.alt = leader.shipClassName;
                    img.src = evnPictUrl(leader.targetPict);
                    img.style.cssText = 'width: 68px; height: 68px; object-fit: contain; flex-shrink: 0; background: #000000;';
                    img.addEventListener('error', () => {
                        img.style.display = 'none';
                    });
                    dlg.lowerLeftWell.appendChild(img);
                }
                const info = document.createElement('div');
                info.style.cssText = 'display: flex; flex-direction: column; gap: 2px; min-width: 0;';

                const lbl = document.createElement('div');
                lbl.textContent = 'ARENA LEADER (#1)';
                lbl.style.cssText = 'font-size: 9px; color: #8c8c94; letter-spacing: 0.05em;';

                const name = document.createElement('div');
                name.textContent = leader.name;
                name.style.cssText = 'font-size: 11px; font-weight: 700; color: #e8df7a; white-space: nowrap; overflow: hidden; text-overflow: ellipsis;';

                const ship = document.createElement('div');
                ship.textContent = `${leader.shipClassName} · ${leader.combatRatingLabel}`;
                ship.style.cssText = 'font-size: 9px; color: #d4d4d8; white-space: nowrap; overflow: hidden; text-overflow: ellipsis;';

                const pilots = document.createElement('div');
                pilots.textContent = `${snapshot.totalContenders} active pilots`;
                pilots.style.cssText = 'font-size: 9px; color: #8c8c94;';

                info.append(lbl, name, ship, pilots);
                dlg.lowerLeftWell.appendChild(info);
            } else {
                const emptyLeader = document.createElement('div');
                emptyLeader.textContent = 'Awaiting leaderboard data…';
                emptyLeader.style.cssText = 'font-size: 10px; color: #8c8c94;';
                dlg.lowerLeftWell.appendChild(emptyLeader);
            }
        }
    }

    dispose(): void {
        domModalManager.close(this.scoreboardModalId);
        if (this.keydownHandler) {
            window.removeEventListener('keydown', this.keydownHandler);
            this.keydownHandler = undefined;
        }
        this.hudActive = false;
        this.lastSnapshot = undefined;
        this.lastLeaderKey = '';
        this.scoreboardDialog?.root.remove();
        this.scoreboardDialog = undefined;
        this.victoryDialog?.root.remove();
        this.victoryDialog = undefined;
        this.root?.remove();
        this.root = undefined;
    }
}

export const ConquestHudResource = new Resource<ConquestHudController>('ConquestHudResource');

interface ConquestHudRuntimeMeta {
    lastScanAt: number;
    combatLadder?: readonly string[];
    combatLadderRequested: boolean;
}

const ConquestHudMetaResource =
    new Resource<ConquestHudRuntimeMeta>('ConquestHudMetaResource');

const ConquestHudToggleSystem = new System({
    name: 'ConquestHudToggle',
    events: [ToggleScoreboardEvent],
    args: [ToggleScoreboardEvent, ConquestHudResource, SingletonComponent] as const,
    step(_ev, hud) {
        hud.toggleScoreboard();
    },
});

const ConquestHudUpdateSystem = new System({
    name: 'ConquestHudUpdate',
    args: [
        SingletonComponent,
        GetWorld,
        ConquestHudResource,
        ConquestHudMetaResource,
        Entities,
        TimeResource,
        Optional(SystemIdResource),
        Optional(StatusBarResource),
        Optional(GameDataResource),
        Optional(LocalPilotIdResource),
        Optional(CommStatusBarResource),
    ] as const,
    step(
        _singleton,
        world,
        hud,
        meta,
        entities,
        time,
        systemId,
        statusBar,
        gameData,
        localPilotId,
        commBar,
    ) {
        if (hasOpenPixiModal(world)) {
            hud.hide();
            commBar?.setBroadcast('arena_alert', undefined);
            commBar?.setBroadcast('arena_capture', undefined);
            meta.lastScanAt = -Infinity;
            return;
        }
        if (time.time - meta.lastScanAt >= 0 && time.time - meta.lastScanAt < 100) {
            return;
        }
        meta.lastScanAt = time.time;

        if (!meta.combatLadderRequested && gameData?.data.StringList) {
            meta.combatLadderRequested = true;
            void gameData.data.StringList.get('nova:138')
                .then((list) => {
                    if (list?.strings?.length > 0) {
                        meta.combatLadder = list.strings;
                    }
                })
                .catch(() => {});
        }

        const worldState = findConquestWorldState(entities);
        if (!worldState) {
            hud.hide();
            commBar?.setBroadcast('arena_alert', undefined);
            commBar?.setBroadcast('arena_capture', undefined);
            return;
        }

        let playerState: PlayerState | undefined;
        let shipId: string | undefined;
        let outfits: OutfitsState | undefined;
        let playerOwner: string | undefined;
        const pilotShips = new Map<string, PilotShipResolution>();

        for (const entity of entities.values()) {
            const shipData = entity.components.get(ShipDataComponent);
            const bot = entity.components.get(ConquestBotComponent);
            const pState = entity.components.get(PlayerStateComponent);
            const mp = entity.components.get(MultiplayerData);

            if (shipData) {
                const res: PilotShipResolution = {
                    shipName: shipData.name,
                    targetPict: shipData.targetPict,
                };
                if (bot) {
                    if (bot.botId) {
                        pilotShips.set(bot.botId, res);
                    }
                    if (bot.callsign) {
                        pilotShips.set(`name:${bot.callsign.trim().toLowerCase()}`, res);
                    }
                } else if (pState) {
                    if (mp?.owner && mp.owner !== 'server') {
                        pilotShips.set(mp.owner, res);
                    }
                    if (pState.pilotName) {
                        pilotShips.set(`name:${pState.pilotName.trim().toLowerCase()}`, res);
                    }
                }
            }

            if (entity.components.has(PlayerShipSelector)) {
                playerState = pState;
                shipId = entity.components.get(ShipComponent)?.id;
                outfits = entity.components.get(OutfitsStateComponent);
                playerOwner = mp?.owner;
                if (shipData && localPilotId) {
                    pilotShips.set(localPilotId, {
                        shipName: shipData.name,
                        targetPict: shipData.targetPict,
                    });
                }
            }
        }
        const hullInsured = Boolean(
            outfits
            && gameData
            && findEscapePodOutfit(outfits, id => gameData.data.Outfit.getCached(id)),
        );
        const snapshot = formatConquestHudSnapshot({
            worldState,
            playerState,
            currentSystemId: systemId ?? playerState?.currentSystem,
            shipId,
            localPilotId: localPilotId ?? (playerOwner && playerOwner !== 'server' ? playerOwner : undefined),
            hullInsured,
            now: time.time,
            pilotShips,
            combatLadder: meta.combatLadder,
            gameData,
        });

        // Route Arena alerts and sector capture progress into the unified bottom comm line
        commBar?.setBroadcast('arena_alert', snapshot.alertText, COMM_COLOR_WARNING, 2);
        commBar?.setBroadcast(
            'arena_capture',
            snapshot.activeCapture?.statusText,
            COMM_COLOR_BROADCAST,
            1,
        );

        hud.update(snapshot, statusBar?.width ?? 0, time.time);
    },
});

export const ConquestHudPlugin: Plugin = {
    name: 'ConquestHudPlugin',
    build(world: World) {
        const hud = new ConquestHudController({
            onOpenRoster: () => {
                world.emitNow(OpenPilotDirectoryEvent, undefined);
            },
            isBlocked: () => hasOpenPixiModal(world),
        });
        world.resources.set(ConquestHudResource, hud);
        world.resources.set(ConquestHudMetaResource, {
            lastScanAt: -Infinity,
            combatLadderRequested: false,
        });
        world.addSystem(ConquestHudToggleSystem);
        world.addSystem(ConquestHudUpdateSystem);
    },
    remove(world: World) {
        world.removeSystem(ConquestHudToggleSystem);
        world.removeSystem(ConquestHudUpdateSystem);
        world.resources.get(CommStatusBarResource)?.setBroadcast('arena_alert', undefined);
        world.resources.get(CommStatusBarResource)?.setBroadcast('arena_capture', undefined);
        world.resources.get(ConquestHudResource)?.dispose();
        world.resources.delete(ConquestHudResource);
        world.resources.delete(ConquestHudMetaResource);
    },
};
