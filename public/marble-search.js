'use strict';

// =========================================================
// Marble search — one way to read what a visitor typed
// =========================================================
// The marble picker, the gallery and the champions archive all search the
// same hundred marbles, so they share this rule (it used to be written three
// times, and "#04" found marble 4 in one place and nothing in another).
//
//   • Leading / trailing spaces and letter case never matter.
//   • A "#" in front is optional: "#04", "# 4", "04" and "4" all mean marble 4.
//   • A query that is only a number is that marble's NUMBER — exactly: "4" is
//     marble 4, not 14, 40 or 41. It comes first; a marble whose name happens
//     to contain the same digits follows it.
//   • Anything else is a case-insensitive part of the name ("esp" → Espresso).
//
// Pure and DOM-free: unit-tested in node (test/marble-search.test.js).

(function (root, factory) {
  const api = factory();
  if (typeof module === 'object' && module.exports) module.exports = api;
  else root.MarbleSearch = api;
})(typeof self !== 'undefined' ? self : this, function () {
  // What was typed, reduced to what is matched.
  //   text    trimmed, lower-case, without the leading "#"  ('' = no search)
  //   number  the marble number when the query is only a number, else null
  function parse(query) {
    const text = String(query == null ? '' : query).trim().toLowerCase().replace(/^#\s*/, '').trim();
    const number = /^\d+$/.test(text) ? parseInt(text, 10) : null;
    return { text, number, empty: !text };
  }
  const normalize = (query) => parse(query).text;

  // How one marble answers a query: 0 no match · 1 part of its name ·
  // 2 its name starts with the text · 3 its number, exactly.
  function score(query, id, name) {
    const p = typeof query === 'object' && query ? query : parse(query);
    if (p.empty) return 1;
    if (p.number != null && Number(id) === p.number) return 3;
    const n = String(name == null ? '' : name).toLowerCase();
    const at = n.indexOf(p.text);
    return at < 0 ? 0 : at === 0 ? 2 : 1;
  }
  const matches = (query, id, name) => score(query, id, name) > 0;

  // The items that match, in the order given — except that for a number-only
  // query the marble with exactly that number leads. `get` reads an item's id
  // and name (default: { id, name } objects).
  function filter(items, query, get) {
    const p = parse(query);
    const list = items || [];
    if (p.empty) return list.slice();
    const idOf = (get && get.id) || ((m) => m.id);
    const nameOf = (get && get.name) || ((m) => m.name);
    const exact = [];
    const rest = [];
    for (const it of list) {
      const s = score(p, idOf(it), nameOf(it));
      if (s === 3) exact.push(it);
      else if (s > 0) rest.push(it);
    }
    return exact.concat(rest);
  }

  return { parse, normalize, score, matches, filter };
});
