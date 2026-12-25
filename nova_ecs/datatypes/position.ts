import { isLeft, right } from 'nova_ecs/either';
import * as t from 'io-ts';
import { mod } from './mod';
import { Vector, VectorLike } from './vector';

export const BOUNDARY = 10000;

export function wrapCoordinate(n: number): number {
    if (n >= -BOUNDARY && n < BOUNDARY) {
        return n === 0 ? 0 : n;
    }
    return mod((n + BOUNDARY), (BOUNDARY * 2)) - BOUNDARY;
}

/**
 * Shortest unsigned distance between two coordinates on the toroidal
 * `[-boundary, boundary)` axis.
 */
export function wrappedAxisDistance(a: number, b: number, boundary = BOUNDARY): number {
    let d = Math.abs(a - b);
    const span = boundary * 2;
    if (d > span) {
        d %= span;
    }
    return d > boundary ? span - d : d;
}

/**
 * Shortest signed displacement from `from` to `to` across the toroidal
 * `[-boundary, boundary)` wrap.
 */
export function wrappedDelta(from: number, to: number, boundary = BOUNDARY): number {
    let d = to - from;
    if (d >= boundary || d < -boundary) {
        const span = boundary * 2;
        d = mod(d + boundary, span) - boundary;
    }
    return d === 0 ? 0 : d;
}

/**
 * Squared Euclidean distance between `(ax, ay)` and `(bx, by)` on the toroidal
 * `[-boundary, boundary)` plane.
 */
export function wrappedDistSq(
    ax: number,
    ay: number,
    bx: number,
    by: number,
    boundary = BOUNDARY,
): number {
    const dx = wrappedDelta(ax, bx, boundary);
    const dy = wrappedDelta(ay, by, boundary);
    return dx * dx + dy * dy;
}

function wrap(n: number): number {
    return wrapCoordinate(n);
}

export const PositionType = new t.Type<Position, VectorLike>(
    'Position',
    (u): u is Position => u instanceof Position,
    (i, context) => {
        const maybeVector = VectorLike.validate(i, context);
        if (isLeft(maybeVector)) {
            return maybeVector;
        }
        return right(Position.fromVectorLike(maybeVector.right));
    },
    VectorLike.encode
);

export class Position extends Vector {
    static override fromVectorLike(v: VectorLike) {
        return new Position(v.x, v.y);
    }

    constructor(x: number, y: number) {
        super(wrap(x), wrap(y));
    }

    protected override factory(x: number, y: number): Position {
        return new Position(x, y);
    }
}
