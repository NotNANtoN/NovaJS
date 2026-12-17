import 'jasmine';
import { Angle, Vector } from './datatypes/vector';
import { Position } from './datatypes/position';
import { applyPatches, applyPatchesBestEffort, cloneValue, diffValues, isCloneableContainer, Patch, valuesEqual } from './patch';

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

    it('blocks prototype pollution on arrays and in cloneValue from JSON.parse', () => {
        expect(() => applyPatches([1, 2], [{ op: 'replace', path: ['__proto__'], value: {} }])).toThrow();
        expect(() => applyPatches([1, 2], [{ op: 'add', path: ['constructor'], value: 'evil' }])).toThrow();
        expect(() => applyPatches([1, 2], [{ op: 'remove', path: ['prototype'] }])).toThrow();

        const parsed = JSON.parse('{"__proto__":{"polluted":true},"a":1}');
        const cloned = cloneValue(parsed) as Record<string, unknown>;
        expect(cloned.a).toBe(1);
        expect(Object.prototype.hasOwnProperty.call(cloned, '__proto__')).toBeFalse();
        expect((cloned as { polluted?: boolean }).polluted).toBeUndefined();
        expect(Object.getPrototypeOf(cloned)).toBe(Object.prototype);
    });

    it('enforces array bounds and rejects invalid array patch keys (DoS protection)', () => {
        expect(() => applyPatches([1, 2], [{ op: 'replace', path: ['length'], value: 1e9 }])).toThrow();
        expect(() => applyPatches([1, 2], [{ op: 'replace', path: ['length'], value: -1 }])).toThrow();
        expect(() => applyPatches([1, 2], [{ op: 'replace', path: ['length'], value: 1.5 }])).toThrow();
        expect(() => applyPatches([1, 2], [{ op: 'add', path: [1e6], value: 'x' }])).toThrow();
        expect(() => applyPatches([1, 2], [{ op: 'add', path: [-1], value: 'x' }])).toThrow();
        expect(() => applyPatches([1, 2], [{ op: 'replace', path: [2], value: 'x' }])).toThrow();
        expect(() => applyPatches([1, 2], [{ op: 'replace', path: [-1], value: 'x' }])).toThrow();
        expect(() => applyPatches([1, 2], [{ op: 'remove', path: [2] }])).toThrow();
        expect(() => applyPatches([1, 2], [{ op: 'remove', path: [-1] }])).toThrow();
        expect(() => applyPatches([1, 2], [{ op: 'add', path: ['foo'], value: 'bar' }])).toThrow();
        expect(() => applyPatches([1, 2], [{ op: 'replace', path: ['foo'], value: 'bar' }])).toThrow();
        expect(() => applyPatches([1, 2], [{ op: 'remove', path: ['foo'] }])).toThrow();

        // Valid array patches still work
        const arr = [1, 2, 3];
        applyPatches(arr, [
            { op: 'add', path: [3], value: 4 },
            { op: 'add', path: ['-'], value: 5 },
            { op: 'replace', path: ['length'], value: 2 },
        ]);
        expect(arr).toEqual([1, 2]);
    });

    it('treats NaN coordinates on Position, Vector, and Angle as equal in valuesEqual and diffValues', () => {
        const p1 = new Position(NaN, 5);
        const p2 = new Position(NaN, 5);
        const v1 = new Vector(1, NaN);
        const v2 = new Vector(1, NaN);
        const a1 = new Angle(NaN);
        const a2 = new Angle(NaN);

        expect(valuesEqual(p1, p2)).toBeTrue();
        expect(valuesEqual(v1, v2)).toBeTrue();
        expect(valuesEqual(a1, a2)).toBeTrue();
        expect(diffValues(p1, p2)).toEqual([]);
        expect(diffValues(v1, v2)).toEqual([]);
        expect(diffValues(a1, a2)).toEqual([]);
    });

    it('preserves object element identity in Set across cloneValue, valuesEqual, and diffValues', () => {
        const itemA = { id: 'a' };
        const itemB = { id: 'b' };
        const itemC = { id: 'c' };
        const set1 = new Set([itemA, itemB]);
        const cloned = cloneValue(set1);
        expect(cloned).not.toBe(set1);
        expect(valuesEqual(cloned, set1)).toBeTrue();

        const set2 = new Set([itemB, itemC]);
        const patches = diffValues(set1, set2);
        const patched = applyPatches(cloneValue(set1), patches);
        expect(valuesEqual(patched, set2)).toBeTrue();
        expect(patched.has(itemB)).toBeTrue();
        expect(patched.has(itemC)).toBeTrue();
        expect(patched.has(itemA)).toBeFalse();
    });

    it('applyPatchesBestEffort applies each patch at most once when a later patch fails and handles missing replace value', () => {
        const stepArgs: [{ items: string[]; note?: string }, { deleted?: string } | undefined] = [
            { items: ['initial'], note: 'keep' },
            undefined,
        ];
        const patches: Patch[] = [
            { op: 'add', path: [0, 'items', 1], value: 'pushed-once' },
            { op: 'replace', path: [1, 'deleted'], value: 'stale' },
            { op: 'replace', path: [0, 'note'] }, // JSON-stripped undefined value
        ];

        applyPatchesBestEffort(stepArgs, patches);

        expect(stepArgs[0].items).toEqual(['initial', 'pushed-once']);
        expect('note' in stepArgs[0]).toBeTrue();
        expect(stepArgs[0].note).toBeUndefined();
    });

    it('treats Map and Set subclasses (like EntityMap) as opaque rather than cloning them', () => {
        class CustomMap extends Map<string, number> {}
        class CustomSet extends Set<string> {}
        const plainMap = new Map([['a', 1]]);
        const plainSet = new Set(['x']);
        const customMap = new CustomMap([['a', 1]]);
        const customSet = new CustomSet(['x']);

        expect(isCloneableContainer(plainMap)).toBeTrue();
        expect(isCloneableContainer(plainSet)).toBeTrue();
        expect(isCloneableContainer(customMap)).toBeFalse();
        expect(isCloneableContainer(customSet)).toBeFalse();

        expect(cloneValue(plainMap)).not.toBe(plainMap);
        expect(cloneValue(plainSet)).not.toBe(plainSet);
        expect(cloneValue(customMap)).toBe(customMap);
        expect(cloneValue(customSet)).toBe(customSet);
    });
});
