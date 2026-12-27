import { Observable } from 'rxjs';
import * as PIXI from 'pixi.js';
import { GameData } from '../client/gamedata/GameData';
import { ControlEvent } from '../nova_plugin/controls_plugin';
import { EscortHireTerms } from '../nova_plugin/escort_plugin';
import { MAXIMUM_ESCORTS } from '../nova_plugin/escort_terms';
import { EscortContract } from '../nova_plugin/player_state';
import { ClassicDialog, CLASSIC_MAC_FONT } from './classic_dialog';
import { pictDisplayScale, shipyardInfoPictId } from './shipyard_info_content';

export interface EscortCandidate {
    id: string;
    shipType: string;
    terms: EscortHireTerms;
    shields: number;
    armor: number;
    speed: number;
    cargoCapacity?: number;
    pictId?: string;
}

type HireEscortHandlerResult =
    | boolean
    | {
        ok: boolean;
        credits?: number;
        roster?: readonly EscortContract[];
        message?: string;
    };

export interface HireEscortState {
    credits: number;
    roster: readonly EscortContract[];
    candidates: readonly EscortCandidate[];
    selectedCandidateIndex: number;
    statusMessage?: string;
    onHire?: (candidate: EscortCandidate) => HireEscortHandlerResult | Promise<HireEscortHandlerResult>;
}

export const HIRE_BACKGROUND = 'nova:8507';

/**
 * Non-overlapping retail Button layout inside PICT 8507's lower-right metal
 * deck (x in [-24, +296], clear of the lower-left well ending at x = -47).
 * Each Button adds 26px of left+right caps around `width`:
 *   next: [-22,  +86] (108px)
 *   hire: [+94, +202] (108px, +8px gap)
 *   done: [+210,+292] (82px,  +8px gap, <= +307 right edge)
 */
export const HIRE_ESCORT_BUTTON_LAYOUT = {
    next: { x: -22, y: 214, width: 82 },
    hire: { x: 94, y: 214, width: 82 },
    done: { x: 210, y: 214, width: 56 },
} as const;

const SHIP_PICT_CENTER = { x: 0, y: -116 } as const;
const SHIP_PICT_MAX = { width: 548, height: 224 } as const;
const STAT_BAND_Y = 34;
const DIVIDER_STRIP_Y = 147;

/**
 * Authentic Classic Mac OS Spaceport Bar Escort Hiring Dialog on PICT 8507.
 */
export class HireEscortDialog extends ClassicDialog<HireEscortState> {
    private stateData!: HireEscortState;
    private readonly pictContainer = new PIXI.Container();
    private readonly specsContainer = new PIXI.Container();
    private readonly termsContainer = new PIXI.Container();
    private readonly dividerLine = new PIXI.Graphics();
    private readonly statusMask = new PIXI.Graphics();
    private readonly lowerNoteMask = new PIXI.Graphics();
    private statusTextNode?: PIXI.Text;
    private lowerNoteNode?: PIXI.Text;
    private pictLoadSeq = 0;
    private loadedPictCandidateId?: string;
    private dialogOpen = false;
    private hiring = false;

    constructor(
        gameData: GameData,
        controlEvents: Observable<ControlEvent>,
    ) {
        super(gameData, controlEvents, {
            background: HIRE_BACKGROUND,
            title: data => {
                const candidate = data.candidates[data.selectedCandidateIndex];
                return candidate ? `Mercenary Pilot: ${candidate.shipType}` : 'No Escorts Available';
            },
            titlePosition: { x: 0, y: -254 },
            titleStyle: {
                fontFamily: 'Geneva, Chicago, Arial, sans-serif',
                fontSize: 12,
                fontWeight: 'bold',
                fill: 0xffffff,
                align: 'center',
            },
            sections: [
                {
                    type: 'custom',
                    id: 'hireContent',
                    preserveChildren: true,
                    render: (container) => {
                        if (container.children.length === 0) {
                            this.mountLayout(container);
                        }
                        this.refreshView();
                    },
                },
            ],
            buttons: [
                {
                    id: 'next',
                    label: 'Next Wingman',
                    width: HIRE_ESCORT_BUTTON_LAYOUT.next.width,
                    position: {
                        x: HIRE_ESCORT_BUTTON_LAYOUT.next.x,
                        y: HIRE_ESCORT_BUTTON_LAYOUT.next.y,
                    },
                    keepOpen: true,
                    action: async () => {
                        if (this.hiring) return this.stateData;
                        if (this.stateData.candidates.length > 1) {
                            this.stateData.selectedCandidateIndex =
                                (this.stateData.selectedCandidateIndex + 1) % this.stateData.candidates.length;
                            this.stateData.statusMessage = 'Viewing next mercenary candidate.';
                            this.refreshView();
                        }
                        return this.stateData;
                    },
                },
                {
                    id: 'hire',
                    label: 'Sign Contract',
                    width: HIRE_ESCORT_BUTTON_LAYOUT.hire.width,
                    position: {
                        x: HIRE_ESCORT_BUTTON_LAYOUT.hire.x,
                        y: HIRE_ESCORT_BUTTON_LAYOUT.hire.y,
                    },
                    keepOpen: true,
                    action: async () => {
                        await this.executeHire();
                        this.refreshView();
                        return this.stateData;
                    },
                },
                {
                    id: 'done',
                    label: 'Done',
                    width: HIRE_ESCORT_BUTTON_LAYOUT.done.width,
                    position: {
                        x: HIRE_ESCORT_BUTTON_LAYOUT.done.x,
                        y: HIRE_ESCORT_BUTTON_LAYOUT.done.y,
                    },
                    isDefault: true,
                    isCancel: true,
                    action: async () => {
                        return this.stateData;
                    },
                },
            ],
        });
    }

    private mountLayout(container: PIXI.Container): void {
        this.pictContainer.label = 'HireEscortShipPict';
        this.pictContainer.position.set(SHIP_PICT_CENTER.x, SHIP_PICT_CENTER.y);

        this.dividerLine.clear();
        this.dividerLine
            .moveTo(-290, STAT_BAND_Y - 8)
            .lineTo(290, STAT_BAND_Y - 8)
            .stroke({ color: 0x444850, width: 1, alpha: 0.85 });

        this.specsContainer.position.set(-280, STAT_BAND_Y);
        this.termsContainer.position.set(16, STAT_BAND_Y);

        if (!this.statusTextNode || this.statusTextNode.destroyed) {
            this.statusTextNode = new PIXI.Text({
                text: '',
                style: {
                    ...CLASSIC_MAC_FONT,
                    fontSize: 10,
                    fill: 0xe8df7a,
                    align: 'center',
                    wordWrap: true,
                    wordWrapWidth: 580,
                },
            });
            this.statusTextNode.position.set(-290, DIVIDER_STRIP_Y);
            this.statusMask.clear();
            this.statusMask.rect(-290, DIVIDER_STRIP_Y, 580, 18).fill(0xffffff);
            this.statusTextNode.mask = this.statusMask;
        }

        if (!this.lowerNoteNode || this.lowerNoteNode.destroyed) {
            this.lowerNoteNode = new PIXI.Text({
                text: '',
                style: {
                    ...CLASSIC_MAC_FONT,
                    fontSize: 9,
                    fill: 0xc8ccd2,
                    lineHeight: 14,
                    wordWrap: true,
                    wordWrapWidth: 244,
                },
            });
            this.lowerNoteNode.position.set(-290, 180);
            this.lowerNoteMask.clear();
            this.lowerNoteMask.rect(-290, 180, 244, 78).fill(0xffffff);
            this.lowerNoteNode.mask = this.lowerNoteMask;
        }

        container.addChild(
            this.pictContainer,
            this.dividerLine,
            this.specsContainer,
            this.termsContainer,
            this.statusMask,
            this.statusTextNode,
            this.lowerNoteMask,
            this.lowerNoteNode,
        );
    }

    private renderColumnRows(
        parent: PIXI.Container,
        colWidth: number,
        rows: ReadonlyArray<{ label: string; value: string; labelColor?: number; valueColor?: number }>,
    ): void {
        for (const child of parent.removeChildren()) {
            child.destroy({ children: true });
        }
        let y = 0;
        for (const row of rows) {
            const labelNode = new PIXI.Text({
                text: row.label,
                style: {
                    ...CLASSIC_MAC_FONT,
                    fontSize: 10.5,
                    fill: row.labelColor ?? 0xb8b8b8,
                },
            });
            labelNode.position.set(0, y);

            const valueNode = new PIXI.Text({
                text: row.value,
                style: {
                    ...CLASSIC_MAC_FONT,
                    fontSize: 10.5,
                    fontWeight: 'bold',
                    fill: row.valueColor ?? 0xffffff,
                },
            });
            valueNode.position.set(colWidth, y);
            parent.addChild(labelNode, valueNode);
            y += 20;
        }
    }

    private async renderCandidatePict(candidate: EscortCandidate | undefined): Promise<void> {
        if (
            candidate
            && candidate.id === this.loadedPictCandidateId
            && this.pictContainer.children.length > 0
        ) {
            return;
        }
        const seq = ++this.pictLoadSeq;
        this.loadedPictCandidateId = undefined;
        for (const child of this.pictContainer.removeChildren()) {
            child.destroy({ children: true });
        }
        if (!candidate) {
            return;
        }

        const pictIds: string[] = [];
        const addUnique = (id: string | undefined) => {
            if (id && !pictIds.includes(id)) pictIds.push(id);
        };
        try {
            const ship = await this.gameData.data.Ship?.get(candidate.id);
            if (ship) {
                addUnique(shipyardInfoPictId(ship));
                addUnique(ship.pict);
            }
        } catch {
            // Fall back to candidate.pictId when ship catalog lookup is absent
        }
        addUnique(candidate.pictId);

        for (const pictId of pictIds) {
            if (
                seq !== this.pictLoadSeq
                || this.container.destroyed
                || this.pictContainer.destroyed
                || !this.dialogOpen
            ) {
                return;
            }
            try {
                const texture = await this.gameData.textureFromPictAsync(pictId);
                if (
                    seq !== this.pictLoadSeq
                    || this.container.destroyed
                    || this.pictContainer.destroyed
                    || !this.dialogOpen
                ) {
                    return;
                }
                if (texture && texture !== PIXI.Texture.EMPTY && texture.width > 1 && texture.height > 1) {
                    const sprite = new PIXI.Sprite(texture);
                    sprite.anchor.set(0.5);
                    sprite.scale.set(pictDisplayScale(
                        texture.width,
                        texture.height,
                        SHIP_PICT_MAX.width,
                        SHIP_PICT_MAX.height,
                    ));
                    this.pictContainer.addChild(sprite);
                    this.loadedPictCandidateId = candidate.id;
                    return;
                }
            } catch {
                // Try next fallback pict id
            }
        }
    }

    private refreshView(): void {
        const data = this.stateData;
        if (!data || this.container.destroyed) return;
        const candidate = data.candidates[data.selectedCandidateIndex];
        this.getTitleText().text = candidate
            ? `Mercenary Pilot: ${candidate.shipType}`
            : 'No Escorts Available';

        const cargoTons = Math.max(0, Math.floor(candidate?.cargoCapacity ?? 0));
        this.renderColumnRows(this.specsContainer, 118, [
            { label: 'Ship Class:', value: candidate?.shipType ?? 'None' },
            { label: 'Shields / Armor:', value: `${candidate?.shields ?? 0} / ${candidate?.armor ?? 0}` },
            { label: 'Max Velocity:', value: `${candidate?.speed ?? 0}` },
            {
                label: 'Cargo Hold:',
                value: cargoTons > 0 ? `+${cargoTons.toLocaleString()} tons` : '0 tons',
                ...(cargoTons > 0 ? { valueColor: 0xe8df7a } : {}),
            },
        ]);

        this.renderColumnRows(this.termsContainer, 118, [
            {
                label: 'Signing Fee:',
                value: `${(candidate?.terms.hirePrice ?? 0).toLocaleString()} cr`,
                labelColor: 0xe8df7a,
                valueColor: 0xe8df7a,
            },
            {
                label: 'Daily Pay:',
                value: `${(candidate?.terms.dailyPay ?? 0).toLocaleString()} cr/day`,
            },
            {
                label: 'Active Fleet:',
                value: `${data.roster.length} / ${MAXIMUM_ESCORTS} escorts`,
            },
            {
                label: 'Your Credits:',
                value: `${data.credits.toLocaleString()} cr`,
                labelColor: 0xe8df7a,
                valueColor: 0xe8df7a,
            },
        ]);

        if (this.statusTextNode && !this.statusTextNode.destroyed) {
            this.statusTextNode.text = data.statusMessage
                ?? 'Mercenary pilot awaiting combat contract.';
        }

        if (this.lowerNoteNode && !this.lowerNoteNode.destroyed) {
            const count = data.candidates.length;
            this.lowerNoteNode.text = count > 0
                ? `ESCORT BRIEFING (${data.selectedCandidateIndex + 1} of ${count})\nHired wingmen escort your ship through hyperspace and draw daily pay automatically.`
                : 'ESCORT BRIEFING\nNo mercenary captains are looking for work at this spaceport today.';
        }

        const nextBtn = this.getButton('next');
        if (nextBtn) {
            nextBtn.state = (!this.hiring && data.candidates.length > 1) ? 'normal' : 'grey';
        }
        const hireBtn = this.getButton('hire');
        if (hireBtn) {
            hireBtn.state = (!this.hiring && candidate) ? 'normal' : 'grey';
        }

        void this.renderCandidatePict(candidate);
    }

    private async executeHire(): Promise<void> {
        if (this.hiring) return;
        const candidate = this.stateData.candidates[this.stateData.selectedCandidateIndex];
        if (!candidate) {
            this.stateData.statusMessage = 'No mercenary candidates available for hire.';
            return;
        }

        if (this.stateData.roster.length >= MAXIMUM_ESCORTS) {
            this.stateData.statusMessage = `Fleet roster full! Maximum of ${MAXIMUM_ESCORTS} escorts allowed.`;
            return;
        }

        if (this.stateData.credits < candidate.terms.hirePrice) {
            this.stateData.statusMessage = `Insufficient credits! You need ${candidate.terms.hirePrice.toLocaleString()} cr.`;
            return;
        }

        this.hiring = true;
        this.stateData.statusMessage = `Signing contract with ${candidate.shipType}...`;
        this.refreshView();
        try {
            const raw = await this.stateData.onHire?.(candidate);
            const normalized = typeof raw === 'object' && raw !== null
                ? raw
                : { ok: raw !== false };
            if (normalized.credits !== undefined) {
                this.stateData.credits = normalized.credits;
            }
            if (normalized.roster !== undefined) {
                this.stateData.roster = normalized.roster;
            }
            if (normalized.ok) {
                if (normalized.credits === undefined) {
                    this.stateData.credits = Math.max(0, this.stateData.credits - candidate.terms.hirePrice);
                }
                const cargoTons = Math.max(0, Math.floor(candidate.cargoCapacity ?? 0));
                this.stateData.statusMessage = normalized.message
                    ?? (cargoTons > 0
                        ? `Contract signed! ${candidate.shipType} joined your fleet (+${cargoTons.toLocaleString()} tons cargo).`
                        : `Contract signed! ${candidate.shipType} added to your escort formation.`);
            } else {
                this.stateData.statusMessage = normalized.message
                    ?? 'Unable to sign contract — fleet roster full or unavailable.';
            }
        } finally {
            this.hiring = false;
        }
    }

    override async show(input: HireEscortState): Promise<HireEscortState> {
        this.stateData = input;
        this.dialogOpen = true;
        try {
            return await super.show(input);
        } finally {
            this.dialogOpen = false;
            this.pictLoadSeq++;
        }
    }

    override destroy(): void {
        this.dialogOpen = false;
        this.pictLoadSeq++;
        this.loadedPictCandidateId = undefined;
        for (const node of [
            this.pictContainer,
            this.specsContainer,
            this.termsContainer,
            this.dividerLine,
            this.statusMask,
            this.lowerNoteMask,
            this.statusTextNode,
            this.lowerNoteNode,
        ]) {
            if (node && !node.destroyed && !node.parent) {
                node.destroy({ children: true });
            }
        }
        super.destroy();
    }
}
