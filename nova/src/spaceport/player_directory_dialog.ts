import { GameDataInterface } from 'novadatainterface/GameDataInterface';
import { Entity } from 'nova_ecs/entity';
import {
    broadcastChat,
    Comms as MultiplayerComms,
} from 'nova_ecs/plugins/multiplayer_plugin';
import { World } from 'nova_ecs/world';
import * as PIXI from 'pixi.js';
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
import { CLASSIC_HUD_FONT, CLASSIC_HUD_HEX, CLASSIC_HUD_MONO_FONT } from '../display/classic_hud_theme';
import { ClassicDialog } from './classic_dialog';

const DIRECTORY_TITLE_FONT = {
    fontFamily: 'Geneva, Chicago, Arial, sans-serif',
    fontSize: 14,
    fontWeight: 'bold',
    fill: CLASSIC_HUD_HEX.accentGold,
    align: 'center',
} as const;

const SECTION_HEADER_FONT = {
    fontFamily: CLASSIC_HUD_FONT,
    fontSize: 11,
    fontWeight: 'bold',
    fill: CLASSIC_HUD_HEX.accentSilver,
    align: 'left',
} as const;

const ENTRY_FONT = {
    fontFamily: CLASSIC_HUD_MONO_FONT,
    fontSize: 10,
    fill: CLASSIC_HUD_HEX.textSecondary,
    align: 'left',
} as const;

const SELECTED_ENTRY_FONT = {
    fontFamily: CLASSIC_HUD_MONO_FONT,
    fontSize: 10,
    fontWeight: 'bold',
    fill: CLASSIC_HUD_HEX.textPrimary,
    align: 'left',
} as const;

const STATUS_FONT = {
    fontFamily: CLASSIC_HUD_FONT,
    fontSize: 10,
    fill: CLASSIC_HUD_HEX.accentGold,
    align: 'left',
} as const;

const MAX_VISIBLE_ROWS = 10;
const ROW_HEIGHT = 21;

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
    myPilotId?: string;
    onPlotCourse?: (systemId: string, pilot: PilotDirectoryEntry) => void | Promise<void>;
}

export function isSelfDirectoryPilot(
    entry: Pick<PilotDirectoryEntry, 'pilotId'>,
    myPilotId?: string,
): boolean {
    return Boolean(myPilotId && entry.pilotId === myPilotId);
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
    myPilotId?: string,
): string {
    const p = row.entry;
    const prefix = isSelected ? '▶' : ' ';
    const selfBadge = isSelfDirectoryPilot(p, myPilotId) ? ' (YOU)' : '';
    const inSameWing = Boolean(currentWingId && p.wingId && currentWingId === p.wingId);
    const wingBadge = inSameWing ? ' [WING]' : p.wingId ? ' [IN WING]' : '';
    if (p.isOnline) {
        return `${prefix} ● ${p.pilotName}${selfBadge} [${p.shipName}] — ${row.systemName} (${p.kills} kills)${wingBadge}`;
    }
    const docked = row.lastPlanetName
        ? `${row.lastPlanetName} (${row.lastSystemName ?? row.systemName})`
        : row.systemName;
    return `${prefix} ○ ${p.pilotName}${selfBadge} [${p.shipName}] — Last docked: ${docked}${wingBadge}`;
}

export function buildDirectoryWingInvite(
    myState: Pick<PlayerState, 'pilotName' | 'wingId'>,
    myIdentifier: string,
    target: Pick<PilotDirectoryEntry, 'pilotId' | 'pilotName' | 'wingId'>,
): { wingId: string; message: string; joinedExisting: boolean } {
    const joinedExisting = Boolean(target.wingId && target.wingId !== myState.wingId);
    const wingId = deriveWingId(
        target.wingId ?? myState.wingId,
        myIdentifier,
        target.pilotId,
    );
    const myName = myState.pilotName || 'Captain';
    const message = joinedExisting
        ? `${myName} joined ${target.pilotName}'s Wing (${wingId}) via Pilot Directory!`
        : `${myName} sent a Wing invite (${wingId}) to ${target.pilotName}! Hail or select ${myName} in the Pilot Directory to join.`;
    return { wingId, message, joinedExisting };
}

export class PlayerDirectoryDialog extends ClassicDialog<string | undefined> {
    private rowsContainer = new PIXI.Container();
    private emptyMessageText = new PIXI.Text({ text: 'Fetching active transponders...', style: ENTRY_FONT });
    private statusText = new PIXI.Text({ text: '', style: STATUS_FONT });
    private headerText = new PIXI.Text({ text: '● ACTIVE PILOTS & GALAXY REGISTRY', style: SECTION_HEADER_FONT });
    private resolvedRows: ResolvedPilotRow[] = [];
    private selectedIndex = 0;
    private context: PlayerDirectoryContext = {};

    constructor(
        gameData: GameData,
        controlEvents: Observable<ControlEvent>,
    ) {
        super(gameData, controlEvents, {
            background: 'nova:8509',
            title: 'GALAXY PILOT DIRECTORY & TRANSPONDERS',
            titlePosition: { x: 0, y: -180 },
            titleStyle: DIRECTORY_TITLE_FONT,
            sections: [
                {
                    type: 'custom',
                    id: 'directoryContent',
                    preserveChildren: true,
                    render: (container) => {
                        this.headerText.position.set(-205, -148);
                        this.emptyMessageText.position.set(-195, -120);
                        this.rowsContainer.position.set(-205, -124);
                        this.statusText.position.set(-205, 118);

                        container.addChild(
                            this.headerText,
                            this.emptyMessageText,
                            this.rowsContainer,
                            this.statusText,
                        );
                    },
                },
            ],
            buttons: [
                {
                    id: 'wingInvite',
                    label: 'Wing Invite',
                    width: 82,
                    position: { x: -200, y: 155 },
                    keepOpen: true,
                    action: async () => {
                        this.sendWingInvite();
                        return undefined;
                    },
                },
                {
                    id: 'plot',
                    label: 'Plot Course',
                    width: 82,
                    position: { x: -85, y: 155 },
                    action: async () => {
                        const chosen = this.getSelectedRow();
                        if (!chosen) {
                            this.statusText.text = 'Select a pilot first.';
                            return undefined;
                        }
                        if (isSelfDirectoryPilot(chosen.entry, this.context.myPilotId)) {
                            this.statusText.text = 'You cannot plot a course to yourself.';
                            return undefined;
                        }
                        await this.context.onPlotCourse?.(chosen.entry.currentSystem, chosen.entry);
                        this.statusText.text = `Course plotted to ${chosen.systemName}.`;
                        return chosen.entry.currentSystem;
                    },
                },
                {
                    id: 'refresh',
                    label: 'Refresh',
                    width: 60,
                    position: { x: 30, y: 155 },
                    keepOpen: true,
                    action: async () => {
                        await this.refresh();
                        return undefined;
                    },
                },
                {
                    id: 'done',
                    label: 'Done',
                    width: 62,
                    position: { x: 120, y: 155 },
                    isDefault: true,
                    isCancel: true,
                    action: async () => {
                        return undefined;
                    },
                },
            ],
        });
        this.container.label = 'PlayerDirectoryDialog';
        this.controls.controls = {
            ...this.controls.controls,
            up: () => this.moveSelection(-1),
            down: () => this.moveSelection(1),
        };
    }

    setContext(context: PlayerDirectoryContext) {
        this.context = context;
    }

    getSelectedRow(): ResolvedPilotRow | undefined {
        return this.resolvedRows[this.selectedIndex];
    }

    selectIndex(index: number) {
        if (this.resolvedRows.length === 0) {
            this.selectedIndex = 0;
            return;
        }
        this.selectedIndex = Math.max(0, Math.min(this.resolvedRows.length - 1, index));
        this.renderEntries();
    }

    private moveSelection(delta: number) {
        if (this.resolvedRows.length === 0) return;
        this.selectedIndex =
            (this.selectedIndex + delta + this.resolvedRows.length) % this.resolvedRows.length;
        this.renderEntries();
    }

    private sendWingInvite() {
        const selected = this.getSelectedRow();
        if (!selected) {
            this.statusText.text = 'Select a pilot to invite to your Wing.';
            return;
        }
        if (isSelfDirectoryPilot(selected.entry, this.context.myPilotId)) {
            this.statusText.text = 'You cannot invite yourself to your own Wing.';
            return;
        }
        const playerState = this.context.playerEntity?.components.get(PlayerStateComponent);
        if (!playerState) {
            this.statusText.text = 'Unable to send Wing invite without active pilot state.';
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
        this.statusText.text = joinedExisting
            ? `Joined ${selected.entry.pilotName}'s Wing!`
            : `Wing invite transmitted to ${selected.entry.pilotName}!`;
        this.renderEntries();
    }

    async refresh() {
        const mode = this.context.gameMode
            ?? this.context.playerEntity?.components.get(PlayerStateComponent)?.gameMode
            ?? 'story';
        this.headerText.text = `● ${mode.toUpperCase()} REALM PILOTS & TRANSPONDERS (click a pilot to select)`;
        try {
            const response = await fetch(pilotDirectoryUrl(mode));
            if (response.ok) {
                const pilots = await response.json() as PilotDirectoryEntry[];
                this.resolvedRows = await resolvePilotDirectoryRows(pilots, this.gameData);
                if (this.selectedIndex >= this.resolvedRows.length) {
                    this.selectedIndex = 0;
                }
                this.renderEntries();
            }
        } catch {
            this.resolvedRows = [];
            this.emptyMessageText.visible = true;
            this.emptyMessageText.text = 'Unable to reach galaxy transponder relay.';
            this.rowsContainer.removeChildren();
        }
    }

    private renderEntries() {
        this.rowsContainer.removeChildren();
        if (this.resolvedRows.length === 0) {
            this.emptyMessageText.visible = true;
            this.emptyMessageText.text = 'No pilots detected in this realm yet.';
            return;
        }
        this.emptyMessageText.visible = false;
        const myWingId = this.context.playerEntity?.components.get(PlayerStateComponent)?.wingId;
        const visible = this.resolvedRows.slice(0, MAX_VISIBLE_ROWS);

        visible.forEach((row, idx) => {
            const isSelected = idx === this.selectedIndex;
            const rowContainer = new PIXI.Container();
            rowContainer.position.set(0, idx * ROW_HEIGHT);
            rowContainer.eventMode = 'static';
            (rowContainer as any).interactive = true;
            rowContainer.cursor = 'pointer';

            const bg = new PIXI.Graphics();
            bg.roundRect(0, 0, 410, ROW_HEIGHT - 2, 2).fill({
                color: isSelected
                    ? CLASSIC_HUD_HEX.bgRowSelected
                    : (row.entry.isOnline ? CLASSIC_HUD_HEX.bgRow : CLASSIC_HUD_HEX.bg),
                alpha: isSelected ? 0.94 : 0.78,
            });
            if (isSelected) {
                bg.stroke({ width: 1, color: CLASSIC_HUD_HEX.borderBright, alpha: 0.95 });
            }
            const label = new PIXI.Text({
                text: formatPilotDirectoryRow(row, isSelected, myWingId, this.context.myPilotId),
                style: isSelected
                    ? SELECTED_ENTRY_FONT
                    : {
                        ...ENTRY_FONT,
                        fill: row.entry.isOnline ? CLASSIC_HUD_HEX.textPrimary : CLASSIC_HUD_HEX.textMuted,
                    },
            });
            label.position.set(6, 3);
            rowContainer.addChild(bg, label);
            rowContainer.on('pointerdown', () => {
                this.selectIndex(idx);
                this.statusText.text = `Selected ${row.entry.pilotName} in ${row.systemName}.`;
            });
            this.rowsContainer.addChild(rowContainer);
        });
    }

    override async show(input?: string | undefined): Promise<string | undefined> {
        this.statusText.text = '';
        void this.refresh();
        return super.show(input);
    }
}
