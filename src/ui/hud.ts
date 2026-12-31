import { Course } from '../terrain/course';

export const fmtTime = (ms: number) => {
  const t = Math.max(0, ms) / 1000, m = Math.floor(t / 60), s = t - m * 60;
  return `${m}:${s < 9.95 ? '0' : ''}${s.toFixed(1)}`;
};
const $ = (id: string) => document.getElementById(id)!;

/** Minimal DOM HUD. Text nodes are only touched when their value changes, so it never forces layout while riding. */
export class Hud {
  private last: Record<string, string> = {};
  private ticks: HTMLElement[] = [];
  private timers: Record<string, number> = {};

  constructor(private course: Course) {
    for (const s of course.checkpoints) { const i = document.createElement('i'); i.style.top = `${this.frac(s) * 100}%`; $('hud-ticks').appendChild(i); this.ticks.push(i); }
  }
  private frac(s: number) { return Math.max(0, Math.min(1, (s - this.course.startS) / (this.course.finishS - this.course.startS))); }
  private text(id: string, v: string) { if (this.last[id] !== v) { this.last[id] = v; $(id).textContent = v; } }

  update(speed: number, timeMs: number, s: number, checkpoint: number) {
    this.text('hud-time', fmtTime(timeMs));
    this.text('hud-kmh', String(Math.round(speed * 3.6)));
    const p = this.frac(s).toFixed(3);
    if (this.last.p !== p) { this.last.p = p; $('hud-bar').style.transform = `scaleY(${p})`; }
    if (this.last.cp !== String(checkpoint)) { this.last.cp = String(checkpoint); this.ticks.forEach((t, i) => t.classList.toggle('done', i <= checkpoint)); }
  }
  fps(text: string) { this.text('hud-fps', text); }

  toast(text: string, kind = 'info') {
    const el = document.createElement('div');
    el.className = 'toast ' + kind; el.textContent = text;
    $('toasts').replaceChildren(...[...$('toasts').children].slice(-1), el);
    setTimeout(() => el.remove(), 1900);
  }
  private flash(id: string, text: string, ms: number, cls = '') {
    const el = $(id); el.textContent = text; el.className = `show ${cls}`;
    clearTimeout(this.timers[id]); this.timers[id] = window.setTimeout(() => el.classList.remove('show'), ms);
  }
  split(deltaMs: number) { this.flash('hud-split', `${deltaMs < 0 ? '−' : '+'}${(Math.abs(deltaMs) / 1000).toFixed(2)}`, 3500, deltaMs < 0 ? 'ahead' : 'behind'); }
  section(name: string) { this.flash('section-title', name, 3200); }
  hint(text: string, ms = 3500) { this.flash('hint', text, ms); }
  count(n: string) { const el = $('count'); el.textContent = n; el.classList.remove('pop'); void el.offsetWidth; el.classList.add('pop'); if (!n) el.classList.remove('pop'); }

  crash(reason: string) { $('crash-reason').textContent = reason; $('crash').classList.remove('hidden'); }
  clearCrash() { $('crash').classList.add('hidden'); }

  finish(ms: number, best: number | null, stats: string) {
    $('finish-time').textContent = fmtTime(ms);
    $('finish-best').textContent = best === null ? 'First descent. That’s your time to beat.'
      : ms < best ? `New best, ${((best - ms) / 1000).toFixed(2)} s quicker` : `${((ms - best) / 1000).toFixed(2)} s off your best of ${fmtTime(best)}`;
    $('finish-stats').textContent = stats;
  }
}
