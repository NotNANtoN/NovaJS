/**
 * Classic EV Nova monochrome steel, charcoal, silver, and gold HUD palette.
 * Shared across PixiJS HUD overlays and DOM HUD widgets.
 */
export const CLASSIC_HUD_FONT = 'Geneva, Arial, sans-serif';
export const CLASSIC_HUD_MONO_FONT = 'Geneva, Monaco, Arial, sans-serif';

export const CLASSIC_HUD_HEX = {
    bg: 0x08080a,
    bgHeader: 0x111317,
    bgSurface: 0x0e1014,
    bgRow: 0x121418,
    bgRowSelected: 0x1e2228,
    border: 0x4b525c,
    borderSubtle: 0x323740,
    borderBright: 0x9ca3af,
    gridRing: 0x252930,
    gridRingOuter: 0x3b414c,
    gridCrosshair: 0x1d2026,
    textPrimary: 0xffffff,
    textSecondary: 0xb8b8b8,
    textMuted: 0x8c8c94,
    accentGold: 0xe8df7a,
    accentSilver: 0xd4d4d8,
    barTrack: 0x1a1d24,
    barFill: 0xc8ccd2,
    barFillHigh: 0xe8df7a,
    danger: 0xe06060,
} as const;

export const CLASSIC_HUD_CSS = {
    fontFamily: CLASSIC_HUD_FONT,
    bg: '#08080a',
    bgTranslucent: 'rgba(8, 8, 10, 0.90)',
    bgPanel: 'rgba(8, 8, 10, 0.94)',
    bgRow: 'rgba(18, 20, 24, 0.85)',
    bgButton: '#14161a',
    bgButtonActive: '#232730',
    border: '#4b525c',
    borderSubtle: '#333840',
    borderActive: '#9ca3af',
    textPrimary: '#ffffff',
    textSecondary: '#b8b8b8',
    textMuted: '#8c8c94',
    accentGold: '#e8df7a',
    accentSilver: '#d4d4d8',
    barTrack: '#1a1d24',
    shieldBar: '#c8ccd2',
    danger: '#e06060',
} as const;
