import { AnimationImage } from "novadatainterface/Animation";
import { GameDataInterface } from "novadatainterface/GameDataInterface";
import * as PIXI from "pixi.js";
import { AnimationImageIndex } from "novadatainterface/Animation";
import { getTexturesFromFramesCached, texturesFromFrames } from "./textures_from_frames";
import { mod } from "../util/mod";
import { getFrameAndAngle } from "../util/get_frame_and_angle";


function toPixiBlendMode(mode: number | string | undefined): 'normal' | 'add' | 'multiply' | 'screen' {
    if (mode === 1 || mode === 'add' || mode === 'ADD') {
        return 'add';
    }
    if (mode === 2 || mode === 'multiply' || mode === 'MULTIPLY') {
        return 'multiply';
    }
    if (mode === 'screen' || mode === 'SCREEN') {
        return 'screen';
    }
    return 'normal';
}

const TWO_PI = 2 * Math.PI;

export class SpriteSheetSprite {
    readonly pixiSprite = new PIXI.Sprite();
    private readonly gameData: GameDataInterface;
    private readonly image: AnimationImage;
    private textures?: PIXI.Texture[];
    frames: number = 0;
    readonly buildPromise: Promise<SpriteSheetSprite>;
    private textureSet: AnimationImageIndex;
    private wrappedRotation: number;
    private lastAppliedRotation = Number.NaN;
    private lastAppliedTextureSet?: AnimationImageIndex;
    private wrappedFrame: number = 0;
    size = { x: 0, y: 0 };

    constructor({ gameData, image }: { gameData: GameDataInterface, image: AnimationImage }) {
        this.gameData = gameData;
        this.image = image;
        this.textureSet = this.image.frames.normal;
        this.wrappedRotation = 0;
        this.pixiSprite.blendMode = toPixiBlendMode(image.blendMode);

        this.pixiSprite.anchor.x = 0.5;
        this.pixiSprite.anchor.y = 0.5;

        const cachedFramesData = (this.gameData.data.SpriteSheetFrames as unknown as { gotten?: Record<string, import('novadatainterface/SpriteSheetData').SpriteSheetFramesData> })?.gotten?.[this.image.id];
        const syncTextures = cachedFramesData ? getTexturesFromFramesCached(cachedFramesData) : undefined;
        if (syncTextures) {
            this.textures = syncTextures;
            this.size.x = Math.max(0, ...this.textures.map(t => t.width));
            this.size.y = Math.max(0, ...this.textures.map(t => t.height));
            this.frames = this.textures.length;
            this.frame = this.textureSet.start;
            this.buildPromise = Promise.resolve(this);
        } else {
            const loadTextures = async () => {
                const framesData = await this.gameData.data
                    .SpriteSheetFrames.get(this.image.id);
                this.textures = await texturesFromFrames(framesData);
                this.size.x = Math.max(0, ...this.textures.map(t => t.width));
                this.size.y = Math.max(0, ...this.textures.map(t => t.height));
                this.frames = this.textures.length;
                if (!this.pixiSprite.destroyed) {
                    this.lastAppliedRotation = Number.NaN;
                    this.rotation = this.wrappedRotation;
                }
                return this;
            };
            this.buildPromise = loadTextures();
        }
    }

    setFramesToUse(frames: string) {
        const nextSet = frames in this.image.frames
            ? this.image.frames[frames]
            : this.image.frames.normal;
        if (nextSet !== this.textureSet) {
            this.textureSet = nextSet;
            this.lastAppliedTextureSet = undefined;
        }
    }

    get frame() {
        return this.wrappedFrame;
    }

    set frame(frame: number) {
        if (!this.textures) {
            return;
        }
        if (frame < 0 || frame >= this.textures.length) {
            //console.warn(`Frame out of range [0, ${this.textures.length})`);
            return;
        }
        if (frame % 1 !== 0) {
            console.warn('frame must be an integer');
            return;
        }
        const texture = this.textures[frame];
        if (frame === this.wrappedFrame
            && this.pixiSprite.texture === texture) {
            return;
        }

        this.wrappedFrame = frame;
        this.pixiSprite.texture = texture;
    }

    set rotation(angle: number) {
        if (!this.textures || this.pixiSprite.destroyed) {
            this.wrappedRotation = angle;
            return;
        }
        // Divide rotation equally among the available rotation textures
        const wrapped = ((angle % TWO_PI) + TWO_PI) % TWO_PI;
        if (wrapped === this.lastAppliedRotation
            && this.textureSet === this.lastAppliedTextureSet) {
            return;
        }
        this.wrappedRotation = wrapped;
        this.lastAppliedRotation = wrapped;
        this.lastAppliedTextureSet = this.textureSet;
        const count = this.textureSet.length;

        if (this.image.rotateInPlane === false) {
            // Pre-rendered 3D tumbling animations (asteroids, minerals):
            // Step through discrete 3D tumble poses without 2D planar rotation snapping.
            const frameIndex = count > 0
                ? ((Math.floor((wrapped / TWO_PI) * count) % count) + count) % count
                : 0;
            this.frame = frameIndex + this.textureSet.start;
            this.pixiSprite.rotation = 0;
            return;
        }

        // Inline getFrameAndAngle scalar math (avoids per-sprite object allocation every frame).
        if (count <= 0) {
            this.frame = this.textureSet.start;
            this.pixiSprite.rotation = 0;
            return;
        }
        const step = TWO_PI / count;
        const shifted = wrapped + step * 0.5;
        const rawFrame = Math.floor(shifted / step);
        const textureSetLocalIndex = ((rawFrame % count) + count) % count;
        this.frame = textureSetLocalIndex + this.textureSet.start;
        this.pixiSprite.rotation = this.image.snapRotation
            ? 0
            : (shifted - rawFrame * step) - step * 0.5;
    }

    get rotation() {
        return this.wrappedRotation;
    }

    static getFactory(gameData: GameDataInterface) {
        return (image: AnimationImage) => {
            return new SpriteSheetSprite({ gameData, image }).buildPromise;
        }
    }
}
