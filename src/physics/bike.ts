import RAPIER from '@dimforge/rapier3d-compat';
import { Quaternion, Vector3 } from 'three';
import { clamp, DEG, G, lerp, smoothstep } from '../core/math';
import { Surface } from '../terrain/course';
import { dragForce, muFor, P, pacejka } from './params';

export interface GroundHit { toi: number; normal: Vector3; }
/** Ray query against the world (excludes the bike itself). */
export type GroundCast = (origin: Vector3, dir: Vector3, maxToi: number) => GroundHit | null;

export interface RiderInput {
  steer: number;   // −1 left … +1 right
  pedal: number;   // 0..1
  brakeF: number;  // 0..1
  brakeR: number;  // 0..1
  crouch: boolean; // hold to compress, release to pop
  tuck: boolean;
  pitch: number;   // air: +1 = nose up (backflip)
  yaw: number;     // air: +1 = spin right
  roll: number;    // air: +1 = roll right
}

export const emptyInput = (): RiderInput => ({ steer: 0, pedal: 0, brakeF: 0, brakeR: 0, crouch: false, tuck: false, pitch: 0, yaw: 0, roll: 0 });

export interface WheelState {
  attach: Vector3;          // local attach point
  travel: number;
  k: number;                // wheel rate N/m
  cComp: number; cReb: number;
  grounded: boolean;
  compression: number;      // m
  compVel: number;          // m/s
  load: number;             // N
  slipAngle: number;
  skid: number;             // 0..1 sliding amount
  contact: Vector3;
  normal: Vector3;
  spin: number;             // wheel rotation angle (visual)
  bottomOut: number;        // impulse-ish indicator for audio/feel
}

export interface LandingEvent { vPerp: number; angleOff: number; yawOff: number; noseDown: number; roll: number; airTime: number; speed: number; }

const _v = new Vector3(), _w = new Vector3(), _p = new Vector3(), _f = new Vector3(), _l = new Vector3(), _n = new Vector3();
const _q = new Quaternion();
const _s = new Vector3();
/** hull group: collides with the ground, ignored by the ragdoll */
const HULL = (0x0004 << 16) | 0xffff;
/** fore/aft ground samples under each wheel (m) — approximates the tyre circle */
const WHEEL_SAMPLES = [-0.18, 0, 0.18];

/**
 * Bike + rider as one rigid body (rider 2-body model lands in step 4) with two ray-cast
 * wheels, spring-damper suspension, Pacejka-lite tyres with a friction circle, aero drag,
 * rolling resistance, lean-first steering and invisible balance assist.
 */
export class Bike {
  readonly body: RAPIER.RigidBody;
  readonly front: WheelState;
  readonly rear: WheelState;
  readonly headLocal = new Vector3(0, 0.74, 0.08);

  // public state for camera / audio / gameplay
  pos = new Vector3();
  quat = new Quaternion();
  vel = new Vector3();
  angVel = new Vector3();
  fwd = new Vector3(0, 0, -1);
  up = new Vector3(0, 1, 0);
  right = new Vector3(1, 0, 0);
  speed = 0;
  steerAngle = 0;
  lean = 0;
  crouch = 0;
  leanCmd = 0; private leanCmdRate = 0;             // rate-limited lean target
  groundTime = 0;          // time since last touchdown
  private flipInput = false; // rider has used pitch control during this flight
  private lastAir = 0;     // duration of the most recent airborne phase
  airTime = 0;
  grounded = false;
  surface: Surface = Surface.Hardpack;
  lastLanding: LandingEvent | null = null;
  popped = 0;              // time since last pop (for feel)
  /** Game-set multiplier on pop strength (lips scale it down so designed jumps stay landable). */
  popScale = 1;
  assistForce = new Vector3();
  /** Rotation accumulated while airborne (rad) about local axes: x pitch, y yaw, z roll. */
  airRot = new Vector3();

  private caster = 0;      // self-aligning steer toward the direction of travel (rad)
  private rearShare = 0.5; // smoothed share of the weight on the rear wheel
  private wasGrounded = false;
  private wasCrouch = false;

  constructor(world: RAPIER.World, private cast: GroundCast, spawn: Vector3, heading: number) {
    _q.setFromAxisAngle(new Vector3(0, 1, 0), -heading);
    const desc = RAPIER.RigidBodyDesc.dynamic()
      .setTranslation(spawn.x, spawn.y, spawn.z)
      .setRotation({ x: _q.x, y: _q.y, z: _q.z, w: _q.w })
      .setAdditionalMassProperties(P.mass, { x: 0, y: 0, z: 0 }, { x: P.inertiaPitch, y: P.inertiaYaw, z: P.inertiaRoll }, { x: 0, y: 0, z: 0, w: 1 })
      .setCcdEnabled(true)
      .setCanSleep(false)
      .setAngularDamping(0.05);
    this.body = world.createRigidBody(desc);
    // frame/rider hull (only touches ground in a crash) and head sensor-ish ball
    const capRot = new Quaternion().setFromAxisAngle(new Vector3(1, 0, 0), Math.PI / 2);
    world.createCollider(RAPIER.ColliderDesc.capsule(0.42, 0.16).setTranslation(0, -0.12, 0)
      .setRotation({ x: capRot.x, y: capRot.y, z: capRot.z, w: capRot.w }).setDensity(0).setFriction(0.8).setRestitution(0.05).setCollisionGroups(HULL), this.body);
    world.createCollider(RAPIER.ColliderDesc.ball(0.15).setTranslation(this.headLocal.x, this.headLocal.y, this.headLocal.z).setDensity(0).setFriction(0.8).setCollisionGroups(HULL), this.body);

    this.front = this.makeWheel(-P.comToFront, P.travelF, P.sagF, (P.wheelbase - P.comToFront) / P.wheelbase);
    this.rear = this.makeWheel(P.wheelbase - P.comToFront, P.travelR, P.sagR, P.comToFront / P.wheelbase);
    this.readState();
  }

  private makeWheel(z: number, travel: number, sag: number, share: number): WheelState {
    const load = P.mass * G * share;
    const cSag = travel * sag;
    const k = load / (cSag * (1 + P.progression * sag * sag));
    const m = P.mass * share;
    const crit = 2 * Math.sqrt(k * m);
    const attachY = -(P.comHeight - P.wheelRadius - travel * (1 - sag));
    return {
      attach: new Vector3(0, attachY, z), travel, k, cComp: crit * P.zetaComp, cReb: crit * P.zetaReb,
      grounded: false, compression: 0, compVel: 0, load: 0, slipAngle: 0, skid: 0,
      contact: new Vector3(), normal: new Vector3(0, 1, 0), spin: 0, bottomOut: 0,
    };
  }

  readState() {
    const t = this.body.translation(), r = this.body.rotation(), lv = this.body.linvel(), av = this.body.angvel();
    this.pos.set(t.x, t.y, t.z);
    this.quat.set(r.x, r.y, r.z, r.w);
    this.vel.set(lv.x, lv.y, lv.z);
    this.angVel.set(av.x, av.y, av.z);
    this.fwd.set(0, 0, -1).applyQuaternion(this.quat);
    this.up.set(0, 1, 0).applyQuaternion(this.quat);
    this.right.set(1, 0, 0).applyQuaternion(this.quat);
    this.speed = this.vel.length();
  }

  /** Teleport (respawn). */
  /** pitch: trail slope angle (rad, negative = downhill) so the bike starts parallel to the ground */
  reset(pos: Vector3, heading: number, speed: number, pitch = 0) {
    _q.setFromAxisAngle(new Vector3(0, 1, 0), -heading)
      .multiply(new Quaternion().setFromAxisAngle(new Vector3(1, 0, 0), pitch));
    this.body.setTranslation({ x: pos.x, y: pos.y, z: pos.z }, true);
    this.body.setRotation({ x: _q.x, y: _q.y, z: _q.z, w: _q.w }, true);
    const cp = Math.cos(pitch);
    const dir = new Vector3(Math.sin(heading) * cp, Math.sin(pitch), -Math.cos(heading) * cp).multiplyScalar(speed);
    this.body.setLinvel({ x: dir.x, y: dir.y, z: dir.z }, true);
    this.body.setAngvel({ x: 0, y: 0, z: 0 }, true);
    this.airTime = 0; this.airRot.set(0, 0, 0); this.lastLanding = null; this.leanCmd = 0; this.steerAngle = 0; this.caster = 0; this.rearShare = 0.5; this.groundTime = 1;
    this.front.compression = this.rear.compression = 0;
    this.readState();
  }

  private addForceAt(f: Vector3, at: Vector3) {
    this.body.addForceAtPoint({ x: f.x, y: f.y, z: f.z }, { x: at.x, y: at.y, z: at.z }, true);
  }
  private addTorque(t: Vector3) {
    this.body.addTorque({ x: t.x, y: t.y, z: t.z }, true);
  }

  step(dt: number, inp: RiderInput, surface: Surface) {
    this.readState();
    this.surface = surface;
    const b = this.body;
    b.resetForces(true);
    b.resetTorques(true);
    const mu = muFor(surface);
    const v = this.speed;

    // ---------- steering (lean-first) ----------
    // lean measured against gravity: + = leaning right
    // roll about the (pitched) forward axis, from the vertical plane that contains it:
    // asin(right.y) alone reads only cos(pitch) of the true lean on a steep landing
    const uY = 1 - this.fwd.y * this.fwd.y; // worldUp ⊥ fwd = (−fwd.x·fwd.y, 1−fwd.y², −fwd.z·fwd.y)
    const rU = -this.right.x * this.fwd.x * this.fwd.y + this.right.y * uY - this.right.z * this.fwd.z * this.fwd.y;
    const upU = -this.up.x * this.fwd.x * this.fwd.y + this.up.y * uY - this.up.z * this.fwd.z * this.fwd.y;
    const leanNow = -Math.atan2(rU, upU);
    this.lean = leanNow;
    const maxLean = P.maxLeanDeg * DEG * smoothstep(0.8, 7, v);
    const steerIn = Math.sign(inp.steer) * Math.pow(Math.abs(inp.steer), 1.4);
    const leanWanted = steerIn * maxLean;
    const cmdStep = clamp(leanWanted - this.leanCmd, -P.maxLeanRate * dt, P.maxLeanRate * dt);
    this.leanCmd += cmdStep;
    // a smooth copy of the commanded roll rate: motion the rider asked for must not be damped away
    this.leanCmdRate += (cmdStep / dt - this.leanCmdRate) * Math.min(1, dt * 30);
    const leanTarget = this.leanCmd;
    const vlong = Math.max(this.vel.dot(this.fwd), 0.1);
    const leanRate = this.angVel.dot(this.fwd);
    // balance by steering: choose the lateral acceleration that drives lean → target
    const err = leanNow - leanTarget;
    // on a slope only the gravity component perpendicular to the (pitched) roll axis tips the bike
    const gEff = G * Math.sqrt(Math.max(1 - this.fwd.y * this.fwd.y, 0.25));
    const aLat = gEff * Math.tan(leanTarget) + gEff * (1 + P.steerKp) * err + P.steerKd * (leanRate - this.leanCmdRate);
    let delta = Math.atan((P.wheelbase * aLat) / Math.max(vlong * vlong, 9));
    // walking pace: steer directly
    delta = lerp(steerIn * P.maxSteerLowSpeed, delta, smoothstep(1.5, 4, v));
    const lock = lerp(P.maxSteerLowSpeed, P.maxSteerHighSpeed, smoothstep(4, 22, v));
    // in the air the rider straightens the bars; just after touchdown the controller eases back in
    const settle = this.lastAir > 0.25 ? smoothstep(0, 0.25, this.groundTime) : 1;
    if (!this.wasGrounded && this.airTime > 0.1) delta = 0;
    delta *= settle;
    // caster: a real front wheel trails its steering axis, so in a slide it swings to point where the bike is GOING.
    // Without it, a front-heavy bike on a steep face leans left, steers left — and still yaws right.
    const drift = this.wasGrounded && v > 3 ? Math.atan2(this.vel.dot(this.right) + this.angVel.dot(this.up) * this.rear.attach.z, vlong) : 0;
    this.caster += (clamp(drift, -0.4, 0.4) - this.caster) * Math.min(1, dt * 30);
    const want = clamp(delta, -lock, lock) + this.caster * smoothstep(3, 6, v);
    this.steerAngle += clamp(want - this.steerAngle, -P.maxSteerRate * dt, P.maxSteerRate * dt);

    // ---------- crouch / pop ----------
    this.crouch = clamp(this.crouch + (inp.crouch ? dt / 0.3 : -dt / 0.12), 0, 1);
    this.popped += dt;

    // ---------- wheels ----------
    const down = _w.copy(this.up).negate();
    let groundedCount = 0;
    let brakeLoad = 0; // what the tyres really deliver, not what the levers ask for
    const avgN = _n.set(0, 0, 0);
    const totalLoad = this.front.load + this.rear.load;
    if (this.front.grounded && this.rear.grounded && totalLoad > 1) this.rearShare += (this.rear.load / totalLoad - this.rearShare) * Math.min(1, dt * 25);
    else this.rearShare += (0.5 - this.rearShare) * Math.min(1, dt * 8);
    for (const wheel of [this.front, this.rear]) {
      const isFront = wheel === this.front;
      const A = _p.copy(wheel.attach).applyQuaternion(this.quat).add(this.pos);
      const maxLen = wheel.travel + P.wheelRadius;
      // the wheel is a circle, not a point: sample the ground at the contact and +-18 cm fore/aft;
      // the rim there sits `lift` higher, so a 29" wheel bridges small rocks instead of skipping
      let hit: GroundHit | null = null, c = -Infinity, hitOff = 0;
      for (const o of WHEEL_SAMPLES) {
        const lift = P.wheelRadius - Math.sqrt(P.wheelRadius * P.wheelRadius - o * o);
        const h = this.cast(_s.copy(A).addScaledVector(this.fwd, o), down, maxLen + 0.3);
        if (h && maxLen - lift - h.toi > c) { c = maxLen - lift - h.toi; hit = h; hitOff = o; }
      }
      const prevC = wheel.compression;
      wheel.bottomOut = 0;
      if (hit && c > 0) {
        // c = compression (can exceed travel = bottomed)
        wheel.compression = c;
        wheel.compVel = clamp((c - prevC) / dt, -8, 8);
        wheel.grounded = true;
        wheel.normal.copy(hit.normal);
        wheel.contact.copy(A).addScaledVector(this.fwd, hitOff).addScaledVector(down, hit.toi);
        groundedCount++;
        avgN.add(hit.normal);

        // spring + damper (+ progressive + bump stop)
        const ratio = Math.min(c / wheel.travel, 1);
        let F = wheel.k * c * (1 + P.progression * ratio * ratio);
        F += wheel.compVel > 0 ? wheel.cComp * wheel.compVel : wheel.cReb * wheel.compVel;
        if (c > wheel.travel) { F += P.bumpStop * (c - wheel.travel) + 4000 * Math.max(0, wheel.compVel); wheel.bottomOut = c - wheel.travel; }
        // rider pushing into the bike while crouched (pump/preload) — internal, so only shifts load timing
        F = clamp(F, 0, P.maxWheelForce);
        // the strut pushes along the bike's axis; the ground answers with the normal component of that.
        // The force applied and the tyre's load must be the same number — grip is μ·(what the ground pushes)
        const cosT = Math.max(this.up.dot(hit.normal), 0.2);
        const Fz = F * cosT;
        wheel.load = Fz;
        this.addForceAt(_v.copy(hit.normal).multiplyScalar(Fz), wheel.contact);

        // ---------- tyre ----------
        const r = _l.copy(wheel.contact).sub(this.pos);
        const vP = _v.copy(this.angVel).cross(r).add(this.vel);
        // wheel heading (front steered about the bike's up axis)
        const f = _f.copy(this.fwd);
        if (isFront) f.applyAxisAngle(this.up, -this.steerAngle);
        f.addScaledVector(hit.normal, -f.dot(hit.normal)).normalize();
        const lat = new Vector3().crossVectors(hit.normal, f).normalize(); // left
        const vLong = vP.dot(f), vLat = vP.dot(lat);

        // longitudinal
        const sgn = clamp(vLong / 0.4, -1, 1);
        let Fx = -mu.crr * Fz * sgn;
        let brakeIn = isFront ? inp.brakeF * P.brakeMaxF : inp.brakeR * P.brakeMaxR;
        if (P.brakeAssist < 1) {
          // cornering ABS: braking may only use the grip the tyre isn't already spending on cornering
          // (friction circle), so braking mid-lean slows the bike instead of washing out the rear
          const aPre = Math.atan2(vLat, Math.max(Math.abs(vLong), 1));
          const fyNeed = Math.min(mu.peak * Fz * Math.abs(pacejka(aPre)), mu.peak * Fz);
          brakeIn = Math.min(brakeIn, P.brakeAssist * Math.sqrt(Math.max((mu.peak * Fz) ** 2 - fyNeed * fyNeed, 0)));
          // feel for the rear going light: ease the front brake before it becomes an endo
          // (steep run-outs put ~80% of the weight on the front wheel; below this load the rear can't hold a line)
          if (isFront) brakeIn *= smoothstep(P.rearReserve * 0.4, P.rearReserve, this.rearShare);
          else brakeIn = Math.min(brakeIn, 0.7 * mu.peak * Fz);
        }
        let locked = false;
        if (brakeIn > 0) {
          if (brakeIn > mu.peak * Fz) locked = true;
          else { Fx += -brakeIn * sgn; brakeLoad += brakeIn; }
        }
        if (!isFront && inp.pedal > 0 && vLong > -0.5) {
          Fx += inp.pedal * Math.min(P.pedalPower / Math.max(vLong, 1.5), P.pedalMaxForce) * (1 - inp.brakeR);
        }
        // lateral (Pacejka-lite, blended to viscous at walking pace)
        const alpha = Math.atan2(vLat, Math.max(Math.abs(vLong), 1));
        wheel.slipAngle = alpha;
        const muUse = locked ? mu.slide : mu.peak;
        let Fy = -muUse * Fz * pacejka(alpha);
        const Fvisc = clamp(-vLat * Fz * 0.9, -muUse * Fz, muUse * Fz);
        Fy = lerp(Fvisc, Fy, smoothstep(0.6, 2.5, Math.abs(vLong)));
        // friction circle
        const Fmax = muUse * Fz;
        if (Math.abs(Fx) > Fmax) Fx = Math.sign(Fx) * Fmax;
        const latMax = Math.sqrt(Math.max(Fmax * Fmax - Fx * Fx, 0));
        if (Math.abs(Fy) > latMax) Fy = Math.sign(Fy) * latMax;
        wheel.skid = locked ? 1 : smoothstep(0.12, 0.3, Math.abs(alpha)) * smoothstep(1, 4, Math.abs(vLong));
        if (locked) {
          // a skidding tyre: sliding friction opposes the whole slip velocity (keeps lateral resistance)
          const vs = Math.hypot(vLong, vLat);
          const k = mu.slide * Fz / Math.max(vs, 0.3);
          Fx = -mu.crr * Fz * sgn - vLong * k;
          Fy = -vLat * k;
        }
        const Ft = _v.copy(f).multiplyScalar(Fx).addScaledVector(lat, Fy);
        this.addForceAt(Ft, wheel.contact);
        wheel.spin += (locked ? 0 : vLong / P.wheelRadius) * dt;
      } else {
        wheel.grounded = false;
        wheel.compression = Math.max(0, prevC - dt * 1.5);
        wheel.compVel = 0;
        wheel.load = 0;
        wheel.skid = 0;
        wheel.spin += (this.vel.dot(this.fwd) / P.wheelRadius) * dt * 0.98;
      }
    }

    this.grounded = groundedCount > 0;
    const I = P.inertiaRoll;

    if (this.grounded) {
      avgN.normalize();
      // ---------- low-speed balance assist (nobody balances at walking pace in a game) ----------
      // invisible balance assist: full at walking pace, 15% at speed
      // …but body English takes over when steering alone can't hold the bike: steep ground unloads the tyres, so
      // the lean error used to creep 12° → 70° with no rider input. The lean the rider ASKS for is never fought.
      const leanErr = Math.abs(leanTarget - leanNow);
      const rescue = Math.max(smoothstep(0.12, 0.4, leanErr), smoothstep(0.3, 0.55, -this.fwd.y));
      const assist = Math.max(1 - smoothstep(2.5, 6, v) * 0.85, rescue);
      // help a commanded roll only on its way back to upright; pushing it INTO the lean outruns the tyres and drops the bike
      const righting = leanNow * this.leanCmdRate < 0 ? this.leanCmdRate : 0;
      const acc = clamp(P.leanKp * (leanTarget - leanNow) - P.leanKd * (leanRate - righting), -P.maxLeanAccel, P.maxLeanAccel) * assist;
      // scaled by the roll inertia about the contact line (I + m·h²): must out-muscle gravity's m·g·h·φ
      const tau = acc * (I + P.mass * P.comHeight * P.comHeight) * (groundedCount / 2);
      this.addTorque(_v.copy(this.fwd).multiplyScalar(tau));

      // slide catch: past a few degrees of sideslip the rider steers and hips the rear back in line. Small drifts are
      // left alone; without this a light rear wheel on steep ground snaps round faster than anyone can react
      if (v > 4) {
        const beta = Math.atan2(this.vel.dot(this.right), vlong); // + = travelling to the right of where it points
        const over = Math.sign(beta) * Math.max(0, Math.abs(beta) - P.slideFree);
        const yawAcc = clamp(-P.slideKp * over, -14, 14) - (over !== 0 ? P.slideKd * this.angVel.dot(this.up) : 0);
        this.addTorque(_v.copy(this.up).multiplyScalar(yawAcc * P.inertiaYaw * smoothstep(4, 8, v)));
      }

      // rider shifts hips back/down under braking: CoM moves rearward → nose-up moment
      if (brakeLoad > 0) {
        // on steep ground hips go right back behind the saddle
        const shift = (P.brakeHipShift + 0.14 * smoothstep(0.2, 0.6, -this.fwd.y)) * Math.min(1, brakeLoad / 500);
        const tauShift = (P.mass * G * shift + brakeLoad * shift * 0.8);
        this.addTorque(_v.copy(this.right).multiplyScalar(tauShift));
      }

      // pop: release the crouch near a lip
      if (this.wasCrouch && !inp.crouch && this.popped > 0.35) {
        const amt = Math.min(1, this.crouch + 0.35) * this.popScale;
        const J = P.mass * P.popSpeed * amt;
        b.applyImpulse({ x: avgN.x * J * 0.4 + this.up.x * J * 0.6, y: avgN.y * J * 0.4 + this.up.y * J * 0.6, z: avgN.z * J * 0.4 + this.up.z * J * 0.6 }, true);
        // pulling back on the bars while popping adds nose-up rotation (bunny hop / flip initiation)
        const pitchJ = P.inertiaPitch * P.popPitch * clamp(0.35 + inp.pitch, -0.5, 1.2) * amt;
        b.applyTorqueImpulse({ x: this.right.x * pitchJ, y: this.right.y * pitchJ, z: this.right.z * pitchJ }, true);
        this.popped = 0;
      }

      // landing event
      if (!this.wasGrounded && this.airTime > 0.25) {
        const vPerp = -this.vel.dot(avgN);
        const angleOff = Math.acos(clamp(this.up.dot(avgN), -1, 1));
        const noseDown = Math.asin(clamp(-this.fwd.dot(avgN), -1, 1));
        // heading vs travel direction, both projected on the ground plane
        const fp = _f.copy(this.fwd).addScaledVector(avgN, -this.fwd.dot(avgN));
        const vp = _l.copy(this.vel).addScaledVector(avgN, -this.vel.dot(avgN));
        const yawOff = fp.lengthSq() > 1e-4 && vp.lengthSq() > 1 ? fp.angleTo(vp) : 0;
        // roll relative to the ground normal about the bike's forward axis
        const roll = Math.asin(clamp(this.right.dot(avgN), -1, 1));
        this.lastLanding = { vPerp, angleOff, yawOff, noseDown, roll, airTime: this.airTime, speed: v };
      }
      if (this.airTime > 0) this.lastAir = this.airTime;
      this.flipInput = false;
      this.airTime = 0;
      this.airRot.set(0, 0, 0);
      this.groundTime += dt;
    } else {
      this.groundTime = 0;
      this.airTime += dt;
      // ---------- air control ----------
      const w = this.angVel;
      const pitchRate = w.dot(this.right), yawRate = w.dot(this.up), rollRate = w.dot(this.fwd);
      let tp = (inp.pitch * P.airPitchAccel - (inp.pitch !== 0 ? Math.abs(inp.pitch) * P.airPitchAccel / P.airMaxRate : 0.25) * pitchRate) * P.inertiaPitch;
      // no flip input: the rider flies the bike parallel to its trajectory (nose-dive prevention)
      if (inp.pitch !== 0) this.flipInput = true;
      if (!this.flipInput && v > 3) {
        const vDir = _l.copy(this.vel).normalize();
        const pathAng = Math.asin(clamp(vDir.y, -1, 1));
        const pitchErr = Math.asin(clamp(this.fwd.y, -1, 1)) - pathAng; // + = nose above path
        // the path itself curves down at g·cosα / v: track that rate (feed-forward) so the bike doesn't lag it
        const pathRate = (-G * Math.cos(pathAng)) / v;
        tp += (-P.airAlign * pitchErr + 6.0 * (pathRate - pitchRate) + 0.25 * pitchRate) * P.inertiaPitch;
      }
      const ty = (inp.yaw * P.airYawAccel - (inp.yaw !== 0 ? Math.abs(inp.yaw) * P.airYawAccel / P.airMaxRate : 0.4) * yawRate) * P.inertiaYaw;
      let tr = (inp.roll * P.airRollAccel - (inp.roll !== 0 ? Math.abs(inp.roll) * P.airRollAccel / P.airMaxRate : 0.8) * rollRate) * P.inertiaRoll;
      if (inp.roll === 0) tr += -P.airAutoLevel * leanNow * P.inertiaRoll * 4;
      this.addTorque(_v.copy(this.right).multiplyScalar(tp));
      this.addTorque(_v.copy(this.up).multiplyScalar(ty));
      this.addTorque(_v.copy(this.fwd).multiplyScalar(tr));
      this.airRot.x += pitchRate * dt; this.airRot.y += yawRate * dt; this.airRot.z += rollRate * dt;
    }

    // ---------- aero ----------
    if (v > 0.1) {
      const cda = inp.tuck ? P.cdaTuck : P.cdaAttack;
      const Fd = dragForce(v, cda);
      b.addForce({ x: (-this.vel.x / v) * Fd, y: (-this.vel.y / v) * Fd, z: (-this.vel.z / v) * Fd }, true);
    }
    // ---------- external assists (speed governor etc.) ----------
    if (this.assistForce.lengthSq() > 0) b.addForce({ x: this.assistForce.x, y: this.assistForce.y, z: this.assistForce.z }, true);
    this.assistForce.set(0, 0, 0);

    this.wasGrounded = this.grounded;
    this.wasCrouch = inp.crouch;
  }

  /** World-space position of a local point. */
  toWorld(local: Vector3, out = new Vector3()) {
    return out.copy(local).applyQuaternion(this.quat).add(this.pos);
  }
}
