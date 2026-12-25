import { Observable } from 'rxjs';
import * as PIXI from 'pixi.js';
import { GameData } from '../client/gamedata/GameData';
import { ControlEvent } from '../nova_plugin/controls_plugin';
import { ClassicDialog, CLASSIC_MAC_FONT } from './classic_dialog';

export interface GambleState {
    credits: number;
    lastWager: number;
    lastResult: string;
    totalWon: number;
    onCreditsChange?: (credits: number) => void;
}

export const GAMBLE_BACKGROUND = 'nova:8515';

/**
 * Non-overlapping retail Button layout inside PICT 8515's footer strip.
 * Each Button adds 26px of caps around `width`:
 *   bet1000: [-126, -52] (74px)
 *   bet5000: [ -37, +37] (74px, +15px gap)
 *   leave:   [ +52,+126] (74px, +15px gap)
 */
export const GAMBLE_BUTTON_LAYOUT = {
    bet1000: { x: -126, y: 56, width: 48 },
    bet5000: { x: -37, y: 56, width: 48 },
    leave: { x: 52, y: 56, width: 48 },
} as const;

/**
 * Authentic Classic Mac OS Spaceport Cantina Dice Gambling Dialog.
 */
export class GambleDialog extends ClassicDialog<GambleState> {
    private stateData: GambleState = {
        credits: 10_000,
        lastWager: 0,
        lastResult: 'Place your wager against the house.',
        totalWon: 0,
    };

    private readonly statsContainer = new PIXI.Container();
    private resultTextNode?: PIXI.Text;

    constructor(
        gameData: GameData,
        controlEvents: Observable<ControlEvent>,
    ) {
        super(gameData, controlEvents, {
            background: GAMBLE_BACKGROUND,
            title: () => 'Cantina High-Stakes Gambling',
            titlePosition: { x: 0, y: -72 },
            subtitle: () => 'Roll 2d6 against the house dealer. Highest roll wins!',
            subtitlePosition: { x: 0, y: -52 },
            sections: [
                {
                    type: 'custom',
                    id: 'gamblePane',
                    preserveChildren: true,
                    render: (container) => {
                        this.statsContainer.position.set(-140, -32);
                        if (!this.resultTextNode || this.resultTextNode.destroyed) {
                            this.resultTextNode = new PIXI.Text({
                                text: '',
                                style: {
                                    ...CLASSIC_MAC_FONT,
                                    fontSize: 10,
                                    lineHeight: 12,
                                    fill: 0xffffff,
                                    align: 'center',
                                    wordWrap: true,
                                    wordWrapWidth: 276,
                                },
                            });
                            this.resultTextNode.anchor.set(0.5, 0);
                            this.resultTextNode.position.set(0, 18);
                        }
                        container.addChild(this.statsContainer, this.resultTextNode);
                        this.refreshView();
                    },
                },
            ],
            buttons: [
                {
                    id: 'bet1000',
                    label: 'Bet 1,000',
                    width: GAMBLE_BUTTON_LAYOUT.bet1000.width,
                    position: {
                        x: GAMBLE_BUTTON_LAYOUT.bet1000.x,
                        y: GAMBLE_BUTTON_LAYOUT.bet1000.y,
                    },
                    keepOpen: true,
                    action: async () => {
                        this.playRound(1_000);
                        return this.stateData;
                    },
                },
                {
                    id: 'bet5000',
                    label: 'Bet 5,000',
                    width: GAMBLE_BUTTON_LAYOUT.bet5000.width,
                    position: {
                        x: GAMBLE_BUTTON_LAYOUT.bet5000.x,
                        y: GAMBLE_BUTTON_LAYOUT.bet5000.y,
                    },
                    keepOpen: true,
                    action: async () => {
                        this.playRound(5_000);
                        return this.stateData;
                    },
                },
                {
                    id: 'leave',
                    label: 'Leave',
                    width: GAMBLE_BUTTON_LAYOUT.leave.width,
                    position: {
                        x: GAMBLE_BUTTON_LAYOUT.leave.x,
                        y: GAMBLE_BUTTON_LAYOUT.leave.y,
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

    private refreshView(): void {
        if (this.container.destroyed) return;
        for (const child of this.statsContainer.removeChildren()) {
            child.destroy({ children: true });
        }
        const rows: ReadonlyArray<{ label: string; value: string; color: number }> = [
            {
                label: 'Credits:',
                value: `${this.stateData.credits.toLocaleString()} cr`,
                color: 0xe8df7a,
            },
            {
                label: 'Last Wager:',
                value: this.stateData.lastWager > 0
                    ? `${this.stateData.lastWager.toLocaleString()} cr`
                    : 'None',
                color: 0xc8ccd2,
            },
            {
                label: 'Session Net:',
                value: `${this.stateData.totalWon >= 0 ? '+' : ''}${this.stateData.totalWon.toLocaleString()} cr`,
                color: 0xe8df7a,
            },
        ];
        let y = 0;
        for (const row of rows) {
            const labelNode = new PIXI.Text({
                text: row.label,
                style: {
                    ...CLASSIC_MAC_FONT,
                    fill: row.color,
                },
            });
            labelNode.position.set(0, y);
            const valueNode = new PIXI.Text({
                text: row.value,
                style: {
                    ...CLASSIC_MAC_FONT,
                    fill: 0xffffff,
                    fontWeight: 'bold',
                },
            });
            valueNode.position.set(140, y);
            this.statsContainer.addChild(labelNode, valueNode);
            y += 16;
        }

        if (this.resultTextNode && !this.resultTextNode.destroyed) {
            this.resultTextNode.text = this.stateData.lastResult;
        }
    }

    private playRound(wager: number): void {
        if (this.stateData.credits < wager) {
            this.stateData.lastResult = `You need at least ${wager.toLocaleString()} credits to place this wager!`;
            this.refreshView();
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
        this.refreshView();
    }

    override async show(input: GambleState): Promise<GambleState> {
        this.stateData = input;
        return super.show(input);
    }

    override destroy(): void {
        for (const node of [this.statsContainer, this.resultTextNode]) {
            if (node && !node.destroyed && !node.parent) {
                node.destroy({ children: true });
            }
        }
        super.destroy();
    }
}
