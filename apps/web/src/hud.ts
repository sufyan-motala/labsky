// Plain-DOM HUD: top bar counts, source strip, activity terminal and the spotlight card.
// Every update writes only what changed; nothing here reads layout, so it never forces reflow.
import type { Entity, LabEvent } from '@labsky/model';
import type { Store } from './state.ts';

const $ = (id: string) => document.getElementById(id) as HTMLElement;
const MAX_LINES = 40;

/** Downloads and disk rates are bytes per second, always with an explicit "/s". Network throughput is bits (fmtBitRate). */
export function fmtRate(bytesPerSec: number): string {
  return fmtBytes(bytesPerSec) + '/s';
}

/** Network throughput (WAN, links) in bits per second with decimal prefixes, as routers and Grafana print it: 1_250_000 B/s -> "10 Mb/s". */
export function fmtBitRate(bytesPerSec: number, short = false): string {
  const u = ['b', 'kb', 'Mb', 'Gb', 'Tb'];
  let n = bytesPerSec * 8;
  let i = 0;
  while (n >= 1000 && i < u.length - 1) {
    n /= 1000;
    i++;
  }
  return (n >= (short ? 10 : 100) || i === 0 ? n.toFixed(0) : n.toFixed(1)) + ' ' + u[i] + '/s';
}

/** `short` drops the decimal from 10 up (header: "11 KB/s" rather than "11.0 KB/s"). */
export function fmtBytes(b: number, short = false): string {
  const u = ['B', 'KB', 'MB', 'GB', 'TB', 'PB'];
  let i = 0;
  while (b >= 1024 && i < u.length - 1) {
    b /= 1024;
    i++;
  }
  return (b >= (short ? 10 : 100) || i === 0 ? b.toFixed(0) : b.toFixed(1)) + ' ' + u[i];
}

// Times are shown 12-hour in the SERVER's time zone (its TZ), so a wall kiosk with a stray browser zone still agrees.
let fmtSec: Intl.DateTimeFormat | null = null;
let fmtMin: Intl.DateTimeFormat | null = null;
let fmtZone: Intl.DateTimeFormat | null = null;
let fmtFor = '\0';
function formats(tz: string): void {
  if (tz === fmtFor) return;
  fmtFor = tz;
  const base = { timeZone: tz || undefined, hour12: true } as const;
  try {
    fmtSec = new Intl.DateTimeFormat('en-US', { ...base, hour: 'numeric', minute: '2-digit', second: '2-digit' });
    fmtMin = new Intl.DateTimeFormat('en-US', { ...base, hour: 'numeric', minute: '2-digit' });
    fmtZone = new Intl.DateTimeFormat('en-US', { timeZone: tz || undefined, timeZoneName: 'short' });
  } catch {
    formats(''); // unknown zone name: fall back to the browser's
  }
}
const hms = (t: number) => fmtSec!.format(t);
const hm = (t: number) => fmtMin!.format(t);
formats('');
const zoneAbbr = (t: number) => fmtZone!.formatToParts(t).find((p) => p.type === 'timeZoneName')?.value ?? 'local';

function line(l: Element, x1: number, y1: number, x2: number, y2: number): void {
  l.setAttribute('x1', x1.toFixed(1));
  l.setAttribute('y1', y1.toFixed(1));
  l.setAttribute('x2', x2.toFixed(1));
  l.setAttribute('y2', y2.toFixed(1));
}

function setText(el: HTMLElement, s: string): void {
  if (el.textContent !== s) el.textContent = s;
}

export function fmtWatts(w: number): string {
  return w >= 1000 ? (w / 1000).toFixed(w >= 10000 ? 0 : 1) + ' kW' : Math.round(w) + ' W';
}

function fmtDur(s: number): string {
  if (s >= 86400) return Math.floor(s / 86400) + 'd ' + Math.floor((s % 86400) / 3600) + 'h';
  if (s >= 3600) return Math.floor(s / 3600) + 'h ' + Math.floor((s % 3600) / 60) + 'm';
  return Math.floor(s / 60) + 'm';
}

/** Rectangles the scene must keep galaxy cores out of (CSS px, stage coordinates). */
export interface Layout {
  top: number; // bottom edge of the top bar + source strip
  term: { l: number; t: number; r: number; b: number };
  portrait: boolean;
}

const AGENT_ACTIVE_MS = 60_000;
/** Header stats dropped first (in this order) when the one-line stat row would overflow. */
const STAT_DROP = ['st-power', 'st-streams', 'st-dl', 'st-wan'];
/** Host rows in the vitals strip (sorted by name, so the strip never reshuffles). */
const MAX_VITALS = 4;
/** Label declutter: at most this often (ms); in between labels just follow their anchors. */
const DECLUTTER_MS = 250;
/** Label priority (lower wins a collision): the gateway's sun, then hosts, the agent, the internet gateway. */
const TAG_PRI: Record<string, number> = { core: 0, ag: 2, gw: 3 };
/** Nudge candidates as (dx in label widths, dy in label heights), tried in order; the last choice is tried first. */
const CAND = [0, 0, 0, 1.15, 0, -1.15, 0.62, 0.5, -0.62, 0.5, 0, 2.3];
const NC = CAND.length / 2;
const MAX_RECTS = 48;

/** A floating scene label: anchor from the scene every frame, placement from the (throttled) declutter pass. */
interface Tag {
  el: HTMLElement;
  pri: number;
  x: number; // anchor, CSS px: label is centred on x, top edge at y
  y: number;
  gap: number; // distance from the body to the anchor: an "above" placement jumps over the body
  want: boolean; // the scene wants it shown
  ok: boolean; // the declutter pass found it a free spot
  vis: boolean;
  w: number; // measured size (0 = measure at the next declutter pass)
  h: number;
  dx: number; // eased nudge
  dy: number;
  tx: number; // nudge target
  ty: number;
  pick: number;
  px: number; // last written position
  py: number;
}

type LogLine = HTMLDivElement & { ts: number };

export class Hud {
  private log = $('log');
  private card = $('card');
  private lead = $('lead');
  private leadL = $('lead-l');
  private leadU = $('lead-u');
  private leadC = $('lead-c');
  private leadO = $('lead-o');
  private leadD = $('lead-d');
  private term = { l: 0, t: 0, r: 0, b: 0 };
  /** Timestamps of agent actions (events whose actor is an agent), for the top-bar status. */
  private agentActs: number[] = [];
  private spotId: string | null = null;
  private cardOn = false;
  private lastX = -1;
  private lastY = -1;
  private lastR = -1;
  /** Most recent event per target, so the spotlight card can say *why* something is lit up. */
  private lastEvent = new Map<string, LabEvent>();
  private cardW = 300;
  private cardH = 160;

  private store: Store;
  /** Called when the HUD's own content changes the free area (e.g. the vitals strip grows); the scene re-reads layout(). */
  onLayout: (() => void) | null = null;
  private W = 1;
  private H = 1;
  private top = 0;
  private cardX = 0;
  private cardY = 0;
  private fitSig = '';
  private vitalsHtml = '';
  private vitalsRows = 0;

  constructor(store: Store) {
    this.store = store;
    const tick = () => {
      formats(this.store.tz);
      setText($('clock'), hm(Date.now()));
      setText($('clock-zone'), zoneAbbr(Date.now()));
      this.agentStatus();
    };
    tick();
    setInterval(tick, 5_000);
  }

  /** Layout reads, on resize / font-scale change / vitals row count change only. */
  layout(): Layout {
    // The log gets a whole number of lines, so the heading rule sits right on the oldest line (no half-line gap).
    const log = this.log;
    log.style.flex = '';
    log.style.height = '';
    const lh = parseFloat(getComputedStyle(log).lineHeight) || 20;
    const n = Math.max(2, Math.floor((log.clientHeight + 2) / lh));
    log.style.flex = 'none';
    log.style.height = (n * lh).toFixed(2) + 'px';
    const top = $('top').getBoundingClientRect();
    const t = $('term').getBoundingClientRect();
    // Portrait: the terminal's top padding is a transparent fade; the scene may use it down to the first row
    // (vitals strip, or the heading when there is none).
    const portrait = innerHeight >= innerWidth;
    const first = this.vitalsRows ? $('vitals') : ($('term').querySelector('h2') as HTMLElement);
    const h2 = portrait ? first.getBoundingClientRect().top - 10 : t.top;
    this.term = { l: t.left, t: Math.max(t.top, h2), r: t.right, b: t.bottom };
    this.W = innerWidth;
    this.H = innerHeight;
    this.top = top.bottom - 6;
    for (const g of this.tagList) g.w = 0; // font scale may have changed
    this.fitSig = '';
    this.fitStats();
    return {
      top: this.top,
      term: this.term,
      portrait,
    };
  }

  private tags = new Map<string, Tag>();
  /** Tags in priority order (kept sorted on insert, so the declutter pass never sorts). */
  private tagList: Tag[] = [];
  private rects = new Float32Array(MAX_RECTS * 4);
  private dcT = 0;
  /**
   * A floating label pinned to a scene point (the internet gateway, the agent, host galaxies), called every
   * frame. Unknown ids get an element created on first use. Writes only on change, allocates nothing.
   */
  tag(id: string, x: number, y: number, on: boolean, text?: string, gap = 0): void {
    let g = this.tags.get(id);
    if (!g) {
      let el = document.getElementById(id);
      if (!el) {
        if (!on) return;
        el = document.createElement('div');
        el.id = id;
        el.className = 'tag host';
        $('stage').append(el);
      }
      g = { el, pri: TAG_PRI[id] ?? 1, x, y, gap, want: false, ok: false, vis: false, w: 0, h: 0, dx: 0, dy: 0, tx: 0, ty: 0, pick: 0, px: -1e4, py: -1e4 };
      this.tags.set(id, g);
      let i = this.tagList.length;
      while (i > 0 && this.tagList[i - 1].pri > g.pri) i--;
      this.tagList.splice(i, 0, g);
    }
    if (text !== undefined && g.el.textContent !== text) {
      g.el.textContent = text;
      g.w = 0;
      this.dcT = 0; // new size: re-place on this frame, not up to DECLUTTER_MS later
    }
    g.x = x;
    g.y = y;
    g.gap = gap;
    g.want = on;
    const vis = on && g.ok;
    if (vis !== g.vis) {
      g.vis = vis;
      g.el.classList.toggle('on', vis);
    }
    if (!vis) return;
    g.dx += (g.tx - g.dx) * 0.18;
    g.dy += (g.ty - g.dy) * 0.18;
    const px = Math.round(x + g.dx);
    const py = Math.round(y + g.dy);
    if (px === g.px && py === g.py) return;
    g.px = px;
    g.py = py;
    g.el.style.transform = `translate3d(${px}px,${py}px,0) translateX(-50%)`;
  }

  /**
   * Screen-space label declutter, throttled to a few times a second (the scene calls it every frame). Labels are
   * placed in priority order; a label that would overlap one already placed (or the spotlight card, or leave the
   * sky between the top bar and the terminal) is nudged to the first free candidate spot, else hidden.
   */
  declutter(now: number): void {
    if (now - this.dcT < DECLUTTER_MS) return;
    this.dcT = now;
    const R = this.rects;
    let n = 0;
    if (this.cardOn) {
      R[0] = this.cardX - 8;
      R[1] = this.cardY - 8;
      R[2] = this.cardX + this.cardW + 8;
      R[3] = this.cardY + this.cardH + 8;
      n = 1;
    }
    // Landscape: the terminal box floats over the sky, so it is an obstacle too.
    const T = this.term;
    if (T.r > T.l && innerHeight < innerWidth) {
      const o = n * 4;
      R[o] = T.l;
      R[o + 1] = T.t;
      R[o + 2] = T.r;
      R[o + 3] = T.b;
      n++;
    }
    const minY = this.top + 4;
    const maxY = T.r > T.l && innerHeight >= innerWidth ? T.t + 6 : this.H - 6;
    for (const g of this.tagList) {
      if (!g.want) {
        g.ok = false;
        continue;
      }
      if (!g.w) {
        // One layout read per label text / font change, never per frame.
        g.w = g.el.offsetWidth;
        g.h = g.el.offsetHeight;
      }
      const pad = g.ok ? 4 : 10; // hysteresis: a hidden label needs clearly free sky to come back
      let found = -1;
      let fx = 0;
      let fy = 0;
      for (let c = -1; c < NC && found < 0; c++) {
        const k = c < 0 ? g.pick : c;
        if (c === g.pick) continue;
        let l = g.x + CAND[k * 2] * g.w - g.w / 2;
        l = Math.max(4, Math.min(this.W - 4 - g.w, l));
        const cy = CAND[k * 2 + 1];
        const t = g.y + cy * g.h - (cy < 0 ? 2 * g.gap : 0);
        if (t < minY || t + g.h > maxY) continue;
        let free = true;
        for (let j = 0; j < n && free; j++) {
          const o = j * 4;
          free = l + g.w + pad <= R[o] || l - pad >= R[o + 2] || t + g.h + pad <= R[o + 1] || t - pad >= R[o + 3];
        }
        if (free) {
          found = k;
          fx = l + g.w / 2 - g.x;
          fy = t - g.y;
        }
      }
      g.ok = found >= 0;
      if (!g.ok) continue;
      g.pick = found;
      g.tx = fx;
      g.ty = fy;
      if (n < MAX_RECTS) {
        const o = n * 4;
        R[o] = g.x + fx - g.w / 2;
        R[o + 1] = g.y + fy;
        R[o + 2] = R[o] + g.w;
        R[o + 3] = R[o + 1] + g.h;
        n++;
      }
    }
  }

  /** Stream status lives in the activity heading (a status, not a log line, so the log stays in time order). */
  setLink(up: boolean): void {
    const el = $('link');
    el.classList.toggle('down', !up);
    setText(el, up ? 'live' : 'reconnecting');
    el.title = up ? 'live stream' : 'stream lost · showing last known state';
  }

  /** Top bar numbers; cheap enough to run on every delta. */
  counts(): void {
    const s = this.store;
    let hosts = 0;
    let stacks = 0;
    let services = 0;
    let warn = 0;
    let crit = 0;
    let core: Entity | undefined;
    for (const e of s.entities.values()) {
      if (e.kind === 'host') hosts++;
      else if (e.kind === 'stack') stacks++;
      else if (e.kind === 'service') services++;
      else if (e.kind === 'core' && !core) core = e;
      if (e.status === 'warn') warn++;
      else if (e.status === 'crit') crit++;
    }
    setText($('site'), s.site || 'labsky');
    document.title = (s.site ? s.site + ' · ' : '') + 'labsky';
    setText($('n-hosts'), String(hosts));
    setText($('n-work'), String(services || stacks));
    setText($('n-alerts'), String(warn + crit));
    const al = $('st-alerts');
    al.classList.toggle('alert', warn + crit > 0);
    al.classList.toggle('crit', crit > 0);
    const m = core?.metrics;
    const wan = $('st-wan');
    if (m && (m.rx != null || m.tx != null)) {
      wan.classList.remove('hide');
      setText($('n-wan'), '↓' + fmtBitRate(m.rx || 0, true) + ' ↑' + fmtBitRate(m.tx || 0, true));
    } else wan.classList.add('hide');
    // Optional stats: shown only when some source reports them, and (streams, downloads) only while non-zero,
    // so an idle lab keeps a short one-line header.
    const streams = sumMetric(s.entities.values(), 'streams', WORK);
    stat('st-streams', 'n-streams', streams >= 0.5 ? streams : NaN, (v) => String(Math.round(v)));
    const dl = sumMetric(s.entities.values(), 'dl', WORK);
    stat('st-dl', 'n-dl', dl >= 1 ? dl : NaN, (v) => '↓' + fmtBytes(v, true) + '/s');
    const power = sumMetric(s.entities.values(), 'power', MACHINES);
    stat('st-power', 'n-power', power, fmtWatts);
    this.agentStatus();
    this.vitals();
    this.fitStats();
  }

  /**
   * Keep the stat row on one line: when it would overflow, hide the lowest-priority stats (STAT_DROP order).
   * Layout is read only when the visible set, the text length or the width changed.
   */
  private fitStats(): void {
    const st = $('stats');
    let sig = innerWidth + ':' + st.textContent!.length;
    for (const c of st.children) sig += c.classList.contains('hide') ? 'h' : 'v';
    if (sig === this.fitSig) return;
    this.fitSig = sig;
    for (const id of STAT_DROP) $(id).classList.remove('fit');
    for (const id of STAT_DROP) {
      if (st.scrollWidth <= st.clientWidth + 1) break;
      const el = $(id);
      if (!el.classList.contains('hide')) el.classList.add('fit');
    }
  }

  /** Vitals strip: one compact line of live numbers per host (cpu, mem, gpu if any, temperature). */
  private vitals(): void {
    const hosts: Entity[] = [];
    for (const e of this.store.entities.values()) if (e.kind === 'host') hosts.push(e);
    hosts.sort((a, b) => (a.label < b.label ? -1 : a.label > b.label ? 1 : 0));
    hosts.length = Math.min(hosts.length, MAX_VITALS);
    let gpu = false;
    let temp = false;
    let any = false;
    for (const h of hosts) {
      const m = h.metrics || {};
      if (m.gpu != null) gpu = true;
      if (m.temp != null) temp = true;
      if (m.cpu != null || m.mem != null) any = true;
    }
    let html = '';
    if (any)
      for (const h of hosts) {
        const m = h.metrics || {};
        html += `<b class="${h.status}">${esc(h.label)}</b>`;
        html += vbar('cpu', m.cpu, false);
        html += vbar('mem', m.mem, true);
        if (gpu) html += m.gpu == null ? '<span class="na">–</span>' : vbar('gpu', m.gpu, false);
        if (temp) {
          const t = m.temp;
          const sev = t == null ? '' : t >= 85 ? 'crit' : t >= 75 ? 'warn' : '';
          html += t == null ? '<span></span>' : `<span><em class="${sev}">${Math.round(t)}°C</em></span>`;
        }
      }
    if (html === this.vitalsHtml) return;
    this.vitalsHtml = html;
    const el = $('vitals');
    el.style.gridTemplateColumns = `max-content repeat(${gpu ? 3 : 2},minmax(0,1fr))${temp ? ' max-content' : ''}`;
    el.innerHTML = html;
    const rows = any ? hosts.length : 0;
    if (rows !== this.vitalsRows) {
      this.vitalsRows = rows;
      this.onLayout?.();
    }
  }

  /** "active" when an agent acted in the last minute, else "idle"; plus actions in the last hour. */
  private agentStatus(): void {
    let agent: Entity | undefined;
    for (const e of this.store.entities.values()) if (e.kind === 'agent') { agent = e; break; }
    const el = $('st-agent');
    el.classList.toggle('hide', !agent);
    if (!agent) return;
    const now = Date.now();
    const acts = this.agentActs;
    let drop = 0;
    while (drop < acts.length && acts[drop] < now - 3600_000) drop++;
    if (drop) acts.splice(0, drop);
    const active = acts.length > 0 && now - acts[acts.length - 1] < AGENT_ACTIVE_MS;
    el.classList.toggle('on', active);
    setText($('n-agent'), active ? 'active' : 'idle');
    setText($('i-agent'), agent.label + ' · ' + acts.length + '/h');
  }

  sources(): void {
    const el = $('sources');
    // One compact chip ("9 sources") while all is well; only failing sources are named, so the strip never wraps.
    const all = this.store.sources;
    const bad = all.filter((s) => !s.ok);
    const html = all.length
      ? `<span title="${esc(all.map((s) => s.label || s.id).join(', '))}">${all.length - bad.length} source${all.length - bad.length === 1 ? '' : 's'}</span>` +
        bad.map((s) => `<span class="down" title="${esc(s.error || '')}">${esc(s.label || s.id)}</span>`).join('')
      : '';
    if (el.innerHTML !== html) el.innerHTML = html;
  }

  line(text: string, level: string, source: string, ts: number, agent = false): void {
    const div = document.createElement('div') as LogLine;
    div.ts = ts;
    div.className = agent ? level + ' agent' : level;
    const t = document.createElement('time');
    formats(this.store.tz);
    t.textContent = hms(ts);
    const s = document.createElement('em');
    s.textContent = source;
    div.append(t, s, text);
    // Strict time order: a late-arriving older event slots in where it belongs.
    let ref: Element | null = null;
    for (let c = this.log.lastElementChild; c && (c as LogLine).ts > ts; c = c.previousElementSibling) ref = c;
    this.log.insertBefore(div, ref);
    while (this.log.childElementCount > MAX_LINES) this.log.firstElementChild!.remove();
  }

  events(evs: LabEvent[]): void {
    // A burst (e.g. first snapshot) only needs the tail that fits.
    const ents = this.store.entities;
    const isAgent = (e: LabEvent) => !!e.actor && ents.get(e.actor)?.kind === 'agent';
    for (const e of evs.slice(-MAX_LINES)) this.line(e.text, e.level, e.source, e.ts, isAgent(e));
    for (const e of evs) {
      if (e.target) this.lastEvent.set(e.target, e);
      if (isAgent(e)) {
        this.agentActs.push(e.ts);
        if (e.actor) this.lastEvent.set(e.actor, e);
      }
    }
    if (this.agentActs.length > 5000) this.agentActs.splice(0, this.agentActs.length - 5000);
    if (evs.length) this.agentStatus();
    if (this.lastEvent.size > 500) this.lastEvent.clear();
  }

  /** Fill the card for an entity (or hide it). Content refreshes on deltas via refreshCard(). */
  spotlight(id: string | null): void {
    this.spotId = id;
    this.cardOn = !!id;
    this.card.classList.toggle('on', this.cardOn);
    this.lead.classList.toggle('on', this.cardOn);
    this.lastX = this.lastY = -1;
    this.refreshCard();
  }

  refreshCard(): void {
    const e = this.spotId ? this.store.entities.get(this.spotId) : undefined;
    if (!e) return;
    const st = e.status === 'crit' || e.status === 'warn' ? e.status : '';
    this.card.className = (this.cardOn ? 'on ' : '') + st;
    this.lead.setAttribute('class', (this.cardOn ? 'on ' : '') + st);
    const kids = this.card.children;
    const kindLine =
      e.kind + (e.category ? ' · ' + e.category : '') + (e.status !== 'ok' ? ' · ' + e.status : '');
    setText(kids[0] as HTMLElement, kindLine);
    setText(kids[1] as HTMLElement, e.label);
    setText(kids[2] as HTMLElement, e.detail || childSummary(this.store, e));
    const html = metricRows(e);
    if (kids[3].innerHTML !== html) kids[3].innerHTML = html;
    const ev = this.lastEvent.get(e.id);
    const evEl = kids[4] as HTMLElement;
    const fresh = ev && Date.now() - ev.ts < 15 * 60_000;
    formats(this.store.tz);
    setText(evEl, fresh ? hms(ev.ts) + '  ' + ev.text : '');
    evEl.className = 'e ' + (fresh ? ev.level : '');
    // One layout read per content change (≈1 Hz), never per frame.
    this.cardW = this.card.offsetWidth || 300;
    this.cardH = this.card.offsetHeight || 160;
    this.lastX = -1;
  }

  /** Called by the scene each frame with the body's screen position (CSS px within the stage). */
  place(x: number, y: number, w: number, h: number, bodyR = 0): void {
    if (!this.cardOn) return;
    if (Math.abs(x - this.lastX) < 0.5 && Math.abs(y - this.lastY) < 0.5 && Math.abs(bodyR - this.lastR) < 0.5) return;
    this.lastR = bodyR;
    const ring = Math.min(70, Math.max(16, bodyR * 1.3 + 10));
    this.lastX = x;
    this.lastY = y;
    // Card sits up-right of the body unless that would leave the stage; the leader follows.
    const cw = this.cardW;
    const ch = this.cardH;
    const gap = 110;
    const right = x < w - cw - ring - gap - 20;
    let cx = Math.max(12, right ? x + ring + gap : x - ring - gap - cw);
    const minY = this.top + 24; // clear of the header, whatever its height
    let cy = Math.min(Math.max(y - ch - 40, minY), h - ch - 12);
    // Never over the terminal: lift the card above it, or slide it right of it.
    const T = this.term;
    if (T.r > T.l && cx < T.r && cx + cw > T.l && cy + ch > T.t - 10) {
      if (T.t - ch - 14 >= minY) cy = T.t - ch - 14;
      else cx = T.r + 16;
    }
    this.cardX = cx;
    this.cardY = cy;
    this.card.style.transform = `translate3d(${Math.round(cx)}px,${Math.round(cy)}px,0)`;
    const sx = x.toFixed(1);
    const sy = y.toFixed(1);
    this.leadC.setAttribute('r', ring.toFixed(1));
    this.leadO.setAttribute('r', (ring + 7).toFixed(1));
    this.leadC.setAttribute('cx', sx);
    this.leadC.setAttribute('cy', sy);
    this.leadO.setAttribute('cx', sx);
    this.leadO.setAttribute('cy', sy);
    // Leader leaves the ring at the angle towards the card's nearest corner.
    const ax = cx + cw / 2 < x ? cx + cw : cx;
    const ay = cy + ch / 2 < y ? cy + ch : cy;
    const ang = Math.atan2(ay - y, ax - x);
    line(this.leadU, x + Math.cos(ang) * (ring + 7), y + Math.sin(ang) * (ring + 7), ax, ay);
    line(this.leadL, x + Math.cos(ang) * (ring + 7), y + Math.sin(ang) * (ring + 7), ax, ay);
    this.leadD.setAttribute('cx', ax.toFixed(1));
    this.leadD.setAttribute('cy', ay.toFixed(1));
  }

  /** No-WebGL fallback: a calm grid of host tiles. */
  flat(): void {
    const el = $('flat');
    el.classList.add('on');
    const hosts = [...this.store.entities.values()].filter((e) => e.kind === 'host');
    const kids = new Map<string, number>();
    let services = 0;
    for (const e of this.store.entities.values()) if (e.kind === 'service') services++;
    // Same rule as the top bar: workloads are services, or stacks when no source reports services.
    const work = services ? 'service' : 'stack';
    for (const e of this.store.entities.values()) {
      if (e.kind !== work) continue;
      let p = e.parent ? this.store.entities.get(e.parent) : undefined;
      while (p && p.kind !== 'host') p = p.parent ? this.store.entities.get(p.parent) : undefined;
      if (p) kids.set(p.id, (kids.get(p.id) || 0) + 1);
    }
    el.innerHTML = hosts
      .map(
        (h) =>
          `<div class="${h.status}"><b>${esc(h.label)}</b><span>${kids.get(h.id) || 0} workloads${
            h.metrics?.cpu != null ? ' · cpu ' + Math.round(h.metrics.cpu * 100) + '%' : ''
          }</span></div>`,
      )
      .join('');
  }
}

function esc(s: string): string {
  return s.replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c]!);
}

const WORK = new Set(['service']);
const MACHINES = new Set(['host', 'device', 'core']);

/** Sum of a metric over the preferred kinds; falls back to every other non-host kind. NaN = nobody reports it. */
function sumMetric(ents: Iterable<Entity>, key: string, prefer: Set<string>): number {
  let a = 0;
  let na = 0;
  let b = 0;
  let nb = 0;
  for (const e of ents) {
    const v = e.metrics?.[key];
    if (v == null || !Number.isFinite(v)) continue;
    if (prefer.has(e.kind)) {
      a += v;
      na++;
    } else if (e.kind !== 'host' && e.kind !== 'core') {
      b += v;
      nb++;
    }
  }
  return na ? a : nb ? b : NaN;
}

function stat(box: string, val: string, v: number, fmt: (v: number) => string): void {
  const on = Number.isFinite(v);
  $(box).classList.toggle('hide', !on);
  if (on) setText($(val), fmt(v));
}

/** One vitals cell: caption, thin bar, percentage. Capacity metrics (mem) turn amber/red when nearly full. */
function vbar(name: string, v: number | undefined, capacity: boolean): string {
  if (v == null || !Number.isFinite(v)) return '<span></span>';
  const f = Math.max(0, Math.min(1, v));
  const cls = name === 'gpu' ? 'gpu' : capacity ? (f >= 0.9 ? 'crit' : f >= 0.75 ? 'warn' : '') : '';
  return `<span><i>${name}</i><s><u class="${cls}" style="width:${(f * 100).toFixed(0)}%"></u></s><em class="${capacity ? cls : ''}">${Math.round(f * 100)}%</em></span>`;
}

function childSummary(store: Store, e: Entity): string {
  let n = 0;
  for (const c of store.entities.values()) if (c.parent === e.id) n++;
  return n ? n + ' children' : e.source;
}

/** Contract says seconds; values above 30 are almost certainly milliseconds from a sloppy adapter. */
function fmtLatency(v: number): string {
  const ms = v > 30 ? v : v * 1000;
  return ms >= 1000 ? (ms / 1000).toFixed(1) + ' s' : Math.round(ms) + ' ms';
}

/** Utilisation-style metrics (cpu, gpu) are normal when high; only capacity/thermal ones get warn/crit colours. */
const CAPACITY = new Set(['mem', 'vram', 'disk', 'used', 'temp']);

function bar(name: string, frac: number, text: string): string {
  const pct = Math.max(0, Math.min(1, frac)) * 100;
  const sev = CAPACITY.has(name);
  const hot = !sev ? (name === 'gpu' || name === 'vram' ? ' class="gpu"' : '') : frac >= 0.9 ? ' class="crit"' : frac >= 0.75 ? ' class="warn"' : '';
  return `<i>${name}</i><s><u${hot} style="width:${pct.toFixed(0)}%"></u></s><b${hot}>${text}</b>`;
}

function metricRows(e: Entity): string {
  const m = e.metrics || {};
  let h = '';
  if (m.cpu != null) h += bar('cpu', m.cpu, Math.round(m.cpu * 100) + '%');
  if (m.mem != null) h += bar('mem', m.mem, m.memBytes ? fmtBytes(m.memBytes) : Math.round(m.mem * 100) + '%');
  else if (m.memBytes != null) h += `<i>mem</i><s></s><b>${fmtBytes(m.memBytes)}</b>`;
  if (m.gpu != null) h += bar('gpu', m.gpu, Math.round(m.gpu * 100) + '%');
  if (m.gpuMem != null) h += bar('vram', m.gpuMem, Math.round(m.gpuMem * 100) + '%');
  if (m.disk != null) h += bar('disk', m.disk, Math.round(m.disk * 100) + '%');
  if (m.used != null && m.size != null)
    h += bar('used', m.used > 1 ? m.used / m.size : m.used, fmtBytes(m.used > 1 ? m.used : m.used * m.size) + ' / ' + fmtBytes(m.size));
  else if (m.size != null) h += `<i>size</i><s></s><b>${fmtBytes(m.size)}</b>`;
  if (m.rx != null || m.tx != null)
    h += `<i>net</i><s></s><b>↓${fmtBitRate(m.rx || 0)} ↑${fmtBitRate(m.tx || 0)}</b>`;
  if (m.dl != null) h += `<i>down</i><s></s><b>${fmtRate(m.dl)}</b>`;
  if (m.streams != null) h += `<i>streams</i><s></s><b>${Math.round(m.streams)}</b>`;
  if (m.playsToday != null) h += `<i>plays today</i><s></s><b>${Math.round(m.playsToday)}</b>`;
  if (m.clients != null) h += `<i>clients</i><s></s><b>${Math.round(m.clients)}</b>`;
  if (m.qps != null) h += `<i>queries</i><s></s><b>${m.qps >= 100 ? Math.round(m.qps) : m.qps.toFixed(1)}/s</b>`;
  if (m.blocked != null) h += bar('blocked', m.blocked, Math.round(m.blocked * 100) + '%');
  if (m.latency != null) h += `<i>latency</i><s></s><b>${fmtLatency(m.latency)}</b>`;
  if (m.queue != null) h += `<i>queue</i><s></s><b>${Math.round(m.queue)}</b>`;
  if (m.temp != null) h += bar('temp', (m.temp - 20) / 70, Math.round(m.temp) + '°C');
  if (m.power != null) h += `<i>gpu power</i><s></s><b>${fmtWatts(m.power)}</b>`;
  if (m.load != null) h += `<i>load</i><s></s><b>${m.load.toFixed(2)}</b>`;
  if (m.uptime != null) h += `<i>uptime</i><s></s><b>${fmtDur(m.uptime)}</b>`;
  return h;
}
