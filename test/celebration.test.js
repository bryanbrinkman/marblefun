'use strict';

// Unit tests for the celebration rules (public/celebration-model.js): which
// celebration a result earns, how much of it fits before the next race, what
// may be said about the wildcard, and what a late or returning screen plays.

const assert = require('node:assert');
const C = require('../public/celebration-model.js');
const { Tournament } = (() => {
  // The bracket itself, to check the wildcard rule against the real thing.
  const sandbox = { window: {} };
  require('node:vm').runInNewContext(require('node:fs').readFileSync(require('node:path').join(__dirname, '..', 'public', 'tournament-core.js'), 'utf8'), sandbox);
  return sandbox.window.TournamentCore;
})();

let passed = 0;
function check(name, fn) {
  fn();
  console.log('  ✅ ' + name);
  passed++;
}

console.log('celebration tests\n');

const semi = (index, rows) => ({ index, result: rows ? rows.map(([marbleId, timeSec], i) => ({ marbleId, marbleName: 'M' + marbleId, rank: i + 1, timeSec })) : null });

check('each round earns its own level', () => {
  assert.strictEqual(C.levelFor({ roundKey: 'heats' }), 1);
  assert.strictEqual(C.levelFor({ roundKey: 'semis' }), 2);
  assert.strictEqual(C.levelFor({ roundKey: 'final' }), 3);
  assert.strictEqual(C.levelFor(null), 0);
});

check('a result card runs its full length when the next start is unknown or far off', () => {
  const q = C.cardPlan({ level: 1 });
  assert.deepStrictEqual([q.show, q.durationMs, q.delayMs, q.shortened], [true, 3600, 1500, false]);
  assert.ok(q.durationMs >= 3000 && q.durationMs <= 4000, 'a qualifier card is 3–4 seconds');
  const s = C.cardPlan({ level: 2, budgetMs: 36000 });
  assert.ok(s.durationMs >= 5000 && s.durationMs <= 7000, 'a semifinal card is 5–7 seconds');
  assert.strictEqual(C.cardPlan({ level: 1, mine: true }).durationMs, 4200, 'a favorite gets a little longer');
  assert.strictEqual(C.cardPlan({ level: 2, mine: true }).durationMs, 7000);
});

check('a result card gives way to the schedule: shortened, then skipped — never late', () => {
  for (const level of [1, 2])
    for (let budget = 0; budget <= 12000; budget += 250) {
      const p = C.cardPlan({ level, budgetMs: budget });
      if (!p.show) continue;
      assert.ok(p.delayMs + p.durationMs <= budget - C.GATE_MARGIN_MS, `level ${level} with ${budget} ms: ends ${C.GATE_MARGIN_MS} ms before the gate`);
      assert.ok(p.durationMs >= C.CARD[level].minMs);
    }
  // 4 s to the gate: the pause goes first and the card is cut short.
  const tight = C.cardPlan({ level: 1, budgetMs: 4000 });
  assert.deepStrictEqual([tight.show, tight.delayMs, tight.durationMs, tight.shortened], [true, 300, 3000, true]);
  assert.deepStrictEqual(C.cardPlan({ level: 1, budgetMs: 2500 }), { show: false, reason: 'no-time' });
  assert.strictEqual(C.cardPlan({ level: 2, budgetMs: 4200 }).show, false, 'too little for a semifinal card');
  assert.strictEqual(C.cardPlan({ level: 3 }).show, false, 'the final has the ceremony instead');
  assert.strictEqual(C.cardPlan({ level: 1, reducedMotion: true }).motion, false);
  // A card with the favorite's own result on it stays to be read — if there is room.
  assert.strictEqual(C.cardPlan({ level: 1, wantMs: 9000 }).durationMs, 9000);
  assert.strictEqual(C.cardPlan({ level: 1, wantMs: 9000, budgetMs: 6000 }).durationMs, 5000);
});

check('wildcard: the fastest runner-up so far leads; a later one must be strictly faster', () => {
  const semis = [semi(0, [[1, 40], [2, 41.5]]), semi(1, [[3, 39], [4, 41.5]]), semi(2, null), semi(3, null)];
  const w = C.wildcardRace(semis);
  assert.strictEqual(w.leaderId, 2, 'a tie stays with the earlier semifinal');
  assert.strictEqual(w.remaining, 2);
  assert.strictEqual(C.wildcardStatus(2, semis, null).state, 'leading');
  assert.match(C.wildcardStatus(2, semis, null).line, /Fastest runner-up so far \(41\.50 s\).*2 semifinals to run/);
  const beaten = C.wildcardStatus(4, semis, null);
  assert.strictEqual(beaten.state, 'beaten');
  assert.match(beaten.line, /#02 M2 was the faster runner-up \(41\.50 s\)/);
  assert.strictEqual(C.wildcardStatus(1, semis, null).state, 'none', 'a winner is not in the wildcard race');
  assert.strictEqual(C.wildcardStatus(99, semis, null).state, 'none');
});

check('wildcard: never called before the final is drawn, even with all four semifinals run', () => {
  const semis = [semi(0, [[1, 40], [2, 41.5]]), semi(1, [[3, 39], [4, 43]]), semi(2, [[5, 38], [6, 40.9]]), semi(3, [[7, 42], [8, null]])];
  const p = C.wildcardStatus(6, semis, null);
  assert.strictEqual(p.state, 'pending');
  assert.match(p.line, /confirmed when the final is drawn/);
  assert.strictEqual(C.wildcardStatus(2, semis, null).state, 'beaten');
  assert.strictEqual(C.wildcardStatus(8, semis, null).state, 'beaten', 'a runner-up that did not finish is last in line');
  const open = C.finalists(semis, null);
  assert.deepStrictEqual(open.map((f) => f.marbleId), [1, 3, 5, 7, null], 'four winners are in; the fifth place has no name yet');
  assert.strictEqual(open[4].confirmed, false);
  // The drawn final names it.
  const roster = [5, 6, 1, 7, 3];
  assert.strictEqual(C.confirmedWildcard(semis, roster), 6);
  assert.strictEqual(C.wildcardStatus(6, semis, roster).state, 'confirmed');
  assert.strictEqual(C.wildcardStatus(2, semis, roster).state, 'missed');
  const done = C.finalists(semis, roster);
  assert.deepStrictEqual([done[4].marbleId, done[4].confirmed, done[4].kind], [6, true, 'wildcard']);
});

check('finalists fill in one semifinal at a time', () => {
  const semis = [semi(0, [[1, 40], [2, 41.5]]), semi(1, null), semi(2, null), semi(3, null)];
  const f = C.finalists(semis, null);
  assert.deepStrictEqual(f.map((x) => [x.kind, x.marbleId, x.confirmed]), [['winner', 1, true], ['winner', null, false], ['winner', null, false], ['winner', null, false], ['wildcard', null, false]]);
  assert.strictEqual(f[4].note, 'Fastest runner-up');
});

check('the wildcard rule agrees with the bracket itself, over many tournaments', () => {
  let tried = 0;
  for (let seed = 1; seed <= 60; seed++) {
    const T = new Tournament(seed * 7919);
    // A cheap stand-in for racing: a seeded order with made-up times (and the
    // odd runner-up that did not finish, and ties).
    let x = seed * 2654435761 >>> 0;
    const rnd = () => ((x = (Math.imul(x, 1664525) + 1013904223) >>> 0) / 4294967296);
    const run = (race) => {
      const order = race.roster.slice().sort(() => rnd() - 0.5);
      const base = 30 + Math.floor(rnd() * 4);
      T.applyResult(race, order.map((s, i) => ({ marbleId: s.marbleId, marbleName: s.marbleName, slot: s.slot, lane: s.lane, color: s.color, timeSec: i === 1 && rnd() < 0.15 ? null : base + i * (rnd() < 0.3 ? 1 : 0.5 + rnd()) })));
    };
    for (const r of T.rounds[0].races) run(r);
    T.advance();
    const semisRound = T.rounds[1];
    for (const r of semisRound.races) {
      run(r);
      const view = semisRound.races.map((q) => ({ index: q.indexInRound, result: q.result }));
      const w = C.wildcardRace(view);
      // Whoever is not leading now can never be the wildcard.
      for (const ru of w.runnersUp) if (ru.marbleId !== w.leaderId) assert.strictEqual(C.wildcardStatus(ru.marbleId, view, null).state, 'beaten');
    }
    const finalRound = T.advance();
    const view = semisRound.races.map((q) => ({ index: q.indexInRound, result: q.result }));
    const roster = finalRound.races[0].roster.map((s) => s.marbleId);
    assert.strictEqual(C.wildcardRace(view).leaderId, finalRound.wildcard, `seed ${seed}: the leader is the bracket's wildcard`);
    assert.strictEqual(C.confirmedWildcard(view, roster), finalRound.wildcard);
    tried++;
  }
  assert.strictEqual(tried, 60);
});

check('ceremony: a live screen plays the whole thing at its own pace', () => {
  const p = C.ceremonyPlan({ nowMs: 100000, revealAtMs: 100000, nextAtMs: 136000 });
  assert.deepStrictEqual([p.mode, p.offsetSec, p.speed, p.joined], ['stage', 0, 1, false]);
  assert.strictEqual(p.cardInMs, 9000);
  assert.ok(C.CUES.end >= 12 && C.CUES.end <= 15, 'the sequence is 12–15 seconds');
  assert.ok(C.CUES.reveal <= 2 && C.CUES.third >= 2 && C.CUES.first <= 5 && C.CUES.trophy >= 5 && C.CUES.card === 9, 'the cues follow the brief');
});

check('ceremony: a late screen joins where everyone else is, or gets the title card', () => {
  // 5.5 s after the reveal: 4 s into the ceremony.
  const j = C.ceremonyPlan({ nowMs: 105500, revealAtMs: 100000, nextAtMs: 136000 });
  assert.deepStrictEqual([j.mode, j.offsetSec, j.speed, j.joined], ['stage', 4, 1, true]);
  assert.strictEqual(j.cardInMs, 5000);
  // Past the podium part: the card alone.
  const late = C.ceremonyPlan({ nowMs: 112000, revealAtMs: 100000, nextAtMs: 136000 });
  assert.deepStrictEqual([late.mode, late.reason], ['card', 'late']);
  assert.strictEqual(C.ceremonyPlan({ nowMs: 105000, revealAtMs: null, nextAtMs: 136000 }).mode, 'card', 'unknown reveal time: no guessing');
});

check('ceremony: shortened to fit the intermission, skipped when there is none', () => {
  // 10 s of stage left: 9 s to play in 5.7 s → faster, card still gets its 3.5 s.
  const fast = C.ceremonyPlan({ nowMs: 100000, revealAtMs: 98500, nextAtMs: 110000 });
  assert.strictEqual(fast.mode, 'stage');
  assert.ok(fast.speed > 1 && fast.speed <= C.CEREMONY.maxSpeed);
  assert.ok(Math.abs(fast.cardInMs - 5700) < 1);
  for (let left = 0; left <= 40000; left += 500) {
    const p = C.ceremonyPlan({ nowMs: 100000, revealAtMs: 98500, nextAtMs: 100000 + left });
    if (p.mode === 'stage') assert.ok(p.cardInMs + C.CEREMONY.minCardMs <= left - C.CEREMONY.leaveMs + 1, `${left} ms: the stage part leaves room for the card`);
    if (p.mode !== 'none') assert.ok(left >= C.CEREMONY.minMs + C.CEREMONY.leaveMs);
    if (p.mode === 'card' && p.holdMs != null) assert.ok(p.holdMs <= left - C.CEREMONY.leaveMs);
  }
  assert.deepStrictEqual(C.ceremonyPlan({ nowMs: 100000, revealAtMs: 98500, nextAtMs: 107000 }).mode, 'card', 'too short for the podium');
  assert.deepStrictEqual(C.ceremonyPlan({ nowMs: 100000, revealAtMs: 98500, nextAtMs: 102000 }), { mode: 'none', reason: 'no-time' });
});

check('ceremony: never twice, and no podium scene without motion or 3D', () => {
  assert.deepStrictEqual(C.ceremonyPlan({ nowMs: 100000, revealAtMs: 100000, nextAtMs: 136000, seen: true }), { mode: 'none', reason: 'seen' });
  assert.deepStrictEqual(C.ceremonyPlan({ nowMs: 100000, revealAtMs: 100000, nextAtMs: 136000, reducedMotion: true }).mode, 'card');
  assert.deepStrictEqual(C.ceremonyPlan({ nowMs: 100000, revealAtMs: 100000, nextAtMs: 136000, can3d: false }).reason, 'no-3d');
});

check('seen records: one entry per celebration, capped', () => {
  let list = [];
  list = C.addSeen(list, '12:abc:final');
  list = C.addSeen(list, '12:abc:final');
  assert.deepStrictEqual(list, ['12:abc:final']);
  assert.ok(C.hasSeen(list, '12:abc:final'));
  assert.ok(!C.hasSeen(list, '1:def:final'), 'tournament 1 after a data reset is a different tournament');
  for (let i = 0; i < 100; i++) list = C.addSeen(list, 'k' + i);
  assert.strictEqual(list.length, 60);
  assert.strictEqual(list[list.length - 1], 'k99');
  assert.deepStrictEqual(C.addSeen(null, 'x'), ['x']);
});

check('championships witnessed: saved once per tournament, counted per marble', () => {
  let r = C.addWitness([], { key: '12:abc', tournamentId: 12, marbleId: 7, name: 'Lore-y', at: 1 });
  assert.strictEqual(r.added, true);
  r = C.addWitness(r.list, { key: '12:abc', tournamentId: 12, marbleId: 7, name: 'Lore-y', at: 2 });
  assert.strictEqual(r.added, false, 'a refresh does not record it twice');
  r = C.addWitness(r.list, { key: '15:def', tournamentId: 15, marbleId: 7, name: 'Lore-y', at: 3 });
  r = C.addWitness(r.list, { key: '16:0a1', tournamentId: 16, marbleId: 9, name: 'Babka', at: 4 });
  assert.strictEqual(C.witnessedCount(r.list, 7), 2);
  assert.strictEqual(C.witnessedCount(r.list, 9), 1);
  assert.strictEqual(C.witnessedCount(null, 9), 0);
});

check('lifetime titles count this championship exactly once', () => {
  assert.strictEqual(C.lifetimeTitles({ titles: 2, dataAt: 500, completedAt: 1000 }), 3, 'figures from before the final: add this one');
  assert.strictEqual(C.lifetimeTitles({ titles: 3, dataAt: 1500, completedAt: 1000 }), 3, 'figures from after: already counted');
  assert.strictEqual(C.lifetimeTitles({ titles: 0, dataAt: 500, completedAt: 1000 }), 1);
  assert.strictEqual(C.lifetimeTitles({ titles: null }), null, 'no career data: say nothing');
  assert.strictEqual(C.titlesLine(1), 'First championship');
  assert.strictEqual(C.titlesLine(4), '4 championships');
  assert.strictEqual(C.titlesLine(null), '');
});

check('words: a kind line for every way out, and the share text', () => {
  assert.match(C.consolation({ rank: 2, level: 1 }), /So close/);
  assert.match(C.consolation({ rank: 5, level: 1 }), /back next tournament/);
  assert.match(C.consolation({ rank: 4, level: 2, dnf: true }), /never reached the line/);
  assert.match(C.consolation({ rank: 2, level: 3 }), /Runner-up of the whole tournament/);
  assert.match(C.consolation({ rank: 2, level: 2, wildcard: 'missed' }), /One place from the final/);
  assert.strictEqual(C.shareText({ id: 7, name: 'Lore-y', tournamentId: 886 }), '🏆 #07 Lore-y just won Tournament #886 on MarbleRun.fun!');
  assert.match(C.shareText({ id: 7, name: 'Lore-y', tournamentId: 886, mine: true }), /^🏆 My marble #07 Lore-y/);
  assert.deepStrictEqual(C.confettiPalette(['#FF0000', '#ff0000', 'nope', '#00ff00']), ['#ff0000', '#00ff00', '#ffcf5c', '#ffffff']);
});

console.log(`\n${passed} passed`);
