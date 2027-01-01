/// <reference types="node" />
// A wall screen runs for weeks without a reload, and the GPU gets the shaders' clock as a 32-bit float.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Vector2, type BufferGeometry, type ShaderMaterial } from 'three';
import { Backdrop } from '../src/scene/backdrop.ts';
import type { LoopParts } from '../src/scene/frameloop.ts';
import { U, paceWan } from '../src/scene/materials.ts';
import { TAU } from '../src/scene/palette.ts';
import { Universe } from '../src/scene/universe.ts';
import { lab, QUALITY } from './universe-golden.ts';

const g = globalThis as Record<string, unknown>;
g.requestAnimationFrame = () => 1;
g.cancelAnimationFrame = () => {};
const { FrameLoop } = await import('../src/scene/frameloop.ts');

const WEEKS = 14 * 86400;
const FRAME = 1000 / 60;
const WRAP = 65536; // seconds after which the shader clock starts over

/** The real frame loop around a real universe, as if it had been animating for `seconds`. */
function running(seconds: number) {
  const store = lab();
  const uni = new Universe(store, QUALITY);
  const loop = new FrameLoop({
    store,
    ctx: { uni, backdrop: { setWan() {} }, hud: { declutter() {} }, pr: 1 },
    scene: {},
    rig: { choice: { auto: false }, smoothDt: (d: number) => d, ladderTick() {}, render() {} },
    dir: { phase: 'idle', phaseT: 0, dimmed: false, cur: { dist: 10 }, update() {} },
    labels: { update() {} },
    dbg: { level: 'off', meter: null, beginFrame() {}, update() {} },
    canvas: {},
    motion: 1,
    fps: 0,
  } as unknown as LoopParts);
  loop.clock = seconds;
  const tick = (loop as unknown as { tick: (now: number) => void }).tick;
  let now = performance.now();
  return { uni, frame: () => tick((now += FRAME)) };
}

test('after weeks without a reload, every frame still moves the shader clock by about a frame', () => {
  const x = running(WEEKS);
  x.frame();
  let prev = Math.fround(U.uTime.value); // what uniform1f hands the GPU
  for (let i = 0; i < 60; i++) {
    x.frame();
    const t = Math.fround(U.uTime.value);
    const step = t - prev;
    assert.ok(step > 0.008 && step < 0.025, `frame ${i}: shader clock moved ${step} s`);
    prev = t;
  }
});

test('after weeks, each disk body still sits on the belt arc the shader draws for it', () => {
  const x = running(WEEKS);
  x.frame();
  const disks = x.uni.bodies.filter((b) => b.kind === 'disk');
  assert.ok(disks.length > 0);
  for (const d of disks) {
    const host = x.uni.bodies[d.parent].pos;
    // The belt is drawn at angle0 + uTime * omega, with angle0 = theta.
    const shader = d.theta + Math.fround(U.uTime.value) * Math.fround(d.omega);
    const rel = d.pos.clone().sub(host);
    const body = Math.atan2(rel.dot(d.bx), rel.dot(d.ax)); // in the galaxy's own (tilted) plane
    const off = Math.atan2(Math.sin(body - shader), Math.cos(body - shader));
    assert.ok(Math.abs(off) < 0.02, `${d.id} is ${off.toFixed(3)} rad off its arc`);
  }
});

/** Calls `each` after every frame of a short run across the wrap. */
function acrossWrap(x: ReturnType<typeof running>, each: () => void): void {
  let wraps = 0;
  let prev = 0;
  for (let i = 0; i < 12; i++) {
    x.frame();
    if (U.uTime.value < prev) wraps++;
    prev = U.uTime.value;
    each();
  }
  assert.equal(wraps, 1);
}

test('no body jumps when the shader clock starts over', () => {
  const x = running(WRAP - 0.1);
  const { bodies } = x.uni;
  const last = bodies.map((b) => b.pos.clone().setScalar(NaN));
  const jumped = new Set<string>();
  acrossWrap(x, () =>
    bodies.forEach((b, i) => {
      if (b.pos.distanceTo(last[i]) > 0.05) jumped.add(b.id);
      last[i].copy(b.pos);
    }),
  );
  assert.deepEqual([...jumped], []);
});

type Vars = Record<string, unknown>;

/** The shader's own statements from `float <first> =` through `float <last> =`, run as JavaScript; returns `last`. */
function glsl(src: string, first: string, last = first): (v: Vars) => number {
  const from = src.indexOf(`float ${first} =`);
  const to = src.indexOf(';', src.indexOf(`float ${last} =`));
  assert.ok(from >= 0 && to > from, `${first}..${last} not found`);
  const code = src.slice(from, to).replace(/\b(?:float|vec2) /g, 'let ');
  return new Function(
    'v',
    `const { sin, floor } = Math, atan = Math.atan2, fract = (x) => x - floor(x); with (v) { ${code}; return ${last}; }`,
  ) as (v: Vars) => number;
}

/** Every vertex (or instance) of an attribute, as the shader sees it. */
function items(geo: BufferGeometry, name: string) {
  const a = geo.getAttribute(name);
  const w = a.itemSize > 3;
  return Array.from({ length: a.count }, (_, i) => ({
    x: a.getX(i),
    y: a.getY(i),
    z: a.getZ(i),
    w: w ? a.getW(i) : 0,
  }));
}

/** The real backdrop; its sky is painted on a canvas, which node does not have. */
function backdrop() {
  const ctx: unknown = new Proxy(() => {}, { get: () => ctx, set: () => true, apply: () => ctx });
  g.document = { createElement: () => ({ getContext: () => ctx }) };
  try {
    return new Backdrop(300) as unknown as Pick<Backdrop, 'setWan'> & {
      stars: BufferGeometry;
      starMat: ShaderMaterial;
      wanGeo: BufferGeometry;
      wan: ShaderMaterial;
    };
  } finally {
    delete g.document;
  }
}

/** How far along its path each packet of the WAN stream is (0..1), from the shader's own code and live uniforms. */
function wanPackets(sky: ReturnType<typeof backdrop>): () => number[] {
  const at = glsl(sky.wan.vertexShader, 'rate', 't');
  const vars = items(sky.wanGeo, 'aMisc').map((aMisc) => ({ aMisc, outb: aMisc.y > 0.5 }));
  return () => {
    const u = Object.fromEntries(Object.entries(sky.wan.uniforms).map(([k, v]) => [k, v.value]));
    return vars.map((v) => at({ ...u, ...v, uTime: Math.fround(U.uTime.value) }));
  };
}

/** The longest way any packet went between two looks; the path is a loop. */
const farthest = (a: number[], b: number[]): number =>
  a.reduce((m, x, i) => Math.max(m, Math.min(Math.abs(x - b[i]), 1 - Math.abs(x - b[i]))), 0);

test('packets of the WAN stream stay where they are when the traffic changes, however long the page has run', () => {
  const sky = backdrop();
  const packets = wanPackets(sky);
  for (const t of [60, 3600, WRAP - 1]) {
    U.uTime.value = t;
    sky.setWan(2e6, 3e5);
    // Each step is a new reading at the same moment; the last ones are no reading, and far more traffic.
    for (const [rx, tx] of [
      [2.2e6, 3e5],
      [2.2e6, 2.5e5],
      [undefined, undefined],
      [1e9, 1e9],
    ]) {
      const before = packets();
      sky.setWan(rx, tx);
      const moved = farthest(before, packets());
      assert.ok(moved < 0.002, `after ${t} s, ${rx}/${tx} B/s: a packet jumped ${moved.toFixed(3)} of the path`);
    }
  }
  U.uTime.value = 0;
});

test('WAN packets do not jump when the shader clock starts over after the traffic has changed', () => {
  const sky = backdrop();
  const packets = wanPackets(sky);
  U.uTime.value = 1234;
  sky.setWan(2e6, 3e5);
  U.uTime.value = 40000;
  sky.setWan(7e7, 1e4);
  U.uTime.value = WRAP - 0.01;
  const before = packets();
  U.uTime.value = 0.01;
  const moved = farthest(before, packets());
  U.uTime.value = 0;
  assert.ok(moved < 0.004, `a packet jumped ${moved.toFixed(3)} of the path`);
});

test('a negative traffic reading does not stop the WAN stream for good', () => {
  const sky = backdrop();
  sky.setWan(-5, -5);
  sky.setWan(2e6, 3e5);
  assert.ok(wanPackets(sky)().every(Number.isFinite));
});

test('more traffic makes the WAN stream faster, each direction on its own', () => {
  const sky = backdrop();
  const packets = wanPackets(sky);
  const out = items(sky.wanGeo, 'aMisc').map((m) => m.y > 0.5);
  const inOneSecond = (rx: number, tx: number) => {
    sky.setWan(rx, tx);
    U.uTime.value = 1000;
    const a = packets();
    U.uTime.value = 1001;
    const b = packets();
    U.uTime.value = 0;
    const way = (o: boolean) => {
      const d = a.flatMap((x, i) => (out[i] === o ? [(b[i] - x + 1) % 1] : []));
      return d.reduce((m, x) => m + x, 0) / d.length;
    };
    return { rx: way(false), tx: way(true) };
  };
  const quiet = inOneSecond(1e3, 1e3);
  const busy = inOneSecond(1e9, 1e3);
  assert.ok(Math.abs(quiet.rx - 0.0375) < 0.001, `quiet: ${quiet.rx}`);
  assert.ok(Math.abs(busy.rx - 0.085) < 0.001, `busy: ${busy.rx}`);
  assert.ok(Math.abs(busy.tx - quiet.tx) < 1e-6);
});

test('no shader motion jumps when the shader clock starts over', () => {
  const x = running(WRAP - 0.1);
  const { uni } = x;
  const sky = backdrop();
  const body = (uni.planets.material as ShaderMaterial).fragmentShader;
  const sun = (uni.corona.material as ShaderMaterial).fragmentShader;
  const ONCE = Infinity;
  // [what, its shader code, the period it repeats with (a turn, one dash or packet, or not at all), its inputs]
  const phases: [string, (v: Vars) => number, number, Vars[]][] = [
    ...uni.dustGeos.map((geo, i): [string, (v: Vars) => number, number, Vars[]] => [
      `dust ${i}`,
      glsl(uni.dustMats[i].vertexShader, 'th'),
      TAU,
      items(geo, 'aMisc').map((aMisc) => ({ aMisc, position: { y: 0 } })),
    ]),
    ['stars', glsl(sky.starMat.vertexShader, 'tw'), ONCE, items(sky.stars, 'aMisc').map((aMisc) => ({ aMisc }))],
    [
      'wan',
      glsl(sky.wan.vertexShader, 'pace', 't'),
      1,
      [0.05, 0.18, 0.637, 1].flatMap((rate) => {
        const run = new Vector2();
        paceWan(run, rate);
        return items(sky.wanGeo, 'aMisc').map((aMisc) => ({ aMisc, run }));
      }),
    ],
    [
      'body spin',
      glsl(body, 'a'),
      TAU,
      [uni.planets, uni.moons].flatMap((m) => items(m.geometry, 'aInfo').map((vI) => ({ vI }))),
    ],
    ['agent swirl', glsl(body, 'sw'), ONCE, [0, 1, 2].map((nz) => ({ nz, o: { x: 1, y: 0, z: 0 } }))],
    ['sun rays', glsl(sun, 's'), ONCE, [0, 0.1, 0.2, 0.3].map((a) => ({ a }))],
    [
      'link dashes',
      glsl(uni.edgeMat.fragmentShader, 'f'),
      1,
      items(uni.lineGeo, 'aSpd').map((s) => ({ vU: s.z, vS: s.x })),
    ],
  ];
  const last = phases.map(([, , , vars]) => vars.map(() => NaN));
  const jumped = new Set<string>();
  acrossWrap(x, () => {
    const uTime = Math.fround(U.uTime.value);
    phases.forEach(([what, at, period, vars], k) =>
      vars.forEach((v, i) => {
        const now = at({ ...v, uTime });
        assert.ok(Number.isFinite(now), what);
        const d = Math.abs(now - last[k][i]);
        const moved = period === ONCE ? d : Math.min(d % period, period - (d % period));
        if (moved > 0.06) jumped.add(what); // the fastest dashes move 0.05 in a frame
        last[k][i] = now;
      }),
    );
  });
  assert.deepEqual([...jumped], []);
});
