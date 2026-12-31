import RAPIER from '@dimforge/rapier3d-compat';
import GUI from 'lil-gui';
import * as THREE from 'three';
import { AudioEngine } from './audio/audio';
import { clamp, smoothstep } from './core/math';
import { AdaptiveResolution, detectTier, QUALITY, Tier } from './core/quality';
import { drive } from './gameplay/autopilot';
import { Input } from './gameplay/input';
import { Race } from './gameplay/race';
import { Bike, emptyInput, GroundCast } from './physics/bike';
import { P } from './physics/params';
import { Ragdoll } from './physics/ragdoll';
import { installAtmosphere } from './render/atmosphere';
import { HelmetCam } from './render/camera';
import { Dressing } from './render/dressing';
import { Dust } from './render/dust';
import { Environment } from './render/environment';
import { Post } from './render/post';
import { loadTerrainTextures } from './render/terrainTextures';
import { Viewmodel } from './render/viewmodel';
import { Course, Surface } from './terrain/course';
import { TerrainManager } from './terrain/terrainManager';
import { fmtTime, Hud } from './ui/hud';

const DT = 1 / 120;
const MAX_SUBSTEPS = 12; // real time down to 10 fps: a slow frame must never turn into slow motion
const $ = (id: string) => document.getElementById(id)!;
const SETTINGS_KEY = 'ridgeline.settings.v2';

async function main() {
  const canvas = $('game') as HTMLCanvasElement;
  let progress = 0;
  const setProgress = (p: number) => { progress = Math.max(progress, p); $('load-bar').style.transform = `scaleX(${progress})`; };

  await Promise.all([RAPIER.init(), document.fonts.load('600 40px "Barlow Condensed"'), document.fonts.load('700 40px "Barlow Condensed"')]);
  installAtmosphere();
  const renderer = new THREE.WebGLRenderer({ canvas, antialias: false, powerPreference: 'high-performance', stencil: false, depth: false });
  renderer.toneMapping = THREE.NoToneMapping;        // the lens pass does exposure, tone curve and sRGB in one go
  renderer.outputColorSpace = THREE.LinearSRGBColorSpace;
  renderer.shadowMap.enabled = true;
  renderer.shadowMap.type = THREE.PCFShadowMap;
  renderer.info.autoReset = false;
  const gl = renderer.getContext() as WebGL2RenderingContext;

  // ---------- quality ----------
  const saved: Record<string, string | boolean> = JSON.parse(localStorage.getItem(SETTINGS_KEY) ?? '{}');
  const detected = detectTier(gl);
  const query = new URLSearchParams(location.search);
  const pickTier = (): Tier => { const v = String(query.get('q') ?? saved['opt-quality'] ?? 'auto'); return v in QUALITY ? (v as Tier) : detected; };
  let quality = QUALITY[pickTier()];
  const adaptive = new AdaptiveResolution(gl);

  const scene = new THREE.Scene();
  const env = new Environment(scene, renderer);
  const course = new Course(1337);
  const world = new RAPIER.World({ x: 0, y: -9.81, z: 0 });
  world.timestep = DT;
  const terrain = new TerrainManager(world);
  scene.add(terrain.group);
  const dressing = new Dressing(course);
  scene.add(dressing.group);
  const dust = new Dust(420, env.sunDir);
  scene.add(dust.points);

  let bike!: Bike;
  const cast: GroundCast = (o, d, max) => {
    const hit = world.castRayAndGetNormal(new RAPIER.Ray(o, d), max, true, undefined, undefined, undefined, bike?.body);
    return hit ? { toi: hit.timeOfImpact, normal: new THREE.Vector3(hit.normal.x, hit.normal.y, hit.normal.z) } : null;
  };

  const hud = new Hud(course);
  const helmet = new HelmetCam(innerWidth / innerHeight);
  helmet.groundAt = (x, y, z) => { const h = cast(new THREE.Vector3(x, y, z), new THREE.Vector3(0, -1, 0), 40); return h ? y - h.toi : -Infinity; };
  const post = new Post(renderer, quality.samples);
  const viewmodel = new Viewmodel();
  scene.add(viewmodel.root, viewmodel.rider);
  const ragdoll = new Ragdoll(world);
  const audio = new AudioEngine();
  const input = new Input();

  // ---------- sizing: canvas ≤ native, 3D render ≤ quality budget × adaptive scale ----------
  let minScale = 0.5;
  let fullK = 1;
  /** Only the 3D render target follows the adaptive scale; touching the canvas would throw its buffer away. */
  const resize3d = () => { const k = fullK * Math.max(adaptive.scale, minScale); post.setSize(innerWidth * k, innerHeight * k, quality.samples); };
  function resize() {
    const css = innerWidth * innerHeight, dpr = Math.min(devicePixelRatio, 2);
    const outMP = Math.min((css * dpr * dpr) / 1e6, Math.max(quality.maxMP * 1.5, 1.3));
    renderer.setPixelRatio(Math.sqrt((outMP * 1e6) / css));
    renderer.setSize(innerWidth, innerHeight, false);
    const mp = Math.min(outMP, quality.maxMP);
    minScale = Math.min(1, Math.sqrt(quality.minMP / mp));
    fullK = Math.sqrt((mp * 1e6) / css);
    resize3d();
    helmet.camera.aspect = innerWidth / innerHeight;
    helmet.camera.updateProjectionMatrix();
  }
  function applyQuality() {
    quality = QUALITY[pickTier()];
    env.setShadowSize(quality.shadow);
    terrain.density = quality.density;
    adaptive.scale = 1; resize();
    const names: Record<Tier, string> = { low: 'Low', medium: 'Medium', high: 'High', ultra: 'Ultra' };
    $('quality-note').textContent = `Auto picks ${names[detected]} for your graphics chip. Adaptive resolution then trades sharpness for a steady frame rate.`;
  }
  applyQuality();
  addEventListener('resize', resize);
  (navigator as any).getBattery?.().then((b: any) => {
    const f = () => { adaptive.ceiling = b.charging ? 1 : 0.82; };
    f(); b.addEventListener('chargingchange', f);
  }).catch(() => {});

  // ---------- rider at the start gate ----------
  const startS = course.startS;
  const spawn = new THREE.Vector3(course.xAt(startS), course.yAt(startS) + P.comHeight + 0.02, course.zAt(startS));
  bike = new Bike(world, cast, spawn, course.headingAt(startS));
  bike.body.setEnabled(false);
  for (const w of [bike.front, bike.rear]) w.compression = w.travel * (w === bike.front ? P.sagF : P.sagR);

  type Mode = 'menu' | 'count' | 'play' | 'paused' | 'finished';
  let mode: Mode = 'menu';
  let hitStop = 0, fade = 0, fadeTo = 1;
  let riderView: 'fp' | 'chase' = 'fp';

  const setCamera = (m: HelmetCam['mode'], cut = true) => { if (cut) helmet.cut(m); else helmet.mode = m; viewmodel.setView(m === 'fp' ? 'fp' : 'third'); };

  const race = new Race(course, bike, {
    toast: (t, k) => hud.toast(t, k),
    section: name => hud.section(name),
    checkpoint: (_i, _split, delta) => { audio.beep(880, 0.09, 0.07); if (delta !== null) hud.split(delta); },
    landed: (L, sev) => {
      helmet.addTrauma(0.15 + sev * 0.55);
      helmet.fovKick -= 2 + sev * 4;
      audio.impact(0.35 + sev * 0.8, bike.front.bottomOut > 0 || bike.rear.bottomOut > 0);
      input.rumble(0.4 + sev * 0.6, 0.3, 140 + sev * 80);
      dust.burst(bike.rear.contact, bike.vel, clamp(L.vPerp / 5, 0.2, 1));
      if (L.airTime > 1.2) hud.toast(`${L.airTime.toFixed(1)} s air`);
      if (sev > 0.8) hitStop = 0.05;
    },
    crashed: reason => {
      audio.crash();
      helmet.addTrauma(1);
      ragdoll.start(viewmodel.limbs, bike.vel, bike.angVel, bike.pos);
      viewmodel.detached = true;
      dust.burst(bike.pos.clone().setY(bike.pos.y - 0.7), bike.vel, 1);
      setCamera('crash', false);
      hud.crash(reason);
      input.rumble(1, 1, 400);
    },
    finished: (ms, best) => {
      hud.finish(ms, best, [`Top speed ${Math.round(race.topSpeed * 3.6)} km/h`, `${race.airSeconds.toFixed(1)} s in the air`, race.crashes ? `${race.crashes} ${race.crashes === 1 ? 'crash' : 'crashes'}` : 'no crashes', race.trickScore ? `${race.trickScore} trick points` : ''].filter(Boolean).join(', '));
      audio.beep(660, 0.12); setTimeout(() => audio.beep(990, 0.3), 130);
      setCamera('chase', false);
      setTimeout(() => { if (race.state === 'finished') setState('finished'); }, 1400);
    },
  });

  // ---------- screens ----------
  let settingsFrom: Mode = 'menu';
  function setState(m: Mode) {
    mode = m;
    $('menu').classList.toggle('hidden', m !== 'menu');
    $('pause').classList.toggle('hidden', m !== 'paused');
    $('finish').classList.toggle('hidden', m !== 'finished');
    $('settings').classList.add('hidden');
    $('hud').classList.toggle('hidden', m === 'menu' || m === 'finished' || m === 'paused');
    if (m === 'paused') $('resume').focus(); if (m === 'finished') $('again').focus(); if (m === 'menu') $('ride').focus();
    if (m === 'menu' || m === 'paused' || m === 'finished') audio.quiet(true); else audio.quiet(false);
  }
  const remount = () => { ragdoll.stop(); viewmodel.detached = false; hud.clearCrash(); dust.clear(); resetPose(); setCamera(riderView); };
  let countTimer = 0;
  const startRun = (countdown: boolean) => {
    (document.activeElement as HTMLElement | null)?.blur();
    audio.start();
    race.restart(); remount();
    acc = 0;
    if (countdown) { countTimer = 2.4; lastCount = 4; bike.body.setEnabled(false); setState('count'); }
    else { bike.body.setEnabled(true); setState('play'); }
    fade = 0;
  };
  let lastCount = 4;
  const toTitle = () => { race.restart(); race.state = 'ready'; remount(); bike.body.setEnabled(false); setCamera('title'); fade = 0; showBest(); setState('menu'); };
  const showBest = () => { const b = race.best; $('best-line').textContent = b ? `Your best ${fmtTime(b)}` : ''; };
  $('ride').addEventListener('click', () => startRun(true));
  $('again').addEventListener('click', () => startRun(true));
  $('restart').addEventListener('click', () => startRun(true));
  $('resume').addEventListener('click', () => setState('play'));
  $('quit').addEventListener('click', toTitle);
  $('finish-quit').addEventListener('click', toTitle);
  for (const id of ['menu-settings', 'pause-settings']) $(id).addEventListener('click', () => { settingsFrom = mode; $('menu').classList.add('hidden'); $('pause').classList.add('hidden'); $('settings').classList.remove('hidden'); });
  const closeSettings = () => setState(settingsFrom);
  $('settings-back').addEventListener('click', closeSettings);
  document.addEventListener('visibilitychange', () => { if (document.hidden && mode === 'play') setState('paused'); });

  // ---------- settings (remembered) ----------
  let blurSetting = 0.8;
  const bind = (id: string, f: (v: any) => void) => {
    const el = $(id) as HTMLInputElement | HTMLSelectElement, box = el instanceof HTMLInputElement && el.type === 'checkbox';
    if (id in saved) { if (box) (el as HTMLInputElement).checked = !!saved[id]; else el.value = String(saved[id]); }
    const read = () => box ? (el as HTMLInputElement).checked : el.value;
    f(read());
    el.addEventListener(el instanceof HTMLSelectElement || box ? 'change' : 'input', () => { saved[id] = read(); localStorage.setItem(SETTINGS_KEY, JSON.stringify(saved)); f(read()); });
  };
  bind('opt-quality', () => applyQuality());
  bind('opt-adaptive', v => { adaptive.enabled = v; if (!v) adaptive.scale = 1; resize(); });
  bind('opt-fps', v => $('hud-fps').classList.toggle('hidden', !v));
  bind('opt-vol', v => audio.setVolume(v / 100));
  bind('opt-fov', v => helmet.settings.baseFov = Number(v));
  bind('opt-shake', v => helmet.settings.shake = v / 100);
  bind('opt-distort', v => post.uniforms.uDistort.value = v / 100);
  bind('opt-blur', v => blurSetting = v / 100);
  bind('opt-horizon', v => helmet.settings.horizonLock = v);
  bind('opt-dot', v => $('center-dot').classList.toggle('hidden', !v));
  bind('opt-assist', v => race.assists.jumpSpeed = v);

  // ---------- dev tuning panel (G) ----------
  const gui = new GUI({ title: 'Tuning (G)' });
  gui.hide();
  const fs = gui.addFolder('Suspension & tyres');
  fs.add(P, 'zetaComp', 0.05, 1); fs.add(P, 'zetaReb', 0.05, 1); fs.add(P, 'progression', 0, 4); fs.add(P, 'pacB', 3, 20); fs.add(P, 'pacC', 1, 2);
  const fsteer = gui.addFolder('Steering & balance');
  fsteer.add(P, 'leanKp', 5, 120); fsteer.add(P, 'leanKd', 1, 40); fsteer.add(P, 'maxLeanDeg', 20, 65); fsteer.add(P, 'steerKp', 0.2, 5); fsteer.add(P, 'steerKd', 0, 20);
  const flook = gui.addFolder('Look');
  for (const k of ['uExposure', 'uSaturation', 'uBloom', 'uSharpen', 'uGrain', 'uVignette'] as const) flook.add(post.uniforms[k], 'value', 0, k === 'uExposure' ? 3 : 2).name(k.slice(1));
  flook.add(env.sun, 'intensity', 0, 12).name('sun');

  // ---------- interpolation ----------
  const prevPos = new THREE.Vector3(), prevQuat = new THREE.Quaternion(), currPos = new THREE.Vector3(), currQuat = new THREE.Quaternion();
  const iPos = new THREE.Vector3(), iQuat = new THREE.Quaternion(), iFwd = new THREE.Vector3(0, 0, -1), focus = new THREE.Vector3();
  let acc = 0, roughness = 0, rumbleTimer = 0, clock = 0;
  /** forget the last pose (teleports must not be interpolated across the map) */
  const resetPose = () => { prevPos.copy(bike.pos); currPos.copy(bike.pos); prevQuat.copy(bike.quat); currQuat.copy(bike.quat); };
  resetPose();

  const headClearance = () => {
    const o = bike.toWorld(bike.headLocal); o.y += 1.5;
    const hit = cast(o, new THREE.Vector3(0, -1, 0), 3.5);
    return hit ? hit.toi - 1.5 : 10;
  };

  const autopilot = { on: query.has('auto') };
  const hints: [number, string][] = [[0, 'Hold W to pedal'], [60, 'A and D lean the bike into turns'], [180, 'S brakes. Ease off before you turn'], [430, 'Pale flags mark a take-off. Stay straight and let it fly']];
  let hintAt = race.best ? hints.length : 0;

  let fpsAvg = 60, fpsShown = 0;
  let last = performance.now();
  let ready = false;

  function frame(now: number) {
    requestAnimationFrame(frame);
    const rawDt = (now - last) / 1000;
    const dt = clamp(rawDt, 0.0005, 0.1);
    last = now; clock += dt;

    const { rider, actions } = input.read(dt, !bike.grounded);
    if (actions.toggleGui) gui._hidden ? gui.show() : gui.hide();
    if (actions.pause) {
      if (!$('settings').classList.contains('hidden')) closeSettings();
      else if (mode === 'play' || mode === 'paused') setState(mode === 'play' ? 'paused' : 'play');
    }
    if (actions.camera && (mode === 'play' || mode === 'count')) { riderView = riderView === 'fp' ? 'chase' : 'fp'; if (race.state !== 'crashed') setCamera(riderView); }
    if (mode === 'play' && actions.restart) startRun(false);
    if (mode === 'count') {
      countTimer -= dt;
      const n = Math.ceil(countTimer / 0.8);
      if (n !== lastCount && n > 0) { lastCount = n; hud.count(String(n)); audio.beep(440); }
      if (countTimer <= 0) { hud.count('Go'); audio.beep(880, 0.35, 0.2); bike.body.setEnabled(true); setState('play'); }
    }

    terrain.update(ready && mode !== 'menu' ? bike.pos : spawn);

    // ---------- simulate ----------
    let timeScale = 1;
    if (race.state === 'crashed') timeScale = race.crashTimer < 0.7 ? 0.4 : 1;
    if (hitStop > 0) { hitStop -= dt; timeScale = 0.08; }
    if (mode === 'play') {
      if ((race.state === 'crashed' && (actions.respawn || race.crashTimer > 3.2)) || (race.state === 'riding' && actions.respawn)) { race.respawn(); remount(); fade = 0; acc = 0; }
      // never drop the rider through ground that hasn't streamed in yet
      const solid = terrain.collidersReadyAt(bike.pos.x, bike.pos.z);
      acc += solid ? dt * timeScale : 0;
      let n = 0;
      while (acc >= DT && n < MAX_SUBSTEPS) {
        prevPos.copy(bike.pos); prevQuat.copy(bike.quat);
        race.preStep(DT);
        if (race.state === 'crashed') { bike.readState(); bike.body.resetForces(true); bike.body.resetTorques(true); }
        else {
          const inp = race.state === 'finished' ? { ...emptyInput(), brakeF: 0.35, brakeR: 0.6 } : rider;
          if (autopilot.on && race.state === 'riding') drive(race, bike, inp);
          bike.step(DT, inp, race.surface());
        }
        world.step();
        bike.readState();
        race.postStep(DT, headClearance());
        acc -= DT; n++;
      }
      if (n === MAX_SUBSTEPS) acc = 0;
      if (n) { currPos.copy(bike.pos); currQuat.copy(bike.quat); }
      if (hintAt < hints.length && race.state === 'riding' && race.s >= hints[hintAt][0]) hud.hint(hints[hintAt++][1]);
    }
    if (mode !== 'play' && mode !== 'paused') world.step(); // the bike is frozen; this only registers streamed-in colliders
    const alpha = mode === 'play' ? clamp(acc / DT, 0, 1) : 1;
    iPos.lerpVectors(prevPos, currPos, alpha);
    iQuat.slerpQuaternions(prevQuat, currQuat, alpha);
    iFwd.set(0, 0, -1).applyQuaternion(iQuat);

    // ---------- feel ----------
    const pedal = autopilot.on ? 0.6 : rider.pedal, brake = Math.max(rider.brakeF, rider.brakeR);
    const live = mode === 'play' && race.state === 'riding';
    roughness += (Math.abs(bike.front.compVel) + Math.abs(bike.rear.compVel) - roughness) * Math.min(1, dt * 12);
    if (mode !== 'paused') {
      viewmodel.update(dt, { pos: iPos, quat: iQuat, steer: bike.steerAngle, forkComp: bike.front.compression, rearComp: bike.rear.compression, frontSpin: bike.front.spin, rearSpin: bike.rear.spin, crouch: bike.crouch, pedal: live && bike.grounded ? pedal : 0, brake: live ? brake : 0, speed: bike.speed, lean: bike.lean, grounded: bike.grounded });
      if (ragdoll.active) ragdoll.apply(viewmodel.limbs);
      if (live && bike.rear.grounded) {
        const loose = bike.surface === Surface.Slickrock ? 0.35 : 1, v = smoothstep(4, 18, bike.speed);
        dust.roost(dt, (8 + 46 * v) * loose * smoothstep(2, 6, bike.speed) + 60 * bike.rear.skid, bike.rear.contact, bike.vel, 0.28 + 0.25 * v, 0.10 + 0.10 * v + 0.12 * bike.rear.skid);
        if (bike.front.skid > 0.3) dust.roost(dt, 30, bike.front.contact, bike.vel, 0.25, 0.14);
      }
      dust.update(dt * timeScale, post.sceneTarget.height);
      focus.copy(iPos); if (ragdoll.active) ragdoll.centre(focus);
      helmet.update(dt, { pos: iPos, quat: iQuat, fwd: iFwd, focus, vel: bike.vel, speed: bike.speed, lean: bike.lean, yawRate: bike.angVel.dot(bike.up), grounded: bike.grounded, crouch: bike.crouch, roughness });
      dressing.update(dt, clock, iPos);
    }
    env.follow(iPos, iFwd);
    audio.update(dt, {
      speed: mode === 'play' ? bike.speed : 0, grounded: bike.grounded, airTime: bike.airTime, roughness, skid: Math.max(bike.front.skid, bike.rear.skid), coasting: pedal === 0,
      wheelRps: Math.abs(bike.vel.dot(bike.fwd)) / (2 * Math.PI * P.wheelRadius), surface: bike.surface, tension: mode === 'play' ? race.tension : 0, crashed: race.state === 'crashed',
    });
    rumbleTimer -= dt;
    if (rumbleTimer <= 0 && live && bike.grounded) { rumbleTimer = 0.08; input.rumble(0, clamp(0.04 + roughness * 0.08 * smoothstep(1, 12, bike.speed), 0, 0.35), 100); }
    if (mode !== 'menu') hud.update(mode === 'count' ? 0 : bike.speed, race.timeMs, race.s, race.lastCheckpoint);

    // ---------- draw ----------
    fade += (fadeTo - fade) * Math.min(1, dt * 7); post.uniforms.uFade.value = fade;
    renderer.info.reset();
    adaptive.begin();
    post.render(scene, helmet.camera, dt, smoothstep(11, 25, bike.speed) * blurSetting * (helmet.mode === 'fp' ? 1 : 0.5) * (mode === 'play' ? 1 : 0));
    adaptive.end();
    if (ready && adaptive.update(rawDt, minScale)) resize3d();

    fpsAvg += (1 / Math.max(rawDt, 1e-3) - fpsAvg) * 0.05;
    if (now - fpsShown > 500) { fpsShown = now; hud.fps(`${Math.round(fpsAvg)} fps  ${adaptive.gpuMs ? adaptive.gpuMs.toFixed(1) + ' ms gpu  ' : ''}${post.sceneTarget.width}×${post.sceneTarget.height}`); }
  }

  (window as any).__ridgeline = {
    bike, race, course, terrain, helmet, world, autopilot, adaptive, env, post, renderer, scene,
    perf: () => ({ gpu: +adaptive.gpuMs.toFixed(1), scale: +adaptive.scale.toFixed(2), w: post.sceneTarget.width, h: post.sceneTarget.height, calls: renderer.info.render.calls, tris: renderer.info.render.triangles, hole: Math.round(terrain.holeRadius) }),
    goto: (cp: number) => { race.lastCheckpoint = cp; race.respawn(); remount(); },
  };

  // ---------- loading: everything slow happens here, never during the ride ----------
  terrain.requestBackdrop(course.xAt(course.length / 2), course.zAt(course.length / 2));
  const tex = loadTerrainTextures(quality.textures, quality.aniso);
  await env.bake(); setProgress(0.15);
  await tex; setProgress(0.35);
  let most = 1;
  for (;;) {
    terrain.update(spawn);
    most = Math.max(most, terrain.pendingCount);
    setProgress(0.35 + 0.45 * (1 - terrain.pendingCount / most));
    if (terrain.backdropReady && terrain.collidersReadyAt(spawn.x, spawn.z) && terrain.nearReady) break;
    await new Promise(r => setTimeout(r, 16));
  }
  setProgress(0.85);
  world.step();
  // compile every shader now (Direct3D compiles are slow): including things the first frames don't show
  iPos.copy(bike.pos); iQuat.copy(bike.quat); setCamera('title');
  helmet.update(0.016, { pos: iPos, quat: iQuat, fwd: iFwd, focus: iPos, vel: bike.vel, speed: 0, lean: 0, yawRate: 0, grounded: true, crouch: 0, roughness: 0 });
  const warm = terrain.warmupObjects(); warm.forEach(o => scene.add(o));
  renderer.setRenderTarget(post.sceneTarget);
  await renderer.compileAsync(scene, helmet.camera);
  renderer.setRenderTarget(null);
  setProgress(0.97);
  audio.prepare();
  env.follow(iPos, iFwd);
  // draw everything once, seen or not, so every buffer is already on the GPU when the camera first turns to it
  const culled: THREE.Object3D[] = [];
  scene.traverse(o => { if (o.frustumCulled) { o.frustumCulled = false; culled.push(o); } });
  viewmodel.setView('fp'); post.render(scene, helmet.camera, 0.016, 0); // touch the shadow-only variants too
  viewmodel.setView('third'); post.render(scene, helmet.camera, 0.016, 0);
  culled.forEach(o => { o.frustumCulled = true; });
  warm.forEach(o => scene.remove(o));
  gl.finish();
  setProgress(1);
  showBest();
  ready = true; terrain.gentle = true;
  $('ride-label').textContent = 'Ride';
  ($('ride') as HTMLButtonElement).disabled = false; $('ride').focus();
  last = performance.now();
  requestAnimationFrame(frame);
}

main().catch(err => {
  console.error(err);
  $('ride-label').textContent = 'Could not start';
  $('best-line').textContent = /webgl/i.test(String(err?.message)) ? 'This browser has 3D graphics (WebGL 2) switched off. Turn on hardware acceleration and reload.' : `Something went wrong while loading: ${err?.message ?? err}. Reload to try again.`;
});
