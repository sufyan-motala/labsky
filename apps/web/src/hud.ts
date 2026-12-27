// Plain-DOM HUD: top bar counts, source strip, activity terminal and the spotlight card.
// Every update writes only what changed; nothing here reads layout, so it never forces reflow.
import type { Entity, LabEvent } from '@labsky/model';
import type { Store } from './state.ts';
import { fmtBitRate, fmtBytes, fmtWatts, formats, hm, hms, zoneAbbr } from './format.ts';
import { applyPaletteVars } from './scene/palette-hex.ts';
import { LabelPlacer, followOffset } from './scene/placer.ts';
import { agentCss } from './scene/palette-hex.ts';
import { crewMarkup, flatMarkup, logWho, MAX_VITALS, metricRows, sourcesMarkup, vitalsMarkup } from './markup.ts';

// Formatters live in format.ts; re-exported so existing importers (tests) keep working.
export { fmtBitRate, fmtBytes, fmtDur, fmtLatency, fmtRate, fmtWatts } from './format.ts';

/** Static shell elements are looked up once and cached: they are never replaced, and counts() runs on every delta. */
const refs = new Map<string, HTMLElement>();
const $ = (id: string): HTMLElement => {
  let el = refs.get(id);
  if (!el) refs.set(id, (el = document.getElementById(id) as HTMLElement));
  return el;
};
const MAX_LINES = 40;

/** The leader is two stacked lines (outline + stroke) with identical geometry: format each number once, write both. */
function line2(a: Element, b: Element, x1: number, y1: number, x2: number, y2: number): void {
  const s1 = x1.toFixed(1);
  const t1 = y1.toFixed(1);
  const s2 = x2.toFixed(1);
  const t2 = y2.toFixed(1);
  a.setAttribute('x1', s1);
  a.setAttribute('y1', t1);
  a.setAttribute('x2', s2);
  a.setAttribute('y2', t2);
  b.setAttribute('x1', s1);
  b.setAttribute('y1', t1);
  b.setAttribute('x2', s2);
  b.setAttribute('y2', t2);
}

function setText(el: HTMLElement, s: string): void {
  if (el.textContent !== s) el.textContent = s;
}

/** Rectangles the scene must keep galaxy cores out of (CSS px, stage coordinates). */
export interface Layout {
  top: number; // bottom edge of the top bar + source strip
  term: { l: number; t: number; r: number; b: number };
  portrait: boolean;
}

const AGENT_ACTIVE_MS = 60_000;
/** Header stats dropped first (in this order) when the one-line stat row would overflow. */
const STAT_DROP = ['st-power', 'st-streams', 'st-dl', 'st-wan', 'st-agent'];
/** Label priority (lower wins a collision): the gateway's sun, the agent, hosts (by size, see Labels), the internet gateway. */
const TAG_PRI: Record<string, number> = { core: 0, ag: 0.5, gw: 3 };

/** A floating scene label: anchor from the scene every frame, placement from the per-frame LabelPlacer pass. */
interface Tag {
  el: HTMLElement;
  i: number; // slot in the placer
  vis: boolean;
  pick: number; // placer slot last applied (-1 = none yet)
  dx: number; // eased nudge
  dy: number;
  px: number; // last written position
  py: number;
}

type LogLine = HTMLDivElement & { ts: number; key?: string; n?: number };

/** Identical consecutive lines from one actor within this window fold into one line with a counter. */
const REPEAT_MS = 60_000;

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
  /** Last values written by place(): numbers that did not change are not re-formatted or re-written (same output). */
  private wRing = -1;
  private wCx = NaN;
  private wCy = NaN;
  private wAx = NaN;
  private wAy = NaN;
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
  private crewHtml = '';
  private crewRows = 0;
  /** Last markup written to each innerHTML target, so unchanged sections cost no DOM work (and no serialisation). */
  private sourcesHtml = '';
  private metricsHtml = '';
  private flatHtml = '';
  private cardCls = '';
  private evCls = '';
  private title = '';
  private linkUp: boolean | null = null;
  /** Replay time, ms epoch; null when live. */
  private replayAt: number | null = null;

  constructor(store: Store) {
    this.store = store;
    applyPaletteVars(document.documentElement);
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
    const first = this.crewRows
      ? $('crew')
      : this.vitalsRows
        ? $('vitals')
        : ($('term').querySelector('h2') as HTMLElement);
    const h2 = portrait ? first.getBoundingClientRect().top - 10 : t.top;
    this.term = { l: t.left, t: Math.max(t.top, h2), r: t.right, b: t.bottom };
    this.W = innerWidth;
    this.H = innerHeight;
    this.top = top.bottom - 6;
    this.placer.w.fill(0); // font scale may have changed
    this.fitSig = '';
    this.fitStats();
    return {
      top: this.top,
      term: this.term,
      portrait,
    };
  }

  private tags = new Map<string, Tag>();
  private tagList: Tag[] = [];
  private placer = new LabelPlacer();
  /**
   * A floating label pinned to a scene point (the internet gateway, the agent, host galaxies), called every
   * frame. Unknown ids get an element created on first use. Writes only on change, allocates nothing.
   */
  tag(id: string, x: number, y: number, on: boolean, text?: string, gap = 0, pri?: number): void {
    let g = this.tags.get(id);
    if (!g) {
      let el = document.getElementById(id);
      if (!el && !on) return;
      // Reserve the placer slot before touching the DOM: when it is full nothing is created (an element made first
      // was orphaned, and made again every frame).
      const i = this.placer.add(pri ?? TAG_PRI[id] ?? 1);
      if (i < 0) return;
      if (!el) {
        el = document.createElement('div');
        el.id = id;
        el.className = 'tag host';
        $('stage').append(el);
      }
      g = { el, i, vis: false, pick: -1, dx: 0, dy: 0, px: -1e4, py: -1e4 };
      this.tags.set(id, g);
      this.tagList.push(g);
    }
    const P = this.placer;
    const i = g.i;
    if (text !== undefined && g.el.textContent !== text) {
      g.el.textContent = text;
      P.w[i] = 0; // re-measure at the next pass
    }
    P.x[i] = x;
    P.y[i] = y;
    P.gap[i] = gap;
    if (pri !== undefined) P.pri[i] = pri;
    P.want[i] = on ? 1 : 0;
  }

  /**
   * Screen-space label collision pass, every frame (pure LabelPlacer: preallocated, no allocation). Obstacles are the
   * spotlight card, the landscape terminal box and the bands outside the sky between the top bar and the terminal.
   */
  declutter(_now: number): void {
    const P = this.placer;
    P.clearObstacles();
    if (this.cardOn)
      P.addObstacle(this.cardX - 8, this.cardY - 8, this.cardX + this.cardW + 8, this.cardY + this.cardH + 8);
    // Landscape: the terminal box floats over the sky, so it is an obstacle too.
    const T = this.term;
    if (T.r > T.l && innerHeight < innerWidth) P.addObstacle(T.l, T.t, T.r, T.b);
    P.W = this.W;
    P.minY = this.top + 4;
    P.maxY = T.r > T.l && innerHeight >= innerWidth ? T.t + 6 : this.H - 6;
    for (const g of this.tagList) {
      if (P.want[g.i] && !P.w[g.i]) {
        // One layout read per label text / font change, never per frame.
        P.w[g.i] = g.el.offsetWidth;
        P.h[g.i] = g.el.offsetHeight;
      }
    }
    P.step();
    this.applyTags();
  }

  /**
   * Writes the placer's verdict to the DOM, in the same frame as the step that produced it (the anchors move fast during
   * camera glides; a verdict applied one frame late left a label over the terminal). A label that changes slot jumps
   * there instead of easing: the straight path from the old slot to the new one is not checked and can cross an obstacle.
   */
  private applyTags(): void {
    const P = this.placer;
    for (const g of this.tagList) {
      const i = g.i;
      const vis = P.want[i] === 1 && P.ok[i] === 1;
      if (vis !== g.vis) {
        g.vis = vis;
        g.el.classList.toggle('on', vis);
        if (vis) g.pick = -1; // appear in the slot, never slide in from the anchor across a neighbour
      }
      if (!vis) continue;
      const snap = g.pick !== P.pick[i];
      g.pick = P.pick[i];
      g.dx = followOffset(g.dx, P.outX[i], snap);
      g.dy = followOffset(g.dy, P.outY[i], snap);
      const px = Math.round(P.x[i] + g.dx);
      const py = Math.round(P.y[i] + g.dy);
      if (px === g.px && py === g.py) continue;
      g.px = px;
      g.py = py;
      g.el.style.transform = `translate3d(${px}px,${py}px,0) translateX(-50%)`;
    }
  }

  /** Stream status lives in the activity heading (a status, not a log line, so the log stays in time order). */
  setLink(up: boolean): void {
    if (up === this.linkUp) return;
    this.linkUp = up;
    const el = $('link');
    el.classList.toggle('down', !up);
    setText(el, up ? 'live' : 'reconnecting');
    el.title = up ? 'live stream' : 'stream lost · showing last known state';
  }

  /** Replay chip: reuses the stream-status chip in the activity heading ("REPLAY 14:02 (x600)"). */
  setReplay(text: string): void {
    const el = $('link');
    el.classList.remove('down');
    setText(el, text);
    el.title = 'timelapse replay of recorded history (remove ?replay for live)';
  }

  /** A replay's lines are hours old by the wall clock: what counts as recent goes by its own time instead. */
  setClock(at: number): void {
    this.replayAt = at;
  }

  private now(): number {
    return this.replayAt ?? Date.now();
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
    const title = (s.site ? s.site + ' · ' : '') + 'labsky';
    if (title !== this.title) document.title = this.title = title;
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
    this.crew();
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

  /** Crew strip: a compact status row per agent, shown once a subagent exists. */
  private crew(): void {
    const agents: Entity[] = [];
    for (const e of this.store.entities.values()) if (e.kind === 'agent') agents.push(e);
    const c = crewMarkup(agents);
    if (c.html === this.crewHtml) return;
    this.crewHtml = c.html;
    $('crew').innerHTML = c.html;
    if (c.rows !== this.crewRows) {
      this.crewRows = c.rows;
      this.onLayout?.();
    }
  }

  /** Vitals strip: one compact line of live numbers per host (cpu, mem, gpu if any, temperature). */
  private vitals(): void {
    const hosts: Entity[] = [];
    for (const e of this.store.entities.values()) if (e.kind === 'host') hosts.push(e);
    hosts.sort((a, b) => (a.label < b.label ? -1 : a.label > b.label ? 1 : 0));
    hosts.length = Math.min(hosts.length, MAX_VITALS);
    const v = vitalsMarkup(hosts);
    if (v.html === this.vitalsHtml) return;
    this.vitalsHtml = v.html;
    const el = $('vitals');
    // Values keep their width; a long hostname is what gives way (ellipsis).
    el.style.gridTemplateColumns = `minmax(0,max-content) repeat(${v.gpu ? 3 : 2},minmax(max-content,1fr))${v.temp ? ' max-content' : ''}`;
    el.classList.toggle('gpu', v.gpu);
    el.classList.toggle('temp', v.temp);
    el.innerHTML = v.html;
    if (v.rows !== this.vitalsRows) {
      this.vitalsRows = v.rows;
      this.onLayout?.();
    }
  }

  /** "active" when an agent acted in the last minute, else "idle"; plus actions in the last hour. */
  private agentStatus(): void {
    let agent: Entity | undefined;
    for (const e of this.store.entities.values())
      if (e.kind === 'agent') {
        agent = e;
        break;
      }
    const el = $('st-agent');
    el.classList.toggle('hide', !agent);
    if (!agent) return;
    const now = this.now();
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
    const html = sourcesMarkup(this.store.sources);
    if (html === this.sourcesHtml) return;
    this.sourcesHtml = html;
    $('sources').innerHTML = html;
  }

  /** `who` replaces the source column (a subagent's name, tinted by `hue`); `to` is the target's label. */
  line(
    text: string,
    level: string,
    source: string,
    ts: number,
    agent = false,
    who?: { name: string; hue?: number; to?: string },
  ): HTMLElement | null {
    if (who && text.startsWith(who.name + ' ')) text = text.slice(who.name.length + 1); // the name column already says it
    const key = who ? [who.name, text, who.to].join('\u0000') : '';
    const last = this.log.lastElementChild as LogLine | null;
    if (key && last?.key === key && ts >= last.ts && ts - last.ts < REPEAT_MS) {
      last.n = (last.n || 1) + 1;
      last.ts = ts;
      last.querySelector('time')!.textContent = hms(ts);
      let x = last.querySelector('b');
      if (!x) last.insertBefore((x = document.createElement('b')), last.querySelector('em')!.nextSibling); // before the text: survives clipping
      x.textContent = '×' + last.n + ' ';
      return null;
    }
    const div = document.createElement('div') as LogLine;
    div.ts = ts;
    div.key = key;
    div.className = agent ? level + ' agent' : level;
    const t = document.createElement('time');
    formats(this.store.tz);
    t.textContent = hms(ts);
    const s = document.createElement('em');
    s.textContent = who ? who.name : source;
    if (who?.hue != null) s.style.color = agentCss(who.hue);
    div.append(t, s, text);
    if (who?.to) {
      const to = document.createElement('i');
      to.textContent = ' → ' + who.to;
      div.append(to);
    }
    // Strict time order: a late-arriving older event slots in where it belongs.
    let ref: Element | null = null;
    for (let c = this.log.lastElementChild; c && (c as LogLine).ts > ts; c = c.previousElementSibling) ref = c;
    this.log.insertBefore(div, ref);
    while (this.log.childElementCount > MAX_LINES) this.log.firstElementChild!.remove();
    return div;
  }

  events(evs: LabEvent[]): void {
    // A burst (e.g. first snapshot) only needs the tail that fits.
    const ents = this.store.entities;
    const isAgent = (e: LabEvent) => !!e.actor && ents.get(e.actor)?.kind === 'agent';
    for (const e of evs.slice(-MAX_LINES)) this.line(e.text, e.level, e.source, e.ts, isAgent(e), logWho(e, ents));
    for (const e of evs) {
      if (e.target) this.noteEvent(e.target, e);
      if (isAgent(e)) {
        this.agentActs.push(e.ts);
        if (e.actor) this.noteEvent(e.actor, e);
      }
    }
    if (this.agentActs.length > 5000) this.agentActs.splice(0, this.agentActs.length - 5000);
    if (evs.length) this.agentStatus();
    if (this.lastEvent.size > 500) this.lastEvent.clear();
  }

  /**
   * Newest by time, not by arrival: a source that recovers or starts late sends its history after newer live lines.
   * A run that just finished carries its start as `ts`; `seenTs` says it is news all the same.
   */
  private noteEvent(id: string, e: LabEvent): void {
    const prev = this.lastEvent.get(id);
    if (!prev || (e.seenTs ?? e.ts) >= (prev.seenTs ?? prev.ts)) this.lastEvent.set(id, e);
  }

  clearLog(): void {
    this.log.replaceChildren();
    this.agentActs = [];
    this.lastEvent.clear();
  }

  /** Fill the card for an entity (or hide it). Content refreshes on deltas via refreshCard(). */
  spotlight(id: string | null): void {
    this.spotId = id;
    this.cardOn = !!id;
    this.card.classList.toggle('on', this.cardOn);
    this.lead.classList.toggle('on', this.cardOn);
    this.lastX = this.lastY = -1;
    this.wRing = this.wCx = this.wCy = this.wAx = this.wAy = NaN; // leader/card may have been moved while off
    this.cardCls = ''; // classes were just toggled directly
    this.refreshCard();
  }

  refreshCard(): void {
    const e = this.spotId ? this.store.entities.get(this.spotId) : undefined;
    if (!e) return;
    const st = e.status === 'crit' || e.status === 'warn' ? e.status : '';
    const cls = (this.cardOn ? 'on ' : '') + st;
    if (cls !== this.cardCls) {
      this.cardCls = cls;
      this.card.className = cls;
      this.lead.setAttribute('class', cls);
    }
    const kids = this.card.children;
    const kindLine = e.kind + (e.category ? ' · ' + e.category : '') + (e.status !== 'ok' ? ' · ' + e.status : '');
    setText(kids[0] as HTMLElement, kindLine);
    setText(kids[1] as HTMLElement, e.label);
    setText(kids[2] as HTMLElement, e.detail || childSummary(this.store, e));
    const html = metricRows(e);
    if (html !== this.metricsHtml) {
      this.metricsHtml = html;
      kids[3].innerHTML = html;
    }
    const ev = this.lastEvent.get(e.id);
    const evEl = kids[4] as HTMLElement;
    const fresh = ev && this.now() - (ev.seenTs ?? ev.ts) < 15 * 60_000;
    formats(this.store.tz);
    setText(evEl, fresh ? hms(ev.ts) + '  ' + ev.text : '');
    const evCls = 'e ' + (fresh ? ev.level : '');
    if (evCls !== this.evCls) evEl.className = this.evCls = evCls;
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
    const rx = Math.round(cx);
    const ry = Math.round(cy);
    if (rx !== this.wCx || ry !== this.wCy) {
      this.wCx = rx;
      this.wCy = ry;
      this.card.style.transform = `translate3d(${rx}px,${ry}px,0)`;
    }
    const sx = x.toFixed(1);
    const sy = y.toFixed(1);
    if (ring !== this.wRing) {
      this.wRing = ring;
      this.leadC.setAttribute('r', ring.toFixed(1));
      this.leadO.setAttribute('r', (ring + 7).toFixed(1));
    }
    this.leadC.setAttribute('cx', sx);
    this.leadC.setAttribute('cy', sy);
    this.leadO.setAttribute('cx', sx);
    this.leadO.setAttribute('cy', sy);
    // Leader leaves the ring at the angle towards the card's nearest corner.
    const ax = cx + cw / 2 < x ? cx + cw : cx;
    const ay = cy + ch / 2 < y ? cy + ch : cy;
    const ang = Math.atan2(ay - y, ax - x);
    line2(this.leadU, this.leadL, x + Math.cos(ang) * (ring + 7), y + Math.sin(ang) * (ring + 7), ax, ay);
    if (ax !== this.wAx || ay !== this.wAy) {
      this.wAx = ax;
      this.wAy = ay;
      this.leadD.setAttribute('cx', ax.toFixed(1));
      this.leadD.setAttribute('cy', ay.toFixed(1));
    }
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
    const html = flatMarkup(hosts, kids);
    if (html === this.flatHtml) return;
    this.flatHtml = html;
    el.innerHTML = html;
  }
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
