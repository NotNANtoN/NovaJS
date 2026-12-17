import { Observable } from 'rxjs';
import { GameData } from '../client/gamedata/GameData';
import { ControlEvent } from '../nova_plugin/controls_plugin';
import { EscortHireTerms } from '../nova_plugin/escort_plugin';
import { MAXIMUM_ESCORTS } from '../nova_plugin/escort_terms';
import { EscortContract } from '../nova_plugin/player_state';
import { DomModal, el, makeArtImage, makeUiButton } from '../ui/dom_ui';
import { MenuControls } from './menu_controls';

export interface EscortCandidate {
    id: string;
    shipType: string;
    terms: EscortHireTerms;
    shields: number;
    armor: number;
    speed: number;
    pictId?: string;
}

export interface HireEscortState {
    credits: number;
    roster: readonly EscortContract[];
    candidates: readonly EscortCandidate[];
    selectedCandidateIndex: number;
    statusMessage?: string;
    onHire?: (candidate: EscortCandidate) => boolean;
}

export const HIRE_BACKGROUND = 'nova:8507';

/**
 * Spaceport Bar Escort Hiring Dialog.
 */
export class HireEscortDialog extends DomModal<HireEscortState> {
    private stateData!: HireEscortState;
    private artSlotEl?: HTMLDivElement;
    private specsEl?: HTMLDivElement;
    private nextBtn?: HTMLButtonElement;
    private hireBtn?: HTMLButtonElement;

    constructor(
        gameData: GameData,
        controlEvents: Observable<ControlEvent>,
    ) {
        super(gameData, controlEvents, {
            title: 'Hire Escort',
            size: 'md',
            testId: 'hire-escort',
        });
        this.buildDom();
        this.controls = new MenuControls(controlEvents, {
            depart: () => this.done(),
        });
    }

    private buildDom(): void {
        if (!this.bodyEl || !this.footerEl) return;
        this.artSlotEl = el('div');
        this.specsEl = el('div', { className: 'nova-ui-field nova-ui-kv' });
        this.bodyEl.append(this.artSlotEl, this.specsEl);

        this.nextBtn = makeUiButton('Next Wingman', {
            variant: 'secondary',
            testId: 'hire-escort-next',
            onClick: () => this.nextCandidate(),
        });
        this.hireBtn = makeUiButton('Sign Contract', {
            testId: 'hire-escort-sign',
            onClick: () => this.executeHire(),
        });
        const doneBtn = makeUiButton('Done', {
            variant: 'secondary',
            testId: 'hire-escort-done',
            onClick: () => this.done(),
        });
        doneBtn.dataset.autofocus = 'true';
        this.footerEl.append(this.nextBtn, this.hireBtn, doneBtn);
    }

    private nextCandidate(): void {
        if (this.stateData.candidates.length > 1) {
            this.stateData.selectedCandidateIndex =
                (this.stateData.selectedCandidateIndex + 1) % this.stateData.candidates.length;
            this.stateData.statusMessage = 'Viewing next mercenary candidate.';
            this.render();
        }
    }

    private executeHire(): void {
        const candidate = this.stateData.candidates[this.stateData.selectedCandidateIndex];
        if (!candidate) {
            this.stateData.statusMessage = 'No mercenary candidates available for hire.';
            this.render();
            return;
        }
        if (this.stateData.roster.length >= MAXIMUM_ESCORTS) {
            this.stateData.statusMessage = `Fleet roster full! Maximum of ${MAXIMUM_ESCORTS} escorts allowed.`;
            this.render();
            return;
        }
        if (this.stateData.credits < candidate.terms.hirePrice) {
            this.stateData.statusMessage = `Insufficient credits! You need ${candidate.terms.hirePrice.toLocaleString()} cr.`;
            this.render();
            return;
        }
        const success = this.stateData.onHire?.(candidate);
        if (success !== false) {
            this.stateData.credits -= candidate.terms.hirePrice;
            this.stateData.statusMessage = `Contract signed! ${candidate.shipType} added to your escort formation.`;
        }
        this.render();
    }

    private render(): void {
        const data = this.stateData;
        const candidate = data.candidates[data.selectedCandidateIndex];
        this.setTitle(
            candidate ? `Mercenary Pilot: ${candidate.shipType}` : 'No Escorts Available',
            data.candidates.length > 0
                ? `Candidate ${data.selectedCandidateIndex + 1} of ${data.candidates.length}`
                : undefined,
        );
        if (this.artSlotEl) {
            this.artSlotEl.replaceChildren();
            const img = makeArtImage(candidate?.pictId, candidate?.shipType ?? 'Escort ship');
            if (img) this.artSlotEl.append(img);
        }
        if (this.specsEl) {
            const rows: Array<[string, string, string?]> = [
                ['Ship Class', candidate?.shipType ?? 'None'],
                ['Shields', `${candidate?.shields ?? 0}`],
                ['Armor', `${candidate?.armor ?? 0}`],
                ['Max Velocity', `${candidate?.speed ?? 0}`],
                ['Signing Fee', `${(candidate?.terms.hirePrice ?? 0).toLocaleString()} cr`, 'is-accent'],
                ['Daily Pay', `${(candidate?.terms.dailyPay ?? 0).toLocaleString()} cr/day`],
                ['Active Fleet', `${data.roster.length} / ${MAXIMUM_ESCORTS} escorts`],
                ['Your Credits', `${data.credits.toLocaleString()} cr`, 'is-good'],
            ];
            this.specsEl.replaceChildren(...rows.map(([label, value, cls]) =>
                el('div', { className: 'nova-ui-kv-item' },
                    el('span', { className: 'nova-ui-kv-label', textContent: label }),
                    el('span', { className: cls ? `nova-ui-kv-value ${cls}` : 'nova-ui-kv-value', textContent: value }),
                ),
            ));
        }
        this.setStatus(data.statusMessage ?? 'Mercenary pilot awaiting combat contract.');
        if (this.nextBtn) this.nextBtn.disabled = data.candidates.length <= 1;
        if (this.hireBtn) {
            this.hireBtn.disabled = !candidate
                || data.roster.length >= MAXIMUM_ESCORTS
                || data.credits < candidate.terms.hirePrice;
        }
    }

    override async show(input: HireEscortState): Promise<HireEscortState> {
        this.stateData = input;
        this.setInput(input);
        this.render();
        return super.show(input);
    }
}
