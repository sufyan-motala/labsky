// Deterministic driver for Universe: a synthetic lab, seeded Math.random, a fixed frame script. Returns a
// digest of every per-frame output buffer so a refactor can prove it changed nothing (see universe-golden.test.ts).
import { createHash } from 'node:crypto';
import type { Entity, LabEvent } from '@labsky/model';
import { Store } from '../src/state.ts';
import { Universe } from '../src/scene/universe.ts';
import type { Quality } from '../src/scene/universe.ts';

export const QUALITY: Quality = {
  dust: 1,
  edgeSegs: 12,
  trailSegs: 48,
  sun: [16, 12],
  ring: 48,
  downloads: 120,
  packets: 140,
};

function seeded(seed: number): () => number {
  let s = seed >>> 0;
  return () => {
    s = (s + 0x6d2b79f5) >>> 0;
    let t = s;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

export function lab(): Store {
  const st = new Store();
  const E = (
    id: string,
    kind: Entity['kind'],
    parent: string | undefined,
    status: Entity['status'],
    metrics: Record<string, number> = {},
  ): Entity => ({
    id,
    kind,
    label: id,
    status,
    source: id.startsWith('h2') ? 'src2' : 'src1',
    parent,
    metrics,
  });
  const ents: Entity[] = [
    E('core', 'core', undefined, 'ok', { cpu: 0.3, rx: 5e5, tx: 2e5 }),
    E('h1', 'host', undefined, 'ok', { cpu: 0.5, temp: 66, gpu: 0.6 }),
    E('h2', 'host', undefined, 'warn', { cpu: 0.2, temp: 40 }),
    E('h3', 'host', undefined, 'crit', { cpu: 0.9, dl: 3e6 }),
  ];
  for (let h = 1; h <= 3; h++) {
    for (let s = 0; s < 3; s++) {
      const sid = `h${h}-st${s}`;
      ents.push(
        E(sid, 'stack', `h${h}`, s === 2 && h === 1 ? 'crit' : 'ok', {
          memBytes: 2 ** (26 + s * 3),
          cpu: 0.1 * s,
          streams: s === 1 ? 3 : 0,
          dl: s === 0 && h === 1 ? 4e5 : 0,
        }),
      );
      for (let v = 0; v < 6; v++) {
        ents.push(
          E(`${sid}-sv${v}`, 'service', sid, v === 4 ? 'down' : 'ok', {
            memBytes: 2 ** (22 + v),
            qps: v === 2 ? 40 : 0,
            blocked: 0.3,
          }),
        );
      }
    }
    ents.push(E(`h${h}-disk`, 'disk', `h${h}`, h === 3 ? 'warn' : 'ok'));
  }
  ents.push(
    E('dev1', 'device', 'core', 'ok'),
    E('dev2', 'device', 'core', 'ok'),
    E('cl1', 'client', 'core', 'ok'),
    E('cl2', 'client', 'core', 'ok'),
  );
  ents.push(E('pr1', 'probe', 'core', 'ok'), E('pr2', 'probe', 'core', 'crit'), E('pr3', 'probe', 'core', 'warn'));
  ents.push(E('ag1', 'agent', 'h1-st0', 'ok'), E('ag2', 'agent', 'core', 'ok'));
  st.entities = new Map(ents.map((e) => [e.id, e]));
  st.edges = [
    { id: 'e1', from: 'h1', to: 'h2', kind: 'net', rate: 1e6 },
    { id: 'e2', from: 'h2-st0', to: 'h3-st1', kind: 'flow' },
  ] as Store['edges'];
  st.sources = [
    { id: 'src1', label: 's1', ok: true },
    { id: 'src2', label: 's2', ok: false },
  ] as Store['sources'];
  return st;
}

function digest(parts: ArrayLike<number>[]): string {
  const h = createHash('sha1');
  for (const p of parts)
    h.update(Buffer.from((p as Float32Array).buffer, (p as Float32Array).byteOffset, (p as Float32Array).byteLength));
  return h.digest('hex').slice(0, 12);
}

type Priv = Record<string, any>;

/** Digests of the output buffers after each phase of a fixed script. */
export function run(): Record<string, string> {
  const realRandom = Math.random;
  Math.random = seeded(12345);
  try {
    const st = lab();
    const u = new Universe(st, QUALITY);
    const P = u as unknown as Priv;
    const out: Record<string, string> = {};
    const snap = (tag: string): void => {
      const bodies = new Float32Array(u.bodies.length * 8);
      u.bodies.forEach((b, i) =>
        bodies.set([b.pos.x, b.pos.y, b.pos.z, b.theta, b.size, b.flash, b.nova, b.deploy], i * 8),
      );
      out[tag] = digest([
        bodies,
        P.planets.instanceMatrix.array,
        P.moons.instanceMatrix.array,
        P.planets.instanceColor.array,
        P.moons.instanceColor.array,
        P.glowPos,
        P.glowCol,
        P.glowSize,
        P.linePos,
        P.trailPos,
        P.trailCol,
        P.ripPos,
        P.ripCol,
        P.ripSize,
        P.ripW,
      ]);
    };
    out.layout = digest([
      Float32Array.from(u.bodies.flatMap((b) => [b.r, b.theta, b.omega, b.lift, b.size, b.pos.x, b.pos.y, b.pos.z])),
      Float32Array.from([
        u.extent,
        u.ringR,
        u.coreR,
        u.center.x,
        u.center.y,
        u.center.z,
        u.galaxies.length,
        u.agents.length,
        u.crits.length,
      ]),
    ]);
    let t = 0;
    const frame = (dt: number, motion = 1, focus = 0): void => {
      t += dt * motion; // as the frame loop's clock does
      u.update(t, dt, motion, focus);
    };
    for (let i = 0; i < 120; i++) frame(1 / 60);
    snap('idle');
    const ev = (
      id: number,
      actor: string | undefined,
      target: string | undefined,
      level: LabEvent['level'],
      fx?: LabEvent['fx'],
    ): LabEvent => ({ id, ts: 0, source: 's', level, text: 't', actor, target, fx });
    u.event(ev(1, 'ag1', 'h2-st1-sv1', 'info'));
    u.event(ev(2, undefined, 'h3', 'crit'));
    u.event(ev(3, 'ag2', 'h1-st2', 'warn', 'deploy'));
    u.event(ev(4, 'h1', 'h2', 'info'));
    for (let i = 0; i < 90; i++) frame(1 / 60);
    snap('events');
    for (let i = 0; i < 200; i++) frame(1 / 30, 0.5);
    snap('settled');
    u.setSpotlight(u.byId.get('h1-st1-sv2')!);
    for (let i = 0; i < 60; i++) frame(1 / 60, 1, Math.min(1, i / 30));
    snap('spot');
    u.setSpotlight(-1);
    u.gwSize = 9;
    u.wpp = 0.07;
    for (let i = 0; i < 60; i++) frame(1 / 60);
    snap('wpp');
    // Metric change (delta) then refresh.
    const e = st.entities.get('h1-st0-sv1')!;
    st.entities.set(e.id, { ...e, status: 'crit', metrics: { ...e.metrics, qps: 90, streams: 2, dl: 9e6 } });
    u.refresh();
    for (let i = 0; i < 60; i++) frame(1 / 60);
    snap('refresh');
    // A disk turns critical: belt arcs recolour, galaxy tint uniforms change.
    const dk = st.entities.get('h1-disk')!;
    st.entities.set(dk.id, { ...dk, status: 'crit' });
    u.refresh();
    out.belt = digest([
      ...u.galaxies.map((g) => g.colors.array as Float32Array),
      Float32Array.from(
        u.galaxies.flatMap((g) => [g.mat.uniforms.uTintAmt.value, g.mat.uniforms.uHeat.value, g.mat.userData.bright]),
      ),
      Float32Array.from(
        u.bodies.flatMap((b) => [
          b.glow,
          b.busy,
          b.targetSize,
          b.streams,
          b.dl,
          b.qps,
          b.blocked,
          b.color.r,
          b.color.g,
          b.color.b,
        ]),
      ),
      Float32Array.from(u.crits),
      Float32Array.from(P.dlBody),
      Float32Array.from(P.streamers),
    ]);
    u.setDust(0.5);
    out.dust = digest([Float32Array.from(P.dustGeos.map((g: any) => g.drawRange.count))]);
    return out;
  } finally {
    Math.random = realRandom;
  }
}
