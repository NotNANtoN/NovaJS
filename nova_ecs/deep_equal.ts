/**
 * Structural equality for plain JSON-like values, Maps, and typed tuples.
 * Missing properties and properties explicitly set to `undefined` compare equal
 * to match JSON serialization semantics without allocating serialized strings.
 */
export function deepEqual(a: unknown, b: unknown): boolean {
    if (Object.is(a, b)) return true;
    if (typeof a !== 'object' || typeof b !== 'object' || a === null || b === null) {
        return false;
    }
    if (Array.isArray(a)) {
        if (!Array.isArray(b) || a.length !== b.length) return false;
        for (let i = 0; i < a.length; i++) {
            if (!deepEqual(a[i], b[i])) return false;
        }
        return true;
    }
    if (Array.isArray(b)) return false;
    if (a instanceof Map && b instanceof Map) {
        if (a.size !== b.size) return false;
        for (const [key, val] of a) {
            if (!b.has(key) || !deepEqual(val, b.get(key))) return false;
        }
        return true;
    }
    const aRec = a as Record<string, unknown>;
    const bRec = b as Record<string, unknown>;
    const aKeys = Object.keys(aRec);
    for (let i = 0; i < aKeys.length; i++) {
        const key = aKeys[i];
        if (!deepEqual(aRec[key], bRec[key])) return false;
    }
    const bKeys = Object.keys(bRec);
    for (let i = 0; i < bKeys.length; i++) {
        const key = bKeys[i];
        if (!(key in aRec) && bRec[key] !== undefined) return false;
    }
    return true;
}

export function shallowTupleEqual(
    a: readonly unknown[] | undefined,
    b: readonly unknown[] | undefined,
): boolean {
    if (a === b) return true;
    if (!a || !b || a.length !== b.length) return false;
    for (let i = 0; i < a.length; i++) {
        if (!Object.is(a[i], b[i])) return false;
    }
    return true;
}
