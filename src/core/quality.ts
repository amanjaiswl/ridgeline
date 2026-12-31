export type Tier = 'low' | 'medium' | 'high' | 'ultra';
export interface Quality {
  /** most pixels the 3D scene may use, in megapixels; adaptive resolution works below this */
  maxMP: number; minMP: number;
  samples: number; shadow: number; textures: number; aniso: number; density: number;
}
export const QUALITY: Record<Tier, Quality> = {
  low:    { maxMP: 0.9, minMP: 0.35, samples: 0, shadow: 1024, textures: 512, aniso: 2, density: 0.45 },
  medium: { maxMP: 1.5, minMP: 0.55, samples: 2, shadow: 1536, textures: 1024, aniso: 4, density: 0.8 },
  high:   { maxMP: 2.8, minMP: 0.9, samples: 4, shadow: 2048, textures: 1024, aniso: 8, density: 1 },
  ultra:  { maxMP: 8.3, minMP: 2.0, samples: 4, shadow: 4096, textures: 1024, aniso: 16, density: 1 },
};

/** A sensible first guess from the GPU's name; adaptive resolution corrects the rest while you ride. */
export function detectTier(gl: WebGL2RenderingContext): Tier {
  const ext = gl.getExtension('WEBGL_debug_renderer_info');
  const n = String(ext ? gl.getParameter(ext.UNMASKED_RENDERER_WEBGL) : '').toLowerCase();
  if (/swiftshader|llvmpipe|basic render/.test(n)) return 'low';
  if (/rtx [45]0[789]0|rx (79|90)\d0|m[34] (max|ultra)/.test(n)) return 'ultra';
  if (/rtx|radeon rx|arc\(tm\) [ab]\d|apple m\d (pro|max|ultra)|gtx 1[06][678]0/.test(n)) return 'high';
  if (/iris|apple|radeon\(tm\)|gtx|arc/.test(n)) return 'medium';
  return /intel|mali|adreno/.test(n) ? 'low' : 'medium';
}

/**
 * Holds the frame rate by changing render resolution. Uses GPU timer queries where the browser has them (they see
 * headroom that vsync hides); otherwise it goes by missed frames and probes upward now and then.
 */
export class AdaptiveResolution {
  scale = 1;
  gpuMs = 0;
  enabled = true;
  /** Highest scale allowed. Laptops on battery get their graphics power cut after a few seconds, so start them lighter. */
  ceiling = 1;
  private ext: any;
  private pending: WebGLQuery[] = [];
  private active: WebGLQuery | null = null;
  private cool = 0.5;
  private slow = 0; private frames = 0; private over = 0; private under = 0;

  constructor(private gl: WebGL2RenderingContext, private budgetMs = 13.2) { this.ext = gl.getExtension('EXT_disjoint_timer_query_webgl2'); }

  begin() {
    if (!this.ext || this.pending.length > 3) return;
    this.active = this.gl.createQuery(); this.gl.beginQuery(this.ext.TIME_ELAPSED_EXT, this.active!);
  }
  end() {
    if (this.active) { this.gl.endQuery(this.ext.TIME_ELAPSED_EXT); this.pending.push(this.active); this.active = null; }
    while (this.pending.length && this.gl.getQueryParameter(this.pending[0], this.gl.QUERY_RESULT_AVAILABLE)) {
      const q = this.pending.shift()!;
      if (!this.gl.getParameter(this.ext.GPU_DISJOINT_EXT)) { const ms = this.gl.getQueryParameter(q, this.gl.QUERY_RESULT) / 1e6; this.gpuMs += (ms - this.gpuMs) * (this.gpuMs ? 0.12 : 1); }
      this.gl.deleteQuery(q);
    }
  }

  /** Returns true when the scale changed. `min` = smallest allowed linear scale. */
  update(dt: number, min: number): boolean {
    if (!this.enabled) return false;
    this.cool -= dt; this.frames++;
    if (dt > 0.0195) this.slow++;
    // power or heat throttling can triple the cost in an instant: don't wait for the trend
    if (this.gpuMs > this.budgetMs * 1.35 && this.cool <= 0 && this.scale > min + 0.02) {
      this.scale = Math.max(min, this.scale * Math.max(0.7, Math.sqrt((0.85 * this.budgetMs) / this.gpuMs)));
      this.gpuMs *= 0.75; this.cool = 0.25; this.frames = this.slow = this.over = this.under = 0;
      return true;
    }
    if (this.scale > this.ceiling + 0.02) { this.scale = this.ceiling; return true; }
    if (this.cool > 0 || this.frames < 30) return false;
    const missed = this.slow / this.frames; this.frames = this.slow = 0;
    let want = this.scale;
    if (this.gpuMs > 0) {
      const load = this.gpuMs / this.budgetMs;
      // one busy moment isn't a trend: drop after ~1 s over budget, climb back only after ~4 s with room to spare
      this.over = load > 1.04 ? this.over + 1 : 0; this.under = load < 0.78 ? this.under + 1 : 0;
      if (this.over >= 2 || this.under >= 8) { want = this.scale * Math.sqrt(0.92 / load); this.over = this.under = 0; } // cost ∝ pixels ∝ scale²
    } else if (missed > 0.3) want = this.scale * 0.88;
    else if (missed < 0.02) want = this.scale * 1.04;
    want = Math.min(this.ceiling, Math.max(min, Math.min(want, this.scale * 1.12)));
    if (Math.abs(want - this.scale) < 0.025) return false;
    this.scale = want; this.cool = 0.7;
    return true;
  }
}
