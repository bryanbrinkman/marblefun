'use strict';

// A restart (deploy, crash) must not throw the running tournament away:
// scheduler.restore() picks it back up from the database. Run here with a
// mock simulator and a real on-disk SQLite file, "killing" a scheduler at
// chosen moments and starting a new one over the same file.

const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { Tournament, COLOR_SLOTS } = require('../src/tournament');
const { Scheduler } = require('../src/scheduler');
const { DB } = require('../src/db');
const { deriveSeed, toMasterBuf, makeCommitment, raceSeedFor } = require('../src/seeds');

let passed = 0;
async function check(name, fn) {
  try {
    await fn();
    console.log('  ✅ ' + name);
    passed++;
  } catch (e) {
    console.error('  ❌ ' + name + '\n     ', e && e.stack);
    process.exitCode = 1;
  }
}

function mockSimulator() {
  return {
    calls: [],
    async simulate(raceSeed, opts) {
      this.calls.push({ raceSeed, ...opts });
      const order = COLOR_SLOTS.map((c, i) => ({ lane: c.name, color: c.color, h: deriveSeed(raceSeed, i) }))
        .sort((a, b) => a.h - b.h)
        .map((x, idx) => ({ lane: x.lane, color: x.color, timeSec: 30 + idx + (x.h % 1000) / 1000 }));
      return { trackSeed: 0, raceSeed, complete: true, order };
    },
    async close() {},
  };
}

const FAST = { announceLeadMs: 4, interRaceGapMs: 1, watchOverrideMs: 4, intermissionMs: 1, verbose: false, beaconSource: 'none' };
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'marble-resume-'));
let fileNo = 0;
const newDbFile = () => path.join(tmp, `t${fileNo++}.db`);

// A scheduler over `file`: fresh (creates the tournament row) or resumed from
// the newest unfinished tournament, the way src/server.js boots.
function boot(file, { stopWhen = null, config = {} } = {}) {
  const db = new DB(file);
  const sim = mockSimulator();
  const messages = [];
  let scheduler = null;
  let resolveStopped;
  const stopped = new Promise((r) => (resolveStopped = r));
  let resolveDone;
  const done = new Promise((r) => (resolveDone = r));
  const broadcast = (msg) => {
    messages.push(msg);
    if (stopWhen && scheduler && !scheduler.stopped && stopWhen(msg, scheduler)) {
      scheduler.stop(); // the process dies here: nothing after this is written
      db.close();
      resolveStopped();
    }
  };
  const row = db.unfinishedTournaments()[0];
  let masterBuf, commitment, tournamentId, rows = null;
  if (row) {
    tournamentId = row.id;
    masterBuf = toMasterBuf(row.master_seed_hex);
    commitment = { commit: row.commit_hash, salt: row.commit_salt };
    rows = db.getRaces(row.id);
  } else {
    masterBuf = toMasterBuf(4242 + fileNo);
    commitment = makeCommitment(masterBuf);
    tournamentId = db.createTournament({ masterSeed: masterBuf.readUInt32BE(0) >>> 0, masterSeedHex: masterBuf.toString('hex'), commit: commitment.commit, commitSalt: commitment.salt, createdAt: Date.now() });
  }
  const tournament = new Tournament(masterBuf, tournamentId);
  scheduler = new Scheduler({ tournament, db, simulator: sim, tournamentId, broadcast, config: { ...FAST, commit: commitment, onTournamentComplete: () => resolveDone(), ...config } });
  const restored = rows ? scheduler.restore(rows) : null;
  scheduler.start();
  return { db, sim, scheduler, tournament, tournamentId, messages, restored, stopped, done, resumed: !!row };
}

const resultsOf = (db, tid) => db.getRaces(tid).map((r) => `${r.race_key}|${r.track_seed}|${r.race_seed}|${r.result.map((x) => x.marble_id + '@' + x.time_sec).join(',')}`);

(async () => {
  console.log('tournament resume tests\n');

  await check('stopped between races: the same tournament carries on and finishes', async () => {
    const file = newDbFile();
    const a = boot(file, { stopWhen: (m) => m.type === 'race_result' && m.raceKey === 'heats:6' });
    await a.stopped;
    const before = new DB(file);
    const saved = resultsOf(before, a.tournamentId).slice(0, 7);
    before.close();

    const b = boot(file);
    assert.ok(b.resumed, 'the unfinished tournament was found');
    assert.strictEqual(b.tournamentId, a.tournamentId, 'same tournament id');
    assert.deepStrictEqual(b.restored, { done: 7, inFlight: null, total: 20 });
    assert.strictEqual(b.scheduler.commit, a.scheduler.commit, 'same fairness commitment');
    const snap = b.messages[0];
    assert.strictEqual(snap.type, 'snapshot');
    assert.strictEqual(snap.rounds[0].races.filter((r) => r.result).length, 7, 'the snapshot shows the seven finished heats');
    await b.done;
    assert.ok(b.tournament.isComplete());
    const all = resultsOf(b.db, b.tournamentId);
    assert.strictEqual(all.length, 25);
    assert.deepStrictEqual(all.slice(0, 7), saved, 'finished races were not touched');
    assert.ok(b.sim.calls.every((c) => !saved.some((s) => s.split('|')[2] === String(c.raceSeed))), 'no finished race was run again');
    const row = b.db.getTournament(b.tournamentId);
    assert.strictEqual(row.status, 'complete');
    assert.strictEqual(row.champion_marble_id, b.tournament.champion);
    assert.strictEqual(b.db.statsSummary().tournaments, 1, 'no second tournament was created');
    // The reveal still matches the commitment published before the restart.
    const done = b.messages.find((m) => m.type === 'tournament_complete');
    assert.strictEqual(makeCommitment(toMasterBuf(done.masterSeedHex), done.commitSalt).commit, a.scheduler.commit);
    b.scheduler.stop();
    b.db.close();
  });

  await check('stopped mid-race: that race keeps its published seed and is not announced again', async () => {
    const file = newDbFile();
    const a = boot(file, { stopWhen: (m) => m.type === 'race_start' && m.raceKey === 'heats:3' });
    await a.stopped;
    const started = a.messages.find((m) => m.type === 'race_start' && m.raceKey === 'heats:3');

    const b = boot(file);
    assert.deepStrictEqual(b.restored, { done: 3, inFlight: 'heats:3', total: 20 });
    const snap = b.messages[0];
    assert.deepStrictEqual(snap.current && { raceKey: snap.current.raceKey, phase: snap.current.phase }, { raceKey: 'heats:3', phase: 'running' });
    const view = snap.rounds[0].races[3];
    assert.strictEqual(view.status, 'running');
    assert.strictEqual(view.raceSeed, started.raceSeed);
    assert.strictEqual(view.publicContribution, started.publicContribution);
    await b.done;
    assert.ok(!b.messages.some((m) => m.type === 'race_announced' && m.race.key === 'heats:3'), 'the race was not announced a second time');
    const res = b.messages.find((m) => m.type === 'race_result' && m.raceKey === 'heats:3');
    assert.strictEqual(res.raceSeed, started.raceSeed, 'revealed with the seed published at its gate');
    assert.strictEqual(res.raceSeed, raceSeedFor(b.tournament.masterSeedBuf, b.tournamentId, 'heats:3', started.publicContribution));
    b.scheduler.stop();
    b.db.close();
  });

  await check('stopped during a countdown: the announced race goes back to pending and is announced afresh', async () => {
    const file = newDbFile();
    const a = boot(file, { stopWhen: (m) => m.type === 'race_announced' && m.race.key === 'heats:2' });
    await a.stopped;
    const b = boot(file);
    assert.deepStrictEqual(b.restored, { done: 2, inFlight: null, total: 20 });
    assert.strictEqual(b.messages[0].rounds[0].races[2].status, 'pending');
    await b.done;
    assert.strictEqual(b.messages.filter((m) => m.type === 'race_announced' && m.race.key === 'heats:2').length, 1);
    assert.strictEqual(resultsOf(b.db, b.tournamentId).length, 25);
    b.scheduler.stop();
    b.db.close();
  });

  await check('stopped right after a round ended, before the next was drawn or after: both resume', async () => {
    // (a) the last heat's result is saved but the semifinals were never written
    const f1 = newDbFile();
    const a = boot(f1, { stopWhen: (m) => m.type === 'race_result' && m.raceKey === 'heats:19' });
    await a.stopped;
    const b = boot(f1);
    assert.deepStrictEqual(b.restored, { done: 20, inFlight: null, total: 24 }, 'the semifinals are re-drawn from the heat winners');
    await b.done;
    assert.strictEqual(resultsOf(b.db, b.tournamentId).length, 25);
    b.scheduler.stop();
    b.db.close();
    // (b) the final was run but the champion never recorded
    const f2 = newDbFile();
    const c = boot(f2, { stopWhen: (m) => m.type === 'race_result' && m.raceKey === 'final:0' });
    await c.stopped;
    const d = boot(f2);
    assert.deepStrictEqual(d.restored, { done: 25, inFlight: null, total: 25 });
    await d.done;
    assert.strictEqual(d.db.getTournament(d.tournamentId).status, 'complete');
    assert.ok(d.messages.some((m) => m.type === 'tournament_complete'));
    assert.strictEqual(d.sim.calls.length, 0, 'nothing left to run');
    d.scheduler.stop();
    d.db.close();
  });

  await check('a record this build would not have produced is refused, and nothing is written', async () => {
    const file = newDbFile();
    const a = boot(file, { stopWhen: (m) => m.type === 'race_result' && m.raceKey === 'heats:4' });
    await a.stopped;
    const db = new DB(file);
    const rows = db.getRaces(a.tournamentId);
    const before = JSON.stringify(rows);
    const make = () => new Scheduler({ tournament: new Tournament(a.tournament.masterSeedBuf, a.tournamentId), db, simulator: mockSimulator(), tournamentId: a.tournamentId, config: FAST });

    // a line-up that isn't the one the seed draws
    const swapped = JSON.parse(before);
    [swapped[9].roster[0].marble_id, swapped[9].roster[1].marble_id] = [swapped[9].roster[1].marble_id, swapped[9].roster[0].marble_id];
    assert.throws(() => make().restore(swapped), /line-up of heats:9/);
    // races from a round that can't exist yet
    const extra = JSON.parse(before);
    extra.push({ ...extra[0], id: 9999, race_key: 'semis:0', round_key: 'semis' });
    assert.throws(() => make().restore(extra), /semis:0/);
    assert.strictEqual(JSON.stringify(db.getRaces(a.tournamentId)), before, 'the database is untouched');

    // a "running" race whose seed doesn't follow from its public contribution
    // was never really started: it is put back to pending, not trusted
    const forged = JSON.parse(before);
    Object.assign(forged[5], { status: 'running', started_at: 123, public_contribution: 'ab'.repeat(32), race_seed: 7 });
    const s = make();
    assert.deepStrictEqual(s.restore(forged), { done: 5, inFlight: null, total: 20 });
    assert.strictEqual(s.t.allRaces()[5].status, 'pending');
    db.close();
  });

  await check('abandonStale spares the tournament being carried on', async () => {
    const db = new DB(newDbFile());
    const mk = () => db.createTournament({ masterSeed: 1, masterSeedHex: 'aa'.repeat(32), commit: 'c', commitSalt: 's', createdAt: 1 });
    const [t1, t2, t3] = [mk(), mk(), mk()];
    assert.deepStrictEqual(db.unfinishedTournaments().map((t) => t.id), [t3, t2, t1], 'newest first');
    assert.strictEqual(db.abandonStale(5, t3), 2);
    assert.deepStrictEqual([t1, t2, t3].map((id) => db.getTournament(id).status), ['abandoned', 'abandoned', 'running']);
    assert.strictEqual(db.abandonStale(6), 1);
    db.close();
  });

  fs.rmSync(tmp, { recursive: true, force: true });
  if (process.exitCode) return console.error('\nFAILED');
  console.log(`\n${passed} passed`);
})();
