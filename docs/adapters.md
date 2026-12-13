# Writing an adapter

An adapter is one file in `apps/server/src/adapters/` that turns a data source (an HTTP API, a socket, a file) into
labsky entities. The poller calls it on a timer, the store works out what changed, and the browser animates the
difference. You never deal with the renderer, SSE or diffing.

Read `AGENTS.md` first: server code is TypeScript that Node runs directly, so it must be erasable syntax only
(no `enum`, no `namespace`, no constructor parameter properties, `import type` for types, relative imports ending
in `.ts`). No new dependencies: use `fetch` and `node:` modules.

## The interface

From `apps/server/src/adapters/types.ts`:

```ts
export interface PollResult {
  entities: Entity[];
  edges?: Edge[];
}

export interface Adapter {
  id: string;            // short, lowercase, stable: 'proxmox', 'kuma'
  label: string;         // shown in the sources list: 'Proxmox VE'
  intervalMs: number;    // poll period while someone is watching (slowed down when idle)
  poll(signal: AbortSignal): Promise<PollResult>;
  start?(emit: (e: NewEvent) => void): void;   // optional, for push feeds
  stop?(): void;
}
```

`Entity`, `Edge` and the rest are in `packages/model/src/index.ts`.

## Rules

**Return the full picture, not a diff.** Every `poll` returns everything this source currently knows. Anything you
reported last time and leave out now is removed from the sky. The store compares results itself, so returning the
same data every poll costs nothing downstream.

**Throw on failure.** Pass `signal` to `fetch` so slow sources time out. If `poll` throws, the poller records the
error, marks the source as failing in the HUD, and keeps your last good result on screen. Do not catch and return
an empty list: that would wipe your bodies from the sky.

**Prefix ids with the adapter id.** Ids must be globally unique and stable across polls: `proxmox:node/pve1`,
`proxmox:vm/101`, `kuma:monitor/7`. Use the source's own stable key (a VM id, a container name), not something that
changes on restart (a container id changes on every recreate). Positions are seeded from the id, so a stable id
also means a stable place in the sky.

**Link with `parent`.** `parent` is the id of the body this one orbits: a VM's parent is its node, a container's is
its stack, a disk's is its host. It may point at another adapter's entity, but that only works while that source is
enabled, so prefer parents your own adapter reports.

**Pick the right `kind`.** `core`, `host`, `stack`, `service`, `device`, `client`, `disk`, `agent`, `probe`. See the
mapping table in `AGENTS.md`. When unsure: machines are `host`, groups are `stack`, single workloads are `service`.

**Set `status`.** `ok`, `warn`, `crit`, `down`, `unknown`. Be conservative with `crit`: it flares red and pulls the
camera over, so keep it for things a person should go and look at.

**Set `category` when you know it.** `media`, `ai`, `network`, `monitor`, `storage`, `home`, `web`, `data`, `infra`.
It picks the colour family. If you leave it out the server guesses from the name.

**Use the well-known metric keys.** The renderer understands these; anything else is shown as text only.

| Key | Unit | Drives |
|---|---|---|
| `cpu` | fraction 0..1 (not percent) | brightness, pulse |
| `mem` | fraction 0..1 | |
| `memBytes` | bytes | planet size |
| `rx`, `tx` | bytes per second | particle streams, edge density |
| `temp` | degrees Celsius | |
| `load` | load average or a generic 0..1 busy-ness | orbit speed |
| `size` | bytes | disk/volume size |

Omit a metric rather than sending `0` when you do not know it.

**`detail`** is one short line (under ~60 characters) shown when the camera spotlights the entity, e.g.
`4 vCPU, 8 GB, up 12d`.

**Edges** are optional connections (`net`, `flow`, `link`) between two entity ids, with `rate` in bytes/s if you
have it. Like entities, return all of them every poll.

## Events

Events are the terminal lines. Implement `start(emit)` when the source has something worth saying: a container died,
a backup finished, a monitor went down. `start` is called once; keep the `emit` callback and call it whenever
something happens. Use `stop` to close sockets and clear timers.

```ts
emit({
  source: 'kuma',
  level: 'crit',                // 'info' | 'warn' | 'crit'
  text: 'nas web ui is down (timeout after 10s)',
  target: 'kuma:monitor/7',     // optional: flare / beam end
  actor: undefined,             // optional: beam start, usually an 'agent' entity
});
```

Keep lines short and human: what happened, to what, and one useful number. Do not emit an event on every poll;
emit on changes. A source that has no event feed can compare with its previous poll and emit on transitions
(for example `ok -> down`), but keep that state inside the adapter.

## Configuration

`apps/server/src/config.ts` is the only file that reads `process.env`. Add your settings there under a key named
after the adapter, with an `enabled` flag that is off unless the user configured the source:

```ts
kuma: {
  url: env.LABSKY_KUMA_URL ?? '',
  enabled: Boolean(env.LABSKY_KUMA_URL),
  intervalMs: Number(env.LABSKY_KUMA_INTERVAL ?? 30000),
},
```

Secrets (API tokens) also come from env vars. Never log them, and never put them in `detail` or event text.
Add every new variable to the configuration table in `README.md`.

## Registering

`apps/server/src/adapters/index.ts` builds the list of enabled adapters from the config. Add yours there behind its
`enabled` flag. In demo mode only the demo adapter runs, so you do not need to handle `DEMO`.

## Shape of a typical adapter

Keep the HTTP call and the mapping separate, so the mapping can be tested without a network:

```ts
import type { Entity } from '@labsky/model';
import type { Adapter, PollResult } from './types.ts';

interface KumaMonitor { id: number; name: string; up: boolean; ping?: number }

/** Pure: API response -> entities. Tested with a fixture. */
export function mapKuma(monitors: KumaMonitor[]): PollResult {
  const entities: Entity[] = monitors.map((m) => ({
    id: `kuma:monitor/${m.id}`,
    kind: 'probe',
    label: m.name,
    status: m.up ? 'ok' : 'down',
    source: 'kuma',
    category: 'monitor',
    detail: m.ping === undefined ? undefined : `${m.ping} ms`,
  }));
  return { entities };
}

export function kumaAdapter(url: string, intervalMs: number): Adapter {
  return {
    id: 'kuma',
    label: 'Uptime Kuma',
    intervalMs,
    async poll(signal) {
      const res = await fetch(`${url}/api/monitors`, { signal });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      return mapKuma((await res.json()) as KumaMonitor[]);
    },
  };
}
```

(The Uptime Kuma endpoint above is illustrative; check the real API.)

## Testing

Add `apps/server/test/<adapter>.test.ts` and a fixture with a real (anonymised) API response in
`apps/server/test/fixtures/<adapter>/`. Strip anything personal from fixtures: hostnames, IPs, MACs, serials, tokens.

```ts
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { mapKuma } from '../src/adapters/kuma.ts';

const fixture = JSON.parse(readFileSync(new URL('./fixtures/kuma/monitors.json', import.meta.url), 'utf8'));

test('kuma: monitors become probes with prefixed ids', () => {
  const { entities } = mapKuma(fixture);
  assert.ok(entities.length > 0);
  for (const e of entities) {
    assert.equal(e.kind, 'probe');
    assert.match(e.id, /^kuma:/);
  }
});

test('kuma: a down monitor is down', () => {
  const { entities } = mapKuma([{ id: 1, name: 'x', up: false }]);
  assert.equal(entities[0].status, 'down');
});
```

Run `npm test` and `npm run typecheck`. Then try it for real with the source configured and check
`GET /api/snapshot` and the sources list in the HUD.

## Checklist

- [ ] `poll` returns the full picture and throws on failure
- [ ] ids prefixed with the adapter id and stable across restarts
- [ ] `parent` links set; `kind`, `status`, `category` chosen deliberately
- [ ] metrics use the well-known keys and units (fractions, bytes, bytes/s)
- [ ] events only on changes, short text, `target` set when there is one
- [ ] config in `config.ts`, off unless configured, documented in `README.md`
- [ ] registered in `adapters/index.ts`
- [ ] test with an anonymised fixture
- [ ] no new dependencies, nothing specific to one lab
