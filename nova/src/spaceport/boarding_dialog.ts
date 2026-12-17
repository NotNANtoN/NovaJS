import { Observable } from 'rxjs';
import { GameData } from '../client/gamedata/GameData';
import { BoardingDialogResource } from '../nova_plugin/boarding_plugin';
import { ControlEvent } from '../nova_plugin/controls_plugin';
import { DomModal, el, makeUiButton } from '../ui/dom_ui';
import { MenuControls } from './menu_controls';

export { BoardingDialogResource };

// Retail PICT 8515 "Plunder"
export const PLUNDER_BACKGROUND = 'nova:8515';

export interface BoardingTargetInfo {
    uuid: string;
    shipName: string;
    shipType: string;
    credits: number;
    cargoTons: number;
    crew: number;
    isDerelict?: boolean;
    captureOddsPercent?: number;
}

export type BoardingAction = 'plunder' | 'capture' | 'commandeer' | 'leave';

export interface BoardingDialogResult {
    action: BoardingAction;
    targetUuid: string;
}

export class BoardingDialog extends DomModal<BoardingTargetInfo> {
    private selectedAction: BoardingAction = 'leave';
    private readonly onAction?: (result: BoardingDialogResult) => void;
    private specsEl?: HTMLDivElement;

    constructor(
        gameData: GameData,
        controlEvents: Observable<ControlEvent>,
        onAction?: (result: BoardingDialogResult) => void,
    ) {
        super(gameData, controlEvents, {
            title: 'Boarding Vessel',
            size: 'sm',
            testId: 'boarding',
        });
        this.onAction = onAction;
        this.buildDom();

        this.controls = new MenuControls(controlEvents, {
            depart: () => this.choose('leave'),
        });
    }

    private buildDom(): void {
        if (!this.bodyEl || !this.footerEl) return;
        this.specsEl = el('div', { className: 'nova-ui-field nova-ui-kv' });
        this.bodyEl.append(this.specsEl);

        const plunderBtn = makeUiButton('Plunder', {
            testId: 'boarding-plunder',
            onClick: () => this.choose('plunder'),
        });
        const captureBtn = makeUiButton('Add to Fleet', {
            testId: 'boarding-capture',
            onClick: () => this.choose('capture'),
        });
        const commandeerBtn = makeUiButton('Take Over', {
            variant: 'danger',
            testId: 'boarding-commandeer',
            onClick: () => this.choose('commandeer'),
        });
        const leaveBtn = makeUiButton('Leave', {
            variant: 'secondary',
            testId: 'boarding-leave',
            onClick: () => this.choose('leave'),
        });
        leaveBtn.dataset.autofocus = 'true';
        this.footerEl.append(plunderBtn, captureBtn, commandeerBtn, leaveBtn);
    }

    private choose(action: BoardingAction): void {
        this.selectedAction = action;
        if (this.input) {
            this.onAction?.({ action, targetUuid: this.input.uuid });
        }
        this.done();
    }

    protected override onEscape(): void {
        this.choose('leave');
    }

    protected override onEnter(): void {
        this.choose('leave');
    }

    override async show(input: BoardingTargetInfo): Promise<BoardingTargetInfo> {
        this.selectedAction = 'leave';
        this.setInput(input);
        this.render(input);
        return super.show(input);
    }

    private render(info: BoardingTargetInfo): void {
        const odds = info.captureOddsPercent ?? (info.isDerelict ? 65 : 25);
        this.setTitle(
            `Boarding: ${info.shipName || info.shipType}`,
            info.isDerelict
                ? `Abandoned Derelict · Capture Odds: ${odds}% (Fail = Explodes)`
                : `Vessel Disabled · Capture Odds: ${odds}% (Fail = Explodes)`,
        );
        if (!this.specsEl) return;
        const rows: Array<[string, string, string?]> = [
            ['Class', info.shipType],
            ['Hold Cargo', `${info.cargoTons} tons`],
            ['Credits', `${info.credits.toLocaleString()} cr`, 'is-accent'],
            [
                'Crew',
                info.isDerelict ? `0 (${odds}% capture)` : `${info.crew} defenders (${odds}% capture)`,
            ],
        ];
        this.specsEl.replaceChildren(...rows.map(([label, value, cls]) =>
            el('div', { className: 'nova-ui-kv-item' },
                el('span', { className: 'nova-ui-kv-label', textContent: label }),
                el('span', { className: cls ? `nova-ui-kv-value ${cls}` : 'nova-ui-kv-value', textContent: value }),
            ),
        ));
    }

    getSelectedAction(): BoardingAction {
        return this.selectedAction;
    }
}
