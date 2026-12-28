/// <reference types="node" />
// Per-frame heap allocation of the scene's simulation path: Universe.update, the camera Director and the Labels
// projection, driven headless over the seeded synthetic lab from universe-golden.ts (HUD and backdrop stubbed).
// AGENTS.md: per-frame paths must not allocate. V8 still boxes some doubles (e.g. writes to three's uniform `.value`), so
// "zero" is not measurable; instead this asserts (1) a warmed absolute budget per frame and (2) that allocation does
// not grow with the entity count — a per-entity `new Vector3()` / array literal / closure in a frame path fails (2)
// even if (1) still has room. Measured with v8 total_allocated_bytes (counts everything allocated, collected or
// not), median of several samples after a long JIT warm-up. Run directly with BENCH=1 to print the numbers.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { getHeapStatistics } from 'node:v8';
import { PerspectiveCamera } from 'three';
import type { Entity } from '@labsky/model';
import { QUALITY, lab } from './universe-golden.ts';
import { Universe } from '../src/scene/universe.ts';
import { Director } from '../src/scene/camera.ts';
import { Labels } from '../src/scene/labels.ts';
import { U } from '../src/scene/materials.ts';
import type { SceneCtx } from '../src/scene/ctx.ts';

/** Warmed budget for one frame of universe + camera + labels (measured 0.9-1.4 KB on Node 26). */
const MAX_BYTES_PER_FRAME = 3072;
/** Extra bytes per frame per added entity (measured within ±1: per-frame paths are pooled).
// For scale: a `b.pos.clone()` per body measured ~97, one `bodies.map(...)` per frame ~16. */
const MAX_BYTES_PER_ENTITY = 6;

const MEASURE = '--measure'; // argument that makes this file print measure() as JSON instead of testing
const EXTRA = 240;
const WARM = 6000;
const SAMPLES = 7;
const PER_SAMPLE = 1000;

function seeded(seed: number): () => number {
  let s = seed >>> 0;
  return () => {
    s = (s * 1664525 + 1013904223) >>> 0;
    return s / 4294967296;
  };
}

/** The golden lab plus `extra` services spread over its stacks (more bodies, same kinds of work). */
function store(extra: number) {
  const st = lab();
  const stacks = [...st.entities.values()].filter((e) => e.kind === 'stack');
  for (let i = 0; i < extra; i++) {
    const p = stacks[i % stacks.length];
    const e: Entity = {
      id: `x${i}`,
      kind: 'service',
      label: `x${i}`,
      status: i % 9 === 0 ? 'warn' : 'ok',
      source: 'src1',
      parent: p.id,
      metrics: { memBytes: 2 ** (22 + (i % 6)) },
    };
    st.entities.set(e.id, e);
  }
  return st;
}

interface Rig {
  frame(): void;
}

/** A headless universe + Director + Labels over the golden lab with `extra` added services. */
function rig(extra: number): Rig {
  const uni = new Universe(store(extra), QUALITY);
  const ctx = {
    camera: new PerspectiveCamera(46, 1920 / 1080, 0.1, 4000),
    hud: { tag() {}, place() {}, spotlight() {}, declutter() {} },
    backdrop: { setGateway() {} },
    uni,
    uScale: U.uScale,
    W: 1920,
    H: 1080,
    pr: 1,
    lay: { top: 80, term: { l: 10, t: 700, r: 500, b: 1060 }, portrait: false },
  } as unknown as SceneCtx;
  const dir = new Director(ctx, 1, false);
  const labels = new Labels(ctx, dir);
  const dt = 1 / 60;
  const clock = new Float64Array(1);
  // Same order as frameloop.ts: universe (with the spotlight focus), then the camera, then the labels. The Director
  // runs its own overview / spotlight schedule, so the samples cover both phases and the card anchor.
  return {
    frame(): void {
      const t = (clock[0] += dt);
      uni.wpp = (dir.cur.dist * ctx.pr) / U.uScale.value;
      uni.update(t, dt, 1, dir.phase === 'spot' ? 1 : 0);
      dir.update(dt, t);
      labels.update(dt, t);
    },
  };
}

function bytesPerFrame(r: Rig, n: number): number {
  const a = getHeapStatistics().total_allocated_bytes;
  for (let i = 0; i < n; i++) r.frame();
  return (getHeapStatistics().total_allocated_bytes - a) / n;
}

const median = (xs: number[]): number => [...xs].sort((x, y) => x - y)[xs.length >> 1];

interface Measured {
  small: number;
  big: number;
  s: number[];
  b: number[];
}

/**
 * Warms both labs (the same functions see both, so they share one JIT state), then samples them interleaved so
 * drift in the JIT or the GC hits both alike. Returns the median bytes per frame of each.
 */
function measure(): Measured {
  const realRandom = Math.random;
  Math.random = seeded(7);
  try {
    const small = rig(0);
    const big = rig(EXTRA);
    for (let i = 0; i < WARM; i += 500) {
      bytesPerFrame(small, 500);
      bytesPerFrame(big, 500);
    }
    const s: number[] = [];
    const b: number[] = [];
    for (let k = 0; k < SAMPLES; k++) {
      s.push(bytesPerFrame(small, PER_SAMPLE));
      b.push(bytesPerFrame(big, PER_SAMPLE));
    }
    return { small: median(s), big: median(b), s, b };
  } finally {
    Math.random = realRandom;
  }
}

/**
 * measure() in a process that compiles on its main thread. By default V8 optimises hot code on background threads; on
 * a loaded machine those get no core before the warm-up is over, and the samples then measure unoptimised code (tens of
 * KB per frame of boxed doubles, none of it ours). The flag only works fully from process start, hence the child.
 */
function measureApart(): Measured {
  const r = spawnSync(process.execPath, ['--no-concurrent-recompilation', fileURLToPath(import.meta.url), MEASURE], {
    encoding: 'utf8',
    timeout: 120_000, // only a limit for a hang (it takes about 4 s)
  });
  assert.equal(r.status, 0, `measuring failed: ${r.stderr}`);
  return JSON.parse(r.stdout) as Measured;
}

if (process.argv.includes(MEASURE)) {
  process.stdout.write(JSON.stringify(measure()));
} else {
  test('scene frame path: warmed allocation stays within budget and does not grow with entity count', () => {
    const m = measureApart();
    const slope = (m.big - m.small) / EXTRA;
    const msg = `bytes/frame: lab=${m.small.toFixed(0)} lab+${EXTRA}=${m.big.toFixed(0)} slope=${slope.toFixed(2)}/entity`;
    console.log(`# ${msg}`);
    assert.ok(m.small < MAX_BYTES_PER_FRAME, `warmed allocation over budget: ${msg}`);
    assert.ok(slope < MAX_BYTES_PER_ENTITY, `allocation grows with entity count: ${msg}`);
  });

  if (process.env.BENCH) {
    const m = measureApart();
    const f = (xs: number[]) => xs.map((x) => x.toFixed(0)).join(',');
    console.log(`BENCH small=${m.small.toFixed(1)} [${f(m.s)}] big=${m.big.toFixed(1)} [${f(m.b)}]`);
  }
}
