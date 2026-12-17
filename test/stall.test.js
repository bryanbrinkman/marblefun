'use strict';

// What a stalled simulator can say for itself (simulator.diagnose), against
// real headless Chromium: a page that answers reports its heap; a page stuck
// in a loop is paused and its call stack read. Uses a tiny stand-in page
// that hangs on request, since the real game has (so far) never been caught
// hanging on demand. Run with the replay regression: `npm run test:replay`.

const assert = require('node:assert');
const path = require('node:path');
const { createSimulator } = require('../src/simulator');
const { createWatchdog } = require('../src/watchdog');

const STUCK = 'file://' + path.join(__dirname, 'fixtures', 'stuck.html');
const GAME = 'file://' + path.join(__dirname, '..', 'public', 'marble_run.html');

let passed = 0;
async function check(name, fn) {
  await fn();
  console.log('  ✅ ' + name);
  passed++;
}

(async () => {
  console.log('stall evidence tests\n');

  await check('a healthy simulator: responsive, heap size, the calls it made, no stack', async () => {
    const sim = await createSimulator({ url: GAME, trackSeed: 42, courseGen: 2 });
    try {
      await sim.simulate(5, { forTrackSeed: 42, courseGen: 2 });
      const d = await sim.diagnose();
      assert.strictEqual(d.responsive, true);
      assert.strictEqual(d.stack, null);
      assert.strictEqual(d.pending, null);
      assert.ok(d.heapMb > 0, 'heap reported');
      assert.deepStrictEqual(d.recentCalls.map((c) => [c.what, c.ok]), [['first course build', true], ['race 5', true]]);
      assert.deepStrictEqual(d.course, { trackSeed: 42, courseGen: 2 });
      // Being diagnosed (no pause needed) leaves it usable.
      const again = await sim.simulate(5, { forTrackSeed: 42, courseGen: 2 });
      assert.ok(again.order.length > 0);
    } finally {
      await sim.close();
    }
  });

  await check('a simulator stuck in a loop: the pending call and the stack it is stuck in', async () => {
    const sim = await createSimulator({ url: STUCK, trackSeed: 1 });
    try {
      assert.strictEqual((await sim.simulate(7)).order[0].lane, 'RED');
      sim.simulate(666).catch(() => {}); // hangs
      await new Promise((r) => setTimeout(r, 700));
      const t0 = Date.now();
      const d = await sim.diagnose();
      assert.ok(Date.now() - t0 < 6000, 'diagnosis is bounded');
      assert.strictEqual(d.responsive, false);
      assert.strictEqual(d.pending.what, 'race 666');
      assert.ok(d.pending.forMs >= 600);
      assert.ok(Array.isArray(d.stack) && d.stack.length >= 3, 'a stack was read');
      assert.match(d.stack[0], /^spin @ stuck\.html:\d+:\d+$/);
      assert.match(d.stack[1], /^stepPhysics @ stuck\.html/);
      assert.match(d.stack[2], /^simulateRace @ stuck\.html/);
      assert.deepStrictEqual(d.recentCalls.map((c) => c.what), ['first course build', 'race 7']);
    } finally {
      await sim.close();
    }
  });

  await check('without the debugger session a stuck page still yields the pending call, just no stack', async () => {
    const sim = await createSimulator({ url: STUCK, trackSeed: 1, stallStack: false });
    try {
      sim.simulate(666).catch(() => {});
      await new Promise((r) => setTimeout(r, 400));
      const d = await sim.diagnose();
      assert.strictEqual(d.responsive, false);
      assert.strictEqual(d.pending.what, 'race 666');
      assert.strictEqual(d.stack, null);
    } finally {
      await sim.close();
    }
  });

  await check('the watchdog hands the evidence to the host before replacing a stalled simulator', async () => {
    const sim = await createSimulator({ url: STUCK, trackSeed: 1 });
    sim.simulate(666).catch(() => {});
    await new Promise((r) => setTimeout(r, 400));
    let current = sim;
    const records = [];
    const sched = { stopped: false, status: () => ({ phase: 'running', raceKey: 'heats:3', sinceProgressMs: 700000, paused: false, complete: false }), setSimulator() {}, recover() {} };
    const wd = createWatchdog({
      stallMs: 600000,
      getSimulator: () => current,
      setSimulator: (s) => { current = s; },
      getScheduler: () => sched,
      launch: async () => ({ isWedged: () => false, async close() {} }),
      onStall: (r) => records.push(r),
      log: () => {},
    });
    await wd.tick();
    assert.strictEqual(records.length, 1);
    const r = records[0];
    assert.match(r.why, /no tournament progress for 700 s \(phase running, race heats:3\)/);
    assert.strictEqual(r.outcome, 'replaced');
    assert.strictEqual(r.scheduler.raceKey, 'heats:3');
    assert.strictEqual(r.simulator.pending.what, 'race 666');
    assert.match(r.simulator.stack[0], /^spin @ stuck\.html/);
  });

  console.log(`\n${passed} passed`);
})().catch((e) => {
  console.error('\nFAILED:', e && e.stack);
  process.exit(1);
});
