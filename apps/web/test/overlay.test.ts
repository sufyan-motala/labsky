/// <reference types="node" />
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  FrameMeter,
  formatDebug,
  fpsTone,
  intervalTone,
  parseDebug,
  shortGpu,
  targetFps,
  type DebugExtras,
} from '../src/overlay.ts';

const X: DebugExtras = {
  cap: 0,
  tier: 1,
  tierMode: 'fixed',
  tierMax: 4,
  pixelRatio: 1,
  width: 959,
  height: 1080,
  jsP95: 0.9,
  calls: 142,
  triangles: 38200,
  geometries: 61,
  textures: 5,
  bodies: 102,
  gpu: 'ANGLE (Intel HD 405)',
  heapMB: 10.4,
};

/** Feeds `n` frames at `iv` ms starting at t0; returns the next timestamp. */
function feed(m: FrameMeter, t0: number, n: number, iv: number): number {
  let t = t0;
  for (let i = 0; i < n; i++, t += iv) m.tick(t);
  return t;
}

test('debug level: off unless asked; URL beats the server default', () => {
  assert.equal(parseDebug(null), 'off');
  assert.equal(parseDebug(null, ''), 'off');
  assert.equal(parseDebug('', null), 'verbose', 'a bare ?debug has always meant the full readout');
  assert.equal(parseDebug('1'), 'fps');
  assert.equal(parseDebug('fps'), 'fps');
  assert.equal(parseDebug('FPS'), 'fps');
  assert.equal(parseDebug('verbose'), 'verbose');
  assert.equal(parseDebug('2'), 'verbose');
  assert.equal(parseDebug(null, 'fps'), 'fps');
  assert.equal(parseDebug(null, 'verbose'), 'verbose');
  assert.equal(parseDebug('off', 'verbose'), 'off', '?debug=off hides a server-side default');
  assert.equal(parseDebug('verbose', 'fps'), 'verbose');
});

test('meter: steady 60 fps has no hitches', () => {
  const m = new FrameMeter();
  feed(m, 1000, 400, 1000 / 60);
  const s = m.summary();
  assert.equal(s.n, 300, 'window is capped');
  assert.ok(Math.abs(s.fps - 60) < 0.5, String(s.fps));
  assert.ok(s.p99 < 17.5 && s.max < 17.5);
  assert.equal(s.hitches, 0);
  assert.equal(s.total, 399, 'the first tick has no interval');
});

test('meter: counts hitches and reports the worst frame', () => {
  const m = new FrameMeter();
  let t = feed(m, 1000, 100, 16.7);
  m.summary(); // lets the meter learn the usual interval
  t += 33.3;
  m.tick(t); // 50 ms since the last frame
  t = feed(m, t + 16.7, 100, 16.7);
  t += 16.7;
  m.tick(t); // 33.4 ms
  const s = m.summary();
  assert.equal(s.hitches, 2);
  assert.ok(s.max > 49.5 && s.max < 50.5, String(s.max));
});

test('meter: a 30 fps stream is steady, not all hitches (capped, or learned)', () => {
  const capped = new FrameMeter(30);
  feed(capped, 1000, 200, 33.3);
  assert.equal(capped.summary().hitches, 0, 'the cap says what normal is from the first frame');
  assert.ok(Math.abs(capped.summary().fps - 30) < 0.5);
  const learned = new FrameMeter();
  feed(learned, 1000, 200, 33.3);
  assert.equal(learned.summary().hitches, 0, 'uncapped: nothing is judged until 30 frames have set the baseline');
  feed(learned, 9000, 200, 33.3);
  assert.equal(learned.summary().hitches, 0);
});

test('meter: a hitch in a capped stream is still caught', () => {
  const m = new FrameMeter(30);
  let t = feed(m, 1000, 60, 33.3);
  t += 66.6 - 33.3;
  m.tick(t); // a 66.6 ms frame
  assert.equal(m.summary().hitches, 1);
});

test('meter: a hidden tab is not a hitch and not a frame', () => {
  const m = new FrameMeter();
  let t = feed(m, 1000, 50, 16.7);
  t += 60_000;
  m.tick(t);
  const s = m.summary();
  assert.equal(s.hitches, 0);
  assert.equal(s.total, 49);
});

test('meter: an empty meter summarises to zeros', () => {
  const s = new FrameMeter().summary();
  assert.deepEqual([s.n, s.fps, s.max, s.hitches], [0, 0, 0, 0]);
});

test('format: only verbose has text (the fps level is the header chip)', () => {
  const m = new FrameMeter();
  feed(m, 1000, 100, 1000 / 60);
  const s = m.summary();
  assert.equal(formatDebug('off', s, X), '');
  assert.equal(formatDebug('fps', s, X), '', 'the chip draws itself');
  const v = formatDebug('verbose', s, X);
  const lines = v.split('\n');
  assert.equal(lines[0], '60 fps');
  assert.match(v, /frame {2}avg 16\.7 {2}p95 16\.\d {2}p99 16\.\d {2}max 16\.\d ms/);
  assert.match(v, /hitches 0 of 99 frames/);
  assert.match(v, /js {5}p95 0\.9 ms/);
  assert.match(v, /tier 1 fixed \(max 4\) {2}px 1\.00 {2}959x1080/);
  assert.match(v, /draws 142 {2}tris 38\.2k {2}geo 61 {2}tex 5 {2}bodies 102/);
  assert.match(v, /heap 10 MB/);
  assert.equal(lines.at(-1), 'Intel HD 405');
});

test('format: shows the cap, and leaves out what the browser cannot tell', () => {
  const s = new FrameMeter().summary();
  const v = formatDebug('verbose', s, { ...X, cap: 30, jsP95: NaN, heapMB: NaN });
  assert.match(v.split('\n')[0], /^-- fps/, 'no frames yet');
  assert.match(v.split('\n')[0], /\(cap 30\)/);
  assert.doesNotMatch(v, /js {5}p95/);
  assert.doesNotMatch(v, /heap/);
});

test('gpu string: ANGLE wrapper dropped, long names cut', () => {
  assert.equal(shortGpu('ANGLE (Intel HD 405)'), 'Intel HD 405');
  assert.equal(shortGpu('NVIDIA GeForce RTX 3060 Ti'), 'NVIDIA GeForce RTX 3060 Ti');
  assert.equal(shortGpu(''), '');
  const long = shortGpu('ANGLE (Google, Vulkan 1.3.0 (SwiftShader Device (Subzero) (0x0000C0DE)), SwiftShader driver)');
  assert.equal(long.length, 44);
  assert.ok(long.endsWith('…'));
});

test('chip: the target is the cap, else 60, else 120 for fast screens', () => {
  assert.equal(targetFps(30, 33.3), 30);
  assert.equal(targetFps(0, 16.7), 60);
  assert.equal(targetFps(0, 0), 60, 'no frames yet');
  assert.equal(targetFps(0, 8.3), 120);
});

test('chip: dot colour follows how close fps is to the target', () => {
  assert.equal(fpsTone(60, 60), 'ok');
  assert.equal(fpsTone(56, 60), 'ok', 'within 8%');
  assert.equal(fpsTone(52, 60), 'warn');
  assert.equal(fpsTone(46, 60), 'warn');
  assert.equal(fpsTone(40, 60), 'crit');
  assert.equal(fpsTone(29, 30), 'ok', 'against a 30 cap');
  assert.equal(fpsTone(0, 60), 'ok', 'no frames yet: do not alarm');
});

test('chip: a bar is green on time, amber after one missed refresh, red after more', () => {
  assert.equal(intervalTone(16.7, 60), 'ok');
  assert.equal(intervalTone(20, 60), 'ok', 'a little jitter is fine');
  assert.equal(intervalTone(33.4, 60), 'warn');
  assert.equal(intervalTone(50, 60), 'crit');
  assert.equal(intervalTone(33.4, 30), 'ok', 'a 30 fps cap: 33 ms is on time');
  assert.equal(intervalTone(66.7, 30), 'warn', 'one missed beat, as 33 ms is at 60');
  assert.equal(intervalTone(100, 30), 'crit');
});

test('meter: recent() returns the newest intervals oldest-first', () => {
  const m = new FrameMeter();
  let t = 1000;
  for (let i = 1; i <= 10; i++) {
    m.tick(t);
    t += i;
  } // intervals 1..9 after the first tick
  const out = new Float32Array(4);
  assert.equal(m.recent(out), 4);
  assert.deepEqual([...out], [6, 7, 8, 9]);
  const big = new Float32Array(50);
  assert.equal(m.recent(big), 9, 'fewer frames than the buffer holds');
  const m2 = new FrameMeter();
  feed(m2, 1000, 400, 10); // wraps the ring
  const w = new Float32Array(5);
  m2.tick(2000.5 + 0);
  assert.equal(m2.recent(w), 5);
  assert.ok([...w].every((x) => x > 0));
});
