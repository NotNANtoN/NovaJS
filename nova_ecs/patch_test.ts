import 'jasmine';
import { Angle, Vector } from './datatypes/vector';
import { Position } from './datatypes/position';
import { applyPatches, cloneValue, diffValues, Patch, valuesEqual } from './patch';

describe('patch engine', () => {
    function roundTrip<T>(base: T, next: T): { patches: Patch[]; result: T } {
        const patches = diffValues(base, next);
        const result = applyPatches(cloneValue(base), patches);
        return { patches, result };
    }

    it('handles primitives and NaN without spurious patches', () => {
        expect(diffValues(1, 1)).toEqual([]);
        expect(diffValues('abc', 'abc')).toEqual([]);
        expect(diffValues(NaN, NaN)).toEqual([]);
        expect(diffValues(-0, 0)).toEqual([]);
        expect(diffValues(null, null)).toEqual([]);
        expect(diffValues(undefined, undefined)).toEqual([]);

        const { patches, result } = roundTrip<number | string>(1, 'two');
        expect(patches).toEqual([{ op: 'replace', path: [], value: 'two' }]);
        expect(result).toBe('two');
    });

    it('diffs and patches nested plain objects including add, replace, remove', () => {
        const base: Record<string, unknown> = {
            a: 1,
            b: { nested: 'old', keep: true, drop: 'bye' },
            removedKey: 42,
        };
        const next: Record<string, unknown> = {
            a: 2,
            b: { nested: 'new', keep: true, added: [1, 2] },
            freshKey: { x: 9 },
        };

        const { patches, result } = roundTrip(base, next);
        expect(result).toEqual(next);
        expect(valuesEqual(result, next)).toBeTrue();
        // Ensure remove patches omit the `value` property (required by binary packet validator)
        const removePatch = patches.find(p => p.op === 'remove');
        expect(removePatch).toBeDefined();
        expect('value' in removePatch!).toBeFalse();
    });

    it('handles arrays: push, pop, splice, replace, and shrink', () => {
        // Push
        {
            const base = { items: ['a', 'b'] };
            const next = { items: ['a', 'b', 'c', 'd'] };
            const { patches, result } = roundTrip(base, next);
            expect(patches).toEqual([
                { op: 'add', path: ['items', 2], value: 'c' },
                { op: 'add', path: ['items', 3], value: 'd' },
            ]);
            expect(result).toEqual(next);
        }

        // Pop / shrink
        {
            const base = { items: [1, 2, 3, 4] };
            const next = { items: [1, 2] };
            const { patches, result } = roundTrip(base, next);
            expect(patches).toEqual([
                { op: 'replace', path: ['items', 'length'], value: 2 },
            ]);
            expect(result).toEqual(next);
        }

        // Middle replace + shrink (splice)
        {
            const base = { items: ['a', 'b', 'c', 'd'] };
            const next = { items: ['a', 'X', 'd'] };
            const { result } = roundTrip(base, next);
            expect(result).toEqual(next);
        }

        // Apply explicit insert / remove array patches
        {
            const target = { items: ['a', 'c'] };
            applyPatches(target, [{ op: 'add', path: ['items', 1], value: 'b' }]);
            expect(target.items).toEqual(['a', 'b', 'c']);
            applyPatches(target, [{ op: 'remove', path: ['items', 1] }]);
            expect(target.items).toEqual(['a', 'c']);
        }
    });

    it('handles Map add, update, nested update, and remove', () => {
        const base = new Map<string, { count: number; firing: boolean; target?: string }>([
            ['laser', { count: 2, firing: false }],
            ['missile', { count: 10, firing: true, target: 'enemy-1' }],
        ]);
        const next = new Map<string, { count: number; firing: boolean; target?: string }>([
            ['laser', { count: 2, firing: true, target: 'enemy-2' }],
            ['torpedo', { count: 4, firing: false }],
        ]);

        const { patches, result } = roundTrip(base, next);
        expect(result).toBeInstanceOf(Map);
        expect([...result.entries()]).toEqual([...next.entries()]);
        expect(valuesEqual(result, next)).toBeTrue();
        // Verify patch structure matches binary_packet.ts expectations for WeaponsState
        expect(patches.some(p => p.op === 'remove' && p.path.length === 1 && p.path[0] === 'missile' && !('value' in p))).toBeTrue();
        expect(patches.some(p => p.op === 'replace' && p.path[0] === 'laser' && p.path[1] === 'firing' && p.value === true)).toBeTrue();
        expect(patches.some(p => p.op === 'add' && p.path[0] === 'laser' && p.path[1] === 'target' && p.value === 'enemy-2')).toBeTrue();
        expect(patches.some(p => p.op === 'add' && p.path[0] === 'torpedo')).toBeTrue();
    });

    it('handles Set add and remove', () => {
        const base = { tags: new Set(['alpha', 'beta']) };
        const next = { tags: new Set(['beta', 'gamma']) };

        const { result } = roundTrip(base, next);
        expect(result.tags).toBeInstanceOf(Set);
        expect([...result.tags]).toEqual(['beta', 'gamma']);
        expect(valuesEqual(result, next)).toBeTrue();
    });

    it('preserves Vector, Position, and Angle instances through clone, diff, and patch', () => {
        const base = {
            pos: new Position(10, 20),
            vel: new Vector(1, -2),
            rot: new Angle(0.5),
        };
        const next = {
            pos: new Position(30, 40),
            vel: new Vector(1, -2),
            rot: new Angle(1.25),
        };

        const cloned = cloneValue(base);
        expect(cloned.pos).toBeInstanceOf(Position);
        expect(cloned.vel).toBeInstanceOf(Vector);
        expect(cloned.vel instanceof Position).toBeFalse();
        expect(cloned.rot).toBeInstanceOf(Angle);
        expect(cloned.pos).not.toBe(base.pos);

        const { patches, result } = roundTrip(base, next);
        expect(patches.length).toBe(2);
        expect(result.pos).toBeInstanceOf(Position);
        expect(result.pos).toEqual(new Position(30, 40));
        expect(result.vel).toEqual(new Vector(1, -2));
        expect(result.rot).toBeInstanceOf(Angle);
        expect(result.rot).toEqual(new Angle(1.25));
    });

    it('does not clone opaque class instances and guards prototype pollution keys', () => {
        class Opaque {
            constructor(public id: number) { }
        }
        const instance = new Opaque(7);
        const obj = { ref: instance };
        const cloned = cloneValue(obj);
        expect(cloned.ref).toBe(instance);

        expect(() => applyPatches({ a: 1 }, [{ op: 'add', path: ['__proto__', 'polluted'], value: true }])).toThrow();
        expect(() => applyPatches({ a: 1 }, [{ op: 'replace', path: ['constructor'], value: {} }])).toThrow();
    });
});
