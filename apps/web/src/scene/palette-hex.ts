// The shared status / accent colours, as plain hex strings: the single source of truth for the HUD stylesheet and the
// scene. No three.js import, so the entry chunk can use it; palette.ts builds its Color instances from these.
// Values are what style.css has always had as :root fallbacks (first paint is unchanged); `applyPaletteVars` writes
// them back at startup, so editing a value here is the only change needed. Not set here: the vars `.tv` overrides
// (--fg --dim --label --pill --line), because an inline value would beat the wall-mode class.

/** CSS custom property name (without `--`) -> colour. */
export const CSS_COLORS = {
  bg: '#02040a',
  faint: '#6f83a6', // >= 4.5:1 on the darkest and the brightest stage backdrop (test/contrast.test.ts)
  accent: '#7fd8ff',
  ok: '#5fe0a8',
  warn: '#ffb547',
  crit: '#ff4d5e',
  agent: '#b9a6ff',
} as const;

/** The scene's status tints (instanced bodies and glow read these). warn / crit are the HUD's values: one colour per status. */
export const SCENE_STATUS = { warn: CSS_COLORS.warn, crit: CSS_COLORS.crit, down: '#2c3442' } as const;

/** Lavender is reserved for agents: the scene body (brighter than the HUD dot, --agent). */
export const AGENT_HEX = '#c4b2ff';

/** Sets the shared CSS custom properties on `root` (call once at startup). */
export function applyPaletteVars(root: HTMLElement): void {
  const s = root.style;
  for (const k of Object.keys(CSS_COLORS) as (keyof typeof CSS_COLORS)[]) s.setProperty('--' + k, CSS_COLORS[k]);
}

/** Stable hue (degrees) for an agent name: a subagent keeps one colour in the log and on its comets and beams. */
export function agentHue(name: string): number {
  let h = 0;
  for (let i = 0; i < name.length; i++) h = (h * 31 + name.charCodeAt(i)) >>> 0;
  return (h * 137) % 360;
}

/** Saturation / lightness shared by the log tint and the scene tint, so the two read as one colour. */
export const AGENT_TINT_S = 0.85;
export const AGENT_TINT_L = 0.74;
export const agentCss = (hue: number): string => `hsl(${hue} ${AGENT_TINT_S * 100}% ${AGENT_TINT_L * 100}%)`;

/**
 * Tool-call pulse colours (one per `LabEvent.tool` class). Okabe-Ito-derived so they stay apart for the common
 * colour-vision deficiencies, and none sits near the status colours (red / amber / grey) or agent lavender.
 * `agent` (a delegation) is white-hot, `other` a pale ice so it reads as "unclassified".
 */
export const TOOL_HEX = {
  read: '#56b4e9', // sky blue
  write: '#e86fb4', // reddish purple
  shell: '#2fd6a0', // bluish green
  net: '#c4f24a', // lime
  agent: '#ffffff',
  other: '#bfe3ff',
} as const;
