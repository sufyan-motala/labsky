// Meteor shower: blocked DNS queries fall from the internet gateway toward their server and burn up before arriving.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { emitMeteor, meteorRate, meteorReach } from '../src/scene/universe/meteors.ts';
import { MAX_METEORS, METEOR_TAIL } from '../src/scene/palette.ts';
import type { MeteorPool } from '../src/scene/universe/types.ts';
import { Universe } from '../src/scene/universe.ts';
import { QUALITY, lab } from './universe-golden.ts';

const pool = (): MeteorPool => ({
  mtBody: new Int16Array(MAX_METEORS).fill(-1),
  mtAge: new Float32Array(MAX_METEORS),
  mtDur: new Float32Array(MAX_METEORS).fill(1),
  mtEnd: new Float32Array(MAX_METEORS),
  mtOff: new Float32Array(MAX_METEORS * 3),
  mtCur: 0,
});

test('meteorRate: none without blocks, grows with blocked q/s, capped for a flood', () => {
  assert.equal(meteorRate(0), 0);
  assert.ok(meteorRate(0.1) > 0);
  assert.ok(meteorRate(2) > meteorRate(0.5));
  assert.ok(meteorRate(50) > meteorRate(2));
  assert.equal(meteorRate(1e9), 5);
});

test('emitMeteor: fills free slots, drops the spawn when the pool is full (never cuts one mid-flight)', () => {
  const p = pool();
  for (let i = 0; i < MAX_METEORS; i++) assert.equal(emitMeteor(p, 3, 1), i);
  p.mtAge[5] = 0.5;
  assert.equal(emitMeteor(p, 9, 1), -1);
  assert.ok(p.mtBody.every((b) => b === 3));
  assert.equal(p.mtAge[5], 0.5);
  p.mtBody[7] = -1;
  assert.equal(emitMeteor(p, 9, 1), 7);
  assert.equal(p.mtBody[7], 9);
});

test('emitMeteor: every meteor burns up short of its target', () => {
  const p = pool();
  for (let i = 0; i < MAX_METEORS; i++) emitMeteor(p, 1, 2);
  for (let s = 0; s < MAX_METEORS; s++) {
    assert.ok(p.mtEnd[s] >= 0.55 && p.mtEnd[s] <= 0.85, `end ${p.mtEnd[s]}`);
    assert.ok(Math.abs(p.mtOff[s * 3]) <= 2);
    assert.ok(meteorReach(1, p.mtEnd[s]) < 1);
    assert.ok(meteorReach(2, p.mtEnd[s]) < 1); // clamped past the end of life
  }
});

/** Glow points currently lit in the meteor slots (they sit right after the sparks, before the gateway's 2). */
function litMeteors(u: Universe): number {
  const gs = (u as unknown as { glowSize: Float32Array }).glowSize;
  const end = gs.length - 2;
  let n = 0;
  for (let k = end - MAX_METEORS * METEOR_TAIL; k < end; k++) if (gs[k] > 0) n++;
  return n;
}

function run(blocked: number, status: 'ok' | 'down' = 'ok'): { lit: number; flying: number } {
  const st = lab();
  for (const e of st.entities.values())
    if (e.metrics?.qps) {
      e.metrics.blocked = blocked;
      e.status = status;
    }
  const u = new Universe(st, QUALITY);
  u.refresh();
  let lit = 0;
  for (let f = 0; f < 240; f++) {
    u.update(f / 60, 1 / 60, 1);
    lit = Math.max(lit, litMeteors(u));
  }
  return { lit, flying: u.mtBody.filter((b) => b >= 0).length };
}

test('Universe: a DNS server that blocks queries rains meteors; one that blocks nothing, or is down, does not', () => {
  const busy = run(0.3);
  assert.ok(busy.lit > 0, 'blocked queries draw meteors');
  assert.ok(busy.flying > 0);
  assert.deepEqual(run(0), { lit: 0, flying: 0 });
  assert.deepEqual(run(0.3, 'down'), { lit: 0, flying: 0 });
});

test('Universe: meteors expire and free their slots once blocking stops', () => {
  const st = lab();
  const u = new Universe(st, QUALITY);
  u.refresh();
  for (let f = 0; f < 120; f++) u.update(f / 60, 1 / 60, 1);
  assert.ok(u.mtBody.some((b) => b >= 0));
  for (const e of st.entities.values()) if (e.metrics?.qps) e.metrics.blocked = 0;
  u.refresh();
  for (let f = 120; f < 300; f++) u.update(f / 60, 1 / 60, 1);
  assert.ok(u.mtBody.every((b) => b === -1));
  assert.equal(litMeteors(u), 0);
});
