// Named colours and tuning constants for the universe. Shared Color instances are read-only by convention:
// per-frame code copies them into scratch colours, never mutates them.
import { Color } from 'three';
import { AGENT_HEX, AGENT_TINT_L, AGENT_TINT_S } from './palette-hex.ts';

// Single source of truth for the colours shared with the HUD stylesheet: palette-hex.ts (three-free, so the entry
// chunk can apply them as CSS custom properties). Re-exported here for the scene.
export { AGENT_HEX, CSS_COLORS, SCENE_STATUS, applyPaletteVars } from './palette-hex.ts';

export const TAU = Math.PI * 2;
/** Golden angle: spreads belt / disc members evenly without visible spokes. */
export const GOLDEN = Math.PI * (3 - Math.sqrt(5));

// ---- Instanced mesh slots (Body.mesh)
export const MESH_PLANET = 0;
export const MESH_MOON = 1;
export const MESH_NONE = 2; // drawn by something else (sun, galaxy points, glow only)

// ---- Pool sizes: fixed so steady state allocates nothing
export const COMETS = 40;
export const TAIL = 14; // points per comet tail
export const BEAMS = 8; // persistent light threads for events (agent actions draw these)
export const BEAM_PTS = 96;
export const MAX_SPARKS = 160; // DNS query sparks
export const MAX_METEORS = 24; // blocked DNS queries falling from the gateway
export const METEOR_TAIL = 10; // points per meteor
export const MAX_RIPPLES = 96;
export const MAX_TRAILS = 32; // orbit trails

// ---- Timings (seconds) and sun geometry
export const SPARK_LIFE = 1.5;
export const NOVA_S = 3.6; // supernova: shock rings + white-hot flash
export const DEPLOY_S = 2.4; // deploy: double gold ring
export const SUN_R = 0.6;
export const CORONA = 8; // corona sprite size; its core fraction is SUN_R / (CORONA / 2)

// ---- Event / effect colours
export const WARM = new Color('#ffe0b0');
export const WHITE = new Color(1, 1, 1);
export const PINK = new Color('#ff7ab0');
export const AMBIENT = new Color('#7fc8ff');
export const ORANGE = new Color('#ff8a3d');
export const NEUTRAL = new Color('#cfe2ff'); // info events: no severity colour
export const AGENT_C = new Color(AGENT_HEX); // lavender is reserved for agents
export const DL_C = new Color('#7fe6ff');
export const GPU_C = new Color('#78ffc0');
export const DEPLOY_C = new Color('#ffcf6b'); // a deploy: a golden comet
export const NOVA_HOT = new Color('#fff1e6'); // a supernova's white-hot core
export const SPARK_C = new Color('#bfe9ff');
export const METEOR_HEAD = new Color('#fff0d8'); // a meteor's white-hot head...
export const METEOR_C = new Color('#ff6a3a'); // ...cooling to an ember-red tail
export const COOL = new Color('#b9d4ff');
export const ORBIT_C = new Color('#8fa8d8');
export const PROBE_C = new Color('#9fe8d0');
export const TETHER_C = new Color('#a58cff'); // agent -> workload tethers
export const LINK_C = new Color('#3fe0ff');
export const HOT = new Color('#ffb27a');

const TINT_C = new Color();
/** A subagent's identity colour (same hue as its log name). One shared Color: callers copy it straight away. */
export function agentTint(hue: number): Color {
  return TINT_C.setHSL(hue / 360, AGENT_TINT_S, AGENT_TINT_L);
}
