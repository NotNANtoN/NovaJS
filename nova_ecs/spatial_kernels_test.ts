import 'jasmine';
import {
    AabbBroadphase,
    InterestKernel,
} from './spatial_kernels';

describe('spatial_kernels', () => {
    it('finds exact overlapping AABB pairs in flat typed arrays', () => {
        const bp = new AabbBroadphase(4, 3, 16);
        bp.ensureCapacity(4, 3, 16);
        // Hitboxes: 0:[0..10, 0..10], 1:[20..30, 0..10], 2:[5..15, 5..15], 3:[100..110, 100..110]
        bp.hitAabbs.set([
            0, 0, 10, 10,
            20, 0, 30, 10,
            5, 5, 15, 15,
            100, 100, 110, 110,
        ]);
        // Hurtboxes: 0:[8..12, 8..12] (hits 0,2), 1:[25..26, 2..3] (hits 1), 2:[-50..-40, -50..-40] (hits none)
        bp.hurtAabbs.set([
            8, 8, 12, 12,
            25, 2, 26, 3,
            -50, -50, -40, -40,
        ]);

        const count = bp.run(4, 3);
        expect(count).toBe(3);
        const pairs: Array<[number, number]> = [];
        for (let i = 0; i < count; i++) {
            pairs.push([bp.outPairs[i * 2], bp.outPairs[i * 2 + 1]]);
        }
        expect(pairs).toEqual([[0, 0], [0, 2], [1, 1]]);
    });

    it('respects maxPairs cap, grows geometrically, and isolates buffers between kernels', () => {
        const bp = new AabbBroadphase(2, 2, 2);
        const kernel = new InterestKernel(2, 2);
        kernel.peerCoords.set([0, 0, 100, 0]);
        kernel.entCoords.set([10, 0, 20, 0]);
        kernel.prevFlags.fill(0);

        bp.hitAabbs.set([0, 0, 10, 10, 0, 0, 10, 10]);
        bp.hurtAabbs.set([0, 0, 10, 10, 0, 0, 10, 10]);
        // 4 overlapping pairs exist, but maxPairs=2 stops early and emits the first 2
        expect(bp.run(2, 2)).toBe(2);
        expect([bp.outPairs[0], bp.outPairs[1], bp.outPairs[2], bp.outPairs[3]])
            .toEqual([0, 0, 0, 1]);

        // Running broadphase must never corrupt InterestKernel buffers (no shared memory aliasing).
        kernel.run(2, 2, 50, 60, 10000);
        expect([...kernel.outFlags.subarray(0, 4)]).toEqual([1, 1, 0, 0]);

        // Geometric growth: growing from 2 -> 3 allocates at least 4 slots
        bp.ensureCapacity(3, 3, 3);
        expect(bp.hitAabbs.length).toBe(16);
        expect(bp.hurtAabbs.length).toBe(16);
        expect(bp.outPairs.length).toBe(8);

        kernel.ensureCapacity(3, 3);
        expect(kernel.peerCoords.length).toBe(8);
        expect(kernel.entCoords.length).toBe(8);
        expect(kernel.outFlags.length).toBe(16);
    });

    it('throws RangeError when run() counts exceed allocated capacity', () => {
        const bp = new AabbBroadphase(2, 2, 4);
        expect(() => bp.run(3, 1)).toThrowError(RangeError);
        expect(() => bp.run(1, 3)).toThrowError(RangeError);

        const kernel = new InterestKernel(2, 3);
        expect(() => kernel.run(3, 2, 100, 200, 10000)).toThrowError(RangeError);
        expect(() => kernel.run(2, 4, 100, 200, 10000)).toThrowError(RangeError);
    });

    it('computes wrapped-torus interest matrix with hysteresis', () => {
        const kernel = new InterestKernel(2, 3);
        kernel.ensureCapacity(2, 3);
        // Peer 0 at (0, 0), Peer 1 at (9900, 0) near wrap boundary 10000
        kernel.peerCoords.set([0, 0, 9900, 0]);
        // Entities: 0:(100, 0), 1:(6500, 0) [in hysteresis band 6000..7000 for peer 0], 2:(-9900, 0) [200 away from peer 1 across wrap!]
        kernel.entCoords.set([100, 0, 6500, 0, -9900, 0]);
        // Previous flags: peer 0 previously saw entity 1, peer 1 saw none
        kernel.prevFlags.set([0, 1, 0, 0, 0, 0]);

        kernel.run(2, 3, 6000, 7000, 10000);
        // Peer 0: ent 0 (100 <= 6000 -> 1), ent 1 (prev=1, 6500 <= 7000 -> 1), ent 2 (9900 > 6000 -> 0)
        // Peer 1: ent 0 (9800 > 6000 -> 0), ent 1 (3400 <= 6000 -> 1), ent 2 (wrap dist 200 <= 6000 -> 1)
        expect([...kernel.outFlags.subarray(0, 6)]).toEqual([1, 1, 0, 0, 1, 1]);
    });
});
