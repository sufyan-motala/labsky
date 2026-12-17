import { test, mock } from 'node:test';
import assert from 'node:assert/strict';
import type { Level } from '@labsky/model';
import type { Adapter } from '../src/adapters/types.ts';
import { validateEvents } from '../src/events.ts';
import { Poller } from '../src/poller.ts';
import { sanitiseEvent } from '../src/sanitise.ts';
import { type NewEvent, Store } from '../src/store.ts';

const CONTROL = /[\u0000-\u001f\u007f-\u009f\u2028\u2029]/;

test('adapter start(emit): newline, ANSI and oversized text are clamped before the store keeps them', async () => {
  mock.timers.enable({ apis: ['setTimeout'] });
  const store = new Store('lab', ['gh']);
  let emit: ((e: NewEvent) => void) | undefined;
  const adapter: Adapter = {
    id: 'gh',
    label: 'GH',
    intervalMs: 1000,
    poll: () => Promise.resolve({ entities: [] }),
    start(cb) {
      emit = cb;
    },
  };
  const poller = new Poller([adapter], store, 1);
  try {
    poller.start();
    assert.ok(emit, 'poller wires start(emit)');
    emit({
      source: `gh\n${'s'.repeat(100)}`,
      text: `line1\nline2\x1b[31m red\u2028${'y'.repeat(1000)}`,
      level: 'bogus' as Level,
      actor: `\x1b]0;title\x07${'a'.repeat(500)}`,
    });
    const ev = store.flush()?.events?.at(-1);
    assert.ok(ev, 'event stored');
    assert.ok(!CONTROL.test(ev.text), 'no control chars in text');
    assert.ok(!ev.text.includes('\n'));
    assert.ok(ev.text.length <= 300, `text length ${ev.text.length}`);
    assert.ok(ev.text.startsWith('line1 line2 [31m red'));
    assert.ok(!CONTROL.test(ev.source) && ev.source.length <= 40, `source ${JSON.stringify(ev.source)}`);
    assert.equal(ev.level, 'info');
    assert.equal(ev.actor, undefined, 'an unresolvable actor ref is dropped');
    const actor = sanitiseEvent({ source: 'gh', text: 't', actor: `\x1b]0;title\x07${'a'.repeat(500)}` }).actor ?? '';
    assert.ok(
      !CONTROL.test(actor) && actor.length === 200 && actor.startsWith(']0;title'),
      `actor ${actor.slice(0, 20)}`,
    );
  } finally {
    poller.stop();
    mock.timers.reset();
  }
});

test('Store.addEvent is the choke point: every producer gets clamped fields', () => {
  const store = new Store('lab', []);
  const ev = store.addEvent({
    source: '',
    text: `\t hi\r\n${'z'.repeat(400)}`,
    level: 'warn',
    fx: 'boom' as never,
    ts: Number.NaN,
  });
  assert.equal(ev.text.length, 300);
  assert.ok(ev.text.startsWith('hi '));
  assert.ok(ev.source.length > 0);
  assert.equal(ev.level, 'warn');
  assert.equal(ev.fx, undefined);
  assert.ok(Number.isFinite(ev.ts), 'non-finite ts falls back to now');
  assert.ok(Math.abs(ev.ts - Date.now()) < 5000);
});

test('Store.addEvent keeps valid events as they are', () => {
  const store = new Store('lab', []);
  const ts = Date.now() - 1000;
  const ev = store.addEvent({ source: 'api', text: 'deploy done', level: 'crit', fx: 'nova', ts });
  assert.deepEqual({ ...ev, id: 0 }, { id: 0, ts, source: 'api', level: 'crit', text: 'deploy done', fx: 'nova' });
});

test('API route behaviour unchanged: over-long input is still rejected, not clipped', () => {
  assert.equal(validateEvents({ text: 'x'.repeat(301) }).ok, false);
  assert.equal(validateEvents({ text: 'ok', source: 's'.repeat(41) }).ok, false);
  assert.equal(validateEvents({ text: 'ok', actor: 'a'.repeat(201) }).ok, false);
  assert.equal(validateEvents({ text: 'ok', level: 'loud' }).ok, false);
  const v = validateEvents({ text: 'a\nb' });
  assert.ok(v.ok);
  assert.equal(v.events[0].text, 'a b');
});

test('clip never splits a surrogate pair at the length cap', () => {
  const e = sanitiseEvent({ source: 'x', text: `${'a'.repeat(299)}\u{1F600}tail` });
  assert.equal(e.text, 'a'.repeat(299), 'the half emoji is dropped');
  assert.ok(!/[\ud800-\udbff]$/.test(e.text));
  const whole = sanitiseEvent({ source: 'x', text: `${'a'.repeat(298)}\u{1F600}` });
  assert.equal(whole.text, `${'a'.repeat(298)}\u{1F600}`, 'an emoji that fits is kept whole');
  const ref = sanitiseEvent({ source: 'x', text: 't', actor: `${'b'.repeat(199)}\u{1F600}` });
  assert.equal(ref.actor, 'b'.repeat(199));
});

test('huge strings are pre-sliced and still clamped', () => {
  const e = sanitiseEvent({ source: 'x', text: `${' '.repeat(10)}${'q'.repeat(5_000_000)}` });
  assert.equal(e.text, 'q'.repeat(300));
});

test('Store.addEvent skips an event whose text is empty after cleaning', () => {
  const store = new Store('lab', []);
  store.addEvent({ source: 'gh', text: '\x1b\r\n\t \u2028' });
  store.addEvent({ source: 'gh', text: '' });
  assert.equal(store.flush()?.events?.length ?? 0, 0, 'nothing sent');
  assert.equal(store.snapshot().events.length, 0, 'nothing stored');
  store.addEvent({ source: 'gh', text: 'real' });
  assert.deepEqual(
    store.flush()?.events?.map((e) => e.text),
    ['real'],
  );
});
