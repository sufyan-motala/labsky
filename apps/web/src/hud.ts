// Plain-DOM HUD: top bar counts, source strip, activity terminal and the spotlight card.
// Every update writes only what changed; nothing here reads layout, so it never forces reflow.
import type { Entity, LabEvent } from '@labsky/model';
import type { Store } from './state.ts';

const $ = (id: string) => document.getElementById(id) as HTMLElement;
const MAX_LINES = 40;

export function fmtBits(bytesPerSec: number): string {
  let v = bytesPerSec * 8;
  const u = ['b', 'Kb', 'Mb', 'Gb', 'Tb'];
  let i = 0;
  while (v >= 1000 && i < u.length - 1) {
    v /= 1000;
    i++;
  }
  return (v >= 100 || i === 0 ? v.toFixed(0) : v.toFixed(1)) + ' ' + u[i];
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

function setText(el: HTMLElement, s: string): void {
  if (el.textContent !== s) el.textContent = s;
}

export class Hud {
  private log = $('log');
  private card = $('card');
  private lead = $('lead');
  private leadL = $('lead-l');
  private leadC = $('lead-c');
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
    const tick = () => setText($('clock'), hms(Date.now()).slice(0, 5));
    tick();
    setInterval(tick, 10_000);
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
      setText($('n-wan'), '↓' + fmtBits(m.rx || 0) + ' ↑' + fmtBits(m.tx || 0));
    } else wan.classList.add('hide');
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

  line(text: string, level: string, source: string, ts: number): void {
    const div = document.createElement('div');
    div.className = level;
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
    for (const e of evs.slice(-MAX_LINES)) this.line(e.text, e.level, e.source, e.ts);
    for (const e of evs) if (e.target) this.lastEvent.set(e.target, e);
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
    const ring = Math.min(60, Math.max(10, bodyR * 1.25 + 6));
    this.lastX = x;
    this.lastY = y;
    // Card sits up-right of the body unless that would leave the stage; the leader follows.
    const cw = this.cardW;
    const right = x < w - cw - ring - 80;
    const cx = Math.max(8, right ? x + ring + 60 : x - ring - 60 - cw);
    const cy = Math.min(Math.max(y - this.cardH - 30, 90), h - this.cardH - 12);
    this.card.style.transform = `translate3d(${Math.round(cx)}px,${Math.round(cy)}px,0)`;
    this.leadC.setAttribute('r', ring.toFixed(1));
    this.leadC.setAttribute('cx', x.toFixed(1));
    this.leadC.setAttribute('cy', y.toFixed(1));
    // Leader leaves the ring at the angle towards the card's anchor corner.
    const ax = right ? cx : cx + cw;
    const ay = cy + this.cardH;
    const ang = Math.atan2(ay - y, ax - x);
    this.leadL.setAttribute('x1', (x + Math.cos(ang) * ring).toFixed(1));
    this.leadL.setAttribute('y1', (y + Math.sin(ang) * ring).toFixed(1));
    this.leadL.setAttribute('x2', ax.toFixed(1));
    this.leadL.setAttribute('y2', ay.toFixed(1));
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

function childSummary(store: Store, e: Entity): string {
  let n = 0;
  for (const c of store.entities.values()) if (c.parent === e.id) n++;
  return n ? n + ' children' : e.source;
}

function bar(name: string, frac: number, text: string): string {
  const pct = Math.max(0, Math.min(1, frac)) * 100;
  const hot = frac >= 0.9 ? ' class="crit"' : frac >= 0.75 ? ' class="warn"' : '';
  return `<i>${name}</i><s><u${hot} style="width:${pct.toFixed(0)}%"></u></s><b${hot}>${text}</b>`;
}

function metricRows(e: Entity): string {
  const m = e.metrics || {};
  let h = '';
  if (m.cpu != null) h += bar('cpu', m.cpu, Math.round(m.cpu * 100) + '%');
  if (m.mem != null) h += bar('mem', m.mem, m.memBytes ? fmtBytes(m.memBytes) : Math.round(m.mem * 100) + '%');
  else if (m.memBytes != null) h += `<i>mem</i><s></s><b>${fmtBytes(m.memBytes)}</b>`;
  if (m.rx != null || m.tx != null)
    h += `<i>net</i><s></s><b>↓${fmtBits(m.rx || 0)} ↑${fmtBits(m.tx || 0)}</b>`;
  if (m.temp != null) h += bar('temp', (m.temp - 20) / 70, Math.round(m.temp) + '°C');
  if (m.load != null) h += `<i>load</i><s></s><b>${m.load.toFixed(2)}</b>`;
  if (m.size != null) h += `<i>size</i><s></s><b>${fmtBytes(m.size)}</b>`;
  return h;
}
