'use strict';

// The stall watchdog (src/watchdog.js) with fakes: no browser, no timers.

const assert = require('node:assert');
const { createWatchdog } = require('../src/watchdog');

let passed = 0;
async function check(name, fn) {
  await fn();
  console.log('  ✅ ' + name);
  passed++;
}

function harness({ launchOk = true, stallMs = 1000 } = {}) {
  let clock = 1_000_000;
  const logs = [];
  const exits = [];
  let sim = { closed: 0, wedged: false, isWedged() { return this.wedged; }, async close() { this.closed++; } };
  const sched = { stopped: false, st: { phase: 'running', raceKey: 'heats:3', sinceProgressMs: 0, paused: false, complete: false }, sims: [], recovered: 0,
    status() { return this.st; }, setSimulator(s) { this.sims.push(s); }, recover() { this.recovered++; } };
  let launches = 0;
  let ok = launchOk;
  const wd = createWatchdog({
    stallMs, launchBackoffMs: 5000, maxLaunchFailures: 2, closeTimeoutMs: 50,
    now: () => clock,
    log: (...a) => logs.push(a.join(' ')),
    exit: (code) => exits.push(code),
    getSimulator: () => sim, setSimulator: (s) => { sim = s; }, getScheduler: () => sched,
    launch: async () => { launches++; if (!ok) throw new Error('browserType.launch: Timeout 180000ms exceeded.\nCall log: ...'); return { fresh: true, closed: 0, isWedged: () => false, async close() { this.closed++; } }; },
  });
  return { wd, logs, exits, sched, get sim() { return sim; }, set sim(v) { sim = v; }, advance: (ms) => { clock += ms; }, launches: () => launches, setLaunchOk: (v) => { ok = v; } };
}

(async () => {
  console.log('watchdog tests\n');

  await check('a healthy, moving pipeline is left alone', async () => {
    const h = harness();
    assert.strictEqual(await h.wd.tick(), null);
    assert.strictEqual(h.launches(), 0);
  });

  await check('a wedged simulator is replaced at once and the scheduler recovered in place', async () => {
    const h = harness();
    const old = h.sim;
    old.wedged = true;
    const why = await h.wd.tick();
    assert.strictEqual(why, 'simulator call timed out');
    assert.strictEqual(old.closed, 1, 'the old browser was closed');
    assert.ok(h.sim && h.sim.fresh, 'a fresh simulator is in place');
    assert.deepStrictEqual(h.sched.sims, [h.sim]);
    assert.strictEqual(h.sched.recovered, 1);
    assert.strictEqual(h.wd.state.relaunches, 1);
  });

  await check('no progress past the stall limit triggers a relaunch; paused or finished tournaments do not', async () => {
    const h = harness({ stallMs: 1000 });
    h.sched.st.sinceProgressMs = 1500;
    assert.match(await h.wd.tick(), /no tournament progress for 2 s \(phase running, race heats:3\)/);
    h.sched.st.sinceProgressMs = 99999;
    h.sched.st.paused = true;
    assert.strictEqual(await h.wd.tick(), null, 'paused: nothing to do');
    h.sched.st.paused = false;
    h.sched.st.complete = true;
    assert.strictEqual(await h.wd.tick(), null, 'complete: nothing to do');
  });

  await check('a failed launch backs off, and a second failure in a row exits the process for a clean restart', async () => {
    const h = harness({ launchOk: false });
    h.sim.wedged = true;
    await h.wd.tick();
    assert.strictEqual(h.launches(), 1);
    assert.strictEqual(h.sim, null, 'no simulator until a launch works');
    assert.strictEqual(h.wd.state.launchFailures, 1);
    assert.deepStrictEqual(h.exits, [], 'one failure: keep going');
    // Inside the back-off window nothing is tried, however bad things look.
    await h.wd.tick();
    assert.strictEqual(h.launches(), 1, 'no launch during back-off');
    h.advance(5001);
    await h.wd.tick();
    assert.strictEqual(h.launches(), 2);
    assert.deepStrictEqual(h.exits, [1], 'second failure in a row: exit(1)');
    assert.ok(h.logs.some((l) => /giving up on this process/.test(l)));
  });

  await check('a launch that works after a failure resets the failure count', async () => {
    const h = harness({ launchOk: false });
    h.sim.wedged = true;
    await h.wd.tick();
    assert.strictEqual(h.wd.state.launchFailures, 1);
    // Now launches work again.
    h.setLaunchOk(true);
    h.advance(5001);
    await h.wd.tick();
    assert.strictEqual(h.wd.state.launchFailures, 0);
    assert.deepStrictEqual(h.exits, []);
  });

  await check('a tick while a relaunch is in flight is a no-op', async () => {
    const h = harness();
    h.sim.wedged = true;
    const p = h.wd.tick();
    assert.strictEqual(await h.wd.tick(), null);
    await p;
    assert.strictEqual(h.launches(), 1);
  });

  await check('with no scheduler yet (the boot launch failed), a successful launch calls onReady instead of recover', async () => {
    const h = harness();
    h.sim = null;
    let sched = null;
    const ready = [];
    const wd = createWatchdog({
      stallMs: 1000, launchBackoffMs: 5000, maxLaunchFailures: 2, closeTimeoutMs: 50,
      now: () => 1, log: () => {}, exit: () => {},
      getSimulator: () => h.sim, setSimulator: (s) => { h.sim = s; }, getScheduler: () => sched,
      launch: async () => ({ fresh: true, isWedged: () => false, async close() {} }),
      onReady: (sim) => { ready.push(sim); sched = { stopped: false, status() { return { phase: 'idle', sinceProgressMs: 0 }; }, setSimulator() {}, recover() { throw new Error('must not recover a scheduler that does not exist'); } }; },
    });
    assert.strictEqual(await wd.tick(), 'no simulator');
    assert.strictEqual(ready.length, 1, 'onReady called once with the new simulator');
    assert.strictEqual(ready[0], h.sim);
    assert.strictEqual(await wd.tick(), null, 'now healthy: left alone');
  });

  await check('a stall is recorded with what the simulator was doing; the first launch of a process is not a stall', async () => {
    const records = [];
    const mk = (sim, launchOk = true) => {
      let cur = sim;
      const sched = { stopped: false, status: () => ({ phase: 'running', raceKey: 'semis:1', sinceProgressMs: 0, paused: false, complete: false }), setSimulator() {}, recover() {} };
      return createWatchdog({
        stallMs: 1000, launchBackoffMs: 5000, maxLaunchFailures: 5, closeTimeoutMs: 50, diagnoseTimeoutMs: 60,
        now: () => 42, log: () => {}, exit: () => {},
        getSimulator: () => cur, setSimulator: (s) => { cur = s; }, getScheduler: () => sched,
        launch: async () => { if (!launchOk) throw new Error('browserType.launch: Timeout\nCall log'); return { isWedged: () => false, async close() {} }; },
        onStall: (r) => records.push(r),
      });
    };
    // wedged, and it can say where
    await mk({ isWedged: () => true, async close() {}, async diagnose() { return { pending: { what: 'race 9', forMs: 180000 }, stack: ['stepPhysics @ marble_run.html:1:1'] }; } }).tick();
    assert.deepStrictEqual(records[0], { at: 42, why: 'simulator call timed out', scheduler: { phase: 'running', raceKey: 'semis:1', sinceProgressMs: 0, paused: false, complete: false }, simulator: { pending: { what: 'race 9', forMs: 180000 }, stack: ['stepPhysics @ marble_run.html:1:1'] }, outcome: 'replaced' });
    // a diagnosis that never answers, or throws, cannot hold the recovery up
    await mk({ isWedged: () => true, async close() {}, diagnose: () => new Promise(() => {}) }).tick();
    assert.match(records[1].simulator.error, /no answer within 60 ms/);
    assert.strictEqual(records[1].outcome, 'replaced');
    await mk({ isWedged: () => true, async close() {}, async diagnose() { throw new Error('boom'); } }).tick();
    assert.strictEqual(records[2].simulator.error, 'boom');
    // an older simulator without diagnose() is still recorded
    await mk({ isWedged: () => true, async close() {} }).tick();
    assert.strictEqual(records[3].simulator, null);
    // a replacement that fails to launch says so
    await mk({ isWedged: () => true, async close() {} }, false).tick();
    assert.strictEqual(records[4].outcome, 'launch failed (1 in a row): browserType.launch: Timeout');
    // the boot launch: nothing stalled, nothing recorded — unless it fails
    await mk(null).tick();
    assert.strictEqual(records.length, 5);
    await mk(null, false).tick();
    assert.strictEqual(records.length, 6);
    assert.strictEqual(records[5].why, 'no simulator');
  });

  await check('the stall log keeps the last few records on disk and survives a restart', async () => {
    const fs = require('node:fs'), os = require('node:os'), path = require('node:path');
    const { createStallLog } = require('../src/stalls');
    const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'marble-stalls-')), 'stalls.json');
    const lines = [];
    const a = createStallLog({ file, max: 3, context: () => ({ commit: 'abc123' }), log: (l) => lines.push(l) });
    assert.strictEqual(a.count(), 0);
    assert.strictEqual(a.brief(a.last()), null);
    for (let i = 1; i <= 4; i++)
      a.add({ at: Date.UTC(2026, 11, 17, 0, i), why: 'stall ' + i, scheduler: { phase: 'running', raceKey: 'heats:' + i }, simulator: { pending: { what: 'race ' + i, forMs: 9 }, responsive: false, stack: Array.from({ length: 12 }, (_, k) => 'f' + k), pageConsole: ['log: x'] }, outcome: 'replaced' });
    assert.strictEqual(a.count(), 3, 'only the newest three are kept');
    assert.strictEqual(lines.length, 4, 'each one is also logged');
    const b = createStallLog({ file, max: 3 }); // a new process
    assert.deepStrictEqual(b.list().map((e) => e.why), ['stall 2', 'stall 3', 'stall 4']);
    assert.deepStrictEqual(b.brief(b.last()), { at: '2026-12-17T00:04:00.000Z', why: 'stall 4', outcome: 'replaced', commit: 'abc123', race: 'heats:4 (running)', pending: { what: 'race 4', forMs: 9 }, responsive: false, stack: ['f0', 'f1', 'f2', 'f3', 'f4', 'f5', 'f6', 'f7'], error: null });
    fs.writeFileSync(file, '{not json');
    assert.strictEqual(createStallLog({ file }).count(), 0, 'an unreadable file starts empty instead of throwing');
    fs.rmSync(path.dirname(file), { recursive: true, force: true });
  });

  console.log(`\n${passed} checks passed`);
})().catch((e) => { console.error('  ❌', e.message); process.exit(1); });
