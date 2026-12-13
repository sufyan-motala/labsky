import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { type TautulliActivity, mapTautulli, sessionEvents } from '../src/adapters/tautulli.ts';

const fx = (n: string) => JSON.parse(readFileSync(new URL(`./fixtures/tautulli/${n}`, import.meta.url), 'utf8')).response.data as TautulliActivity;
const idle = fx('activity-idle.json');
const busy = fx('activity-busy.json');

test('tautulli: one weak plex service that merges into the plex container', () => {
  const { entity } = mapTautulli(idle);
  assert.equal(entity.id, 'tautulli:plex');
  assert.equal(entity.kind, 'service');
  assert.equal(entity.label, 'plex');
  assert.equal(entity.weak, true);
  assert.deepEqual(entity.keys, ['app:plex', 'svc:plex']);
  assert.equal(entity.category, 'media');
  assert.deepEqual(entity.metrics, { streams: 0, transcodes: 0, tx: 0 });
  assert.equal(entity.detail, 'idle');
});

test('tautulli: streams, transcodes and bandwidth (kbit/s -> bytes/s)', () => {
  const { entity, sessions } = mapTautulli(busy);
  assert.deepEqual(entity.metrics, { streams: 2, transcodes: 1, tx: 2_000_000 });
  assert.equal(entity.detail, '2 streams · 1 transcode');
  assert.equal(sessions.size, 2);
  assert.equal(mapTautulli({ ...busy, stream_count: '1', stream_count_transcode: 0 }).entity.detail, '1 stream');
});

test('tautulli: start/stop events carry no user or title by default', () => {
  const { sessions } = mapTautulli(busy);
  assert.deepEqual(sessionEvents(undefined, sessions, false), [], 'first poll is the baseline');
  const started = sessionEvents(new Map(), sessions, false);
  assert.deepEqual(started.map((e) => e.text), ['stream started (direct play, 1080p)', 'stream started (transcode, 4k → 720p)']);
  for (const e of started) {
    assert.equal(e.target, 'tautulli:plex');
    assert.equal(e.level, 'info');
    assert.doesNotMatch(e.text, /alice|bob|bunny|pilot|example show|living room/i);
  }
  const stopped = sessionEvents(sessions, new Map(), false);
  assert.deepEqual(stopped.map((e) => e.text), ['stream ended', 'stream ended']);
  assert.deepEqual(sessionEvents(sessions, sessions, false), [], 'no change, no line');
});

test('tautulli: TAUTULLI_SHOW_TITLES adds the title (still never the user)', () => {
  const { sessions } = mapTautulli(busy);
  const texts = sessionEvents(new Map(), sessions, true).map((e) => e.text);
  assert.deepEqual(texts, ['stream started: Big Buck Bunny (direct play, 1080p)', 'stream started: Example Show - Pilot (transcode, 4k → 720p)']);
  for (const t of texts) assert.doesNotMatch(t, /alice|bob/i);
  assert.deepEqual(sessionEvents(sessions, new Map(), true).map((e) => e.text), ['stream ended: Big Buck Bunny', 'stream ended: Example Show - Pilot']);
});

test('tautulli: music has no resolution', () => {
  const track = { session_key: '9', media_type: 'track', transcode_decision: 'direct play', full_title: 'Artist - Song' };
  const { sessions } = mapTautulli({ ...idle, stream_count: '1', sessions: [track] });
  assert.deepEqual(sessionEvents(new Map(), sessions, false).map((e) => e.text), ['stream started (direct play, music)']);
});
