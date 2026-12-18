'use strict';

// Tournament #906, played back into the real pages in a real browser.
//
//   node test/viewer-906.test.js          (npm run test:viewer)
//
// The viewer (public/index.html), the gallery and the champions archive are
// served as they are; only the feed is scripted. The messages are the real
// server's own — built by src/scheduler.js (snapshot(), raceView(),
// standings()) over src/tournament.js, redrawn from #906's revealed seed and
// fed #906's recorded results — and sent down a routed WebSocket in the order
// the server sends them. The 3D game frame is replaced by an empty page, so
// this needs no GPU and runs in seconds.
//
// What #906 got wrong on the live site, and what is checked here:
//   • "11 still competing" during Semifinal 4 (nine were)  → 20/17/13/9/5
//   • a displaced wildcard leader still shown as in        → out at once
//   • Sargent's 249 wins stuck in the picker after its 250th → fresh records
//   • a result arriving twice / after a reconnect           → counted once
//   • a new tournament                                      → everyone back in
//   • the favorite                                          → kept throughout
//   • gallery search for "#04"                              → marble 4
//   • the archive mixing UTC and local times                → local, UTC on hover

const assert = require('node:assert');
const fs = require('node:fs');
const http = require('node:http');
const path = require('node:path');
const { Tournament } = require('../src/tournament');
const { Scheduler } = require('../src/scheduler');
const { toMasterBuf } = require('../src/seeds');
const ssr = require('../src/ssr');
const FX = require('./fixtures/tournament-906.json');

const PUBLIC = path.join(__dirname, '..', 'public');
const OUT = path.join(__dirname, '..', 'test-artifacts');
const MIME = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript', '.css': 'text/css', '.png': 'image/png', '.webp': 'image/webp', '.svg': 'image/svg+xml', '.json': 'application/json', '.ico': 'image/x-icon', '.woff2': 'font/woff2' };

function loadPlaywright() {
  try { return require('playwright'); } catch { return require('/opt/node22/lib/node_modules/playwright'); }
}

let passed = 0;
let failed = 0;
async function check(name, fn) {
  try {
    await fn();
    console.log('  ✅ ' + name);
    passed++;
  } catch (e) {
    failed++;
    console.error('  ❌ ' + name + '\n     ', e && e.stack);
    process.exitCode = 1;
  }
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// ---- the scripted server ---------------------------------------------------------
// One tournament at a time, held by a real Scheduler that is never started:
// the test moves it by hand and the scheduler describes it.
const LEAD_MS = 400;
function makeTournament(masterSeedHexOrNumber, id) {
  const T = new Tournament(toMasterBuf(masterSeedHexOrNumber), id);
  const sch = new Scheduler({ tournament: T, db: null, simulator: null, tournamentId: id, broadcast: () => {}, config: { announceLeadMs: LEAD_MS, verbose: false } });
  return { T, sch, id };
}
const world = {
  cur: makeTournament(FX.masterSeedHex, FX.tournamentId),
  sockets: new Set(),
  careersHits: 0,
  // Lifetime records before #906 began. Sargent (#65) stands at 248 wins: its
  // qualifier win makes 249, its Semifinal 4 win 250 — the numbers from the report.
  base: new Map(Array.from({ length: 100 }, (_, i) => {
    const id = i + 1;
    return [id, { id, races: 600 + id, wins: id === 65 ? 248 : 100 + ((id * 7) % 40), podiums: 300 + id, titles: id === 7 ? 6 : id % 5 }];
  })),
};
// What the database would answer right now: the stored results, summed.
function careersNow() {
  const out = new Map([...world.base].map(([id, c]) => [id, { ...c }]));
  const { T } = world.cur;
  for (const round of T.rounds) for (const race of round.races) for (const row of race.result || []) {
    const c = out.get(row.marbleId);
    c.races++;
    if (row.rank === 1) c.wins++;
    if (row.rank <= 3) c.podiums++;
  }
  if (T.champion != null) out.get(T.champion).titles++;
  return [...out.values()];
}
const send = (msg) => { const text = JSON.stringify(msg); for (const ws of world.sockets) { try { ws.send(text); } catch {} } return msg; };
const snapshot = () => world.cur.sch.snapshot();
const race = (key) => { for (const round of world.cur.T.rounds) for (const r of round.races) if (r.key === key) return r; return null; };
function announce(key) {
  const { sch } = world.cur;
  const r = race(key);
  r.status = 'announced';
  r.scheduledStart = Date.now() + LEAD_MS;
  sch.current = { raceKey: key, phase: 'announced', scheduledStart: r.scheduledStart };
  return send({ type: 'race_announced', serverNow: Date.now(), scheduledStart: r.scheduledStart, announceLeadMs: LEAD_MS, playbackRate: sch.cfg.playbackRate, race: sch.raceView(r) });
}
function start(key) {
  const { sch } = world.cur;
  const r = race(key);
  r.status = 'running';
  r.startedAt = Date.now();
  if (r.raceSeed == null) r.raceSeed = 906000 + world.cur.T.rounds.reduce((n, round) => n + round.races.filter((x) => x.result).length, 0); // revealed at the gate, as live
  sch.current = { raceKey: key, phase: 'running', scheduledStart: r.scheduledStart };
  return send({ type: 'race_start', raceKey: key, trackSeed: r.trackSeed, courseGen: r.courseGen || 1, raceSeed: r.raceSeed, publicContribution: null, publicSource: null, clientSeeds: [], beacon: null, scheduledStart: r.scheduledStart, startedAt: r.startedAt, serverNow: Date.now() });
}
// The recorded finishing order for a #906 race; for any other tournament, the roster order.
function recorded(r) {
  const rec = world.cur.id === FX.tournamentId ? FX.races.find((x) => x.key === r.key) : null;
  const rows = rec ? rec.results : r.roster.map((s, i) => ({ marbleId: s.marbleId, marbleName: s.marbleName, lane: s.lane, color: s.color, timeSec: 90 + i }));
  return rows.map((x) => ({ slot: r.roster.find((s) => s.marbleId === x.marbleId).slot, marbleId: x.marbleId, marbleName: x.marbleName, lane: x.lane, color: x.color, timeSec: x.timeSec }));
}
function resultMsg(key) {
  const { sch } = world.cur;
  const r = race(key);
  return { type: 'race_result', serverNow: Date.now(), raceKey: key, result: r.result, trackSeed: r.trackSeed, courseGen: r.courseGen || 1, raceSeed: r.raceSeed, publicContribution: null, publicSource: null, clientSeeds: [], beacon: null, standings: sch.standings() };
}
function finish(key) {
  const { T, sch } = world.cur;
  const r = race(key);
  T.applyResult(r, recorded(r)); // stored first…
  r.status = 'done';
  r.revealedAt = Date.now();
  sch.current = null;
  return send(resultMsg(key)); // …then announced, as the server does
}
function buildNextRound() {
  const { T, sch } = world.cur;
  const next = T.advance();
  if (next) send({ type: 'round_built', serverNow: Date.now(), round: { key: next.key, title: next.title, idx: next.idx, races: next.races.map((r) => sch.raceView(r)) } });
  return next;
}
function complete() {
  const { T, sch } = world.cur;
  T.advance(); // the final's winner becomes champion
  sch.completedAt = Date.now();
  sch.nextAt = Date.now() + 600000;
  return send({ type: 'tournament_complete', completedAt: sch.completedAt, nextAt: sch.nextAt, champion: { id: T.champion, name: T.marbleName(T.champion) }, commit: sch.commit, serverNow: Date.now() });
}

// The archive page's data: #906 and two older tournaments, hours apart.
function archive() {
  const row = (tournamentId, id, completedAt, titleNumber) => ({
    tournamentId, masterSeed: 1, masterSeedHex: 'ab'.repeat(32), commit: 'c0ffee', createdAt: completedAt - 3600000, completedAt,
    champion: { id, name: Tournament.marbleNameFor(id) }, titleNumber, lifetimeTitles: titleNumber,
    path: [{ raceKey: 'heats:5', roundKey: 'heats', indexInRound: 5, rank: 1, timeSec: 95.2 }, { raceKey: 'semis:3', roundKey: 'semis', indexInRound: 3, rank: 2, timeSec: 91.75 }, { raceKey: 'final:0', roundKey: 'final', indexInRound: 0, rank: 1, timeSec: 90.6 }],
    final: [{ rank: 1, marbleId: id, marbleName: Tournament.marbleNameFor(id), lane: 'RED', color: '#d9534f', timeSec: 90.6 }],
    racesRun: 25,
  });
  // 03:14 UTC on 17 Dec: still the evening of the 16th in New York.
  const history = [row(906, 7, Date.UTC(2026, 11, 17, 3, 14), 7), row(905, 65, Date.UTC(2026, 11, 17, 2, 10), 3), row(904, 49, Date.UTC(2026, 11, 16, 15, 5), 2)];
  const table = [{ id: 7, name: 'Batty', titles: 7, lastTournamentId: 906 }, { id: 65, name: 'Sargent', titles: 3, lastTournamentId: 905 }, { id: 49, name: 'Espresso', titles: 2, lastTournamentId: 904 }];
  const hof = { tournamentsCompleted: 906, racesRun: 22650, distinctChampions: 3, currentChampion: { id: 7, name: 'Batty', tournamentId: 906, titles: 7 }, titleTable: table, mostTitles: table, repeatChampions: [], longestStreak: null };
  const coverage = { completed: 3, abandoned: 0, running: 0, oldestId: 904, newestId: 906 };
  return { history, hof, coverage };
}
const flags = { hofDown: false };

function serve() {
  const json = (res, body, code = 200) => { res.writeHead(code, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' }); res.end(JSON.stringify(body)); };
  const server = http.createServer((req, res) => {
    const url = new URL(req.url, 'http://x');
    const p = url.pathname;
    if (p === '/api/state') return json(res, snapshot());
    if (p === '/api/careers') { world.careersHits++; return json(res, { careers: careersNow() }); }
    if (p === '/api/hall-of-fame') return flags.hofDown ? json(res, { error: 'down' }, 503) : json(res, archive().hof);
    if (p === '/api/champions') {
      const a = archive();
      const ids = (url.searchParams.get('marble') || '').split(',').map(Number).filter(Boolean);
      const history = ids.length ? a.history.filter((t) => ids.includes(t.champion.id)) : a.history;
      return json(res, { champions: history.map((t) => ({ tournament_id: t.tournamentId, champion_marble_id: t.champion.id, completed_at: t.completedAt })), history, coverage: a.coverage, gaps: [], hasMore: false });
    }
    if (p.startsWith('/api/')) return json(res, { error: 'not found' }, 404);
    // The game frame: an empty page (no WebGL in this test).
    if (p === '/marble_run.html') { res.writeHead(200, { 'Content-Type': MIME['.html'] }); return res.end('<!doctype html><title>stub</title>'); }
    if (p === '/champions') {
      const a = archive();
      res.writeHead(200, { 'Content-Type': MIME['.html'] });
      return res.end(ssr.renderChampions(fs.readFileSync(path.join(PUBLIC, 'champions.html'), 'utf8'), { history: a.history, hof: a.hof, coverage: a.coverage, gaps: [], hasMore: false }));
    }
    const rel = p === '/' ? '/index.html' : p === '/gallery' ? '/gallery.html' : decodeURIComponent(p);
    const file = path.normalize(path.join(PUBLIC, rel));
    if (!file.startsWith(PUBLIC) || !fs.existsSync(file) || fs.statSync(file).isDirectory()) { res.writeHead(404); return res.end(); }
    res.writeHead(200, { 'Content-Type': MIME[path.extname(file)] || 'application/octet-stream', 'Cache-Control': 'no-store' });
    fs.createReadStream(file).pipe(res);
  });
  return new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve(server)));
}

(async () => {
  console.log('viewer regression: Tournament #906 in the browser\n');
  let chromium;
  try { ({ chromium } = loadPlaywright()); } catch (e) {
    console.error('  Playwright is not installed: this test needs a browser.');
    process.exit(process.env.BROWSERS_REQUIRED === '1' ? 1 : 0);
  }
  fs.mkdirSync(OUT, { recursive: true });
  const server = await serve();
  const base = `http://127.0.0.1:${server.address().port}`;
  const browser = await chromium.launch();
  // A visitor in New York: UTC and local time differ by hours, and by a day at night.
  const context = await browser.newContext({ viewport: { width: 1280, height: 800 }, timezoneId: 'America/New_York', locale: 'en-US' });
  const page = await context.newPage();
  const errors = [];
  page.on('pageerror', (e) => errors.push(String(e && e.message)));
  // The live feed: every (re)connection gets the snapshot first, like the server's.
  await page.routeWebSocket(/\/ws$/, (ws) => {
    world.sockets.add(ws);
    ws.onClose(() => world.sockets.delete(ws));
    ws.send(JSON.stringify(snapshot()));
  });

  const until = async (fn, what, arg, ms = 8000) => {
    const t0 = Date.now();
    let last;
    for (;;) {
      try { last = await page.evaluate(fn, arg); } catch (e) { last = 'error: ' + e.message; }
      if (last === true) return;
      if (Date.now() - t0 > ms) throw new Error(`timed out waiting for: ${what} (last: ${JSON.stringify(last)})`);
      await sleep(60);
    }
  };
  // What the screens say right now, read from the DOM a visitor sees.
  const screen = () => page.evaluate(() => {
    const text = (sel) => { const e = document.querySelector(sel); return e ? e.textContent.trim() : null; };
    return {
      aliveTab: text('#pkTabAlive .pk-tab-n'),
      note: text('#pickerNote'),
      preRace: text('#prRemaining'),
      myTag: text('#myMarble .mm-k .tag'),
      myLine: text('#myMarble .mm-line'),
      myRecord: (document.querySelector('#myMarble .mm-line') || {}).title || null,
      follow: followId,
      conn: (document.getElementById('conn') || {}).dataset ? document.getElementById('conn').dataset.state : null,
    };
  });
  const gridStatus = (ids) => page.evaluate((list) => Object.fromEntries(list.map((id) => { const e = document.querySelector(`#pickerGrid .pk[data-id="${id}"] .pk-status`); return [id, e ? e.textContent.trim() : null]; })), ids);
  // The tournament drawer (it renders only while open): the count over its
  // field list, and what each row of the last result says.
  const drawer = () => page.evaluate(() => {
    openDrawer('race');
    const b = document.querySelector('#fieldAll summary b');
    return { field: b ? b.textContent.trim() : null, tags: [...document.querySelectorAll('#drRows .mrow')].map((r) => { const t = r.querySelector('.tag'); return t ? t.textContent : r.querySelector('.mrow-status').textContent.trim(); }) };
  });
  // The bracket tab's semifinal rows, opened: every row's tag, per semifinal.
  const bracket = () => page.evaluate(() => {
    bracketRound = 'semis';
    openDrawer('bracket');
    return [...document.querySelectorAll('#panelBracket details.rr-x.done')].map((d) => [...d.querySelectorAll('.mrow .tag')].map((t) => t.textContent));
  });
  const showTab = (tab) => page.evaluate((t) => { picker.tab = t; picker.userTab = true; picker.query = ''; const s = document.getElementById('pickerSearch'); if (s) s.value = ''; _pickerSig = ''; renderPicker(); }, tab);
  const standingsAlive = () => page.evaluate(() => model.standings.filter((m) => m.status === 'alive').length);
  const shot = (name) => page.screenshot({ path: path.join(OUT, `viewer-906-${name}.png`) }).catch(() => {});

  // ---- after qualifying -----------------------------------------------------------
  // The server has run all twenty qualifiers and drawn the semifinals.
  {
    const { T } = world.cur;
    for (const r of T.rounds[0].races) { T.applyResult(r, recorded(r)); r.status = 'done'; r.revealedAt = Date.now(); }
    T.advance();
  }
  await page.goto(base + '/');
  await until(() => typeof model !== 'undefined' && model.tournamentId === 906 && model.standings.length === 100 && mode === 'server', 'the viewer to load tournament 906');
  // Count what the viewer does with results, to catch anything done twice.
  await page.evaluate(() => {
    window.__n = { results: 0, wins: [] };
    const orig = onRaceResult;
    onRaceResult = function (race) { window.__n.results++; return orig.apply(this, arguments); };
    const say = announce;
    announce = function (text) { if (/ wins /.test(text)) window.__n.wins.push(text); return say.apply(this, arguments); };
  });

  await check('after qualifying: 20 still competing, on every screen', async () => {
    await page.evaluate(() => openPicker({ tab: 'alive' }));
    await until(() => !document.getElementById('pickerModal').hidden && document.querySelectorAll('#pickerGrid .pk').length === 20, 'the picker to list the twenty qualifiers');
    const s = await screen();
    assert.strictEqual(s.aliveTab, '(20)');
    assert.strictEqual(s.note, '20 still competing. The rest return next tournament.');
    assert.strictEqual(await standingsAlive(), 20);
    const st = await gridStatus([65, 7]);
    assert.strictEqual(st[65], 'Qualified for semifinals');
    assert.strictEqual(st[7], 'Qualified for semifinals');
    assert.strictEqual((await drawer()).field, '20 still competing');
  });

  await check('favorite: found with "#65" in the picker and chosen', async () => {
    await page.evaluate(() => openPicker({ tab: 'all' }));
    await until(() => !document.getElementById('pickerModal').hidden, 'the picker to open');
    await page.fill('#pickerSearch', '#65');
    await until(() => document.querySelectorAll('#pickerGrid .pk').length === 1, 'the search to narrow to one marble');
    assert.deepStrictEqual(await page.evaluate(() => [...document.querySelectorAll('#pickerGrid .pk')].map((b) => [b.dataset.id, b.querySelector('.pk-name').textContent])), [['65', 'Sargent']]);
    await sleep(700); // cards just changed under the pointer: taps are held for a moment
    await page.evaluate(() => document.querySelector('#pickerGrid .pk[data-id="65"]').click());
    await until(() => followId === 65, 'the pick to register');
    await page.evaluate(() => closePicker());
    await until(() => !!document.querySelector('#myMarble .mm-k .tag'), 'the favorite card');
    const s = await screen();
    assert.strictEqual(s.myTag, 'Qualified for semifinals');
    assert.ok(/Races in Semifinal 4/.test(s.myLine), s.myLine);
    assert.strictEqual(await page.evaluate(() => localStorage.getItem('marbleFollow')), '65');
    await until(() => (document.querySelector('#myMarble .mm-line') || {}).title === '🏆 0 titles' || /249 wins/.test((document.querySelector('#myMarble .mm-line') || {}).title || ''), 'its record: 249 wins after the qualifier');
  });

  // ---- the semifinals ---------------------------------------------------------------
  const runSemi = async (i) => {
    const key = 'semis:' + i;
    announce(key);
    await until((k) => model.currentKey === k, key + ' announced', key);
    start(key);
    await until((k) => startedRaces.has(k), key + ' started', key);
    // On a real stage the game answers here and the viewer repaints; the
    // empty game frame never does, so ask for the repaint.
    await page.evaluate(() => renderAll());
    return key;
  };
  const afterSemi = async (i, want) => {
    finish('semis:' + i);
    await until((k) => !!(model.racesByKey.get(k) || {}).result, 'the result of semifinal ' + (i + 1), 'semis:' + i);
    await page.evaluate(() => { openPicker({ tab: 'alive' }); });
    await until((n) => document.querySelectorAll('#pickerGrid .pk').length === n, `the picker to list ${want}`, want);
    const s = await screen();
    assert.strictEqual(s.aliveTab, `(${want})`, 'picker tab');
    assert.strictEqual(s.note, `${want} still competing. The rest return next tournament.`, 'picker note');
    assert.strictEqual(await standingsAlive(), want, 'standings');
    assert.strictEqual(await page.evaluate(() => remainingCount()), want, 'celebration cards');
    // The pre-race panel's line (the panel itself only shows over a ready 3D stage).
    assert.strictEqual(await page.evaluate(() => UI.remainingLine({ standings: model.standings, champion: model.champion, activeRound: activeRound() })), `${want} marbles remaining`, 'pre-race panel');
  };

  await check('semifinal 1: 17 remain — Blocky is the wildcard leader, with its time', async () => {
    await runSemi(0);
    await afterSemi(0, 17);
    const st = await gridStatus([68, 24, 74, 65]);
    assert.strictEqual(st[68], 'Through to final', 'Complainoor won: a finalist, not a "semifinalist"');
    assert.strictEqual(st[24], 'Wildcard leader · 112.42 s');
    assert.strictEqual(st[74], null, 'third place is not in the "still competing" list');
    assert.strictEqual(st[65], 'Qualified for semifinals');
    await shot('after-sf1-picker');
    // The same picker on a phone, for a human look (test-artifacts/).
    await page.setViewportSize({ width: 390, height: 760 });
    await sleep(250);
    await shot('after-sf1-picker-phone');
    await page.evaluate(() => closePicker());
    await sleep(250);
    await shot('after-sf1-card-phone');
    await page.setViewportSize({ width: 1280, height: 800 });
    const d = await drawer();
    assert.strictEqual(d.field, '17 still competing', 'tournament drawer');
    assert.deepStrictEqual(d.tags, ['Through to final', 'Wildcard leader · 112.42 s', 'Eliminated', 'Eliminated', 'Eliminated'], 'the result rows say the same');
    assert.deepStrictEqual(await bracket(), [d.tags], 'and so does the bracket');
    await page.evaluate(() => { const x = document.querySelector('#panelBracket details.rr-x.done'); if (x) x.open = true; });
    await sleep(500);
    await shot('after-sf1-bracket');
  });

  await check('semifinal 2: 13 remain — Cowboy (110.28 s) takes the lead and Blocky is out at once', async () => {
    await runSemi(1);
    await afterSemi(1, 13);
    await showTab('all');
    await until(() => document.querySelectorAll('#pickerGrid .pk').length === 100, 'all 100 listed');
    const st = await gridStatus([24, 17, 86]);
    assert.strictEqual(st[24], 'Eliminated');
    assert.strictEqual(st[17], 'Wildcard leader · 110.28 s');
    assert.strictEqual(st[86], 'Through to final');
    const b = await bracket();
    assert.strictEqual(b[0][1], 'Eliminated', 'Semifinal 1\'s runner-up row in the bracket is brought up to date');
    assert.strictEqual(b[1][1], 'Wildcard leader · 110.28 s');
    assert.strictEqual((await drawer()).field, '13 still competing');
  });

  await check('semifinal 3: 9 remain — Thrillr (110.19 s) displaces Cowboy', async () => {
    await runSemi(2);
    await afterSemi(2, 9);
    await showTab('all');
    await until(() => document.querySelectorAll('#pickerGrid .pk').length === 100, 'all 100 listed');
    const st = await gridStatus([17, 25, 49]);
    assert.strictEqual(st[17], 'Eliminated');
    assert.strictEqual(st[25], 'Wildcard leader · 110.19 s');
    assert.strictEqual(st[49], 'Through to final');
  });

  await check('during Semifinal 4: 9 still competing (the live site said 11), and Sargent shows 249 wins', async () => {
    await runSemi(3);
    await page.evaluate(() => openPicker({ tab: 'alive' }));
    await until(() => document.querySelectorAll('#pickerGrid .pk').length === 9, 'nine marbles listed');
    const s = await screen();
    assert.strictEqual(s.aliveTab, '(9)');
    assert.strictEqual(s.note, '9 still competing. The rest return next tournament.');
    assert.strictEqual(s.myTag, 'Racing now');
    const st = await gridStatus([65, 7, 25, 68, 24, 17]);
    assert.strictEqual(st[65], 'Racing now');
    assert.strictEqual(st[7], 'Racing now');
    assert.strictEqual(st[25], 'Wildcard leader · 110.19 s');
    assert.strictEqual(st[68], 'Through to final');
    assert.strictEqual(st[24], null, 'the beaten runners-up are not listed');
    assert.strictEqual(st[17], null);
    await shot('during-sf4-still-competing');
    await showTab('racing');
    await until(() => !!document.querySelector('#pickerFeatured .fc[data-id="65"]'), 'Sargent on the Racing Now cards');
    await until(() => document.querySelector('#pickerFeatured .fc[data-id="65"] .fc-stat b').textContent === '249', 'Sargent: 249 wins before the result');
    await shot('during-sf4-racing-now');
    assert.strictEqual((await drawer()).field, '9 still competing', 'tournament drawer');
    assert.deepStrictEqual((await bracket()).map((rows) => rows[1]), ['Eliminated', 'Eliminated', 'Wildcard leader · 110.19 s'], 'bracket: one runner-up left in line');
    await page.evaluate(() => document.querySelectorAll('#panelBracket details.rr-x.done').forEach((x) => { x.open = true; }));
    await sleep(500);
    await shot('during-sf4-bracket');
  });

  let sf4;
  await check('Semifinal 4 result: 5 remain, and Sargent\'s 250th win shows straight away', async () => {
    const hits = world.careersHits;
    finish('semis:3');
    sf4 = resultMsg('semis:3');
    await until(() => !!(model.racesByKey.get('semis:3') || {}).result, 'the result of semifinal 4');
    await until(() => /250 wins/.test((document.querySelector('#myMarble .mm-line') || {}).title || ''), 'the favorite card to show 250 wins', null, 6000);
    assert.ok(world.careersHits > hits, 'the records were asked for again after the result');
    assert.strictEqual(await page.evaluate(() => careerOf(65).wins), 250);
    assert.strictEqual(await page.evaluate(() => careerOf(7).wins), await page.evaluate(() => _careers.get(7).wins));
    await page.evaluate(() => openPicker({ tab: 'alive' }));
    await until(() => document.querySelectorAll('#pickerGrid .pk').length === 5, 'five marbles listed');
    const s = await screen();
    assert.strictEqual(s.aliveTab, '(5)');
    assert.strictEqual(s.myTag, 'Through to final', 'Sargent won Semifinal 4');
    const st = await gridStatus([65, 7, 25, 68, 86, 49]);
    assert.deepStrictEqual(st, { 65: 'Through to final', 7: 'Through to final', 25: null, 68: 'Through to final', 86: 'Through to final', 49: 'Through to final' });
    const d = await drawer();
    assert.strictEqual(d.field, '5 still competing');
    assert.deepStrictEqual(d.tags.slice(0, 3), ['Through to final', 'Through to final · wildcard', 'Eliminated']);
    assert.deepStrictEqual((await bracket()).map((rows) => rows[1]), ['Eliminated', 'Eliminated', 'Eliminated', 'Through to final · wildcard']);
  });

  await check('the final is drawn and announced: Sargent\'s card in the picker reads 250 wins and a 250-win rate', async () => {
    buildNextRound();
    await until(() => model.rounds.some((r) => r.key === 'final'), 'the final to be drawn');
    assert.strictEqual(await standingsAlive(), 5);
    announce('final:0');
    await until(() => model.currentKey === 'final:0', 'the final announced');
    await page.evaluate(() => openPicker({ tab: 'next' }));
    await until(() => !!document.querySelector('#pickerFeatured .fc[data-id="65"]'), 'Sargent on the Up Next cards');
    const stats = await page.evaluate(() => [...document.querySelectorAll('#pickerFeatured .fc[data-id="65"] .fc-stat b')].map((b) => b.textContent));
    const c = careersNow().find((x) => x.id === 65);
    assert.strictEqual(c.wins, 250);
    assert.deepStrictEqual(stats, ['250', String(c.titles), Math.round((c.wins / c.races) * 100) + '%'], 'wins, titles and win rate from the same record the gallery reads');
    const s = await screen();
    assert.strictEqual(s.myTag, 'Up next');
    assert.strictEqual(s.aliveTab, '(5)');
    await shot('final-up-next');
  });

  await check('the same result sent again — twice — is not announced, celebrated or counted again', async () => {
    const before = await page.evaluate(() => ({ results: window.__n.results, wins: window.__n.wins.slice(), alive: remainingCount(), w: careerOf(65).wins }));
    assert.strictEqual(before.results, 4, 'four semifinal results so far, each handled once');
    assert.strictEqual(before.wins.filter((t) => /Semifinal 4/.test(t)).length, 1);
    send(sf4);
    send(sf4);
    send(resultMsg('semis:0'));
    await sleep(900);
    const after = await page.evaluate(() => ({ results: window.__n.results, wins: window.__n.wins.slice(), alive: remainingCount(), w: careerOf(65).wins }));
    assert.deepStrictEqual(after, before);
  });

  await check('reconnect: the snapshot and a late copy of the result change nothing; the favorite stays', async () => {
    const before = await page.evaluate(() => ({ results: window.__n.results, wins: window.__n.wins.length, alive: remainingCount(), w: careerOf(65).wins, follow: followId }));
    for (const ws of [...world.sockets]) ws.close();
    await until(() => document.getElementById('conn').dataset.state === 'reconnecting', 'the viewer to notice the lost feed');
    await until(() => document.getElementById('conn').dataset.state === 'live', 'the viewer to reconnect', null, 10000);
    assert.strictEqual(world.sockets.size, 1, 'one new connection');
    send(sf4); // an event the server had queued before the drop
    await sleep(700);
    const after = await page.evaluate(() => ({ results: window.__n.results, wins: window.__n.wins.length, alive: remainingCount(), w: careerOf(65).wins, follow: followId }));
    assert.deepStrictEqual(after, before);
    assert.strictEqual(after.alive, 5);
    assert.strictEqual(after.w, 250, '250, not 251');
    assert.strictEqual(after.follow, 65);
    const s = await screen();
    assert.strictEqual(s.myTag, 'Up next');
  });

  await check('the final: Batty is champion, everyone else is eliminated, and its title is counted once', async () => {
    start('final:0');
    await until(() => startedRaces.has('final:0'), 'the final started');
    finish('final:0');
    complete();
    await until(() => !!model.champion && model.champion.id === 7, 'the champion declared');
    await until(() => careerOf(7).titles === 7, 'Batty\'s seventh title on record', null, 6000);
    await page.evaluate(() => openPicker({ tab: 'all' }));
    await until(() => document.querySelectorAll('#pickerGrid .pk').length === 100, 'all 100 listed');
    const st = await gridStatus([7, 65, 49, 24]);
    assert.deepStrictEqual(st, { 7: 'Champion', 65: 'Eliminated', 49: 'Eliminated', 24: 'Eliminated' });
    const s = await screen();
    assert.strictEqual(s.aliveTab, '(1)');
    assert.strictEqual(s.myTag, 'Eliminated');
    assert.strictEqual((await drawer()).field, '1 still competing');
    assert.strictEqual(await page.evaluate(() => window.__n.results), 5, 'five results since the page loaded, five handled');
    assert.strictEqual(await page.evaluate(() => careerOf(65).wins), 250);
    await page.evaluate(() => closePicker());
  });

  // ---- a new tournament ----------------------------------------------------------
  await check('tournament reset: all 100 are back in, the favorite is kept, and race keys start over', async () => {
    world.base = new Map(careersNow().map((c) => [c.id, c])); // #906 is history now
    world.cur = makeTournament(907, 907);
    send(snapshot());
    await until(() => model.tournamentId === 907 && !model.champion, 'tournament 907 to begin');
    await page.evaluate(() => { celStopAll('test'); openPicker({ tab: 'alive' }); });
    await until(() => document.querySelectorAll('#pickerGrid .pk').length === 100, 'all 100 listed as still competing');
    let s = await screen();
    assert.strictEqual(s.aliveTab, '(100)');
    assert.strictEqual(s.note, 'All 100 marbles are still in.');
    assert.strictEqual(s.follow, 65, 'still Sargent');
    assert.ok(['Awaiting qualifier', 'Up next'].includes(s.myTag), s.myTag);
    const far = world.cur.T.rounds[0].races[10].roster[0].marbleId; // races in qualifier 11
    assert.strictEqual((await gridStatus([far]))[far], 'Awaiting qualifier', 'last tournament\'s eliminations are gone');
    // "heats:0" was a race key in #906 too: this result is new, and must count.
    const n = await page.evaluate(() => window.__n.results);
    announce('heats:0');
    await until(() => model.currentKey === 'heats:0', 'qualifier 1 announced');
    start('heats:0');
    await until(() => startedRaces.has('heats:0'), 'qualifier 1 started');
    finish('heats:0');
    await until(() => !!(model.racesByKey.get('heats:0') || {}).result, 'qualifier 1 result');
    assert.strictEqual(await page.evaluate(() => window.__n.results), n + 1);
    assert.strictEqual(await standingsAlive(), 96);
    await until(() => document.querySelector('#pkTabAlive .pk-tab-n').textContent === '(96)', 'the picker to say 96');
    assert.strictEqual((await drawer()).field, '96 still competing');
    await page.evaluate(() => { closeDrawer(); closePicker(); });
  });

  await check('favorite persists across a reload, with fresh records', async () => {
    await page.reload();
    await until(() => typeof model !== 'undefined' && model.tournamentId === 907 && model.standings.length === 100, 'the viewer to load again');
    await until(() => !!document.querySelector('#myMarble .mm-k .tag'), 'the favorite card');
    const s = await screen();
    assert.strictEqual(s.follow, 65);
    assert.ok(/Sargent/.test(await page.evaluate(() => document.querySelector('#myMarble .mm-name').textContent)));
    await until(() => _careersState === 'ok', 'records loaded');
    const c = careersNow().find((x) => x.id === 65);
    assert.strictEqual(await page.evaluate(() => careerOf(65).wins), c.wins);
    assert.strictEqual(await standingsAlive(), 96, 'and the field as the server has it now');
  });

  // ---- the gallery ---------------------------------------------------------------
  const gpage = await context.newPage();
  gpage.on('pageerror', (e) => errors.push('gallery: ' + String(e && e.message)));
  await gpage.goto(base + '/gallery');
  await gpage.waitForFunction(() => document.querySelectorAll('#grid .card[data-id]').length === 100);
  const search = async (q) => {
    await gpage.fill('#q', q);
    await sleep(120);
    return gpage.evaluate(() => [...document.querySelectorAll('#grid .card[data-id]')].map((c) => Number(c.dataset.id))); // (not the empty shelf bays)
  };
  await check('gallery search: #04, 04, 4 and #4 all find marble 4', async () => {
    for (const q of ['#04', '04', '4', '#4', '  #04  ']) assert.deepStrictEqual(await search(q), [4], `"${q}"`);
    assert.strictEqual(await gpage.evaluate(() => document.getElementById('count').textContent), '1 of 100', 'the count beside the search');
    assert.strictEqual(await gpage.evaluate(() => document.querySelector('#grid .card[data-id] .m-name').textContent), 'Lore-y');
    await gpage.screenshot({ path: path.join(OUT, 'viewer-906-gallery-search.png') }).catch(() => {});
    assert.deepStrictEqual(await search('#65'), [65]);
    assert.deepStrictEqual(await search('100'), [100]);
  });
  await check('gallery search: names in any case, in part, with spaces around', async () => {
    assert.deepStrictEqual(await search('sargent'), [65]);
    assert.deepStrictEqual(await search('SARG'), [65]);
    assert.deepStrictEqual(await search('  espresso  '), [49]);
    assert.deepStrictEqual(await search('rgen'), [65]);
    assert.deepStrictEqual(await search('zzzz'), []);
    assert.strictEqual((await search('')).length, 100);
    // With another sort on, a number is still that marble first.
    await gpage.selectOption('#sort', 'wins');
    assert.deepStrictEqual(await search('4'), [4]);
    await gpage.selectOption('#sort', 'num');
  });
  await check('gallery records are the same numbers the picker shows, and follow the next result', async () => {
    await gpage.fill('#q', '#65');
    await sleep(150);
    const c = careersNow().find((x) => x.id === 65);
    await gpage.waitForFunction(() => !!document.querySelector('#grid .card[data-id="65"] .m-c.c-wins') && !document.querySelector('#grid .card[data-id="65"] .m-c.c-wins .sk'));
    const cols = await gpage.evaluate(() => Object.fromEntries(['races', 'wins', 'rate', 'podiums', 'titles'].map((k) => [k, document.querySelector(`#grid .card[data-id="65"] .m-c.c-${k}`).textContent.trim()])));
    assert.deepStrictEqual(cols, { races: String(c.races), wins: String(c.wins), rate: Math.round((c.wins / c.races) * 100) + '%', podiums: String(c.podiums), titles: String(c.titles) }, 'races entered, wins, win rate, podiums, titles');
    assert.deepStrictEqual(await page.evaluate(() => { const r = careerOf(65); return [r.races, r.wins, r.winPct, r.titles]; }), [c.races, c.wins, Math.round((c.wins / c.races) * 100), c.titles], 'the picker\'s record for the same marble');
    assert.strictEqual(await page.evaluate(() => careerOf(65).wins), c.wins, 'viewer and gallery agree');
    // Another win for Sargent is stored; the open gallery picks it up when it is looked at again.
    world.base.get(65).wins++;
    world.base.get(65).races++;
    await sleep(5200);
    await gpage.evaluate(() => document.dispatchEvent(new Event('visibilitychange')));
    await gpage.waitForFunction((w) => { const e = document.querySelector('#grid .card[data-id="65"] .m-c.c-wins'); return e && e.textContent.trim() === String(w); }, c.wins + 1, { timeout: 6000 });
  });
  await gpage.close();

  // ---- the champions archive -------------------------------------------------------
  const times = (p) => p.evaluate(() => [...document.querySelectorAll('time[datetime]')].map((t) => ({ text: t.textContent, title: t.title, iso: t.getAttribute('datetime'), where: t.closest('.holder') ? 'holder' : 'timeline' })));
  await check('champions archive: the server writes UTC and says so (no script, no guess at a timezone)', async () => {
    const html = await (await fetch(base + '/champions')).text();
    const found = [...html.matchAll(/<time datetime="(\d{4}-[^"]+)" title="([^"]+)">([^<]+)<\/time>/g)]; // rendered times, not the script's template
    assert.ok(found.length >= 4, 'the holder line and each timeline row');
    for (const m of found) { assert.ok(/ UTC$/.test(m[3]), m[3]); assert.strictEqual(m[2], m[3]); assert.ok(!isNaN(new Date(m[1]))); }
    assert.ok(html.includes('Dec 17, 2026, 3:14 AM UTC'));
  });
  for (const hofDown of [false, true]) {
    await check(`champions archive: every time is the visitor's local time, UTC on hover${hofDown ? ' — even when part of the page could not refresh' : ''}`, async () => {
      flags.hofDown = hofDown;
      const cpage = await context.newPage();
      cpage.on('pageerror', (e) => errors.push('champions: ' + String(e && e.message)));
      await cpage.goto(base + '/champions');
      await cpage.waitForFunction(() => document.querySelectorAll('#timeline .champ, .champ').length >= 3 && !/Loading/.test(document.getElementById('count') ? document.getElementById('count').textContent : ''));
      await sleep(400);
      const list = await times(cpage);
      assert.ok(list.some((t) => t.where === 'holder') && list.filter((t) => t.where === 'timeline').length === 3, JSON.stringify(list));
      for (const t of list) {
        assert.ok(!/UTC/.test(t.text), `shown in local time: ${t.text}`);
        assert.ok(/\b(EST|EDT|GMT-5|GMT-4)\b/.test(t.text), `the zone is named: ${t.text}`);
        assert.ok(/ UTC$/.test(t.title), `UTC as a tooltip: ${t.title}`);
      }
      // 03:14 UTC on Dec 17 is 10:14 PM on Dec 16 in New York — the same moment, both ways.
      const t906 = list.find((t) => t.where === 'timeline' && t.iso === '2026-12-17T03:14:00.000Z');
      assert.ok(/^Dec 16, 2026, 10:14 PM/.test(t906.text), t906.text);
      assert.strictEqual(t906.title, 'Dec 17, 2026, 3:14 AM UTC');
      assert.strictEqual(list.find((t) => t.where === 'holder').text, t906.text, 'the holder line and the timeline row show the same clock');
      assert.strictEqual(await cpage.evaluate(() => /\bUTC\b/.test(document.querySelector('main, body').innerText)), false, 'no visible UTC time anywhere on the page');
      if (!hofDown) {
        // …and the archive search reads "#07" like the picker and the gallery do.
        await cpage.fill('#q', '#07');
        await cpage.waitForFunction(() => document.querySelectorAll('.champ').length === 1);
        assert.ok(/Batty/.test(await cpage.evaluate(() => document.querySelector('.champ').textContent)));
        await cpage.fill('#q', ' sarg ');
        await cpage.waitForFunction(() => document.querySelectorAll('.champ').length === 1 && /Sargent/.test(document.querySelector('.champ').textContent));
        assert.ok((await times(cpage)).every((t) => !/UTC/.test(t.text)), 'freshly loaded rows are local too');
        await cpage.screenshot({ path: path.join(OUT, 'viewer-906-champions.png') }).catch(() => {});
      }
      await cpage.close();
    });
  }

  await check('no script errors on any page', async () => {
    assert.deepStrictEqual(errors, []);
  });

  await browser.close();
  server.close();
  console.log(`\n${passed} passed${failed ? `, ${failed} failed` : ''}`);
})().catch((e) => { console.error(e); process.exit(1); });
