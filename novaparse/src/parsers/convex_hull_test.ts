import 'jasmine';
import { convexHullPoints, convexHullRgba } from './convex_hull';

describe('convex_hull', () => {
    it('removes interior, duplicate, and collinear points', () => {
        const hull = convexHullPoints([
            { x: 1, y: 1 },
            { x: 0, y: 0 },
            { x: 2, y: 0 },
            { x: 2, y: 2 },
            { x: 0, y: 2 },
            { x: 1, y: 0 },
            { x: 1, y: 1 },
        ]);
        expect(hull).toEqual([
            { x: 0, y: 0 },
            { x: 2, y: 0 },
            { x: 2, y: 2 },
            { x: 0, y: 2 },
        ]);
    });

    it('collapses 3+ collinear points (5x1 horizontal bar) to endpoints', () => {
        const rgba = new Uint8Array(5 * 1 * 4);
        for (let x = 0; x < 5; x++) {
            rgba[x * 4 + 3] = 255;
        }
        expect([...convexHullRgba(rgba, 5, 1, 255)]).toEqual([0, 0, 4, 0]);
        expect(convexHullPoints([
            { x: 0, y: 0 },
            { x: 1, y: 0 },
            { x: 2, y: 0 },
            { x: 3, y: 0 },
            { x: 4, y: 0 },
        ])).toEqual([
            { x: 0, y: 0 },
            { x: 4, y: 0 },
        ]);
    });

    it('ignores non-finite coordinates cleanly', () => {
        const hull = convexHullPoints([
            { x: Number.NaN, y: 0 },
            { x: 0, y: Number.POSITIVE_INFINITY },
            { x: Number.NEGATIVE_INFINITY, y: 1 },
            { x: 0, y: 0 },
            { x: 2, y: 0 },
            { x: 1, y: 2 },
        ]);
        expect(hull).toEqual([
            { x: 0, y: 0 },
            { x: 2, y: 0 },
            { x: 1, y: 2 },
        ]);
    });

    it('extracts exact corner vertices from a solid 3x3 RGBA square', () => {
        const rgba = new Uint8Array(3 * 3 * 4);
        for (let y = 0; y < 3; y++) {
            for (let x = 0; x < 3; x++) {
                rgba[(y * 3 + x) * 4 + 3] = 255;
            }
        }
        expect([...convexHullRgba(rgba, 3, 3, 255)]).toEqual([0, 0, 2, 0, 2, 2, 0, 2]);
    });

    it('honors alpha threshold and preserves single- and two-pixel hulls', () => {
        const rgba = new Uint8Array(2 * 4);
        rgba[3] = 100;
        rgba[7] = 200;
        expect([...convexHullRgba(rgba, 2, 1, 150)]).toEqual([1, 0]);
        expect([...convexHullRgba(rgba, 2, 1, 100)]).toEqual([0, 0, 1, 0]);
    });

    it('returns an empty array for empty or undersized RGBA inputs', () => {
        expect(convexHullRgba(new Uint8Array(16), 2, 2, 255).length).toBe(0);
        expect(convexHullRgba(new Uint8Array(4), 2, 2, 1).length).toBe(0);
        expect(convexHullRgba(new Uint8Array(0), 0, 0, 1).length).toBe(0);
    });
});
