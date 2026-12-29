import type { Display } from '@labsky/model';
import { existsSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

const env = process.env;
const flag = (v: string | undefined) => v !== undefined && /^(1|true|yes|on)$/i.test(v);

/**
 * A finite number >= `min`, else `def`. Number('abc') is NaN and setTimeout(NaN) fires every ~1 ms, so one typo in a
 * compose file would hammer the lab (and the CPU); zero/negative intervals do the same.
 */
export function num(v: string | undefined, def: number, min = 0): number {
  if (v === undefined || v.trim() === '') return def;
  const n = Number(v);
  return Number.isFinite(n) && n >= min ? n : def;
}
const ms = (v: string | undefined, def: number) => num(v, def, 100);

const dockerHost = env.DOCKER_HOST ?? '';
const dockerSocket = dockerHost.startsWith('unix://')
  ? dockerHost.slice(7)
  : (env.DOCKER_SOCKET ?? '/var/run/docker.sock');

function validTz(tz: string | undefined): string {
  try {
    return new Intl.DateTimeFormat('en-US', { timeZone: tz || undefined }).resolvedOptions().timeZone;
  } catch {
    return Intl.DateTimeFormat().resolvedOptions().timeZone;
  }
}

/** Render defaults sent to the page (see `Display` in the model). Invalid values are dropped, not guessed at. */
export function parseDisplay(e: Record<string, string | undefined>): Display {
  const out: Display = {};
  const fps = Number(e.LABSKY_FPS);
  if (Number.isFinite(fps) && fps >= 10) out.fps = Math.min(240, Math.round(fps));
  const q = (e.LABSKY_QUALITY_TIER ?? '').trim().toLowerCase();
  if (/^([0-4]|auto)$/.test(q)) out.q = q;
  const qmax = (e.LABSKY_QUALITY_MAX ?? '').trim();
  if (/^[0-4]$/.test(qmax)) out.qmax = qmax;
  const debug = (e.LABSKY_DEBUG ?? '').trim().toLowerCase();
  if (debug === 'fps' || debug === 'verbose') out.debug = debug;
  if (/^(0|off|false|no)$/.test((e.LABSKY_BOOT ?? '').trim().toLowerCase())) out.boot = false;
  return out;
}

function readOptional(path: string | undefined): string {
  if (!path) return '';
  try {
    return readFileSync(path, 'utf8');
  } catch (err) {
    console.warn(`labsky: LABSKY_PROMETHEUS_QUERIES_FILE: cannot read ${path}: ${(err as Error).message}`);
    return '';
  }
}

/**
 * A Prometheus duration (`1m`, `1m30s`), else 15s with a warning. It is pasted into PromQL, so nothing else may pass; a
 * zero or overflowing one would make Prometheus reject every rate query. Days and up are no use as a rate window.
 */
function rateWindow(v: string | undefined): string {
  const s = (v ?? '').trim();
  if (/^(?=.*[1-9])(\d{1,6}h)?(\d{1,6}m)?(\d{1,6}s)?(\d{1,6}ms)?$/.test(s)) return s;
  if (s)
    console.warn(`labsky: LABSKY_PROMETHEUS_RATE_WINDOW: ignoring "${s.slice(0, 60)}" (expected e.g. 1m), using 15s`);
  return '15s';
}

export const config = {
  port: num(env.PORT, 8080, 0),
  host: env.LISTEN_HOST ?? '0.0.0.0',
  /** Comma list of host names the Host header may name (see hosts.ts). Unset or blank: not checked. */
  allowedHosts: env.LABSKY_ALLOWED_HOSTS ?? '',
  site: env.LABSKY_SITE_NAME ?? 'homelab',
  /** Display time zone: TZ if it is a valid IANA name, else the process's own. */
  tz: validTz(env.TZ),
  display: parseDisplay(env),
  demo: flag(env.DEMO),
  /** POST /api/events is off unless a token is set. */
  eventToken: env.LABSKY_EVENT_TOKEN ?? '',
  /** Polls slow down by this factor while nobody is watching. */
  idleFactor: num(env.LABSKY_IDLE_FACTOR, 10, 1),
  /** Seeded history older than this never reaches the log. */
  eventMaxAgeHours: num(env.LABSKY_EVENT_MAX_AGE_HOURS, 24, 0) || 24, // negative/NaN/0 -> 24 (a negative age drops every event)
  flushMs: num(env.LABSKY_FLUSH_MS, 1000, 50),
  /** Timelapse history (GET /api/history, ?replay=): a bounded ring of compact frames. */
  history: {
    hours: num(env.LABSKY_HISTORY_HOURS, 24, 0), // 0 turns history off
    maxBytes: Math.round(num(env.LABSKY_HISTORY_MAX_MB, 48, 0.1) * 1024 * 1024), // hard cap, whatever the hours say
    sampleMs: num(env.LABSKY_HISTORY_SAMPLE_S, 30, 1) * 1000,
    dir: env.LABSKY_HISTORY_DIR ?? '', // set: the ring is saved there on shutdown and every 10 min, and reloaded at start
  },
  webDist: env.LABSKY_WEB_DIST ?? fileURLToPath(new URL('../../web/dist', import.meta.url)),
  docker: {
    // tcp://host:2375 (e.g. a docker-socket-proxy) or a unix socket. LABSKY_DOCKER=0 turns it off.
    url: /^(tcp|https?):\/\//.test(dockerHost) ? dockerHost.replace(/^tcp:/, 'http:') : '',
    socket: dockerSocket,
    enabled: env.LABSKY_DOCKER !== '0' && (/^(tcp|https?):\/\//.test(dockerHost) || existsSync(dockerSocket)),
    intervalMs: ms(env.LABSKY_DOCKER_INTERVAL, 10000),
  },
  prometheus: {
    url: env.PROMETHEUS_URL ?? '',
    intervalMs: ms(env.LABSKY_PROMETHEUS_INTERVAL, 15000),
    hostLabel: env.LABSKY_PROMETHEUS_HOST_LABEL,
    clientNames: flag(env.LABSKY_PROMETHEUS_CLIENT_NAMES), // off: the wall never shows client hostnames
    maxClients: num(env.LABSKY_PROMETHEUS_MAX_CLIENTS, 40, 0),
    rateWindow: rateWindow(env.LABSKY_PROMETHEUS_RATE_WINDOW),
  },
  /** Custom PromQL rules (JSON array) for PROMETHEUS_URL: inline, or from a file (a file is easier to edit in a compose bind mount). */
  prometheusQueries: {
    json: env.LABSKY_PROMETHEUS_QUERIES ?? readOptional(env.LABSKY_PROMETHEUS_QUERIES_FILE),
    intervalMs: ms(env.LABSKY_PROMETHEUS_QUERIES_INTERVAL ?? env.LABSKY_PROMETHEUS_INTERVAL, 15000),
  },
  scrutiny: {
    url: env.SCRUTINY_URL ?? '',
    // Drives whose collector sent no --host-id orbit this host (matched by `host:<name>` key); empty = free-floating.
    host: env.SCRUTINY_HOST ?? '',
    intervalMs: ms(env.LABSKY_SCRUTINY_INTERVAL, 60000),
  },
  tautulli: {
    url: env.TAUTULLI_URL ?? '',
    apiKey: env.TAUTULLI_API_KEY ?? '',
    showTitles: flag(env.TAUTULLI_SHOW_TITLES), // off: the wall never shows what people watch
    container: env.TAUTULLI_CONTAINER ?? '', // the Plex container's name in Docker when it is not `plex` (e.g. binhex-plex)
    host: env.TAUTULLI_HOST ?? '', // the host Plex runs on: orbit parent, and where hardware-transcode beams land
    intervalMs: ms(env.LABSKY_TAUTULLI_INTERVAL, 15000),
  },
  sabnzbd: {
    url: env.SABNZBD_URL ?? '',
    apiKey: env.SABNZBD_API_KEY ?? '',
    showNames: flag(env.SABNZBD_SHOW_NAMES),
    intervalMs: ms(env.LABSKY_SABNZBD_INTERVAL, 10000),
  },
  unraid: {
    url: env.UNRAID_URL ?? '', // e.g. http://192.168.1.10 ; GraphQL at /graphql, Viewer-role key
    apiKey: env.UNRAID_API_KEY ?? '',
    intervalMs: ms(env.LABSKY_UNRAID_INTERVAL, 30000),
  },
  /** *arr family + Seerr. Each app is enabled by its own URL+key pair. */
  arr: {
    radarr: { url: env.RADARR_URL ?? '', apiKey: env.RADARR_API_KEY ?? '' },
    sonarr: { url: env.SONARR_URL ?? '', apiKey: env.SONARR_API_KEY ?? '' },
    prowlarr: { url: env.PROWLARR_URL ?? '', apiKey: env.PROWLARR_API_KEY ?? '' },
    bazarr: { url: env.BAZARR_URL ?? '', apiKey: env.BAZARR_API_KEY ?? '' },
    seerr: { url: env.SEERR_URL ?? '', apiKey: env.SEERR_API_KEY ?? '' },
    showTitles: flag(env.ARR_SHOW_TITLES), // off: titles and requester names never reach the wall
    intervalMs: ms(env.LABSKY_ARR_INTERVAL, 20000),
  },
  /** Keyless/local service probes: Ollama (/api/ps), Honcho (health), cloudflared (/metrics). */
  services: {
    ollamaUrl: env.OLLAMA_URL ?? '',
    honchoUrl: env.HONCHO_URL ?? '',
    cloudflaredMetricsUrl: env.CLOUDFLARED_METRICS_URL ?? '',
    intervalMs: ms(env.LABSKY_SERVICES_INTERVAL, 20000),
  },
  /** Komodo (the deploy tool): stack/server state and update/deploy events. Key + secret = an API key pair. */
  komodo: {
    url: env.KOMODO_URL ?? '',
    apiKey: env.KOMODO_API_KEY ?? '',
    apiSecret: env.KOMODO_API_SECRET ?? '',
    /** `KomodoName=host,...`: which real host a Komodo server name is (e.g. Komodo's default "Local"). */ hosts:
      env.LABSKY_KOMODO_HOSTS ?? '',
    intervalMs: ms(env.LABSKY_KOMODO_INTERVAL, 15000),
  },
  /** GitHub repos to watch: CI runs, PRs, releases. `owner/repo,owner/repo`. Token optional (needed for private repos, raises rate limit). */
  github: {
    repos: env.LABSKY_GITHUB_REPOS ?? '',
    token: env.LABSKY_GITHUB_TOKEN ?? '',
    /** off: branch, tag, workflow and PR text from private repos never reaches the wall */
    showPrivate: flag(env.LABSKY_GITHUB_SHOW_PRIVATE),
    intervalMs: ms(env.LABSKY_GITHUB_INTERVAL, 120000),
  },
  /** wg-easy (WireGuard): peers and transfer. Auth is whatever wg-easy needs (basic user+password, or an API key). */
  wireguard: {
    url: env.WIREGUARD_URL ?? '',
    user: env.WIREGUARD_USER ?? '',
    password: env.WIREGUARD_PASSWORD ?? '',
    apiKey: env.WIREGUARD_API_KEY ?? '',
    showNames: flag(env.WIREGUARD_SHOW_NAMES),
    intervalMs: ms(env.LABSKY_WIREGUARD_INTERVAL, 10000),
  },
  /** Scrypted (cameras/NVR): device state and motion/doorbell events. */
  scrypted: {
    url: env.SCRYPTED_URL ?? '',
    user: env.SCRYPTED_USER ?? '',
    password: env.SCRYPTED_PASSWORD ?? '',
    token: env.SCRYPTED_TOKEN ?? '',
    /** Opt-in certificate checks, made before the password is sent. Unset: any certificate is accepted. */
    certSha256: env.SCRYPTED_CERT_SHA256 ?? '',
    caFile: env.SCRYPTED_CA_FILE ?? '',
    showNames: flag(env.SCRYPTED_SHOW_NAMES),
    intervalMs: ms(env.LABSKY_SCRYPTED_INTERVAL, 10000),
  },
  /** Vault (markdown notes): a link graph of note names, never contents. */
  vault: {
    dir: env.VAULT_DIR ?? '',
    folders: env.VAULT_FOLDERS ?? '',
    exclude:
      env.VAULT_EXCLUDE ??
      'financ|bank|tax|health|invest|crypto|career|interview|travel|garmin|private|secret|password|medical|salary|journal|imessage|imsg|message|marathon|entry-level|job|resume|android',
    // Through num()/ms() like every other source: Number('abc') is NaN, and slice(0, NaN) would hide every note.
    maxNotes: num(env.VAULT_MAX_NOTES, 120),
    maxEdges: num(env.VAULT_MAX_EDGES, 140),
    intervalMs: ms(env.LABSKY_VAULT_INTERVAL, 60000),
  },
  /** subgen (subtitle generation): job queue and completions. */
  subgen: {
    url: env.SUBGEN_URL ?? '',
    showNames: flag(env.SUBGEN_SHOW_NAMES),
    intervalMs: ms(env.LABSKY_SUBGEN_INTERVAL, 10000),
  },
  /** Home Assistant: summary + an optional entity allowlist (comma list of entity ids or domain.* globs). */
  homeassistant: {
    url: env.HASS_URL ?? '',
    token: env.HASS_TOKEN ?? '',
    entities: env.LABSKY_HA_ENTITIES ?? '',
    showNames: flag(env.LABSKY_HA_SHOW_NAMES),
    intervalMs: ms(env.LABSKY_HA_INTERVAL, 10000),
  },
  /** `<name>@<parent ref>,...` -> agent bodies (see docs/events-api.md). */
  agents: env.LABSKY_AGENTS ?? '',
};

export type Config = typeof config;
