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
import { SHIP_INFO_FRAME, SHIP_INFO_LAYOUT } from './ship_info_layout';

/** Retail EV Nova PICT 8507 (614x537) pilot-status frame. */
export const PLAYER_DIRECTORY_BACKGROUND = SHIP_INFO_LAYOUT.background;

/**
 * Measured layout regions inside retail PICT 8507 (614x537, centered at 0, 0):
 * - Upper CRT well:  x=-303..+300 (603w), y=-266.5..+137.5 (404h)
 * - Divider strip:   x=-303..+300 (603w), y=+141.5..+168.5 (27h)
 * - Lower-left well: x=-291..-47  (244w), y=+179.5..+259.5 (80h)
 * - Lower-right brushed-metal button deck: x=-24..+296, y=+180..+258
 */
export const PLAYER_DIRECTORY_LAYOUT = {
    frame: SHIP_INFO_FRAME,
    background: PLAYER_DIRECTORY_BACKGROUND,
    titleY: -256,
    header: { x: -291, y: -236, width: 580, height: 16 },
    tableHeader: { x: -291, y: -216, width: 580, height: 18 },
    rows: { x: -291, y: -196, width: 580, height: 324 },
    columns: {
        callsign: { x: 8, width: 176 },
        ship: { x: 190, width: 138 },
        system: { x: 334, width: 152 },
        wing: { x: 492, width: 82 },
    },
    dividerStrip: { x: -291, y: 147, width: 580, height: 18 },
    detailWell: { x: -291, y: 180, width: 244, height: 78 },
    buttons: {
        wingInvite: { x: -14, y: 186, width: 118 },
        plot: { x: 148, y: 186, width: 118 },
        refresh: { x: -14, y: 222, width: 118 },
        done: { x: 148, y: 222, width: 118 },
    },
} as const;

const DIRECTORY_TITLE_FONT = {
    fontFamily: 'Geneva, Chicago, Arial, sans-serif',
    fontSize: 12,
    fontWeight: 'bold',
    fill: CLASSIC_HUD_HEX.textPrimary,
    align: 'center',
} as const;

const SECTION_HEADER_FONT = {
    fontFamily: CLASSIC_HUD_FONT,
    fontSize: 10,
    fontWeight: 'bold',
    fill: CLASSIC_HUD_HEX.accentSilver,
    align: 'left',
} as const;

const COLUMN_HEADER_FONT = {
    fontFamily: CLASSIC_HUD_FONT,
    fontSize: 9.5,
    fontWeight: 'bold',
    fill: CLASSIC_HUD_HEX.accentGold,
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

const DETAIL_FONT = {
    fontFamily: CLASSIC_HUD_FONT,
    fontSize: 9.5,
    fill: CLASSIC_HUD_HEX.accentSilver,
    align: 'left',
    lineHeight: 14,
    wordWrap: true,
    wordWrapWidth: PLAYER_DIRECTORY_LAYOUT.detailWell.width,
} as const;

const MAX_VISIBLE_ROWS = 13;
const ROW_HEIGHT = 24;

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

function addClippedColumnText(
    parent: PIXI.Container,
    text: string,
    x: number,
    y: number,
    width: number,
    height: number,
    style: PIXI.TextStyleOptions,
): PIXI.Text {
    const node = new PIXI.Text({ text, style });
    node.position.set(x, y);
    const mask = new PIXI.Graphics().rect(x, 0, width, height).fill(0xffffff);
    node.mask = mask;
    parent.addChild(mask, node);
    return node;
}

export class PlayerDirectoryDialog extends ClassicDialog<string | undefined> {
    private readonly headerText = new PIXI.Text({
        text: '● ACTIVE PILOTS & GALAXY REGISTRY',
        style: SECTION_HEADER_FONT,
    });
    private readonly tableHeaderContainer = new PIXI.Container();
    private readonly rowsContainer = new PIXI.Container();
    private readonly rowsMask = new PIXI.Graphics();
    private readonly emptyMessageText = new PIXI.Text({
        text: 'Fetching active transponders...',
        style: ENTRY_FONT,
    });
    private readonly statusText = new PIXI.Text({ text: '', style: STATUS_FONT });
    private readonly statusMask = new PIXI.Graphics();
    private readonly detailText = new PIXI.Text({ text: '', style: DETAIL_FONT });
    private readonly detailMask = new PIXI.Graphics();
    private resolvedRows: ResolvedPilotRow[] = [];
    private selectedIndex = 0;
    private transientStatus = '';
    private refreshSeq = 0;
    private context: PlayerDirectoryContext = {};

    constructor(
        gameData: GameData,
        controlEvents: Observable<ControlEvent>,
    ) {
        super(gameData, controlEvents, {
            background: PLAYER_DIRECTORY_BACKGROUND,
            title: 'GALAXY PILOT DIRECTORY & TRANSPONDERS',
            titlePosition: { x: 0, y: PLAYER_DIRECTORY_LAYOUT.titleY },
            titleStyle: DIRECTORY_TITLE_FONT,
            sections: [
                {
                    type: 'custom',
                    id: 'directoryContent',
                    preserveChildren: true,
                    render: (container) => {
                        if (container.children.length === 0) {
                            this.mountLayoutNodes(container);
                        }
                        this.updateSummaryAndDetail();
                    },
                },
            ],
            buttons: [
                {
                    id: 'wingInvite',
                    label: 'Wing Invite',
                    width: PLAYER_DIRECTORY_LAYOUT.buttons.wingInvite.width,
                    position: {
                        x: PLAYER_DIRECTORY_LAYOUT.buttons.wingInvite.x,
                        y: PLAYER_DIRECTORY_LAYOUT.buttons.wingInvite.y,
                    },
                    keepOpen: true,
                    action: async () => {
                        this.sendWingInvite();
                        return undefined;
                    },
                },
                {
                    id: 'plot',
                    label: 'Plot Course',
                    width: PLAYER_DIRECTORY_LAYOUT.buttons.plot.width,
                    position: {
                        x: PLAYER_DIRECTORY_LAYOUT.buttons.plot.x,
                        y: PLAYER_DIRECTORY_LAYOUT.buttons.plot.y,
                    },
                    keepOpen: true,
                    action: async () => {
                        const chosen = this.getSelectedRow();
                        if (!chosen) {
                            this.setStatusFeedback('Select a pilot first.');
                            return undefined;
                        }
                        if (isSelfDirectoryPilot(chosen.entry, this.context.myPilotId)) {
                            this.setStatusFeedback('You cannot plot a course to yourself.');
                            return undefined;
                        }
                        await this.context.onPlotCourse?.(chosen.entry.currentSystem, chosen.entry);
                        this.setStatusFeedback(`Course plotted to ${chosen.systemName}.`);
                        this.setInput(chosen.entry.currentSystem);
                        this.done();
                        return chosen.entry.currentSystem;
                    },
                },
                {
                    id: 'refresh',
                    label: 'Refresh',
                    width: PLAYER_DIRECTORY_LAYOUT.buttons.refresh.width,
                    position: {
                        x: PLAYER_DIRECTORY_LAYOUT.buttons.refresh.x,
                        y: PLAYER_DIRECTORY_LAYOUT.buttons.refresh.y,
                    },
                    keepOpen: true,
                    action: async () => {
                        await this.refresh();
                        return undefined;
                    },
                },
                {
                    id: 'done',
                    label: 'Done',
                    width: PLAYER_DIRECTORY_LAYOUT.buttons.done.width,
                    position: {
                        x: PLAYER_DIRECTORY_LAYOUT.buttons.done.x,
                        y: PLAYER_DIRECTORY_LAYOUT.buttons.done.y,
                    },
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

    private mountLayoutNodes(container: PIXI.Container): void {
        const L = PLAYER_DIRECTORY_LAYOUT;
        this.headerText.position.set(L.header.x, L.header.y);

        // Rectangular column header bar inside upper CRT well (0px radius)
        this.tableHeaderContainer.position.set(L.tableHeader.x, L.tableHeader.y);
        if (this.tableHeaderContainer.children.length === 0) {
            const headerBg = new PIXI.Graphics()
                .rect(0, 0, L.tableHeader.width, L.tableHeader.height)
                .fill(0x111317)
                .stroke({ width: 1, color: 0x444850 });
            this.tableHeaderContainer.addChild(headerBg);
            const headers: ReadonlyArray<[string, number]> = [
                ['CALLSIGN', L.columns.callsign.x],
                ['SHIP', L.columns.ship.x],
                ['SYSTEM', L.columns.system.x],
                ['WING', L.columns.wing.x],
            ];
            for (const [label, colX] of headers) {
                const node = new PIXI.Text({ text: label, style: COLUMN_HEADER_FONT });
                node.position.set(colX, 3);
                this.tableHeaderContainer.addChild(node);
            }
        }

        // Clipped rows viewport inside upper CRT well
        this.rowsContainer.position.set(L.rows.x, L.rows.y);
        this.rowsMask.clear();
        this.rowsMask.rect(L.rows.x, L.rows.y, L.rows.width, L.rows.height).fill(0xffffff);
        this.rowsContainer.mask = this.rowsMask;

        this.emptyMessageText.position.set(L.rows.x + 8, L.rows.y + 8);

        // Divider strip status & active wing summary
        this.statusText.position.set(L.dividerStrip.x, L.dividerStrip.y);
        this.statusMask.clear();
        this.statusMask
            .rect(L.dividerStrip.x, L.dividerStrip.y, L.dividerStrip.width, L.dividerStrip.height)
            .fill(0xffffff);
        this.statusText.mask = this.statusMask;

        // Lower-left selected pilot details well
        this.detailText.position.set(L.detailWell.x, L.detailWell.y);
        this.detailMask.clear();
        this.detailMask
            .rect(L.detailWell.x, L.detailWell.y, L.detailWell.width, L.detailWell.height)
            .fill(0xffffff);
        this.detailText.mask = this.detailMask;

        container.addChild(
            this.headerText,
            this.tableHeaderContainer,
            this.rowsMask,
            this.rowsContainer,
            this.emptyMessageText,
            this.statusMask,
            this.statusText,
            this.detailMask,
            this.detailText,
        );
    }

    private setStatusFeedback(message: string): void {
        this.transientStatus = message;
        this.updateSummaryAndDetail();
    }

    private updateSummaryAndDetail(): void {
        const myState = this.context.playerEntity?.components.get(PlayerStateComponent);
        const myWingId = myState?.wingId;
        const onlineCount = this.resolvedRows.filter(r => r.entry.isOnline).length;
        const wingmates = myWingId
            ? this.resolvedRows.filter(r => r.entry.wingId === myWingId).length
            : 0;

        if (this.transientStatus) {
            this.statusText.text = this.transientStatus;
            this.statusText.style.fill = CLASSIC_HUD_HEX.accentGold;
        } else if (myWingId) {
            this.statusText.text = `Active Wing: ${myWingId} (${wingmates} member${wingmates === 1 ? '' : 's'})  •  ${onlineCount} online / ${this.resolvedRows.length} total`;
            this.statusText.style.fill = CLASSIC_HUD_HEX.accentGold;
        } else {
            this.statusText.text = `No active Wing  •  ${onlineCount} online / ${this.resolvedRows.length} registered pilots`;
            this.statusText.style.fill = CLASSIC_HUD_HEX.accentSilver;
        }

        const selected = this.getSelectedRow();
        const plotBtn = this.getButton('plot');
        if (plotBtn) {
            const canPlot = Boolean(selected && !isSelfDirectoryPilot(selected.entry, this.context.myPilotId));
            plotBtn.state = canPlot ? 'normal' : 'grey';
        }
        if (!selected) {
            this.detailText.text = 'SELECTED PILOT\nNone selected.\nClick any pilot row to inspect ship, location, and wing status.';
            return;
        }
        const p = selected.entry;
        const isSelf = isSelfDirectoryPilot(p, this.context.myPilotId);
        const inSameWing = Boolean(myWingId && p.wingId && myWingId === p.wingId);
        const wingLine = inSameWing
            ? `Wing: Allied (${p.wingId})`
            : p.wingId
                ? `Wing: ${p.wingId}`
                : 'Wing: Independent';
        const locationLine = p.isOnline
            ? `Sector: ${selected.systemName}`
            : `Docked: ${selected.lastPlanetName ?? selected.systemName}`;
        this.detailText.text = [
            `${p.pilotName}${isSelf ? ' (YOU)' : ''} — ${p.isOnline ? 'ONLINE' : 'OFFLINE'}`,
            `Ship: ${p.shipName}  •  Kills: ${p.kills}`,
            locationLine,
            wingLine,
        ].join('\n');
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
            this.updateSummaryAndDetail();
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
            this.setStatusFeedback('Select a pilot to invite to your Wing.');
            return;
        }
        if (isSelfDirectoryPilot(selected.entry, this.context.myPilotId)) {
            this.setStatusFeedback('You cannot invite yourself to your own Wing.');
            return;
        }
        const playerState = this.context.playerEntity?.components.get(PlayerStateComponent);
        if (!playerState) {
            this.setStatusFeedback('Unable to send Wing invite without active pilot state.');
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
        this.transientStatus = joinedExisting
            ? `Joined ${selected.entry.pilotName}'s Wing!`
            : `Wing invite transmitted to ${selected.entry.pilotName}!`;
        this.renderEntries();
    }

    async refresh() {
        const seq = ++this.refreshSeq;
        if (this.container.destroyed || this.rowsContainer.destroyed) {
            return;
        }
        const mode = this.context.gameMode
            ?? this.context.playerEntity?.components.get(PlayerStateComponent)?.gameMode
            ?? 'story';
        this.headerText.text = `● ${mode.toUpperCase()} REALM TRANSPONDERS — Click a pilot row to inspect`;
        try {
            const response = await fetch(pilotDirectoryUrl(mode));
            if (seq !== this.refreshSeq || this.container.destroyed || this.rowsContainer.destroyed) {
                return;
            }
            if (!response.ok) {
                throw new Error(`HTTP ${response.status}`);
            }
            const pilots = await response.json() as PilotDirectoryEntry[];
            if (seq !== this.refreshSeq || this.container.destroyed || this.rowsContainer.destroyed) {
                return;
            }
            const resolved = await resolvePilotDirectoryRows(pilots, this.gameData);
            if (seq !== this.refreshSeq || this.container.destroyed || this.rowsContainer.destroyed) {
                return;
            }
            this.resolvedRows = resolved;
            if (this.selectedIndex >= this.resolvedRows.length) {
                this.selectedIndex = 0;
            }
            this.renderEntries();
        } catch {
            if (seq !== this.refreshSeq || this.container.destroyed || this.rowsContainer.destroyed) {
                return;
            }
            this.resolvedRows = [];
            this.emptyMessageText.visible = true;
            this.emptyMessageText.text = 'Unable to reach galaxy transponder relay.';
            for (const child of this.rowsContainer.removeChildren()) {
                child.destroy({ children: true });
            }
            this.updateSummaryAndDetail();
        }
    }

    private renderEntries() {
        for (const child of this.rowsContainer.removeChildren()) {
            child.destroy({ children: true });
        }
        if (this.resolvedRows.length === 0) {
            this.emptyMessageText.visible = true;
            this.emptyMessageText.text = 'No pilots detected in this realm yet.';
            this.updateSummaryAndDetail();
            return;
        }
        this.emptyMessageText.visible = false;
        const myWingId = this.context.playerEntity?.components.get(PlayerStateComponent)?.wingId;
        const visible = this.resolvedRows.slice(0, MAX_VISIBLE_ROWS);
        const L = PLAYER_DIRECTORY_LAYOUT;
        const rowH = ROW_HEIGHT - 2;

        visible.forEach((row, idx) => {
            const isSelected = idx === this.selectedIndex;
            const p = row.entry;
            const rowContainer = new PIXI.Container();
            rowContainer.position.set(0, idx * ROW_HEIGHT);
            rowContainer.eventMode = 'static';
            (rowContainer as { interactive?: boolean }).interactive = true;
            rowContainer.cursor = 'pointer';

            // Crisp rectangular (0px radius) EV Nova row inside PICT 8507 upper CRT well
            const bg = new PIXI.Graphics();
            bg.rect(0, 0, L.rows.width, rowH).fill({
                color: isSelected
                    ? CLASSIC_HUD_HEX.bgRowSelected
                    : (p.isOnline ? CLASSIC_HUD_HEX.bgRow : CLASSIC_HUD_HEX.bg),
                alpha: isSelected ? 0.96 : 0.86,
            });
            bg.stroke({
                width: 1,
                color: isSelected ? CLASSIC_HUD_HEX.borderBright : 0x262930,
                alpha: isSelected ? 0.95 : 0.75,
            });
            rowContainer.addChild(bg);

            const isSelf = isSelfDirectoryPilot(p, this.context.myPilotId);
            const inSameWing = Boolean(myWingId && p.wingId && myWingId === p.wingId);
            const primaryFill = isSelected
                ? CLASSIC_HUD_HEX.textPrimary
                : (p.isOnline ? CLASSIC_HUD_HEX.textPrimary : CLASSIC_HUD_HEX.textMuted);
            const secondaryFill = isSelected
                ? CLASSIC_HUD_HEX.accentSilver
                : (p.isOnline ? CLASSIC_HUD_HEX.textSecondary : CLASSIC_HUD_HEX.textMuted);
            const wingFill = inSameWing
                ? CLASSIC_HUD_HEX.accentGold
                : (p.wingId ? CLASSIC_HUD_HEX.accentSilver : CLASSIC_HUD_HEX.textMuted);

            const baseFont = isSelected ? SELECTED_ENTRY_FONT : ENTRY_FONT;
            const callsignText = `${isSelected ? '▶' : ' '} ${p.isOnline ? '●' : '○'} ${p.pilotName}${isSelf ? ' (YOU)' : ''}`;
            const shipText = p.shipName || 'Unknown';
            const systemText = p.isOnline
                ? row.systemName
                : (row.lastPlanetName ? `Docked: ${row.lastPlanetName}` : row.systemName);
            const wingText = inSameWing
                ? 'WING'
                : p.wingId
                    ? 'IN WING'
                    : (p.isOnline ? `${p.kills} kills` : 'OFFLINE');

            addClippedColumnText(
                rowContainer,
                callsignText,
                L.columns.callsign.x,
                4,
                L.columns.callsign.width,
                rowH,
                { ...baseFont, fill: primaryFill },
            );
            addClippedColumnText(
                rowContainer,
                shipText,
                L.columns.ship.x,
                4,
                L.columns.ship.width,
                rowH,
                { ...baseFont, fill: secondaryFill },
            );
            addClippedColumnText(
                rowContainer,
                systemText,
                L.columns.system.x,
                4,
                L.columns.system.width,
                rowH,
                { ...baseFont, fill: secondaryFill },
            );
            addClippedColumnText(
                rowContainer,
                wingText,
                L.columns.wing.x,
                4,
                L.columns.wing.width,
                rowH,
                { ...baseFont, fill: wingFill },
            );

            rowContainer.on('pointerdown', () => {
                this.transientStatus = `Selected ${p.pilotName} in ${row.systemName}.`;
                this.selectIndex(idx);
            });
            this.rowsContainer.addChild(rowContainer);
        });
        this.updateSummaryAndDetail();
    }

    override async show(input?: string | undefined): Promise<string | undefined> {
        this.transientStatus = '';
        this.statusText.text = '';
        void this.refresh();
        return super.show(input);
    }

    override destroy(): void {
        this.refreshSeq++;
        for (const node of [
            this.headerText,
            this.tableHeaderContainer,
            this.rowsContainer,
            this.rowsMask,
            this.emptyMessageText,
            this.statusText,
            this.statusMask,
            this.detailText,
            this.detailMask,
        ]) {
            if (!node.destroyed && !node.parent) {
                node.destroy({ children: true });
            }
        }
        super.destroy();
    }
}
