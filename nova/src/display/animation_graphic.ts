import { GameDataInterface } from "novadatainterface/GameDataInterface";
import * as PIXI from "pixi.js";
import { Animation } from "novadatainterface/Animation";
import { SpriteSheetSprite } from "./sprite_sheet_sprite";
import {
    createGraphicHandle,
    ManagedGraphic,
} from './managed_graphic';

/**
 * An AnimationGraphic is responsible for managing all the PIXI Sprites
 * needed to draw a single animation, be it a ship, explosion, asteroid,
 * or planet.
 */
let graphicId = 1;
export class AnimationGraphic {
    // AnimationGraphic is not a Drawable since it doesn't draw a state.
    readonly container = new PIXI.Container();
    readonly id = graphicId++;
    readonly managed: ManagedGraphic = createGraphicHandle(this.container);
    protected readonly gameData: GameDataInterface;
    readonly sprites = new Map<string, SpriteSheetSprite>();
    private wrappedProgress = 0;
    private wrappedRotation = 0;
    readonly buildPromise: Promise<AnimationGraphic>;
    built = false;
    size = { x: 0, y: 0 }

    constructor({ gameData, animation }: { gameData: GameDataInterface, animation: Animation | Promise<Animation> }) {
        (this.container as any).graphicId = this.id;
        this.gameData = gameData;
        this.rotation = 0;
        this.buildPromise = animation instanceof Promise
            ? animation.then(value => this.build(value))
            : this.build(animation);
    }

    attachTo(parent: PIXI.Container): void {
        if (!this.managed.disposed && this.container.parent !== parent) {
            parent.addChild(this.container);
        }
    }

    detach(): void {
        this.managed.detach();
    }

    dispose(): void {
        this.managed.dispose();
    }

    private async build(animation: Animation): Promise<AnimationGraphic> {
        const promises: Promise<unknown>[] = [];
        if (this.managed.disposed) return this;
        for (const imageName in animation.images) {
            const image = animation.images[imageName];
            const sprite = new SpriteSheetSprite({
                image,
                gameData: this.gameData
            });

            this.sprites.set(imageName, sprite);
            this.container.addChild(sprite.pixiSprite);
            promises.push(sprite.buildPromise);
        }
        // A warm projectile can be born and hit within one render frame. Its
        // cached art must be attached now, not in a microtask after it vanished.
        if ([...this.sprites.values()].some(sprite => sprite.frames === 0)) {
            await Promise.all(promises);
        }
        if (this.managed.disposed) return this;
        this.size.x = Math.max(0, ...[...this.sprites.values()].map(s => s.size.x));
        this.size.y = Math.max(0, ...[...this.sprites.values()].map(s => s.size.y));
        this.rotation = this.wrappedRotation;
        this.built = true;
        return this;
    }

    set glowAlpha(alpha: number) {
        const glowImage = this.sprites.get('glowImage');
        if (glowImage) {
            glowImage.pixiSprite.alpha = alpha;
        }
    }

    private currentFramesToUse?: string;

    setFramesToUse(frames: string) {
        if (frames === this.currentFramesToUse) {
            return;
        }
        this.currentFramesToUse = frames;
        for (const sprite of this.sprites.values()) {
            sprite.setFramesToUse(frames);
        }
    }

    get rotation() {
        return this.wrappedRotation;
    }

    set rotation(angle: number) {
        this.wrappedRotation = angle;
        for (const sprite of this.sprites.values()) {
            sprite.rotation = angle;
        }
    }

    get progress() {
        return this.wrappedProgress;
    }

    set progress(progress: number) {
        progress = Math.min(1, Math.max(0, progress));
        this.wrappedProgress = progress;
        for (const sprite of this.sprites.values()) {
            sprite.rotation = 0;
            sprite.frame = Math.min(sprite.frames - 1,
                Math.floor(progress * sprite.frames));
        }
    }
}
