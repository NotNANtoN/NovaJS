/** 32-bit unsigned FNV-1a hash for deterministic sampling and indexing. */
export function fnv1a32(value: string): number {
    let hash = 2166136261;
    for (let i = 0; i < value.length; i++) {
        hash ^= value.charCodeAt(i);
        hash = Math.imul(hash, 16777619);
    }
    return hash >>> 0;
}

/** Deterministic integer in [0, 99] derived from FNV-1a. */
export function fnv1aPercent(value: string): number {
    return fnv1a32(value) % 100;
}
