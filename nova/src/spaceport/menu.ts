import * as PIXI from 'pixi.js';
import { firstValueFrom, Observable, Subject } from 'rxjs';
import { GameData } from '../client/gamedata/GameData';
import { ControlEvent } from '../nova_plugin/controls_plugin';
import { Button } from './button';
import { MenuControls } from './menu_controls';

type Buttons = {
    [index: string]: Button,
};

export abstract class Menu<T> {
    container = new PIXI.Container();
    readonly buildPromise: Promise<void>;
    built = false;
    protected controls: MenuControls;
    private results = new Subject<T>();
    private awaitingResult = false;
    private pendingDone = false;
    protected input!: T;

    constructor(protected gameData: GameData,
        private background: string,
        controlEvents: Observable<ControlEvent>) {
        this.controls = new MenuControls(controlEvents);

        const backgroundSprite = this.gameData.spriteFromPict(this.background);
        // So you can't press things behind this menu:
        backgroundSprite.eventMode = 'static';
        (backgroundSprite as any).interactive = true;
        backgroundSprite.anchor.x = 0.5;
        backgroundSprite.anchor.y = 0.5;
        this.container.visible = false;
        this.container.addChild(backgroundSprite);
        this.buildPromise = this.doBuild();
    }

    private async doBuild() {
        await this.build();
        this.built = true;
    }

    addButtons(buttons: Buttons) {
        for (const button of Object.values(buttons)) {
            this.container.addChild(button.container);
        }
    }

    suspendControls() {
        this.controls.unbind();
    }

    resumeControls() {
        this.controls.bind();
    }

    protected async build() { }

    protected setInput(input: T) {
        this.input = input;
    }

    async show(input: T): Promise<T> {
        this.setInput(input);
        if (this.pendingDone) {
            this.pendingDone = false;
            this.container.visible = false;
            this.controls.unbind();
            return this.input;
        }
        this.container.visible = true;
        this.controls.bind();
        this.awaitingResult = true;
        try {
            return await firstValueFrom(this.results);
        } finally {
            this.awaitingResult = false;
            this.pendingDone = false;
            this.container.visible = false;
            this.controls.unbind();
        }
    }

    protected clearPendingDone() {
        this.pendingDone = false;
    }

    protected done() {
        if (this.awaitingResult) {
            this.results.next(this.input);
        } else if (this.container.visible) {
            // Clicked during a subclass's async pre-show setup before super.show() subscribed.
            this.pendingDone = true;
        }
    }

    destroy(): void {
        this.controls.unbind();
        this.awaitingResult = false;
        this.pendingDone = false;
        this.container.parent?.removeChild(this.container);
        if (!this.container.destroyed) {
            this.container.destroy({ children: true });
        }
    }
}
