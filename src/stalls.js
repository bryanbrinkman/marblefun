'use strict';

// The record of simulator stalls.
//
// When the watchdog replaces a simulator that stopped answering it first
// asks what it was doing (src/watchdog.js, simulator.diagnose). Those answers
// are kept here: appended to a small JSON file beside the database, so they
// outlive the process — a stall often ends in a restart — and the last few
// can be read back from /api/health and the admin API long after the logs
// have rolled over.

const fs = require('node:fs');

function createStallLog({ file = null, max = 20, context = () => ({}), log = () => {} } = {}) {
  let entries = [];
  if (file) {
    try {
      const saved = JSON.parse(fs.readFileSync(file, 'utf8'));
      if (Array.isArray(saved)) entries = saved.slice(-max);
    } catch {} // no file yet, or unreadable: start empty
  }

  // Keep a watchdog record ({ at, why, scheduler, simulator, outcome }).
  function add(record) {
    let extra = {};
    try {
      extra = context() || {};
    } catch {}
    const entry = { ...record, at: new Date(record.at || Date.now()).toISOString(), ...extra };
    entries.push(entry);
    if (entries.length > max) entries.splice(0, entries.length - max);
    log(JSON.stringify(entry));
    if (file) {
      try {
        fs.writeFileSync(file + '.tmp', JSON.stringify(entries));
        fs.renameSync(file + '.tmp', file);
      } catch (e) {
        log('could not save the stall record: ' + ((e && e.message) || e));
      }
    }
    return entry;
  }

  // The gist of an entry: enough to see what happened without the page's
  // console output.
  function brief(e) {
    if (!e) return null;
    const sim = e.simulator || {};
    return {
      at: e.at,
      why: e.why,
      outcome: e.outcome,
      commit: e.commit || null,
      race: e.scheduler ? `${e.scheduler.raceKey || '-'} (${e.scheduler.phase})` : null,
      pending: sim.pending || null,
      responsive: sim.responsive == null ? null : sim.responsive,
      stack: Array.isArray(sim.stack) ? sim.stack.slice(0, 8) : null,
      error: sim.error || null,
    };
  }

  return {
    add,
    brief,
    list: () => entries.slice(),
    last: () => entries[entries.length - 1] || null,
    count: () => entries.length,
  };
}

module.exports = { createStallLog };
