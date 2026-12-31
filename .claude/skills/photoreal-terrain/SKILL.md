---
name: photoreal-terrain
description: Photoreal outdoor rendering for Ridgeline (three.js WebGL2) — terrain materials, procedural noise maths, lighting/exposure, atmosphere, GoPro post. Use whenever changing how the world LOOKS: terrain shader, textures, rocks/scatter, sky, sun, fog, tone mapping, colour values, post-processing, or terrain shape noise.
---

# Photoreal terrain & lighting — Ridgeline

Goal: every frame should read as **real GoPro footage of a red-rock desert**, not CG. Judge every change against a
real photo, not against the previous build. Distilled from iq (iquilezles.org), Heitz–Neyret / Mikkelsen hex tiling,
Hillaire atmosphere, Frostbite PBR, Ghost Recon Wildlands terrain, Seascape (TDM), Mochie shaders, Scape, Outerra.

## Licence rules (public web game)
- Copy code OK: FastNoiseLite (MIT, npm `fastnoise-lite`, installed), OpenSimplex2 (CC0), Mochie shaders (MIT, keep notice),
  Wombat (permissive, credit Brian Sharpe in README), Poly Haven / ambientCG assets (CC0).
- **Ideas only, never paste code**: Shadertoy shaders unless the header says MIT (default CC BY-NC-SA — Seascape is),
  Scape (GPL-3), Outerra (blog). iq article *formulas* are maths — reimplement freely.
- Every downloaded asset goes through `scripts/fetch-textures.mjs` and is listed in `public/textures/CREDITS.md`.

## The 10 "cartoon" tells and their fixes
1. Saturated/bright albedo → clamp linear albedo to **0.03–0.55** (see table). Never sRGB 220/90/40-style values.
2. LDR / ACES hue shift → **AgX** tone mapping, physical-ish light ratios, exposure not albedo for brightness. Never tone-map twice.
3. Grey ambient → sky-derived ambient + warm red-rock bounce; shadows cool (~9000 K), sun warm (~3500 K).
4. Hard/no far shadows → CSM near, baked heightfield horizon/sun-visibility per chunk far.
5. No aerial perspective → per-channel extinction; 5–20 km ridges lose 50–80 % contrast, fog colour == horizon sky colour.
6. Visible tiling → break at **50 m / 5 m / 0.5 m**: macro noise tint, stochastic (2-tap iq or 3-tap hex) sampling, detail normal.
7. Blobby noise forms → derivative fbm (erosion), ridged `1-|n|`, terracing/strata, slope-driven cliffs.
8. Linear cross-fades → **height blend** layers (sand fills cracks).
9. Empty ground → talus boulders at slope breaks, pebbles on trail, sparse shrubs with contact AO, rut decals.
10. Floaty perfect camera → helmet sway, vibration, short shutter (little motion blur), auto-exposure, barrel distortion, CA, grain, sharpening.

## Reference values
| Surface | linear RGB | roughness |
|---|---|---|
| Red Entrada/Navajo | 0.45, 0.12, 0.05 | 0.85–0.95 |
| Bleached Navajo | 0.50, 0.42, 0.30 | 0.85–0.95 |
| Desert varnish | 0.05, 0.035, 0.03 | 0.55–0.75 |
| Red dune sand | 0.45, 0.24, 0.13 | 0.95–1 |
| Packed trail dirt | 0.28, 0.18, 0.12 | 0.9 (polished line 0.7) |
| Sagebrush / juniper | 0.10,0.11,0.08 / 0.04,0.06,0.035 | 0.8 / 0.75 |

Scales: cross-bed sets 1–20 m, laminae 1–5 cm dipping 20–30°, joints 3–15 m, boulders 0.3–3 m, pebbles 2–60 mm.
Golden hour (sun 5–12°): sun:sky ≈ 3:1, EV100 ≈ 12–13 (canyon shadow ≈ 10). Sun disc 0.53° → penumbra ≈ 0.0093 × occluder distance.
Atmosphere (Hillaire): Rayleigh β = (5.802, 13.558, 33.1)e-6 /m, H=8 km; Mie β_s 3.996e-6, β_e 4.44e-6, H=1.2 km, g 0.8; desert haze ×2–4 Mie.

## Maths cookbook (GLSL)
Value noise with derivatives (iq):
```glsl
vec3 noised(vec2 x){ vec2 i=floor(x), w=fract(x);
  vec2 u=w*w*w*(w*(w*6.-15.)+10.), du=30.*w*w*(w*(w-2.)+1.);
  float a=hash(i),b=hash(i+vec2(1,0)),c=hash(i+vec2(0,1)),d=hash(i+vec2(1,1));
  float k1=b-a,k2=c-a,k4=a-b-c+d;
  return vec3(a+k1*u.x+k2*u.y+k4*u.x*u.y, du*vec2(k1+k4*u.y,k2+k4*u.x)); }
```
Erosion fbm: `d += n.yz; a += b*n.x/(1.+k*dot(d,d)); b*=.5; p = mat2(.8,-.6,.6,.8)*p*2.;` (k 0.5–2).
Domain warp: `q=(fbm(p),fbm(p+(5.2,1.3))); h=fbm(p+4.*q)` — |q| is a free colour/strata mask.
Terrace: `h = floor(h/s)*s + s*smoothstep(0.,1.,pow(fract(h/s),k))`. Strata index: `y + A*fbm(xz/160)`.
Stochastic tiling (iq, 2 taps): `k=noise(uv*.05)*8; i=floor(k); f=fract(k); oa=sin(vec2(3,7)*i); ob=sin(vec2(3,7)*(i+1.));`
sample both with **textureGrad(uv, dFdx(uv), dFdy(uv))**, blend `smoothstep(.2,.8,f-.1*sum(a-b))`. Reuse the same offsets for albedo/normal/ARM.
Height blend: `ma=max(h_i+w_i)-0.15; b_i=max(h_i+w_i-ma,0); col=Σc_i b_i/Σb_i`.
Biplanar/triplanar + UDN: weights `pow(abs(N),4)`, `t = vec3(tn.xy + N.zy, N.x)` per axis, flip x by sign(N.axis); planar only on flats.
Fog with sun inscatter: `fogCol = mix(horizonSky, sunTint, pow(max(dot(rd,L),0),8)); col = col*exp(-t*be) + fogCol*(1-exp(-t*bi))`, `be ∝ (0.6,0.8,1.2)`.
Outdoor 3-light (iq): sun·shadow (warm penumbra `pow(sha, vec3(1,1.2,1.5))`), sky·(0.5+0.5N.y)·AO (cool), back-bounce·AO (orange-red). Never AO the sun term.
Normal-epsilon grows with distance (Seascape idea): detail normals fade to 0 by ~40 m; far terrain gets *stronger* macro normals.

## Project conventions
- Budget: 60 fps on an Intel Iris Xe. At most two photo layers per pixel, one merged lens/tonemap pass (`src/render/post.ts`: AgX + sRGB,
  so the renderer itself stays NoToneMapping), Lambert terrain, R11F_G11F_B10F target. Tiers and adaptive scale: `src/core/quality.ts`.
- Terrain shader: `src/terrain/terrainMaterial.ts` (near / backdrop / backdrop-hole). Textures: `src/render/terrainTextures.ts`.
  Layer order = `ASSETS` in `scripts/fetch-textures.mjs`: 0 trail, 1 sand, 2 ledge, 3 slickrock, 4 cliff. Natural scans only: "pavement"
  and "wall" scans show masonry joints.
- `installAtmosphere()` replaces three's fog chunks and must run before any material compiles. Only lit materials may use fog:
  give Basic/Shader materials `fog: false`, or they fail to compile.
- `SAMPLING` is injected before three's varyings exist: inside it use `distance(cameraPosition, P)`, not `vViewPosition`.
- Macro colour (`terrainColor` in `src/terrain/heightfield.ts`) is the art direction; scans contribute light/dark, hue is mostly removed.
- Everything on screen during a ride must be compiled AND drawn once behind the loading bar (`main.ts` warm-up), or Direct3D stalls.
- Physics collides with the CPU heightfield: **visual-only detail goes in normal maps, never in heights** (micro-relief < 4 cm).
- Verify on the REAL GPU: `npm run build && npx vite preview`, then WINDOWS node (command at the top of `scripts/bench.mjs`; `RIDE=40` rides
  continuously and takes full-page shots). Linux Chromium renders black on this GPU, swiftshader fps means nothing. Read the
  `errors:` line: a broken shader still reports a great frame rate. Check whether the laptop is on battery: it cuts GPU power ~3×.
