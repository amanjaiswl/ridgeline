import * as THREE from 'three';
import { SHADOW_REACH } from '../render/environment';
import { LAYER_METRES, terrainTexUniforms } from '../render/terrainTextures';

/** Shared sampling code. Two reads per tap; a pixel blends at most its two heaviest layers. */
const SAMPLING = /* glsl */ `
precision highp sampler2DArray;
uniform sampler2DArray uAlb, uNha;
uniform vec3 uMean[5];
uniform sampler2D uNoise, uStrata;
const float LAYER_M[5] = float[5](${LAYER_METRES.map(v => v.toFixed(3)).join(', ')});
struct Surf { vec3 a; vec2 n; float h; float ao; };   // albedo ÷ layer mean, tangent normal, height, occlusion
// The scan at 7× size gives metre-scale form out to the horizon; up close the true-scale scan is added on top,
// with two random offsets blended per region so the photo never visibly repeats.
Surf sampleLayer(int l, vec2 uv, vec2 dx, vec2 dy, float nearW) {
  float L = float(l);
  const float C = 0.137;
  vec2 uc = uv * C + 0.31;
  vec3 a = textureGrad(uAlb, vec3(uc, L), dx * C, dy * C).rgb / uMean[l];
  vec4 q = textureGrad(uNha, vec3(uc, L), dx * C, dy * C);
  if (nearW < 0.99) { // far away even the 7× tile shows as a grid: break it with the same scan at 40×
    vec2 uf = vec2(uv.x * 0.8 + uv.y * 0.6, uv.y * 0.8 - uv.x * 0.6) * 0.0243 + 0.7;
    vec3 far = textureGrad(uAlb, vec3(uf, L), dx * 0.0243, dy * 0.0243).rgb / uMean[l];
    a = mix(sqrt(a) * mix(vec3(1.0), far, 0.85), a, nearW);
  }
  if (nearW > 0.01) {
    float k = l == 4 ? textureLod(uNoise, uv * 0.047 + 0.68, 0.0).b * 38.0 : textureLod(uNoise, uv * 0.023 + L * 0.17, 0.0).b * 9.0, i = floor(k), f = fract(k);
    vec2 oa = sin(vec2(3.0, 7.0) * i), ob = sin(vec2(3.0, 7.0) * (i + 1.0));
    float bl = smoothstep(0.35, 0.65, f);
    vec3 an = vec3(0.0); vec4 qn = vec4(0.0);
    if (bl < 0.98) { an = textureGrad(uAlb, vec3(uv + oa, L), dx, dy).rgb; qn = textureGrad(uNha, vec3(uv + oa, L), dx, dy); }
    if (bl > 0.02) {
      vec3 a2 = textureGrad(uAlb, vec3(uv + ob, L), dx, dy).rgb; vec4 q2 = textureGrad(uNha, vec3(uv + ob, L), dx, dy);
      if (bl < 0.98) { an = mix(an, a2, bl); qn = mix(qn, q2, bl); } else { an = a2; qn = q2; }
    }
    an /= uMean[l];
    a = mix(a, an * mix(vec3(1.0), a, 0.5), nearW);
    q = vec4(mix(q.xy, qn.xy + (q.xy - 0.5) * 0.6, nearW), mix(q.zw, qn.zw, nearW));
  }
  return Surf(a, q.xy * 2.0 - 1.0, q.z, q.w);
}
struct Tex3 { vec3 a; vec3 n; float h; float ao; };   // same, with the normal in world space
Tex3 sampleWorld(int l, vec3 P, vec3 dPx, vec3 dPy, vec3 Ng, float nearW, float bump) {
  float sc = 1.0 / LAYER_M[l];
  if (l < 4) { // top-down; uv = (x, −z) keeps the tangent frame right-handed
    Surf s = sampleLayer(l, vec2(P.x, -P.z) * sc, vec2(dPx.x, -dPx.z) * sc, vec2(dPy.x, -dPy.z) * sc, nearW);
    return Tex3(s.a, normalize(Ng + bump * vec3(s.n.x, 0.0, -s.n.y)), s.h, s.ao);
  }
  // walls: biplanar, v = height so the scanned bedding stays level; one plane wherever it clearly dominates
  vec2 bw = Ng.xz * Ng.xz; bw = bw * bw + 1e-5; bw /= bw.x + bw.y; bw = smoothstep(0.25, 0.75, bw);
  nearW *= 1.0 - smoothstep(16.0, 42.0, distance(cameraPosition, P)); // wall scans have strong cracks: hand over to the large form sooner
  float sx = Ng.x >= 0.0 ? -1.0 : 1.0, sz = Ng.z >= 0.0 ? 1.0 : -1.0;
  Surf s1 = Surf(vec3(0.0), vec2(0.0), 0.0, 0.0), s2 = Surf(vec3(0.0), vec2(0.0), 0.0, 0.0);
  if (bw.x > 0.01) s1 = sampleLayer(4, vec2(P.z * sx, P.y) * sc, vec2(dPx.z * sx, dPx.y) * sc, vec2(dPy.z * sx, dPy.y) * sc, nearW);
  if (bw.y > 0.01) s2 = sampleLayer(4, vec2(P.x * sz, P.y) * sc, vec2(dPx.x * sz, dPx.y) * sc, vec2(dPy.x * sz, dPy.y) * sc, nearW);
  vec3 dn = vec3(0.0, s1.n.y, sx * s1.n.x) * bw.x + vec3(sz * s2.n.x, s2.n.y, 0.0) * bw.y;
  return Tex3(s1.a * bw.x + s2.a * bw.y, normalize(Ng + bump * dn), s1.h * bw.x + s2.h * bw.y, s1.ao * bw.x + s2.ao * bw.y);
}`;

const FRAG_SURFACE = (hole: string) => /* glsl */ `
vec3 tNw; float tAO;
{
  vec3 P = vWorldPos;
  ${hole}
  vec3 dPx = dFdx(P), dPy = dFdy(P);
  vec3 Ng = normalize(vWN);
  float dist = length(vViewPosition);
  float nearW = 1.0 - smoothstep(30.0, 85.0, dist);
  vec4 nzL = texture2D(uNoise, P.xz / 1180.0 + 0.37), nzM = texture2D(uNoise, P.xz / 97.0), nzS = texture2D(uNoise, P.xz / 8.7);
  float slope = 1.0 - Ng.y;
  float cliff = smoothstep(0.20, 0.42, slope + (nzM.r - 0.5) * 0.16);
  // smooth normals tip over at a ledge before the ground does: never project a wall onto a flat facet
  cliff *= 1.0 - smoothstep(0.80, 0.93, abs(normalize(cross(dPx, dPy)).y));
  vec3 base = vCol * vCol;
  base *= 0.72 + 0.56 * mix(nzL.r, nzM.g, 0.45);
  base = mix(base, base * vec3(1.10, 0.93, 0.80), nzL.g);

  // ---- bedding: a real stratigraphic column, gently warped, strongest on walls ----
  float rockness = clamp(1.0 - vMat.x - vMat.y, 0.0, 1.0);
  float warp = (nzL.b - 0.5) * 16.0 + (nzM.b - 0.5) * 2.6;
  vec4 st = texture2D(uStrata, vec2(0.5, (P.y + warp) / 96.0));
  // beds pinch out and fade along the wall instead of ruling lines across the map
  base *= mix(vec3(1.0), st.rgb * 3.0, max(rockness * 0.55, cliff) * (0.35 + 0.65 * smoothstep(0.32, 0.62, nzL.a * 0.5 + nzM.a * 0.5)));
  // desert varnish: dark mineral streaks running down the walls
  if (cliff > 0.02) {
    vec2 bw = Ng.xz * Ng.xz; bw /= bw.x + bw.y + 1e-5;
    float v1 = texture2D(uNoise, vec2(P.z / 71.0, P.y / 640.0)).r, v2 = texture2D(uNoise, vec2(P.x / 71.0, P.y / 640.0)).g;
    float varnish = smoothstep(0.50, 0.85, v1 * bw.x + v2 * bw.y) * cliff;
    base = mix(base, base * vec3(0.44, 0.40, 0.42), varnish * 0.65 * smoothstep(0.3, 0.6, nzM.g));
  }

  // ---- the trail, per pixel: one worn line wandering between loose margins, ruts, ragged edges ----
  float trailW = 0.0, worn = 0.0, track = 0.0;
  #ifndef BACKDROP
  if (vLight.z > 0.01) {
    float hw = vLight.w * 8.0, d = vTrail.x, s = vTrail.y;
    float line = (texture2D(uNoise, vec2(s / 310.0, 0.13)).r - 0.5) * hw * 1.1;
    trailW = 1.0 - smoothstep(hw - 0.9, hw + 0.35, abs(d) + (nzS.r - 0.5) * 2.2);
    trailW *= smoothstep(0.0, 0.35, vLight.z);
    worn = (1.0 - smoothstep(0.30, 0.95, abs(d - line) + (nzS.g - 0.5) * 0.8)) * trailW;
    if (dist < 45.0) {
      // tyre tracks: a few overlapping lines riders have left in the dust
      float t1 = abs(d - line - 0.16 * sin(s * 0.21)), t2 = abs(d - line * 0.6 + 0.35 + 0.22 * sin(s * 0.13 + 2.0));
      float w = 0.035 + dist * 0.0012;
      track = max(1.0 - smoothstep(w * 0.6, w * 1.4, t1), 0.7 * (1.0 - smoothstep(w * 0.6, w * 1.4, t2)));
      track *= trailW * (1.0 - smoothstep(20.0, 45.0, dist)) * (0.55 + 0.45 * smoothstep(0.35, 0.6, nzM.a));
      if (dist < 7.0) track *= 0.75 + 0.25 * step(0.4, fract(s * 22.0 + abs(d - line) * 14.0)); // tread blocks
    }
    base *= mix(vec3(1.0), mix(vec3(0.80, 0.70, 0.62), vec3(1.14, 1.10, 1.06), worn), trailW);
    base *= 1.0 - 0.30 * track;
  }
  #endif

  // ---- heaviest two photo layers ----
  float wt[5];
  float keep = 1.0 - cliff, edgeN = (nzS.b - 0.5) * 0.5;
  wt[0] = trailW * keep;
  wt[1] = vMat.y * (1.0 - trailW) * keep; wt[2] = vMat.z * (1.0 - trailW) * keep; wt[3] = (vMat.w + vMat.x) * (1.0 - trailW) * keep; wt[4] = cliff;
  int i1 = 0, i2 = 1; float w1 = wt[0], w2 = -1.0;
  if (wt[1] > w1) { i2 = 0; w2 = w1; i1 = 1; w1 = wt[1]; } else { w2 = wt[1]; }
  if (wt[2] > w1) { i2 = i1; w2 = w1; i1 = 2; w1 = wt[2]; } else if (wt[2] > w2) { i2 = 2; w2 = wt[2]; }
  if (wt[3] > w1) { i2 = i1; w2 = w1; i1 = 3; w1 = wt[3]; } else if (wt[3] > w2) { i2 = 3; w2 = wt[3]; }
  if (wt[4] > w1) { i2 = i1; w2 = w1; i1 = 4; w1 = wt[4]; } else if (wt[4] > w2) { i2 = 4; w2 = wt[4]; }
  float bump = mix(1.5, mix(1.0, 1.35, 1.0 - worn), nearW);
  Tex3 A = sampleWorld(i1, P, dPx, dPy, Ng, nearW, bump);
  if (w2 > 0.06) {
    Tex3 B = sampleWorld(i2, P, dPx, dPy, Ng, nearW, bump);
    // height blend: whichever surface stands higher shows through (sand fills cracks, rock pokes out)
    float ha = w1 + 0.55 * A.h, hb = w2 + 0.55 * B.h + edgeN * 0.3, m = max(ha, hb) - 0.18;
    float ba = max(ha - m, 0.0), bb = max(hb - m, 0.0), t = bb / (ba + bb);
    A.a = mix(A.a, B.a, t); A.n = normalize(mix(A.n, B.n, t)); A.ao = mix(A.ao, B.ao, t);
  }
  // the scans carry lichen and iron-stain hues from other places: keep their light and dark, take colour from this canyon
  A.a = mix(vec3(dot(A.a, vec3(0.30, 0.59, 0.11))), A.a, 0.35);
  A.n = normalize(mix(A.n, Ng, worn * 0.35));
  diffuseColor.rgb = clamp(base * mix(vec3(1.0), A.a, 0.9), 0.012, 0.62);
  tNw = A.n;
  tAO = mix(0.75, 1.0, A.ao) * (1.0 - 0.25 * track);
}`;

/** Replaces three's directional-light line: baked landscape shadow wherever the real shadow map doesn't reach. */
export const farShadow = (vis: string) => THREE.ShaderChunk.lights_fragment_begin.replace(
  'getDirectionalLightInfo( directionalLight, directLight );',
  `getDirectionalLightInfo( directionalLight, directLight );\ndirectLight.color *= mix(1.0, ${vis}, smoothstep(${(SHADOW_REACH * 0.75).toFixed(1)}, ${(SHADOW_REACH * 1.25).toFixed(1)}, length(vViewPosition)));`);

export function makeTerrainMaterial(rider: { value: THREE.Vector3 }, mode: 'near' | 'backdrop' | 'backdrop-hole', hole: { value: number } = { value: 0 }) {
  const m = new THREE.MeshLambertMaterial({ color: 0xffffff });
  m.customProgramCacheKey = () => 'terrain-' + mode;
  m.onBeforeCompile = shader => {
    shader.uniforms.uRider = rider; shader.uniforms.uHole = hole;
    Object.assign(shader.uniforms, terrainTexUniforms);
    const decl = `varying vec3 vCol; varying vec4 vMat; varying vec4 vLight; varying vec2 vTrail; varying vec3 vWorldPos; varying vec3 vWN;\n${mode === 'near' ? '' : '#define BACKDROP\n'}`;
    shader.vertexShader = shader.vertexShader
      .replace('#include <common>', `#include <common>\nattribute vec4 aCol; attribute vec4 aMat; attribute vec4 aLight; attribute vec2 aTrail;\n${decl}`)
      .replace('#include <begin_vertex>', '#include <begin_vertex>\nvWorldPos = (modelMatrix * vec4(position, 1.0)).xyz; vWN = normal; vCol = aCol.rgb; vMat = aMat; vLight = aLight; vTrail = aTrail;');
    shader.fragmentShader = shader.fragmentShader
      .replace('#include <common>', `#include <common>\n${decl}uniform vec3 uRider; uniform float uHole;\n${SAMPLING}`)
      .replace('#include <color_fragment>', FRAG_SURFACE(mode === 'backdrop-hole' ? 'if (distance(P.xz, uRider.xz) < uHole) discard;' : ''))
      .replace('#include <normal_fragment_maps>', 'normal = normalize((viewMatrix * vec4(tNw, 0.0)).xyz);')
      .replace('#include <lights_fragment_begin>', farShadow('vLight.x'))
      .replace('#include <aomap_fragment>', `
// where the sky is blocked, light arrives second-hand off the surrounding red rock instead
reflectedLight.indirectDiffuse *= tAO * mix(vec3(0.42, 0.27, 0.20), vec3(1.0), vLight.y);
reflectedLight.directDiffuse *= mix(1.0, tAO, 0.4);`);
  };
  return m;
}

/** Boulders and pebbles wear the same scanned sandstone as the walls, projected in world space. */
export function makeRockMaterial(fadeStart = 0, fadeEnd = 0) {
  const m = new THREE.MeshLambertMaterial({ color: 0xffffff });
  m.customProgramCacheKey = () => 'rock-' + fadeEnd;
  m.onBeforeCompile = shader => {
    Object.assign(shader.uniforms, terrainTexUniforms);
    const fade = fadeEnd > 0;
    shader.vertexShader = shader.vertexShader
      .replace('#include <common>', '#include <common>\nvarying vec3 vWorldPos; varying vec3 vWN; varying float vBase;')
      .replace('#include <begin_vertex>', `#include <begin_vertex>
${fade ? `transformed *= 1.0 - smoothstep(${fadeStart.toFixed(1)}, ${fadeEnd.toFixed(1)}, distance(instanceMatrix[3].xyz, cameraPosition));` : ''}
vWorldPos = (instanceMatrix * vec4(transformed, 1.0)).xyz; vWN = normalize(mat3(instanceMatrix) * normal); vBase = position.y;`);
    shader.fragmentShader = shader.fragmentShader
      .replace('#include <common>', `#include <common>\nvarying vec3 vWorldPos; varying vec3 vWN; varying float vBase;\n${SAMPLING}`)
      .replace('#include <color_fragment>', `#include <color_fragment>
vec3 rNw = normalize(vWN);
{
  float nw = 1.0 - smoothstep(18.0, 50.0, length(vViewPosition));
  vec3 rdx = dFdx(vWorldPos), rdy = dFdy(vWorldPos);
  Tex3 t = sampleWorld(rNw.y > 0.72 ? 3 : 4, vWorldPos, rdx, rdy, rNw, nw, 1.0);
  t.a = mix(vec3(dot(t.a, vec3(0.30, 0.59, 0.11))), t.a, 0.35);
  diffuseColor.rgb = clamp(diffuseColor.rgb * t.a * 1.05, 0.012, 0.6);
  rNw = t.n;
}`)
      .replace('#include <normal_fragment_maps>', 'normal = normalize((viewMatrix * vec4(rNw, 0.0)).xyz);')
      .replace('#include <aomap_fragment>', 'reflectedLight.indirectDiffuse *= 0.45 + 0.55 * smoothstep(-0.45, 0.5, vBase);');
  };
  return m;
}
