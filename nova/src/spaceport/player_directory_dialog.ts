import { GameDataInterface } from 'novadatainterface/GameDataInterface';
import { Entity } from 'nova_ecs/entity';
import {
    broadcastChat,
    Comms as MultiplayerComms,
} from 'nova_ecs/plugins/multiplayer_plugin';
import { World } from 'nova_ecs/world';
import { Observable } from 'rxjs';
import { GameData } from '../client/gamedata/GameData';
import { ControlEvent } from '../nova_plugin/controls_plugin';
import {
    PilotDirectoryEntry,
    PlayerState,
    PlayerStateComponent,
} from '../nova_plugin/player_state';
import { normalizeRealmMode, RealmGameMode } from '../nova_plugin/realm';
import { deriveWingId } from '../nova_plugin/wing';
import { isTextEntryTarget } from '../ui/dom_modal_manager';
import { DomModal, el, isDomAvailable, makeUiButton } from '../ui/dom_ui';
import { MenuControls } from './menu_controls';

export interface ResolvedPilotRow {
    entry: PilotDirectoryEntry;
    systemName: string;
    lastPlanetName?: string;
    lastSystemName?: string;
}

export interface PlayerDirectoryContext {
    gameMode?: RealmGameMode;
    world?: World;
    playerEntity?: Entity;
    onPlotCourse?: (systemId: string, pilot: PilotDirectoryEntry) => void | Promise<void>;
}

export function pilotDirectoryUrl(gameMode?: string): string {
    if (!gameMode) {
        return '/api/galaxy/pilots';
    }
    const mode = normalizeRealmMode(gameMode);
    return `/api/galaxy/pilots?gameMode=${encodeURIComponent(mode)}`;
}

async function resolveSystemDisplayName(
    gameData: Pick<GameDataInterface, 'data'> | undefined,
    systemId: string | undefined,
): Promise<string> {
    if (!systemId) return 'Unknown Sector';
    const cached = gameData?.data?.System?.getCached?.(systemId)?.name;
    if (cached) return cached;
    try {
        const loaded = await gameData?.data?.System?.get(systemId);
        if (loaded?.name) return loaded.name;
    } catch {
        // Fallback below
    }
    return systemId.replace(/^.*:/, '');
}

async function resolvePlanetDisplayName(
    gameData: Pick<GameDataInterface, 'data'> | undefined,
    planetId: string | undefined,
): Promise<string | undefined> {
    if (!planetId) return undefined;
    const cached = gameData?.data?.Planet?.getCached?.(planetId)?.name;
    if (cached) return cached;
    try {
        const loaded = await gameData?.data?.Planet?.get(planetId);
        if (loaded?.name) return loaded.name;
    } catch {
        // Fallback below
    }
    return planetId.replace(/^.*:/, '');
}

/**
 * Resolve real system and planet names from GameData for all pilot directory
 * entries, placing online pilots first (sorted by kills) and offline pilots
 * second (sorted by most recent activity).
 */
export async function resolvePilotDirectoryRows(
    pilots: readonly PilotDirectoryEntry[],
    gameData: Pick<GameDataInterface, 'data'> | undefined,
): Promise<ResolvedPilotRow[]> {
    const sorted = [...pilots].sort((a, b) => {
        if (a.isOnline !== b.isOnline) {
            return a.isOnline ? -1 : 1;
        }
        if (a.isOnline) {
            return (b.kills ?? 0) - (a.kills ?? 0) || a.pilotName.localeCompare(b.pilotName);
        }
        return (b.savedAt ?? 0) - (a.savedAt ?? 0) || a.pilotName.localeCompare(b.pilotName);
    });

    return Promise.all(sorted.map(async (entry): Promise<ResolvedPilotRow> => {
        const [systemName, lastPlanetName, lastSystemName] = await Promise.all([
            resolveSystemDisplayName(gameData, entry.currentSystem),
            resolvePlanetDisplayName(gameData, entry.lastLandedPlanet),
            entry.lastLandedSystem
                ? resolveSystemDisplayName(gameData, entry.lastLandedSystem)
                : Promise.resolve(undefined),
        ]);
        return {
            entry,
            systemName,
            lastPlanetName,
            lastSystemName,
        };
    }));
}

export function formatPilotDirectoryRow(
    row: ResolvedPilotRow,
    isSelected: boolean,
    currentWingId?: string,
): string {
    const p = row.entry;
    const prefix = isSelected ? '▶' : ' ';
    const inSameWing = Boolean(currentWingId && p.wingId && currentWingId === p.wingId);
    const wingBadge = inSameWing ? ' [WING]' : p.wingId ? ' [IN WING]' : '';
    if (p.isOnline) {
        return `${prefix} ● ${p.pilotName} [${p.shipName}] — ${row.systemName} (${p.kills} kills)${wingBadge}`;
    }
    const docked = row.lastPlanetName
        ? `${row.lastPlanetName} (${row.lastSystemName ?? row.systemName})`
        : row.systemName;
    return `${prefix} ○ ${p.pilotName} [${p.shipName}] — Last docked: ${docked}${wingBadge}`;
}

export function buildDirectoryWingInvite(
    myState: Pick<PlayerState, 'pilotName' | 'wingId'>,
    myIdentifier: string,
    target: Pick<PilotDirectoryEntry, 'token' | 'pilotName' | 'wingId'>,
): { wingId: string; message: string; joinedExisting: boolean } {
    const joinedExisting = Boolean(target.wingId && target.wingId !== myState.wingId);
    const wingId = deriveWingId(
        target.wingId ?? myState.wingId,
        myIdentifier,
        target.token,
    );
    const myName = myState.pilotName || 'Captain';
    const message = joinedExisting
        ? `${myName} joined ${target.pilotName}'s Wing (${wingId}) via Pilot Directory!`
        : `${myName} sent a Wing invite (${wingId}) to ${target.pilotName}! Hail or select ${myName} in the Pilot Directory to join.`;
    return { wingId, message, joinedExisting };
}

export class PlayerDirectoryDialog extends DomModal<string | undefined> {
    private listEl?: HTMLDivElement;
    private resolvedRows: ResolvedPilotRow[] = [];
    private selectedIndex = 0;
    private context: PlayerDirectoryContext = {};

    constructor(
        gameData: GameData,
        controlEvents: Observable<ControlEvent>,
    ) {
        super(gameData, controlEvents, {
            title: 'Galaxy Pilot Directory',
            subtitle: 'Active transponders & fleet registry',
            size: 'lg',
            closeOnBackdropClick: true,
            testId: 'player-directory',
        });
        this.container.label = 'PlayerDirectoryDialog';
        this.buildDom();
        this.controls = new MenuControls(controlEvents, {
            up: () => this.moveSelection(-1),
            down: () => this.moveSelection(1),
            depart: () => this.done(),
        });
    }

    private buildDom(): void {
        if (!this.bodyEl || !this.footerEl) return;
        this.listEl = el('div', { className: 'nova-ui-field nova-ui-list' });
        this.bodyEl.append(this.listEl);

        const inviteBtn = makeUiButton('Wing Invite', {
            testId: 'directory-wing-invite',
            onClick: () => this.sendWingInvite(),
        });
        const plotBtn = makeUiButton('Plot Course', {
            testId: 'directory-plot-course',
            onClick: () => void this.plotCourse(),
        });
        const refreshBtn = makeUiButton('Refresh', {
            variant: 'secondary',
            testId: 'directory-refresh',
            onClick: () => void this.refresh(),
        });
        const doneBtn = makeUiButton('Done', {
            variant: 'secondary',
            testId: 'directory-done',
            onClick: () => this.done(),
        });
        doneBtn.dataset.autofocus = 'true';
        this.footerEl.append(inviteBtn, plotBtn, refreshBtn, doneBtn);
    }

    protected override onModalKeyDown(event: KeyboardEvent): boolean | void {
        if (!this.controls.isBound || isTextEntryTarget(event.target)) {
            return false;
        }
        if (!event.ctrlKey && !event.metaKey && !event.altKey) {
            if (event.key === 'ArrowUp') {
                this.moveSelection(-1);
                return true;
            }
            if (event.key === 'ArrowDown') {
                this.moveSelection(1);
                return true;
            }
        }
        return super.onModalKeyDown(event);
    }

    setContext(context: PlayerDirectoryContext): void {
        this.context = context;
    }

    getSelectedRow(): ResolvedPilotRow | undefined {
        return this.resolvedRows[this.selectedIndex];
    }

    selectIndex(index: number): void {
        if (this.resolvedRows.length === 0) {
            this.selectedIndex = 0;
            return;
        }
        this.selectedIndex = Math.max(0, Math.min(this.resolvedRows.length - 1, index));
        this.renderEntries();
    }

    private moveSelection(delta: number): void {
        if (this.resolvedRows.length === 0) return;
        this.selectedIndex =
            (this.selectedIndex + delta + this.resolvedRows.length) % this.resolvedRows.length;
        this.renderEntries();
    }

    private async plotCourse(): Promise<void> {
        const chosen = this.getSelectedRow();
        if (!chosen) {
            this.setStatus('Select a pilot first.');
            return;
        }
        await this.context.onPlotCourse?.(chosen.entry.currentSystem, chosen.entry);
        this.setStatus(`Course plotted to ${chosen.systemName}.`, 'success');
        this.input = chosen.entry.currentSystem;
    }

    private sendWingInvite(): void {
        const selected = this.getSelectedRow();
        if (!selected) {
            this.setStatus('Select a pilot to invite to your Wing.');
            return;
        }
        const playerState = this.context.playerEntity?.components.get(PlayerStateComponent);
        if (!playerState) {
            this.setStatus('Unable to send Wing invite without active pilot state.', 'error');
            return;
        }
        const myUuid = this.context.world?.singletonEntity.components.get(MultiplayerComms)?.uuid
            ?? playerState.pilotName
            ?? 'pilot';
        const { wingId, message, joinedExisting } = buildDirectoryWingInvite(
            playerState,
            myUuid,
            selected.entry,
        );
        playerState.wingId = wingId;
        this.context.playerEntity?.components.set(PlayerStateComponent, playerState);
        if (this.context.world) {
            broadcastChat(this.context.world, {
                to: 'all',
                fromName: playerState.pilotName || 'Captain',
                text: message,
                kind: 'wing',
                system: playerState.currentSystem,
            });
        }
        this.setStatus(
            joinedExisting
                ? `Joined ${selected.entry.pilotName}'s Wing!`
                : `Wing invite transmitted to ${selected.entry.pilotName}!`,
            'success',
        );
        this.renderEntries();
    }

    async refresh(): Promise<void> {
        const mode = this.context.gameMode
            ?? this.context.playerEntity?.components.get(PlayerStateComponent)?.gameMode
            ?? 'story';
        this.setTitle(
            'Galaxy Pilot Directory',
            `${mode.toUpperCase()} Realm transponders · click a pilot to select`,
        );
        if (this.listEl && this.resolvedRows.length === 0) {
            this.listEl.replaceChildren(el('p', {
                className: 'nova-ui-pre',
                textContent: 'Fetching active transponders…',
            }));
        }
        try {
            const response = await fetch(pilotDirectoryUrl(mode));
            if (response.ok) {
                const pilots = await response.json() as PilotDirectoryEntry[];
                this.resolvedRows = await resolvePilotDirectoryRows(pilots, this.gameData);
                if (this.selectedIndex >= this.resolvedRows.length) {
                    this.selectedIndex = 0;
                }
                this.renderEntries();
            } else {
                this.resolvedRows = [];
                if (this.listEl && isDomAvailable()) {
                    this.listEl.replaceChildren(el('p', {
                        className: 'nova-ui-pre',
                        textContent: `Galaxy transponder relay unavailable (HTTP ${response.status}).`,
                    }));
                }
                this.setStatus(`Unable to fetch pilot directory (HTTP ${response.status}).`, 'error');
            }
        } catch {
            this.resolvedRows = [];
            if (this.listEl && isDomAvailable()) {
                this.listEl.replaceChildren(el('p', {
                    className: 'nova-ui-pre',
                    textContent: 'Unable to reach galaxy transponder relay.',
                }));
            }
            this.setStatus('Unable to reach galaxy transponder relay.', 'error');
        }
    }

    private renderEntries(): void {
        if (!this.listEl || !isDomAvailable()) return;
        if (this.resolvedRows.length === 0) {
            this.listEl.replaceChildren(el('p', {
                className: 'nova-ui-pre',
                textContent: 'No pilots detected in this realm yet.',
            }));
            return;
        }
        const myWingId = this.context.playerEntity?.components.get(PlayerStateComponent)?.wingId;
        this.listEl.replaceChildren(...this.resolvedRows.map((row, idx) => {
            const isSelected = idx === this.selectedIndex;
            const item = el('button', {
                type: 'button',
                className: isSelected ? 'nova-ui-list-item is-selected' : 'nova-ui-list-item',
                textContent: formatPilotDirectoryRow(row, isSelected, myWingId),
            });
            if (!row.entry.isOnline) {
                item.style.color = isSelected ? '#fff9eb' : '#a8aeb8';
            }
            item.addEventListener('click', () => {
                this.selectIndex(idx);
                this.setStatus(`Selected ${row.entry.pilotName} in ${row.systemName}.`);
            });
            return item;
        }));
    }

    override async show(input?: string | undefined): Promise<string | undefined> {
        this.setStatus('');
        void this.refresh();
        return super.show(input);
    }
}
