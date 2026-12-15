// Tiny tagged-template HTML escaper: interpolations are escaped unless wrapped in raw().
// Why: the HUD renders labels from lab sources (container names, hostnames) as markup; escaping by default
// means a forgotten esc() cannot become script injection.

/** Markup that is already safe (produced by html`` or trusted constants); interpolated verbatim. */
export class Raw {
  readonly s: string;
  constructor(s: string) {
    this.s = s;
  }
  toString(): string {
    return this.s;
  }
}

/** Opt out of escaping for a string the caller knows is safe markup. */
export const raw = (s: string): Raw => new Raw(s);

const ENT: Record<string, string> = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' };

/** Escape text for element content and double-quoted attribute values. */
export function esc(s: string): string {
  return s.replace(/[&<>"]/g, (c) => ENT[c]!);
}

type Part = string | number | Raw | null | undefined | false | readonly Part[];

function part(v: Part): string {
  if (v instanceof Raw) return v.s;
  if (v == null || v === false) return '';
  if (Array.isArray(v)) {
    let o = '';
    for (const x of v as readonly Part[]) o += part(x);
    return o;
  }
  return esc(String(v));
}

/** html`<b>${label}</b>` -> Raw; nested html`` results and raw() pass through, everything else is escaped. */
export function html(strings: TemplateStringsArray, ...vals: Part[]): Raw {
  let o = strings[0]!;
  for (let i = 0; i < vals.length; i++) o += part(vals[i]!) + strings[i + 1]!;
  return new Raw(o);
}
