// Materials are plain three.js objects until a renderer compiles them, so uniforms, blending and shader source are
// testable without WebGL. Not covered (needs a GL context): that the GLSL actually compiles, and skyMaterial's texture
// sampling; skyMaterial is checked only for its flags.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { AdditiveBlending, BackSide, Color, DoubleSide, MeshBasicMaterial, ShaderMaterial, Texture } from 'three';
import {
  U,
  bodyMaterial,
  edgeMaterial,
  glowMaterial,
  haloMaterial,
  orbitDustMaterial,
  rippleMaterial,
  skyMaterial,
  starMaterial,
  sunMaterial,
  wanMaterial,
} from '../src/scene/materials.ts';

const keys = (m: ShaderMaterial) => Object.keys(m.uniforms).sort();
const SHARED = ['uNear', 'uPR', 'uScale', 'uTime'];
const additive = (m: ShaderMaterial) => {
  assert.equal(m.blending, AdditiveBlending);
  assert.equal(m.transparent, true);
  assert.equal(m.depthWrite, false);
};
/** Every `uniform` name declared in either shader stage (handles `uniform float a, b;`). */
function declared(m: ShaderMaterial): Set<string> {
  const out = new Set<string>();
  for (const src of [m.vertexShader, m.fragmentShader]) {
    for (const d of src.matchAll(/uniform\s+\w+\s+([^;]+);/g)) for (const n of d[1].split(',')) out.add(n.trim());
  }
  return out;
}

const all: Array<[string, () => ShaderMaterial]> = [
  ['orbitDust', orbitDustMaterial],
  ['glow', () => glowMaterial()],
  ['star', starMaterial],
  ['wan', wanMaterial],
  ['body', bodyMaterial],
  ['ripple', () => rippleMaterial()],
  ['halo', () => haloMaterial(new Color('#fff'), 3, 1, 1.2)],
  ['sun', sunMaterial],
  ['edge', edgeMaterial],
];

test('every shader material has a main() in both stages and the colour-space tail', () => {
  for (const [name, make] of all) {
    const m = make();
    assert.ok(m instanceof ShaderMaterial, name);
    for (const src of [m.vertexShader, m.fragmentShader]) assert.match(src, /void main\(\)/, name);
    assert.match(m.fragmentShader, /#include <tonemapping_fragment>/, name);
    assert.match(m.fragmentShader, /#include <colorspace_fragment>/, name);
    assert.match(m.fragmentShader, /gl_FragColor/, name);
    assert.match(m.vertexShader, /gl_Position/, name);
    assert.doesNotMatch(m.fragmentShader + m.vertexShader, /\$\{/, `${name}: unresolved template placeholder`);
  }
});

test('every uniform a shader declares has a value, and every non-shared uniform is declared', () => {
  for (const [name, make] of all) {
    const m = make();
    const decl = declared(m);
    // Built-ins three injects (modelViewMatrix, ...) are not `uniform` lines in our source, so the sets compare directly.
    for (const d of decl) assert.ok(d in m.uniforms, `${name}: declares ${d} but provides no value`);
    // The shared set U is spread into most materials; not every shader reads every shared uniform.
    for (const k of Object.keys(m.uniforms))
      assert.ok(decl.has(k) || k in U, `${name}: provides ${k} but no shader declares it`);
  }
});

test('shared uniforms U: one object per key, reused (not copied) by the point/sprite materials', () => {
  assert.deepEqual(Object.keys(U).sort(), SHARED);
  for (const make of [
    orbitDustMaterial,
    () => glowMaterial(),
    starMaterial,
    wanMaterial,
    bodyMaterial,
    () => rippleMaterial(),
  ]) {
    const m = make();
    for (const k of SHARED) assert.equal(m.uniforms[k], U[k as keyof typeof U], k);
  }
  // sun and edge only share the clock.
  assert.equal(sunMaterial().uniforms.uTime, U.uTime);
  assert.equal(edgeMaterial().uniforms.uTime, U.uTime);
  U.uTime.value = 12.5;
  assert.equal(glowMaterial().uniforms.uTime.value, 12.5);
  U.uTime.value = 0;
});

test('orbitDustMaterial: uniforms, attributes, additive', () => {
  const m = orbitDustMaterial();
  assert.deepEqual(keys(m), [...SHARED, 'uBright', 'uCore', 'uHeat', 'uTint', 'uTintAmt'].sort());
  additive(m);
  assert.match(m.vertexShader, /attribute vec3 aMisc/);
  assert.match(m.vertexShader, /attribute vec3 color/);
  assert.match(m.vertexShader, /gl_PointSize/);
  assert.ok(m.uniforms.uTint.value instanceof Color);
});

test('glowMaterial / rippleMaterial: maxPx is baked into the point-size clamp', () => {
  assert.match(glowMaterial().vertexShader, /clamp\(px, 0\.0, 220\.0\)/);
  assert.match(glowMaterial(64).vertexShader, /clamp\(px, 0\.0, 64\.0\)/);
  assert.match(rippleMaterial().vertexShader, /clamp\(px, 0\.0, 600\.0\)/);
  assert.match(rippleMaterial(90.5).vertexShader, /clamp\(px, 0\.0, 90\.5\)/);
  assert.match(glowMaterial().vertexShader, /attribute float size/);
  assert.match(rippleMaterial().vertexShader, /attribute float aW/);
  additive(glowMaterial());
  additive(rippleMaterial());
});

test('starMaterial: fixed pixel size attribute, additive', () => {
  const m = starMaterial();
  assert.deepEqual(keys(m), SHARED);
  additive(m);
  assert.match(m.vertexShader, /attribute vec3 aMisc/);
});

test('wanMaterial: gateway/colour uniforms with the documented defaults', () => {
  const m = wanMaterial();
  assert.deepEqual(keys(m), [...SHARED, 'uA', 'uB', 'uGain', 'uRx', 'uTx', 'uRxRun', 'uTxRun', 'uRxC', 'uTxC'].sort());
  additive(m);
  assert.match(m.vertexShader, /attribute vec3 aLane/);
  assert.equal(m.uniforms.uGain.value, 1);
  assert.equal(m.uniforms.uRxC.value.getHexString(), '5fd8ff');
  // Each call owns its vectors: one WAN stream must not move another.
  assert.notEqual(wanMaterial().uniforms.uA, m.uniforms.uA);
});

test('bodyMaterial: opaque (not additive), instanced attributes, agent branch', () => {
  const m = bodyMaterial();
  assert.deepEqual(keys(m), SHARED);
  assert.equal(m.blending, 1 /* NormalBlending */);
  assert.equal(m.transparent, false);
  assert.match(m.vertexShader, /attribute vec4 aInfo/);
  assert.match(m.vertexShader, /instanceMatrix/);
  assert.match(m.vertexShader, /instanceColor/);
  assert.match(m.fragmentShader, /vI\.z > 0\.5/);
});

test('haloMaterial: arcs/inner/outer flow into uniforms; double-sided additive; own colour object', () => {
  const c = new Color('#ff0000');
  const m = haloMaterial(c, 5, 1.1, 1.4);
  assert.deepEqual(keys(m), ['uArcs', 'uColor', 'uDim', 'uIn', 'uOut', 'uSpin', 'uThink']);
  additive(m);
  assert.equal(m.side, DoubleSide);
  assert.equal(m.uniforms.uArcs.value, 5);
  assert.equal(m.uniforms.uIn.value, 1.1);
  assert.equal(m.uniforms.uOut.value, 1.4);
  assert.equal(m.uniforms.uColor.value, c);
  assert.equal(m.uniforms.uDim.value, 1);
});

test('sunMaterial: quad uniforms, shares only the clock', () => {
  const m = sunMaterial();
  assert.deepEqual(keys(m), ['uBright', 'uCore', 'uPulse', 'uSize', 'uTime']);
  additive(m);
  assert.equal(m.uniforms.uSize.value, 9);
  assert.equal(m.uniforms.uCore.value, 0.14);
});

test('edgeMaterial: dash attributes, dim uniform, additive', () => {
  const m = edgeMaterial();
  assert.deepEqual(keys(m), ['uDim', 'uTime']);
  additive(m);
  for (const a of ['aU', 'aSpd']) assert.match(m.vertexShader, new RegExp(`attribute \\w+ ${a}`));
});

test('skyMaterial: back-faced unlit map that ignores depth and fog', () => {
  const tex = new Texture();
  const m = skyMaterial(tex);
  assert.ok(m instanceof MeshBasicMaterial);
  assert.equal(m.map, tex);
  assert.equal(m.side, BackSide);
  assert.equal(m.depthWrite, false);
  assert.equal(m.fog, false);
});
