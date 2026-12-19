// Tool-call pulses (colour table, timing, subagent split curve) and their neutral rule in the beam output.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { Entity, LabEvent } from '@labsky/model';
import { TOOL_HEX } from '../src/scene/palette-hex.ts';
import {
  PULSE_DELAY,
  PULSE_FADE,
  SPLIT_S,
  TOOL_NAMES,
  TOOL_RGB,
  pulseGain,
  pulsePos,
  splitCurve,
  splitStep,
  toolCode,
} from '../src/scene/universe/pulses.ts';
import { QUALITY, lab } from './universe-golden.ts';
import { Universe } from '../src/scene/universe.ts';

test('toolCode: untagged / unknown = 0, classes map to 1..6', () => {
  assert.equal(toolCode(undefined), 0);
  assert.equal(toolCode('bogus'), 0);
  assert.deepEqual(TOOL_NAMES.map(toolCode), [1, 2, 3, 4, 5, 6]);
});

function hue(hex: string): number {
  const n = parseInt(hex.slice(1), 16);
  const [r, g, b] = [(n >> 16) & 255, (n >> 8) & 255, n & 255].map((v) => v / 255);
  const mx = Math.max(r, g, b);
  const d = mx - Math.min(r, g, b);
  if (d === 0) return -1;
  const h = mx === r ? ((g - b) / d) % 6 : mx === g ? (b - r) / d + 2 : (r - g) / d + 4;
  return (h * 60 + 360) % 360;
}

test('palette: the chromatic classes are 40+ degrees apart and clear of red / amber / agent lavender', () => {
  const chroma = (['read', 'write', 'shell', 'net'] as const).map((k) => hue(TOOL_HEX[k]));
  for (let i = 0; i < chroma.length; i++)
    for (let j = i + 1; j < chroma.length; j++) {
      const d = Math.abs(chroma[i] - chroma[j]);
      assert.ok(Math.min(d, 360 - d) >= 40, `${i} vs ${j}`);
    }
  for (const bad of [hue('#ff4d5e'), hue('#ffb547'), hue('#c4b2ff')])
    for (const h of chroma) {
      const d = Math.abs(h - bad);
      assert.ok(Math.min(d, 360 - d) >= 25, `hue ${h} too close to ${bad}`);
    }
  assert.equal(new Set(Object.values(TOOL_HEX)).size, 6);
  assert.equal(TOOL_RGB.length, 21);
  assert.deepEqual([...TOOL_RGB.slice(0, 3)], [0, 0, 0]);
});

test('pulse timing: starts behind the head, runs 0..1, expires', () => {
  const travel = 1;
  assert.equal(pulsePos(0, travel), -1);
  assert.equal(pulsePos(PULSE_DELAY * travel - 0.01, travel), -1);
  const mid = pulsePos(0.6, travel);
  assert.ok(mid > 0 && mid < 1);
  assert.equal(pulsePos(travel + 0.01, travel), 1);
  assert.equal(pulsePos(travel + PULSE_FADE + 0.01, travel), -1);
  let last = -1;
  for (let a = 0.2; a <= 1; a += 0.05) {
    const p = pulsePos(a, travel);
    assert.ok(p >= last);
    last = p;
  }
  assert.ok(pulseGain(0.6, travel) > 0.99);
  assert.ok(pulseGain(travel + PULSE_FADE / 2, travel) < 0.6);
  assert.ok(pulseGain(travel + PULSE_FADE, travel) < 1e-9);
});

test('split curve: 0 -> 1, small overshoot, step reaches target in SPLIT_S', () => {
  assert.equal(splitCurve(0), 0);
  assert.equal(splitCurve(1), 1);
  let mx = 0;
  for (let s = 0; s <= 1; s += 0.01) mx = Math.max(mx, splitCurve(s));
  assert.ok(mx > 1 && mx < 1.15);
  let s = 0;
  for (let i = 0; i < 100; i++) s = splitStep(s, 1, SPLIT_S / 100);
  assert.ok(Math.abs(s - 1) < 1e-9);
  for (let i = 0; i < 100; i++) s = splitStep(s, 0, SPLIT_S / 100);
  assert.ok(s < 1e-9);
});

const ev = (tool?: LabEvent['tool']): LabEvent => ({
  id: 1,
  ts: 0,
  source: 's',
  level: 'info',
  text: 't',
  actor: 'ag1',
  target: 'h2-st1-sv1',
  tool,
});

function glowAfter(tool?: LabEvent['tool'], frames = 60): { col: Float32Array; size: Float32Array; u: Universe } {
  const real = Math.random;
  let s = 7;
  Math.random = () => (s = (s * 1664525 + 1013904223) >>> 0) / 4294967296;
  try {
    const u = new Universe(lab(), QUALITY);
    let t = 0;
    for (let i = 0; i < 30; i++) u.update((t += 1 / 60), 1 / 60, 1);
    u.event(ev(tool));
    for (let i = 0; i < frames; i++) u.update((t += 1 / 60), 1 / 60, 1);
    return { col: u.glowCol.slice(), size: u.glowSize.slice(), u };
  } finally {
    Math.random = real;
  }
}

test('neutral rule: events without tool leave the beam output untouched; tool pulses only add colour', () => {
  const a = glowAfter(undefined);
  const b = glowAfter(undefined);
  assert.deepEqual(a.col, b.col);
  assert.equal(a.u.beams.filter((x) => x.on && x.tool > 0).length, 0);
  const p = glowAfter('shell');
  const beam = p.u.beams.find((x) => x.on);
  assert.equal(beam?.tool, 3);
  let diff = 0;
  for (let i = 0; i < a.col.length; i++) if (a.col[i] !== p.col[i]) diff++;
  assert.ok(diff > 0 && diff < 40, `diff ${diff}`); // a handful of slots on one thread, nothing else
  // the pulse bead is shell green: its green channel dominates red
  let found = false;
  for (let i = 0; i < a.col.length; i += 3) if (a.col[i] !== p.col[i] && p.col[i + 1] > p.col[i] * 1.5) found = true;
  assert.ok(found);
});

test('subagent moon splits off its parent agent, then rejoins on the report-back event', () => {
  const real = Math.random;
  Math.random = () => 0.5;
  try {
    const st = lab();
    const sub: Entity = {
      id: 'agent:sub1',
      kind: 'agent',
      label: 'sub1',
      status: 'ok',
      source: 'agents',
      parent: 'ag2',
      metrics: {},
    };
    st.entities.set(sub.id, sub);
    const u = new Universe(st, QUALITY);
    const si = u.byId.get('agent:sub1') as number;
    const pi = u.byId.get('ag2') as number;
    let t = 0;
    const frame = (n: number): void => {
      for (let i = 0; i < n; i++) u.update((t += 1 / 60), 1 / 60, 0);
    };
    frame(1);
    const d0 = u.bodies[si].pos.distanceTo(u.bodies[pi].pos);
    frame(Math.round(SPLIT_S * 60) + 5);
    const d1 = u.bodies[si].pos.distanceTo(u.bodies[pi].pos);
    assert.ok(d1 > d0 * 2, `split ${d0} -> ${d1}`);
    u.event({ ...ev(), actor: 'ag2', target: 'agent:sub1' });
    frame(Math.round(SPLIT_S * 60) + 5);
    const d2 = u.bodies[si].pos.distanceTo(u.bodies[pi].pos);
    assert.ok(d2 < 1e-6, `rejoined ${d2}`);
  } finally {
    Math.random = real;
  }
});
