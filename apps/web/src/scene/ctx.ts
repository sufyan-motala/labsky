// What the scene modules share, passed explicitly instead of closed over. `uni` is replaced on a tier change (rebuild),
// so modules read `ctx.uni` each time and never keep their own reference.
import type { PerspectiveCamera } from 'three';
import type { Hud, Layout } from '../hud.ts';
import type { Backdrop } from './backdrop.ts';
import type { Universe } from './universe.ts';

export const FOV = 46;
/** tan(fov / 2): the camera / label maths in math.ts take it as a parameter. */
export const TAN = Math.tan((FOV * Math.PI) / 360);

export interface SceneCtx {
  camera: PerspectiveCamera;
  hud: Hud;
  backdrop: Backdrop;
  uni: Universe;
  /** The shader's point-size scale (materials.ts U.uScale): world size -> CSS px for labels. */
  uScale: { value: number };
  W: number; // scene box, CSS px
  H: number;
  pr: number; // pixel ratio in use
  lay: Layout; // where the HUD sits (top bar, terminal)
}
