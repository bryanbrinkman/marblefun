'use strict';

// One search rule for the marble picker, the gallery and the champions
// archive (public/marble-search.js). The gallery used to match "4" against
// every number containing a 4 and found nothing at all for "#04".

const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const S = require('../public/marble-search.js');
const UI = require('../public/ui-model.js');
const { Tournament } = require('../src/tournament');

let passed = 0;
function check(name, fn) {
  fn();
  console.log('  ✅ ' + name);
  passed++;
}

// The real hundred, as the gallery lists them: ids with their names.
const IDS = Array.from({ length: 100 }, (_, i) => i + 1);
const GET = { id: (i) => i, name: (i) => Tournament.marbleNameFor(i) };
const gallery = (q) => S.filter(IDS, q, GET);
const FIELD = IDS.map((id) => ({ id, name: Tournament.marbleNameFor(id), status: 'alive' }));
const picker = (q) => UI.filterMarbles(FIELD, { filter: 'all', query: q }).map((m) => m.id);

console.log('marble search tests\n');

check('a marble number: #04, 04, 4 and #4 all find marble 4 — and only it', () => {
  for (const q of ['#04', '04', '4', '#4', ' #04 ', '# 4', '004', '#004', '\t4\n']) {
    assert.deepStrictEqual(gallery(q), [4], `gallery "${q}"`);
    assert.deepStrictEqual(picker(q), [4], `picker "${q}"`);
  }
  assert.deepStrictEqual(gallery('100'), [100]);
  assert.deepStrictEqual(gallery('#65'), [65]);
  assert.deepStrictEqual(gallery('1'), [1], '"1" is marble 1 — not 10 to 19, 21, 31…');
  assert.deepStrictEqual(gallery('0'), [], 'no marble 0');
  assert.deepStrictEqual(gallery('101'), [], 'no marble 101');
});

check('names: any part, any case, spaces around ignored', () => {
  assert.deepStrictEqual(gallery('sargent'), [65]);
  assert.deepStrictEqual(gallery('SARGENT'), [65]);
  assert.deepStrictEqual(gallery('  Sarg  '), [65]);
  assert.deepStrictEqual(gallery('rgen'), [65], 'a part from the middle');
  assert.deepStrictEqual(gallery('#batty'), [7], 'a # before a name is ignored');
  assert.deepStrictEqual(gallery('espresso'), [49]);
  assert.deepStrictEqual(gallery('oor'), IDS.filter((i) => GET.name(i).toLowerCase().includes('oor')));
  assert.ok(gallery('oor').length >= 3, 'Appreciatoor, Curatooor, Complainoor…');
  assert.deepStrictEqual(gallery('zzzz'), []);
  assert.deepStrictEqual(gallery('In The'), [23], 'spaces inside a name are kept');
});

check('no search yet: an empty box, spaces or a bare # show everything', () => {
  for (const q of ['', '   ', '#', ' # ', null, undefined]) assert.strictEqual(gallery(q).length, 100, JSON.stringify(q));
  assert.deepStrictEqual(S.parse('  #07 '), { text: '07', number: 7, empty: false });
  assert.deepStrictEqual(S.parse('Lore-Y'), { text: 'lore-y', number: null, empty: false });
  assert.strictEqual(S.normalize('  #07 '), '07');
  assert.strictEqual(UI.normalizeQuery('  #07 '), '07', 'the picker normalizes with the same function');
});

check('a number-only search puts the exact number first, ahead of a name that contains the digits', () => {
  const list = [
    { id: 42, name: 'Agent 4' },
    { id: 14, name: 'Fourteen' },
    { id: 4, name: 'Lore-y' },
    { id: 40, name: 'Route 44' },
  ];
  assert.deepStrictEqual(S.filter(list, '4').map((m) => m.id), [4, 42, 40], 'marble 4 first; 14 is not a match at all');
  assert.deepStrictEqual(S.filter(list, '#04').map((m) => m.id), [4]);
  assert.deepStrictEqual(S.filter(list, '44').map((m) => m.id), [40], 'no marble 44 here: the name that has it');
  assert.strictEqual(S.score('4', 4, 'Lore-y'), 3);
  assert.strictEqual(S.score('lo', 4, 'Lore-y'), 2);
  assert.strictEqual(S.score('re', 4, 'Lore-y'), 1);
  assert.strictEqual(S.score('x', 4, 'Lore-y'), 0);
  assert.ok(S.matches('#04', 4, 'Lore-y') && !S.matches('#04', 14, 'Get That Bread'));
});

check('the picker keeps its own rules on top: lineups, and who is still in', () => {
  const field = FIELD.map((m) => (m.id % 2 ? m : { ...m, status: 'eliminated' }));
  assert.deepStrictEqual(UI.filterMarbles(field, { filter: 'alive', query: '#04' }), [], 'marble 4 is out: not among those still competing');
  assert.deepStrictEqual(UI.filterMarbles(field, { filter: 'all', query: '#04' }).map((m) => m.id), [4]);
  assert.deepStrictEqual(UI.filterMarbles(field, { filter: 'racing', ids: [9, 4, 65], query: '' }).map((m) => m.id), [9, 4, 65], 'a lineup keeps its order');
  assert.deepStrictEqual(UI.filterMarbles(field, { filter: 'racing', ids: [9, 4, 65], query: '65' }).map((m) => m.id), [65]);
});

check('every page that searches marbles uses the shared rule', () => {
  const read = (f) => fs.readFileSync(path.join(__dirname, '..', 'public', f), 'utf8');
  for (const page of ['gallery.html', 'champions.html', 'index.html']) {
    const html = read(page);
    assert.ok(/<script src="\/?marble-search\.js"><\/script>/.test(html), `${page} loads marble-search.js`);
    const at = html.indexOf('marble-search.js');
    const user = page === 'index.html' ? html.indexOf('ui-model.js') : html.indexOf('MarbleSearch.');
    assert.ok(user > at, `${page}: loaded before it is used`);
  }
  assert.ok(read('gallery.html').includes('MarbleSearch.filter(ALL_IDS, q.value'), 'the gallery filters with it');
  assert.ok(!read('gallery.html').includes('String(id).includes(needle)'), 'the old substring-of-the-number match is gone');
  assert.ok(read('champions.html').includes('MarbleSearch.filter(ALL_IDS, q'), 'the archive filters with it');
});

console.log(`\n${passed} passed`);
