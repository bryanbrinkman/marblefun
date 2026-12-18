// Checks for printable parts, and a rolling-marble run over them.
//
// Nothing here trusts how a part was built: it reads the finished triangles
// (the same ones that go into the STL) and measures. Units: mm, seconds.
// Pure functions; shared by print.html (the preview's marble, the figures on
// the page) and the node tests.
(function (root, factory) {
  const api = factory();
  if (typeof module === 'object' && module.exports) module.exports = api;
  else root.KitCheck = api;
})(typeof self !== 'undefined' ? self : this, function () {
  'use strict';

  // ---- a small bounding-volume tree over a mesh's triangles -----------------
  function buildTree(mesh) {
    const p = mesh.pos, ix = mesh.idx, n = ix.length / 3;
    const lo = new Float64Array(n * 3), hi = new Float64Array(n * 3), cen = new Float64Array(n * 3);
    for (let t = 0; t < n; t++) {
      for (let k = 0; k < 3; k++) {
        const a = p[ix[t * 3] * 3 + k], b = p[ix[t * 3 + 1] * 3 + k], c = p[ix[t * 3 + 2] * 3 + k];
        lo[t * 3 + k] = Math.min(a, b, c); hi[t * 3 + k] = Math.max(a, b, c); cen[t * 3 + k] = (a + b + c) / 3;
      }
    }
    const order = new Uint32Array(n);
    for (let i = 0; i < n; i++) order[i] = i;
    const nodes = []; // { lo:[3], hi:[3], l, r, a, b } — leaves hold order[a..b)
    const make = (a, b) => {
      const nlo = [Infinity, Infinity, Infinity], nhi = [-Infinity, -Infinity, -Infinity];
      for (let i = a; i < b; i++) for (let k = 0; k < 3; k++) { const t = order[i] * 3 + k; if (lo[t] < nlo[k]) nlo[k] = lo[t]; if (hi[t] > nhi[k]) nhi[k] = hi[t]; }
      const id = nodes.length;
      const node = { lo: nlo, hi: nhi, l: -1, r: -1, a, b };
      nodes.push(node);
      if (b - a > 6) {
        let ax = 0;
        if (nhi[1] - nlo[1] > nhi[ax] - nlo[ax]) ax = 1;
        if (nhi[2] - nlo[2] > nhi[ax] - nlo[ax]) ax = 2;
        const sub = Array.from(order.subarray(a, b)).sort((s, t) => cen[s * 3 + ax] - cen[t * 3 + ax]);
        order.set(sub, a);
        const mid = (a + b) >> 1;
        node.l = make(a, mid); node.r = make(mid, b);
      }
      return id;
    };
    if (n) make(0, n);
    return { mesh, nodes, order, n };
  }
  function triVerts(mesh, t, out) {
    const p = mesh.pos, ix = mesh.idx;
    for (let k = 0; k < 3; k++) { const i = ix[t * 3 + k] * 3; out[k * 3] = p[i]; out[k * 3 + 1] = p[i + 1]; out[k * 3 + 2] = p[i + 2]; }
    return out;
  }
  // Triangles whose box meets the box [lo, hi].
  function queryBox(tree, lo, hi, cb) {
    if (!tree.n) return;
    const stack = [0];
    while (stack.length) {
      const nd = tree.nodes[stack.pop()];
      if (nd.lo[0] > hi[0] || nd.hi[0] < lo[0] || nd.lo[1] > hi[1] || nd.hi[1] < lo[1] || nd.lo[2] > hi[2] || nd.hi[2] < lo[2]) continue;
      if (nd.l < 0) { for (let i = nd.a; i < nd.b; i++) cb(tree.order[i]); } else { stack.push(nd.l, nd.r); }
    }
  }
  // Nearest hit of a ray (origin o, unit direction d) beyond tMin; skips triangle `skip`.
  const _tv = new Float64Array(9);
  function rayCast(tree, o, d, tMin, tMax, skip) {
    let best = tMax === undefined ? Infinity : tMax, hit = -1;
    if (!tree.n) return { t: Infinity, tri: -1 };
    const inv = [1 / d[0], 1 / d[1], 1 / d[2]];
    const stack = [0];
    while (stack.length) {
      const nd = tree.nodes[stack.pop()];
      let t0 = tMin, t1 = best, miss = false;
      for (let k = 0; k < 3; k++) {
        if (Math.abs(d[k]) < 1e-12) { if (o[k] < nd.lo[k] - 1e-9 || o[k] > nd.hi[k] + 1e-9) { miss = true; break; } continue; }
        let a = (nd.lo[k] - o[k]) * inv[k], b = (nd.hi[k] - o[k]) * inv[k];
        if (a > b) { const s = a; a = b; b = s; }
        if (a > t0) t0 = a; if (b < t1) t1 = b;
        if (t0 > t1 + 1e-9) { miss = true; break; }
      }
      if (miss) continue;
      if (nd.l >= 0) { stack.push(nd.l, nd.r); continue; }
      for (let i = nd.a; i < nd.b; i++) {
        const t = tree.order[i];
        if (t === skip) continue;
        const v = triVerts(tree.mesh, t, _tv);
        const e1x = v[3] - v[0], e1y = v[4] - v[1], e1z = v[5] - v[2], e2x = v[6] - v[0], e2y = v[7] - v[1], e2z = v[8] - v[2];
        const px = d[1] * e2z - d[2] * e2y, py = d[2] * e2x - d[0] * e2z, pz = d[0] * e2y - d[1] * e2x;
        const det = e1x * px + e1y * py + e1z * pz;
        if (Math.abs(det) < 1e-12) continue;
        const sx = o[0] - v[0], sy = o[1] - v[1], sz = o[2] - v[2];
        const u = (sx * px + sy * py + sz * pz) / det;
        if (u < -1e-9 || u > 1 + 1e-9) continue;
        const qx = sy * e1z - sz * e1y, qy = sz * e1x - sx * e1z, qz = sx * e1y - sy * e1x;
        const w = (d[0] * qx + d[1] * qy + d[2] * qz) / det;
        if (w < -1e-9 || u + w > 1 + 1e-9) continue;
        const tt = (e2x * qx + e2y * qy + e2z * qz) / det;
        if (tt > tMin && tt < best) { best = tt; hit = t; }
      }
    }
    return { t: hit < 0 ? Infinity : best, tri: hit };
  }
  // Closest point on triangle (a, b, c) to p — Ericson, Real-Time Collision Detection 5.1.5.
  function closestOnTri(px, py, pz, v, out) {
    const ax = v[0], ay = v[1], az = v[2], bx = v[3], by = v[4], bz = v[5], cx = v[6], cy = v[7], cz = v[8];
    const abx = bx - ax, aby = by - ay, abz = bz - az, acx = cx - ax, acy = cy - ay, acz = cz - az;
    const apx = px - ax, apy = py - ay, apz = pz - az;
    const d1 = abx * apx + aby * apy + abz * apz, d2 = acx * apx + acy * apy + acz * apz;
    if (d1 <= 0 && d2 <= 0) { out[0] = ax; out[1] = ay; out[2] = az; return; }
    const bpx = px - bx, bpy = py - by, bpz = pz - bz;
    const d3 = abx * bpx + aby * bpy + abz * bpz, d4 = acx * bpx + acy * bpy + acz * bpz;
    if (d3 >= 0 && d4 <= d3) { out[0] = bx; out[1] = by; out[2] = bz; return; }
    const vc = d1 * d4 - d3 * d2;
    if (vc <= 0 && d1 >= 0 && d3 <= 0) { const t = d1 / (d1 - d3); out[0] = ax + abx * t; out[1] = ay + aby * t; out[2] = az + abz * t; return; }
    const cpx = px - cx, cpy = py - cy, cpz = pz - cz;
    const d5 = abx * cpx + aby * cpy + abz * cpz, d6 = acx * cpx + acy * cpy + acz * cpz;
    if (d6 >= 0 && d5 <= d6) { out[0] = cx; out[1] = cy; out[2] = cz; return; }
    const vb = d5 * d2 - d1 * d6;
    if (vb <= 0 && d2 >= 0 && d6 <= 0) { const t = d2 / (d2 - d6); out[0] = ax + acx * t; out[1] = ay + acy * t; out[2] = az + acz * t; return; }
    const va = d3 * d6 - d5 * d4;
    if (va <= 0 && d4 - d3 >= 0 && d5 - d6 >= 0) { const t = (d4 - d3) / ((d4 - d3) + (d5 - d6)); out[0] = bx + (cx - bx) * t; out[1] = by + (cy - by) * t; out[2] = bz + (cz - bz) * t; return; }
    const den = 1 / (va + vb + vc), s = vb * den, t = vc * den;
    out[0] = ax + abx * s + acx * t; out[1] = ay + aby * s + acy * t; out[2] = az + abz * s + acz * t;
  }
  // Distance from a point to the mesh surface (searching within `reach`).
  const _cp = [0, 0, 0];
  function distanceTo(tree, x, y, z, reach) {
    let best = reach;
    queryBox(tree, [x - reach, y - reach, z - reach], [x + reach, y + reach, z + reach], (t) => {
      closestOnTri(x, y, z, triVerts(tree.mesh, t, _tv), _cp);
      const d = Math.hypot(x - _cp[0], y - _cp[1], z - _cp[2]);
      if (d < best) best = d;
    });
    return best;
  }
  // Is a point inside the closed mesh? (ray parity, along a skew direction)
  function inside(tree, x, y, z) {
    const d = [0.5773, 0.5774, 0.5772];
    let count = 0, t0 = 1e-7;
    for (let guard = 0; guard < 200; guard++) {
      const h = rayCast(tree, [x, y, z], d, t0);
      if (h.tri < 0) break;
      count++; t0 = h.t + 1e-6;
    }
    return count % 2 === 1;
  }

  // ---- one part -------------------------------------------------------------
  // opts: { bed: [x, y, z] usable build volume, minWall, maxBridge, labelZone }
  function checkPart(mesh, opts) {
    opts = opts || {};
    const issues = [];
    const p = mesh.pos, ix = mesh.idx, nT = ix.length / 3, nV = p.length / 3;
    const stats = { triangles: nT, vertices: nV };

    // watertight / manifold / consistently wound: every edge used once in each direction
    const dir = new Map();
    let dupDir = 0;
    for (let t = 0; t < nT; t++) {
      for (let k = 0; k < 3; k++) {
        const a = ix[t * 3 + k], b = ix[t * 3 + (k + 1) % 3];
        const key = a * nV + b;
        if (dir.has(key)) dupDir++; else dir.set(key, t);
      }
    }
    let open = 0;
    for (const key of dir.keys()) {
      const a = Math.floor(key / nV), b = key % nV;
      if (!dir.has(b * nV + a)) open++;
    }
    stats.openEdges = open; stats.nonManifoldEdges = dupDir;
    if (open) issues.push(`${open} open edge${open > 1 ? 's' : ''} — the shell is not watertight`);
    if (dupDir) issues.push(`${dupDir} edge${dupDir > 1 ? 's' : ''} shared by more than two faces, or wound inconsistently`);

    // each vertex's faces form one fan (no two cones touching at a point); one shell in all
    const vt = Array.from({ length: nV }, () => []);
    for (let t = 0; t < nT; t++) for (let k = 0; k < 3; k++) vt[ix[t * 3 + k]].push(t);
    const adj = (t, v) => { // the two triangles across t's edges at v
      const o = [];
      for (let k = 0; k < 3; k++) {
        const a = ix[t * 3 + k], b = ix[t * 3 + (k + 1) % 3];
        if (a !== v && b !== v) continue;
        const u = dir.get(b * nV + a);
        if (u !== undefined) o.push(u);
      }
      return o;
    };
    let pinch = 0;
    for (let v = 0; v < nV; v++) {
      const ts = vt[v];
      if (ts.length < 2) continue;
      const seen = new Set([ts[0]]), q = [ts[0]];
      while (q.length) for (const u of adj(q.pop(), v)) if (!seen.has(u)) { seen.add(u); q.push(u); }
      if (seen.size !== ts.length) pinch++;
    }
    stats.pinchedVertices = pinch;
    if (pinch) issues.push(`${pinch} vertex${pinch > 1 ? 'es where' : ' where'} two surfaces touch at a single point`);
    const comp = new Int32Array(nT).fill(-1);
    let shells = 0;
    for (let s = 0; s < nT; s++) {
      if (comp[s] >= 0) continue;
      comp[s] = shells;
      const q = [s];
      while (q.length) {
        const t = q.pop();
        for (let k = 0; k < 3; k++) {
          const u = dir.get(ix[t * 3 + (k + 1) % 3] * nV + ix[t * 3 + k]);
          if (u !== undefined && comp[u] < 0) { comp[u] = shells; q.push(u); }
        }
      }
      shells++;
    }
    stats.shells = shells;
    if (shells !== 1) issues.push(`${shells} separate shells (want one solid)`);

    // normals: no sliver faces, and the shell encloses positive volume (faces point outward)
    const nrm = new Float64Array(nT * 3), areaT = new Float64Array(nT);
    let vol = 0, area = 0, slivers = 0;
    for (let t = 0; t < nT; t++) {
      const a = ix[t * 3] * 3, b = ix[t * 3 + 1] * 3, c = ix[t * 3 + 2] * 3;
      const ux = p[b] - p[a], uy = p[b + 1] - p[a + 1], uz = p[b + 2] - p[a + 2];
      const vx = p[c] - p[a], vy = p[c + 1] - p[a + 1], vz = p[c + 2] - p[a + 2];
      const nx = uy * vz - uz * vy, ny = uz * vx - ux * vz, nz = ux * vy - uy * vx;
      const l = Math.hypot(nx, ny, nz);
      areaT[t] = l / 2; area += l / 2;
      vol += (p[a] * nx + p[a + 1] * ny + p[a + 2] * nz) / 6;
      if (l < 1e-9) { slivers++; continue; }
      nrm[t * 3] = nx / l; nrm[t * 3 + 1] = ny / l; nrm[t * 3 + 2] = nz / l;
    }
    stats.volume = vol; stats.area = area; stats.zeroAreaFaces = slivers;
    if (slivers) issues.push(`${slivers} zero-area face${slivers > 1 ? 's' : ''} (no usable normal)`);
    if (!(vol > 0)) issues.push('faces point inward (negative volume)');

    const tree = buildTree(mesh);
    let mnx = Infinity, mny = Infinity, mnz = Infinity, mxx = -Infinity, mxy = -Infinity, mxz = -Infinity;
    for (let i = 0; i < p.length; i += 3) {
      if (p[i] < mnx) mnx = p[i]; if (p[i] > mxx) mxx = p[i];
      if (p[i + 1] < mny) mny = p[i + 1]; if (p[i + 1] > mxy) mxy = p[i + 1];
      if (p[i + 2] < mnz) mnz = p[i + 2]; if (p[i + 2] > mxz) mxz = p[i + 2];
    }
    stats.size = [mxx - mnx, mxy - mny, mxz - mnz];

    // outward for real: a ray leaving each face along its normal must not start inside the part
    // (catches a region wound inside-out that the volume sum alone could hide)
    let inward = 0;
    for (let t = 0; t < nT; t += Math.max(1, Math.floor(nT / 400))) {
      if (areaT[t] < 0.02) continue;
      const a = ix[t * 3] * 3, b = ix[t * 3 + 1] * 3, c = ix[t * 3 + 2] * 3;
      const o = [(p[a] + p[b] + p[c]) / 3, (p[a + 1] + p[b + 1] + p[c + 1]) / 3, (p[a + 2] + p[b + 2] + p[c + 2]) / 3];
      const n = [nrm[t * 3], nrm[t * 3 + 1], nrm[t * 3 + 2]];
      if (inside(tree, o[0] + n[0] * 1e-3, o[1] + n[1] * 1e-3, o[2] + n[2] * 1e-3)) inward++;
    }
    stats.inwardFaces = inward;
    if (inward) issues.push(`${inward} sampled face${inward > 1 ? 's' : ''} pointing into the solid`);

    // self-intersection: an edge of one face passing through another face it does not touch
    let cuts = 0;
    if (opts.selfIntersect !== false) {
      const v = new Float64Array(9), w = new Float64Array(9);
      for (let t = 0; t < nT && cuts < 20; t++) {
        triVerts(mesh, t, v);
        const lo = [Math.min(v[0], v[3], v[6]), Math.min(v[1], v[4], v[7]), Math.min(v[2], v[5], v[8])];
        const hi = [Math.max(v[0], v[3], v[6]), Math.max(v[1], v[4], v[7]), Math.max(v[2], v[5], v[8])];
        const near = [];
        queryBox(tree, lo, hi, (u) => { if (u !== t) near.push(u); });
        for (const u of near) {
          let share = false;
          for (let k = 0; k < 3 && !share; k++) for (let m = 0; m < 3; m++) if (ix[t * 3 + k] === ix[u * 3 + m]) { share = true; break; }
          if (share) continue;
          triVerts(mesh, u, w);
          for (let k = 0; k < 3; k++) {
            const a = k * 3, b = ((k + 1) % 3) * 3;
            if (segThroughTri(v[a], v[a + 1], v[a + 2], v[b], v[b + 1], v[b + 2], w)) { cuts++; break; }
          }
        }
      }
    }
    stats.selfIntersections = cuts;
    if (cuts) issues.push(`${cuts}${cuts >= 20 ? '+' : ''} place${cuts > 1 ? 's' : ''} where the surface passes through itself`);

    // wall thickness: from each face straight into the solid, how far to the far side
    let thin = Infinity, thinAt = null;
    const labelZone = opts.labelZone === undefined ? 5 : opts.labelZone;
    for (let t = 0; t < nT; t++) {
      if (areaT[t] < 0.05) continue;
      if (mesh.zone && mesh.zone[t] === labelZone) continue; // shallow lettering: cosmetic, not structure
      const a = ix[t * 3] * 3, b = ix[t * 3 + 1] * 3, c = ix[t * 3 + 2] * 3;
      const o = [(p[a] + p[b] + p[c]) / 3, (p[a + 1] + p[b + 1] + p[c + 1]) / 3, (p[a + 2] + p[b + 2] + p[c + 2]) / 3];
      const d = [-nrm[t * 3], -nrm[t * 3 + 1], -nrm[t * 3 + 2]];
      const h = rayCast(tree, o, d, 1e-6, Infinity, t);
      if (h.tri >= 0 && mesh.zone && mesh.zone[h.tri] === labelZone) continue;
      if (h.t < thin) { thin = h.t; thinAt = o; }
    }
    stats.minWall = thin; stats.minWallAt = thinAt;
    if (opts.minWall && thin < opts.minWall - 1e-6) issues.push(`thinnest wall ${thin.toFixed(2)} mm (want ≥ ${opts.minWall} mm)`);

    // build volume
    if (opts.bed) {
      const s = stats.size, bed = opts.bed;
      const fits = (s[0] <= bed[0] + 1e-6 && s[1] <= bed[1] + 1e-6) || (s[1] <= bed[0] + 1e-6 && s[0] <= bed[1] + 1e-6);
      if (!fits || s[2] > bed[2] + 1e-6) issues.push(`${s.map((x) => x.toFixed(1)).join(' × ')} mm does not fit ${bed.join(' × ')} mm`);
    }
    if (Math.abs(mnz) > 1e-6) issues.push(`lowest point is at z = ${mnz.toFixed(3)} (want flat on the bed)`);

    // what prints over air: faces looking down more steeply than 45°, off the bed
    // — grouped into patches; a patch is a bridge if its narrow side is short
    const down = [];
    let bedArea = 0;
    for (let t = 0; t < nT; t++) {
      if (nrm[t * 3 + 2] > -0.7072) continue;
      const z = Math.max(p[ix[t * 3] * 3 + 2], p[ix[t * 3 + 1] * 3 + 2], p[ix[t * 3 + 2] * 3 + 2]);
      if (z < 1e-6) { bedArea += areaT[t]; continue; }
      down.push(t);
    }
    stats.bedArea = bedArea;
    const dset = new Set(down), done = new Set();
    let maxBridge = 0, bridges = 0, labelCeil = 0;
    for (const s of down) {
      if (done.has(s)) continue;
      const q = [s]; done.add(s);
      const pts = [];
      let isLabel = true;
      while (q.length) {
        const t = q.pop();
        if (!(mesh.zone && mesh.zone[t] === labelZone)) isLabel = false;
        for (let k = 0; k < 3; k++) {
          pts.push(p[ix[t * 3 + k] * 3], p[ix[t * 3 + k] * 3 + 1]);
          const u = dir.get(ix[t * 3 + (k + 1) % 3] * nV + ix[t * 3 + k]);
          if (u !== undefined && dset.has(u) && !done.has(u)) { done.add(u); q.push(u); }
        }
      }
      // narrow extent of the patch: smallest width over a sweep of directions
      let span = Infinity;
      for (let ang = 0; ang < 180; ang += 5) {
        const cx = Math.cos(ang * Math.PI / 180), cy = Math.sin(ang * Math.PI / 180);
        let lo = Infinity, hi = -Infinity;
        for (let i = 0; i < pts.length; i += 2) { const d = pts[i] * cx + pts[i + 1] * cy; if (d < lo) lo = d; if (d > hi) hi = d; }
        if (hi - lo < span) span = hi - lo;
      }
      if (isLabel) { labelCeil++; continue; }
      bridges++;
      if (span > maxBridge) maxBridge = span;
    }
    stats.bridges = bridges; stats.maxBridge = maxBridge; stats.labelRecesses = labelCeil;
    if (opts.maxBridge !== undefined && maxBridge > opts.maxBridge + 1e-6) issues.push(`a ${maxBridge.toFixed(1)} mm ceiling prints over air (want ≤ ${opts.maxBridge} mm bridges)`);
    // and nothing may begin in mid-air: a corner of a downward-looking face must be reachable
    // from the bed by climbing (never descending) along the surface
    const nb = Array.from({ length: nV }, () => []);
    for (let t = 0; t < nT; t++) for (let k = 0; k < 3; k++) nb[ix[t * 3 + k]].push(ix[t * 3 + (k + 1) % 3]);
    const grounded = new Uint8Array(nV);
    const qv = [];
    for (let v = 0; v < nV; v++) if (p[v * 3 + 2] < 1e-6) { grounded[v] = 1; qv.push(v); }
    while (qv.length) {
      const v = qv.pop();
      for (const u of nb[v]) if (!grounded[u] && p[u * 3 + 2] >= p[v * 3 + 2] - 1e-9) { grounded[u] = 1; qv.push(u); }
    }
    const hangs = new Set();
    for (let t = 0; t < nT; t++) {
      if (nrm[t * 3 + 2] > -1e-3) continue;
      for (let k = 0; k < 3; k++) if (!grounded[ix[t * 3 + k]]) hangs.add(ix[t * 3 + k]);
    }
    stats.floatingVertices = hangs.size;
    if (hangs.size) issues.push(`${hangs.size} point${hangs.size > 1 ? 's' : ''} on the underside that nothing below supports (would start in mid-air)`);

    return { ok: issues.length === 0, issues, stats, tree };
  }
  // Does segment a→b pass through the interior of triangle w (not merely touch it)?
  function segThroughTri(ax, ay, az, bx, by, bz, w) {
    const e1x = w[3] - w[0], e1y = w[4] - w[1], e1z = w[5] - w[2], e2x = w[6] - w[0], e2y = w[7] - w[1], e2z = w[8] - w[2];
    const nx = e1y * e2z - e1z * e2y, ny = e1z * e2x - e1x * e2z, nz = e1x * e2y - e1y * e2x;
    const nl = Math.hypot(nx, ny, nz);
    if (nl < 1e-12) return false;
    const da = ((ax - w[0]) * nx + (ay - w[1]) * ny + (az - w[2]) * nz) / nl;
    const db = ((bx - w[0]) * nx + (by - w[1]) * ny + (bz - w[2]) * nz) / nl;
    const E = 1e-5;
    if (!((da > E && db < -E) || (da < -E && db > E))) return false;
    const t = da / (da - db);
    const px = ax + (bx - ax) * t - w[0], py = ay + (by - ay) * t - w[1], pz = az + (bz - az) * t - w[2];
    const d11 = e1x * e1x + e1y * e1y + e1z * e1z, d12 = e1x * e2x + e1y * e2y + e1z * e2z, d22 = e2x * e2x + e2y * e2y + e2z * e2z;
    const p1 = px * e1x + py * e1y + pz * e1z, p2 = px * e2x + py * e2y + pz * e2z;
    const den = d11 * d22 - d12 * d12;
    const u = (d22 * p1 - d12 * p2) / den, v = (d11 * p2 - d12 * p1) / den;
    const B = 1e-6;
    return u > B && v > B && u + v < 1 - B;
  }

  // ---- parts together -------------------------------------------------------
  // Smallest gap between two placed parts, and whether either reaches into the
  // other. Samples A's vertices and edge midpoints against B and the reverse.
  function fit(meshA, treeA, meshB, treeB, reach) {
    reach = reach || 3;
    let gap = Infinity, overlap = 0, gapAt = null;
    const probe = (m, other) => {
      const p = m.pos, ix = m.idx;
      const lo = other.nodes[0].lo, hi = other.nodes[0].hi;
      const test = (x, y, z) => {
        if (x < lo[0] - reach || x > hi[0] + reach || y < lo[1] - reach || y > hi[1] + reach || z < lo[2] - reach || z > hi[2] + reach) return;
        const d = distanceTo(other, x, y, z, reach);
        if (d < gap) { gap = d; gapAt = [x, y, z]; }
        if (d > 1e-4 && d < reach && inside(other, x, y, z)) overlap++;
      };
      for (let i = 0; i < p.length; i += 3) test(p[i], p[i + 1], p[i + 2]);
      for (let t = 0; t < ix.length; t += 3) {
        for (let k = 0; k < 3; k++) {
          const a = ix[t + k] * 3, b = ix[t + (k + 1) % 3] * 3;
          if (a < b) test((p[a] + p[b]) / 2, (p[a + 1] + p[b + 1]) / 2, (p[a + 2] + p[b + 2]) / 2);
        }
      }
    };
    probe(meshA, treeB); probe(meshB, treeA);
    return { gap, overlap, at: gapAt };
  }

  // ---- the marble -----------------------------------------------------------
  // A rigid sphere under gravity on the placed parts' triangles: normal
  // impulses with restitution, Coulomb friction acting at the contact point
  // (so it spins up and rolls), and a small rolling resistance. Deterministic:
  // fixed step, no randomness.
  //
  // world: { trees: [tree…] } (placed meshes)   marble: { r, start: [x,y,z], vel? }
  // opts:  { dt, tMax, mu, restitution, rollRes, stopSpeed, done(pos) → bool, sampleHz }
  const G = 9810; // mm/s²
  function rollMarble(world, marble, opts) {
    opts = opts || {};
    const r = marble.r, dt = opts.dt || 1 / 4000, tMax = opts.tMax || 30;
    const mu = opts.mu === undefined ? 0.3 : opts.mu, e = opts.restitution === undefined ? 0.35 : opts.restitution;
    const crr = opts.rollRes === undefined ? 0.008 : opts.rollRes;
    const every = Math.max(1, Math.round(1 / ((opts.sampleHz || 120) * dt)));
    const x = marble.start.slice(), v = (marble.vel || [0, 0, 0]).slice(), w = [0, 0, 0];
    const path = [], cp = [0, 0, 0], tv = new Float64Array(9);
    const lo = [0, 0, 0], hi = [0, 0, 0];
    let maxSpeed = 0, t = 0, still = 0, steps = 0, airTime = 0, contactTime = 0;
    let result = 'timeout';
    const floorZ = opts.killZ === undefined ? -20 : opts.killZ;
    const near = [];
    for (; t < tMax; t += dt, steps++) {
      v[2] -= G * dt;
      x[0] += v[0] * dt; x[1] += v[1] * dt; x[2] += v[2] * dt;
      let touching = false;
      for (let pass = 0; pass < 2; pass++) {
        for (let k = 0; k < 3; k++) { lo[k] = x[k] - r; hi[k] = x[k] + r; }
        for (const tree of world.trees) {
          near.length = 0;
          queryBox(tree, lo, hi, (tr) => near.push(tr));
          for (const tr of near) {
            closestOnTri(x[0], x[1], x[2], triVerts(tree.mesh, tr, tv), cp);
            let nx = x[0] - cp[0], ny = x[1] - cp[1], nz = x[2] - cp[2];
            const d = Math.hypot(nx, ny, nz);
            if (d >= r || d < 1e-9) continue;
            nx /= d; ny /= d; nz /= d;
            touching = true;
            const pen = r - d;
            x[0] += nx * pen; x[1] += ny * pen; x[2] += nz * pen;
            const vn = v[0] * nx + v[1] * ny + v[2] * nz;
            if (vn >= 0) continue;
            const jn = -(1 + (vn < -60 ? e : 0)) * vn; // no bounce from resting contact
            v[0] += jn * nx; v[1] += jn * ny; v[2] += jn * nz;
            // slip at the contact point: v + ω × (−r n)
            const sx = v[0] - r * (w[1] * nz - w[2] * ny), sy = v[1] - r * (w[2] * nx - w[0] * nz), sz = v[2] - r * (w[0] * ny - w[1] * nx);
            const sn = sx * nx + sy * ny + sz * nz;
            const tx = sx - sn * nx, ty = sy - sn * ny, tz = sz - sn * nz;
            const sl = Math.hypot(tx, ty, tz);
            if (sl > 1e-9) {
              const jt = Math.min(sl * 2 / 7, mu * jn); // 2/7: a solid sphere's share
              const ux = tx / sl, uy = ty / sl, uz = tz / sl;
              v[0] -= jt * ux; v[1] -= jt * uy; v[2] -= jt * uz;
              const k = jt / (0.4 * r); // Δω = jt (n × u) / (0.4 r)
              w[0] += k * (ny * uz - nz * uy); w[1] += k * (nz * ux - nx * uz); w[2] += k * (nx * uy - ny * ux);
            }
            // rolling resistance, in proportion to the load
            const sp = Math.hypot(v[0], v[1], v[2]);
            if (sp > 1e-9) {
              const dec = Math.min(sp, crr * jn);
              const f = (sp - dec) / sp;
              v[0] *= f; v[1] *= f; v[2] *= f; w[0] *= f; w[1] *= f; w[2] *= f;
            }
          }
        }
      }
      const speed = Math.hypot(v[0], v[1], v[2]);
      if (speed > maxSpeed) maxSpeed = speed;
      if (touching) contactTime += dt; else airTime += dt;
      if (steps % every === 0) path.push(t, x[0], x[1], x[2]);
      if (x[2] < floorZ) { result = 'fell'; break; }
      if (opts.left && opts.left(x)) { result = 'left'; break; }
      if (speed < (opts.stopSpeed || 4) && touching) {
        still += dt;
        if (still > 0.4) { result = opts.done && opts.done(x) ? 'finished' : 'stalled'; break; }
      } else still = 0;
    }
    path.push(t, x[0], x[1], x[2]);
    return { result, time: t, end: x.slice(), maxSpeed, path: Float32Array.from(path), airTime, contactTime };
  }

  return { buildTree, queryBox, rayCast, distanceTo, inside, checkPart, fit, rollMarble, closestOnTri };
});
