import { Entity } from 'nova_ecs/entity';
import { World } from 'nova_ecs/world';
import { Observable } from 'rxjs';
import * as PIXI from 'pixi.js';
import { GameData } from '../client/gamedata/GameData';
import { ControlEvent } from '../nova_plugin/controls_plugin';
import { PlayerStateComponent } from '../nova_plugin/player_state';
import { areWingmates, deriveWingId } from '../nova_plugin/wing';
import { MovementStateComponent } from 'nova_ecs/plugins/movement_plugin';
import {
    broadcastChat,
    ChatMessageEntry,
    Comms as MultiplayerComms,
} from 'nova_ecs/plugins/multiplayer_plugin';
import { Button } from './button';
import { COMMS_LAYOUT, commsButtonSlots } from './comms_panel_layout';
import { Menu } from './menu';
import { MenuControls } from './menu_controls';
import { ChatHistoryResource } from '../display/chat_feed_plugin';

const CHAT_LOG_BOX = { x: -170, y: -68, width: 340, height: 88 } as const;
const CHAT_INPUT_BOX = { x: -170, y: 26, width: 256, height: 24 } as const;

const CHAT_LOG_FONT = {
    fontFamily: 'Geneva, Arial, sans-serif',
    fontSize: 11,
    lineHeight: 14,
    fill: 0xe0e0e0,
    align: 'left',
    wordWrap: true,
    breakWords: true,
    wordWrapWidth: CHAT_LOG_BOX.width - 6,
} as const;

const INPUT_FONT = {
    fontFamily: 'Geneva, Arial, sans-serif',
    fontSize: 11,
    fill: 0xffffff,
    align: 'left',
} as const;

export interface PlayerChatTarget {
    peerUuid: string;
    pilotName: string;
    shipName: string;
}

export class PlayerChatDialog extends Menu<Entity> {
    private readonly headerText: PIXI.Text;
    private readonly logViewport = new PIXI.Container();
    private readonly logMask = new PIXI.Graphics();
    private readonly logText: PIXI.Text;
    private readonly inputBox = new PIXI.Graphics();
    private readonly inputMask = new PIXI.Graphics();
    private readonly inputText: PIXI.Text;
    private readonly wingButton: Button;
    private target?: PlayerChatTarget;
    private targetEntity?: Entity;
    private world?: World;
    private currentDraft = '';
    private cursorVisible = true;
    private cursorTimer?: ReturnType<typeof setInterval>;
    private keyListener?: (e: KeyboardEvent) => void;

    constructor(
        gameData: GameData,
        controlEvents: Observable<ControlEvent>,
    ) {
        super(gameData, COMMS_LAYOUT.background, controlEvents);

        this.headerText = new PIXI.Text({
            text: '',
            style: {
                fontFamily: 'Geneva, Arial, sans-serif',
                fontSize: 11,
                fill: 0xffff88,
                align: 'left',
                wordWrap: true,
                breakWords: true,
                wordWrapWidth: CHAT_LOG_BOX.width,
            },
        });
        this.headerText.position.set(CHAT_LOG_BOX.x, -86);
        this.container.addChild(this.headerText);

        this.logMask.rect(CHAT_LOG_BOX.x, CHAT_LOG_BOX.y, CHAT_LOG_BOX.width, CHAT_LOG_BOX.height)
            .fill(0xffffff);
        this.logText = new PIXI.Text({ text: '', style: CHAT_LOG_FONT });
        this.logText.position.set(CHAT_LOG_BOX.x + 2, CHAT_LOG_BOX.y);
        this.logViewport.addChild(this.logText);
        this.logViewport.mask = this.logMask;
        this.container.addChild(this.logMask, this.logViewport);

        this.inputBox.position.set(CHAT_INPUT_BOX.x, CHAT_INPUT_BOX.y);
        this.inputBox.roundRect(0, 0, CHAT_INPUT_BOX.width, CHAT_INPUT_BOX.height, 3)
            .fill({ color: 0x0a0a0a, alpha: 0.9 })
            .stroke({ width: 1, color: 0x555555 });
        this.container.addChild(this.inputBox);

        this.inputMask.rect(
            CHAT_INPUT_BOX.x + 4,
            CHAT_INPUT_BOX.y + 2,
            CHAT_INPUT_BOX.width - 8,
            CHAT_INPUT_BOX.height - 4,
        ).fill(0xffffff);
        this.inputText = new PIXI.Text({ text: '', style: INPUT_FONT });
        this.inputText.position.set(CHAT_INPUT_BOX.x + 6, CHAT_INPUT_BOX.y + 5);
        this.inputText.mask = this.inputMask;
        this.container.addChild(this.inputMask, this.inputText);

        const sendButton = new Button(gameData, 'Send', 52, { x: 96, y: 26 });
        const [wingSlot, coordsSlot, closeSlot] = commsButtonSlots(
            [78, 86, 94],
            COMMS_LAYOUT,
            10,
            6,
        );
        this.wingButton = new Button(gameData, 'Form Wing', wingSlot.width, wingSlot);
        const shareCoordsButton = new Button(gameData, 'Share Coords', coordsSlot.width, coordsSlot);
        const closeButton = new Button(gameData, 'Close Channel', closeSlot.width, closeSlot);
        this.addButtons({
            send: sendButton,
            wing: this.wingButton,
            shareCoords: shareCoordsButton,
            close: closeButton,
        });

        sendButton.click.subscribe(() => this.sendMessage());
        this.wingButton.click.subscribe(() => this.toggleWing());
        shareCoordsButton.click.subscribe(() => this.shareCoordinates());
        closeButton.click.subscribe(() => this.done());

        this.controls = new MenuControls(controlEvents, {
            hail: () => this.done(),
            depart: () => this.done(),
        });
    }

    setTarget(target: PlayerChatTarget, world: World, targetEntity?: Entity) {
        this.target = target;
        this.world = world;
        this.targetEntity = targetEntity;
        this.updateView();
    }

    override async show(input: Entity): Promise<Entity> {
        await this.buildPromise;
        this.setInput(input);
        this.currentDraft = '';
        this.cursorVisible = true;
        this.updateView();
        this.bindKeyboard();
        try {
            return await super.show(input);
        } finally {
            this.unbindKeyboard();
        }
    }

    private updateView() {
        if (!this.target) {
            return;
        }
        const name = this.target.pilotName;
        const myState = this.input?.components.get(PlayerStateComponent);
        const peerState = this.targetEntity?.components.get(PlayerStateComponent);
        const inWingTogether = areWingmates(myState, peerState);
        this.wingButton.setText(inWingTogether ? 'Leave Wing' : 'Form Wing');
        this.headerText.text = inWingTogether
            ? `Wing Channel: ${name} (${this.target.shipName}) [IN WING]`
            : `Channel open to ${name} (${this.target.shipName})`;

        const historyMap = this.world?.resources.get(ChatHistoryResource);
        const history: ChatMessageEntry[] = historyMap?.get(this.target.peerUuid) ?? [];

        if (history.length === 0) {
            this.logText.text = 'No recent messages. Type below to transmit.';
        } else {
            const recent = history.slice(-12);
            this.logText.text = recent.map(m => `[${m.fromName}]: ${m.text}`).join('\n');
        }
        const logHeight = typeof document !== 'undefined' ? this.logText.height : 0;
        const scrollY = Math.max(0, logHeight - CHAT_LOG_BOX.height);
        this.logText.position.set(CHAT_LOG_BOX.x + 2, CHAT_LOG_BOX.y - scrollY);

        this.updateInputDisplay();
    }

    private updateInputDisplay() {
        const cursor = this.cursorVisible ? '▮' : ' ';
        this.inputText.text = this.currentDraft.length > 0
            ? `${this.currentDraft}${cursor}`
            : `Type message here… ${cursor}`;
        this.inputText.style.fill = this.currentDraft.length > 0 ? 0xffffff : 0x888888;
        const visibleW = CHAT_INPUT_BOX.width - 14;
        const textW = typeof document !== 'undefined' ? this.inputText.width : 0;
        const panX = Math.max(0, textW - visibleW);
        this.inputText.position.set(CHAT_INPUT_BOX.x + 6 - panX, CHAT_INPUT_BOX.y + 5);
    }

    private sendMessage() {
        const text = this.currentDraft.trim();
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

        this.currentDraft = '';
        this.updateView();
    }

    private shareCoordinates() {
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

    private toggleWing() {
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

    private bindKeyboard() {
        this.unbindKeyboard();
        this.cursorTimer = setInterval(() => {
            this.cursorVisible = !this.cursorVisible;
            this.updateInputDisplay();
        }, 500);

        this.keyListener = (e: KeyboardEvent) => {
            if (!this.container.visible) {
                return;
            }
            if (e.key === 'Enter' || e.code === 'Enter' || e.code === 'NumpadEnter') {
                e.preventDefault();
                e.stopPropagation();
                e.stopImmediatePropagation();
                this.sendMessage();
                return;
            }
            if (e.key === 'Escape') {
                e.preventDefault();
                e.stopPropagation();
                this.done();
                return;
            }
            if (e.key === 'Backspace') {
                e.preventDefault();
                e.stopPropagation();
                if (this.currentDraft.length > 0) {
                    this.currentDraft = this.currentDraft.slice(0, -1);
                    this.updateInputDisplay();
                }
                return;
            }
            if (e.key.length === 1 && !e.ctrlKey && !e.metaKey && !e.altKey) {
                e.preventDefault();
                e.stopPropagation();
                if (this.currentDraft.length < 100) {
                    this.currentDraft += e.key;
                    this.updateInputDisplay();
                }
            }
        };
        if (typeof window !== 'undefined') {
            window.addEventListener('keydown', this.keyListener, true);
        }
    }

    private unbindKeyboard() {
        if (this.cursorTimer) {
            clearInterval(this.cursorTimer);
            this.cursorTimer = undefined;
        }
        if (this.keyListener && typeof window !== 'undefined') {
            window.removeEventListener('keydown', this.keyListener, true);
            this.keyListener = undefined;
        }
    }

    override destroy(): void {
        this.unbindKeyboard();
        super.destroy();
    }
}
