#!/usr/bin/env node
'use strict';

const http = require('node:http');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { DB } = require('./db');
const { WSServer } = require('./ws');
const { Tournament } = require('./tournament');
const { Scheduler } = require('./scheduler');
const { createSimulator } = require('./simulator');
const { createWatchdog } = require('./watchdog');
const ssr = require('./ssr');
const { toMasterBuf, makeCommitment, randomMasterSeed } = require('./seeds');
const { RateLimiter, clientIp } = require('./ratelimit');
const { createSkinRegistry } = require('./skins');
const { createThumbnailer, browserRenderer } = require('./thumbs');
const { normalizeReport, summarize: summarizePerf } = require('./perf');
const { createAssets } = require('./assets');
const { createStallLog } = require('./stalls');

const PUBLIC_DIR = path.join(__dirname, '..', 'public');
// Fingerprinted asset URLs + stamped pages (see src/assets.js).
const assets = createAssets(PUBLIC_DIR);

// Where the marbles' artwork lives (flat directories of images / GLB models,
// one file per marble — see src/skins.js for how files map to marbles). These
// are public content addresses, not deployment hosts; override or disable
// ('none') with MARBLE_IMG_DIR / MARBLE_GLB_DIR.
const DEFAULT_MARBLE_IMG_DIR = 'https://moccasin-faithful-asp-799.mypinata.cloud/ipfs/bafybeib74dmhx2kwpjirgov7mb2lwyghlhqyb5i5wn7if7hylcrzydktke/';
const DEFAULT_MARBLE_GLB_DIR = 'https://moccasin-faithful-asp-799.mypinata.cloud/ipfs/bafybeigr666ifcnkglwzfnq7d3bn2ve36f3hqrexlotm44c6drxhrbc3u4/';
function envDir(name, def) {
  const v = process.env[name];
  if (v == null) return def;
  const s = v.trim();
  return s === '' || s.toLowerCase() === 'none' ? null : s;
}

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.webmanifest': 'application/manifest+json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.ico': 'image/x-icon',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.glb': 'model/gltf-binary',
  '.txt': 'text/plain; charset=utf-8',
  '.xml': 'application/xml; charset=utf-8',
  '.woff2': 'font/woff2',
};

function envInt(name, def) {
  const v = process.env[name];
  return v == null || v === '' ? def : parseInt(v, 10);
}

function buildConfig() {
  const fast = process.env.FAST_DEMO === '1';
  const cfg = {
    port: envInt('PORT', 8080),
    host: process.env.HOST || '0.0.0.0',
    dbPath: process.env.DB_PATH || path.join(__dirname, '..', 'data', 'tournament.db'),
    // 64 hex chars (256-bit) or a legacy integer — see seeds.toMasterBuf.
    masterSeed: process.env.MASTER_SEED && process.env.MASTER_SEED !== '' ? process.env.MASTER_SEED : 424242,
    // Public randomness beacon folded into every race seed at race_start.
    beaconSource: process.env.PUBLIC_BEACON || 'drand', // drand | nist | none
    beaconUrl: process.env.PUBLIC_BEACON_URL || null,
    headless: process.env.HEADLESS !== '0',
    announceLeadMs: envInt('ANNOUNCE_LEAD_MS', fast ? 6000 : 30000),
    interRaceGapMs: envInt('INTER_RACE_GAP_MS', fast ? 2500 : 6000),
    intermissionMs: envInt('INTERMISSION_MS', 30000), // hold on the champion before the next tournament
    playbackRate: Number(process.env.PLAYBACK_RATE || 1),
    watchOverrideMs: process.env.RACE_WATCH_OVERRIDE_MS
      ? envInt('RACE_WATCH_OVERRIDE_MS', null)
      : fast
        ? 15000
        : null,
    adminToken: process.env.ADMIN_TOKEN || '', // '' = admin API unprotected
    // Abuse limits (per client IP). REST: requests per window on /api/*;
    // WS: concurrent sockets. See "House rules" on /api.
    apiRateLimit: envInt('API_RATE_LIMIT', 30),
    apiRateWindowMs: envInt('API_RATE_WINDOW_MS', 60000),
    wsMaxPerIp: envInt('WS_MAX_PER_IP', 5),
    // Marble artwork directories (null = off). Re-listed every SKINS_REFRESH_MS.
    marbleImgDir: envDir('MARBLE_IMG_DIR', DEFAULT_MARBLE_IMG_DIR),
    marbleGlbDir: envDir('MARBLE_GLB_DIR', DEFAULT_MARBLE_GLB_DIR),
    skinsRefreshMs: envInt('SKINS_REFRESH_MS', 6 * 3600 * 1000),
    // Stall watchdog: with no pipeline progress for this long (and no pause,
    // no finished tournament) the simulator is replaced and the scheduler
    // recovered. Longer than any legitimate quiet spell (a race is ~3 min).
    stallWatchdogMs: envInt('STALL_WATCHDOG_MS', 10 * 60 * 1000),
    watchdogTickMs: envInt('WATCHDOG_TICK_MS', 60 * 1000),
    // After a failed simulator launch, wait this long before the next try;
    // two failures in a row exit the process for a clean machine restart.
    watchdogLaunchBackoffMs: envInt('WATCHDOG_LAUNCH_BACKOFF_MS', 2 * 60 * 1000),
    // Carry an unfinished tournament on after a restart (deploy, crash)
    // instead of starting a new one. RESUME_TOURNAMENT=0 turns it off.
    resumeTournament: process.env.RESUME_TOURNAMENT !== '0',
    // Test hook: make the boot-time simulator launch fail once, to exercise
    // the watchdog's recovery of a server that came up without a simulator.
    simBootFailOnce: process.env.SIM_BOOT_FAIL_ONCE === '1',
    // Keep a debugger session on the simulator page so a stall can be asked
    // where it is stuck (see simulator.diagnose). SIM_STALL_STACK=0 turns it off.
    simStallStack: process.env.SIM_STALL_STACK !== '0',
  };
  return cfg;
}

// A fresh 256-bit master seed for a new tournament (crypto.randomBytes). A
// 32-bit seed could be brute-forced against the published commit in seconds;
// 256 bits cannot.
function randomSeed() {
  return randomMasterSeed();
}
// Admin-supplied seed: 64 hex chars, or a decimal integer (legacy — expanded
// via sha256, low entropy; fine for reproducing a demo, not for production).
function parseSeedArg(raw) {
  if (raw == null || raw === '') return randomSeed();
  const v = String(raw).trim();
  if (/^[0-9a-fA-F]{64}$/.test(v) || /^\d+$/.test(v)) return v;
  throw new Error('seed must be 64 hex chars or a decimal integer');
}

// Serialize an array of flat row objects to CSV (RFC-4180-ish quoting).
function toCSV(rows) {
  if (!rows || rows.length === 0) return '';
  const cols = Object.keys(rows[0]);
  const esc = (v) => {
    if (v == null) return '';
    const s = String(v);
    return /[",\n\r]/.test(s) ? '"' + s.replace(/"/g, '""') + '"' : s;
  };
  const lines = [cols.join(',')];
  for (const r of rows) lines.push(cols.map((c) => esc(r[c])).join(','));
  return lines.join('\r\n') + '\r\n';
}

const SERVER_STARTED_AT = new Date().toISOString();
function sendJSON(res, code, obj) {
  res.writeHead(code, {
    'Content-Type': 'application/json; charset=utf-8',
    // The read API is public so third parties can build on top of the
    // tournament (predictions, overlays, bots). Admin routes still require
    // the token; CORS just lets browsers make the call.
    'Access-Control-Allow-Origin': '*',
    'Access-Control-Allow-Headers': 'content-type, x-admin-token',
  });
  res.end(JSON.stringify(obj));
}

// Small JSON request body (rejects anything over `limit` bytes).
function readJsonBody(req, limit = 4096) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on('data', (c) => {
      size += c.length;
      if (size > limit) {
        reject(new Error('body too large'));
        req.destroy();
        return;
      }
      chunks.push(c);
    });
    req.on('end', () => {
      if (!chunks.length) return resolve({});
      try {
        resolve(JSON.parse(Buffer.concat(chunks).toString('utf8')));
      } catch {
        reject(new Error('invalid JSON'));
      }
    });
    req.on('error', reject);
  });
}

function serveStatic(req, res) {
  let urlPath;
  try {
    // decodeURIComponent throws URIError on a malformed %-sequence (e.g. "/%").
    // Left uncaught, the request never gets a response and the socket dangles
    // until the client times out — a trivial socket-exhaustion DoS.
    urlPath = decodeURIComponent(req.url.split('?')[0]);
  } catch {
    res.writeHead(400, { 'Content-Type': 'text/plain' }).end('Bad request');
    return;
  }
  // A NUL byte makes fs.stat/readFile throw ("path must be … without null
  // bytes"). Reject outright — no legitimate asset path contains one.
  if (urlPath.indexOf('\0') !== -1) {
    res.writeHead(400, { 'Content-Type': 'text/plain' }).end('Bad request');
    return;
  }
  if (urlPath === '/') urlPath = '/index.html';
  // Prevent path traversal.
  let filePath = path.join(PUBLIC_DIR, path.normalize(urlPath).replace(/^(\.\.[/\\])+/, ''));
  if (!filePath.startsWith(PUBLIC_DIR)) {
    res.writeHead(403).end('Forbidden');
    return;
  }
  // Clean URLs: an extensionless path (e.g. /admin) maps to its .html file.
  if (path.extname(filePath) === '') filePath += '.html';
  fs.stat(filePath, (statErr, stat) => {
    if (statErr) {
      res.writeHead(404, { 'Content-Type': 'text/plain' }).end('Not found');
      return;
    }
    const ext = path.extname(filePath).toLowerCase();
    // Pages: always revalidated, and sent with every local script, style and
    // image they name fingerprinted (src/assets.js). The ETag covers what is
    // actually sent, so a changed asset changes it too; an unchanged page is
    // a cheap 304.
    if (ext === '.html') {
      let pg;
      try {
        pg = assets.page(filePath);
      } catch {
        res.writeHead(404, { 'Content-Type': 'text/plain' }).end('Not found');
        return;
      }
      const headers = { 'Content-Type': MIME[ext], 'Cache-Control': 'no-cache', ETag: pg.etag };
      if (req.headers['if-none-match'] === pg.etag) {
        res.writeHead(304, headers).end();
        return;
      }
      res.writeHead(200, headers).end(pg.body);
      return;
    }
    // A request carrying the file's current fingerprint can be kept for good:
    // if the file ever changes, the pages name a different URL.
    let pinned = false;
    try {
      pinned = assets.isCurrent(filePath, new URL(req.url, 'http://localhost').searchParams.get('v'));
    } catch {}
    // Otherwise: scripts, styles and data are revalidated on every use (a
    // phone must never run a week-old viewer against today's game), with
    // Last-Modified making that a cheap 304; heavy immutable-ish assets
    // (models, images, fonts) may cache for an hour.
    const code = ext === '.js' || ext === '.css' || ext === '.json';
    const headers = {
      'Content-Type': MIME[ext] || 'application/octet-stream',
      'Cache-Control': pinned ? 'public, max-age=31536000, immutable' : code ? 'no-cache' : 'public, max-age=3600',
      'Last-Modified': stat.mtime.toUTCString(),
    };
    const ims = req.headers['if-modified-since'];
    if (ims) {
      const since = Date.parse(ims);
      // mtime truncated to seconds — HTTP dates carry no milliseconds.
      if (!Number.isNaN(since) && Math.floor(stat.mtime.getTime() / 1000) * 1000 <= since) {
        res.writeHead(304, headers).end();
        return;
      }
    }
    fs.readFile(filePath, (err, data) => {
      if (err) {
        res.writeHead(404, { 'Content-Type': 'text/plain' }).end('Not found');
        return;
      }
      res.writeHead(200, headers).end(data);
    });
  });
}

async function main() {
  // Last-resort guards: an async throw (e.g. a scheduler timer or a DB write on
  // a flaky volume) must never take the whole site down. Log and keep serving.
  process.on('uncaughtException', (err) => {
    console.error('[server] uncaughtException (staying up):', (err && err.stack) || err);
  });
  process.on('unhandledRejection', (reason) => {
    console.error('[server] unhandledRejection (staying up):', (reason && reason.stack) || reason);
  });

  const cfg = buildConfig();
  console.log('[server] config:', {
    port: cfg.port,
    beacon: cfg.beaconSource,
    announceLeadMs: cfg.announceLeadMs,
    interRaceGapMs: cfg.interRaceGapMs,
    fastDemo: process.env.FAST_DEMO === '1',
  });

  // State the HTTP/WS handlers close over. Everything heavy (DB, simulator,
  // scheduler) is set up AFTER the server is already listening, so a failure in
  // any of it can never stop the site from serving the page.
  let db = null;
  let tournament = null;
  let simulator = null;
  let scheduler = null;
  let watchdog = null; // the stall watchdog, once the simulator is up
  let simFailed = false;
  let startTournament = null; // assigned once setup succeeds
  let perfPrunedDay = null; // last day old performance counts were pruned
  // What the simulator was doing each time the watchdog had to replace it
  // (src/stalls.js) — kept beside the database so it survives restarts.
  const stallLog = createStallLog({
    file: path.join(path.dirname(cfg.dbPath), 'stalls.json'),
    context: () => ({
      commit: process.env.GIT_SHA || null,
      uptimeS: Math.round(process.uptime()),
      memory: { rssMb: Math.round(process.memoryUsage().rss / 1048576), freeMb: Math.round(os.freemem() / 1048576) },
    }),
    log: (line) => console.error('[watchdog] stall record:', line),
  });

  // ---- admin API ---------------------------------------------------------
  // All /api/admin/* routes require the ADMIN_TOKEN via the x-admin-token
  // header when one is configured. (Header only — a token in the query string
  // would leak into access logs, proxy logs, and browser history.)
  // Fail CLOSED: with no ADMIN_TOKEN configured, the admin API is disabled
  // entirely rather than open to the world. (Read-only /status still answers so
  // the page can explain why controls are off.) A configured token is compared
  // in constant time so the status endpoint can't be used as a timing oracle.
  const adminConfigured = () => !!cfg.adminToken;
  const adminAuthed = () => {
    if (!cfg.adminToken) return false;
    const tok = currentReqHeaders['x-admin-token'] || '';
    const a = Buffer.from(String(tok));
    const b = Buffer.from(cfg.adminToken);
    return a.length === b.length && require('node:crypto').timingSafeEqual(a, b);
  };
  let currentReqHeaders = {};

  const csvExports = {
    results: { fn: () => db.exportResults(), file: 'marble-results.csv' },
    champions: { fn: () => db.exportChampions(), file: 'marble-champions.csv' },
    marbles: { fn: () => db.exportMarbleStats(), file: 'marble-stats.csv' },
  };

  function handleAdmin(req, res, url) {
    currentReqHeaders = req.headers || {};
    const route = url.pathname.replace(/^\/api\/admin\/?/, '');

    // Status is always readable (so the page can prompt for a token), but it
    // never exposes the token itself.
    if (route === 'status' || route === '') {
      return sendJSON(res, 200, {
        ok: true,
        mode: 'server',
        protected: !!cfg.adminToken,
        configured: adminConfigured(),
        authed: adminAuthed(),
        paused: scheduler ? scheduler.isPaused() : false,
        running: !!scheduler,
        simFailed,
        current: scheduler ? scheduler.current : null,
        tournament: scheduler ? scheduler.snapshot().tournament : null,
        stats: db ? db.statsSummary() : null,
      });
    }

    if (!adminAuthed()) {
      return adminConfigured()
        ? sendJSON(res, 401, { ok: false, error: 'bad or missing admin token' })
        : sendJSON(res, 403, { ok: false, error: 'admin API disabled: set ADMIN_TOKEN on the server to enable controls' });
    }

    // CSV downloads (GET).
    if (route.startsWith('export')) {
      const type = url.searchParams.get('type') || 'results';
      const spec = csvExports[type];
      if (!spec) return sendJSON(res, 400, { ok: false, error: 'unknown export type' });
      const csv = toCSV(spec.fn());
      res.writeHead(200, {
        'Content-Type': 'text/csv; charset=utf-8',
        'Content-Disposition': `attachment; filename="${spec.file}"`,
      });
      res.end(csv);
      return;
    }

    // Every stall on record, in full (page console included).
    if (route === 'stalls') return sendJSON(res, 200, { ok: true, stalls: stallLog.list() });

    // Mutations (POST).
    if (req.method !== 'POST') return sendJSON(res, 405, { ok: false, error: 'use POST' });
    if (!scheduler && route !== 'reset-stats' && route !== 'restart')
      return sendJSON(res, 409, { ok: false, error: 'no tournament running (simulator unavailable)' });

    switch (route) {
      case 'pause':
        scheduler && scheduler.pause();
        return sendJSON(res, 200, { ok: true, paused: true });
      case 'resume':
        scheduler && scheduler.resume();
        return sendJSON(res, 200, { ok: true, paused: false });
      case 'restart': {
        let seed;
        try {
          seed = parseSeedArg(url.searchParams.get('seed'));
        } catch (e) {
          return sendJSON(res, 400, { ok: false, error: e.message });
        }
        if (!startTournament) return sendJSON(res, 503, { ok: false, error: 'simulator not ready' });
        if (scheduler) scheduler.stop();
        startTournament(seed);
        return sendJSON(res, 200, { ok: true, restarted: true, seed: toMasterBuf(seed).toString('hex') });
      }
      case 'reset-stats': {
        if (!startTournament || !db) return sendJSON(res, 503, { ok: false, error: 'not ready' });
        if (scheduler) scheduler.stop();
        db.resetAllHistory();
        startTournament(randomSeed());
        return sendJSON(res, 200, { ok: true, reset: true });
      }
      default:
        return sendJSON(res, 404, { ok: false, error: 'unknown admin route' });
    }
  }

  // ---- server-rendered pages -------------------------------------------------
  const SSR_PAGES = { '/': 'index.html', '/index.html': 'index.html', '/gallery': 'gallery.html', '/champions': 'champions.html' };
  // Marble skins: artwork discovered from the configured directories, with
  // public/marbles/manifest.json (if present) overriding field by field. Served
  // at /marbles/manifest.json (below) and fed to the server-rendered pages.
  const skins = createSkinRegistry({
    imgDir: cfg.marbleImgDir,
    glbDir: cfg.marbleGlbDir,
    names: Array.from({ length: 100 }, (_, i) => Tournament.marbleNameFor(i + 1)),
    staticManifestPath: path.join(PUBLIC_DIR, 'marbles', 'manifest.json'),
    cachePath: path.join(path.dirname(cfg.dbPath), 'skins-cache.json'),
    refreshMs: cfg.skinsRefreshMs,
    log: (msg) => console.log('[' + msg.replace(/^skins: /, 'skins] ')),
  }).start();
  // Small square WebP thumbnails of the 2D artwork, rendered once in the
  // headless browser (wired up after the simulator is ready) and cached on
  // disk. The manifest points `img` at them so phones don't download and
  // decode a hundred 1200² JPEGs; the original stays available as `imgFull`.
  let thumbRender = null;
  const thumbRenderer = (url, size) => (thumbRender ? thumbRender(url, size) : Promise.reject(new Error('browser not ready')));
  const thumbLog = (msg) => console.log('[' + msg.replace(/^thumbs: /, 'thumbs] '));
  const thumbs = createThumbnailer({ dir: path.join(path.dirname(cfg.dbPath), 'thumbs'), size: 512, render: thumbRenderer, log: thumbLog });
  // A second, 1024px set (`img2x`) for where 512px would be upscaled: the
  // gallery's detail box shows the artwork at ~320 css px (640+ device px on
  // a 2× screen), and shelf cards on 3× phones. Rendered after the small set.
  const thumbs2x = createThumbnailer({ dir: path.join(path.dirname(cfg.dbPath), 'thumbs-1024'), size: 1024, render: thumbRenderer, log: thumbLog });
  function rawManifest() {
    try {
      return skins.manifest();
    } catch {
      return {};
    }
  }
  function readManifest() {
    const m = thumbs.apply(rawManifest());
    for (const [id, v] of Object.entries(m)) {
      if (v && typeof v === 'object' && v.imgFull && thumbs2x.has(id, v.imgFull)) m[id] = { ...v, img2x: `/marbles/thumb/${id}@2x.webp` };
    }
    return m;
  }
  function renderPage(file) {
    try {
      // The template with its assets fingerprinted; the renderers fill it in.
      const html = assets.page(path.join(PUBLIC_DIR, file)).body.toString('utf8');
      if (file === 'gallery.html') {
        return ssr.renderGallery(html, { careers: db ? db.marbleCareers() : [], manifest: readManifest(), hof: db ? db.hallOfFame() : null });
      }
      if (file === 'champions.html') {
        // First archive page, same size the script fetches, with the gaps in
        // its span and how much archive exists (the script paginates on).
        const PAGE = 40;
        let history = [];
        let coverage = null;
        let gaps = [];
        let hasMore = false;
        if (db) {
          history = db.championHistory({ limit: PAGE + 1 });
          hasMore = history.length > PAGE;
          if (hasMore) history = history.slice(0, PAGE);
          coverage = db.archiveCoverage();
          if (history.length) gaps = db.tournamentGaps(history[history.length - 1].tournamentId, coverage.newestId);
        }
        return ssr.renderChampions(html, { history, hof: db ? db.hallOfFame() : null, manifest: readManifest(), coverage, gaps, hasMore });
      }
      return ssr.renderHome(html, { snapshot: scheduler ? scheduler.snapshot() : null, hof: db ? db.hallOfFame() : null });
    } catch (e) {
      console.error('[ssr] render failed for', file, '-', e && e.message, '(serving static)');
      return null;
    }
  }

  const apiLimiter = new RateLimiter({ limit: cfg.apiRateLimit, windowMs: cfg.apiRateWindowMs });

  const httpServer = http.createServer((req, res) => {
   try {
    const url = new URL(req.url, 'http://localhost');
    // Per-IP rate limit on every API call (preflights excluded — browsers send
    // them, not scripts). 429 + Retry-After; the static site is never limited.
    if (url.pathname.startsWith('/api/') && req.method !== 'OPTIONS') {
      const rl = apiLimiter.hit(clientIp(req));
      if (!rl.ok) {
        res.writeHead(429, {
          'Content-Type': 'application/json; charset=utf-8',
          'Access-Control-Allow-Origin': '*',
          'Retry-After': String(rl.retryAfterSec),
          'X-RateLimit-Limit': String(cfg.apiRateLimit),
        });
        return res.end(JSON.stringify({ ok: false, error: 'rate limited', retryAfterSec: rl.retryAfterSec, limit: `${cfg.apiRateLimit} requests per ${Math.round(cfg.apiRateWindowMs / 1000)}s per IP` }));
      }
    }
    if (req.method === 'OPTIONS' && url.pathname.startsWith('/api/')) {
      res.writeHead(204, {
        'Access-Control-Allow-Origin': '*',
        'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
        'Access-Control-Allow-Headers': 'content-type, x-admin-token',
        'Access-Control-Max-Age': '86400',
      });
      return res.end();
    }
    if (url.pathname === '/api/state') {
      return sendJSON(res, 200, scheduler ? scheduler.snapshot() : { type: simFailed ? 'no_tournament' : 'starting' });
    }
    if (url.pathname === '/api/version') {
      // Which build is running: the git commit baked in at image build time
      // (GIT_SHA, passed by the deploy workflow), so a deploy can be verified
      // against the repository without guessing from the page.
      return sendJSON(res, 200, { commit: process.env.GIT_SHA || null, startedAt: SERVER_STARTED_AT });
    }
    if (url.pathname === '/api/health') {
      // Is the tournament pipeline alive? Read by the site-check workflow and
      // handy when someone asks why the races stopped.
      const st = scheduler ? scheduler.status() : null;
      const stalled = !!(st && !st.paused && !st.complete && !st.stopped && st.sinceProgressMs > cfg.stallWatchdogMs);
      // The DB is up but the pipeline isn't: the simulator never started (or
      // is being replaced) and no tournament is running.
      const missing = !!db && (!simulator || !scheduler);
      return sendJSON(res, stalled || missing ? 503 : 200, {
        ok: !stalled && !missing,
        startedAt: SERVER_STARTED_AT,
        tournamentId: scheduler ? scheduler.tournamentId : null,
        scheduler: st,
        simulator: { ready: !!simulator, wedged: !!(simulator && simulator.isWedged && simulator.isWedged()) },
        watchdog: watchdog ? { ...watchdog.state, lastStall: undefined, stallAfterMs: cfg.stallWatchdogMs } : null,
        // Times the simulator had to be replaced, across restarts, and what
        // the last one was doing (full records: /api/admin/stalls).
        stalls: { onRecord: stallLog.count(), last: stallLog.brief(stallLog.last()) },
        // Memory is what takes this machine down: the process's resident set
        // and what the VM has left (free + swap-free), in MB.
        memory: { rssMb: Math.round(process.memoryUsage().rss / 1048576), freeMb: Math.round(os.freemem() / 1048576), totalMb: Math.round(os.totalmem() / 1048576) },
      });
    }
    if (url.pathname === '/api/perf') {
      // How the game runs on visitors' devices (src/perf.js). POST: one
      // anonymous report per visit, kept only as a count. GET: the counts,
      // summed over the last ?days= (default 14) per kind of device.
      if (req.method === 'POST') {
        const ua = req.headers['user-agent'];
        readJsonBody(req, 1024)
          .then((body) => {
            const row = normalizeReport(body, ua);
            if (!row) return sendJSON(res, 400, { ok: false, error: 'not a performance report' });
            if (db) {
              db.recordPerf(row);
              // Keep three months; checked on the first report of each day.
              if (row.day !== perfPrunedDay) {
                perfPrunedDay = row.day;
                db.prunePerf(new Date(Date.now() - 90 * 86400000).toISOString().slice(0, 10));
              }
            }
            return sendJSON(res, 200, { ok: true });
          })
          .catch((e) => sendJSON(res, 400, { ok: false, error: e.message || 'bad request' }));
        return;
      }
      const days = Math.max(1, Math.min(90, Number(url.searchParams.get('days')) || 14));
      const since = new Date(Date.now() - (days - 1) * 86400000).toISOString().slice(0, 10);
      let summary = { reports: 0, groups: [] };
      try {
        if (db) summary = summarizePerf(db.perfRows(since));
      } catch (e) {
        console.error('[api] perf failed:', e && e.message);
      }
      return sendJSON(res, 200, { days, since, ...summary });
    }
    if (url.pathname === '/api/next') {
      // Convenience for builders: just the upcoming/current race with its
      // seeds, roster and scheduled start — the betting-window essentials.
      if (!scheduler) return sendJSON(res, 200, { type: simFailed ? 'no_tournament' : 'starting' });
      const snap = scheduler.snapshot();
      const races = snap.rounds.flatMap((r) => r.races);
      const cur = snap.current && races.find((x) => x.key === snap.current.raceKey);
      const race = (cur && !cur.result ? cur : races.find((x) => !x.result)) || null;
      return sendJSON(res, 200, {
        type: 'next_race',
        serverNow: snap.serverNow,
        announceLeadMs: snap.announceLeadMs,
        phase: snap.current ? snap.current.phase : null,
        tournamentId: snap.tournament.id,
        champion: snap.tournament.champion,
        race,
      });
    }
    if (url.pathname === '/api/careers') {
      // Lifetime stats per marble id (races, wins, podiums, championships).
      let careers = [];
      try {
        if (db) careers = db.marbleCareers();
      } catch (e) {
        console.error('[api] careers failed:', e && e.message);
      }
      return sendJSON(res, 200, { careers });
    }
    if (url.pathname === '/api/history') {
      // Recent completed races (seeds + full results), newest first.
      let races = [];
      try {
        const limit = Math.max(1, Math.min(200, Number(url.searchParams.get('limit')) || 50));
        if (db) races = db.recentRaces(limit);
      } catch (e) {
        console.error('[api] history failed:', e && e.message);
      }
      return sendJSON(res, 200, { races });
    }
    if (url.pathname === '/api/champions') {
      // Public hall of fame: recent tournament winners, newest first. The flat
      // `champions` rows are the long-standing shape (kept for existing
      // consumers); `history` adds each champion's road through the bracket
      // and the final's finishing order, for the /champions page.
      // Filters: before=<tournament id> (cursor for older pages), id=<one
      // tournament>, marble=<ids, comma-separated>, since/until=<ms>. Every
      // response also says how much archive exists (`coverage`) and which
      // tournament numbers in the returned span have no champion (`gaps`).
      let champions = [];
      let history = [];
      let coverage = null;
      let gaps = [];
      let hasMore = false;
      try {
        const q = url.searchParams;
        const num = (k) => (q.get(k) != null && q.get(k) !== '' && Number.isFinite(Number(q.get(k))) ? Number(q.get(k)) : null);
        const limit = Math.max(1, Math.min(200, num('limit') || 50));
        const before = num('before');
        const id = num('id');
        const since = num('since');
        const until = num('until');
        const marbleIds = (q.get('marble') || '').split(',').map((s) => parseInt(s, 10)).filter((n) => Number.isInteger(n) && n >= 1 && n <= 100);
        const filtered = before != null || id != null || since != null || until != null || marbleIds.length > 0;
        if (db) {
          if (!filtered) champions = db.exportChampions().slice(-limit).reverse();
          history = db.championHistory({ limit: limit + 1, before, id, marbleIds: marbleIds.length ? marbleIds : null, since, until });
          hasMore = history.length > limit;
          if (hasMore) history = history.slice(0, limit);
          coverage = db.archiveCoverage();
          // Gaps only make sense for a contiguous run of tournaments: an
          // unfiltered page (or a cursor page) spans from its oldest row up
          // to the page's upper bound (the newest tournament on record, or
          // the cursor). A single-tournament or per-marble view has none.
          if (id == null && !marbleIds.length && history.length) {
            const oldest = history[history.length - 1].tournamentId;
            const top = before != null ? before - 1 : coverage.newestId;
            gaps = db.tournamentGaps(oldest, top);
          }
        }
      } catch (e) {
        console.error('[api] champions failed:', e && e.message);
      }
      return sendJSON(res, 200, { champions, history, coverage, gaps, hasMore });
    }
    if (url.pathname === '/api/hall-of-fame') {
      // Aggregates across all completed tournaments: title counts, repeat
      // champions, the longest title streak, the current holder.
      let hof = null;
      try {
        if (db) hof = db.hallOfFame();
      } catch (e) {
        console.error('[api] hall-of-fame failed:', e && e.message);
      }
      return sendJSON(res, 200, hof || { tournamentsCompleted: 0, racesRun: 0, distinctChampions: 0, currentChampion: null, mostTitles: [], repeatChampions: [], longestStreak: null });
    }
    // Public contribution to the next race seed: POST /api/race/:key/client-seed
    // with {"seed": "<64 hex chars>"} while the race is announced (T-30s → gate).
    // One seed per IP per race; folded into the race seed at race_start.
    const csm = url.pathname.match(/^\/api\/race\/([a-z]+:\d+)\/client-seed$/);
    if (csm) {
      if (req.method !== 'POST') return sendJSON(res, 405, { ok: false, error: 'use POST' });
      if (!scheduler) return sendJSON(res, 503, { ok: false, error: 'no tournament running' });
      const raceKey = csm[1];
      readJsonBody(req, 2048)
        .then((body) => {
          const r = scheduler.addClientSeed(raceKey, clientIp(req), body && body.seed);
          if (!r.ok) return sendJSON(res, r.reason === 'window closed' ? 409 : 400, { ok: false, error: r.reason, count: r.count });
          return sendJSON(res, 200, { ok: true, accepted: !!r.accepted, count: r.count, closesAt: r.closesAt || null, note: r.reason || null });
        })
        .catch((e) => sendJSON(res, 400, { ok: false, error: e.message || 'bad request' }));
      return;
    }
    if (url.pathname === '/api/admin' || url.pathname.startsWith('/api/admin/')) {
      try {
        return handleAdmin(req, res, url);
      } catch (e) {
        console.error('[admin] error:', e && e.message);
        return sendJSON(res, 500, { ok: false, error: 'admin action failed' });
      }
    }
    // Any other /api/* path is an unknown endpoint — answer JSON, not the
    // static handler's HTML "Not found" (API clients expect JSON). NOTE: the
    // bare "/api" is the docs PAGE (clean-URL → api.html), so it must fall
    // through to the static handler — only "/api/…" subpaths are endpoints.
    if (url.pathname.startsWith('/api/')) {
      return sendJSON(res, 404, { ok: false, error: 'unknown endpoint' });
    }
    // Marble avatar thumbnails (see src/thumbs.js). Until one is rendered,
    // send the client to the original artwork instead of failing.
    const thumbMatch = req.method === 'GET' && /^\/marbles\/thumb\/(\d{1,3})(@2x)?\.webp$/.exec(url.pathname);
    if (thumbMatch) {
      const id = String(parseInt(thumbMatch[1], 10));
      const set = thumbMatch[2] ? thumbs2x : thumbs;
      const entry = rawManifest()[id];
      const src = entry && entry.img;
      if (src && set.has(id, src)) {
        return fs.readFile(set.file(id), (err, buf) => {
          if (err || !buf) {
            res.writeHead(302, { Location: src, 'Cache-Control': 'no-cache' });
            return res.end();
          }
          res.writeHead(200, {
            'Content-Type': 'image/webp',
            'Content-Length': buf.length,
            'Cache-Control': 'public, max-age=86400',
            'Access-Control-Allow-Origin': '*',
          });
          res.end(buf);
        });
      }
      if (src) {
        res.writeHead(302, { Location: src, 'Cache-Control': 'no-cache' });
        return res.end();
      }
      res.writeHead(404, { 'Content-Type': 'text/plain' });
      return res.end('Not found');
    }
    // The skin manifest is assembled at runtime (discovered artwork + the
    // static file's overrides), so it's answered here, not from disk.
    if (url.pathname === '/marbles/manifest.json' && req.method === 'GET') {
      res.writeHead(200, {
        'Content-Type': 'application/json; charset=utf-8',
        'Cache-Control': 'no-cache',
        'Access-Control-Allow-Origin': '*',
      });
      return res.end(JSON.stringify(readManifest()));
    }
    // Crawlable pages: fill the client containers server-side (see src/ssr.js)
    // so no-JS clients and crawlers get real content; the client hydrates over
    // identical markup. Any failure falls back to the plain static file.
    const ssrPage = SSR_PAGES[url.pathname];
    if (ssrPage && req.method === 'GET') {
      const rendered = renderPage(ssrPage);
      if (rendered != null) {
        res.writeHead(200, {
          'Content-Type': 'text/html; charset=utf-8',
          'Cache-Control': 'no-cache',
          'Vary': 'Accept-Encoding',
        });
        return res.end(rendered);
      }
    }
    serveStatic(req, res);
   } catch (e) {
    // No request may ever escape without a response — an unanswered socket
    // leaks until the client times out. Any synchronous throw (a malformed
    // URL that trips `new URL`, an unexpected state error) becomes a 400/500
    // here instead of a hung connection.
    console.error('[server] request handler error:', e && e.message);
    try {
      if (!res.headersSent) res.writeHead(400, { 'Content-Type': 'text/plain' });
      res.end('Bad request');
    } catch {}
   }
  });

  const wss = new WSServer(httpServer, '/ws', { maxPerIp: cfg.wsMaxPerIp, clientIp });
  wss.on('connection', (conn) => {
    // The protocol is server → client. Anything a client sends is ignored
    // (and a flood closes the socket — see ws.js); log a sample for diagnosis.
    let logged = 0;
    conn.on('message', (txt) => {
      if (logged++ < 2) console.warn('[ws] ignoring unexpected client message from', conn.ip, JSON.stringify(String(txt).slice(0, 80)));
    });
    // Bring the new client fully up to date. If there's no live tournament
    // (simulator/DB unavailable), tell the client so it falls back to running
    // the tournament in-browser instead of waiting forever on a live server.
    if (scheduler) conn.send(JSON.stringify(scheduler.snapshot()));
    else if (simFailed) conn.send(JSON.stringify({ type: 'no_tournament' }));
  });

  // Serve FIRST — the page must always load even if the pieces below fail.
  await new Promise((resolve) => httpServer.listen(cfg.port, cfg.host, resolve));
  const localUrl = `http://127.0.0.1:${cfg.port}`;
  console.log(`[server] listening on http://${cfg.host}:${cfg.port}  (viewer at /)`);

  // Now bring up the authoritative tournament: DB → headless simulator →
  // scheduler. If ANY step fails (corrupt volume, headless issues, …), keep the
  // server up and let clients fall back to running the tournament in-browser.
  try {
    db = new DB(cfg.dbPath);

    // Any valid seed; every race rebuilds the course for its own trackSeed.
    // A busy VM at boot (artwork discovery, thumbnails, the course build) can
    // take a while to get the page ready — allow it two minutes.
    let bootFailed = false;
    const launchSimulator = () => {
      if (cfg.simBootFailOnce && !bootFailed) {
        bootFailed = true;
        return Promise.reject(new Error('simulated boot failure (SIM_BOOT_FAIL_ONCE)'));
      }
      return createSimulator({ url: `${localUrl}/marble_run.html`, trackSeed: 1, headless: cfg.headless, readyTimeoutMs: 120000, stallStack: cfg.simStallStack });
    };

    // Thumbnails ride on the simulator's browser. Render whatever the skin
    // discovery has found so far (it may still be listing the folders — keep
    // checking for a while), then re-check with each artwork refresh.
    thumbRender = browserRenderer(() => {
      if (!simulator) throw new Error('simulator not running');
      return simulator.openPage();
    });
    let thumbTries = 0;
    const thumbPass = () => {
      const m = rawManifest();
      if (!Object.keys(m).length && thumbTries++ < 30) return setTimeout(thumbPass, 10000);
      thumbs.ensureAll(m).then(() => thumbs2x.ensureAll(m)).catch((e) => console.error('[thumbs] pass failed:', e && e.message));
    };
    setTimeout(thumbPass, 3000);
    const thumbTimer = setInterval(thumbPass, Math.max(60000, cfg.skinsRefreshMs));
    if (thumbTimer.unref) thumbTimer.unref();

    // Stall watchdog (src/watchdog.js): once a minute, replace a wedged or
    // stalled simulator and recover the scheduler in place; back off after a
    // failed launch and exit the process after two in a row so Fly restarts
    // the machine clean (a browser that can't start means the VM is out of
    // memory — more attempts only make that worse).
    // It also owns the boot: if the first simulator fails to start, the
    // tournament is not abandoned for the life of the process — the watchdog
    // keeps launching, and starts the tournament from the first one that works.
    watchdog = createWatchdog({
      stallMs: cfg.stallWatchdogMs,
      launchBackoffMs: cfg.watchdogLaunchBackoffMs,
      getSimulator: () => simulator,
      setSimulator: (s) => { simulator = s; },
      getScheduler: () => scheduler,
      launch: launchSimulator,
      onReady: () => { console.log('[server] simulator ready (course built)'); simFailed = false; bootTournament(); },
      onStall: (record) => stallLog.add(record),
      log: (...a) => console.error('[watchdog]', ...a),
    });
    const watchdogTimer = setInterval(() => { watchdog.tick().catch((e) => console.error('[watchdog] tick failed:', e && e.message)); }, cfg.watchdogTickMs);
    if (watchdogTimer.unref) watchdogTimer.unref();

    // Endless mode: run a tournament to its champion, hold on the podium for
    // the intermission, then start the next one with a fresh seed — forever.
    // The first tournament uses the configured masterSeed. Assigned to the
    // outer `startTournament` so the admin API can restart/reset.
    // Wire a tournament to a scheduler and set it going. With `rows` (its
    // saved races) it is one a previous process left unfinished: the scheduler
    // checks the record and carries on from it, or throws — before anything
    // is replaced — if this build would not have produced that record.
    const runTournament = ({ tournamentId, masterBuf, commitment, rows = null }) => {
      const t = new Tournament(masterBuf, tournamentId);
      const s = new Scheduler({
        tournament: t,
        db,
        simulator,
        tournamentId,
        broadcast: (msg) => wss.broadcast(msg),
        config: {
          commit: commitment,
          beaconSource: cfg.beaconSource,
          beaconUrl: cfg.beaconUrl,
          announceLeadMs: cfg.announceLeadMs,
          interRaceGapMs: cfg.interRaceGapMs,
          intermissionMs: cfg.intermissionMs,
          playbackRate: cfg.playbackRate,
          watchOverrideMs: cfg.watchOverrideMs,
          onTournamentComplete: () => {
            const next = randomSeed();
            console.log(`[server] tournament ${tournamentId} complete — starting next (fresh 256-bit seed)`);
            startTournament(next);
          },
        },
      });
      const restored = rows ? s.restore(rows) : null;
      tournament = t;
      scheduler = s;
      // start() broadcasts a fresh snapshot, so connected viewers reset to the
      // new bracket automatically.
      s.start();
      return restored;
    };
    startTournament = (masterSeed) => {
      // Whatever is still 'running' is being replaced (an admin restart, or a
      // tournament a boot could not pick back up): record it as cut short so
      // the archive can say so rather than skipping the number.
      const cut = db.abandonStale(Date.now());
      if (cut) console.log(`[server] ${cut} unfinished tournament(s) marked as cut short (no champion)`);
      // The tournament id is mixed into every seed derivation, so the DB row
      // (which assigns the id) comes first; the commitment is persisted with it
      // so a finished tournament stays verifiable across restarts.
      const masterBuf = toMasterBuf(masterSeed);
      const commitment = makeCommitment(masterBuf);
      const tournamentId = db.createTournament({
        masterSeed: masterBuf.readUInt32BE(0) >>> 0, // legacy uint32 view
        masterSeedHex: masterBuf.toString('hex'),
        commit: commitment.commit,
        commitSalt: commitment.salt,
        createdAt: Date.now(),
      });
      db.insertMarbles(tournamentId, new Tournament(masterBuf, tournamentId).marbles);
      runTournament({ tournamentId, masterBuf, commitment });
    };
    // A deploy or a crash stops the process mid-tournament. Everything needed
    // to carry on is in the database (the seed, its commitment, every race and
    // result), so the next boot picks the newest unfinished tournament back up
    // where it stopped rather than throwing it away. RESUME_TOURNAMENT=0 turns
    // this off. Returns true when a tournament was resumed.
    const resumeTournament = () => {
      if (!cfg.resumeTournament) return false;
      const row = db.unfinishedTournaments()[0];
      if (!row) return false;
      try {
        if (!row.master_seed_hex || !row.commit_hash || !row.commit_salt) throw new Error('its seed or commitment was not saved');
        const info = runTournament({
          tournamentId: row.id,
          masterBuf: toMasterBuf(row.master_seed_hex),
          commitment: { commit: row.commit_hash, salt: row.commit_salt },
          rows: db.getRaces(row.id),
        });
        db.abandonStale(Date.now(), row.id); // older leftovers, if any
        console.log(
          `[server] resumed tournament ${row.id}: ${info.done} of ${info.total} drawn races already run` +
            (info.inFlight ? `, ${info.inFlight} was underway and keeps its seed` : '')
        );
        return true;
      } catch (e) {
        console.error(`[server] could not resume tournament ${row.id} (${(e && e.message) || e}) — starting a fresh one`);
        return false;
      }
    };
    // MASTER_SEED seeds the very first tournament of a fresh database. After
    // that every new tournament gets a fresh random seed. Without this, each
    // deploy replayed the identical 424242 tournament: same bracket, same
    // champion, and the history page filled with duplicate "titles".
    const bootTournament = () => {
      if (resumeTournament()) return;
      const priorTournaments = db.statsSummary().tournaments;
      const firstSeed = priorTournaments > 0 ? randomSeed() : cfg.masterSeed;
      if (priorTournaments > 0)
        console.log(`[server] ${priorTournaments} tournament(s) on record — starting a fresh one with a random 256-bit seed`);
      startTournament(firstSeed);
    };

    // The first launch goes through the watchdog too, so its in-flight guard
    // holds: a timer tick during a slow boot must not start a second browser
    // beside the first (two Chromiums starting at once on a 1 GB machine is
    // how a boot launch ends up timing out).
    console.log('[server] launching headless simulator…');
    await watchdog.tick();
    if (!scheduler) {
      // Not fatal and not final: the watchdog retries on its schedule
      // (backing off after failures) and boots the tournament from the first
      // simulator that comes up. Until then clients run their own tournament.
      simFailed = true;
      console.error('[server] simulator failed to start — the watchdog will keep trying:', watchdog.state.lastError);
      try {
        wss.broadcast({ type: 'no_tournament' });
      } catch {}
    }
  } catch (err) {
    simFailed = true;
    console.error('[server] no live tournament (serving page in local-fallback mode):', err && err.stack || err);
    try {
      wss.broadcast({ type: 'no_tournament' });
    } catch {}
  }

  const shutdown = async () => {
    console.log('\n[server] shutting down…');
    try {
      scheduler && scheduler.stop();
    } catch {}
    try {
      wss && wss.close();
    } catch {}
    try {
      if (simulator) await simulator.close();
    } catch {}
    try {
      if (db) db.close();
    } catch {}
    httpServer.close(() => process.exit(0));
    setTimeout(() => process.exit(0), 2000).unref();
  };
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
}

main().catch((err) => {
  console.error('[server] fatal:', err);
  process.exit(1);
});
