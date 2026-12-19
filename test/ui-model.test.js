'use strict';

// Unit tests for the pure spectator-UI rules (public/ui-model.js): the
// persistent "your marble" status, picker filtering, the stage strip and the
// 3D-renderer state machine. Fast, node-only.

const assert = require('node:assert');
const M = require('../public/ui-model.js');

let passed = 0;
function check(name, fn) {
  fn();
  console.log('  ✅ ' + name);
  passed++;
}

console.log('UI-model tests\n');

// ---- stage strip + remaining count ----------------------------------------
check('stage strip: fixed stages, one active, earlier ones done', () => {
  const s = M.stageStrip('semis');
  assert.deepStrictEqual(s.map((x) => x.key), ['heats', 'semis', 'final', 'champion']);
  assert.deepStrictEqual(s.map((x) => x.state), ['done', 'active', 'todo', 'todo']);
  assert.strictEqual(M.stageStrip(null)[0].state, 'active'); // nothing run yet → qualifying
  assert.strictEqual(M.stageStrip('champion')[3].state, 'active');
  assert.ok(M.STAGE_RULES.semis.includes('fastest runner-up'), 'the wildcard rule is spelled out');
});

check('remaining line separates the live count from the fixed sizes', () => {
  const field = (alive) => Array.from({ length: 100 }, (_, i) => ({ id: i + 1, status: i < alive ? 'alive' : 'eliminated' }));
  assert.strictEqual(M.remainingLine({ standings: field(100), champion: null, activeRound: null }), '100 marbles enter');
  assert.strictEqual(M.remainingLine({ standings: field(14), champion: null, activeRound: 'heats' }), '14 marbles remaining');
  assert.strictEqual(M.remainingLine({ standings: field(1), champion: null, activeRound: 'final' }), '1 marble remaining');
  assert.strictEqual(M.remainingLine({ standings: field(1), champion: { id: 1 }, activeRound: 'champion' }), 'Champion crowned');
  assert.strictEqual(M.remainingLine({ standings: [], champion: null, activeRound: 'heats' }), 'Field loading…');
});

// ---- your marble ------------------------------------------------------------
const base = { standing: 'alive', racingNow: false, placement: null, finished: false, upNext: false, nextLabel: '', scheduled: null, current: null, next: null, lastResult: null, drawnIn: {}, finalDrawn: false };
const st = (over) => M.yourMarbleStatus(Object.assign({}, base, over));
const Q = (n) => ({ short: `Qualifier ${n}`, roundKey: 'heats', number: n });
const SF = (n) => ({ short: `Semifinal ${n}`, roundKey: 'semis', number: n });

check('your marble: champion / out', () => {
  assert.deepStrictEqual(st({ standing: 'champion' }), { key: 'champion', tag: 'Champion', line: 'Tournament champion' });
  const out = st({ standing: 'eliminated', lastResult: { roundKey: 'heats', rank: 4, label: 'Qualifier 3', dnf: false } });
  assert.strictEqual(out.key, 'out');
  assert.strictEqual(out.tag, 'Eliminated');
  assert.ok(out.line.startsWith('4th in Qualifier 3'));
  assert.ok(out.line.includes('back next tournament'));
  const dnf = st({ standing: 'eliminated', lastResult: { roundKey: 'semis', rank: 5, label: 'Semifinal 1', dnf: true } });
  assert.ok(dnf.line.startsWith('Did not finish in Semifinal 1'));
});

check('your marble: racing now, with and without a live placement', () => {
  assert.deepStrictEqual(st({ racingNow: true }), { key: 'racing', tag: 'Racing now', line: 'Racing now' });
  assert.strictEqual(st({ racingNow: true, placement: 2 }).line, 'Racing now · 2nd');
  assert.strictEqual(st({ racingNow: true, placement: 1, finished: true }).line, 'Finished 1st');
});

check('your marble: up next beats waiting', () => {
  const s = st({ upNext: true, nextLabel: 'Semifinal 2 of 4', scheduled: SF(2), current: SF(2) });
  assert.strictEqual(s.key, 'next');
  assert.strictEqual(s.line, 'Up next · Semifinal 2 of 4');
});

check('your marble: waiting shows the scheduled race and the current race', () => {
  assert.strictEqual(st({ scheduled: Q(15), current: Q(6) }).tag, 'Awaiting qualifier');
  assert.strictEqual(st({ scheduled: Q(15), current: Q(6) }).line, 'Races in Qualifier 15 · Current race: 6');
  assert.strictEqual(st({ scheduled: Q(15) }).line, 'Races in Qualifier 15'); // nothing running yet — no invented timing
  assert.strictEqual(st({}).line, 'Waiting for its qualifying race'); // schedule unknown
});

check('your marble: between races the card names the next race, like the header', () => {
  assert.strictEqual(st({ scheduled: Q(15), next: Q(7) }).line, 'Races in Qualifier 15 · Next race: 7');
  assert.strictEqual(st({ lastResult: { roundKey: 'heats', rank: 1, label: 'Qualifier 3' }, next: Q(7) }).line, 'Won Qualifier 3 · semifinal draw after all qualifiers · Next race: Qualifier 7');
  assert.strictEqual(st({ drawnIn: { semis: true, final: true }, scheduled: { short: 'The Final', roundKey: 'final', number: 1 }, next: SF(4) }).line, 'Races in the Final · Next race: Semifinal 4');
  assert.strictEqual(st({ scheduled: Q(15), current: Q(6), next: Q(7) }).line, 'Races in Qualifier 15 · Current race: 6', 'a running race wins over the next one');
});

check('your marble: the "out" tag is one word; the reason wraps in the copy', () => {
  const out = st({ standing: 'eliminated', lastResult: { roundKey: 'heats', rank: 4, label: 'Qualifier 3', dnf: false } });
  assert.strictEqual(out.tag, 'Eliminated');
  assert.strictEqual(out.line, '4th in Qualifier 3 · back next tournament');
});

// ---- race header ------------------------------------------------------------------
const R = (roundKey, i, ordinal) => ({
  roundKey,
  ordinal,
  label: roundKey === 'final' ? 'The Final' : roundKey === 'semis' ? `Semifinal ${i} of 4` : `Qualifying · Race ${i} of 20`,
  short: roundKey === 'final' ? 'The Final' : roundKey === 'semis' ? `Semifinal ${i}` : `Qualifier ${i}`,
});
check('race header: heading and counter always describe the same race', () => {
  // A race is announced / running: that race, its ordinal.
  assert.deepStrictEqual(M.raceHeader({ current: R('heats', 7, 7), last: R('heats', 6, 6) }), { title: 'Qualifying · Race 7 of 20', count: 'Race 7 of 25', note: '' });
  // Between races: the next race in both, and the last result named apart.
  assert.deepStrictEqual(M.raceHeader({ next: R('heats', 7, 7), last: R('heats', 6, 6) }), { title: 'Next: Qualifier 7', count: 'Race 7 of 25', note: 'Last result: Qualifier 6' });
  assert.deepStrictEqual(M.raceHeader({ next: R('semis', 1, 21), last: R('heats', 20, 20) }), { title: 'Next: Semifinal 1', count: 'Race 21 of 25', note: 'Last result: Qualifier 20' });
  assert.deepStrictEqual(M.raceHeader({ next: R('final', 1, 25), last: R('semis', 4, 24) }), { title: 'Next: The Final', count: 'Race 25 of 25', note: 'Last result: Semifinal 4' });
  // Round complete, next round not drawn yet: say what's being drawn.
  assert.deepStrictEqual(M.raceHeader({ last: R('heats', 20, 20) }), { title: 'Drawing the semifinals', count: 'Race 20 of 25', note: 'Last result: Qualifier 20' });
  // Nothing run or announced; tournament over; a replay on stage.
  assert.deepStrictEqual(M.raceHeader({ next: R('heats', 1, 1) }), { title: 'Next: Qualifier 1', count: 'Race 1 of 25', note: '' });
  assert.deepStrictEqual(M.raceHeader({}), { title: 'Tournament starting', count: '', note: '' });
  assert.deepStrictEqual(M.raceHeader({ champion: true, last: R('final', 1, 25) }), { title: 'Tournament complete', count: 'Race 25 of 25', note: '' });
  assert.deepStrictEqual(M.raceHeader({ replay: R('heats', 6, 6), next: R('heats', 7, 7), last: R('heats', 6, 6) }), { title: 'Qualifying · Race 6 of 20', count: 'Race 6 of 25', note: 'Replay' });
});

check('your marble: advanced → drawn into a semifinal → finalist', () => {
  const a = st({ lastResult: { roundKey: 'heats', rank: 1, label: 'Qualifier 7' }, current: Q(12) });
  assert.strictEqual(a.key, 'advanced');
  assert.strictEqual(a.tag, 'Qualified for semifinals');
  assert.strictEqual(a.line, 'Won Qualifier 7 · semifinal draw after all qualifiers · Current race: Qualifier 12');
  const b = st({ lastResult: { roundKey: 'heats', rank: 1, label: 'Qualifier 7' }, drawnIn: { semis: true }, scheduled: SF(2), current: SF(1) });
  assert.strictEqual(b.key, 'advanced');
  assert.strictEqual(b.line, 'Races in Semifinal 2 · Current race: 1');
  const c = st({ lastResult: { roundKey: 'semis', rank: 1, label: 'Semifinal 3' }, drawnIn: { semis: true, final: true }, scheduled: { short: 'The Final', roundKey: 'final', number: 1 } });
  assert.strictEqual(c.key, 'finalist');
  assert.strictEqual(c.tag, 'Through to final');
  assert.strictEqual(c.line, 'Races in the Final');
  // A semifinal winner is a finalist the moment it wins — never a "semifinalist" again.
  const d = st({ stage: 'finalist', lastResult: { roundKey: 'semis', rank: 1, label: 'Semifinal 3' }, drawnIn: { semis: true } });
  assert.strictEqual(d.key, 'finalist');
  assert.strictEqual(d.tag, 'Through to final');
  assert.strictEqual(d.line, 'Won Semifinal 3 · through to the final');
  assert.strictEqual(st({ lastResult: { roundKey: 'semis', rank: 1, label: 'Semifinal 3' }, drawnIn: { semis: true } }).tag, 'Through to final', 'the same without a stage passed in');
});

check('your marble: a semifinal runner-up is the wildcard leader — with its time — only until a faster one is in', () => {
  const lr = { roundKey: 'semis', rank: 2, label: 'Semifinal 1' };
  const w = st({ stage: 'wildcard-leader', wildcard: { timeSec: 112.4167, semisToRun: 3 }, lastResult: lr, drawnIn: { semis: true } });
  assert.strictEqual(w.key, 'wildcard');
  assert.strictEqual(w.tag, 'Wildcard leader');
  assert.strictEqual(w.line, '2nd in Semifinal 1 · fastest runner-up so far (112.42 s) · 3 semifinals to run');
  assert.strictEqual(st({ stage: 'wildcard-leader', wildcard: { timeSec: 110.19, semisToRun: 1 }, lastResult: lr }).line, '2nd in Semifinal 1 · fastest runner-up so far (110.19 s) · 1 semifinal to run');
  assert.ok(st({ stage: 'wildcard-leader', wildcard: { timeSec: null, semisToRun: 2 }, lastResult: lr }).line.includes('(did not finish)'), 'a leader that did not finish says so');
  // Displaced: out at once, and told why.
  const o = st({ standing: 'eliminated', stage: 'eliminated', lastResult: lr });
  assert.strictEqual(o.key, 'out');
  assert.strictEqual(o.tag, 'Eliminated');
  assert.strictEqual(o.line, '2nd in Semifinal 1 · missed the wildcard · back next tournament');
  // All four semifinals in: the fastest runner-up is through.
  const f = st({ stage: 'finalist', wildcard: { timeSec: 91.75, semisToRun: 0 }, lastResult: { roundKey: 'semis', rank: 2, label: 'Semifinal 4' }, drawnIn: { semis: true } });
  assert.strictEqual(f.tag, 'Through to final');
  assert.strictEqual(f.line, 'Fastest runner-up of the semifinals (91.75 s) · takes the wildcard');
});

// ---- picker ------------------------------------------------------------------
const field = [
  { id: 1, name: 'World Peace', status: 'alive' },
  { id: 2, name: 'ETH Saver', status: 'eliminated' },
  { id: 42, name: 'Royal Flush', status: 'alive' },
  { id: 73, name: 'Molder', status: 'champion' },
];
check('picker default filter: still competing while running, all otherwise', () => {
  assert.strictEqual(M.defaultPickerFilter({ standings: field, champion: null }), 'alive');
  assert.strictEqual(M.defaultPickerFilter({ standings: field, champion: { id: 73 } }), 'all');
  assert.strictEqual(M.defaultPickerFilter({ standings: [], champion: null }), 'all');
  assert.strictEqual(M.defaultPickerFilter({ standings: field.map((m) => ({ ...m, status: 'eliminated' })), champion: null }), 'all');
});

check('picker filter + search by number or name', () => {
  assert.deepStrictEqual(M.filterMarbles(field, { filter: 'alive' }).map((m) => m.id), [1, 42, 73]);
  assert.deepStrictEqual(M.filterMarbles(field, { filter: 'all', query: '02' }).map((m) => m.id), [2]);
  assert.deepStrictEqual(M.filterMarbles(field, { filter: 'all', query: '2' }).map((m) => m.id), [2]); // exact number, not #42
  assert.deepStrictEqual(M.filterMarbles(field, { filter: 'all', query: 'royal' }).map((m) => m.id), [42]);
  assert.deepStrictEqual(M.filterMarbles(field, { filter: 'alive', query: 'eth' }), []); // out marbles hidden in the alive filter
  assert.deepStrictEqual(M.filterMarbles(field, { filter: 'all', query: 'zzz' }), []);
});

check('surprise me draws from the visible set, never the current pick', () => {
  const vis = M.filterMarbles(field, { filter: 'alive' });
  assert.ok(!M.surprisePool(vis, 42).some((m) => m.id === 42));
  assert.deepStrictEqual(M.surprisePool([{ id: 5 }], 5).map((m) => m.id), [5]); // only option → allowed
  assert.deepStrictEqual(M.surprisePool([], 1), []);
});

check('picker search: # is optional, numbers match padded or not, names ignore case', () => {
  const big = [...field, { id: 7, name: 'Lucky Seven', status: 'alive' }, { id: 70, name: 'Big Wave', status: 'alive' }, { id: 100, name: 'Centurion', status: 'alive' }];
  for (const q of ['7', '07', '007', '#7', '#07', '# 7', ' #07 ']) {
    assert.deepStrictEqual(M.filterMarbles(big, { query: q }).map((m) => m.id), [7], `"${q}" is marble 7 — not 70, not 73`);
  }
  assert.deepStrictEqual(M.filterMarbles(big, { query: '#100' }).map((m) => m.id), [100]);
  assert.deepStrictEqual(M.filterMarbles(big, { query: '100' }).map((m) => m.id), [100]);
  assert.deepStrictEqual(M.filterMarbles(big, { query: '#lucky' }).map((m) => m.id), [7], 'a # before a name is ignored too');
  assert.deepStrictEqual(M.filterMarbles(big, { query: 'WAVE' }).map((m) => m.id), [70]);
  assert.strictEqual(M.filterMarbles(big, { query: '#' }).length, big.length, 'a bare # is not a search yet');
  assert.strictEqual(M.normalizeQuery('  #07 '), '07');
});

// ---- featured lineups ----------------------------------------------------------
const roster = (...ids) => ids.map((id, i) => ({ slot: i, marbleId: id }));
const heat = (i, ids, result) => ({ key: `heats:${i}`, roster: roster(...ids), result: result || null });
const draw = [
  heat(0, [1, 2, 3, 4, 5], [{ marbleId: 1 }]),
  heat(1, [6, 7, 8, 9, 10]),
  heat(2, [11, 12, 13, 14, 15]),
];
check('lineups: racing is the live race, up next the race after it — from the draw only', () => {
  const live = M.pickerLineups({ races: draw, currentKey: 'heats:1', live: true });
  assert.strictEqual(live.racing.key, 'heats:1');
  assert.strictEqual(live.next.key, 'heats:2');
  // Countdown: announced but the gate hasn't opened — nothing is racing, and
  // the five about to race are "up next".
  const cd = M.pickerLineups({ races: draw, currentKey: 'heats:1', live: false });
  assert.strictEqual(cd.racing, null);
  assert.strictEqual(cd.next.key, 'heats:1');
  // Between races (nothing announced yet): the next drawn race.
  const gap = M.pickerLineups({ races: draw, currentKey: 'heats:0', live: false });
  assert.strictEqual(gap.racing, null);
  assert.strictEqual(gap.next.key, 'heats:1');
});
check('lineups: no future lineup is invented', () => {
  // The last drawn race is running and the next round isn't drawn: no "up next".
  const last = M.pickerLineups({ races: draw, currentKey: 'heats:2', live: true });
  assert.strictEqual(last.racing.key, 'heats:2');
  assert.strictEqual(last.next, null);
  // A race listed without its lineup is not a lineup.
  const undrawn = M.pickerLineups({ races: [...draw, { key: 'semis:0', roster: null, result: null }], currentKey: 'heats:2', live: true });
  assert.strictEqual(undrawn.next, null);
  // Champion crowned, no data, nothing known.
  assert.deepStrictEqual(M.pickerLineups({ races: draw, currentKey: null, live: false, champion: { id: 1 } }), { racing: null, next: null });
  assert.deepStrictEqual(M.pickerLineups({ races: [], currentKey: null, live: false }), { racing: null, next: null });
  assert.deepStrictEqual(M.pickerLineups(), { racing: null, next: null });
});
check('lineups feed the filter: five marbles, in lineup order, searchable', () => {
  const all = Array.from({ length: 15 }, (_, i) => ({ id: i + 1, name: 'M' + (i + 1), status: 'alive' }));
  const ids = [9, 6, 10, 7, 8];
  assert.deepStrictEqual(M.filterMarbles(all, { filter: 'racing', ids }).map((m) => m.id), ids);
  assert.deepStrictEqual(M.filterMarbles(all, { filter: 'next', ids, query: '#07' }).map((m) => m.id), [7]);
  assert.deepStrictEqual(M.filterMarbles(all, { filter: 'racing', ids, query: '1' }).map((m) => m.id), [10], 'a marble outside the lineup never appears in it (10 matches by name only)');
  assert.deepStrictEqual(M.filterMarbles(all, { filter: 'racing', ids: null }), []);
  // Surprise me on Racing Now can only ever land on one of the five.
  const pool = M.surprisePool(M.filterMarbles(all, { filter: 'racing', ids }), 6);
  assert.deepStrictEqual(pool.map((m) => m.id).sort((a, b) => a - b), [7, 8, 9, 10]);
});
check('default tab: racing during a race, up next in the countdown, the field otherwise', () => {
  const r = { key: 'heats:1' };
  const n = { key: 'heats:2' };
  assert.strictEqual(M.defaultPickerTab({ racing: r, next: n, standings: field }), 'racing');
  assert.strictEqual(M.defaultPickerTab({ racing: null, next: n, standings: field }), 'next');
  assert.strictEqual(M.defaultPickerTab({ racing: null, next: null, standings: field }), 'alive');
  assert.strictEqual(M.defaultPickerTab({ racing: null, next: null, standings: [] }), 'all');
  assert.strictEqual(M.defaultPickerTab({ racing: r, next: n, standings: field, champion: { id: 73 } }), 'all');
  assert.deepStrictEqual(M.PICKER_TABS.map((t) => t.label), ['Racing Now', 'Up Next', 'Still Competing', 'All Marbles']);
});
check('open picker follows the lineups only when the visitor has not steered it', () => {
  const r = { key: 'heats:1' };
  const n = { key: 'heats:2' };
  // Opened on "Up Next" by default; the gate opens → the same five are now "Racing Now".
  assert.strictEqual(M.followPickerTab({ tab: 'next', racing: r, next: n }), 'racing');
  // The race ends → back to the five that are up next.
  assert.strictEqual(M.followPickerTab({ tab: 'racing', racing: null, next: n }), 'next');
  // Nothing featured (champion, draw pending): stay put and explain.
  assert.strictEqual(M.followPickerTab({ tab: 'racing', racing: null, next: null }), 'racing');
  // A tab chosen by hand, a search in progress, or a field tab never moves.
  assert.strictEqual(M.followPickerTab({ tab: 'next', userChosen: true, racing: r, next: n }), 'next');
  assert.strictEqual(M.followPickerTab({ tab: 'next', query: 'roy', racing: r, next: n }), 'next');
  assert.strictEqual(M.followPickerTab({ tab: 'alive', racing: r, next: n }), 'alive');
  assert.strictEqual(M.followPickerTab({ tab: 'all', racing: r, next: n }), 'all');
});

check('racer card stats: nothing is shown as zero before the record loads', () => {
  assert.deepStrictEqual(M.careerStats(null), { wins: null, titles: null, races: null, winPct: null });
  assert.deepStrictEqual(M.careerStats({ id: 1, races: 1078, wins: 211, podiums: 643, titles: 7 }), { wins: 211, titles: 7, races: 1078, winPct: 20 });
  assert.deepStrictEqual(M.careerStats({ id: 2, races: 0, wins: 0, titles: 0 }), { wins: 0, titles: 0, races: 0, winPct: null });
  assert.strictEqual(M.careerStats({ races: 3, wins: 1 }).winPct, 33);
});

// ---- wait estimates ------------------------------------------------------------
check('race pace: the median gap between real starts, or nothing when they disagree', () => {
  const t0 = 1_700_000_000_000;
  const steady = [0, 120, 245, 362, 480].map((s) => t0 + s * 1000);
  assert.strictEqual(M.raceCadenceMs(steady), 119000); // gaps 120,125,117,118 → median 119 s
  assert.strictEqual(M.raceCadenceMs(steady.slice(0, 3)), null, 'two gaps are not a pace');
  assert.strictEqual(M.raceCadenceMs([]), null);
  assert.strictEqual(M.raceCadenceMs([t0, null, t0 + 1000, undefined]), null);
  // One pause among steady gaps is tolerated; an erratic run is not a pace.
  const paused = [0, 120, 240, 2000, 2120, 2240].map((s) => t0 + s * 1000);
  assert.strictEqual(M.raceCadenceMs(paused), 120000);
  const erratic = [0, 60, 400, 430, 900].map((s) => t0 + s * 1000);
  assert.strictEqual(M.raceCadenceMs(erratic), null);
});
check('wait estimate: exact for the announced race, paced for later ones, silent otherwise', () => {
  const now = 1_700_000_000_000;
  assert.strictEqual(M.estimateWaitMs({ now, anchorAt: now + 21000, racesAhead: 0, cadenceMs: null }), 21000);
  assert.strictEqual(M.estimateWaitMs({ now, anchorAt: now - 5000, racesAhead: 0, cadenceMs: 120000 }), null, 'already started');
  assert.strictEqual(M.estimateWaitMs({ now, anchorAt: now - 30000, racesAhead: 3, cadenceMs: 120000 }), 330000);
  assert.strictEqual(M.estimateWaitMs({ now, anchorAt: now - 30000, racesAhead: 3, cadenceMs: null }), null, 'no pace, no promise');
  assert.strictEqual(M.estimateWaitMs({ now, anchorAt: now - 115000, racesAhead: 1, cadenceMs: 120000 }), null, 'overdue by its own pace');
  assert.strictEqual(M.estimateWaitMs({ now, anchorAt: null, racesAhead: 2, cadenceMs: 120000 }), null);
  assert.strictEqual(M.estimateWaitMs({ now, anchorAt: now, racesAhead: -1, cadenceMs: 120000 }), null);
  assert.strictEqual(M.waitPhrase(20000), 'under a minute');
  assert.strictEqual(M.waitPhrase(70000), 'about a minute');
  assert.strictEqual(M.waitPhrase(330000), 'about 6 min');
  assert.strictEqual(M.waitPhrase(65 * 60000), 'about 1 h 5 min');
  assert.strictEqual(M.waitPhrase(null), '');
});

// ---- what a pick does ----------------------------------------------------------
check('picking a marble that is racing follows it now; a future racer gets its race and an offer', () => {
  const racing = M.pickOutcome({ standing: 'alive', racingNow: true, placement: 2 });
  assert.deepStrictEqual(racing, { kind: 'racing', line: 'Racing now · 2nd', followNow: true, offerFollow: false });
  assert.strictEqual(M.pickOutcome({ standing: 'alive', racingNow: true }).line, 'Racing now');
  const home = M.pickOutcome({ standing: 'alive', racingNow: true, placement: 1, finished: true });
  assert.strictEqual(home.line, 'Finished 1st');
  assert.strictEqual(home.followNow, false, 'nothing left to follow once it is home');

  const race = { short: 'Qualifier 15', ordinal: 15, total: 25 };
  const later = M.pickOutcome({ standing: 'alive', race, waitMs: 9 * 60000 });
  assert.deepStrictEqual(later, { kind: 'future', line: 'Race 15 of 25 · Qualifier 15 · about 9 min away', followNow: false, offerFollow: true });
  assert.strictEqual(M.pickOutcome({ standing: 'alive', race }).line, 'Race 15 of 25 · Qualifier 15', 'no reliable timing → no estimate');
  assert.strictEqual(M.pickOutcome({ standing: 'alive', race, startsInMs: 21000, waitMs: 500000 }).line, 'Race 15 of 25 · Qualifier 15 · starts in 0:21');
  assert.strictEqual(M.pickOutcome({ standing: 'alive', race, startsInMs: 3000 }).line, 'Race 15 of 25 · Qualifier 15 · starting now');
  assert.strictEqual(M.pickOutcome({ standing: 'alive', race: { short: 'The Final', ordinal: 25, total: 25 } }).line, 'Race 25 of 25 · The Final');
});
check('picking a marble with no drawn race never invents one', () => {
  const semi = M.pickOutcome({ standing: 'alive', fallbackLine: 'Won Qualifier 3 · semifinal draw after all qualifiers' });
  assert.deepStrictEqual(semi, { kind: 'waiting', line: 'Won Qualifier 3 · semifinal draw after all qualifiers', followNow: false, offerFollow: true });
  const out = M.pickOutcome({ standing: 'eliminated', racingNow: false, race: null, fallbackLine: '4th in Qualifier 3 · back next tournament' });
  assert.deepStrictEqual(out, { kind: 'out', line: '4th in Qualifier 3 · back next tournament', followNow: false, offerFollow: false });
  assert.strictEqual(M.pickOutcome({ standing: 'champion' }).kind, 'champion');
  const none = M.pickOutcome({ standing: null });
  assert.strictEqual(none.kind, 'unknown');
  assert.strictEqual(none.offerFollow, false);
});

// ---- renderer state machine ---------------------------------------------------
check('renderer: loading → ready / failed, retry → loading, late ready recovers', () => {
  assert.strictEqual(M.rendererNext('loading', 'api_ready'), 'ready');
  assert.strictEqual(M.rendererNext('loading', 'gl_missing'), 'failed');
  assert.strictEqual(M.rendererNext('loading', 'timeout'), 'failed');
  assert.strictEqual(M.rendererNext('failed', 'retry'), 'loading');
  assert.strictEqual(M.rendererNext('failed', 'api_ready'), 'ready');
  assert.strictEqual(M.rendererNext('ready', 'error'), 'failed');
  assert.strictEqual(M.rendererNext('ready', 'bogus'), 'ready');
});

// ---- replay requests -------------------------------------------------------
check('replay request: plays on a ready stage, waits for a loading one, falls back without 3D', () => {
  const race = { result: [{ rank: 1 }], raceSeed: 5, trackSeed: 9 };
  assert.strictEqual(M.replayRequest({ mode: 'server', rendererState: 'ready', race }).action, 'play');
  assert.strictEqual(M.replayRequest({ mode: 'server', rendererState: 'loading', race }).action, 'play-when-ready');
  const fb = M.replayRequest({ mode: 'server', rendererState: 'failed', race });
  assert.strictEqual(fb.action, 'fallback');
  assert.ok(/recorded finishing order/.test(fb.reason), 'the fallback explains itself');
});
check('replay request: never steals the stage from an imminent live race; nothing to replay locally or without a result', () => {
  const race = { result: [{ rank: 1 }], raceSeed: 5, trackSeed: 9 };
  assert.strictEqual(M.replayRequest({ mode: 'server', rendererState: 'ready', race, msToLive: 3000 }).action, 'wait');
  assert.strictEqual(M.replayRequest({ mode: 'server', rendererState: 'failed', race, msToLive: 3000 }).action, 'fallback', 'no 3D stage to protect: the recorded result is always available');
  assert.strictEqual(M.replayRequest({ mode: 'server', rendererState: 'ready', race, msToLive: 9000 }).action, 'play');
  assert.strictEqual(M.replayRequest({ mode: 'local', rendererState: 'ready', race }).action, 'unavailable');
  assert.strictEqual(M.replayRequest({ mode: 'server', rendererState: 'ready', race: { result: null, raceSeed: 5, trackSeed: 9 } }).action, 'unavailable');
  assert.strictEqual(M.replayRequest({ mode: 'server', rendererState: 'ready', race: null }).action, 'unavailable');
});

// ---- the art camera between races -------------------------------------------
// A gap: a tournament is known, nothing is racing, replaying or being celebrated
// on this stage, and the last finish has had its moment.
const GAP = { enabled: true, yielded: false, rendererState: 'ready', artMode: false, replaying: false, stageBusy: false, pendingResult: false, known: true, raceStarted: false, msToGate: 20000, paused: false, sinceResultMs: 9000 };
const between = (over) => M.betweenRaceCamera(Object.assign({}, GAP, over));
check('between races: the art camera has the gap, and knows when the next gate opens', () => {
  assert.deepStrictEqual(between({}), { on: true, why: 'gap', cueMs: 20000 });
  // Nothing scheduled yet (the few seconds before the next race is announced,
  // an intermission, a server with no tournament running): still a gap.
  assert.deepStrictEqual(between({ msToGate: null }), { on: true, why: 'gap', cueMs: 0 });
  // A page opened between races never saw a result here.
  assert.strictEqual(between({ sinceResultMs: null }).on, true);
});
check('between races: never during a race, a replay, a result card or the ceremony', () => {
  assert.deepStrictEqual(between({ raceStarted: true, msToGate: -4000 }), { on: false, why: 'racing' });
  assert.strictEqual(between({ msToGate: 0 }).why, 'racing', 'the gate has opened: the race is on its way to this screen');
  assert.strictEqual(between({ msToGate: -300 }).why, 'racing');
  assert.strictEqual(between({ replaying: true }).why, 'replay');
  assert.strictEqual(between({ stageBusy: true }).why, 'card');
  assert.strictEqual(between({ artMode: true }).why, 'art-mode', 'Art Mode already has the camera');
  assert.strictEqual(between({ known: false }).why, 'unknown', 'before the first snapshot a race may be on');
});
check('between races: the finish keeps the race\'s own camera first', () => {
  assert.strictEqual(between({ pendingResult: true }).why, 'finish', 'the result is in but the marbles are still rolling here');
  assert.strictEqual(between({ sinceResultMs: 0 }).why, 'finish');
  assert.strictEqual(between({ sinceResultMs: M.BETWEEN_HOLD_MS - 1 }).why, 'finish');
  assert.strictEqual(between({ sinceResultMs: M.BETWEEN_HOLD_MS }).on, true);
  assert.strictEqual(between({ sinceResultMs: 1000, holdMs: 500 }).on, true);
});
check('between races: the visitor\'s hand and switch win; no 3D view, no camera', () => {
  assert.strictEqual(between({ enabled: false }).why, 'off');
  assert.strictEqual(between({ yielded: true }).why, 'yielded');
  assert.strictEqual(between({ enabled: false, yielded: true, raceStarted: true }).why, 'off');
  for (const rs of ['loading', 'failed']) assert.strictEqual(between({ rendererState: rs }).why, 'stage');
});
check('between races: a paused server\'s overdue gate is still a gap', () => {
  assert.strictEqual(between({ msToGate: -60000, paused: true }).on, true);
  assert.strictEqual(between({ msToGate: -60000, paused: true }).cueMs, 0);
  assert.strictEqual(between({ msToGate: -60000, paused: true, raceStarted: true }).on, false, 'a race already on this stage is a race, paused or not');
});
check('between races: on by default; reduced motion turns it off unless it was switched on', () => {
  assert.strictEqual(M.betweenRaceDefault(null, false), true);
  assert.strictEqual(M.betweenRaceDefault(null, true), false);
  assert.strictEqual(M.betweenRaceDefault('1', true), true);
  assert.strictEqual(M.betweenRaceDefault('0', false), false);
  assert.strictEqual(M.betweenRaceDefault('0', true), false);
});


console.log(`\n${passed} checks passed`);
