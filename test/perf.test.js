'use strict';

// Performance reports (src/perf.js + the perf table in src/db.js): what is
// accepted, what is kept, and what the summary says.

const assert = require('node:assert');
const { DB } = require('../src/db');
const { uaFamily, normalizeReport, summarize, bandMedian } = require('../src/perf');

let passed = 0;
function check(name, fn) {
  fn();
  console.log('  ✅ ' + name);
  passed++;
}

const UA = {
  iphoneSafari: 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_1 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.1 Mobile/15E148 Safari/604.1',
  iphoneChrome: 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_1 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) CriOS/131.0.6778.73 Mobile/15E148 Safari/604.1',
  iphoneInApp: 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_1 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Mobile/15E148',
  androidChrome: 'Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Mobile Safari/537.36',
  samsung: 'Mozilla/5.0 (Linux; Android 14; SM-S918B) AppleWebKit/537.36 (KHTML, like Gecko) SamsungBrowser/26.0 Chrome/122.0.0.0 Mobile Safari/537.36',
  winEdge: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36 Edg/131.0.0.0',
  winFirefox: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64; rv:133.0) Gecko/20100101 Firefox/133.0',
  macSafari: 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.1 Safari/605.1.15',
  macChrome: 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',
  linuxChrome: 'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',
};

console.log('performance report tests\n');

check('a User-Agent is reduced to a browser and OS family', () => {
  const f = (k) => { const r = uaFamily(UA[k]); return r.browser + '/' + r.os; };
  assert.strictEqual(f('iphoneSafari'), 'safari/ios');
  assert.strictEqual(f('iphoneChrome'), 'chrome/ios');
  assert.strictEqual(f('iphoneInApp'), 'webview/ios');
  assert.strictEqual(f('androidChrome'), 'chrome/android');
  assert.strictEqual(f('samsung'), 'samsung/android');
  assert.strictEqual(f('winEdge'), 'edge/windows');
  assert.strictEqual(f('winFirefox'), 'firefox/windows');
  assert.strictEqual(f('macSafari'), 'safari/mac');
  assert.strictEqual(f('macChrome'), 'chrome/mac');
  assert.strictEqual(f('linuxChrome'), 'chrome/linux');
  assert.deepStrictEqual(uaFamily(undefined), { browser: 'other', os: 'other' });
  assert.deepStrictEqual(uaFamily('curl/8.5.0'), { browser: 'other', os: 'other' });
});

const NOW = Date.UTC(2026, 11, 17, 12);
const good = { v: 1, tier: 'full', touch: false, fps: 58.4, slow: 2.5, dof: 'gl', mp: 3.69, bake: 412 };

check('a report becomes one countable row, with nothing from the visitor but the family', () => {
  const row = normalizeReport(good, UA.macChrome, NOW);
  assert.deepStrictEqual(row, { day: '2026-12-17', browser: 'chrome', os: 'mac', input: 'mouse', tier: 'full', dof: 'gl', fpsBand: 50, fps: 58.4, slow: 2.5, mp: 3.69, bake: 412 });
  assert.strictEqual(normalizeReport({ ...good, fps: 240 }, '', NOW).fpsBand, 120, 'high refresh rates share the top band');
  assert.strictEqual(normalizeReport({ ...good, touch: true }, UA.iphoneSafari, NOW).input, 'touch');
  assert.strictEqual(normalizeReport({ ...good, tier: 'mid', dof: 'css', touch: true }, UA.iphoneSafari, NOW).tier, 'mid');
  assert.strictEqual(normalizeReport({ ...good, bake: undefined }, '', NOW).bake, null);
  const none = normalizeReport({ v: 1, tier: 'none', touch: true }, UA.androidChrome, NOW);
  assert.deepStrictEqual([none.tier, none.dof, none.fps, none.fpsBand], ['none', 'off', 0, 0], 'a page with no WebGL reports no frame rate');
});

check('anything that is not a report is refused', () => {
  for (const bad of [null, 'x', [], {}, { ...good, v: 2 }, { ...good, tier: 'ultra' }, { ...good, dof: 'bokeh' }, { ...good, fps: 'fast' }, { ...good, fps: -3 }, { ...good, fps: 1e9 }, { ...good, fps: NaN }, { ...good, tier: undefined }])
    assert.strictEqual(normalizeReport(bad, UA.macChrome, NOW), null, JSON.stringify(bad));
  // Out-of-range extras are dropped rather than trusted.
  const r = normalizeReport({ ...good, slow: 900, mp: -1, bake: 1e12, extra: '<script>' }, UA.macChrome, NOW);
  assert.deepStrictEqual([r.slow, r.mp, r.bake], [0, 0, null]);
  assert.ok(!('extra' in r));
});

check('reports are stored as counts and summed per kind of device', () => {
  const db = new DB(':memory:');
  const send = (body, ua, day) => db.recordPerf(normalizeReport(body, ua, Date.UTC(2026, 11, day, 12)));
  send(good, UA.macChrome, 15);
  send({ ...good, fps: 52 }, UA.macChrome, 15); // same band, same day → same row
  send({ ...good, fps: 61, bake: undefined }, UA.macChrome, 16);
  send({ ...good, tier: 'low', dof: 'css', touch: true, fps: 24, slow: 60, mp: 1.2, bake: 300 }, UA.iphoneSafari, 16);
  send({ ...good, tier: 'low', dof: 'css', touch: true, fps: 44, slow: 10, mp: 1.2, bake: 500 }, UA.iphoneSafari, 16);
  send({ ...good, tier: 'low', dof: 'css', touch: true, fps: 59, slow: 1, mp: 1.2, bake: 400 }, UA.iphoneSafari, 17);
  send({ v: 1, tier: 'none', touch: true }, UA.androidChrome, 17);
  assert.strictEqual(db.perfRows('2026-12-01').length, 6, 'two reports shared a row');

  const s = summarize(db.perfRows('2026-12-01'));
  assert.strictEqual(s.reports, 7);
  const [a, b, c] = s.groups;
  assert.deepStrictEqual(
    { ...a, fpsBands: undefined },
    { browser: 'chrome', os: 'mac', input: 'mouse', tier: 'full', dof: 'gl', reports: 3, avgFps: 57.1, medianFps: 55, under30: 0, slowFrames: 2.5, megapixels: 3.7, mergeMs: 412, fpsBands: undefined }
  );
  assert.deepStrictEqual(a.fpsBands, { 50: 2, 60: 1 });
  assert.deepStrictEqual([b.browser, b.os, b.input, b.tier, b.reports, b.avgFps, b.medianFps, b.under30, b.mergeMs], ['safari', 'ios', 'touch', 'low', 3, 42.3, 45, 33, 400]);
  assert.deepStrictEqual([c.tier, c.reports, c.avgFps, c.medianFps, c.fpsBands], ['none', 1, null, null, null]);

  // A window that starts later leaves the earlier days out.
  assert.strictEqual(summarize(db.perfRows('2026-12-17')).reports, 2);
  assert.strictEqual(db.prunePerf('2026-12-16'), 1);
  assert.strictEqual(summarize(db.perfRows('2026-12-01')).reports, 5);

  // Nothing but the counts is in the table.
  const cols = db.db.prepare('PRAGMA table_info(perf)').all().map((x) => x.name).sort();
  assert.deepStrictEqual(cols, ['bake_n', 'bake_sum', 'browser', 'day', 'dof', 'fps_band', 'fps_sum', 'input', 'mp_sum', 'n', 'os', 'slow_sum', 'tier']);
  db.close();
});

check('the median comes from the band counts', () => {
  assert.strictEqual(bandMedian({ 20: 1, 50: 1, 60: 3 }), 65);
  assert.strictEqual(bandMedian({ 120: 4, 60: 1 }), 120);
  assert.strictEqual(bandMedian({}), null);
});

console.log(`\n${passed} passed`);
