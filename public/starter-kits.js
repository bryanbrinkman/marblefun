// The starter kits: small marble runs for a first print (print page).
//
// A kit is a centre line drawn on the table — straights and arcs — with a
// height for the channel floor at every point along it. Each printed piece is
// a stretch of that one line, so neighbouring pieces agree about where the
// channel is and how high its floor sits by construction, and the checks in
// test/starter-kit.test.js measure the finished triangles to confirm it.
//
// Pieces are solid from the table up to the channel (a slicer fills them with
// sparse infill), which is what makes them print without supports and stand
// on their own. They join with a dovetail peg under the floor of the next
// piece: lower the next piece over the peg.
//
// Sized for standard 16 mm glass marbles. Units: mm.
(function (root, factory) {
  const isNode = typeof module === 'object' && module.exports;
  const api = factory(isNode ? require('./kit-mesh.js') : root.KitMesh, isNode ? require('./kit-check.js') : root.KitCheck);
  if (isNode) module.exports = api;
  else root.StarterKits = api;
})(typeof self !== 'undefined' ? self : this, function (KM, KC) {
  'use strict';
  const { ZONE } = KM;

  const MARBLE_D = 16;
  // The channel and the joint, shared by every kit.
  const TRACK = {
    wi: 10.5,        // half the usable channel width → 21 mm for a 16 mm marble
    wall: 2.4,       // side wall thickness (six 0.4 mm lines)
    wallH: 10,       // side wall above the floor on straights: past the marble's widest point (8 mm)
    wallOuter: 16,   // outside wall through a bend: the marble's full height
    bank: 12,        // floor tilt through a bend, degrees
    pegA0: 3.4,      // dovetail half-width at its root …
    pegA1: 6.0,      // … and at its widest
    pegL1: 6.5, pegL: 8,   // length to the widest point, and overall
    pegH: 6,         // peg height above the surface it stands on
    roofGap: 0.5,    // air above the peg inside its pocket
    butt: 0.1,       // each piece stops this short of the nominal joint line
    labelDepth: 0.6, // part numbers, recessed into the underside
    labelH: 9,
  };
  // Printer fit: how much bigger each joint pocket is than its peg, all round.
  const TOLERANCES = [
    { id: 'tight', mm: 0.15, label: 'Tight — 0.15 mm' },
    { id: 'standard', mm: 0.25, label: 'Standard — 0.25 mm' },
    { id: 'loose', mm: 0.35, label: 'Loose — 0.35 mm' },
    { id: 'xloose', mm: 0.45, label: 'Very loose — 0.45 mm' },
  ];
  const BED = [170, 170, 170]; // usable volume we design to: a 180 mm printer with 5 mm spare all round

  const smooth = (x) => { x = Math.max(0, Math.min(1, x)); return x * x * (3 - 2 * x); };
  const clamp = (x, a, b) => Math.max(a, Math.min(b, x));

  // ---- the centre line ------------------------------------------------------
  // segs: [{ len } | { r, deg }] — deg > 0 turns left. Starts at the origin heading +x.
  function makePath(segs) {
    const parts = [];
    let x = 0, y = 0, th = 0, s = 0;
    for (const g of segs) {
      if (g.len !== undefined) {
        parts.push({ s0: s, s1: s + g.len, x, y, th, k: 0 });
        x += g.len * Math.cos(th); y += g.len * Math.sin(th); s += g.len;
      } else {
        const k = Math.sign(g.deg) / g.r, L = g.r * Math.abs(g.deg) * Math.PI / 180;
        parts.push({ s0: s, s1: s + L, x, y, th, k });
        const th2 = th + k * L;
        x += (Math.sin(th2) - Math.sin(th)) / k; y -= (Math.cos(th2) - Math.cos(th)) / k;
        th = th2; s += L;
      }
    }
    const at = (sv) => {
      let p = parts[parts.length - 1];
      for (const q of parts) if (sv <= q.s1) { p = q; break; }
      const d = sv - p.s0;
      if (!p.k || sv > p.s1 || sv < p.s0) { // straight, or run on straight past either end
        const q = sv > p.s1 ? at(p.s1) : null;
        if (q && p.k) return { x: q.x + (sv - p.s1) * Math.cos(q.th), y: q.y + (sv - p.s1) * Math.sin(q.th), th: q.th };
        return { x: p.x + d * Math.cos(p.th), y: p.y + d * Math.sin(p.th), th: p.th };
      }
      const t2 = p.th + p.k * d;
      return { x: p.x + (Math.sin(t2) - Math.sin(p.th)) / p.k, y: p.y - (Math.cos(t2) - Math.cos(p.th)) / p.k, th: t2 };
    };
    return { parts, length: s, at, arcs: parts.filter((p) => p.k) };
  }
  // Piecewise-linear lookup over [[s, v], …].
  function lerpTable(tab, s) {
    if (s <= tab[0][0]) return tab[0][1];
    for (let i = 1; i < tab.length; i++) {
      if (s <= tab[i][0]) { const a = tab[i - 1], b = tab[i]; return a[1] + (b[1] - a[1]) * (s - a[0]) / (b[0] - a[0]); }
    }
    return tab[tab.length - 1][1];
  }

  // A run: one centre line with everything that happens along it.
  //   def.segs, def.z ([[s, floor height], …]), def.joints ([s…] incl. both ends),
  //   def.back (length of the closed uphill end), def.gate ({ s }),
  //   def.catcher ({ s, drop, flare, hold, R }), def.seam (block seam spacing)
  function makeRun(def) {
    const path = makePath(def.segs);
    const run = Object.assign({ path, track: TRACK }, def);
    // how much of a bend we are in, 0…1, signed by its direction
    run.bend = (s) => {
      let w = 0, sign = 0;
      for (const a of path.arcs) {
        const v = smooth((s - (a.s0 - 6)) / 14) * smooth(((a.s1 + 6) - s) / 14);
        if (v > w) { w = v; sign = Math.sign(a.k); }
      }
      return w * sign;
    };
    run.zc = (s) => lerpTable(def.z, s);
    return run;
  }

  // ---- one piece of a run ---------------------------------------------------
  function dovetail(T) {
    return [[-2, -T.pegA0], [0, -T.pegA0], [T.pegL1, -T.pegA1], [T.pegL, -T.pegA1 + 1], [T.pegL, T.pegA1 - 1], [T.pegL1, T.pegA1], [0, T.pegA0], [-2, T.pegA0]];
  }
  function pocketOutline(T, tol) {
    return KM.clipMinX(KM.offsetConvex(dovetail(T), tol), T.butt);
  }
  // opts: { tol, number, labelAt, standZ } — standZ: height of the surface this
  // piece's downstream peg stands on beyond the joint (0 = the table).
  function buildRunPiece(run, idx, opts) {
    const T = run.track, tol = opts.tol;
    const sA = run.joints[idx], sB = run.joints[idx + 1];
    const hasPocket = idx > 0, hasPeg = idx < run.joints.length - 2;
    const a = sA + (hasPocket ? T.butt : 0), b = sB - (hasPeg ? T.butt : 0);
    const cat = run.catcher, gate = run.gate;
    const slotW = gate ? gate.thick + 2 * Math.max(0.2, tol) : 0;
    const catC = cat ? cat.s + cat.flare + cat.hold : Infinity; // centre of the round end
    const pocket = hasPocket ? pocketOutline(T, tol) : null;
    const mouth = pocket ? Math.max(...pocket.filter((p) => Math.abs(p[0] - T.butt) < 1e-9).map((p) => Math.abs(p[1]))) : 0;

    // -- rows: stations along the line where the cross-section is sampled
    const hard = new Set([a, b]);
    const soft = [];
    const add = (s) => { if (s > a + 0.05 && s < b - 0.05) hard.add(s); };
    if (idx === 0 && run.back) add(a + run.back);
    if (gate) { add(gate.s - slotW / 2); add(gate.s + slotW / 2); }
    if (hasPocket) add(a + 5);
    for (const zt of run.z) add(zt[0]);
    for (const p of run.path.parts) { add(p.s0); add(p.s1); }
    const seams = [];
    if (run.seam) {
      for (let s = run.seam; s < run.path.length; s += run.seam) {
        if (s < a + 9 || s > Math.min(b, cat ? cat.s : Infinity) - 9) continue;
        if (gate && Math.abs(s - gate.s) < 6) continue;
        seams.push(s); add(s - 0.45); add(s); add(s + 0.45);
      }
    }
    if (cat && b > cat.s) {
      add(cat.s);
      for (let u = 2.5; u < cat.flare; u += 2.5) add(cat.s + u);
      add(cat.s + cat.flare); add(catC);
      const Ro = cat.R + T.wall;
      for (let deg = 7.5; deg < 90; deg += 7.5) add(catC + Ro * Math.sin(deg * Math.PI / 180));
      add(catC + cat.R);
    }
    for (let s = a; s < b;) {
      const inBend = Math.abs(run.bend(s)) > 1e-6 || Math.abs(run.bend(s + 4)) > 1e-6;
      s += inBend ? 4 : 8;
      if (s < b) soft.push(s);
    }
    const hs = [...hard].sort((p, q) => p - q);
    const rowsS = hs.slice();
    for (const s of soft) if (!hs.some((h) => Math.abs(h - s) < 1.2)) rowsS.push(s);
    rowsS.sort((p, q) => p - q);

    // -- the cross-section at a station
    const isSeam = (s) => seams.some((q) => Math.abs(q - s) < 1e-6);
    const wiBase = (s) => {
      if (!cat || s <= cat.s) return T.wi;
      if (s < cat.s + cat.flare) return T.wi + (cat.R - T.wi) * smooth((s - cat.s) / cat.flare);
      if (s <= catC) return cat.R;
      return Math.sqrt(Math.max(0, cat.R * cat.R - (s - catC) * (s - catC)));
    };
    const Wi = (s) => wiBase(s) + (hasPocket && s - a < 5 ? 0.4 * (1 - (s - a) / 5) : 0); // mouth eased open
    const Wo = (s) => {
      const base = cat && s > catC ? Math.sqrt(Math.max(0, (cat.R + T.wall) ** 2 - (s - catC) ** 2)) : wiBase(s) + T.wall;
      return Math.max(0, base - (isSeam(s) ? 0.45 : 0));
    };
    const floorZ = (s) => run.zc(s) - (cat && s > cat.s ? 0 : 0);
    const plinthW = (s) => (cat && s > cat.s ? 0 : clamp((run.zc(s) - 12) / 6, 0, 1) * (2 + 5 * clamp((run.zc(s) - 25) / 40, 0, 1)));
    const plinthZ = (s) => 3 + 0.35 * Math.max(0, run.zc(s) - 14);
    const c1 = (s) => Math.min(T.pegA0, 0.5 * Wi(s));

    const f0 = run.path.at(sA), cs0 = Math.cos(-f0.th), sn0 = Math.sin(-f0.th);
    const toLocal = (x, y) => { const dx = x - f0.x, dy = y - f0.y; return [dx * cs0 - dy * sn0, dx * sn0 + dy * cs0]; };
    const pt = (s, t) => { const f = run.path.at(s); return toLocal(f.x - t * Math.sin(f.th), f.y + t * Math.cos(f.th)); };

    // -- heights, cell by cell. `mid` is the middle of the row interval the cell
    //    belongs to; a cell answers for its own corners, so two neighbours may
    //    disagree about a shared corner and a wall appears between them.
    const zCell = (j, mid, s, t) => {
      const zc = floorZ(s), bend = run.bend(s);
      if (j === 0 || j === 6) return plinthZ(s);
      const inCat = cat && mid > cat.s;
      if (j === 1 || j === 5) {
        if (gate && Math.abs(mid - gate.s) < slotW / 2) return zc + gate.sill;
        if (inCat) return run.zc(cat.s) + T.wallH;
        const outer = (j === 1 && bend < 0) || (j === 5 && bend > 0);
        return zc + T.wallH + (outer ? (T.wallOuter - T.wallH) * Math.abs(bend) : 0);
      }
      if (idx === 0 && run.back && mid < a + run.back) return zc + T.wallH; // closed uphill end
      let z = zc - t * Math.tan(T.bank * Math.PI / 180 * bend);
      if (inCat) z = zc - cat.drop;
      if (hasPocket && mid < a + 5) z -= 0.15 * (1 - clamp((s - a) / 5, 0, 1)); // never a step up at a joint
      return z;
    };
    const zoneOf = (j) => (j === 0 || j === 6 ? ZONE.SIDE : j === 1 || j === 5 ? ZONE.WALL : ZONE.FLOOR);

    const top = [];
    const quad = (p00, p01, p11, p10, zone, band) => {
      top.push({ p: [p00, p01, p11], zone, band });
      top.push({ p: [p00, p11, p10], zone, band });
    };
    const colsAt = (s, first, lastRow) => {
      const wi = Wi(s), wo = Wo(s), P = wo + plinthW(s) - 0;
      const c = first && hasPocket ? mouth : lastRow && hasPeg ? T.pegA0 : c1(s);
      return [P, wo, wi, Math.min(c, wi), -Math.min(c, wi), -wi, -wo, -P];
    };
    for (let i = 0; i + 1 < rowsS.length; i++) {
      const s0 = rowsS[i], s1 = rowsS[i + 1], mid = (s0 + s1) / 2;
      const ca = colsAt(s0, i === 0, false), cb = colsAt(s1, false, i + 2 === rowsS.length);
      const band = seams.filter((q) => q < mid).length;
      for (let j = 0; j < 7; j++) {
        const P = (s, t) => { const q = pt(s, t); return [q[0], q[1], zCell(j, mid, s, t)]; };
        quad(P(s0, ca[j]), P(s0, ca[j + 1]), P(s1, cb[j + 1]), P(s1, cb[j]), zoneOf(j), band);
      }
    }
    // -- the peg, beyond the downstream end
    const fB = run.path.at(sB);
    const ptB = (u, t) => toLocal(fB.x + u * Math.cos(fB.th) - t * Math.sin(fB.th), fB.y + u * Math.sin(fB.th) + t * Math.cos(fB.th));
    const pegTop = (opts.standZ || 0) + T.pegH;
    if (hasPeg) {
      const rows = [[-T.butt, T.pegA0], [0, T.pegA0], [T.pegL1, T.pegA1], [T.pegL, T.pegA1 - 1]];
      for (let i = 0; i + 1 < rows.length; i++) {
        const [u0, w0] = rows[i], [u1, w1] = rows[i + 1];
        const P = (u, t) => { const q = ptB(u, t); return [q[0], q[1], pegTop]; };
        quad(P(u0, w0), P(u0, -w0), P(u1, -w1), P(u1, w1), ZONE.PEG, 0);
      }
    }
    // -- underside: the pocket for the upstream neighbour's peg, and the part number
    const pockets = [];
    const fA = f0;
    if (hasPocket) {
      pockets.push({ ring: pocket.map(([u, t]) => toLocal(fA.x + u * Math.cos(fA.th) - t * Math.sin(fA.th), fA.y + u * Math.sin(fA.th) + t * Math.cos(fA.th))), z: T.pegH + T.roofGap, zone: ZONE.PEG });
    }
    if (opts.number !== undefined) {
      const sl = opts.labelAt !== undefined ? opts.labelAt : (a + Math.min(b, cat ? cat.s : b)) / 2;
      const f = run.path.at(sl), c = toLocal(f.x, f.y);
      for (const ring of KM.textRings(String(opts.number).padStart(2, '0'), { h: T.labelH, x: c[0], y: c[1], angle: f.th - f0.th, mirror: true })) {
        pockets.push({ ring, z: T.labelDepth, zone: ZONE.LABEL });
      }
    }
    const mesh = KM.buildSolid({ name: opts.name || 'piece', top, pockets });
    return { mesh, place: KM.matYaw(f0.th, f0.x, f0.y, 0), sA, sB, a, b, pegTop: hasPeg ? pegTop : null };
  }

  // The start gate: a flat plate that stands in the slot across the channel.
  // Printed lying down; lifted out to start the race.
  function buildGate(run, tol, number) {
    const T = run.track, g = run.gate;
    const tabW = T.wi - 0.5, barW = T.wi + T.wall + 2, lift = 0.6;
    // plate coordinates: x across the channel, y up from the channel floor
    const ring = [
      [-tabW, lift], [tabW, lift], [tabW, g.sill], [barW, g.sill], [barW, g.sill + 13], [6.5, g.sill + 13], [6.5, g.sill + 24],
      [-6.5, g.sill + 24], [-6.5, g.sill + 13], [-barW, g.sill + 13], [-barW, g.sill], [-tabW, g.sill],
    ];
    const label = number === undefined ? [] : KM.textRings(String(number).padStart(2, '0'), { h: 7, x: 0, y: g.sill + 6.5, mirror: true });
    const top = KM.flatTop(ring, [], g.thick, 0, ZONE.WALL);
    const mesh = KM.buildSolid({ name: 'gate', top, pockets: label.map((r) => ({ ring: r, z: T.labelDepth, zone: ZONE.LABEL })) });
    const f = run.path.at(g.s), c = Math.cos(f.th), s = Math.sin(f.th);
    const z0 = run.zc(g.s - g.thick / 2 - 0.5) + 0.05; // shoulders rest on the uphill edge of the sill
    // plate x → across (left), plate y → up, plate z → along the run
    const place = [-s, 0, c, f.x - c * g.thick / 2, c, 0, s, f.y - s * g.thick / 2, 0, 1, 0, z0];
    return { mesh, place };
  }

  // ---- kits -----------------------------------------------------------------
  const KITS = [
    {
      id: 'classic', letter: 'A', name: 'The Classic', difficulty: 'Beginner',
      tagline: 'A lifted start gate, a long straight and one sweeping U-turn into the catcher.',
      description: 'Six pieces that drop onto each other in order. The shortest route from an empty print bed to a marble rolling: no supports, no glue needed, and nothing taller than a coffee mug.',
    },
  ];

  function classicRun() {
    const T = TRACK, lead = 16, R = 60, arc = R * Math.PI / 2;
    const jStart = 110, jStraight = jStart + 150, jC1 = jStraight + lead + arc + lead, jC2 = jC1 + lead + arc + lead;
    const catS = jC2 + 60, cat = { s: catS, drop: 2.5, flare: 25, hold: 12, R: 22 };
    const end = catS + cat.flare + cat.hold + cat.R + T.wall;
    const slope = 0.07, zEnd = 10.5;
    return makeRun({
      segs: [{ len: jStraight + lead }, { r: R, deg: 90 }, { len: lead * 2 }, { r: R, deg: 90 }, { len: lead + (end - jC2) }],
      // a gentle pad behind the gate, then one steady grade down to the catcher, whose tray leans to its far end
      z: [[0, zEnd + slope * (catS - 46) + 0.05 * 46], [46, zEnd + slope * (catS - 46)], [catS, zEnd], [end, zEnd - 0.02 * (end - catS)]],
      joints: [0, jStart, jStraight, jC1, jC2, end],
      back: 3, gate: { s: 40, thick: 3, sill: 3 }, catcher: cat, seam: 26,
    });
  }

  function build(id, opts) {
    opts = opts || {};
    const tol = opts.tol === undefined ? 0.25 : opts.tol;
    const def = KITS.find((k) => k.id === id);
    if (!def) throw new Error('unknown kit ' + id);
    const kit = Object.assign({ marble: MARBLE_D, tol, parts: [], joints: [], runs: [] }, def);
    const addPart = (name, role, built, how) => {
      const n = kit.parts.length + 1;
      kit.parts.push({ n, name, role, mesh: built.mesh, place: built.place, how, file: `${String(n).padStart(2, '0')}_${name.toLowerCase().replace(/[^a-z0-9]+/g, '_')}.stl` });
      return kit.parts.length - 1;
    };
    if (id === 'classic') {
      const run = classicRun();
      kit.runs.push(run);
      const names = [
        ['Start tower', 'start', 'Stand the start tower at one end of a clear table. Its peg points downhill.'],
        ['Long straight', 'track', 'Lower the long straight over the start tower\'s peg until it sits flat.'],
        ['First bend', 'track', 'Lower the first bend over the straight\'s peg. The tall wall goes on the outside of the turn.'],
        ['Second bend', 'track', 'Lower the second bend over the first: the track now heads back the way it came.'],
        ['Finish and catcher', 'catcher', 'Lower the finish over the last peg. Marbles end up in its round tray.'],
      ];
      names.forEach(([name, role, how], i) => {
        const pi = addPart(name, role, buildRunPiece(run, i, { tol, number: i + 1, name }), how);
        if (i > 0) kit.joints.push({ a: pi - 1, b: pi, s: run.joints[i], run: 0 });
      });
      addPart('Start gate', 'gate', buildGate(run, tol, 6), 'Drop the gate into the slot across the start tower. Line marbles up behind it, then lift it out to race.');
      const g = run.gate, f = run.path.at(g.s - g.thick / 2 - MARBLE_D / 2 - 0.5);
      kit.start = [f.x, f.y, run.zc(g.s - 10) + MARBLE_D / 2 + 0.3];
      const cc = run.path.at(run.catcher.s + run.catcher.flare + run.catcher.hold);
      kit.finish = { x: cc.x, y: cc.y, r: run.catcher.R + run.catcher.hold };
    }
    kit.steps = kit.parts.map((p, i) => ({ part: i, text: p.how }));
    return kit;
  }

  // The parts where they stand when assembled.
  function placed(kit) {
    return kit.parts.map((p) => KM.transform(p.mesh, p.place));
  }

  // ---- printer fit test -----------------------------------------------------
  // A bar with four joint pockets, each a little looser than the last, and a
  // key carrying the kit's peg. Whichever pocket the key drops into snugly is
  // the fit to choose before printing a kit.
  function toleranceTest() {
    const T = TRACK, pitch = 24, depth = 17, H = T.pegH + T.roofGap + 3.2;
    const n = TOLERANCES.length, L = pitch * n;
    const pocketsOut = [];
    const front = [];
    const labels = [];
    TOLERANCES.forEach((tl, i) => {
      const cx = pitch * (i + 0.5);
      // peg enters along +y from the front edge: (u, t) → (cx − t, u − butt)
      const ring = pocketOutline(T, tl.mm).map(([u, t]) => [cx - t, u - T.butt]);
      const mouth = ring.filter((p) => Math.abs(p[1]) < 1e-9).map((p) => p[0]).sort((p, q) => p - q);
      front.push([mouth[0], 0], [mouth[1], 0]);
      pocketsOut.push({ ring, z: T.pegH + T.roofGap, zone: ZONE.PEG });
      labels.push(...KM.textRings(String(Math.round(tl.mm * 100)), { h: 4.6, x: cx, y: depth - 4.2 }));
    });
    const outline = [[0, 0], ...front, [L, 0], [L, depth], [0, depth]];
    const bar = KM.buildSolid({ name: 'fit bar', top: KM.flatTop(outline, labels, H, H - 0.6, ZONE.WALL), pockets: pocketsOut });
    // the key: a grip block with the peg on its front
    const kw = 20, kd = 13;
    const peg = [[T.pegA0, 0], [T.pegA1, T.pegL1], [T.pegA1 - 1, T.pegL], [-T.pegA1 + 1, T.pegL], [-T.pegA1, T.pegL1], [-T.pegA0, 0]];
    const body = [[-kw / 2, -kd], [kw / 2, -kd], [kw / 2, 0], [T.pegA0, 0], [-T.pegA0, 0], [-kw / 2, 0]];
    const top = KM.flatTop(body, [], H, 0, ZONE.WALL).concat(KM.flatTop(peg, [], T.pegH, 0, ZONE.PEG));
    const key = KM.buildSolid({ name: 'fit key', top });
    return {
      parts: [
        { name: 'Fit bar', mesh: bar, place: KM.matIdentity() },
        { name: 'Fit key', mesh: key, place: KM.matYaw(0, L / 2, -8, 0) },
      ],
    };
  }
  // Several parts laid out as they are placed → one mesh (one STL, several bodies).
  function merge(meshes) {
    let nv = 0, nt = 0;
    for (const m of meshes) { nv += m.pos.length; nt += m.idx.length; }
    const pos = new Float64Array(nv), idx = new Uint32Array(nt), zone = new Uint8Array(nt / 3), band = new Uint16Array(nt / 3);
    let vo = 0, to = 0;
    for (const m of meshes) {
      pos.set(m.pos, vo);
      for (let i = 0; i < m.idx.length; i++) idx[to + i] = m.idx[i] + vo / 3;
      zone.set(m.zone, to / 3); band.set(m.band, to / 3);
      vo += m.pos.length; to += m.idx.length;
    }
    return { pos, idx, zone, band };
  }

  // ---- figures --------------------------------------------------------------
  // What the estimates assume. A slicer's own figure replaces these the moment
  // the files are sliced; they are here to size the job, not to promise it.
  const ASSUME = {
    material: 'PLA', density: 1.24,          // g/cm³
    nozzle: 0.4, layer: 0.2,
    shell: 0.85,                             // mm of solid skin: two 0.42 mm walls, four 0.2 mm top/bottom layers
    infill: 0.10,                            // sparse infill fraction
    flowFast: 11, flowSlow: 4.5,             // mm³/s averaged over a whole print: a fast enclosed printer … a bed-slinger at stock speeds
  };
  function estimatePart(mesh, a) {
    a = a || ASSUME;
    const m = KM.measure(mesh);
    const shell = Math.min(m.volume, m.area * a.shell);
    const plastic = shell + a.infill * (m.volume - shell);
    return { volume: m.volume, area: m.area, plastic, grams: plastic / 1000 * a.density, hoursFast: plastic / a.flowFast / 3600, hoursSlow: plastic / a.flowSlow / 3600 };
  }
  function info(kit) {
    const per = kit.parts.map((p) => Object.assign({ size: KM.bounds(p.mesh).size }, estimatePart(p.mesh)));
    const all = placed(kit);
    const mn = [Infinity, Infinity, Infinity], mx = [-Infinity, -Infinity, -Infinity];
    for (const m of all) { const b = KM.bounds(m); for (let k = 0; k < 3; k++) { mn[k] = Math.min(mn[k], b.mn[k]); mx[k] = Math.max(mx[k], b.mx[k]); } }
    let largest = per[0].size;
    for (const p of per) if (Math.max(p.size[0], p.size[1]) > Math.max(largest[0], largest[1])) largest = p.size;
    const sum = (k) => per.reduce((s, p) => s + p[k], 0);
    const needBed = Math.max(...per.map((p) => Math.max(p.size[0], p.size[1])));
    return {
      pieces: kit.parts.length, marble: kit.marble, difficulty: kit.difficulty,
      assembled: [mx[0] - mn[0], mx[1] - mn[1], mx[2] - mn[2]], largest,
      tallest: Math.max(...per.map((p) => p.size[2])),
      bed: needBed <= 170 ? 180 : needBed <= 210 ? 220 : 256,
      grams: sum('grams'), hoursFast: sum('hoursFast'), hoursSlow: sum('hoursSlow'), per,
    };
  }

  // ---- checks ---------------------------------------------------------------
  // Everything computed here is computed from the finished meshes.
  function check(kit, opts) {
    opts = opts || {};
    const T = TRACK;
    const report = { ok: true, parts: [], joints: [], track: [], runs: [], issues: [] };
    const fail = (msg) => { report.ok = false; report.issues.push(msg); };
    const trees = [];
    const world = placed(kit);
    kit.parts.forEach((p, i) => {
      const r = KC.checkPart(p.mesh, { bed: BED, minWall: 1.6, maxBridge: 14, selfIntersect: opts.selfIntersect });
      report.parts.push({ n: p.n, name: p.name, ok: r.ok, issues: r.issues, stats: r.stats });
      for (const m of r.issues) fail(`part ${p.n} (${p.name}): ${m}`);
      trees.push(KC.buildTree(world[i]));
    });
    // joints: nothing overlaps, the end faces stand 0.2 mm apart, and the peg has the chosen clearance all round
    for (const j of kit.joints) {
      const f = KC.fit(world[j.a], trees[j.a], world[j.b], trees[j.b], 2);
      const A = world[j.a];
      let peg = Infinity;
      for (let t = 0; t < A.zone.length; t++) {
        if (A.zone[t] !== ZONE.PEG) continue;
        for (let k = 0; k < 3; k++) {
          const i = A.idx[t * 3 + k] * 3;
          const d = KC.distanceTo(trees[j.b], A.pos[i], A.pos[i + 1], A.pos[i + 2], 2);
          if (d < peg) peg = d;
        }
      }
      const jr = { a: kit.parts[j.a].n, b: kit.parts[j.b].n, gap: f.gap, overlap: f.overlap, peg, want: kit.tol };
      report.joints.push(jr);
      if (f.overlap) fail(`joint ${jr.a}→${jr.b}: parts overlap at ${f.overlap} sampled points`);
      if (f.gap < Math.min(kit.tol, 2 * T.butt) - 0.03) fail(`joint ${jr.a}→${jr.b}: parts come within ${f.gap.toFixed(3)} mm`);
      if (Math.abs(peg - kit.tol) > 0.03) fail(`joint ${jr.a}→${jr.b}: peg clearance ${peg.toFixed(3)} mm (chosen fit: ${kit.tol} mm)`);
    }
    // the gate must stand clear in its slot
    kit.parts.forEach((p, i) => {
      if (p.role !== 'gate') return;
      for (let k = 0; k < kit.parts.length; k++) {
        if (k === i) continue;
        const f = KC.fit(world[i], trees[i], world[k], trees[k], 1.5);
        if (f.overlap) fail(`gate overlaps part ${kit.parts[k].n}`);
      }
    });
    // the channel, measured along each run's centre line on the assembled parts
    const trackTrees = trees.filter((_, i) => kit.parts[i].role !== 'gate');
    const castAll = (o, d, tMax) => {
      let best = Infinity;
      for (const tr of trackTrees) { const h = KC.rayCast(tr, o, d, 1e-6, tMax); if (h.t < best) best = h.t; }
      return best;
    };
    kit.runs.forEach((run, ri) => {
      const from = (run.back || 0) + 1, to = run.catcher ? run.catcher.s + run.catcher.flare + run.catcher.hold : run.path.length - 1; // to the middle of the tray
      const tr = { run: ri, minWidth: Infinity, minWall: Infinity, maxStepUp: 0, minHeadroom: Infinity, minGrade: Infinity, gaps: 0, holes: 0, length: to - from };
      let prevZ = null;
      const zs = [];
      for (let s = from; s <= to; s += 0.5) {
        if (run.joints.some((j) => Math.abs(s - j) < T.butt + 0.05)) { tr.gaps++; zs.push(null); continue; } // the 0.2 mm line between two pieces
        const f = run.path.at(s), up = run.zc(s) + T.wallH - 1;
        let d = castAll([f.x, f.y, up], [0, 0, -1], 60);
        if (!isFinite(d)) { tr.holes++; zs.push(null); continue; }
        const z = up - d;
        zs.push(z);
        if (prevZ !== null && z - prevZ > tr.maxStepUp) tr.maxStepUp = z - prevZ;
        prevZ = z;
        // sideways at the marble's widest point, and straight up from its top
        const cz = z + MARBLE_D / 2, nx = -Math.sin(f.th), ny = Math.cos(f.th);
        const l = castAll([f.x, f.y, cz], [nx, ny, 0], 60), r = castAll([f.x, f.y, cz], [-nx, -ny, 0], 60);
        const atGate = run.gate && Math.abs(s - run.gate.s) < run.gate.thick; // the gate's slot: low sills, 3–4 mm long
        if (isFinite(l) && isFinite(r)) { if (l + r < tr.minWidth) tr.minWidth = l + r; } else if (!atGate) tr.minWall = 0;
        const head = castAll([f.x, f.y, cz], [0, 0, 1], 80);
        if (head - MARBLE_D / 2 < tr.minHeadroom) tr.minHeadroom = head - MARBLE_D / 2;
      }
      // grade over 20 mm windows, on the running part of the track (between the gate and the catcher)
      const g0 = Math.round(((run.gate ? run.gate.s + 8 : from) - from) / 0.5), g1 = Math.round(((run.catcher ? run.catcher.s : to) - from) / 0.5);
      for (let i = g0; i + 40 <= g1; i += 4) {
        if (zs[i] === null || zs[i + 40] === null) continue;
        const grade = (zs[i] - zs[i + 40]) / 20;
        if (grade < tr.minGrade) tr.minGrade = grade;
      }
      report.track.push(tr);
      if (tr.minWidth < 20 - 1e-6) fail(`run ${ri + 1}: channel narrows to ${tr.minWidth.toFixed(2)} mm (want ≥ 20 mm for a ${MARBLE_D} mm marble)`);
      if (tr.minWall === 0) fail(`run ${ri + 1}: a stretch of channel has no side wall at marble height`);
      if (tr.maxStepUp > 0.05) fail(`run ${ri + 1}: the floor steps up ${tr.maxStepUp.toFixed(3)} mm along the way`);
      if (tr.minHeadroom < 2) fail(`run ${ri + 1}: only ${tr.minHeadroom.toFixed(1)} mm above the marble at one point`);
      if (tr.minGrade < 0.03) fail(`run ${ri + 1}: grade falls to ${(tr.minGrade * 100).toFixed(1)}% (want ≥ 3%)`);
      if (tr.holes) fail(`run ${ri + 1}: ${tr.holes} samples found no floor under the centre line`);
    });
    // the test course: a marble released from behind the gate, under a spread of conditions
    if (opts.roll !== false) {
      const variants = opts.variants || ROLL_VARIANTS;
      for (const v of variants) {
        const r = roll(kit, v, trackTrees);
        report.runs.push({ name: v.name, result: r.result, time: r.time, maxSpeed: r.maxSpeed, airTime: r.airTime });
        if (r.result !== 'finished') fail(`marble run "${v.name}": ${r.result} after ${r.time.toFixed(1)} s at (${r.end.map((x) => x.toFixed(0)).join(', ')})`);
      }
    }
    return report;
  }
  // The same release under different assumptions about the marble and the plastic.
  const ROLL_VARIANTS = [
    { name: 'nominal', mu: 0.3, restitution: 0.35, rollRes: 0.008, dy: 0 },
    { name: 'slick and bouncy', mu: 0.15, restitution: 0.6, rollRes: 0.003, dy: 1.5 },
    { name: 'rough layer lines', mu: 0.45, restitution: 0.2, rollRes: 0.025, dy: -1.5 },
    { name: 'off-centre start', mu: 0.3, restitution: 0.35, rollRes: 0.008, dy: 2.2 },
    { name: 'pushed off', mu: 0.3, restitution: 0.35, rollRes: 0.008, dy: 0, push: 250 },
  ];
  function roll(kit, v, trees) {
    v = v || ROLL_VARIANTS[0];
    if (!trees) trees = placed(kit).filter((_, i) => kit.parts[i].role !== 'gate').map((m) => KC.buildTree(m));
    const run = kit.runs[0];
    const f = run.path.at(run.gate.s - 12);
    const start = [kit.start[0] - Math.sin(f.th) * (v.dy || 0), kit.start[1] + Math.cos(f.th) * (v.dy || 0), kit.start[2]];
    const vel = v.push ? [Math.cos(f.th) * v.push, Math.sin(f.th) * v.push, 0] : [0, 0, 0];
    const fin = kit.finish;
    return KC.rollMarble({ trees }, { r: kit.marble / 2, start, vel }, {
      mu: v.mu, restitution: v.restitution, rollRes: v.rollRes, tMax: v.tMax || 40, dt: v.dt,
      done: (x) => Math.hypot(x[0] - fin.x, x[1] - fin.y) < fin.r,
    });
  }

  return { TRACK, TOLERANCES, BED, ASSUME, MARBLE_D, KITS, build, placed, toleranceTest, merge, info, estimatePart, check, roll, ROLL_VARIANTS, makePath, makeRun };
});
