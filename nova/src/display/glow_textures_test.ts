import 'jasmine';
import * as PIXI from 'pixi.js';
import { getBeamCoronaTexture, getRadialGlowTexture } from './glow_textures';

function assertPremultipliedWhiteRgba(pixels: Uint8Array): void {
    for (let i = 0; i < pixels.length; i += 4) {
        const r = pixels[i]!;
        const g = pixels[i + 1]!;
        const b = pixels[i + 2]!;
        const a = pixels[i + 3]!;
        expect(r).toBe(a);
        expect(g).toBe(a);
        expect(b).toBe(a);
    }
}

describe('Shared additive glow & beam corona GPU textures', () => {
    it('builds premultiplied RGBA radial glow with zeroed border/corners so additive blending never draws a square', () => {
        const tex = getRadialGlowTexture();
        const source = tex.source as PIXI.BufferImageSource;
        const pixels = source.resource as Uint8Array;

        expect(source.width).toBe(64);
        expect(source.height).toBe(64);
        expect(source.format).toBe('rgba8unorm');
        expect(source.alphaMode).toBe('premultiplied-alpha');
        expect(source.style.scaleMode).toBe('linear');
        expect(source.style.addressMode).toBe('clamp-to-edge');

        assertPremultipliedWhiteRgba(pixels);

        // Every corner and outer border pixel must be exact (0, 0, 0, 0)
        for (const [x, y] of [[0, 0], [63, 0], [0, 63], [63, 63], [32, 0], [0, 32], [63, 32], [32, 63]] as const) {
            const idx = (y * 64 + x) * 4;
            expect(pixels[idx]).toBe(0);
            expect(pixels[idx + 1]).toBe(0);
            expect(pixels[idx + 2]).toBe(0);
            expect(pixels[idx + 3]).toBe(0);
        }

        // Center pixel is bright and tapers smoothly outward
        const centerIdx = (31 * 64 + 31) * 4;
        const midIdx = (31 * 64 + 47) * 4;
        expect(pixels[centerIdx]!).toBeGreaterThan(230);
        expect(pixels[midIdx]!).toBeGreaterThan(20);
        expect(pixels[midIdx]!).toBeLessThan(pixels[centerIdx]!);

        // Reuses cached texture while alive, and rebuilds cleanly if destroyed
        expect(getRadialGlowTexture()).toBe(tex);
        tex.destroy(true);
        const rebuilt = getRadialGlowTexture();
        expect(rebuilt).not.toBe(tex);
        expect(rebuilt.destroyed).toBeFalse();
        expect(rebuilt.source.destroyed).toBeFalse();
    });

    it('builds premultiplied RGBA beam corona with zeroed top/bottom edges so beams taper softly', () => {
        const tex = getBeamCoronaTexture();
        const source = tex.source as PIXI.BufferImageSource;
        const pixels = source.resource as Uint8Array;

        expect(source.width).toBe(4);
        expect(source.height).toBe(64);
        expect(source.format).toBe('rgba8unorm');
        expect(source.alphaMode).toBe('premultiplied-alpha');
        expect(source.style.scaleMode).toBe('linear');
        expect(source.style.addressMode).toBe('clamp-to-edge');

        assertPremultipliedWhiteRgba(pixels);

        // Top and bottom rows must be exact (0, 0, 0, 0)
        for (const y of [0, 63]) {
            for (let x = 0; x < 4; x++) {
                const idx = (y * 4 + x) * 4;
                expect(pixels[idx]).toBe(0);
                expect(pixels[idx + 3]).toBe(0);
            }
        }

        // Centerline is bright and falls off smoothly toward the edges
        const centerIdx = (31 * 4 + 1) * 4;
        const midIdx = (16 * 4 + 1) * 4;
        expect(pixels[centerIdx]!).toBeGreaterThan(240);
        expect(pixels[midIdx]!).toBeGreaterThan(30);
        expect(pixels[midIdx]!).toBeLessThan(pixels[centerIdx]!);

        // Reuses cached texture while alive, and rebuilds cleanly if destroyed
        expect(getBeamCoronaTexture()).toBe(tex);
        tex.destroy(true);
        const rebuilt = getBeamCoronaTexture();
        expect(rebuilt).not.toBe(tex);
        expect(rebuilt.destroyed).toBeFalse();
        expect(rebuilt.source.destroyed).toBeFalse();
    });
});
