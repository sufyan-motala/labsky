import { test } from 'node:test';
import assert from 'node:assert/strict';
import { agentsAdapter, parseAgents } from '../src/adapters/agents.ts';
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
