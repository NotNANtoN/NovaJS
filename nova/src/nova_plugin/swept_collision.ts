import * as SAT from 'sat';

interface Point { x: number; y: number }
type Shape = SAT.Polygon | SAT.Circle;
const EPSILON = 1e-9;

function circleTime(px: number, py: number, vx: number, vy: number, radius: number): number | undefined {
    const c = px * px + py * py - radius * radius;
    if (c <= EPSILON) return 0;
    const a = vx * vx + vy * vy;
    const b = px * vx + py * vy;
    if (a === 0 || b >= 0) return undefined;
    const discriminant = b * b - a * c;
    if (discriminant < -EPSILON) return undefined;
    // Stable smaller root, including tangencies.
    const t = c / (-b + Math.sqrt(Math.max(0, discriminant)));
    return t >= 0 && t <= 1 ? t : undefined;
}

function polygonTime(
    aPoints: readonly SAT.Vector[],
    aOx: number,
    aOy: number,
    bPoints: readonly SAT.Vector[],
    bOx: number,
    bOy: number,
    vx: number,
    vy: number,
): number | undefined {
    const aCount = aPoints.length;
    const bCount = bPoints.length;
    if (aCount === 0 || bCount === 0) return undefined;

    let enter = 0;
    let exit = 1;

    for (let which = 0; which < 2; which++) {
        const poly = which === 0 ? aPoints : bPoints;
        const count = poly.length;
        for (let i = 0; i < count; i++) {
            const p0 = poly[i];
            const p1 = poly[(i + 1) % count];
            const axisX = -(p1.y - p0.y);
            const axisY = p1.x - p0.x;
            if (axisX * axisX + axisY * axisY === 0) continue;

            let minA = Infinity;
            let maxA = -Infinity;
            for (let j = 0; j < aCount; j++) {
                const pt = aPoints[j];
                const proj = (pt.x + aOx) * axisX + (pt.y + aOy) * axisY;
                if (proj < minA) minA = proj;
                if (proj > maxA) maxA = proj;
            }

            let minB = Infinity;
            let maxB = -Infinity;
            for (let j = 0; j < bCount; j++) {
                const pt = bPoints[j];
                const proj = (pt.x + bOx) * axisX + (pt.y + bOy) * axisY;
                if (proj < minB) minB = proj;
                if (proj > maxB) maxB = proj;
            }

            const low = minB - maxA;
            const high = maxB - minA;
            const speed = vx * axisX + vy * axisY;
            if (speed === 0) {
                if (low > EPSILON || high < -EPSILON) return undefined;
            } else {
                const t0 = low / speed;
                const t1 = high / speed;
                const lo = t0 < t1 ? t0 : t1;
                const hi = t0 < t1 ? t1 : t0;
                if (lo > enter) enter = lo;
                if (hi < exit) exit = hi;
                if (enter > exit + EPSILON) return undefined;
            }
        }
    }

    return enter <= 1 && exit >= 0 ? enter : undefined;
}

function circlePolygonTime(
    cx: number,
    cy: number,
    radius: number,
    polyPoints: readonly SAT.Vector[],
    polyOx: number,
    polyOy: number,
    vx: number,
    vy: number,
): number | undefined {
    const count = polyPoints.length;
    if (count === 0) return undefined;

    // The rounded polygon is the polygon interior plus its edge capsules.
    let best: number | undefined;
    let positive = false;
    let negative = false;

    for (let i = 0; i < count; i++) {
        const p0 = polyPoints[i];
        const p1 = polyPoints[(i + 1) % count];
        const sx = p0.x + polyOx;
        const sy = p0.y + polyOy;
        const ex = p1.x - p0.x;
        const ey = p1.y - p0.y;
        const rx = cx - sx;
        const ry = cy - sy;
        const cross = ex * ry - ey * rx;
        if (cross > EPSILON) positive = true;
        if (cross < -EPSILON) negative = true;

        const vertexTime = circleTime(rx, ry, vx, vy, radius);
        if (vertexTime !== undefined) {
            if (vertexTime === 0) return 0;
            if (best === undefined || vertexTime < best) best = vertexTime;
        }

        const length = Math.hypot(ex, ey);
        if (length === 0) continue;
        const tx = ex / length;
        const ty = ey / length;
        const nx = -ty;
        const ny = tx;
        const distance = rx * nx + ry * ny;
        const speed = vx * nx + vy * ny;
        const along = rx * tx + ry * ty;
        if (Math.abs(distance) <= radius && along >= 0 && along <= length) return 0;
        if (speed === 0) continue;

        const vAlong = vx * tx + vy * ty;
        for (let s = -1; s <= 1; s += 2) {
            const side = s * radius;
            const t = (side - distance) / speed;
            const projection = along + t * vAlong;
            if (t >= 0 && t <= 1 && projection >= 0 && projection <= length) {
                if (t === 0) return 0;
                if (best === undefined || t < best) best = t;
            }
        }
    }

    if (count >= 3 && !(positive && negative)) return 0;
    return best;
}

const ZERO_POINT: Point = { x: 0, y: 0 };

/** Earliest translational contact in [0, 1]. Shapes are endpoint geometry;
 * displacements move them from their tick starts to those endpoints. No shape
 * is mutated or retained. Rotation/frame changes are deliberately not swept.
 *
 * `shiftA` translates A's whole sweep. Lag compensation uses it to test a
 * projectile against where a target was, rather than where it is now.
 */
export function sweptHullTime(a: readonly Shape[], b: readonly Shape[],
    da: Point, db: Point, shiftA: Point = ZERO_POINT): number | undefined {
    const vx = da.x - db.x;
    const vy = da.y - db.y;
    const offsetAx = shiftA.x - da.x;
    const offsetAy = shiftA.y - da.y;
    const offsetBx = -db.x;
    const offsetBy = -db.y;

    let first: number | undefined;
    for (let i = 0; i < a.length; i++) {
        const sa = a[i];
        const aIsCircle = sa instanceof SAT.Circle;
        const aOx = sa.pos.x + offsetAx;
        const aOy = sa.pos.y + offsetAy;
        for (let j = 0; j < b.length; j++) {
            const sb = b[j];
            const bOx = sb.pos.x + offsetBx;
            const bOy = sb.pos.y + offsetBy;
            let t: number | undefined;
            if (aIsCircle) {
                if (sb instanceof SAT.Circle) {
                    t = circleTime(aOx - bOx, aOy - bOy, vx, vy, sa.r + sb.r);
                } else {
                    t = circlePolygonTime(aOx, aOy, sa.r, sb.calcPoints, bOx, bOy, vx, vy);
                }
            } else if (sb instanceof SAT.Circle) {
                t = circlePolygonTime(bOx, bOy, sb.r, sa.calcPoints, aOx, aOy, -vx, -vy);
            } else {
                t = polygonTime(sa.calcPoints, aOx, aOy, sb.calcPoints, bOx, bOy, vx, vy);
            }
            if (t === 0) return 0;
            if (t !== undefined && (first === undefined || t < first)) first = t;
        }
    }
    return first;
}
