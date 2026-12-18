'use strict';

// Unit tests for Art Mode's shot selection and settings
// (public/art-director.js): no repeated shots, shot lengths, the pacing and
// preference settings, alternation between architecture and action, the
// fallback for courses that offer nothing, URL parameters and framing by
// screen shape. Fast, node-only.

const assert = require('node:assert');
const AD = require('../public/art-director.js');
const { Director, SHOTS, KIND, PACES, DEFAULTS } = AD;

let passed = 0;
function check(name, fn) {
  fn();
  console.log('  ✅ ' + name);
  passed++;
}

console.log('Art-director tests\n');

const run = (ctx, n = 4000, seed = 7) => {
  const d = new Director({ seed });
  const out = [];
  for (let i = 0; i < n; i++) out.push(d.next(typeof ctx === 'function' ? ctx(i) : ctx));
  return out;
};
const share = (shots, pred) => shots.filter(pred).length / shots.length;
const kindOf = (s) => s.kind;

check('never the same shot type twice in a row, in any phase, pace or preference', () => {
  for (const phase of AD.PHASES) for (const pace of Object.keys(PACES)) for (const camera of AD.CAMERAS) {
    const shots = run({ phase, opts: { pace, camera }, hot: { spiral: true } }, 1500, 11);
    for (let i = 1; i < shots.length; i++) assert.notStrictEqual(shots[i].type, shots[i - 1].type, `${phase}/${pace}/${camera} repeated ${shots[i].type} at ${i}`);
  }
});

check('typical shots run 6–14 s at the cinematic pace; long ones are establishing shots of 15–25 s', () => {
  const shots = run({ phase: 'idle', opts: { pace: 'cinematic' } });
  const normal = shots.filter((s) => !s.long), long = shots.filter((s) => s.long);
  assert.ok(normal.every((s) => s.dur >= 6 && s.dur <= 14), 'a normal shot left 6–14 s');
  assert.ok(long.length > 0, 'no long establishing shots at all');
  assert.ok(long.every((s) => s.type === 'establish' && s.dur >= 15 && s.dur <= 25), 'a long shot was not a 15–25 s establishing shot');
  const est = shots.filter((s) => s.type === 'establish');
  const frac = long.length / est.length;
  assert.ok(frac > 0.2 && frac < 0.4, `long establishing shots should be occasional (got ${frac.toFixed(2)})`);
});

check('pacing: relaxed holds shots longer than cinematic, dynamic shorter — each inside its bounds', () => {
  const mean = (pace) => {
    const shots = run({ phase: 'race', opts: { pace } }).filter((s) => !s.long);
    assert.ok(shots.every((s) => s.dur >= PACES[pace].min && s.dur <= PACES[pace].max), `${pace} left its bounds`);
    return shots.reduce((a, s) => a + s.dur, 0) / shots.length;
  };
  const r = mean('relaxed'), c = mean('cinematic'), d = mean('dynamic');
  assert.ok(r > c * 1.15 && c > d * 1.15, `expected relaxed > cinematic > dynamic, got ${r.toFixed(1)} / ${c.toFixed(1)} / ${d.toFixed(1)}`);
});

check('while marbles roll, the camera prefers action but keeps returning to the architecture', () => {
  const shots = run({ phase: 'race', opts: {} });
  const action = share(shots, (s) => kindOf(s) === 'action');
  assert.ok(action > 0.45 && action < 0.75, `balanced race coverage should mix both (action share ${action.toFixed(2)})`);
  // After an architecture shot the next one is usually action, and runs of
  // one kind stay short.
  let afterArch = 0, archN = 0, runLen = 1, maxRun = 1;
  for (let i = 1; i < shots.length; i++) {
    if (kindOf(shots[i - 1]) === 'arch') { archN++; if (kindOf(shots[i]) === 'action') afterArch++; }
    runLen = kindOf(shots[i]) === kindOf(shots[i - 1]) ? runLen + 1 : 1;
    maxRun = Math.max(maxRun, runLen);
  }
  assert.ok(afterArch / archN > 0.6, `action should usually follow architecture (${(afterArch / archN).toFixed(2)})`);
  assert.ok(maxRun <= 7, `a run of ${maxRun} shots of one kind`);
});

check('the camera preference shifts the mix without removing either kind', () => {
  const act = (camera) => share(run({ phase: 'race', opts: { camera } }), (s) => kindOf(s) === 'action');
  const arch = act('architecture'), bal = act('balanced'), action = act('action');
  assert.ok(arch < bal - 0.1 && bal < action - 0.1, `expected architecture < balanced < action, got ${arch.toFixed(2)} / ${bal.toFixed(2)} / ${action.toFixed(2)}`);
  assert.ok(arch > 0.12 && action < 0.92, 'a preference must not remove the other kind of shot');
});

check('with nothing rolling there are no tracking or trackside shots', () => {
  for (const phase of ['idle', 'countdown', 'finish']) {
    const shots = run({ phase }, 1500);
    assert.ok(shots.every((s) => s.type !== 'macro' && s.type !== 'trackside'), `${phase} chose an action shot with no marble moving`);
  }
});

check('before a start the gate detail leads; at the finish the podium shots do', () => {
  const cd = run({ phase: 'countdown' });
  assert.ok(share(cd, (s) => s.type === 'detail') > 0.3, 'the countdown should favour detail shots');
  const fin = run({ phase: 'finish' });
  assert.ok(share(fin, (s) => s.type === 'hero' || s.type === 'detail') > 0.5, 'the finish should favour the hero and detail shots');
});

check('shots a course cannot offer are never chosen', () => {
  const shots = run({ phase: 'race', available: { spiral: false, trackside: false, overhead: false } });
  assert.ok(shots.every((s) => !['spiral', 'trackside', 'overhead'].includes(s.type)));
  assert.ok(new Set(shots.map((s) => s.type)).size >= 4, 'the remaining shots should all still appear');
});

check('an unusual course always gets a valid shot: establishing, alternating with hero', () => {
  const none = Object.fromEntries(SHOTS.map((t) => [t, false]));
  const shots = run({ phase: 'race', available: none }, 50);
  assert.ok(shots.every((s) => s.type === 'establish' || s.type === 'hero'));
  for (let i = 1; i < shots.length; i++) assert.notStrictEqual(shots[i].type, shots[i - 1].type);
  // With only one thing possible, that is what it shows.
  const only = run({ phase: 'idle', available: Object.assign({}, none, { establish: true }) }, 20);
  assert.ok(only.every((s) => s.type === 'establish' || s.type === 'hero'));
});

check('marbles heading into a corner run make the spiral shot an action shot and more likely', () => {
  const cold = share(run({ phase: 'race' }), (s) => s.type === 'spiral');
  const hotShots = run({ phase: 'race', hot: { spiral: true } });
  const hot = share(hotShots, (s) => s.type === 'spiral');
  assert.ok(hot > cold * 1.3, `spiral share ${cold.toFixed(3)} → ${hot.toFixed(3)}`);
  assert.ok(hotShots.filter((s) => s.type === 'spiral').every((s) => s.kind === 'action'));
  assert.strictEqual(KIND.spiral, 'either');
});

check('a locked shot is held; retract() forgets a shot that could not be built', () => {
  const d = new Director({ seed: 3 });
  for (let i = 0; i < 5; i++) assert.strictEqual(d.next({ phase: 'race', lock: 'lowangle' }).type, 'lowangle');
  const e = new Director({ seed: 3 });
  const a = e.next({ phase: 'idle' });
  const b = e.next({ phase: 'idle' });
  e.retract();
  assert.strictEqual(e.last, a.type);
  // The retracted type may be chosen again straight away.
  const w = e.weights({ phase: 'idle' });
  assert.ok(w[b.type] > 0);
});

check('the same seed gives the same programme; a different seed a different one', () => {
  const key = (seed) => run({ phase: 'race' }, 60, seed).map((s) => s.type + s.dur).join(',');
  assert.strictEqual(key(42), key(42));
  assert.notStrictEqual(key(42), key(43));
});

check('URL parameters: ?art=1 with pace, camera and sound', () => {
  assert.deepStrictEqual(AD.parseParams('?art=1'), { art: true, opts: {} });
  assert.deepStrictEqual(AD.parseParams('?art=1&pace=relaxed'), { art: true, opts: { pace: 'relaxed' } });
  assert.deepStrictEqual(AD.parseParams('?art=1&camera=architecture'), { art: true, opts: { camera: 'architecture' } });
  assert.deepStrictEqual(AD.parseParams('?art=1&sound=0'), { art: true, opts: { sound: 'silent' } });
  assert.deepStrictEqual(AD.parseParams('?art=1&sound=1&camera=marble&pace=DYNAMIC&blur=0&sig=1&wake=1'), { art: true, opts: { sound: 'natural', camera: 'action', pace: 'dynamic', blur: false, signature: true, wake: true } });
  // Anything else on the address is left alone; junk values are dropped.
  assert.deepStrictEqual(AD.parseParams('?seed=5&gen=2'), { art: false, opts: {} });
  assert.deepStrictEqual(AD.parseParams('?art=0&pace=relaxed'), { art: false, opts: { pace: 'relaxed' } });
  assert.deepStrictEqual(AD.parseParams('?art=1&pace=warp&camera=&sound=loud'), { art: true, opts: {} });
  assert.deepStrictEqual(AD.parseParams(null), { art: false, opts: {} });
});

check('settings are always complete and valid; the defaults are cinematic, balanced, silent', () => {
  assert.deepStrictEqual(AD.sanitize(null), DEFAULTS);
  assert.deepStrictEqual(DEFAULTS, { pace: 'cinematic', camera: 'balanced', sound: 'silent', blur: true, signature: false, wake: false });
  assert.deepStrictEqual(AD.sanitize({ pace: 'nope', camera: 7, sound: {}, blur: 'maybe' }), DEFAULTS);
  // A saved record is the base; the address overrides only what it names.
  const saved = AD.sanitize({ pace: 'dynamic', sound: 'natural', signature: true });
  const merged = AD.sanitize(Object.assign({}, saved, AD.parseParams('?art=1&pace=relaxed').opts));
  assert.deepStrictEqual(merged, { pace: 'relaxed', camera: 'balanced', sound: 'natural', blur: true, signature: true, wake: false });
});

check('a shareable link round-trips and the plain one stays ?art=1', () => {
  assert.strictEqual(AD.toQuery(DEFAULTS), '?art=1');
  const o = AD.sanitize({ pace: 'relaxed', camera: 'action', sound: 'natural', blur: false, signature: true, wake: true });
  const q = AD.toQuery(o);
  assert.strictEqual(q, '?art=1&pace=relaxed&camera=action&sound=1&blur=0&sig=1&wake=1');
  assert.deepStrictEqual(AD.sanitize(AD.parseParams(q).opts), o);
});

check('framing follows the screen shape: portrait stands back with a taller lens, ultrawide comes in', () => {
  const land = AD.compose(16 / 9), port = AD.compose(9 / 16), sq = AD.compose(1), wide = AD.compose(32 / 9), tab = AD.compose(4 / 3);
  assert.strictEqual(land.shape, 'landscape');
  assert.strictEqual(port.shape, 'portrait');
  assert.strictEqual(sq.shape, 'square');
  assert.strictEqual(wide.shape, 'ultrawide');
  assert.strictEqual(tab.shape, 'landscape');
  assert.ok(port.fov > sq.fov && sq.fov >= land.fov && land.fov > wide.fov, 'field of view should widen as the frame gets taller');
  assert.ok(port.back > sq.back && sq.back > land.back && land.back > wide.back, 'close shots should stand further back in taller frames');
  assert.ok(wide.lead > land.lead && land.lead > port.lead, 'wider frames leave more room ahead of a moving subject');
  for (const a of [0, -1, NaN, 100]) assert.ok(Number.isFinite(AD.compose(a).fov));
  // Continuous across 1:1 (no jump when a window is dragged through square).
  assert.ok(Math.abs(AD.compose(0.999).back - AD.compose(1.001).back) < 0.02);
});

check('fitDistance stands far enough back for every point to be in frame', () => {
  const right = [1, 0, 0], up = [0, 1, 0], fwd = [0, 0, -1];
  const tanV = Math.tan((22 / 2) * Math.PI / 180);
  for (const aspect of [16 / 9, 9 / 16, 1, 21 / 9]) {
    const tanH = tanV * aspect;
    const pts = [];
    for (let i = 0; i < 8; i++) pts.push([i & 1 ? 35 : -35, i & 2 ? 50 : -50, i & 4 ? 59 : -59]);
    const d = AD.fitDistance(pts, right, up, fwd, tanH, tanV, 0.86);
    assert.ok(d > 0);
    for (const p of pts) {
      const depth = d + (p[0] * fwd[0] + p[1] * fwd[1] + p[2] * fwd[2]);
      assert.ok(depth > 0, 'a point is behind the camera');
      assert.ok(Math.abs(p[0]) / depth <= tanH * 0.86 + 1e-9 && Math.abs(p[1]) / depth <= tanV * 0.86 + 1e-9, 'a point is outside the frame');
    }
    // …and no further than needed: some point touches the margin.
    const touch = pts.some((p) => { const depth = d + p[2] * fwd[2]; return Math.abs(Math.abs(p[0]) / depth - tanH * 0.86) < 1e-6 || Math.abs(Math.abs(p[1]) / depth - tanV * 0.86) < 1e-6; });
    assert.ok(touch, 'the fit is looser than it needs to be');
  }
});

console.log(`\n${passed} passed`);
