/**
 * Procedural audio for the garden. Every sound is synthesised with the Web Audio API from
 * seeded noise and oscillators: no files, no worklets. The engine is deliberately defensive:
 * every public method swallows errors so the garden keeps working in silence when audio is
 * missing, blocked or misbehaving.
 *
 * Graph (built lazily, once):
 *
 *   rake hiss ─┐
 *   rake body ─┴─ flutter VCA ─ rake gain ─┐
 *   ambient ──────── breath VCA ─ amb gain ─┤
 *   stone / chime one-shots ────────────────┴─ bus ─ 20 Hz HP ─ volume ─ on/off ─ soft limiter ─ out
 */

export interface GardenAudioOptions {
  /** Master volume 0…1. Default 0.7. */
  volume?: number;
  /** Supply a context instead of creating one (used for offline rendering in tests). */
  context?: BaseAudioContext;
}

/** Nodes that live for the whole lifetime of the engine. */
interface Graph {
  bus: GainNode;
  volume: GainNode;
  onOff: GainNode;
  limiterIn: GainNode;
  limiter: WaveShaperNode;
  noise: AudioBuffer;
  // Rake.
  rakeGain: GainNode;
  hissHp: BiquadFilterNode;
  hissLp: BiquadFilterNode;
  hissLp2: BiquadFilterNode;
  bodyBp: BiquadFilterNode;
  bodyGain: GainNode;
  flutterSrc: AudioBufferSourceNode;
  // Ambient.
  ambGain: GainNode;
  ambLp: BiquadFilterNode;
  /** Every node above plus the continuous sources, for disposal. */
  all: AudioNode[];
  sources: AudioScheduledSourceNode[];
}

type AudioContextCtor = new () => AudioContext;

const NOISE_SECONDS = 5;
const FLUTTER_SECONDS = 3.3;
/** Rake silences itself this long after the last rake() call. */
const RAKE_HOLD = 0.12;
/** Linear-in-amplitude gain of the rake at full level (before master volume). */
const RAKE_MAX = 0.1;
/** Ambient gain at level 1 (before master volume). */
const AMBIENT_MAX = 0.24;

const clamp = (v: number, lo: number, hi: number): number =>
  Number.isFinite(v) ? Math.min(hi, Math.max(lo, v)) : lo;

/** Small, fast, seedable PRNG (mulberry32) returning floats in [0, 1). */
function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** Soft-clip transfer: linear up to |x| = 0.6, then a tanh knee that never exceeds 0.95. */
function limiterCurve(): Float32Array<ArrayBuffer> {
  const n = 4097; // odd, so the centre sample is exactly 0 (no DC from silence)
  const curve = new Float32Array(n);
  const knee = 0.6;
  const ceil = 0.95;
  for (let i = 0; i < n; i++) {
    // The shaper's input is pre-scaled by 0.5, so the curve spans a real input of ±2.
    const x = ((i / (n - 1)) * 2 - 1) * 2;
    const ax = Math.abs(x);
    const y = ax <= knee ? ax : knee + (ceil - knee) * Math.tanh((ax - knee) / (ceil - knee));
    curve[i] = Math.sign(x) * y;
  }
  return curve;
}

function getAudioContextCtor(): AudioContextCtor | undefined {
  const g = globalThis as unknown as {
    AudioContext?: AudioContextCtor;
    webkitAudioContext?: AudioContextCtor;
  };
  return g.AudioContext ?? g.webkitAudioContext;
}

export class GardenAudio {
  private ctx: BaseAudioContext | null;
  private readonly ownsContext: boolean;
  private graph: Graph | null = null;
  private graphFailed = false;
  private on: boolean;
  private disposed = false;
  private volumeLevel: number;
  private ambientLevel = 0;
  /** Incremented on every setEnabled call so that stale async continuations can bail out. */
  private enableSeq = 0;
  private readonly rng = mulberry32(0x5a3d0e);
  private readonly voices = new Set<AudioNode>();

  constructor(options: GardenAudioOptions = {}) {
    this.volumeLevel = clamp(options.volume ?? 0.7, 0, 1);
    this.ctx = options.context ?? null;
    this.ownsContext = !options.context;
    this.on = !!options.context;
  }

  /** Whether sound is switched on. Starts false (true when a context was supplied). */
  get enabled(): boolean {
    return this.on;
  }

  async setEnabled(on: boolean): Promise<void> {
    const seq = ++this.enableSeq;
    try {
      if (this.disposed) return;
      if (on) {
        if (!this.ctx) {
          const Ctor = getAudioContextCtor();
          if (!Ctor) return;
          this.ctx = new Ctor();
        }
        const g = this.ensureGraph();
        if (!g) return;
        if (this.ownsContext && this.ctx.state !== 'running') {
          await (this.ctx as AudioContext).resume();
          if (seq !== this.enableSeq || this.disposed) return;
        }
        const t = this.ctx.currentTime;
        g.onOff.gain.cancelScheduledValues(t);
        g.onOff.gain.setTargetAtTime(1, t, 0.02);
        this.on = true;
      } else {
        const wasOn = this.on;
        this.on = false;
        const ctx = this.ctx;
        const g = this.graph;
        if (!ctx || !g) return;
        const t = ctx.currentTime;
        const p = g.onOff.gain;
        p.cancelScheduledValues(t);
        p.setValueAtTime(wasOn ? p.value : 0, t);
        p.linearRampToValueAtTime(0, t + 0.15);
        this.silenceRake(t, 0.02);
        if (this.ownsContext && ctx.state === 'running') {
          await new Promise<void>((resolve) => setTimeout(resolve, 170));
          if (seq !== this.enableSeq || this.disposed || this.on) return;
          await (ctx as AudioContext).suspend();
        }
      }
    } catch {
      // Audio unavailable or blocked: stay silent.
      if (seq === this.enableSeq) this.on = false;
    }
  }

  setVolume(volume: number): void {
    this.volumeLevel = clamp(volume, 0, 1);
    this.guard((ctx, g) => {
      const t = ctx.currentTime;
      g.volume.gain.cancelScheduledValues(t);
      g.volume.gain.setTargetAtTime(this.volumeLevel, t, 0.05);
    });
  }

  rake(speed: number, width: number): void {
    this.guard((ctx, g) => {
      const t = ctx.currentTime;
      const sp = clamp(speed, 0, 1500);
      // Saturating speed response: 150 → 0.3, 450 → 0.56, 900 → 0.72, 1500 → 0.81.
      const level = sp / (sp + 350);
      const w = (clamp(width, 20, 200) - 20) / 180;
      const amp = RAKE_MAX * Math.pow(level, 1.15) * (0.8 + 0.35 * w);

      // Level: glide to the target, then fall back to silence unless refreshed in time.
      const gain = g.rakeGain.gain;
      gain.cancelScheduledValues(t);
      gain.setTargetAtTime(amp, t, 0.03);
      gain.setTargetAtTime(0, t + RAKE_HOLD, 0.03);

      // Timbre: brighter with speed, fuller/lower with width.
      glide(g.hissLp.frequency, 2000 + 5200 * level - 600 * w, t, 0.06);
      glide(g.hissLp2.frequency, 2600 + 6000 * level - 600 * w, t, 0.06);
      glide(g.hissHp.frequency, 700 + 500 * level - 200 * w, t, 0.06);
      glide(g.bodyBp.frequency, 650 - 330 * w, t, 0.1);
      glide(g.bodyGain.gain, 0.6 + 2.4 * w, t, 0.1);
      // Faster strokes turn more grains over per second.
      glide(g.flutterSrc.playbackRate, 0.5 + 1.3 * level, t, 0.08);
    });
  }

  rakeEnd(): void {
    this.guard((ctx) => this.silenceRake(ctx.currentTime, 0.02));
  }

  stone(size: number): void {
    this.guard((ctx, g) => {
      const t = ctx.currentTime + 0.005;
      const s = (clamp(size, 12, 110) - 12) / 98; // 0 small … 1 large
      const f0 = 120 - 65 * s; // settles at 120 Hz (small) … 55 Hz (large)
      const tau = 0.045 + 0.06 * s; // ≈120…350 ms audible decay
      const peak = 0.32 + 0.16 * s;
      const end = t + tau * 14;

      // Thud: a sine that drops quickly onto its resting pitch.
      const osc = ctx.createOscillator();
      osc.type = 'sine';
      osc.frequency.setValueAtTime(f0 * 1.7, t);
      osc.frequency.exponentialRampToValueAtTime(f0, t + 0.05);
      const env = ctx.createGain();
      env.gain.setValueAtTime(0, t);
      env.gain.linearRampToValueAtTime(peak, t + 0.004);
      env.gain.setTargetAtTime(0, t + 0.004, tau);
      osc.connect(env).connect(g.bus);

      // Sand giving way: a short, low-passed noise burst.
      const src = ctx.createBufferSource();
      src.buffer = g.noise;
      const lp = ctx.createBiquadFilter();
      lp.type = 'lowpass';
      lp.frequency.value = 900 - 450 * s;
      lp.Q.value = 0.5;
      const nEnv = ctx.createGain();
      nEnv.gain.setValueAtTime(0, t);
      nEnv.gain.linearRampToValueAtTime(0.22 + 0.1 * s, t + 0.003);
      nEnv.gain.setTargetAtTime(0, t + 0.003, 0.025 + 0.02 * s);
      src.connect(lp).connect(nEnv).connect(g.bus);

      osc.start(t);
      osc.stop(end);
      src.start(t, this.rng() * (NOISE_SECONDS - 1));
      src.stop(end);
      this.track(osc, [osc, env]);
      this.track(src, [src, lp, nEnv]);
    });
  }

  chime(): void {
    this.guard((ctx, g) => {
      const t = ctx.currentTime + 0.005;
      const f = 600;
      // Rin-like inharmonic partials: [ratio, amplitude, decay τ (s)]. The first two and the
      // third/fourth form close pairs that beat slowly (≈2.2 Hz and ≈3.5 Hz).
      const partials: readonly (readonly [number, number, number])[] = [
        [1, 0.13, 0.9],
        [1 + 2.2 / f, 0.09, 0.8],
        [2.74, 0.075, 0.45],
        [2.74 + 3.5 / f, 0.04, 0.4],
        [5.08, 0.035, 0.2],
        [8.15, 0.014, 0.1],
      ];
      const end = t + 7;
      const nodes: AudioNode[] = [];
      for (const [ratio, amp, tau] of partials) {
        const osc = ctx.createOscillator();
        osc.type = 'sine';
        osc.frequency.value = f * ratio;
        const env = ctx.createGain();
        // Soft mallet: a short ramp in, longer for the upper partials so the strike is not glassy.
        const attack = 0.004 + 0.001 * ratio;
        env.gain.setValueAtTime(0, t);
        env.gain.linearRampToValueAtTime(amp, t + attack);
        env.gain.setTargetAtTime(0, t + attack, tau);
        osc.connect(env).connect(g.bus);
        osc.start(t);
        osc.stop(end);
        nodes.push(osc, env);
      }
      const first = nodes[0] as OscillatorNode;
      this.track(first, nodes);
    });
  }

  setAmbient(level: number): void {
    this.ambientLevel = clamp(level, 0, 1);
    this.guard((ctx, g) => {
      const t = ctx.currentTime;
      g.ambGain.gain.cancelScheduledValues(t);
      g.ambGain.gain.setTargetAtTime(this.ambientLevel * AMBIENT_MAX, t, 0.6);
    });
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.on = false;
    this.enableSeq++;
    try {
      for (const v of this.voices) safeDisconnect(v);
      this.voices.clear();
      const g = this.graph;
      if (g) {
        for (const s of g.sources) {
          try {
            s.stop();
          } catch {
            /* already stopped */
          }
        }
        for (const n of g.all) safeDisconnect(n);
      }
      this.graph = null;
      const ctx = this.ctx;
      this.ctx = null;
      if (ctx && this.ownsContext) void (ctx as AudioContext).close().catch(() => undefined);
    } catch {
      /* nothing left to release */
    }
  }

  // ---------------------------------------------------------------------------------------------

  /** Run `fn` only when enabled with a working graph; never let an error escape. */
  private guard(fn: (ctx: BaseAudioContext, g: Graph) => void): void {
    if (!this.on || this.disposed || !this.ctx) return;
    try {
      const g = this.ensureGraph();
      if (g) fn(this.ctx, g);
    } catch {
      /* silent garden */
    }
  }

  private silenceRake(t: number, tau: number): void {
    const g = this.graph;
    if (!g) return;
    g.rakeGain.gain.cancelScheduledValues(t);
    g.rakeGain.gain.setTargetAtTime(0, t, tau);
  }

  /** Keep a one-shot voice reachable for dispose() until its source ends. */
  private track(source: AudioScheduledSourceNode, nodes: AudioNode[]): void {
    for (const n of nodes) this.voices.add(n);
    source.onended = () => {
      for (const n of nodes) {
        safeDisconnect(n);
        this.voices.delete(n);
      }
    };
  }

  private ensureGraph(): Graph | null {
    if (this.graph) return this.graph;
    if (this.graphFailed || !this.ctx) return null;
    try {
      this.graph = this.buildGraph(this.ctx);
    } catch {
      this.graphFailed = true;
      this.graph = null;
    }
    return this.graph;
  }

  private buildGraph(ctx: BaseAudioContext): Graph {
    const t = ctx.currentTime;
    const all: AudioNode[] = [];
    const sources: AudioScheduledSourceNode[] = [];
    const gain = (value: number): GainNode => {
      const n = ctx.createGain();
      n.gain.value = value;
      all.push(n);
      return n;
    };
    const filter = (type: BiquadFilterType, freq: number, q: number): BiquadFilterNode => {
      const n = ctx.createBiquadFilter();
      n.type = type;
      n.frequency.value = freq;
      n.Q.value = q;
      all.push(n);
      return n;
    };
    const loop = (buffer: AudioBuffer, offset: number): AudioBufferSourceNode => {
      const s = ctx.createBufferSource();
      s.buffer = buffer;
      s.loop = true;
      s.start(t, offset);
      all.push(s);
      sources.push(s);
      return s;
    };
    const lfo = (periodSeconds: number, depth: number, target: AudioParam): void => {
      const o = ctx.createOscillator();
      o.frequency.value = 1 / periodSeconds;
      const d = gain(depth);
      o.connect(d).connect(target);
      o.start(t);
      all.push(o);
      sources.push(o);
    };

    // Master chain.
    const bus = gain(1);
    // Sub-sonic high-pass: keeps the stone thuds from leaving any DC drift in the output.
    const dcBlock = filter('highpass', 20, 0.7);
    const volume = gain(this.volumeLevel);
    const onOff = gain(this.on ? 1 : 0);
    const limiterIn = gain(0.5);
    const limiter = ctx.createWaveShaper();
    limiter.curve = limiterCurve();
    limiter.oversample = 'none';
    all.push(limiter);
    bus
      .connect(dcBlock)
      .connect(volume)
      .connect(onOff)
      .connect(limiterIn)
      .connect(limiter)
      .connect(ctx.destination);

    const noise = makeNoise(ctx, NOISE_SECONDS, mulberry32(0x9e3779b9));
    const flutter = makeFlutter(ctx, FLUTTER_SECONDS, mulberry32(0x2545f491));

    // Rake: hiss band + body band → grain flutter → level.
    const rakeGain = gain(0);
    const vca = gain(0.6);
    vca.connect(rakeGain).connect(bus);
    const flutterSrc = loop(flutter, 0);
    flutterSrc.connect(gain(0.4)).connect(vca.gain); // gain swings 0.2…1.0

    const hissHp = filter('highpass', 900, 0.6);
    const hissLp = filter('lowpass', 3000, 0.5);
    const hissLp2 = filter('lowpass', 4000, 0.6);
    loop(noise, 0).connect(hissHp).connect(hissLp).connect(hissLp2).connect(vca);

    const bodyBp = filter('bandpass', 600, 1.1);
    const bodyGain = gain(0.6);
    loop(noise, 1.7 % NOISE_SECONDS)
      .connect(bodyBp)
      .connect(bodyGain)
      .connect(vca);

    // Ambient: soft low-passed noise whose level and cutoff drift with incommensurate slow LFOs.
    const ambGain = gain(0);
    const breath = gain(0.7);
    const ambLp = filter('lowpass', 520, 0.4);
    const ambLp2 = filter('lowpass', 1400, 0.5);
    loop(noise, 3.1 % NOISE_SECONDS)
      .connect(ambLp)
      .connect(ambLp2)
      .connect(breath);
    breath.connect(ambGain).connect(bus);
    lfo(13, 0.17, breath.gain);
    lfo(19.7, 0.11, breath.gain);
    lfo(17.3, 160, ambLp.frequency);
    lfo(27.1, 90, ambLp.frequency);
    ambGain.gain.value = this.ambientLevel * AMBIENT_MAX;

    return {
      bus,
      volume,
      onOff,
      limiterIn,
      limiter,
      noise,
      rakeGain,
      hissHp,
      hissLp,
      hissLp2,
      bodyBp,
      bodyGain,
      flutterSrc,
      ambGain,
      ambLp,
      all,
      sources,
    };
  }
}

/** Glide a parameter towards `value` without accumulating events from rapid calls. */
function glide(param: AudioParam, value: number, t: number, tau: number): void {
  param.cancelScheduledValues(t);
  param.setTargetAtTime(value, t, tau);
}

function safeDisconnect(node: AudioNode): void {
  try {
    node.disconnect();
  } catch {
    /* already disconnected */
  }
}

/**
 * Seeded white noise. A short equal-power crossfade of the tail into the head makes the loop
 * seamless (no level dip or discontinuity at the wrap).
 */
function makeNoise(ctx: BaseAudioContext, seconds: number, rnd: () => number): AudioBuffer {
  const n = Math.round(seconds * ctx.sampleRate);
  const fade = 2048;
  const raw = new Float32Array(n + fade);
  for (let i = 0; i < raw.length; i++) raw[i] = rnd() * 2 - 1;
  const buf = ctx.createBuffer(1, n, ctx.sampleRate);
  const out = buf.getChannelData(0);
  for (let i = 0; i < n; i++) out[i] = raw[i] as number;
  for (let i = 0; i < fade; i++) {
    const a = (i + 0.5) / fade;
    out[i] =
      (raw[i] as number) * Math.sin((a * Math.PI) / 2) +
      (raw[n + i] as number) * Math.cos((a * Math.PI) / 2);
  }
  return buf;
}

/**
 * Grain flutter control signal in [-1, 1]: random points ~35 per second, joined with cosine
 * interpolation, plus occasional quick dips where a clump of grains releases. Periodic by
 * construction (the last segment leads back to the first point), so the loop is seamless.
 */
function makeFlutter(ctx: BaseAudioContext, seconds: number, rnd: () => number): AudioBuffer {
  const rate = ctx.sampleRate;
  const segs = Math.round(seconds * 35);
  const n = Math.round(seconds * rate);
  const pts = new Float32Array(segs);
  for (let i = 0; i < segs; i++) {
    // Skew towards the top so the hiss is mostly present, with dips now and then.
    const r = rnd();
    pts[i] = r < 0.18 ? -1 + rnd() * 0.6 : 0.1 + rnd() * 0.9;
  }
  const buf = ctx.createBuffer(1, n, rate);
  const out = buf.getChannelData(0);
  for (let i = 0; i < n; i++) {
    const pos = (i / n) * segs;
    const k = Math.floor(pos);
    const frac = pos - k;
    const a = pts[k % segs] as number;
    const b = pts[(k + 1) % segs] as number;
    const m = (1 - Math.cos(frac * Math.PI)) / 2;
    out[i] = a + (b - a) * m;
  }
  return buf;
}
