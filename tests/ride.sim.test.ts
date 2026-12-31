// Autopilot ride on the real generated course with real physics.
// Slow: run with  RIDE_SIM=1 npx vitest run tests/ride.sim.test.ts  (optional RIDE_TO=metres)
import RAPIER from '@dimforge/rapier3d-compat';
import { writeFileSync } from 'node:fs';
import { Vector3 } from 'three';
import { describe, expect, it } from 'vitest';
import { drive } from '../src/gameplay/autopilot';
import { Race } from '../src/gameplay/race';
import { Bike, emptyInput, GroundCast } from '../src/physics/bike';
import { ChunkBuilder, CHUNK } from '../src/terrain/chunkBuilder';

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
        const d = builder.build({ id: 0, ix: cx + dx, iz: cz + dz, seg: 128, scatter: true });
        world.createCollider(RAPIER.ColliderDesc.heightfield(128, 128, d.heights, { x: CHUNK, y: 1, z: CHUNK }).setTranslation(d.ox + CHUNK / 2, 0, d.oz + CHUNK / 2));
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
    // RIDE_FROM=<checkpoint index> starts mid-course, so sections can be simulated in parallel processes
    if (process.env.RIDE_FROM) { race.lastCheckpoint = Number(process.env.RIDE_FROM); const s = course.checkpoints[race.lastCheckpoint]; ensure(course.xAt(s), course.zAt(s)); race.respawn(); }
    const target = Number(process.env.RIDE_TO ?? 1300);
    let crashes = 0, t = 0;
    const inp = emptyInput();
    while (race.s < target && t < 600) {
      ensure(bike.pos.x, bike.pos.z);
      drive(race, bike, inp);

      race.preStep(DT);
      if (race.state === 'crashed') { bike.body.resetForces(true); bike.body.resetTorques(true); } else bike.step(DT, inp, race.surface());
      world.step();
      bike.readState();
      const head = bike.toWorld(bike.headLocal); head.y += 1.5;
      const h = cast(head, new Vector3(0, -1, 0), 3.5);
      race.postStep(DT, h ? h.toi - 1.5 : 10);
      const hd = course.headingAt(race.s);
      if (process.env.RIDE_TRACE && race.s > Number(process.env.RIDE_TRACE) - Number(process.env.RIDE_SPAN ?? 30) && race.s < Number(process.env.RIDE_TRACE) + 3 && Math.round(t / DT) % (Number(process.env.RIDE_EVERY ?? 12)) === 0 && crashes <= Number(process.env.RIDE_TC ?? 1))
        log.push(`t=${t.toFixed(2)} crsHd=${(hd * 57.3).toFixed(1)} s=${race.s.toFixed(1)} off=${(((bike.pos.x - course.xAt(race.s)) * Math.cos(course.headingAt(race.s)) + (bike.pos.z - course.zAt(race.s)) * Math.sin(course.headingAt(race.s)))).toFixed(2)} dy=${(bike.pos.y - course.yAt(race.s)).toFixed(2)} v=${bike.speed.toFixed(1)} vAng=${(Math.atan2(bike.vel.y, Math.hypot(bike.vel.x, bike.vel.z)) * 57.3).toFixed(1)} lean=${(bike.lean * 57.3).toFixed(1)} steerIn=${inp.steer.toFixed(2)} δ=${(bike.steerAngle * 57.3).toFixed(1)} gF=${+bike.front.grounded}${+bike.rear.grounded} cF=${bike.front.compression.toFixed(3)} cR=${bike.rear.compression.toFixed(3)} air=${bike.airTime.toFixed(2)} upY=${bike.up.y.toFixed(2)} yawRate=${bike.angVel.dot(bike.up).toFixed(2)} slipF=${(bike.front.slipAngle*57.3).toFixed(1)} slipR=${(bike.rear.slipAngle*57.3).toFixed(1)} L=${bike.front.load.toFixed(0)}/${bike.rear.load.toFixed(0)} state=${race.state}`);
      if (race.state === 'crashed' && race.crashTimer > 1.0) { crashes++; race.respawn(); if (crashes > 3) break; }
      if (race.state === 'finished') break;
      t += DT;
    }
    log.push(`reached s=${race.s.toFixed(0)} m in ${t.toFixed(1)} s sim, crashes=${crashes}`);
    if (process.env.RIDE_LOG) writeFileSync(process.env.RIDE_LOG, log.join('\n'));
    console.log(log.slice(-3).join('\n'));
    expect(race.s).toBeGreaterThan(target - 5);
  }, 600_000);
});
