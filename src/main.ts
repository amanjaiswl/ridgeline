import RAPIER from '@dimforge/rapier3d-compat';
import GUI from 'lil-gui';
import * as THREE from 'three';
import { AudioEngine } from './audio/audio';
import { clamp, smoothstep } from './core/math';
import { Input } from './gameplay/input';
import { Race } from './gameplay/race';
import { Bike, GroundCast } from './physics/bike';
import { P } from './physics/params';
import { HelmetCam } from './render/camera';
import { Environment } from './render/environment';
import { Post } from './render/post';
import { Viewmodel } from './render/viewmodel';
import { Course, Surface } from './terrain/course';
import { TerrainManager } from './terrain/terrainManager';
import { Hud } from './ui/hud';

const DT = 1 / 120;
const MAX_SUBSTEPS = 5;

async function main() {
  await RAPIER.init();
  const canvas = document.getElementById('game') as HTMLCanvasElement;
  const renderer = new THREE.WebGLRenderer({ canvas, antialias: false, powerPreference: 'high-performance' });
  renderer.setPixelRatio(Math.min(devicePixelRatio, 1.5));
  renderer.setSize(innerWidth, innerHeight, false);
  renderer.toneMapping = THREE.AgXToneMapping;
  renderer.toneMappingExposure = 1.05;
  renderer.shadowMap.enabled = true;
  renderer.shadowMap.type = THREE.PCFShadowMap;

  const scene = new THREE.Scene();
  const env = new Environment(scene, renderer);
  const course = new Course(1337);

  const world = new RAPIER.World({ x: 0, y: -9.81, z: 0 });
  world.timestep = DT;
  const terrain = new TerrainManager(world);
  scene.add(terrain.group);

  let bike!: Bike;
  const cast: GroundCast = (o, d, max) => {
    const hit = world.castRayAndGetNormal(new RAPIER.Ray(o, d), max, true, undefined, undefined, undefined, bike?.body);
    return hit ? { toi: hit.timeOfImpact, normal: new THREE.Vector3(hit.normal.x, hit.normal.y, hit.normal.z) } : null;
  };

  const hud = new Hud(course);
  const helmet = new HelmetCam(innerWidth / innerHeight);
  const post = new Post(renderer, scene, helmet.camera);
  post.setSize(innerWidth, innerHeight);
  const viewmodel = new Viewmodel();
  scene.add(viewmodel.root);
  const audio = new AudioEngine();
  const input = new Input();

  // spawn at the start gate (bike body frozen until loaded)
  const startS = course.startS;
  const spawn = new THREE.Vector3(course.xAt(startS), course.yAt(startS) + P.comHeight + 0.08, course.zAt(startS));
  bike = new Bike(world, cast, spawn, course.headingAt(startS));
  bike.body.setEnabled(false);

  const race = new Race(course, bike, {
    toast: (t, k) => hud.toast(t, k),
    section: name => hud.section(name),
    checkpoint: (_i, _split, delta) => { if (delta !== null) hud.toast((delta < 0 ? '−' : '+') + (Math.abs(delta) / 1000).toFixed(2) + 's', delta < 0 ? 'split ahead' : 'split behind'); },
    landed: (L, sev) => {
      helmet.addTrauma(0.15 + sev * 0.55);
      helmet.fovKick -= 2 + sev * 4;
      audio.impact(0.35 + sev * 0.8, bike.front.bottomOut > 0 || bike.rear.bottomOut > 0);
      input.rumble(0.4 + sev * 0.6, 0.3, 140 + sev * 80);
      if (sev > 0.8) hitStop = 0.06;
      void L;
    },
    crashed: reason => {
      audio.crash();
      helmet.addTrauma(1);
      helmet.mode = 'chase';
      hud.crash(reason);
      input.rumble(1, 1, 400);
    },
    finished: (ms, best) => { hud.finish(ms, best, race.trickScore); setState('finished'); },
  });

  // ---------- state & UI wiring ----------
  type Mode = 'menu' | 'play' | 'paused' | 'finished';
  let mode: Mode = 'menu';
  const $ = (id: string) => document.getElementById(id)!;
  function setState(m: Mode) {
    mode = m;
    $('menu').classList.toggle('hidden', m !== 'menu');
    $('pause').classList.toggle('hidden', m !== 'paused');
    $('finish').classList.toggle('hidden', m !== 'finished');
    $('hud').classList.toggle('hidden', m === 'menu');
  }
  const startRun = () => {
    audio.start();
    bike.body.setEnabled(true);
    race.restart();
    helmet.snap(feed());
    hud.clearCrash();
    setState('play');
  };
  $('ride').addEventListener('click', startRun);
  $('again').addEventListener('click', startRun);
  $('resume').addEventListener('click', () => setState('play'));
  const bindRange = (id: string, f: (v: number) => void) => { const el = $(id) as HTMLInputElement; el.addEventListener('input', () => f(Number(el.value))); };
  bindRange('opt-fov', v => helmet.settings.baseFov = v);
  bindRange('opt-shake', v => helmet.settings.shake = v / 100);
  bindRange('opt-distort', v => post.gopro.uniforms.uDistort.value = v / 100);
  let blurSetting = 1;
  bindRange('opt-blur', v => blurSetting = v / 100);
  bindRange('opt-vol', v => audio.setVolume(v / 100));
  ($('opt-horizon') as HTMLInputElement).addEventListener('change', e => helmet.settings.horizonLock = (e.target as HTMLInputElement).checked);
  ($('opt-dot') as HTMLInputElement).addEventListener('change', e => $('center-dot').classList.toggle('hidden', !(e.target as HTMLInputElement).checked));
  ($('opt-assist') as HTMLInputElement).addEventListener('change', e => race.assists.jumpSpeed = (e.target as HTMLInputElement).checked);

  // ---------- dev tuning panel ----------
  const gui = new GUI({ title: 'Ridgeline tuning (G)' });
  gui.hide();
  const fs = gui.addFolder('Suspension & tyres');
  fs.add(P, 'zetaComp', 0.05, 1); fs.add(P, 'zetaReb', 0.05, 1); fs.add(P, 'progression', 0, 4); fs.add(P, 'pacB', 3, 20); fs.add(P, 'pacC', 1, 2);
  const fsteer = gui.addFolder('Steering & balance');
  fsteer.add(P, 'leanKp', 5, 120); fsteer.add(P, 'leanKd', 1, 40); fsteer.add(P, 'maxLeanDeg', 20, 65); fsteer.add(P, 'steerKp', 0.2, 5); fsteer.add(P, 'steerKd', 0, 20);
  const fair = gui.addFolder('Air');
  fair.add(P, 'airPitchAccel', 2, 30); fair.add(P, 'airYawAccel', 2, 30); fair.add(P, 'airMaxRate', 2, 14); fair.add(P, 'popSpeed', 0.5, 4); fair.add(P, 'popPitch', 0, 6);
  const fcam = gui.addFolder('Camera');
  fcam.add(helmet.settings, 'baseFov', 60, 110); fcam.add(helmet.settings, 'speedFov', 0, 30); fcam.add(helmet.settings, 'pitchDownDeg', 0, 35); fcam.add(helmet.settings, 'rollFollow', 0, 1);
  const flook = gui.addFolder('Look');
  flook.add(renderer, 'toneMappingExposure', 0.3, 2.5);
  flook.add(post.gopro.uniforms.uSaturation, 'value', 0.5, 1.6).name('saturation');
  flook.add(post.gopro.uniforms.uContrast, 'value', 0.8, 1.4).name('contrast');
  flook.add(post.gopro.uniforms.uGrain, 'value', 0, 0.08).name('grain');

  // ---------- interpolation buffers ----------
  const prevPos = new THREE.Vector3(), prevQuat = new THREE.Quaternion();
  const currPos = new THREE.Vector3().copy(bike.pos), currQuat = new THREE.Quaternion().copy(bike.quat);
  prevPos.copy(currPos); prevQuat.copy(currQuat);
  const iPos = new THREE.Vector3(), iQuat = new THREE.Quaternion();
  let roughness = 0;
  let hitStop = 0;
  let rumbleTimer = 0;

  function feed() {
    return {
      pos: iPos, quat: iQuat, vel: bike.vel, speed: bike.speed, lean: bike.lean,
      yawRate: bike.angVel.dot(bike.up), grounded: bike.grounded, crouch: bike.crouch, roughness,
    };
  }

  function headClearance(): number {
    const head = bike.toWorld(bike.headLocal);
    const o = head.clone(); o.y += 1.5;
    const hit = cast(o, new THREE.Vector3(0, -1, 0), 3.5);
    return hit ? hit.toi - 1.5 : 10;
  }

  // ---------- loading ----------
  terrain.requestBackdrop(course.xAt(course.length / 2), course.zAt(course.length / 2));
  let loaded = false;

  addEventListener('resize', () => {
    renderer.setSize(innerWidth, innerHeight, false);
    post.setSize(innerWidth, innerHeight);
    helmet.camera.aspect = innerWidth / innerHeight;
    helmet.camera.updateProjectionMatrix();
  });

  // ---------- main loop ----------
  let acc = 0;
  let last = performance.now();
  const step = () => {
    const now = performance.now();
    let frameDt = Math.min((now - last) / 1000, 0.1);
    last = now;

    const { rider, actions } = input.read(frameDt, !bike.grounded);
    if (actions.toggleGui) gui._hidden ? gui.show() : gui.hide();
    if (actions.pause && (mode === 'play' || mode === 'paused')) setState(mode === 'play' ? 'paused' : 'play');
    if (mode === 'play' && actions.restart) startRun();

    // terrain streaming follows the rider (or the spawn while loading)
    terrain.update(bike.pos);
    if (!loaded) {
      const ready = terrain.collidersReadyAt(spawn.x, spawn.z) && terrain.backdropReady;
      const pct = Math.round(100 * (1 - Math.min(terrain.pendingCount, 60) / 60));
      $('load-pct').textContent = ready ? '100%' : pct + '%';
      if (ready) { loaded = true; ($('ride') as HTMLButtonElement).disabled = false; $('loading').textContent = 'Ready.'; }
    }

    // time scale: slow-mo at the start of a crash, hit-stop on huge landings
    let timeScale = 1;
    if (race.state === 'crashed') timeScale = race.crashTimer < 0.8 ? 0.35 : 1;
    if (hitStop > 0) { hitStop -= frameDt; timeScale = 0.08; }

    if (mode === 'play') {
      if (race.state === 'crashed' && (actions.respawn && race.crashTimer > 0.3 || race.crashTimer > 2.4)) {
        race.respawn(); helmet.snap(feed()); hud.clearCrash();
      } else if (race.state === 'riding' && actions.respawn) {
        race.respawn(); helmet.snap(feed());
      }
      acc += frameDt * timeScale;
      let n = 0;
      const crashed = race.state === 'crashed';
      const inp = crashed ? { ...rider, steer: 0, pedal: 0, brakeF: 0, brakeR: 0, crouch: false, pitch: 0, yaw: 0, roll: 0 } : rider;
      while (acc >= DT && n < MAX_SUBSTEPS) {
        prevPos.copy(bike.pos); prevQuat.copy(bike.quat);
        race.preStep(DT);
        const surf = surfaceAt();
        if (crashed) { bike.readState(); bike.body.resetForces(true); bike.body.resetTorques(true); }
        else bike.step(DT, inp, surf);
        world.step();
        bike.readState();
        race.postStep(DT, headClearance());
        acc -= DT; n++;
      }
      if (n === MAX_SUBSTEPS) acc = 0;
      currPos.copy(bike.pos); currQuat.copy(bike.quat);
    }
    const alpha = mode === 'play' ? clamp(acc / DT, 0, 1) : 1;
    iPos.lerpVectors(prevPos, currPos, alpha);
    iQuat.slerpQuaternions(prevQuat, currQuat, alpha);

    // feel inputs
    const r = Math.abs(bike.front.compVel) + Math.abs(bike.rear.compVel);
    roughness += (r - roughness) * Math.min(1, frameDt * 12);
    helmet.update(frameDt, feed());
    viewmodel.root.visible = helmet.mode === 'fp';
    viewmodel.update(iPos, iQuat, bike.steerAngle, bike.front.compression, bike.front.spin, bike.crouch);
    env.follow(iPos);

    audio.update(frameDt, {
      speed: bike.speed, grounded: bike.grounded, airTime: bike.airTime, roughness,
      skid: Math.max(bike.front.skid, bike.rear.skid), coasting: rider.pedal === 0,
      wheelRps: Math.abs(bike.vel.dot(bike.fwd)) / (2 * Math.PI * P.wheelRadius),
      surface: bike.surface, tension: race.tension, crashed: race.state === 'crashed',
    });
    rumbleTimer -= frameDt;
    if (rumbleTimer <= 0 && mode === 'play' && bike.grounded) {
      rumbleTimer = 0.08;
      input.rumble(0, clamp(0.04 + roughness * 0.08 * smoothstep(1, 12, bike.speed), 0, 0.35), 100);
    }

    hud.update(bike.speed, race.timeMs, race.s);
    post.render(frameDt, smoothstep(13, 27, bike.speed) * blurSetting * (helmet.mode === 'fp' ? 1 : 0));
    requestAnimationFrame(step);
  };

  function surfaceAt(): Surface {
    // on the line: section surface; off it: loose
    const dx = bike.pos.x - course.xAt(race.s), dz = bike.pos.z - course.zAt(race.s);
    const off = Math.hypot(dx, dz) - course.params(race.s).width * 0.5;
    return off > 0.6 ? Surface.Loose : course.params(race.s).surface;
  }

  requestAnimationFrame(step);
  (window as any).__ridgeline = { bike, race, course, terrain, helmet, world };
}

main().catch(err => {
  console.error(err);
  document.getElementById('loading')!.textContent = 'Failed to start: ' + (err?.message ?? err);
});
