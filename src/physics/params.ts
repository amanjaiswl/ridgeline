import { Surface } from '../terrain/course';

/**
 * Bike + rider parameters. Real-world starting values (see plan §1); everything is
 * live-tunable from the dev panel (press G).
 */
export const P = {
  // masses / inertia (bike 16 kg + rider 75 kg)
  mass: 91,
  inertiaPitch: 24,   // kg·m² about lateral axis
  inertiaYaw: 14,
  inertiaRoll: 18,
  comHeight: 0.95,    // CoM above ground at sag (m)

  // geometry
  wheelbase: 1.27,
  comToFront: 0.68,   // horizontal CoM→front axle (rear-biased weight like real riders)
  wheelRadius: 0.37,  // 29"
  headAngleDeg: 63.5,
  maxSteerLowSpeed: 0.55, // rad
  maxSteerHighSpeed: 0.1,
  maxSteerRate: 8,      // rad/s — bars can't snap (steering inertia + rider arms)

  // suspension (wheel rates)
  travelF: 0.17, travelR: 0.18,
  sagF: 0.22, sagR: 0.28,
  progression: 1.6,       // spring rate multiplier at full travel = 1 + progression
  zetaComp: 0.28, zetaReb: 0.42,
  bumpStop: 120000,
  maxWheelForce: 9500,    // N — caps bottom-out spikes (≈10 g of wheel load); deeper hits are the frame collider's job

  // tyres
  pacB: 10, pacC: 1.3, pacE: 0.2,
  crr: [0.02, 0.022, 0.06, 0.15] as number[],     // by Surface
  muPeak: [1.1, 0.8, 0.55, 0.42] as number[],
  muSlide: [0.85, 0.65, 0.45, 0.36] as number[],
  brakeMaxF: 1500, brakeMaxR: 700,   // N at the contact patch
  brakeAssist: 0.93,                 // rider modulation: cap brake force at this fraction of grip (1 = allow lock-ups)

  rearReserve: 0.3,                  // front brake fades once the rear wheel carries less than this share of the weight
  slideFree: 0.09, slideKp: 60, slideKd: 4, // slide catch: free sideslip (rad), then rad/s² per rad and yaw damping

  // rider power & aero
  pedalPower: 750,    // W (short sprint)
  pedalMaxForce: 420, // N
  rho: 1.1,           // high desert air
  cdaAttack: 0.55, cdaTuck: 0.4,

  // assists (invisible)
  // balance through steering (real bicycle control): δ chosen so the lateral acceleration
  // a = g·tanφ* + g(1+kp)(φ−φ*) + kd·φ̇ brings the lean to the target. Derived from the
  // linearised roll dynamics about the contact line: ω² ≈ (m·h/I_c)·g·kp, 2ζω ≈ (m·h/I_c)·kd.
  steerKp: 1.9, steerKd: 7.4,
  leanKp: 26, leanKd: 10,       // low-speed torque assist (walking pace only) — rad/s² per rad
  maxLeanRate: 2.4,             // rad/s — how fast a rider can flick the bike over
  maxLeanAccel: 22,             // rad/s² cap on the balance assist
  maxLeanDeg: 52,
  airPitchAccel: 11, airYawAccel: 9, airRollAccel: 7,   // rad/s²
  airMaxRate: 7,                // rad/s (~400°/s flips)
  airAutoLevel: 1.6,            // roll self-levelling in the air (comfort)
  airAlign: 14,                  // rad/s² per rad: keeps the bike parallel to its trajectory when not flipping (rider 'flying' the bike)
  popSpeed: 2.2,                // m/s system CoM vertical from a full pop on flat (bunny hop ≈ 0.3 m)
  brakeHipShift: 0.14,          // m the rider shifts hips back under braking (raises OTB limit ≈0.55 g → ≈0.85 g)
  popPitch: 2.2,                // rad/s nose-up from pulling while popping
};

export type Params = typeof P;

export function muFor(surface: Surface) { return { peak: P.muPeak[surface], slide: P.muSlide[surface], crr: P.crr[surface] }; }

/** Simplified Pacejka "magic formula" shape, normalised to ±1 (x = slip angle in rad or slip ratio scaled). */
export function pacejka(x: number, B = P.pacB, C = P.pacC, E = P.pacE): number {
  const bx = B * x;
  return Math.sin(C * Math.atan(bx - E * (bx - Math.atan(bx))));
}

/** Aerodynamic drag magnitude (N). */
export function dragForce(v: number, cda: number, rho = P.rho): number {
  return 0.5 * rho * cda * v * v;
}

/** Analytic terminal speed on a slope θ (rad) for coasting (validation). */
export function terminalSpeed(theta: number, cda = P.cdaAttack, crr = P.crr[Surface.Hardpack], m = P.mass): number {
  const num = 2 * m * 9.81 * (Math.sin(theta) - crr * Math.cos(theta));
  return num > 0 ? Math.sqrt(num / (P.rho * cda)) : 0;
}
