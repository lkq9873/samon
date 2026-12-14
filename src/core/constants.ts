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

/**
 * Limits on an operation log. A log within all of them is guaranteed to
 * decode from a link; `decodeOps` rejects anything beyond them.
 */
export const MAX_OPS = 4000;
export const MAX_STROKES_PER_OP = 2000;
export const MAX_POINTS_PER_STROKE = 6000;
export const MAX_TOTAL_POINTS = 400_000;
/**
 * Stone placements, changes and removals a log may contain. A garden's own
 * log, compacted, only ever places its stones (at most MAX_STONES).
 */
export const MAX_STONE_OPS = MAX_STONES * 8;
/** Largest encoded log, in bytes (also guards against decompression bombs). */
export const MAX_DECODED_BYTES = 2 * 1024 * 1024;
/**
 * Stamping work a log may ask for, in cells swept (see `opWork`): about the
 * length of every stroke times the width of its tool, and more where a wide
 * tool turns tightly. Room for a couple of thousand long strokes — more than
 * an afternoon of raking — yet small enough that rebuilding even a hostile
 * link's garden takes seconds, not hours.
 */
export const MAX_WORK = 300e6;
/**
 * Work a single operation may ask for. An operation is at times carried out
 * in one go (when redone, or to settle a `fresh` rake at the end of its
 * replay), so this bounds the longest pause. A live stroke stops growing
 * before it gets there (see `Garden.beginStroke`).
 */
export const MAX_OP_WORK = 20e6;
/** Longest single live stroke, in units; points fed beyond it are ignored. */
export const MAX_STROKE_LENGTH = 40_000;
