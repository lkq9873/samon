#!/usr/bin/env node
/**
 * Numerical verification of the procedural audio engine (src/ui/audio.ts).
 *
 * Starts a Vite dev server, opens it in headless Chromium, renders scripted scenarios through
 * GardenAudio into an OfflineAudioContext and checks levels, spectra, decays and clicks.
 * Prints a table and exits non-zero if any assertion fails.
 *
 *   node scripts/audio-check.mjs
 */
import { existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { chromium } from '@playwright/test';
import { createServer } from 'vite';

/** Report output goes to stdout (console.log is reserved by the lint config). */
const log = (text = '') => process.stdout.write(`${text}\n`);

const root = fileURLToPath(new URL('..', import.meta.url));

async function startVite() {
  const base = { root, logLevel: 'silent', server: { port: 0, host: '127.0.0.1' } };
  let server;
  try {
    server = await createServer(base);
    await server.listen();
  } catch (err) {
    // The project config may be mid-edit; the audio module needs none of it.
    console.warn(`vite config failed (${err?.message ?? err}); retrying without it`);
    await server?.close().catch(() => {});
    server = await createServer({ ...base, configFile: false });
    await server.listen();
  }
  const addr = server.httpServer?.address();
  if (!addr || typeof addr === 'string') throw new Error('vite: no server address');
  return { server, origin: `http://127.0.0.1:${addr.port}` };
}

async function launchBrowser() {
  try {
    return await chromium.launch();
  } catch (err) {
    const fallbacks = [
      '/opt/pw-browsers/chromium-1243/chrome-linux64/chrome',
      '/opt/pw-browsers/chromium/chrome-linux64/chrome',
    ];
    const executablePath = fallbacks.find((p) => existsSync(p));
    if (!executablePath) throw err;
    return chromium.launch({ executablePath });
  }
}

/** Runs inside the page. Must be self-contained. */
async function runScenarios() {
  const { GardenAudio } = await import('/src/ui/audio.ts');
  const SR = 44100;

  // ---- rendering -------------------------------------------------------------------------
  /**
   * Render `seconds` of audio. `script(at)` schedules callbacks via at(time, fn(audio, ctx));
   * callbacks at time 0 run before rendering starts, others at render-quantum boundaries.
   */
  async function render(seconds, script, options = {}) {
    const ctx = new OfflineAudioContext(1, Math.round(seconds * SR), SR);
    const audio = new GardenAudio({ context: ctx, ...options });
    const byQuantum = new Map();
    const at = (time, fn) => {
      const q = Math.round((time * SR) / 128);
      if (!byQuantum.has(q)) byQuantum.set(q, []);
      byQuantum.get(q).push(fn);
    };
    script(at);
    for (const [q, fns] of byQuantum) {
      if (q === 0) {
        for (const fn of fns) fn(audio, ctx);
        continue;
      }
      if ((q * 128) / SR >= seconds) continue;
      ctx.suspend((q * 128) / SR).then(() => {
        for (const fn of fns) fn(audio, ctx);
        ctx.resume();
      });
    }
    const buf = await ctx.startRendering();
    audio.dispose();
    return buf.getChannelData(0);
  }

  /** Call rake() at 120 Hz from t0 to t1. */
  const rakeBetween = (at, t0, t1, speed, width) => {
    for (let t = t0; t <= t1 + 1e-9; t += 1 / 120) at(t, (a) => a.rake(speed, width));
  };

  // ---- metrics ---------------------------------------------------------------------------
  const seg = (x, t0, t1) => x.subarray(Math.round(t0 * SR), Math.round(t1 * SR));
  const db = (v) => (v > 0 ? 20 * Math.log10(v) : -Infinity);
  const rms = (x) => {
    let s = 0;
    for (let i = 0; i < x.length; i++) s += x[i] * x[i];
    return Math.sqrt(s / Math.max(1, x.length));
  };
  const peak = (x) => {
    let m = 0;
    for (let i = 0; i < x.length; i++) m = Math.max(m, Math.abs(x[i]));
    return m;
  };
  const mean = (x) => {
    let s = 0;
    for (let i = 0; i < x.length; i++) s += x[i];
    return s / Math.max(1, x.length);
  };
  const maxJump = (x) => {
    let m = 0;
    for (let i = 1; i < x.length; i++) m = Math.max(m, Math.abs(x[i] - x[i - 1]));
    return m;
  };
  const finite = (x) => x.every((v) => Number.isFinite(v));

  function fft(re, im) {
    const n = re.length;
    for (let i = 1, j = 0; i < n; i++) {
      let bit = n >> 1;
      for (; j & bit; bit >>= 1) j ^= bit;
      j ^= bit;
      if (i < j) {
        [re[i], re[j]] = [re[j], re[i]];
        [im[i], im[j]] = [im[j], im[i]];
      }
    }
    for (let len = 2; len <= n; len <<= 1) {
      const ang = (-2 * Math.PI) / len;
      const wr = Math.cos(ang);
      const wi = Math.sin(ang);
      for (let i = 0; i < n; i += len) {
        let cr = 1;
        let ci = 0;
        for (let k = 0; k < len / 2; k++) {
          const a = i + k;
          const b = a + len / 2;
          const tr = re[b] * cr - im[b] * ci;
          const ti = re[b] * ci + im[b] * cr;
          re[b] = re[a] - tr;
          im[b] = im[a] - ti;
          re[a] += tr;
          im[a] += ti;
          const nr = cr * wr - ci * wi;
          ci = cr * wi + ci * wr;
          cr = nr;
        }
      }
    }
  }

  /** Averaged Hann-windowed magnitude spectrum (size n, zero-padded if x is shorter). */
  function spectrum(x, n) {
    const mag = new Float64Array(n / 2);
    const hop = n / 2;
    const frames = Math.max(1, Math.floor((x.length - n) / hop) + 1);
    for (let f = 0; f < frames; f++) {
      const re = new Float64Array(n);
      const im = new Float64Array(n);
      const len = Math.min(n, x.length - f * hop);
      for (let i = 0; i < len; i++) {
        const w = 0.5 - 0.5 * Math.cos((2 * Math.PI * i) / (len - 1));
        re[i] = x[f * hop + i] * w;
      }
      fft(re, im);
      for (let k = 0; k < n / 2; k++) mag[k] += Math.hypot(re[k], im[k]) / frames;
    }
    return mag;
  }
  const centroid = (x) => {
    const n = 4096;
    const mag = spectrum(x, n);
    let s = 0;
    let w = 0;
    for (let k = 1; k < n / 2; k++) {
      s += ((k * SR) / n) * mag[k];
      w += mag[k];
    }
    return s / w;
  };
  /** The `count` strongest local spectral maxima, as frequencies (Hz), strongest first. */
  const peaks = (x, count, n = 32768, fmax = SR / 2, fmin = 30) => {
    const mag = spectrum(x, n);
    const kmax = Math.min(n / 2 - 2, Math.floor((fmax * n) / SR));
    const found = [];
    const kmin = Math.max(2, Math.ceil((fmin * n) / SR));
    for (let k = kmin; k < kmax; k++) {
      if (mag[k] > mag[k - 1] && mag[k] >= mag[k + 1]) {
        let isMax = true;
        // Only accept maxima that dominate ±12 Hz, to skip window side lobes.
        const span = Math.ceil((12 * n) / SR);
        for (let j = Math.max(1, k - span); j <= Math.min(n / 2 - 1, k + span); j++) {
          if (mag[j] > mag[k]) isMax = false;
        }
        if (isMax) found.push([k, mag[k]]);
      }
    }
    found.sort((a, b) => b[1] - a[1]);
    return found.slice(0, count).map(([k]) => Math.round((k * SR) / n));
  };

  // ---- checks ----------------------------------------------------------------------------
  const rows = [];
  const check = (scenario, name, value, ok, limit) =>
    rows.push({ scenario, name, value, ok: !!ok, limit });
  const basic = (scenario, x, peakLimit) => {
    check(scenario, 'finite', finite(x) ? 'yes' : 'NO', finite(x), 'no NaN/Inf');
    const p = peak(x);
    check(scenario, 'peak', p.toFixed(3), p < peakLimit, `< ${peakLimit}`);
    const dc = mean(x);
    check(scenario, 'DC offset', dc.toExponential(1), Math.abs(dc) < 2e-3, '|dc| < 2e-3');
  };
  const fmtDb = (v) => `${db(v).toFixed(1)} dBFS`;

  // Rake at several speeds and widths.
  const rakeStats = {};
  for (const width of [30, 160]) {
    rakeStats[width] = [];
    for (const speed of [150, 450, 900, 1500]) {
      const name = `rake v=${speed} w=${width}`;
      const x = await render(1.3, (at) => rakeBetween(at, 0, 1.25, speed, width));
      const steady = seg(x, 0.3, 1.2);
      basic(name, x, 0.9);
      const r = rms(steady);
      const c = centroid(steady);
      rakeStats[width].push({ speed, r, c });
      check(name, 'RMS', fmtDb(r), r > 0, '');
      check(name, 'centroid', `${Math.round(c)} Hz`, c > 1000 && c < 6000, '1–6 kHz');
    }
    const s = rakeStats[width];
    const rmsUp = s.every((v, i) => i === 0 || v.r > s[i - 1].r);
    const cUp = s.every((v, i) => i === 0 || v.c > s[i - 1].c);
    check(
      `rake w=${width}`,
      'RMS rises with speed',
      s.map((v) => db(v.r).toFixed(1)).join(' < '),
      rmsUp,
      'monotonic',
    );
    check(
      `rake w=${width}`,
      'centroid rises w/ speed',
      s.map((v) => Math.round(v.c)).join(' < '),
      cUp,
      'monotonic',
    );
  }
  {
    const narrow = rakeStats[30][2];
    const wide = rakeStats[160][2];
    check(
      'rake v=900 wide vs narrow',
      'wide louder & lower',
      `${db(wide.r - 0).toFixed(1)} vs ${db(narrow.r).toFixed(1)} dB, ${Math.round(wide.c)} vs ${Math.round(narrow.c)} Hz`,
      wide.r > narrow.r && wide.c < narrow.c,
      'louder, lower centroid',
    );
  }

  // Rake left hanging: no further rake() calls, no rakeEnd().
  {
    const name = 'rake then nothing';
    const x = await render(1.6, (at) => rakeBetween(at, 0, 1.0, 900, 160));
    basic(name, x, 0.9);
    const tail = rms(seg(x, 1.4, 1.5));
    check(name, 'RMS 400–500 ms after', fmtDb(tail), db(tail) < -60, '< -60 dBFS');
  }

  // rakeEnd(): prompt, click-free fade.
  {
    const name = 'rakeEnd';
    const x = await render(1.5, (at) => {
      rakeBetween(at, 0, 1.0, 900, 160);
      at(1.0, (a) => a.rakeEnd());
    });
    basic(name, x, 0.9);
    const tail = rms(seg(x, 1.25, 1.35));
    check(name, 'RMS 250–350 ms after', fmtDb(tail), db(tail) < -60, '< -60 dBFS');
    const before = maxJump(seg(x, 0.5, 0.995));
    const during = maxJump(seg(x, 0.995, 1.3));
    check(
      name,
      'max jump in fade',
      `${during.toFixed(4)} (steady ${before.toFixed(4)})`,
      during <= before * 1.05 && during < 0.1,
      '≤ steady jump, < 0.1',
    );
  }

  // Stones.
  const stoneFreq = {};
  for (const size of [14, 100]) {
    const name = `stone size=${size}`;
    const t0 = 0.1;
    const x = await render(1.5, (at) => at(t0, (a) => a.stone(size)));
    basic(name, x, 0.9);
    const pre = maxJump(seg(x, 0, t0));
    const onset = maxJump(seg(x, t0, t0 + 0.012));
    check(name, 'onset max jump', onset.toFixed(4), onset < 0.03 && pre < 1e-6, '< 0.03');
    const f = peaks(seg(x, t0, t0 + 0.6), 1, 16384, 1000)[0];
    stoneFreq[size] = f;
    check(name, 'dominant freq', `${f} Hz`, f >= 45 && f <= 150, '45–150 Hz');
    const body = rms(seg(x, t0, t0 + 0.15));
    check(name, 'RMS first 150 ms', fmtDb(body), db(body) > -40, '> -40 dBFS');
    const tail = rms(seg(x, t0 + 1.1, t0 + 1.2));
    check(name, 'RMS at +1.1–1.2 s', fmtDb(tail), db(tail) < -60, '< -60 dBFS');
  }
  check(
    'stones',
    'large lower than small',
    `${stoneFreq[100]} < ${stoneFreq[14]} Hz`,
    stoneFreq[100] < stoneFreq[14],
    '',
  );

  // Chime.
  {
    const name = 'chime';
    const x = await render(6.5, (at) => at(0, (a) => a.chime()));
    basic(name, x, 0.6);
    const onset = maxJump(seg(x, 0, 0.012));
    check(name, 'onset max jump', onset.toFixed(4), onset < 0.08, '< 0.08');
    const ring = rms(seg(x, 1.5, 1.6));
    check(name, 'RMS at 1.5 s', fmtDb(ring), db(ring) > -45, '> -45 dBFS');
    const tail = rms(seg(x, 5.9, 6.0));
    check(name, 'RMS at 5.9–6.0 s', fmtDb(tail), db(tail) < -60, '< -60 dBFS');
    const p = peaks(seg(x, 0.02, 0.02 + 32768 / SR), 4, 32768, SR / 2, 200);
    check(
      name,
      'strongest partials',
      p.join(', ') + ' Hz',
      p[0] >= 500 && p[0] <= 720,
      'f0 520–700',
    );
    const steadyRake = rakeStats[160][3].r;
    const chimeRms = rms(seg(x, 0, 0.5));
    check(
      'chime vs rake',
      'rake(1500) below chime',
      `${db(steadyRake).toFixed(1)} vs ${db(chimeRms).toFixed(1)} dB`,
      db(chimeRms) - db(steadyRake) > 6,
      '≥ 6 dB below',
    );
  }

  // Ambient bed.
  {
    const name = 'ambient level 1';
    const x = await render(30, (at) => at(0, (a) => a.setAmbient(1)));
    basic(name, x, 0.5);
    const r = rms(seg(x, 4, 30));
    check(name, 'RMS 4–30 s', fmtDb(r), db(r) > -42 && db(r) < -30, '-42…-30 dBFS');
    // Slow movement: 1 s RMS values should vary noticeably over the render.
    const blocks = [];
    for (let t = 4; t < 30; t += 1) blocks.push(db(rms(seg(x, t, t + 1))));
    const swing = Math.max(...blocks) - Math.min(...blocks);
    check(
      name,
      'level swing (1 s RMS)',
      `${swing.toFixed(1)} dB`,
      swing > 1.5 && swing < 12,
      '1.5–12 dB',
    );
    const c = centroid(seg(x, 4, 30));
    check(name, 'centroid', `${Math.round(c)} Hz`, c < 1200, '< 1.2 kHz');
    const off = await render(3, (at) => {
      at(0, (a) => a.setAmbient(1));
      at(0.5, (a) => a.setAmbient(0));
    });
    const offTail = rms(seg(off, 2.8, 3));
    check('ambient 1 → 0', 'RMS 2.3 s after', fmtDb(offTail), db(offTail) < -60, '< -60 dBFS');
  }

  // Worst case: everything at once, full volume.
  {
    const name = 'everything, volume 1';
    const x = await render(
      3,
      (at) => {
        at(0, (a) => a.setAmbient(1));
        rakeBetween(at, 0, 2.5, 1500, 200);
        for (let t = 0.2; t < 2.6; t += 0.25) at(t, (a) => a.stone(110));
        for (const t of [0.2, 0.25, 0.3, 0.35]) at(t, (a) => a.chime());
      },
      { volume: 1 },
    );
    basic(name, x, 0.98);
  }

  // Disabled from the start: nothing may sound.
  {
    const name = 'disabled';
    const x = await render(2, (at) => {
      at(0, (a) => {
        void a.setEnabled(false);
        a.setAmbient(1);
      });
      rakeBetween(at, 0, 1.5, 900, 160);
      at(0.3, (a) => a.stone(80));
      at(0.4, (a) => a.chime());
    });
    const p = peak(x);
    check(name, 'peak', p.toExponential(1), p < 1e-6 && finite(x), '< 1e-6');
  }

  // Switched off while sounding: fades in ~150 ms.
  {
    const name = 'disable mid-sound';
    const x = await render(2, (at) => {
      at(0, (a) => a.setAmbient(1));
      rakeBetween(at, 0, 1.5, 900, 160);
      at(0.6, (a) => a.chime());
      at(1.0, (a) => void a.setEnabled(false));
    });
    basic(name, x, 0.9);
    const before = rms(seg(x, 0.8, 1.0));
    const after = rms(seg(x, 1.2, 2));
    check(name, 'RMS before', fmtDb(before), db(before) > -40, '> -40 dBFS');
    check(name, 'RMS 0.2–1 s after', fmtDb(after), db(after) < -80, '< -80 dBFS');
    const jump = maxJump(seg(x, 0.995, 1.2));
    check(name, 'max jump in fade', jump.toFixed(4), jump < 0.1, '< 0.1');
  }

  // Robustness: odd inputs and calls after dispose must not throw.
  {
    const name = 'robustness';
    let threw = '';
    try {
      const ctx = new OfflineAudioContext(1, SR, SR);
      const a = new GardenAudio({ context: ctx });
      a.rake(NaN, Infinity);
      a.rake(-5, -5);
      a.stone(NaN);
      a.setVolume(NaN);
      a.setAmbient(-Infinity);
      a.dispose();
      a.dispose();
      a.rake(100, 100);
      a.chime();
      await a.setEnabled(true);
      const b = new GardenAudio();
      b.rake(500, 50);
      b.chime();
      b.dispose();
      const x = await ctx.startRendering();
      if (!finite(x.getChannelData(0))) threw = 'non-finite output';
    } catch (e) {
      threw = String(e);
    }
    check(name, 'no throw, finite', threw || 'ok', !threw, '');
  }

  return rows;
}

const { server, origin } = await startVite();
let browser;
let failed = 1;
try {
  browser = await launchBrowser();
  const page = await browser.newPage();
  page.on('pageerror', (e) => console.error('page error:', e.message));
  await page.goto(`${origin}/@vite/client`); // any same-origin URL; no app code runs
  const rows = await page.evaluate(runScenarios);

  const w = [28, 24, 44, 22];
  const line = (cells) => cells.map((c, i) => String(c).padEnd(w[i])).join(' ');
  log(line(['scenario', 'metric', 'value', 'limit']) + ' result');
  log('-'.repeat(w.reduce((a, b) => a + b + 1, 0) + 6));
  let last = '';
  for (const r of rows) {
    log(
      line([r.scenario === last ? '' : r.scenario, r.name, r.value, r.limit]) +
        (r.ok ? ' ok' : ' FAIL'),
    );
    last = r.scenario;
  }
  const bad = rows.filter((r) => !r.ok);
  log(`\n${rows.length - bad.length}/${rows.length} checks passed.`);
  failed = bad.length > 0 ? 1 : 0;
} catch (err) {
  console.error(err);
} finally {
  await browser?.close();
  await server.close();
}
process.exit(failed);
