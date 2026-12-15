// Named tuning knobs shared by several universe modules (palette.ts holds colours, pool sizes and timings).
// Values are the ones the scene always used; the comments say why they are what they are.

/** Deepest parent chain the renderer follows (host <- stack <- service <- agent ...). Guards against cycles. */
export const MAX_DEPTH = 8;
/** cpu assumed when a host / core reports none: a calm, lightly breathing galaxy rather than a dead one. */
export const IDLE_CPU = 0.2;
/** GPU utilisation under which the galaxy GPU glow / ring is not drawn (a tinted disc at 0 % reads as a flat blob). */
export const GPU_IDLE = 0.03;
/** The agent is the one body people look for: it never draws smaller than this many CSS px (x `wpp`). */
export const AGENT_PX = 14;
/** Bodies smaller than this are "small subjects" (moons, probes): a spotlight on them dims the neighbourhood harder. */
export const SMALL_BODY = 0.45;
/** Brightness multiplier of anything whose entity is `down` (or whose source is down): dimmed, not hidden. */
export const DOWN_DIM = 0.3;
/** Most download-emitting bodies that share the packet pool (the fastest ones win). */
export const MAX_DL_BODIES = 6;
/** Hard cap on network links, so a huge edge list can not blow the line buffer. */
export const MAX_EDGES = 300;
