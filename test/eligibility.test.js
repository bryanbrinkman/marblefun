'use strict';

// Who is still in the tournament — the shared rule (public/eligibility.js) —
// checked against Tournament #906 as the live site recorded it, against the
// bracket's own code (src/tournament.js advance()), and through whole
// tournaments run by the real scheduler over a real database.
//
// #906 is the tournament where the picker said "11 still competing" during
// Semifinal 4 when nine were: every semifinal's runner-up was faster than the
// one before, so each should have put the last one out at once.

const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const E = require('../public/eligibility.js');
const UI = require('../public/ui-model.js');
const CM = require('../public/celebration-model.js');
const { Tournament, COLOR_SLOTS } = require('../src/tournament');
const { Scheduler } = require('../src/scheduler');
const { DB } = require('../src/db');
const { deriveSeed, toMasterBuf, makeCommitment } = require('../src/seeds');
const FX = require('./fixtures/tournament-906.json');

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

// ---- Tournament #906, replayed through the real bracket code ----------------
// The seed the server revealed redraws every round exactly as it was; the
// recorded results are then applied one race at a time, in the order run.
function replay906() {
  const T = new Tournament(toMasterBuf(FX.masterSeedHex), FX.tournamentId);
  const recorded = (key) => FX.races.find((r) => r.key === key);
  const apply = (race) => {
    const rec = recorded(race.key);
    assert.deepStrictEqual(race.roster.map((s) => s.marbleId).sort(), rec.results.map((x) => x.marbleId).sort(), `${race.key}: the redrawn lineup is the recorded one`);
    T.applyResult(race, rec.results.map((x) => ({ slot: race.roster.find((s) => s.marbleId === x.marbleId).slot, marbleId: x.marbleId, marbleName: x.marbleName, lane: x.lane, color: x.color, timeSec: x.timeSec })));
  };
  return { T, apply };
}
const state = (T) => E.compute({ marbles: T.marbles, rounds: T.rounds, champion: T.champion });
const serverStandings = (T) => Scheduler.prototype.standings.call({ t: T });
const aliveIds = (list) => list.filter((m) => m.status === 'alive').map((m) => m.id).sort((a, b) => a - b);
const entry = (list, id) => list.find((m) => m.id === id);

(async () => {
  console.log('eligibility tests (Tournament #906)\n');

  await check('#906: remaining counts are 20 after qualifying, then 17, 13, 9, 5 after each semifinal', () => {
    const { T, apply } = replay906();
    assert.strictEqual(state(T).remaining, 100);
    T.rounds[0].races.forEach((race, i) => {
      apply(race);
      assert.strictEqual(state(T).remaining, 100 - 4 * (i + 1), `after qualifier ${i + 1}`);
    });
    assert.strictEqual(state(T).remaining, 20, 'after qualifying');
    const semis = T.advance();
    assert.strictEqual(state(T).remaining, 20, 'the semifinal draw changes nobody');
    const want = [17, 13, 9, 5];
    semis.races.forEach((race, i) => {
      apply(race);
      const s = state(T);
      assert.strictEqual(s.remaining, want[i], `after semifinal ${i + 1}`);
      // …and the server's own standings (what it broadcasts) are the same list.
      assert.deepStrictEqual(serverStandings(T), s.list);
      assert.strictEqual(UI.remainingLine({ standings: s.list, champion: null, activeRound: 'semis' }), `${want[i]} marbles remaining`);
    });
    T.advance();
    assert.strictEqual(state(T).remaining, 5, 'the final is drawn: the same five');
  });

  await check('#906: during Semifinal 4 nine are still competing — not eleven', () => {
    const { T, apply } = replay906();
    T.rounds[0].races.forEach(apply);
    const semis = T.advance();
    semis.races.slice(0, 3).forEach(apply);
    const s = state(T);
    assert.strictEqual(s.remaining, 9);
    const racing = semis.races[3].roster.map((x) => x.marbleId);
    // five on the track, three semifinal winners, and ONE runner-up: the fastest
    assert.deepStrictEqual(aliveIds(s.list), [...racing, 68, 86, 49, 25].sort((a, b) => a - b));
    assert.strictEqual(entry(s.list, 24).status, 'eliminated', 'Blocky (SF1 runner-up, 112.42 s) was beaten in SF2');
    assert.strictEqual(entry(s.list, 17).status, 'eliminated', 'Cowboy (SF2 runner-up, 110.28 s) was beaten in SF3');
    assert.strictEqual(entry(s.list, 25).stage, 'wildcard-leader', 'Thrillr (SF3 runner-up, 110.19 s) holds the place');
  });

  await check('#906: each faster runner-up displaces the last wildcard leader at once', () => {
    const { T, apply } = replay906();
    T.rounds[0].races.forEach(apply);
    const semis = T.advance();
    const leaders = [24, 17, 25]; // Blocky → Cowboy → Thrillr, then Batty takes it
    const times = [112.42, 110.28, 110.19];
    for (let i = 0; i < 3; i++) {
      apply(semis.races[i]);
      const s = state(T);
      assert.strictEqual(s.wildcard.leaderId, leaders[i]);
      assert.strictEqual(s.wildcard.semisToRun, 3 - i);
      assert.strictEqual(s.wildcard.decided, false);
      const lead = entry(s.list, leaders[i]);
      assert.deepStrictEqual([lead.status, lead.stage, Number(lead.timeSec.toFixed(2))], ['alive', 'wildcard-leader', times[i]]);
      for (const prev of leaders.slice(0, i)) assert.deepStrictEqual([entry(s.list, prev).status, entry(s.list, prev).stage], ['eliminated', 'eliminated'], `#${prev} is out as soon as #${leaders[i]} is faster`);
      assert.strictEqual(s.list.filter((m) => m.stage === 'wildcard-leader').length, 1, 'only one runner-up is ever in line');
    }
    apply(semis.races[3]);
    const s = state(T);
    assert.strictEqual(s.wildcard.leaderId, 7, 'Batty, 91.75 s');
    assert.strictEqual(s.wildcard.decided, true);
    assert.deepStrictEqual([entry(s.list, 7).stage, entry(s.list, 7).via], ['finalist', 'wildcard'], 'all four semifinals in: the fastest runner-up is through');
    assert.strictEqual(entry(s.list, 25).status, 'eliminated');
    assert.strictEqual(s.list.filter((m) => m.stage === 'wildcard-leader').length, 0);
    // The bracket's own draw agrees: same wildcard, same five.
    const fin = T.advance();
    assert.strictEqual(fin.wildcard, 7);
    assert.deepStrictEqual(aliveIds(s.list), fin.races[0].roster.map((x) => x.marbleId).sort((a, b) => a - b));
    assert.deepStrictEqual(aliveIds(state(T).list), aliveIds(s.list), 'drawing the final changes nobody');
  });

  await check('#906: the final crowns Batty — one champion, everyone else out', () => {
    const { T, apply } = replay906();
    T.rounds[0].races.forEach(apply);
    T.advance().races.forEach(apply);
    const fin = T.advance();
    apply(fin.races[0]);
    // the result is in but the title is not declared yet: the winner is champion already
    const early = state(T);
    assert.strictEqual(early.championId, 7);
    assert.strictEqual(entry(early.list, 7).status, 'champion');
    assert.strictEqual(early.remaining, 1);
    T.advance();
    assert.strictEqual(T.champion, FX.champion.id);
    const s = state(T);
    assert.deepStrictEqual(s.list.filter((m) => m.status !== 'eliminated').map((m) => [m.id, m.status]), [[7, 'champion']]);
    assert.deepStrictEqual(serverStandings(T), s.list);
    assert.strictEqual(UI.remainingLine({ standings: s.list, champion: { id: 7 }, activeRound: 'champion' }), 'Champion crowned');
  });

  // ---- the rule itself: ties, non-finishers, partial results ---------------------
  const M = Array.from({ length: 20 }, (_, i) => ({ id: i + 1, name: 'M' + (i + 1) }));
  // Four semifinals of five: marbles 1-5, 6-10, 11-15, 16-20. `res` gives each
  // run semifinal's finishing order as [id, timeSec] pairs.
  function semisBracket(res, { finalRoster = null } = {}) {
    const races = [0, 1, 2, 3].map((i) => ({
      key: 'semis:' + i,
      roundKey: 'semis',
      indexInRound: i,
      roster: [1, 2, 3, 4, 5].map((n) => ({ marbleId: i * 5 + n })),
      result: res[i] ? res[i].map(([marbleId, timeSec], k) => ({ rank: k + 1, marbleId, marbleName: 'M' + marbleId, timeSec })) : null,
    }));
    const rounds = [{ key: 'semis', races }];
    if (finalRoster) rounds.push({ key: 'final', races: [{ key: 'final:0', roundKey: 'final', indexInRound: 0, roster: finalRoster.map((marbleId) => ({ marbleId })), result: null }] });
    return rounds;
  }
  const order = (i, times) => times.map((t, k) => [i * 5 + k + 1, t]);

  await check('ties: an equal time does not displace — the earlier semifinal keeps the wildcard, as advance() rules', () => {
    const rounds = semisBracket([order(0, [50, 60, 70, 80, 90]), order(1, [51, 60, 71, 81, 91]), null, null]);
    const s = E.compute({ marbles: M, rounds });
    assert.strictEqual(s.wildcard.leaderId, 2, 'semifinal 1 runner-up (60 s) keeps it against an equal 60 s');
    assert.strictEqual(entry(s.list, 7).status, 'eliminated');
    assert.strictEqual(s.remaining, 13);
  });

  await check('a runner-up that did not finish leads only until anyone finishes; two non-finishers: the earlier', () => {
    let s = E.compute({ marbles: M, rounds: semisBracket([order(0, [50, null, null, null, null]), null, null, null]) });
    assert.deepStrictEqual([s.wildcard.leaderId, s.wildcard.timeSec], [2, null]);
    assert.strictEqual(entry(s.list, 2).stage, 'wildcard-leader');
    assert.strictEqual(E.statusLabel(entry(s.list, 2)).text, 'Wildcard leader · did not finish');
    s = E.compute({ marbles: M, rounds: semisBracket([order(0, [50, null, null, null, null]), order(1, [50, null, null, null, null]), null, null]) });
    assert.strictEqual(s.wildcard.leaderId, 2, 'neither finished: the first stays');
    s = E.compute({ marbles: M, rounds: semisBracket([order(0, [50, null, null, null, null]), order(1, [50, 99, null, null, null]), null, null]) });
    assert.strictEqual(s.wildcard.leaderId, 7, 'any finishing time beats a non-finisher');
    assert.strictEqual(entry(s.list, 2).status, 'eliminated');
  });

  await check('incomplete results: semifinals that land out of order, or with no runner-up row, are read as they stand', () => {
    // only semifinals 2 and 4 are known on this screen
    let s = E.compute({ marbles: M, rounds: semisBracket([null, order(1, [50, 61, 70, 80, 90]), null, order(3, [50, 60, 70, 80, 90])]) });
    assert.strictEqual(s.wildcard.leaderId, 17);
    assert.strictEqual(s.wildcard.semisToRun, 2);
    assert.strictEqual(s.remaining, 10 + 2 + 1);
    assert.strictEqual(entry(s.list, 17).stage, 'wildcard-leader', 'two semifinals still to run: a leader, not yet a finalist');
    // a result with a single row has a winner and nobody to offer the wildcard
    s = E.compute({ marbles: M, rounds: semisBracket([[[1, 50]], null, null, null]) });
    assert.strictEqual(s.wildcard.leaderId, null);
    assert.strictEqual(entry(s.list, 1).stage, 'finalist');
    assert.strictEqual(s.remaining, 15 + 1);
    // nothing at all
    assert.deepStrictEqual(E.compute({ marbles: [], rounds: [] }).list, []);
    assert.strictEqual(E.compute().remaining, 0);
  });

  await check('the final drawn before the last semifinal reaches this screen: its five are left racing, everyone else settles', () => {
    const res = [order(0, [50, 60, 70, 80, 90]), order(1, [50, 58, 70, 80, 90]), order(2, [50, 59, 70, 80, 90]), null];
    // the server already ran semifinal 4 (16 won, 17 was the fastest runner-up) and drew the final
    const s = E.compute({ marbles: M, rounds: semisBracket(res, { finalRoster: [1, 6, 11, 16, 17] }) });
    assert.strictEqual(entry(s.list, 7).status, 'eliminated', 'the leader this screen knew of is not in the drawn final');
    assert.deepStrictEqual(aliveIds(s.list), [1, 6, 11, 16, 17, 18, 19, 20], 'finalists, plus the semifinal whose result has not landed here');
    const done = E.compute({ marbles: M, rounds: semisBracket([...res.slice(0, 3), order(3, [50, 57, 70, 80, 90])], { finalRoster: [1, 6, 11, 16, 17] }) });
    assert.deepStrictEqual(aliveIds(done.list), [1, 6, 11, 16, 17]);
    assert.deepStrictEqual([entry(done.list, 17).stage, entry(done.list, 17).via], ['finalist', 'wildcard']);
    assert.strictEqual(entry(done.list, 16).via, 'win');
  });

  // ---- the labels ----------------------------------------------------------------
  await check('labels: the eight statuses, with the wildcard leader\'s time', () => {
    const { T, apply } = replay906();
    let s = state(T);
    assert.strictEqual(E.statusLabel(entry(s.list, 65)).text, 'Awaiting qualifier');
    assert.strictEqual(E.statusLabel(entry(s.list, 65), { racingNow: true }).text, 'Racing now');
    assert.strictEqual(E.statusLabel(entry(s.list, 65), { upNext: true }).text, 'Up next');
    T.rounds[0].races.forEach(apply);
    const semis = T.advance();
    s = state(T);
    assert.strictEqual(E.statusLabel(entry(s.list, 65)).text, 'Qualified for semifinals');
    assert.strictEqual(E.statusLabel(entry(s.list, 1)).text, 'Eliminated');
    assert.strictEqual(E.statusLabel(entry(s.list, 1), { racingNow: true }).text, 'Eliminated', 'an eliminated marble is never "racing"');
    apply(semis.races[0]);
    s = state(T);
    assert.strictEqual(E.statusLabel(entry(s.list, 68)).text, 'Through to final', 'a semifinal winner is not a "semifinalist"');
    assert.deepStrictEqual(E.statusLabel(entry(s.list, 24)), { key: 'wildcard-leader', label: 'Wildcard leader', detail: '112.42 s', text: 'Wildcard leader · 112.42 s' });
    semis.races.slice(1).forEach(apply);
    s = state(T);
    assert.strictEqual(E.statusLabel(entry(s.list, 7)).text, 'Through to final');
    assert.strictEqual(E.statusLabel(entry(s.list, 24)).text, 'Eliminated');
    const fin = T.advance();
    assert.strictEqual(E.statusLabel(entry(state(T).list, 65), { upNext: true }).text, 'Up next');
    apply(fin.races[0]);
    T.advance();
    s = state(T);
    assert.strictEqual(E.statusLabel(entry(s.list, 7)).text, 'Champion');
    assert.strictEqual(E.statusLabel(entry(s.list, 65)).text, 'Eliminated');
    const all = new Set(Object.values(E.LABELS));
    for (const want of ['Racing now', 'Up next', 'Awaiting qualifier', 'Qualified for semifinals', 'Wildcard leader', 'Through to final', 'Eliminated', 'Champion']) assert.ok(all.has(want), want);
    assert.deepStrictEqual(E.statusLabel(null), { key: '', label: '', detail: '', text: '' });
  });

  await check('bracket rows: what each result did, by the same rule', () => {
    const { T, apply } = replay906();
    T.rounds[0].races.forEach(apply);
    const semis = T.advance();
    apply(semis.races[0]);
    const tag = (race, rank) => E.resultTag(race, race.result[rank - 1], state(T));
    assert.strictEqual(tag(T.rounds[0].races[0], 1).label, 'Qualified');
    assert.strictEqual(tag(T.rounds[0].races[0], 2).label, 'Eliminated');
    assert.strictEqual(tag(semis.races[0], 1).label, 'Through to final');
    assert.deepStrictEqual(tag(semis.races[0], 2), { key: 'wildcard-leader', label: 'Wildcard leader', detail: '112.42 s' });
    assert.strictEqual(tag(semis.races[0], 3).key, 'out');
    apply(semis.races[1]);
    assert.strictEqual(tag(semis.races[0], 2).label, 'Eliminated', 'Semifinal 1\'s runner-up row changes the moment Semifinal 2 beats it');
    assert.strictEqual(tag(semis.races[1], 2).key, 'wildcard-leader');
    apply(semis.races[2]);
    apply(semis.races[3]);
    assert.deepStrictEqual(tag(semis.races[3], 2), { key: 'wildcard', label: 'Through to final', detail: 'wildcard' });
    const fin = T.advance();
    assert.strictEqual(tag(semis.races[3], 2).key, 'wildcard', 'still so once the final is drawn');
    assert.strictEqual(tag(semis.races[2], 2).key, 'out');
    apply(fin.races[0]);
    assert.strictEqual(tag(fin.races[0], 1).label, 'Champion');
    assert.strictEqual(tag(fin.races[0], 2).label, 'Eliminated');
  });

  await check('favorite marble status through #906: leader, displaced, wildcard, champion', () => {
    const { T, apply } = replay906();
    T.rounds[0].races.forEach(apply);
    const semis = T.advance();
    // What the viewer's statusFor() passes for a marble between races.
    const card = (id) => {
      const s = state(T);
      const st = entry(s.list, id);
      let last = null;
      for (const round of T.rounds) for (const race of round.races) {
        const row = race.result && race.result.find((r) => r.marbleId === id);
        if (row) last = { roundKey: race.roundKey, rank: row.rank, label: race.roundKey === 'final' ? 'The Final' : race.roundKey === 'semis' ? `Semifinal ${race.indexInRound + 1}` : `Qualifier ${race.indexInRound + 1}`, dnf: row.timeSec == null };
      }
      const inRound = (key) => T.rounds.some((r) => r.key === key && r.races.some((x) => x.roster.some((q) => q.marbleId === id)));
      return UI.yourMarbleStatus({
        standing: st.status, stage: st.stage,
        wildcard: st.stage === 'wildcard-leader' || st.via === 'wildcard' ? { timeSec: st.timeSec, semisToRun: s.wildcard.semisToRun } : null,
        racingNow: false, upNext: false, scheduled: null, current: null, next: null, lastResult: last, drawnIn: { semis: inRound('semis'), final: inRound('final') },
      });
    };
    assert.strictEqual(card(24).tag, 'Qualified for semifinals');
    apply(semis.races[0]);
    assert.deepStrictEqual(card(24), { key: 'wildcard', tag: 'Wildcard leader', line: '2nd in Semifinal 1 · fastest runner-up so far (112.42 s) · 3 semifinals to run' });
    assert.deepStrictEqual(card(68), { key: 'finalist', tag: 'Through to final', line: 'Won Semifinal 1 · through to the final' });
    apply(semis.races[1]);
    assert.deepStrictEqual(card(24), { key: 'out', tag: 'Eliminated', line: '2nd in Semifinal 1 · missed the wildcard · back next tournament' });
    apply(semis.races[2]);
    apply(semis.races[3]);
    assert.deepStrictEqual(card(7), { key: 'finalist', tag: 'Through to final', line: 'Fastest runner-up of the semifinals (91.75 s) · takes the wildcard' });
    assert.strictEqual(card(65).tag, 'Through to final', 'Sargent won Semifinal 4');
    const fin = T.advance();
    assert.strictEqual(card(7).line, 'Races in the Final');
    apply(fin.races[0]);
    T.advance();
    assert.deepStrictEqual(card(7), { key: 'champion', tag: 'Champion', line: 'Tournament champion' });
    assert.strictEqual(card(65).tag, 'Eliminated');
  });

  await check('celebration cards read the same leader: "beaten" there is "eliminated" here', () => {
    assert.strictEqual(CM.wildcardRace, E.wildcardRace, 'one function, not a copy');
    const { T, apply } = replay906();
    T.rounds[0].races.forEach(apply);
    const semis = T.advance();
    const sv = () => semis.races.map((q) => ({ index: q.indexInRound, result: q.result || null }));
    apply(semis.races[0]);
    assert.strictEqual(CM.wildcardStatus(24, sv(), null).state, 'leading');
    apply(semis.races[1]);
    assert.strictEqual(CM.wildcardStatus(24, sv(), null).state, 'beaten');
    assert.strictEqual(entry(state(T).list, 24).status, 'eliminated');
    assert.strictEqual(CM.wildcardStatus(17, sv(), null).state, 'leading');
    assert.strictEqual(entry(state(T).list, 17).stage, 'wildcard-leader');
  });

  // ---- any tournament: the rule agrees with the bracket that decides it ---------
  await check('200 random tournaments (ties and non-finishers included): the leader is the wildcard advance() draws', () => {
    for (let seed = 1; seed <= 200; seed++) {
      const T = new Tournament(toMasterBuf(seed), seed);
      let n = 0;
      const rnd = () => deriveSeed(seed, ++n) / 0xffffffff;
      const run = (race) => {
        const rows = race.roster.map((s) => ({ slot: s.slot, marbleId: s.marbleId, marbleName: s.marbleName, lane: s.lane, color: s.color, timeSec: rnd() < 0.12 ? null : 30 + Math.floor(rnd() * 6) })); // few distinct times: ties are common
        rows.sort((a, b) => (a.timeSec == null ? Infinity : a.timeSec) - (b.timeSec == null ? Infinity : b.timeSec));
        T.applyResult(race, rows);
      };
      T.rounds[0].races.forEach(run);
      const semis = T.advance();
      const want = [17, 13, 9, 5];
      semis.races.forEach((race, i) => {
        run(race);
        const s = state(T);
        assert.strictEqual(s.remaining, want[i], `seed ${seed}: after semifinal ${i + 1}`);
        assert.strictEqual(s.list.filter((m) => m.stage === 'wildcard-leader').length, i < 3 ? 1 : 0);
      });
      const before = state(T);
      const fin = T.advance();
      assert.strictEqual(before.wildcard.leaderId, fin.wildcard, `seed ${seed}: same wildcard as the bracket`);
      assert.deepStrictEqual(aliveIds(before.list), fin.races[0].roster.map((x) => x.marbleId).sort((a, b) => a - b), `seed ${seed}: the five still in are the five drawn`);
      run(fin.races[0]);
      T.advance();
      const end = state(T);
      assert.strictEqual(end.remaining, 1);
      assert.strictEqual(entry(end.list, T.champion).status, 'champion');
    }
  });

  // ---- through the real scheduler: restarts, resets, career records -------------
  function mockSimulator() {
    return {
      async simulate(raceSeed) {
        const order = COLOR_SLOTS.map((c, i) => ({ lane: c.name, color: c.color, h: deriveSeed(raceSeed, i) }))
          .sort((a, b) => a.h - b.h)
          .map((x, idx) => ({ lane: x.lane, color: x.color, timeSec: 30 + idx + (x.h % 1000) / 1000 }));
        return { trackSeed: 0, raceSeed, complete: true, order };
      },
      async close() {},
    };
  }
  const FAST = { announceLeadMs: 4, interRaceGapMs: 1, watchOverrideMs: 4, intermissionMs: 1, verbose: false, beaconSource: 'none' };
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'marble-elig-'));
  let fileNo = 0;
  // A scheduler over `file`: fresh, or resumed from the unfinished tournament
  // in it — the way src/server.js boots. `onMsg` sees every broadcast.
  function boot(file, { stopWhen = null, onMsg = null, forceNew = false } = {}) {
    const db = new DB(file);
    const messages = [];
    let scheduler = null;
    let resolveStopped, resolveDone;
    const stopped = new Promise((r) => (resolveStopped = r));
    const done = new Promise((r) => (resolveDone = r));
    const broadcast = (msg) => {
      messages.push(msg);
      if (onMsg) onMsg(msg, db, scheduler);
      if (stopWhen && scheduler && !scheduler.stopped && stopWhen(msg, scheduler)) {
        scheduler.stop();
        db.close();
        resolveStopped();
      }
    };
    const row = forceNew ? null : db.unfinishedTournaments()[0];
    let masterBuf, commitment, tournamentId, rows = null;
    if (row) {
      tournamentId = row.id;
      masterBuf = toMasterBuf(row.master_seed_hex);
      commitment = { commit: row.commit_hash, salt: row.commit_salt };
      rows = db.getRaces(row.id);
    } else {
      masterBuf = toMasterBuf(9060 + fileNo++);
      commitment = makeCommitment(masterBuf);
      tournamentId = db.createTournament({ masterSeed: masterBuf.readUInt32BE(0) >>> 0, masterSeedHex: masterBuf.toString('hex'), commit: commitment.commit, commitSalt: commitment.salt, createdAt: Date.now() });
    }
    const tournament = new Tournament(masterBuf, tournamentId);
    scheduler = new Scheduler({ tournament, db, simulator: mockSimulator(), tournamentId, broadcast, config: { ...FAST, commit: commitment, onTournamentComplete: () => resolveDone() } });
    if (rows) scheduler.restore(rows);
    scheduler.start();
    return { db, scheduler, tournament, tournamentId, messages, stopped, done, resumed: !!row };
  }
  const aliveOf = (standings) => standings.filter((m) => m.status === 'alive').length;
  const careersOf = (db) => new Map(db.marbleCareers().map((c) => [c.id, c]));

  await check('a live tournament: every broadcast result carries the right count, and the records already include it', async () => {
    const file = path.join(tmp, 'live.db');
    const counts = [];
    const wrong = [];
    let checked = 0;
    let before = new Map();
    const a = boot(file, {
      onMsg: (msg, db) => {
        if (msg.type !== 'race_result') return;
        counts.push(aliveOf(msg.standings));
        // Lifetime records are read from the stored results: by the time a
        // result is announced they already count it — once.
        const now = careersOf(db);
        for (const row of msg.result) {
          const was = before.get(row.marbleId) || { races: 0, wins: 0, podiums: 0 };
          const is = now.get(row.marbleId) || {};
          const want = { races: was.races + 1, wins: was.wins + (row.rank === 1 ? 1 : 0), podiums: was.podiums + (row.rank <= 3 ? 1 : 0) };
          checked++;
          // (collected, not thrown: this runs inside the scheduler's own broadcast)
          if (is.races !== want.races || is.wins !== want.wins || is.podiums !== want.podiums) wrong.push(`${msg.raceKey} #${row.marbleId}: ${JSON.stringify(is)} — wanted ${JSON.stringify(want)}`);
        }
        before = now;
      },
    });
    await a.done;
    assert.deepStrictEqual(wrong, [], 'each result adds exactly one race (and one win / podium where earned)');
    assert.strictEqual(checked, 125, 'all 25 races × 5 marbles were checked');
    const want = [];
    for (let i = 1; i <= 20; i++) want.push(100 - 4 * i);
    want.push(17, 13, 9, 5, 0); // …and after the final only the champion is left
    assert.deepStrictEqual(counts, want);
    const end = a.scheduler.snapshot();
    assert.strictEqual(E.remainingCount(end.standings), 1);
    assert.strictEqual(end.standings.find((m) => m.status === 'champion').id, a.tournament.champion);
    assert.strictEqual(careersOf(a.db).get(a.tournament.champion).titles, 1, 'one title, counted once');
    a.scheduler.stop();
    a.db.close();
  });

  await check('a repeated result (a retry, a reconnect, the same event twice) never counts twice', async () => {
    const file = path.join(tmp, 'repeat.db');
    const a = boot(file, { stopWhen: (m) => m.type === 'race_result' && m.raceKey === 'heats:3' });
    await a.stopped;
    const db = new DB(file);
    const first = db.marbleCareers();
    const races = db.getRaces(a.tournamentId).filter((r) => r.result && r.result.length);
    assert.strictEqual(races.length, 4);
    for (let again = 0; again < 3; again++) {
      for (const r of races) {
        db.saveResult(r.id, r.result.map((x) => ({ slot: x.slot, marbleId: x.marble_id, marbleName: x.marble_name, lane: x.lane, color: x.color, timeSec: x.time_sec })), r.revealed_at);
      }
    }
    assert.deepStrictEqual(db.marbleCareers(), first, 'wins, podiums and races entered are unchanged');
    const winner = races[0].result[0].marble_id;
    assert.deepStrictEqual({ ...first.find((c) => c.id === winner) }, { id: winner, races: 1, wins: 1, podiums: 1, titles: 0 });
    // The win percentage every screen shows comes from those same two numbers.
    assert.strictEqual(UI.careerStats(first.find((c) => c.id === winner)).winPct, 100);
    db.close();
  });

  await check('restart in the middle of the semifinals: the resumed server reports the same field, leader included', async () => {
    const file = path.join(tmp, 'restart.db');
    let atStop = null;
    const a = boot(file, { stopWhen: (m) => { if (m.type === 'race_result' && m.raceKey === 'semis:1') { atStop = m.standings; return true; } return false; } });
    await a.stopped;
    assert.strictEqual(aliveOf(atStop), 13);
    const leaderBefore = atStop.find((m) => m.stage === 'wildcard-leader');
    assert.ok(leaderBefore && leaderBefore.timeSec > 0, 'a wildcard leader with its time');

    const counts = [];
    const b = boot(file, { onMsg: (m) => { if (m.type === 'race_result') counts.push([m.raceKey, aliveOf(m.standings)]); } });
    assert.ok(b.resumed);
    const snap = b.messages[0];
    assert.strictEqual(snap.type, 'snapshot');
    assert.deepStrictEqual(snap.standings, atStop, 'rebuilt from the stored results: identical standings');
    assert.strictEqual(E.remainingCount(snap.standings), 13);
    // A screen that reconnects works its own standings out of the snapshot's bracket: the same again.
    assert.deepStrictEqual(E.standings({ marbles: snap.marbles, rounds: snap.rounds, champion: null }), snap.standings);
    await b.done;
    assert.deepStrictEqual(counts, [['semis:2', 9], ['semis:3', 5], ['final:0', 0]]);
    b.scheduler.stop();

    // The next tournament (a reset): all 100 back in, nothing carried over.
    const c = boot(file, { forceNew: true, stopWhen: (m) => m.type === 'race_result' });
    await c.stopped;
    assert.notStrictEqual(c.tournamentId, b.tournamentId);
    const fresh = c.messages.find((m) => m.type === 'snapshot');
    assert.strictEqual(E.remainingCount(fresh.standings), 100);
    assert.ok(fresh.standings.every((m) => m.status === 'alive' && m.stage === 'awaiting-qualifier'));
    assert.strictEqual(aliveOf(c.messages.find((m) => m.type === 'race_result').standings), 96);
    b.db.close();
  });

  fs.rmSync(tmp, { recursive: true, force: true });
  console.log(`\n${passed} passed`);
})();
