// What an agent's published state (`metrics.state` from the agents adapter: 0 idle, 1 working, 2 waiting) does to its
// body: working holds a steady glow between its beams; waiting for an approval breathes slowly (the body is already
// amber, `status: warn`). Pure, so it is unit-tested without three.js.

export const WORKING_FLOOR = 0.4;

/** The lowest `think` level an agent may decay to at time `t` (seconds). 0 = no floor, it fades as usual. */
export function thinkFloor(state: number | undefined, t: number): number {
  if (state === 1) return WORKING_FLOOR;
  if (state === 2) return 0.5 + 0.25 * Math.sin(t * 1.8);
  return 0;
}
