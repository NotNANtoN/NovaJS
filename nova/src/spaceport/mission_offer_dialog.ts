import { MissionData } from 'novadatainterface/MissionData';
import { Observable } from 'rxjs';
import { GameData } from '../client/gamedata/GameData';
import { ControlEvent } from '../nova_plugin/controls_plugin';
import { DomModal, el, makeArtImage, makeUiButton, setElementVisible } from '../ui/dom_ui';
import { MenuControls } from './menu_controls';

// Retail PICT 8521 (upper, 441x9), 8522 (middle, 441x365), 8523 (lower, 441x40)
// "Mission offer" 3-piece dialog frame (total 441x414)
export const MISSION_OFFER_FRAME = {
    width: 441,
    height: 414,
    topHeight: 9,
    middleHeight: 365,
    bottomHeight: 40,
} as const;

export interface MissionOfferPrompt {
    mission: MissionData;
    title: string;
    text: string;
    payText?: string;
    cargoText?: string;
    acceptLabel?: string;
    refuseLabel?: string;
    canRefuse?: boolean;
    accepted?: boolean;
}

export class MissionOfferDialog extends DomModal<MissionOfferPrompt> {
    private textEl?: HTMLPreElement;
    private graphicSlotEl?: HTMLDivElement;
    private refuseBtn?: HTMLButtonElement;
    private acceptBtn?: HTMLButtonElement;
    private canRefuseCurrent = true;

    constructor(
        gameData: GameData,
        controlEvents: Observable<ControlEvent>,
    ) {
        super(gameData, controlEvents, {
            title: 'Mission Offer',
            size: 'md',
            showCloseButton: false,
            testId: 'mission-offer',
        });
        this.buildDom();
        this.controls = new MenuControls(controlEvents, {
            depart: () => this.onEscape(),
            fullscreen: () => this.choose(true),
        });
    }

    private buildDom(): void {
        if (!this.bodyEl || !this.footerEl) return;
        this.textEl = el('pre', { className: 'nova-ui-pre nova-ui-brief-text nova-ui-scroll' });
        this.graphicSlotEl = el('div');
        this.bodyEl.append(
            el('div', { className: 'nova-ui-field nova-ui-brief-layout' },
                this.textEl,
                this.graphicSlotEl,
            ),
        );

        this.refuseBtn = makeUiButton('Refuse', {
            variant: 'secondary',
            testId: 'mission-offer-refuse',
            onClick: () => this.choose(false),
        });
        this.acceptBtn = makeUiButton('Accept', {
            testId: 'mission-offer-accept',
            onClick: () => this.choose(true),
        });
        this.acceptBtn.dataset.autofocus = 'true';
        this.footerEl.append(this.refuseBtn, this.acceptBtn);
    }

    private choose(accepted: boolean): void {
        if (this.input) {
            this.input.accepted = accepted;
        }
        this.done();
    }

    protected override onEscape(): void {
        if (this.canRefuseCurrent) {
            this.choose(false);
        } else {
            this.choose(true);
        }
    }

    protected override onEnter(): void {
        this.choose(true);
    }

    override async show(prompt: MissionOfferPrompt): Promise<MissionOfferPrompt> {
        this.setInput(prompt);
        this.render(prompt);
        return super.show(prompt);
    }

    private render(prompt: MissionOfferPrompt): void {
        this.setTitle(prompt.title);
        if (this.textEl) {
            this.textEl.textContent = prompt.text;
        }
        if (this.graphicSlotEl) {
            this.graphicSlotEl.replaceChildren();
            if (prompt.mission.briefGraphic && prompt.mission.briefGraphic > 0) {
                const img = makeArtImage(
                    `nova:${prompt.mission.briefGraphic}`,
                    prompt.title,
                    'nova-ui-brief-graphic',
                );
                if (img) this.graphicSlotEl.append(img);
            }
        }
        const metaParts: string[] = [];
        if (prompt.payText) metaParts.push(`Payment: ${prompt.payText}`);
        if (prompt.cargoText) metaParts.push(`Cargo: ${prompt.cargoText}`);
        this.setStatus(metaParts.join('   '));

        this.canRefuseCurrent = prompt.canRefuse !== false && Boolean(prompt.refuseLabel);
        setElementVisible(this.refuseBtn, this.canRefuseCurrent);
        if (this.refuseBtn && this.canRefuseCurrent) {
            this.refuseBtn.textContent = prompt.refuseLabel || 'Refuse';
        }
        if (this.acceptBtn) {
            this.acceptBtn.textContent = prompt.acceptLabel
                || (this.canRefuseCurrent ? 'Accept' : 'OK');
        }
    }
}
