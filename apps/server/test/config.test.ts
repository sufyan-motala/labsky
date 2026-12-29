// config.ts reads process.env once at import, so each case imports a fresh copy (unique query string defeats the
// ESM cache) under a controlled environment, then restores the real one.
import assert from 'node:assert/strict';
import { readFileSync, writeFileSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { parseDisplay } from '../src/config.ts';

const SRC = new URL('../src/config.ts', import.meta.url);
const text = readFileSync(SRC, 'utf8');
// Every env var config.ts mentions: used to scrub the ambient environment so tests are hermetic.
const KNOWN = [...new Set([...text.matchAll(/\b(?:env|e)\.([A-Z][A-Z0-9_]+)/g)].map((m) => m[1]))];

let n = 0;
async function load(vars: Record<string, string> = {}) {
  const saved = { ...process.env };
  for (const k of KNOWN) delete process.env[k];
  Object.assign(process.env, { LABSKY_DOCKER: '0' }, vars);
  try {
    return (await import(`${SRC.href}?case=${n++}`)).config as typeof import('../src/config.ts').config;
  } finally {
    for (const k of Object.keys(process.env)) if (!(k in saved)) delete process.env[k];
    Object.assign(process.env, saved);
  }
}

test('defaults: no env, nothing enabled', async () => {
  const c = await load();
  assert.equal(c.port, 8080);
  assert.equal(c.host, '0.0.0.0');
  assert.equal(c.site, 'homelab');
  assert.equal(c.demo, false);
  assert.equal(c.eventToken, '');
  assert.equal(c.idleFactor, 10);
  assert.equal(c.eventMaxAgeHours, 24);
  assert.equal(c.flushMs, 1000);
  assert.deepEqual(c.display, {});
  assert.equal(c.docker.enabled, false);
  assert.equal(c.docker.socket, '/var/run/docker.sock');
  assert.equal(c.docker.intervalMs, 10000);
  assert.equal(c.prometheus.url, '');
  assert.equal(c.prometheus.intervalMs, 15000);
  assert.equal(c.prometheus.maxClients, 40);
  assert.equal(c.prometheus.clientNames, false);
  assert.equal(c.prometheusQueries.json, '');
  assert.equal(c.prometheusQueries.intervalMs, 15000);
  assert.equal(c.scrutiny.intervalMs, 60000);
  assert.equal(c.tautulli.intervalMs, 15000);
  assert.equal(c.sabnzbd.intervalMs, 10000);
  assert.equal(c.unraid.intervalMs, 30000);
  assert.equal(c.arr.intervalMs, 20000);
  assert.equal(c.services.intervalMs, 20000);
  assert.equal(c.komodo.intervalMs, 15000);
  assert.equal(c.github.intervalMs, 120000);
  assert.equal(c.wireguard.intervalMs, 10000);
  assert.equal(c.scrypted.intervalMs, 10000);
  assert.equal(c.subgen.intervalMs, 10000);
  assert.equal(c.homeassistant.intervalMs, 10000);
  assert.equal(c.agents, '');
  assert.ok(c.webDist.endsWith('/apps/web/dist'), c.webDist);
  assert.ok(c.tz.length > 0);
});

test('DEMO enables demo: 1/true/yes/on in any case, nothing else', async () => {
  for (const v of ['1', 'true', 'TRUE', 'yes', 'On']) assert.equal((await load({ DEMO: v })).demo, true, v);
  for (const v of ['0', 'false', 'no', 'off', '', '2', 'enabled'])
    assert.equal((await load({ DEMO: v })).demo, false, v);
});

test('core group: port, host, site, token, webDist, tz', async () => {
  const c = await load({
    PORT: '9090',
    LISTEN_HOST: '127.0.0.1',
    LABSKY_SITE_NAME: 'basement',
    LABSKY_EVENT_TOKEN: 'tok',
    LABSKY_WEB_DIST: '/x/dist',
    TZ: 'Asia/Tokyo',
  });
  assert.equal(c.port, 9090);
  assert.equal(c.host, '127.0.0.1');
  assert.equal(c.site, 'basement');
  assert.equal(c.eventToken, 'tok');
  assert.equal(c.webDist, '/x/dist');
  assert.equal(c.tz, 'Asia/Tokyo');
});

test('invalid TZ does not crash config and is never echoed back', async () => {
  // Known quirk: Node's own default zone is undefined when TZ is garbage, so the fallback can be undefined too
  // (the store then formats with the runtime default). Pin only what must hold.
  const c = await load({ TZ: 'Not/AZone' });
  assert.notEqual(c.tz, 'Not/AZone');
});

test('numeric tunables parse; documented zero-fallback for event max age', async () => {
  const c = await load({ LABSKY_IDLE_FACTOR: '3', LABSKY_EVENT_MAX_AGE_HOURS: '6', LABSKY_FLUSH_MS: '250' });
  assert.equal(c.idleFactor, 3);
  assert.equal(c.eventMaxAgeHours, 6);
  assert.equal(c.flushMs, 250);
  assert.equal((await load({ LABSKY_EVENT_MAX_AGE_HOURS: 'abc' })).eventMaxAgeHours, 24);
  assert.equal((await load({ LABSKY_EVENT_MAX_AGE_HOURS: '0' })).eventMaxAgeHours, 24);
});

test('every LABSKY_<SOURCE>_INTERVAL is honoured', async () => {
  const map: Array<[string, (c: Awaited<ReturnType<typeof load>>) => number]> = [
    ['DOCKER', (c) => c.docker.intervalMs],
    ['PROMETHEUS', (c) => c.prometheus.intervalMs],
    ['SCRUTINY', (c) => c.scrutiny.intervalMs],
    ['TAUTULLI', (c) => c.tautulli.intervalMs],
    ['SABNZBD', (c) => c.sabnzbd.intervalMs],
    ['UNRAID', (c) => c.unraid.intervalMs],
    ['ARR', (c) => c.arr.intervalMs],
    ['SERVICES', (c) => c.services.intervalMs],
    ['KOMODO', (c) => c.komodo.intervalMs],
    ['GITHUB', (c) => c.github.intervalMs],
    ['WIREGUARD', (c) => c.wireguard.intervalMs],
    ['SCRYPTED', (c) => c.scrypted.intervalMs],
    ['SUBGEN', (c) => c.subgen.intervalMs],
    ['HA', (c) => c.homeassistant.intervalMs],
    ['VAULT', (c) => c.vault.intervalMs],
  ];
  for (const [name, get] of map) assert.equal(get(await load({ [`LABSKY_${name}_INTERVAL`]: '1234' })), 1234, name);
});

test('docker: DOCKER_HOST tcp / unix / socket / LABSKY_DOCKER=0', async (t) => {
  const tcp = await load({ DOCKER_HOST: 'tcp://proxy:2375', LABSKY_DOCKER: '' });
  assert.equal(tcp.docker.url, 'http://proxy:2375');
  assert.equal(tcp.docker.enabled, true);
  const off = await load({ DOCKER_HOST: 'tcp://proxy:2375', LABSKY_DOCKER: '0' });
  assert.equal(off.docker.enabled, false);
  const unix = await load({ DOCKER_HOST: 'unix:///run/custom.sock' });
  assert.equal(unix.docker.socket, '/run/custom.sock');
  assert.equal(unix.docker.url, '');
  assert.equal((await load({ DOCKER_SOCKET: '/tmp/d.sock' })).docker.socket, '/tmp/d.sock');
  assert.equal((await load({ DOCKER_HOST: 'https://d:2376', LABSKY_DOCKER: '' })).docker.url, 'https://d:2376');
  // A socket path that exists enables Docker without DOCKER_HOST.
  const dir = mkdtempSync(join(process.env.TMPDIR ?? tmpdir(), 'labsky-cfg-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const sock = join(dir, 'docker.sock');
  writeFileSync(sock, '');
  assert.equal((await load({ DOCKER_SOCKET: sock, LABSKY_DOCKER: '' })).docker.enabled, true);
  assert.equal((await load({ DOCKER_SOCKET: join(dir, 'missing.sock'), LABSKY_DOCKER: '' })).docker.enabled, false);
});

test('prometheus group', async () => {
  const c = await load({
    PROMETHEUS_URL: 'http://p:9090',
    LABSKY_PROMETHEUS_HOST_LABEL: 'node',
    LABSKY_PROMETHEUS_CLIENT_NAMES: '1',
    LABSKY_PROMETHEUS_MAX_CLIENTS: '5',
  });
  assert.equal(c.prometheus.url, 'http://p:9090');
  assert.equal(c.prometheus.hostLabel, 'node');
  assert.equal(c.prometheus.clientNames, true);
  assert.equal(c.prometheus.maxClients, 5);
  assert.equal((await load()).prometheus.hostLabel, undefined);
});

test('prometheus rate window: 15s by default, a Prometheus duration, anything else warns and keeps the default', async (t) => {
  const warn = t.mock.method(console, 'warn', () => {});
  const get = async (v: string) => (await load({ LABSKY_PROMETHEUS_RATE_WINDOW: v })).prometheus.rateWindow;
  assert.equal((await load()).prometheus.rateWindow, '15s');
  assert.equal(await get(' '), '15s', 'blank = unset');
  for (const v of ['1m', '90s', '1m30s', '1h', '1500ms', '1h2m3s4ms']) assert.equal(await get(v), v);
  assert.equal(await get(' 2m '), '2m');
  assert.equal(warn.mock.callCount(), 0);
  const bad = ['60', '0s', '0h0m', '-1m', '1.5m', '1 m', '1M', '30s1m', 'abc', '1m]) or vector(1) #', '1m:5s'];
  bad.push('9999999h'); // overflows Prometheus's duration type: it would reject every query
  for (const v of bad) assert.equal(await get(v), '15s', JSON.stringify(v));
  assert.equal(warn.mock.callCount(), bad.length, 'one warning each');
  assert.match(String(warn.mock.calls[0].arguments[0]), /LABSKY_PROMETHEUS_RATE_WINDOW/);
});

test('prometheus custom queries: inline, file, interval alias chain', async (t) => {
  const dir = mkdtempSync(join(process.env.TMPDIR ?? tmpdir(), 'labsky-cfg-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const file = join(dir, 'q.json');
  writeFileSync(file, '[{"name":"x"}]');
  assert.equal((await load({ LABSKY_PROMETHEUS_QUERIES: '[1]' })).prometheusQueries.json, '[1]');
  assert.equal((await load({ LABSKY_PROMETHEUS_QUERIES_FILE: file })).prometheusQueries.json, '[{"name":"x"}]');
  // Inline wins over the file.
  assert.equal(
    (await load({ LABSKY_PROMETHEUS_QUERIES: '[2]', LABSKY_PROMETHEUS_QUERIES_FILE: file })).prometheusQueries.json,
    '[2]',
  );
  // Unreadable file: empty, no throw.
  assert.equal((await load({ LABSKY_PROMETHEUS_QUERIES_FILE: join(dir, 'nope.json') })).prometheusQueries.json, '');
  // Interval falls back to the Prometheus interval, and its own value wins.
  assert.equal((await load({ LABSKY_PROMETHEUS_INTERVAL: '7000' })).prometheusQueries.intervalMs, 7000);
  assert.equal(
    (await load({ LABSKY_PROMETHEUS_INTERVAL: '7000', LABSKY_PROMETHEUS_QUERIES_INTERVAL: '9000' })).prometheusQueries
      .intervalMs,
    9000,
  );
});

test('scrutiny, tautulli (incl. TAUTULLI_CONTAINER / TAUTULLI_HOST), sabnzbd, unraid', async () => {
  const c = await load({
    SCRUTINY_URL: 'http://s',
    SCRUTINY_HOST: 'nas',
    TAUTULLI_URL: 'http://t',
    TAUTULLI_API_KEY: 'tk',
    TAUTULLI_SHOW_TITLES: 'true',
    TAUTULLI_CONTAINER: 'binhex-plex',
    TAUTULLI_HOST: 'atlas',
    SABNZBD_URL: 'http://sab',
    SABNZBD_API_KEY: 'sk',
    SABNZBD_SHOW_NAMES: '1',
    UNRAID_URL: 'http://u',
    UNRAID_API_KEY: 'uk',
  });
  assert.deepEqual([c.scrutiny.url, c.scrutiny.host], ['http://s', 'nas']);
  assert.equal(c.tautulli.url, 'http://t');
  assert.equal(c.tautulli.apiKey, 'tk');
  assert.equal(c.tautulli.showTitles, true);
  assert.equal(c.tautulli.container, 'binhex-plex');
  assert.equal(c.tautulli.host, 'atlas');
  assert.deepEqual([c.sabnzbd.url, c.sabnzbd.apiKey, c.sabnzbd.showNames], ['http://sab', 'sk', true]);
  assert.deepEqual([c.unraid.url, c.unraid.apiKey], ['http://u', 'uk']);
  const d = await load();
  assert.deepEqual(
    [d.tautulli.showTitles, d.tautulli.container, d.tautulli.host, d.sabnzbd.showNames],
    [false, '', '', false],
  );
});

test('arr family + show titles', async () => {
  const c = await load({
    RADARR_URL: 'http://r',
    RADARR_API_KEY: 'rk',
    SONARR_URL: 'http://s',
    SONARR_API_KEY: 'sk',
    PROWLARR_URL: 'http://p',
    PROWLARR_API_KEY: 'pk',
    BAZARR_URL: 'http://b',
    BAZARR_API_KEY: 'bk',
    SEERR_URL: 'http://j',
    SEERR_API_KEY: 'jk',
    ARR_SHOW_TITLES: 'yes',
  });
  assert.deepEqual(c.arr.radarr, { url: 'http://r', apiKey: 'rk' });
  assert.deepEqual(c.arr.sonarr, { url: 'http://s', apiKey: 'sk' });
  assert.deepEqual(c.arr.prowlarr, { url: 'http://p', apiKey: 'pk' });
  assert.deepEqual(c.arr.bazarr, { url: 'http://b', apiKey: 'bk' });
  assert.deepEqual(c.arr.seerr, { url: 'http://j', apiKey: 'jk' });
  assert.equal(c.arr.showTitles, true);
  assert.equal((await load()).arr.showTitles, false);
});

test('keyless probes and komodo (+ LABSKY_KOMODO_HOSTS), github, agents', async () => {
  const c = await load({
    OLLAMA_URL: 'http://o',
    HONCHO_URL: 'http://h',
    CLOUDFLARED_METRICS_URL: 'http://c',
    KOMODO_URL: 'http://k',
    KOMODO_API_KEY: 'kk',
    KOMODO_API_SECRET: 'ks',
    LABSKY_KOMODO_HOSTS: 'Local=my-host',
    LABSKY_GITHUB_REPOS: 'a/b,c/d',
    LABSKY_GITHUB_TOKEN: 'gt',
    LABSKY_AGENTS: 'jarvis@~atlas,ci@host:build',
  });
  assert.deepEqual(
    [c.services.ollamaUrl, c.services.honchoUrl, c.services.cloudflaredMetricsUrl],
    ['http://o', 'http://h', 'http://c'],
  );
  assert.deepEqual(c.komodo, {
    url: 'http://k',
    apiKey: 'kk',
    apiSecret: 'ks',
    hosts: 'Local=my-host',
    intervalMs: 15000,
  });
  assert.deepEqual([c.github.repos, c.github.token], ['a/b,c/d', 'gt']);
  assert.equal(c.github.showPrivate, false);
  assert.equal((await load({ LABSKY_GITHUB_SHOW_PRIVATE: '1' })).github.showPrivate, true);
  assert.equal(c.agents, 'jarvis@~atlas,ci@host:build');
});

test('wireguard, scrypted, subgen, home assistant', async () => {
  const c = await load({
    WIREGUARD_URL: 'http://w',
    WIREGUARD_USER: 'u',
    WIREGUARD_PASSWORD: 'p',
    WIREGUARD_API_KEY: 'wk',
    WIREGUARD_SHOW_NAMES: '1',
    SCRYPTED_URL: 'http://sc',
    SCRYPTED_USER: 'su',
    SCRYPTED_PASSWORD: 'sp',
    SCRYPTED_TOKEN: 'st',
    SCRYPTED_SHOW_NAMES: '1',
    SUBGEN_URL: 'http://sg',
    SUBGEN_SHOW_NAMES: 'on',
    HASS_URL: 'http://ha',
    HASS_TOKEN: 'ht',
    LABSKY_HA_ENTITIES: 'light.*,binary_sensor.front_door',
    LABSKY_HA_SHOW_NAMES: 'true',
  });
  assert.deepEqual(c.wireguard, {
    url: 'http://w',
    user: 'u',
    password: 'p',
    apiKey: 'wk',
    showNames: true,
    intervalMs: 10000,
  });
  assert.deepEqual(c.scrypted, {
    url: 'http://sc',
    user: 'su',
    password: 'sp',
    token: 'st',
    certSha256: '',
    caFile: '',
    showNames: true,
    intervalMs: 10000,
  });
  assert.deepEqual(c.subgen, { url: 'http://sg', showNames: true, intervalMs: 10000 });
  assert.deepEqual(c.homeassistant, {
    url: 'http://ha',
    token: 'ht',
    entities: 'light.*,binary_sensor.front_door',
    showNames: true,
    intervalMs: 10000,
  });
});

test('display: fps, quality tier, quality max, debug; invalid values are dropped', async () => {
  const c = await load({
    LABSKY_FPS: '30',
    LABSKY_QUALITY_TIER: 'AUTO',
    LABSKY_QUALITY_MAX: '3',
    LABSKY_DEBUG: 'Verbose',
  });
  assert.deepEqual(c.display, { fps: 30, q: 'auto', qmax: '3', debug: 'verbose' });
  assert.deepEqual(parseDisplay({ LABSKY_FPS: '9' }), {}); // below the documented minimum of 10
  assert.deepEqual(parseDisplay({ LABSKY_FPS: 'fast' }), {});
  assert.deepEqual(parseDisplay({ LABSKY_FPS: '999' }), { fps: 240 });
  assert.deepEqual(parseDisplay({ LABSKY_FPS: '59.6' }), { fps: 60 });
  assert.deepEqual(parseDisplay({ LABSKY_QUALITY_TIER: '5' }), {});
  assert.deepEqual(parseDisplay({ LABSKY_QUALITY_TIER: '0' }), { q: '0' });
  assert.deepEqual(parseDisplay({ LABSKY_QUALITY_MAX: 'auto' }), {});
  assert.deepEqual(parseDisplay({ LABSKY_DEBUG: 'on' }), {});
  assert.deepEqual(parseDisplay({ LABSKY_DEBUG: ' fps ' }), { debug: 'fps' });
  assert.deepEqual(parseDisplay({}), {});
});

test('README config table: every listed variable is read by config.ts', () => {
  const readme = readFileSync(new URL('../../../README.md', import.meta.url), 'utf8');
  const rows = readme.split('\n').filter((l) => /^\| `[A-Z]/.test(l));
  assert.ok(rows.length > 30, `found ${rows.length} rows`);
  const names = new Set<string>();
  for (const row of rows) {
    const firstCell = row.split('|')[1] ?? '';
    for (const m of firstCell.matchAll(/`([A-Z][A-Z0-9_]*)`/g)) names.add(m[1]);
  }
  const missing: string[] = [];
  for (const name of names) {
    if (name.includes('<') || name.startsWith('*')) continue;
    if (!KNOWN.includes(name)) missing.push(name);
  }
  assert.deepEqual(missing, []);
  // The wildcard rows (`*_API_KEY`, `LABSKY_<SOURCE>_INTERVAL`) are covered by the arr and interval tests above.
});

test('numeric env: garbage, zero and negative values fall back to defaults (no NaN timers)', async () => {
  const c = await load({
    LABSKY_DOCKER_INTERVAL: 'abc',
    LABSKY_ARR_INTERVAL: '-5',
    LABSKY_SCRUTINY_INTERVAL: '0',
    LABSKY_FLUSH_MS: 'fast',
    LABSKY_IDLE_FACTOR: 'x',
    PORT: 'http',
    LABSKY_PROMETHEUS_MAX_CLIENTS: '',
  });
  assert.equal(c.docker.intervalMs, 10000);
  assert.equal(c.arr.intervalMs, 20000);
  assert.equal(c.scrutiny.intervalMs, 60000);
  assert.equal(c.flushMs, 1000);
  assert.equal(c.idleFactor, 10);
  assert.equal(c.port, 8080);
  assert.equal(c.prometheus.maxClients, 40);
});

test('vault numeric env: junk/zero interval and junk/negative caps fall back to defaults', async () => {
  // A NaN interval made the poller re-walk the vault every ~1 ms (and its hard timeout fire at ~1 ms); a NaN cap made
  // slice(0, NaN) drop every note.
  for (const v of ['abc', '0', '-5']) {
    const c = await load({
      LABSKY_VAULT_INTERVAL: v,
      VAULT_MAX_NOTES: v === '0' ? 'x' : v,
      VAULT_MAX_EDGES: v === '0' ? 'x' : v,
    });
    assert.equal(c.vault.intervalMs, 60000, v);
    assert.equal(c.vault.maxNotes, 120, v);
    assert.equal(c.vault.maxEdges, 140, v);
  }
  const ok = await load({ VAULT_MAX_NOTES: '30', VAULT_MAX_EDGES: '0' });
  assert.equal(ok.vault.maxNotes, 30);
  assert.equal(ok.vault.maxEdges, 0);
});

test('numeric env: valid values are honoured', async () => {
  const c = await load({
    LABSKY_DOCKER_INTERVAL: '5000',
    LABSKY_FLUSH_MS: '250',
    PORT: '9000',
    LABSKY_IDLE_FACTOR: '3',
  });
  assert.equal(c.docker.intervalMs, 5000);
  assert.equal(c.flushMs, 250);
  assert.equal(c.port, 9000);
  assert.equal(c.idleFactor, 3);
});

test('LABSKY_EVENT_MAX_AGE_HOURS: negative, zero and junk fall back to 24 (a negative age would drop every event)', async () => {
  for (const v of ['-5', '0', 'abc', ''])
    assert.equal((await load({ LABSKY_EVENT_MAX_AGE_HOURS: v })).eventMaxAgeHours, 24, v);
  assert.equal((await load({ LABSKY_EVENT_MAX_AGE_HOURS: '6' })).eventMaxAgeHours, 6);
});

test('scrypted certificate settings: off by default, passed through as given', async () => {
  const off = await load();
  assert.deepEqual([off.scrypted.certSha256, off.scrypted.caFile], ['', '']);
  const on = await load({ SCRYPTED_CERT_SHA256: 'AB:CD', SCRYPTED_CA_FILE: '/certs/ca.pem' });
  assert.deepEqual([on.scrypted.certSha256, on.scrypted.caFile], ['AB:CD', '/certs/ca.pem']);
});

test('LABSKY_ALLOWED_HOSTS: unset by default, passed through when set', async () => {
  assert.equal((await load()).allowedHosts, '');
  assert.equal((await load({ LABSKY_ALLOWED_HOSTS: 'a.example,b' })).allowedHosts, 'a.example,b');
});
