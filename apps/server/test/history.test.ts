import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Entity, LabEvent, Snapshot } from '@labsky/model';
import { History, parseSpan, parseWhen } from '../src/history.ts';
import { createApp } from '../src/http.ts';
import { Store } from '../src/store.ts';

const H = 3600_000;
const ent = (id: string, cpu: number, extra: Partial<Entity> = {}): Entity => ({
  id,
  kind: 'service',
  label: id,
  status: 'ok',
  source: 't',
  metrics: { cpu },
  ...extra,
});
const snap = (entities: Entity[], rev = 0): Snapshot => ({
  rev,
  site: 'lab',
  entities,
  edges: [],
  events: [],
  sources: [],
});
const ev = (id: number, text = 'x'): LabEvent => ({ id, ts: 1, source: 's', level: 'info', text });

function rig(opts: { hours?: number; maxBytes?: number; segmentMs?: number } = {}) {
  let t = 1_000_000_000_000;
  let up = 5 * H;
  const h = new History({
    hours: opts.hours ?? 2,
    maxBytes: opts.maxBytes ?? 1e9,
    segmentMs: opts.segmentMs ?? 600_000,
    sampleMs: 30_000,
    now: () => t,
    uptime: () => up,
  });
  return {
    h,
    /** Time passes. */
    tick: (ms: number) => {
      t += ms;
      up += ms;
    },
    /** The clock is set; no time passes. */
    step: (ms: number) => (t += ms),
    at: () => t,
    uptime: () => up,
  };
}

test('disabled history records nothing', () => {
  const h = new History({ hours: 0, maxBytes: 1e6 });
  h.record(snap([ent('a', 0.1)]));
  assert.equal(h.enabled, false);
  assert.equal(h.query(), null);
});

test('frames hold only changes; unchanged samples cost nothing', () => {
  const r = rig();
  r.h.record(snap([ent('a', 0.1), ent('b', 0.1)]));
  r.tick(30_000);
  r.h.record(snap([ent('a', 0.1), ent('b', 0.1)]));
  assert.equal(r.h.frameCount, 0);
  r.tick(30_000);
  r.h.record(snap([ent('a', 0.5), ent('b', 0.1)]));
  assert.equal(r.h.frameCount, 1);
  const q = r.h.query({ from: r.at() - 60_000 })!;
  assert.equal(q.frames.length, 1);
  assert.deepEqual(q.frames[0].patch, [{ id: 'a', metrics: { cpu: 0.5 } }]);
  assert.equal(q.base.entities.find((e) => e.id === 'a')!.metrics!.cpu, 0.1);
});

test('metric drift below 5% is damped, but a real move and slow drift still land', () => {
  const r = rig();
  r.h.record(snap([ent('a', 0.5)]));
  r.tick(30_000);
  r.h.record(snap([ent('a', 0.505)]));
  assert.equal(r.h.frameCount, 0);
  r.tick(30_000);
  r.h.record(snap([ent('a', 0.55)]));
  assert.equal(r.h.frameCount, 1);
});

test('new, removed entities and events round-trip through query; event ids are renumbered', () => {
  const r = rig();
  r.h.record(snap([ent('a', 0.1)]));
  r.tick(30_000);
  r.h.noteEvents([ev(77, 'deployed')]);
  r.h.record(snap([ent('b', 0.2)]));
  const q = r.h.query({ from: 0 })!;
  const d = q.frames[0];
  assert.deepEqual(
    d.upsert?.map((e) => e.id),
    ['b'],
  );
  assert.deepEqual(d.remove, ['a']);
  assert.equal(d.events?.[0].text, 'deployed');
  assert.equal(d.events?.[0].id, 1);
  assert.equal(d.rev, 1);
});

test('step coalesces frames and keeps the final state', () => {
  const r = rig();
  r.h.record(snap([ent('a', 0.1)]));
  for (let i = 1; i <= 10; i++) {
    r.tick(30_000);
    r.h.record(snap([ent('a', 0.1 + i * 0.05)]));
  }
  assert.equal(r.h.frameCount, 10);
  const fine = r.h.query({ from: 0 })!;
  const coarse = r.h.query({ from: 0, step: 150_000 })!;
  assert.ok(coarse.frames.length <= 3 && coarse.frames.length < fine.frames.length);
  const last = (q: typeof fine) => q.frames[q.frames.length - 1].patch![0].metrics!.cpu;
  assert.equal(last(coarse), last(fine));
});

test('query treats NaN/Infinity fields as defaults instead of looping forever', () => {
  const r = rig();
  r.h.record(snap([ent('a', 0.1)]));
  for (let i = 1; i <= 4; i++) {
    r.tick(30_000);
    r.h.record(snap([ent('a', 0.1 + i * 0.1)]));
  }
  const def = r.h.query()!;
  for (const bad of [Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY]) {
    for (const q of [{ from: bad }, { to: bad }, { step: bad }]) {
      const res = r.h.query(q)!;
      assert.deepEqual(
        res,
        def,
        JSON.stringify(q, (_, v) => String(v)),
      );
      assert.ok(Number.isFinite(res.from) && Number.isFinite(res.to) && Number.isFinite(res.step));
    }
  }
});

test('ring is bounded by hours: old segments are evicted, window stays covered', () => {
  const r = rig({ hours: 1, segmentMs: 600_000 });
  for (let i = 0; i < 400; i++) {
    r.h.record(snap([ent('a', (i % 20) / 20)]));
    r.tick(30_000);
  }
  // 400 samples = 3.3 h recorded; the ring holds the 1 h window plus at most one segment
  assert.ok(r.h.oldest! >= r.at() - 1.2 * H, 'oldest within window + one segment');
  assert.ok(r.h.oldest! <= r.at() - 1 * H + 30_000, 'but the whole window is covered');
  assert.ok(r.h.segmentCount <= 8);
});

test('ring is bounded by bytes, always keeping the newest segment', () => {
  const r = rig({ hours: 100, maxBytes: 6000, segmentMs: 120_000 });
  for (let i = 0; i < 200; i++) {
    r.h.record(snap([ent('a', (i % 20) / 20), ent('b', (i % 7) / 7)]));
    r.tick(30_000);
  }
  assert.ok(r.h.byteSize <= 6000 + 1500, `bytes ${r.h.byteSize}`); // cap + at most the live segment's overshoot
  assert.ok(r.h.segmentCount >= 1);
  assert.ok(r.h.query() !== null);
});

test('query crossing a segment boundary yields the right final state', () => {
  const r = rig({ segmentMs: 120_000 });
  for (let i = 0; i < 20; i++) {
    r.h.record(snap([ent('a', i % 2 ? 0.9 : 0.1), ent(`n${i}`, 0.3)]));
    r.tick(30_000);
  }
  assert.ok(r.h.segmentCount > 2);
  const q = r.h.query({ from: 0 })!;
  const fold = new Map(q.base.entities.map((e) => [e.id, e]));
  for (const f of q.frames) {
    for (const e of f.upsert ?? []) fold.set(e.id, e);
    for (const p of f.patch ?? [])
      fold.set(p.id, { ...fold.get(p.id)!, metrics: { ...fold.get(p.id)!.metrics, ...p.metrics } });
    for (const id of f.remove ?? []) fold.delete(id);
  }
  assert.deepEqual([...fold.keys()].sort(), ['a', 'n19']);
  assert.equal(fold.get('a')!.metrics!.cpu, 0.9);
});

for (const [name, lines] of [
  ['quiet', 0],
  ['new lines at the boundary', 2],
] as const)
  test(`a replay starting just after a new segment still opens with the log: ${name}`, () => {
    const r = rig({ segmentMs: 120_000 });
    r.h.noteEvents(Array.from({ length: 29 }, (_, i) => ev(i + 1, `old${i}`)));
    r.h.record(snap([ent('a', 0.1)]));
    for (let i = 0; i < 3; i++) {
      r.tick(30_000);
      r.h.record(snap([ent('a', 0.1)]));
    }
    r.tick(30_000);
    r.h.noteEvents(Array.from({ length: lines }, (_, i) => ev(100 + i, `new${i}`)));
    r.h.record(snap([ent('a', 0.1)]));
    assert.equal(r.h.segmentCount, 2);
    const q = r.h.query({ from: r.at() })!;
    const want = [...Array.from({ length: 29 }, (_, i) => `old${i}`), ...(lines ? ['new0', 'new1'] : [])];
    assert.deepEqual(
      q.base.events.map((e) => e.text),
      want.slice(-30),
    );
  });

test('crossing a segment boundary does not repeat the lines carried into it', () => {
  const r = rig({ segmentMs: 120_000 });
  r.h.noteEvents([ev(1, 'first')]);
  r.h.record(snap([ent('a', 0.1)]));
  const start = r.at();
  for (let i = 1; i <= 8; i++) {
    r.tick(30_000);
    if (i === 4) r.h.noteEvents([ev(2, 'second')]);
    r.h.record(snap([ent('a', 0.1)]));
  }
  assert.equal(r.h.segmentCount, 3);
  const q = r.h.query({ from: start })!;
  const all = [...q.base.events, ...q.frames.flatMap((f) => f.events ?? [])];
  assert.deepEqual(
    all.map((e) => e.text),
    ['first', 'second'],
  );
  assert.deepEqual(
    r.h.query({ from: r.at() })!.base.events.map((e) => e.text),
    ['first', 'second'],
  );
});

test('save/load survives a restart and drops nothing it should keep', (t) => {
  const r = rig();
  r.h.record(snap([ent('a', 0.1)]));
  r.tick(30_000);
  r.h.record(snap([ent('a', 0.6)]));
  const dir = mkdtempSync(join(process.env.TMPDIR ?? tmpdir(), 'labsky-hist-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  r.h.save(dir);
  const h2 = new History({ hours: 2, maxBytes: 1e9, now: () => r.at() });
  assert.equal(h2.load(dir), 1);
  assert.equal(h2.byteSize, r.h.byteSize);
  assert.equal(h2.query({ from: 0 })!.frames.length, 1);
  assert.equal(new History({ hours: 2, maxBytes: 1e9 }).load(join(dir, 'nope')), 0);
});

/** A ring saved with one body and one line, reloaded by a new process after `downMs`. */
function restarted(t: { after(fn: () => void): void }, downMs: number) {
  const r = rig({ hours: 24, segmentMs: H });
  r.h.noteEvents([ev(1, 'before shutdown')]);
  r.h.record(snap([ent('old', 0.1)]));
  const dir = mkdtempSync(join(process.env.TMPDIR ?? tmpdir(), 'labsky-hist-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  r.h.save(dir);
  r.tick(downMs);
  const h = new History({ hours: 24, maxBytes: 1e9, sampleMs: 30_000, now: r.at });
  h.load(dir);
  const run = (ms: number) => {
    for (const end = r.at() + ms; r.at() < end; r.tick(30_000)) h.record(snap([ent('new', 0.2)]));
  };
  return { h, run, tick: r.tick, at: r.at };
}

for (const content of ['', '{"v":1,"segm', 'null', '5', '"x"', '[]', '{}', '{"v":1,"segments":[null]}'])
  test(`a history file holding ${content || 'nothing'} is ignored, and the next save replaces it`, (t) => {
    const r = rig();
    r.h.record(snap([ent('a', 0.1)]));
    const dir = saved(t, r.h);
    writeFileSync(join(dir, 'history.json'), content);
    const h = new History({ hours: 2, maxBytes: 1e9 });
    assert.equal(h.load(dir), 0);
    r.h.save(dir);
    assert.equal(r.h.load(dir), 1);
  });

test('a replay after long downtime starts at the restart, not with the state from before the shutdown', (t) => {
  const r = restarted(t, 7 * 24 * H);
  assert.equal(r.h.query(), null, 'nothing recorded inside the window yet');
  const boot = r.at();
  r.run(H / 2);
  const q = r.h.query({ from: r.at() - 24 * H })!;
  assert.equal(q.from, boot);
  assert.deepEqual(
    q.base.entities.map((e) => e.id),
    ['new'],
  );
  assert.ok(!JSON.stringify(q).includes('before shutdown'));
});

test('a replay window that opens during downtime starts at the restart; a wider one still has the older state', (t) => {
  const r = restarted(t, 10 * H);
  const boot = r.at();
  r.run(H / 2);
  const short = r.h.query({ from: r.at() - 6 * H })!;
  assert.equal(short.from, boot);
  assert.equal(short.base.entities[0].id, 'new');
  const wide = r.h.query({ from: r.at() - 24 * H })!;
  assert.equal(wide.base.entities[0].id, 'old');
  assert.equal(wide.base.events[0].text, 'before shutdown');
});

test('a replay window that opens in a short outage starts at the restart too', (t) => {
  const r = restarted(t, 300_000);
  const boot = r.at();
  r.run(300_000);
  const q = r.h.query({ from: boot - 120_000 })!;
  assert.equal(q.from, boot);
  assert.equal(q.base.entities[0].id, 'new');
});

for (const saved of ['current', 'without segment ends (older version)'])
  for (const quiet of [false, true])
    test(`restarting with fewer hours keeps the recorded window: ${saved} file, ${quiet ? 'quiet' : 'busy'} lab`, (t) => {
      const r = rig({ hours: 24, segmentMs: H });
      for (let i = 0; i < 350; i++) {
        // ends 55 min into the third one-hour segment
        r.h.record(snap([ent('a', quiet ? 0.1 : (i % 20) / 20)]));
        r.tick(30_000);
      }
      const dir = mkdtempSync(join(process.env.TMPDIR ?? tmpdir(), 'labsky-hist-'));
      t.after(() => rmSync(dir, { recursive: true, force: true }));
      r.h.save(dir);
      if (saved !== 'current') {
        const file = join(dir, 'history.json');
        const data = JSON.parse(readFileSync(file, 'utf8'));
        for (const s of data.segments) delete s.end;
        writeFileSync(file, JSON.stringify(data));
      }
      r.tick(10_000);
      for (const hours of [1, 2]) {
        const h = new History({ hours, maxBytes: 1e9, sampleMs: 30_000, now: r.at });
        h.load(dir);
        h.record(snap([ent('a', 0.1)]));
        for (let from = r.at() - hours * H; from < r.at(); from += 60_000)
          assert.equal(h.query({ from })!.from <= from, true, `${hours} h, ${(r.at() - from) / 60_000} min ago`);
      }
    });

test('a quiet lab (no frames) keeps its whole window: only a gap in the recording moves the start', () => {
  const r = rig({ hours: 2, segmentMs: 600_000 });
  for (let i = 0; i < 400; i++) {
    r.h.record(snap([ent('a', 0.1)]));
    const from = r.at() - 599_000;
    if (from >= r.h.oldest!) assert.ok(r.h.query({ from })!.from <= from, `sample ${i}`);
    r.tick(30_000);
  }
});

test('a quiet lab replays the window asked for, not everything since the last change', () => {
  const r = rig({ hours: 24, segmentMs: H });
  for (let i = 0; i < 100; i++) {
    r.h.record(snap([ent('a', i < 10 ? i / 10 : 0.9)])); // the last change is 45 min old
    r.tick(30_000);
  }
  const from = r.at() - 300_000;
  const q = r.h.query({ from })!;
  assert.equal(q.from, from);
  assert.equal(q.to, r.at());
  assert.equal(q.base.entities[0].metrics?.cpu, 0.9);
  const future = r.h.query({ from: r.at() + H })!;
  assert.deepEqual([future.from, future.to], [r.at(), r.at()], 'a start in the future means now');
});

// A restarted server reads its sources' recent history again, so the ring holds those lines twice.
test('a replay across restarts shows each line once, and keeps the distinct ones', (t) => {
  const r = rig({ hours: 24, segmentMs: H });
  const start = r.at();
  const dir = mkdtempSync(join(process.env.TMPDIR ?? tmpdir(), 'labsky-hist-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const line = (text: string, ts: number) => ({ ...ev(1, text), ts });
  /** One server process: loads the ring, records a sample per batch of lines, saves. */
  const run = (...batches: LabEvent[][]) => {
    const h = new History({ hours: 24, maxBytes: 1e9, sampleMs: 30_000, now: r.at });
    h.load(dir);
    for (const lines of batches) {
      h.noteEvents(lines);
      h.record(snap([ent('a', 0.1)]));
      r.tick(30_000);
    }
    h.save(dir);
    return h;
  };
  const died = line('web died', start - 5000);
  const twin = line('stream ended', start - 4000);
  run([died, twin]);
  // Seeded again, plus: a second occurrence that reads exactly like `twin`, and the same text at another time.
  run([died, twin, twin, line('web died', start - 1000)], [line('new', r.at())]);
  const h = run([died, twin, twin], [died]); // the last one is said again by the same process: not a restart's repeat
  const want = ['web died', 'stream ended', 'stream ended', 'web died', 'new', 'web died'];
  const q = h.query({ from: start })!;
  assert.deepEqual(
    [...q.base.events, ...q.frames.flatMap((f) => f.events ?? [])].map((e) => e.text),
    want,
  );
});

test('a replay opening after a restart keeps the repeated lines: it does not show the originals', (t) => {
  const r = restarted(t, 10 * H);
  r.h.noteEvents([ev(1, 'before shutdown')]);
  r.run(H / 2);
  assert.deepEqual(
    r.h.query({ from: r.at() - 6 * H })!.base.events.map((e) => e.text),
    ['before shutdown'],
  );
});

test('a line said again after a restart is kept when the replay opens too late to show the original', (t) => {
  const r = rig({ hours: 24, segmentMs: H });
  const old = { ...ev(1, 'old'), ts: r.at() - 5000 };
  r.h.noteEvents([old]);
  r.h.record(snap([ent('a', 0.1)]));
  r.tick(30_000);
  // More lines than a replay's base holds, in the same segment: `old` is recorded, but no longer shown from here on.
  const more = Array.from({ length: 35 }, (_, i) => ({ ...ev(i + 2, `line ${i}`), ts: r.at() }));
  r.h.noteEvents(more);
  r.h.record(snap([ent('a', 0.1)]));
  const from = r.at();
  const dir = saved(t, r.h);
  r.tick(30_000);
  const h = new History({ hours: 24, maxBytes: 1e9, sampleMs: 30_000, now: r.at });
  h.load(dir);
  h.noteEvents([old, more[34]]); // the base does show the second one
  h.record(snap([ent('a', 0.1)]));
  const q = h.query({ from })!;
  assert.deepEqual(
    q.base.events.map((e) => e.text),
    more.slice(-30).map((e) => e.text),
  );
  assert.deepEqual(
    q.frames.flatMap((f) => f.events ?? []).map((e) => e.text),
    ['old'],
  );
});

// The restart mark sits on a segment that goes when the history set aside is put back.
for (const [restarts, late] of [
  [1, 0],
  [3, 0],
  [1, 10], // the step back is believed at the 10th sample: the first one recorded has no lines yet
])
  test(`lines said again ${late} sample(s) after ${restarts} restart(s) on a slow clock show once when it recovers`, (t) => {
    const r = rig({ hours: 24, segmentMs: H });
    const sample = (h: History, n: number) => {
      for (let k = 0; k < n; k++) {
        r.tick(30_000);
        h.record(snap([ent('a', 0.1)]));
      }
    };
    sample(r.h, 700); // older history, so that the slow clock lands inside what is recorded
    const old = { ...ev(1, 'old'), ts: r.at() };
    r.h.noteEvents([old]);
    sample(r.h, 300);
    const end = r.at();
    let dir = saved(t, r.h);
    r.step(-300 * 30_000);
    let h = r.h;
    for (let k = 0; k < restarts; k++) {
      h = new History({ hours: 24, maxBytes: 1e9, sampleMs: 30_000, now: r.at, uptime: r.uptime });
      h.load(dir);
      sample(h, late);
      h.noteEvents([old]); // the source reports its recent history again
      sample(h, 12 - late);
      dir = saved(t, h);
    }
    r.step(300 * 30_000);
    sample(h, 2);
    assert.deepEqual(lines(h), ['old']);
    // Opening where the history put back ends: the lines said again are already in the base.
    for (const from of [end, end + 60_000])
      assert.deepEqual(
        h.query({ from })!.base.events.map((e) => e.text),
        ['old'],
      );
  });

test('lines said again after a restart show once when a clock that went slow twice recovers in two steps', (t) => {
  const r = rig({ hours: 24, segmentMs: H });
  const old = { ...ev(1, 'old'), ts: r.at() };
  let h = r.h;
  const run = (samples: number) => {
    for (let k = 0; k < samples; k++) {
      r.tick(30_000);
      h.record(snap([ent('a', 0.1)]));
    }
  };
  run(1);
  h.noteEvents([old]);
  run(120);
  r.step(-40 * 30_000);
  run(60);
  r.step(-H);
  const dir = saved(t, h);
  h = new History({ hours: 24, maxBytes: 1e9, sampleMs: 30_000, now: r.at, uptime: r.uptime });
  h.load(dir);
  h.noteEvents([old]);
  run(30);
  r.step(H / 2); // the restart mark moves once
  run(20);
  r.step(H / 2); // and again
  run(60);
  assert.deepEqual(lines(h), ['old']);
});

test('parseSpan / parseWhen', () => {
  assert.equal(parseSpan('90m', 1000), 90 * 60_000);
  assert.equal(parseSpan('30', 1000), 30_000);
  assert.equal(parseSpan('x', 1000), undefined);
  assert.equal(parseSpan('0', 1000), undefined);
  assert.equal(parseWhen('-6h', 10 * H), 4 * H);
  assert.equal(parseWhen('1700000000000', 0), 1700000000000);
  assert.equal(parseWhen('abc', 0), undefined);
  assert.equal(parseWhen(undefined, 0), undefined);
});

test('GET /api/history: 404 when off or empty, frames when recorded', async () => {
  const store = new Store('testlab');
  store.applyResult('t', [ent('t:a', 0.1)]);
  store.flush();
  const mk = (history?: History) =>
    createApp({
      store,
      poller: { wake() {} },
      config: { eventToken: '', webDist: '/nonexistent-labsky-dist' },
      history,
    });
  assert.equal((await mk().request('/api/history')).status, 404);
  const h = new History({ hours: 24, maxBytes: 1e8 });
  const app = mk(h);
  assert.equal((await app.request('/api/history')).status, 404, 'enabled but nothing recorded');
  h.record(store.snapshot());
  const res = await app.request('/api/history?from=-1h&step=30');
  assert.equal(res.status, 200);
  assert.equal(res.headers.get('cache-control'), 'no-store');
  const body = (await res.json()) as { v: number; base: Snapshot; frames: unknown[]; step: number };
  assert.equal(body.v, 1);
  assert.equal(body.base.entities[0].id, 't:a');
  assert.ok(Array.isArray(body.frames));
  assert.equal(body.step, 30_000);
  assert.equal((await app.request('/api/history?from=junk&step=-3')).status, 200, 'bad params fall back to defaults');
});

test('an entity that stops reporting metrics has no metrics field in a replay base folded past that frame', () => {
  const r = rig();
  r.h.record(snap([ent('a', 0.1), ent('b', 0.1)]));
  r.tick(30_000);
  const { metrics: _m, ...bare } = ent('a', 0.1);
  r.h.record(snap([bare, ent('b', 0.1)]));
  r.tick(30_000);
  r.h.record(snap([bare, ent('b', 0.5)]));
  const q = r.h.query({ from: r.at() - 10_000 })!;
  const a = q.base.entities.find((e) => e.id === 'a')!;
  assert.ok(a, 'a is in the base');
  assert.equal('metrics' in a, false);
});

test('one sample with a wrong early clock does not cost the recorded history', () => {
  for (const back of [60_000, 2 * H, 365 * 24 * H]) {
    const r = rig({ hours: 24 });
    const sample = () => r.h.record(snap([ent('a', ((r.at() / 30_000) % 20) / 20)]));
    for (let i = 0; i < 480; i++) {
      r.tick(30_000);
      sample();
    }
    const frames = () => r.h.query({ from: r.at() - 5 * H, step: 0 })!.frames.length;
    const before = frames();
    r.step(-back);
    sample();
    r.step(back + 30_000);
    sample();
    assert.ok(frames() >= before - 1, `${back} ms back: ${frames()} of ${before} frames left`);
  }
});

/** A busy lab: every sample changes, so each one that is recorded leaves a frame. */
function busy(opts: Parameters<typeof rig>[0] = {}) {
  const r = rig({ hours: 24, segmentMs: H, ...opts });
  let i = 0;
  const run = (samples: number) => {
    for (let k = 0; k < samples; k++) {
      r.tick(30_000);
      r.h.record(snap([ent('a', (++i % 20) / 20)]));
    }
  };
  const lastCpu = () => (i % 20) / 20;
  const replayed = () => r.h.query({ from: 0 })!;
  return { ...r, run, lastCpu, replayed };
}

for (const [name, ahead] of [
  ['a year', 365 * 24 * H],
  ['two hours', 2 * H],
  ['20 minutes', H / 3],
] as const)
  test(`a clock that ran ${name} ahead and was corrected does not stall the replay`, () => {
    const r = busy();
    r.run(20);
    r.step(ahead);
    r.run(10);
    r.step(-ahead);
    r.run(30);
    const q = r.h.query({ from: r.at() - 300_000 })!;
    assert.equal(q.to, r.at());
    assert.ok(q.frames.length >= 9, `${q.frames.length} frames in the last 5 min`);
    assert.equal(q.frames.at(-1)!.patch![0].metrics!.cpu, r.lastCpu());
  });

test('the byte cap holds after a clock that ran ahead is corrected', () => {
  const r = busy({ maxBytes: 6000, segmentMs: 120_000 });
  r.step(365 * 24 * H);
  r.run(10);
  r.step(-365 * 24 * H);
  r.run(400);
  assert.ok(r.h.byteSize <= 6000 + 1500, `bytes ${r.h.byteSize}`);
});

for (const back of [31_000, 60_000, 300_000, 2 * H, 365 * 24 * H])
  test(`a clock that is ${back / 1000} s slow for a few samples erases no history`, () => {
    const r = busy();
    r.run(1000);
    const before = r.replayed().frames.length;
    r.h.noteEvents([ev(1, 'before')]);
    r.step(-back);
    r.run(3);
    r.h.noteEvents([ev(2, 'during')]);
    r.run(1);
    r.step(back);
    r.run(2);
    const q = r.replayed();
    assert.ok(q.frames.length >= before, `${q.frames.length} of ${before} frames`);
    assert.equal(q.frames.at(-1)!.patch![0].metrics!.cpu, r.lastCpu());
    assert.deepEqual(
      q.frames.flatMap((f) => f.events ?? []).map((e) => e.text),
      ['before', 'during'],
    );
  });

for (const slow of [H / 3, 2 * H, 25 * H])
  for (const samples of [9, 10, 30])
    test(`a clock ${slow / 60_000} min slow for ${samples} samples gives the history back when it recovers`, () => {
      const r = busy();
      r.run(1000);
      const before = r.replayed().frames.map((f) => f.t);
      r.step(-slow);
      r.run(samples);
      if (samples >= 10) assert.ok(r.h.query({ from: r.at() - 60_000 }), 'replay goes on while the clock is slow');
      r.step(slow);
      r.run(5);
      const q = r.h.query({ from: before[0] - 30_000 })!;
      const times = new Set(q.frames.map((f) => f.t));
      const lost = before.filter((t) => !times.has(t));
      assert.ok(lost.length <= 1, `${lost.length} of ${before.length} frames lost`);
      assert.equal(q.to, r.at());
      assert.equal(q.frames.at(-1)!.patch![0].metrics!.cpu, r.lastCpu());
    });

test('a clock that goes slow twice, or recovers in two steps, still gives the history back', () => {
  for (const steps of [
    [-2 * H, 2 * H, -2 * H, 2 * H],
    [-2 * H, -2 * H, 4 * H],
    [-4 * H, 2 * H, 2 * H],
  ]) {
    const r = busy();
    r.run(1000);
    const before = r.h.frameCount;
    for (const step of steps) {
      r.step(step);
      r.run(12);
    }
    assert.ok(r.h.frameCount >= before - 2, `${steps.map((s) => s / H)}: ${r.h.frameCount} of ${before} frames`);
    assert.equal(r.replayed().frames.at(-1)!.patch![0].metrics!.cpu, r.lastCpu());
  }
});

/** Records `samples` samples with a log line in each. */
function logged(r: ReturnType<typeof busy>, name: string, samples: number): string[] {
  const texts = Array.from({ length: samples }, (_, k) => `${name} ${k}`);
  texts.forEach((text, k) => {
    r.h.noteEvents([ev(k + 1, text)]);
    r.run(1);
  });
  return texts;
}
const lines = (h: History) =>
  h
    .query({ from: 0 })!
    .frames.flatMap((f) => f.events ?? [])
    .map((e) => e.text);

for (const slow of [H / 3, H, 2 * H])
  for (const samples of [10, 12, 30])
    test(`log lines from ${samples} samples on a clock ${slow / 60_000} min slow are kept once when it recovers`, () => {
      const r = busy();
      r.run(700);
      const before = logged(r, 'before', 300);
      r.step(-slow);
      const during = logged(r, 'during', samples);
      r.step(slow);
      const after = logged(r, 'after', 2);
      assert.deepEqual(lines(r.h), [...before, ...during, ...after]);
      const { segments, byteSize } = r.h as unknown as { segments: { bytes: number }[]; byteSize: number };
      assert.equal(
        byteSize,
        segments.reduce((n, s) => n + s.bytes, 0),
      );
    });

test('log lines are kept once when a clock goes slow twice, or recovers in two steps', () => {
  for (const steps of [
    [-2 * H, 2 * H, -2 * H, 2 * H],
    [-2 * H, -2 * H, 4 * H],
    [-4 * H, 2 * H, 2 * H],
  ]) {
    const r = busy();
    r.run(700);
    const all = logged(r, 'before', 300);
    steps.forEach((step, i) => {
      r.step(step);
      all.push(...logged(r, `step ${i}`, 12));
    });
    assert.deepEqual(lines(r.h).sort(), all.sort(), `${steps.map((s) => s / H)}`);
  }
});

test('log lines are kept once when a clock steps back twice within one segment', () => {
  const r = busy();
  const all = logged(r, 'before', 100);
  r.step(-H / 2);
  all.push(...logged(r, 'slow', 20));
  r.step(-H / 10);
  all.push(...logged(r, 'slower', 12));
  r.step(H);
  all.push(...logged(r, 'after', 2));
  const opening = r.replayed().base.events.map((e) => e.text); // the state the replay starts from, not news
  assert.deepEqual([...opening, ...lines(r.h)].sort(), all.sort());
});

test('log lines from before a clock went slow are kept when more was recorded while it was slow', () => {
  const r = busy();
  r.run(1);
  for (let k = 0; k < 40; k++) {
    if (k === 35) r.h.noteEvents([ev(1, 'before')]);
    r.tick(30_000);
    r.h.record(snap([ent('a', 0.5)])); // a quiet lab: hardly a frame
  }
  r.step(-H / 6);
  const during = logged(r, 'during', 15);
  r.step(H / 6);
  r.run(1);
  assert.deepEqual(lines(r.h).sort(), ['before', ...during].sort());
});

test('one change on a slow clock does not cost a quiet lab its hours of history', () => {
  const r = rig({ hours: 24, segmentMs: H });
  const sample = (samples: number, cpu = 0.1) => {
    for (let k = 0; k < samples; k++) {
      r.tick(30_000);
      r.h.record(snap([ent('a', cpu)]));
    }
  };
  sample(960); // 8 h in which nothing changes: hardly any frames, but all of it recorded
  const t0 = r.at();
  r.step(-2 * H);
  sample(29);
  sample(1, 0.9);
  r.step(2 * H);
  sample(1, 0.9);
  assert.equal(r.h.query({ from: t0 - H / 2 })!.from, t0 - H / 2);
});

test('what a slow clock put aside survives a restart', (t) => {
  const r = busy();
  r.run(1000);
  const before = r.h.frameCount;
  r.step(-2 * H);
  r.run(12);
  const dir = saved(t, r.h);
  r.step(2 * H);
  const h = new History({ hours: 24, maxBytes: 1e9, sampleMs: 30_000, now: r.at, uptime: r.uptime });
  h.load(dir);
  h.record(snap([ent('a', 0.2)]));
  assert.ok(h.frameCount >= before, `${h.frameCount} of ${before} frames`);
});

test('what was recorded with the clock ahead does not come back once time has passed it', () => {
  const r = busy();
  r.run(20);
  r.step(2 * H);
  r.run(10);
  r.step(-2 * H);
  r.run(300); // past the wrong stamps, at the normal pace
  const frames = r.h.frameCount;
  r.step(H);
  r.run(1);
  assert.equal(r.h.frameCount, frames); // the jump opened a segment; nothing came back
});

// Not recording for a while (suspended, or down with a restart) also makes the clock read much later at the next sample.
for (const how of ['suspended', 'labsky restarted', 'host restarted'])
  test(`a gap after a clock that ran ahead was corrected costs no good history: ${how}`, (t) => {
    const r = busy();
    r.step(H);
    r.run(120);
    r.step(-H);
    r.run(110); // not yet past the wrong stamps; the gap is
    const good = r.replayed().frames.map((f) => f.t);
    assert.ok(good.length >= 99, `${good.length} frames`);
    let h = r.h;
    const dir = saved(t, h);
    r.tick(12 * 60_000);
    if (how !== 'suspended') {
      const uptime = how === 'host restarted' ? () => 60_000 : r.uptime;
      h = new History({ hours: 24, maxBytes: 1e9, sampleMs: 30_000, now: r.at, uptime });
      h.load(dir);
    }
    h.record(snap([ent('a', 0.99)]));
    const q = h.query({ from: 0 })!;
    assert.deepEqual(
      q.frames.map((f) => f.t),
      [...good, r.at()],
    );
  });

test('a jump forward does not trade more frames for fewer', () => {
  const r = busy();
  r.run(20);
  r.step(H / 3);
  r.run(10);
  r.step(-H / 3);
  r.run(40); // 10 to confirm, 30 recorded: more than the 10 stamped ahead
  const good = r.replayed().frames.map((f) => f.t);
  r.step(H);
  r.run(2);
  const times = new Set(r.h.query({ from: 0 })!.frames.map((f) => f.t));
  assert.ok(good.every((t) => times.has(t)));
});

test('time a clock jumped over does not count as recorded', () => {
  const r = busy();
  r.run(20);
  r.step(H / 2);
  r.run(10); // same segment as the 20 before: it now spans half an hour in which nothing was recorded
  r.step(-H / 2);
  r.run(40); // ends short of the times set aside
  const good = r.replayed().frames.map((f) => f.t);
  r.step(H);
  r.run(2);
  const times = new Set(r.h.query({ from: 0 })!.frames.map((f) => f.t));
  assert.ok(good.every((t) => times.has(t)));
});

test('time the host was suspended does not count as recorded', () => {
  const r = busy();
  r.run(20);
  r.step((50 * H) / 60);
  r.run(10);
  r.tick((40 * H) / 60); // suspended for less than a segment
  r.run(10);
  r.step((-50 * H) / 60);
  r.run(95); // ends short of the times set aside, and covers more than the 20 samples stamped ahead
  const good = r.replayed().frames.map((f) => f.t);
  r.step(H);
  r.run(3);
  const times = new Set(r.h.query({ from: 0 })!.frames.map((f) => f.t));
  assert.ok(good.every((t) => times.has(t)));
});

test('what is put aside counts towards the byte cap', () => {
  for (const slow of [2 * H, 365 * 24 * H]) {
    const r = busy({ maxBytes: 60_000, segmentMs: 600_000 });
    r.run(1000);
    r.step(-slow);
    for (let k = 0; k < 1000; k++) {
      r.run(1);
      assert.ok(r.h.byteSize <= 60_000, `bytes ${r.h.byteSize}`);
    }
  }
});

test('repeated short glitches do not add up to a confirmed step back', () => {
  const r = busy();
  r.run(500);
  const before = r.replayed().frames.length;
  for (let k = 0; k < 6; k++) {
    r.step(-2 * H);
    r.run(3);
    r.step(2 * H);
    r.run(2);
  }
  assert.ok(r.replayed().frames.length >= before);
});

test('correcting the clock inside a segment keeps the state and the byte count right', (t) => {
  const r = rig({ hours: 24, segmentMs: H });
  const run = (n: number, ids: string[]) => {
    for (let k = 0; k < n; k++) {
      r.tick(30_000);
      r.h.record(snap(ids.map((id) => ent(id, 0.1 + (k % 5) / 10))));
    }
  };
  run(20, ['a']);
  r.step(H / 3);
  run(10, ['a', 'appeared-ahead']);
  r.step(-H / 3);
  run(20, ['a', 'appeared-ahead']);
  const q = r.h.query({ from: r.at() })!;
  assert.deepEqual(q.base.entities.map((e) => e.id).sort(), ['a', 'appeared-ahead']);
  const dir = saved(t, r.h);
  type Seg = { key: string; frames: string[]; bytes: number };
  const file = JSON.parse(readFileSync(join(dir, 'history.json'), 'utf8')) as { segments: Seg[]; aside: Seg[] };
  assert.equal(file.aside.length, 1);
  const segments = [...file.segments, ...file.aside]; // what is put aside takes memory too
  const sizes = segments.map((s) => s.key.length + s.frames.join('').length);
  assert.deepEqual(
    segments.map((s) => s.bytes),
    sizes,
  );
  assert.equal(
    r.h.byteSize,
    sizes.reduce((a, b) => a + b, 0),
  );
});

function saved(t: { after(fn: () => void): void }, h: History): string {
  const dir = mkdtempSync(join(process.env.TMPDIR ?? tmpdir(), 'labsky-hist-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  h.save(dir);
  return dir;
}

for (const withEnd of [true, false])
  test(`a file saved with the clock ahead does not stall the replay for long: ${withEnd ? 'current' : 'older'} file`, (t) => {
    const r = busy();
    r.run(20);
    r.step(H / 3);
    r.run(20);
    const dir = saved(t, r.h);
    if (!withEnd) {
      const file = join(dir, 'history.json');
      const data = JSON.parse(readFileSync(file, 'utf8'));
      for (const s of data.segments) delete s.end;
      writeFileSync(file, JSON.stringify(data));
    }
    r.step(-H / 3);
    const h = new History({ hours: 24, maxBytes: 1e9, sampleMs: 30_000, now: r.at, uptime: r.uptime });
    h.load(dir);
    for (let k = 0; k < 12; k++) {
      r.tick(30_000);
      h.record(snap([ent('new', 0.2)]));
    }
    assert.deepEqual(h.query({ from: 0 })!.frames.at(-1)!.remove, ['a']);
  });

// Before `end` was saved, recording went on in the same segment after a correction: its last frame looks fine.
for (const [name, shift] of [
  ['opened', (s: { t0: number }) => void (s.t0 += H / 3)],
  ['ran', (s: { frames: string[] }) => (s.frames[5] = s.frames[5].replace(/\d+/, (n) => String(+n + H / 3)))],
] as [string, (s: { t0: number; frames: string[] }) => void][])
  test(`an older file whose last segment ${name} with the clock ahead, corrected before the save, does not stall the replay`, (t) => {
    const r = busy();
    r.run(20);
    const dir = saved(t, r.h);
    const file = join(dir, 'history.json');
    const data = JSON.parse(readFileSync(file, 'utf8'));
    shift(data.segments[0]);
    delete data.segments[0].end;
    writeFileSync(file, JSON.stringify(data));
    const h = new History({ hours: 24, maxBytes: 1e9, sampleMs: 30_000, now: r.at, uptime: r.uptime });
    h.load(dir);
    for (let k = 0; k < 12; k++) {
      r.tick(30_000);
      h.record(snap([ent('new', k / 20)]));
    }
    const q = h.query({ from: 0 });
    assert.equal(q?.to, r.at());
    assert.equal(q.frames.at(-1)?.patch?.[0].metrics?.cpu, 11 / 20);
  });

test('a file with a future frame in an earlier segment does not stall the replay', (t) => {
  const r = busy();
  r.run(200); // two segments
  const dir = saved(t, r.h);
  const file = join(dir, 'history.json');
  const data = JSON.parse(readFileSync(file, 'utf8'));
  assert.equal(data.segments.length, 2);
  const first = data.segments[0];
  first.frames[60] = first.frames[60].replace(/\d+/, (n: string) => String(+n + 5 * H));
  first.end += 5 * H;
  writeFileSync(file, JSON.stringify(data));
  const h = new History({ hours: 24, maxBytes: 1e9, sampleMs: 30_000, now: r.at, uptime: r.uptime });
  h.load(dir);
  r.tick(30_000);
  h.record(snap([ent('new', 0.7)]));
  const q = h.query({ from: 0 })!;
  assert.equal(q.to, r.at());
  assert.deepEqual(q.frames.at(-1)!.remove, ['a']);
  assert.ok(q.frames.length > 130, `${q.frames.length} frames`);
});

test('while everything recorded is in the future there is no replay, so the page shows the live lab', (t) => {
  const r = busy();
  r.run(20);
  const dir = saved(t, r.h);
  r.step(-2 * H);
  const h = new History({ hours: 24, maxBytes: 1e9, sampleMs: 30_000, now: r.at, uptime: r.uptime });
  assert.equal(h.load(dir), 1);
  assert.equal(h.query(), null);
  for (let k = 0; k < 10; k++) {
    r.tick(30_000);
    h.record(snap([ent('new', 0.2)]));
  }
  assert.equal(h.query()!.to, r.at());
});

test('a window with nothing recorded in it but the future gives no replay after a restart', (t) => {
  const r = busy();
  r.run(20);
  r.step(3 * H);
  r.run(240); // two hours, stamped three hours ahead
  const dir = saved(t, r.h);
  r.step(-3 * H);
  const h = new History({ hours: 24, maxBytes: 1e9, sampleMs: 30_000, now: r.at, uptime: r.uptime });
  h.load(dir);
  assert.equal(h.query({ from: r.at() - H }), null);
  const all = h.query()!; // what was recorded before the clock ran ahead can still be replayed
  assert.ok(all.frames.length > 0 && all.from < all.to && all.to === r.at());
  for (let k = 0; k < 12; k++) {
    r.tick(30_000);
    h.record(snap([ent('new', k / 20)]));
  }
  const q = h.query({ from: r.at() - H })!;
  assert.ok(q.from < q.to && q.to === r.at() && q.frames.length > 0);
});

for (const slow of [H / 3, 2 * H, 365 * 24 * H])
  test(`a clock still ${slow / 60_000} min slow at boot erases no saved history`, (t) => {
    const r = busy();
    r.run(230);
    const before = r.h.frameCount;
    const dir = saved(t, r.h);
    r.step(-slow);
    const h = new History({ hours: 24, maxBytes: 1e9, sampleMs: 30_000, now: r.at, uptime: r.uptime });
    h.load(dir);
    r.tick(30_000);
    h.record(snap([ent('a', 0.2)]));
    h.save(dir);
    r.step(slow);
    h.record(snap([ent('a', 0.2)]));
    assert.equal(h.frameCount, before);
  });
