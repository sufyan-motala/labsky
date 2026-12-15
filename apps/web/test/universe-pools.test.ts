// Pure / WebGL-free pieces of the Universe split: orbit step, comet lifecycle, beam + comet slot choice,
// ripple pool, spark ring, spotlight dimming, and refresh()'s belt skip.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Color, Vector3 } from 'three';
import { orbitStep } from '../src/scene/universe/orbits.ts';
import { arrive, pickComet, stepComet } from '../src/scene/universe/comets.ts';
import { pickBeam } from '../src/scene/universe/beams.ts';
import { put } from '../src/scene/universe/ripples.ts';
import { emitSpark, sparkRate } from '../src/scene/universe/sparks.ts';
import { dimOf, hostOf, isUnder } from '../src/scene/universe/focus.ts';
import { MAX_RIPPLES, MAX_SPARKS, NOVA_HOT } from '../src/scene/palette.ts';
import type { Beam, Body, Comet, RipplePool, SparkPool, UniverseState } from '../src/scene/universe/types.ts';
import { Universe } from '../src/scene/universe.ts';
import { QUALITY, lab } from './universe-golden.ts';

const comet = (over: Partial<Comet> = {}): Comet => ({
  on: false,
  from: 0,
  to: 1,
  t: 0,
  dur: 2,
  color: new Color(),
  size: 1,
  tail: 7,
  lift: new Vector3(),
  event: false,
  ...over,
});
const beamAt = (over: Partial<Beam> = {}): Beam => ({
  on: false,
  from: 0,
  to: 1,
  age: 0,
  travel: 1,
  dur: 3,
  color: new Color(),
  lift: new Vector3(),
  ...over,
});

test('orbitStep: idle bodies move at 0.75x, flat-out at 1.55x, paused motion stands still', () => {
  assert.equal(orbitStep(1, 0.5, 0, 2), 1 + 2 * 0.5 * 0.75);
  assert.ok(Math.abs(orbitStep(1, 0.5, 1, 2) - (1 + 2 * 0.5 * 1.55)) < 1e-12);
  assert.equal(orbitStep(1, 0.5, 1, 0), 1);
  assert.equal(orbitStep(1, -0.5, 0, 2), 1 - 0.75); // retrograde orbits step backwards
});

test('comet lifecycle: stepComet advances, lands once, and only events report an impact', () => {
  const c = comet({ on: true, dur: 2, event: true });
  assert.equal(stepComet(c, 1), false);
  assert.equal(c.t, 0.5);
  assert.ok(c.on);
  assert.equal(stepComet(c, 1), true);
  assert.equal(c.on, false);
  const amb = comet({ on: true, dur: 1, event: false });
  assert.equal(stepComet(amb, 1), false); // ambient traffic lands silently
  assert.equal(amb.on, false);
});

test('arrive: flash in the comet colour; nova turns white-hot and keeps the colour for shock rings; deploy sets deploy', () => {
  const body = (): Body => ({ flash: 0, flashColor: new Color(), nova: 0, novaColor: new Color(), deploy: 0 }) as Body;
  const col = new Color('#ff0000');
  const a = body();
  arrive(a, comet({ color: col }));
  assert.equal(a.flash, 1);
  assert.deepEqual(a.flashColor.toArray(), col.toArray());
  assert.equal(a.nova, 0);
  const n = body();
  arrive(n, comet({ color: col, fx: 'nova' }));
  assert.equal(n.nova, 1);
  assert.deepEqual(n.novaColor.toArray(), col.toArray());
  assert.deepEqual(n.flashColor.toArray(), NOVA_HOT.toArray());
  const d = body();
  arrive(d, comet({ color: col, fx: 'deploy' }));
  assert.equal(d.deploy, 1);
  assert.equal(d.nova, 0);
});

test('pickComet: a free slot first; events recycle the OLDEST ambient comet, ambient never steals', () => {
  const pool = [comet({ on: true, t: 0.2 }), comet({ on: true, t: 0.9 }), comet({ on: true, t: 0.5, event: true })];
  assert.equal(pickComet(pool, false), undefined);
  assert.equal(pickComet(pool, true), pool[1]);
  pool[0].on = false;
  assert.equal(pickComet(pool, false), pool[0]);
  assert.equal(pickComet([comet({ on: true, event: true })], true), undefined); // only events in flight: keep them
});

test('pickBeam: free slot, else the oldest', () => {
  const pool = [beamAt({ on: true, age: 1 }), beamAt({ on: true, age: 2.5 }), beamAt({ on: true, age: 0.1 })];
  assert.equal(pickBeam(pool), pool[1]);
  pool[2].on = false;
  assert.equal(pickBeam(pool), pool[2]);
  assert.equal(pickBeam([]), undefined);
});

function ripplePool(): RipplePool {
  return {
    ripPos: new Float32Array(MAX_RIPPLES * 3),
    ripCol: new Float32Array(MAX_RIPPLES * 3),
    ripSize: new Float32Array(MAX_RIPPLES),
    ripW: new Float32Array(MAX_RIPPLES),
    nRip: 0,
  };
}

test('ripple pool: writes position, intensity-scaled colour, size, width; drops faint rings; caps at MAX_RIPPLES', () => {
  const p = ripplePool();
  put(p, new Vector3(1, 2, 3), new Color(0.5, 0.25, 1), 4, 0.1, 2);
  assert.equal(p.nRip, 1);
  assert.deepEqual([...p.ripPos.slice(0, 3)], [1, 2, 3]);
  assert.deepEqual([...p.ripCol.slice(0, 3)], [1, 0.5, 2]);
  assert.equal(p.ripSize[0], 4);
  assert.ok(Math.abs(p.ripW[0] - 0.1) < 1e-6);
  put(p, new Vector3(), new Color(1, 1, 1), 1, 1, 0.002); // at the threshold: invisible, skipped
  put(p, new Vector3(), new Color(1, 1, 1), 1, 1, -1);
  assert.equal(p.nRip, 1);
  for (let i = 0; i < MAX_RIPPLES + 10; i++) put(p, new Vector3(), new Color(1, 1, 1), 1, 1, 1);
  assert.equal(p.nRip, MAX_RIPPLES);
});

function sparkPool(): SparkPool {
  return {
    spBody: new Int16Array(MAX_SPARKS).fill(-1),
    spAge: new Float32Array(MAX_SPARKS),
    spDir: new Float32Array(MAX_SPARKS * 3),
    spRed: new Uint8Array(MAX_SPARKS),
    spCur: 0,
  };
}

test('spark ring: emit claims slots in order, wraps over the oldest, directions are unit vectors, red follows blocked share', () => {
  const p = sparkPool();
  for (let i = 0; i < MAX_SPARKS + 3; i++) emitSpark(p, 7, 0);
  assert.equal(p.spCur, 3); // wrapped
  assert.equal(p.spBody[0], 7);
  for (let s = 0; s < MAX_SPARKS; s++) {
    const len = Math.hypot(p.spDir[s * 3], p.spDir[s * 3 + 1], p.spDir[s * 3 + 2]);
    assert.ok(Math.abs(len - 1) < 1e-5);
    assert.equal(p.spRed[s], 0);
    assert.equal(p.spAge[s], 0);
  }
  const q = sparkPool();
  for (let i = 0; i < 20; i++) emitSpark(q, 1, 1);
  assert.ok([...q.spRed.slice(0, 20)].every((x) => x === 1)); // Math.random() < 1 always
});

test('sparkRate: log-compressed and capped', () => {
  assert.equal(sparkRate(0), 1.5);
  assert.ok(sparkRate(100) > sparkRate(10));
  assert.equal(sparkRate(1e30), 22);
});

test('focus helpers: hostOf / isUnder follow parents; dimOf keeps the subject lit and dims the rest by focus', () => {
  const mk = (kind: string, parent: number, size = 1): Body => ({ kind, parent, size }) as Body;
  const B = [mk('core', -1), mk('host', -1), mk('stack', 1, 0.5), mk('service', 2, 0.1), mk('host', -1)];
  assert.equal(hostOf(B, 3), 1);
  assert.equal(hostOf(B, 1), 1);
  assert.equal(hostOf(B, 0), -1);
  assert.equal(isUnder(B, B[3], 1), true);
  assert.equal(isUnder(B, B[3], 4), false);
  const st = { bodies: B, spotlit: 3, focus: 0.5, spotHost: 1 } as unknown as UniverseState;
  assert.equal(dimOf(st, 3), 1); // the subject
  assert.equal(dimOf(st, 4), 1 - 0.86 * 0.5); // small subject (moon): the rest dims hard
  assert.equal(dimOf(st, 0), 1 - 0.86 * 0.5);
  st.spotlit = 2;
  st.spotHost = 1;
  assert.equal(dimOf(st, 4), 1 - 0.72 * 0.5); // size 0.5 >= SMALL_BODY: the gentler planet-size rule
  st.focus = 0;
  assert.equal(dimOf(st, 4), 1); // no focus: nothing dims
});

test('Universe.refresh: belt arcs are rewritten only when their disk colour changes', () => {
  const st = lab();
  const u = new Universe(st, QUALITY);
  const g = u.galaxies.find((x) => x.belt.length > 0)!;
  assert.ok(g, 'demo lab has a disk');
  const v0 = g.colors.version;
  u.refresh();
  u.refresh();
  assert.equal(g.colors.version, v0, 'unchanged disks: no buffer re-upload');
  const disk = g.belt[0].disk;
  const e = st.entities.get(u.bodies[disk].id)!;
  st.entities.set(e.id, { ...e, status: 'crit' });
  u.refresh();
  assert.equal(g.colors.version, v0 + 1, 'a disk turning crit recolours its arc once');
});
