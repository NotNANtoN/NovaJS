/** Convert a legacy numeric resource identifier to its canonical namespace. */
export function resourceId(id: string | number): string {
    return typeof id === 'number' ? `nova:${id}` : id;
}

/** Strip any namespace prefix (e.g. "nova:128" -> "128"). */
export function bareResourceId(id: string | number): string {
    const s = typeof id === 'string' ? id : String(id);
    const colon = s.lastIndexOf(':');
    return colon >= 0 ? s.slice(colon + 1) : s;
}

/** Parse the numeric suffix of a resource id (e.g. "nova:128" -> 128), or NaN. */
export function numericResourceId(id: string | number): number {
    return Number(bareResourceId(id));
}

export function sameResourceId(
    a: string | number | undefined,
    b: string | number | undefined,
): boolean {
    if (a === undefined || b === undefined || a === '' || b === '') {
        return false;
    }
    const sa = String(a);
    const sb = String(b);
    return sa === sb || bareResourceId(sa) === bareResourceId(sb);
}

export const novaResourceId = (id: number): string => resourceId(id);

/** True when `id` belongs to the canonical `nova:` namespace. */
export function isNovaResourceId(id: string | undefined): boolean {
    return Boolean(id && id.startsWith('nova:'));
}
