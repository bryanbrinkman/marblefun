// Art Mode — the rules of the cinematic camera, as a pure module.
//
// Art Mode turns the live race into an uninterrupted artwork: no interface,
// and a camera that chooses its own shots. This file decides WHICH shot comes
// next and for HOW LONG; it knows nothing about three.js or the course. The
// game (marble_run.html) asks it for a shot type, then builds that shot from
// the real geometry of whatever course is on the table, and reports back
// which types are possible there. Everything here is deterministic for a
// given seed and unit-tested in test/art-director.test.js.
//
// It also owns the Art Mode settings: their allowed values, the URL
// parameters (?art=1&pace=relaxed&camera=architecture&sound=0) and the
// framing adjustments for different screen shapes.
(function (root, factory) {
  const api = factory();
  if (typeof module === 'object' && module.exports) module.exports = api;
  else root.ArtDirector = api;
})(typeof self !== 'undefined' ? self : this, function () {
  'use strict';

  // The shot vocabulary.
  //   establish — slow orbit of the whole structure
  //   macro     — travelling close alongside a rolling marble
  //   lowangle  — from the base, looking up the towers
  //   overhead  — from high above, almost a plan view
  //   trackside — waiting beside a stretch of track for the marbles to arrive
  //   spiral    — orbiting a helix of corners or a spinning paddle wheel
  //   detail    — a close-up of a painted edge, a gate, pegs, a flag
  //   hero      — three-quarter view with a slow push-in
  const SHOTS = ['establish', 'macro', 'lowangle', 'overhead', 'trackside', 'spiral', 'detail', 'hero'];
  // What a shot is "about". Spiral and detail are architecture unless a
  // marble is about to pass through them (ctx.hot says so).
  const KIND = { establish: 'arch', lowangle: 'arch', overhead: 'arch', hero: 'arch', spiral: 'either', detail: 'either', macro: 'action', trackside: 'action' };

  const PACES = {
    //            length ×   bounds (s)   chance an establishing shot runs long
    relaxed: { k: 1.35, min: 8, max: 18, long: 0.5 },
    cinematic: { k: 1.0, min: 6, max: 14, long: 0.3 },
    dynamic: { k: 0.7, min: 4.5, max: 10, long: 0.12 },
  };
  const CAMERAS = ['balanced', 'architecture', 'action'];
  const SOUNDS = ['silent', 'natural'];
  // Seconds, at the cinematic pace.
  const DURATION = {
    establish: [10, 14], macro: [7, 12], lowangle: [8, 13], overhead: [8, 12],
    trackside: [6, 10], spiral: [8, 13], detail: [6, 9], hero: [9, 14],
  };
  const LONG = [15, 25]; // the occasional long establishing shot

  // How much each shot is wanted in each part of the programme.
  //   idle      — nothing is about to happen: the sculpture at rest
  //   countdown — a race starts within seconds: the marbles wait at the gate
  //   race      — marbles are rolling
  //   finish    — the first marbles are home: the podium fills
  const WEIGHTS = {
    idle: { establish: 3, hero: 2.5, lowangle: 3, overhead: 2, spiral: 2, detail: 3, macro: 0, trackside: 0 },
    countdown: { establish: 1, hero: 2, lowangle: 1.5, overhead: 1, spiral: 1, detail: 8, macro: 0, trackside: 0 },
    race: { establish: 1, hero: 0.8, lowangle: 1, overhead: 1.4, spiral: 1.2, detail: 1.2, macro: 4, trackside: 3.2 },
    finish: { establish: 1.2, hero: 4, lowangle: 1, overhead: 0.8, spiral: 0.4, detail: 4, macro: 0, trackside: 0 },
  };
  const PHASES = Object.keys(WEIGHTS);

  const DEFAULTS = { pace: 'cinematic', camera: 'balanced', sound: 'silent', blur: true, signature: false, wake: false };

  // A small seeded generator (mulberry32). The camera has its own stream: it
  // must never draw from the race's.
  function rng(seed) {
    let a = (seed >>> 0) || 0x9e3779b9;
    return function () {
      a = (a + 0x6d2b79f5) >>> 0;
      let t = a;
      t = Math.imul(t ^ (t >>> 15), t | 1);
      t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
      return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
  }

  const oneOf = (v, list, d) => (list.indexOf(v) >= 0 ? v : d);
  const truthy = (v) => v === true || v === 1 || v === '1' || v === 'true' || v === 'on' || v === 'yes';
  const falsy = (v) => v === false || v === 0 || v === '0' || v === 'false' || v === 'off' || v === 'no';
  const flag = (v, d) => (truthy(v) ? true : falsy(v) ? false : d);

  // Whatever came in (a saved record, a URL, a half-filled object) → a
  // complete, valid set of settings.
  function sanitize(o, base) {
    const b = base || DEFAULTS;
    o = o || {};
    let camera = typeof o.camera === 'string' ? o.camera.toLowerCase() : o.camera;
    if (camera === 'marble' || camera === 'marbles' || camera === 'marble-action' || camera === 'marble_action') camera = 'action';
    let sound = typeof o.sound === 'string' ? o.sound.toLowerCase() : o.sound;
    if (truthy(sound) || sound === 'marbles') sound = 'natural';
    else if (falsy(sound) || sound === 'off' || sound === 'none') sound = 'silent';
    return {
      pace: oneOf(typeof o.pace === 'string' ? o.pace.toLowerCase() : o.pace, Object.keys(PACES), b.pace),
      camera: oneOf(camera, CAMERAS, b.camera),
      sound: oneOf(sound, SOUNDS, b.sound),
      blur: flag(o.blur, b.blur),
      signature: flag(o.signature, b.signature),
      wake: flag(o.wake, b.wake),
    };
  }

  // The page address → { art: is Art Mode asked for, opts: only the settings
  // the address actually names }.
  function parseParams(search) {
    const out = { art: false, opts: {} };
    let q;
    try { q = new URLSearchParams(typeof search === 'string' ? search : ''); } catch (e) { return out; }
    out.art = truthy(q.get('art'));
    const take = (name, key) => { if (q.has(name)) out.opts[key || name] = q.get(name); };
    take('pace'); take('camera'); take('sound'); take('blur'); take('wake');
    take('signature'); take('sig', 'signature');
    // Keep only what survives validation, and only for the names given.
    const clean = sanitize(out.opts);
    const raw = out.opts;
    out.opts = {};
    for (const k of Object.keys(raw)) {
      const given = sanitize({ [k]: raw[k] }, { pace: null, camera: null, sound: null, blur: null, signature: null, wake: null })[k];
      if (given !== null) out.opts[k] = clean[k];
    }
    return out;
  }

  // Settings → the query string of a shareable Art Mode link. Only what
  // differs from the defaults is written, so the plain link stays `?art=1`.
  function toQuery(opts) {
    const o = sanitize(opts);
    const parts = ['art=1'];
    if (o.pace !== DEFAULTS.pace) parts.push('pace=' + o.pace);
    if (o.camera !== DEFAULTS.camera) parts.push('camera=' + o.camera);
    if (o.sound !== DEFAULTS.sound) parts.push('sound=1');
    if (o.blur !== DEFAULTS.blur) parts.push('blur=0');
    if (o.signature !== DEFAULTS.signature) parts.push('sig=1');
    if (o.wake !== DEFAULTS.wake) parts.push('wake=1');
    return '?' + parts.join('&');
  }

  // Framing by screen shape. Shots are composed for the frame they will be
  // seen in, not cropped to it: a tall phone gets a taller lens and stands
  // further back from a wide subject; an ultrawide screen comes in closer on
  // height and leaves the subject room to travel.
  //   fov     — multiplier on a shot's vertical field of view
  //   back    — multiplier on the distance of close shots
  //   lead    — how far ahead of a moving subject to aim (fraction of frame width)
  //   orbit   — multiplier on how far an orbit swings
  function compose(aspect) {
    const a = Math.max(0.3, Math.min(4, Number(aspect) || 16 / 9));
    if (a < 1) {
      const t = Math.min(1, (1 - a) / 0.55); // 1:1 → 0 … 9:20 → 1
      return { shape: a > 0.9 ? 'square' : 'portrait', fov: 1 + 0.34 * t, back: 1.12 + 0.38 * t, lead: 0.12 - 0.03 * t, orbit: 1 - 0.25 * t };
    }
    if (a > 2) {
      const t = Math.min(1, (a - 2) / 1.6);
      return { shape: 'ultrawide', fov: 1 - 0.14 * t, back: 1 - 0.08 * t, lead: 0.22 + 0.06 * t, orbit: 1 + 0.15 * t };
    }
    const t = Math.min(1, (a - 1) / 0.78); // 1:1 → 0 … 16:9 → 1
    return { shape: a < 1.1 ? 'square' : 'landscape', fov: 1, back: 1 + 0.12 * (1 - t), lead: 0.12 + 0.08 * t, orbit: 1 };
  }

  // How far back a camera must stand for a set of points to fit the frame.
  //   pts   — [x, y, z] offsets from the point the camera looks at
  //   right, up, fwd — the camera's axes (unit vectors; fwd points from the
  //           camera toward the subject)
  //   tanH, tanV — tangents of half the horizontal / vertical field of view
  //   fill  — the share of the frame the points may occupy (0–1)
  function fitDistance(pts, right, up, fwd, tanH, tanV, fill) {
    const f = fill || 0.86;
    let d = 0;
    for (const p of pts) {
      const x = Math.abs(p[0] * right[0] + p[1] * right[1] + p[2] * right[2]);
      const y = Math.abs(p[0] * up[0] + p[1] * up[1] + p[2] * up[2]);
      const z = p[0] * fwd[0] + p[1] * fwd[1] + p[2] * fwd[2];
      d = Math.max(d, x / (tanH * f) - z, y / (tanV * f) - z);
    }
    return d;
  }

  class Director {
    constructor(o) {
      o = o || {};
      this.rand = rng(o.seed == null ? 1 : o.seed);
      this.last = null; // the previous shot type
      this.prev = null; // the one before it
      this.lastKind = null;
      this.count = 0;
    }
    reseed(seed) { this.rand = rng(seed); }

    // The weights for this moment, after every rule. Exposed for the tests
    // and the preview tool.
    weights(ctx) {
      const phase = oneOf(ctx.phase, PHASES, 'idle');
      const opts = sanitize(ctx.opts);
      const avail = ctx.available || {};
      const hot = ctx.hot || {};
      const w = {};
      for (const t of SHOTS) {
        let v = WEIGHTS[phase][t];
        if (avail[t] === false) v = 0;
        const kind = KIND[t] === 'either' ? (hot[t] ? 'action' : 'arch') : KIND[t];
        if (phase === 'race') {
          // A corner run or a detail the marbles are heading into is worth more.
          if (KIND[t] === 'either' && hot[t]) v *= 2.2;
          // Alternate: architecture after action, action after architecture.
          if (this.lastKind === 'arch') v *= kind === 'action' ? 2.2 : 0.45;
          else if (this.lastKind === 'action') v *= kind === 'arch' ? 1.6 : 0.7;
          if (opts.camera === 'architecture') v *= kind === 'arch' ? 1.9 : 0.5;
          else if (opts.camera === 'action') v *= kind === 'action' ? 1.9 : 0.5;
        } else if (opts.camera === 'architecture' && (t === 'establish' || t === 'lowangle' || t === 'overhead')) v *= 1.3;
        // Never the same shot twice running; rarely the one before that.
        if (t === this.last) v = 0;
        else if (t === this.prev) v *= 0.5;
        w[t] = v;
      }
      return w;
    }

    // Choose the next shot. ctx:
    //   phase      — 'idle' | 'countdown' | 'race' | 'finish'
    //   opts       — the Art Mode settings (pace, camera)
    //   available  — { type: false } for shots this course cannot offer
    //   hot        — { spiral: true, detail: true } when marbles are about
    //                to pass through one
    //   lock       — a shot type to hold (the preview tool)
    // Returns { type, dur, long, kind }.
    next(ctx) {
      ctx = ctx || {};
      const opts = sanitize(ctx.opts);
      const pace = PACES[opts.pace];
      let type = null;
      if (ctx.lock && SHOTS.indexOf(ctx.lock) >= 0) type = ctx.lock;
      else {
        const w = this.weights(ctx);
        let total = 0;
        for (const t of SHOTS) total += w[t];
        if (total > 0) {
          let r = this.rand() * total;
          for (const t of SHOTS) {
            r -= w[t];
            if (w[t] > 0 && r <= 0) { type = t; break; }
          }
          if (!type) type = SHOTS.filter((t) => w[t] > 0).pop();
        }
        // Nothing possible (an unusual course, everything ruled out): the
        // establishing and hero shots are built from the course's bounds
        // alone, so one of them is always valid.
        if (!type) type = this.last === 'establish' ? 'hero' : 'establish';
      }
      const range = DURATION[type];
      let dur = (range[0] + this.rand() * (range[1] - range[0])) * pace.k;
      dur = Math.max(pace.min, Math.min(pace.max, dur));
      let long = false;
      if (type === 'establish' && !ctx.lock) {
        const chance = pace.long * (ctx.phase === 'race' ? 0.4 : 1);
        if (this.rand() < chance) {
          long = true;
          dur = LONG[0] + this.rand() * (LONG[1] - LONG[0]);
        }
      }
      const hot = ctx.hot || {};
      const kind = KIND[type] === 'either' ? (hot[type] ? 'action' : 'arch') : KIND[type];
      this.prev = this.last;
      this.last = type;
      this.lastKind = kind;
      this.count++;
      return { type, dur: Math.round(dur * 10) / 10, long, kind };
    }

    // A shot could not be built after all (blocked, nothing to look at): take
    // it back so the replacement is not treated as a repeat of it.
    retract() {
      this.last = this.prev;
      this.prev = null;
      this.count = Math.max(0, this.count - 1);
    }
  }

  return { SHOTS, KIND, PACES, CAMERAS, SOUNDS, DURATION, LONG, WEIGHTS, PHASES, DEFAULTS, rng, sanitize, parseParams, toQuery, compose, fitDistance, Director };
});
