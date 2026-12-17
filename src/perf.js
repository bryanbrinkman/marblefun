'use strict';

// How the game actually runs on visitors' devices.
//
// The game page sends one small report per visit (public/marble_run.html,
// "PERFORMANCE REPORT"): which quality tier it ran, the frame rate while a
// race was on screen, how the blur was drawn. Nothing identifies the visitor:
// the request's User-Agent is reduced here to a browser and OS family and
// then dropped, no address or id is stored, and reports are only ever kept as
// counts — one row per (day, browser, OS, input, tier, blur, frame-rate
// band). This module is the pure half: validating a report and shaping the
// summary. The table lives in src/db.js.

const TIERS = ['full', 'mid', 'low', 'dropped', 'none']; // mid = low-tier renderer with environment light and glass (where phones start); dropped = the frame-rate watchdog stepped it down to low; none = no WebGL
const DOFS = ['gl', 'css', 'off']; // depth of field in the renderer / CSS blur strips / switched off
const INPUTS = ['touch', 'mouse'];
const FPS_BAND = 10; // bands of 10 fps: 0-9, 10-19, …
const FPS_TOP = 120; // everything from here up shares one band

// Browser and OS family from a User-Agent header. Order matters: nearly
// every browser claims to be Safari, and Chromium-based ones claim Chrome.
function uaFamily(ua) {
  const s = String(ua || '');
  let os = 'other';
  if (/iPhone|iPad|iPod/.test(s)) os = 'ios';
  else if (/Android/.test(s)) os = 'android';
  else if (/CrOS/.test(s)) os = 'chromeos';
  else if (/Windows/.test(s)) os = 'windows';
  else if (/Macintosh|Mac OS X/.test(s)) os = 'mac'; // (an iPad asking for the desktop site says this too)
  else if (/Linux|X11/.test(s)) os = 'linux';
  let browser = 'other';
  if (/SamsungBrowser\//.test(s)) browser = 'samsung';
  else if (/Edg(e|A|iOS)?\//.test(s)) browser = 'edge';
  else if (/OPR\/|Opera/.test(s)) browser = 'opera';
  else if (/Firefox\/|FxiOS\//.test(s)) browser = 'firefox';
  else if (/Chrome\/|CriOS\//.test(s)) browser = 'chrome';
  else if (/Safari\//.test(s) && /Version\//.test(s)) browser = 'safari';
  else if (os === 'ios' && /AppleWebKit/.test(s)) browser = 'webview'; // an app's built-in browser
  return { browser, os };
}

const num = (v, lo, hi) => (typeof v === 'number' && Number.isFinite(v) && v >= lo && v <= hi ? v : null);

// A report body → the row to count, or null if it isn't a report we'd send.
function normalizeReport(body, ua, now = Date.now()) {
  if (!body || typeof body !== 'object' || body.v !== 1) return null;
  const tier = TIERS.includes(body.tier) ? body.tier : null;
  if (!tier) return null;
  const noGL = tier === 'none';
  const fps = noGL ? 0 : num(body.fps, 0.5, 400);
  if (fps == null) return null;
  const dof = noGL ? 'off' : DOFS.includes(body.dof) ? body.dof : null;
  if (!dof) return null;
  const { browser, os } = uaFamily(ua);
  const bake = num(body.bake, 1, 120000);
  return {
    day: new Date(now).toISOString().slice(0, 10),
    browser,
    os,
    input: body.touch === true ? 'touch' : 'mouse',
    tier,
    dof,
    fpsBand: Math.min(FPS_TOP, Math.floor(fps / FPS_BAND) * FPS_BAND),
    fps,
    slow: noGL ? 0 : num(body.slow, 0, 100) || 0, // % of frames that took longer than 1/30 s
    mp: noGL ? 0 : num(body.mp, 0.01, 64) || 0, // megapixels drawn per frame
    bake, // ms of work to merge the course (null if it never finished)
  };
}

// Median from counts per band (the middle of the band the median falls in).
function bandMedian(hist) {
  const bands = Object.keys(hist).map(Number).sort((a, b) => a - b);
  const total = bands.reduce((s, b) => s + hist[b], 0);
  let seen = 0;
  for (const b of bands) {
    seen += hist[b];
    if (seen * 2 >= total) return b >= FPS_TOP ? FPS_TOP : b + FPS_BAND / 2;
  }
  return null;
}

// Stored rows → one line per kind of device, most reports first.
function summarize(rows) {
  const groups = new Map();
  let reports = 0;
  for (const r of rows) {
    const key = [r.browser, r.os, r.input, r.tier, r.dof].join('|');
    let g = groups.get(key);
    if (!g) groups.set(key, (g = { browser: r.browser, os: r.os, input: r.input, tier: r.tier, dof: r.dof, reports: 0, fpsSum: 0, slowSum: 0, mpSum: 0, bakeSum: 0, bakeN: 0, fpsBands: {} }));
    g.reports += r.n;
    g.fpsSum += r.fps_sum;
    g.slowSum += r.slow_sum;
    g.mpSum += r.mp_sum;
    g.bakeSum += r.bake_sum;
    g.bakeN += r.bake_n;
    g.fpsBands[r.fps_band] = (g.fpsBands[r.fps_band] || 0) + r.n;
    reports += r.n;
  }
  const r1 = (x) => Math.round(x * 10) / 10;
  const out = [...groups.values()]
    .sort((a, b) => b.reports - a.reports)
    .map((g) => {
      const drawn = g.tier !== 'none';
      return {
        browser: g.browser,
        os: g.os,
        input: g.input,
        tier: g.tier,
        dof: g.dof,
        reports: g.reports,
        avgFps: drawn ? r1(g.fpsSum / g.reports) : null,
        medianFps: drawn ? bandMedian(g.fpsBands) : null,
        under30: drawn ? Math.round((100 * Object.keys(g.fpsBands).filter((b) => Number(b) < 30).reduce((s, b) => s + g.fpsBands[b], 0)) / g.reports) : null, // % of reports averaging under 30 fps
        slowFrames: drawn ? r1(g.slowSum / g.reports) : null, // average % of frames slower than 1/30 s
        megapixels: drawn ? r1(g.mpSum / g.reports) : null,
        mergeMs: g.bakeN ? Math.round(g.bakeSum / g.bakeN) : null,
        fpsBands: drawn ? g.fpsBands : null,
      };
    });
  return { reports, groups: out };
}

module.exports = { TIERS, DOFS, INPUTS, FPS_BAND, FPS_TOP, uaFamily, normalizeReport, summarize, bandMedian };
