// Printable solids for the starter kits and the souvenir base (print page).
//
// Every part is ONE closed shell, built the same way: a top surface drawn as
// triangles over the part's plan outline, a flat bottom on the print bed, and
// vertical walls wherever two neighbouring patches of the top (or of the
// bottom) sit at different heights. A part made like this has no overhangs
// except the low ceilings of pockets cut up into its base, never needs slicer
// supports, and is watertight by construction — which test/starter-kit.test.js
// then checks rather than assumes.
//
// Units are millimetres, Z up, bed at z = 0. Pure functions; shared by
// print.html and the node tests.
(function (root, factory) {
  const api = factory();
  if (typeof module === 'object' && module.exports) module.exports = api;
  else root.KitMesh = api;
})(typeof self !== 'undefined' ? self : this, function () {
  'use strict';

  // What a triangle is part of — the preview colours by it.
  const ZONE = { BASE: 0, SIDE: 1, FLOOR: 2, WALL: 3, PEG: 4, LABEL: 5 };

  const Q = 1e4; // weld grid: 0.0001 mm
  const kx = (v) => Math.round(v * Q);
  const key2 = (p) => kx(p[0]) + ',' + kx(p[1]);
  const same2 = (p, q) => kx(p[0]) === kx(q[0]) && kx(p[1]) === kx(q[1]);
  const TOL = 1e-7;

  const cross2 = (a, b, c) => (b[0] - a[0]) * (c[1] - a[1]) - (b[1] - a[1]) * (c[0] - a[0]);
  function ringArea(r) {
    let s = 0;
    for (let i = 0, j = r.length - 1; i < r.length; j = i++) s += r[j][0] * r[i][1] - r[i][0] * r[j][1];
    return s / 2;
  }

  // ---- polygon triangulation (ear clipping, holes bridged in) ---------------
  // Keeps EVERY vertex it is given, including runs of collinear ones: the
  // walls that meet a face use each of its boundary vertices, so dropping one
  // would leave a crack.
  function onSeg(a, b, p) {
    return Math.min(a[0], b[0]) - 1e-9 <= p[0] && p[0] <= Math.max(a[0], b[0]) + 1e-9 &&
           Math.min(a[1], b[1]) - 1e-9 <= p[1] && p[1] <= Math.max(a[1], b[1]) + 1e-9;
  }
  function segHit(p1, p2, p3, p4) {
    const d1 = cross2(p3, p4, p1), d2 = cross2(p3, p4, p2), d3 = cross2(p1, p2, p3), d4 = cross2(p1, p2, p4);
    if (((d1 > TOL && d2 < -TOL) || (d1 < -TOL && d2 > TOL)) && ((d3 > TOL && d4 < -TOL) || (d3 < -TOL && d4 > TOL))) return true;
    if (Math.abs(d1) <= TOL && onSeg(p3, p4, p1)) return true;
    if (Math.abs(d2) <= TOL && onSeg(p3, p4, p2)) return true;
    if (Math.abs(d3) <= TOL && onSeg(p1, p2, p3)) return true;
    if (Math.abs(d4) <= TOL && onSeg(p1, p2, p4)) return true;
    return false;
  }
  function bridgeClear(H, V, rings) {
    for (const r of rings) {
      for (let i = 0, j = r.length - 1; i < r.length; j = i++) {
        const p = r[j], q = r[i];
        const pe = same2(p, H) || same2(p, V), qe = same2(q, H) || same2(q, V);
        if (pe && qe) continue;
        if (pe || qe) {
          const o = pe ? q : p; // the far end must not sit on the bridge itself
          if (Math.abs(cross2(H, V, o)) <= TOL && onSeg(H, V, o)) return false;
          continue;
        }
        if (segHit(H, V, p, q)) return false;
      }
    }
    return true;
  }
  function mergeHoles(outer, holes) {
    let ring = outer.slice();
    const hs = holes.map((h) => (ringArea(h) > 0 ? h.slice().reverse() : h.slice()));
    const maxX = (r) => r.reduce((m, p) => Math.max(m, p[0]), -Infinity);
    hs.sort((a, b) => maxX(b) - maxX(a));
    const used = new Set();
    for (let hi = 0; hi < hs.length; hi++) {
      const h = hs[hi];
      let at = 0;
      for (let i = 1; i < h.length; i++) if (h[i][0] > h[at][0]) at = i;
      const H = h[at];
      const order = ring.map((_, i) => i).sort((i, j) =>
        (ring[i][0] - H[0]) ** 2 + (ring[i][1] - H[1]) ** 2 - (ring[j][0] - H[0]) ** 2 - (ring[j][1] - H[1]) ** 2);
      const others = [ring].concat(hs.slice(hi));
      let found = -1;
      for (const i of order) {
        if (used.has(key2(ring[i]))) continue;
        if (bridgeClear(H, ring[i], others)) { found = i; break; }
      }
      if (found < 0) throw new Error('triangulate: no bridge for a hole');
      used.add(key2(H)); used.add(key2(ring[found]));
      const hr = h.slice(at).concat(h.slice(0, at));
      ring = ring.slice(0, found + 1).concat(hr, [H, ring[found]], ring.slice(found + 1));
    }
    return ring;
  }
  function inTriClosed(p, a, b, c) {
    return cross2(a, b, p) >= -TOL && cross2(b, c, p) >= -TOL && cross2(c, a, p) >= -TOL;
  }
  // outer: CCW ring of [x, y, ...]; holes: rings (either winding). Returns
  // triangles as triples of the input points, CCW.
  function triangulate(outer, holes) {
    holes = holes || [];
    if (ringArea(outer) < 0) outer = outer.slice().reverse();
    const want = ringArea(outer) - holes.reduce((s, h) => s + Math.abs(ringArea(h)), 0);
    const ring = holes.length ? mergeHoles(outer, holes) : outer.slice();
    const tris = [];
    let start = 0;
    while (ring.length > 3) {
      let clipped = false;
      const n = ring.length;
      for (let s = 0; s < n; s++) {
        const k = (start + s) % n;
        const a = ring[(k + n - 1) % n], b = ring[k], c = ring[(k + 1) % n];
        if (cross2(a, b, c) <= 1e-9) continue; // reflex or flat: not an ear tip
        let ok = true;
        for (let m = 0; m < n; m++) {
          const p = ring[m];
          if (p === a || p === b || p === c) continue;
          if (same2(p, a) || same2(p, b) || same2(p, c)) continue;
          if (inTriClosed(p, a, b, c)) { ok = false; break; }
        }
        if (!ok) continue;
        tris.push([a, b, c]);
        ring.splice(k, 1);
        start = k === 0 ? 0 : k - 1;
        clipped = true;
        break;
      }
      if (!clipped) throw new Error('triangulate: no ear left (' + ring.length + ' vertices)');
    }
    if (ring.length === 3 && cross2(ring[0], ring[1], ring[2]) > 1e-9) tris.push([ring[0], ring[1], ring[2]]);
    let got = 0;
    for (const t of tris) got += cross2(t[0], t[1], t[2]) / 2;
    if (Math.abs(got - want) > 1e-6 * Math.max(1, Math.abs(want))) throw new Error(`triangulate: area ${got} ≠ ${want}`);
    return tris;
  }

  // ---- the solid builder ----------------------------------------------------
  // top:     [{ p: [[x,y,z],[x,y,z],[x,y,z]], zone, band }] — triangles that
  //          tile the plan outline exactly once and meet edge to edge. Two
  //          neighbours may give a shared corner different heights; a wall is
  //          raised between them.
  // pockets: [{ ring: [[x,y]…] (CCW), z, zone }] — cavities cut up into the
  //          base to height z. A pocket whose ring has an edge on the outline
  //          is open at that side (the joint pockets); others are closed
  //          recesses (the part numbers).
  function buildSolid(spec) {
    const name = spec.name || 'part';
    const out = { p: [], zone: [], band: [] };
    const tri = (a, b, c, zone, band) => {
      out.p.push(a[0], a[1], a[2], b[0], b[1], b[2], c[0], c[1], c[2]);
      out.zone.push(zone); out.band.push(band || 0);
    };
    // Vertical walls are collected first and cut last: where three or more
    // heights meet above one point of the plan (a plinth, a side wall and an
    // end face, say), every wall standing on that point has to break at each
    // of those heights, or the faces would meet part-way along an edge.
    const levels = new Map(); // plan point → heights found there
    const level = (p, z) => {
      const k = key2(p);
      let set = levels.get(k);
      if (!set) { set = new Set(); levels.set(k, set); }
      set.add(kx(z));
    };
    const walls = [];
    // A wall on the right-hand side of a→b, between the higher and the lower edge.
    const wallRight = (a, b, zaHi, zbHi, zaLo, zbLo, zone, band) => {
      level(a, zaHi); level(a, zaLo); level(b, zbHi); level(b, zbLo);
      walls.push({ a, b, zaHi, zbHi, zaLo, zbLo, zone, band });
    };
    const cutWalls = () => {
      for (const w of walls) {
        const side = (p, lo, hi) => [...levels.get(key2(p))].filter((q) => q >= kx(lo) && q <= kx(hi)).sort((m, n) => m - n).map((q) => q / Q);
        const la = side(w.a, w.zaLo, w.zaHi), lb = side(w.b, w.zbLo, w.zbHi);
        const L = Math.hypot(w.b[0] - w.a[0], w.b[1] - w.a[1]);
        // the wall's own plane: u along a→b, v up. Counter-clockwise there faces the right of a→b.
        const ring = la.map((z) => [0, z, w.a]).concat(lb.reverse().map((z) => [L, z, w.b]));
        if (ring.length < 3) continue;
        for (const t of triangulate(ring, [])) {
          tri([t[0][2][0], t[0][2][1], t[0][1]], [t[1][2][0], t[1][2][1], t[1][1]], [t[2][2][0], t[2][2][1], t[2][1]], w.zone, w.band);
        }
      }
    };

    // 1. the top, and the map of its edges
    const edges = new Map();
    for (const t of spec.top) {
      let A = t.p[0], B = t.p[1], C = t.p[2];
      const ar = cross2(A, B, C);
      const kA = key2(A), kB = key2(B), kC = key2(C);
      if (kA === kB || kB === kC || kA === kC || Math.abs(ar) < 1e-7) continue; // collapsed in plan (columns that meet)
      if (ar < 0) { const s = B; B = C; C = s; }
      tri(A, B, C, t.zone, t.band);
      level(A, A[2]); level(B, B[2]); level(C, C[2]);
      const es = [[A, B], [B, C], [C, A]];
      for (const [P, R] of es) {
        const ka = key2(P), kb = key2(R);
        if (ka === kb) continue;
        const k = ka + '|' + kb;
        if (edges.has(k)) throw new Error(`${name}: two top triangles claim the same side of edge ${k}`);
        edges.set(k, { a: P, b: R, ka, kb, zone: t.zone, band: t.band || 0 });
      }
    }
    // 2. walls between neighbours at different heights; what has no neighbour is the outline
    const boundary = [];
    for (const e of edges.values()) {
      const twin = edges.get(e.kb + '|' + e.ka);
      if (!twin) { boundary.push(e); continue; }
      if (!(e.ka < e.kb)) continue; // each pair once
      const da = e.a[2] - twin.b[2], db = e.b[2] - twin.a[2];
      if (Math.abs(da) < 1e-6 && Math.abs(db) < 1e-6) continue;
      if ((da > 1e-6 && db < -1e-6) || (da < -1e-6 && db > 1e-6)) throw new Error(`${name}: top heights cross along edge ${e.ka}|${e.kb}`);
      if (da > 0 || db > 0) wallRight(e.a, e.b, e.a[2], e.b[2], twin.b[2], twin.a[2], e.zone, e.band);
      else wallRight(twin.a, twin.b, twin.a[2], twin.b[2], e.b[2], e.a[2], twin.zone, twin.band);
    }
    // 3. chain the outline into loops
    const from = new Map();
    for (const e of boundary) {
      if (from.has(e.ka)) throw new Error(`${name}: outline pinches at ${e.ka}`);
      from.set(e.ka, e);
    }
    const loops = [];
    const seen = new Set();
    for (const e0 of boundary) {
      if (seen.has(e0)) continue;
      const loop = [];
      let e = e0;
      while (e && !seen.has(e)) { seen.add(e); loop.push(e); e = from.get(e.kb); }
      if (e !== e0) throw new Error(`${name}: outline does not close`);
      loops.push(loop);
    }
    let outerLoop = null;
    const holeRings = [];
    for (const l of loops) {
      const ring = l.map((e) => [e.a[0], e.a[1]]);
      if (ringArea(ring) > 0) {
        if (outerLoop) throw new Error(`${name}: more than one outline`);
        outerLoop = ring;
      } else holeRings.push(ring);
    }
    if (!outerLoop) throw new Error(`${name}: no outline`);

    // 4. the bottom: bed face, pocket ceilings, pocket walls
    const outlineIdx = new Map();
    outerLoop.forEach((p, i) => outlineIdx.set(key2(p), i));
    const mouthZ = new Map(); // outline edge "ka|kb" → height of the opening under it
    let rest = outerLoop;
    const inner = [];
    const roofs = [];
    for (const pk of spec.pockets || []) {
      let ring = pk.ring.map((p) => [p[0], p[1]]);
      if (ringArea(ring) < 0) ring.reverse();
      const on = ring.map((p) => outlineIdx.has(key2(p)));
      const count = on.filter(Boolean).length;
      if (count === 0) { inner.push(ring); roofs.push({ ring, z: pk.z, zone: pk.zone, walls: ring.map(() => true) }); continue; }
      if (count !== 2) throw new Error(`${name}: a pocket touches the outline at ${count} points (want 0 or 2)`);
      // rotate so the ring reads M1, M2, p…: M1→M2 is the open side
      let m = on.findIndex((v, i) => v && on[(i + 1) % ring.length]);
      if (m < 0) throw new Error(`${name}: pocket mouth corners are not neighbours`);
      ring = ring.slice(m).concat(ring.slice(0, m));
      const M1 = ring[0], M2 = ring[1], path = ring.slice(2);
      // outline vertices from M1 to M2 (inclusive), in outline order
      const cur = rest;
      const i1 = cur.findIndex((p) => same2(p, M1)), i2 = cur.findIndex((p) => same2(p, M2));
      if (i1 < 0 || i2 < 0) throw new Error(`${name}: pocket mouth is not on the outline`);
      const chain = [];
      for (let i = i1; ; i = (i + 1) % cur.length) { chain.push(cur[i]); if (i === i2) break; if (chain.length > cur.length) throw new Error('mouth chain'); }
      for (const p of chain.slice(1, -1)) if (Math.abs(cross2(M1, M2, p)) > 1e-6) throw new Error(`${name}: outline bends inside a pocket mouth`);
      for (let i = 0; i + 1 < chain.length; i++) mouthZ.set(key2(chain[i]) + '|' + key2(chain[i + 1]), pk.z);
      // the bed loses the pocket: M1 → pocket's inner path backwards → M2
      const next = [];
      for (let i = (i2) % cur.length; ; i = (i + 1) % cur.length) { next.push(cur[i]); if (i === i1) break; }
      rest = next.concat(path.slice().reverse()); // M2 … M1, then the inner path from M1's side back to M2
      const roofRing = chain.concat(path);
      const walls = roofRing.map((_, i) => i >= chain.length - 1); // edges leaving M2 through the path back to M1
      roofs.push({ ring: roofRing, z: pk.z, zone: pk.zone, walls });
    }
    for (const t of triangulate(rest, holeRings.concat(inner))) {
      tri([t[0][0], t[0][1], 0], [t[2][0], t[2][1], 0], [t[1][0], t[1][1], 0], ZONE.BASE, 0);
    }
    for (const r of roofs) {
      for (const t of triangulate(r.ring, [])) {
        tri([t[0][0], t[0][1], r.z], [t[2][0], t[2][1], r.z], [t[1][0], t[1][1], r.z], r.zone === undefined ? ZONE.PEG : r.zone, 0);
      }
      const n = r.ring.length;
      for (let i = 0; i < n; i++) {
        if (!r.walls[i]) continue;
        const a = r.ring[i], b = r.ring[(i + 1) % n];
        // facing into the pocket: the left of a→b, i.e. the right of b→a
        wallRight(b, a, r.z, r.z, 0, 0, r.zone === undefined ? ZONE.PEG : r.zone, 0);
      }
    }
    // 5. the outer walls, from the bed (or a pocket mouth) up to the top
    for (const e of boundary) {
      const z0 = mouthZ.get(e.ka + '|' + e.kb) || 0;
      wallRight(e.a, e.b, e.a[2], e.b[2], z0, z0, ZONE.SIDE, e.band);
    }
    cutWalls();
    return weld(out);
  }

  // Triangle soup → indexed mesh; triangles that welding flattens are dropped.
  function weld(soup) {
    const map = new Map();
    const pos = [];
    const idx = [], zone = [], band = [];
    const vid = (x, y, z) => {
      const k = kx(x) + ',' + kx(y) + ',' + kx(z);
      let i = map.get(k);
      if (i === undefined) { i = pos.length / 3; map.set(k, i); pos.push(kx(x) / Q, kx(y) / Q, kx(z) / Q); }
      return i;
    };
    const p = soup.p;
    for (let t = 0; t < p.length; t += 9) {
      const a = vid(p[t], p[t + 1], p[t + 2]), b = vid(p[t + 3], p[t + 4], p[t + 5]), c = vid(p[t + 6], p[t + 7], p[t + 8]);
      if (a === b || b === c || a === c) continue;
      idx.push(a, b, c);
      zone.push(soup.zone ? soup.zone[t / 9] : 0);
      band.push(soup.band ? soup.band[t / 9] : 0);
    }
    return { pos: Float64Array.from(pos), idx: Uint32Array.from(idx), zone: Uint8Array.from(zone), band: Uint16Array.from(band) };
  }

  // A flat face with recesses, as top triangles: the face at zTop around the
  // recess rings, each recess floor at zPocket.
  function flatTop(ring, recesses, zTop, zPocket, zone, recessZone, band) {
    const top = [];
    const lift = (t, z, zn) => top.push({ p: t.map((q) => [q[0], q[1], z]), zone: zn, band: band || 0 });
    for (const t of triangulate(ring, recesses || [])) lift(t, zTop, zone);
    for (const r of recesses || []) for (const t of triangulate(r, [])) lift(t, zPocket, recessZone === undefined ? ZONE.LABEL : recessZone);
    return top;
  }

  // ---- stencil lettering ----------------------------------------------------
  // A fourteen-segment face: every stroke is its own small polygon and no two
  // touch, so a line of text is simply a list of separate recesses.
  const SEG_CHARS = {
    '0': 'abcdef', '1': 'bc', '2': 'abdeGH', '3': 'abcdH', '4': 'bcfGH', '5': 'acdfGH', '6': 'acdefGH', '7': 'abc', '8': 'abcdefGH', '9': 'abcdfGH',
    A: 'abcefGH', B: 'abcdHil', C: 'adef', D: 'abcdil', E: 'adefGH', F: 'aefGH', G: 'acdefH', H: 'bcefGH', I: 'adil', J: 'bcde',
    K: 'efGjm', L: 'def', M: 'bcefhj', N: 'bcefhm', O: 'abcdef', P: 'abefGH', Q: 'abcdefm', R: 'abefGHm', S: 'acdfGH', T: 'ail',
    U: 'bcdef', V: 'efkj', W: 'bcefkm', X: 'hjkm', Y: 'hjl', Z: 'adjk', '-': 'GH', '.': '.', ' ': '',
  };
  function segPolys(ch, H) {
    const W = 0.72 * H, th = 0.11 * H, g = 0.045 * H, m = H / 2, cx = W / 2;
    const rect = (x0, y0, x1, y1) => [[x0, y0], [x1, y0], [x1, y1], [x0, y1]];
    const defs = {
      a: () => rect(th + g, H - th, W - th - g, H),
      d: () => rect(th + g, 0, W - th - g, th),
      G: () => rect(th + g, m - th / 2, cx - g / 2, m + th / 2),
      H: () => rect(cx + g / 2, m - th / 2, W - th - g, m + th / 2),
      f: () => rect(0, m + g / 2, th, H),
      e: () => rect(0, 0, th, m - g / 2),
      b: () => rect(W - th, m + g / 2, W, H),
      c: () => rect(W - th, 0, W, m - g / 2),
      i: () => rect(cx - th / 2, m + th / 2 + g, cx + th / 2, H - th - g),
      l: () => rect(cx - th / 2, th + g, cx + th / 2, m - th / 2 - g),
      // diagonals: slim parallelograms between the corner and the centre stem
      h: () => { const y0 = m + th / 2 + g, y1 = H - th - g, xa = th + g, xb = cx - th / 2 - g, w = 0.75 * th; return [[xb - w, y0], [xb, y0], [xa + w, y1], [xa, y1]]; },
      j: () => { const y0 = m + th / 2 + g, y1 = H - th - g, xa = W - th - g, xb = cx + th / 2 + g, w = 0.75 * th; return [[xb, y0], [xb + w, y0], [xa, y1], [xa - w, y1]]; },
      k: () => { const y0 = th + g, y1 = m - th / 2 - g, xa = th + g, xb = cx - th / 2 - g, w = 0.75 * th; return [[xa, y0], [xa + w, y0], [xb, y1], [xb - w, y1]]; },
      m: () => { const y0 = th + g, y1 = m - th / 2 - g, xa = W - th - g, xb = cx + th / 2 + g, w = 0.75 * th; return [[xa - w, y0], [xa, y0], [xb + w, y1], [xb, y1]]; },
      '.': () => rect(cx - th * 0.6, 0, cx + th * 0.6, th * 1.2),
    };
    const segs = SEG_CHARS[ch];
    if (segs === undefined) return [];
    return [...segs].map((s) => defs[s]());
  }
  // Rings (CCW) for a line of text. opts: h (cap height), x, y (anchor),
  // angle (radians), align ('center' | 'left'), mirror (read from below).
  function textRings(str, opts) {
    const H = opts.h, pitch = 0.92 * H, W = 0.72 * H;
    const s = String(str).toUpperCase();
    const total = s.length ? (s.length - 1) * pitch + W : 0;
    const x0 = opts.align === 'left' ? 0 : -total / 2;
    const ca = Math.cos(opts.angle || 0), sa = Math.sin(opts.angle || 0);
    const rings = [];
    [...s].forEach((ch, n) => {
      for (const poly of segPolys(ch, H)) {
        let ring = poly.map(([px, py]) => {
          let lx = x0 + n * pitch + px, ly = py - H / 2;
          if (opts.mirror) lx = -lx;
          return [(opts.x || 0) + lx * ca - ly * sa, (opts.y || 0) + lx * sa + ly * ca];
        });
        if (ringArea(ring) < 0) ring.reverse();
        rings.push(ring);
      }
    });
    return rings;
  }
  const textWidth = (str, h) => (String(str).length ? (String(str).length - 1) * 0.92 * h + 0.72 * h : 0);

  // ---- mesh utilities -------------------------------------------------------
  function bounds(mesh) {
    const mn = [Infinity, Infinity, Infinity], mx = [-Infinity, -Infinity, -Infinity];
    const p = mesh.pos;
    for (let i = 0; i < p.length; i += 3) for (let k = 0; k < 3; k++) { if (p[i + k] < mn[k]) mn[k] = p[i + k]; if (p[i + k] > mx[k]) mx[k] = p[i + k]; }
    return { mn, mx, size: [mx[0] - mn[0], mx[1] - mn[1], mx[2] - mn[2]] };
  }
  // Volume (mm³, positive when the shell faces outward) and surface area (mm²).
  function measure(mesh) {
    const p = mesh.pos, ix = mesh.idx;
    let vol = 0, area = 0;
    for (let t = 0; t < ix.length; t += 3) {
      const a = ix[t] * 3, b = ix[t + 1] * 3, c = ix[t + 2] * 3;
      const ax = p[a], ay = p[a + 1], az = p[a + 2];
      const ux = p[b] - ax, uy = p[b + 1] - ay, uz = p[b + 2] - az;
      const vx = p[c] - ax, vy = p[c + 1] - ay, vz = p[c + 2] - az;
      const nx = uy * vz - uz * vy, ny = uz * vx - ux * vz, nz = ux * vy - uy * vx;
      area += Math.hypot(nx, ny, nz) / 2;
      vol += (ax * nx + ay * ny + az * nz) / 6;
    }
    return { volume: vol, area };
  }
  // 3×4 placement matrices, row-major: [r00 r01 r02 tx, r10 … ty, r20 … tz].
  const matIdentity = () => [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0];
  function matYaw(a, tx, ty, tz) {
    const c = Math.cos(a), s = Math.sin(a);
    return [c, -s, 0, tx || 0, s, c, 0, ty || 0, 0, 0, 1, tz || 0];
  }
  function matMul(A, B) {
    const o = new Array(12);
    for (let r = 0; r < 3; r++) {
      for (let c = 0; c < 3; c++) o[r * 4 + c] = A[r * 4] * B[c] + A[r * 4 + 1] * B[4 + c] + A[r * 4 + 2] * B[8 + c];
      o[r * 4 + 3] = A[r * 4] * B[3] + A[r * 4 + 1] * B[7] + A[r * 4 + 2] * B[11] + A[r * 4 + 3];
    }
    return o;
  }
  const matApply = (M, x, y, z) => [M[0] * x + M[1] * y + M[2] * z + M[3], M[4] * x + M[5] * y + M[6] * z + M[7], M[8] * x + M[9] * y + M[10] * z + M[11]];
  function transform(mesh, M) {
    const p = mesh.pos, o = new Float64Array(p.length);
    for (let i = 0; i < p.length; i += 3) {
      const x = p[i], y = p[i + 1], z = p[i + 2];
      o[i] = M[0] * x + M[1] * y + M[2] * z + M[3];
      o[i + 1] = M[4] * x + M[5] * y + M[6] * z + M[7];
      o[i + 2] = M[8] * x + M[9] * y + M[10] * z + M[11];
    }
    return { pos: o, idx: mesh.idx, zone: mesh.zone, band: mesh.band };
  }
  // Binary STL (mm, Z up). The part is written where it stands: built on z = 0
  // already, min corner moved to the origin in X and Y.
  function toStl(mesh, header) {
    const b = bounds(mesh);
    const p = mesh.pos, ix = mesh.idx, n = ix.length / 3;
    const buf = new ArrayBuffer(84 + n * 50);
    const dv = new DataView(buf);
    const h = String(header || 'marblerun.fun').slice(0, 79);
    for (let i = 0; i < h.length; i++) dv.setUint8(i, h.charCodeAt(i) & 0x7f);
    dv.setUint32(80, n, true);
    let off = 84;
    for (let t = 0; t < ix.length; t += 3) {
      const v = [];
      for (let k = 0; k < 3; k++) { const i = ix[t + k] * 3; v.push(p[i] - b.mn[0], p[i + 1] - b.mn[1], p[i + 2] - b.mn[2]); }
      const ux = v[3] - v[0], uy = v[4] - v[1], uz = v[5] - v[2], vx = v[6] - v[0], vy = v[7] - v[1], vz = v[8] - v[2];
      let nx = uy * vz - uz * vy, ny = uz * vx - ux * vz, nz = ux * vy - uy * vx;
      const len = Math.hypot(nx, ny, nz) || 1;
      dv.setFloat32(off, nx / len, true); dv.setFloat32(off + 4, ny / len, true); dv.setFloat32(off + 8, nz / len, true);
      off += 12;
      for (let k = 0; k < 9; k++) { dv.setFloat32(off, v[k], true); off += 4; }
      dv.setUint16(off, 0, true); off += 2;
    }
    return new Uint8Array(buf);
  }

  // Convex polygon helpers for the joints: grow a CCW convex ring by d, and
  // keep the part of one on the +x side of the line x = x0.
  function offsetConvex(ring, d) {
    const n = ring.length, out = [];
    const line = (a, b) => {
      const dx = b[0] - a[0], dy = b[1] - a[1], l = Math.hypot(dx, dy);
      const nx = dy / l, ny = -dx / l; // outward of a CCW ring
      return { px: a[0] + nx * d, py: a[1] + ny * d, dx, dy };
    };
    for (let i = 0; i < n; i++) {
      const L1 = line(ring[(i + n - 1) % n], ring[i]), L2 = line(ring[i], ring[(i + 1) % n]);
      const den = L1.dx * L2.dy - L1.dy * L2.dx;
      if (Math.abs(den) < 1e-12) { out.push([L2.px, L2.py]); continue; }
      const t = ((L2.px - L1.px) * L2.dy - (L2.py - L1.py) * L2.dx) / den;
      out.push([L1.px + L1.dx * t, L1.py + L1.dy * t]);
    }
    return out;
  }
  function clipMinX(ring, x0) {
    const out = [];
    for (let i = 0; i < ring.length; i++) {
      const a = ring[i], b = ring[(i + 1) % ring.length];
      const ia = a[0] >= x0, ib = b[0] >= x0;
      if (ia) out.push(a);
      if (ia !== ib) { const t = (x0 - a[0]) / (b[0] - a[0]); out.push([x0, a[1] + (b[1] - a[1]) * t]); }
    }
    return out;
  }

  return {
    ZONE, triangulate, buildSolid, flatTop, weld, textRings, textWidth, ringArea,
    bounds, measure, transform, toStl, matIdentity, matYaw, matMul, matApply, offsetConvex, clipMinX,
  };
});
