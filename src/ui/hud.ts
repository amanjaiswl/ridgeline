import { Course } from '../terrain/course';

export const fmtTime = (ms: number) => {
  const t = Math.max(0, ms) / 1000;
  const m = Math.floor(t / 60);
  const s = t - m * 60;
  return `${m}:${s < 10 ? '0' : ''}${s.toFixed(1)}`;
};

/** Minimal DOM HUD: time, speed, progress line, toasts, section titles. */
export class Hud {
  private $time = document.getElementById('hud-time')!;
  private $kmh = document.getElementById('hud-kmh')!;
  private $bar = document.getElementById('hud-bar')!;
  private $toasts = document.getElementById('toasts')!;
  private $section = document.getElementById('section-title')!;
  private $crash = document.getElementById('crash')!;
  private sectionTimer = 0;

  constructor(private course: Course) {}

  update(speed: number, timeMs: number, s: number) {
    this.$time.textContent = fmtTime(timeMs);
    this.$kmh.textContent = String(Math.round(speed * 3.6));
    const p = (s - this.course.startS) / (this.course.finishS - this.course.startS);
    this.$bar.style.width = `${Math.max(0, Math.min(1, p)) * 100}%`;
  }

  toast(text: string, kind = 'info') {
    const el = document.createElement('div');
    el.className = 'toast ' + kind;
    el.textContent = text;
    this.$toasts.appendChild(el);
    setTimeout(() => el.remove(), 1900);
  }

  section(name: string) {
    this.$section.textContent = name;
    this.$section.classList.add('show');
    clearTimeout(this.sectionTimer);
    this.sectionTimer = window.setTimeout(() => this.$section.classList.remove('show'), 2600);
  }

  crash(reason: string) {
    document.getElementById('crash-reason')!.textContent = reason;
    this.$crash.classList.remove('hidden');
  }
  clearCrash() { this.$crash.classList.add('hidden'); }

  finish(ms: number, best: number | null, tricks: number) {
    document.getElementById('finish-time')!.textContent = fmtTime(ms);
    document.getElementById('finish-best')!.textContent = best === null ? 'First descent — that’s your time to beat.'
      : ms < best ? `New best! (was ${fmtTime(best)})` : `Best: ${fmtTime(best)}  (+${((ms - best) / 1000).toFixed(2)}s)`;
    document.getElementById('finish-tricks')!.textContent = tricks > 0 ? `Trick score ${tricks}` : '';
  }
}
