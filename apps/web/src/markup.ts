// HUD markup builders: pure Entity/Source -> HTML-string functions (no DOM), so they are unit-testable and the
// DOM code in hud.ts only has to compare and write. Everything interpolated goes through html`` (escaped).
import type { Entity, LabEvent, SourceStatus } from '@labsky/model';
import { fmtBitRate, fmtBytes, fmtDur, fmtLatency, fmtRate, fmtWatts } from './format.ts';
import { html, raw, type Raw } from './html.ts';
import { agentHue } from './scene/palette-hex.ts';

export { agentHue };

/** Host rows in the vitals strip (sorted by name, so the strip never reshuffles). */
export const MAX_VITALS = 4;

/** Utilisation-style metrics (cpu, gpu) are normal when high; only capacity/thermal ones get warn/crit colours. */
const CAPACITY = new Set(['mem', 'vram', 'disk', 'used', 'temp']);

/** One vitals cell: caption, thin bar, percentage. Capacity metrics (mem) turn amber/red when nearly full. */
function vbar(name: string, v: number | undefined, capacity: boolean): Raw {
  if (v == null || !Number.isFinite(v)) return raw('<span></span>');
  const f = Math.max(0, Math.min(1, v));
  const cls = name === 'gpu' ? 'gpu' : capacity ? (f >= 0.9 ? 'crit' : f >= 0.75 ? 'warn' : '') : '';
  return html`<span><i>${name}</i><s><u class="${cls}" style="width:${(f * 100).toFixed(0)}%"></u></s><em class="${capacity ? cls : ''}">${Math.round(f * 100)}%</em></span>`;
}

/** The vitals strip for the (already sorted, capped) hosts, plus the grid shape it needs. */
export function vitalsMarkup(hosts: Entity[]): { html: string; gpu: boolean; temp: boolean; rows: number } {
  let gpu = false;
  let temp = false;
  let any = false;
  for (const h of hosts) {
    const m = h.metrics || {};
    if (m.gpu != null) gpu = true;
    if (m.temp != null) temp = true;
    if (m.cpu != null || m.mem != null) any = true;
  }
  let out = '';
  if (any)
    for (const h of hosts) {
      const m = h.metrics || {};
      out += html`<b class="${h.status}"><bdi>${h.label}</bdi></b>`.s;
      out += vbar('cpu', m.cpu, false).s;
      out += vbar('mem', m.mem, true).s;
      if (gpu) out += (m.gpu == null ? raw('<span class="na">–</span>') : vbar('gpu', m.gpu, false)).s;
      if (temp) {
        const t = m.temp;
        const sev = t == null ? '' : t >= 85 ? 'crit' : t >= 75 ? 'warn' : '';
        out += t == null ? '<span></span>' : html`<span><em class="${sev}">${Math.round(t)}°C</em></span>`.s;
      }
    }
  return { html: out, gpu, temp, rows: any ? hosts.length : 0 };
}

/** Header source chip: one compact "N sources" while all is well; only failing sources are named. */
export function sourcesMarkup(all: readonly SourceStatus[]): string {
  if (!all.length) return '';
  const bad = all.filter((s) => !s.ok);
  const n = all.length - bad.length;
  return html`<span title="${all.map((s) => s.label || s.id).join(', ')}">${n} source${n === 1 ? '' : 's'}</span>${bad.map(
    (s) => html`<span class="down" title="${s.error || ''}">${s.label || s.id}</span>`,
  )}`.s;
}

/** No-WebGL fallback tiles; `kids` = workload count per host id. */
export function flatMarkup(hosts: Entity[], kids: Map<string, number>): string {
  return hosts
    .map(
      (h) =>
        html`<div class="${h.status}"><b>${h.label}</b><span>${kids.get(h.id) || 0} workloads${
          h.metrics?.cpu != null ? ' · cpu ' + Math.round(h.metrics.cpu * 100) + '%' : ''
        }</span></div>`.s,
    )
    .join('');
}

function bar(name: string, frac: number, text: string): Raw {
  const pct = Math.max(0, Math.min(1, frac)) * 100;
  const sev = CAPACITY.has(name);
  const hot = !sev
    ? name === 'gpu' || name === 'vram'
      ? ' class="gpu"'
      : ''
    : frac >= 0.9
      ? ' class="crit"'
      : frac >= 0.75
        ? ' class="warn"'
        : '';
  return html`<i>${name}</i><s><u${raw(hot)} style="width:${pct.toFixed(0)}%"></u></s><b${raw(hot)}>${text}</b>`;
}

/** Label / value row without a bar. */
const row = (label: string, value: string): Raw => html`<i>${label}</i><s></s><b>${value}</b>`;

/** Spotlight card metric rows for an entity. */
export function metricRows(e: Entity): string {
  const m = e.metrics || {};
  let h = '';
  const add = (r: Raw) => (h += r.s);
  if (m.cpu != null) add(bar('cpu', m.cpu, Math.round(m.cpu * 100) + '%'));
  if (m.mem != null) add(bar('mem', m.mem, m.memBytes ? fmtBytes(m.memBytes) : Math.round(m.mem * 100) + '%'));
  else if (m.memBytes != null) add(row('mem', fmtBytes(m.memBytes)));
  if (m.gpu != null) add(bar('gpu', m.gpu, Math.round(m.gpu * 100) + '%'));
  if (m.gpuMem != null) add(bar('vram', m.gpuMem, Math.round(m.gpuMem * 100) + '%'));
  if (m.disk != null) add(bar('disk', m.disk, Math.round(m.disk * 100) + '%'));
  if (m.used != null && m.size != null)
    add(
      bar(
        'used',
        m.used > 1 ? m.used / m.size : m.used,
        fmtBytes(m.used > 1 ? m.used : m.used * m.size) + ' / ' + fmtBytes(m.size),
      ),
    );
  else if (m.size != null) add(row('size', fmtBytes(m.size)));
  if (m.rx != null || m.tx != null) add(row('net', `↓${fmtBitRate(m.rx || 0)} ↑${fmtBitRate(m.tx || 0)}`));
  if (m.dl != null) add(row('down', fmtRate(m.dl)));
  if (m.streams != null) add(row('streams', String(Math.round(m.streams))));
  if (m.playsToday != null) add(row('plays today', String(Math.round(m.playsToday))));
  if (m.clients != null) add(row('clients', String(Math.round(m.clients))));
  if (m.qps != null) add(row('queries', (m.qps >= 100 ? Math.round(m.qps) : m.qps.toFixed(1)) + '/s'));
  if (m.blocked != null) add(bar('blocked', m.blocked, Math.round(m.blocked * 100) + '%'));
  if (m.latency != null) add(row('latency', fmtLatency(m.latency)));
  if (m.queue != null) add(row('queue', String(Math.round(m.queue))));
  if (m.temp != null) add(bar('temp', (m.temp - 20) / 70, Math.round(m.temp) + '°C'));
  if (m.power != null) add(row('gpu power', fmtWatts(m.power)));
  if (m.load != null) add(row('load', m.load.toFixed(2)));
  if (m.uptime != null) add(row('uptime', fmtDur(m.uptime)));
  return h;
}

/**
 * Who a log line should name, when the actor is an agent other than the source itself (a subagent, a profile):
 * its label, a stable tint, and the target's label. Undefined means the plain source column.
 */
export function logWho(
  e: LabEvent,
  ents: ReadonlyMap<string, Entity>,
): { name: string; hue?: number; to?: string } | undefined {
  const a = e.actor ? ents.get(e.actor) : undefined;
  if (a?.kind !== 'agent') return undefined;
  const label = e.target ? ents.get(e.target)?.label : undefined;
  const to = label && !e.text.includes(label) ? label : undefined; // no arrow when the text already says it
  if (a.label === e.source && !to) return undefined;
  // The source's own agent keeps the default agent colour; only other agents (subagents, profiles) get a tint.
  return { name: a.label, hue: a.label === e.source ? undefined : agentHue(a.label), to };
}

/** What the boot intro counts from the first snapshot (never names: any lab reads the same). */
export interface BootCounts {
  hosts: number;
  work: number;
  sourcesOk: number;
  sources: number;
}

const n = (k: number, one: string, many: string) => `${k} ${k === 1 ? one : many}`;

/** The generic status lines the activity log prints while the HUD scans in. Zero counts are left out. */
export function bootLines(c: BootCounts): string[] {
  const out = ['core online'];
  if (c.hosts > 0) out.push(`${n(c.hosts, 'host', 'hosts')} linked`);
  if (c.work > 0) out.push(`${n(c.work, 'workload', 'workloads')} tracked`);
  if (c.sources > 0) out.push(`${c.sourcesOk}/${c.sources} sources reporting`);
  out.push('SYSTEMS ONLINE');
  return out;
}

export const MAX_CREW = 5;

/** What the crew strip says for an agent's `metrics.state` (0 idle, 1 working, 2 waiting). */
const CREW_WORD = ['idle', '', 'waiting'] as const; // working is the pulsing dot alone: names get the width
const CREW_CLS = ['idle', 'work', 'wait'] as const;

/**
 * The crew strip: one small row per agent (dot, name, state) once there is a subagent to tell apart. Sorted so what
 * needs attention comes first (waiting, working, done), capped at MAX_CREW with a "+N more" tail. Empty when there are
 * no subagents, so a lone agent costs the wall nothing.
 */
export function crewMarkup(agents: Entity[]): { html: string; rows: number } {
  const id = new Set(agents.map((a) => a.id));
  if (!agents.some((a) => a.parent !== undefined && id.has(a.parent))) return { html: '', rows: 0 };
  const code = (a: Entity) => Math.max(0, Math.min(2, a.metrics?.state ?? 0));
  const rank = [2, 1, 0]; // waiting, working, done
  const list = [...agents].sort(
    (a, b) => rank.indexOf(code(a)) - rank.indexOf(code(b)) || (a.label < b.label ? -1 : a.label > b.label ? 1 : 0),
  );
  let out = '';
  for (const a of list.slice(0, MAX_CREW)) {
    const c = code(a);
    const word = c === 0 && a.parent !== undefined && id.has(a.parent) ? 'done' : CREW_WORD[c]; // a finished subagent is done
    out += html`<div class="${CREW_CLS[c]}"><b>${a.label}</b>${raw(word ? html`<i>${word}</i>`.s : '')}</div>`.s;
  }
  const more = list.length - MAX_CREW;
  if (more > 0) out += html`<div class="more"><b>+${more} more</b></div>`.s;
  return { html: out, rows: Math.min(list.length, MAX_CREW) + (more > 0 ? 1 : 0) };
}
