// Plain-DOM HUD: top bar counts, source strip, activity terminal and the spotlight card.
// Every update writes only what changed; nothing here reads layout, so it never forces reflow.
import type { Entity, LabEvent } from '@labsky/model';
import type { Store } from './state.ts';

const $ = (id: string) => document.getElementById(id) as HTMLElement;
const MAX_LINES = 40;

/** Rates are bytes per second everywhere (WAN, links, downloads), always with an explicit "/s". */
export function fmtRate(bytesPerSec: number): string {
  return fmtBytes(bytesPerSec) + '/s';
}

export function fmtBytes(b: number): string {
  const u = ['B', 'KB', 'MB', 'GB', 'TB', 'PB'];
  let i = 0;
  while (b >= 1024 && i < u.length - 1) {
    b /= 1024;
    i++;
  }
  return (b >= 100 || i === 0 ? b.toFixed(0) : b.toFixed(1)) + ' ' + u[i];
}

const pad = (n: number) => (n < 10 ? '0' : '') + n;
const hms = (t: number) => {
  const d = new Date(t);
  return pad(d.getHours()) + ':' + pad(d.getMinutes()) + ':' + pad(d.getSeconds());
};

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

  constructor(store: Store) {
    this.store = store;
    const tick = () => {
      setText($('clock'), hms(Date.now()).slice(0, 5));
      this.agentStatus();
    };
    tick();
    setInterval(tick, 5_000);
  }

  /** One layout read, on resize / font-scale change only. */
  layout(): Layout {
    const top = $('top').getBoundingClientRect();
    const t = $('term').getBoundingClientRect();
    // Portrait: the terminal's top padding is a transparent fade; the scene may use it down to the heading.
    const portrait = innerHeight >= innerWidth;
    const h2 = portrait ? (($('term').firstElementChild as HTMLElement | null)?.getBoundingClientRect().top ?? t.top) - 8 : t.top;
    this.term = { l: t.left, t: Math.max(t.top, h2), r: t.right, b: t.bottom };
    return {
      top: top.bottom - 6,
      term: this.term,
      portrait,
    };
  }

  /** Screen anchor for the internet gateway label (or hidden). */
  private tags = new Map<string, { x: number; y: number; on: boolean }>();
  private tagEls = new Map<string, HTMLElement>();
  /**
   * A small floating label pinned to a scene point (the internet gateway, the agent, host galaxies).
   * Unknown ids get an element created on first use. Writes only on change.
   */
  tag(id: string, x: number, y: number, on: boolean, text?: string): void {
    let el = this.tagEls.get(id);
    if (!el) {
      el = document.getElementById(id) || undefined;
      if (!el) {
        if (!on) return;
        el = document.createElement('div');
        el.id = id;
        el.className = 'tag host';
        $('stage').append(el);
      }
      this.tagEls.set(id, el);
    }
    let st = this.tags.get(id);
    if (!st) this.tags.set(id, (st = { x: -1, y: -1, on: false }));
    if (text !== undefined) setText(el, text);
    if (on !== st.on) {
      st.on = on;
      el.classList.toggle('on', on);
    }
    if (!on || (Math.abs(x - st.x) < 0.5 && Math.abs(y - st.y) < 0.5)) return;
    st.x = x;
    st.y = y;
    el.style.transform = `translate3d(${Math.round(x)}px,${Math.round(y)}px,0) translateX(-50%)`;
  }

  setLink(up: boolean): void {
    $('link').classList.toggle('down', !up);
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
      setText($('n-wan'), '↓' + fmtRate(m.rx || 0) + ' ↑' + fmtRate(m.tx || 0));
    } else wan.classList.add('hide');
    // Optional stats: shown only when some source reports them.
    const streams = sumMetric(s.entities.values(), 'streams', WORK);
    stat('st-streams', 'n-streams', streams, (v) => String(Math.round(v)));
    const dl = sumMetric(s.entities.values(), 'dl', WORK);
    stat('st-dl', 'n-dl', dl, (v) => '↓' + fmtRate(v));
    const power = sumMetric(s.entities.values(), 'power', MACHINES);
    stat('st-power', 'n-power', power, fmtWatts);
    this.agentStatus();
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
    const html = this.store.sources
      .map(
        (s) =>
          `<span class="${s.ok ? '' : 'down'}" title="${esc(s.error || '')}">${esc(s.label || s.id)}</span>`,
      )
      .join('');
    if (el.innerHTML !== html) el.innerHTML = html;
  }

  line(text: string, level: string, source: string, ts: number, agent = false): void {
    const div = document.createElement('div');
    div.className = agent ? level + ' agent' : level;
    const t = document.createElement('time');
    t.textContent = hms(ts);
    const s = document.createElement('em');
    s.textContent = source;
    div.append(t, s, text);
    this.log.append(div);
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
    let cy = Math.min(Math.max(y - ch - 40, 96), h - ch - 12);
    // Never over the terminal: lift the card above it, or slide it right of it.
    const T = this.term;
    if (T.r > T.l && cx < T.r && cx + cw > T.l && cy + ch > T.t - 10) {
      if (T.t - ch - 14 >= 96) cy = T.t - ch - 14;
      else cx = T.r + 16;
    }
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
    h += `<i>net</i><s></s><b>↓${fmtRate(m.rx || 0)} ↑${fmtRate(m.tx || 0)}</b>`;
  if (m.dl != null) h += `<i>down</i><s></s><b>${fmtRate(m.dl)}</b>`;
  if (m.streams != null) h += `<i>streams</i><s></s><b>${Math.round(m.streams)}</b>`;
  if (m.clients != null) h += `<i>clients</i><s></s><b>${Math.round(m.clients)}</b>`;
  if (m.qps != null) h += `<i>queries</i><s></s><b>${m.qps >= 100 ? Math.round(m.qps) : m.qps.toFixed(1)}/s</b>`;
  if (m.blocked != null) h += bar('blocked', m.blocked, Math.round(m.blocked * 100) + '%');
  if (m.latency != null) h += `<i>latency</i><s></s><b>${fmtLatency(m.latency)}</b>`;
  if (m.queue != null) h += `<i>queue</i><s></s><b>${Math.round(m.queue)}</b>`;
  if (m.temp != null) h += bar('temp', (m.temp - 20) / 70, Math.round(m.temp) + '°C');
  if (m.power != null) h += `<i>power</i><s></s><b>${fmtWatts(m.power)}</b>`;
  if (m.load != null) h += `<i>load</i><s></s><b>${m.load.toFixed(2)}</b>`;
  if (m.uptime != null) h += `<i>uptime</i><s></s><b>${fmtDur(m.uptime)}</b>`;
  return h;
}
