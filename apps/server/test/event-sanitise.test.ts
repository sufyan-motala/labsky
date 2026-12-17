import { test, mock } from 'node:test';
import assert from 'node:assert/strict';
import type { Level } from '@labsky/model';
import type { Adapter } from '../src/adapters/types.ts';
import { validateEvents } from '../src/events.ts';
import { Poller } from '../src/poller.ts';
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
