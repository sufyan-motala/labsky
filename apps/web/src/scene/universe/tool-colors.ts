// Tool-call classes and their colours, three-free (hex strings) so the HUD, pulses and constellations can share it.
// The class is only ever a KIND (read/write/shell/net/agent/other), never what the call did.
import type { Tool } from '@labsky/model';
import { TOOL_HEX } from '../palette-hex.ts';

export const TOOLS: readonly Tool[] = ['read', 'write', 'shell', 'net', 'agent', 'other'];

/** One hue per class: the single shared table lives in palette-hex.ts (pulses and constellations agree). */
export const TOOL_HUE: Record<Tool, string> = TOOL_HEX;

/** Index of a class in TOOLS, or -1 for anything else (an old or hostile feed must not draw). */
export function toolIndex(t: string | undefined): number {
  return t === undefined ? -1 : (TOOLS as readonly string[]).indexOf(t);
}
