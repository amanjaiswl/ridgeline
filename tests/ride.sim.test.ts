// Autopilot ride on the real generated course with real physics.
// Slow: run with  RIDE_SIM=1 npx vitest run tests/ride.sim.test.ts  (optional RIDE_TO=metres)
import RAPIER from '@dimforge/rapier3d-compat';
import { writeFileSync } from 'node:fs';
import { Vector3 } from 'three';
import { describe, expect, it } from 'vitest';
import { clamp, smoothstep } from '../src/core/math';
import { Race } from '../src/gameplay/race';
import { Bike, emptyInput, GroundCast } from '../src/physics/bike';
import { ChunkBuilder, CHUNK } from '../src/terrain/chunkBuilder';
import { Surface } from '../src/terrain/course';

const DT = 1 / 120;
(globalThis as any).localStorage ??= { getItem: () => null, setItem: () => {} };

describe.skipIf(!process.env.RIDE_SIM)('autopilot ride', () => {
  it('rides the course', async () => {
    await RAPIER.init();
    const world = new RAPIER.World({ x: 0, y: -9.81, z: 0 });
    world.timestep = DT;
    const builder = new ChunkBuilder();
    const course = builder.course;
    const built = new Set<string>();
    const ensure = (x: number, z: number) => {
      const cx = Math.floor(x / CHUNK), cz = Math.floor(z / CHUNK);
      for (let dz = -1; dz <= 1; dz++) for (let dx = -1; dx <= 1; dx++) {
        const key = `${cx + dx},${cz + dz}`;
        if (built.has(key)) continue;
        built.add(key);
        const d = builder.build({ id: 0, ix: cx + dx, iz: cz + dz, seg: 128, scatter: false });
        world.createCollider(RAPIER.ColliderDesc.trimesh(d.positions.slice(0, d.gridVerts * 3), d.indices.slice(0, d.gridIndexCount)).setTranslation(d.ox, 0, d.oz));
      }
    };
    let bike!: Bike;
    const cast: GroundCast = (o, dir, max) => {
      const hit = world.castRayAndGetNormal(new RAPIER.Ray(o, dir), max, true, undefined, undefined, undefined, bike?.body);
      return hit ? { toi: hit.timeOfImpact, normal: new Vector3(hit.normal.x, hit.normal.y, hit.normal.z) } : null;
    };
    const s0 = course.startS;
    ensure(course.xAt(s0), course.zAt(s0));
    bike = new Bike(world, cast, new Vector3(course.xAt(s0), course.yAt(s0) + 1.05, course.zAt(s0)), course.headingAt(s0));
    const log: string[] = [];
    const race = new Race(course, bike, {
      toast: t => log.push(`toast ${t}`), section: n => log.push(`section ${n}`), checkpoint: (i, ms) => log.push(`cp${i} ${(ms / 1000).toFixed(1)}s`),
      landed: (L, sev) => { log.push(`landing s=${race.s.toFixed(1)} v⊥=${L.vPerp.toFixed(2)} nose=${(L.noseDown*57.3).toFixed(0)} yawOff=${(L.yawOff*57.3).toFixed(0)} air=${L.airTime.toFixed(2)} v=${L.speed.toFixed(1)} sev=${sev.toFixed(2)}`); },
      crashed: r => { const L = bike.lastLanding; log.push(`CRASH "${r}" at s=${race.s.toFixed(1)} v=${(bike.speed * 3.6).toFixed(0)}km/h vel=(${bike.vel.x.toFixed(1)},${bike.vel.y.toFixed(1)},${bike.vel.z.toFixed(1)})`); const J = race.lastJudged; if (J) log.push(`   judged v⊥=${J.vPerp.toFixed(2)} nose=${(J.noseDown*57.3).toFixed(0)} yawOff=${(J.yawOff*57.3).toFixed(0)} roll=${(J.roll*57.3).toFixed(0)} air=${J.airTime.toFixed(2)}`); void L; }, finished: ms => log.push(`FINISH ${(ms / 1000).toFixed(1)}s`),
    });
    race.restart();
    const target = Number(process.env.RIDE_TO ?? 1300);
    let crashes = 0, t = 0;
    const inp = emptyInput();
    while (race.s < target && t < 600) {
      ensure(bike.pos.x, bike.pos.z);
      // ---- autopilot: path tracking on the course line (pursuit target kept for the trace) ----
      // ~1.1 s ahead on technical trail, stretching further at landing/run-out speeds
      const look = clamp(bike.speed * 1.1 + Math.max(bike.speed - 14, 0) * 2.0, 6, 32);
      const sT = race.s + look;
      const tx = course.xAt(sT) - bike.pos.x, tz = course.zAt(sT) - bike.pos.z;
      const want = Math.atan2(tx, -tz);
      const have = Math.atan2(bike.fwd.x, -bike.fwd.z);
      let err = want - have; while (err > Math.PI) err -= 2 * Math.PI; while (err < -Math.PI) err += 2 * Math.PI;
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
      void err;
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
      // never brake on a landing: let it run until the run-out (braking on a 42° landing eats the grip that balances the bike)
      const jl = course.jumps.find(j => race.s > j.sLip && race.s < j.sLand + j.geo.landLen + 6);
      if (jl) vT = Math.max(vT, 17);
      const v = bike.vel.dot(bike.fwd);
      inp.pedal = v < vT - 0.5 ? 1 : 0;
      const b = v > vT + 0.6 ? clamp((v - vT) * 0.35, 0, 1) : 0;
      // on a landing only drag the rear: the front tyre keeps all its grip for balance
      inp.brakeF = jl ? 0 : b * 0.6; inp.brakeR = b;
      inp.pitch = 0; inp.crouch = false;

      race.preStep(DT);
      if (race.state === 'crashed') { bike.body.resetForces(true); bike.body.resetTorques(true); } else bike.step(DT, inp, Surface.Hardpack);
      world.step();
      bike.readState();
      const head = bike.toWorld(bike.headLocal); head.y += 1.5;
      const h = cast(head, new Vector3(0, -1, 0), 3.5);
      race.postStep(DT, h ? h.toi - 1.5 : 10);
      if (process.env.RIDE_TRACE && race.s > Number(process.env.RIDE_TRACE) - Number(process.env.RIDE_SPAN ?? 30) && race.s < Number(process.env.RIDE_TRACE) + 3 && Math.round(t / DT) % (Number(process.env.RIDE_EVERY ?? 12)) === 0 && crashes <= Number(process.env.RIDE_TC ?? 1))
        log.push(`t=${t.toFixed(2)} err=${(err * 57.3).toFixed(1)} want=${(want * 57.3).toFixed(1)} have=${(have * 57.3).toFixed(1)} crsHd=${(course.headingAt(race.s) * 57.3).toFixed(1)} s=${race.s.toFixed(1)} off=${(((bike.pos.x - course.xAt(race.s)) * Math.cos(course.headingAt(race.s)) + (bike.pos.z - course.zAt(race.s)) * Math.sin(course.headingAt(race.s)))).toFixed(2)} dy=${(bike.pos.y - course.yAt(race.s)).toFixed(2)} v=${bike.speed.toFixed(1)} vAng=${(Math.atan2(bike.vel.y, Math.hypot(bike.vel.x, bike.vel.z)) * 57.3).toFixed(1)} lean=${(bike.lean * 57.3).toFixed(1)} steerIn=${inp.steer.toFixed(2)} δ=${(bike.steerAngle * 57.3).toFixed(1)} gF=${+bike.front.grounded}${+bike.rear.grounded} cF=${bike.front.compression.toFixed(3)} cR=${bike.rear.compression.toFixed(3)} air=${bike.airTime.toFixed(2)} upY=${bike.up.y.toFixed(2)} yawRate=${bike.angVel.dot(bike.up).toFixed(2)} slipF=${(bike.front.slipAngle*57.3).toFixed(1)} slipR=${(bike.rear.slipAngle*57.3).toFixed(1)} L=${bike.front.load.toFixed(0)}/${bike.rear.load.toFixed(0)} state=${race.state}`);
      if (race.state === 'crashed' && race.crashTimer > 1.0) { crashes++; race.respawn(); if (crashes > 25) break; }
      if (race.state === 'finished') break;
      t += DT;
    }
    log.push(`reached s=${race.s.toFixed(0)} m in ${t.toFixed(1)} s sim, crashes=${crashes}`);
    if (process.env.RIDE_LOG) writeFileSync(process.env.RIDE_LOG, log.join('\n'));
    console.log(log.slice(-3).join('\n'));
    expect(race.s).toBeGreaterThan(target - 5);
  }, 600_000);
});
