import { Entities, GetWorld } from 'nova_ecs/arg_types';
import { Optional } from 'nova_ecs/optional';
import { Plugin } from 'nova_ecs/plugin';
import { MultiplayerData } from 'nova_ecs/plugins/multiplayer_plugin';
import { TimeResource } from 'nova_ecs/plugins/time_plugin';
import { Resource } from 'nova_ecs/resource';
import { System } from 'nova_ecs/system';
import { SingletonComponent } from 'nova_ecs/world';
import {
    CONQUEST_SYSTEM_LABELS,
    ConquestFaction,
    ConquestSectorOwner,
    conquestFactionFromGovt,
    estimateHullCombatTier,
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
import { OutfitsState, OutfitsStateComponent } from '../nova_plugin/outfit_plugin';
import { PlayerShipSelector } from '../nova_plugin/player_ship_plugin';
import {
    LocalPilotIdResource,
    PlayerState,
    PlayerStateComponent,
} from '../nova_plugin/player_state';
import { ShipComponent } from '../nova_plugin/ship_plugin';
import { SystemIdResource } from '../nova_plugin/system_id_resource';
import { domModalManager, isTextEntryTarget } from '../ui/dom_modal_manager';
import { CLASSIC_HUD_CSS } from './classic_hud_theme';
import { isSpaceportOpen } from './spaceport_plugin';
import { MegaSystemMapResource, StarmapResource } from './starmap_plugin';
import { StatusBarResource } from './status_bar';

export const CONQUEST_SCOREBOARD_KEY = 'F2';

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
    pilotCredits: number;
    pilotBounty: number;
    pilotCargoUsed: number;
    pilotCargoCapacity: number;
    hullInsured: boolean;
    currentSystemLabel: string;
    activeContractText?: string;
    alertText?: string;
    victoryBanner?: ConquestHudVictoryBanner;
    federationRoster: readonly ConquestPilotStat[];
    auroranRoster: readonly ConquestPilotStat[];
    ffaLeaderboard: readonly ConquestPilotStat[];
}

const ALERT_VISIBLE_MS = 7_500;
const HUD_REFRESH_INTERVAL_MS = 100;

function formatCompactCredits(amount: number): string {
    const rounded = Math.max(0, Math.round(amount));
    if (rounded >= 1_000_000) {
        return `${(rounded / 1_000_000).toFixed(1)}M`;
    }
    if (rounded >= 1_000) {
        return `${Math.round(rounded / 1_000)}k`;
    }
    return String(rounded);
}

function createAiModelBadge(entry: ConquestPilotStat): HTMLSpanElement | undefined {
    if (!entry.isBot) return undefined;
    if (entry.aiModel !== 'unified' && entry.aiModel !== 'v4' && entry.aiModel !== 'v3') {
        return undefined;
    }
    const badge = document.createElement('span');
    badge.dataset.aiBadge = entry.aiModel;
    if (entry.aiModel === 'unified') {
        badge.textContent = 'RL-UNI';
        badge.style.cssText = 'display:inline-block;margin-left:4px;padding:0 4px;border-radius:2px;font-size:8px;font-weight:800;letter-spacing:0.03em;color:#fdf4ff;background:#a21caf;border:1px solid #e879f9;vertical-align:middle;';
    } else if (entry.aiModel === 'v4') {
        badge.textContent = 'RL-v4';
        badge.style.cssText = `display:inline-block;margin-left:4px;padding:0 4px;border-radius:2px;font-size:8px;font-weight:700;letter-spacing:0.03em;color:${CLASSIC_HUD_CSS.accentSilver};background:${CLASSIC_HUD_CSS.bgButtonActive};border:1px solid ${CLASSIC_HUD_CSS.border};vertical-align:middle;`;
    } else {
        badge.textContent = 'RL-v3';
        badge.style.cssText = `display:inline-block;margin-left:4px;padding:0 4px;border-radius:2px;font-size:8px;font-weight:700;letter-spacing:0.03em;color:${CLASSIC_HUD_CSS.accentGold};background:${CLASSIC_HUD_CSS.bgButton};border:1px solid ${CLASSIC_HUD_CSS.border};vertical-align:middle;`;
    }
    return badge;
}

export function conquestOwnerColor(owner: ConquestSectorOwner): string {
    if (owner === 'federation') return '#3b82f6';
    if (owner === 'auroran') return '#ef4444';
    return '#f59e0b';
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
}): ConquestHudSnapshot {
    const { worldState, playerState, currentSystemId, shipId, localPilotId, hullInsured, now } = params;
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

    const allTopPilots = worldState?.topPilots ?? [];
    const federationRoster = allTopPilots.filter(p => p.faction === 'federation');
    const auroranRoster = allTopPilots.filter(p => p.faction === 'auroran');
    const selfLeaderboardEntry = (localPilotId
        ? allTopPilots.find(p => !p.isBot && p.id === localPilotId)
        : undefined)
        ?? (!localPilotId && playerState?.pilotName
            ? allTopPilots.find(p => !p.isBot && p.name === playerState.pilotName)
            : undefined);
    const pilotCargoUsed = (playerState?.holds ?? []).reduce(
        (sum, hold) => sum + Math.max(0, hold.tons),
        0,
    );
    const pilotCargoCapacity = Math.max(0, Math.round(playerState?.cargoCapacity ?? 0));
    const currentSystemLabel = (currentSystemId && CONQUEST_SYSTEM_LABELS[currentSystemId])
        ?? currentSector?.name
        ?? 'Sol';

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
        pilotKills: playerState?.kills ?? 0,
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
        ffaLeaderboard: allTopPilots,
    };
}

export class ConquestHudController {
    private root?: HTMLDivElement;
    private warBarEl?: HTMLDivElement;
    private pilotStripEl?: HTMLDivElement;
    private captureEl?: HTMLDivElement;
    private alertEl?: HTMLDivElement;
    private victoryEl?: HTMLDivElement;
    private scoreboardEl?: HTMLDivElement;
    private scoreboardOpen = false;
    private pointerPressedInside = false;
    private lastRenderKey = '';
    private lastRenderAt = -Infinity;
    private keydownHandler?: (event: KeyboardEvent) => void;
    private pointerResetHandler?: () => void;

    constructor() {
        if (typeof document === 'undefined') {
            return;
        }
        this.mount();
    }

    private mount(): void {
        const root = document.createElement('div');
        root.dataset.conquestHud = '';
        root.style.cssText = `
            position: fixed; top: 8px; left: 0; right: 200px;
            z-index: 420; pointer-events: none;
            display: none; flex-direction: column; align-items: center; gap: 5px;
            font-family: Geneva, -apple-system, BlinkMacSystemFont, 'Segoe UI', sans-serif;
            color: #eef2ff; user-select: none;
        `;

        const warBar = document.createElement('div');
        warBar.style.cssText = `
            display: flex; align-items: center; gap: 10px;
            padding: 5px 12px; border-radius: 6px;
            background: rgba(8, 8, 10, 0.88);
            border: 1px solid #444a54;
            font-size: 11px;
        `;

        const pilotStrip = document.createElement('div');
        pilotStrip.style.cssText = `
            display: flex; align-items: center; gap: 10px;
            padding: 3px 10px; border-radius: 2px;
            background: rgba(8, 8, 10, 0.78);
            border: 1px solid #333840;
            font-size: 10px; color: #b8b8b8;
        `;

        const captureBar = document.createElement('div');
        captureBar.style.cssText = `
            display: none; flex-direction: column; align-items: center; gap: 3px;
            min-width: 240px; padding: 4px 10px; border-radius: 2px;
            background: rgba(8, 8, 10, 0.86);
            border: 1px solid #525864;
            font-size: 10px;
        `;

        const alertBanner = document.createElement('div');
        alertBanner.style.cssText = `
            display: none; padding: 4px 12px; border-radius: 2px;
            background: rgba(8, 8, 10, 0.90);
            border: 1px solid #525864;
            color: #e8df7a; font-size: 11px; font-weight: 600;
        `;

        const victoryOverlay = document.createElement('div');
        victoryOverlay.style.cssText = `
            position: fixed; top: 96px; left: 50%; transform: translateX(-50%);
            display: none; flex-direction: column; align-items: center; gap: 8px;
            min-width: 340px; max-width: 480px; padding: 14px 20px; border-radius: 2px;
            background: rgba(8, 8, 10, 0.94);
            border: 1px solid #6b7280;
            pointer-events: none; text-align: center;
        `;

        const scoreboard = document.createElement('div');
        scoreboard.dataset.conquestScoreboard = '';
        scoreboard.style.cssText = `
            position: fixed; top: 106px; left: 50%; transform: translateX(-50%);
            display: none; flex-direction: column; gap: 10px;
            width: 560px; max-width: 90vw; padding: 12px 14px; border-radius: 2px;
            background: ${CLASSIC_HUD_CSS.bgPanel};
            border: 1px solid ${CLASSIC_HUD_CSS.border};
            font-family: ${CLASSIC_HUD_CSS.fontFamily};
            color: ${CLASSIC_HUD_CSS.textPrimary};
            user-select: none;
            pointer-events: auto;
        `;

        root.append(warBar, pilotStrip, captureBar, alertBanner, victoryOverlay);
        document.body.appendChild(root);
        document.body.appendChild(scoreboard);

        this.root = root;
        this.warBarEl = warBar;
        this.pilotStripEl = pilotStrip;
        this.captureEl = captureBar;
        this.alertEl = alertBanner;
        this.victoryEl = victoryOverlay;
        this.scoreboardEl = scoreboard;

        this.keydownHandler = (event: KeyboardEvent) => {
            const hudVisible = Boolean(this.root && this.root.style.display !== 'none');
            const otherModalOpen = domModalManager.hasOpenModal()
                && !(this.scoreboardOpen && domModalManager.top()?.id === this.scoreboardModalId);
            if (!shouldToggleConquestScoreboard(
                event,
                hudVisible,
                document.activeElement,
                otherModalOpen,
            )) {
                return;
            }
            event.preventDefault();
            this.setScoreboardOpen(!this.scoreboardOpen);
        };
        window.addEventListener('keydown', this.keydownHandler);

        const onButtonPointerDown = (e: Event) => {
            if ((e as PointerEvent).button !== 0) {
                return;
            }
            const target = e.target as HTMLElement | null;
            if (target?.closest?.('button')) {
                this.pointerPressedInside = true;
            }
        };
        root.addEventListener('pointerdown', onButtonPointerDown);
        scoreboard.addEventListener('pointerdown', onButtonPointerDown);
        this.pointerResetHandler = () => {
            this.pointerPressedInside = false;
        };
        window.addEventListener('pointerup', this.pointerResetHandler, true);
        window.addEventListener('pointercancel', this.pointerResetHandler, true);
        window.addEventListener('contextmenu', this.pointerResetHandler, true);
        window.addEventListener('blur', this.pointerResetHandler);
    }

    private readonly scoreboardModalId = 'nova-conquest-scoreboard';

    private setScoreboardOpen(open: boolean): void {
        if (this.scoreboardOpen === open) {
            return;
        }
        this.scoreboardOpen = open;
        this.lastRenderKey = '';
        if (open) {
            domModalManager.open({
                id: this.scoreboardModalId,
                element: this.scoreboardEl,
                blockFlightKeys: false,
                trapFocus: false,
                onEscape: () => {
                    this.setScoreboardOpen(false);
                },
            });
        } else {
            domModalManager.close(this.scoreboardModalId);
            if (this.scoreboardEl) {
                this.scoreboardEl.style.display = 'none';
            }
        }
    }

    hide(): void {
        this.pointerPressedInside = false;
        if (this.root && this.root.style.display !== 'none') {
            this.root.style.display = 'none';
        }
        this.setScoreboardOpen(false);
    }

    update(snapshot: ConquestHudSnapshot, statusBarWidth: number, now: number): void {
        if (!this.root || !this.warBarEl || !this.pilotStripEl || !this.captureEl
            || !this.alertEl || !this.victoryEl || !this.scoreboardEl) {
            return;
        }
        if (!snapshot.visible) {
            this.hide();
            return;
        }
        if (this.pointerPressedInside) {
            return;
        }
        if (now >= this.lastRenderAt && now - this.lastRenderAt < HUD_REFRESH_INTERVAL_MS && this.lastRenderKey !== '') {
            return;
        }
        this.lastRenderAt = now;
        this.root.style.right = `${Math.max(0, Math.round(statusBarWidth))}px`;
        this.root.style.display = 'flex';
        this.root.dataset.arenaRuleset = snapshot.ruleset;

        const renderKey = JSON.stringify({
            snapshot,
            scoreboardOpen: this.scoreboardOpen,
        });
        if (renderKey === this.lastRenderKey) {
            return;
        }
        this.lastRenderKey = renderKey;

        this.renderWarBar(snapshot);
        this.renderPilotStrip(snapshot);
        this.renderCaptureBar(snapshot);
        this.renderAlert(snapshot);
        this.renderVictoryBanner(snapshot);
        this.renderScoreboard(snapshot);
    }

    private renderWarBar(snapshot: ConquestHudSnapshot): void {
        const el = this.warBarEl!;
        el.replaceChildren();

        if (isFfaRuleset(snapshot.ruleset)) {
            const badge = document.createElement('span');
            badge.dataset.ffaRoundBadge = '';
            badge.textContent = snapshot.ruleset === 'ffa_mega'
                ? `FFA MEGA-SYSTEM · ROUND #${snapshot.matchNumber}`
                : `FFA ARENA · ROUND #${snapshot.matchNumber}`;
            badge.style.cssText = `
                color: #ffffff; font-weight: 700; letter-spacing: 0.04em; font-size: 10px;
            `;
            el.appendChild(badge);

            const leadersWrap = document.createElement('div');
            leadersWrap.dataset.ffaTopLeaders = '';
            leadersWrap.style.cssText = 'display: flex; align-items: center; gap: 8px; font-size: 10px; color: #b8b8b8;';
            const topThree = snapshot.ffaLeaderboard.slice(0, 3);
            if (topThree.length === 0) {
                const empty = document.createElement('span');
                empty.textContent = 'Arena warming up…';
                empty.style.cssText = 'color: #8c8c94;';
                leadersWrap.appendChild(empty);
            } else {
                topThree.forEach((entry, index) => {
                    const chip = document.createElement('span');
                    const prefix = entry.isBot ? '' : '[P] ';
                    chip.textContent = `#${index + 1} ${prefix}${entry.name} [T${entry.tier + 1}] · ${entry.kills}K`;
                    chip.style.cssText = `
                        color: ${index === 0 ? '#e8df7a' : entry.isBot ? '#b8b8b8' : '#ffffff'};
                        font-weight: ${index === 0 || !entry.isBot ? '700' : '500'};
                    `;
                    const aiBadge = createAiModelBadge(entry);
                    if (aiBadge) chip.appendChild(aiBadge);
                    leadersWrap.appendChild(chip);
                });
            }
            el.appendChild(leadersWrap);

            const toggleBtn = document.createElement('button');
            toggleBtn.type = 'button';
            toggleBtn.dataset.ffaLeaderboardToggle = '';
            toggleBtn.textContent = this.scoreboardOpen
                ? `Hide Leaderboard [${CONQUEST_SCOREBOARD_KEY}]`
                : `Leaderboard [${CONQUEST_SCOREBOARD_KEY}]`;
            toggleBtn.style.cssText = `
                pointer-events: auto; cursor: pointer;
                padding: 2px 7px; border-radius: 2px;
                background: #14161a; color: #e2e4e8;
                border: 1px solid #4b525c;
                font: inherit; font-size: 9px; font-weight: 600;
            `;
            toggleBtn.addEventListener('click', () => {
                this.pointerPressedInside = false;
                toggleBtn.blur();
                this.setScoreboardOpen(!this.scoreboardOpen);
            });
            el.appendChild(toggleBtn);
            return;
        }

        const fedBox = document.createElement('div');
        fedBox.style.cssText = 'display: flex; align-items: center; gap: 6px;';
        const fedLabel = document.createElement('span');
        fedLabel.textContent = `FED ${snapshot.federationScore}`;
        fedLabel.style.cssText = 'color: #60a5fa; font-weight: 700; min-width: 58px; text-align: right;';
        const fedTrack = document.createElement('div');
        fedTrack.style.cssText = 'width: 72px; height: 6px; border-radius: 3px; background: rgba(59,130,246,0.2); overflow: hidden;';
        const fedFill = document.createElement('div');
        fedFill.style.cssText = `width: ${snapshot.federationPercent}%; height: 100%; background: #3b82f6;`;
        fedTrack.appendChild(fedFill);
        fedBox.append(fedLabel, fedTrack);

        const pipsRow = document.createElement('div');
        pipsRow.style.cssText = 'display: flex; align-items: center; gap: 6px; padding: 0 4px;';
        snapshot.sectors.forEach((sector, idx) => {
            if (idx > 0) {
                const link = document.createElement('span');
                link.textContent = '—';
                link.style.cssText = 'color: #64748b; font-size: 10px;';
                pipsRow.appendChild(link);
            }
            const pip = document.createElement('span');
            pip.textContent = sector.label.toUpperCase();
            pip.title = `${sector.label}: ${sector.owner} (${Math.abs(sector.captureProgress)}%)`;
            pip.style.cssText = `
                padding: 2px 7px; border-radius: 999px; font-size: 9px; font-weight: 700;
                letter-spacing: 0.05em;
                background: ${sector.color}33;
                color: #f8fafc;
                border: ${sector.isCurrent ? '2px solid #ffffff' : `1px solid ${sector.color}`};
                box-shadow: ${sector.contested ? '0 0 8px #facc15' : 'none'};
            `;
            pipsRow.appendChild(pip);
        });

        const aurBox = document.createElement('div');
        aurBox.style.cssText = 'display: flex; align-items: center; gap: 6px;';
        const aurTrack = document.createElement('div');
        aurTrack.style.cssText = 'width: 72px; height: 6px; border-radius: 3px; background: rgba(239,68,68,0.2); overflow: hidden;';
        const aurFill = document.createElement('div');
        aurFill.style.cssText = `width: ${snapshot.auroranPercent}%; height: 100%; background: #ef4444; margin-left: auto;`;
        aurTrack.appendChild(aurFill);
        const aurLabel = document.createElement('span');
        aurLabel.textContent = `${snapshot.auroranScore} AUR`;
        aurLabel.style.cssText = 'color: #f87171; font-weight: 700; min-width: 58px; text-align: left;';
        aurBox.append(aurTrack, aurLabel);

        el.append(fedBox, pipsRow, aurBox);
    }

    private renderPilotStrip(snapshot: ConquestHudSnapshot): void {
        const el = this.pilotStripEl!;
        el.replaceChildren();

        if (isFfaRuleset(snapshot.ruleset)) {
            const systemTag = document.createElement('span');
            systemTag.textContent = snapshot.ruleset === 'ffa_mega'
                ? 'SOL MEGA-SYSTEM'
                : snapshot.currentSystemLabel.toUpperCase();
            systemTag.style.cssText = 'font-weight: 700; color: #ffffff;';

            const stats = document.createElement('span');
            stats.textContent = `T${snapshot.pilotTier} · ${snapshot.pilotKills} Kills · Bounty ${formatCompactCredits(snapshot.pilotBounty)} cr · Cargo ${snapshot.pilotCargoUsed}/${snapshot.pilotCargoCapacity}t`;

            const insurance = document.createElement('span');
            insurance.dataset.hullInsurance = snapshot.hullInsured ? 'insured' : 'uninsured';
            insurance.textContent = snapshot.hullInsured ? 'HULL INSURED' : 'UNINSURED';
            insurance.style.cssText = `
                font-weight: 700; font-size: 9px;
                color: ${snapshot.hullInsured ? '#b8b8b8' : '#e06060'};
            `;

            el.append(systemTag, stats, insurance);
            return;
        }

        const factionBadge = document.createElement('span');
        factionBadge.textContent = snapshot.playerFaction === 'federation' ? 'FEDERATION' : 'AURORAN';
        factionBadge.style.cssText = `
            font-weight: 700; color: ${snapshot.playerFaction === 'federation' ? '#60a5fa' : '#f87171'};
        `;

        const stats = document.createElement('span');
        stats.textContent = `Tier ${snapshot.pilotTier}  •  Kills: ${snapshot.pilotKills}  •  Match #${snapshot.matchNumber}`;
        el.append(factionBadge, stats);

        if (snapshot.activeContractText) {
            const contract = document.createElement('span');
            contract.textContent = `•  ${snapshot.activeContractText}`;
            contract.style.cssText = 'color: #fde047; font-weight: 600;';
            el.appendChild(contract);
        }

        const toggleBtn = document.createElement('button');
        toggleBtn.type = 'button';
        toggleBtn.textContent = this.scoreboardOpen
            ? `Hide Scores [${CONQUEST_SCOREBOARD_KEY}]`
            : `Scores [${CONQUEST_SCOREBOARD_KEY}]`;
        toggleBtn.style.cssText = `
            pointer-events: auto; cursor: pointer;
            padding: 1px 6px; border-radius: 3px;
            background: rgba(30, 41, 59, 0.9); color: #e2e8f0;
            border: 1px solid rgba(148, 163, 184, 0.35);
            font: inherit; font-size: 9px;
        `;
        toggleBtn.addEventListener('click', () => {
            this.pointerPressedInside = false;
            toggleBtn.blur();
            this.setScoreboardOpen(!this.scoreboardOpen);
        });
        el.appendChild(toggleBtn);
    }

    private renderCaptureBar(snapshot: ConquestHudSnapshot): void {
        const el = this.captureEl!;
        const cap = snapshot.activeCapture;
        if (!cap) {
            el.style.display = 'none';
            return;
        }
        el.style.display = 'flex';
        el.replaceChildren();

        const label = document.createElement('div');
        label.textContent = cap.statusText;
        label.style.cssText = 'font-weight: 700; letter-spacing: 0.04em; color: #fef08a;';

        const track = document.createElement('div');
        track.style.cssText = `
            position: relative; width: 220px; height: 7px; border-radius: 4px;
            background: rgba(148, 163, 184, 0.25); overflow: hidden;
        `;
        const fill = document.createElement('div');
        const fillColor = cap.progress >= 0 ? '#3b82f6' : '#ef4444';
        fill.style.cssText = `
            width: ${cap.absPercent}%; height: 100%; background: ${fillColor};
            transition: width 120ms linear;
        `;
        track.appendChild(fill);
        el.append(label, track);
    }

    private renderAlert(snapshot: ConquestHudSnapshot): void {
        const el = this.alertEl!;
        if (!snapshot.alertText) {
            el.style.display = 'none';
            return;
        }
        el.style.display = 'block';
        el.textContent = snapshot.alertText;
    }

    private renderVictoryBanner(snapshot: ConquestHudSnapshot): void {
        const el = this.victoryEl!;
        const banner = snapshot.victoryBanner;
        if (!banner) {
            el.style.display = 'none';
            return;
        }
        el.style.display = 'flex';
        el.style.borderColor = banner.isPlayerVictory ? '#9ca3af' : '#c84848';
        el.replaceChildren();

        const title = document.createElement('div');
        title.textContent = banner.title;
        title.style.cssText = `
            font-size: 22px; font-weight: 700; letter-spacing: 0.12em;
            color: ${banner.isPlayerVictory ? '#ffffff' : '#e06060'};
        `;
        const reason = document.createElement('div');
        reason.textContent = banner.reason;
        reason.style.cssText = 'font-size: 12px; color: #d4d4d8;';

        const scoreLine = document.createElement('div');
        scoreLine.textContent = `Federation ${banner.federationScore} — ${banner.auroranScore} Auroran Empire`;
        scoreLine.style.cssText = 'font-size: 11px; color: #b8b8b8;';

        const countdown = document.createElement('div');
        countdown.textContent = `Next match launching in ${banner.resetInSec}s…`;
        countdown.style.cssText = 'font-size: 11px; color: #e8df7a; font-weight: 600;';

        el.append(title, reason, scoreLine, countdown);
    }

    private renderScoreboard(snapshot: ConquestHudSnapshot): void {
        const el = this.scoreboardEl!;
        if (!this.scoreboardOpen) {
            el.style.display = 'none';
            return;
        }
        el.style.display = 'flex';
        el.replaceChildren();

        const header = document.createElement('div');
        header.style.cssText = 'display: flex; justify-content: space-between; align-items: center; font-size: 12px; font-weight: 700;';
        const title = document.createElement('span');
        title.textContent = snapshot.ruleset === 'ffa_mega'
            ? `FFA MEGA-SYSTEM LEADERBOARD — ROUND #${snapshot.matchNumber}`
            : snapshot.ruleset === 'ffa'
                ? `FFA ARENA LEADERBOARD — ROUND #${snapshot.matchNumber}`
                : `GALACTIC CONQUEST — MATCH #${snapshot.matchNumber} (TARGET ${snapshot.targetScore})`;
        const closeBtn = document.createElement('button');
        closeBtn.type = 'button';
        closeBtn.textContent = 'Close';
        closeBtn.style.cssText = 'cursor: pointer; padding: 2px 8px; background: #14161a; color: #e2e4e8; border: 1px solid #4b525c; border-radius: 2px; font-size: 10px;';
        closeBtn.addEventListener('click', () => {
            this.pointerPressedInside = false;
            closeBtn.blur();
            this.setScoreboardOpen(false);
        });
        header.append(title, closeBtn);

        if (isFfaRuleset(snapshot.ruleset)) {
            const table = document.createElement('div');
            table.style.cssText = 'display: flex; flex-direction: column; gap: 3px; font-size: 10px;';

            const headRow = document.createElement('div');
            headRow.style.cssText = `
                display: grid; grid-template-columns: 28px 1.6fr 48px 48px 88px 72px;
                gap: 6px; padding: 3px 6px; color: #94a3b8; font-weight: 700;
                border-bottom: 1px solid rgba(148, 163, 184, 0.25);
            `;
            for (const col of ['#', 'Pilot / Bot', 'Tier', 'Kills', 'Bounty', 'System']) {
                const cell = document.createElement('span');
                cell.textContent = col;
                headRow.appendChild(cell);
            }
            table.appendChild(headRow);

            if (snapshot.ffaLeaderboard.length === 0) {
                const empty = document.createElement('div');
                empty.textContent = 'No contenders deployed yet.';
                empty.style.cssText = 'color: #64748b; padding: 6px;';
                table.appendChild(empty);
            } else {
                snapshot.ffaLeaderboard.slice(0, 12).forEach((entry, idx) => {
                    const row = document.createElement('div');
                    row.style.cssText = `
                        display: grid; grid-template-columns: 28px 1.6fr 48px 48px 88px 72px;
                        gap: 6px; padding: 3px 6px; border-radius: 2px;
                        background: ${entry.isBot ? 'rgba(18, 20, 24, 0.7)' : 'rgba(38, 42, 50, 0.85)'};
                        color: ${entry.isBot ? '#c8ccd2' : '#ffffff'};
                    `;
                    const sysName = CONQUEST_SYSTEM_LABELS[entry.systemId] ?? entry.systemId;
                    const nameCell = document.createElement('span');
                    nameCell.textContent = `${entry.isBot ? '' : '[P] '}${entry.name}`;
                    const aiBadge = createAiModelBadge(entry);
                    if (aiBadge) nameCell.appendChild(aiBadge);

                    const rankCell = document.createElement('span');
                    rankCell.textContent = `#${idx + 1}`;
                    row.append(rankCell, nameCell);
                    for (const text of [
                        `T${entry.tier + 1}`,
                        String(entry.kills),
                        `${formatCompactCredits(entry.bountyEarned)} cr`,
                        sysName,
                    ]) {
                        const cell = document.createElement('span');
                        cell.textContent = text;
                        row.appendChild(cell);
                    }
                    table.appendChild(row);
                });
            }
            el.append(header, table);
            return;
        }

        const columns = document.createElement('div');
        columns.style.cssText = 'display: grid; grid-template-columns: 1fr 1fr; gap: 12px;';

        const renderTeamTable = (teamTitle: string, color: string, roster: readonly ConquestPilotStat[]) => {
            const panel = document.createElement('div');
            const heading = document.createElement('div');
            heading.textContent = teamTitle;
            heading.style.cssText = `font-size: 11px; font-weight: 700; color: ${color}; margin-bottom: 4px;`;
            panel.appendChild(heading);

            const table = document.createElement('div');
            table.style.cssText = 'display: flex; flex-direction: column; gap: 3px; font-size: 10px;';
            if (roster.length === 0) {
                const empty = document.createElement('div');
                empty.textContent = 'No pilots deployed yet.';
                empty.style.cssText = 'color: #64748b;';
                table.appendChild(empty);
            } else {
                for (const p of roster.slice(0, 6)) {
                    const row = document.createElement('div');
                    row.style.cssText = 'display: flex; justify-content: space-between; padding: 2px 6px; border-radius: 3px; background: rgba(15,23,42,0.7);';
                    const name = document.createElement('span');
                    name.textContent = `${p.isBot ? '' : '[P] '}${p.name} [T${p.tier + 1}]`;
                    const stats = document.createElement('span');
                    stats.textContent = `${p.kills}K · ${p.captures}C`;
                    stats.style.cssText = 'color: #cbd5e1;';
                    row.append(name, stats);
                    table.appendChild(row);
                }
            }
            panel.appendChild(table);
            return panel;
        };

        columns.append(
            renderTeamTable(`FEDERATION (${snapshot.federationScore})`, '#60a5fa', snapshot.federationRoster),
            renderTeamTable(`AURORAN EMPIRE (${snapshot.auroranScore})`, '#f87171', snapshot.auroranRoster),
        );
        el.append(header, columns);
    }

    dispose(): void {
        domModalManager.close(this.scoreboardModalId);
        if (this.keydownHandler) {
            window.removeEventListener('keydown', this.keydownHandler);
            this.keydownHandler = undefined;
        }
        if (this.pointerResetHandler) {
            window.removeEventListener('pointerup', this.pointerResetHandler, true);
            window.removeEventListener('pointercancel', this.pointerResetHandler, true);
            window.removeEventListener('contextmenu', this.pointerResetHandler, true);
            window.removeEventListener('blur', this.pointerResetHandler);
            this.pointerResetHandler = undefined;
        }
        this.pointerPressedInside = false;
        this.scoreboardEl?.remove();
        this.scoreboardEl = undefined;
        this.root?.remove();
        this.root = undefined;
    }
}

const ConquestHudResource = new Resource<ConquestHudController>('ConquestHudResource');

const lastConquestHudScanAt = new WeakMap<ConquestHudController, number>();

const ConquestHudUpdateSystem = new System({
    name: 'ConquestHudUpdate',
    args: [
        SingletonComponent,
        GetWorld,
        ConquestHudResource,
        Entities,
        TimeResource,
        Optional(SystemIdResource),
        Optional(StatusBarResource),
        Optional(GameDataResource),
        Optional(LocalPilotIdResource),
        Optional(StarmapResource),
        Optional(MegaSystemMapResource),
    ] as const,
    step(_singleton, world, hud, entities, time, systemId, statusBar, gameData, localPilotId, starmap, megaMap) {
        if (isSpaceportOpen(world) || starmap?.container.visible || megaMap?.visible) {
            hud.hide();
            lastConquestHudScanAt.delete(hud);
            return;
        }
        const lastScan = lastConquestHudScanAt.get(hud) ?? -Infinity;
        if (time.time - lastScan >= 0 && time.time - lastScan < 100) {
            return;
        }
        lastConquestHudScanAt.set(hud, time.time);

        const worldState = findConquestWorldState(entities);
        if (!worldState) {
            hud.hide();
            return;
        }

        let playerState: PlayerState | undefined;
        let shipId: string | undefined;
        let outfits: OutfitsState | undefined;
        let playerOwner: string | undefined;
        for (const entity of entities.values()) {
            if (entity.components.has(PlayerShipSelector)) {
                playerState = entity.components.get(PlayerStateComponent);
                shipId = entity.components.get(ShipComponent)?.id;
                outfits = entity.components.get(OutfitsStateComponent);
                playerOwner = entity.components.get(MultiplayerData)?.owner;
                break;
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
        });
        hud.update(snapshot, statusBar?.width ?? 0, time.time);
    },
});

export const ConquestHudPlugin: Plugin = {
    name: 'ConquestHudPlugin',
    build(world) {
        const hud = new ConquestHudController();
        world.resources.set(ConquestHudResource, hud);
        world.addSystem(ConquestHudUpdateSystem);
    },
    remove(world) {
        world.removeSystem(ConquestHudUpdateSystem);
        world.resources.get(ConquestHudResource)?.dispose();
        world.resources.delete(ConquestHudResource);
    },
};
