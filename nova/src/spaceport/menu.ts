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
    private _buildPromise?: Promise<void>;
    built = false;
    private mountParent?: PIXI.Container;
    protected controls: MenuControls;
    private results = new Subject<T>();
    private awaitingResult = false;
    private pendingDone = false;
    protected input!: T;

    constructor(protected gameData: GameData,
        private background: string,
        controlEvents: Observable<ControlEvent>,
        options?: { lazyBuild?: boolean }) {
        this.controls = new MenuControls(controlEvents);

        const backgroundSprite = this.gameData.spriteFromPict(this.background);
        // So you can't press things behind this menu:
        backgroundSprite.eventMode = 'static';
        (backgroundSprite as any).interactive = true;
        backgroundSprite.anchor.x = 0.5;
        backgroundSprite.anchor.y = 0.5;
        this.container.visible = false;
        this.container.addChild(backgroundSprite);
        if (!options?.lazyBuild) {
            this._buildPromise = this.doBuild();
        }
    }

    get buildPromise(): Promise<void> {
        if (!this._buildPromise) {
            this._buildPromise = this.doBuild();
        }
        return this._buildPromise;
    }

    set buildPromise(value: Promise<void>) {
        this._buildPromise = value;
    }

    /**
     * Associates a stage/parent container so this modal is mounted only while
     * open and detached while hidden, preventing PixiJS from keeping thousands
     * of closed dialog nodes on `app.stage` during spaceflight.
     */
    setMountParent(parent: PIXI.Container | undefined): void {
        this.mountParent = parent;
        if (!parent || parent.destroyed) {
            if (!this.container.destroyed) {
                this.container.removeFromParent();
            }
            return;
        }
        if (this.container.visible && !this.container.destroyed) {
            if (this.container.parent !== parent) {
                parent.addChild(this.container);
            }
        } else if (!this.container.destroyed) {
            this.container.removeFromParent();
        }
    }

    protected mountToStage(): void {
        if (this.mountParent && !this.mountParent.destroyed && !this.container.destroyed) {
            if (this.container.parent !== this.mountParent) {
                this.mountParent.addChild(this.container);
            }
        }
    }

    protected unmountFromStage(): void {
        if (this.mountParent && !this.container.destroyed) {
            this.container.removeFromParent();
        }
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
            this.unmountFromStage();
            this.controls.unbind();
            return this.input;
        }
        this.mountToStage();
        this.container.visible = true;
        this.controls.bind();
        this.awaitingResult = true;
        try {
            return await firstValueFrom(this.results);
        } finally {
            this.awaitingResult = false;
            this.pendingDone = false;
            this.container.visible = false;
            this.unmountFromStage();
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
        this.mountParent = undefined;
        this.container.parent?.removeChild(this.container);
        if (!this.container.destroyed) {
            this.container.destroy({ children: true });
        }
    }
}
