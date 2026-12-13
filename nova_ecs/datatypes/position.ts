import { isLeft, right } from 'nova_ecs/either';
import { immerable } from 'immer';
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
    override [immerable] = true;
    static override fromVectorLike(v: VectorLike) {
        return new Position(v.x, v.y);
    }

    constructor(x: number, y: number) {
        super(wrap(x), wrap(y));
    }

    protected override factory(x: number, y: number): Position {
        return new Position(x, y);
    }

    getClosestRelativeTo(other: Position) {
        let relativeToZero = this.subtract(other);
        let xOffset = 0;
        let yOffset = 0;

        if (relativeToZero.x > BOUNDARY) {
            xOffset = 1;
        }
        else if (relativeToZero.x < -BOUNDARY) {
            xOffset = -1;
        }
        if (relativeToZero.y > BOUNDARY) {
            yOffset = 1;
        }
        else if (relativeToZero.y < -BOUNDARY) {
            yOffset = -1;
        }

        return new Position(
            this.x + xOffset * (BOUNDARY * 2),
            this.y + yOffset * (BOUNDARY * 2)
        )
    }
}
