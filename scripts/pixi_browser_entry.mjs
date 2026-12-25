/**
 * Slim browser-only PixiJS v8 entrypoint for NovaJS.
 *
 * Imports and registers ONLY the PixiJS subsystems used by NovaJS and
 * `@pixi/sound`, excluding unused extensions such as `environment-webworker`
 * (`@xmldom/xmldom`), `compressed-textures` (DDS/KTX/KTX2/Basis + workers),
 * `accessibility`, `advanced-blend-modes`, `scene/graphics-smooth`,
 * `scene/text-bitmap`, `scene/text-html`, `scene/sprite-nine-slice`,
 * `filters/defaults`, `culling`, and `dom`.
 */
import { extensions, ExtensionType } from "../node_modules/pixi.js/lib/extensions/Extensions.mjs";
import "../node_modules/pixi.js/lib/app/init.mjs";
import "../node_modules/pixi.js/lib/events/init.mjs";
import "../node_modules/pixi.js/lib/filters/init.mjs";
import "../node_modules/pixi.js/lib/prepare/init.mjs";
import "../node_modules/pixi.js/lib/rendering/init.mjs";
import "../node_modules/pixi.js/lib/scene/graphics/init.mjs";
import "../node_modules/pixi.js/lib/scene/particle-container/init.mjs";
import "../node_modules/pixi.js/lib/scene/sprite-tiling/init.mjs";
import "../node_modules/pixi.js/lib/scene/text/init.mjs";
import "../node_modules/pixi.js/lib/spritesheet/init.mjs";

// Minimal browser environment extension (without accessibility or DOMContainer).
const browserExt = {
    extension: {
        type: ExtensionType.Environment,
        name: "browser",
        priority: -1,
    },
    test: () => true,
    load: async () => {},
};
extensions.add(browserExt);

export { browserExt, extensions, ExtensionType };
export { Application } from "../node_modules/pixi.js/lib/app/Application.mjs";
export { ResizePlugin } from "../node_modules/pixi.js/lib/app/ResizePlugin.mjs";
export { TickerPlugin } from "../node_modules/pixi.js/lib/app/TickerPlugin.mjs";
export { Assets, AssetsClass } from "../node_modules/pixi.js/lib/assets/Assets.mjs";
export { Cache } from "../node_modules/pixi.js/lib/assets/cache/Cache.mjs";
export { LoaderParserPriority } from "../node_modules/pixi.js/lib/assets/loader/parsers/LoaderParser.mjs";
export { Color } from "../node_modules/pixi.js/lib/color/Color.mjs";
export { DOMAdapter } from "../node_modules/pixi.js/lib/environment/adapter.mjs";
export { BrowserAdapter } from "../node_modules/pixi.js/lib/environment-browser/BrowserAdapter.mjs";
export { FederatedPointerEvent } from "../node_modules/pixi.js/lib/events/FederatedPointerEvent.mjs";
export { FederatedWheelEvent } from "../node_modules/pixi.js/lib/events/FederatedWheelEvent.mjs";
export { Filter } from "../node_modules/pixi.js/lib/filters/Filter.mjs";
export { default as defaultFilterVert } from "../node_modules/pixi.js/lib/filters/defaults/defaultFilter.vert.mjs";
export { GlProgram } from "../node_modules/pixi.js/lib/rendering/renderers/gl/shader/GlProgram.mjs";
export { GpuProgram } from "../node_modules/pixi.js/lib/rendering/renderers/gpu/shader/GpuProgram.mjs";
export { UniformGroup } from "../node_modules/pixi.js/lib/rendering/renderers/shared/shader/UniformGroup.mjs";
export { Circle } from "../node_modules/pixi.js/lib/maths/shapes/Circle.mjs";
export { Rectangle } from "../node_modules/pixi.js/lib/maths/shapes/Rectangle.mjs";
export { Point } from "../node_modules/pixi.js/lib/maths/point/Point.mjs";
export { Matrix } from "../node_modules/pixi.js/lib/maths/matrix/Matrix.mjs";
export { autoDetectRenderer } from "../node_modules/pixi.js/lib/rendering/renderers/autoDetectRenderer.mjs";
export { AbstractRenderer as Renderer } from "../node_modules/pixi.js/lib/rendering/renderers/shared/system/AbstractRenderer.mjs";
export { RenderTexture } from "../node_modules/pixi.js/lib/rendering/renderers/shared/texture/RenderTexture.mjs";
export { Texture } from "../node_modules/pixi.js/lib/rendering/renderers/shared/texture/Texture.mjs";
export { TextureStyle } from "../node_modules/pixi.js/lib/rendering/renderers/shared/texture/TextureStyle.mjs";
export { BufferImageSource } from "../node_modules/pixi.js/lib/rendering/renderers/shared/texture/sources/BufferImageSource.mjs";
export { CanvasSource } from "../node_modules/pixi.js/lib/rendering/renderers/shared/texture/sources/CanvasSource.mjs";
export { ImageSource } from "../node_modules/pixi.js/lib/rendering/renderers/shared/texture/sources/ImageSource.mjs";
export { Container } from "../node_modules/pixi.js/lib/scene/container/Container.mjs";
export { Graphics } from "../node_modules/pixi.js/lib/scene/graphics/shared/Graphics.mjs";
export { GraphicsContext } from "../node_modules/pixi.js/lib/scene/graphics/shared/GraphicsContext.mjs";
export { Particle } from "../node_modules/pixi.js/lib/scene/particle-container/shared/Particle.mjs";
export { ParticleContainer } from "../node_modules/pixi.js/lib/scene/particle-container/shared/ParticleContainer.mjs";
export { Sprite } from "../node_modules/pixi.js/lib/scene/sprite/Sprite.mjs";
export { TilingSprite } from "../node_modules/pixi.js/lib/scene/sprite-tiling/TilingSprite.mjs";
export { CanvasTextMetrics } from "../node_modules/pixi.js/lib/scene/text/canvas/CanvasTextMetrics.mjs";
export { Text } from "../node_modules/pixi.js/lib/scene/text/Text.mjs";
export { TextStyle } from "../node_modules/pixi.js/lib/scene/text/TextStyle.mjs";
export { Spritesheet } from "../node_modules/pixi.js/lib/spritesheet/Spritesheet.mjs";
export { Ticker } from "../node_modules/pixi.js/lib/ticker/Ticker.mjs";
export { default as EventEmitter } from "eventemitter3";
export { path } from "../node_modules/pixi.js/lib/utils/path.mjs";
