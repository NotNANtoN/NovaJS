import 'jasmine';
import * as PIXI from 'pixi.js';
import { Subject } from 'rxjs';
import { GameData } from '../client/gamedata/GameData';
import { ControlEvent } from '../nova_plugin/controls_plugin';
import { Button } from './button';
import { Menu } from './menu';

function makeStubGameData(): GameData {
    return {
        spriteFromPict: () => new PIXI.Sprite(PIXI.Texture.EMPTY),
        textureFromPict: () => PIXI.Texture.WHITE,
        textureFromPictAsync: async () => PIXI.Texture.WHITE,
        data: {
            Sound: {
                get: async () => ({ play: () => undefined }),
            },
        },
    } as unknown as GameData;
}

class PreShowMenu extends Menu<string> {
    triggerDone() {
        this.done();
    }

    resetPending() {
        this.clearPendingDone();
    }
}

describe('Spaceport Button and Menu input responsiveness', () => {
    it('ignores clicks while greyed out and ignores stray pointerup without matching pointerdown', () => {
        const button = new Button(makeStubGameData(), 'Buy', 80);
        const clicks: unknown[] = [];
        button.click.subscribe(e => clicks.push(e));

        // Stray pointerup without pointerdown does not fire click
        button.container.emit('pointerup', {} as PIXI.FederatedPointerEvent);
        expect(clicks.length).toBe(0);

        // Normal press + release fires once
        button.container.emit('pointerdown', {} as PIXI.FederatedPointerEvent);
        expect(button.state).toBe('clicked');
        button.container.emit('pointerup', {} as PIXI.FederatedPointerEvent);
        expect(button.state).toBe('normal');
        expect(clicks.length).toBe(1);

        // Greyed out button ignores pointerdown/pointerup and uses default cursor
        button.state = 'grey';
        expect(button.container.cursor).toBe('default');
        button.container.emit('pointerdown', {} as PIXI.FederatedPointerEvent);
        expect(button.state).toBe('grey');
        button.container.emit('pointerup', {} as PIXI.FederatedPointerEvent);
        expect(clicks.length).toBe(1);

        // Press then drag off (pointerupoutside) cancels click
        button.state = 'normal';
        expect(button.container.cursor).toBe('pointer');
        button.container.emit('pointerdown', {} as PIXI.FederatedPointerEvent);
        button.container.emit('pointerupoutside', {} as PIXI.FederatedPointerEvent);
        button.container.emit('pointerup', {} as PIXI.FederatedPointerEvent);
        expect(clicks.length).toBe(1);
    });

    it('latches done() clicks that arrive while container is visible before super.show() subscribes', async () => {
        const menu = new PreShowMenu(makeStubGameData(), 'nova:8000', new Subject<ControlEvent>());
        await menu.buildPromise;

        // Simulate a subclass showing its container during async setup before calling super.show()
        menu.container.visible = true;
        menu.triggerDone();

        const result = await menu.show('pilot-state');
        expect(result).toBe('pilot-state');
        expect(menu.container.visible).toBeFalse();

        // clearPendingDone() prevents an aborted pre-show setup from sticking on the next show()
        menu.container.visible = true;
        menu.triggerDone();
        menu.resetPending();
        let resolved = false;
        const nextPromise = menu.show('second-landing').then(r => {
            resolved = true;
            return r;
        });
        await Promise.resolve();
        expect(resolved).toBeFalse();
        expect(menu.container.visible).toBeTrue();
        menu.triggerDone();
        expect(await nextPromise).toBe('second-landing');
    });
});
