import { Resource } from 'nova_ecs/resource';

/**
 * Axis-aligned camera viewport bounds in Space (world) coordinates.
 * Updated once per frame by CenterShipSystem and consumed by display systems
 * to frustum-cull off-screen sprites, graphics, sentries, and animations.
 */
export interface ViewportBounds {
    minX: number;
    maxX: number;
    minY: number;
    maxY: number;
    valid: boolean;
}

export const ViewportBoundsResource = new Resource<ViewportBounds>('ViewportBounds');

export function createViewportBounds(): ViewportBounds {
    return {
        minX: -Infinity,
        maxX: Infinity,
        minY: -Infinity,
        maxY: Infinity,
        valid: false,
    };
}

export function updateViewportBounds(
    bounds: ViewportBounds,
    spaceX: number,
    spaceY: number,
    viewW: number,
    viewH: number,
): void {
    bounds.minX = -spaceX;
    bounds.maxX = viewW - spaceX;
    bounds.minY = -spaceY;
    bounds.maxY = viewH - spaceY;
    bounds.valid = true;
}

export function isPointInViewport(
    viewport: ViewportBounds | undefined,
    x: number,
    y: number,
    radius: number,
): boolean {
    if (!viewport || !viewport.valid) {
        return true;
    }
    return x + radius >= viewport.minX
        && x - radius <= viewport.maxX
        && y + radius >= viewport.minY
        && y - radius <= viewport.maxY;
}

export function isSegmentInViewport(
    viewport: ViewportBounds | undefined,
    x1: number,
    y1: number,
    x2: number,
    y2: number,
    pad: number,
): boolean {
    if (!viewport || !viewport.valid) {
        return true;
    }
    const segMinX = x1 < x2 ? x1 : x2;
    const segMaxX = x1 > x2 ? x1 : x2;
    const segMinY = y1 < y2 ? y1 : y2;
    const segMaxY = y1 > y2 ? y1 : y2;
    return segMaxX + pad >= viewport.minX
        && segMinX - pad <= viewport.maxX
        && segMaxY + pad >= viewport.minY
        && segMinY - pad <= viewport.maxY;
}
