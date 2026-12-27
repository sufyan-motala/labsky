# labsky: notes for agents and contributors

labsky is a self-hosted, read-only "living galaxy" dashboard for any homelab. Data sources (adapters) report entities;
the browser draws them as a 3D universe (or top-down with `?view=2d`) with a scrolling activity terminal. It is built for a wall/kiosk screen
that people walk past, and must also look good on a desktop browser.

## Non-negotiables
- **General-purpose.** Nothing specific to one person's lab in code or defaults (no IPs, hostnames, service lists).
  A lab with one Docker host and five containers must still look rich; `DEMO=1` must look great with zero config.
- **Read-only.** No control actions, ever.
- **Fast to load and cheap to run.** The reference kiosk is a Pentium N3700 / Intel HD 405 (WebGL2 via ANGLE).
  Measured: three.js additive points + instanced planets + half-res UnrealBloom = 60 fps at 22k points, 959x1080.
  Budget: initial JS < 250 KB gzip total, the first (shell) chunk < 30 KB gzip. No runtime CDN, no web fonts.
- **Any aspect ratio.** Portrait 960x1080 (kiosk half-screen) and landscape 1920x1080 / 4K must both work; resizes live.
- **Few dependencies.** Runtime deps: `hono`, `@hono/node-server` (server), `three` (web). Ask before adding any.
- Last-good data survives adapter failures; one dead source dims one layer, never crashes the page.
- Adapter HTTP goes through `request()` in `adapters/util.ts`, which follows redirects by hand (max 10) and sends the caller's credential headers (X-Api-Key etc.) only to the configured origin (or the same hostname over https). Don't call bare `fetch` with credentials.

## Tooling conventions
- Node >= 24 runs the server's TypeScript directly (type stripping). So server code must be **erasable syntax only**:
  no `enum`, no `namespace`, no constructor parameter properties; `import type` for types; relative imports end in `.ts`.
- TypeScript 7 (`tsc`) is for type-checking only (`npm run typecheck`). No build step for the server.
- Web: Vite 8, vanilla TypeScript + three.js (no React: the HUD is plain DOM, the scene is imperative).
- Tests: `node:test` + `node:assert/strict`, files `apps/*/test/**/*.test.ts`, run with `npm test`.
- Style: small modules, comments explain *why*. No speculative abstractions.

## Layout
```
packages/model/src/index.ts   types only: Entity, Edge, LabEvent, SourceStatus, Snapshot, Delta (the contract)
apps/server/src/
  config.ts                   env -> config (only place that reads process.env)
  store.ts                    in-memory universe; applyResult/addEvent/flush -> Delta to subscribers
  poller.ts                   per-adapter timers, hard timeout (race, so a hung adapter cannot stall), idle slow-down, last-good on failure
  sanitise.ts                 clamps/validates every adapter result before the store sees it (adapter isolation)
  adapters/types.ts           Adapter interface
  adapters/*.ts               one file per source (demo, docker, ...); adapters/index.ts builds the enabled list
  http.ts                     Hono app (API, SSE, static)
  hosts.ts                    optional Host header allowlist
  streams.ts                  who holds the limited SSE slots
  main.ts                     wires it together
apps/web/                     Vite app (index.html shell; CSS in src/style.css)
apps/web/src/
  main.ts, state.ts           boot, SSE client + client-side store (lazy-loads the scene chunk)
  hud.ts, markup.ts           plain-DOM HUD; pure markup builders (escape via html.ts: `html` tag, `raw()`)
  format.ts, html.ts          pure formatters; escaping tagged template (never concatenate unescaped strings)
  overlay.ts, quality.ts      spotlight/overlay rules; render tiers + governor decisions (pure, tested)
  scene/index.ts              thin wiring only (renderer, composer, modules, loop)
  scene/camera.ts, labels.ts  camera director; HUD tag projection (collision pass: placer.ts, DOM-free)
  scene/governor.ts, frameloop.ts, contextloss.ts, debug.ts   tier glue; frame loop; WebGL context-loss recovery; debug hooks
  scene/palette.ts, palette-hex.ts, math.ts   constants/colours (palette-hex is the shared source for CSS vars), pure maths
  scene/universe.ts           Universe: thin orchestrator; the work lives in scene/universe/*.ts (per-concern plain
                              functions over UniverseState: orbits, comets, beams, ripples, trails, glow, layout, ...)
scripts/                      size.ts (bundle budget), smoke.ts (boots the server on built dist; asserts assets/SSE)
```

Quality gate (CI runs the same): `npm run lint && npx biome format . && npm run typecheck && npm test && npm run build && npm run size && npm run smoke`.
`lint` is Biome (correctness rules; formatting is `npm run format`). `test/universe-golden.test.ts` hashes every output
buffer of a seeded synthetic lab: a refactor must keep it green unmodified; re-record digests only for an intended visual
change. Per-frame paths (`scene/universe/*`, camera, labels) must not allocate: no closures, spread, map/filter, `new`.

## HTTP contract (server <-> web)
- With `LABSKY_ALLOWED_HOSTS` set (`hosts.ts`), every path except `/healthz` answers 403 unless `Host` is a listed name,
  an IP literal or `localhost`. Unset (default): `Host` is not checked.
- `GET /healthz` -> `ok`.
- `GET /api/snapshot` -> `Snapshot` JSON.
- `GET /api/stream` -> SSE. First message `event: snapshot` (data = Snapshot JSON), then `event: delta` (data = Delta JSON)
  every `LABSKY_FLUSH_MS` (default 1000) when something changed, plus `event: ping` every 25 s. Client applies deltas
  in order; on reconnect it gets a fresh snapshot. Any snapshot flushes first, so it always matches what later deltas
  are diffed against; that can send a delta sooner than `LABSKY_FLUSH_MS`. A Delta carries `upsert` (whole entities
  the client has never been sent), `patch` (`EntityPatch[]`: only the changed fields of entities it has; `metrics` =
  added/changed values, `dropMetrics` = removed keys, `unset` = optional fields deleted, applied last so it can remove
  `metrics` itself), `remove`, `edges`/`sources` (whole lists), `events`.
  The store quantises noisy metrics before diffing (`quantise.ts`: fractions to 0.5%, rates/sizes to 3 significant
  digits, uptime to the minute; edge `rate` to 3 digits), so a change below what the HUD can show is not a change.
  The SSE stream is not compressed. At most 64 streams (`MAX_STREAMS`): when full, a client address holding fewer takes
  a slot from the one holding the most (`streams.ts`), otherwise 503 + `Retry-After`. A client with 32 unwritten
  messages (`MAX_BACKLOG`) is dropped; a dropped client's socket is closed if it has not drained within 5 s.
- `GET /api/history?from=&to=&step=` -> bounded timelapse ring (`apps/server/src/history.ts`): `{ v, from, to, step, base: Snapshot, frames: (Delta & {t})[] }`.
  Drives the page's `?replay=24h&speed=600` (`apps/web/src/replay.ts`, lazy chunk). Stores only what the live stream already exposes. See `docs/history.md`.
  Rate limited per client address and overall (429 + `Retry-After`): a query runs on the main thread.
- `POST /api/events` (only when `LABSKY_EVENT_TOKEN` is set; `Authorization: Bearer <token>`): body is one object or an
  array (max 50) of `{ text, source?, level?, actor?, target? }`. Lets any script, agent or automation put a line in the
  terminal and, with `target`, fire a beam at an entity.
- `GET /` (and any non-API, non-asset path): `apps/web/dist/index.html` with the placeholder comment
  `<!--labsky:snapshot-->` replaced by `<script>window.__LABSKY__=<Snapshot JSON, "<" escaped as \u003c></script>`,
  so first paint already has data. `Cache-Control: no-cache`, `Vary: Accept-Encoding`; brotli (q4) or gzip (level 4)
  when the client accepts it (compressed per request: the CSP nonce differs each time).
- `GET /assets/*`: hashed Vite output, `Cache-Control: public, max-age=31536000, immutable`, precompressed `.br`/`.gz`
  siblings served when the client accepts them.

## Stitching (server)
Adapters report what they see; the store builds ONE merged view before diffing/sending:
- Entities sharing any `keys` entry merge. Primary = the non-`weak` entity from the earliest adapter in registration
  order (docker before prometheus before the rest). Merged: primary's id/kind/label; parent = first defined (after
  resolution); metrics = union, non-weak values win over weak; status = worst by crit > warn > down > unknown > ok,
  except that `down`/`unknown` from a weak member never override a non-weak member's status;
  detail = primary's or first; keys = union.
- Every member id maps to the primary id, so `parent`, edges, `actor`, `target` pointing at any member follow it.
- References (`parent`, edge `from`/`to`, event `actor`/`target`): exact id, `key:<k>`, or `~<text>` (label contains,
  case-insensitive; prefer same kind for parent: host before stack before service). Unresolvable parent = root (a
  free-floating body). Unresolvable event actor/target = dropped field (line still printed).
- Keys are lower-cased. Hosts: Docker `/info` Name and node_exporter `node_uname_info.nodename` both give `host:<name>`.

## Cosmic mapping (renderer)
| kind | body |
|---|---|
| core | sun at the centre; WAN rx/tx drive a particle stream |
| host | spiral galaxy (dust points) placed around the core; cpu -> core brightness/pulse |
| stack | planet orbiting its host; size from memBytes; orbit speed from activity |
| service | moon orbiting its stack (or its host if no stack) |
| device | satellite of the core; clients are a swarm around it |
| disk | asteroid belt of its host, coloured by status |
| agent | bright body with a ring; events with `actor` = agent fire a beam to `target` |
| probe | small beacon near its parent or the core |
Status: ok = category colour, warn = amber flare, crit = red flare + camera override, down = dim grey, unknown = faint.
Positions are deterministic (seeded by entity id) so the universe looks the same after a reload.
