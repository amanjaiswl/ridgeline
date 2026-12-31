import { Vector3 } from 'three';
import { clamp, G, smoothstep } from '../core/math';
import { Bike, LandingEvent } from '../physics/bike';
import { P } from '../physics/params';
import { Course, SECTIONS, Surface } from '../terrain/course';

export type RaceState = 'ready' | 'riding' | 'crashed' | 'finished';

export interface RaceEvents {
  toast(text: string, kind?: 'trick' | 'info' | 'bad' | 'split'): void;
  landed(e: LandingEvent, severity: number): void;
  crashed(reason: string): void;
  finished(timeMs: number, best: number | null): void;
  checkpoint(index: number, splitMs: number, deltaMs: number | null): void;
  section(name: string): void;
}

export interface Assists { jumpSpeed: boolean; landing: boolean; }

const BEST_KEY = 'ridgeline.best.v1';
const SPLITS_KEY = 'ridgeline.splits.v1';

/** Race flow, crash rules, checkpoints, tricks and the invisible jump-speed governor. */
export class Race {
  state: RaceState = 'ready';
  s = 0;                    // progress along the course (m)
  timeMs = 0;
  started = false;
  lastCheckpoint = -1;
  crashTimer = 0;
  crashReason = '';
  tension = 0;
  assists: Assists = { jumpSpeed: true, landing: true };
  private splits: number[] = [];
  private bestSplits: number[] = JSON.parse(localStorage.getItem(SPLITS_KEY) ?? '[]');
  private section = -1;
  private upsideTimer = 0;
  trickScore = 0;
  crashes = 0; topSpeed = 0; airSeconds = 0; // run stats
  lastJudged: LandingEvent | null = null;
  private wasGrounded = true;
  runs = 0;

  constructor(readonly course: Course, readonly bike: Bike, private ev: RaceEvents) {}

  get best(): number | null { const v = localStorage.getItem(BEST_KEY); return v ? Number(v) : null; }

  spawnPose(s: number) {
    const c = this.course;
    const h = c.headingAt(s);
    const pitch = Math.atan(c.slopeAt(s));
    // a speed the rider could actually hold through the next corners
    let k = 0;
    for (let a = 0; a <= 30; a += 3) k = Math.max(k, Math.abs(c.kappaAt(s + a)));
    const speed = Math.min(7, Math.sqrt(3.5 / Math.max(k, 1e-3)));
    return { pos: new Vector3(c.xAt(s), c.yAt(s) + (P.comHeight + 0.08) / Math.cos(pitch), c.zAt(s)), heading: h, pitch, speed };
  }

  /** What the tyres are on: the section's surface on the line, loose rock beyond its edge. */
  surface(): Surface {
    const c = this.course, p = c.params(this.s);
    const off = Math.hypot(this.bike.pos.x - c.xAt(this.s), this.bike.pos.z - c.zAt(this.s)) - p.width * 0.5;
    return off > 0.6 ? Surface.Loose : p.surface;
  }

  restart() {
    const sp = this.spawnPose(this.course.startS);
    this.bike.reset(sp.pos, sp.heading, 0, sp.pitch);
    this.s = this.course.startS;
    this.timeMs = 0; this.started = false; this.lastCheckpoint = -1; this.splits = [];
    this.state = 'riding'; this.crashTimer = 0; this.trickScore = 0; this.section = -1; this.crashes = 0; this.topSpeed = 0; this.airSeconds = 0;
    this.runs++;
  }

  respawn() {
    const s = this.lastCheckpoint >= 0 ? this.course.checkpoints[this.lastCheckpoint] : this.course.startS;
    const sp = this.spawnPose(s);
    this.bike.reset(sp.pos, sp.heading, this.lastCheckpoint >= 0 ? sp.speed : 0, sp.pitch);
    this.s = s;
    this.state = 'riding';
    this.crashTimer = 0;
  }

  /** Called every physics step before bike.step. */
  preStep(_dt: number) {
    const b = this.bike;
    this.s = this.course.locate(b.pos.x, b.pos.z, this.s, 40);
    // ---- invisible jump-speed governor (rider "feathering" toward the right speed) ----
    b.popScale = 1;
    if (this.state !== 'riding') return;
    const j = this.course.jumps.find(j => this.s > j.sLip - 90 && this.s < j.sLip + 1);
    if (j && b.grounded) {
      const toLip = j.sLip - this.s;
      // pops on steep lips mostly set rotation; keep the designed trajectory honest
      if (toLip < 10) b.popScale = 0.3;
      if (this.assists.jumpSpeed && toLip < 70) {
        // aim at the upper-middle of the window: real flights lose ~1 m to drag and early take-off
        const win = j.design.vMax - j.design.vMin;
        // +0.3 m/s: compressing into the kicker's transition costs speed the climb term below doesn't see
        // (the 22 m canyon gap left the lip 0.2 m/s under vMin and cased the knuckle)
        const lo = j.design.vMin + 0.45 * win + 0.3, hi = j.design.vMax - 0.15 * win + 0.3;
        // judge the speed the rider will have AT THE LIP (the kicker climb costs speed: v² − 2gΔy)
        const v0 = b.vel.dot(b.fwd);
        const v = Math.sqrt(Math.max(v0 * v0 - 2 * G * Math.max(this.course.yAt(j.sLip) - this.course.yAt(this.s), 0), 0));
        const w = smoothstep(70, 30, toLip);
        let a = 0;
        if (v < lo) a = Math.min(3.5, (lo - v) * 2.5);
        else if (v > hi) a = -Math.min(4.5, (v - hi) * 2.5);
        if (a !== 0) b.assistForce.addScaledVector(b.fwd, a * P.mass * w);
      }
    }
  }

  /** Called every physics step after the world step. */
  postStep(dt: number, headClearance: number) {
    const b = this.bike, c = this.course;
    if (this.state === 'crashed') {
      this.crashTimer += dt;
      if (this.started) this.timeMs += dt * 1000;
      return;
    }
    if (this.state !== 'riding') { this.wasGrounded = b.grounded; return; }

    // clean lip technique: as the rear wheel leaves a kicker the rider drives through the lip with
    // their legs, so the bike flies at the kicker angle instead of sagging off it (front wheel is
    // already past the lip, only the rear supports the bike). Never adds more than the design angle.
    if (this.assists.jumpSpeed && this.wasGrounded && !b.grounded) {
      const j = c.jumps.find(j => this.s > j.sLip - 1.5 && this.s < j.sLip + 2);
      if (j) {
        const sp = b.vel.length(), hz = Math.hypot(b.vel.x, b.vel.z);
        const ang = Math.atan2(b.vel.y, hz), th = j.geo.theta;
        if (ang < th && hz > 1) {
          const k = Math.cos(th) * sp / hz;
          b.vel.set(b.vel.x * k, Math.sin(th) * sp, b.vel.z * k);
          b.body.setLinvel({ x: b.vel.x, y: b.vel.y, z: b.vel.z }, true);
        }
      }
    }
    this.wasGrounded = b.grounded;

    // start the clock as the rider leaves the gate
    if (!this.started && this.s > c.startS + 2) { this.started = true; }
    if (this.started) this.timeMs += dt * 1000;
    this.topSpeed = Math.max(this.topSpeed, b.speed); if (b.airTime > 0.25) this.airSeconds += dt;

    // sections
    const sec = c.sectionIndex(this.s);
    if (sec !== this.section) { this.section = sec; this.ev.section(SECTIONS[sec].name); }

    // checkpoints
    const next = this.lastCheckpoint + 1;
    if (next < c.checkpoints.length && this.s >= c.checkpoints[next]) {
      this.lastCheckpoint = next;
      this.splits[next] = this.timeMs;
      const ref = this.bestSplits[next];
      this.ev.checkpoint(next, this.timeMs, ref ? this.timeMs - ref : null);
    }

    // finish
    if (this.s >= c.finishS) {
      this.state = 'finished';
      const best = this.best;
      if (best === null || this.timeMs < best) {
        localStorage.setItem(BEST_KEY, String(Math.round(this.timeMs)));
        localStorage.setItem(SPLITS_KEY, JSON.stringify(this.splits));
        this.bestSplits = this.splits.slice();
      }
      this.ev.finished(this.timeMs, best);
      return;
    }

    // ---- landing judgement ----
    const L = b.lastLanding;
    if (L) {
      b.lastLanding = null;
      const sev = clamp((L.vPerp - 1.5) / 5, 0, 1.5);
      this.lastJudged = L;
      if (L.vPerp > 7.8) return this.crash('Too hard — legs gave out');
      if (L.yawOff > 0.62 && L.speed > 4) return this.crash('Landed sideways');
      if (Math.abs(L.roll) > 1.2) return this.crash('Landed on the side');
      if (L.noseDown > 0.75) return this.crash('Over the bars');
      this.ev.landed(L, sev);
      this.judgeTrick(L);
    }

    // ---- other crash rules ----
    if (headClearance < 0.05) return this.crash('Head first');
    if (b.up.y < 0.15 && b.grounded) { this.upsideTimer += dt; if (this.upsideTimer > 0.35) return this.crash('Tipped over'); } else this.upsideTimer = 0;
    if (b.pos.y < c.yAt(this.s) - 22) return this.crash('Into the void');
    if (b.grounded && b.speed < 0.3 && Math.abs(b.lean) > 1.0) return this.crash('Fell over');

    // ---- tension: exposure × speed + upcoming jumps + air ----
    const p = c.params(this.s);
    const upcoming = c.jumps.find(j => this.s > j.sLip - 60 && this.s < j.sLip);
    const target = clamp(p.exposure * smoothstep(4, 16, b.speed) * 0.55 + (upcoming ? smoothstep(60, 5, upcoming.sLip - this.s) * 0.6 : 0) + (b.grounded ? 0 : 0.25), 0, 1);
    this.tension += (target - this.tension) * Math.min(1, dt * 1.5);
  }

  private judgeTrick(L: LandingEvent) {
    const r = this.bike.airRot;
    void L;
    const flips = Math.round(r.x / (2 * Math.PI));
    const spins = Math.round(Math.abs(r.y) / Math.PI) ; // in halves
    const names: string[] = [];
    if (flips !== 0) names.push((Math.abs(flips) > 1 ? `Double ` : '') + (flips > 0 ? 'Backflip' : 'Frontflip'));
    if (spins >= 2) names.push(`${spins * 180}`);
    if (Math.abs(r.z) > Math.PI * 1.5) names.push('Barrel Roll');
    if (names.length) {
      const pts = Math.abs(flips) * 1000 + Math.floor(spins / 2) * 600;
      this.trickScore += pts;
      this.ev.toast(names.join(' + ') + (pts ? `  +${pts}` : ''), 'trick');
    }
  }

  crash(reason: string) {
    if (this.state !== 'riding') return;
    this.state = 'crashed';
    this.crashes++;
    this.crashTimer = 0;
    this.crashReason = reason;
    this.ev.crashed(reason);
  }
}
