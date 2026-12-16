'use strict';

// Replay regression: re-run a fixed set of recorded races (seeds + expected
// results, captured from /api/history on the canonical server) through the
// REAL sim in headless Chromium and require the identical finishing order and
// identical finish times. This is the claim the /api docs make — the fixtures
// are the evidence, and CI runs this on every push. A second pass (parity)
// proves the server's physics-only mode races exactly like the full game.
//
// Re-record fixtures (only after an intentional physics change) with:
//   node test/replay.test.js --record http://localhost:8080
// which pulls the newest 12 completed races from that server's /api/history.

const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const { createSimulator } = require('../src/simulator');

const FIXTURE = path.join(__dirname, 'fixtures', 'races.json');
const GAME = 'file://' + path.join(__dirname, '..', 'public', 'marble_run.html');

async function record(base) {
  const res = await fetch(base.replace(/\/$/, '') + '/api/history?limit=12');
  const { races } = await res.json();
  const out = races
    .filter((r) => r.raceSeed && r.results && r.results.length)
    .map((r) => ({
      tournamentId: r.tournamentId,
      raceKey: r.raceKey,
      trackSeed: r.trackSeed,
      courseGen: r.courseGen || 1,
      raceSeed: r.raceSeed,
      results: r.results.map((x) => ({ rank: x.rank, lane: x.lane, timeSec: x.timeSec })),
    }));
  fs.mkdirSync(path.dirname(FIXTURE), { recursive: true });
  fs.writeFileSync(
    FIXTURE,
    JSON.stringify({ recordedAt: new Date().toISOString(), node: process.version, source: base, races: out }, null, 2) + '\n'
  );
  console.log(`recorded ${out.length} races to ${path.relative(process.cwd(), FIXTURE)}`);
}

async function replay() {
  const fx = JSON.parse(fs.readFileSync(FIXTURE, 'utf8'));
  console.log(`replay regression — ${fx.races.length} recorded races (recorded ${fx.recordedAt} on ${fx.node})\n`);
  const sim = await createSimulator({ url: GAME, trackSeed: fx.races[0].trackSeed });
  let passed = 0;
  let failed = 0;
  try {
    for (const r of fx.races) {
      // Races recorded before course generations existed are generation 1.
      const got = await sim.simulate(r.raceSeed, { forTrackSeed: r.trackSeed, courseGen: r.courseGen || 1 });
      const expectFinishers = r.results.filter((x) => x.timeSec != null);
      const gotOrder = got.order.map((o) => o.lane).join(',');
      const expOrder = expectFinishers.map((o) => o.lane).join(',');
      try {
        assert.strictEqual(gotOrder, expOrder, `order differs for ${r.raceKey}`);
        got.order.forEach((o, i) => {
          assert.strictEqual(o.timeSec, expectFinishers[i].timeSec, `time differs for ${r.raceKey} rank ${i + 1}: ${o.timeSec} vs ${expectFinishers[i].timeSec}`);
        });
        passed++;
        console.log(`  ✅ T${r.tournamentId} ${r.raceKey}  track=${r.trackSeed} race=${r.raceSeed}  ${gotOrder}`);
      } catch (e) {
        failed++;
        console.log(`  ❌ ${e.message}`);
      }
    }
  } finally {
    await sim.close();
  }
  console.log(`\n${passed} identical, ${failed} diverged`);
  if (failed) process.exitCode = 1;
}

// Physics-only parity. The server computes results with the page in
// physics-only mode (no scenery built — see SIM_ONLY in marble_run.html);
// viewers run the full game. Both must produce the same race, to the last
// digit of every finish time, or the result the server announces would not be
// the race people watch. Race a spread of seeds both ways and compare. A new
// track piece whose physics reads something from its mesh fails here until
// _cellCarriesPhysics() knows about it.
async function parity(count = 80) {
  console.log(`\nphysics-only parity — ${count} courses raced with and without scenery\n`);
  const mix = (n) => Math.imul(n ^ 0x9e3779b9, 0x85ebca6b) >>> 0;
  const lean = await createSimulator({ url: GAME, trackSeed: 1 });
  const full = await createSimulator({ url: GAME, trackSeed: 1, physicsOnly: false });
  let same = 0;
  let diff = 0;
  try {
    for (let i = 0; i < count; i++) {
      const gen = i % 4 === 3 ? 1 : 2; // mostly current courses, some first-generation
      const track = mix(i * 7919 + 11);
      const race = mix(i * 104729 + 3);
      const key = async (sim) => {
        const info = await sim.courseInfo(track, gen);
        const r = await sim.simulate(race, { forTrackSeed: track, courseGen: gen });
        return JSON.stringify({ finishClear: info.finishClear, split: !!info.splitMerge, complete: r.complete, order: r.order.map((o) => `${o.lane}:${o.timeSec}`) });
      };
      const [a, b] = [await key(lean), await key(full)];
      if (a === b) same++;
      else {
        diff++;
        if (diff <= 3) console.log(`  ❌ track=${track} gen=${gen} race=${race}\n     physics-only ${a}\n     full         ${b}`);
      }
    }
  } finally {
    await lean.close();
    await full.close();
  }
  console.log(`  ${diff ? '❌' : '✅'} ${same} identical, ${diff} diverged`);
  if (diff) process.exitCode = 1;
}

(async () => {
  const i = process.argv.indexOf('--record');
  if (i >= 0) await record(process.argv[i + 1] || 'http://localhost:8080');
  else {
    await replay();
    await parity();
  }
})().catch((e) => {
  console.error(e);
  process.exit(1);
});
