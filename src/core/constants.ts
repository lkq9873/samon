/**
 * World geometry. The garden is a fixed-size bed of sand so that a garden
 * looks the same on every device and a shared link replays identically.
 *
 * One world unit equals one height-field cell. Cell (i, j) covers the square
 * [i, i+1) × [j, j+1) and is sampled at its centre (i + 0.5, j + 0.5).
 */
export const FIELD_W = 1280;
export const FIELD_H = 800;

/** Tile edge in cells — the granularity of copy-on-write undo snapshots. */
export const TILE = 32;
export const TILES_X = FIELD_W / TILE;
export const TILES_Y = FIELD_H / TILE;

/** Stroke points are stored in 1/Q units, which keeps them small integers. */
export const Q = 8;

/**
 * Stroke points may lie this far outside the bed: the rake can leave it, and
 * straight passes begin and end well clear of the frame.
 */
export const POINT_MARGIN = 1024;

/** Hard limits that keep gardens cheap to store, share and replay. */
export const MAX_STONES = 24;
export const MAX_UNDO_STEPS = 80;
export const MAX_UNDO_BYTES = 96 * 1024 * 1024;
