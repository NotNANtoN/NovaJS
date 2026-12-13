import 'jasmine';
import {
    isWasmKernelReady,
    WasmAabbBroadphase,
    wasmFnv1aBytes,
    WasmInterestKernel,
} from './wasm_kernels';

describe('wasm_kernels', () => {
    it('instantiates the synchronous WebAssembly kernel module', () => {
        expect(isWasmKernelReady()).toBeTrue();
    });

    it('finds exact overlapping AABB pairs in linear memory', () => {
        const bp = new WasmAabbBroadphase(4, 3, 16);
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

    it('computes wrapped-torus interest matrix with hysteresis', () => {
        const kernel = new WasmInterestKernel(2, 3);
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

    it('matches standard 32-bit FNV-1a hash', () => {
        const bytes = new TextEncoder().encode('NovaJS-WASM-Kernel-10x');
        let expected = 0x811c9dc5;
        for (let i = 0; i < bytes.length; i++) {
            expected ^= bytes[i];
            expected = Math.imul(expected, 0x01000193);
        }
        expect(wasmFnv1aBytes(bytes)).toBe(expected >>> 0);
    });
});
