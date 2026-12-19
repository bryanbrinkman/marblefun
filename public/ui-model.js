'use strict';

// =========================================================
// UI model helpers — pure display rules for the spectator UI
// =========================================================
// Everything here is DOM-free and deterministic so it can be unit-tested in
// node (test/ui-model.test.js) and shared by the viewer (window.UIModel).
// The tournament format these rules describe is the one implemented in
// src/tournament.js / public/tournament-core.js — nothing is invented here:
//   • Qualifying: 20 races of 5 → the winner of each advances (20 marbles)
//   • Semifinals: 4 races of 5 → each winner reaches the final (4) plus the
//     fastest runner-up across the four semifinals as a wildcard (5 finalists)
//   • Final: 1 race of 5 → the winner is champion, then a new tournament
//     starts with all 100 marbles back in.

// Who is in or out (public/eligibility.js) and how a search is read
// (public/marble-search.js) are shared rules: this file only puts them in words.

(function (root, factory) {
  const node = typeof module === 'object' && module.exports;
  const api = factory(node ? require('./eligibility.js') : root.Eligibility, node ? require('./marble-search.js') : root.MarbleSearch);
  if (node) module.exports = api;
  else root.UIModel = api;
})(typeof self !== 'undefined' ? self : this, function (Eligibility, MarbleSearch) {
  const MARBLE_COUNT = 100;

  // The fixed format, in order. `count` is how many marbles enter the stage.
  const STAGES = [
    { key: 'heats', label: 'Qualifying', short: 'Qualifying', races: 20, count: 100 },
    { key: 'semis', label: 'Semifinals', short: 'Semis', races: 4, count: 20 },
    { key: 'final', label: 'Final', short: 'Final', races: 1, count: 5 },
    { key: 'champion', label: 'Champion', short: 'Champion', races: 0, count: 1 },
  ];

  // How each stage is decided — the rule from the bracket logic, in words.
  const STAGE_RULES = {
    heats: 'Twenty races of five. The winner of each race advances.',
    semis: 'Four races of five. Each winner reaches the final, and the fastest runner-up across the four semifinals takes the last place as a wildcard.',
    final: 'One race of five. The winner is the tournament champion.',
    champion: 'Then a new tournament starts, with all 100 marbles back in.',
  };

  // The stage strip: which of the fixed stages is being raced right now.
  // `activeRound` is 'heats' | 'semis' | 'final' | 'champion' | null (nothing
  // has run or been announced yet). Returns one entry per stage with a state
  // of 'done' | 'active' | 'todo' so every strip in the UI agrees.
  function stageStrip(activeRound) {
    const idx = activeRound == null ? 0 : Math.max(0, STAGES.findIndex((s) => s.key === activeRound));
    return STAGES.map((s, i) => ({
      key: s.key,
      label: s.label,
      short: s.short,
      state: i < idx ? 'done' : i === idx ? 'active' : 'todo',
    }));
  }

  // The changing participation count, kept apart from the fixed stage sizes.
  // Returns a short sentence built only from real numbers.
  function remainingLine({ standings, champion, activeRound }) {
    if (champion) return 'Champion crowned';
    if (!standings || !standings.length) return activeRound ? 'Field loading…' : `${MARBLE_COUNT} marbles enter`;
    const alive = standings.filter((m) => m.status === 'alive').length;
    if (activeRound == null || alive === MARBLE_COUNT) return `${MARBLE_COUNT} marbles enter`;
    return `${alive} marble${alive === 1 ? '' : 's'} remaining`;
  }

  // ---- your marble ----------------------------------------------------------
  // One status for the persistent card, chosen from states the data can back.
  // The tag is one of the shared labels (Eligibility.LABELS):
  //   Champion · Eliminated · Racing now · Up next · Through to final ·
  //   Wildcard leader · Qualified for semifinals · Awaiting qualifier
  // and `key` names the same state for styling:
  //   champion | out | racing | next | finalist | wildcard | advanced | waiting
  // Input (all plain values, computed by the viewer from its model):
  //   standing     'alive' | 'eliminated' | 'champion' | null (unknown)
  //   stage        its stage from Eligibility.compute() ('qualified',
  //                'wildcard-leader', 'finalist'…), when known
  //   wildcard     { timeSec, semisToRun } — the time it holds as fastest
  //                runner-up and the semifinals still to run, when it leads
  //   racingNow    the marble is in the race on the stage right now
  //   placement    its live position (1-based) when known, else null
  //   finished     it has crossed the line in that live race
  //   upNext       it is in the announced/next race (not started)
  //   nextLabel    label of that race ("Semifinal 2 of 4")
  //   scheduled    { short, roundKey } — its next race with no result yet
  //                (e.g. "Qualifier 15"), when the draw is known, else null
  //   current      { short, roundKey, number } — the race running / announced
  //                now, if any (e.g. "Qualifier 6"), else null
  //   next         { short, roundKey, number } — between races: the race that
  //                comes next but isn't announced yet, else null
  //   lastResult   { roundKey, rank, label, dnf } of the last race it ran, or null
  //   drawnIn      { semis, final } — rounds it has already been drawn into
  function yourMarbleStatus(c) {
    const ord = ordinal;
    const L = Eligibility.LABELS;
    if (c.standing === 'champion') return { key: 'champion', tag: L.champion, line: 'Tournament champion' };
    const lr = c.lastResult;
    if (c.standing === 'eliminated') {
      let how = lr ? `${lr.dnf ? 'Did not finish' : ord(lr.rank)} in ${lr.label}` : 'Eliminated';
      // A semifinal runner-up goes out on the wildcard, not on the race alone.
      if (lr && lr.roundKey === 'semis' && lr.rank === 2) how += ' · missed the wildcard';
      return { key: 'out', tag: L.eliminated, line: `${how} · back next tournament` };
    }
    if (c.racingNow) {
      let line = 'Racing now';
      if (c.finished && c.placement) line = `Finished ${ord(c.placement)}`;
      else if (c.placement) line = `Racing now · ${ord(c.placement)}`;
      return { key: 'racing', tag: L.racing, line };
    }
    if (c.upNext) return { key: 'next', tag: L.next, line: c.nextLabel ? `Up next · ${c.nextLabel}` : 'In the next race' };
    // "Current race: 6" (or, between races, "Next race: 7") when it's the same
    // round as the scheduled race, else the other round's short label — never
    // a countdown or an estimate. Same vocabulary as the top bar's
    // "Next: Qualifier 7", so the card and the header agree between races.
    const nowBit = (sched) => {
      const r = c.current || c.next;
      if (!r) return '';
      const same = sched && r.roundKey === sched.roundKey && r.number != null;
      return ` · ${c.current ? 'Current race' : 'Next race'}: ${same ? r.number : r.short}`;
    };
    // Where it stands: the shared rule's stage when the viewer passes it,
    // else read from the same facts (its draws and its last result).
    const stage = c.stage || (
      (c.drawnIn && c.drawnIn.final) || (lr && lr.rank === 1 && lr.roundKey === 'semis') ? 'finalist'
        : lr && lr.roundKey === 'semis' && lr.rank === 2 ? 'wildcard-leader'
          : (c.scheduled && c.scheduled.roundKey === 'semis') || (lr && lr.rank === 1 && lr.roundKey === 'heats') ? 'qualified'
            : 'awaiting-qualifier');
    const held = c.wildcard ? ` (${Eligibility.fmtTime(c.wildcard.timeSec)})` : '';
    if (stage === 'finalist') {
      // A confirmed finalist is never just a "semifinalist" again.
      let line;
      if (c.drawnIn && c.drawnIn.final) {
        const r = c.current || c.next;
        line = `Races in the Final${r && r.roundKey !== 'final' ? nowBit(null) : ''}`;
      } else if (lr && lr.rank === 1 && lr.roundKey === 'semis') line = `Won ${lr.label} · through to the final`;
      else line = `Fastest runner-up of the semifinals${held} · takes the wildcard`;
      return { key: 'finalist', tag: L.finalist, line };
    }
    if (stage === 'wildcard-leader') {
      const n = c.wildcard ? c.wildcard.semisToRun : 0;
      const where = lr ? `2nd in ${lr.label} · ` : '';
      return { key: 'wildcard', tag: L['wildcard-leader'], line: `${where}fastest runner-up so far${held}${n > 0 ? ` · ${n} semifinal${n === 1 ? '' : 's'} to run` : ''}` };
    }
    if (stage === 'qualified') {
      let line = 'Qualified for the semifinals';
      if (c.scheduled && c.scheduled.roundKey === 'semis') line = `Races in ${c.scheduled.short}${nowBit(c.scheduled)}`;
      else if (lr && lr.rank === 1) line = `Won ${lr.label} · semifinal draw after all qualifiers${nowBit(null)}`;
      return { key: 'advanced', tag: L.qualified, line };
    }
    if (c.scheduled) return { key: 'waiting', tag: L['awaiting-qualifier'], line: `Races in ${c.scheduled.short}${nowBit(c.scheduled)}` };
    return { key: 'waiting', tag: L['awaiting-qualifier'], line: 'Waiting for its qualifying race' };
  }

  // ---- race header ------------------------------------------------------------
  // The top bar's heading and its "Race N of 25" counter always describe the
  // SAME race. While a race is announced or running that's the race itself;
  // between races it's the next one ("Next: Qualifier 7" / "Race 7 of 25")
  // and the last result is named separately ("Last result: Qualifier 6"), so
  // the heading and the counter can never point at different races.
  // Each race is { label, short, ordinal, roundKey } — ordinal is its 1-based
  // place in the whole 25-race order. `replay` is the race on stage while a
  // replay runs. Returns { title, count, note }.
  function raceHeader({ current = null, next = null, last = null, replay = null, champion = false, total = 25 } = {}) {
    const count = (r) => (r && r.ordinal ? `Race ${r.ordinal} of ${total}` : '');
    if (replay) return { title: replay.label, count: count(replay), note: 'Replay' };
    if (champion) return { title: 'Tournament complete', count: `Race ${total} of ${total}`, note: '' };
    if (current) return { title: current.label, count: count(current), note: '' };
    const lastNote = last ? `Last result: ${last.short}` : '';
    if (next) return { title: `Next: ${next.short}`, count: count(next), note: lastNote };
    if (last) {
      // The round is complete and the next draw hasn't arrived yet.
      const drawing = last.roundKey === 'heats' ? 'Drawing the semifinals' : last.roundKey === 'semis' ? 'Drawing the final' : 'Deciding the champion';
      return { title: drawing, count: count(last), note: lastNote };
    }
    return { title: 'Tournament starting', count: '', note: '' };
  }

  function ordinal(n) {
    n = Number(n) || 0;
    const t = n % 100;
    return n + (t >= 11 && t <= 13 ? 'th' : { 1: 'st', 2: 'nd', 3: 'rd' }[n % 10] || 'th');
  }

  // ---- picker ----------------------------------------------------------------
  // Four tabs, in display order. The first two are the "featured" lineups —
  // five marbles each, taken from the real draw and never guessed.
  const PICKER_TABS = [
    { key: 'racing', label: 'Racing Now', featured: true },
    { key: 'next', label: 'Up Next', featured: true },
    { key: 'alive', label: 'Still Competing', featured: false },
    { key: 'all', label: 'All Marbles', featured: false },
  ];

  // The two featured lineups, from the draw the server has published:
  //   racing – the race on stage whose gate has opened and has no result yet
  //   next   – the first race after it with no result AND a known lineup
  // `races` is the whole 25-race order as far as it has been drawn; a round
  // that isn't drawn yet simply isn't in it, so `next` is null rather than a
  // guess (the last qualifier has no "up next" until the semifinal draw).
  function pickerLineups({ races, currentKey = null, live = false, champion = null } = {}) {
    if (champion) return { racing: null, next: null };
    const list = races || [];
    const known = (r) => !!(r && Array.isArray(r.roster) && r.roster.length);
    const ci = list.findIndex((r) => r.key === currentKey);
    const cur = ci >= 0 ? list[ci] : null;
    const racing = live && cur && !cur.result && known(cur) ? cur : null;
    const from = racing ? ci + 1 : 0;
    const next = list.slice(from).find((r) => !r.result && known(r)) || null;
    return { racing, next };
  }

  // Which tab a freshly opened picker shows: the race in progress, else the
  // five about to race (the pre-race countdown), else the field.
  function defaultPickerTab({ racing = null, next = null, standings, champion } = {}) {
    if (!champion && racing) return 'racing';
    if (!champion && next) return 'next';
    return defaultPickerFilter({ standings, champion });
  }

  // While the picker is open on a featured tab the visitor didn't choose by
  // hand, it follows the lineups ("Up Next" becomes "Racing Now" when the gate
  // opens — the same five stay on screen). A tab picked by hand, a search in
  // progress, or a field tab is never moved.
  function followPickerTab({ tab, userChosen = false, query = '', racing = null, next = null } = {}) {
    if (userChosen || String(query || '').trim()) return tab;
    if (tab !== 'racing' && tab !== 'next') return tab;
    if (racing) return 'racing';
    if (next) return 'next';
    return tab;
  }

  // "Still competing" is the default field view while a tournament is running
  // and the field is known; otherwise (no data yet, tournament complete) "All".
  function defaultPickerFilter({ standings, champion }) {
    if (champion || !standings || !standings.length) return 'all';
    return standings.some((m) => m.status === 'alive') ? 'alive' : 'all';
  }

  // What the visitor typed, reduced to what is matched — the shared search
  // rule (public/marble-search.js): the "#" is optional ("#07", "# 7", "07"
  // and "7" all mean marble 7), case and outer spaces never matter.
  function normalizeQuery(query) {
    return MarbleSearch.normalize(query);
  }

  // Filter + search. `filter` is 'alive' (still competing, including a
  // crowned champion), 'all', or 'racing' / 'next' with `ids` — the lineup's
  // marble ids, whose order the result keeps. A query of digits is a marble
  // number, padded or not (7, 07, 007), and that marble comes first; anything
  // else is a case-insensitive part of the name.
  function filterMarbles(marbles, { filter = 'all', query = '', ids = null } = {}) {
    let list = marbles || [];
    if (filter === 'racing' || filter === 'next') {
      const byId = new Map(list.map((m) => [m.id, m]));
      list = (ids || []).map((id) => byId.get(id)).filter(Boolean);
    }
    if (filter === 'alive') list = list.filter((m) => m.status === 'alive' || m.status === 'champion');
    return MarbleSearch.filter(list, query);
  }

  // Lifetime record for a racer card, from /api/careers. Everything is null
  // until the record has loaded — an unloaded record never reads as zero —
  // and the win percentage is null for a marble with no races on record.
  function careerStats(career) {
    if (!career) return { wins: null, titles: null, races: null, winPct: null };
    const races = Number(career.races) || 0;
    const wins = Number(career.wins) || 0;
    return { wins, titles: Number(career.titles) || 0, races, winPct: races > 0 ? Math.round((wins / races) * 100) : null };
  }

  // ---- when does a future race start? ------------------------------------------
  // The server publishes each race's start time once it is announced, so the
  // pace of THIS tournament is measurable: the gaps between consecutive
  // starts. Returns the median of the most recent gaps, or null when there
  // aren't enough of them or they disagree too much to promise anything
  // (a pause or a restart shows up as a gap far from the rest).
  function raceCadenceMs(starts, { min = 3, max = 6, tolerance = 0.4 } = {}) {
    const gaps = [];
    const s = starts || [];
    for (let i = 1; i < s.length; i++) {
      const a = s[i - 1];
      const b = s[i];
      if (typeof a === 'number' && typeof b === 'number' && Number.isFinite(a) && Number.isFinite(b) && b > a) gaps.push(b - a);
    }
    const recent = gaps.slice(-max);
    if (recent.length < min) return null;
    const sorted = recent.slice().sort((x, y) => x - y);
    const mid = sorted.length >> 1;
    const median = sorted.length % 2 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
    const close = recent.filter((g) => Math.abs(g - median) <= median * tolerance).length;
    if (close / recent.length < 0.75) return null;
    return median;
  }

  // Milliseconds until a race `racesAhead` places after the anchor race
  // starts, or null when nothing reliable can be said. The anchor is the
  // race whose start time is known (the one announced / running, else the
  // last one run); `racesAhead` 0 with a future anchor is exact.
  function estimateWaitMs({ now, anchorAt, racesAhead, cadenceMs } = {}) {
    if (typeof now !== 'number' || typeof anchorAt !== 'number' || !Number.isFinite(now) || !Number.isFinite(anchorAt)) return null;
    if (!Number.isInteger(racesAhead) || racesAhead < 0) return null;
    if (racesAhead === 0) return anchorAt > now ? anchorAt - now : null;
    if (typeof cadenceMs !== 'number' || !Number.isFinite(cadenceMs) || cadenceMs <= 0) return null;
    const wait = anchorAt + racesAhead * cadenceMs - now;
    // A start "due" within half a minute by this arithmetic is already late
    // against the pace it was computed from — say nothing rather than "now".
    return wait >= 30000 ? wait : null;
  }

  // "about 9 min" — an estimate is rounded, never a ticking clock.
  function waitPhrase(ms) {
    if (typeof ms !== 'number' || !Number.isFinite(ms) || ms <= 0) return '';
    const min = Math.round(ms / 60000);
    if (min < 1) return 'under a minute';
    if (min === 1) return 'about a minute';
    if (min < 60) return `about ${min} min`;
    const h = Math.floor(min / 60);
    const m = min % 60;
    return m ? `about ${h} h ${m} min` : `about ${h} h`;
  }

  // What happens when a visitor picks a marble, and what the confirmation
  // says. One of:
  //   racing    – it is in the race on stage: follow it now
  //   future    – its next race is drawn: say which race, and when if known
  //   waiting   – still in, but its next race isn't drawn yet
  //   out       – eliminated this tournament
  //   champion  – it won
  //   unknown   – no tournament data to say anything from
  // Input: standing ('alive'|'eliminated'|'champion'|null), racingNow,
  // placement/finished (live), race { short, ordinal, total } (its next drawn
  // race), startsInMs (exact, when that race is announced), waitMs (estimate),
  // fallbackLine (the your-marble status line, used where it already says it).
  function pickOutcome(c = {}) {
    const ord = ordinal;
    if (c.standing === 'champion') return { kind: 'champion', line: 'Tournament champion', followNow: false, offerFollow: false };
    if (c.standing === 'eliminated') return { kind: 'out', line: c.fallbackLine || 'Out this tournament · back next tournament', followNow: false, offerFollow: false };
    if (c.racingNow) {
      const line = c.finished && c.placement ? `Finished ${ord(c.placement)}` : c.placement ? `Racing now · ${ord(c.placement)}` : 'Racing now';
      return { kind: 'racing', line, followNow: !c.finished, offerFollow: false };
    }
    if (c.race) {
      const bits = [];
      if (c.race.ordinal) bits.push(`Race ${c.race.ordinal} of ${c.race.total || 25}`);
      if (c.race.short) bits.push(c.race.short);
      if (typeof c.startsInMs === 'number' && c.startsInMs > 0) bits.push(c.startsInMs <= 5000 ? 'starting now' : `starts in ${clock(c.startsInMs)}`);
      else if (waitPhrase(c.waitMs)) bits.push(`${waitPhrase(c.waitMs)} away`);
      return { kind: 'future', line: bits.join(' · '), followNow: false, offerFollow: true };
    }
    if (c.standing === 'alive') return { kind: 'waiting', line: c.fallbackLine || 'Still in · its next race isn’t drawn yet', followNow: false, offerFollow: true };
    return { kind: 'unknown', line: c.fallbackLine || 'Your marble across every tournament', followNow: false, offerFollow: false };
  }
  // M:SS for an exact start that is under an hour away.
  function clock(ms) {
    const s = Math.max(0, Math.ceil(ms / 1000));
    return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`;
  }

  // "Surprise me" draws from what the visitor is looking at, never their
  // current pick (unless it's the only option).
  function surprisePool(visible, currentId) {
    const pool = (visible || []).filter((m) => m.id !== currentId);
    return pool.length ? pool : (visible || []).slice();
  }

  // ---- 3D renderer state -------------------------------------------------------
  // loading → ready | failed; failed → loading (retry); ready → failed (a
  // later context loss); a late api_ready after a timeout recovers to ready
  // (the viewer reports gl_missing, not api_ready, when the frame has no
  // WebGL). Unknown events leave the state alone.
  function rendererNext(state, event) {
    switch (event) {
      case 'api_ready':
        return 'ready';
      case 'gl_missing':
      case 'timeout':
      case 'error':
        return 'failed';
      case 'retry':
        return 'loading';
      default:
        return state;
    }
  }

  // What pressing "Replay" on a recorded race should do, given the stage:
  //   play            – the 3D stage is ready: run the race from its seeds
  //   play-when-ready – the 3D track is still loading: run it once it is
  //   fallback        – no 3D on this device: show the recorded finishing order
  //   wait            – a live race starts within `msToLive`: keep the stage
  //   unavailable     – nothing to replay (local mode, or no recorded result)
  // Every branch carries the sentence to show the viewer.
  function replayRequest({ mode, rendererState, race, msToLive = Infinity }) {
    if (mode !== 'server') return { action: 'unavailable', reason: 'Replays come from the live server’s records; races running locally in your browser have none.' };
    if (!race || !race.result || race.raceSeed == null || race.trackSeed == null) return { action: 'unavailable', reason: 'That race has no recorded result to replay yet.' };
    // No 3D stage → nothing a live start could steal: the recorded result is
    // always available (the live race takes the panel back when it starts).
    if (rendererState === 'failed') return { action: 'fallback', reason: '3D animation is unavailable on this device, so here is the recorded finishing order.' };
    if (msToLive < 8000) return { action: 'wait', reason: 'The next race starts in a moment — replays resume after it.' };
    if (rendererState !== 'ready') return { action: 'play-when-ready', reason: 'Loading the 3D track for the replay…' };
    return { action: 'play', reason: '' };
  }

  // Should the art camera have the stage right now? Between races the game's
  // cinematic camera fills the gap; this is the one place that says what a
  // gap is. The first reason that applies wins:
  //   off      – the visitor switched it off (or asked for reduced motion)
  //   yielded  – they took the camera by hand during this gap
  //   stage    – no 3D view to move
  //   art-mode – Art Mode has the camera already
  //   replay   – a replay is a race
  //   card     – a result card or the ceremony has the stage, or is about to
  //   finish   – the finish is still playing out here, or only just landed
  //              (the podium keeps the race's own camera for `holdMs`)
  //   unknown  – no tournament known yet: a race may be on
  //   racing   – a race is on this stage, or its gate has opened and it is
  //              on its way (a paused server's gate does not count)
  const BETWEEN_HOLD_MS = 6000;
  function betweenRaceCamera(c) {
    const no = (why) => ({ on: false, why });
    if (!c.enabled) return no('off');
    if (c.yielded) return no('yielded');
    if (c.rendererState !== 'ready') return no('stage');
    if (c.artMode) return no('art-mode');
    if (c.replaying) return no('replay');
    if (c.stageBusy) return no('card');
    if (c.pendingResult) return no('finish');
    if (!c.known) return no('unknown');
    if (c.raceStarted) return no('racing');
    if (c.msToGate != null && c.msToGate <= 0 && !c.paused) return no('racing');
    const hold = c.holdMs == null ? BETWEEN_HOLD_MS : c.holdMs;
    if (c.sinceResultMs != null && c.sinceResultMs < hold) return no('finish');
    return { on: true, why: 'gap', cueMs: c.msToGate != null && c.msToGate > 0 ? c.msToGate : 0 };
  }
  // On unless switched off; with reduced motion asked for, off unless switched on.
  function betweenRaceDefault(saved, reducedMotion) {
    return saved === '1' || (saved !== '0' && !reducedMotion);
  }

  return {
    MARBLE_COUNT,
    STAGES,
    STAGE_RULES,
    stageStrip,
    remainingLine,
    yourMarbleStatus,
    raceHeader,
    ordinal,
    PICKER_TABS,
    pickerLineups,
    defaultPickerTab,
    followPickerTab,
    defaultPickerFilter,
    normalizeQuery,
    filterMarbles,
    careerStats,
    raceCadenceMs,
    estimateWaitMs,
    waitPhrase,
    pickOutcome,
    surprisePool,
    rendererNext,
    replayRequest,
    BETWEEN_HOLD_MS,
    betweenRaceCamera,
    betweenRaceDefault,
  };
});
