import { clamp, smoothstep } from '../core/math';
import { Surface } from '../terrain/course';

export interface AudioFeed {
  speed: number; grounded: boolean; airTime: number;
  roughness: number; skid: number; coasting: boolean; wheelRps: number;
  surface: Surface; tension: number; crashed: boolean;
}

/** Procedural Web Audio mix: everything driven by physics, no samples required. */
export class AudioEngine {
  ctx: AudioContext | null = null;
  private master!: GainNode;
  private wind!: { gain: GainNode; filter: BiquadFilterNode };
  private gust!: { gain: GainNode; filter: BiquadFilterNode };
  private tyre!: { gain: GainNode; filter: BiquadFilterNode };
  private grit!: { gain: GainNode; filter: BiquadFilterNode };
  private skid!: { gain: GainNode; filter: BiquadFilterNode };
  private hub!: { gain: GainNode; osc: OscillatorNode; filter: BiquadFilterNode };
  private heartTimer = 0;
  private noise!: AudioBuffer;
  enabled = true;
  volume = 0.8;

  /** From a user gesture: browsers keep audio suspended until then. */
  start() { this.prepare(); void this.ctx!.resume(); }
  /** Opening the audio device and building the graph takes ~300 ms: do it while loading, not on the click. */
  prepare() {
    if (this.ctx) return;
    const ctx = new AudioContext();
    this.ctx = ctx;
    this.master = ctx.createGain();
    this.master.gain.value = this.volume;
    const comp = ctx.createDynamicsCompressor();
    comp.threshold.value = -14; comp.ratio.value = 3;
    this.master.connect(comp).connect(ctx.destination);
    // 3 s of pink-ish noise
    const len = ctx.sampleRate * 3;
    this.noise = ctx.createBuffer(2, len, ctx.sampleRate);
    for (let ch = 0; ch < 2; ch++) {
      const d = this.noise.getChannelData(ch);
      let b0 = 0, b1 = 0, b2 = 0;
      for (let i = 0; i < len; i++) {
        const w = Math.random() * 2 - 1;
        b0 = 0.99765 * b0 + w * 0.099; b1 = 0.963 * b1 + w * 0.2965; b2 = 0.57 * b2 + w * 1.0526;
        d[i] = (b0 + b1 + b2 + w * 0.1848) * 0.18;
      }
    }
    this.wind = this.noiseChain('lowpass', 500, 0.5);
    this.gust = this.noiseChain('bandpass', 900, 1.2);
    this.tyre = this.noiseChain('lowpass', 300, 0.8);
    this.grit = this.noiseChain('bandpass', 2400, 0.9);
    this.skid = this.noiseChain('bandpass', 1400, 4);
    const osc = ctx.createOscillator(); osc.type = 'sawtooth'; osc.frequency.value = 300;
    const f = ctx.createBiquadFilter(); f.type = 'bandpass'; f.frequency.value = 3200; f.Q.value = 2;
    const g = ctx.createGain(); g.gain.value = 0;
    osc.connect(f).connect(g).connect(this.master); osc.start();
    this.hub = { gain: g, osc, filter: f };
  }

  private noiseChain(type: BiquadFilterType, freq: number, q: number) {
    const ctx = this.ctx!;
    const src = ctx.createBufferSource();
    src.buffer = this.noise; src.loop = true;
    src.playbackRate.value = 0.9 + Math.random() * 0.2;
    const filter = ctx.createBiquadFilter(); filter.type = type; filter.frequency.value = freq; filter.Q.value = q;
    const gain = ctx.createGain(); gain.gain.value = 0;
    src.connect(filter).connect(gain).connect(this.master);
    src.start(0, Math.random() * 2);
    return { gain, filter };
  }

  private set(p: AudioParam, v: number, tc = 0.05) {
    p.setTargetAtTime(v, this.ctx!.currentTime, tc);
  }

  update(dt: number, f: AudioFeed) {
    if (!this.ctx || !this.enabled) return;
    const v = f.speed;
    const air = !f.grounded && f.airTime > 0.15;
    // wind: roar rises ~v², brighter with speed; ducks slightly in the air for the "silence" moment
    const windAmt = clamp((v / 22) ** 2, 0, 1.4) * (air ? 0.55 : 1);
    this.set(this.wind.gain.gain, 0.04 + windAmt * 0.55);
    this.set(this.wind.filter.frequency, 380 + v * v * 9);
    this.set(this.gust.gain.gain, windAmt * 0.18 * (0.6 + 0.4 * Math.sin(this.ctx.currentTime * 0.7)));
    this.set(this.gust.filter.frequency, 700 + v * 60);
    // tyres: rumble + grit by surface; silence in the air
    const g = f.grounded ? 1 : 0;
    const surf = f.surface === Surface.Slickrock ? 0.6 : f.surface === Surface.Sand ? 0.35 : 1;
    this.set(this.tyre.gain.gain, g * clamp(v / 14, 0, 1.2) * (0.25 + 0.35 * smoothstep(0, 2, f.roughness)), 0.02);
    this.set(this.tyre.filter.frequency, 120 + v * 22 + f.roughness * 200, 0.02);
    this.set(this.grit.gain.gain, g * clamp(v / 18, 0, 1) * 0.11 * surf, 0.03);
    this.set(this.grit.filter.frequency, 1800 + v * 80, 0.05);
    this.set(this.skid.gain.gain, g * f.skid * clamp(v / 6, 0, 1) * 0.35, 0.03);
    if (f.grounded && v > 2 && !f.crashed) {
      this.stoneTimer -= dt * clamp(v / 7, 0, 3) * (0.5 + surf + f.skid * 2);
      if (this.stoneTimer <= 0) { this.stoneTimer = 0.02 + Math.random() * 0.13; this.stone(v); }
    }
    // freehub buzz when coasting
    const hubOn = f.coasting && v > 1.5 && !f.crashed;
    this.set(this.hub.osc.frequency, clamp(f.wheelRps * 54, 20, 900), 0.02);
    this.set(this.hub.gain.gain, hubOn ? 0.018 : 0, 0.04);
    // heartbeat with exposure/tension
    if (f.tension > 0.25 && !f.crashed) {
      this.heartTimer -= dt;
      const bpm = 70 + 80 * f.tension;
      if (this.heartTimer <= 0) { this.heartTimer = 60 / bpm; this.thump(0.25 * f.tension, 55); setTimeout(() => this.thump(0.16 * f.tension, 50), 140); }
    }
  }

  private thump(amp: number, freq: number) {
    const ctx = this.ctx!;
    const t = ctx.currentTime;
    const o = ctx.createOscillator(); o.type = 'sine';
    o.frequency.setValueAtTime(freq * 1.6, t); o.frequency.exponentialRampToValueAtTime(freq, t + 0.08);
    const g = ctx.createGain(); g.gain.setValueAtTime(0, t); g.gain.linearRampToValueAtTime(amp, t + 0.01); g.gain.exponentialRampToValueAtTime(0.0001, t + 0.25);
    o.connect(g).connect(this.master); o.start(t); o.stop(t + 0.3);
  }

  /** Landing / impact: sub thump + suspension clunk + dirt burst. */
  impact(strength: number, bottomOut = false) {
    if (!this.ctx || !this.enabled) return;
    const ctx = this.ctx, t = ctx.currentTime;
    const s = clamp(strength, 0, 1.5);
    this.thump(0.5 * s, 48);
    const src = ctx.createBufferSource(); src.buffer = this.noise;
    const f = ctx.createBiquadFilter(); f.type = 'lowpass'; f.frequency.value = 900 + 1500 * s;
    const g = ctx.createGain(); g.gain.setValueAtTime(0.5 * s, t); g.gain.exponentialRampToValueAtTime(0.0001, t + 0.35);
    src.connect(f).connect(g).connect(this.master); src.start(t, Math.random() * 2, 0.4);
    if (bottomOut) {
      const o = ctx.createOscillator(); o.type = 'square'; o.frequency.value = 180;
      const og = ctx.createGain(); og.gain.setValueAtTime(0.12, t); og.gain.exponentialRampToValueAtTime(0.0001, t + 0.09);
      o.connect(og).connect(this.master); o.start(t); o.stop(t + 0.1);
    }
  }

  /** Start-gate tone. */
  beep(freq: number, dur = 0.14, amp = 0.16) {
    if (!this.ctx) return;
    const t = this.ctx.currentTime, o = this.ctx.createOscillator(), g = this.ctx.createGain();
    o.type = 'triangle'; o.frequency.value = freq;
    g.gain.setValueAtTime(0, t); g.gain.linearRampToValueAtTime(amp, t + 0.005); g.gain.setValueAtTime(amp, t + dur * 0.6); g.gain.exponentialRampToValueAtTime(0.0001, t + dur);
    o.connect(g).connect(this.master); o.start(t); o.stop(t + dur + 0.02);
  }

  /** Stones flicked by the tyres: short filtered ticks at a rate set by speed and looseness. */
  private stoneTimer = 0;
  private stone(v: number) {
    const ctx = this.ctx!, t = ctx.currentTime, src = ctx.createBufferSource(); src.buffer = this.noise; src.playbackRate.value = 1.5 + Math.random() * 2;
    const f = ctx.createBiquadFilter(); f.type = 'bandpass'; f.frequency.value = 1400 + Math.random() * 4200; f.Q.value = 5;
    const g = ctx.createGain(), p = ctx.createStereoPanner(); p.pan.value = Math.random() * 1.6 - 0.8;
    g.gain.setValueAtTime(clamp(0.05 + v * 0.012, 0, 0.3) * Math.random(), t); g.gain.exponentialRampToValueAtTime(0.0001, t + 0.03 + Math.random() * 0.05);
    src.connect(f).connect(g).connect(p).connect(this.master); src.start(t, Math.random() * 2.5, 0.1);
  }

  crash() { this.impact(1.4, true); setTimeout(() => this.impact(0.8), 180); setTimeout(() => this.impact(0.5), 420); }

  private muffled = false;
  /** Menus: duck the ride to a distant wind. */
  quiet(q: boolean) { this.muffled = q; this.setVolume(this.volume); }
  setVolume(v: number) { this.volume = v; if (this.ctx) this.master.gain.setTargetAtTime(v * (this.muffled ? 0.25 : 1), this.ctx.currentTime, 0.12); }
}
