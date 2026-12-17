'use strict';

// =========================================================
// Headless simulator — runs the REAL game deterministically
// =========================================================
// Loads the actual marble_run.html in a headless Chromium (Playwright) and
// drives window.marbleAPI. Because the server computes results from the exact
// same code the viewer replays, the recorded result is guaranteed to match
// what every client sees on screen.
//
// One browser + page is reused for the whole tournament. Each race builds its
// own course (via setCourse for the race's trackSeed) and then calls
// simulateRace(raceSeed), which fast-forwards the physics with no rendering.

// Playwright is installed globally in this environment; fall back to the
// well-known global path if a local require can't resolve it.
function loadPlaywright() {
  try {
    return require('playwright');
  } catch {
    return require('/opt/node22/lib/node_modules/playwright');
  }
}

// Close a browser, and if it does not go quietly within ten seconds, kill
// its process so no memory is left behind.
async function killBrowser(browser) {
  let closed = false;
  try {
    await Promise.race([browser.close().then(() => { closed = true; }, () => {}), new Promise((r) => setTimeout(r, 10000))]);
  } catch {}
  if (!closed) {
    try {
      const proc = browser.process && browser.process();
      if (proc && !proc.killed) proc.kill('SIGKILL');
    } catch {}
  }
}

// `physicsOnly` (default on) tells the page to skip everything visual: the
// course is just its path and the physics, not ~9,000 meshes. Same results —
// the replay test races identical seeds both ways — at a fraction of the
// memory and with no idle frame loop. Pass false to build the full scene.
// `stallStack` (default on) keeps a debugger session attached to the page so
// that, if it ever stops answering, diagnose() can pause it and read the
// JavaScript call stack — where it is stuck. The session has to exist before
// the page hangs (a busy page cannot accept a new one) and costs nothing
// while no breakpoint is set.
async function createSimulator({ url, trackSeed, courseGen = 1, headless = true, readyTimeoutMs = 30000, physicsOnly = true, stallStack = true }) {
  const { chromium } = loadPlaywright();
  // --no-sandbox / --disable-dev-shm-usage are required to run Chromium as root
  // in a container with a tiny /dev/shm (else it won't start). No WebGL flags
  // needed: the sim is pure physics and the game falls back to a no-op renderer
  // when WebGL is unavailable (see the WebGLRenderer try/catch in marble_run.html).
  const browser = await chromium.launch({
    headless,
    args: ['--no-sandbox', '--disable-dev-shm-usage'],
  });
  const page = await browser.newPage();

  // Recent page output, for diagnosing a failed start or a stall. Bounded:
  // this process runs for weeks.
  const consoleErrors = [];
  const consoleLog = [];
  const keep = (list, item, max) => {
    list.push(item);
    if (list.length > max) list.splice(0, list.length - max);
  };
  let crashed = false;
  page.on('crash', () => {
    crashed = true;
    console.error('[sim] the page crashed');
  });
  page.on('pageerror', (e) => {
    keep(consoleErrors, e.message, 50);
    console.error('[sim/page error]', e.message);
  });
  page.on('console', (m) => keep(consoleLog, m.type() + ': ' + m.text().slice(0, 300), 200));
  page.on('requestfailed', (r) =>
    console.error('[sim/req failed]', r.url(), r.failure() && r.failure().errorText)
  );

  // Force the no-WebGL, physics-only path. Playwright's Chromium enables
  // software WebGL (SwiftShader) by default, which "works" but renders the
  // whole 3D scene on the CPU — on a small VM the course build took minutes
  // and the kernel OOM-killed Chromium. Refusing WebGL contexts makes the game
  // fall back to its no-op renderer: pure physics, identical results, seconds.
  if (physicsOnly) await page.addInitScript(() => { window.__simOnly = true; });
  await page.addInitScript(() => {
    const orig = HTMLCanvasElement.prototype.getContext;
    HTMLCanvasElement.prototype.getContext = function (type, ...rest) {
      if (/webgl/i.test(String(type))) return null;
      return orig.call(this, type, ...rest);
    };
  });

  let cdp = null;
  const scriptFiles = new Map(); // scriptId → file name
  if (stallStack) {
    try {
      cdp = await page.context().newCDPSession(page);
      // Which file each script is (call frames only carry the script's id).
      cdp.on('Debugger.scriptParsed', (ev) => {
        if (ev.url && scriptFiles.size < 500) scriptFiles.set(ev.scriptId, String(ev.url).split('/').pop().split('?')[0]);
      });
      await cdp.send('Debugger.enable');
    } catch (e) {
      cdp = null; // not fatal: a stall report just won't have a stack
    }
  }

  await page.goto(url, { waitUntil: 'domcontentloaded' });
  try {
    // Poll on a timer, not on animation frames: a headless tab busy in a long
    // synchronous build may not paint, and the API is defined by script long
    // before the first frame.
    await page.waitForFunction(
      () => window.marbleAPI && typeof window.marbleAPI.simulateRace === 'function',
      { timeout: readyTimeoutMs, polling: 250 }
    );
  } catch (err) {
    // Dump what the page actually did so a headless failure is diagnosable from
    // the server logs instead of a bare TimeoutError.
    // The page may be wedged in long-running script, which would hang
    // page.evaluate (and with it the whole fallback path) — bound the probe.
    const probe = await Promise.race([
      page
        .evaluate(() => ({
          marbleAPI: typeof window.marbleAPI,
          simulateRace: window.marbleAPI ? typeof window.marbleAPI.simulateRace : 'n/a',
          THREE: typeof window.THREE,
          headlessNoGL: !!window.__headlessNoGL,
          readyState: document.readyState,
        }))
        .catch((e) => ({ probeError: e.message })),
      new Promise((resolve) => setTimeout(() => resolve({ probeError: 'probe timed out (page busy)' }), 5000)),
    ]);
    console.error('[sim] marbleAPI never became ready. probe:', JSON.stringify(probe));
    console.error('[sim] page errors:', JSON.stringify(consoleErrors));
    console.error('[sim] last page console:', JSON.stringify(consoleLog.slice(-15)));
    // Never leave the browser behind: a failed start used to leak a whole
    // Chromium (hundreds of MB) per attempt, so each retry had less memory
    // than the last and the machine starved. Close it, kill it if it won't.
    await killBrowser(browser);
    throw new Error(`simulator page not ready after ${readyTimeoutMs} ms: ${(err && err.message) || err}`);
  }

  // A course is (trackSeed, courseGen): the generation says which version of
  // the course generator built it, so a race recorded under an older
  // generation replays on exactly the course it ran on. Records from before
  // generations existed are generation 1 — the default whenever a caller
  // doesn't say.
  const normGen = (g) => (g == null || !Number.isFinite(Number(g)) ? 1 : Math.max(1, Math.round(Number(g))));

  // Every call into the page is bounded. A wedged renderer (a Chromium tab
  // that stopped answering, a script stuck in a loop) used to leave
  // page.evaluate pending forever — and the scheduler awaiting it, so the
  // tournament froze without a line in the log. A timeout rejects instead,
  // and marks this simulator as wedged so the host replaces it.
  let wedged = null; // the error that wedged it, if any
  let pending = null; // the call in flight: { what, at }
  const calls = []; // the last few finished calls: { what, ms, ok }
  const bounded = (promise, ms, what) =>
    new Promise((resolve, reject) => {
      const mine = { what, at: Date.now() };
      pending = mine;
      const settle = (ok) => {
        keep(calls, { what, ms: Date.now() - mine.at, ok }, 12);
        if (pending === mine) pending = null;
      };
      const h = setTimeout(() => {
        wedged = new Error(`${what} timed out after ${ms} ms (simulator page not responding)`);
        keep(calls, { what, ms, ok: false, timedOut: true }, 12);
        reject(wedged); // `pending` stays: the page is still in that call
      }, ms);
      promise.then(
        (v) => { clearTimeout(h); settle(true); resolve(v); },
        (e) => { clearTimeout(h); settle(false); reject(e); }
      );
    });
  const within = (promise, ms, fallback) => Promise.race([promise, new Promise((r) => setTimeout(() => r(fallback), ms))]);
  const COURSE_MS = 90000; // a course build
  const RACE_MS = 180000; // a full headless race (maxSimSeconds of physics, fast-forwarded)

  // Build the shared course once.
  let currentTrack = trackSeed >>> 0;
  let currentGen = normGen(courseGen);
  try {
    await bounded(page.evaluate(([t, g]) => window.marbleAPI.newCourse(t, g), [currentTrack, currentGen]), COURSE_MS, 'first course build');
  } catch (err) {
    await killBrowser(browser);
    throw err;
  }

  const sameCourse = (t, g) => t === undefined || ((t >>> 0) === currentTrack && normGen(g) === currentGen);

  return {
    consoleErrors,

    // Rebuild the course for a different track seed (each race has its own).
    async setCourse(t, gen) {
      currentTrack = t >>> 0;
      currentGen = normGen(gen);
      await bounded(page.evaluate(([tt, g]) => window.marbleAPI.newCourse(tt, g), [currentTrack, currentGen]), COURSE_MS, `course build (${currentTrack})`);
    },

    // True once a call has timed out: the page can't be trusted to answer
    // again, so the host should close() this one and create a fresh simulator.
    isWedged() {
      return !!wedged;
    },

    // Facts about a candidate course without racing it — cheap (a course
    // build, no physics). `finishClear` is false when the finish line / podium
    // would sit inside a block column; hosts skip such seeds.
    async courseInfo(forTrackSeed, courseGen) {
      if (!sameCourse(forTrackSeed, courseGen)) await this.setCourse(forTrackSeed, courseGen);
      const info = await bounded(page.evaluate(() => (window.marbleAPI.courseInfo ? window.marbleAPI.courseInfo() : null)), COURSE_MS, 'courseInfo');
      return { trackSeed: currentTrack, courseGen: currentGen, finishClear: !(info && info.finishClear === false), splitMerge: info ? info.splitMerge || null : null };
    },

    // Run one race headlessly. Returns:
    //   { trackSeed, courseGen, raceSeed, complete, order: [{ lane, color, timeSec }, ...] }
    // where `order` is rank 1..5 and `lane` is the color-lane name
    // (RED/BLUE/GREEN/YELLOW/CREAM) the game assigns.
    async simulate(raceSeed, { forTrackSeed, courseGen } = {}) {
      if (!sameCourse(forTrackSeed, courseGen)) await this.setCourse(forTrackSeed, courseGen);
      const res = await bounded(page.evaluate((r) => window.marbleAPI.simulateRace(r), raceSeed >>> 0), RACE_MS, `race ${raceSeed >>> 0}`);
      return {
        trackSeed: res.trackSeed >>> 0,
        courseGen: currentGen,
        raceSeed: res.raceSeed >>> 0,
        complete: res.complete,
        // Older game builds don't report it — treat as clear.
        finishClear: res.finishClear !== false,
        order: res.results.map((x) => ({
          lane: x.name, // RED/BLUE/GREEN/YELLOW/CREAM
          color: x.color,
          timeSec: x.timeSec,
        })),
      };
    },

    // What this simulator was doing, for the record of a stall. TERMINAL:
    // call it only on a simulator that is about to be closed — reading the
    // stack means pausing the page. Never throws; every step is bounded.
    //   pending      the call in flight and how long it has been running
    //   recentCalls  the calls before it, with their durations
    //   responsive   whether the page still answers a trivial call
    //   stack        if it does not: the JavaScript call stack it is stuck in
    //   heapMb       if it does: its JavaScript heap
    async diagnose() {
      const now = Date.now();
      const out = {
        wedged: wedged ? wedged.message : null,
        pending: pending ? { what: pending.what, forMs: now - pending.at } : null,
        recentCalls: calls.slice(-8),
        course: { trackSeed: currentTrack, courseGen: currentGen },
        browserConnected: false,
        pageClosed: true,
        pageCrashed: crashed,
        responsive: false,
        stack: null,
        heapMb: null,
        pageErrors: consoleErrors.slice(-5),
        pageConsole: consoleLog.slice(-12),
      };
      try {
        out.browserConnected = browser.isConnected();
        out.pageClosed = page.isClosed();
        if (!out.browserConnected || out.pageClosed || crashed) return out;
        const probe = await within(
          page.evaluate(() => ({ heap: performance.memory ? performance.memory.usedJSHeapSize : null })).catch(() => null),
          1500,
          null
        );
        if (probe) {
          out.responsive = true;
          out.heapMb = probe.heap == null ? null : Math.round(probe.heap / 1048576);
          return out;
        }
        if (!cdp) return out;
        // The page is busy and not answering: pause it where it stands.
        const paused = new Promise((resolve) => cdp.once('Debugger.paused', resolve));
        cdp.send('Debugger.pause').catch(() => {});
        const ev = await within(paused, 3000, null);
        if (ev && Array.isArray(ev.callFrames)) {
          out.stack = ev.callFrames.slice(0, 30).map((f) => {
            const file = scriptFiles.get(f.location.scriptId) || String(f.url || '').split('/').pop().split('?')[0] || '(evaluated)';
            return `${f.functionName || '(anonymous)'} @ ${file}:${f.location.lineNumber + 1}:${f.location.columnNumber + 1}`;
          });
          await within(cdp.send('Debugger.resume').catch(() => {}), 1500, null);
        } else {
          out.stack = ['(the page did not pause: it is not running JavaScript — blocked inside the browser, or its process is gone)'];
        }
      } catch (e) {
        out.error = (e && e.message) || String(e);
      }
      return out;
    },

    // A fresh page in the same browser for side jobs (e.g. rendering marble
    // thumbnails). Unlike the sim page it has ordinary canvas/WebGL access.
    async openPage() {
      return browser.newPage();
    },

    async close() {
      // A wedged browser may not close politely; don't let that hang, and
      // don't leave its processes behind holding memory — kill them.
      await killBrowser(browser);
    },
  };
}

module.exports = { createSimulator };
