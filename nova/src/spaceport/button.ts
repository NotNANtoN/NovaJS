import * as PIXI from 'pixi.js';
import { Subject } from 'rxjs';
import { GameData } from '../client/gamedata/GameData';
import { getMasterVolume } from '../display/music';

const BUTTON_IDS = new Map([
    ['normal', {
        left: 'nova:7500',
        middle: 'nova:7501',
        right: 'nova:7502',
    }],
    ['clicked', {
        left: 'nova:7503',
        middle: 'nova:7504',
        right: 'nova:7505'
    }],
    ['grey', {
        left: 'nova:7506',
        middle: 'nova:7507',
        right: 'nova:7508'
    }],
]);

const LEFT_POS = 13;

// Retail "Menu button down" / "Menu button up" (snd 600, 601).
export const BUTTON_DOWN_SOUND_ID = 'nova:600';
export const BUTTON_UP_SOUND_ID = 'nova:601';

export class Button {
    container = new PIXI.Container();
    private states = new Map<string, PIXI.Container>();
    readonly click = new Subject<PIXI.FederatedPointerEvent | undefined>();
    private text: PIXI.Text;
    private wrappedState = 'normal';
    private pointerPressed = false;
    private width: number;

    // See colr resource                                                              
    private font = new Map([
        ["normal", { fontFamily: "Charcoal, Geneva, Arial", fontSize: 12, fill: 0xffffff, align: 'center' } as const],
        ["clicked", { fontFamily: "Charcoal, Geneva, Arial", fontSize: 12, fill: 0x808080, align: 'center' } as const],
        ["grey", { fontFamily: "Charcoal, Geneva, Arial", fontSize: 12, fill: 0x262626, align: 'center' } as const],
    ]);


    /**
     * Relabel a button in place. Retail reuses one slot for a changing action,
     * such as the hail panel's request turning into accepting a price. The
     * button keeps its width so the row does not shift under the pointer.
     */
    setText(text: string) {
        this.text.text = text;
    }

    constructor(private gameData: GameData, text: string,
        width?: number, position?: { x: number, y: number },
        private buttonIds = BUTTON_IDS) {
        this.container.position.x = position?.x ?? 0;
        this.container.position.y = position?.y ?? 0;

        this.text = new PIXI.Text({ text, style: this.font.get("normal")! });
        this.text.anchor.x = 0.5;
        this.text.anchor.y = 0.5;

        const textMetrics = width !== undefined
            ? { width }
            : (typeof document !== 'undefined'
                ? PIXI.CanvasTextMetrics.measureText(text, this.text.style as PIXI.TextStyle)
                : { width: text.length * 8 });
        this.width = width ?? textMetrics.width;

        const height = 25; // TODO: infer from texture height
        this.text.position.x = LEFT_POS + this.width / 2;
        this.text.position.y = height / 2;

        // Create a container for each state
        for (const name of this.buttonIds.keys()) {
            const container = new PIXI.Container();
            this.container.addChild(container);
            this.states.set(name, container);
        }

        // Set the correct container as visible
        this.state = this.wrappedState;

        this.container.eventMode = 'static';
        (this.container as any).interactive = true;
        this.container.cursor = 'pointer';
        this.container.hitArea = new PIXI.Rectangle(0, 0, LEFT_POS + this.width + 13, height);
        this.container.on('pointerdown', () => {
            if (this.wrappedState === 'grey') {
                return;
            }
            this.pointerPressed = true;
            this.state = 'clicked';
            this.playSound(BUTTON_DOWN_SOUND_ID);
        });

        this.container.on('pointerup', (event: PIXI.FederatedPointerEvent) => {
            if (!this.pointerPressed || this.wrappedState === 'grey') {
                this.pointerPressed = false;
                return;
            }
            this.pointerPressed = false;
            this.state = 'normal';
            this.playSound(BUTTON_UP_SOUND_ID);
            this.click.next(event);
        });

        this.container.on('pointerupoutside', () => {
            if (!this.pointerPressed) {
                return;
            }
            this.pointerPressed = false;
            if (this.wrappedState !== 'grey') {
                this.state = 'normal';
            }
        });

        for (const [name, { left, middle, right }] of this.buttonIds) {
            const stateContainer = this.states.get(name);
            if (!stateContainer) {
                throw new Error('Button missing state container');
            }
            const leftSprite = this.gameData.spriteFromPict(left);
            leftSprite.anchor.x = 1;
            leftSprite.position.x = LEFT_POS;
            stateContainer.addChild(leftSprite);

            const middleTex = this.gameData.textureFromPict(middle);
            const middleSprite = new PIXI.TilingSprite({
                texture: middleTex,
                width: this.width,
                height: 25,
            });
            middleSprite.position.x = LEFT_POS;
            stateContainer.addChild(middleSprite);
            if (middleTex === PIXI.Texture.EMPTY) {
                void this.gameData.textureFromPictAsync(middle).then(texture => {
                    middleSprite.texture = texture;
                });
            }

            const rightSprite = this.gameData.spriteFromPict(right);
            rightSprite.position.x = LEFT_POS + this.width;
            stateContainer.addChild(rightSprite);

            this.states.set(name, stateContainer);
        }
        this.container.addChild(this.text);
    }

    private playSound(id: string) {
        void this.gameData.data?.Sound?.get(id).then(sound => {
            sound.play({ volume: getMasterVolume() });
        }).catch(() => undefined);
    }

    set state(state: string) {
        for (const container of this.states.values()) {
            container.visible = false;
        }
        const container = this.states.get(state);
        if (container) {
            container.visible = true;
        }

        const font = this.font.get(state);
        if (font) {
            this.text.style = font;
        }

        this.wrappedState = state;
        this.container.cursor = state === 'grey' ? 'default' : 'pointer';
        if (state === 'grey') {
            this.pointerPressed = false;
        }
    }

    get state() {
        return this.wrappedState;
    }
}
