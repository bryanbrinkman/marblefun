'use strict';

const { DatabaseSync } = require('node:sqlite');
const path = require('node:path');
const fs = require('node:fs');
const { Tournament } = require('./tournament');

// Display names are resolved through ONE canonical lookup (marble id → its
// permanent name). Rows written under an earlier naming scheme keep that
// text in the database; the API reports it separately as `nameAtTheTime`
// so history is preserved without two names for one marble showing up in
// the same view.
const nameFor = (id) => Tournament.marbleNameFor(Number(id));
const nameThen = (id, stored) => (stored && stored !== nameFor(id) ? stored : null);

// =========================================================
// SQLite persistence (node:sqlite, built into Node >= 22.5)
// =========================================================
// Durable record of every tournament, race, roster and result. The scheduler
// writes here as races are announced / started / revealed; a fresh viewer can
// be brought fully up to date from this data after a server restart.

const SCHEMA = `
CREATE TABLE IF NOT EXISTS tournaments (
  id                 INTEGER PRIMARY KEY AUTOINCREMENT,
  master_seed        INTEGER NOT NULL,
  created_at         INTEGER NOT NULL,
  status             TEXT NOT NULL DEFAULT 'running',   -- running | complete | abandoned (cut short by a restart)
  champion_marble_id INTEGER
);

CREATE TABLE IF NOT EXISTS marbles (
  tournament_id INTEGER NOT NULL,
  marble_id     INTEGER NOT NULL,
  name          TEXT NOT NULL,
  PRIMARY KEY (tournament_id, marble_id)
);

CREATE TABLE IF NOT EXISTS races (
  id             INTEGER PRIMARY KEY AUTOINCREMENT,
  tournament_id  INTEGER NOT NULL,
  race_key       TEXT NOT NULL,       -- e.g. "heats:3"
  round_key      TEXT NOT NULL,       -- heats | semis | final
  round_idx      INTEGER NOT NULL,
  index_in_round INTEGER NOT NULL,
  track_seed     INTEGER NOT NULL,
  race_seed      INTEGER NOT NULL,
  scheduled_start INTEGER,            -- epoch ms the race is set to start
  announced_at   INTEGER,
  started_at     INTEGER,
  revealed_at    INTEGER,
  status         TEXT NOT NULL DEFAULT 'pending', -- pending|announced|running|done
  UNIQUE (tournament_id, race_key)
);

CREATE TABLE IF NOT EXISTS race_slots (
  race_id     INTEGER NOT NULL,
  slot        INTEGER NOT NULL,
  marble_id   INTEGER NOT NULL,
  marble_name TEXT NOT NULL,
  lane        TEXT NOT NULL,   -- color lane name (RED/BLUE/...)
  color       TEXT NOT NULL,
  PRIMARY KEY (race_id, slot)
);

-- How the game ran on visitors' devices (src/perf.js): counts only, one row
-- per day and kind of device. No address, id or user agent is stored.
CREATE TABLE IF NOT EXISTS perf (
  day      TEXT NOT NULL,       -- UTC date, YYYY-MM-DD
  browser  TEXT NOT NULL,
  os       TEXT NOT NULL,
  input    TEXT NOT NULL,       -- touch | mouse
  tier     TEXT NOT NULL,       -- full | mid | low | dropped | none
  dof      TEXT NOT NULL,       -- gl | css | off
  fps_band INTEGER NOT NULL,    -- average frame rate, in bands of 10
  n        INTEGER NOT NULL DEFAULT 0,
  fps_sum  REAL NOT NULL DEFAULT 0,
  slow_sum REAL NOT NULL DEFAULT 0,
  mp_sum   REAL NOT NULL DEFAULT 0,
  bake_sum REAL NOT NULL DEFAULT 0,
  bake_n   INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (day, browser, os, input, tier, dof, fps_band)
);

CREATE TABLE IF NOT EXISTS results (
  race_id     INTEGER NOT NULL,
  rank        INTEGER NOT NULL,
  slot        INTEGER NOT NULL,
  marble_id   INTEGER NOT NULL,
  marble_name TEXT NOT NULL,
  lane        TEXT NOT NULL,
  color       TEXT NOT NULL,
  time_sec    REAL,             -- NULL = did not finish (stuck marble)
  PRIMARY KEY (race_id, rank)
);
`;

function safeJson(text, fallback) {
  if (text == null) return fallback;
  try {
    return JSON.parse(text);
  } catch {
    return fallback;
  }
}

class DB {
  constructor(file) {
    if (file !== ':memory:') fs.mkdirSync(path.dirname(file), { recursive: true });
    try {
      this._open(file);
    } catch (err) {
      // A hard-killed machine can leave a half-written SQLite file that throws
      // on open. The DB is just a record of history, so recover by deleting the
      // corrupt files and starting fresh rather than crashing the server.
      if (file === ':memory:') throw err;
      console.error('[db] could not open', file, '-', err && err.message, '— resetting it.');
      for (const suffix of ['', '-wal', '-shm', '-journal']) {
        try {
          fs.rmSync(file + suffix, { force: true });
        } catch {}
      }
      this._open(file);
    }
  }

  _open(file) {
    this.db = new DatabaseSync(file);
    this.db.exec('PRAGMA journal_mode = WAL;');
    this.db.exec('PRAGMA foreign_keys = ON;');
    this.db.exec(SCHEMA);
    this._migrate();
    // A database whose history has been wiped (by an older build's reset, or
    // by hand) but whose id counters still run on: start the numbering over
    // before the first tournament of this process is created.
    if (this.db.prepare('SELECT COUNT(*) AS n FROM tournaments').get().n === 0) this._restartNumbering();
  }

  _restartNumbering() {
    this.db.exec("DELETE FROM sqlite_sequence WHERE name IN ('tournaments', 'races');");
  }

  // Additive, backward-compatible schema changes for databases created by
  // earlier builds. Each is idempotent: check the column list, add if missing.
  _migrate() {
    const addCol = (table, col, type) => {
      const cols = this.db.prepare(`PRAGMA table_info(${table})`).all().map((c) => c.name);
      if (!cols.includes(col)) this.db.exec(`ALTER TABLE ${table} ADD COLUMN ${col} ${type}`);
    };
    // completed_at: when the champion was crowned. Older rows keep NULL; the
    // history views fall back to the final race's revealed_at for those.
    addCol('tournaments', 'completed_at', 'INTEGER');
    // 256-bit master seed + the fairness commitment, so a finished tournament
    // stays verifiable across server restarts. (master_seed keeps the legacy
    // uint32 view for old readers.)
    addCol('tournaments', 'master_seed_hex', 'TEXT');
    addCol('tournaments', 'commit_hash', 'TEXT');
    addCol('tournaments', 'commit_salt', 'TEXT');
    // Two-party race seeds: the public contribution the race seed was derived
    // from, where it came from, and its raw inputs (client seeds + beacon pulse).
    addCol('races', 'public_contribution', 'TEXT');
    addCol('races', 'public_source', 'TEXT');
    addCol('races', 'client_seeds', 'TEXT'); // JSON array of 64-hex strings
    addCol('races', 'beacon', 'TEXT'); // JSON {source, round, value, …}
    addCol('races', 'track_attempt', 'INTEGER');
    // Course generation the race was built under (NULL = 1, from before the
    // course generator was versioned). Replays pass it to the game.
    addCol('races', 'course_gen', 'INTEGER');
  }

  createTournament({ masterSeed, masterSeedHex = null, commit = null, commitSalt = null, createdAt }) {
    const info = this.db
      .prepare(
        `INSERT INTO tournaments (master_seed, master_seed_hex, commit_hash, commit_salt, created_at, status)
         VALUES (?, ?, ?, ?, ?, 'running')`
      )
      .run(masterSeed, masterSeedHex, commit, commitSalt, createdAt);
    return Number(info.lastInsertRowid);
  }

  // A race's track can be re-derived if the original seed built an unwinnable
  // course (see scheduler._computeOrder); keep the stored record accurate.
  updateRaceTrackSeed(raceId, trackSeed, attempt = null) {
    this.db.prepare(`UPDATE races SET track_seed = ?, track_attempt = ? WHERE id = ?`).run(trackSeed, attempt, raceId);
  }

  insertMarbles(tournamentId, marbles) {
    const stmt = this.db.prepare(
      `INSERT OR REPLACE INTO marbles (tournament_id, marble_id, name) VALUES (?, ?, ?)`
    );
    for (const m of marbles) stmt.run(tournamentId, m.id, m.name);
  }

  // Insert a race + its roster. Returns the db race id.
  insertRace(tournamentId, race) {
    const info = this.db
      .prepare(
        `INSERT INTO races
          (tournament_id, race_key, round_key, round_idx, index_in_round,
           track_seed, race_seed, course_gen, status)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'pending')`
      )
      .run(
        tournamentId,
        race.key,
        race.roundKey,
        race.roundIdx,
        race.indexInRound,
        race.trackSeed,
        race.raceSeed == null ? 0 : race.raceSeed, // fixed at race_start (markStarted)
        race.courseGen == null ? 1 : race.courseGen
      );
    const raceId = Number(info.lastInsertRowid);
    const slotStmt = this.db.prepare(
      `INSERT INTO race_slots (race_id, slot, marble_id, marble_name, lane, color)
       VALUES (?, ?, ?, ?, ?, ?)`
    );
    for (const s of race.roster) {
      slotStmt.run(raceId, s.slot, s.marbleId, s.marbleName, s.lane, s.color);
    }
    return raceId;
  }

  markAnnounced(raceId, scheduledStart, announcedAt) {
    this.db
      .prepare(
        `UPDATE races SET status='announced', scheduled_start=?, announced_at=? WHERE id=?`
      )
      .run(scheduledStart, announcedAt, raceId);
  }

  // The race seed and its public inputs are fixed at the gate — record them.
  markStarted(raceId, startedAt, seeds = null) {
    if (!seeds) {
      this.db.prepare(`UPDATE races SET status='running', started_at=? WHERE id=?`).run(startedAt, raceId);
      return;
    }
    this.db
      .prepare(
        `UPDATE races SET status='running', started_at=?, race_seed=?, public_contribution=?, public_source=?,
                          client_seeds=?, beacon=? WHERE id=?`
      )
      .run(
        startedAt,
        seeds.raceSeed,
        seeds.publicContribution || null,
        seeds.publicSource || null,
        JSON.stringify(seeds.clientSeeds || []),
        seeds.beacon ? JSON.stringify(seeds.beacon) : null,
        raceId
      );
  }

  saveResult(raceId, order, revealedAt) {
    const stmt = this.db.prepare(
      `INSERT OR REPLACE INTO results
        (race_id, rank, slot, marble_id, marble_name, lane, color, time_sec)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`
    );
    for (let i = 0; i < order.length; i++) {
      const o = order[i];
      stmt.run(raceId, i + 1, o.slot, o.marbleId, o.marbleName, o.lane, o.color, o.timeSec);
    }
    this.db
      .prepare(`UPDATE races SET status='done', revealed_at=? WHERE id=?`)
      .run(revealedAt, raceId);
  }

  setChampion(tournamentId, marbleId, completedAt = Date.now()) {
    this.db
      .prepare(`UPDATE tournaments SET status='complete', champion_marble_id=?, completed_at=? WHERE id=?`)
      .run(marbleId, completedAt, tournamentId);
  }

  // ---- reads (for snapshots / debugging) --------------------------------

  getTournament(id) {
    return this.db.prepare(`SELECT * FROM tournaments WHERE id=?`).get(id);
  }

  getRaces(tournamentId) {
    const races = this.db
      .prepare(`SELECT * FROM races WHERE tournament_id=? ORDER BY round_idx, index_in_round`)
      .all(tournamentId);
    const slotStmt = this.db.prepare(`SELECT * FROM race_slots WHERE race_id=? ORDER BY slot`);
    const resStmt = this.db.prepare(`SELECT * FROM results WHERE race_id=? ORDER BY rank`);
    for (const r of races) {
      r.roster = slotStmt.all(r.id);
      r.result = resStmt.all(r.id);
    }
    return races;
  }

  // ---- admin: stats + export + reset ------------------------------------

  // Headline counts for the admin dashboard.
  statsSummary() {
    const one = (sql) => this.db.prepare(sql).get().c;
    return {
      tournaments: one(`SELECT COUNT(*) c FROM tournaments`),
      completed: one(`SELECT COUNT(*) c FROM tournaments WHERE status='complete'`),
      racesRun: one(`SELECT COUNT(*) c FROM races WHERE status='done'`),
      resultRows: one(`SELECT COUNT(*) c FROM results`),
    };
  }

  // Per-tournament champion history (one row per finished tournament). The
  // champion's name comes from that tournament's own marbles table, so a later
  // rename never rewrites history.
  exportChampions() {
    return this.db
      .prepare(
        `SELECT t.id AS tournament_id, t.master_seed, t.created_at, t.completed_at,
                t.champion_marble_id,
                COALESCE(m.name, 'Marble ' || substr('00' || t.champion_marble_id, -2)) AS champion_name
         FROM tournaments t
         LEFT JOIN marbles m ON m.tournament_id = t.id AND m.marble_id = t.champion_marble_id
         WHERE t.status='complete' AND t.champion_marble_id IS NOT NULL
         ORDER BY t.id`
      )
      .all()
      .map((r) => ({
        ...r,
        champion_name: nameFor(r.champion_marble_id),
        champion_name_at_the_time: nameThen(r.champion_marble_id, r.champion_name),
      }));
  }

  // A tournament still 'running' that the server is not going to finish: one
  // a restart could not pick back up (see scheduler.restore), or one replaced
  // by a new tournament. It can never be completed, so mark it as cut short
  // instead of leaving it 'running' forever. Its finished races stay on the
  // record; it just has no champion. `exceptId` is the tournament being
  // carried on. Returns how many were marked.
  abandonStale(now = Date.now(), exceptId = null) {
    const info = this.db
      .prepare(`UPDATE tournaments SET status='abandoned', completed_at=? WHERE status='running' AND id IS NOT ?`)
      .run(now, exceptId);
    return Number(info.changes);
  }

  // Tournaments a previous process left unfinished, newest first.
  unfinishedTournaments() {
    return this.db.prepare(`SELECT * FROM tournaments WHERE status='running' ORDER BY id DESC`).all();
  }

  // Put a race that never produced a result back to how it was drawn: no
  // start time, no seeds, the first course candidate. Used when a restart
  // picks a tournament back up — such a race is announced afresh.
  resetRace(raceId, trackSeed) {
    this.db
      .prepare(
        `UPDATE races SET status='pending', track_seed=?, track_attempt=NULL, race_seed=0,
                          scheduled_start=NULL, announced_at=NULL, started_at=NULL,
                          public_contribution=NULL, public_source=NULL, client_seeds=NULL, beacon=NULL
          WHERE id=?`
      )
      .run(trackSeed, raceId);
    this.db.prepare(`DELETE FROM results WHERE race_id=?`).run(raceId);
  }

  // How much of the archive exists: completed tournaments (the ones with a
  // champion), tournaments cut short, and the id range they span. Title
  // counts and archive headings are both derived from this same table.
  archiveCoverage() {
    const c = this.db
      .prepare(
        `SELECT SUM(CASE WHEN status='complete' AND champion_marble_id IS NOT NULL THEN 1 ELSE 0 END) AS completed,
                SUM(CASE WHEN status='abandoned' THEN 1 ELSE 0 END) AS abandoned,
                SUM(CASE WHEN status='running' THEN 1 ELSE 0 END) AS running,
                MIN(id) AS oldest_id, MAX(id) AS newest_id
           FROM tournaments`
      )
      .get();
    return { completed: c.completed || 0, abandoned: c.abandoned || 0, running: c.running || 0, oldestId: c.oldest_id || null, newestId: c.newest_id || null };
  }

  // Tournaments in [fromId, toId] that have no champion: cut short, or the
  // one running now. Lets the archive say why a number is missing instead of
  // silently skipping it. Newest first.
  tournamentGaps(fromId, toId) {
    return this.db
      .prepare(
        `SELECT t.id, t.status, t.created_at, t.completed_at,
                (SELECT COUNT(*) FROM races r WHERE r.tournament_id = t.id AND r.status = 'done') AS races_done
           FROM tournaments t
          WHERE t.id BETWEEN ? AND ? AND NOT (t.status = 'complete' AND t.champion_marble_id IS NOT NULL)
          ORDER BY t.id DESC`
      )
      .all(fromId, toId)
      .map((g) => ({ tournamentId: g.id, status: g.status, createdAt: g.created_at, endedAt: g.completed_at || null, racesDone: g.races_done }));
  }

  // Rich champion history for the /champions page: completed tournaments
  // with the champion's road through the bracket (heat → semi → final, with
  // rank and time in each) and the final's full finishing order. Newest
  // first. Each row carries titleNumber — the champion's cumulative title
  // count AS OF that tournament, counted over the whole table (never over
  // the page loaded), and lifetimeTitles, the same marble's total today.
  //   limit      page size
  //   before     only tournaments with id < before (cursor for "load more")
  //   id         one tournament
  //   marbleIds  only tournaments won by these marbles
  //   since/until  completed between these times (ms)
  // A plain number argument is the legacy `limit`.
  championHistory(opts = {}) {
    if (typeof opts === 'number') opts = { limit: opts };
    const { limit = 100, before = null, id = null, marbleIds = null, since = null, until = null } = opts;
    const where = [`t.status='complete'`, `t.champion_marble_id IS NOT NULL`];
    const args = [];
    if (before != null) { where.push(`t.id < ?`); args.push(before); }
    if (id != null) { where.push(`t.id = ?`); args.push(id); }
    if (Array.isArray(marbleIds) && marbleIds.length) {
      where.push(`t.champion_marble_id IN (${marbleIds.map(() => '?').join(',')})`);
      args.push(...marbleIds);
    }
    // completed_at is NULL on the oldest rows; created_at stands in for them.
    if (since != null) { where.push(`COALESCE(t.completed_at, t.created_at) >= ?`); args.push(since); }
    if (until != null) { where.push(`COALESCE(t.completed_at, t.created_at) <= ?`); args.push(until); }
    args.push(limit);
    const tours = this.db
      .prepare(
        `SELECT t.id, t.master_seed, t.master_seed_hex, t.commit_hash, t.commit_salt, t.created_at, t.completed_at, t.champion_marble_id,
                COALESCE(m.name, 'Marble ' || substr('00' || t.champion_marble_id, -2)) AS champion_name,
                (SELECT COUNT(*) FROM tournaments t2
                  WHERE t2.status='complete' AND t2.champion_marble_id = t.champion_marble_id AND t2.id <= t.id) AS title_number,
                (SELECT COUNT(*) FROM tournaments t2
                  WHERE t2.status='complete' AND t2.champion_marble_id = t.champion_marble_id) AS lifetime_titles
           FROM tournaments t
           LEFT JOIN marbles m ON m.tournament_id = t.id AND m.marble_id = t.champion_marble_id
          WHERE ${where.join(' AND ')}
          ORDER BY t.id DESC
          LIMIT ?`
      )
      .all(...args);
    const pathStmt = this.db.prepare(
      `SELECT r.race_key, r.round_key, r.round_idx, r.index_in_round, r.track_seed, r.race_seed, r.course_gen,
              r.public_contribution, r.revealed_at, res.rank, res.time_sec
         FROM results res JOIN races r ON r.id = res.race_id
        WHERE r.tournament_id = ? AND res.marble_id = ?
        ORDER BY r.round_idx, r.index_in_round`
    );
    const finalStmt = this.db.prepare(
      `SELECT res.rank, res.marble_id, res.marble_name, res.lane, res.color, res.time_sec
         FROM results res JOIN races r ON r.id = res.race_id
        WHERE r.tournament_id = ? AND r.round_key = 'final'
        ORDER BY res.rank`
    );
    const countStmt = this.db.prepare(
      `SELECT COUNT(*) AS c FROM races WHERE tournament_id = ? AND status = 'done'`
    );
    return tours.map((t) => {
      const path = pathStmt.all(t.id, t.champion_marble_id).map((p) => ({
        raceKey: p.race_key,
        roundKey: p.round_key,
        indexInRound: p.index_in_round,
        trackSeed: p.track_seed,
        courseGen: p.course_gen == null ? 1 : p.course_gen,
        raceSeed: p.race_seed,
        publicContribution: p.public_contribution || null,
        rank: p.rank,
        timeSec: p.time_sec,
        revealedAt: p.revealed_at,
      }));
      const finalRow = path.find((p) => p.roundKey === 'final');
      return {
        tournamentId: t.id,
        masterSeed: t.master_seed,
        masterSeedHex: t.master_seed_hex || null,
        commit: t.commit_hash || null,
        commitSalt: t.commit_salt || null,
        createdAt: t.created_at,
        // Older rows predate completed_at — the final's reveal is the crowning.
        completedAt: t.completed_at || (finalRow && finalRow.revealedAt) || null,
        champion: { id: t.champion_marble_id, name: nameFor(t.champion_marble_id), nameAtTheTime: nameThen(t.champion_marble_id, t.champion_name) },
        titleNumber: t.title_number,
        lifetimeTitles: t.lifetime_titles,
        path,
        final: finalStmt.all(t.id).map((x) => ({
          rank: x.rank,
          marbleId: x.marble_id,
          marbleName: nameFor(x.marble_id),
          marbleNameAtTheTime: nameThen(x.marble_id, x.marble_name),
          lane: x.lane,
          color: x.color,
          timeSec: x.time_sec,
        })),
        racesRun: countStmt.get(t.id).c,
      };
    });
  }

  // Aggregate hall-of-fame numbers across every completed tournament.
  hallOfFame() {
    const champs = this.db
      .prepare(
        `SELECT t.id, t.champion_marble_id AS id_m, t.completed_at, t.created_at,
                COALESCE(m.name, 'Marble ' || substr('00' || t.champion_marble_id, -2)) AS name
           FROM tournaments t
           LEFT JOIN marbles m ON m.tournament_id = t.id AND m.marble_id = t.champion_marble_id
          WHERE t.status='complete' AND t.champion_marble_id IS NOT NULL
          ORDER BY t.id`
      )
      .all();
    const titles = new Map(); // marble id -> { id, name, titles, last }
    let streak = null; // longest run of consecutive tournaments by one marble
    let run = null;
    for (const c of champs) {
      c.name = nameFor(c.id_m); // one canonical name per id, whatever the row said then
      const e = titles.get(c.id_m) || { id: c.id_m, name: c.name, titles: 0, lastTournamentId: null };
      e.titles++;
      e.lastTournamentId = c.id;
      titles.set(c.id_m, e);
      if (run && run.id === c.id_m) run.len++;
      else run = { id: c.id_m, name: c.name, len: 1, fromTournamentId: c.id };
      if (!streak || run.len > streak.len) streak = { ...run };
    }
    const leaders = [...titles.values()].sort((a, b) => b.titles - a.titles || b.lastTournamentId - a.lastTournamentId);
    const last = champs[champs.length - 1] || null;
    return {
      tournamentsCompleted: champs.length,
      racesRun: this.db.prepare(`SELECT COUNT(*) c FROM races WHERE status='done'`).get().c,
      distinctChampions: titles.size,
      // The holder carries its own lifetime count: it is not always among the
      // top ten, and a reader must never fall back to "first title".
      currentChampion: last ? { id: last.id_m, name: last.name, tournamentId: last.id, titles: titles.get(last.id_m).titles } : null,
      // Every champion with its lifetime count (the full leaderboard), and
      // the long-standing top ten for readers that only want the head of it.
      titleTable: leaders,
      mostTitles: leaders.slice(0, 10),
      repeatChampions: leaders.filter((l) => l.titles > 1),
      longestStreak: streak && streak.len > 1 ? streak : null,
    };
  }

  // Every finishing position of every race ever run (the raw record).
  exportResults() {
    return this.db
      .prepare(
        `SELECT r.tournament_id, r.race_key, r.round_key, r.index_in_round + 1 AS heat_number,
                r.track_seed, r.race_seed, COALESCE(r.course_gen, 1) AS course_gen,
                res.rank, res.marble_id, res.marble_name, res.lane, res.time_sec
         FROM results res
         JOIN races r ON r.id = res.race_id
         ORDER BY r.tournament_id, r.round_idx, r.index_in_round, res.rank`
      )
      .all()
      .map((r) => ({ ...r, marble_name: nameFor(r.marble_id), marble_name_at_the_time: nameThen(r.marble_id, r.marble_name) }));
  }

  // Aggregate per-marble leaderboard across all history.
  exportMarbleStats() {
    return this.db
      .prepare(
        `SELECT res.marble_id,
                COUNT(*) AS races,
                SUM(CASE WHEN res.rank = 1 THEN 1 ELSE 0 END) AS heat_wins,
                SUM(CASE WHEN res.rank <= 3 THEN 1 ELSE 0 END) AS podiums,
                SUM(CASE WHEN res.time_sec IS NULL THEN 1 ELSE 0 END) AS dnfs,
                (SELECT COUNT(*) FROM tournaments t
                   WHERE t.status='complete' AND t.champion_marble_id = res.marble_id) AS titles
         FROM results res
         GROUP BY res.marble_id
         ORDER BY titles DESC, heat_wins DESC, podiums DESC, races DESC`
      )
      .all()
      .map((r) => ({ marble_id: r.marble_id, marble_name: nameFor(r.marble_id), ...r }));
  }

  // Wipe ALL history. Order respects the implicit result->race->tournament
  // relationships. The caller is expected to immediately start a fresh
  // tournament so the DB isn't left empty.
  // Public API: lifetime career stats per marble id across ALL tournaments.
  // Grouped by id only — display names changed over time, ids are forever.
  marbleCareers() {
    return this.db
      .prepare(
        `SELECT res.marble_id AS id,
                COUNT(*) AS races,
                SUM(CASE WHEN res.rank = 1 THEN 1 ELSE 0 END) AS wins,
                SUM(CASE WHEN res.rank <= 3 THEN 1 ELSE 0 END) AS podiums,
                (SELECT COUNT(*) FROM tournaments t
                   WHERE t.status='complete' AND t.champion_marble_id = res.marble_id) AS titles
         FROM results res
         GROUP BY res.marble_id
         ORDER BY res.marble_id`
      )
      .all();
  }

  // Public API: recent completed races (newest first) with seeds + results —
  // everything a third-party site needs to settle predictions and verify
  // outcomes against the deterministic sim.
  recentRaces(limit = 50) {
    const races = this.db
      .prepare(
        `SELECT id, tournament_id, race_key, round_key, index_in_round,
                track_seed, track_attempt, race_seed, course_gen, scheduled_start, started_at, revealed_at,
                public_contribution, public_source, client_seeds, beacon
           FROM races
          WHERE revealed_at IS NOT NULL
          ORDER BY revealed_at DESC, id DESC
          LIMIT ?`
      )
      .all(limit);
    const resStmt = this.db.prepare(
      `SELECT rank, slot, marble_id, marble_name, lane, color, time_sec
         FROM results WHERE race_id = ? ORDER BY rank`
    );
    return races.map((r) => ({
      tournamentId: r.tournament_id,
      raceKey: r.race_key,
      roundKey: r.round_key,
      indexInRound: r.index_in_round,
      trackSeed: r.track_seed,
      trackAttempt: r.track_attempt == null ? 0 : r.track_attempt,
      courseGen: r.course_gen == null ? 1 : r.course_gen,
      raceSeed: r.race_seed,
      scheduledStart: r.scheduled_start,
      startedAt: r.started_at,
      revealedAt: r.revealed_at,
      // Two-party seed inputs (null for races recorded before the scheme).
      publicContribution: r.public_contribution || null,
      publicSource: r.public_source || null,
      clientSeeds: safeJson(r.client_seeds, []),
      beacon: safeJson(r.beacon, null),
      results: resStmt.all(r.id).map((x) => ({
        rank: x.rank,
        marbleId: x.marble_id,
        marbleName: nameFor(x.marble_id),
        marbleNameAtTheTime: nameThen(x.marble_id, x.marble_name),
        lane: x.lane,
        color: x.color,
        timeSec: x.time_sec,
      })),
    }));
  }

  // ---- performance reports (src/perf.js) -----------------------------------

  // Count one report (a row from perf.normalizeReport).
  recordPerf(r) {
    this.db
      .prepare(
        `INSERT INTO perf (day, browser, os, input, tier, dof, fps_band, n, fps_sum, slow_sum, mp_sum, bake_sum, bake_n)
         VALUES (?, ?, ?, ?, ?, ?, ?, 1, ?, ?, ?, ?, ?)
         ON CONFLICT (day, browser, os, input, tier, dof, fps_band) DO UPDATE SET
           n = n + 1, fps_sum = fps_sum + excluded.fps_sum, slow_sum = slow_sum + excluded.slow_sum,
           mp_sum = mp_sum + excluded.mp_sum, bake_sum = bake_sum + excluded.bake_sum, bake_n = bake_n + excluded.bake_n`
      )
      .run(r.day, r.browser, r.os, r.input, r.tier, r.dof, r.fpsBand, r.fps, r.slow, r.mp, r.bake == null ? 0 : r.bake, r.bake == null ? 0 : 1);
  }

  // The counts from `sinceDay` (YYYY-MM-DD) on.
  perfRows(sinceDay) {
    return this.db.prepare(`SELECT * FROM perf WHERE day >= ? ORDER BY day`).all(sinceDay);
  }

  // Forget counts older than `beforeDay`. Returns how many rows went.
  prunePerf(beforeDay) {
    return Number(this.db.prepare(`DELETE FROM perf WHERE day < ?`).run(beforeDay).changes);
  }

  // Wipe every record and start the numbering over: the next tournament is
  // tournament 1 again. (AUTOINCREMENT keeps its counter in sqlite_sequence,
  // which a plain DELETE leaves alone — without clearing it a "reset" came back
  // as tournament 1548.)
  resetAllHistory() {
    this.db.exec('BEGIN');
    try {
      for (const table of ['results', 'race_slots', 'races', 'marbles', 'tournaments']) {
        this.db.exec(`DELETE FROM ${table};`);
      }
      this._restartNumbering();
      this.db.exec('COMMIT');
    } catch (e) {
      this.db.exec('ROLLBACK');
      throw e;
    }
  }

  close() {
    this.db.close();
  }
}

module.exports = { DB };
