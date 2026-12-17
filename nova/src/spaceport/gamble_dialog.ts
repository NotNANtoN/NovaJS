import { Observable } from 'rxjs';
import { GameData } from '../client/gamedata/GameData';
import { ControlEvent } from '../nova_plugin/controls_plugin';
import { DomModal, el, makeUiButton } from '../ui/dom_ui';
import { MenuControls } from './menu_controls';

export interface GambleState {
    credits: number;
    lastWager: number;
    lastResult: string;
    totalWon: number;
    onCreditsChange?: (credits: number) => void;
}

export const GAMBLE_BACKGROUND = 'nova:8515';

/**
 * Spaceport Cantina Dice Gambling Dialog.
 */
export class GambleDialog extends DomModal<GambleState> {
    private stateData: GambleState = {
        credits: 10_000,
        lastWager: 0,
        lastResult: 'Place your wager against the house.',
        totalWon: 0,
    };

    private statsEl?: HTMLDivElement;
    private resultEl?: HTMLParagraphElement;
    private bet1kBtn?: HTMLButtonElement;
    private bet5kBtn?: HTMLButtonElement;

    constructor(
        gameData: GameData,
        controlEvents: Observable<ControlEvent>,
    ) {
        super(gameData, controlEvents, {
            title: 'Cantina High-Stakes Gambling',
            subtitle: 'Roll 2d6 against the house dealer. Highest roll wins!',
            size: 'sm',
            testId: 'gamble',
        });
        this.buildDom();
        this.controls = new MenuControls(controlEvents, {
            depart: () => this.done(),
        });
    }

    private buildDom(): void {
        if (!this.bodyEl || !this.footerEl) return;
        this.statsEl = el('div', { className: 'nova-ui-field nova-ui-kv' });
        this.resultEl = el('p', { className: 'nova-ui-field nova-ui-pre' });
        this.bodyEl.append(this.statsEl, this.resultEl);

        this.bet1kBtn = makeUiButton('Bet 1,000', {
            testId: 'gamble-bet-1000',
            onClick: () => this.playRound(1_000),
        });
        this.bet5kBtn = makeUiButton('Bet 5,000', {
            testId: 'gamble-bet-5000',
            onClick: () => this.playRound(5_000),
        });
        const leaveBtn = makeUiButton('Leave', {
            variant: 'secondary',
            testId: 'gamble-leave',
            onClick: () => this.done(),
        });
        leaveBtn.dataset.autofocus = 'true';
        this.footerEl.append(this.bet1kBtn, this.bet5kBtn, leaveBtn);
    }

    private playRound(wager: number): void {
        if (this.stateData.credits < wager) {
            this.stateData.lastResult = `You need at least ${wager.toLocaleString()} credits to place this wager!`;
            this.render();
            return;
        }

        const playerRoll = (Math.floor(Math.random() * 6) + 1) + (Math.floor(Math.random() * 6) + 1);
        const houseRoll = (Math.floor(Math.random() * 6) + 1) + (Math.floor(Math.random() * 6) + 1);

        this.stateData.lastWager = wager;

        if (playerRoll > houseRoll) {
            this.stateData.credits += wager;
            this.stateData.totalWon += wager;
            this.stateData.lastResult = `Victory! You rolled a ${playerRoll} against the house's ${houseRoll}. Won ${wager.toLocaleString()} credits!`;
        } else if (playerRoll < houseRoll) {
            this.stateData.credits -= wager;
            this.stateData.totalWon -= wager;
            this.stateData.lastResult = `House wins. The dealer rolled a ${houseRoll} against your ${playerRoll}. Lost ${wager.toLocaleString()} credits.`;
        } else {
            this.stateData.lastResult = `Standoff! Both rolled a ${playerRoll}. Bets returned.`;
        }

        this.stateData.onCreditsChange?.(this.stateData.credits);
        this.render();
    }

    private render(): void {
        const data = this.stateData;
        if (this.statsEl) {
            const netClass = data.totalWon >= 0 ? 'is-good' : 'is-danger';
            const rows: Array<[string, string, string?]> = [
                ['Credits', `${data.credits.toLocaleString()} cr`, 'is-accent'],
                ['Last Wager', data.lastWager > 0 ? `${data.lastWager.toLocaleString()} cr` : 'None'],
                ['Session Net', `${data.totalWon >= 0 ? '+' : ''}${data.totalWon.toLocaleString()} cr`, netClass],
            ];
            this.statsEl.replaceChildren(...rows.map(([label, value, cls]) =>
                el('div', { className: 'nova-ui-kv-item' },
                    el('span', { className: 'nova-ui-kv-label', textContent: label }),
                    el('span', { className: cls ? `nova-ui-kv-value ${cls}` : 'nova-ui-kv-value', textContent: value }),
                ),
            ));
        }
        if (this.resultEl) {
            this.resultEl.textContent = data.lastResult;
        }
        if (this.bet1kBtn) this.bet1kBtn.disabled = data.credits < 1_000;
        if (this.bet5kBtn) this.bet5kBtn.disabled = data.credits < 5_000;
    }

    override async show(input: GambleState): Promise<GambleState> {
        this.stateData = input;
        this.setInput(input);
        this.render();
        return super.show(input);
    }
}
