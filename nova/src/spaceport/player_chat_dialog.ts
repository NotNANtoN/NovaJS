import { Entity } from 'nova_ecs/entity';
import { MovementStateComponent } from 'nova_ecs/plugins/movement_plugin';
import {
    broadcastChat,
    ChatMessageEntry,
    Comms as MultiplayerComms,
} from 'nova_ecs/plugins/multiplayer_plugin';
import { World } from 'nova_ecs/world';
import { Observable } from 'rxjs';
import { GameData } from '../client/gamedata/GameData';
import { ChatHistoryResource } from '../display/chat_feed_plugin';
import { ControlEvent } from '../nova_plugin/controls_plugin';
import { PlayerStateComponent } from '../nova_plugin/player_state';
import { areWingmates, deriveWingId } from '../nova_plugin/wing';
import { DomModal, el, makeUiButton } from '../ui/dom_ui';
import { MenuControls } from './menu_controls';

export interface PlayerChatTarget {
    peerUuid: string;
    pilotName: string;
    shipName: string;
}

export class PlayerChatDialog extends DomModal<Entity> {
    private logEl?: HTMLPreElement;
    private inputEl?: HTMLInputElement;
    private wingBtn?: HTMLButtonElement;
    private target?: PlayerChatTarget;
    private targetEntity?: Entity;
    private world?: World;

    constructor(
        gameData: GameData,
        controlEvents: Observable<ControlEvent>,
    ) {
        super(gameData, controlEvents, {
            title: 'Direct Pilot Channel',
            size: 'md',
            testId: 'player-chat',
        });
        this.buildDom();
        this.controls = new MenuControls(controlEvents, {
            hail: () => this.done(),
            depart: () => this.done(),
        });
    }

    private buildDom(): void {
        if (!this.bodyEl || !this.footerEl) return;
        this.logEl = el('pre', { className: 'nova-ui-field nova-ui-pre nova-ui-scroll' });
        this.logEl.style.minHeight = '140px';
        this.logEl.style.maxHeight = '260px';
        this.logEl.style.overflowY = 'auto';

        this.inputEl = el('input', {
            type: 'text',
            className: 'nova-ui-input',
            placeholder: 'Type message to transmit…',
            maxLength: 100,
            autocomplete: 'off',
            dataset: { autofocus: 'true' },
        });
        this.inputEl.addEventListener('keydown', event => {
            if (event.key === 'Enter') {
                event.preventDefault();
                event.stopPropagation();
                this.sendMessage();
            }
        });
        const sendBtn = makeUiButton('Send', {
            testId: 'chat-send',
            onClick: () => this.sendMessage(),
        });
        const inputRow = el('div', { className: 'nova-ui-input-row' }, this.inputEl, sendBtn);
        this.bodyEl.append(this.logEl, inputRow);

        this.wingBtn = makeUiButton('Form Wing', {
            testId: 'chat-wing',
            onClick: () => this.toggleWing(),
        });
        const shareCoordsBtn = makeUiButton('Share Coords', {
            variant: 'secondary',
            testId: 'chat-coords',
            onClick: () => this.shareCoordinates(),
        });
        const closeBtn = makeUiButton('Close Channel', {
            variant: 'secondary',
            testId: 'chat-close',
            onClick: () => this.done(),
        });
        this.footerEl.append(this.wingBtn, shareCoordsBtn, closeBtn);
    }

    setTarget(target: PlayerChatTarget, world: World, targetEntity?: Entity): void {
        this.target = target;
        this.world = world;
        this.targetEntity = targetEntity;
        this.updateView();
    }

    override async show(input: Entity): Promise<Entity> {
        await this.buildPromise;
        this.setInput(input);
        if (this.inputEl) this.inputEl.value = '';
        this.updateView();
        return super.show(input);
    }

    private updateView(): void {
        if (!this.target) {
            return;
        }
        const name = this.target.pilotName;
        const myState = this.input?.components.get(PlayerStateComponent);
        const peerState = this.targetEntity?.components.get(PlayerStateComponent);
        const inWingTogether = areWingmates(myState, peerState);
        this.setTitle(
            inWingTogether ? `Wing Channel: ${name}` : `Channel: ${name}`,
            `${this.target.shipName}${inWingTogether ? ' · [IN WING]' : ''}`,
        );
        if (this.wingBtn) {
            this.wingBtn.textContent = inWingTogether ? 'Leave Wing' : 'Form Wing';
        }

        const historyMap = this.world?.resources.get(ChatHistoryResource);
        const history: ChatMessageEntry[] = historyMap?.get(this.target.peerUuid) ?? [];
        if (this.logEl) {
            this.logEl.textContent = history.length === 0
                ? 'No recent messages. Type below to transmit.'
                : history.slice(-15).map(m => `[${m.fromName}]: ${m.text}`).join('\n');
        }
    }

    private sendMessage(): void {
        const text = (this.inputEl?.value ?? '').trim();
        if (!text || !this.target || !this.world) {
            return;
        }
        const myState = this.input?.components.get(PlayerStateComponent);
        const myName = myState?.pilotName || 'Captain';

        broadcastChat(this.world, {
            to: this.target.peerUuid,
            fromName: myName,
            text,
        });

        if (this.inputEl) this.inputEl.value = '';
        this.updateView();
    }

    private shareCoordinates(): void {
        if (!this.target || !this.world || !this.input) {
            return;
        }
        const myState = this.input.components.get(PlayerStateComponent);
        const myMovement = this.input.components.get(MovementStateComponent);
        const myName = myState?.pilotName || 'Captain';
        const systemId = myState?.currentSystem || 'nova:130';
        const coords: [number, number] = [
            Math.round(myMovement?.position.x ?? 0),
            Math.round(myMovement?.position.y ?? 0),
        ];
        const text = `Position in ${systemId}: (${coords[0]}, ${coords[1]})`;

        broadcastChat(this.world, {
            to: this.target.peerUuid,
            fromName: myName,
            text,
            kind: 'coords',
            system: systemId,
            coords,
        });
        this.updateView();
    }

    private toggleWing(): void {
        if (!this.target || !this.world || !this.input) {
            return;
        }
        const myState = this.input.components.get(PlayerStateComponent);
        if (!myState) {
            return;
        }
        const peerState = this.targetEntity?.components.get(PlayerStateComponent);
        const myName = myState.pilotName || 'Captain';
        const myUuid = this.world.singletonEntity.components.get(MultiplayerComms)?.uuid
            ?? myName;

        if (areWingmates(myState, peerState)) {
            myState.wingId = undefined;
            broadcastChat(this.world, {
                to: this.target.peerUuid,
                fromName: myName,
                text: `${myName} has left the Wing.`,
                kind: 'wing',
            });
        } else {
            const wingId = deriveWingId(
                peerState?.wingId ?? myState.wingId,
                myUuid,
                this.target.peerUuid,
            );
            myState.wingId = wingId;
            broadcastChat(this.world, {
                to: this.target.peerUuid,
                fromName: myName,
                text: `${myName} formed a tactical Wing (${wingId}). Hail and click Form Wing to link combat missions & jump routing!`,
                kind: 'wing',
            });
        }
        this.updateView();
    }
}
