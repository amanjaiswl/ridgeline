import RAPIER from '@dimforge/rapier3d-compat';
import { Quaternion, Vector3 } from 'three';
import { beforeAll, describe, expect, it } from 'vitest';
import { Bike, emptyInput, GroundCast, RiderInput } from '../src/physics/bike';
import { P, terminalSpeed } from '../src/physics/params';
import { Surface } from '../src/terrain/course';

const DT = 1 / 120;

beforeAll(async () => { await RAPIER.init(); });

/** World with a single huge plane tilted downhill toward −Z by `slopeDeg`. */
function makeWorld(slopeDeg: number) {
  const world = new RAPIER.World({ x: 0, y: -9.81, z: 0 });
  world.timestep = DT;
  // tilt about X: positive rotation raises −Z… we want ground descending toward −Z
  const q = new Quaternion().setFromAxisAngle(new Vector3(1, 0, 0), -slopeDeg * Math.PI / 180);
  world.createCollider(RAPIER.ColliderDesc.cuboid(5000, 1, 5000).setTranslation(0, -1, 0).setRotation({ x: q.x, y: q.y, z: q.z, w: q.w }));
  let bike: Bike;
  const cast: GroundCast = (o, d, max) => {
    const hit = world.castRayAndGetNormal(new RAPIER.Ray({ x: o.x, y: o.y, z: o.z }, { x: d.x, y: d.y, z: d.z }), max, true, undefined, undefined, undefined, bike?.body);
    return hit ? { toi: hit.timeOfImpact, normal: new Vector3(hit.normal.x, hit.normal.y, hit.normal.z) } : null;
  };
  const spawnY = P.comHeight + 0.02;
  bike = new Bike(world, cast, new Vector3(0, spawnY, 0), 0);
  if (slopeDeg !== 0) {
    // align the bike with the slope
    const r = bike.body.rotation();
    const qq = new Quaternion(r.x, r.y, r.z, r.w).premultiply(q);
    bike.body.setRotation({ x: qq.x, y: qq.y, z: qq.z, w: qq.w }, true);
  }
  const run = (seconds: number, input: RiderInput = emptyInput(), each?: (t: number) => void) => {
    const n = Math.round(seconds / DT);
    for (let i = 0; i < n; i++) { bike.step(DT, input, Surface.Hardpack); world.step(); each?.(i * DT); }
    bike.readState();
  };
  return { world, bike, run };
}

describe('bike physics', () => {
  it('settles at sag on flat ground and stays upright', () => {
    const { bike, run } = makeWorld(0);
    run(2.5);
    expect(bike.front.grounded && bike.rear.grounded).toBe(true);
    expect(bike.front.compression).toBeGreaterThan(P.travelF * P.sagF * 0.6);
    expect(bike.front.compression).toBeLessThan(P.travelF * P.sagF * 1.5);
    expect(bike.rear.compression).toBeGreaterThan(P.travelR * P.sagR * 0.6);
    expect(bike.rear.compression).toBeLessThan(P.travelR * P.sagR * 1.5);
    expect(bike.up.y).toBeGreaterThan(0.99);
    expect(bike.speed).toBeLessThan(0.05);
  });

  it('coast-down on a 10° slope matches dv/dt = g(sinθ − Crr·cosθ) − ρ·CdA·v²/(2m) within 5%', () => {
    const th = 10 * Math.PI / 180;
    const { bike, run } = makeWorld(10);
    bike.body.setLinvel({ x: 0, y: -Math.sin(th) * 5, z: -Math.cos(th) * 5 }, true);
    run(0.5);
    let v = bike.speed;
    // integrate the analytic ODE alongside the simulation
    const crr = P.crr[Surface.Hardpack];
    run(12, emptyInput(), () => {
      v += (9.81 * (Math.sin(th) - crr * Math.cos(th)) - (P.rho * P.cdaAttack * v * v) / (2 * P.mass)) * DT;
    });
    expect(Math.abs(bike.speed - v) / v).toBeLessThan(0.05);
    expect(bike.up.dot(new Vector3(0, Math.cos(th), -Math.sin(th)))).toBeGreaterThan(0.98);
    // sanity: terminal speed on 10° is ~80 km/h
    expect(terminalSpeed(th) * 3.6).toBeGreaterThan(70);
    expect(terminalSpeed(th) * 3.6).toBeLessThan(95);
  });

  it('rides straight and stays upright at 10 m/s with no input', () => {
    const { bike, run } = makeWorld(0);
    run(1);
    bike.body.setLinvel({ x: 0, y: 0, z: -10 }, true);
    run(5);
    expect(Math.abs(bike.lean)).toBeLessThan(5 * Math.PI / 180);
    expect(Math.abs(bike.pos.x)).toBeLessThan(3);
    expect(bike.speed).toBeGreaterThan(7);
  });

  it('steady turn: lean matches tanφ = v·ω/g within 25%', () => {
    const { bike, run } = makeWorld(0);
    run(1);
    bike.body.setLinvel({ x: 0, y: 0, z: -11 }, true);
    const inp = emptyInput(); inp.steer = 0.5; inp.pedal = 0.35;
    run(4, inp);
    const omega = Math.abs(bike.angVel.y);
    const expected = Math.atan((bike.speed * omega) / 9.81);
    expect(omega).toBeGreaterThan(0.2);
    expect(Math.abs(Math.abs(bike.lean) - expected) / expected).toBeLessThan(0.25);
    expect(bike.lean).toBeGreaterThan(0); // steering right leans right
  });

  it('hard front braking from 50 km/h stops in a realistic distance without going over the bars (rider behind)', () => {
    const { bike, run } = makeWorld(0);
    run(1);
    bike.body.setLinvel({ x: 0, y: 0, z: -50 / 3.6 }, true);
    const z0 = bike.pos.z;
    const inp = emptyInput(); inp.brakeF = 0.55; inp.brakeR = 1;
    let stopped = false;
    const tr: string[] = [];
    let k = 0;
    run(6, inp, () => { if (!stopped && bike.speed < 0.3) stopped = true; if (k++ % 24 === 0) tr.push(`v=${bike.speed.toFixed(1)} lean=${(bike.lean*57.3).toFixed(1)} upY=${bike.up.y.toFixed(2)} fwdY=${bike.fwd.y.toFixed(2)} δ=${(bike.steerAngle*57.3).toFixed(1)} gF=${+bike.front.grounded}${+bike.rear.grounded} skidF=${bike.front.skid.toFixed(1)} skidR=${bike.rear.skid.toFixed(1)}`); });
    if (bike.up.y < 0.9) console.log(tr.join('\n'));
    const dist = Math.abs(bike.pos.z - z0);
    expect(stopped).toBe(true);
    expect(dist).toBeGreaterThan(9);
    expect(dist).toBeLessThan(30);
    expect(bike.up.y).toBeGreaterThan(0.9);
  });

  it('a pop lifts the bike off flat ground', () => {
    const { bike, run } = makeWorld(0);
    run(1.5);
    const inp = emptyInput(); inp.crouch = true;
    run(0.4, inp);
    inp.crouch = false;
    let maxAir = 0;
    run(1, inp, () => { maxAir = Math.max(maxAir, bike.airTime); });
    expect(maxAir).toBeGreaterThan(0.1);
  });
});
