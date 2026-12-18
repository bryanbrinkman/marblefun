'use strict';

// Server-side rendering of the crawlable pages (src/ssr.js): the static files'
// SSR anchors get filled with the same markup the client renders, and the
// output degrades gracefully with no data.

const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const { renderGallery, renderChampions, renderHome } = require('../src/ssr');

let passed = 0;
function check(name, fn) {
  fn();
  console.log('  ✅ ' + name);
  passed++;
}
const PUB = path.join(__dirname, '..', 'public');
const read = (f) => fs.readFileSync(path.join(PUB, f), 'utf8');

console.log('SSR tests\n');

check('gallery: 100 marble cards with names + careers in the initial HTML', () => {
  const html = renderGallery(read('gallery.html'), {
    careers: [{ id: 42, races: 30, wins: 9, podiums: 15, titles: 2 }],
    manifest: { 7: { owner: 'Bryan' }, 42: { img: '/marbles/thumb/42.webp', imgFull: 'https://gw/042.jpg', img2x: '/marbles/thumb/42@2x.webp' }, 43: { img: 'https://gw/043.jpg' } },
    hof: { currentChampion: { id: 42, name: 'Royal Flush', tournamentId: 3 } },
  });
  assert.ok(html.includes(`class="ball art" style="background-image:url('/marbles/thumb/42.webp');background-image:-webkit-image-set(url('/marbles/thumb/42.webp') 2x,url('/marbles/thumb/42@2x.webp') 4x);background-image:image-set(url('/marbles/thumb/42.webp') 2x,url('/marbles/thumb/42@2x.webp') 4x)"`), 'a card offers the 1024px thumbnail to dense screens, with the plain url as the fallback');
  assert.ok(html.includes(`class="ball art" style="background-image:url('https://gw/043.jpg')"`), 'no image-set without a large thumbnail');
  assert.strictEqual((html.match(/class="card( claimed)? reigning"/g) || []).length, 1, 'only the reigning champion gets the gold mark');
  assert.ok(html.includes('Reigning champion'));
  assert.strictEqual((html.match(/class="card( claimed)?( reigning)?" role="listitem"/g) || []).length, 100);
  assert.ok(html.includes('Royal Flush')); // #42's permanent name
  assert.ok(html.includes('<span class="m-stats"><b>9</b> wins</span>')); // the plaque names the wins; races live in the detail view
  assert.ok(html.includes('<span class="m-name">Royal Flush</span>') && html.includes('class="plaque"'), 'number, name and wins sit on the shelf plaque');
  assert.ok(html.includes('🏆 2 titles')); // one trophy + a count, never a string of trophies
  assert.ok(!html.includes('👤 Bryan') && !html.includes('class="m-owner'), 'ownership lives in the detail view, not on cards');
  assert.ok(html.includes('id="count">100 marbles<'));
  assert.ok(!html.includes('<!--SSR:'), 'no anchors left behind');
});

check('champions: empty history renders honest empty states, not "Loading"', () => {
  const html = renderChampions(read('champions.html'), { history: [], hof: { tournamentsCompleted: 0, racesRun: 0, distinctChampions: 0, currentChampion: null, mostTitles: [], repeatChampions: [], longestStreak: null }, coverage: { completed: 0, abandoned: 0, running: 1, oldestId: 1, newestId: 1 } });
  assert.ok(!html.includes('Loading the record books'));
  assert.ok(html.includes('No champion has been crowned yet'));
  assert.ok(html.includes('No tournament has finished yet'));
});

check('champions: history renders holder, tiles, title table, count line, timeline and gaps', () => {
  const history = [{
    tournamentId: 3, masterSeed: 424242, masterSeedHex: 'ab'.repeat(32), commit: 'c0ffee', createdAt: 1, completedAt: 1700000000000,
    champion: { id: 73, name: 'Molder', nameAtTheTime: 'Frosty Drifter' },
    titleNumber: 4, lifetimeTitles: 7,
    path: [
      { raceKey: 'heats:5', roundKey: 'heats', indexInRound: 5, rank: 1, timeSec: 41.2 },
      { raceKey: 'semis:1', roundKey: 'semis', indexInRound: 1, rank: 2, timeSec: 37.5 },
      { raceKey: 'final:0', roundKey: 'final', indexInRound: 0, rank: 1, timeSec: 30.6 },
    ],
    final: [{ rank: 1, marbleId: 73, marbleName: 'Molder', lane: 'RED', color: '#d9534f', timeSec: 30.6 }],
    racesRun: 25,
  }];
  // The holder (#73, 7 titles) sits outside the top ten of a 12-champion table.
  const table = [...Array.from({ length: 11 }, (_, i) => ({ id: 20 + i, name: 'M' + (20 + i), titles: 13 - i, lastTournamentId: 2 })), { id: 73, name: 'Molder', titles: 7, lastTournamentId: 3 }];
  const hof = { tournamentsCompleted: 1194, racesRun: 25, distinctChampions: 12, currentChampion: { id: 73, name: 'Molder', tournamentId: 3, titles: 7 }, titleTable: table, mostTitles: table.slice(0, 10), repeatChampions: [], longestStreak: null };
  const coverage = { completed: 1194, abandoned: 9, running: 1, oldestId: 184, newestId: 14 };
  const gaps = [{ tournamentId: 14, status: 'running', createdAt: 1, endedAt: null, racesDone: 2 }, { tournamentId: 5, status: 'abandoned', racesDone: 3 }, { tournamentId: 4, status: 'abandoned', racesDone: 0 }];
  const html = renderChampions(read('champions.html'), { history, hof, coverage, gaps, hasMore: true });
  // Times are <time> elements in UTC, labelled as such: the page's script
  // re-reads each one in the visitor's own timezone (never a mix of the two).
  assert.ok(html.includes('<time datetime="2023-11-14T22:13:20.000Z" title="Nov 14, 2023, 10:13 PM UTC">Nov 14, 2023, 10:13 PM UTC</time>'), 'completion time as a machine-readable <time>');
  assert.ok(/class="hs">Won Tournament 3 · <time datetime="2023-11-14T22:13:20\.000Z"/.test(html), 'the holder line carries the same element');
  assert.ok(html.includes('localizeTimes();'), 'and the page localizes them as soon as its script runs');
  assert.ok(html.includes('Reigning champion'));
  assert.ok(html.includes('href="/gallery#73"'));
  assert.ok(html.includes('7th title</div>'), 'the holder names its own lifetime count, though it is outside the top ten');
  const holderHtml = (html.match(/<a class="holder" id="holder"[^>]*>([\s\S]*?)<\/a>/) || [])[1] || '';
  assert.ok(holderHtml.includes('7th title') && !holderHtml.includes('first title'), 'no "first title" by default');
  // Count within the rendered table only: the page's inline script source also mentions the class.
  const rowsHtml = (html.match(/<div class="table-rows" id="titleRows">([\s\S]*?)<\/div>/) || [])[1] || '';
  assert.strictEqual((rowsHtml.match(/class="trow"/g) || []).length, 12, 'every champion is in the table');
  assert.strictEqual((rowsHtml.match(/class="trow" href="[^"]+" hidden/g) || []).length, 7, 'the first five show, the rest are folded');
  assert.ok(html.includes('aria-expanded="false" aria-controls="titleRows">View full standings (12 champions)</button>'), 'an accessible disclosure reveals the rest');
  assert.ok(html.includes('<span class="rk">12</span>') && html.includes('7 titles</span>'), 'rank and title totals stay in the markup');
  assert.ok(html.includes('Wildcard run'));
  assert.ok(html.includes('HEAT 6') && html.includes('SEMI 2') && html.includes('FINAL'));
  assert.ok(html.includes('13 titles'), 'the title table shows lifetime titles');
  assert.ok(html.includes('13</b><i>Most titles</i>'), 'the most-titles tile reads the full table');
  assert.ok(html.includes('4th title <small>(7 today)</small>'), 'the archive card shows the count as of that tournament, and the lifetime figure beside it');
  assert.ok(!html.includes('🏆🏆'), 'title counts use a number, never a string of trophies');
  assert.ok(html.includes('<summary>Road to the title</summary>'), 'the road stays collapsed until requested');
  assert.ok(html.includes('<summary>Technical details</summary>') && html.includes('<b>master seed</b> 424242') && html.includes('<b>commitment</b> c0ffee'), 'seeds live in their own technical disclosure');
  assert.ok(html.includes('then “Frosty Drifter”'), 'a historical name is labelled as the name at the time');
  assert.ok(!/Frosty Drifter<\/a>/.test(html), 'the current name is what links and headings show');
  assert.ok(!html.includes('30.6s'), 'no finish times in results views');
  assert.ok(html.includes('Showing the latest <b>1</b> of <b>1,194</b> completed tournaments · <b>9</b> cut short by restarts (no champion) · records begin at tournament 184'), 'the count line says what exists, what is shown, and where the records start');
  assert.ok(html.includes('<b>Tournaments 5–4</b><span>2 tournaments were cut short by a server restart — no champion was crowned (3 races had run)</span>'), 'skipped numbers are explained, folded into a run');
  assert.ok(html.includes('<b>Tournament 14</b><span>in progress right now'), 'the running tournament is named as such');
  const order = [...html.matchAll(/data-gap="(\d+)"|id="t(\d+)"/g)].map((m) => Number(m[1] || m[2]));
  assert.deepStrictEqual(order, [14, 5, 3], 'rows interleave newest first: the running one, the cut-short run, then tournament 3');
  assert.ok(html.includes('1,194</b><i>Tournaments completed</i><small>25 races run · 9 cut short</small>'), 'the tile counts completed tournaments and names the cut-short ones');
  assert.ok(!html.includes('<!--SSR:'), 'no anchors left behind');
});

check('home: race title, progress and a noscript summary; untouched with no snapshot', () => {
  const src = read('index.html');
  assert.strictEqual(renderHome(src, { snapshot: null }), src);
  const roster = [1, 2, 3, 4, 5].map((id, slot) => ({ slot, marbleId: id, marbleName: 'M' + id, lane: 'L', color: '#fff' }));
  const snapshot = {
    tournament: { id: 9, champion: null },
    current: { raceKey: 'heats:3', phase: 'running' },
    rounds: [{ key: 'heats', races: [0, 1, 2, 3].map((i) => ({ key: 'heats:' + i, roundKey: 'heats', indexInRound: i, roster, trackSeed: 1000 + i, courseGen: 2, result: i < 3 ? [{}] : null })) }],
    standings: Array.from({ length: 100 }, (_, i) => ({ id: i + 1, status: i < 12 ? 'eliminated' : 'alive' })),
  };
  const html = renderHome(src, { snapshot, hof: null });
  assert.ok(html.includes('id="raceTitle">Qualifying · Race 4 of 20<'));
  assert.ok(html.includes('Race 4 of 25'));
  assert.ok(html.includes('3 of 25 races run · 88 marbles still in'));
  assert.ok(html.includes('#01 M1'));
  assert.ok(!html.includes('<!--SSR:'), 'no anchors left behind');
  assert.ok(html.includes('src="marble_run.html?embed=1&amp;track=1003&amp;gen=2"'), 'the game frame boots straight into the running race\'s course');
  // Between races (the current race has its result, the next isn't announced):
  // heading and counter name the same race, the last result stands apart.
  const between = { ...snapshot, current: { raceKey: 'heats:2', phase: 'done' } };
  const h2 = renderHome(src, { snapshot: between, hof: null });
  assert.ok(h2.includes('id="raceTitle">Next: Qualifier 4<'), 'between races the heading names the next race');
  assert.ok(h2.includes('id="progressCount">Race 4 of 25<'), 'the counter matches the heading');
  assert.ok(h2.includes('id="rcNote">Last result: Qualifier 3<'), 'the last result is named separately');
  assert.ok(h2.includes('src="marble_run.html?embed=1&amp;track=1002&amp;gen=2"'), 'between races the frame boots into the last finished race\'s course');
  const fresh = { ...snapshot, current: null, rounds: [{ key: 'heats', races: snapshot.rounds[0].races.map((r) => ({ ...r, result: null })) }] };
  const h3 = renderHome(src, { snapshot: fresh, hof: null });
  assert.ok(h3.includes('id="raceTitle">Next: Qualifier 1<') && h3.includes('id="progressCount">Race 1 of 25<') && h3.includes('id="rcNote"></span>'), 'a fresh tournament: first race named, no last result');
  const unseeded = { ...fresh, rounds: [{ key: 'heats', races: fresh.rounds[0].races.map((r) => ({ ...r, trackSeed: undefined })) }] };
  assert.ok(renderHome(src, { snapshot: unseeded, hof: null }).includes('src="marble_run.html?embed=1"'), 'no course to show yet: the frame keeps its plain address');
});

console.log(`\n${passed} checks passed`);
