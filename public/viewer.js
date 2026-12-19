'use strict';

// =========================================================
// Tournament viewer — replays each race LOCALLY from broadcast seeds
// =========================================================
// The server never streams video or marble positions. It broadcasts
// (trackSeed, raceSeed) ~30 s ahead of each race plus a scheduled start time.
// This page loads the identical deterministic game in an <iframe> and, at the
// agreed instant, calls marbleAPI.newCourse(trackSeed) + startRace(raceSeed).
// Because the sim is deterministic, every viewer sees the same race — matching
// the result the server independently recorded.
//
// The UI is organised around two things a visitor does: watch the live race,
// and pick a marble to cheer for. Everything else (bracket, results, history)
// lives in one Tournament drawer; settings and tools in one menu.

const TOTAL_RACES = 25; // 20 qualifying + 4 semifinals + 1 final
const RING_C = 2 * Math.PI * 28; // countdown ring circumference

const gameFrame = document.getElementById('game');
const el = (id) => document.getElementById(id);
const UI = window.UIModel;

const model = {
  tournamentId: null, // server tournament id (a local counter in local mode)
  rounds: [],
  marbles: [],
  racesByKey: new Map(),
  standings: [],
  champion: null,
  currentKey: null,
  commit: null, // the tournament's published commitment (tells one tournament 7 from another after a reset)
  completedAt: null, // when the champion was declared, on this device's clock
  nextAt: null, // when the stage is needed again after that, if the server said
};

let clockOffset = 0; // serverNow - clientNow
let builtTrack = null; // trackSeed currently built in the iframe
let startedRaces = new Set(); // race keys we've already kicked off locally
let startTimer = null;
let countdownTimer = null;
let leadMs = 30000; // announce lead, for the countdown ring
let justRevealed = null; // race key to flash on next render
let raceStartedAt = 0; // local ms when the on-stage race's gate opened (TV director phases)
let resultAtMs = 0; // local ms the on-stage race's result landed (0 = still racing)

// Connection bookkeeping (declared up here so every helper can read it).
let mode = 'connecting'; // 'connecting' | 'server' | 'local'
let serverKnown = false; // /api/state confirmed a live server → never fall back to local
let lastMsgAt = 0; // when the server last spoke (for the stale-feed state)
let replaying = false;
let _replayRace = null; // the race on stage while replaying (board + director)

// ---- iframe game API access ---------------------------------------------

function api() {
  try {
    return gameFrame.contentWindow && gameFrame.contentWindow.marbleAPI;
  } catch {
    return null;
  }
}

function whenApiReady() {
  return new Promise((resolve) => {
    const tick = () => {
      const a = api();
      if (a && typeof a.startRace === 'function') resolve(a);
      else setTimeout(tick, 80);
    };
    tick();
  });
}

// A course is (trackSeed, courseGen): the generation says which version of
// the course generator built it, so an old race replays on the course it ran
// on. Records without one are generation 1.
const courseKey = (race) => `${race.trackSeed}:${race.courseGen || 1}`;
// The course the frame is showing right now, by the game's own account. The
// server boots the frame straight into the live course (its address carries
// track + gen), so the first request here usually finds it already built.
function frameCourseKey(a) {
  try {
    const s = a.getSeeds && a.getSeeds();
    if (s && s.track != null) return `${s.track >>> 0}:${s.gen || 1}`;
  } catch {}
  return null;
}
// True while the frame is still building its course (the staged boot build
// runs across frames; racing on it before the rails are laid would fail).
function frameBuilding(a) {
  try { const i = a.courseInfo && a.courseInfo(); return !!(i && i.building); } catch { return false; }
}
async function ensureCourse(race) {
  const a = await whenApiReady();
  if (builtTrack === null && frameCourseKey(a) === courseKey(race)) {
    // The frame booted into this very course: let its build finish instead
    // of tearing it down for an identical synchronous rebuild.
    const until = Date.now() + 60000;
    while (frameBuilding(a) && Date.now() < until) await new Promise((r) => setTimeout(r, 100));
    if (!frameBuilding(a)) builtTrack = courseKey(race);
  }
  if (builtTrack !== courseKey(race)) {
    a.newCourse(race.trackSeed, race.courseGen || 1);
    builtTrack = courseKey(race);
  }
  return a;
}

async function startReplay(race) {
  if (startedRaces.has(race.key)) return;
  // The server reveals raceSeed only at gate-open (it rides the race_start
  // message), so a race can be on-screen and counting down before its outcome
  // seed exists here. Until it arrives, don't start — the race_start handler
  // (or a reconnect snapshot of the now-running race) supplies it and calls
  // back in. trackSeed arrives earlier, at announce, for course pre-build.
  if (race.raceSeed == null || race.trackSeed == null) return;
  startedRaces.add(race.key);
  _ilYield = false; // the gap is over; the next one gets its art camera back
  interludeSync(); // …and the race gets its own cameras, from the gate
  celStopAll('race'); // the stage belongs to the race
  celWarm(race);
  // A "watch latest" replay yields the stage to the live race — flash a TV
  // channel-change so the hard cut reads as "we're going live now".
  if (replaying) {
    replaying = false;
    _replayRace = null;
    el('replayChip').hidden = true;
    playTvStatic(`<div class="ts-live">● LIVE</div><div class="ts-sub">${raceLabel(race)}</div>`);
  }
  const a = await ensureCourse(race);
  applyRaceSkins(a, race);
  applyFollow(race);
  // If we're joining a race that already started (a mid-race page load), how far
  // into it we are — the game fast-forwards its deterministic sim by this much
  // so we land at the exact moment everyone else is watching, not at the gate.
  const catchUp = race.scheduledStart ? Math.max(0, (Date.now() - toLocal(race.scheduledStart)) / 1000) : 0;
  raceStartedAt = Date.now() - catchUp * 1000;
  resultAtMs = 0;
  // startRace refuses (returns false) if a previous replay is still on screen.
  // That happens when a client is catching up or running faster than real
  // time — hard-reset the course and start cleanly so no race is skipped.
  const ok = a.startRace(race.raceSeed, catchUp);
  if (ok === false) {
    a.newCourse(race.trackSeed, race.courseGen || 1);
    builtTrack = courseKey(race);
    a.startRace(race.raceSeed, catchUp);
  }

  // Label the game's in-race leaderboard with the competitor names. A manual
  // camera (follow, overview, an angle) is a choice for the race it was made
  // in — the one on stage or the one counting down — so every new race opens
  // on the auto broadcast and the director cuts from the gate.
  try {
    if (a.setDisplayNames)
      a.setDisplayNames(Object.fromEntries(race.roster.map((s) => [s.lane, s.marbleName])));
    // A camera target picked on the standings board was for the last race.
    const hadTarget = camTargetId != null;
    camTargetId = null;
    const mineRacing = followId != null && race.roster.some((s) => s.marbleId === followId);
    const keptManual = _camChoiceRace === race.key; // a camera chosen for this very race (its countdown, or before a reload)
    if (camChoice === 'follow' && keptManual && !hadTarget) {
      // Follow was chosen for this race: assert it again now the marbles are
      // on the course (building the course puts the game back on its overview).
      setCameraChoice('follow', { quiet: true });
    } else if (autoFollow === true && mineRacing && rendererState !== 'failed' && !keptManual) {
      // The standing preference: your marble races → the camera goes with it.
      setCameraChoice('follow', { quiet: true });
    } else if ((!tvMode && !keptManual) || hadTarget) setCameraChoice('auto', { quiet: true });
    else if (tvMode && _director) _director.reset();
  } catch {}
  _camSettledRace = race.key; // from here the game's camera is this race's own (syncCamUI)

  // Replay audit: record that this race was started with its broadcast seed,
  // and that the game actually applied it. `want` should always equal `got`.
  window.__replayAudit = window.__replayAudit || [];
  window.__replayAudit.push({ key: race.key, want: race.raceSeed, got: a.getSeeds().race });

  race.status = 'running';
  const cd = el('cd');
  cd.classList.add('live');
  el('countdown').textContent = 'LIVE';
  el('cdArc').style.strokeDashoffset = '0';
  flashOverlay('GO!');
  announce(`${raceLabel(race)} has started.`);
  el('preRace').hidden = true;
  preRaceMin = false; // a minimized card unfolds again for the next gap
  _myLive = null;
  renderTopBar();
  renderMyMarble();
  renderDrawer();
  renderPicker();
  renderPickCard();
}

// TV-static channel change: a short burst of full-screen noise with a "LIVE"
// label, used when the stage hard-cuts from a replay to the live race. Purely
// cosmetic (~0.9s); reduced-motion viewers get the label without the noise.
let _tvStaticTimer = 0;
let _tvStaticRaf = 0;
function playTvStatic(labelHtml) {
  const wrap = el('tvStatic');
  const cv = el('tvStaticCv');
  if (!wrap || !cv) return;
  const label = el('tvStaticLabel');
  if (label) label.innerHTML = labelHtml || '● LIVE';
  wrap.hidden = false;
  clearTimeout(_tvStaticTimer);
  cancelAnimationFrame(_tvStaticRaf);
  const reduce = window.matchMedia && window.matchMedia('(prefers-reduced-motion: reduce)').matches;
  const DUR = reduce ? 650 : 900;
  if (!reduce) {
    const w = 160, h = 90;
    cv.width = w; cv.height = h;
    const ctx = cv.getContext('2d');
    const img = ctx.createImageData(w, h);
    const px = img.data;
    const start = performance.now();
    const frame = () => {
      for (let i = 0; i < px.length; i += 4) {
        px[i] = px[i + 1] = px[i + 2] = (Math.random() * 256) | 0;
        px[i + 3] = 255;
      }
      ctx.putImageData(img, 0, 0);
      if (performance.now() - start < DUR) _tvStaticRaf = requestAnimationFrame(frame);
    };
    _tvStaticRaf = requestAnimationFrame(frame);
  } else {
    const ctx = cv.getContext('2d');
    if (ctx) { cv.width = 4; cv.height = 4; ctx.clearRect(0, 0, 4, 4); }
  }
  _tvStaticTimer = setTimeout(() => {
    cancelAnimationFrame(_tvStaticRaf);
    wrap.hidden = true;
  }, DUR);
}

function flashOverlay(text) {
  const o = el('stageOverlay');
  o.textContent = text;
  o.style.opacity = '1';
  setTimeout(() => (o.style.opacity = '0'), 900);
}

// ---- timing --------------------------------------------------------------

function toLocal(serverEpoch) {
  return serverEpoch - clockOffset;
}

function scheduleStart(race) {
  clearTimeout(startTimer);
  const localStart = toLocal(race.scheduledStart);
  const delay = localStart - Date.now();
  // Pre-build during the countdown — unless a "watch latest" replay is playing
  // on the stage; then the build waits for the actual start (the mid-race
  // catch-up in startRace absorbs the extra build time deterministically).
  if (!replaying) {
    ensureCourse(race).then((a) => applyRaceSkins(a, race));
    applyFollow(race); // marker on your marble while it waits at the gate
  }
  if (delay <= 0) {
    startReplay(race);
  } else {
    startTimer = setTimeout(() => startReplay(race), delay);
  }
  runCountdown(race);
}

function runCountdown(race) {
  clearInterval(countdownTimer);
  const cd = el('cd');
  const num = el('countdown');
  const arc = el('cdArc');
  cd.classList.remove('live');
  const tick = () => {
    if (startedRaces.has(race.key)) {
      clearInterval(countdownTimer);
      return;
    }
    const remaining = toLocal(race.scheduledStart) - Date.now();
    if (remaining <= 0) {
      num.textContent = '0';
      arc.style.strokeDashoffset = String(RING_C);
      clearInterval(countdownTimer);
      return;
    }
    num.textContent = remaining >= 10000 ? String(Math.ceil(remaining / 1000)) : (remaining / 1000).toFixed(1);
    const frac = Math.max(0, Math.min(1, remaining / leadMs));
    arc.style.strokeDashoffset = String(RING_C * (1 - frac));
  };
  tick();
  countdownTimer = setInterval(tick, 100);
}

// ---- labels ----------------------------------------------------------------

const orderedRaces = () => model.rounds.flatMap((r) => r.races);
const numOf = (id) => String(id).padStart(2, '0');
const ordinal = UI.ordinal;
const esc = (s) => String(s == null ? '' : s).replace(/[&<>"']/g, (ch) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[ch]));

// Meaningful race labels: spectators shouldn't need to decode "Heat 4 · 7/25".
function raceLabel(race) {
  if (!race) return '';
  if (race.roundKey === 'final') return 'The Final';
  if (race.roundKey === 'semis') return `Semifinal ${race.indexInRound + 1} of 4`;
  return `Qualifying · Race ${race.indexInRound + 1} of 20`;
}
// What it takes to get through this race — the real rule, not a guess.
function advanceRule(race) {
  if (!race) return '';
  if (race.roundKey === 'final') return 'Winner takes the title';
  if (race.roundKey === 'semis') return 'Winner reaches the final · fastest runner-up of the four semifinals goes too';
  return 'Winner advances to the semifinals';
}
// Compact labels for the card and schedule lines ("Qualifier 15").
function raceShort(race) {
  if (!race) return '';
  if (race.roundKey === 'final') return 'The Final';
  if (race.roundKey === 'semis') return `Semifinal ${race.indexInRound + 1}`;
  return `Qualifier ${race.indexInRound + 1}`;
}
function roundTitle(key) {
  return key === 'heats' ? 'Qualifying' : key === 'semis' ? 'Semifinals' : key === 'final' ? 'Final' : 'Champion';
}

// A race's 1-based place in the 25-race order (0 when unknown).
function raceOrdinal(race) {
  return race ? orderedRaces().findIndex((r) => r.key === race.key) + 1 : 0;
}
// Plain description of a race for the tested header rule.
function raceDesc(race) {
  return race ? { label: raceLabel(race), short: raceShort(race), ordinal: raceOrdinal(race), roundKey: race.roundKey } : null;
}
// The race the top bar talks about between races: the first one without a
// result (its draw is known), or null when the next round isn't drawn yet.
function nextDrawnRace() {
  return orderedRaces().find((r) => !r.result) || null;
}
// The top-bar heading, counter and note — one rule (UIModel.raceHeader) so
// the heading and "Race N of 25" always describe the same race, between
// races included ("Next: Qualifier 7" / "Race 7 of 25" / "Last result:
// Qualifier 6"). The stage strip's phase (activeRound) feeds the same model.
function topHeader() {
  const cur = currentRace();
  const round = activeRound();
  return UI.raceHeader({
    current: cur && !cur.result ? raceDesc(cur) : null,
    next: cur && !cur.result ? null : raceDesc(nextDrawnRace()),
    // Before race 1 nothing has been run or announced: "Tournament starting".
    last: round === null ? null : raceDesc(lastDoneRace()),
    replay: replaying && _replayRace ? raceDesc(_replayRace) : null,
    champion: !!model.champion,
    total: TOTAL_RACES,
  });
}
function topLabel() {
  return topHeader().title;
}

// The round currently being competed: the current race's round, else the first
// round with an unfinished race, else (all done) the champion.
function activeRound() {
  if (model.champion) return 'champion';
  const cur = model.currentKey && model.racesByKey.get(model.currentKey);
  if (cur && !cur.result) return cur.roundKey;
  const anyDone = orderedRaces().some((r) => r.result);
  if (!anyDone && !cur) return null; // before race 1: nothing announced or run
  const nxt = orderedRaces().find((r) => !r.result);
  return nxt ? nxt.roundKey : 'champion';
}

// The race the countdown points at: the announced current race, else the
// first race without a result yet.
function nextUpcomingRace() {
  const cur = model.currentKey && model.racesByKey.get(model.currentKey);
  if (cur && !cur.result) return cur;
  return orderedRaces().find((r) => !r.result) || null;
}
function currentRace() {
  return (model.currentKey && model.racesByKey.get(model.currentKey)) || null;
}
function isLiveNow() {
  const cur = currentRace();
  return !!(cur && !cur.result && startedRaces.has(cur.key));
}
function lastDoneRace() {
  const done = orderedRaces().filter((r) => r.result);
  return done[done.length - 1] || null;
}

// ---- top bar ---------------------------------------------------------------

function renderTopBar() {
  const title = el('raceTitle');
  const round = activeRound();
  title.classList.toggle('final', round === 'final');
  const h = topHeader();
  title.textContent = h.title;
  el('progressCount').textContent = h.count;
  const note = el('rcNote');
  note.textContent = document.body.classList.contains('paused') ? 'Paused' : h.note;
  const cur = currentRace();
  const cd = el('cd');
  cd.classList.toggle('live', isLiveNow());
  if (cur && !cur.result) renderSeedline(cur);
  updatePrintLink();
}

// Technical details: seeds are disclosed progressively (trackSeed at announce,
// raceSeed at the gate), so show only what's been revealed.
function renderSeedline(race) {
  const mine = _mySeeds[race.key];
  const included = mine && race.clientSeeds && race.clientSeeds.includes(mine);
  el('seedline').textContent =
    `${raceLabel(race)} · track seed ${race.trackSeed != null ? `${race.trackSeed} (course generation ${race.courseGen || 1})` : 'not yet disclosed'}` +
    (race.raceSeed != null
      ? ` · race seed ${race.raceSeed}` +
        (race.publicContribution ? ` · public randomness ${race.publicContribution.slice(0, 12)}… (${race.publicSource || 'n/a'}${race.clientSeeds ? `, ${race.clientSeeds.length} viewer seeds` : ''})` : '') +
        (mine ? (included ? ' · your seed was included' : ' · your seed was not included') : '')
      : ' · race seed is fixed at the gate from the house seed + public randomness' +
        (mine ? ' · your seed is in' : ''));
}
// The print link always exports the course on screen: the current race's
// track from announce onward, else the last race's.
function updatePrintLink() {
  const pl = el('printLink');
  if (!pl) return;
  const cur = currentRace();
  const last = lastDoneRace();
  const src = cur && cur.trackSeed != null ? cur : last && last.trackSeed != null ? last : null;
  pl.href = src ? '/print?seed=' + src.trackSeed + '&gen=' + (src.courseGen || 1) : '/print';
}

// ---- live positions -------------------------------------------------------------
// Cheap per-frame poll of the game's live positions. Feeds the standings
// board, the your-marble card, lead-change toasts, and the drawer's live rows
// (each throttles its own DOM work).
function liveOrder(prog) {
  return prog
    .slice()
    .sort((a, b) => (b.finished - a.finished) || (a.finished ? a.rank - b.rank : b.pos - a.pos));
}
let _lastProg = null;
function trackTick() {
  const a = api();
  const cur = currentRace();
  const onStage = replaying ? _replayRace : cur && !cur.result && startedRaces.has(cur.key) ? cur : null;
  if (a && a.getProgress && onStage) {
    let prog = null;
    try {
      prog = a.getProgress();
    } catch {}
    if (prog) {
      _lastProg = prog;
      updateMyLive(onStage, prog);
      watchLeadChanges(prog);
      // One standings view at a time: with no 3D the stage's own list shows
      // the race, so the top-left board stays off until the renderer is back.
      if (rendererState === 'failed') hideRaceBoard();
      else renderRaceBoard(onStage, prog);
      renderDrawerLive(onStage, prog);
      // The stage's own list (no 3D) follows the same progress whatever the
      // drawer shows — it was only fed through the "This race" tab before.
      renderStageFallbackLive(prog);
    }
  } else {
    _lastProg = null;
    hideRaceBoard();
  }
  requestAnimationFrame(trackTick);
}
let _fallbackLiveAt = 0;
function renderStageFallbackLive(prog) {
  if (rendererState !== 'failed' || replaying) return;
  const now = Date.now();
  if (now - _fallbackLiveAt < 500) return;
  _fallbackLiveAt = now;
  renderStageFallback(prog);
}
requestAnimationFrame(trackTick);

// ---- standings board (top-left during a race) ----------------------------------
// The board opens in full when a race starts, then folds to a one-line strip
// of lane dots after a few seconds so it stops covering the stage; a tap
// unfolds it (and it folds again by itself). Each row is a button: tapping a
// racer points the camera at it for the rest of the race. That is a camera
// target, not a pick — your marble stays yours.
let _boardAt = 0;
let _boardKey = null;
let _boardOpenedAt = 0;
let _boardHoldMs = 0;
let _boardOrderAt = 0;
const BOARD_OPEN_MS = 5000; // open at the start of a race
const BOARD_TAP_MS = 8000; // open because someone tapped it
function renderRaceBoard(race, prog) {
  const board = el('raceBoard');
  if (!board || !race || !prog) return;
  const now = Date.now();
  if (now - _boardAt < 160) return;
  _boardAt = now;
  if (_boardKey !== race.key + (replaying ? ':r' : '')) {
    _boardKey = race.key + (replaying ? ':r' : '');
    el('rbStage').textContent = raceLabel(race) + (replaying ? ' · Replay' : '');
    el('rbRule').textContent = advanceRule(race);
    _boardOpenedAt = now;
    _boardHoldMs = BOARD_OPEN_MS;
    board.classList.remove('collapsed');
  }
  board.hidden = false;
  if (!board.classList.contains('collapsed') && now - _boardOpenedAt > _boardHoldMs) board.classList.add('collapsed');
  const rows = el('rbRows');
  // One button per racer for the whole race, patched in place and reordered
  // as placings change: a row someone is about to tap is never swapped out
  // from under their finger, and a focused row keeps focus.
  if (rows.dataset.key !== _boardKey) {
    rows.dataset.key = _boardKey;
    _boardOrderAt = 0;
    rows.innerHTML = race.roster
      .map(
        (s) =>
          // Lane colour, not artwork: during a race the marble is identified by
          // the cone over it in the 3D view — the board matches.
          `<button type="button" class="rb-row" data-id="${s.marbleId}" data-lane="${esc(s.lane)}" aria-pressed="false">` +
          `<span class="rb-pos"></span><span class="sw" style="background:${s.color}"></span>` +
          `<span class="rb-num">${numOf(s.marbleId)}</span><span class="rb-name"></span><span class="rb-fin"></span></button>`
      )
      .join('');
  }
  const byLane = {};
  for (const b of rows.children) byLane[b.dataset.lane] = b;
  const order = liveOrder(prog).filter((p) => byLane[p.lane]);
  // Placings can swap every tick in a close race; a row that jumps as a finger
  // lands on it is a mis-tap. Reorder (and renumber) at most every 700 ms;
  // finished / your-pick marks update at once.
  const moved = order.some((p, i) => rows.children[i] !== byLane[p.lane]);
  const reorder = moved && now - _boardOrderAt >= 700;
  if (reorder) _boardOrderAt = now;
  const shown = reorder || !moved ? order : [...rows.children].map((b) => order.find((p) => p.lane === b.dataset.lane)).filter(Boolean);
  shown.forEach((p, i) => {
    const s = race.roster.find((x) => x.lane === p.lane);
    const b = byLane[p.lane];
    if (!s) return;
    const mine = s.marbleId === followId;
    const cam = followCamOn && !tvMode && camSubjectId() === s.marbleId;
    b.classList.toggle('mine', mine);
    b.classList.toggle('cam', cam);
    b.classList.toggle('done', !!p.finished);
    b.classList.toggle('lead', i === 0);
    b.setAttribute('aria-pressed', cam ? 'true' : 'false');
    const label = `${ordinal(i + 1)}: #${numOf(s.marbleId)} ${s.marbleName}${mine ? ', your pick' : ''}${cam ? ' — the camera is following' : ' — follow with the camera'}`;
    if (b.getAttribute('aria-label') !== label) b.setAttribute('aria-label', label);
    const pos = b.firstChild;
    if (pos.textContent !== String(i + 1)) pos.textContent = i + 1;
    const name = b.querySelector('.rb-name');
    const nameText = s.marbleName + (mine ? ' (your pick)' : '');
    if (name.textContent !== nameText) name.textContent = nameText;
    const fin = b.lastChild;
    const finText = p.finished ? 'Finished' : '';
    if (fin.textContent !== finText) fin.textContent = finText;
    if (reorder && rows.children[i] !== b) rows.insertBefore(b, rows.children[i] || null);
  });
}
function hideRaceBoard() {
  const board = el('raceBoard');
  if (board && !board.hidden) board.hidden = true;
  _boardKey = null;
}
if (el('raceBoard'))
  el('raceBoard').addEventListener('click', (e) => {
    const board = el('raceBoard');
    if (board.classList.contains('collapsed')) {
      // Folded: any tap unfolds it (and the fold timer restarts).
      board.classList.remove('collapsed');
      _boardOpenedAt = Date.now();
      _boardHoldMs = BOARD_TAP_MS;
      return;
    }
    const row = e.target.closest('.rb-row');
    if (!row) return;
    const id = Number(row.dataset.id);
    if (!Number.isFinite(id)) return;
    setCamTarget(id);
    const still = followId != null && id !== followId ? ` · your marble is still #${numOf(followId)}` : '';
    showToast(`Camera on #${numOf(id)} ${marbleNameOf(id)}${still}`, marbleColor(id), id, 2600);
    _boardOpenedAt = Date.now();
    _boardHoldMs = BOARD_TAP_MS;
  });

// ---- marble careers --------------------------------------------------------
// Lifetime stats per marble id from /api/careers (server mode only). Fetched
// once at boot and refreshed when a tournament completes. Rendered ONLY once
// loaded — an unloaded record never reads as "no races".
let _careers = null; // Map(id -> {races, wins, podiums, titles})
let _careersState = 'idle'; // idle | loading | ok | error
let _careersAt = 0;
let _careersDataAt = 0; // when the record on hand was asked for (0: none yet)
let _careersSeq = 0; // requests made
let _careersShown = 0; // the request whose answer is on screen
async function loadCareers() {
  // A refresh keeps showing the record it already has while the new one loads.
  if (!_careers) _careersState = 'loading';
  const askedAt = Date.now();
  const seq = ++_careersSeq;
  _careersAt = askedAt;
  try {
    const r = await fetch('/api/careers', { cache: 'no-store' });
    if (!r.ok) throw new Error('HTTP ' + r.status);
    const d = await r.json();
    if (seq < _careersShown) return; // an answer to an older question: the newer one stays
    if (d && Array.isArray(d.careers)) {
      _careersShown = seq;
      _careers = new Map(d.careers.map((c) => [c.id, c]));
      _careersState = 'ok';
      _careersDataAt = askedAt;
    } else if (!_careers) _careersState = 'error';
  } catch {
    if (!_careers) _careersState = 'error';
  }
  renderMyMarble();
  renderPicker();
  cerRefresh(); // a champion's title card shows its record
  if (_careersAgain) { _careersAgain = false; refreshCareersSoon(0); } // a result landed while this was loading
}
// Lifetime records are the server's sum over stored results — never added up
// here — so asking again can only bring this screen level, not count a
// result twice. One request at a time: a result that lands mid-request asks
// once more when it returns, and the newest answer always wins.
let _careersTimer = 0;
let _careersBusy = false;
let _careersAgain = false;
function refreshCareersSoon(delayMs = 400) {
  if (mode !== 'server') return;
  clearTimeout(_careersTimer);
  _careersTimer = setTimeout(async () => {
    if (_careersBusy) { _careersAgain = true; return; }
    _careersBusy = true;
    try { await loadCareers(); } finally { _careersBusy = false; }
  }, delayMs);
}
function careerLine(id) {
  if (_careersState !== 'ok' || !_careers || id == null) return '';
  const c = _careers.get(id);
  if (!c || !c.races) return 'No races on record yet';
  const bits = [];
  if (c.titles) bits.push(`🏆 ${c.titles} ${c.titles > 1 ? 'titles' : 'title'}`);
  bits.push(`${c.wins} ${c.wins === 1 ? 'win' : 'wins'}`);
  bits.push(`${c.races} races`);
  return bits.join(' · ');
}

// ---- lead-change callouts --------------------------------------------------
let _leadLane = null;
let _leadToastAt = 0;
let _toastTimer = null;
function watchLeadChanges(prog) {
  const cur = currentRace();
  if (!cur || cur.result || !startedRaces.has(cur.key)) {
    _leadLane = null;
    return;
  }
  let lead = null;
  for (const p of prog) {
    if (p.finished) { _leadLane = null; return; } // someone's home — race is deciding itself
    if (!lead || p.pos > lead.pos) lead = p;
  }
  if (!lead || lead.pos < 0.06) return; // ignore the scramble right off the gate
  if (_leadLane === null) { _leadLane = lead.lane; return; } // baseline, no toast
  if (lead.lane === _leadLane) return;
  _leadLane = lead.lane;
  const now = Date.now();
  if (now - _leadToastAt < 3000) return; // debounce dueling leaders
  _leadToastAt = now;
  const s = cur.roster.find((x) => x.lane === lead.lane);
  if (!s) return;
  showToast(`${s.marbleName} takes the lead`, s.color, s.marbleId);
  announce(`${s.marbleName} takes the lead.`);
}
function showToast(text, color, marbleId = null, holdMs = 2600) {
  const t = el('raceToast');
  if (!t) return;
  if (document.documentElement.classList.contains('art-on')) return; // Art Mode: nothing over the picture
  t.innerHTML = (color || marbleId != null ? swatchHtml(marbleId, color) : '') + esc(text);
  t.hidden = false;
  t.classList.remove('show');
  void t.offsetWidth; // restart the pop animation
  t.classList.add('show');
  clearTimeout(_toastTimer);
  _toastTimer = setTimeout(() => { t.classList.remove('show'); t.hidden = true; }, holdMs);
}

// ---- screen-reader narration ---------------------------------------------
function announce(text) {
  const n = el('srLive');
  if (n) n.textContent = text;
}

// ---- connection state ------------------------------------------------------
// Explicit, human states — never an indefinite "connecting". State is written
// as text+glyph (data-state only adds color).
function setConn(state, text, title) {
  const c = el('conn');
  if (!c) return;
  c.dataset.state = state;
  c.textContent = text;
  c.title = title || '';
}

// ---- your marble ---------------------------------------------------------------
// One of the 100 marbles is *yours*: persisted locally, marked in the game,
// and given one persistent card at the bottom of the screen.
//
// followId is who you are cheering for right now. Normally that is your
// long-term favorite (homeId, the one that is saved). When your favorite is
// out and you "cheer for another racer", that racer stands in for the rest of
// this tournament only: homeId is untouched and takes over again when the
// next tournament begins. Picking a marble any other way changes the favorite.
let followId = null;
let homeId = null;
let _cheer = null; // { key: tournament, id }: the stand-in, if any
try {
  const v = localStorage.getItem('marbleFollow');
  if (v != null && v !== '') homeId = JSON.parse(v);
  followId = homeId;
  const c = JSON.parse(localStorage.getItem('mrCheer') || 'null');
  if (c && c.key && c.id != null) _cheer = c;
} catch {}
function saveFollow() {
  try {
    if (homeId == null) localStorage.removeItem('marbleFollow');
    else localStorage.setItem('marbleFollow', JSON.stringify(homeId));
    if (_cheer) localStorage.setItem('mrCheer', JSON.stringify(_cheer));
    else localStorage.removeItem('mrCheer');
  } catch {}
}
function cheering() {
  return !!_cheer && followId === _cheer.id && homeId != null && homeId !== followId;
}
// Everything that shows who you are cheering for.
function refreshFollowUi() {
  applyFollow(followStageRace());
  renderPicker();
  renderHero();
  renderMyMarble();
  renderPreRace();
  renderDrawer();
}
// The tournament is known (or changed): a stand-in belongs to one tournament.
function syncCheer() {
  if (!_cheer) return;
  const key = celTourKey();
  if (key == null) return;
  const want = _cheer.key === key && homeId != null ? _cheer.id : homeId;
  if (_cheer.key !== key || homeId == null) { _cheer = null; saveFollow(); }
  if (followId !== want) {
    followId = want;
    if (followId == null) followCamSet(false, { quiet: true });
    refreshFollowUi();
  }
}
function followedStanding() {
  return followId == null ? null : model.standings.find((m) => m.id === followId) || null;
}
// ---- camera targeting, kept apart from the favorite ---------------------------
// Three separate things:
//   followId      your marble — persisted, marked on the board and the track
//   camTargetId   the racer the follow camera rides for THIS race when that
//                 isn't your marble (a tap on the standings board); forgotten
//                 when the race ends or another camera is chosen
//   autoFollow    the standing preference: switch to the follow camera when
//                 your marble races. null = never asked, true / false = the
//                 visitor's explicit answer (remembered on this device).
let camTargetId = null;
let autoFollow = null;
try {
  const v = localStorage.getItem('mrAutoFollow');
  if (v === '1') autoFollow = true;
  else if (v === '0') autoFollow = false;
} catch {}
function setAutoFollow(on) {
  autoFollow = on == null ? null : !!on;
  try {
    if (autoFollow == null) localStorage.removeItem('mrAutoFollow');
    else localStorage.setItem('mrAutoFollow', autoFollow ? '1' : '0');
  } catch {}
  syncCamUI();
}
// The marble the follow camera is (or would be) on.
function camSubjectId() {
  return camTargetId != null ? camTargetId : followId;
}
// Tell the game which lane to mark (your marble) and which to chase (the
// camera target when there is one, else your marble) for the given race.
function applyFollow(race) {
  const a = api();
  if (!a || !a.setFollowLane) return;
  const laneOf = (id) => {
    const s = race && id != null ? race.roster.find((x) => x.marbleId === id) : null;
    return s ? s.lane : null;
  };
  const fav = laneOf(followId);
  const cam = laneOf(camTargetId);
  try {
    if (a.setCameraLane) {
      a.setFollowLane(fav);
      a.setCameraLane(cam);
    } else a.setFollowLane(cam || fav); // an older game frame: one lane does both
  } catch {}
}
// The race the follow marker / camera should be applied to right now.
function followStageRace() {
  const cur = currentRace();
  return cur && !cur.result ? cur : replaying ? _replayRace : null;
}
// Point the follow camera at one racer for this race, without touching the
// favorite. Picking your own marble here is just "follow my marble".
function setCamTarget(id) {
  camTargetId = id === followId ? null : id;
  setCameraChoice('follow', { quiet: true, keepTarget: true });
}
function marbleNameOf(id) {
  const st = model.standings.find((m) => m.id === id);
  return st ? st.name : window.TournamentCore.Tournament.marbleNameFor(id);
}

// Choosing a favorite persists it and marks it; what the camera does about it
// is decided in confirmPick (follow now if it is racing, offer otherwise).
function setFollow(id, opts = {}) {
  // Chosen from "Cheer for another racer": a stand-in for this tournament.
  const standIn = !!(opts.cheer || (picker.cheer && !el('pickerModal').hidden));
  const key = celTourKey();
  if (standIn && id != null && homeId != null && id !== homeId && key != null) {
    _cheer = { key, id };
  } else {
    _cheer = null;
    homeId = id;
  }
  followId = id;
  saveFollow();
  if (id == null) {
    followCamSet(false, { quiet: true });
    hidePickCard();
  }
  refreshFollowUi();
  if (id != null && !opts.quiet) confirmPick(id);
}

// Where a marble stands right now, from the model: is it in the race on
// stage, which drawn race is its next, and when that starts if that can be
// said honestly (exact once announced, the tournament's own pace otherwise).
function waitFor(race) {
  if (!race) return {};
  const now = Date.now();
  if (race.scheduledStart && !startedRaces.has(race.key)) {
    const ms = toLocal(race.scheduledStart) - now;
    if (ms > 0) return { startsInMs: ms };
    return ms > -8000 ? { startsInMs: 1 } : {}; // due: "starting now"; long overdue: say nothing
  }
  // An estimate needs a healthy feed and a steady pace to stand on.
  const st = eventState();
  if (document.body.classList.contains('paused') || !['LIVE', 'COUNTDOWN', 'STARTING', 'BETWEEN_RACES'].includes(st)) return {};
  const races = orderedRaces();
  const ti = races.indexOf(race);
  let ai = -1;
  for (let i = ti - 1; i >= 0; i--) if (races[i].scheduledStart) { ai = i; break; }
  if (ti < 0 || ai < 0) return {};
  const starts = races.slice(0, ai + 1).map((r) => (r.scheduledStart ? toLocal(r.scheduledStart) : null));
  const waitMs = UI.estimateWaitMs({ now, anchorAt: toLocal(races[ai].scheduledStart), racesAhead: ti - ai, cadenceMs: UI.raceCadenceMs(starts) });
  return waitMs ? { waitMs } : {};
}
function liveSpot(race, id) {
  if (!race || !_lastProg) return null;
  const slot = race.roster.find((x) => x.marbleId === id);
  if (!slot) return null;
  const order = liveOrder(_lastProg);
  const i = order.findIndex((p) => p.lane === slot.lane);
  return i < 0 ? null : { placement: i + 1, finished: !!order[i].finished };
}
function pickContext(id) {
  const st = model.standings.find((m) => m.id === id) || null;
  const { racing, next } = pickerLineups();
  const racingNow = !!(racing && racing.roster.some((s) => s.marbleId === id));
  const live = racingNow ? liveSpot(racing, id) : null;
  const sched = model.champion || racingNow ? null : orderedRaces().find((r) => !r.result && r.roster && r.roster.some((s) => s.marbleId === id)) || null;
  const w = sched ? waitFor(sched) : {};
  return {
    id,
    standing: st ? st.status : null,
    racingNow,
    placement: live ? live.placement : null,
    finished: live ? live.finished : false,
    upNext: !!(sched && next && sched.key === next.key),
    sched,
    race: sched ? { short: raceShort(sched), ordinal: raceOrdinal(sched), total: TOTAL_RACES } : null,
    startsInMs: w.startsInMs,
    waitMs: w.waitMs,
    fallbackLine: model.standings.length ? statusFor(id, live).line : '',
  };
}

// A pick, confirmed: a small card with the marble's artwork and name and
// where it stands. Racing right now → the camera goes with it (unless
// auto-follow was turned off). Not racing yet → its race, the wait when that
// can be said, and the offer to follow it when it does race.
let _pickCard = null; // { id, timer, hold }
function confirmPick(id) {
  const ctx = pickContext(id);
  const out = UI.pickOutcome(ctx);
  const can3d = rendererState !== 'failed';
  if (out.followNow && can3d && autoFollow !== false && !replaying) {
    camTargetId = null;
    setCameraChoice('follow', { quiet: true });
  }
  showPickCard(id);
  announce(`You're cheering for #${numOf(id)} ${marbleNameOf(id)}${cheering() ? ` for this tournament. #${numOf(homeId)} ${marbleNameOf(homeId)} is still your marble` : ''}. ${out.line}.`);
}
// Your marble is on the track right now → put the follow camera on it.
function followMineIfRacing() {
  const cur = currentRace();
  if (followId == null || !isLiveNow() || replaying || rendererState === 'failed') return false;
  if (!cur.roster.some((s) => s.marbleId === followId)) return false;
  camTargetId = null;
  setCameraChoice('follow', { quiet: true });
  return true;
}
function renderPickCard() {
  const pc = _pickCard;
  const card = el('pickCard');
  if (!pc || !card || card.hidden) return;
  const ctx = pickContext(pc.id);
  const out = UI.pickOutcome(ctx);
  const can3d = rendererState !== 'failed';
  const following = followCamOn && !tvMode && camSubjectId() === pc.id;
  const title = `Cheering for #${numOf(pc.id)} ${marbleNameOf(pc.id)}${cheering() && pc.id === followId ? ' this tournament' : ''}`;
  if (el('pcTitle').textContent !== title) {
    el('pcTitle').textContent = title;
    el('pcArt').innerHTML = swatchHtml(pc.id, marbleColor(pc.id), 'sw xl');
  }
  // A stand-in says so: the favorite itself has not changed.
  const pcLine = cheering() && pc.id === followId ? `${out.line} · #${numOf(homeId)} ${marbleNameOf(homeId)} is still your marble` : out.line;
  if (el('pcLine').textContent !== pcLine) el('pcLine').textContent = pcLine;
  // The camera half: what it is doing, or the one-tap offer.
  let cam = '';
  let act = '';
  if (can3d && out.kind === 'racing' && !ctx.finished) {
    if (following) cam = 'Camera is following';
    else act = 'Follow with camera';
  } else if (can3d && out.offerFollow) {
    if (autoFollow === true) cam = 'Camera will follow when it races';
    else act = 'Follow it when it races';
  }
  const camEl = el('pcCam');
  camEl.hidden = !cam;
  if (camEl.textContent !== cam) camEl.textContent = cam;
  const actEl = el('pcAct');
  actEl.hidden = !act;
  if (actEl.textContent !== act) actEl.textContent = act;
  actEl.dataset.act = out.kind === 'racing' ? 'now' : 'auto';
}
function showPickCard(id) {
  const card = el('pickCard');
  if (!card) return;
  if (_pickCard) clearTimeout(_pickCard.timer);
  _pickCard = { id, timer: 0 };
  // The pick card replaces any toast on the same spot.
  const t = el('raceToast');
  if (t) { clearTimeout(_toastTimer); t.classList.remove('show'); t.hidden = true; }
  // Sit just above the bottom bar, whatever height it has at this width.
  const bar = document.querySelector('.bottom-bar');
  if (bar) card.style.bottom = Math.max(0, Math.round(window.innerHeight - bar.getBoundingClientRect().top) + 10) + 'px';
  card.hidden = false;
  el('pcTitle').textContent = '';
  renderPickCard();
  card.classList.remove('show');
  void card.offsetWidth; // restart the pop animation
  card.classList.add('show');
  armPickCard(el('pcAct').hidden ? 4500 : 9000);
}
function armPickCard(ms) {
  if (!_pickCard) return;
  clearTimeout(_pickCard.timer);
  _pickCard.timer = setTimeout(() => {
    const card = el('pickCard');
    // Someone reading or reaching for the button keeps it open.
    if (card && (card.matches(':hover') || card.contains(document.activeElement))) return armPickCard(2000);
    hidePickCard();
  }, ms);
}
function hidePickCard() {
  const card = el('pickCard');
  if (_pickCard) clearTimeout(_pickCard.timer);
  _pickCard = null;
  if (!card || card.hidden) return;
  if (card.contains(document.activeElement)) { try { document.activeElement.blur(); } catch {} }
  card.classList.remove('show');
  card.hidden = true;
}
{
  if (el('pcClose')) el('pcClose').addEventListener('click', hidePickCard);
  if (el('pcAct'))
    el('pcAct').addEventListener('click', () => {
      if (!_pickCard) return;
      // Either way this is the visitor saying "yes, follow my marble" — and
      // if its race is already on (the gate may have opened since the card
      // was drawn), that means now.
      setAutoFollow(true);
      followMineIfRacing();
      renderPickCard();
      armPickCard(2600);
    });
}

// Live placement while your marble races (fed from the getProgress poll,
// throttled to 2 Hz).
let _myLive = null; // { placement, finished }
let _myLiveAt = 0;
function updateMyLive(race, prog) {
  if (followId == null || !prog) return;
  const now = Date.now();
  if (now - _myLiveAt < 500) return;
  _myLiveAt = now;
  const slot = race && race.roster.find((x) => x.marbleId === followId);
  if (!slot) { if (_myLive) { _myLive = null; renderMyMarble(); } return; }
  const order = liveOrder(prog);
  const idx = order.findIndex((p) => p.lane === slot.lane);
  if (idx < 0) return;
  const next = { placement: idx + 1, finished: !!order[idx].finished };
  if (!_myLive || _myLive.placement !== next.placement || _myLive.finished !== next.finished) {
    _myLive = next;
    renderMyMarble();
  }
}

// Everything the status needs, from the model — the rule itself lives in
// the unit-tested UIModel.yourMarbleStatus.
function myStatus() {
  return statusFor(followId, _myLive);
}
// The same rule for any marble: `live` is its { placement, finished } in the
// race on stage when known.
function statusFor(id, live) {
  const st = model.standings.find((m) => m.id === id) || null;
  const cur = currentRace();
  const isLive = cur && !cur.result && startedRaces.has(cur.key);
  const onStage = replaying ? null : cur;
  const racingNow = !!(isLive && onStage && onStage.roster.some((s) => s.marbleId === id));
  const nxt = nextUpcomingRace();
  const upNext = !!(nxt && !startedRaces.has(nxt.key) && nxt.roster && nxt.roster.some((s) => s.marbleId === id));
  const road = roadFor(id);
  const last = road[road.length - 1] || null;
  const inRound = (key) => model.rounds.some((r) => r.key === key && r.races.some((x) => x.roster && x.roster.some((s) => s.marbleId === id)));
  // Its next race with no result yet (the draw is known for every race in a
  // built round), and the race running / announced right now.
  const sched = orderedRaces().find((r) => !r.result && r.roster && r.roster.some((s) => s.marbleId === id)) || null;
  const curInfo = (r) => (r ? { short: raceShort(r), roundKey: r.roundKey, number: r.indexInRound + 1 } : null);
  const announced = cur && !cur.result ? cur : null;
  const ws = wildcardState();
  return UI.yourMarbleStatus({
    standing: st ? st.status : null,
    stage: st ? st.stage : null,
    // The time it holds as fastest runner-up, and how many semifinals could still beat it.
    wildcard: st && (st.stage === 'wildcard-leader' || st.via === 'wildcard') ? { timeSec: st.timeSec == null ? null : st.timeSec, semisToRun: ws ? ws.wildcard.semisToRun : 0 } : null,
    racingNow,
    placement: racingNow && live ? live.placement : null,
    finished: racingNow && live ? live.finished : false,
    upNext,
    nextLabel: nxt ? raceShort(nxt) : '',
    scheduled: curInfo(sched),
    current: curInfo(announced),
    // Between races: the same "next" race the top bar names.
    next: announced ? null : curInfo(nextDrawnRace()),
    lastResult: last ? { roundKey: last.race.roundKey, rank: last.rank, label: raceShort(last.race), dnf: last.timeSec == null } : null,
    drawnIn: { semis: inRound('semis'), final: inRound('final') },
  });
}

function renderMyMarble() {
  const wrap = el('myMarble');
  if (!wrap) return;
  if (followId == null) {
    if (wrap.dataset.key === 'none') return;
    wrap.dataset.key = 'none';
    wrap.innerHTML =
      `<div class="mm cta"><span class="mm-info"><span class="mm-k">Your marble</span>` +
      `<span class="mm-line muted">Pick one to cheer for — it stays yours across tournaments.</span></span>` +
      `<span class="mm-actions"><button class="btn primary" id="mmPick">Pick a marble</button></span></div>`;
    return;
  }
  const st = followedStanding();
  const s = model.standings.length ? myStatus() : { key: 'waiting', tag: 'Loading', line: 'Loading its status…' };
  const tagCls = s.key === 'racing' ? 'live' : s.key === 'out' ? 'out' : s.key === 'champion' || s.key === 'advanced' || s.key === 'finalist' ? 'gold' : s.key === 'next' || s.key === 'wildcard' ? 'info' : '';
  const career = careerLine(followId);
  const no3d = rendererState === 'failed';
  // Only the words change while a race runs (placement, tag): patch them in
  // place so the card's buttons never vanish under a finger or a focus ring.
  const key = [followId, s.key, no3d, st ? st.name : '', skinImgUrl(followId) || ''].join('|');
  if (wrap.dataset.key === key && wrap.querySelector('.mm-line')) {
    const line = wrap.querySelector('.mm-line');
    if (line.textContent !== s.line) line.textContent = s.line;
    if (line.title !== career) line.title = career; // lifetime record, refreshed after every result
    const tag = wrap.querySelector('.mm-k .tag');
    if (tag && tag.textContent !== s.tag) tag.textContent = s.tag;
    const cam = wrap.querySelector('#mmCam');
    if (cam) cam.setAttribute('aria-pressed', followCamOn && camTargetId == null ? 'true' : 'false');
    return;
  }
  wrap.dataset.key = key;
  wrap.innerHTML =
    `<div class="mm${s.key === 'out' ? ' out' : ''}">` +
    `<button class="mm-ballbtn" id="mmBall" aria-label="Change marble" title="Change marble">${swatchHtml(followId, marbleColor(followId), 'sw lg mm-ball')}</button>` +
    `<span class="mm-info"><span class="mm-k"><span class="mm-kt">Your marble</span><span class="tag ${tagCls}">${esc(s.tag)}</span></span>` +
    `<span class="mm-name"><small>#${numOf(followId)}</small>${esc(st ? st.name : marbleNameOf(followId))}</span>` +
    `<span class="mm-line" title="${esc(career)}">${esc(s.line)}</span></span>` +
    `<span class="mm-acts">` +
    (no3d ? '' : `<button class="mm-cam" id="mmCam" aria-pressed="${followCamOn && camTargetId == null ? 'true' : 'false'}" aria-label="Camera: follow my marble" title="Camera follows your marble whenever it races"><span class="dot" aria-hidden="true"></span><span class="lg-only">Camera: follow my marble</span><span class="sm-only">Follow camera</span></button>`) +
    `<button class="btn quiet sm mm-change" id="mmChange" aria-label="Change marble" title="Change marble">Change</button>` +
    `</span></div>`;
}
{
  const wrap = el('myMarble');
  if (wrap)
    wrap.addEventListener('click', (e) => {
      if (e.target.closest('#mmPick') || e.target.closest('#mmChange') || e.target.closest('#mmBall')) { openPicker(); return; }
      if (e.target.closest('#mmCam')) toggleMyFollowCam();
    });
}

// ---- skins helpers ---------------------------------------------------------
// The marble's 2D artwork (from marbles/manifest.json), or null for a plain
// colored ball.
function skinImgUrl(id) {
  if (id == null || !marbleManifest) return null;
  const sk = marbleManifest[id] || marbleManifest[String(id)];
  return sk && sk.img ? String(sk.img) : null;
}
// A round swatch: the lane color, with the marble's artwork circle-cropped on
// top when it has some (the color stays underneath as the loading/fallback).
function swatchHtml(id, color, cls = 'sw') {
  const bg = `style="background:${color || 'var(--gold)'}"`;
  const url = skinImgUrl(id);
  if (!url) return `<span class="${cls}" ${bg}></span>`;
  return `<span class="${cls}" ${bg}><img src="${esc(url)}" alt="" loading="lazy" decoding="async" onerror="this.remove()"></span>`;
}
// The 2D artwork has a margin around the sphere; zooming by --skin-zoom (set
// in viewer.css) makes the marble's own edge meet the circle's edge.
const SKIN_BG_SIZE = 'calc(100% * var(--skin-zoom, 1))';
// Best-known lane color for a marble (its most recent race), else gold.
function marbleColor(id) {
  const races = orderedRaces();
  for (let i = races.length - 1; i >= 0; i--) {
    const s = races[i].roster && races[i].roster.find((x) => x.marbleId === id);
    if (s) return s.color;
  }
  return '#ffcf5c';
}
// Darken a #rrggbb color for the ball's shaded side.
function shadeColor(hex, k) {
  const n = parseInt((hex || '#ffcf5c').replace('#', ''), 16);
  const f = (v) => Math.max(0, Math.min(255, Math.round(v * k)));
  return `rgb(${f(n >> 16)},${f((n >> 8) & 255)},${f(n & 255)})`;
}

// ---- onboarding ------------------------------------------------------------------
// First visit: one card that says what this is and offers the two things to
// do. Dismissed by either action and remembered on this device.
const INTRO_KEY = 'mrIntroDone';
function introDone() {
  if (followId != null) return true;
  try { return localStorage.getItem(INTRO_KEY) === '1'; } catch { return false; }
}
function markIntroDone() {
  try { localStorage.setItem(INTRO_KEY, '1'); } catch {}
  renderHero();
  renderPreRace();
}
function renderHero() {
  const hero = el('pickHero');
  if (!hero) return;
  const show = !introDone() && !replaying && el('pickerModal').hidden && el('howModal').hidden;
  if (hero.hidden !== !show) {
    hero.hidden = !show;
    // While the intro is up it is the one place that asks "pick a marble":
    // the bottom-left card (which says the same thing) steps aside.
    document.body.classList.toggle('hero-open', show);
  }
  if (show) renderHeroPreview();
}
// The five marbles racing now — or, in the countdown, the five about to —
// right inside the intro: one tap picks one. Real lineup or nothing.
let _heroSig = '';
function renderHeroPreview() {
  const wrap = el('heroPreview');
  if (!wrap) return;
  const { racing, next } = pickerLineups();
  const race = racing || next;
  if (!race) {
    if (!wrap.hidden) { wrap.hidden = true; _heroSig = ''; }
    return;
  }
  const w = racing ? {} : waitFor(race);
  const when = racing ? 'Racing now' : w.startsInMs != null ? (w.startsInMs <= 5000 ? 'Starting now' : `Up next · starts in ${fmtClock(w.startsInMs)}`) : 'Up next';
  const label = `${racing ? '<span class="hp-live"><i class="li-dot" aria-hidden="true"></i>LIVE</span>' : ''}<span>${esc(when)} · ${esc(raceShort(race))} — tap one to cheer for it</span>`;
  const lab = el('heroPreviewLabel');
  if (lab.dataset.html !== label) { lab.dataset.html = label; lab.innerHTML = label; }
  const sig = race.key + '|' + race.roster.map((s) => s.marbleId).join(',') + '|' + (marbleManifest ? 1 : 0);
  if (sig !== _heroSig) {
    // A different five: hold taps for a moment so a finger already moving
    // doesn't pick a marble that just appeared under it.
    if (_heroSig && !wrap.hidden) _heroGuardUntil = Date.now() + PICKER_GUARD_MS;
    _heroSig = sig;
    const row = el('heroPreviewRow');
    const hadFocus = row.contains(document.activeElement);
    row.innerHTML = race.roster
      .map((s) => `<button class="hp-m" data-id="${s.marbleId}" aria-label="Cheer for #${numOf(s.marbleId)} ${esc(s.marbleName)}" style="--fc-c:${esc(s.color)}">${swatchHtml(s.marbleId, s.color, 'sw hp-sw')}<span class="hp-num">#${numOf(s.marbleId)}</span><span class="hp-name">${esc(s.marbleName)}</span></button>`)
      .join('');
    if (hadFocus) { try { el('heroPick').focus({ preventScroll: true }); } catch {} }
  }
  wrap.hidden = false;
}
let _heroGuardUntil = 0;
{
  if (el('heroPick')) el('heroPick').addEventListener('click', () => { markIntroDone(); openPicker(); });
  if (el('heroSkip')) el('heroSkip').addEventListener('click', () => { markIntroDone(); try { gameFrame.focus(); } catch {} });
  if (el('heroPreviewRow'))
    el('heroPreviewRow').addEventListener('click', (e) => {
      const b = e.target.closest('.hp-m');
      if (!b || Date.now() < _heroGuardUntil) return;
      const id = Number(b.dataset.id);
      if (!Number.isFinite(id)) return;
      // Same smart selection as the picker; picking is what ends the intro.
      setFollow(id);
      try { gameFrame.focus(); } catch {}
    });
}

// "How it works": the same explanation, on demand from the menu.
let _howOpener = null;
function openHow() {
  const m = el('howModal');
  if (!m) return;
  closeMenu();
  const active = activeRound();
  const strip = UI.stageStrip(active);
  el('howStages').innerHTML = UI.STAGES.map((s, i) => {
    const st = strip[i];
    const count = s.key === 'champion' ? '' : `${s.count} marbles · ${s.races} race${s.races === 1 ? '' : 's'} of 5`;
    return `<li class="${st.state === 'active' ? 'now' : ''}"><i>${i + 1}</i><span><b>${esc(s.label)}${count ? ` <small>· ${count}</small>` : ''}</b><span>${esc(UI.STAGE_RULES[s.key])}</span></span></li>`;
  }).join('');
  _howOpener = document.activeElement;
  m.hidden = false;
  renderHero();
  el('howClose').focus();
}
function closeHow() {
  const m = el('howModal');
  if (!m || m.hidden) return;
  m.hidden = true;
  if (_howOpener && document.contains(_howOpener)) { try { _howOpener.focus(); } catch {} }
  _howOpener = null;
  renderHero();
}
{
  if (el('howClose')) el('howClose').addEventListener('click', closeHow);
  if (el('howDone')) el('howDone').addEventListener('click', () => { markIntroDone(); closeHow(); });
  if (el('howPick')) el('howPick').addEventListener('click', () => { markIntroDone(); closeHow(); openPicker(); });
  const m = el('howModal');
  if (m) m.addEventListener('click', (e) => { if (e.target === m) closeHow(); });
}

// ---- picker --------------------------------------------------------------------
// Four tabs: the five racing now, the five up next (both straight from the
// published draw — a lineup that isn't drawn is never shown), everyone still
// competing, and all 100. The first two are big racer cards; the field tabs
// are the compact grid.
const picker = { tab: 'all', query: '', userTab: false, cheer: false };
let _pickerOpener = null;
let _pickerSig = ''; // what the panel currently shows (tab + marbles)
let _pickerGuardUntil = 0; // taps on the panel are ignored until then (the lineup just changed under the finger)
const PICKER_GUARD_MS = 450;
function pickerLineups() {
  return UI.pickerLineups({ races: orderedRaces(), currentKey: model.currentKey, live: isLiveNow() && !replaying, champion: model.champion });
}
function pickerField() {
  return model.standings.length ? model.standings : Array.from({ length: 100 }, (_, i) => ({ id: i + 1, name: marbleNameOf(i + 1), status: null }));
}
function pickerVisible() {
  const { racing, next } = pickerLineups();
  const race = picker.tab === 'racing' ? racing : picker.tab === 'next' ? next : null;
  return UI.filterMarbles(pickerField(), { filter: picker.tab, query: picker.query, ids: race ? race.roster.map((s) => s.marbleId) : null });
}
const careerOf = (id) => UI.careerStats(_careersState === 'ok' && _careers ? _careers.get(id) || { races: 0, wins: 0, titles: 0 } : null);
const statText = (v, suffix = '') => (v == null ? (_careersState === 'loading' ? '…' : '—') : v + suffix);
// One line for a racer card: live position while it races, the start when
// it's up next.
function featuredStatus(id, race, isRacing) {
  if (isRacing) {
    const live = liveSpot(race, id);
    if (!live) return 'On track';
    return live.finished ? `Finished ${ordinal(live.placement)}` : ordinal(live.placement);
  }
  const w = waitFor(race);
  if (w.startsInMs != null) return w.startsInMs <= 5000 ? 'Starting now' : `Starts in ${fmtClock(w.startsInMs)}`;
  if (w.waitMs) return `Starts in ${UI.waitPhrase(w.waitMs)}`;
  return `Race ${raceOrdinal(race)} of ${TOTAL_RACES}`;
}
function featuredCardHtml(m, race, isRacing) {
  const slot = race.roster.find((s) => s.marbleId === m.id);
  const color = (slot && slot.color) || marbleColor(m.id);
  const c = careerOf(m.id);
  const mine = m.id === followId;
  const label = `#${numOf(m.id)} ${m.name}`;
  return (
    `<div class="fc${mine ? ' sel' : ''}${isRacing ? ' racing' : ''}" role="listitem" data-id="${m.id}" style="--fc-c:${esc(color)}">` +
    `<span class="fc-art">${swatchHtml(m.id, color, 'sw fc-sw')}</span>` +
    `<span class="fc-id"><span class="fc-num">#${numOf(m.id)}</span><span class="fc-name">${esc(m.name)}</span></span>` +
    `<span class="fc-status">${isRacing ? '<span class="fc-live"><i class="li-dot" aria-hidden="true"></i>LIVE</span>' : '<span class="fc-up">Up next</span>'}<b class="fc-pos">${esc(featuredStatus(m.id, race, isRacing))}</b></span>` +
    `<span class="fc-stats">` +
    `<span class="fc-stat"><b>${statText(c.wins)}</b><small>Wins</small></span>` +
    `<span class="fc-stat"><b>${statText(c.titles)}</b><small>Titles</small></span>` +
    `<span class="fc-stat"><b>${statText(c.winPct, '%')}</b><small>Win rate</small></span>` +
    `</span>` +
    `<button class="btn primary fc-cheer" data-id="${m.id}" aria-pressed="${mine ? 'true' : 'false'}" aria-label="${mine ? 'Your marble: ' + esc(label) : 'Cheer for ' + esc(label)}">${mine ? '✓ Your marble' : 'Cheer for me'}</button>` +
    `</div>`
  );
}
// Field-grid status: where the marble stands in this tournament — the shared
// labels (Eligibility.statusLabel), with what only the live screen knows.
//   Racing now · Up next · Awaiting qualifier · Qualified for semifinals ·
//   Wildcard leader · 112.42 s · Through to final · Eliminated · Champion
function marbleStatusLabel(m, sets) {
  return Eligibility.statusLabel(m, { racingNow: sets.racing.has(m.id), upNext: sets.next.has(m.id) });
}
// The marbles on the track now and in the next race, for those labels.
function liveSets(lu = pickerLineups()) {
  return {
    racing: new Set(lu.racing ? lu.racing.roster.map((s) => s.marbleId) : []),
    next: new Set(lu.next ? lu.next.roster.map((s) => s.marbleId) : []),
  };
}
function emptyPickerHtml(tab, q, lu, loaded) {
  const wide = (label, to) => `<button class="btn" data-goto="${to}">${label}</button>`;
  if (q) {
    const where = tab === 'racing' ? ' in the race running now' : tab === 'next' ? ' in the next race' : tab === 'alive' ? ' among the marbles still competing' : '';
    return `<p>No marble matches “${esc(q)}”${where}.</p>` + (tab !== 'all' ? wide('Search all 100 marbles', 'all') : '');
  }
  if (!loaded) return '<p>Loading the live race…</p>' + wide('Browse all 100 marbles', 'all');
  if (model.champion) return `<p>The tournament is complete — 🏆 #${numOf(model.champion.id)} ${esc(model.champion.name)} is champion. A new one starts soon, with all 100 marbles back in.</p>` + wide('Browse all 100 marbles', 'all');
  if (tab === 'racing') {
    const nxt = lu.next;
    const w = nxt ? waitFor(nxt) : {};
    const when = nxt ? ` ${raceShort(nxt)}${w.startsInMs != null ? (w.startsInMs <= 5000 ? ' is starting now' : ` starts in ${fmtClock(w.startsInMs)}`) : ' is next'}.` : '';
    return `<p>No race is running right now.${esc(when)}</p>` + (nxt ? wide('See who’s up next', 'next') : wide('See who’s still competing', 'alive'));
  }
  if (tab === 'next') {
    const round = activeRound();
    const why = round === 'heats' ? 'The semifinal lineups are drawn after the last qualifier.' : round === 'semis' ? 'The final’s lineup is drawn after the last semifinal.' : round === 'final' ? 'This is the last race of the tournament.' : 'The next lineup hasn’t been drawn yet.';
    return `<p>${why}</p>` + (lu.racing ? wide('See who’s racing now', 'racing') : wide('See who’s still competing', 'alive'));
  }
  return tab === 'alive' ? '<p>No marbles are still competing right now.</p>' + wide('Browse all 100 marbles', 'all') : '<p>No marbles to show.</p>';
}
// Render the open picker from the model. Safe to call on every model change
// and every tick: the tab strip, note and counts are patched in place; the
// panel is rebuilt only when WHAT it shows changes (tab, marbles, pick), and
// then focus goes back to the same marble if it is still there. The search
// box and the visitor's typing are never touched.
function renderPicker() {
  const modal = el('pickerModal');
  if (!modal || modal.hidden) return;
  const loaded = model.standings.length > 0;
  const lu = pickerLineups();
  // A default tab follows the lineups ("Up Next" → "Racing Now" as the gate
  // opens, so the same five stay on screen); a chosen tab never moves.
  picker.tab = UI.followPickerTab({ tab: picker.tab, userChosen: picker.userTab, query: picker.query, racing: lu.racing, next: lu.next });
  const tab = picker.tab;
  const alive = loaded ? remainingCount() : null;
  const counts = { racing: lu.racing ? lu.racing.roster.length : null, next: lu.next ? lu.next.roster.length : null, alive, all: 100 };
  for (const t of UI.PICKER_TABS) {
    const b = modal.querySelector(`.pk-tab[data-tab="${t.key}"]`);
    if (!b) continue;
    const on = t.key === tab;
    b.setAttribute('aria-selected', on ? 'true' : 'false');
    b.tabIndex = on ? 0 : -1;
    const n = counts[t.key] != null ? `(${counts[t.key]})` : '';
    const ne = b.querySelector('.pk-tab-n');
    if (ne.textContent !== n) ne.textContent = n;
    const dot = b.querySelector('.pk-live');
    if (dot) dot.hidden = !lu.racing;
  }
  const panel = el('pickerPanel');
  const tabBtn = modal.querySelector(`.pk-tab[data-tab="${tab}"]`);
  if (tabBtn) panel.setAttribute('aria-labelledby', tabBtn.id);

  const q = picker.query.trim();
  const race = tab === 'racing' ? lu.racing : tab === 'next' ? lu.next : null;
  const featured = !!race;
  const list = pickerVisible();

  // Note line: what this view is, and — when the feed is unsure — that it is.
  const connSt = (el('conn') && el('conn').dataset.state) || '';
  let note = '';
  if (picker.cheer && homeId != null) note = `Just for this tournament — #${numOf(homeId)} ${marbleNameOf(homeId)} stays your marble and is back next time.`;
  else if (!loaded) note = 'Loading the field — names are ready, tournament status is on its way.';
  else if (connSt === 'reconnecting' || connSt === 'offline') note = 'Reconnecting to the live race — this is the last lineup received. Your pick is saved either way.';
  else if (model.champion) note = featured || !list.length ? '' : `Tournament complete — #${numOf(model.champion.id)} ${model.champion.name} is champion. Everyone races again next tournament.`;
  else if (tab === 'racing' && race) note = `${raceLabel(race)} · on the track now. ${advanceRule(race)}.`;
  else if (tab === 'next' && race) note = `${raceLabel(race)} · up next. ${advanceRule(race)}.`;
  else if (tab === 'alive') note = alive === 100 ? 'All 100 marbles are still in.' : `${alive} still competing. The rest return next tournament.`;
  else if (tab === 'all') note = 'Marbles marked “Eliminated” return next tournament. You can still choose one as a long-term favorite.';
  const noteEl = el('pickerNote');
  if (noteEl.textContent !== note) noteEl.textContent = note;

  const feat = el('pickerFeatured');
  const grid = el('pickerGrid');
  const empty = el('pickerEmpty');
  const sig = [tab, featured ? race.key : '', featured && tab === 'racing' ? 'r' : '', q.toLowerCase(), list.map((m) => m.id + ':' + (m.stage || m.status || '') + (m.timeSec != null ? '@' + m.timeSec : '')).join(','), followId, marbleManifest ? 1 : 0, _careersState, _careersDataAt, loaded ? 1 : 0, model.champion ? model.champion.id : '', featured ? '' : (lu.racing ? lu.racing.key : '') + '>' + (lu.next ? lu.next.key : '')].join('|');
  if (sig !== _pickerSig) {
    // What is on screen is about to change. Remember the marble that has
    // focus, and hold taps for a moment if cards are being swapped under an
    // open picker (a finger already on its way must not land on a new marble).
    const active = document.activeElement;
    const hadFocus = panel.contains(active) ? active.dataset.id || (active.closest('[data-id]') || {}).dataset?.id || '' : null;
    const swapped = _pickerSig && _pickerSig.split('|').slice(0, 5).join('|') !== sig.split('|').slice(0, 5).join('|');
    if (swapped && !_pickerUserChange) _pickerGuardUntil = Date.now() + PICKER_GUARD_MS;
    _pickerSig = sig;
    feat.hidden = !(featured && list.length);
    grid.hidden = featured || !list.length;
    empty.hidden = !!list.length;
    if (!list.length) {
      feat.innerHTML = '';
      grid.innerHTML = '';
      empty.innerHTML = emptyPickerHtml(tab, q, lu, loaded);
    } else if (featured) {
      grid.innerHTML = '';
      feat.innerHTML = list.map((m) => featuredCardHtml(m, race, tab === 'racing')).join('');
    } else {
      feat.innerHTML = '';
      const sets = liveSets(lu);
      grid.innerHTML = list
        .map((m) => {
          const sl = marbleStatusLabel(m, sets);
          // The leader's time stays in one piece when the label wraps.
          const status = esc(sl.label) + (sl.detail ? ` <span class="pk-status-d">· ${esc(sl.detail)}</span>` : '');
          const cls = (m.status === 'eliminated' ? ' out' : m.status === 'champion' ? ' champ' : '') + (sl.key === 'racing' ? ' live' : '') + (m.id === followId ? ' followed' : '');
          return (
            `<button class="pk${cls}" role="listitem" data-id="${m.id}" aria-pressed="${m.id === followId ? 'true' : 'false'}" aria-label="#${numOf(m.id)} ${esc(m.name)}${sl.text ? ' — ' + esc(sl.text) : ''}"><span class="pk-in">` +
            swatchHtml(m.id, marbleColor(m.id)) +
            `<span class="pk-num">#${numOf(m.id)}</span><span class="pk-name">${esc(m.name)}</span>` +
            `<span class="pk-status">${status}</span></span></button>`
          );
        })
        .join('');
    }
    if (hadFocus != null) {
      // Focus was inside the panel: put it back on the same marble, or — if
      // that marble is no longer shown — on the tab, never on a different one.
      const again = hadFocus && panel.querySelector(`button[data-id="${hadFocus}"]`);
      try { (again || tabBtn || el('pickerClose')).focus({ preventScroll: true }); } catch {}
    }
  } else if (featured) {
    // Same five marbles: only the words move (position, countdown).
    for (const card of feat.children) {
      const pos = card.querySelector('.fc-pos');
      const text = featuredStatus(Number(card.dataset.id), race, tab === 'racing');
      if (pos && pos.textContent !== text) pos.textContent = text;
    }
  } else if (!list.length) {
    // An empty state that names a countdown keeps counting.
    const html = emptyPickerHtml(tab, q, lu, loaded);
    if (empty.innerHTML !== html && !empty.contains(document.activeElement)) empty.innerHTML = html;
  }
  _pickerUserChange = false;
  el('pickerClear').hidden = followId == null;
  el('pickerRandom').disabled = !list.length;
  const foot = followId != null ? `Cheering for #${numOf(followId)} ${marbleNameOf(followId)} — remembered on this device.` : 'Your pick is remembered on this device.';
  if (el('pickerFootNote').textContent !== foot) el('pickerFootNote').textContent = foot;
}
let _pickerUserChange = false; // the next panel change is the visitor's own doing (no tap guard)
function setPickerTab(tab, opts = {}) {
  picker.tab = tab;
  picker.userTab = opts.user !== false;
  _pickerUserChange = true;
  renderPicker();
}
function openPicker(opts = {}) {
  const ov = el('pickerModal');
  if (!ov) return;
  closeMenu();
  closeCamPop();
  closeDrawer();
  closeHow();
  hidePickCard();
  _pickerOpener = document.activeElement;
  const lu = pickerLineups();
  if (opts.tab) { picker.tab = opts.tab; picker.userTab = true; }
  else { picker.tab = UI.defaultPickerTab({ racing: lu.racing, next: lu.next, standings: model.standings, champion: model.champion }); picker.userTab = false; }
  picker.query = '';
  // "Cheer for another racer": the pick stands in for this tournament and the
  // favorite stays (only offered when there is a favorite to keep).
  picker.cheer = !!opts.cheer && homeId != null;
  const pt = el('pickerTitle');
  if (pt) pt.textContent = picker.cheer ? 'Cheer for another racer' : 'Pick your marble';
  const s = el('pickerSearch');
  if (s) s.value = '';
  _pickerSig = '';
  _pickerGuardUntil = 0;
  ov.hidden = false;
  renderPicker();
  renderHero();
  // Lifetime records change as races finish: refresh a stale copy quietly.
  if (mode === 'server' && _careersState !== 'loading' && Date.now() - _careersAt > 120000) loadCareers();
  // With a keyboard at hand, typing a name or number works straight away
  // (Shift+Tab reaches the tabs, Tab the marbles). On touch, focus goes to
  // the selected tab instead — nothing that pops a keyboard over the cards.
  const tabBtn = ov.querySelector('.pk-tab[aria-selected="true"]');
  try {
    if (s && !matchMedia('(pointer: coarse)').matches) s.focus({ preventScroll: true });
    else (tabBtn || el('pickerClose')).focus({ preventScroll: true });
  } catch {}
}
function closePicker() {
  const ov = el('pickerModal');
  if (!ov || ov.hidden) return;
  ov.hidden = true;
  picker.cheer = false;
  renderHero();
  // Focus goes back to whatever opened the picker — unless that has gone (the
  // intro's button leaves with the intro): then to the "your marble" card,
  // which is where the same choice lives from now on. Never to nowhere.
  const shown = (n) => !!n && document.contains(n) && n.getClientRects().length > 0;
  const back = shown(_pickerOpener) ? _pickerOpener : [...document.querySelectorAll('#myMarble button')].find(shown) || el('menuBtn');
  _pickerOpener = null;
  try { if (back) back.focus({ preventScroll: true }); } catch {}
}
function surpriseMe() {
  // Only ever from what is on screen: on "Racing Now" that is the five racers.
  const pool = UI.surprisePool(pickerVisible(), followId);
  if (!pool.length) return false;
  setFollow(pool[(Math.random() * pool.length) | 0].id);
  return true;
}
{
  const modal = el('pickerModal');
  if (el('pickerClose')) el('pickerClose').addEventListener('click', closePicker);
  if (modal) modal.addEventListener('click', (e) => { if (e.target === modal) closePicker(); });
  if (el('pickerSearch')) {
    el('pickerSearch').addEventListener('input', (e) => { picker.query = e.target.value; _pickerUserChange = true; renderPicker(); });
    // Enter picks the marble when the search has narrowed it to exactly one.
    el('pickerSearch').addEventListener('keydown', (e) => {
      if (e.key !== 'Enter') return;
      const list = pickerVisible();
      if (picker.query.trim() && list.length === 1) { e.preventDefault(); setFollow(list[0].id); closePicker(); }
    });
  }
  const tabs = el('pickerTabs');
  if (tabs) {
    tabs.addEventListener('click', (e) => {
      const b = e.target.closest('.pk-tab');
      if (b) setPickerTab(b.dataset.tab);
    });
    // Tab-list keyboard pattern: arrows / Home / End move and select.
    tabs.addEventListener('keydown', (e) => {
      const all = [...tabs.querySelectorAll('.pk-tab')];
      const i = all.indexOf(document.activeElement);
      if (i < 0) return;
      let j = -1;
      if (e.key === 'ArrowRight' || e.key === 'ArrowDown') j = (i + 1) % all.length;
      else if (e.key === 'ArrowLeft' || e.key === 'ArrowUp') j = (i - 1 + all.length) % all.length;
      else if (e.key === 'Home') j = 0;
      else if (e.key === 'End') j = all.length - 1;
      if (j < 0) return;
      e.preventDefault();
      setPickerTab(all[j].dataset.tab);
      all[j].focus();
    });
  }
  const panel = el('pickerPanel');
  if (panel)
    panel.addEventListener('click', (e) => {
      const go = e.target.closest('[data-goto]');
      if (go) { setPickerTab(go.dataset.goto); const t = modal.querySelector('.pk-tab[aria-selected="true"]'); if (t) t.focus(); return; }
      // The whole racer card is the target; its button is the keyboard's way in.
      const b = e.target.closest('.pk, .fc');
      if (!b) return;
      // The lineup changed a moment ago: this tap was aimed at what was there before.
      if (Date.now() < _pickerGuardUntil) return;
      const id = Number(b.dataset.id);
      if (!Number.isFinite(id)) return;
      setFollow(id);
      closePicker();
    });
  if (el('pickerRandom')) el('pickerRandom').addEventListener('click', () => { if (surpriseMe()) closePicker(); });
  if (el('pickerClear'))
    el('pickerClear').addEventListener('click', () => {
      setFollow(null);
      markIntroDone(); // clearing is a choice, not a fresh visit
      showToast('Favorite cleared', null, null);
      closePicker();
    });
  // The picker is a modal dialog: Tab cycles inside it.
  if (modal)
    modal.addEventListener('keydown', (e) => {
      if (e.key !== 'Tab') return;
      const f = [...modal.querySelectorAll('button, input, a[href]')].filter((x) => !x.disabled && x.tabIndex >= 0 && x.offsetParent !== null);
      if (!f.length) return;
      const first = f[0];
      const last = f[f.length - 1];
      if (e.shiftKey && document.activeElement === first) { e.preventDefault(); last.focus(); }
      else if (!e.shiftKey && document.activeElement === last) { e.preventDefault(); first.focus(); }
    });
}

// ---- "watch latest race" replay -------------------------------------------
// Between races, re-run a previous race from its seeds (it's deterministic —
// the replay IS the race). Cancelled automatically the moment the next live
// race needs the stage.
async function startLatestReplay() {
  return startReplayOf(lastDoneRace());
}
// 'recorded' when the stage has no 3D and the replay is the recorded finishing
// order on the fallback panel; '3d' when the race is re-run from its seeds.
let _replayMode = '3d';
async function startReplayOf(last) {
  if (replaying) return;
  const cur = currentRace();
  const msToLive = cur && !cur.result && cur.scheduledStart ? toLocal(cur.scheduledStart) - Date.now() : Infinity;
  // The tested rule (UIModel.replayRequest) decides what a replay press does
  // on this stage; every branch answers the press right away.
  const req = UI.replayRequest({ mode, rendererState, race: last, msToLive });
  if (req.action === 'unavailable' || req.action === 'wait') {
    showToast(req.reason, null, null);
    announce(req.reason);
    return;
  }
  celStopAll('race');
  replaying = true;
  _replayRace = last;
  interludeSync(); // a replay is a race: it takes the camera from the gap
  _replayMode = req.action === 'fallback' ? 'recorded' : '3d';
  el('replayChipText').textContent = `▶ Replay · ${raceLabel(last)}${_replayMode === 'recorded' ? ' · recorded result' : ''}`;
  el('replayChip').hidden = false;
  el('preRace').hidden = true;
  hideMoment();
  closeDrawer();
  renderHero();
  renderTopBar();
  if (_replayMode === 'recorded') {
    renderStageFallback();
    announce(`Replay of ${raceLabel(last)}: ${req.reason}`);
    return;
  }
  showToast(`▶ Replay · ${raceShort(last)}${req.action === 'play-when-ready' ? ' — loading the 3D track…' : ''}`, null, null);
  const a = await whenApiReady();
  if (!replaying || _replayRace !== last || _replayMode !== '3d') return; // exited, or the stage failed meanwhile
  a.newCourse(last.trackSeed, last.courseGen || 1); // hard reset even on the same track: clean gate start
  builtTrack = courseKey(last);
  applyRaceSkins(a, last);
  try {
    if (a.setDisplayNames)
      a.setDisplayNames(Object.fromEntries(last.roster.map((s) => [s.lane, s.marbleName])));
  } catch {}
  applyFollow(last);
  a.startRace(last.raceSeed, 0);
  raceStartedAt = Date.now();
  resultAtMs = 0;
  if (tvMode && _director) _director.reset();
  _boardKey = null;
}
function stopReplay(restoreStage) {
  if (!replaying) return;
  replaying = false;
  _replayRace = null;
  _replayMode = '3d';
  el('replayChip').hidden = true;
  hideRaceBoard();
  renderHero();
  if (restoreStage) {
    const a = api();
    const cur = currentRace();
    if (a && cur && !cur.result && rendererState === 'ready') {
      a.newCourse(cur.trackSeed, cur.courseGen || 1);
      builtTrack = courseKey(cur);
      applyFollow(cur);
    }
    renderAll();
  }
  renderTopBar();
  renderPreRace();
  renderStageFallback();
}

// ---- between-races card ------------------------------------------------------
// Clock/countdown formatting + display strings live in the shared, unit-tested
// module (public/event-state.js) so browser UI and node tests agree exactly.
const fmtClock = window.UIState.fmtClock;

// The last race the marble actually ran (for the eliminated story).
function eliminationInfo(id) {
  const raced = orderedRaces().filter((r) => r.result && r.roster && r.roster.some((s) => s.marbleId === id));
  const last = raced[raced.length - 1];
  if (!last) return null;
  const i = last.result.findIndex((x) => x.marbleId === id);
  const row = i >= 0 ? last.result[i] : null;
  return { label: raceLabel(last), rank: row ? row.rank || i + 1 : null, race: last };
}
// A marble's road through THIS tournament: one entry per race it ran.
function roadFor(id) {
  return orderedRaces()
    .filter((r) => r.result && r.roster && r.roster.some((s) => s.marbleId === id))
    .map((r) => {
      const row = r.result.find((x) => x.marbleId === id);
      return { race: r, rank: row ? row.rank : null, timeSec: row ? row.timeSec : null };
    });
}

// ONE source of truth for "what is happening right now". The top bar, the
// between-races card and the countdown all read this.
// States: LOADING | BETWEEN_RACES | COUNTDOWN | STARTING | LIVE | DELAYED |
//         STALE | RECONNECTING | OFFLINE | TOURNAMENT_COMPLETE
const STALE_MS = 180000;
let _betweenSince = 0;
function eventState() {
  const connSt = (el('conn') && el('conn').dataset.state) || 'connecting';
  if (connSt === 'reconnecting') return 'RECONNECTING';
  if (model.champion) return 'TOURNAMENT_COMPLETE';
  if (connSt === 'offline' && !model.rounds.length) return 'OFFLINE';
  if (isLiveNow()) return 'LIVE';
  if (mode === 'server' && lastMsgAt && Date.now() - lastMsgAt > STALE_MS) return 'STALE';
  if (!model.rounds.length) return 'LOADING';
  const nxt = nextUpcomingRace();
  if (nxt && nxt.scheduledStart) {
    const rem = toLocal(nxt.scheduledStart) - Date.now();
    if (rem <= -8000) return 'DELAYED'; // start well past due, race never began
    if (rem <= 5000) return 'STARTING';
    return 'COUNTDOWN';
  }
  return 'BETWEEN_RACES';
}

// Presentation per state: eyebrow, primary (from the tested formatter),
// secondary copy, and the top-bar ring's text when no countdown is running.
function stateView() {
  const st = eventState();
  const nxt = nextUpcomingRace();
  const at = nxt && nxt.scheduledStart ? toLocal(nxt.scheduledStart) : null;
  const primary = window.UIState.getNextRaceDisplay({ eventState: st, nextRaceAt: at, now: Date.now() });
  const quietMin = lastMsgAt ? Math.max(1, Math.round((Date.now() - lastMsgAt) / 60000)) : 0;
  switch (st) {
    case 'LOADING':
      return { st, eyebrow: 'Connecting', primary: 'Loading the tournament…', secondary: '', cd: '…' };
    case 'COUNTDOWN':
    case 'STARTING':
      return { st, eyebrow: 'Next up', primary, secondary: nxt ? raceLabel(nxt) : '', cd: null };
    case 'LIVE':
      return { st, eyebrow: '', primary, secondary: '', cd: null }; // card hidden; ring says LIVE
    case 'DELAYED':
      return { st, eyebrow: 'Delayed', primary, secondary: 'The start is overdue — waiting for the server', cd: '…' };
    case 'STALE':
      return { st, eyebrow: 'Live feed quiet', primary, secondary: `No update from the server for ${quietMin} min — still connected, still trying`, cd: '…' };
    case 'RECONNECTING':
      return { st, eyebrow: 'Reconnecting', primary, secondary: 'The tournament keeps running on the server', cd: '…' };
    case 'OFFLINE':
      return { st, eyebrow: 'Offline', primary, secondary: 'No live data right now', cd: '…' };
    case 'TOURNAMENT_COMPLETE':
      return {
        st,
        eyebrow: 'Tournament complete',
        primary: model.champion ? `🏆 ${model.champion.name} is champion` : primary,
        secondary: 'A new tournament starts soon — all 100 marbles return',
        cd: '🏁',
      };
    default: {
      // Result in, next race not yet announced: the server is drawing and
      // probing the next course. If that takes unusually long, say so rather
      // than promising "shortly" forever.
      if (!_betweenSince) _betweenSince = Date.now();
      const waited = Date.now() - _betweenSince;
      if (mode === 'server' && waited > 60000) {
        return { st: 'BETWEEN_RACES', eyebrow: 'Between races', primary: 'Waiting for the next race…', secondary: `The server hasn't announced it yet (${Math.round(waited / 60000)} min)`, cd: '…' };
      }
      // Name the next race the way the top bar does, so the two agree.
      const up = nextDrawnRace();
      return { st: 'BETWEEN_RACES', eyebrow: 'Between races', primary, secondary: up ? `Next: ${raceShort(up)} · Preparing the course` : 'Preparing the next course', cd: '…' };
    }
  }
}

// Per-second update of the countdown sentence + the top-bar ring fallback.
// Screen-reader policy: the ticking text is NOT a live region. Only meaningful
// milestones are announced, once each per race.
let _announced = { key: null, min: false, ten: false };
function tickPreRaceCountdown() {
  const v = stateView();
  if (v.st !== 'BETWEEN_RACES') _betweenSince = 0;
  if (v.cd !== null && !isLiveNow()) {
    const num = el('countdown');
    if (num) num.textContent = v.cd;
  }
  if (v.st === 'COUNTDOWN' || v.st === 'STARTING') {
    const nxt = nextUpcomingRace();
    if (nxt && nxt.scheduledStart) {
      if (_announced.key !== nxt.key) _announced = { key: nxt.key, min: false, ten: false };
      const rem = toLocal(nxt.scheduledStart) - Date.now();
      if (!_announced.min && rem <= 60000 && rem > 55000) {
        _announced.min = true;
        announce(`One minute to ${raceLabel(nxt)}.`);
      }
      if (!_announced.ten && rem <= 10000 && rem > 5000) {
        _announced.ten = true;
        announce('Ten seconds to the next race.');
      }
    }
  }
  // With no 3D the stage list carries the countdown and phase too; keep it
  // current between races (live positions arrive from trackTick). Same
  // ticker, no extra timer; the renderer skips unchanged markup.
  if (rendererState === 'failed' && !isLiveNow()) renderStageFallback();
  const panel = el('preRace');
  if (!panel) return;
  if (panel.hidden) {
    // Re-evaluate as soon as the course's construction show is over.
    if (v.st !== 'LIVE' && !courseAssembling()) renderPreRace();
    if (panel.hidden) return;
  }
  if (document.body.classList.contains('paused')) return;
  if (v.st === 'TOURNAMENT_COMPLETE') return; // static copy set by renderPreRace
  el('prState').textContent = v.eyebrow;
  el('prTitle').textContent = v.primary;
  el('prFlavor').textContent = v.secondary;
  syncPrMini();
  if (drawerOpen && drawerTab === 'race' && (v.st === 'COUNTDOWN' || v.st === 'STARTING')) renderDrawerCountdown();
}

// ---- minimize (✕) --------------------------------------------------------------
let preRaceMin = false;
function setPreRaceMin(on) {
  preRaceMin = !!on;
  renderPreRace();
  const target = el(preRaceMin ? 'prMini' : 'prClose');
  if (target && !el('preRace').hidden && !target.hidden) target.focus({ preventScroll: true });
}
function syncPrMini() {
  const t = el('prMiniText');
  if (t) t.textContent = el('prTitle').textContent || 'Race info';
}
setInterval(tickPreRaceCountdown, 1000);
// The picker, the intro's preview and the pick card show live words too
// (position, "starts in 0:21"): the same once-a-second beat keeps them
// current. Each one patches text in place and skips unchanged markup.
setInterval(() => {
  renderPicker();
  if (!el('pickHero').hidden) renderHeroPreview();
  renderPickCard();
}, 1000);

// True while the game is still building a course or popping its pieces into
// place — the info card waits so the construction show plays unobstructed.
function courseAssembling() {
  try {
    const a = api();
    return !!(a && a.isConstructing && a.isConstructing());
  } catch {
    return false;
  }
}

function stagesHtml(compact) {
  const strip = UI.stageStrip(activeRound());
  return strip
    .map((s) => `<span class="stg ${s.state}">${esc(compact ? s.short : s.label)}</span>`)
    .join('<span class="stg-arrow" aria-hidden="true">›</span>');
}

function renderPreRace() {
  const panel = el('preRace');
  if (!panel) return;
  const celebrating = celResultActive() || cerActive();
  const heroUp = !el('pickHero').hidden;
  const momentUp = !el('moment').hidden;
  // While the 3D track loads, the loading screen is the only thing on the
  // stage; the card returns with the first frame (or the failure panel
  // takes over). The countdown tick re-evaluates this every second.
  if (isLiveNow() || replaying || celebrating || heroUp || momentUp || rendererState !== 'ready') {
    panel.hidden = true;
    return;
  }
  if (courseAssembling()) {
    panel.hidden = true;
    return;
  }
  panel.hidden = false;

  if (model.champion) preRaceMin = false; // the champion card always unfolds
  el('prCard').hidden = preRaceMin;
  el('prMini').hidden = !preRaceMin;

  const state = el('prState');
  const title = el('prTitle');
  const flavor = el('prFlavor');
  const starters = el('prStarters');
  el('prStages').innerHTML = stagesHtml(true);
  el('prRemaining').textContent = UI.remainingLine({ standings: model.standings, champion: model.champion, activeRound: activeRound() });
  const latest = !!lastDoneRace() && mode === 'server';
  el('watchLatestBtn').hidden = !latest;
  if (el('viewChampBtn')) el('viewChampBtn').hidden = !(model.champion && cerFinal() && cerFinal().result);

  if (model.champion) {
    state.textContent = 'Tournament complete';
    title.textContent = `🏆 ${model.champion.name} is champion`;
    flavor.textContent = 'A new tournament starts soon — all 100 marbles return';
    starters.innerHTML = '';
    el('prGuessLabel').hidden = true;
    syncPrMini();
    return;
  }
  if (document.body.classList.contains('paused')) {
    state.textContent = 'Short break';
    title.textContent = 'Racing resumes soon';
    flavor.textContent = 'The tournament is paused by the organiser';
    starters.innerHTML = '';
    el('prGuessLabel').hidden = true;
    syncPrMini();
    return;
  }

  const v = stateView();
  state.textContent = v.eyebrow;
  title.textContent = v.primary;
  flavor.textContent = v.secondary;
  syncPrMini();
  if (v.st === 'STARTING') el('watchLatestBtn').hidden = true;
  // Call the winner: the five starters are tappable — backing one makes it
  // your marble (same persistence as the picker).
  const nxt = nextUpcomingRace();
  const showStarters = nxt && nxt.roster && (v.st === 'COUNTDOWN' || v.st === 'STARTING');
  el('prGuessLabel').hidden = !showStarters;
  starters.innerHTML = showStarters
    ? nxt.roster
        .map((s) => {
          const mine = s.marbleId === followId;
          return (
            `<button class="um" data-guess="${s.marbleId}" aria-pressed="${mine ? 'true' : 'false'}" title="Cheer for ${esc(s.marbleName)}">` +
            swatchHtml(s.marbleId, s.color) + `<span>${esc(s.marbleName)}</span></button>`
          );
        })
        .join('')
    : '';
}

// ---- call-the-winner bookkeeping -------------------------------------------
function recordGuess(raceKey, marbleId) {
  try { localStorage.setItem('marbleGuess', JSON.stringify({ raceKey, marbleId })); } catch {}
}
function checkGuess(race) {
  let g = null;
  try { g = JSON.parse(localStorage.getItem('marbleGuess') || 'null'); } catch {}
  if (!g || !race || g.raceKey !== race.key || !race.result || !race.result[0]) return;
  try { localStorage.removeItem('marbleGuess'); } catch {}
  if (race.result[0].marbleId === g.marbleId) {
    flashOverlay('Called it!');
    announce(`You called it — ${race.result[0].marbleName} wins!`);
  }
}

function renderAll() {
  renderTopBar();
  renderHero();
  renderMyMarble();
  const mpReplay = el('mpReplay');
  if (mpReplay) mpReplay.hidden = !(mode === 'server' && lastDoneRace());
  renderPreRace();
  renderDrawer();
  renderStageFallback();
  renderPicker();
  renderPickCard();
  preloadRaceSkins();
}

// Warm the game's model cache ahead of time: the race in progress or up next,
// plus the one after it. Called on every model update — the game dedupes.
let _preloadedKey = '';
function preloadRaceSkins() {
  if (!marbleManifest) return;
  const a = api();
  if (!a || typeof a.preloadSkins !== 'function') return;
  const cur = currentRace();
  const upcoming = orderedRaces().filter((r) => !r.result && r.roster);
  const races = cur && !cur.result && cur.roster ? [cur, ...upcoming.filter((r) => r !== cur)] : upcoming;
  const ahead = window.matchMedia && window.matchMedia('(pointer: coarse)').matches ? 1 : 2;
  const urls = [];
  for (const r of races.slice(0, ahead)) {
    for (const s of r.roster) {
      const sk = marbleManifest[s.marbleId] || marbleManifest[String(s.marbleId)];
      if (sk && sk.glb && !urls.includes(sk.glb)) urls.push(sk.glb);
    }
  }
  const key = urls.join('|');
  if (!urls.length || key === _preloadedKey) return;
  _preloadedKey = key;
  try { a.preloadSkins(urls); } catch {}
}

// ---- public contribution -------------------------------------------------------
// Every viewer quietly contributes 32 random bytes to the next race seed during
// the announce window (one per IP; the server folds them all in at the gate).
let _mySeeds = {}; // raceKey -> hex
async function submitClientSeed(race, win) {
  if (mode !== 'server' || !race || !win || !win.endpoint || !window.crypto) return;
  try {
    const bytes = new Uint8Array(32);
    crypto.getRandomValues(bytes);
    const seed = [...bytes].map((b) => b.toString(16).padStart(2, '0')).join('');
    const r = await fetch(win.endpoint, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ seed }) });
    const d = await r.json().catch(() => null);
    if (d && d.ok && d.accepted) _mySeeds[race.key] = seed;
  } catch {}
}

// ---- message handling ----------------------------------------------------

function ingestSnapshot(msg) {
  clockOffset = msg.serverNow - Date.now();
  leadMs = msg.announceLeadMs || leadMs;
  const prevKey = celTourKey();
  model.tournamentId = msg.tournament ? msg.tournament.id : null;
  model.commit = (msg.tournament && msg.tournament.commit) || null;
  model.completedAt = msg.tournament && msg.tournament.completedAt ? toLocal(msg.tournament.completedAt) : null;
  model.nextAt = msg.tournament && msg.tournament.nextAt ? toLocal(msg.tournament.nextAt) : null;
  model.rounds = msg.rounds;
  model.marbles = msg.marbles;
  model.champion = msg.tournament.champion;
  model.racesByKey.clear();
  for (const round of msg.rounds)
    for (const race of round.races) model.racesByKey.set(race.key, race);
  // The snapshot is the whole truth as of now: a result that was waiting for
  // the local replay is in it already, and must not be applied a second time.
  if (_pendingResult) { clearInterval(_pendingResult.timer); _pendingResult = null; }
  refreshStandings();
  noteResultsSeen();
  for (const race of model.racesByKey.values()) if (race.result) startedRaces.add(race.key);

  if (typeof msg.paused === 'boolean') reflectServerPaused(msg.paused);
  hideMoment();

  const cur = msg.current;
  model.currentKey = cur ? cur.raceKey : null;
  renderAll();
  // A different tournament (the next one, or the same number after a reset).
  const key = celTourKey();
  if (prevKey != null && key != null && prevKey !== key) onNewTournament();
  else if (!model.champion) cerEnd('new'); // a ceremony belongs to a finished tournament
  syncCheer();
  // The champion is in and this screen has not had its ceremony: join it where
  // everyone else is by now (or show the title card, or nothing if a race is due).
  if (model.champion) { cerRefresh(); cerBegin('late'); }
  celRebudget();
  if (cur && (cur.phase === 'announced' || cur.phase === 'running')) {
    const race = model.racesByKey.get(cur.raceKey);
    if (race && !race.result) scheduleStart(race);
  }
}

// Past champions — server-recorded history, newest first. Shown in the
// drawer's History tab with honest loading / error / empty states.
let _champs = { state: 'idle', rows: [] }; // idle | loading | ok | error
async function loadChampions() {
  if (mode === 'local') { _champs = { state: 'unavailable', rows: [] }; renderDrawer(); return; }
  _champs = { state: 'loading', rows: _champs.rows };
  renderDrawer();
  try {
    const r = await fetch('/api/champions?limit=8', { cache: 'no-store' });
    if (!r.ok) throw new Error('HTTP ' + r.status);
    const d = (await r.json()) || {};
    _champs = { state: 'ok', rows: d.champions || [] };
  } catch {
    _champs = { state: 'error', rows: _champs.rows };
  }
  renderDrawer();
}

// ---- moments: survive / eliminated / wildcard ------------------------------------
let _moTimer = 0;
function momentKey(tag) {
  return 'mrMoment:' + (model.tournamentId != null ? model.tournamentId : 'local') + ':' + tag;
}
function momentSeen(tag) {
  try { return sessionStorage.getItem(momentKey(tag)) === '1'; } catch { return false; }
}
function markMomentSeen(tag) {
  try { sessionStorage.setItem(momentKey(tag), '1'); } catch {}
}
function showMoment({ kicker, title, sub, actions, tone, holdMs }) {
  const box = el('moment');
  if (!box) return;
  clearTimeout(_moTimer);
  el('moKicker').textContent = kicker || '';
  el('moTitle').textContent = title || '';
  el('moSub').innerHTML = sub || '';
  el('moActions').innerHTML = (actions || [])
    .map((a) => `<button class="btn${a.primary ? ' primary' : ''}" data-act="${a.act}">${a.label}</button>`)
    .join('');
  box.className = 'moment ' + (tone || '');
  box.hidden = false;
  requestAnimationFrame(() => box.classList.add('show'));
  renderPreRace();
  announce(`${title}. ${(sub || '').replace(/<[^>]+>/g, '')}`);
  if (holdMs) _moTimer = setTimeout(hideMoment, holdMs);
}
function hideMoment() {
  const box = el('moment');
  if (!box || box.hidden) return;
  clearTimeout(_moTimer);
  box.classList.remove('show');
  setTimeout(() => { box.hidden = true; renderPreRace(); }, 300);
}
{
  const box = el('moment');
  if (box)
    box.addEventListener('click', (e) => {
      const b = e.target.closest('[data-act]');
      if (b) {
        const act = b.dataset.act;
        hideMoment();
        if (act === 'survivor') openPicker({ tab: 'alive', cheer: true });
        else if (act === 'replay') {
          const e2 = eliminationInfo(followId);
          if (e2 && e2.race) startReplayOf(e2.race);
        }
        return;
      }
      if (e.target === box) hideMoment();
    });
}
// Who is in and who is out, on THIS screen: the shared rule
// (public/eligibility.js) over the bracket and the results revealed here. The
// same list feeds the picker, the bracket, the counts, your marble's card,
// the pre-race panel and the celebration cards, so they cannot disagree — and
// a result still waiting for the local replay changes nothing until it lands.
let _elig = null;
function refreshStandings() {
  if (!model.marbles || !model.marbles.length) { _elig = null; model.standings = []; return; }
  _elig = Eligibility.compute({ marbles: model.marbles, rounds: model.rounds, champion: model.champion });
  model.standings = _elig.list;
}
// The wildcard race as it stands (leader, time, semifinals still to run).
function wildcardState() {
  if (!_elig || _elig.list !== model.standings) _elig = model.marbles && model.marbles.length ? Eligibility.compute({ marbles: model.marbles, rounds: model.rounds, champion: model.champion }) : null;
  return _elig;
}
// The number every "N still competing" reads: the marbles still in, or the
// one champion.
function remainingCount() {
  return Eligibility.remainingCount(model.standings);
}

// ---- one result, counted once ------------------------------------------------
// Every result this screen has taken in, by tournament and race. A result that
// arrives twice (a repeated event, a reconnect's snapshot followed by the
// event it already contained) is not announced, celebrated or counted again.
const _resultsSeen = new Set();
const resultId = (raceKey) => model.tournamentId + '|' + raceKey;
// A snapshot is the whole bracket: the record starts over from it (so a new
// tournament — even one reusing a number after a reset — starts clean).
function noteResultsSeen() {
  _resultsSeen.clear();
  for (const race of model.racesByKey.values()) if (race.result) _resultsSeen.add(resultId(race.key));
}

// ---- result reveal, in step with the local replay ---------------------------
function applyRaceResult(race, msg) {
  // The race this result belongs to, as the model holds it now (a snapshot
  // may have replaced the object since the result was set aside).
  const held = model.racesByKey.get(msg.raceKey);
  if (held) race = held;
  const repeat = _resultsSeen.has(resultId(msg.raceKey));
  if (race && !race.result) race.result = msg.result;
  _resultsSeen.add(resultId(msg.raceKey));
  refreshStandings(); // from the bracket itself — never a copy that can lag a draw
  if (repeat) { renderAll(); return; } // already shown: nothing to announce twice
  // A confirmed result changes lifetime records (wins, podiums, races): the
  // server has stored it before sending it, so ask for the new numbers now.
  refreshCareersSoon();
  justRevealed = msg.raceKey;
  renderAll();
  justRevealed = null;
  if (race && race.result && race.result[0]) announce(`${race.result[0].marbleName} wins ${raceLabel(race)}.`);
  checkGuess(race);
  onRaceResult(race);
}
// True while this race is playing on the stage here and a marble the server
// saw finish hasn't crossed the line locally yet (DNFs are never waited for).
function localReplayStillRunning(race, result) {
  if (!race || replaying || race.key !== model.currentKey || !startedRaces.has(race.key)) return false;
  const a = api();
  if (!a || !a.getProgress || !race.roster) return false;
  let prog;
  try { prog = a.getProgress(); } catch { return false; }
  if (!prog || !prog.length) return false;
  const finishedLanes = new Set(prog.filter((p) => p.finished).map((p) => p.lane));
  for (const r of result || []) {
    if (r.timeSec == null) continue;
    const slot = race.roster.find((s) => s.slot === r.slot);
    if (slot && !finishedLanes.has(slot.lane)) return true;
  }
  return false;
}
let _pendingResult = null;
function deferRaceResult(race, msg) {
  if (_pendingResult) clearInterval(_pendingResult.timer);
  const deadline = Date.now() + 20000;
  const timer = setInterval(() => {
    const p = _pendingResult;
    if (!p || p.race !== race) return clearInterval(timer);
    const stillRunning = localReplayStillRunning(race, msg.result);
    if (stillRunning && Date.now() < deadline && race.key === model.currentKey) return;
    clearInterval(timer);
    _pendingResult = null;
    applyRaceResult(race, msg);
  }, 200);
  _pendingResult = { race, msg, timer };
}

function onRaceResult(race) {
  if (!race || !race.result) return;
  _ilResultAt = Date.now(); // the between-race camera waits out the finish
  if (race.key === model.currentKey || (_replayRace && _replayRace.key === race.key)) resultAtMs = Date.now();
  // The race a camera target was picked for is over.
  if (camTargetId != null && race.key === model.currentKey) { camTargetId = null; syncCamUI(); }
  // The winner's card, or the championship ceremony after the final
  // (celebration.js). It also carries your marble's own result in that race.
  celOnResult(race);
}
// A new round was drawn. For the final that settles the wildcard: the fastest
// semifinal runner-up is known only now, and is only named from here on.
function onRoundBuilt(round) {
  if (!round || round.key !== 'final') return;
  celRefreshResult(); // a semifinal card on screen is brought up to date
  if (followId == null) return;
  const st = CM.wildcardStatus(followId, celSemis(), celFinalRoster());
  if (st.state !== 'confirmed' && st.state !== 'missed') return; // not a runner-up: nothing to resolve
  resolveWildcardMoment(model.tournamentId, st.state, 0);
}
// The last semifinal's card normally tells your marble's wildcard news. This
// is for a screen where no card will (no room for it, a replay on, a refresh).
function resolveWildcardMoment(tid, state, tries) {
  if (tid !== model.tournamentId || followId == null || momentSeen('wildcard')) return;
  if (celCardTellsWildcard()) return markMomentSeen('wildcard');
  // The last semifinal's result may still be on its way to this screen, and
  // its card pauses before it shows: look again before speaking over it.
  if ((_pendingResult && tries < 14) || tries < 4) {
    setTimeout(() => resolveWildcardMoment(tid, state, tries + 1), 700);
    return;
  }
  markMomentSeen('wildcard');
  if (state === 'missed' && momentSeen('wc-out')) return; // already told it was out of the running
  if (celResultActive() || cerActive() || isLiveNow()) return; // never over another celebration or a race
  const name = `#${numOf(followId)} ${marbleNameOf(followId)}`;
  if (state === 'confirmed') {
    showMoment({ tone: 'good', kicker: 'Wildcard', title: `${name} reaches the final`, sub: `Fastest runner-up of the semifinals<span class="mo-count">${remainingCount()} marbles remain</span>`, actions: [{ label: 'Keep watching', act: 'close', primary: true }], holdMs: 7000 });
  } else {
    showMoment({ tone: 'bad', kicker: 'Wildcard missed', title: `${name} is out`, sub: `A faster runner-up took the last place in the final — it's back next tournament<span class="mo-count">${remainingCount()} marbles remain</span>`, actions: [{ label: 'Cheer for another racer', act: 'survivor', primary: true }, { label: 'Keep cheering', act: 'close' }], holdMs: 12000 });
  }
}
// A fresh tournament began: everyone's back in, including your marble.
function onNewTournament() {
  hideMoment();
  celStopAll('new');
  picker.userTab = false; // the open picker goes back to following the lineups
  // A stand-in was for the last tournament: your own marble is back.
  if (_cheer) {
    _cheer = null;
    saveFollow();
    if (followId !== homeId) { followId = homeId; refreshFollowUi(); }
  }
  if (followId != null) {
    const st = followedStanding();
    if (st) showToast(`New tournament — #${numOf(followId)} ${st.name} is back in the field`, marbleColor(followId), followId, 4000);
  }
}

// Reflect the SERVER's paused state (admin-driven) in the viewer UI.
function reflectServerPaused(paused) {
  document.body.classList.toggle('paused', paused);
  renderTopBar();
  renderPreRace();
}

function onMessage(msg) {
  switch (msg.type) {
    case 'snapshot':
      ingestSnapshot(msg);
      break;
    case 'round_built':
      if (msg.round) {
        for (const race of msg.round.races) upsertRace(race);
        refreshStandings(); // the final's draw settles who is still in
        renderAll();
        onRoundBuilt(model.rounds.find((r) => r.key === msg.round.key));
      }
      break;
    case 'race_announced': {
      clockOffset = msg.serverNow - Date.now();
      leadMs = msg.announceLeadMs || leadMs;
      const race = msg.race;
      upsertRace(race);
      model.currentKey = race.key;
      startedRaces.delete(race.key);
      renderAll();
      scheduleStart(race);
      celRebudget(); // a celebration on screen is gone before this start
      submitClientSeed(race, msg.clientSeedWindow);
      break;
    }
    case 'race_start': {
      clockOffset = msg.serverNow - Date.now();
      const race = model.racesByKey.get(msg.raceKey);
      if (race) {
        if (msg.trackSeed != null) race.trackSeed = msg.trackSeed;
        if (msg.raceSeed != null) race.raceSeed = msg.raceSeed;
        if (msg.publicContribution) {
          race.publicContribution = msg.publicContribution;
          race.publicSource = msg.publicSource;
          race.clientSeeds = msg.clientSeeds || [];
          race.beacon = msg.beacon || null;
        }
        startReplay(race);
      }
      break;
    }
    case 'race_result': {
      const race = model.racesByKey.get(msg.raceKey);
      // Sent twice (or already in the snapshot a reconnect brought): once is enough.
      if (_resultsSeen.has(resultId(msg.raceKey)) || (_pendingResult && _pendingResult.msg.raceKey === msg.raceKey)) break;
      if (race && localReplayStillRunning(race, msg.result)) {
        deferRaceResult(race, msg);
        break;
      }
      applyRaceResult(race, msg);
      break;
    }
    case 'paused':
      reflectServerPaused(!!msg.paused);
      break;
    case 'no_tournament':
      goLocal();
      break;
    case 'tournament_complete':
      model.champion = msg.champion;
      refreshStandings(); // the champion, and everyone else out
      model.currentKey = null;
      if (msg.serverNow) clockOffset = msg.serverNow - Date.now();
      model.completedAt = msg.completedAt ? toLocal(msg.completedAt) : Date.now();
      model.nextAt = msg.nextAt ? toLocal(msg.nextAt) : null;
      resultAtMs = resultAtMs || Date.now();
      renderAll();
      loadChampions();
      loadCareers();
      // The ceremony began with the final's result; now the title is official
      // and the time left is known. (A screen that had no result to start
      // from begins here.)
      cerRefresh();
      cerBegin('late');
      celRebudget();
      if (msg.champion) announce(`${msg.champion.name} is the tournament champion!`);
      break;
  }
}

function upsertRace(race) {
  model.racesByKey.set(race.key, race);
  let round = model.rounds.find((r) => r.key === race.roundKey);
  if (!round) {
    round = { key: race.roundKey, title: race.roundTitle, races: [] };
    model.rounds.push(round);
  }
  const i = round.races.findIndex((r) => r.key === race.key);
  if (i >= 0) round.races[i] = race;
  else {
    round.races.push(race);
    round.races.sort((a, b) => a.indexInRound - b.indexInRound);
  }
}

// ---- local (serverless) mode --------------------------------------------
// When there's no WebSocket server (e.g. a static host), the browser runs the
// whole tournament itself: builds the bracket, announces each race, drives the
// real race in the iframe, reads the finishing order back out of the game,
// records it, and advances — looping forever. Fully deterministic, no backend.

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const LOCAL_FAST = new URLSearchParams(location.search).has('fast');
const LOCAL_LEAD_MS = LOCAL_FAST ? 800 : 10000;
const LOCAL_GAP_MS = LOCAL_FAST ? 500 : 3000;
const LOCAL_CHAMPION_HOLD_MS = 16200; // the champion's time on screen before the next local tournament

function syncRounds(T) {
  model.rounds = T.rounds.map((r) => ({ key: r.key, title: r.title, idx: r.idx, races: r.races }));
  model.marbles = T.marbles;
  model.racesByKey.clear();
  for (const round of T.rounds) for (const race of round.races) model.racesByKey.set(race.key, race);
}

const adminChannel = 'BroadcastChannel' in window ? new BroadcastChannel('marble-admin') : null;
let localPaused = false;
let localResetToken = 0;
let localForcedSeed = null;

function loadAdminState() {
  try { localPaused = !!JSON.parse(localStorage.getItem('marble-admin') || '{}').paused; } catch {}
}
function persistPaused() {
  try { localStorage.setItem('marble-admin', JSON.stringify({ paused: localPaused })); } catch {}
}
function reflectPaused() {
  document.body.classList.toggle('paused', localPaused);
  renderTopBar();
  renderPreRace();
}
function broadcastStatus() {
  if (!adminChannel) return;
  const cur = currentRace();
  adminChannel.postMessage({ type: 'status', paused: localPaused, mode, current: cur ? raceLabel(cur) : null, champion: model.champion ? model.champion.name : null, done: orderedRaces().filter((r) => r.result).length, total: TOTAL_RACES });
}
function handleAdminCommand(cmd) {
  if (!cmd || !cmd.type) return;
  if (cmd.type === 'pause') localPaused = true;
  else if (cmd.type === 'resume') localPaused = false;
  else if (cmd.type === 'reset') {
    localForcedSeed = cmd.seed != null ? cmd.seed >>> 0 : null;
    localResetToken++;
    localPaused = false;
  } else if (cmd.type === 'request-status') { broadcastStatus(); return; }
  else return;
  persistPaused();
  reflectPaused();
  broadcastStatus();
}
if (adminChannel) adminChannel.onmessage = (e) => handleAdminCommand(e.data);

async function gatePause(aborted) {
  if (!localPaused) return;
  broadcastStatus();
  while (localPaused && !(aborted && aborted())) await sleep(300);
}

async function startLocalTournament() {
  document.body.classList.add('local-mode');
  reflectLocalConn();
  leadMs = LOCAL_LEAD_MS;
  loadAdminState();
  reflectPaused();
  broadcastStatus();
  _champs = { state: 'unavailable', rows: [] };
  let n = 0;
  for (;;) {
    const myToken = localResetToken;
    const seed = localForcedSeed != null ? localForcedSeed : (Date.now() ^ (n++ * 0x9e3779b1) ^ (Math.floor(performance.now()) * 0x2545f4914f)) >>> 0;
    localForcedSeed = null;
    const completed = await runLocalTournament(seed, () => localResetToken !== myToken);
    if (localResetToken === myToken && completed) await sleep(LOCAL_CHAMPION_HOLD_MS);
  }
}

async function runLocalTournament(seed, aborted) {
  const T = new window.TournamentCore.Tournament(seed);
  const myTokenAtStart = localResetToken;
  const first = model.tournamentId == null;
  model.tournamentId = (model.tournamentId || 0) + 1;
  if (!first) onNewTournament();
  else celStopAll('new');
  model.champion = null;
  model.completedAt = null;
  model.nextAt = null;
  startedRaces = new Set();
  builtTrack = null;
  syncRounds(T);
  model.standings = window.TournamentCore.standings(T);
  model.currentKey = null;
  renderAll();
  broadcastStatus();

  for (;;) {
    if (aborted && aborted()) return false;
    await gatePause(aborted);
    if (aborted && aborted()) return false;
    const race = T.nextPendingRace();
    if (!race) {
      const nxt = T.advance();
      if (nxt) {
        syncRounds(T);
        model.standings = window.TournamentCore.standings(T);
        renderAll();
        onRoundBuilt(model.rounds.find((r) => r.key === nxt.key));
        continue;
      }
      T.advance();
      break;
    }
    await runLocalRace(T, race, aborted);
    broadcastStatus();
  }

  model.champion = T.champion ? { id: T.champion, name: T.marbleName(T.champion) } : null;
  model.currentKey = null;
  renderAll();
  if (model.champion && localResetToken === myTokenAtStart) {
    // The ceremony began with the final's result; it has until the next
    // local tournament begins (LOCAL_CHAMPION_HOLD_MS from now).
    model.completedAt = Date.now();
    model.nextAt = model.completedAt + LOCAL_CHAMPION_HOLD_MS;
    cerRefresh();
    cerBegin('late');
    celRebudget();
  }
  broadcastStatus();
  return true;
}

function _mapOrder(race, results) {
  const byLane = new Map(race.roster.map((s) => [s.lane, s]));
  const order = (results || []).map((o) => {
    const s = byLane.get(o.name);
    return { slot: s.slot, marbleId: s.marbleId, marbleName: s.marbleName, lane: o.name, color: o.color, timeSec: o.timeSec };
  });
  const finished = new Set(order.map((o) => o.slot));
  for (const s of race.roster)
    if (!finished.has(s.slot))
      order.push({ slot: s.slot, marbleId: s.marbleId, marbleName: s.marbleName, lane: s.lane, color: s.color, timeSec: null });
  return order;
}

async function computeResult(race) {
  const a = await whenApiReady();
  let sim = null;
  try { sim = a.simulateRace(race.raceSeed); } catch (e) { console.error('simulateRace failed', e); }
  const order = _mapOrder(race, sim && sim.results);
  // False when the finish line / podium would sit inside a block column.
  order.finishClear = !(sim && sim.finishClear === false);
  return order;
}

async function waitForVisualFinish(race, order, aborted) {
  const a = await whenApiReady();
  const finishers = order.filter((o) => o.timeSec != null).length || race.roster.length;
  const maxFin = order.reduce((mx, o) => Math.max(mx, o.timeSec || 0), 0);
  const cap = LOCAL_FAST ? 1500 : (maxFin * 2 + 30) * 1000;
  const start = Date.now();
  for (;;) {
    let n = 0;
    try { n = (a.getResults() || []).length; } catch {}
    if (n >= finishers || Date.now() - start > cap || (aborted && aborted())) return;
    await sleep(300);
  }
}

async function runLocalRace(T, race, aborted) {
  race.status = 'announced';
  race.scheduledStart = Date.now() + leadMs;
  model.currentKey = race.key;
  model.standings = window.TournamentCore.standings(T);
  renderAll();
  runCountdown(race);
  await ensureCourse(race);
  let order = await computeResult(race);
  // A course is a dud when fewer than a majority of the field finishes
  // (ceil(roster/2), i.e. 3 of 5) OR its finish line / podium would sit
  // inside a block column — the same rules as the server (scheduler._pickTrack),
  // so both modes agree on every race's course.
  const minFinishers = Math.max(1, Math.ceil(race.roster.length / 2));
  const finisherCount = (o) => o.filter((x) => x.timeSec != null).length;
  const isDud = (o) => finisherCount(o) < minFinishers || o.finishClear === false;
  const LOCAL_TRACK_ATTEMPTS = 14; // same budget as the server (scheduler cfg.trackAttempts)
  for (let attempt = 1; attempt < LOCAL_TRACK_ATTEMPTS && isDud(order); attempt++) {
    race.trackSeed = window.TournamentCore.deriveSeed(T.masterSeed, 0x7a2c, race.roundIdx + 1, race.indexInRound + 1, attempt);
    console.warn('[viewer] dud track for ' + race.key + ' — retrying with candidate ' + attempt);
    const b = await ensureCourse(race);
    // Cheap first, like the server: a tunnelled finish needs no physics probe.
    if (attempt < LOCAL_TRACK_ATTEMPTS - 1 && b.courseInfo && b.courseInfo().finishClear === false) {
      order = Object.assign([], { finishClear: false });
      continue;
    }
    order = await computeResult(race);
  }
  const a = await whenApiReady();
  applyRaceSkins(a, race);
  if (a.resetForNextRace) a.resetForNextRace(race.raceSeed);
  else a.newCourse(race.trackSeed, race.courseGen || 1);
  // The director shows the wide shot between races; a manual camera choice is
  // left alone.
  if (tvMode && a.setCamera) a.setCamera('overview');
  await sleep(Math.max(0, race.scheduledStart - Date.now()));
  await startReplay(race);
  await waitForVisualFinish(race, order, aborted);
  if (aborted && aborted()) return;
  T.applyResult(race, order);
  race.status = 'done';
  model.standings = window.TournamentCore.standings(T);
  justRevealed = race.key;
  renderAll();
  justRevealed = null;
  if (order && order[0]) announce(`${order[0].marbleName} wins ${raceLabel(race)}.`);
  checkGuess(race);
  onRaceResult(race);
  await sleep(LOCAL_GAP_MS);
}

// ---- websocket -----------------------------------------------------------

function reflectLocalConn() {
  if (navigator.onLine === false)
    setConn('offline', '⚡ Offline', 'No connection — a full tournament runs locally in your browser');
  else
    setConn('local', '▶ Local races', 'No live server — a full tournament runs locally in your browser');
  renderTopBar();
}
window.addEventListener('online', () => { if (mode === 'local') reflectLocalConn(); });
window.addEventListener('offline', () => { if (mode === 'local') reflectLocalConn(); });

// "Delayed": connected, but the server has gone quiet for far longer than the
// longest normal between-message gap. Distinct from reconnecting/offline.
setInterval(() => {
  if (mode !== 'server' || !lastMsgAt) return;
  const c = el('conn');
  if (Date.now() - lastMsgAt > STALE_MS && c.dataset.state === 'live' && !isLiveNow())
    setConn('delayed', '⏱ No updates', 'Connected, but no update from the server in a while');
}, 10000);

function goLocal() {
  if (mode === 'local') return;
  mode = 'local';
  startLocalTournament();
}

function connect() {
  if (mode === 'local') return;
  const proto = location.protocol === 'https:' ? 'wss' : 'ws';
  let ws;
  try {
    ws = new WebSocket(`${proto}://${location.host}/ws`);
  } catch {
    if (serverKnown) setTimeout(connect, 1500);
    else goLocal();
    return;
  }
  const fallback = serverKnown
    ? null
    : setTimeout(() => {
        if (mode === 'connecting') {
          try { ws.close(); } catch {}
          goLocal();
        }
      }, 3000);
  ws.onopen = () => {
    if (mode === 'local') { try { ws.close(); } catch {} return; }
    mode = 'server';
    if (fallback) clearTimeout(fallback);
    lastMsgAt = Date.now();
    setConn('live', '● Live', 'Connected — races broadcast in real time');
  };
  ws.onclose = () => {
    if (fallback) clearTimeout(fallback);
    if (mode === 'server' || serverKnown) {
      setConn('reconnecting', '⟳ Reconnecting', 'Lost the live feed — retrying automatically');
      renderPreRace();
      if (mode !== 'local') setTimeout(connect, 1500);
    } else if (mode === 'connecting') goLocal();
  };
  ws.onerror = () => { try { ws.close(); } catch {} };
  ws.onmessage = (ev) => {
    if (mode === 'local') return;
    if (mode !== 'server') mode = 'server';
    lastMsgAt = Date.now();
    const c = el('conn');
    if (c.dataset.state !== 'live') { setConn('live', '● Live', 'Connected — races broadcast in real time'); renderPreRace(); }
    try { onMessage(JSON.parse(ev.data)); } catch (e) { console.error('bad message', e); }
  };
}

(async function boot() {
  try {
    const r = await fetch('/api/state', { cache: 'no-store' });
    if (r.ok) {
      const s = await r.json().catch(() => null);
      if (s && s.type === 'no_tournament') { goLocal(); return; }
      if (s && (s.type === 'snapshot' || s.type === 'starting')) {
        serverKnown = true;
        mode = 'server';
        if (s.type === 'snapshot') onMessage(s);
        loadChampions();
        loadCareers();
      }
    }
  } catch {}
  connect();
})();

// ---- Tournament drawer -------------------------------------------------------------
let drawerOpen = false;
let drawerTab = 'race';
let _drawerOpener = null;
let bracketRound = null; // null → follow the active round
function openDrawer(tab) {
  closeMenu();
  closeCamPop();
  closePicker();
  closeHow();
  const d = el('tourDrawer');
  if (!d) return;
  if (tab) drawerTab = tab;
  if (!drawerOpen) { _drawerOpener = document.activeElement; _bracketFocused = false; }
  drawerOpen = true;
  d.hidden = false;
  document.body.classList.add('drawer-open');
  el('tourBtn').setAttribute('aria-expanded', 'true');
  renderDrawer();
  renderStageFallback();
  const t = d.querySelector(`.dr-tab[data-tab="${drawerTab}"]`);
  if (t) t.focus();
}
function closeDrawer() {
  const d = el('tourDrawer');
  if (!d || !drawerOpen) return;
  drawerOpen = false;
  d.hidden = true;
  document.body.classList.remove('drawer-open');
  el('tourBtn').setAttribute('aria-expanded', 'false');
  // The stage's standings (and "Open the tournament") come back before focus
  // returns, so a keyboard user lands on a visible control.
  renderStageFallback();
  if (_drawerOpener && document.contains(_drawerOpener)) { try { _drawerOpener.focus(); } catch {} }
  _drawerOpener = null;
}
function setDrawerTab(tab) {
  drawerTab = tab;
  renderDrawer();
  renderStageFallback();
}
function renderDrawer() {
  if (!drawerOpen) return;
  const d = el('tourDrawer');
  el('drawerSub').textContent = (model.tournamentId != null && mode === 'server' ? `Tournament ${model.tournamentId} · ` : '') + topLabel();
  for (const b of document.querySelectorAll('.dr-tab')) {
    const on = b.dataset.tab === drawerTab;
    b.setAttribute('aria-selected', on ? 'true' : 'false');
    el('panel' + b.dataset.tab.charAt(0).toUpperCase() + b.dataset.tab.slice(1)).hidden = !on;
  }
  // Live updates re-render the panel; the reader's scroll position and any
  // open disclosures survive it.
  const body = d && d.querySelector('.dr-body');
  const keepTop = body ? body.scrollTop : 0;
  if (drawerTab === 'race') renderRacePanel();
  else if (drawerTab === 'bracket') renderBracketPanel();
  else renderHistoryPanel();
  if (body) body.scrollTop = keepTop;
  if (drawerTab === 'bracket') focusCurrentRaceOnce();
}

// A competitor row: position | avatar | number + name | status.
function competitorRow(s, { pos = '', status = '', statusCls = '', win = false, lead = false } = {}) {
  const mine = s.marbleId === followId;
  return (
    `<div class="mrow${mine ? ' mine' : ''}${win ? ' win' : ''}${lead ? ' lead' : ''}">` +
    `<span class="mrow-pos">${pos}</span>${swatchHtml(s.marbleId, s.color, 'sw lg')}` +
    `<span class="mrow-name"><small>#${numOf(s.marbleId)}</small>${esc(s.marbleName)}${mine ? '<span class="you">your pick</span>' : ''}</span>` +
    `<span class="mrow-status ${statusCls}">${status}</span></div>`
  );
}
// Rows for a race: live order while it runs, results once in, roster before.
function raceRows(race, prog) {
  if (!race || !race.roster) return '';
  if (race.result) {
    return race.result
      .map((r) => {
        const s = race.roster.find((x) => x.slot === r.slot) || r;
        // What the result did for it, by the shared rule: a semifinal
        // runner-up is the wildcard leader (with the time to beat) only while
        // nobody has been faster — otherwise it is out, now.
        const t = Eligibility.resultTag(race, r, wildcardState());
        const adv = esc(t.detail ? `${t.label} · ${t.detail}` : t.label);
        const tagCls = t.key === 'out' ? 'out' : t.key === 'wildcard-leader' ? 'info' : 'gold';
        return competitorRow(s, { pos: r.rank, status: `${r.timeSec == null ? 'Did not finish' : ordinal(r.rank)} <span class="tag ${tagCls}">${adv}</span>`, win: r.rank === 1 });
      })
      .join('');
  }
  if (prog && prog.length) {
    const order = liveOrder(prog);
    return order
      .map((p, i) => {
        const s = race.roster.find((x) => x.lane === p.lane);
        if (!s) return '';
        return competitorRow(s, { pos: i + 1, status: p.finished ? `Finished ${ordinal(p.rank || i + 1)}` : ordinal(i + 1), statusCls: p.finished ? 'live' : '', lead: i === 0 && !p.finished });
      })
      .join('');
  }
  return race.roster.map((s) => competitorRow(s, { pos: '', status: race.status === 'announced' ? 'At the gate' : '' })).join('');
}
function renderRacePanel() {
  const p = el('panelRace');
  if (!p) return;
  const cur = currentRace();
  const live = isLiveNow();
  const order = orderedRaces();
  const focus = cur && !cur.result ? cur : lastDoneRace();
  const v = stateView();
  let html = '';
  if (focus) {
    // Same vocabulary as the top bar: the announced/running race by its full
    // label; between races "Last result: Qualifier 6" then "Next: Qualifier 7".
    const announced = !!(cur && !cur.result);
    const status = announced
      ? live ? '<span class="tag live">Live</span>' : `<span class="tag" id="drCountdown">${esc(v.primary)}</span>`
      : '<span class="tag">Finished</span>';
    html += `<section class="dr-sec"><h3 class="dr-h"><b>${esc(announced ? raceLabel(focus) : `Last result: ${raceShort(focus)}`)}</b>${status}</h3>` +
      `<div class="row-list" id="drRows">${raceRows(focus, live && !replaying ? _lastProg : null)}</div>` +
      `<p class="dr-empty">${esc(advanceRule(focus))}</p></section>`;
    if (!announced) {
      const nxt = order.find((r) => !r.result);
      html += nxt
        ? `<section class="dr-sec"><h3 class="dr-h"><b>Next: ${esc(raceShort(nxt))}</b><small>Waiting to start</small></h3><div class="chips">${nxt.roster.map((s) => `<span class="chip${s.marbleId === followId ? ' mine' : ''}">${swatchHtml(s.marbleId, s.color)}#${numOf(s.marbleId)} ${esc(s.marbleName)}</span>`).join('')}</div></section>`
        : model.champion ? '' : `<section class="dr-sec"><h3 class="dr-h"><b>Next race</b><small>${esc(topHeader().title)}</small></h3><p class="dr-empty">The draw is announced when this round is complete.</p></section>`;
    }
  } else {
    html += `<section class="dr-sec"><p class="dr-empty">${model.rounds.length ? 'The first race will be announced shortly.' : 'Loading the tournament…'}</p></section>`;
  }
  // The race after the current one, when known.
  if (cur && !cur.result) {
    const idx = order.findIndex((r) => r.key === cur.key);
    const nxt = order.slice(idx + 1).find((r) => !r.result);
    if (nxt)
      html += `<section class="dr-sec"><h3 class="dr-h"><b>After this: ${esc(raceShort(nxt))}</b></h3><div class="chips">${nxt.roster.map((s) => `<span class="chip${s.marbleId === followId ? ' mine' : ''}">${swatchHtml(s.marbleId, s.color)}#${numOf(s.marbleId)} ${esc(s.marbleName)}</span>`).join('')}</div></section>`;
  }
  // Still competing: a compact disclosure, collapsed by default — names and
  // artwork when opened, with an "All competitors" filter for the ones out.
  if (model.standings.length) {
    const alive = model.standings.filter((m) => m.status === 'alive' || m.status === 'champion');
    const list = _fieldFilter === 'all' ? model.standings : alive;
    const sets = liveSets();
    const rows = list
      .map((m) => {
        const out = m.status === 'eliminated';
        const status = esc(marbleStatusLabel(m, sets).text);
        return `<div class="mrow compact${m.id === followId ? ' mine' : ''}${out ? ' out' : ''}"><span></span>${swatchHtml(m.id, marbleColor(m.id), 'sw lg')}` +
          `<span class="mrow-name"><small>#${numOf(m.id)}</small>${esc(m.name)}${m.id === followId ? '<span class="you">your pick</span>' : ''}</span>` +
          `<span class="mrow-status${out ? ' out' : m.status === 'champion' ? ' gold' : ''}">${status}</span></div>`;
      })
      .join('');
    const n = remainingCount();
    html += `<section class="dr-sec"><details class="dr-details field" id="fieldAll"${_fieldOpen ? ' open' : ''}>` +
      `<summary><b>${n} still competing</b><span class="sr-only"> — </span><span class="dr-link">View competitors</span></summary>` +
      `<div class="seg" role="group" aria-label="Show"><button class="seg-btn" data-field="alive" aria-pressed="${_fieldFilter === 'alive' ? 'true' : 'false'}">Still competing</button><button class="seg-btn" data-field="all" aria-pressed="${_fieldFilter === 'all' ? 'true' : 'false'}">All competitors</button></div>` +
      `<div class="row-list">${rows || '<p class="dr-empty">Nobody is left in.</p>'}</div>` +
      `<p class="dr-empty">Eliminated marbles return next tournament.</p></details></section>`;
  }
  p.innerHTML = html;
  const fa = el('fieldAll');
  if (fa) {
    fa.addEventListener('toggle', () => { _fieldOpen = fa.open; });
    fa.querySelectorAll('[data-field]').forEach((b) => b.addEventListener('click', () => { _fieldFilter = b.dataset.field; renderDrawer(); }));
  }
}
let _fieldFilter = 'alive';
function renderDrawerCountdown() {
  const c = el('drCountdown');
  if (c) c.textContent = stateView().primary;
}
// Live rows update at 2 Hz while the drawer shows the running race.
let _drawerLiveAt = 0;
function renderDrawerLive(race, prog) {
  if (!drawerOpen || drawerTab !== 'race' || replaying) return;
  const now = Date.now();
  if (now - _drawerLiveAt < 500) return;
  _drawerLiveAt = now;
  const rows = el('drRows');
  if (rows) rows.innerHTML = raceRows(race, prog);
}

function renderBracketPanel() {
  const p = el('panelBracket');
  if (!p) return;
  const active = activeRound();
  const sel = bracketRound || (active === 'champion' || active == null ? (active == null ? 'heats' : 'final') : active);
  const byKey = (k) => model.rounds.find((r) => r.key === k);
  // Completed races stay compact (winner artwork + name); upcoming races
  // expand to the five competitors with artwork; the live / next race is
  // marked, and the favorite's race is highlighted.
  const row = (race, label) => {
    if (!race) return `<div class="rr tbd"><span class="rr-l">${label}</span><span class="rr-w muted">To be decided</span><span></span></div>`;
    const cur = race.key === model.currentKey && !race.result;
    const w = race.result && race.result[0];
    const mine = followId != null && race.roster && race.roster.some((s) => s.marbleId === followId);
    // The favourite's presence is its own label, never mistakable for the
    // winner shown beside it; the expanded row says how it did.
    const you = mine ? '<span class="tag gold">Your pick raced here</span>' : '<span></span>';
    const open = _openRaces.has(race.key);
    if (w) {
      return `<details class="rr-x done${mine ? ' mine' : ''}" data-race="${race.key}"${open ? ' open' : ''}>` +
        `<summary class="rr done"><span class="rr-l">${label}</span>` +
        `<span class="rr-w">${swatchHtml(w.marbleId, w.color)}<span>#${numOf(w.marbleId)} ${esc(w.marbleName)}</span><small>won</small></span>${you}</summary>` +
        `<div class="rr-body list"><div class="row-list">${raceRows(race)}</div></div></details>`;
    }
    const state = cur ? (startedRaces.has(race.key) ? '<span class="tag live">Live now</span>' : '<span class="tag info">Up next</span>') : '';
    return `<details class="rr-x${cur ? ' current' : ''}${mine ? ' mine' : ''}" data-race="${race.key}"${open ? ' open' : ''}>` +
      `<summary class="rr"><span class="rr-l">${label}</span><span class="rr-w muted"><span>${state || `${race.roster.length} marbles`}</span></span>${you}</summary>` +
      `<div class="rr-body">${race.roster.map((s) => `<span class="chip${s.marbleId === followId ? ' mine' : ''}">${swatchHtml(s.marbleId, s.color)}#${numOf(s.marbleId)} ${esc(s.marbleName)}</span>`).join('')}</div></details>`;
  };
  // One round navigator: the selected view (pressed) is distinct from the
  // round being raced right now (the "now" mark).
  let html = `<div class="round-sel" role="group" aria-label="Round">` +
    ['heats', 'semis', 'final'].map((k) => `<button data-round="${k}" aria-pressed="${sel === k ? 'true' : 'false'}"${active === k ? ' class="now"' : ''}>${roundTitle(k)}${active === k ? '<i>now</i>' : ''}</button>`).join('') + `</div>`;
  if (sel === 'final') {
    html += `<div class="race-rows">` +
      `<div class="rr${model.champion ? ' champ' : ' tbd'}"><span class="rr-l">Champion</span><span class="rr-w">${model.champion ? `${swatchHtml(model.champion.id, marbleColor(model.champion.id))}<span>#${numOf(model.champion.id)} ${esc(model.champion.name)}</span>` : '<span class="muted">To be decided</span>'}</span><span>${model.champion ? '<span class="tag gold">🏆</span>' : ''}</span></div>` +
      row(byKey('final') ? byKey('final').races[0] : null, 'Final') + `</div>` +
      `<p class="dr-empty">${esc(UI.STAGE_RULES.final)} The five finalists are the four semifinal winners plus the fastest runner-up across the four semifinals (the wildcard).</p>`;
    // The wildcard race as it stands, by the shared rule: the leader while
    // semifinals are still to run, the wildcard itself once all four are in.
    const ws = wildcardState();
    const wl = ws && ws.wildcard.leaderId != null ? ws.wildcard : null;
    if (wl && (wl.semisToRun === 0 || !ws.finalDrawn))
      html += `<p class="dr-empty">${wl.semisToRun === 0 ? 'Wildcard this tournament' : 'Wildcard leader so far'}: #${numOf(wl.leaderId)} ${esc(marbleNameOf(wl.leaderId))} (${esc(Eligibility.fmtTime(wl.timeSec))}).</p>`;
  } else if (sel === 'semis') {
    const semis = byKey('semis');
    html += `<div class="race-rows">${[0, 1, 2, 3].map((i) => row(semis ? semis.races[i] : null, 'Semi ' + (i + 1))).join('')}</div>` +
      `<p class="dr-empty">${esc(UI.STAGE_RULES.semis)}</p>`;
  } else {
    const heats = byKey('heats');
    html += `<div class="race-rows">${(heats ? heats.races : []).map((r, i) => row(r, 'Race ' + (i + 1))).join('')}</div>` +
      `<p class="dr-empty">${esc(UI.STAGE_RULES.heats)}</p>`;
  }
  html += `<details class="dr-details" id="fullBracket"><summary>Full bracket</summary><div id="bracketTree"></div></details>`;
  p.innerHTML = html;
  p.querySelectorAll('.rr-x').forEach((d) => d.addEventListener('toggle', () => { if (d.open) _openRaces.add(d.dataset.race); else _openRaces.delete(d.dataset.race); }));
  const det = el('fullBracket');
  if (det) {
    det.addEventListener('toggle', () => { _fullBracketOpen = det.open; if (det.open) renderBracketTree(); });
    if (_fullBracketOpen) { det.open = true; renderBracketTree(); }
  }
}
const _openRaces = new Set();
// Bring the current race into view the first time the bracket is shown for
// this opening of the drawer — and never again while it stays open, so live
// updates don't yank the reader's scroll position.
let _bracketFocused = false;
function focusCurrentRaceOnce() {
  if (_bracketFocused) return;
  const cur = currentRace();
  if (!cur) return;
  const rowEl = el('panelBracket') && el('panelBracket').querySelector(`[data-race="${cur.key}"]`);
  if (!rowEl) return;
  _bracketFocused = true;
  try { rowEl.scrollIntoView({ block: 'center' }); } catch {}
}
let _fullBracketOpen = false;
let _fieldOpen = false;

// The classic two-sided tree: semifinals at the wings, the final and champion
// in the centre, the 20 qualifying races in the outer columns.
function bracketSlotRows(race) {
  if (!race) return '<div class="bd-tbd">to be decided</div>';
  const rankBySlot = {};
  const timeBySlot = {};
  if (race.result) race.result.forEach((r) => { rankBySlot[r.slot] = r.rank; timeBySlot[r.slot] = r.timeSec; });
  const rows = race.result ? race.result.map((r) => race.roster.find((s) => s.slot === r.slot)) : race.roster;
  return rows
    .map((s) => {
      const rank = rankBySlot[s.slot];
      const done = rank != null;
      const t = done && timeBySlot[s.slot] == null ? 'DNF' : '';
      return `<div class="bd-slot${rank === 1 ? ' win' : ''}"><span class="pos">${done ? rank : ''}</span>${swatchHtml(s.marbleId, s.color)}<span class="nm">${esc(s.marbleName)}</span><span class="t">${t}</span></div>`;
    })
    .join('');
}
function bracketBox(race, label, cls) {
  const status = race ? (race.result ? 'done' : race.status || 'pending') : 'tbd';
  const current = race && race.key === model.currentKey && !race.result ? ' current' : '';
  return `<div class="bd-box ${cls} ${status}${current}"><div class="bd-box-h">${label}</div>${bracketSlotRows(race)}</div>`;
}
function renderBracketTree() {
  const body = el('bracketTree');
  if (!body) return;
  const byKey = (k) => model.rounds.find((r) => r.key === k);
  const semis = byKey('semis');
  const final = byKey('final');
  const heats = byKey('heats');
  const semi = (i) => (semis && semis.races[i]) || null;
  const finalRace = final ? final.races[0] : null;
  const champ = model.champion
    ? `<div class="bd-champ has">🏆 ${esc(model.champion.name)}</div>`
    : `<div class="bd-champ">Champion</div>`;
  const hraces = heats ? heats.races : [];
  const heatCol = (arr, offset) => `<div class="bd-heatcol">${arr.map((r, i) => bracketBox(r || null, 'Race ' + (offset + i + 1), 'bd-heat')).join('')}</div>`;
  body.innerHTML =
    `<div class="bd-scroll"><div class="bd-main">` +
    heatCol(hraces.slice(0, 10), 0) +
    `<div class="bd-core">` +
    `<div class="bd-wing left">${bracketBox(semi(0), 'Semifinal 1', 'bd-semi')}${bracketBox(semi(1), 'Semifinal 2', 'bd-semi')}</div>` +
    `<div class="bd-join left"></div>` +
    `<div class="bd-center">${bracketBox(finalRace, 'The Final', 'bd-final')}${champ}</div>` +
    `<div class="bd-join right"></div>` +
    `<div class="bd-wing right">${bracketBox(semi(2), 'Semifinal 3', 'bd-semi')}${bracketBox(semi(3), 'Semifinal 4', 'bd-semi')}</div>` +
    `</div>` +
    heatCol(hraces.slice(10, 20), 10) +
    `</div></div>`;
  const sc = body.querySelector('.bd-scroll');
  if (sc) sc.scrollLeft = Math.max(0, (sc.scrollWidth - sc.clientWidth) / 2);
}

function renderHistoryPanel() {
  const p = el('panelHistory');
  if (!p) return;
  const done = orderedRaces().filter((r) => r.result).slice().reverse();
  const canReplay = mode === 'server';
  let html = `<section class="dr-sec"><h3 class="dr-h"><b>Recent results</b><small>this tournament</small></h3>`;
  if (!done.length) html += `<p class="dr-empty">${model.rounds.length ? 'No race has finished yet in this tournament.' : 'Loading…'}</p>`;
  else {
    html += `<div class="row-list">` + done.slice(0, _historyAll ? done.length : 8).map((r) => {
      const w = r.result[0];
      return `<div class="mrow${r.roster.some((s) => s.marbleId === followId) ? ' mine' : ''}"><span class="mrow-pos">🏁</span>${swatchHtml(w.marbleId, w.color, 'sw lg')}` +
        `<span class="mrow-name"><small>#${numOf(w.marbleId)}</small>${esc(w.marbleName)}<br><span class="mrow-status">won ${esc(raceLabel(r))}</span></span>` +
        (canReplay && r.raceSeed != null ? `<button class="btn sm" data-replay="${r.key}">Replay</button>` : '<span></span>') + `</div>`;
    }).join('') + `</div>`;
    if (done.length > 8) html += `<button class="btn quiet sm" id="histMore" style="margin-top:6px">${_historyAll ? 'Show fewer' : `Show all ${done.length}`}</button>`;
  }
  html += `</section>`;
  html += `<section class="dr-sec"><h3 class="dr-h"><b>Recent champions</b><small>past tournaments</small></h3>`;
  const c = _champs;
  if (c.state === 'unavailable') html += `<p class="dr-empty">Champion history is kept by the live server and isn't available while races run locally in your browser.</p>`;
  else if (c.state === 'loading' && !c.rows.length) html += `<div class="row-list">${[1, 2, 3].map(() => `<div class="mrow"><span class="mrow-pos"></span><span class="sw lg" style="background:var(--panel-3)"></span><span class="mrow-name"><span class="skeleton"></span></span><span></span></div>`).join('')}</div>`;
  else if (c.state === 'error' && !c.rows.length) html += `<p class="dr-empty err">Couldn't load the champions list.</p><button class="btn sm" id="champRetry">Try again</button>`;
  else if (c.state === 'idle') html += `<p class="dr-empty">Loading…</p>`;
  else if (!c.rows.length) html += `<p class="dr-empty">No tournament has finished yet. The first champion is crowned after the final.</p>`;
  else {
    html += `<div class="row-list">` + c.rows.slice(0, 6).map((row) => {
      // The visitor's own date, with the exact moment (local and UTC) on hover.
      const at = row.completed_at || row.created_at ? new Date(row.completed_at || row.created_at) : null;
      const when = at && !isNaN(at)
        ? `<time datetime="${at.toISOString()}" title="${esc(at.toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'short' }) + ' · ' + at.toLocaleString('en-US', { dateStyle: 'medium', timeStyle: 'short', timeZone: 'UTC' }) + ' UTC')}">${esc(at.toLocaleDateString(undefined, { month: 'short', day: 'numeric' }))}</time>`
        : '';
      return `<a class="mrow" href="/gallery#${row.champion_marble_id}"><span class="mrow-pos">🏆</span>${swatchHtml(row.champion_marble_id, marbleColor(row.champion_marble_id), 'sw lg')}` +
        `<span class="mrow-name"><small>#${numOf(row.champion_marble_id)}</small>${esc(marbleNameOf(row.champion_marble_id))}</span><span class="mrow-status">T${row.tournament_id}${when ? ' · ' + when : ''}</span></a>`;
    }).join('') + `</div>`;
    if (c.state === 'error') html += `<p class="dr-empty err">Couldn't refresh — showing the last list loaded.</p>`;
  }
  html += `<p style="margin:10px 0 0"><a class="btn" href="/champions">Complete champions archive</a></p></section>`;
  p.innerHTML = html;
}
let _historyAll = false;
{
  const d = el('tourDrawer');
  if (d) {
    d.addEventListener('click', (e) => {
      const tab = e.target.closest('.dr-tab');
      if (tab) { setDrawerTab(tab.dataset.tab); return; }
      const rb = e.target.closest('[data-round]');
      if (rb) { bracketRound = rb.dataset.round; _bracketFocused = true; renderDrawer(); return; }
      const rp = e.target.closest('[data-replay]');
      if (rp) {
        const r = model.racesByKey.get(rp.dataset.replay);
        if (r) { rp.disabled = true; rp.textContent = 'Loading…'; startReplayOf(r); }
        return;
      }
      if (e.target.closest('#histMore')) { _historyAll = !_historyAll; renderHistoryPanel(); return; }
      if (e.target.closest('#champRetry')) { loadChampions(); }
    });
    d.addEventListener('keydown', (e) => {
      // Arrow keys move between tabs.
      if (!e.target.classList.contains('dr-tab')) return;
      const tabs = ['race', 'bracket', 'history'];
      const i = tabs.indexOf(drawerTab);
      if (e.key === 'ArrowRight' || e.key === 'ArrowLeft') {
        e.preventDefault();
        const n = tabs[(i + (e.key === 'ArrowRight' ? 1 : tabs.length - 1)) % tabs.length];
        setDrawerTab(n);
        d.querySelector(`.dr-tab[data-tab="${n}"]`).focus();
      }
    });
  }
  if (el('tourBtn')) el('tourBtn').addEventListener('click', () => (drawerOpen ? closeDrawer() : openDrawer()));
  if (el('drawerClose')) el('drawerClose').addEventListener('click', closeDrawer);
}

// ---- menu ------------------------------------------------------------------------
function closeMenu() {
  const pop = el('menuPop');
  if (!pop || pop.hidden) return;
  pop.hidden = true;
  el('menuBtn').setAttribute('aria-expanded', 'false');
}
{
  const btn = el('menuBtn');
  const pop = el('menuPop');
  const setOpen = (open) => {
    if (!pop) return;
    if (open) { closeCamPop(); closeDrawer(); }
    pop.hidden = !open;
    btn.setAttribute('aria-expanded', open ? 'true' : 'false');
    if (open) { syncSettings(); pop.querySelector('.mp-item').focus(); }
  };
  if (btn && pop) {
    btn.addEventListener('click', () => setOpen(pop.hidden));
    document.addEventListener('click', (e) => {
      if (!pop.hidden && !pop.contains(e.target) && e.target !== btn && !btn.contains(e.target)) setOpen(false);
    });
    pop.querySelectorAll('a.mp-item').forEach((a) => a.addEventListener('click', () => setOpen(false)));
    el('mpHow').addEventListener('click', () => { setOpen(false); openHow(); });
    el('mpReplay').addEventListener('click', () => { setOpen(false); startLatestReplay(); });
    el('mpSound').addEventListener('click', toggleSound);
    el('mpLowQ').addEventListener('click', () => { const a = api(); if (a && a.pressControl) a.pressControl('lqBtn'); setTimeout(syncSettings, 50); });
    el('mpBlur').addEventListener('click', () => {
      const a = api();
      if (a && a.setTiltShift && a.getSettings) a.setTiltShift(!a.getSettings().tiltShift);
      setTimeout(syncSettings, 50);
    });
    if (el('mpBetween')) el('mpBetween').addEventListener('click', () => setBetweenArt(!betweenArt));
    el('mpFullscreen').addEventListener('click', () => { setOpen(false); toggleFullscreen(); });
  }
}
function toggleSound() {
  const a = api();
  if (a && a.pressControl) a.pressControl('soundBtn');
  setTimeout(syncSettings, 50);
}
function toggleFullscreen() {
  const d = document;
  const fs = d.fullscreenElement || d.webkitFullscreenElement;
  try {
    if (fs) (d.exitFullscreen || d.webkitExitFullscreen).call(d);
    else (d.documentElement.requestFullscreen || d.documentElement.webkitRequestFullscreen).call(d.documentElement);
  } catch {}
}
function syncSettings() {
  const a = api();
  let s = null;
  try { s = a && a.getSettings ? a.getSettings() : null; } catch {}
  const setTog = (id, on) => {
    const b = el(id);
    if (!b) return;
    b.setAttribute('aria-checked', on ? 'true' : 'false');
    b.classList.toggle('on', !!on);
    const st = b.querySelector('.mp-state');
    if (st) st.textContent = on ? 'On' : 'Off';
  };
  setTog('mpSound', s && s.sound);
  setTog('mpLowQ', s && s.lowQ);
  setTog('mpBlur', s ? s.tiltShift : true);
  setTog('mpBetween', betweenArt);
  const sb = el('soundBtn');
  if (sb) {
    const on = !!(s && s.sound);
    sb.setAttribute('aria-pressed', on ? 'true' : 'false');
    sb.textContent = on ? '🔊' : '🔇';
    sb.title = on ? 'Sound on' : 'Sound off';
  }
}
{
  if (el('soundBtn')) el('soundBtn').addEventListener('click', toggleSound);
  if (el('fsBtn')) el('fsBtn').addEventListener('click', toggleFullscreen);
  whenApiReady().then(() => setTimeout(syncSettings, 100));
}

// ---- camera ------------------------------------------------------------------------
// Three primary choices — Auto broadcast (the director), Follow my marble,
// Overview — plus the specialist angles under "More". The director's shot
// selection lives in public/tv-director.js; this is the glue.
let tvMode = false;
let _tvTimer = null;
const _director = window.TvDirector ? new window.TvDirector.Director() : null;
let followCamOn = false;
let camChoice = 'auto'; // auto | follow | overview | action | top | split
let _camChoiceRace = null; // the race a manual camera was chosen for (its key)
let _camSettledRace = null; // the race whose start has put its cameras on (startReplay)
function setTvMode(on) {
  tvMode = !!on;
  try { sessionStorage.setItem('mrTv', tvMode ? '1' : '0'); } catch {}
  clearInterval(_tvTimer);
  _tvTimer = null;
  if (tvMode && _director) {
    _director.reset();
    _tvTimer = setInterval(tvDirector, 500);
    tvDirector();
  }
  document.body.classList.toggle('tv-on', tvMode);
  syncCamUI();
}
function tvDirector() {
  const a = api();
  if (!a || !a.getCamera || !a.setCamera || !_director) return;
  const cur = currentRace();
  const live = !!(cur && !cur.result && startedRaces.has(cur.key));
  let cam = 'overview';
  try { cam = a.getCamera() || 'overview'; } catch {}
  let prog = null;
  if (live || replaying) { try { prog = a.getProgress(); } catch {} }
  const onStage = replaying ? _replayRace : cur;
  const mine = followId != null && onStage && onStage.roster ? onStage.roster.find((s) => s.marbleId === followId) : null;
  const now = Date.now();
  const { cut } = _director.decide({
    now, cam, live, replaying,
    raceElapsedMs: raceStartedAt ? now - raceStartedAt : 0,
    prog: prog || [],
    followLane: mine ? mine.lane : null,
    resultAt: resultAtMs || (live || replaying ? 0 : now),
  });
  if (!cut || cut === cam) return;
  a.setCamera(cut);
  let took = cut;
  try { took = a.getCamera() || took; } catch {}
  if (took !== cut) _director.markUnsupported(cut);
  syncCamUI();
}
// Apply a camera choice. `follow` is the chase cam riding your marble's lane
// (the leader when it isn't racing); anything but `auto` turns the director off.
function setCameraChoice(choice, opts = {}) {
  // A board-picked camera target lasts only while the follow camera it was
  // picked for does; any other choice (or "follow my marble") drops it.
  if (!opts.keepTarget && camTargetId != null) {
    camTargetId = null;
    if (choice !== 'follow') applyFollow(followStageRace());
  }
  // Between races the art camera has the stage. A hand-picked view takes it
  // back for this gap; picking Auto gives it back to the art camera.
  // (Follow rides a racing marble, so it waits for the gate either way.)
  if (choice === 'auto') { if (!opts.quiet) interludeUnyield(); }
  else if (choice !== 'follow') interludeYield();
  camChoice = choice;
  followCamOn = choice === 'follow';
  _camChoiceRace = choice === 'auto' ? null : (currentRace() || {}).key || null;
  try { sessionStorage.setItem('mrCam', choice); sessionStorage.setItem('mrFollowCam', followCamOn ? '1' : '0'); } catch {}
  const a = api();
  if (choice === 'auto') {
    if (a && a.setSplit) a.setSplit(false);
    setTvMode(true);
  } else {
    setTvMode(false);
    if (a) {
      if (choice === 'split') { if (a.setSplit) a.setSplit(true); }
      else {
        if (a.setSplit) a.setSplit(false);
        if (choice === 'follow') {
          applyFollow(followStageRace());
          if (a.setCamera) a.setCamera('chase');
        } else if (a.setCamera) a.setCamera(choice);
      }
    }
  }
  if (!opts.quiet) closeCamPop();
  syncCamUI();
  renderMyMarble();
  renderPickCard();
}
function followCamSet(on, opts = {}) {
  if (on && followId == null) return;
  if (on === followCamOn && camTargetId == null) { if (!opts.quiet) syncCamUI(); return; }
  setCameraChoice(on ? 'follow' : 'auto', { quiet: true });
}
// The "Camera: follow my marble" button on the your-marble card. Pressing it
// is the visitor's explicit answer about following, so it also sets the
// standing preference: on → the camera goes with the marble whenever it
// races; off → it never does that by itself again (until turned back on).
function toggleMyFollowCam() {
  const on = !(followCamOn && !tvMode && camTargetId == null);
  setAutoFollow(on);
  followCamSet(on, { quiet: true });
  showToast(on ? 'Camera follows your marble whenever it races' : 'Camera won’t follow your marble by itself', followId != null ? marbleColor(followId) : null, followId, 2800);
}
const CAM_WORDS = { auto: 'Auto', follow: 'Following', overview: 'Overview', action: 'Action', top: 'Top', split: 'Split' };
function syncCamUI() {
  const a = api();
  let cam = 'overview';
  try { if (a && a.getCamera) cam = a.getCamera() || 'overview'; } catch {}
  // While the art camera directs (Art Mode, or the gap between races) the
  // game's own views stand by: what it reports then is not a choice.
  let artCam = false, between = false;
  try { artCam = !!(a && a.art && a.art.active()); between = artCam && !!(a.art.interlude && a.art.interlude()); } catch {}
  // A keyboard shortcut inside the game is a manual choice too: reflect it.
  if (!tvMode && !artCam) {
    const map = { chase: 'follow', overview: 'overview', action: 'action', top: 'top', split: 'split' };
    // Not while a follow camera chosen for a race is still waiting for that
    // race to be on this stage (a reload mid-race, or a countdown): the game
    // sits on its overview until the marbles are on the course, and that is
    // not a choice — the race's start puts the follow camera on.
    const waitRace = _camChoiceRace != null && _camSettledRace !== _camChoiceRace ? model.racesByKey.get(_camChoiceRace) : null;
    const followWaiting = camChoice === 'follow' && cam === 'overview' && !!waitRace && !waitRace.result;
    if (!followWaiting && map[cam] && map[cam] !== camChoice && !(cam === 'chase' && camChoice === 'follow')) { camChoice = map[cam]; followCamOn = camChoice === 'follow'; if (!followCamOn) camTargetId = null; }
  }
  const pop = el('camPop');
  if (pop)
    pop.querySelectorAll('.cp-mode').forEach((b) => {
      const on = tvMode ? b.dataset.mode === 'auto' : b.dataset.mode === camChoice && !(camChoice === 'follow' && camTargetId != null);
      b.setAttribute('aria-pressed', on ? 'true' : 'false');
      if (b.dataset.mode === 'follow') {
        b.disabled = followId == null;
        el('cpFollowHint').textContent = followId == null ? 'Pick a marble first' : 'Rides behind your marble while it races; follows the leader when it isn\'t racing';
      }
    });
  const word = el('camWord');
  if (word) word.textContent = tvMode ? 'Auto' : camChoice === 'follow' && camTargetId != null ? `On #${numOf(camTargetId)}` : CAM_WORDS[camChoice] || 'Camera';
  const now = el('cpNow');
  if (now) now.textContent = between ? 'Between races · art camera (drag the stage to take over)' : tvMode ? `Auto is choosing the shots · now: ${cam}` : camChoice === 'follow' && camTargetId != null ? `Camera is on #${numOf(camTargetId)} ${marbleNameOf(camTargetId)} for this race` : '';
  const mc = el('mmCam');
  if (mc) mc.setAttribute('aria-pressed', followCamOn && !tvMode && camTargetId == null ? 'true' : 'false');
  const af = el('cpAutoFollow');
  if (af) {
    af.setAttribute('aria-checked', autoFollow === true ? 'true' : 'false');
    af.disabled = followId == null;
    el('cpAutoState').textContent = autoFollow === true ? 'On' : 'Off';
    el('cpAutoHint').textContent = followId == null ? 'Pick a marble first' : 'Switch to the follow camera whenever my marble races';
  }
}
function closeCamPop() {
  const pop = el('camPop');
  if (!pop || pop.hidden) return;
  pop.hidden = true;
  el('camBtn').setAttribute('aria-expanded', 'false');
}
{
  const btn = el('camBtn');
  const pop = el('camPop');
  const setOpen = (open) => {
    if (open) { closeMenu(); }
    pop.hidden = !open;
    btn.setAttribute('aria-expanded', open ? 'true' : 'false');
    if (open) { syncCamUI(); const first = pop.querySelector('.cp-mode[aria-pressed="true"]') || pop.querySelector('.cp-mode'); if (first) first.focus(); }
    else btn.focus();
  };
  if (btn && pop) {
    btn.addEventListener('click', () => setOpen(pop.hidden));
    document.addEventListener('click', (e) => {
      if (!pop.hidden && !pop.contains(e.target) && e.target !== btn && !btn.contains(e.target)) { pop.hidden = true; btn.setAttribute('aria-expanded', 'false'); }
    });
    pop.querySelectorAll('.cp-mode').forEach((b) => b.addEventListener('click', () => setCameraChoice(b.dataset.mode)));
    const af = el('cpAutoFollow');
    if (af)
      af.addEventListener('click', () => {
        const on = autoFollow !== true;
        setAutoFollow(on);
        // Turning it on while your marble is on the track takes effect now.
        if (on) followMineIfRacing();
        renderPickCard();
      });
  }
  // The director is the DEFAULT; a reload keeps a manual choice for the race
  // it was made in (startReplay hands the next race back to the director).
  let pref = 'auto';
  try { pref = sessionStorage.getItem('mrCam') || (sessionStorage.getItem('mrTv') === '0' ? 'overview' : 'auto'); } catch {}
  whenApiReady().then(() => setCameraChoice(pref === 'follow' && followId == null ? 'auto' : pref, { quiet: true }));
  setInterval(syncCamUI, 1000);
}

// ---- between races: the art camera ---------------------------------------------
// With no race on the stage, the game's cinematic camera — the one Art Mode
// uses (public/art-camera.js) — wanders the course: the podium, the next
// track, then the gate as the countdown runs out. The page around it stays
// exactly as it is, and the race gets its own cameras back the moment the
// gate opens. It is only a view: nothing here touches a race, a result or
// the schedule. The visitor's hand always wins — dragging the stage or
// picking a camera takes the view back until the next gap — and the menu has
// the switch ("Art camera between races").
let betweenArt = true;
let _ilYield = false; // this gap's camera was taken by hand
let _ilResultAt = 0; // when the last result was shown on this screen
try {
  betweenArt = UI.betweenRaceDefault(localStorage.getItem('mrBetweenArt'), !!(window.matchMedia && window.matchMedia('(prefers-reduced-motion: reduce)').matches));
} catch {}
function setBetweenArt(on) {
  betweenArt = !!on;
  try { localStorage.setItem('mrBetweenArt', betweenArt ? '1' : '0'); } catch {}
  if (betweenArt) _ilYield = false;
  syncSettings();
  interludeSync();
}
// Is this a gap the art camera should fill, right now? The rule itself is
// UIModel.betweenRaceCamera (tested in test/ui-model.test.js).
function interludeState() {
  const cur = currentRace();
  const open = cur && !cur.result ? cur : null;
  return UI.betweenRaceCamera({
    enabled: betweenArt,
    yielded: _ilYield,
    rendererState,
    artMode: document.documentElement.classList.contains('art-on'),
    replaying,
    stageBusy: celStageBusy(),
    pendingResult: !!_pendingResult,
    known: model.tournamentId != null,
    raceStarted: !!(open && startedRaces.has(open.key)),
    msToGate: open && open.scheduledStart ? toLocal(open.scheduledStart) - Date.now() : null,
    paused: document.body.classList.contains('paused'),
    sinceResultMs: _ilResultAt ? Date.now() - _ilResultAt : null,
  });
}
function interludeWanted() {
  return interludeState().on;
}
// The visitor's Art Mode pace and camera style apply here too. (Sound and
// lens blur do not: between races those are the page's own switches.)
function interludeOpts() {
  try { return window.artMode ? window.artMode.options() : {}; } catch { return {}; }
}
// Bring the game's camera in line with interludeWanted(). Safe to call at any
// time and as often as liked; the timer below is the backstop for everything
// that is not an event (a result card closing, the podium pause running out).
function interludeSync() {
  const a = api();
  if (!a || !a.art || !a.art.interlude) return;
  try {
    const on = a.art.active();
    const mine = on && a.art.interlude();
    if (on && !mine) return; // Art Mode's camera: not ours to move
    const want = interludeState();
    if (want.on) {
      if (!on && !a.art.enter(interludeOpts(), { interlude: true })) return;
      a.art.cue(want.cueMs); // when the next gate opens, so the camera can be at the start for it
      if (!on) syncCamUI();
    } else if (mine) {
      a.art.exit();
      syncCamUI();
    }
  } catch {}
}
function interludeYield() {
  if (_ilYield) return;
  _ilYield = true;
  interludeSync();
}
function interludeUnyield() {
  if (!_ilYield) return;
  _ilYield = false;
  interludeSync();
}
// The game says the visitor reached for the camera (a drag, a pinch, a zoom,
// a camera key) while it was borrowed.
window.__artYield = () => interludeYield();
setInterval(interludeSync, 500);
document.addEventListener('visibilitychange', () => {
  if (document.visibilityState !== 'visible') return;
  // Back after a pause: a fresh shot instead of the tail of a stale one.
  try { const a = api(); if (a && a.art && a.art.interlude && a.art.interlude()) a.art.next(); } catch {}
});

// ---- 3D renderer state -------------------------------------------------------------
// loading → ready | failed, with a retry that reloads the game frame in place
// (the parent's listeners and the live connection are untouched).
let rendererState = 'loading';
let _rendererWatch = 0;
let _retryN = 0;
let _loaderHide = 0;
function setRendererState(next) {
  if (next === rendererState) return;
  const prev = rendererState;
  rendererState = next;
  el('stage').dataset.renderer = next;
  // The loading screen is the only thing on the stage until the game's first
  // usable frame; it fades out over 'ready' and is replaced outright by the
  // failure panel. A retry brings the same single screen back.
  const loader = el('ssLoading');
  clearTimeout(_loaderHide);
  if (next === 'loading') {
    loader.classList.remove('done');
    loader.hidden = false;
    setLoaderProgress(null, 'Loading the 3D track…');
  } else if (next === 'ready' && prev === 'loading') {
    loader.classList.add('done');
    _loaderHide = setTimeout(() => { loader.hidden = true; }, 500);
  } else {
    loader.classList.add('done');
    loader.hidden = true;
  }
  el('ssFailed').hidden = next !== 'failed';
  document.body.classList.toggle('no3d', next === 'failed');
  if (next === 'failed') { announce('The 3D race could not load. Standings and results are still live.'); hideRaceBoard(); }
  // A replay caught by the change of stage: a 3D replay that lost its stage
  // continues as the recorded result; a recorded one gets its 3D run once a
  // retry brings the stage back.
  if (replaying && _replayRace) {
    if (next === 'failed' && _replayMode === '3d') {
      _replayMode = 'recorded';
      el('replayChipText').textContent = `▶ Replay · ${raceLabel(_replayRace)} · recorded result`;
    } else if (next === 'ready' && _replayMode === 'recorded') {
      // End the recorded replay properly (chip, panel) before asking for the
      // 3D one: if the live race is too close by now the request is declined,
      // and nothing of the replay may be left on screen over the live race.
      const r = _replayRace;
      stopReplay(false);
      setTimeout(() => startReplayOf(r), 0);
    }
  }
  renderMyMarble();
  renderPreRace();
  renderStageFallback();
  syncCamUI();
}
// One status line + one bar. Real progress when the game reports it (its
// build steps), otherwise an indeterminate sweep — never an invented number.
function setLoaderProgress(pct, label) {
  const bar = el('ssBar');
  const status = el('ssStatus');
  if (status && label && status.textContent !== label) status.textContent = label;
  if (!bar) return;
  const real = typeof pct === 'number' && pct > 0;
  bar.classList.toggle('indeterminate', !real);
  if (real) {
    bar.style.setProperty('--p', Math.min(100, pct) + '%');
    bar.setAttribute('aria-valuenow', String(Math.round(pct)));
  } else {
    bar.style.removeProperty('--p');
    bar.removeAttribute('aria-valuenow');
  }
}
// The game's step labels are shouted ('STACKING BLOCKS'); the screen speaks
// normally ('Stacking blocks…').
function loaderLabel(raw) {
  const s = String(raw || '').trim();
  return s ? s.charAt(0).toUpperCase() + s.slice(1).toLowerCase() + '…' : '';
}
function rendererEvent(ev) {
  setRendererState(UI.rendererNext(rendererState, ev));
}
function watchRenderer(isRetry) {
  clearInterval(_rendererWatch);
  const started = Date.now();
  let lastProgressAt = started;
  let lastSeen = '';
  let timedOut = false;
  _rendererWatch = setInterval(() => {
    const a = api();
    // The game publishes its boot progress (window.__boot) as the course is
    // built; the stage is "ready" only once that build has produced its
    // first frame, not when the API object merely exists.
    let boot = null;
    try { boot = gameFrame.contentWindow && gameFrame.contentWindow.__boot; } catch {}
    if (boot) {
      const seen = `${boot.pct}|${boot.label}|${boot.done}`;
      if (seen !== lastSeen) { lastSeen = seen; lastProgressAt = Date.now(); }
      setLoaderProgress(boot.done ? 100 : boot.pct, loaderLabel(boot.label));
    }
    if (a && typeof a.startRace === 'function' && (!boot || boot.done)) {
      clearInterval(_rendererWatch);
      let noGl = false;
      try { noGl = !!gameFrame.contentWindow.__headlessNoGL; } catch {}
      rendererEvent(noGl ? 'gl_missing' : 'api_ready');
      // Only a RETRY needs to rejoin the race: on first load the normal
      // announce/start path is already waiting on the API.
      if (!noGl && isRetry) onRendererReady();
      return;
    }
    // Give up only when nothing has happened for 30 s — a slow device that
    // is still visibly making progress keeps its loading screen.
    if (!timedOut && Date.now() - lastProgressAt > 30000) { timedOut = true; rendererEvent('timeout'); }
  }, 250);
}
function onRendererReady() {
  // After a retry the frame is fresh: rebuild the course on screen and
  // rejoin the race in progress from the server's clock.
  builtTrack = null;
  _preloadedKey = '';
  const cur = currentRace();
  if (cur && !cur.result && cur.scheduledStart) {
    startedRaces.delete(cur.key);
    scheduleStart(cur);
  }
  setTimeout(syncSettings, 200);
  renderAll();
}
function retryRenderer() {
  rendererEvent('retry');
  _retryN++;
  builtTrack = null;
  // The old document stays in the frame until the new one loads; blank its
  // API first so the watcher can't mistake it for the retry coming up ready.
  try { const w = gameFrame.contentWindow; if (w) { w.marbleAPI = undefined; w.__boot = null; } } catch {}
  // Boot the fresh frame straight into the course on stage, like the server does.
  const cur = currentRace();
  const src = (cur && !cur.result && cur.trackSeed != null ? cur : null) || lastDoneRace();
  const course = src && src.trackSeed != null ? `&track=${src.trackSeed >>> 0}&gen=${src.courseGen || 1}` : '';
  try { gameFrame.src = 'marble_run.html?embed=1&retry=' + _retryN + course; } catch {}
  watchRenderer(true);
}
// With no 3D view, the stage shows the current race as a list instead —
// unless the Tournament drawer is open on "This race", which shows the same
// list: then only one copy is on screen and the stage keeps the explanation
// and the retry. (The list comes straight back when the drawer closes or
// moves to another tab; nothing about the race is touched.)
const SS_WHY_FULL = "This device or browser couldn't start the 3D view. The tournament is still live — standings, results and the bracket keep updating below.";
const SS_WHY_DRAWER = "This device or browser couldn't start the 3D view. The tournament is still live — follow it in the Tournament panel.";
function renderStageFallback(prog) {
  if (rendererState !== 'failed') return;
  const box = el('ssFallback');
  if (!box) return;
  const inDrawer = drawerOpen && drawerTab === 'race';
  el('ssFailed').classList.toggle('compact', inDrawer);
  const why = el('ssWhy');
  if (why) { const t = inDrawer ? SS_WHY_DRAWER : SS_WHY_FULL; if (why.textContent !== t) why.textContent = t; }
  const open = el('ssOpenTournament');
  if (open) open.hidden = drawerOpen;
  // A replay on a stage with no 3D: the recorded finishing order, clearly
  // marked as a replay, with a retry for the 3D run and a way back to live.
  const recorded = !!(replaying && _replayRace && _replayMode === 'recorded');
  box.classList.toggle('replaying', recorded);
  el('ssFailed').classList.toggle('replaying', recorded);
  // Only rewrite the panel when its markup actually changes, so a focused
  // button inside it (the replay's) keeps focus across the live ticks.
  const paint = (html) => {
    if (box._html === html) return false;
    box._html = html;
    box.innerHTML = html;
    return true;
  };
  if (replaying && _replayRace && _replayMode === 'recorded') {
    const r = _replayRace;
    const changed = paint(`<h3 class="dr-h"><b>Replay · ${esc(raceLabel(r))}</b><small>Recorded result</small></h3>` +
      `<p class="dr-empty">3D animation is unavailable on this device, so here is the recorded finishing order.</p>` +
      `<div class="row-list">${raceRows(r)}</div>` +
      `<div class="dr-inline ss-replay-acts"><button class="btn sm primary" id="ssReplayRetry">Try 3D again</button><button class="btn sm" id="ssReplayLive">Back to live</button></div>`);
    if (changed) {
      el('ssReplayRetry').addEventListener('click', retryRenderer);
      el('ssReplayLive').addEventListener('click', () => stopReplay(true));
    }
    return;
  }
  if (inDrawer) { paint(''); return; }
  const cur = currentRace();
  const focus = cur && !cur.result ? cur : lastDoneRace();
  if (!focus) { paint(model.rounds.length ? '<p class="dr-empty">The first race will be announced shortly.</p>' : ''); return; }
  const v = stateView();
  const announced = !!(cur && !cur.result);
  const status = announced ? (isLiveNow() ? 'Live' : v.primary) : 'Finished';
  const nxt = announced ? null : nextDrawnRace();
  paint(`<h3 class="dr-h"><b>${esc(announced ? raceLabel(focus) : `Last result: ${raceShort(focus)}`)}</b><small>${esc(status)}</small></h3>` +
    `<div class="row-list">${raceRows(focus, isLiveNow() ? prog || _lastProg : null)}</div>` +
    (nxt ? `<p class="dr-empty">Next: ${esc(raceShort(nxt))} · Waiting to start</p>` : ''));
}
{
  if (el('ssRetry')) el('ssRetry').addEventListener('click', retryRenderer);
  if (el('ssOpenTournament')) el('ssOpenTournament').addEventListener('click', () => openDrawer('race'));
  watchRenderer();
}

// ---- pre-race actions ------------------------------------------------------
if (el('watchLatestBtn')) el('watchLatestBtn').addEventListener('click', startLatestReplay);
if (el('viewChampBtn')) el('viewChampBtn').addEventListener('click', () => cerReopenCard());
if (el('replayExit')) el('replayExit').addEventListener('click', () => stopReplay(true));
if (el('prClose')) el('prClose').addEventListener('click', () => setPreRaceMin(true));
if (el('prMini')) el('prMini').addEventListener('click', () => setPreRaceMin(false));
if (el('prStarters'))
  el('prStarters').addEventListener('click', (e) => {
    const b = e.target.closest('[data-guess]');
    if (!b) return;
    const id = Number(b.dataset.guess);
    const nxt = nextUpcomingRace();
    if (nxt) recordGuess(nxt.key, id);
    setFollow(id);
  });

// Escape closes whichever layer is open, innermost first.
document.addEventListener('keydown', (e) => {
  if (e.key !== 'Escape') return;
  if (!el('pickerModal').hidden) closePicker();
  else if (!el('howModal').hidden) closeHow();
  else if (!el('moment').hidden) hideMoment();
  else if (cerActive()) cerEnd('skip');
  else if (celResultActive()) celEndResult();
  else if (!el('camPop').hidden) closeCamPop();
  else if (!el('menuPop').hidden) closeMenu();
  else if (drawerOpen) closeDrawer();
  else if (!el('preRace').hidden && !preRaceMin && !model.champion) setPreRaceMin(true);
});

// ---- iOS viewport pinning ---------------------------------------------------
{
  const snap = () => { if (window.scrollX || window.scrollY) window.scrollTo(0, 0); };
  window.addEventListener('scroll', snap, { passive: true });
  document.addEventListener('focusout', () => setTimeout(snap, 50));
  if (window.visualViewport) window.visualViewport.addEventListener('resize', () => setTimeout(snap, 50));
  window.addEventListener('orientationchange', () => setTimeout(snap, 300));
}

// ---- live viewer presence -------------------------------------------------
(function presence() {
  let id = '';
  try { id = sessionStorage.getItem('mt-presence') || ''; } catch {}
  if (!id) {
    id = 'v-' + Math.random().toString(36).slice(2) + Date.now().toString(36);
    try { sessionStorage.setItem('mt-presence', id); } catch {}
  }
  const badge = el('watching');
  const num = el('watchingN');
  let dead = false;
  async function beat() {
    if (dead) return;
    try {
      const r = await fetch('/api/presence', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ id }) });
      const d = await r.json();
      if (!d || !d.enabled) { dead = true; if (badge) badge.hidden = true; return; }
      if (badge && num) {
        num.textContent = d.count;
        const wrap = el('watchingWrap');
        if (wrap) wrap.hidden = !window.UIState.shouldShowViewerCount(d.count);
        badge.hidden = mode !== 'server';
      }
    } catch {
      dead = true;
      if (badge) badge.hidden = true;
    }
  }
  beat();
  setInterval(beat, 8000);
})();

// ---- optional custom marble skins (see public/marbles/README.md) -----------
let marbleManifest = null;
fetch('marbles/manifest.json', { cache: 'no-store' })
  .then((r) => (r.ok ? r.json() : null))
  .then((m) => {
    if (!m || typeof m !== 'object') return;
    marbleManifest = m;
    try { renderAll(); } catch {}
    whenApiReady().then(() => preloadRaceSkins());
  })
  .catch(() => {});

function applyRaceSkins(a, race) {
  if (!a || !a.setMarbleSkins || !marbleManifest || !race) return;
  const skins = {};
  for (const s of race.roster) {
    const sk = marbleManifest[s.marbleId] || marbleManifest[String(s.marbleId)];
    if (sk && (sk.img || sk.glb)) skins[s.lane] = sk;
  }
  a.setMarbleSkins(skins);
}

// First paint: the hero and the card render from whatever we know.
renderHero();
renderMyMarble();
renderTopBar();
