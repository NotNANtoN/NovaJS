interface Point {
    x: number;
    y: number;
}

function cross(origin: Point, a: Point, b: Point): number {
    return (a.x - origin.x) * (b.y - origin.y) - (a.y - origin.y) * (b.x - origin.x);
}

/**
 * Computes the convex hull of a set of 2D points using Andrew's monotone chain.
 *
 * The returned vertices are not repeated at the end. Collinear points inside
 * an edge are omitted, while one- and two-point inputs are preserved.
 */
export function convexHullPoints(points: readonly Point[]): Point[] {
    const sorted: Point[] = [];
    for (let i = 0; i < points.length; i++) {
        const p = points[i];
        if (Number.isFinite(p.x) && Number.isFinite(p.y)) {
            sorted.push(p);
        }
    }
    if (sorted.length <= 1) {
        return sorted;
    }

    sorted.sort((a, b) => (a.x - b.x) || (a.y - b.y));

    // Deduplicate identical points in-place.
    let uniqueCount = 1;
    for (let i = 1; i < sorted.length; i++) {
        const prev = sorted[uniqueCount - 1];
        const curr = sorted[i];
        if (curr.x !== prev.x || curr.y !== prev.y) {
            sorted[uniqueCount++] = curr;
        }
    }
    sorted.length = uniqueCount;

    if (uniqueCount <= 1) {
        return sorted;
    }

    const lower: Point[] = [];
    for (let i = 0; i < uniqueCount; i++) {
        const p = sorted[i];
        while (lower.length >= 2 && cross(lower[lower.length - 2], lower[lower.length - 1], p) <= 0) {
            lower.pop();
        }
        lower.push(p);
    }

    const upper: Point[] = [];
    for (let i = uniqueCount - 1; i >= 0; i--) {
        const p = sorted[i];
        while (upper.length >= 2 && cross(upper[upper.length - 2], upper[upper.length - 1], p) <= 0) {
            upper.pop();
        }
        upper.push(p);
    }

    lower.pop();
    upper.pop();
    for (let i = 0; i < upper.length; i++) {
        lower.push(upper[i]);
    }
    return lower;
}

/**
 * Computes a convex hull directly from an RGBA image buffer.
 *
 * Pixels with alpha >= `alphaThreshold` are treated as visible. Only the
 * leftmost and rightmost visible pixels of each row can be extreme vertices
 * of the hull, avoiding full interior scans. Coordinates are returned as a
 * flat `Float32Array` of `[x0, y0, x1, y1, ...]` in image space with (0, 0)
 * at the upper-left corner.
 */
export function convexHullRgba(
    rgba: Uint8Array,
    width: number,
    height: number,
    alphaThreshold: number,
): Float32Array {
    if (width <= 0 || height <= 0 || rgba.length < width * height * 4) {
        return new Float32Array(0);
    }

    const candidates: Point[] = [];
    for (let y = 0; y < height; y++) {
        const rowBase = y * width * 4;
        let minX = -1;
        let maxX = -1;
        for (let x = 0; x < width; x++) {
            if (rgba[rowBase + (x << 2) + 3] >= alphaThreshold) {
                if (minX === -1) {
                    minX = x;
                }
                maxX = x;
            }
        }
        if (minX !== -1) {
            candidates.push({ x: minX, y });
            if (maxX !== minX) {
                candidates.push({ x: maxX, y });
            }
        }
    }

    const hull = convexHullPoints(candidates);
    const output = new Float32Array(hull.length * 2);
    for (let i = 0; i < hull.length; i++) {
        output[i * 2] = hull[i].x;
        output[i * 2 + 1] = hull[i].y;
    }
    return output;
}
