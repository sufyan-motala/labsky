// Body positions: each body orbits its parent in the (ax, bx) plane; parents are always placed before children.
import { stepMoon } from './pulses.ts';
import { thinkFloor } from './agent-state.ts';
import type { Body, UniverseState } from './types.ts';
import { DEPLOY_S, NOVA_S } from '../palette.ts';
import { isMoon } from '../math.ts';
import { shaderTime } from '../materials.ts';
import { IDLE_CPU } from './tuning.ts';

/** Next orbit angle for a free-running body: busier bodies (moons excepted) orbit up to 1.55x faster (0.75 idle .. 1.55 flat out). */
export function orbitStep(theta: number, omega: number, busy: number, mdt: number): number {
  return theta + mdt * omega * (0.75 + busy * 0.8);
}

/**
 * Moves the breathing of the core or a host on by one frame, faster under load. Added up per frame: as `t * pace`, each
 * new reading would move it by uptime x the change in pace, to a random point.
 */
function stepBreath(b: Body, mdt: number): void {
  const m = b.e.metrics;
  const cpu = m?.cpu ?? IDLE_CPU;
  b.breath += mdt * (b.kind === 'core' ? 0.5 + cpu : 0.8 + cpu * 2.5);
  b.gpuBreath += mdt * (0.6 + (m?.gpu ?? 0) * 2.2);
}

/** Positions at the current angles without moving anything, for what is measured before the first frame. */
export function settle(bodies: Body[]): void {
  for (const b of bodies) {
    if (b.parent < 0) continue;
    const c = Math.cos(b.theta) * b.r;
    const s = Math.sin(b.theta) * b.r;
    b.pos.copy(bodies[b.parent].pos).addScaledVector(b.ax, c).addScaledVector(b.bx, s).addScaledVector(b.nx, b.lift);
  }
}

/** Positions, parents first (bodies were appended in dependency order), plus the per-body flash/nova/deploy decay. */
export function stepBodies(uni: UniverseState, t: number, dt: number, mdt: number): void {
  const B = uni.bodies;
  for (let i = 0; i < B.length; i++) {
    const b = B[i];
    if (b.think > 0) b.think = Math.max(0, b.think - dt * 0.55);
    if (b.kind === 'agent') b.think = Math.max(b.think, thinkFloor(b.e.metrics?.state, t));
    if (b.flash > 0) b.flash = Math.max(0, b.flash - dt * 0.9);
    if (b.nova > 0) {
      b.nova = Math.max(0, b.nova - dt / NOVA_S);
      if (b.nova > 0.45) b.flash = Math.max(b.flash, (b.nova - 0.45) / 0.55); // the core stays white-hot for the first half
    }
    if (b.deploy > 0) b.deploy = Math.max(0, b.deploy - dt / DEPLOY_S);
    if (b.parent < 0) {
      stepBreath(b, mdt);
      continue; // core and hosts are fixed
    }
    const p = B[b.parent];
    // Moons share their shell's circle, so their own load must not change their speed (they would run into each other).
    const busy = isMoon(b.kind, p.kind) ? 0 : b.busy;
    const ang = b.fixed ? b.theta + shaderTime(t) * b.omega : (b.theta = orbitStep(b.theta, b.omega, busy, mdt));
    b.ang = ang;
    const r = b.r;
    const c = Math.cos(ang) * r;
    const s = Math.sin(ang) * r;
    // Agents breathe: a slow bob above the disc.
    const lift = b.halo ? b.lift0 + Math.sin(t * 0.7 + b.phase) * 0.25 : b.lift;
    b.pos.set(
      p.pos.x + b.ax.x * c + b.bx.x * s + b.nx.x * lift,
      p.pos.y + b.ax.y * c + b.bx.y * s + b.nx.y * lift,
      p.pos.z + b.ax.z * c + b.bx.z * s + b.nx.z * lift,
    );
    if (b.kind === 'agent') stepMoon(uni, b, dt); // a subagent splits off its parent agent / rejoins
    b.size += (b.targetSize - b.size) * Math.min(1, dt * 2);
  }
}
