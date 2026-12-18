'use strict';

// =========================================================
// Who is still in the tournament — the one rule
// =========================================================
// Every screen that says who is in, who is out, how many remain or where a
// marble stands reads it from here: the server's standings (src/scheduler.js),
// the local tournament (public/tournament-core.js), the marble picker, the
// bracket, the live counts, the favorite's card, the pre-race panel and the
// celebration cards. Nothing here decides a result — it only reads the
// bracket and the results the bracket already holds.
//
// The format (src/tournament.js / public/tournament-core.js):
//   • Qualifying: 20 races of 5 → the winner of each advances        (20 left)
//   • Semifinals:  4 races of 5 → each winner reaches the final, plus the
//     fastest runner-up across the four as a wildcard                 (5 left)
//   • Final:       1 race of 5  → the winner is champion
//
// The wildcard is decided by advance(): the semifinals are read in order, a
// runner-up takes the lead only by being STRICTLY faster (a tie stays with
// the earlier semifinal), and one that did not finish counts as infinitely
// slow. So after each semifinal exactly one runner-up can still take the
// place — the fastest so far. The others are out the moment a faster one is
// in, not when the final is drawn:
//   after qualifying 20 · after semifinal 1: 17 · 2: 13 · 3: 9 · 4: 5
//
// Pure and DOM-free: unit-tested in node (test/eligibility.test.js).

(function (root, factory) {
  const api = factory();
  if (typeof module === 'object' && module.exports) module.exports = api;
  else root.Eligibility = api;
})(typeof self !== 'undefined' ? self : this, function () {
  // ---- the wildcard race ------------------------------------------------------
  // semis: [{ index, result: [{ marbleId, marbleName, timeSec }, …] | null }]
  // in semifinal order. Returns every runner-up on record, the one leading,
  // and how many semifinals have no result yet.
  function wildcardRace(semis) {
    let leader = null;
    let remaining = 0;
    const runnersUp = [];
    for (const s of semis || []) {
      if (!s || !s.result) { remaining++; continue; }
      const r = s.result[1];
      if (!r) continue; // a result with no second row has no runner-up to offer
      const t = r.timeSec == null ? Infinity : r.timeSec;
      const row = { marbleId: r.marbleId, name: r.marbleName, timeSec: r.timeSec == null ? null : r.timeSec, index: s.index, t };
      runnersUp.push(row);
      if (!leader || t < leader.t) leader = row;
    }
    return { runnersUp, leader, leaderId: leader ? leader.marbleId : null, remaining, total: (semis || []).length };
  }

  const semisOf = (rounds) => {
    const r = (rounds || []).find((x) => x && x.key === 'semis');
    if (!r) return [];
    return r.races
      .slice()
      .sort((a, b) => (a.indexInRound || 0) - (b.indexInRound || 0))
      .map((q) => ({ index: q.indexInRound, key: q.key, result: q.result || null }));
  };
  const ROUND_ORDER = { heats: 0, semis: 1, final: 2 };
  const rankIn = (race, id) => {
    const i = race.result.findIndex((r) => r.marbleId === id);
    if (i < 0) return 99;
    return race.result[i].rank || i + 1;
  };

  // ---- everyone's place ---------------------------------------------------------
  // marbles: [{ id, name }]   rounds: [{ key, races: [{ key, roundKey,
  // indexInRound, roster: [{ marbleId }], result | null }] }]   champion: the
  // champion's id (or { id }) once declared, else null.
  //
  // Each marble gets
  //   status  'alive' | 'eliminated' | 'champion'
  //   stage   'awaiting-qualifier'  its qualifier has not been run
  //           'qualified'           won its qualifier, semifinal still to race
  //           'wildcard-leader'     fastest semifinal runner-up so far, with
  //                                 semifinals still to run (`timeSec` is the
  //                                 time to beat; null = it did not finish)
  //           'finalist'            through to the final (`via` 'win' or
  //                                 'wildcard')
  //           'eliminated' | 'champion'
  // Results that have not arrived simply leave their marbles where they
  // stood, so a screen that is a race behind never gets ahead of itself.
  function compute({ marbles, rounds, champion } = {}) {
    rounds = rounds || [];
    const furthest = new Map(); // marbleId -> its highest-round race
    for (const round of rounds) {
      for (const race of round.races || []) {
        const lvl = ROUND_ORDER[race.roundKey != null ? race.roundKey : round.key];
        for (const s of race.roster || []) {
          const prev = furthest.get(s.marbleId);
          if (!prev || lvl > prev.lvl) furthest.set(s.marbleId, { race, lvl });
        }
      }
    }
    const semis = semisOf(rounds);
    const wild = wildcardRace(semis);
    const finalRound = rounds.find((r) => r && r.key === 'final') || null;
    const finalRace = finalRound && finalRound.races && finalRound.races[0] ? finalRound.races[0] : null;
    const finalDrawn = !!finalRace;
    const semisRun = semis.length > 0 && wild.remaining === 0;
    let championId = champion == null ? null : typeof champion === 'object' ? champion.id : champion;
    // The final's winner IS the champion (advance()), declared or not yet.
    if (championId == null && finalRace && finalRace.result && finalRace.result[0]) championId = finalRace.result[0].marbleId;

    const out = (m, extra) => Object.assign({ id: m.id, name: m.name }, extra);
    const list = (marbles || []).map((m) => {
      if (championId === m.id) return out(m, { status: 'champion', stage: 'champion' });
      if (championId != null) return out(m, { status: 'eliminated', stage: 'eliminated' });
      const f = furthest.get(m.id);
      if (!f) return out(m, { status: 'alive', stage: 'awaiting-qualifier' });
      const race = f.race;
      if (f.lvl === 2) {
        // In the drawn final: by winning a semifinal, or as the wildcard.
        const ru = wild.runnersUp.find((r) => r.marbleId === m.id);
        return semisWinner(semis, m.id) || !ru
          ? out(m, { status: 'alive', stage: 'finalist', via: semisWinner(semis, m.id) ? 'win' : null })
          : out(m, { status: 'alive', stage: 'finalist', via: 'wildcard', timeSec: ru.timeSec });
      }
      if (!race.result) return out(m, { status: 'alive', stage: f.lvl === 0 ? 'awaiting-qualifier' : 'qualified' });
      const rank = rankIn(race, m.id);
      if (f.lvl === 0) return rank === 1 ? out(m, { status: 'alive', stage: 'qualified' }) : out(m, { status: 'eliminated', stage: 'eliminated' });
      // A semifinal with a result.
      if (rank === 1) return out(m, { status: 'alive', stage: 'finalist', via: 'win' });
      // The final is drawn without it: whatever its time, it is out.
      if (finalDrawn) return out(m, { status: 'eliminated', stage: 'eliminated' });
      if (rank === 2 && wild.leaderId === m.id) {
        const timeSec = wild.leader.timeSec;
        return semisRun
          ? out(m, { status: 'alive', stage: 'finalist', via: 'wildcard', timeSec })
          : out(m, { status: 'alive', stage: 'wildcard-leader', timeSec });
      }
      return out(m, { status: 'eliminated', stage: 'eliminated' });
    });
    return {
      list,
      remaining: remainingCount(list),
      championId,
      finalDrawn,
      wildcard: {
        leaderId: wild.leaderId,
        timeSec: wild.leader ? wild.leader.timeSec : null,
        semisToRun: wild.remaining,
        decided: semisRun || finalDrawn,
        runnersUp: wild.runnersUp,
      },
    };
  }
  function semisWinner(semis, id) {
    return semis.some((s) => s.result && s.result[0] && s.result[0].marbleId === id);
  }
  // The standings every screen keeps: one row per marble.
  function standings(input) {
    return compute(input).list;
  }
  // How many are still in: the marbles still competing, or the one champion.
  function remainingCount(list) {
    let alive = 0;
    let champ = 0;
    for (const m of list || []) {
      if (m.status === 'alive') alive++;
      else if (m.status === 'champion') champ++;
    }
    return champ ? 1 : alive;
  }

  // ---- status in words ------------------------------------------------------------
  // One label per marble, the same everywhere. `ctx` adds what only the live
  // screen knows: whether it is in the race on the track, or in the next one.
  //   Racing now · Up next · Awaiting qualifier · Qualified for semifinals ·
  //   Wildcard leader · Through to final · Eliminated · Champion
  const fmtTime = (t) => (t == null ? 'did not finish' : Number(t).toFixed(2) + ' s');
  const LABELS = {
    champion: 'Champion',
    racing: 'Racing now',
    next: 'Up next',
    'awaiting-qualifier': 'Awaiting qualifier',
    qualified: 'Qualified for semifinals',
    'wildcard-leader': 'Wildcard leader',
    finalist: 'Through to final',
    eliminated: 'Eliminated',
  };
  function statusLabel(entry, ctx) {
    if (!entry || !entry.stage) return { key: '', label: '', detail: '', text: '' };
    const c = ctx || {};
    let key = entry.stage;
    if (key !== 'champion' && key !== 'eliminated') {
      if (c.racingNow) key = 'racing';
      else if (c.upNext) key = 'next';
    }
    const label = LABELS[key] || '';
    // The time a wildcard leader holds is the time to beat: always shown.
    const detail = key === 'wildcard-leader' ? fmtTime(entry.timeSec) : '';
    return { key, label, detail, text: detail ? `${label} · ${detail}` : label };
  }

  // What a finished race did for one of its rows, for the bracket and results
  // lists: { key, label, detail } with key
  //   champion | advances | finalist | wildcard-leader | wildcard | out
  // `state` is compute()'s result for the same bracket.
  function resultTag(race, row, state) {
    const rank = row.rank || 0;
    const roundKey = race.roundKey;
    if (rank === 1) {
      if (roundKey === 'final') return { key: 'champion', label: 'Champion', detail: '' };
      if (roundKey === 'semis') return { key: 'finalist', label: 'Through to final', detail: '' };
      return { key: 'advances', label: 'Qualified', detail: '' };
    }
    if (roundKey === 'semis' && rank === 2 && state) {
      const e = state.list.find((m) => m.id === row.marbleId);
      if (e && e.stage === 'wildcard-leader') return { key: 'wildcard-leader', label: 'Wildcard leader', detail: fmtTime(e.timeSec) };
      if (e && e.stage === 'finalist' && e.via === 'wildcard') return { key: 'wildcard', label: 'Through to final', detail: 'wildcard' };
    }
    return { key: 'out', label: 'Eliminated', detail: '' };
  }

  return { wildcardRace, compute, standings, remainingCount, statusLabel, resultTag, fmtTime, LABELS };
});
