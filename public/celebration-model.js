// Pure rules for the victory celebrations (no DOM, no clock of its own), shared
// by the viewer and the node tests (test/celebration.test.js).
//
// Three levels: a qualifier win (compact), a semifinal win (a fuller card with
// the confirmed finalists and the honest state of the wildcard), and the
// championship ceremony (a podium scene, then a title card).
//
// Nothing here can change a result or the schedule. The rules only decide what
// may be SAID about the authoritative results, and how much of a presentation
// fits before the next race — a celebration is shortened or skipped, never the
// other way round.
(function (root, factory) {
  const api = factory();
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  else root.CelebrationModel = api;
})(typeof self !== 'undefined' ? self : this, function () {
  'use strict';

  const LEVEL_BY_ROUND = { heats: 1, semis: 2, final: 3 };
  function levelFor(race) {
    return (race && LEVEL_BY_ROUND[race.roundKey]) || 0;
  }

  const ordinal = (n) => {
    const s = ['th', 'st', 'nd', 'rd'];
    const v = n % 100;
    return n + (s[(v - 20) % 10] || s[v] || s[0]);
  };
  const fmtTime = (t) => (t == null ? 'did not finish' : Number(t).toFixed(2) + ' s');
  const numOf = (id) => String(id).padStart(2, '0');
  const tagOf = (id, name) => `#${numOf(id)} ${name}`;

  // ---- result cards (levels 1 and 2) --------------------------------------
  // How long each may run, and the least that is still worth showing.
  const CARD = {
    1: { idealMs: 3600, mineMs: 4200, minMs: 2200 },
    2: { idealMs: 6200, mineMs: 7000, minMs: 3600 },
  };
  const GATE_MARGIN_MS = 700; // off the screen this long before the next gate opens
  const RESULT_DELAY_MS = 1500; // let the finish land before the card comes up

  // budgetMs: how long until the next race starts on this screen, measured
  // now; null when the next start has not been announced yet (then there is
  // at least the pause between races plus a full countdown).
  // wantMs: a longer stay, for a card that carries something to read or press
  // (a favorite's own result) — still cut to fit.
  function cardPlan({ level, mine = false, budgetMs = null, reducedMotion = false, wantMs = null }) {
    const spec = CARD[level];
    if (!spec) return { show: false, reason: 'no-card' };
    const want = Math.max(wantMs || 0, mine ? spec.mineMs : spec.idealMs);
    if (budgetMs == null) return { show: true, delayMs: RESULT_DELAY_MS, durationMs: want, shortened: false, motion: !reducedMotion };
    const room = budgetMs - GATE_MARGIN_MS;
    // Tight: give up the pause before the card first, then the card's length.
    let delayMs = RESULT_DELAY_MS;
    if (room - delayMs < want) delayMs = Math.max(300, Math.min(RESULT_DELAY_MS, room - want));
    const durationMs = Math.min(want, room - delayMs);
    if (durationMs < spec.minMs) return { show: false, reason: 'no-time' };
    return { show: true, delayMs, durationMs, shortened: durationMs < want, motion: !reducedMotion };
  }

  // ---- the wildcard ----------------------------------------------------------
  // The final is the four semifinal winners plus the fastest runner-up. This
  // mirrors the bracket's own rule (public/tournament-core.js, advance()): the
  // semifinals are read in order, a runner-up takes the lead only by being
  // strictly faster, and one that did not finish counts as infinitely slow.
  // semis: [{ index, result: [{ marbleId, marbleName, timeSec }, …] | null }]
  function wildcardRace(semis) {
    let leader = null;
    let remaining = 0;
    const runnersUp = [];
    for (const s of semis || []) {
      if (!s || !s.result) { remaining++; continue; }
      const r = s.result[1];
      if (!r) continue;
      const t = r.timeSec == null ? Infinity : r.timeSec;
      const row = { marbleId: r.marbleId, name: r.marbleName, timeSec: r.timeSec == null ? null : r.timeSec, index: s.index, t };
      runnersUp.push(row);
      if (!leader || t < leader.t) leader = row;
    }
    return { runnersUp, leader, leaderId: leader ? leader.marbleId : null, remaining, total: (semis || []).length };
  }

  // The marble in the drawn final that did not win a semifinal — the only
  // thing that makes a wildcard official.
  function confirmedWildcard(semis, finalRoster) {
    if (!finalRoster || !finalRoster.length) return null;
    const winners = new Set((semis || []).filter((s) => s && s.result && s.result[0]).map((s) => s.result[0].marbleId));
    const id = finalRoster.find((x) => !winners.has(x));
    return id == null ? null : id;
  }

  // What can honestly be said about one runner-up's chance right now.
  //   none      — it was not a semifinal runner-up
  //   leading   — fastest runner-up so far, semifinals still to run
  //   pending   — fastest of all four, but the final has not been drawn
  //   beaten    — another runner-up is ahead: it cannot take the place
  //   confirmed — it is in the drawn final
  //   missed    — the final was drawn without it
  function wildcardStatus(marbleId, semis, finalRoster) {
    const w = wildcardRace(semis);
    const me = w.runnersUp.find((r) => r.marbleId === marbleId);
    if (!me) return { state: 'none', line: '' };
    const lead = w.leader;
    const ahead = lead && lead.marbleId !== marbleId ? `${tagOf(lead.marbleId, lead.name)} was the faster runner-up (${fmtTime(lead.timeSec)})` : '';
    if (finalRoster && finalRoster.length) {
      if (finalRoster.includes(marbleId)) return { state: 'confirmed', line: 'Takes the wildcard: fastest runner-up of the four semifinals' };
      return { state: 'missed', line: ahead ? `Missed the wildcard — ${ahead}` : 'Missed the wildcard' };
    }
    if (lead.marbleId !== marbleId) return { state: 'beaten', line: `Out of the wildcard race — ${ahead}` };
    const mine = me.timeSec == null ? 'did not finish' : fmtTime(me.timeSec);
    if (w.remaining > 0)
      return { state: 'leading', line: `Fastest runner-up so far (${mine}) — still in line for the wildcard, ${w.remaining} semifinal${w.remaining === 1 ? '' : 's'} to run` };
    return { state: 'pending', line: `Fastest runner-up of the four semifinals (${mine}) — confirmed when the final is drawn` };
  }

  // The final's five places as they stand: a name only where the result (or,
  // for the wildcard, the drawn final) has put one there.
  function finalists(semis, finalRoster) {
    const out = [];
    for (const s of semis || []) {
      const w = s && s.result && s.result[0];
      out.push(w ? { kind: 'winner', semi: s.index + 1, marbleId: w.marbleId, name: w.marbleName, confirmed: true } : { kind: 'winner', semi: s.index + 1, marbleId: null, name: null, confirmed: false });
    }
    const wc = confirmedWildcard(semis, finalRoster);
    const w = wildcardRace(semis);
    if (wc != null) {
      const row = w.runnersUp.find((r) => r.marbleId === wc);
      out.push({ kind: 'wildcard', marbleId: wc, name: row ? row.name : null, confirmed: true });
    } else {
      out.push({ kind: 'wildcard', marbleId: null, name: null, confirmed: false, note: w.remaining > 0 ? 'Fastest runner-up' : 'Fastest runner-up — being confirmed' });
    }
    return out;
  }

  // ---- the championship ceremony -------------------------------------------
  // Cue times in seconds on the ceremony's own clock (the viewer's captions
  // and the game's podium scene both read this one table).
  const CUES = {
    curtain: 0, // the stage dims away from the finish line
    scene: 0.7, // the podium scene takes the stage, unlit: the pause
    reveal: 1.2, // lights up, the podium settles onto the table
    third: 2.0,
    second: 3.0,
    first: 4.0,
    trophy: 5.0,
    confetti: 5.25,
    crown: 5.7,
    confetti2: 6.9,
    card: 9.0, // the title card comes up over the scene
    end: 15.0, // the scene is released; the card stays for the intermission
  };
  const CEREMONY = { delayMs: 1500, minCardMs: 3500, maxSpeed: 2, leaveMs: 800, minMs: 2500 };

  // What part of the ceremony this screen should play.
  //   nowMs      — local time now
  //   revealAtMs — local time the final's result was revealed (null: unknown)
  //   nextAtMs   — local time the stage is needed again: the next tournament
  //                begins, or the next gate opens (null: unknown, no limit)
  //   seen       — this screen has already played this tournament's ceremony
  // mode 'stage': play the podium scene from offsetSec at `speed`, the title
  //   card following cardInMs from now.  mode 'card': the title card only.
  function ceremonyPlan({ nowMs, revealAtMs = null, nextAtMs = null, seen = false, reducedMotion = false, can3d = true }) {
    if (seen) return { mode: 'none', reason: 'seen' };
    const left = nextAtMs == null ? Infinity : nextAtMs - nowMs - CEREMONY.leaveMs;
    if (left < CEREMONY.minMs) return { mode: 'none', reason: 'no-time' };
    const holdMs = Number.isFinite(left) ? left : null;
    if (reducedMotion) return { mode: 'card', reason: 'reduced-motion', holdMs };
    if (!can3d) return { mode: 'card', reason: 'no-3d', holdMs };
    if (revealAtMs == null) return { mode: 'card', reason: 'late', holdMs };
    // Where everyone who watched the final live is on the ceremony clock.
    const offsetSec = Math.max(0, (nowMs - (revealAtMs + CEREMONY.delayMs)) / 1000);
    const stageLeftMs = (CUES.card - offsetSec) * 1000;
    if (stageLeftMs < 2000) return { mode: 'card', reason: 'late', holdMs };
    const room = left - CEREMONY.minCardMs;
    const speed = room >= stageLeftMs ? 1 : stageLeftMs / Math.max(1, room);
    if (speed > CEREMONY.maxSpeed) return { mode: 'card', reason: 'short', holdMs };
    return { mode: 'stage', offsetSec, speed, cardInMs: stageLeftMs / speed, joined: offsetSec > 0.4, holdMs };
  }

  // Lifetime titles including this one. Career figures fetched before the
  // champion was recorded do not have it yet.
  function lifetimeTitles({ titles, dataAt, completedAt }) {
    if (titles == null) return null;
    if (completedAt != null && dataAt != null && dataAt >= completedAt) return Math.max(1, titles);
    return titles + 1;
  }
  function titlesLine(n) {
    if (n == null) return '';
    if (n <= 1) return 'First championship';
    return `${n} championships`;
  }

  // ---- "seen" bookkeeping (so a refresh or a reconnect never replays one) ----
  function addSeen(list, key, cap = 60) {
    const out = (Array.isArray(list) ? list : []).filter((k) => k !== key);
    out.push(key);
    return out.slice(-cap);
  }
  const hasSeen = (list, key) => Array.isArray(list) && list.includes(key);

  // The championships this viewer watched their own marble win. One entry per
  // tournament; newest last.
  function addWitness(list, entry, cap = 100) {
    const cur = Array.isArray(list) ? list : [];
    if (!entry || entry.key == null || cur.some((e) => e && e.key === entry.key)) return { list: cur, added: false };
    return { list: cur.concat([entry]).slice(-cap), added: true };
  }
  const witnessedCount = (list, marbleId) => (Array.isArray(list) ? list.filter((e) => e && e.marbleId === marbleId).length : 0);

  // ---- words ---------------------------------------------------------------
  // A kind line for a favorite that went out, with its real placing.
  function consolation({ rank, dnf = false, level, wildcard = null }) {
    if (wildcard === 'missed' || wildcard === 'beaten') return 'One place from the final. It is back next tournament.';
    if (dnf) return 'It never reached the line this time. It is back next tournament.';
    if (level === 3) return rank === 2 ? 'Runner-up of the whole tournament — a great run.' : `${ordinal(rank)} of 100 marbles — a great run.`;
    if (rank === 2) return 'So close. It is back next tournament.';
    if (rank === 3) return 'A solid run. It is back next tournament.';
    return 'Not its race. It is back next tournament.';
  }

  function shareText({ id, name, tournamentId, mine = false }) {
    const who = tagOf(id, name);
    const t = tournamentId != null ? ` Tournament #${tournamentId}` : ' the tournament';
    return mine ? `🏆 My marble ${who} just won${t} on MarbleRun.fun!` : `🏆 ${who} just won${t} on MarbleRun.fun!`;
  }

  // Confetti colours: the marble's own first, always with something bright
  // enough to read against the dark stage.
  // The toy-box colours of the course itself, for the championship's confetti.
  const FESTIVE = ['#e04632', '#2e8fcf', '#4caf3a', '#f2a830', '#9b59d0'];
  function confettiPalette(colors, extra = ['#ffcf5c', '#ffffff'], max = 6) {
    const seen = new Set();
    const out = [];
    for (const c of (colors || []).concat(extra)) {
      const k = String(c || '').toLowerCase();
      if (!/^#[0-9a-f]{6}$/.test(k) || seen.has(k)) continue;
      seen.add(k);
      out.push(k);
    }
    return out.slice(0, max);
  }
  // The championship: the champion's own colours among the full toy-box set.
  const ceremonyPalette = (colors) => confettiPalette((colors || []).slice(0, 3), FESTIVE.concat(['#ffcf5c', '#ffffff']), 10);

  return {
    levelFor, cardPlan, CARD, GATE_MARGIN_MS, RESULT_DELAY_MS, FESTIVE, ceremonyPalette,
    wildcardRace, wildcardStatus, confirmedWildcard, finalists,
    CUES, CEREMONY, ceremonyPlan, lifetimeTitles, titlesLine,
    addSeen, hasSeen, addWitness, witnessedCount,
    consolation, shareText, confettiPalette, fmtTime, ordinal, tagOf,
  };
});
