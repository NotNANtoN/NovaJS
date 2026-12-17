import { Component } from 'nova_ecs/component';
import { Angle } from 'nova_ecs/datatypes/angle';
import { Position, wrapCoordinate } from 'nova_ecs/datatypes/position';
import { Vector } from 'nova_ecs/datatypes/vector';

export enum Guidance {
    zeroOrder, // Point at the enemy
    firstOrder, // Linear approximation
};

export function zeroOrderGuidance(position: Position, targetPosition: Position): Angle {
    // Point at the target
    return new Angle(Math.atan2(
        wrapCoordinate(targetPosition.x - position.x),
        -wrapCoordinate(targetPosition.y - position.y),
    ));
}

export function firstOrderGuidance(position: Position, velocity: Vector,
    targetPosition: Position, targetVelocity: Vector, shotSpeed: number): Angle[] {
    if (!(shotSpeed > 0)) {
        return [];
    }
    const invSpeed = 1 / shotSpeed;
    const posX = wrapCoordinate(targetPosition.x - position.x) * invSpeed;
    const posY = wrapCoordinate(targetPosition.y - position.y) * invSpeed;
    const velX = (targetVelocity.x - velocity.x) * invSpeed;
    const velY = (targetVelocity.y - velocity.y) * invSpeed;

    const a = velX * velX + velY * velY - 1;
    const b = 2 * (posX * velX + posY * velY);
    const c = posX * posX + posY * posY;

    if (Math.abs(a) < 1e-6) {
        if (Math.abs(b) < 1e-6) {
            return [];
        }
        const t = -c / b;
        if (t < 0) {
            return [];
        }
        return [new Angle(Math.atan2(posX + velX * t, -(posY + velY * t)))];
    }

    const det = b * b - 4 * a * c;
    if (det < 0) {
        return [];
    }

    const detSqrt = Math.sqrt(det);
    const inv2a = 0.5 / a;
    const t1 = (-b - detSqrt) * inv2a;
    const t2 = (-b + detSqrt) * inv2a;

    const hitTimes: number[] = [];
    if (t1 >= 0 && t2 >= 0) {
        if (t1 <= t2) {
            hitTimes.push(t1, t2);
        } else {
            hitTimes.push(t2, t1);
        }
    } else if (t1 >= 0) {
        hitTimes.push(t1);
    } else if (t2 >= 0) {
        hitTimes.push(t2);
    }

    return hitTimes.map(time =>
        new Angle(Math.atan2(posX + velX * time, -(posY + velY * time))));
}

export function firstOrderWithFallback(position: Position, velocity: Vector,
    targetPosition: Position, targetVelocity: Vector, shotSpeed: number): Angle {
    const dx = wrapCoordinate(targetPosition.x - position.x);
    const dy = wrapCoordinate(targetPosition.y - position.y);
    if (!(shotSpeed > 0)) {
        return new Angle(Math.atan2(dx, -dy));
    }

    const invSpeed = 1 / shotSpeed;
    const relPosX = dx * invSpeed;
    const relPosY = dy * invSpeed;
    const relVelX = (targetVelocity.x - velocity.x) * invSpeed;
    const relVelY = (targetVelocity.y - velocity.y) * invSpeed;

    const a = relVelX * relVelX + relVelY * relVelY - 1;
    const b = 2 * (relPosX * relVelX + relPosY * relVelY);
    const c = relPosX * relPosX + relPosY * relPosY;

    let time = -1;
    if (Math.abs(a) < 1e-6) {
        if (Math.abs(b) >= 1e-6) {
            const t = -c / b;
            if (t >= 0) {
                time = t;
            }
        }
    } else {
        const det = b * b - 4 * a * c;
        if (det >= 0) {
            const sqrtD = Math.sqrt(det);
            const inv2a = 0.5 / a;
            const t1 = (-b - sqrtD) * inv2a;
            const t2 = (-b + sqrtD) * inv2a;
            if (t1 >= 0 && t2 >= 0) {
                time = t1 < t2 ? t1 : t2;
            } else if (t1 >= 0) {
                time = t1;
            } else if (t2 >= 0) {
                time = t2;
            }
        }
    }

    if (time < 0) {
        return new Angle(Math.atan2(dx, -dy));
    }
    return new Angle(Math.atan2(relPosX + relVelX * time, -(relPosY + relVelY * time)));
}

export const GuidanceComponent = new Component<{
    guidance: Guidance,
}>('GuidanceComponent');
