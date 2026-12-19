// Tool-call classes and their colours, three-free (hex strings) so the HUD, pulses and constellations can share it.
// The class is only ever a KIND (read/write/shell/net/agent/other), never what the call did.
import type { Tool } from '@labsky/model';

export const TOOLS: readonly Tool[] = ['read', 'write', 'shell', 'net', 'agent', 'other'];

/** One hue per class: cool = looking, warm = changing, green = shell, pink = network, lavender = delegating, grey = rest. */
export const TOOL_HUE: Record<Tool, string> = {
  read: '#7fd8ff',
  write: '#ffb547',
  shell: '#5fe0a8',
  net: '#ff6fb5',
  agent: '#c4b2ff',
  other: '#9aa7bd',
};

/** Index of a class in TOOLS, or -1 for anything else (an old or hostile feed must not draw). */
export function toolIndex(t: string | undefined): number {
  return t === undefined ? -1 : (TOOLS as readonly string[]).indexOf(t);
}
