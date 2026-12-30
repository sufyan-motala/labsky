# labsky

Your homelab as a living galaxy, made for a wall screen.

labsky is a small self-hosted dashboard that draws your lab as a 3D universe: hosts are galaxies, containers and
VMs are planets and moons, drives are asteroid belts, and network traffic flows in from a sun at the centre. A
scrolling terminal along the edge shows what is happening right now. It is meant for a kiosk or spare monitor that
people walk past, and it also works in a normal desktop browser.

<!-- INLINE-DEMO-URL: PLACEHOLDER. Once docs/media/labsky-demo-short.mp4 is drag-uploaded to a GitHub issue/comment,
     put the resulting user-attachments URL on its own line here (GitHub then plays it inline) and keep the poster below
     as the link to the full minute. Do not invent the URL. -->

<p align="center"><a href="docs/media/labsky-demo.mp4"><img src="docs/media/labsky-demo-poster.jpg" alt="Play the labsky demo: a synthetic lab, 1080p60, one minute" width="900"></a></p>

<p align="center"><sub>A synthetic lab (the built-in <code>DEMO=1</code> sky plus <a href="docs/showtime.md">showtime</a>), no real hosts or data. The minute shows the "systems online" boot intro, tool-call pulses on agent beams (coloured by tool class), subagents splitting off as moons and rejoining, run constellations, a meteor shower of blocked DNS queries, afterglow embers, activity-driven core glow and heated links, and the crew strip. <a href="docs/media/labsky-demo.mp4">Open the full minute, 1080p60</a> (the 14 s highlight reel is <a href="docs/media/labsky-demo-short.mp4">labsky-demo-short.mp4</a>).</sub></p>

- **Read-only.** labsky only looks. It has no buttons that change anything, and never will.
- **Zero config to start.** Point it at a Docker host (or nothing at all, with `DEMO=1`) and it already looks full.
- **Gets richer the more you feed it.** Each extra source adds bodies, metrics and events to the same sky.
- **3D or 2D.** Add `?view=2d` for a fixed top-down map of the same sky.
- **Light.** One small Node process; the page runs at 60 fps on a 2015-era Pentium kiosk with Intel graphics.

![labsky in demo mode (synthetic lab), landscape: crew strip bottom left, agent beams, afterglow embers](docs/screenshots/demo-landscape.png)

<p align="center"><img src="docs/screenshots/demo-portrait.png" alt="labsky on a half-width kiosk pane (synthetic lab)" width="420"></p>

### 2D view (`?view=2d`)

![labsky in 2D view (synthetic lab), landscape: the same sky seen from straight above](docs/screenshots/demo-2d-landscape.png)

<p align="center"><img src="docs/screenshots/demo-2d-portrait.png" alt="labsky 2D view on a half-width kiosk pane (synthetic lab)" width="420"></p>

## Quick start

Try it with a synthetic lab:

```sh
docker run --rm -e DEMO=1 -p 8080:8080 ghcr.io/sufyan-motala/labsky:latest
```

Then open `http://localhost:8080`.

## Run it against your Docker host

### Recommended: through a socket proxy

Access to the Docker socket is equivalent to root on the host. A
[docker-socket-proxy](https://github.com/Tecnativa/docker-socket-proxy) in front of it lets labsky read container
state and events while every other API call, and every write, is refused. This is also in
[`compose.example.yaml`](compose.example.yaml).

```yaml
services:
  socket-proxy:
    image: tecnativa/docker-socket-proxy:latest
    restart: unless-stopped
    environment:
      CONTAINERS: 1
      INFO: 1
      EVENTS: 1
      POST: 0
      # every other section (EXEC, IMAGES, NETWORKS, VOLUMES, ...) left at 0; see compose.example.yaml
    volumes:
      - /var/run/docker.sock:/var/run/docker.sock:ro
    networks: [labsky]

  labsky:
    image: ghcr.io/sufyan-motala/labsky:latest
    restart: unless-stopped
    depends_on: [socket-proxy]
    environment:
      DOCKER_HOST: tcp://socket-proxy:2375
    ports:
      - "8080:8080"
    networks: [labsky]

networks:
  labsky: {}
```

### Simpler: mount the socket directly

```yaml
services:
  labsky:
    image: ghcr.io/sufyan-motala/labsky:latest
    restart: unless-stopped
    ports:
      - "8080:8080"
    volumes:
      - /var/run/docker.sock:/var/run/docker.sock:ro
    # labsky runs as the unprivileged `node` user; give it the group that owns the socket.
    # Find it with: stat -c %g /var/run/docker.sock
    group_add:
      - "999"
```

Be aware: `:ro` only stops the container from replacing the socket file. It does **not** make the Docker API
read-only. Anything that can talk to the socket can start a privileged container and own the host. labsky only
sends read requests, but if you would rather not trust that, use the proxy.

## Configuration

All configuration is environment variables. Everything is optional.

| Variable | Default | What it does |
|---|---|---|
| `PORT` | `8080` | HTTP port. |
| `LISTEN_HOST` | `0.0.0.0` | Address to bind. |
| `LABSKY_ALLOWED_HOSTS` | unset (any) | Comma-separated host names you reach labsky by, e.g. `dash.example.com,myserver`. When set, a request whose `Host` header names anything else gets 403. IP addresses, `localhost` and `/healthz` always work. No ports, URLs or wildcards; write international names in punycode (`xn--...`). See [Security](#security). |
| `LABSKY_SITE_NAME` | `homelab` | Name shown in the HUD. |
| `LABSKY_FPS` | uncapped | Frame-rate cap for every screen this server feeds (10 or more). It snaps down to the screen's refresh rate divided by a whole number, so on a 60 Hz screen you get 60, 30, 20 or 15. The `?fps=` URL parameter overrides it. |
| `LABSKY_QUALITY_TIER` | `auto` | Pin one render tier `0`-`4` for every screen (`auto` = capability guess plus runtime governor). `?q=` overrides it. |
| `LABSKY_QUALITY_MAX` | `4` | Highest tier the auto governor may climb to. `?qmax=` overrides it. |
| `LABSKY_DEBUG` | off | Show a frame-rate overlay on every screen: `fps` adds a chip to the header (status dot, the number, and a sparkline of the last ~48 frame times: late frames show amber or red against a faint target line). `verbose` adds a corner panel with frame times (avg, p95, p99, max), hitch count, quality tier, pixel ratio and buffer size, draw calls, triangles, JS cost, heap and GPU name. `?debug=` overrides it, `?debug=off` hides it. |
| `LABSKY_BOOT` | on | `0` (or `off`) skips the short "systems online" intro (panels scan in, a few status lines in the activity log) that plays on every full page load, including a kiosk restart (not on a stream reconnect). `?boot=0` turns it off for one screen, `?boot=1` turns it on again. It is also skipped when the browser asks for reduced motion. |
| `DEMO` | off | `1` replaces real sources with a synthetic lab. |
| `LABSKY_EVENT_TOKEN` | unset | Enables `POST /api/events` and is the bearer token it requires. |
| `DOCKER_HOST` | unset | `tcp://host:2375` (for example a socket proxy) or `unix:///path/to/docker.sock`. |
| `DOCKER_SOCKET` | `/var/run/docker.sock` | Socket path, used when `DOCKER_HOST` is not set. |
| `LABSKY_DOCKER` | auto | `0` disables the Docker source. Otherwise it is on when `DOCKER_HOST` is set or the socket exists. |
| `LABSKY_DOCKER_INTERVAL` | `10000` | Docker poll interval in ms. |
| `LABSKY_IDLE_FACTOR` | `10` | Polls slow down by this factor while no browser is connected. |
| `LABSKY_EVENT_MAX_AGE_HOURS` | `24` | How far back real history (recent imports, parity checks, ...) may be replayed into the activity log at startup. |
| `LABSKY_HISTORY_HOURS` | `24` | Hours of timelapse history kept in memory for `?replay=` (see [docs/history.md](docs/history.md)). `0` turns history off. |
| `LABSKY_HISTORY_MAX_MB` | `48` | Hard cap on the history ring, in MB. Whole hour-long segments are dropped from the oldest end when it is hit, whatever the hours say. |
| `LABSKY_HISTORY_SAMPLE_S` | `30` | Seconds between recorded frames. |
| `LABSKY_HISTORY_DIR` | unset | Directory to save the ring to (on shutdown and every 10 min) and reload from at start, so a restart keeps the timelapse. Unset = memory only. |
| `LABSKY_FLUSH_MS` | `1000` | How often pending changes go out to browsers as a live update, in ms (a page load or new stream also sends them). |
| `LABSKY_WEB_DIST` | bundled | Path to the built web app. Only needed for development setups. |
| `PROMETHEUS_URL` | unset | Prometheus base URL (e.g. `http://prometheus:9090`). Enables the Prometheus source. Behind basic auth: `http://user:pass@prometheus:9090` (percent-encode special characters). |
| `LABSKY_PROMETHEUS_INTERVAL` | `15000` | Prometheus poll interval in ms. |
| `LABSKY_PROMETHEUS_HOST_LABEL` | `host` | A label (added in your scrape config) naming the machine a target belongs to. Without it, node_exporter's `nodename` is used. |
| `LABSKY_PROMETHEUS_CLIENT_NAMES` | off | `1` shows UniFi client names instead of vendor + MAC tail. Off by default because the wall may be public. |
| `LABSKY_PROMETHEUS_MAX_CLIENTS` | `40` | How many of the busiest network clients are drawn (all are still counted). |
| `LABSKY_PROMETHEUS_RATE_WINDOW` | `15s` | Window for CPU, traffic and DNS rates (Pi-hole's query rate always uses `[5m]`), as a Prometheus duration (`h`, `m`, `s`, `ms`). Widen it if you scrape slower than every 5 s, e.g. `1m` for a 15 s scrape. See [Rate window](docs/prometheus.md#rate-window). |
| `LABSKY_PROMETHEUS_QUERIES` or `LABSKY_PROMETHEUS_QUERIES_FILE` | unset | Your own PromQL, turned into bodies: a JSON array of rules, inline or in a file. Needs `PROMETHEUS_URL`. See [Custom queries](docs/prometheus.md#custom-queries). |
| `LABSKY_PROMETHEUS_QUERIES_INTERVAL` | `LABSKY_PROMETHEUS_INTERVAL` | Poll interval for the custom queries, in ms. |
| `SCRUTINY_URL` | unset | Scrutiny base URL (e.g. `http://scrutiny:8080`). Enables drive health; no auth needed. |
| `SCRUTINY_HOST` | unset | Host name the drives belong to when the Scrutiny collector sends no `--host-id`. Set it, or those drives float free instead of joining their host's asteroid belt. |
| `LABSKY_SCRUTINY_INTERVAL` | `60000` | Scrutiny poll interval in ms. |
| `TAUTULLI_URL`, `TAUTULLI_API_KEY` | unset | Tautulli base URL and API key (Settings > Web Interface). Both enable Plex stream counts and stream start/stop lines. |
| `TAUTULLI_SHOW_TITLES` | off | `1` adds titles and the viewer's name to stream lines. Off by default because the wall may be public. |
| `TAUTULLI_CONTAINER` | unset | Name of the Plex container in Docker when it is not `plex` (e.g. `binhex-plex`). Without it the stream rings sit on a separate floating "plex" body instead of your Plex container. |
| `TAUTULLI_HOST` | unset | Host name Plex runs on, as your other sources report it. Makes Plex orbit that host and lets hardware transcodes beam to it. |
| `LABSKY_TAUTULLI_INTERVAL` | `15000` | Tautulli poll interval in ms. |
| `SABNZBD_URL`, `SABNZBD_API_KEY` | unset | SABnzbd base URL and API key. Both enable download speed, queue and "download finished" lines. |
| `SABNZBD_SHOW_NAMES` | off | `1` adds download names to the lines. |
| `LABSKY_SABNZBD_INTERVAL` | `10000` | SABnzbd poll interval in ms. |
| `KOMODO_URL`, `KOMODO_API_KEY`, `KOMODO_API_SECRET`, `LABSKY_KOMODO_HOSTS` | unset | Komodo core URL and an API key pair; `LABSKY_KOMODO_HOSTS=Local=my-host` maps a Komodo server name to the host other sources report. Read-only: stack/server state, deploys, "update available". |
| `LABSKY_GITHUB_REPOS`, `LABSKY_GITHUB_TOKEN`, `LABSKY_GITHUB_SHOW_PRIVATE` | unset / unset / off | `owner/repo,owner/repo` to watch (CI runs, PRs, releases). The token is optional: public repos work without one (60 requests/hour, ETag-cached), a token is needed for private repos. For private repos, branch, tag, workflow and PR-title text is hidden from the terminal; `LABSKY_GITHUB_SHOW_PRIVATE=1` shows it. |
| `UNRAID_URL`, `UNRAID_API_KEY` | unset | Unraid GraphQL API (Viewer-role key): array, parity and cache drives as asteroids, VMs as stacks, parity-check and array lines. |
| `RADARR_URL`, `SONARR_URL`, `PROWLARR_URL`, `BAZARR_URL`, `SEERR_URL` + the matching `*_API_KEY` | unset | Each app turns on when both its URL and key are set: queue, missing items, indexer health, new requests. `ARR_SHOW_TITLES=1` adds titles and requester names. |
| `OLLAMA_URL`, `HONCHO_URL`, `CLOUDFLARED_METRICS_URL` | unset | Keyless probes: Ollama's loaded models, Honcho's health, the Cloudflare tunnel's up state and request rate (tunnel routes are never read). |
| `WIREGUARD_URL` + (`WIREGUARD_USER`, `WIREGUARD_PASSWORD`) or `WIREGUARD_API_KEY` | unset | wg-easy v15: peers connected and transfer. Basic auth user/password, or the Bearer password of its metrics endpoint (Admin > General > Metrics). `WIREGUARD_SHOW_NAMES=1` shows peer names. |
| `SCRYPTED_URL`, `SCRYPTED_USER`/`SCRYPTED_PASSWORD` or `SCRYPTED_TOKEN` | unset | Scrypted liveness and login health only (its device API is an RPC socket). Post motion lines yourself via the events API. |
| `SCRYPTED_CERT_SHA256`, `SCRYPTED_CA_FILE` | unset | Check Scrypted's HTTPS certificate before the login is sent. Unset, any certificate is accepted (Scrypted's own is self-signed), so a device on your LAN posing as Scrypted could collect the password. See [Scrypted's certificate](#scrypteds-certificate). |
| `SUBGEN_URL` | unset | subgen liveness and version only (it has no job API). |
| `HASS_URL`, `HASS_TOKEN` | unset | Home Assistant long-lived token: summary metrics (people home, lights on, open doors, power) and state-change lines. |
| `LABSKY_HA_ENTITIES`, `LABSKY_HA_SHOW_NAMES` | unset | Every entity state change becomes an activity line (numeric sensors only on a real move, 5 min apart; at most 8 lines per poll). Optional allowlist (`light.*,binary_sensor.front_door`) that draws those entities as bodies; names are generic unless show-names is on, and so are text states (a location or address sensor shows `text`; a bare numeric string (zip code, lat/lon, phone) is hidden too, unless Home Assistant marks it a measurement via device_class, unit or state_class and its id does not name a location; on/off, enum and timestamp sensors stay visible). |
| `VAULT_DIR`, `VAULT_FOLDERS` | unset | Markdown vault link graph. Both required: `VAULT_FOLDERS` is a comma list of top-level folders to read (nothing else is touched). Notes become moons, `[[wikilinks]]` become links. Only file names are shown, never contents. Mount the vault read-only. One missing folder is ignored; if none exists the source shows as failed. |
| `VAULT_EXCLUDE` | finance, health, career, travel, messages, job hunt, private... | Case-insensitive regex; matching note paths (and links to them) are dropped. An accented letter also matches its other Unicode spelling (macOS stores `é` as `e` plus an accent). An exemption such as `(?!Café/)` only shows a folder spelled the way you typed it. `VAULT_MAX_NOTES` (120) and `VAULT_MAX_EDGES` (140) cap the graph. |
| `SCRYPTED_SHOW_NAMES`, `SUBGEN_SHOW_NAMES` | off | `1` adds device or file names to those sources' lines. |
| `LABSKY_<SOURCE>_INTERVAL` | per source | Every source has its own poll interval in ms: `DOCKER`, `PROMETHEUS`, `SCRUTINY`, `TAUTULLI`, `SABNZBD`, `UNRAID`, `ARR`, `SERVICES`, `KOMODO`, `GITHUB`, `WIREGUARD`, `SCRYPTED`, `SUBGEN`, `HA`, `VAULT`. |
| `TZ` | system | Time zone for the clock and timestamps. |
| `LABSKY_AGENTS` | unset | AI agents / automations to draw, as `<name>@<parent>,...`, e.g. `jarvis@~atlas,ci@host:build`. Each becomes body `agent:<name>`; see [docs/events-api.md](docs/events-api.md#agents). |

### Scrypted's certificate

Pin the certificate your Scrypted uses. Run this on the Scrypted machine itself, so nothing can sit in between
(10443 is Scrypted's default HTTPS port):

```sh
openssl s_client -connect localhost:10443 </dev/null 2>/dev/null | openssl x509 -noout -fingerprint -sha256
```

Set `SCRYPTED_CERT_SHA256` to the result (with or without the colons). If Scrypted gets a new certificate, the source
fails with "certificate does not match" until you update the value.

If you gave Scrypted a certificate from your own CA, set `SCRYPTED_CA_FILE` to the CA's PEM file instead (mount it into
the container). Only that CA is trusted, and the host name or IP in `SCRYPTED_URL` must be in the certificate. With both
set, both must hold. With either set, a bad value, an unreadable file or an `http://` URL fails the source; labsky never
falls back to an unchecked login. The checked connection is always direct: it does not use an `HTTPS_PROXY`.

## Wall safety

labsky is built for a screen people walk past, and the snapshot is readable by anyone who can reach the port. Names
and titles that identify people stay off the wall unless you opt in. Every switch below is read in
`apps/server/src/config.ts`; all are off or unset by default, and `1`, `true`, `yes` or `on` turns a switch on.

| Variable | Default | When on (or set) |
|---|---|---|
| `LABSKY_PROMETHEUS_CLIENT_NAMES` | off | Shows UniFi client names and uses the raw MAC in client ids/keys. Off, clients are labelled vendor + MAC tail and ids/keys carry an unsalted 10-hex sha256 hash of the MAC. The hash only obscures; it is not a privacy guarantee. |
| `TAUTULLI_SHOW_TITLES` | off | Adds titles and viewer names to Plex stream lines and labels. |
| `ARR_SHOW_TITLES` | off | Adds titles and requester names to Radarr, Sonarr, Bazarr and Seerr lines. |
| `SABNZBD_SHOW_NAMES` | off | Adds download names to lines. |
| `WIREGUARD_SHOW_NAMES` | off | Shows WireGuard peer names. |
| `SCRYPTED_SHOW_NAMES` | off | Adds device names to lines. |
| `SUBGEN_SHOW_NAMES` | off | Adds file names to lines. |
| `LABSKY_HA_SHOW_NAMES` | off | Uses Home Assistant `friendly_name` (and automation names) instead of generic labels. |
| `LABSKY_HA_ENTITIES` | empty | Allowlist of entity ids or `domain.*` globs drawn as bodies. Empty means none are drawn. |
| `LABSKY_EVENT_TOKEN` | unset | Unset means `POST /api/events` does not exist. Set it only if you need the events API, with a long random value. |

Not a privacy switch: the wall still shows host, container and stack names. Keep it on your LAN or behind auth
(see [Security](#security)).

## How the cosmos maps

Every source reports entities of a few kinds. Each kind becomes one kind of body:

| Kind | Body |
|---|---|
| core | the sun at the centre; WAN traffic drives a particle stream |
| host | a spiral galaxy around the core; CPU drives its brightness and pulse |
| stack | a planet orbiting its host; size from memory, orbit speed from activity |
| service | a moon orbiting its stack (or its host) |
| device | a satellite of the core; network clients swarm around it |
| disk | the asteroid belt of its host, coloured by health |
| agent | a bright ringed body; its events fire beams at what they touch |
| probe | a small beacon near its parent or the core |

Status colours: healthy bodies use their category colour, warnings flare amber, critical flares red and pulls the
camera over, down is dim grey. Positions are seeded by entity id, so the sky looks the same after a reload.

A DNS server that reports `qps` and a `blocked` share (Technitium, Pi-hole, or any source that sets both metrics)
throws off sparks as it answers, and its blocked queries fall from the internet as a meteor shower that burns up
before reaching it: the busier the ad-blocker, the heavier the shower.

A body that an agent has touched keeps a warm ember (its galaxy warms a little too) that halves every ~2 h, so a single
touch lingers for hours; it is saved in the browser so it survives a reload. A `?replay=` neither uses nor changes that
saved copy: each pass starts cold and glows only with the work it replays. `?afterglow=<hours>` sets the half-life;
`0` turns it off.

An agent event that carries a `tool` class (`read`, `write`, `shell`, `net`, `agent` or `other`, the kind of call and never
its content) sends a small pulse along its beam, sky blue / magenta / teal / lime / white / pale ice by class; a
short-lived subagent splits off its parent agent body as a small moon and rejoins when it reports back. Events
without `tool` look exactly as before.
When an agent finishes a run of tool calls (events tagged with a tool class: read, write, shell, net, agent, other),
the sequence freezes into a small constellation that orbits the agent for about three minutes, then fades: one dot per
call, coloured by class, joined in order. Repeating a class clusters the dots and changing class branches out, so a
long varied run spreads wide and a short one stays a knot. Only the class is ever drawn, never what the call did.
`?constellation=<minutes>` sets the fade; `0` turns it off.

## Feed it more

### Adapters

Sources are adapters in `apps/server/src/adapters/`. Available now:

- **Docker**: the host, a stack per compose project, a service per container, live container events. A container that
  is created and started is "recreated" and a pulled image is "pulled": both fly in as golden deploy comets. Three
  failures in ten minutes is a restart loop (critical: a supernova)
- **Prometheus**: auto-detects node_exporter (hosts), cAdvisor (container metrics), NVIDIA GPU exporter, UniFi Poller
  (gateway, switches, APs, client swarm, WAN throughput), blackbox probes and DNS servers (Technitium, Pi-hole).
  See [docs/prometheus.md](docs/prometheus.md)
- **Prometheus custom queries**: any PromQL you write becomes bodies, with thresholds that flare and log. The way to
  add a UPS, a smart meter or an app's own `/metrics`. See [Custom queries](docs/prometheus.md#custom-queries)
- **Scrutiny**: drive SMART health, temperature and age in each host's asteroid belt
- **Unraid**: array, parity and cache drives, VMs, parity checks; Unraid's own notifications as lines (an ALERT is a
  supernova); the mover (start, finish, and a flow beam from the cache drives to the array drives while it runs);
  shares filling up (90% warns, 95% is critical); an array that stops or goes into a bad state is critical
- **Tautulli**: Plex stream count and bandwidth on the Plex body, plus one beacon per stream (direct play, direct
  stream or transcode), remote viewers arriving through the gateway, hardware transcodes beaming to the GPU host, start,
  stop, pause, buffering and transcode-switch lines, "new on Plex" lines and plays today
- **SABnzbd**: download speed and queue, "download finished" lines
- **Radarr, Sonarr, Prowlarr, Bazarr, Seerr**: queues, missing items, indexer health, requests
- **Komodo**: stack and server state, "update available", and every deploy as a golden comet from Komodo to the stack
  (a failed deploy is a supernova), plus procedure runs such as backups and cleanups. A failed alerts request keeps the
  last open alerts for up to an hour, so an alerting server does not read ok in the meantime
- **GitHub**: CI runs, PRs and releases for the repos you list. Failed requests keep the last answer for up to an hour;
  after that (or with no answer yet) CI or PRs read as unknown, not none
- **Home Assistant**: summary metrics and, from an allowlist, individual entities
- **WireGuard (wg-easy)**: peers connected and transfer
- **Scrypted, subgen, Ollama, Honcho, cloudflared**: liveness and the little each one exposes
- **Agents** (`LABSKY_AGENTS`): bodies for AI agents and automations that post events
- **Demo** (`DEMO=1`)

The same thing seen by several sources is drawn once: the Plex container, Tautulli's Plex and node_exporter's view of
the host merge into single bodies (see "Merging" in [docs/adapters.md](docs/adapters.md)).

Planned:

| Adapter | Adds |
|---|---|
| Proxmox VE | nodes, VMs, LXCs, storage |
| Uptime Kuma | probes and outages |

Writing one is a single file and a test: see [docs/adapters.md](docs/adapters.md).

### Events API

Anything that can make an HTTP request can put a line in the terminal: a cron job, a CI pipeline, a backup script,
an AI agent. With a `target`, the line also fires a beam at that body. Set `LABSKY_EVENT_TOKEN` to turn it on:

```sh
curl -fsS -X POST http://labsky.local:8080/api/events \
  -H "Authorization: Bearer $LABSKY_EVENT_TOKEN" \
  -H 'Content-Type: application/json' \
  -d '{"text": "nightly backup finished (42 GB)", "source": "cron", "level": "info"}'
```

Full contract and more examples (Python, Home Assistant, GitHub Actions): [docs/events-api.md](docs/events-api.md).

Ready-made feeders:

- [`integrations/hermes/labsky-feed`](integrations/hermes/labsky-feed): a [Hermes Agent](https://hermes-agent.nousresearch.com)
  plugin that shows what an AI agent is *doing* (a line per tool call, a beam to the service it touched) without
  showing what it is working on.
- Cron outcomes: post one `warn` line when a job fails and one `info` line when it recovers, from the job's wrapper
  script or a small watcher that reads your scheduler's run log. Names only, never error text.

### Short-lived agents and showtime

`POST /api/agents` gives an agent (a subagent, a CI job) a body that fades out by itself, so a swarm of workers can
appear, hand work to each other with beams, and disappear. See
[docs/events-api.md](docs/events-api.md#short-lived-agents).

An agent can also report a `state` (`working`, or `waiting` for a human): a waiting agent turns amber and breathes, so a
stuck approval is visible across the room. See [Agent state](docs/events-api.md#agent-state).

`POST /api/showtime` lays a scripted, **clearly synthetic** busy-ness over your real lab for a few minutes, for
screenshots and screen recordings. It is off unless the event token is set, it lists itself in the sources, it never
fakes temperatures, and it ends by itself. See [docs/showtime.md](docs/showtime.md).

## On your phone

labsky ships a web app manifest and icons, so "Add to Home Screen" (iOS Safari) or "Install app" (Chrome on Android)
gives a full-screen labsky with no browser bar. It is the same live page; there is no offline mode.

## Kiosk tips

- Run Chromium full screen with no browser UI:
  `chromium --kiosk --noerrdialogs --disable-infobars --check-for-update-interval=31536000 http://labsky.local:8080`
- URL parameters:
  - `?view=2d` looks straight down and stops the slow orbit, so the sky reads like a map. Bodies, links, effects and
    spotlights are the same; the default is the 3D view.
  - `?quality=low` or `?quality=high` overrides the automatic quality level (`low` for weak integrated GPUs).
  - `?fps=30` caps the frame rate, which halves GPU load and heat on small machines. To set it for every screen at once, use `LABSKY_FPS=30` in the compose file (the page picks it up on its next load).
  - `?debug=fps` shows the frame-rate chip in the header; `?debug` or `?debug=verbose` adds frame-time percentiles, hitches, tier, draw calls and the GPU name; `?debug=off` hides an overlay set by `LABSKY_DEBUG`. It works with `?fps=` caps: the readout shows the cap and the rate actually achieved.
  - `?boot=0` skips the "systems online" intro on this screen (`LABSKY_BOOT=0` skips it everywhere).
  - `?scene=0` turns the 3D scene off and shows only the HUD and terminal.
- Parameters combine: `http://labsky.local:8080/?quality=low&fps=30`.
- Any screen shape works (portrait half-screens included), and the layout follows live resizes.
- When nobody has the page open, labsky polls its sources less often (`LABSKY_IDLE_FACTOR`). In that time
  short-lived changes can be missed, activity lines can be late or left out, and `/api/snapshot` and the recorded
  history (`?replay`) are coarser. Only an open live page counts, not a script reading `/api/snapshot` or a replay. Set
  it to `1` to poll at full speed around the clock.
- A source that keeps failing is retried less and less often (doubling, up to 5 minutes, or its own interval if longer;
  times `LABSKY_IDLE_FACTOR` while nobody watches). Opening the page then polls every source straight away,
  except one that answered within its own interval, or a failing one that an earlier page load already retried.

## Development

Requires Node 24 or newer. The server is TypeScript that Node runs directly; there is no server build step.

```sh
npm ci
npm run demo                   # server with the synthetic lab on :8080
npm run dev -w @labsky/web     # in a second terminal: Vite dev server with hot reload
```

Checks (the same ones CI runs):

```sh
npm run lint        # Biome
npx biome format .  # formatting check (`npm run format` to fix)
npm run typecheck   # tsc, type-check only
npm test            # node:test
npm run build       # web bundle -> apps/web/dist
npm run size        # gzip budget: entry chunk < 30 KB, all JS+CSS < 250 KB
npm run smoke       # boots the built server and checks assets and the event stream
```

`AGENTS.md` has the conventions and the server/web contract.

## Security

- **Read-only by design.** labsky has no actions that change anything in your lab.
- **No authentication on the read side.** Anyone who can reach the port sees the dashboard and the full snapshot
  (`/api/snapshot`): names of your hosts, containers and their metrics. Keep it on your LAN or behind your reverse
  proxy's auth. Do not expose it to the internet.
- **DNS rebinding.** A website can point its own domain at labsky's LAN address and then read the dashboard from your
  browser. To prevent that, set `LABSKY_ALLOWED_HOSTS` to the names you use (off by default). List every one: the name
  in the address bar, the name your reverse proxy sends as `Host`, and names that scripts and other containers use
  (e.g. `labsky` for `http://labsky:8080`).
- **Limits on the read side.** At most 64 pages can be live at once. When that is full, a new address takes a slot from
  the address holding the most, so one device cannot lock the wall out by opening them all. `/api/history` is rate
  limited per address. This tells clients apart by IP address only: viewers behind the same reverse proxy or NAT count
  as one, and a device that takes many addresses can still use up the slots.
- **Events API is off by default.** It only exists when `LABSKY_EVENT_TOKEN` is set. Use a long random token
  (`openssl rand -hex 32`); events can only add terminal lines and beams, never change anything.
- **Docker access.** Prefer the socket proxy with only `CONTAINERS`, `INFO` and `EVENTS` enabled and `POST=0`.
  A directly mounted socket is root-equivalent, read-only mount or not.
- The image runs as the unprivileged `node` user.

## License

[MIT](LICENSE)
