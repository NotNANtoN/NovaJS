import { Angle, Vector } from './datatypes/vector';
import { Position } from './datatypes/position';

export interface Patch {
    op: 'replace' | 'add' | 'remove';
    path: (string | number)[];
    value?: unknown;
}

const FORBIDDEN_KEYS = new Set<string | number>(['__proto__', 'constructor', 'prototype']);

function sameScalar(a: unknown, b: unknown): boolean {
    return a === b || (Number.isNaN(a) && Number.isNaN(b));
}

export function isPlainObject(value: unknown): value is Record<string, unknown> {
    if (typeof value !== 'object' || value === null) {
        return false;
    }
    const proto = Object.getPrototypeOf(value);
    return proto === Object.prototype || proto === null;
}

function isServiceObject(value: Record<string, unknown>, depth = 0): boolean {
    if (depth > 3) {
        return false;
    }
    const keys = Object.keys(value);
    for (let i = 0; i < keys.length; i++) {
        const v = value[keys[i]];
        if (typeof v === 'function' || v instanceof Promise) {
            return true;
        }
        if (depth < 3 && isPlainObject(v) && isServiceObject(v, depth + 1)) {
            return true;
        }
    }
    return false;
}

/**
 * Returns true if `value` is a mutable data container or value-object that
 * `cloneValue` duplicates (as opposed to primitives, opaque class instances
 * like `Entity`/`World`/PIXI objects, or service/mock objects containing methods).
 */
export function isCloneableContainer(value: unknown): boolean {
    if (typeof value !== 'object' || value === null) {
        return false;
    }
    if (
        Array.isArray(value)
        || value instanceof Vector
        || value instanceof Angle
    ) {
        return true;
    }
    const proto = Object.getPrototypeOf(value);
    if (proto === Map.prototype || proto === Set.prototype) {
        return true;
    }
    if (proto === Object.prototype || proto === null) {
        return !isServiceObject(value as Record<string, unknown>);
    }
    return false;
}

/**
 * Fast deep clone for plain ECS component/resource data without proxies.
 * Preserves `Position`, `Vector`, `Angle`, `Map`, `Set`, arrays, and plain objects.
 * Opaque class instances (e.g. `Entity`, `EntityMap`, `World`, renderer objects) are returned as-is.
 */
export function cloneValue<T>(value: T): T {
    if (typeof value !== 'object' || value === null) {
        return value;
    }
    if (Array.isArray(value)) {
        const len = value.length;
        const out = new Array<unknown>(len);
        for (let i = 0; i < len; i++) {
            out[i] = cloneValue(value[i]);
        }
        return out as unknown as T;
    }
    if (value instanceof Position) {
        return new Position(value.x, value.y) as unknown as T;
    }
    if (value instanceof Vector) {
        return new Vector(value.x, value.y) as unknown as T;
    }
    if (value instanceof Angle) {
        return new Angle(value.angle) as unknown as T;
    }
    const proto = Object.getPrototypeOf(value);
    if (value instanceof Map && proto === Map.prototype) {
        const out = new Map<unknown, unknown>();
        for (const [k, v] of value) {
            out.set(k, cloneValue(v));
        }
        return out as unknown as T;
    }
    if (value instanceof Set && proto === Set.prototype) {
        return new Set<unknown>(value) as unknown as T;
    }
    if (proto === Object.prototype || proto === null) {
        const src = value as Record<string, unknown>;
        const out: Record<string, unknown> = proto === null ? Object.create(null) : {};
        const keys = Object.keys(src);
        for (let i = 0; i < keys.length; i++) {
            const key = keys[i];
            if (FORBIDDEN_KEYS.has(key)) {
                continue;
            }
            out[key] = cloneValue(src[key]);
        }
        return out as T;
    }
    return value;
}

/**
 * Zero-allocation structural equality check used by dirty tracking hot paths.
 */
export function valuesEqual(a: unknown, b: unknown): boolean {
    if (sameScalar(a, b)) {
        return true;
    }
    if (typeof a !== 'object' || a === null || typeof b !== 'object' || b === null) {
        return false;
    }
    if (Array.isArray(a)) {
        if (!Array.isArray(b) || a.length !== b.length) {
            return false;
        }
        for (let i = 0; i < a.length; i++) {
            if (!valuesEqual(a[i], b[i])) {
                return false;
            }
        }
        return true;
    }
    if (a instanceof Position) {
        return b instanceof Position && sameScalar(a.x, b.x) && sameScalar(a.y, b.y);
    }
    if (a instanceof Vector) {
        return b instanceof Vector && !(b instanceof Position)
            && sameScalar(a.x, b.x) && sameScalar(a.y, b.y);
    }
    if (a instanceof Angle) {
        return b instanceof Angle && sameScalar(a.angle, b.angle);
    }
    if (a instanceof Map) {
        if (!(b instanceof Map) || a.size !== b.size) {
            return false;
        }
        for (const [k, v] of a) {
            if (!b.has(k) || !valuesEqual(v, b.get(k))) {
                return false;
            }
        }
        return true;
    }
    if (a instanceof Set) {
        if (!(b instanceof Set) || a.size !== b.size) {
            return false;
        }
        for (const v of a) {
            if (!b.has(v)) {
                return false;
            }
        }
        return true;
    }
    if (isPlainObject(a) && isPlainObject(b)) {
        let aCount = 0;
        for (const key in a) {
            if (!Object.prototype.hasOwnProperty.call(a, key)) {
                continue;
            }
            aCount++;
            if (!Object.prototype.hasOwnProperty.call(b, key) || !valuesEqual(a[key], b[key])) {
                return false;
            }
        }
        let bCount = 0;
        for (const key in b) {
            if (Object.prototype.hasOwnProperty.call(b, key)) {
                bCount++;
            }
        }
        return aCount === bCount;
    }
    return false;
}

/**
 * Structural diff between `base` and `next` emitting minimal wire-compatible
 * JSON/ECS patches (`replace` / `add` / `remove`).
 */
export function diffValues(
    base: unknown,
    next: unknown,
    basePath: (string | number)[] = [],
    out: Patch[] = [],
): Patch[] {
    if (sameScalar(base, next)) {
        return out;
    }
    if (typeof base !== 'object' || base === null || typeof next !== 'object' || next === null) {
        out.push({ op: 'replace', path: basePath.slice(), value: cloneValue(next) });
        return out;
    }

    if (base instanceof Position && next instanceof Position) {
        if (!sameScalar(base.x, next.x) || !sameScalar(base.y, next.y)) {
            out.push({ op: 'replace', path: basePath.slice(), value: new Position(next.x, next.y) });
        }
        return out;
    }
    if (base instanceof Vector && next instanceof Vector
        && !(base instanceof Position) && !(next instanceof Position)) {
        if (!sameScalar(base.x, next.x) || !sameScalar(base.y, next.y)) {
            out.push({ op: 'replace', path: basePath.slice(), value: new Vector(next.x, next.y) });
        }
        return out;
    }
    if (base instanceof Angle && next instanceof Angle) {
        if (!sameScalar(base.angle, next.angle)) {
            out.push({ op: 'replace', path: basePath.slice(), value: new Angle(next.angle) });
        }
        return out;
    }

    if (Array.isArray(base) && Array.isArray(next)) {
        const baseLen = base.length;
        const nextLen = next.length;
        const common = baseLen < nextLen ? baseLen : nextLen;
        for (let i = 0; i < common; i++) {
            if (!sameScalar(base[i], next[i])) {
                basePath.push(i);
                diffValues(base[i], next[i], basePath, out);
                basePath.pop();
            }
        }
        if (nextLen > baseLen) {
            for (let i = baseLen; i < nextLen; i++) {
                out.push({ op: 'add', path: [...basePath, i], value: cloneValue(next[i]) });
            }
        } else if (nextLen < baseLen) {
            out.push({ op: 'replace', path: [...basePath, 'length'], value: nextLen });
        }
        return out;
    }

    if (base instanceof Map && next instanceof Map) {
        for (const [k, bv] of base) {
            if (!next.has(k)) {
                out.push({ op: 'remove', path: [...basePath, k as string | number] });
            } else {
                const nv = next.get(k);
                if (!sameScalar(bv, nv)) {
                    basePath.push(k as string | number);
                    diffValues(bv, nv, basePath, out);
                    basePath.pop();
                }
            }
        }
        for (const [k, nv] of next) {
            if (!base.has(k)) {
                out.push({ op: 'add', path: [...basePath, k as string | number], value: cloneValue(nv) });
            }
        }
        return out;
    }

    if (base instanceof Set && next instanceof Set) {
        let idx = 0;
        for (const bv of base) {
            if (!next.has(bv)) {
                out.push({ op: 'remove', path: [...basePath, idx], value: bv });
            }
            idx++;
        }
        idx = 0;
        for (const nv of next) {
            if (!base.has(nv)) {
                out.push({ op: 'add', path: [...basePath, idx], value: nv });
            }
            idx++;
        }
        return out;
    }

    if (isPlainObject(base) && isPlainObject(next)) {
        const baseKeys = Object.keys(base);
        for (let i = 0; i < baseKeys.length; i++) {
            const key = baseKeys[i];
            if (!Object.prototype.hasOwnProperty.call(next, key)) {
                out.push({ op: 'remove', path: [...basePath, key] });
            } else {
                const bv = base[key];
                const nv = next[key];
                if (!sameScalar(bv, nv)) {
                    basePath.push(key);
                    diffValues(bv, nv, basePath, out);
                    basePath.pop();
                }
            }
        }
        const nextKeys = Object.keys(next);
        for (let i = 0; i < nextKeys.length; i++) {
            const key = nextKeys[i];
            if (!Object.prototype.hasOwnProperty.call(base, key)) {
                out.push({ op: 'add', path: [...basePath, key], value: cloneValue(next[key]) });
            }
        }
        return out;
    }

    out.push({ op: 'replace', path: basePath.slice(), value: cloneValue(next) });
    return out;
}

function applySinglePatch(root: unknown, patch: Patch): unknown {
    const path = patch.path;
    const len = path.length;
    const value = patch.op === 'replace' && !('value' in patch) ? undefined : patch.value;
    if (len === 0) {
        if (patch.op === 'remove') {
            return undefined;
        }
        return cloneValue(value);
    }

    let curr: unknown = root;
    for (let j = 0; j < len - 1; j++) {
        const segment = path[j];
        if (curr instanceof Map) {
            curr = curr.get(segment);
        } else if (curr !== null && typeof curr === 'object') {
            if (FORBIDDEN_KEYS.has(segment)) {
                throw new Error(`Forbidden patch path segment: ${String(segment)}`);
            }
            if (Array.isArray(curr)) {
                if (
                    typeof segment !== 'number'
                    || !Number.isInteger(segment)
                    || segment < 0
                    || segment >= curr.length
                ) {
                    throw new Error(`Invalid array traversal index: ${String(segment)}`);
                }
                curr = curr[segment];
            } else {
                curr = (curr as Record<string | number, unknown>)[segment];
            }
        } else {
            throw new Error(`Cannot traverse patch path ${path.join('/')} at segment ${String(segment)}`);
        }
    }

    const key = path[len - 1];
    if (curr instanceof Map) {
        if (patch.op === 'remove') {
            curr.delete(key);
        } else {
            curr.set(key, cloneValue(value));
        }
    } else if (curr instanceof Set) {
        if (patch.op === 'remove') {
            curr.delete(value);
        } else if (patch.op === 'add') {
            curr.add(value);
        } else {
            curr.delete(key);
            curr.add(value);
        }
    } else if (curr !== null && typeof curr === 'object') {
        if (FORBIDDEN_KEYS.has(key)) {
            throw new Error(`Forbidden patch key: ${String(key)}`);
        }
        if (Array.isArray(curr)) {
            if (key === 'length') {
                if (
                    patch.op !== 'replace'
                    || typeof value !== 'number'
                    || !Number.isInteger(value)
                    || value < 0
                    || value > curr.length
                ) {
                    throw new Error(`Invalid array length patch: ${String(value)}`);
                }
                curr.length = value;
            } else if (patch.op === 'add') {
                if (key === '-') {
                    curr.push(cloneValue(value));
                } else if (
                    typeof key === 'number'
                    && Number.isInteger(key)
                    && key >= 0
                    && key <= curr.length
                ) {
                    if (key < curr.length) {
                        curr.splice(key, 0, cloneValue(value));
                    } else {
                        curr.push(cloneValue(value));
                    }
                } else {
                    throw new Error(`Invalid array add index: ${String(key)}`);
                }
            } else if (patch.op === 'remove') {
                if (
                    typeof key === 'number'
                    && Number.isInteger(key)
                    && key >= 0
                    && key < curr.length
                ) {
                    curr.splice(key, 1);
                } else {
                    throw new Error(`Invalid array remove index: ${String(key)}`);
                }
            } else {
                if (
                    typeof key === 'number'
                    && Number.isInteger(key)
                    && key >= 0
                    && key < curr.length
                ) {
                    curr[key] = cloneValue(value);
                } else {
                    throw new Error(`Invalid array replace index: ${String(key)}`);
                }
            }
        } else if (patch.op === 'remove') {
            delete (curr as Record<string | number, unknown>)[key];
        } else {
            (curr as Record<string | number, unknown>)[key] = cloneValue(value);
        }
    } else {
        throw new Error(`Cannot apply patch op "${patch.op}" at path ${path.join('/')}`);
    }

    return root;
}

/**
 * Applies `patches` onto `target` in place (or returns a replaced root when
 * a patch targets `path: []`). Never uses proxies.
 */
export function applyPatches<T>(target: T, patches: readonly Patch[]): T {
    let root: unknown = target;
    for (let i = 0; i < patches.length; i++) {
        root = applySinglePatch(root, patches[i]);
    }
    return root as T;
}

/**
 * Applies each patch at most once inside its own `try/catch` so a stale or
 * unresolvable patch is skipped cleanly without aborting subsequent patches or
 * double-applying earlier non-idempotent patches (such as array pushes).
 */
export function applyPatchesBestEffort<T>(target: T, patches: readonly Patch[]): T {
    let root: unknown = target;
    for (let i = 0; i < patches.length; i++) {
        try {
            root = applySinglePatch(root, patches[i]);
        } catch {
            // Skip individual stale/unresolvable patch.
        }
    }
    return root as T;
}
