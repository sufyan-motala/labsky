import { test } from 'node:test';
import assert from 'node:assert/strict';
import { TokenBucket, tokenMatches, validateEvents } from '../src/events.ts';

test('accepts a minimal event with defaults', () => {
  const v = validateEvents({ text: '  backup done  ' });
  assert.deepEqual(v, { ok: true, events: [{ source: 'api', level: 'info', text: 'backup done' }] });
});

test('accepts a full event and arrays', () => {
  const v = validateEvents([
    { text: 'a', source: 'cron', level: 'crit', actor: 'agent', target: 'docker:box/redis' },
    { text: 'b' },
  ]);
  assert.ok(v.ok);
  if (v.ok) {
    assert.equal(v.events.length, 2);
    assert.deepEqual(v.events[0], {
      source: 'cron',
      level: 'crit',
      text: 'a',
      actor: 'agent',
      target: 'docker:box/redis',
    });
  }
});

test('strips control characters', () => {
  const v = validateEvents({ text: 'line1\nline2\u001b[31mred\u0007' });
  assert.ok(v.ok && v.events[0].text === 'line1 line2 [31mred');
});

test('rejects bad bodies', () => {
  const bad: unknown[] = [
    null,
    'text',
    42,
    [],
    Array.from({ length: 51 }, () => ({ text: 'x' })),
    {},
    { text: '' },
    { text: '   \n ' },
    { text: 'x'.repeat(301) },
    { text: 1 },
    { text: 'ok', level: 'debug' },
    { text: 'ok', source: 'x'.repeat(41) },
    { text: 'ok', source: 5 },
    { text: 'ok', target: 'x'.repeat(201) },
    { text: 'ok', actor: {} },
    { text: 'ok', extra: true },
    [{ text: 'ok' }, 'nope'],
  ];
  for (const b of bad) {
    const v = validateEvents(b);
    assert.equal(v.ok, false, `should reject ${JSON.stringify(b)?.slice(0, 60)}`);
    if (!v.ok) assert.ok(v.error.length > 0);
  }
  assert.ok(validateEvents({ text: 'x'.repeat(300) }).ok, '300 chars is fine');
  assert.ok(validateEvents(Array.from({ length: 50 }, () => ({ text: 'x' }))).ok, '50 events is fine');
});

test('token compare', () => {
  assert.equal(tokenMatches('Bearer s3cret', 's3cret'), true);
  assert.equal(tokenMatches('bearer  s3cret ', 's3cret'), true);
  assert.equal(tokenMatches('Bearer s3cre', 's3cret'), false);
  assert.equal(tokenMatches('s3cret', 's3cret'), false);
  assert.equal(tokenMatches(undefined, 's3cret'), false);
  assert.equal(tokenMatches('Bearer ', ''), false, 'empty configured token never matches');
});

test('token bucket refills over time', () => {
  let now = 0;
  const b = new TokenBucket(20, 50, () => now);
  let n = 0;
  while (b.take()) n++;
  assert.equal(n, 50);
  now += 100; // 2 tokens
  assert.equal(b.take(2), true);
  assert.equal(b.take(), false);
  now += 10_000;
  assert.equal(b.take(50), true);
  assert.equal(b.take(), false);
});

test('tool is one of the known classes, and reaches the stored event', () => {
  const v = validateEvents({ text: 'x', tool: 'shell' });
  assert.deepEqual(v, { ok: true, events: [{ source: 'api', level: 'info', text: 'x', tool: 'shell' }] });
  const bad = validateEvents({ text: 'x', tool: 'rm -rf' });
  assert.equal(bad.ok, false);
});
