import * as PIXI from 'pixi.js';

let cachedBeamCoronaTexture: PIXI.Texture | undefined;
let cachedRadialGlowTexture: PIXI.Texture | undefined;

/**
 * Shared 4×64 vertical quadratic-falloff beam corona texture.
 *
 * `PIXI.BufferImageSource` uploads raw `Uint8Array` bytes without premultiplying
 * alpha in WebGL (`gl.texImage2D` ignores `UNPACK_PREMULTIPLY_ALPHA_WEBGL` for
 * `ArrayBufferView`) and WebGPU (`queue.writeTexture` copies bytes verbatim).
 * Because PixiJS `'add'` blending uses `(ONE, ONE)`, RGB channels MUST be
 * premultiplied by alpha (`R = G = B = A`) so transparent edges contribute
 * `(0, 0, 0, 0)` instead of rendering solid filled rectangles.
 */
export function getBeamCoronaTexture(): PIXI.Texture {
    if (
        cachedBeamCoronaTexture
        && !cachedBeamCoronaTexture.destroyed
        && !cachedBeamCoronaTexture.source.destroyed
    ) {
        return cachedBeamCoronaTexture;
    }
    const width = 4;
    const height = 64;
    const pixels = new Uint8Array(width * height * 4);
    const half = (height - 1) / 2;
    for (let y = 0; y < height; y++) {
        const dist = Math.abs(y - half) / half;
        // Smooth quadratic falloff matching multi-pass additive EV Nova beam corona.
        const alpha = Math.max(0, Math.min(255, Math.round(Math.pow(1 - dist, 2.2) * 255)));
        for (let x = 0; x < width; x++) {
            const idx = (y * width + x) * 4;
            pixels[idx] = alpha;
            pixels[idx + 1] = alpha;
            pixels[idx + 2] = alpha;
            pixels[idx + 3] = alpha;
        }
    }
    const source = new PIXI.BufferImageSource({
        resource: pixels,
        width,
        height,
        format: 'rgba8unorm',
        alphaMode: 'premultiplied-alpha',
        scaleMode: 'linear',
        addressMode: 'clamp-to-edge',
    });
    cachedBeamCoronaTexture = new PIXI.Texture({ source });
    return cachedBeamCoronaTexture;
}

/**
 * Shared 64×64 circular radial glow texture for additive muzzle/impact/EMP halos.
 *
 * Premultiplied (`R = G = B = A`) so all pixels at `r >= 1` (including the four
 * corners of the quad) are `(0, 0, 0, 0)` under `'add'` `(ONE, ONE)` blending
 * rather than drawing a solid square box.
 */
export function getRadialGlowTexture(): PIXI.Texture {
    if (
        cachedRadialGlowTexture
        && !cachedRadialGlowTexture.destroyed
        && !cachedRadialGlowTexture.source.destroyed
    ) {
        return cachedRadialGlowTexture;
    }
    const size = 64;
    const pixels = new Uint8Array(size * size * 4);
    const half = (size - 1) / 2;
    for (let y = 0; y < size; y++) {
        const dy = (y - half) / half;
        for (let x = 0; x < size; x++) {
            const dx = (x - half) / half;
            const r = Math.min(1, Math.hypot(dx, dy));
            const alpha = Math.max(0, Math.min(255, Math.round(Math.pow(1 - r, 2.4) * 255)));
            const idx = (y * size + x) * 4;
            pixels[idx] = alpha;
            pixels[idx + 1] = alpha;
            pixels[idx + 2] = alpha;
            pixels[idx + 3] = alpha;
        }
    }
    const source = new PIXI.BufferImageSource({
        resource: pixels,
        width: size,
        height: size,
        format: 'rgba8unorm',
        alphaMode: 'premultiplied-alpha',
        scaleMode: 'linear',
        addressMode: 'clamp-to-edge',
    });
    cachedRadialGlowTexture = new PIXI.Texture({ source });
    return cachedRadialGlowTexture;
}
