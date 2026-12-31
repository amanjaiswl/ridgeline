import { clamp } from '../core/math';
import { emptyInput, RiderInput } from '../physics/bike';

export interface Actions { respawn: boolean; restart: boolean; toggleGui: boolean; camera: boolean; pause: boolean; any: boolean; }

/** Keyboard + standard-mapping gamepad. Digital keys get a short ramp so steering isn't binary. */
export class Input {
  private down = new Set<string>();
  private pressed = new Set<string>();
  private steerKey = 0;
  private pad: Gamepad | null = null;
  usingPad = false;

  constructor() {
    window.addEventListener('keydown', (e: KeyboardEvent) => {
      if (['Space', 'ArrowUp', 'ArrowDown', 'ArrowLeft', 'ArrowRight', 'Backspace'].includes(e.code)) e.preventDefault();
      if (!this.down.has(e.code)) this.pressed.add(e.code);
      this.down.add(e.code);
      this.usingPad = false;
    });
    window.addEventListener('keyup', (e: KeyboardEvent) => this.down.delete(e.code));
    window.addEventListener('blur', () => this.down.clear());
  }

  private k(code: string) { return this.down.has(code); }

  read(dt: number, airborne: boolean): { rider: RiderInput; actions: Actions } {
    const r = emptyInput();
    const left = this.k('KeyA'), right = this.k('KeyD');
    const target = (right ? 1 : 0) - (left ? 1 : 0);
    // ramp: fast attack, faster release
    const rate = target === 0 ? 7 : Math.sign(target) !== Math.sign(this.steerKey) ? 9 : 3.2;
    this.steerKey += clamp(target - this.steerKey, -rate * dt, rate * dt);
    r.steer = this.steerKey;
    r.pedal = this.k('KeyW') ? 1 : 0;
    const brake = this.k('KeyS') ? 1 : 0;
    r.brakeF = brake * 0.6; r.brakeR = brake;
    r.crouch = this.k('Space');
    r.tuck = this.k('ShiftLeft') || this.k('ShiftRight');
    const up = this.k('ArrowUp') ? 1 : 0, dn = this.k('ArrowDown') ? 1 : 0;
    r.pitch = dn - up;                       // ↓ = backflip (nose up), ↑ = frontflip
    r.yaw = (this.k('ArrowRight') ? 1 : 0) - (this.k('ArrowLeft') ? 1 : 0);
    r.roll = (this.k('KeyE') ? 1 : 0) - (this.k('KeyQ') ? 1 : 0);
    if (!airborne) { r.yaw = 0; r.roll = 0; }

    const actions: Actions = {
      respawn: this.pressed.has('KeyR'),
      restart: this.pressed.has('Backspace'),
      toggleGui: this.pressed.has('KeyG'),
      camera: this.pressed.has('KeyV'),
      pause: this.pressed.has('Escape') || this.pressed.has('KeyP'),
      any: this.pressed.size > 0,
    };
    this.pressed.clear();

    // ---- gamepad (standard mapping) ----
    const pads = navigator.getGamepads ? navigator.getGamepads() : [];
    this.pad = null;
    for (const p of pads) if (p && p.connected) { this.pad = p; break; }
    const p = this.pad;
    if (p) {
      const dz = (v: number) => (Math.abs(v) < 0.12 ? 0 : (v - Math.sign(v) * 0.12) / 0.88);
      const lx = dz(p.axes[0] ?? 0), rx = dz(p.axes[2] ?? 0), ry = dz(p.axes[3] ?? 0);
      const rt = p.buttons[7]?.value ?? 0, lt = p.buttons[6]?.value ?? 0;
      const btn = (i: number) => !!p.buttons[i]?.pressed;
      const activity = Math.abs(lx) + Math.abs(rx) + Math.abs(ry) + rt + lt + (btn(0) ? 1 : 0);
      if (activity > 0.05) this.usingPad = true;
      if (this.usingPad) {
        r.steer = Math.sign(lx) * Math.pow(Math.abs(lx), 1.8);
        r.pedal = rt;
        r.brakeF = lt * (btn(4) ? 0 : 0.6); r.brakeR = lt;
        r.crouch = btn(0);
        r.tuck = btn(5);
        r.pitch = ry;               // pull back (stick down = +) = backflip
        r.yaw = airborne ? rx : 0;
        r.roll = airborne ? (btn(15) ? 1 : 0) - (btn(14) ? 1 : 0) : 0;
        if (btn(1) && !this.padPrev[1]) actions.respawn = true;
        if (btn(8) && !this.padPrev[8]) actions.restart = true;
        if (btn(3) && !this.padPrev[3]) actions.camera = true;
        if (btn(9) && !this.padPrev[9]) actions.pause = true;
        if (btn(0) && !this.padPrev[0]) actions.any = true;
      }
      this.padPrev = p.buttons.map(b => b.pressed);
    }
    return { rider: r, actions };
  }
  private padPrev: boolean[] = [];

  /** Dual-rumble if supported (re-issue every ~80 ms for continuous texture). */
  rumble(strong: number, weak: number, ms: number) {
    const act = (this.pad as any)?.vibrationActuator;
    if (!act || !this.usingPad) return;
    try { act.playEffect?.('dual-rumble', { duration: ms, strongMagnitude: clamp(strong, 0, 1), weakMagnitude: clamp(weak, 0, 1) }); } catch { /* unsupported */ }
  }
}
