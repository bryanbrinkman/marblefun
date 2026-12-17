'use strict';

// Fingerprinted asset URLs, so browsers can keep scripts, styles and images
// for good instead of re-checking them on every visit.
//
// Pages are always revalidated (they are small, and they are what names the
// assets). On the way out, each local script / stylesheet / image a page
// refers to gets `?v=<hash of that file's contents>` appended. A request that
// carries the file's current hash is answered "cache for a year, immutable";
// when the file changes its hash changes, the page names a new URL, and the
// old copy is simply never asked for again. A request without `v` (or with a
// stale one — a tab left open across a deploy) gets the ordinary short-lived
// headers, so nothing can be pinned to the wrong content.

const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');

// What is worth pinning: static files a page pulls in. Not pages themselves.
const STAMPED = /\.(?:js|css|png|jpe?g|webp|svg|ico|woff2?|glb)$/i;
// src="…" / href="…" inside markup. Deliberately strict (no spaces around =,
// quoted value) so script code like `el.src = 'x.js'` is left alone.
const ATTR = /\b(src|href)=(["'])([^"'<>\s]+)\2/g;

function createAssets(publicDir) {
  const hashes = new Map(); // abs path → { mtimeMs, size, hash }
  const pages = new Map(); // abs path → { key, deps, body, etag }

  function statOf(file) {
    try {
      const st = fs.statSync(file);
      return st.isFile() ? st : null;
    } catch {
      return null;
    }
  }

  // Content hash of a file under publicDir (10 hex chars), or null.
  function hashOf(file) {
    const st = statOf(file);
    if (!st) return null;
    const hit = hashes.get(file);
    if (hit && hit.mtimeMs === st.mtimeMs && hit.size === st.size) return hit.hash;
    const hash = crypto.createHash('sha1').update(fs.readFileSync(file)).digest('hex').slice(0, 10);
    hashes.set(file, { mtimeMs: st.mtimeMs, size: st.size, hash });
    return hash;
  }

  // A URL as written in a page → the file it names, or null if it isn't a
  // local static file (another site, a data: URL, a template placeholder, …).
  function resolve(url, baseDir) {
    if (/^(?:[a-z][a-z0-9+.-]*:|\/\/)/i.test(url) || /[?#${}]/.test(url) || !STAMPED.test(url)) return null;
    let rel;
    try {
      rel = decodeURIComponent(url);
    } catch {
      return null;
    }
    const file = path.normalize(rel.startsWith('/') ? path.join(publicDir, rel) : path.join(baseDir, rel));
    return file.startsWith(publicDir + path.sep) ? file : null;
  }

  // Append ?v=<hash> to the local assets `html` refers to. `baseDir` is the
  // directory the page is served from. Returns { html, deps } — deps being
  // the files whose contents the result depends on.
  function stamp(html, baseDir = publicDir) {
    const deps = [];
    const out = html.replace(ATTR, (all, attr, q, url) => {
      const file = resolve(url, baseDir);
      const hash = file && hashOf(file);
      if (!hash) return all;
      deps.push(file);
      return `${attr}=${q}${url}?v=${hash}${q}`;
    });
    return { html: out, deps };
  }

  // A page file, stamped, with an ETag over what is actually sent (so a
  // changed asset changes the page's ETag even if the page file did not).
  // Cached until the page or anything it names changes.
  function page(file) {
    const key = (f) => {
      const st = statOf(f);
      return st ? `${st.mtimeMs}:${st.size}` : 'gone';
    };
    const hit = pages.get(file);
    if (hit && hit.key === key(file) && hit.deps.every(([f, k]) => key(f) === k)) return hit;
    const { html, deps } = stamp(fs.readFileSync(file, 'utf8'), path.dirname(file));
    const body = Buffer.from(html, 'utf8');
    const entry = {
      key: key(file),
      deps: [...new Set(deps)].map((f) => [f, key(f)]),
      body,
      etag: '"' + crypto.createHash('sha1').update(body).digest('hex').slice(0, 16) + '"',
    };
    pages.set(file, entry);
    return entry;
  }

  // Is `v` the current fingerprint of this file?
  function isCurrent(file, v) {
    return !!v && STAMPED.test(file) && hashOf(file) === v;
  }

  return { hashOf, stamp, page, isCurrent };
}

module.exports = { createAssets, STAMPED };
