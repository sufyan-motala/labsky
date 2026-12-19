// "How busy is the lab's mind right now": one smoothed 0..1 level that drives the core glow, plus per-link heat
// that makes the links around an event surge. Pure helpers; at level 0 / heat 0 every consumer is a no-op, so the
// calm sky is exactly the one it always was.
import type { UniverseState } from './types.ts';

/** Seconds for a link's heat to fall from 1 to 0 after an event touched it. */
export const HEAT_S = 2.5;
/** Extra packet speed (multiple of base) on a fully hot link. */
export const HEAT_SPEED = 3;

/** Eased activity: rises fast (a burst of work lights the core at once), falls slowly (it lingers, then calms). */
export function stepActivity(cur: number, target: number, dt: number): number {
  const rate = target > cur ? 6 : 0.9;
  return cur + (target - cur) * Math.min(1, dt * rate);
}

/** Target level: the busiest agent's `think`, or the decaying pulse left by any drawn event. */
export function activityTarget(thinks: number, pulse: number): number {
  return Math.max(thinks, pulse);
}

/** Heat every link touching body `i` (an event's actor or target) and the uplink path to the core via its host. */
export function heatBody(uni: UniverseState, i: number, host: number): void {
  if (i === 0) return; // the core touches every uplink: heating them all would be a flood, not a signal
  for (const ed of uni.edges) {
    if (ed.a === i || ed.b === i || (host >= 0 && (ed.a === host || ed.b === host) && (ed.a === 0 || ed.b === 0))) {
      ed.heat = 1;
    }
  }
}

/** Per-frame: decay link heat, accumulate each hot link's extra packet travel, ease the activity level. */
export function stepActivityFrame(uni: UniverseState, dt: number): void {
  let maxThink = 0;
  for (const a of uni.agents) if (uni.bodies[a].think > maxThink) maxThink = uni.bodies[a].think;
  uni.pulse = Math.max(0, uni.pulse - dt * 0.45);
  uni.activity = stepActivity(uni.activity, activityTarget(maxThink, uni.pulse), dt);
  for (const ed of uni.edges) {
    if (ed.heat <= 0) continue;
    ed.warp += dt * HEAT_SPEED * ed.heat;
    ed.heat = Math.max(0, ed.heat - dt / HEAT_S);
  }
}
