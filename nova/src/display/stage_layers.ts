/**
 * Canonical PixiJS Stage z-index layers.
 *
 * Keeps world space, HUD overlays, minimap/radial wheel, interactive modals,
 * death/jump transitions, and the flight reticle strictly ordered so flight
 * HUD elements never draw over Spaceport, Starmap, Pilot Dialogs, or Death/Jump
 * overlays regardless of plugin mount order.
 */
export const STAGE_Z = {
    STARFIELD: -10,
    SPACE: 0,
    HUD: 100,
    MINIMAP: 200,
    RADIAL_MENU: 250,
    MODALS: 1000,
    DEATH_AND_FLASH: 2000,
    CURSOR: 100_000,
} as const;
