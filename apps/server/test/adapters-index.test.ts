// buildAdapters: which sources a given environment turns on, and in which order. The order is the stitcher's
// registration order (the earliest non-weak source owns a merged body: docker before prometheus before the rest),
// so a reshuffle silently changes which label/id a stitched entity gets. Constructing adapters does no I/O.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { test } from 'node:test';
import type { Config } from '../src/config.ts';
import { AgentRegistry, parseAgents } from '../src/adapters/agents.ts';
import { buildAdapters } from '../src/adapters/index.ts';
import { buildQueries } from '../src/adapters/prometheus-map.ts';

const SRC = new URL('../src/config.ts', import.meta.url);
const KNOWN = [...new Set([...readFileSync(SRC, 'utf8').matchAll(/\b(?:env|e)\.([A-Z][A-Z0-9_]+)/g)].map((m) => m[1]))];

let n = 0;
/** A fresh config.ts under exactly `vars` (the ambient environment scrubbed; Docker off unless asked for). */
async function load(vars: Record<string, string> = {}): Promise<Config> {
  const saved = { ...process.env };
  for (const k of KNOWN) delete process.env[k];
  Object.assign(process.env, { LABSKY_DOCKER: '0' }, vars);
  try {
    return (await import(`${SRC.href}?adapters=${n++}`)).config as Config;
  } finally {
    for (const k of Object.keys(process.env)) if (!(k in saved)) delete process.env[k];
    Object.assign(process.env, saved);
  }
}

const ids = (c: Config, agents?: AgentRegistry) => buildAdapters(c, agents).map((a) => a.id);
const U = (name: string) => `http://${name}.test`; // reserved TLD, never resolves

/** Every source on, one env var set at a time; names are from config.ts. */
const ALL: Record<string, string> = {
  DEMO: '1',
  PROMETHEUS_URL: U('prom'),
  LABSKY_PROMETHEUS_QUERIES: '[{"name":"q1","query":"up"}]',
  SCRUTINY_URL: U('scrutiny'),
  TAUTULLI_URL: U('tautulli'),
  TAUTULLI_API_KEY: 'k',
  SABNZBD_URL: U('sab'),
  SABNZBD_API_KEY: 'k',
  UNRAID_URL: U('unraid'),
  UNRAID_API_KEY: 'k',
  RADARR_URL: U('radarr'),
  RADARR_API_KEY: 'k',
  OLLAMA_URL: U('ollama'),
  KOMODO_URL: U('komodo'),
  KOMODO_API_KEY: 'k',
  KOMODO_API_SECRET: 's',
  LABSKY_GITHUB_REPOS: 'octo/repo',
  WIREGUARD_URL: U('wg'),
  SCRYPTED_URL: U('scrypted'),
  VAULT_DIR: '/nonexistent-vault',
  VAULT_FOLDERS: 'notes',
  SUBGEN_URL: U('subgen'),
  HASS_URL: U('hass'),
  HASS_TOKEN: 't',
  LABSKY_AGENTS: 'helper',
};

const ORDER = [
  'demo',
  'docker',
  'prometheus',
  'prometheus-queries',
  'scrutiny',
  'tautulli',
  'sabnzbd',
  'unraid',
  'arr',
  'services',
  'komodo',
  'github',
  'wireguard',
  'scrypted',
  'vault',
  'subgen',
  'homeassistant',
  'agents',
];

test('no configuration: no adapters at all', async () => {
  assert.deepEqual(ids(await load()), []);
});

test('everything configured: every source once, in registration order', async () => {
  const c = await load(ALL);
  c.docker = { ...c.docker, enabled: true }; // the env side needs a real socket; the flag is what index.ts reads
  const list = buildAdapters(c);
  assert.deepEqual(
    list.map((a) => a.id),
    ORDER,
  );
  assert.equal(new Set(list.map((a) => a.id)).size, list.length, 'ids are unique (the poller keys on them)');
  for (const a of list) {
    assert.ok(a.label.length > 0, `${a.id} has a label`);
    assert.ok(a.intervalMs > 0, `${a.id} has a positive interval`);
    assert.equal(typeof a.poll, 'function');
  }
});

test('docker comes before prometheus: the stitcher lets the earlier source own a merged host', async () => {
  const c = await load({ PROMETHEUS_URL: U('prom') });
  c.docker = { ...c.docker, enabled: true };
  assert.deepEqual(ids(c), ['docker', 'prometheus']);
});

test('docker: LABSKY_DOCKER=0 wins even with a reachable DOCKER_HOST', async () => {
  assert.deepEqual(ids(await load({ DOCKER_HOST: 'tcp://docker.test:2375' })), []);
  const on = await load({ LABSKY_DOCKER: '1', DOCKER_HOST: 'tcp://docker.test:2375' });
  assert.deepEqual(ids(on), ['docker']);
});

// Each source alone, with the minimum it needs, and each required piece removed once.
const SINGLE: { id: string; env: Record<string, string> }[] = [
  { id: 'demo', env: { DEMO: '1' } },
  { id: 'prometheus', env: { PROMETHEUS_URL: U('prom') } },
  { id: 'scrutiny', env: { SCRUTINY_URL: U('scrutiny') } },
  { id: 'tautulli', env: { TAUTULLI_URL: U('tautulli'), TAUTULLI_API_KEY: 'k' } },
  { id: 'sabnzbd', env: { SABNZBD_URL: U('sab'), SABNZBD_API_KEY: 'k' } },
  { id: 'unraid', env: { UNRAID_URL: U('unraid'), UNRAID_API_KEY: 'k' } },
  { id: 'arr', env: { SONARR_URL: U('sonarr'), SONARR_API_KEY: 'k' } },
  { id: 'services', env: { CLOUDFLARED_METRICS_URL: U('cf') } },
  { id: 'komodo', env: { KOMODO_URL: U('komodo'), KOMODO_API_KEY: 'k', KOMODO_API_SECRET: 's' } },
  { id: 'github', env: { LABSKY_GITHUB_REPOS: 'octo/repo' } },
  { id: 'wireguard', env: { WIREGUARD_URL: U('wg') } },
  { id: 'scrypted', env: { SCRYPTED_URL: U('scrypted') } },
  { id: 'vault', env: { VAULT_DIR: '/nonexistent-vault', VAULT_FOLDERS: 'notes' } },
  { id: 'subgen', env: { SUBGEN_URL: U('subgen') } },
  { id: 'homeassistant', env: { HASS_URL: U('hass'), HASS_TOKEN: 't' } },
  { id: 'agents', env: { LABSKY_AGENTS: 'helper' } },
];

for (const { id, env } of SINGLE) {
  test(`${id}: on with ${Object.keys(env).join(' + ')}, off without any one of them`, async () => {
    assert.deepEqual(ids(await load(env)), [id]);
    for (const k of Object.keys(env)) {
      const partial = { ...env };
      delete partial[k];
      assert.deepEqual(ids(await load(partial)), [], `${id} without ${k}`);
    }
  });
}

test('blank list-style settings do not count as configured', async () => {
  assert.deepEqual(ids(await load({ LABSKY_GITHUB_REPOS: '  ' })), []);
  assert.deepEqual(ids(await load({ VAULT_DIR: '/nonexistent-vault', VAULT_FOLDERS: ' ' })), []);
  assert.deepEqual(ids(await load({ LABSKY_AGENTS: ' \n' })), []);
  assert.deepEqual(ids(await load({ DEMO: '0' })), []);
});

test('prometheus queries: need PROMETHEUS_URL and at least one valid rule', async () => {
  const q = '[{"name":"q1","query":"up"}]';
  assert.deepEqual(ids(await load({ LABSKY_PROMETHEUS_QUERIES: q })), [], 'rules without a server');
  assert.deepEqual(ids(await load({ PROMETHEUS_URL: U('prom'), LABSKY_PROMETHEUS_QUERIES: q })), [
    'prometheus',
    'prometheus-queries',
  ]);
  const warn = console.warn;
  console.warn = () => {}; // parseRules explains what it skipped; not this test's concern
  try {
    for (const bad of ['not json', '[]', '[{"name":"BAD NAME!","query":"up"}]', '  '])
      assert.deepEqual(
        ids(await load({ PROMETHEUS_URL: U('prom'), LABSKY_PROMETHEUS_QUERIES: bad })),
        ['prometheus'],
        `rules ${JSON.stringify(bad)}`,
      );
  } finally {
    console.warn = warn;
  }
});

test('arr / services: any single app is enough', async () => {
  for (const app of ['RADARR', 'SONARR', 'PROWLARR', 'BAZARR', 'SEERR'])
    assert.deepEqual(ids(await load({ [`${app}_URL`]: U(app.toLowerCase()), [`${app}_API_KEY`]: 'k' })), ['arr'], app);
  assert.deepEqual(ids(await load({ RADARR_URL: U('radarr') })), [], 'an *arr app without its key');
  for (const k of ['OLLAMA_URL', 'HONCHO_URL', 'CLOUDFLARED_METRICS_URL'])
    assert.deepEqual(ids(await load({ [k]: U('svc') })), ['services'], k);
});

test('agents: a registry is used when agents or the event token are configured, else the LABSKY_AGENTS list', async () => {
  const reg = () => {
    const r = new AgentRegistry(parseAgents('helper'));
    r.upsert({ name: 'visitor' });
    return r;
  };
  const names = async (c: Config, r?: AgentRegistry) => {
    const a = buildAdapters(c, r).find((x) => x.id === 'agents');
    if (!a) return null;
    return (await a.poll(AbortSignal.timeout(1000))).entities.map((e) => e.label).sort();
  };
  // nothing configured: no agents adapter even with a registry
  assert.equal(await names(await load(), reg()), null);
  // event token only: the registry (POST /api/agents fills it) is polled
  assert.deepEqual(await names(await load({ LABSKY_EVENT_TOKEN: 'tok' }), reg()), ['helper', 'visitor']);
  // LABSKY_AGENTS with a registry: the registry, not a second parse of the string
  assert.deepEqual(await names(await load({ LABSKY_AGENTS: 'helper' }), reg()), ['helper', 'visitor']);
  // no registry: the static list from the environment; an event token alone cannot conjure agents
  assert.deepEqual(await names(await load({ LABSKY_AGENTS: 'helper,other' })), ['helper', 'other']);
  assert.equal(await names(await load({ LABSKY_EVENT_TOKEN: 'tok' })), null);
  // exactly one agents adapter either way
  const c = await load({ LABSKY_AGENTS: 'helper', LABSKY_EVENT_TOKEN: 'tok' });
  assert.equal(ids(c, reg()).filter((x) => x === 'agents').length, 1);
});

test('the list is rebuilt per call: no adapter instance is shared between two builds', async () => {
  const c = await load({ DEMO: '1', SCRUTINY_URL: U('scrutiny') });
  const a = buildAdapters(c);
  const b = buildAdapters(c);
  assert.deepEqual(
    a.map((x) => x.id),
    b.map((x) => x.id),
  );
  for (let i = 0; i < a.length; i++) assert.notEqual(a[i], b[i]);
});

test('prometheus is told LABSKY_IDLE_FACTOR: one failed idle poll keeps the last answer', async (t) => {
  t.mock.method(console, 'warn', () => {});
  const fixture = JSON.parse(readFileSync(new URL('./fixtures/prom-poll.json', import.meta.url), 'utf8'));
  const names = new Map(Object.entries(buildQueries()).map(([name, q]) => [q, name]));
  let failing = false;
  const server = createServer(async (req, res) => {
    let body = '';
    for await (const c of req) body += c;
    const name = names.get(new URLSearchParams(body).get('query') ?? '')!;
    const fail = failing && name === 'probes';
    res.statusCode = fail ? 503 : 200;
    res.end(
      JSON.stringify(
        fail
          ? { status: 'error', error: 'busy' }
          : { status: 'success', data: { resultType: 'vector', result: fixture[name] ?? [] } },
      ),
    );
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  t.after(() => void server.close());
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const c = await load({ PROMETHEUS_URL: url, LABSKY_IDLE_FACTOR: '100' });
  let now = Date.now();
  t.mock.method(Date, 'now', () => now);
  const [a] = buildAdapters(c); // takes Date.now as its clock when built
  const probes = async () =>
    (await a.poll(AbortSignal.timeout(30_000))).entities.filter((e) => e.kind === 'probe').length;
  const before = await probes();
  assert.ok(before > 0);
  failing = true;
  now += a.intervalMs * 100; // one idle delay, well past the 5 minutes of a watched source
  assert.ok(a.intervalMs * 100 > 5 * 60_000);
  assert.equal(await probes(), before);
});
