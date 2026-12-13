import { Observable } from 'rxjs';
import * as PIXI from 'pixi.js';
import { GameData } from '../client/gamedata/GameData';
import { ControlEvent } from '../nova_plugin/controls_plugin';
import {
    MAX_ACTIVE_SANDBOX_BOUNTIES,
    SandboxBountyOffer,
} from '../nova_plugin/sandbox_bounty';
import { ClassicDialog, CLASSIC_MAC_FONT } from './classic_dialog';
import { HIRE_BACKGROUND } from './hire_escort_dialog';

export interface BountyBoardDialogState {
    offers: readonly SandboxBountyOffer[];
    selectedIndex: number;
    activeBountyIds: ReadonlySet<string>;
    activeCount: number;
    statusMessage?: string;
    onAccept?: (offer: SandboxBountyOffer) => { accepted: boolean; reason?: string };
}

/**
 * Spaceport Bar Bounty Board dialog for Freelancer Sandbox mode.
 * Displays 3–5 huntable named NPC ace / pirate lord contracts in nearby
 * systems with threat tier, ship class, payout, and combat rating bonus.
 */
export class BountyBoardDialog extends ClassicDialog<BountyBoardDialogState> {
    private stateData!: BountyBoardDialogState;
    private statusTextNode?: PIXI.Text;

    constructor(
        gameData: GameData,
        controlEvents: Observable<ControlEvent>,
    ) {
        super(gameData, controlEvents, {
            background: HIRE_BACKGROUND,
            title: data => {
                const offer = data.offers[data.selectedIndex];
                return offer
                    ? `Bounty Board: ${offer.targetName}`
                    : 'Bounty Board — No Active Postings';
            },
            titlePosition: { x: 0, y: -248 },
            titleStyle: {
                fontFamily: 'Geneva, Chicago, Arial, sans-serif',
                fontSize: 12,
                fontWeight: 'bold',
                fill: 0xffd288,
                align: 'center',
            },
            sections: [
                {
                    type: 'columns',
                    id: 'targetInfo',
                    position: { x: -280, y: 95 },
                    colWidth: 130,
                    items: [
                        {
                            label: 'Target:',
                            value: data => data.offers[data.selectedIndex]?.targetName ?? 'None',
                            color: 0xff9988,
                        },
                        {
                            label: 'Vessel:',
                            value: data => data.offers[data.selectedIndex]?.shipName ?? 'Unknown',
                        },
                        {
                            label: 'Threat:',
                            value: data => data.offers[data.selectedIndex]?.tierLabel ?? '-',
                            color: 0xffcc44,
                        },
                        {
                            label: 'Last Seen:',
                            value: data => {
                                const o = data.offers[data.selectedIndex];
                                if (!o) return 'Unknown';
                                const hops = o.jumpDistance === 1 ? '1 jump' : `${o.jumpDistance} jumps`;
                                return `${o.systemName} (${hops})`;
                            },
                            color: 0x88ddff,
                        },
                    ],
                },
                {
                    type: 'columns',
                    id: 'payoutInfo',
                    position: { x: -80, y: 95 },
                    colWidth: 115,
                    items: [
                        {
                            label: 'Bounty Payout:',
                            value: data => {
                                const o = data.offers[data.selectedIndex];
                                return o ? `${o.reward.toLocaleString()} cr` : '0 cr';
                            },
                            color: 0x44ff88,
                        },
                        {
                            label: 'Rating Bonus:',
                            value: data => {
                                const o = data.offers[data.selectedIndex];
                                return o ? `+${o.ratingBonus} Combat Rating` : '-';
                            },
                        },
                        {
                            label: 'Tracked:',
                            value: data => `${data.activeCount} / ${MAX_ACTIVE_SANDBOX_BOUNTIES} active`,
                        },
                        {
                            label: 'Status:',
                            value: data => {
                                const o = data.offers[data.selectedIndex];
                                if (!o) return '-';
                                return data.activeBountyIds.has(o.id) ? 'TRACKING' : 'OPEN CONTRACT';
                            },
                            color: 0xffd588,
                        },
                    ],
                },
                {
                    type: 'custom',
                    id: 'bountyStatus',
                    render: (container, data) => {
                        this.statusTextNode = new PIXI.Text({
                            text: data.statusMessage
                                ?? 'Jump into the target system to intercept. Capture alive for +25% bonus!',
                            style: {
                                ...CLASSIC_MAC_FONT,
                                fontSize: 10,
                                fill: 0xffe0a0,
                                wordWrap: true,
                                wordWrapWidth: 200,
                            },
                        });
                        this.statusTextNode.position.set(110, 95);
                        container.addChild(this.statusTextNode);
                    },
                },
            ],
            buttons: [
                {
                    id: 'next',
                    label: 'Next Bounty',
                    width: 80,
                    position: { x: -115, y: 218 },
                    action: async () => {
                        if (this.stateData.offers.length > 1) {
                            this.stateData.selectedIndex =
                                (this.stateData.selectedIndex + 1) % this.stateData.offers.length;
                            this.stateData.statusMessage =
                                'Reviewing next bounty warrant. Capture alive for +25% bonus!';
                            void this.show(this.stateData);
                        }
                        return this.stateData;
                    },
                },
                {
                    id: 'accept',
                    label: 'Accept Bounty',
                    width: 86,
                    position: { x: 0, y: 218 },
                    action: async () => {
                        this.executeAccept();
                        return this.stateData;
                    },
                },
                {
                    id: 'done',
                    label: 'Done',
                    width: 50,
                    position: { x: 120, y: 218 },
                    isDefault: true,
                    isCancel: true,
                    action: async () => this.stateData,
                },
            ],
        });
    }

    override async show(input: BountyBoardDialogState): Promise<BountyBoardDialogState> {
        this.stateData = input;
        return super.show(input);
    }

    private executeAccept() {
        const offer = this.stateData.offers[this.stateData.selectedIndex];
        if (!offer) {
            return;
        }
        if (this.stateData.activeBountyIds.has(offer.id)) {
            this.stateData.statusMessage = `Already tracking ${offer.targetName} in ${offer.systemName}.`;
            if (this.statusTextNode) {
                this.statusTextNode.text = this.stateData.statusMessage;
            }
            return;
        }
        const result = this.stateData.onAccept?.(offer) ?? { accepted: false, reason: 'Unavailable.' };
        if (result.accepted) {
            const nextSet = new Set(this.stateData.activeBountyIds);
            nextSet.add(offer.id);
            this.stateData.activeBountyIds = nextSet;
            this.stateData.activeCount += 1;
            this.stateData.statusMessage =
                `Warrant accepted! Hunt ${offer.targetName} in ${offer.systemName}.`;
            void this.show(this.stateData);
        } else {
            this.stateData.statusMessage = result.reason ?? 'Could not accept bounty.';
            if (this.statusTextNode) {
                this.statusTextNode.text = this.stateData.statusMessage;
            }
        }
    }
}
