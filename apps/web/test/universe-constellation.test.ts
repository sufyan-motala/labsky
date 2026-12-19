// Run constellations: the pure run/layout/fade rules (constellation.ts) and the neutral rule (no tool-tagged events,
// or ?constellation=0, leaves every output buffer exactly as it was).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { getHeapStatistics } from 'node:v8';
import type { LabEvent } from '@labsky/model';
import {
  IDLE_END_S,
  MAX_CONST,
  MAX_NODES,
  endRun,
  fadeFromSearch,
  fadeOf,
  liveCount,
  liveOf,
  makeTracker,
  noteTool,
  observeState,
  tick,
} from '../src/scene/universe/constellation.ts';
import { QUALITY, lab, run } from './universe-golden.ts';
import { Universe } from '../src/scene/universe.ts';

const FADE = 180;

function feed(tr: ReturnType<typeof makeTracker>, actor: string, tools: string): void {
  const m: Record<string, string> = { r: 'read', w: 'write', s: 'shell', n: 'net', a: 'agent', o: 'other' };
  for (const c of tools) noteTool(tr, actor, m[c]);
}

function shape(tr: ReturnType<typeof makeTracker>, actor: string): number[] {
  const s = tr.slots.find((x) => x.used && x.actor === actor)!;
  return Array.from({ length: s.n }, (_, i) => [s.x[i], s.y[i], s.z[i]]).flat();
}

test('layout is deterministic per actor + class sequence, and differs between sequences and actors', () => {
  const a = makeTracker(FADE);
  const b = makeTracker(FADE);
  feed(a, 'ag', 'rrwsrwn');
  feed(b, 'ag', 'rrwsrwn');
  assert.deepEqual(shape(a, 'ag'), shape(b, 'ag'));
  feed(b, 'other', 'rrwsrwn');
  assert.notDeepEqual(shape(b, 'other'), shape(b, 'ag'));
  const c = makeTracker(FADE);
  feed(c, 'ag', 'rrwsrwa');
  assert.notDeepEqual(shape(c, 'ag'), shape(a, 'ag'));
  for (const v of shape(a, 'ag')) assert.ok(Number.isFinite(v) && Math.abs(v) <= 1);
});

test('repeated class clusters, class changes branch out; long varied runs spread wider than short ones', () => {
  const extent = (t: string): number => {
    const tr = makeTracker(FADE);
    feed(tr, 'ag', t);
    const s = tr.slots[0];
    let m = 0;
    for (let i = 0; i < s.n; i++) m = Math.max(m, Math.hypot(s.x[i], s.y[i], s.z[i]));
    return m;
  };
  const step = (t: string, i: number): number => {
    const tr = makeTracker(FADE);
    feed(tr, 'ag', t);
    const s = tr.slots[0];
    return Math.hypot(s.x[i] - s.x[i - 1], s.y[i] - s.y[i - 1], s.z[i] - s.z[i - 1]);
  };
  assert.ok(step('rrr', 2) < step('rwr', 1) * 0.7, 'same-class step is shorter than a branch step');
  assert.ok(extent('rwsnarwsnarwsna'.repeat(3)) > extent('rrr') * 1.5);

  assert.ok(extent('r'.repeat(20)) < extent('rwsnarwsnarwsnarwsna'));
});

test('caps: a run stops at MAX_NODES; at most MAX_CONST shapes, oldest-fading evicted first', () => {
  const tr = makeTracker(FADE);
  feed(tr, 'ag', 'r'.repeat(MAX_NODES + 20));
  assert.equal(tr.slots[0].n, MAX_NODES);
  // Fill every slot with frozen shapes of different ages (a0 oldest), then one more run: the one closest to fading goes.
  endRun(tr, liveOf(tr, 'ag')!);
  for (let i = 0; i < MAX_CONST - 1; i++) {
    tick(tr, 10);
    feed(tr, `a${i}`, 'rw');
    endRun(tr, liveOf(tr, `a${i}`)!);
  }
  assert.equal(liveCount(tr), MAX_CONST);
  tick(tr, 10);
  feed(tr, 'new', 'rw');
  assert.equal(liveCount(tr), MAX_CONST);
  assert.ok(liveOf(tr, 'new'));
  assert.ok(!tr.slots.some((x) => x.used && x.actor === 'ag'), 'the shape closest to fading was evicted');
  assert.ok(tr.slots.some((x) => x.used && x.actor === 'a0'));
  // With every slot live, a new actor evicts the run that has been quiet longest.
  const t2 = makeTracker(FADE);
  for (let i = 0; i < MAX_CONST; i++) {
    tick(t2, 1);
    feed(t2, `l${i}`, 'rw');
  }
  feed(t2, 'x', 'rw');
  assert.ok(liveOf(t2, 'x') && !liveOf(t2, 'l0') && liveOf(t2, 'l1'));
});

test('run end rules: state leaving working ends it; idle state alone does not; silence ends it at IDLE_END_S', () => {
  const tr = makeTracker(FADE);
  feed(tr, 'ag', 'rws');
  const s = liveOf(tr, 'ag')!;
  observeState(tr, s, 0); // idle when the first call arrived: not a run end yet
  assert.ok(s.live);
  observeState(tr, s, 1);
  observeState(tr, s, 1);
  assert.ok(s.live && s.sawWorking);
  observeState(tr, s, 2); // waiting leaves working too
  assert.ok(!s.live && s.used, 'froze');
  assert.equal(fadeOf(tr, s), 1);

  const q = makeTracker(FADE);
  feed(q, 'ag', 'rw');
  tick(q, IDLE_END_S - 1);
  assert.ok(liveOf(q, 'ag'));
  noteTool(q, 'ag', 'shell'); // activity restarts the clock
  tick(q, IDLE_END_S - 1);
  assert.ok(liveOf(q, 'ag'));
  tick(q, 2);
  assert.ok(!liveOf(q, 'ag') && q.slots[0].used, 'silence froze it');
  // The next call after the freeze starts a NEW run in another slot.
  noteTool(q, 'ag', 'read');
  assert.equal(liveCount(q), 2);

  const gone = makeTracker(FADE);
  feed(gone, 'ag', 'rw');
  observeState(gone, gone.slots[0], -1); // agent body disappeared
  assert.ok(!gone.slots[0].live);
});

test('a run shorter than MIN_NODES vanishes instead of freezing; unknown classes and effect-off record nothing', () => {
  const tr = makeTracker(FADE);
  feed(tr, 'ag', 'r');
  endRun(tr, liveOf(tr, 'ag')!);
  assert.equal(liveCount(tr), 0);
  assert.equal(noteTool(tr, 'ag', 'rm -rf'), false);
  assert.equal(noteTool(tr, 'ag', undefined), false);
  const off = makeTracker(0);
  assert.equal(noteTool(off, 'ag', 'read'), false);
  assert.equal(liveCount(off), 0);
});

test('fade: full while live, holds then eases to 0 over the fade, slot released afterwards', () => {
  const tr = makeTracker(FADE);
  feed(tr, 'ag', 'rwsn');
  const s = liveOf(tr, 'ag')!;
  assert.equal(fadeOf(tr, s), 1);
  endRun(tr, s);
  let prev = 1;
  for (let i = 1; i <= 9; i++) {
    tick(tr, FADE / 10);
    const f = fadeOf(tr, s);
    assert.ok(f < prev && f > 0, `step ${i}: ${f}`);
    prev = f;
  }
  tick(tr, FADE / 10 + 0.01);
  assert.equal(fadeOf(tr, s), 0);
  assert.equal(liveCount(tr), 0);
});

test('?constellation=<minutes>: default 3, 0 = off, junk keeps the default', () => {
  assert.equal(fadeFromSearch(''), 180);
  assert.equal(fadeFromSearch('?debug&constellation=5'), 300);
  assert.equal(fadeFromSearch('?constellation=0'), 0);
  assert.equal(fadeFromSearch('?constellation=abc'), 180);
  assert.equal(fadeFromSearch('?constellation='), 180);
  assert.equal(fadeFromSearch('?constellation=9999'), 180);
});

// ---- the scene side -------------------------------------------------------------------------------------------

type Priv = Record<string, any>;
const ev = (id: number, actor: string | undefined, tool?: LabEvent['tool']): LabEvent => ({
  id,
  ts: 0,
  source: 's',
  level: 'info',
  text: 't',
  actor,
  target: 'h2-st1-sv1',
  tool,
});
function buffers(u: Universe): number[][] {
  const P = u as unknown as Priv;
  return [P.glowPos, P.glowCol, P.glowSize, P.linePos, P.trailPos, P.trailCol].map((a: Float32Array) => Array.from(a));
}
function drive(search: string, tool: LabEvent['tool'], frames = 600): Universe {
  const g = globalThis as unknown as { location?: unknown };
  g.location = { search };
  const real = Math.random;
  let s = 7;
  Math.random = () => (s = (s * 1664525 + 1013904223) >>> 0) / 4294967296;
  try {
    const u = new Universe(lab(), QUALITY);
    for (let i = 0; i < 30; i++) u.update(i / 60, 1 / 60, 1);
    for (let i = 0; i < 10; i++) u.event(ev(i, 'ag1', tool));
    for (let i = 0; i < frames; i++) u.update(1 / 2 + i / 60, 1 / 60, 1);
    return u;
  } finally {
    Math.random = real;
    delete g.location;
  }
}

test('neutral rule: untagged events, tagged events with ?constellation=0 and the golden script touch no constellation buffer', () => {
  const plain = buffers(drive('', undefined));
  assert.deepEqual(buffers(drive('?constellation=0', 'read')), plain);
  const u = drive('', undefined);
  assert.equal(u.cn.grown, false);
  assert.equal(liveCount(u.cn.tr), 0);
  // The calm-sky digests are the golden test's job; here: the golden script (no tool tags) never grows the buffers.
  assert.ok(run().idle);
});

test('a non-agent actor with a tool tag draws nothing', () => {
  const g = drive('', undefined);
  const g2 = new Universe(lab(), QUALITY);
  g2.event(ev(1, 'h1', 'read'));
  g2.update(0, 1 / 60, 1);
  assert.equal(liveCount(g2.cn.tr), 0);
  assert.equal(g.cn.grown, false);
});

test('tool-tagged agent events grow a constellation that follows its agent, orbits, freezes on state change and fades', () => {
  const u = drive('?constellation=1', 'read', 0);
  const P = u as unknown as Priv;
  const before = P.glowSize.length;
  for (const [i, t] of (['write', 'shell', 'shell', 'net', 'read'] as const).entries()) u.event(ev(20 + i, 'ag1', t));
  assert.equal(liveCount(u.cn.tr), 1);
  let t = 5;
  const step = (n: number): void => {
    for (let i = 0; i < n; i++) u.update((t += 1 / 60), 1 / 60, 1);
  };
  step(5);
  assert.ok(u.cn.grown && P.glowSize.length > before && u.cn.glowBase === before);
  const s = u.cn.tr.slots.find((x) => x.used)!;
  assert.equal(s.n, 15);
  const base = u.cn.glowBase;
  assert.ok(P.glowSize[base + 14] > 0 && P.glowSize[base + 15] === 0);
  assert.equal(P.trailGeo.drawRange.count, u.cn.lineBase + 14 * 2);
  // Orbits: the tip moves relative to the agent body.
  const ag = u.bodies[u.byId.get('ag1')!];
  const rel = (): number[] => [s.px - ag.pos.x, s.py - ag.pos.y, s.pz - ag.pos.z];
  const r0 = rel();
  step(120);
  const r1 = rel();
  assert.ok(Math.hypot(r1[0] - r0[0], r1[1] - r0[1], r1[2] - r0[2]) > 1e-3, 'rotates round the agent');
  assert.equal(
    Math.round(Math.hypot(...r0) * 100),
    Math.round(Math.hypot(...r1) * 100) - 0 || 0 + Math.round(Math.hypot(...r0) * 100),
    'radius stays',
  );
  // The agent leaves working: freezes; later it fades out, buffers cleared.
  ag.e = { ...ag.e, metrics: { ...ag.e.metrics, state: 1 } };
  step(2);
  assert.ok(s.live);
  ag.e = { ...ag.e, metrics: { ...ag.e.metrics, state: 0 } };
  step(2);
  assert.ok(!s.live && s.used);
  const f0 = fadeOf(u.cn.tr, s);
  step(60 * 20);
  assert.ok(fadeOf(u.cn.tr, s) < f0);
  step(60 * 45);
  assert.equal(liveCount(u.cn.tr), 0);
  step(2);
  assert.equal(P.trailGeo.drawRange.count, u.cn.lineBase);
  assert.ok(P.glowSize.subarray(base).every((v: number) => v === 0));
});

test('survives a universe rebuild: the tracker is per store', () => {
  const st = lab();
  const a = new Universe(st, QUALITY);
  a.event(ev(1, 'ag1', 'read'));
  a.event(ev(2, 'ag1', 'write'));
  const b = new Universe(st, QUALITY);
  assert.equal(liveCount(b.cn.tr), 1);
  b.update(0, 1 / 60, 1);
  assert.ok(b.cn.grown);
});

test('per-frame allocation with live constellations stays within the universe budget', () => {
  const u = drive('?constellation=5', undefined, 0);
  const tools = ['read', 'write', 'shell', 'net', 'agent', 'other'] as const;
  let t = 3;
  const frames = (n: number): void => {
    for (let i = 0; i < n; i++) u.update((t += 1 / 60), 1 / 60, 1);
  };
  for (let i = 0; i < 40; i++) u.event(ev(100 + i, i % 2 ? 'ag1' : 'ag2', tools[(i * 7) % 6]));
  frames(6000);
  assert.ok(liveCount(u.cn.tr) >= 2);
  const samples: number[] = [];
  for (let k = 0; k < 7; k++) {
    const a = getHeapStatistics().total_allocated_bytes;
    frames(1000);
    samples.push((getHeapStatistics().total_allocated_bytes - a) / 1000);
  }
  samples.sort((x, y) => x - y);
  // Universe.update alone measures ~1 KB/frame warmed; constellations must add (almost) nothing.
  assert.ok(samples[3] < 3072, `median ${samples[3].toFixed(0)} B/frame`);
});
