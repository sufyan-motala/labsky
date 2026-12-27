/// <reference types="node" />
// In a replay the lines are hours old by the wall clock. What the HUD calls recent (the agent's state and hourly count,
// the reason on the spotlight card) must go by the replay's own time.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { LabEvent } from '@labsky/model';

/** Just enough of an element for the constructor, the agent status, the card and the replay chip. */
class El {
  textContent = '';
  innerHTML = '';
  className = '';
  title = '';
  offsetWidth = 120;
  offsetHeight = 40;
  children: El[] = [];
  classList = { toggle() {}, remove() {} };
  setAttribute() {}
  replaceChildren() {}
}
const els = new Map<string, El>();
const el = (id: string): El => {
  if (!els.has(id)) els.set(id, new El());
  return els.get(id)!;
};
el('card').children = Array.from({ length: 5 }, () => new El());

test('a replay judges what is recent by its own clock', async (t) => {
  const MIN = 60_000;
  const wall = 1_800_000_000_000;
  const from = wall - 24 * 60 * MIN;
  let tick = () => {};
  t.mock.method(Date, 'now', () => wall);
  t.mock.method(globalThis, 'setInterval', (fn: () => void) => {
    tick = fn;
    return 0;
  });
  const g = globalThis as unknown as Record<string, unknown>;
  g.window = g;
  g.document = { documentElement: { style: { setProperty() {} } }, getElementById: el };
  const { Hud } = await import('../src/hud.ts');
  const { Store } = await import('../src/state.ts');
  const { startReplay } = await import('../src/replay.ts');
  const store = new Store();
  const hud = new Hud(store);
  hud.line = () => null; // the log is not under test, and the fake DOM has no element siblings
  store.on((c) => hud.events(c.events));

  const act = (id: number, ts: number): LabEvent => ({
    id,
    ts,
    source: 's',
    level: 'warn',
    text: `line ${id}`,
    actor: 'bot',
    target: 'app',
  });
  const base = {
    v: 1,
    rev: 0,
    ts: from,
    site: '',
    entities: [
      { id: 'bot', kind: 'agent', label: 'bot', status: 'ok', source: 's' },
      { id: 'app', kind: 'service', label: 'app', status: 'warn', source: 's' },
    ],
    edges: [],
    sources: [],
    events: [act(1, from - 10 * MIN)],
  };
  const frames = [{ t: from + 30 * MIN, rev: 0, events: [act(2, from + 30 * MIN)] }];
  let real = 0;
  await startReplay(
    store,
    { windowMs: 24 * 60 * MIN, speed: 60, step: 0, loop: true },
    {
      chip: (s) => hud.setReplay(s),
      clock: (at) => hud.setClock(at),
      clear: () => hud.clearLog(),
      fallback: () => assert.fail('history was served'),
    },
    (async () => new Response(JSON.stringify({ from, to: wall, base, frames }))) as typeof fetch,
    () => real,
  );
  const at = (min: number) => {
    real = (min * MIN) / 60;
    tick();
    hud.refreshCard();
  };
  const reason = () => el('card').children[4].textContent;
  hud.spotlight('app');
  assert.equal(el('i-agent').textContent, 'bot · 1/h');
  assert.match(reason(), /line 1$/);

  at(30);
  assert.equal(el('n-agent').textContent, 'active');
  assert.equal(el('i-agent').textContent, 'bot · 2/h');
  assert.match(reason(), /line 2$/);

  at(46);
  assert.equal(reason(), '', 'old news by the replay clock');

  at(24 * 60 + 1); // the next loop starts over, clock included
  hud.refreshCard();
  assert.equal(el('i-agent').textContent, 'bot · 1/h');
  assert.match(reason(), /line 1$/);
});
