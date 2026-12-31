import { clamp, smoothstep } from '../core/math';
import { Bike, RiderInput } from '../physics/bike';
import { Race } from './race';

/** Rides the line like a competent human. Shared by the headless course validation and the in-browser benchmark. */
export function drive(race: Race, bike: Bike, inp: RiderInput) {
  const course = race.course;
  const have = Math.atan2(bike.fwd.x, -bike.fwd.z);
  // cascade like a rider: heading error → yaw rate → lean (tanφ = v·ω/g) → input
  const vNow = Math.max(bike.speed, 2);
  // path tracking on heading error e and cross-track offset y: yaw = ff − a·e − b·y gives
  // s² + a·s + b·v = 0 (a = 2ζωn, b = ωn²/v); ff = the trail's own yaw rate ~0.4 s ahead
  let dpsi = course.headingAt(race.s + 0.6 * vNow) - course.headingAt(race.s + 0.2 * vNow);
  while (dpsi > Math.PI) dpsi -= 2 * Math.PI; while (dpsi < -Math.PI) dpsi += 2 * Math.PI;
  const ff = dpsi / 0.4;
  const hd = course.headingAt(race.s);
  let eH = have - hd; while (eH > Math.PI) eH -= 2 * Math.PI; while (eH < -Math.PI) eH += 2 * Math.PI;
  const off = (bike.pos.x - course.xAt(race.s)) * Math.cos(hd) + (bike.pos.z - course.zAt(race.s)) * Math.sin(hd);
  // the bike's lean→yaw response lags ~0.35 s (and starts the wrong way: countersteer), so heading gain must
  // drop with speed; tuned on a flat plane for no overshoot to capsize from 4 to 20 m/s
  const wn = 1.2 - 0.35 * smoothstep(6, 16, vNow), zeta = 0.7;
  const yawWant = clamp(ff - 2 * zeta * wn * Math.sin(eH) - ((wn * wn) / vNow) * clamp(off, -1.5, 1.5), -1.2, 1.2);
  const leanWant = Math.atan((vNow * yawWant) / 9.81);
  const maxLean = (52 * Math.PI) / 180;
  // undo the bike's input curve (steerIn = steer^1.4) so the lean we ask for is the lean we get
  const r = clamp(leanWant / (maxLean * smoothstep(0.8, 7, vNow)), -1, 1);
  inp.steer = Math.sign(r) * Math.pow(Math.abs(r), 1 / 1.4);
  // speed: corner-aware, governor handles jump windows
  // braking profile: every corner ahead caps the speed we may carry now (v² = vc² + 2·a·d)
  let vT = 13;
  for (let a = 0; a <= 60; a += 2) {
    const vc = Math.sqrt(4.0 / Math.max(Math.abs(course.kappaAt(race.s + a)), 1e-3));
    vT = Math.min(vT, Math.sqrt(vc * vc + 2 * 3.0 * Math.max(a - 3, 0)));
  }
  vT = Math.max(vT, 4.5);
  const j = course.jumps.find(j => race.s > j.sLip - 90 && race.s < j.sLip + 2);
  if (j) { const vl = j.design.vMin + 0.65 * (j.design.vMax - j.design.vMin); vT = Math.sqrt(vl * vl + 2 * 9.81 * Math.max(course.yAt(j.sLip) - course.yAt(race.s), 0)); }
  const v = bike.vel.dot(bike.fwd);
  inp.pedal = v < vT - 0.5 ? 1 : 0;
  const b = v > vT + 0.6 ? clamp((v - vT) * 0.35, 0, 1) : 0;
  inp.brakeF = b * 0.6; inp.brakeR = b;
  inp.pitch = 0; inp.crouch = false;
}
