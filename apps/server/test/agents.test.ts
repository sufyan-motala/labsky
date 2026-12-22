import { test } from 'node:test';
import assert from 'node:assert/strict';
import { AgentRegistry, agentsAdapter, parseAgents, STATE_TTL_S } from '../src/adapters/agents.ts';
import { Store } from '../src/store.ts';

test('agents: parse name@parent lists', () => {
  assert.deepEqual(
    parseAgents('jarvis@~hermes, ci@host:build ,solo, bad name@x, @x, ops@key:host:vega, db@docker:box/postgres'),
    [
      { name: 'jarvis', parent: '~hermes' },
      { name: 'ci', parent: 'key:host:build' },
      { name: 'solo' },
      { name: 'ops', parent: 'key:host:vega' },
      { name: 'db', parent: 'docker:box/postgres' },
    ],
  );
  assert.deepEqual(parseAgents(''), []);
  assert.deepEqual(parseAgents('a@x,a@y'), [{ name: 'a', parent: 'x' }], 'first definition wins');
});

test('agents: entities, and events from them resolve', async () => {
  const ad = agentsAdapter('Jarvis@~atlas');
  const { entities } = await ad.poll(AbortSignal.timeout(100));
  assert.deepEqual(entities, [
    {
      id: 'agent:jarvis',
      kind: 'agent',
      label: 'Jarvis',
      status: 'ok',
      source: 'agents',
      parent: '~atlas',
      keys: ['agent:jarvis'],
      category: 'ai',
    },
  ]);
  const s = new Store('lab', ['x', 'agents']);
  s.applyResult('x', [{ id: 'x:atlas', kind: 'host', label: 'atlas', status: 'ok', source: 'x' }]);
  s.applyResult('agents', entities);
  assert.equal(s.snapshot().entities.find((e) => e.id === 'agent:jarvis')!.parent, 'x:atlas');
  assert.equal(
    s.addEvent({ source: 'api', text: 'did a thing', actor: 'key:agent:jarvis', target: '~atlas' }).actor,
    'agent:jarvis',
  );
  assert.equal(s.addEvent({ source: 'api', text: 'did a thing', actor: 'agent:jarvis' }).actor, 'agent:jarvis');
});

test('agents: state shows as a metric, waiting turns the body amber, and states expire to idle', async () => {
  let now = 1_000_000;
  const reg = new AgentRegistry(parseAgents('jarvis'), () => now);
  const ad = agentsAdapter(reg);
  const get = async () => (await ad.poll(AbortSignal.timeout(100))).entities[0]!;
  assert.equal((await get()).metrics, undefined);
  assert.deepEqual(reg.upsert({ name: 'jarvis', state: 'working' }), { ok: true, name: 'jarvis' });
  assert.deepEqual((await get()).metrics, { state: 1 });
  reg.upsert({ name: 'Jarvis', state: 'waiting' });
  const w = await get();
  assert.deepEqual([w.metrics, w.status, w.detail], [{ state: 2 }, 'warn', 'waiting for approval']);
  now += (STATE_TTL_S.waiting + 1) * 1000;
  assert.equal((await get()).status, 'ok', 'an unrefreshed waiting state falls back to idle');
  reg.upsert({ name: 'jarvis', state: 'working' });
  reg.upsert({ name: 'jarvis', state: 'idle' });
  assert.equal((await get()).metrics, undefined);
  assert.equal(reg.upsert({ name: 'jarvis', state: 'sleeping' }).ok, false);
});

test('agents: a short-lived agent keeps its state until it is removed', async () => {
  const reg = new AgentRegistry();
  reg.upsert({ name: 'sub1', state: 'working' });
  assert.equal(reg.stateOf('SUB1'), 'working');
  reg.remove('sub1');
  assert.equal(reg.stateOf('sub1'), 'idle');
});

test('agents: a state-only post keeps the parent, label and fade-out of a short-lived agent', async () => {
  let now = 1_000_000;
  const reg = new AgentRegistry(parseAgents('jarvis'), () => now);
  const sub = async () =>
    (await agentsAdapter(reg).poll(AbortSignal.timeout(1000))).entities.find((e) => e.id === 'agent:sub1');

  // the order the Hermes plugin sends: the body first, then {name, state}
  reg.upsert({ name: 'sub1', parent: 'agent:jarvis', label: 'audit', ttl: 600 });
  reg.upsert({ name: 'sub1', state: 'working' });
  assert.deepEqual([(await sub())?.parent, (await sub())?.label], ['key:agent:jarvis', 'audit']);

  // it finishes: a short linger, then idle; the idle post must not stretch the fade-out back to the default
  reg.upsert({ name: 'sub1', parent: 'agent:jarvis', label: 'audit', ttl: 20 });
  reg.upsert({ name: 'sub1', state: 'idle' });
  assert.equal((await sub())?.label, 'audit');
  now += 21_000;
  assert.equal(await sub(), undefined, 'faded after its linger ttl');
});
