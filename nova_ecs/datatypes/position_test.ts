import { isLeft } from 'nova_ecs/either';
import 'jasmine';
import { wrapAngleDiff } from './angle';
import {
    BOUNDARY,
    Position,
    PositionType,
    wrappedAxisDistance,
    wrappedDelta,
    wrappedDistSq,
} from './position';

describe('Position', () => {
    it('adds positions', () => {
        const v1 = new Position(3, 4);
        const v2 = new Position(7, 9);

        const sum = v1.add(v2);

        expect(sum).toEqual(new Position(10, 13));
        expect(v1).toEqual(new Position(3, 4));
        expect(v2).toEqual(new Position(7, 9));
    });

    it('PositionType decodes into Position', () => {
        const vec = { x: 123, y: 456 };
        const decoded = PositionType.decode(vec);

        if (isLeft(decoded)) {
            fail('Failed to decode position');
            return;
        }

        const position = decoded.right;
        expect(position).toBeInstanceOf(Position);
        expect(position.x).toEqual(vec.x);
        expect(position.y).toEqual(vec.y);
    });

    it('returns positions from its methods', () => {
        const pos = new Position(1, 2);
        expect(pos.scale(1)).toBeInstanceOf(Position);
    });

    it('computes canonical wrapped torus distances and signed deltas', () => {
        expect(wrappedAxisDistance(100, 250)).toBe(150);
        expect(wrappedAxisDistance(BOUNDARY - 100, -BOUNDARY + 50)).toBe(150);

        expect(wrappedDelta(100, 250)).toBe(150);
        expect(wrappedDelta(BOUNDARY - 100, -BOUNDARY + 50)).toBe(150);
        expect(wrappedDelta(-BOUNDARY + 50, BOUNDARY - 100)).toBe(-150);

        expect(wrappedDistSq(BOUNDARY - 30, 0, -BOUNDARY + 10, 30)).toBe(40 * 40 + 30 * 30);
    });

    it('computes shortest signed angle diff in [-PI, PI)', () => {
        expect(wrapAngleDiff(0, Math.PI / 2)).toBeCloseTo(Math.PI / 2, 10);
        expect(wrapAngleDiff(Math.PI - 0.1, -Math.PI + 0.2)).toBeCloseTo(0.3, 10);
        expect(wrapAngleDiff(-Math.PI + 0.2, Math.PI - 0.1)).toBeCloseTo(-0.3, 10);
    });
});
