import { G } from '../core/math';

/**
 * Jump design maths (horizontal distance x from the lip, height relative to the lip).
 * Trajectory: y = x·tanθ − g·x² / (2v²cos²θ)
 * Landing slope tangent to the vMin trajectory at the landing point:
 *   tanφ = tanθ − g·x / (v²cos²θ)
 */
export function trajY(x: number, v: number, theta: number): number {
  const c = Math.cos(theta);
  return x * Math.tan(theta) - (G * x * x) / (2 * v * v * c * c);
}

export function trajSlope(x: number, v: number, theta: number): number {
  const c = Math.cos(theta);
  return Math.tan(theta) - (G * x) / (v * v * c * c);
}

/** Minimum lip speed to clear a gap of length x landing h metres below the lip (h > 0 = lower). */
export function minSpeedForGap(x: number, thetaDeg: number, h = 1.0): number {
  const th = (thetaDeg * Math.PI) / 180, c = Math.cos(th);
  return Math.sqrt((G * x * x) / (2 * c * c * (x * Math.tan(th) + h)));
}

/** Horizontal distance at which the trajectory has dropped H metres below the lip. */
export function distanceForDrop(H: number, v: number, theta: number): number {
  const c = Math.cos(theta);
  const a = G / (2 * v * v * c * c);
  const b = Math.tan(theta);
  // a x² − b x − H = 0
  return (b + Math.sqrt(b * b + 4 * a * H)) / (2 * a);
}

export interface LandingLine { x0: number; y0: number; slope: number; }

/** Where the trajectory with speed v meets a straight landing line (x ≥ line.x0). */
export function landingIntersection(v: number, theta: number, line: LandingLine): number {
  const f = (x: number) => trajY(x, v, theta) - (line.y0 + line.slope * (x - line.x0));
  let lo = line.x0, hi = line.x0 + 1;
  if (f(lo) < 0) return line.x0; // already below the line: cased into the knuckle
  while (f(hi) > 0 && hi < 500) hi *= 1.5;
  for (let i = 0; i < 60; i++) {
    const m = 0.5 * (lo + hi);
    if (f(m) > 0) lo = m; else hi = m;
  }
  return 0.5 * (lo + hi);
}

/** Velocity component perpendicular to the landing line at touchdown (m/s). */
export function landingVPerp(v: number, theta: number, line: LandingLine): { x: number; vPerp: number } {
  const x = landingIntersection(v, theta, line);
  const vx = v * Math.cos(theta);
  const vy = v * Math.sin(theta) - (G * x) / vx;
  const n = Math.hypot(1, line.slope);
  const vPerp = Math.abs((-line.slope * vx + vy) / n);
  return { x, vPerp };
}

export interface JumpDesign {
  kind: 'gap' | 'drop';
  lipS: number;          // course distance of the lip
  angleDeg: number;      // lip angle above horizontal
  vMin: number;          // design speed range (m/s)
  vMax: number;
  gap?: number;          // gap length (kind 'gap')
  dropH?: number;        // drop height (kind 'drop')
}

export interface JumpGeometry {
  kind: 'gap' | 'drop';
  theta: number;
  kickerLen: number;
  yLip: number;          // relative to kicker start
  xLand: number;         // landing start, from lip
  yLand: number;         // relative to lip
  /** Curved landing surface: heights relative to the lip, sampled every LAND_DX from xLand. */
  landing: Float32Array;
  landSlope: number;     // slope at the end of the landing
  landLen: number;
  runoutLen: number;
  totalLen: number;      // from kicker start to end of run-out
}

export const LAND_DX = 0.05;
/** The landing starts this far below the vMin path, so riders in the speed window touch down ≈1–2 m
 * past the knuckle with the whole wheelbase (1.27 m) over the landing. */
export const KNUCKLE_DROP = 0.8; // gaps (drops use 0.55: their void is a shelf, no edge to clip)

/** Speed whose trajectory passes through (x, y) (relative to the lip). */
export function speedThrough(x: number, y: number, theta: number): number {
  const c = Math.cos(theta);
  const denom = 2 * c * c * (x * Math.tan(theta) - y);
  return denom > 0 ? Math.sqrt((G * x * x) / denom) : Infinity;
}

/** Target impact velocity normal to the landing (m/s) — "equivalent fall height" ≈ v²/2g ≈ 7 cm. */
export const LAND_VPERP = 1.2;
export const LAND_VPERP_MAX = 2.8;
/** Landings never get steeper than this (big built freeride landings top out ≈ 40–45°). */
export const MAX_LAND_SLOPE = -Math.tan((42 * Math.PI) / 180);

/**
 * Landing shaped so that every speed in [vMin, vMax] touches down with v⊥ ≈ LAND_VPERP:
 * march forward; at each point find the speed that arrives there, and set the surface angle
 * slightly shallower than that trajectory: β = α + asin(v⊥ / |v|).
 */
export function designJump(d: JumpDesign, approachSlope: number, vPerpTarget = LAND_VPERP): JumpGeometry {
  const theta = (d.angleDeg * Math.PI) / 180;
  const kickerLen = d.kind === 'gap' ? 4.5 : 3.0;
  const m1 = Math.tan(theta);
  const yLip = ((approachSlope + m1) / 2) * kickerLen;
  // gap: the void is exactly the gap; drop: the landing starts close under the face (step-down), so even
  // riders rolling off slowly (rear wheel still on the lip) touch down on its shallow top
  const xLand = d.kind === 'gap' ? d.gap! : Math.max(1.2, distanceForDrop(d.dropH!, d.vMin, theta) * 0.4);
  const yLand = trajY(xLand, d.vMin, theta) - (d.kind === 'gap' ? KNUCKLE_DROP : 0.55);
  const vLow = speedThrough(xLand, yLand, theta);
  const ys: number[] = [];
  let x = xLand, y = yLand, m = trajSlope(xLand, vLow, theta);
  const vEnd = d.vMax * 1.06;
  for (let k = 0; k < 20000; k++) {
    ys.push(y);
    const v = speedThrough(x, y, theta);
    if (!(v < vEnd)) break;
    const vx = v * Math.cos(theta);
    const vy = v * Math.sin(theta) - (G * x) / vx;
    const sp = Math.hypot(vx, vy);
    const alpha = Math.atan2(vy, vx);
    // gentle at the sweet spot (vMin), firmer toward vMax: keeps landings a sane length
    const u = Math.min(Math.max((v - vLow) / (d.vMax - vLow), 0), 1.2);
    const target = vPerpTarget + (LAND_VPERP_MAX - vPerpTarget) * u;
    const want = Math.max(Math.tan(alpha + Math.asin(Math.min(target / sp, 0.6))), MAX_LAND_SLOPE);
    // a rider already rolling on the landing (fastest case: vMax from the lip, plus the drop since)
    // must stay planted: the surface may only steepen as fast as v²κ ≤ 0.6·g·cosβ allows
    const ang = Math.atan(m);
    const vRoll2 = d.vMax * d.vMax + 2 * G * Math.max(-y, 0);
    const minAng = ang - (0.6 * G * Math.cos(ang) / vRoll2) * LAND_DX * Math.sqrt(1 + m * m);
    m = Math.max(want, Math.tan(minAng));
    y += m * LAND_DX;
    x += LAND_DX;
  }
  // short straight extension (rear wheel of an overshooting rider), then straight into the run-out
  for (let k = 0; k < 1.5 / LAND_DX; k++) { y += m * LAND_DX; ys.push(y); }
  const landing = Float32Array.from(ys);
  const landLen = (landing.length - 1) * LAND_DX;
  // concave run-out back to trail grade: path curvature κ ≈ Δangle/len, keep v²κ ≲ 1 g at exit speed
  const vExit = Math.sqrt(d.vMax * d.vMax + 2 * G * Math.max(-y, 0)) * 0.9;
  const dAng = Math.abs(Math.atan(m) - Math.atan(approachSlope));
  const runoutLen = Math.min(Math.max((dAng * vExit * vExit) / G, 12), 60);
  return { kind: d.kind, theta, kickerLen, yLip, xLand, yLand, landing, landSlope: m, landLen, runoutLen, totalLen: kickerLen + xLand + landLen + runoutLen };
}

/** Landing surface height (relative to lip) at distance x from the lip, x ≥ xLand. */
export function landingY(g: JumpGeometry, x: number): number {
  const f = (x - g.xLand) / LAND_DX;
  const i = Math.max(0, Math.min(g.landing.length - 2, Math.floor(f)));
  const t = Math.min(Math.max(f - i, 0), 1);
  return g.landing[i] * (1 - t) + g.landing[i + 1] * t;
}

/** Fly a trajectory onto the designed landing: touchdown x and v⊥ (no drag). */
export function simulateLanding(g: JumpGeometry, v: number): { x: number; vPerp: number } {
  const vx = v * Math.cos(g.theta);
  for (let x = g.xLand; x <= g.xLand + g.landLen; x += 0.01) {
    if (trajY(x, v, g.theta) <= landingY(g, x)) {
      const vy = v * Math.sin(g.theta) - (G * x) / vx;
      const m = (landingY(g, x + 0.1) - landingY(g, x)) / 0.1;
      return { x, vPerp: Math.abs((-m * vx + vy) / Math.hypot(1, m)) };
    }
  }
  return { x: Infinity, vPerp: Infinity };
}
