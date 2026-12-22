/**
 * Geometry for the hail dialog.
 *
 * Retail's dialog item lists live in the Nova application's own resource fork,
 * not in the data files, so the panel is laid out against the PICT's borders:
 * one message pane inset from the frame, with the buttons on the footer strip
 * the artwork already provides.
 */

export const COMMS_SHIP_BACKGROUND = 'nova:8511'; // Retail PICT 8511 "Communications"
export const COMMS_PLANET_BACKGROUND = 'nova:8512'; // Retail PICT 8512 "Planet Communications"
export const COMMS_ESCORT_BACKGROUND = 'nova:8513'; // Retail PICT 8513 "Escort communications"

/** Authentic retail communications dialog layout. */
export const COMMS_LAYOUT = {
    background: COMMS_SHIP_BACKGROUND,
    width: 387,
    height: 219,
    /** The dark pane, in coordinates relative to the panel's centre. */
    message: { x: -170, y: -82, width: 340, height: 120 },
    hostileMessageHeight: 112,
    mercyY: 44,
    footerY: 74,
    buttonHeight: 25,
} as const;

export interface CommsMessageRect {
    readonly x: number;
    readonly y: number;
    readonly width: number;
    readonly height: number;
}

/**
 * Computes the clipped inner message viewport relative to the panel center,
 * clamping safely inside whatever background PICT dimensions are loaded and
 * leaving room above the extra "Beg for Mercy" button in hostile channels.
 */
export function commsMessageBounds(opts?: {
    frameWidth?: number;
    frameHeight?: number;
    hostile?: boolean;
}): CommsMessageRect {
    const frameW = opts?.frameWidth && opts.frameWidth >= 200 ? opts.frameWidth : COMMS_LAYOUT.width;
    const frameH = opts?.frameHeight && opts.frameHeight >= 120 ? opts.frameHeight : COMMS_LAYOUT.height;
    const sideInset = Math.max(20, Math.round(frameW * 0.06));
    const topInset = Math.max(26, Math.round(frameH * 0.125));
    const width = Math.max(120, Math.min(COMMS_LAYOUT.message.width, frameW - sideInset * 2));
    const x = -Math.round(width / 2);
    const y = Math.max(COMMS_LAYOUT.message.y, -Math.round(frameH / 2) + topInset);
    const maxBottom = opts?.hostile
        ? Math.min(COMMS_LAYOUT.mercyY - 10, Math.round(frameH / 2) - 68)
        : Math.min(COMMS_LAYOUT.footerY - 32, Math.round(frameH / 2) - 44);
    const targetHeight = opts?.hostile ? COMMS_LAYOUT.hostileMessageHeight : COMMS_LAYOUT.message.height;
    const height = Math.max(48, Math.min(targetHeight, maxBottom - y));
    return { x, y, width, height };
}

export interface CommsButtonSlot {
    x: number;
    y: number;
    width: number;
}

const BUTTON_CAPS = 26;

/**
 * Space buttons evenly along the footer, accounting for each button's 26px caps.
 * Widths represent the inner text area passed to Button, and buttons are spaced
 * with consistent margins and gaps without overlapping.
 */
export function commsButtonSlots(
    widths: readonly number[],
    layout: { width: number, footerY: number } = COMMS_LAYOUT,
    margin = 12,
    gap = 8,
): CommsButtonSlot[] {
    const totalPhysical = widths.reduce((sum, width) => sum + width + BUTTON_CAPS, 0)
        + gap * Math.max(0, widths.length - 1);
    const available = layout.width - margin * 2;
    // Buttons that do not fit are squeezed proportionally rather than
    // overflowing the frame.
    const scale = totalPhysical > available ? available / totalPhysical : 1;
    let x = -totalPhysical * scale / 2;
    return widths.map(width => {
        const scaled = Math.max(24, width * scale);
        const slot = { x, y: layout.footerY, width: scaled };
        x += (width + BUTTON_CAPS + gap) * scale;
        return slot;
    });
}
