'use strict';

// Does the game actually draw in each browser engine?
//
//   node test/browsers.test.js [chromium] [firefox] [webkit]
//
// For each engine (all three by default; one that is not installed is
// skipped, or fails when BROWSERS_REQUIRED=1 as in CI) the real game page is
// loaded at each quality tier from a local static server and must:
//   • load without a script error or a shader that fails to compile,
//   • get a WebGL2 context (three.js r163+ has no WebGL1 path),
//   • finish merging the course into its few draw calls,
//   • run a race, and
//   • put a real picture on the canvas (not one flat colour).
// It also reports how the depth of field is drawn — in the renderer, or the
// CSS-strip fallback the page drops to when an engine can't build the
// off-screen target.
//
// Playwright's WebKit is Safari's engine built for Linux/Windows/macOS: it
// catches JavaScript, shader and WebGL-API differences, but it is not an
// iPhone GPU. Screenshots are written to test-artifacts/ for a human look.

const assert = require('node:assert');
const fs = require('node:fs');
const http = require('node:http');
const path = require('node:path');

const PUBLIC = path.join(__dirname, '..', 'public');
const OUT = path.join(__dirname, '..', 'test-artifacts');
const MIME = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript', '.css': 'text/css', '.png': 'image/png', '.webp': 'image/webp', '.svg': 'image/svg+xml', '.json': 'application/json', '.glb': 'model/gltf-binary' };

function loadPlaywright() {
  try {
    return require('playwright');
  } catch {
    return require('/opt/node22/lib/node_modules/playwright');
  }
}

function serve() {
  const server = http.createServer((req, res) => {
    const rel = decodeURIComponent(req.url.split('?')[0]);
    const file = path.normalize(path.join(PUBLIC, rel));
    if (!file.startsWith(PUBLIC) || !fs.existsSync(file) || fs.statSync(file).isDirectory()) return res.writeHead(404).end();
    res.writeHead(200, { 'Content-Type': MIME[path.extname(file)] || 'application/octet-stream' });
    fs.createReadStream(file).pipe(res);
  });
  return new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve(server)));
}

// No GPU on a CI runner: ask each engine for its software renderer.
const LAUNCH = {
  chromium: { args: ['--use-gl=swiftshader', '--enable-unsafe-swiftshader', '--ignore-gpu-blocklist'] },
  firefox: { firefoxUserPrefs: { 'webgl.force-enabled': true, 'webgl.disabled': false, 'webgl.enable-webgl2': true, 'gfx.webrender.software': true } },
  webkit: {},
};

// What is on the game's canvas right now: copied to a small 2D canvas and
// summarised (how many distinct colours, and how much of it differs from the
// corner pixel, i.e. is not plain background).
const PICTURE = () => {
  const src = renderer.domElement;
  // Draw a frame and read it in the same task, so the check does not depend
  // on the drawing buffer being preserved (it is not on touch devices).
  if (typeof _lensInRenderer === 'function' && _lensInRenderer()) renderWithLens(camera);
  else renderer.render(scene, camera);
  const c = document.createElement('canvas');
  c.width = 96;
  c.height = 60;
  const g = c.getContext('2d');
  g.drawImage(src, 0, 0, c.width, c.height);
  const d = g.getImageData(0, 0, c.width, c.height).data;
  const colours = new Set();
  let differ = 0;
  for (let i = 0; i < d.length; i += 4) {
    colours.add((d[i] >> 3) + ',' + (d[i + 1] >> 3) + ',' + (d[i + 2] >> 3));
    if (Math.abs(d[i] - d[0]) + Math.abs(d[i + 1] - d[1]) + Math.abs(d[i + 2] - d[2]) > 40) differ++;
  }
  return { colours: colours.size, drawn: Math.round((100 * differ) / (d.length / 4)) };
};

async function runEngine(pw, name, base) {
  const notes = [];
  let browser;
  try {
    // BROWSERS_HEADED=1 opens real windows (under xvfb in CI): headless
    // Firefox has no GL at all on a machine without a GPU, headed it can use
    // the software one.
    browser = await pw[name].launch({ ...LAUNCH[name], headless: process.env.BROWSERS_HEADED !== '1' });
  } catch (e) {
    const msg = String((e && e.message) || e).split('\n')[0];
    if (process.env.BROWSERS_REQUIRED === '1') throw new Error(`${name} could not be launched: ${msg}`);
    console.log(`  ⏭  ${name}: not installed here — skipped (${msg.slice(0, 90)})`);
    return null;
  }
  const result = { engine: name, version: browser.version() };
  try {
    for (const tier of ['full', 'mid', 'low']) {
      const ctx = await browser.newContext({ viewport: { width: 960, height: 600 } });
      const page = await ctx.newPage();
      const errors = [];
      const warnings = [];
      const said = []; // what the page logged about WebGL, for a failure message
      page.on('pageerror', (e) => errors.push(String(e.message).split('\n')[0]));
      page.on('console', (m) => {
        const t = m.text();
        if (/webgl|context/i.test(t) && said.length < 6) said.push(t.slice(0, 240));
        if (/Shader Error|WebGLProgram|VALIDATE_STATUS|could not compile|INVALID_(OPERATION|ENUM|VALUE)|incomplete/i.test(t)) errors.push(t.slice(0, 300));
        else if (m.type() === 'error' && !/Failed to load resource|favicon/.test(t)) warnings.push(t.slice(0, 200));
        if (/\[marble\] (merged|depth of field)/.test(t)) notes.push(`${tier}: ${t.replace('[marble] ', '').slice(0, 120)}`);
      });
      await page.goto(`${base}/marble_run.html?track=42&race=5&embed=1&q=${tier}`, { waitUntil: 'load', timeout: 120000 });
      await page.waitForFunction(() => window.marbleAPI && typeof window.marbleAPI.startRace === 'function', null, { timeout: 180000 });

      const gl = await page.evaluate(() => {
        if (window.__headlessNoGL) return null;
        const c = renderer.getContext();
        return { webgl2: typeof WebGL2RenderingContext !== 'undefined' && c instanceof WebGL2RenderingContext, version: c.getParameter(c.VERSION), three: THREE.REVISION };
      });
      assert.ok(gl, `${name}/${tier}: no WebGL context — the page fell back to "no 3D". The page said: ${said.join(' | ') || '(nothing)'}`);
      assert.ok(gl.webgl2, `${name}/${tier}: the context is not WebGL2 (${gl.version})`);
      if (tier === 'full') Object.assign(result, { gl: gl.version, three: gl.three });

      await page.waitForFunction(() => _worldBaked, null, { timeout: 360000, polling: 500 });
      const draw = await page.evaluate(() => ({ merged: _bakedMeshes.length, pieces: _bakedHidden.length }));
      assert.ok(draw.merged > 0 && draw.merged < 600 && draw.pieces > 1000, `${name}/${tier}: the course did not merge (${JSON.stringify(draw)})`);

      await page.evaluate(() => {
        window.marbleAPI.setCamera('action');
        window.marbleAPI.startRace(5);
      });
      await page.waitForFunction(() => marbles.some((m) => m.progress > 0.02), null, { timeout: 360000, polling: 500 });
      await page.waitForTimeout(1500);

      const state = await page.evaluate(() => ({ tier: _tierName(), dof: !_tiltShiftOn ? 'off' : _lensInRenderer() ? 'renderer' : 'css strips', lensBroken: _lensBroken, lensBuilt: !!_lens, env: !!scene.environment, shadows: !!renderer.shadowMap.enabled }));
      const picture = await page.evaluate(PICTURE);
      fs.mkdirSync(OUT, { recursive: true });
      await page.screenshot({ path: path.join(OUT, `${name}-${tier}.png`) });

      assert.deepStrictEqual(errors, [], `${name}/${tier}: errors on the page`);
      assert.ok(picture.colours >= 25 && picture.drawn >= 3, `${name}/${tier}: the canvas is blank or flat (${JSON.stringify(picture)})`);
      assert.strictEqual(state.tier, tier);
      if (tier === 'full') {
        assert.ok(state.env && state.shadows, `${name}/full: environment light or shadows are off (${JSON.stringify(state)})`);
        result.dof = state.dof;
        result.dofFellBack = state.lensBroken;
        result.merged = `${draw.pieces} pieces → ${draw.merged} draw calls`;
      } else {
        // Middle = the low tier's renderer plus environment light; low has neither.
        assert.strictEqual(state.env, tier === 'mid', `${name}/${tier}: environment light should be ${tier === 'mid' ? 'on' : 'off'}`);
        assert.strictEqual(state.shadows, false, `${name}/${tier}: no shadow maps below the full tier`);
        assert.strictEqual(state.dof, 'css strips', `${name}/${tier}: tiers below full use the CSS blur`);
      }
      if (tier === 'full') {
        // The art camera, borrowed for the gap between races: the visitor's
        // sound switch stays theirs, Art Mode can take the camera over and
        // give it back, a click is not a drag, and a drag takes it back.
        const il = await page.evaluate(() => {
          const A = window.marbleAPI, art = A.art, o = {};
          const sound0 = A.getSettings().sound;
          A.setCamera('overview'); // the view a drag turns
          const mouse = (type, x, y) => window.dispatchEvent(new MouseEvent(type, { clientX: x, clientY: y, button: 0, bubbles: true }));
          o.entered = art.enter({ sound: 'natural' }, { interlude: true }) === true && art.active() && art.interlude() === true;
          o.soundKept = A.getSettings().sound === sound0;
          art.enter({ sound: 'natural' }); // Art Mode takes it over, with its own sound
          o.artMode = art.active() && art.interlude() === false && A.getSettings().sound === true;
          art.enter({ sound: 'natural' }, { interlude: true }); // …and hands it back
          o.handedBack = art.interlude() === true && A.getSettings().sound === sound0;
          mouse('mousedown', 300, 300); mouse('mouseup', 300, 300);
          o.clickKeeps = art.interlude() === true;
          const yaw = camYaw;
          mouse('mousedown', 300, 300); mouse('mousemove', 340, 302); mouse('mousemove', 380, 304);
          o.dragTakes = art.active() === false && camYaw !== yaw;
          mouse('mouseup', 380, 304);
          o.soundAfter = A.getSettings().sound === sound0;
          o.camera = A.getCamera();
          return o;
        });
        assert.deepStrictEqual(il, { entered: true, soundKept: true, artMode: true, handedBack: true, clickKeeps: true, dragTakes: true, soundAfter: true, camera: 'overview' }, `${name}/full: the between-race art camera`);
        assert.deepStrictEqual(errors, [], `${name}/full: errors after the between-race camera`);
      }
      result[tier] = picture;
      if (warnings.length) notes.push(`${tier}: console errors (not fatal): ${[...new Set(warnings)].slice(0, 3).join(' | ')}`);
      await ctx.close();
    }
  } finally {
    await browser.close();
  }
  result.notes = notes;
  return result;
}

(async () => {
  const want = process.argv.slice(2).filter((a) => LAUNCH[a]);
  const engines = want.length ? want : ['chromium', 'firefox', 'webkit'];
  console.log(`browser engine tests — ${engines.join(', ')}\n`);
  const pw = loadPlaywright();
  const server = await serve();
  const base = `http://127.0.0.1:${server.address().port}`;
  let failed = 0;
  let ran = 0;
  for (const name of engines) {
    try {
      const r = await runEngine(pw, name, base);
      if (!r) continue;
      ran++;
      console.log(`  ✅ ${name} ${r.version}: draws at full, middle and low quality — ${r.gl}, three r${r.three}, ${r.merged}, depth of field: ${r.dof}`);
      console.log(`       picture full ${JSON.stringify(r.full)}  middle ${JSON.stringify(r.mid)}  low ${JSON.stringify(r.low)}`);
      for (const n of r.notes) console.log('       ' + n);
      if (r.dofFellBack) {
        // By design the page carries on with the CSS blur — worth knowing, not a failure.
        console.log(`       ⚠ ${name} could not use the in-renderer depth of field and fell back to CSS strips`);
        if (process.env.GITHUB_ACTIONS) console.log(`::warning title=${name}::depth of field fell back to the CSS strips in ${name} ${r.version}`);
      }
    } catch (e) {
      failed++;
      console.error(`  ❌ ${name}: ${(e && e.message) || e}`);
      if (process.env.GITHUB_ACTIONS) console.log(`::error title=${name}::${String((e && e.message) || e).split('\n')[0]}`);
    }
  }
  server.close();
  if (failed) {
    console.error(`\n${failed} engine(s) FAILED`);
    process.exit(1);
  }
  console.log(`\n${ran} engine(s) passed`);
})().catch((e) => {
  console.error('FAILED:', e && e.stack);
  process.exit(1);
});
