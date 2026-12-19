// Art Mode — the cinematic camera (see art-director.js for the shot rules).
//
// A classic script loaded by marble_run.html before the game's own script: it
// shares the game's globals (scene, renderer, marbles, pathCells, …) and
// touches them only from inside functions the game calls each frame. It
// reads the race and never writes to it: no physics, no seeded random
// stream, no timing. With Art Mode off, nothing here runs.
//
// The normal views use an orthographic camera. Art Mode has its own long-lens
// perspective camera, so it can stand at the foot of a tower and look up, or
// travel beside a marble with a shallow depth of field. Every shot is built
// from the course on the table: the track's sampled centre line, the height
// of the columns under it, the runs of corners, the gate, the finish, the
// podium. Before a close shot is used its sight lines are tested against a
// box for every piece of the course, and a shot whose view is blocked is
// replaced rather than faded through.

const ART = {
  on: false,
  // The between-race interlude: the same camera, borrowed by the normal page
  // while no race is on. The visitor's own sound and lens-blur switches stay
  // in charge, and a drag, a zoom or a camera key takes the camera back.
  interlude: false,
  opts: Object.assign({}, ArtDirector.DEFAULTS),
  cam: null,            // the perspective camera (made on first use)
  dir: null,            // ArtDirector.Director
  shot: null, t: 0, n: 0,
  phase: 'idle',
  lock: null,           // preview tool: hold one shot type
  speed: 1,             // preview tool: camera clock multiplier
  seed: null,           // preview tool: fixed programme
  startAt: 0,           // performance.now() of the next gate-open, when the host knows it
  // The course, as the camera knows it.
  bx: [], grid: new Map(), world: new THREE.Box3(), course: null,
  // Lens.
  focus: new THREE.Vector3(), focusSet: false, dof: 0.3,
  // Cross-dissolve.
  hold: null, holdUntil: 0, holdFade: 0,
  // What to put back on the way out.
  saved: null, resumeMode: 'overview', resumeSplit: false,
  // Running estimates.
  rate: 0.012, lastLead: -1, aspect: 0,
  scale: 1, ft: 16, ftN: 0, scaleAt: 0,
  shadowAt: new THREE.Vector3(), shadowR: 0,
  // For the preview tool and the tests.
  stats: { shots: 0, cuts: 0, rejected: 0, blockedCuts: 0, fallbacks: 0, byType: {} },
  last: null,
};
const ART_GRID = 8;          // world units per cell of the sight-line index
const ART_UP = new THREE.Vector3(0, 1, 0);
const _aP = new THREE.Vector3(), _aL = new THREE.Vector3(), _aA = new THREE.Vector3(), _aB = new THREE.Vector3(), _aC = new THREE.Vector3(), _aD = new THREE.Vector3();
const _aM = new THREE.Matrix4(), _aQ = new THREE.Quaternion();
const _aWant = { pos: new THREE.Vector3(), look: new THREE.Vector3(), up: new THREE.Vector3(0, 1, 0), fov: 24, focus: new THREE.Vector3(), dof: 0.3, rot: 1 };
const DEG = Math.PI / 180;
const _aClamp = (x, a, b) => Math.max(a, Math.min(b, x));
const _aLerp = (a, b, u) => a + (b - a) * u;
const _aSmooth = (u) => { u = _aClamp(u, 0, 1); return u * u * (3 - 2 * u); };
// Mostly linear, slightly eased: a shot drifts through its cut points rather
// than starting and stopping at them.
const _aEase = (u) => { u = _aClamp(u, 0, 1); return u + (_aSmooth(u) - u) * 0.35; };
const _aK = (rate, dt) => 1 - Math.exp(-rate * dt);

// ---- the course as boxes ----------------------------------------------------
// Called by the build for every object it places (see FRAMING SHOT).
function artBoxesBegin() {
  ART.bx.length = 0;
  ART.grid.clear();
  ART.world.makeEmpty();
  ART.course = null;
  ART.tracked = false;
}
function artBoxAdd(b, o) {
  const u = (o && o.userData) || {};
  if (!o || u.isBase || u.isMarble) return;
  ART.world.union(b);
  // The track pieces themselves are tilted and hollow; one upright box each
  // would call half of every ramp solid. They are boxed along the centre
  // line instead (_artTrackBoxes). The cubes under them are kept as they are.
  if (u.cellIdx !== undefined && !u.introBelow) return;
  ART.bx.push(b.min.x, b.min.y, b.min.z, b.max.x, b.max.y, b.max.z);
}
// The channel as a chain of short boxes: floor, walls and the tile under them.
function _artTrackBoxes() {
  const N = sampledPoints.length, half = CONFIG.trackWidth / 2 + 0.3;
  for (let i = 0; i + 4 < N; i += 4) {
    const a = sampledPoints[i], b = sampledPoints[i + 4];
    ART.bx.push(Math.min(a.x, b.x) - half, Math.min(a.y, b.y) - 0.6, Math.min(a.z, b.z) - half, Math.max(a.x, b.x) + half, Math.max(a.y, b.y) + CONFIG.wallHeight + 0.05, Math.max(a.z, b.z) + half);
  }
}
function _artIndex() {
  const B = ART.bx, G = ART.grid;
  G.clear();
  if (ART.world.isEmpty()) return;
  const wx = ART.world.max.x - ART.world.min.x, wz = ART.world.max.z - ART.world.min.z;
  for (let i = 0; i < B.length; i += 6) {
    // Something spanning most of the course is scenery, not an obstacle.
    if (B[i + 3] - B[i] > wx * 0.6 && B[i + 5] - B[i + 2] > wz * 0.6) continue;
    const x0 = Math.floor(B[i] / ART_GRID), x1 = Math.floor(B[i + 3] / ART_GRID);
    const z0 = Math.floor(B[i + 2] / ART_GRID), z1 = Math.floor(B[i + 5] / ART_GRID);
    for (let x = x0; x <= x1; x++) for (let z = z0; z <= z1; z++) {
      const k = (x + 2048) * 4096 + (z + 2048);
      let l = G.get(k);
      if (!l) G.set(k, (l = []));
      l.push(i);
    }
  }
}
// Is the straight line from a to b cut by a piece of the course? A piece that
// contains b itself is not counted (the subject sits in its own channel).
function artBlocked(ax, ay, az, bx, by, bz, pad) {
  const B = ART.bx, G = ART.grid;
  pad = pad || 0;
  const dx = bx - ax, dy = by - ay, dz = bz - az;
  const gx0 = Math.floor((Math.min(ax, bx) - pad) / ART_GRID), gx1 = Math.floor((Math.max(ax, bx) + pad) / ART_GRID);
  const gz0 = Math.floor((Math.min(az, bz) - pad) / ART_GRID), gz1 = Math.floor((Math.max(az, bz) + pad) / ART_GRID);
  if ((gx1 - gx0 + 1) * (gz1 - gz0 + 1) > 4000) return false; // a view from far outside: not a sight line worth testing
  for (let gx = gx0; gx <= gx1; gx++) for (let gz = gz0; gz <= gz1; gz++) {
    const l = G.get((gx + 2048) * 4096 + (gz + 2048));
    if (!l) continue;
    for (let n = 0; n < l.length; n++) {
      const i = l[n];
      const x0 = B[i] - pad, y0 = B[i + 1] - pad, z0 = B[i + 2] - pad, x1 = B[i + 3] + pad, y1 = B[i + 4] + pad, z1 = B[i + 5] + pad;
      if (bx > x0 && bx < x1 && by > y0 && by < y1 && bz > z0 && bz < z1) continue;
      let t0 = 0, t1 = 1, u, v, w;
      if (Math.abs(dx) < 1e-9) { if (ax < x0 || ax > x1) continue; }
      else { u = (x0 - ax) / dx; v = (x1 - ax) / dx; if (u > v) { w = u; u = v; v = w; } if (u > t0) t0 = u; if (v < t1) t1 = v; if (t0 > t1) continue; }
      if (Math.abs(dy) < 1e-9) { if (ay < y0 || ay > y1) continue; }
      else { u = (y0 - ay) / dy; v = (y1 - ay) / dy; if (u > v) { w = u; u = v; v = w; } if (u > t0) t0 = u; if (v < t1) t1 = v; if (t0 > t1) continue; }
      if (Math.abs(dz) < 1e-9) { if (az < z0 || az > z1) continue; }
      else { u = (z0 - az) / dz; v = (z1 - az) / dz; if (u > v) { w = u; u = v; v = w; } if (u > t0) t0 = u; if (v < t1) t1 = v; if (t0 > t1) continue; }
      return true;
    }
  }
  return false;
}
// Would a camera here be inside (or scraping) a piece of the course?
function artInside(x, y, z, pad) {
  const B = ART.bx;
  const gx0 = Math.floor((x - pad) / ART_GRID), gx1 = Math.floor((x + pad) / ART_GRID);
  const gz0 = Math.floor((z - pad) / ART_GRID), gz1 = Math.floor((z + pad) / ART_GRID);
  for (let gx = gx0; gx <= gx1; gx++) for (let gz = gz0; gz <= gz1; gz++) {
    const l = ART.grid.get((gx + 2048) * 4096 + (gz + 2048));
    if (!l) continue;
    for (let n = 0; n < l.length; n++) {
      const i = l[n];
      if (x > B[i] - pad && x < B[i + 3] + pad && y > B[i + 1] - pad && y < B[i + 4] + pad && z > B[i + 2] - pad && z < B[i + 5] + pad) return true;
    }
  }
  return false;
}
// A sight line from a camera position to a marble (or a point on the track):
// aimed at its upper half. The stretch of channel it sits in is not counted;
// every other piece of the course, the next stretch of wall included, is.
function artSees(p, q) {
  return !artBlocked(p.x, p.y, p.z, q.x, q.y + 0.3, q.z, 0.05);
}

// ---- reading the course -------------------------------------------------------
function _artTrackAt(t, out) {
  const n = sampledPoints.length - 1;
  const f = _aClamp(t, 0, 1) * n, i = Math.min(n - 1, Math.floor(f)), u = f - i;
  return out.copy(sampledPoints[i]).lerp(sampledPoints[i + 1], u);
}
function _artTanAt(t, out) {
  const n = sampledTangents.length - 1;
  return out.copy(sampledTangents[_aClamp(Math.round(t * n), 0, n)]);
}
// Everything the shots need to know about this course, worked out once.
function artAnalyse() {
  if (!curve || !sampledPoints.length || !pathCells.length || ART.world.isEmpty()) { ART.course = null; return null; }
  if (!ART.tracked) { _artTrackBoxes(); ART.tracked = true; }
  _artIndex();
  const cs = CONFIG.cellSize;
  const tableY = _tableBounds ? _tableBounds.topY : ART.world.min.y;
  const C = { tableY, cells: [], spirals: [], details: [], hull: [], key: SEEDS.track + ':' + SEEDS.gen };
  // The silhouette: the track, and the foot of the column under each point.
  const N = sampledPoints.length;
  let top = -Infinity;
  for (let i = 0; i < N; i += 24) {
    const p = sampledPoints[i];
    C.hull.push([p.x, p.y + 1.2, p.z], [p.x, tableY, p.z]);
    if (p.y > top) top = p.y;
  }
  C.topY = top + 1.2;
  C.center = new THREE.Vector3((ART.world.min.x + ART.world.max.x) / 2, (tableY + C.topY) / 2, (ART.world.min.z + ART.world.max.z) / 2);
  C.sizeX = ART.world.max.x - ART.world.min.x;
  C.sizeZ = ART.world.max.z - ART.world.min.z;
  C.height = C.topY - tableY;
  C.radius = Math.hypot(C.sizeX, C.sizeZ) / 2;
  // Where each cell sits along the track (0–1).
  let from = 0;
  for (let ci = 0; ci < pathCells.length; ci++) {
    const c = pathCells[ci];
    const x = c.gx * cs, z = c.gz * cs, y = (c.entryY + c.exitY) / 2;
    let best = from, bd = Infinity;
    const to = Math.min(N - 1, from + 260);
    for (let i = from; i <= to; i++) {
      const p = sampledPoints[i];
      const d = (p.x - x) * (p.x - x) + (p.z - z) * (p.z - z) + (p.y - y) * (p.y - y) * 4;
      if (d < bd) { bd = d; best = i; }
    }
    from = best;
    C.cells.push({ i: ci, x, y, z, t: best / (N - 1), type: c.type, turn: c.type === 'corner' ? ((c.outDir - c.inDir + 4) % 4 === 1 ? 1 : -1) : 0 });
  }
  // Runs of corners turning the same way: the hairpins and helixes of the course.
  let run = [];
  const flush = () => {
    const corners = run.filter((c) => c.turn);
    if (corners.length >= 2) { // two corners the same way are a hairpin; four, a full loop
      let sx = 0, sz = 0, y0 = Infinity, y1 = -Infinity;
      for (const c of run) { sx += c.x; sz += c.z; y0 = Math.min(y0, c.y); y1 = Math.max(y1, c.y); }
      const cx = sx / run.length, cz = sz / run.length;
      let r = 0;
      for (const c of run) r = Math.max(r, Math.hypot(c.x - cx, c.z - cz));
      // A helix stays near its axis; a run that wanders off is a staircase.
      if (r <= cs * 2.4) C.spirals.push({ x: cx, z: cz, y0, y1, r: r + cs * 0.5, t0: run[0].t, t1: run[run.length - 1].t, turns: corners.length / 4 });
    }
    run = [];
  };
  let dirn = 0, gap = 0;
  for (const c of C.cells) {
    if (c.turn) {
      if (dirn && c.turn !== dirn) flush();
      dirn = c.turn; gap = 0; run.push(c);
    } else if (run.length && gap < 1 && (c.type === 'ramp' || c.type === 'straight' || c.type === 'stepRamp')) { gap++; run.push(c); }
    else { flush(); dirn = 0; gap = 0; }
  }
  flush();
  // Things worth a close look.
  const add = (kind, x, y, z, r, t) => C.details.push({ kind, p: new THREE.Vector3(x, y, z), r, t: t == null ? null : t });
  for (const f of allFans) add('fan', f.centerX, f.centerY + 0.4, f.centerZ, 2.0, C.cells[f.cell.index] ? C.cells[f.cell.index].t : null);
  for (let ci = 0; ci < pathCells.length; ci++) {
    const c = pathCells[ci], k = C.cells[ci];
    if (c.pegs && c.pegs.length) add('pegs', k.x, k.y + 0.4, k.z, 2.3, k.t);
    else if (c.wallShape && c.wallShape !== 'startFlare') add('shape', k.x, k.y + 0.4, k.z, 2.3, k.t);
    else if (c.type === 'split' && c.splitPart === 1) add('split', k.x, k.y + 0.4, k.z, 3.0, k.t);
  }
  // A handful of plain corners and ramps too: painted edges, grain, shadow.
  for (let ci = 6; ci < C.cells.length - 4; ci += 9) {
    const k = C.cells[ci];
    add(k.turn ? 'corner' : 'track', k.x, k.y + 0.4, k.z, 2.4, k.t);
  }
  for (const f of allFlags) {
    if (!f.mesh) continue;
    f.mesh.getWorldPosition(_aA);
    add('flag', _aA.x, _aA.y, _aA.z, 1.8, null);
  }
  C.gate = _artTrackAt(GATE_T, new THREE.Vector3());
  C.gateFwd = _artTanAt(GATE_T + 0.004, new THREE.Vector3());
  C.finish = _artTrackAt(0.997, new THREE.Vector3());
  ART.course = C;
  return C;
}

// ---- small geometry helpers -----------------------------------------------------
function _artSph(az, el, d, out) {
  return out.set(Math.cos(el) * Math.sin(az) * d, Math.sin(el) * d, Math.cos(el) * Math.cos(az) * d);
}
function _artAspect() { return Math.max(0.2, window.innerWidth / Math.max(1, window.innerHeight)); }
// The distance from which a set of points fills `fill` of the frame, seen
// from direction (az, el) with vertical field of view fovDeg.
function _artFit(pts, target, az, el, fovDeg, fill) {
  const fwd = _artSph(az, el, -1, _aA);
  const right = _aB.crossVectors(fwd, ART_UP).normalize();
  const up = _aC.crossVectors(right, fwd);
  const tanV = Math.tan(fovDeg * DEG / 2), tanH = tanV * _artAspect();
  const rel = [];
  for (const p of pts) rel.push([p[0] - target.x, p[1] - target.y, p[2] - target.z]);
  return ArtDirector.fitDistance(rel, [right.x, right.y, right.z], [up.x, up.y, up.z], [fwd.x, fwd.y, fwd.z], tanH, tanV, fill);
}
// A clear place to put a camera `dist` from `target`: tries directions around
// a preferred one and returns the first from which every point in `see` is
// visible, or the best partial view if `min` allows it.
const ART_AZ = [0, 24, -24, 48, -48, 78, -78, 115, -115, 150, -150, 180];
function _artFindView(target, dist, az0, els, see, min, out, pad) {
  const C = ART.course;
  let bestScore = -1, found = false;
  for (const el of els) for (const off of ART_AZ) {
    const az = az0 + off * DEG;
    _artSph(az, el * DEG, dist, _aP).add(target);
    if (_aP.y < C.tableY + 0.9) continue;
    if (artInside(_aP.x, _aP.y, _aP.z, pad || 0.8)) continue;
    let clear = 0;
    for (const q of see) if (artSees(_aP, q)) clear++;
    const score = clear / see.length - Math.abs(off) * 0.0004;
    if (score > bestScore) { bestScore = score; out.az = az; out.el = el * DEG; found = true; }
    if (clear === see.length) { out.clear = 1; return true; }
  }
  out.clear = Math.max(0, bestScore);
  return found && bestScore >= (min == null ? 1 : min);
}
function _artRacing() {
  const out = [];
  if (!STATE.raceStarted) return out;
  for (const m of marbles) if (!m.finished && !m.onPodium && m.mesh && m.mesh.visible) out.push(m);
  out.sort((a, b) => b.progress - a.progress);
  return out;
}
// Seconds until the leader reaches track position t (at the pace so far).
function _artEta(t, lead) { return (t - lead) / Math.max(0.002, ART.rate); }

// ---- the shots ----------------------------------------------------------------
// A shot is { type, dur, update(s, u, t, dt), [watch], [done] }: update fills
// _aWant with where the camera is, what it looks at, its lens and its focus.
// Builders return null when the course (or the moment) cannot offer the shot.
const ART_SHOTS = {
  // A — the whole structure, slowly orbited.
  establish(plan, rnd, comp) {
    const C = ART.course;
    const fov = 24 * comp.fov;
    const az0 = (camYaw + (rnd() - 0.5) * 300) * DEG;
    const el0 = (15 + rnd() * 12) * DEG;
    const sweep = (plan.long ? 46 + rnd() * 20 : 20 + rnd() * 16) * DEG * comp.orbit * (rnd() < 0.5 ? -1 : 1);
    const lift = (rnd() - 0.4) * 7 * DEG;
    let dist = 0;
    for (const u of [0, 0.5, 1]) dist = Math.max(dist, _artFit(C.hull, C.center, az0 + sweep * (u - 0.5), el0 + lift * (u - 0.5), fov, 0.86));
    return {
      update(s, u) {
        const e = _aEase(u);
        _artSph(az0 + sweep * (e - 0.5), el0 + lift * (e - 0.5), dist * (1 - 0.03 * e), _aWant.pos).add(C.center);
        _aWant.look.copy(C.center);
        _aWant.focus.copy(C.center);
        _aWant.fov = fov; _aWant.dof = 0.22; _aWant.rot = 1;
      },
    };
  },

  // H — three-quarter view with a slow push-in. At the finish: the podium.
  hero(plan, rnd, comp) {
    const C = ART.course;
    if (ART.phase === 'finish' && podiumGroup && podiumGroup.visible) return ART_SHOTS._podium(plan, rnd, comp, 'hero');
    const fov = 26 * comp.fov;
    const az = (camYaw + (rnd() - 0.5) * 26) * DEG;
    const el = (27 + rnd() * 7) * DEG;
    const dist = _artFit(C.hull, C.center, az, el, fov, 0.9);
    // Push in toward the upper middle of the build, where the start is.
    const aim = C.center.clone();
    aim.y += C.height * 0.08;
    const drift = (rnd() - 0.5) * 8 * DEG;
    return {
      update(s, u) {
        const e = _aEase(u);
        _artSph(az + drift * (e - 0.5), el - 3 * DEG * e, dist * _aLerp(1.04, 0.8, e), _aWant.pos).add(aim);
        _aWant.look.copy(aim);
        _aWant.focus.copy(aim);
        _aWant.fov = fov; _aWant.dof = 0.3; _aWant.rot = 1;
      },
    };
  },

  // The podium beside the finish line, as the first marbles are lifted onto it.
  _podium(plan, rnd, comp, as) {
    const C = ART.course;
    podiumGroup.updateMatrixWorld(true);
    const aim = new THREE.Vector3(0, PODIUM.aimY, 0).applyMatrix4(podiumGroup.matrixWorld);
    const front = new THREE.Vector3(0, 0, 1).transformDirection(podiumGroup.matrixWorld);
    const az0 = Math.atan2(front.x, front.z);
    const tight = as === 'detail';
    const fov = (tight ? 22 : 26) * comp.fov;
    const d0 = (tight ? 9 : 17) * comp.back, d1 = (tight ? 7.5 : 10) * comp.back;
    const v = {};
    const see = [aim.clone().setY(aim.y - 0.3)];
    if (!_artFindView(aim, d0, az0 + (rnd() - 0.5) * 50 * DEG, tight ? [11, 18, 26] : [17, 24, 32], see, 0, v)) return null;
    const sweep = (tight ? 14 : 22) * DEG * (rnd() < 0.5 ? -1 : 1);
    return {
      variant: 'podium',
      update(s, u) {
        const e = _aEase(u);
        _artSph(v.az + sweep * (e - 0.5), v.el, _aLerp(d0, d1, e), _aWant.pos).add(aim);
        _aWant.look.copy(aim);
        _aWant.focus.copy(aim);
        _aWant.fov = fov; _aWant.dof = tight ? 0.8 : 0.55; _aWant.rot = 1;
      },
    };
  },

  // C — from the foot of the structure, looking up, craning slowly.
  lowangle(plan, rnd, comp) {
    const C = ART.course;
    const fov = 36 * comp.fov;
    // Stand outside the footprint on a side where the build rises high.
    let best = null;
    const a0 = rnd() * Math.PI * 2;
    for (let k = 0; k < 10; k++) {
      const az = a0 + (k / 10) * Math.PI * 2;
      const dx = Math.sin(az), dz = Math.cos(az);
      let ext = 0, high = C.tableY;
      for (let i = 0; i < C.hull.length; i += 2) {
        const p = C.hull[i];
        const along = (p[0] - C.center.x) * dx + (p[2] - C.center.z) * dz;
        if (along > ext) ext = along;
      }
      // The tallest track within reach of this side.
      for (let i = 0; i < C.hull.length; i += 2) {
        const p = C.hull[i];
        const along = (p[0] - C.center.x) * dx + (p[2] - C.center.z) * dz;
        if (along > ext - 22 && p[1] > high) high = p[1];
      }
      const score = (high - C.tableY) / C.height + rnd() * 0.35;
      if (!best || score > best.score) best = { az, dx, dz, ext, high, score };
    }
    const rise = best.high - C.tableY;
    if (rise < 6) return null; // a flat course has nothing to look up at
    // Far enough back for the towers to rise through the frame, not fill it.
    const back = _aClamp(rise * 0.3, 10, 34) * (0.85 + rnd() * 0.3) * comp.back;
    const stand = best.ext + back;
    const y0 = C.tableY + 1.3 + rnd() * 1.4, y1 = y0 + _aClamp(rise * 0.1, 2.5, 9);
    const slide = back * (0.3 + rnd() * 0.25) * (rnd() < 0.5 ? -1 : 1);
    const base = new THREE.Vector3(C.center.x + best.dx * stand, 0, C.center.z + best.dz * stand);
    const side = new THREE.Vector3(best.dz, 0, -best.dx);
    // Look at the upper part of what stands in front, never steeper than ~42°.
    const aim = new THREE.Vector3(C.center.x + best.dx * (best.ext - 8), 0, C.center.z + best.dz * (best.ext - 8));
    const run = Math.hypot(aim.x - base.x, aim.z - base.z);
    aim.y = Math.min(C.tableY + rise * 0.62, y0 + run * 0.9);
    return {
      update(s, u) {
        const e = _aEase(u);
        _aWant.pos.copy(base).addScaledVector(side, slide * (e - 0.5));
        _aWant.pos.y = _aLerp(y0, y1, e);
        _aWant.look.copy(aim);
        _aWant.look.y = aim.y + (y1 - y0) * 0.5 * e;
        // Focus a third of the way up the nearest tower: the foreground stays crisp.
        _aWant.focus.copy(_aWant.pos).lerp(_aWant.look, 0.75);
        _aWant.fov = fov; _aWant.dof = 0.4; _aWant.rot = 1;
      },
    };
  },

  // D — from high above, nearly a plan view, drifting.
  overhead(plan, rnd, comp) {
    const C = ART.course;
    const fov = 13 * comp.fov;
    const racing = _artRacing();
    // The whole table, or the part of it the marbles are in.
    let cx = C.center.x, cz = C.center.z, R = Math.max(C.sizeX, C.sizeZ) / 2 + 4, y = C.center.y, follow = false;
    const long = Math.max(C.sizeX, C.sizeZ), short = Math.min(C.sizeX, C.sizeZ);
    if (racing.length && rnd() < 0.75) {
      follow = true;
      cx = 0; cz = 0; y = 0;
      for (const m of racing) { cx += m.pos.x; cz += m.pos.z; y += m.pos.y; }
      cx /= racing.length; cz /= racing.length; y /= racing.length;
      R = _aClamp(short * 0.3, 11, 20);
    } else if (rnd() < 0.5 && long > 50) {
      // One end of the table, centred on the track that is there.
      const sgn = rnd() < 0.5 ? -1 : 1, alongX = C.sizeX > C.sizeZ;
      let x0 = Infinity, x1 = -Infinity, z0 = Infinity, z1 = -Infinity, ys = 0, n = 0;
      for (let i = 0; i < C.hull.length; i += 2) {
        const p = C.hull[i];
        if (((alongX ? p[0] - C.center.x : p[2] - C.center.z) * sgn) < -long * 0.05) continue;
        x0 = Math.min(x0, p[0]); x1 = Math.max(x1, p[0]); z0 = Math.min(z0, p[2]); z1 = Math.max(z1, p[2]); ys += p[1]; n++;
      }
      if (n > 3) { cx = (x0 + x1) / 2; cz = (z0 + z1) / 2; y = ys / n; R = Math.max(x1 - x0, z1 - z0) / 2 + 5; }
    }
    const a = _artAspect();
    const tanV = Math.tan(fov * DEG / 2);
    const H = R / (tanV * Math.min(1, a)) / 0.9;
    // Line the long side of the course up with the long side of the frame.
    const rot0 = ((C.sizeX > C.sizeZ) === (a >= 1) ? 0 : 90) * DEG + (rnd() < 0.5 ? Math.PI : 0);
    const turn = (3 + rnd() * 5) * DEG * (rnd() < 0.5 ? -1 : 1);
    const lean = (5 + rnd() * 5) * DEG;
    const dx = (rnd() - 0.5) * R * 0.16, dz = (rnd() - 0.5) * R * 0.16;
    const at = new THREE.Vector3(cx, y, cz);
    return {
      update(s, u, t, dt) {
        const e = _aEase(u);
        if (follow) {
          const now = _artRacing();
          if (now.length) {
            let x = 0, z = 0, yy = 0;
            for (const m of now) { x += m.pos.x; z += m.pos.z; yy += m.pos.y; }
            _aA.set(x / now.length, yy / now.length, z / now.length);
            at.lerp(_aA, _aK(0.55, dt));
          }
        }
        const rot = rot0 + turn * (e - 0.5);
        // Screen-up is a direction on the table; the camera leans a few
        // degrees off vertical toward the bottom of the frame.
        _aWant.up.set(-Math.sin(rot), 0, -Math.cos(rot));
        _aWant.look.set(at.x + dx * (e - 0.5), at.y, at.z + dz * (e - 0.5));
        _aWant.pos.copy(_aWant.look).addScaledVector(_aWant.up, -Math.sin(lean) * H);
        _aWant.pos.y += Math.cos(lean) * H * (1 - 0.04 * e);
        _aWant.focus.copy(_aWant.look);
        _aWant.fov = fov; _aWant.dof = 0.3; _aWant.rot = 1;
      },
      upSet: true,
    };
  },

  // E — waiting beside the track for the marbles to come through.
  trackside(plan, rnd, comp) {
    const racing = _artRacing();
    if (!racing.length) return null;
    const lead = racing[0].progress;
    const fov = 28 * comp.fov;
    const P = new THREE.Vector3(), T = new THREE.Vector3(), R = new THREE.Vector3(), v = {};
    // A stretch the leader reaches in three to six seconds — a bend, a ramp or
    // a fork if one is coming, since that is where the passing is worth watching.
    const lo = lead + ART.rate * 3.2, hi = lead + ART.rate * 6.2;
    const spots = ART.course.cells.filter((c) => c.t >= lo && c.t <= hi && c.type !== 'straight');
    for (let k = 0; k < 8; k++) {
      const t0 = k < 5 && spots.length ? spots[Math.floor(rnd() * spots.length)].t : lo + rnd() * (hi - lo);
      if (t0 > 0.985) continue;
      _artTrackAt(t0, P); _artTanAt(t0, T);
      R.crossVectors(T, ART_UP).normalize();
      const before = _artTrackAt(t0 - ART.rate * 0.9, new THREE.Vector3()), after = _artTrackAt(t0 + ART.rate * 0.7, new THREE.Vector3());
      const side = rnd() < 0.5 ? 1 : -1;
      const az0 = Math.atan2(R.x * side + T.x * 0.55, R.z * side + T.z * 0.55); // beside the track, a little downstream
      // Far enough back to see the stretch of track, not just the marble.
      const dist = (8 + rnd() * 4.5) * comp.back;
      if (!_artFindView(P, dist, az0, [18, 26, 36, 46], [P, before, after], 1, v, 1.5)) { ART.stats.rejected++; continue; }
      const pos = _artSph(v.az, v.el, dist, new THREE.Vector3()).add(P);
      const rest = P.clone(); rest.y += 0.25;
      const look = before.clone(); look.y += 0.25;
      const window_ = ART.rate * 6;
      return {
        t0,
        update(s, u, t, dt) {
          // Follow whoever is closest to the camera as they pass; settle back
          // on the empty track once they have gone.
          let near = null, nd = 16 * 16;
          for (const m of marbles) {
            if (m.finished || m.onPodium || Math.abs(m.progress - t0) > window_) continue;
            const d = m.pos.distanceToSquared(pos);
            if (d < nd) { nd = d; near = m; }
          }
          look.lerp(near ? near.pos : rest, _aK(near ? 3.4 : 1.2, dt));
          _aWant.pos.copy(pos);
          _aWant.look.copy(look);
          _aWant.focus.copy(near ? near.pos : rest);
          _aWant.fov = fov; _aWant.dof = 0.5; _aWant.rot = 1;
        },
        // Over once the field has gone by.
        done(s, t) {
          if (t < 4.5) return false;
          for (const m of marbles) if (!m.finished && !m.onPodium && m.progress < t0 + ART.rate * 1.2 && m.progress > t0 - ART.rate * 9) return false;
          return true;
        },
      };
    }
    return null;
  },

  // B — travelling close beside a rolling marble.
  macro(plan, rnd, comp) {
    const racing = _artRacing();
    if (!racing.length) return null;
    // Usually the leader; sometimes whoever is in close company behind.
    let m = racing[0];
    if (racing.length > 1 && rnd() < 0.45) m = racing[1 + Math.floor(rnd() * Math.min(2, racing.length - 1))];
    if (m.progress > 0.965) return null; // about to finish: not worth a cut
    const fov = 27 * comp.fov;
    const styles = [
      { lat: 2.9, up: 1.85, back: -0.6 },   // alongside
      { lat: 1.5, up: 1.55, back: -4.2 },   // ahead of it, looking back
      { lat: 1.7, up: 2.1, back: 3.4 },     // over its shoulder
    ];
    const st = styles[Math.floor(rnd() * styles.length)];
    let side = rnd() < 0.5 ? 1 : -1;
    const lat = st.lat * comp.back * (0.9 + rnd() * 0.3), back = st.back * comp.back;
    let lift = 0;
    const anchor = m.pos.clone(), fwd = _artTanAt(m.progress, new THREE.Vector3()), pos = new THREE.Vector3(), look = m.pos.clone();
    const want = (out) => {
      _aB.crossVectors(fwd, ART_UP).normalize();
      return out.copy(anchor).addScaledVector(_aB, side * lat).addScaledVector(fwd, -back).setY(anchor.y + st.up * (0.9 + 0.2 * comp.back) + lift);
    };
    // Start on the side that can see it.
    want(pos);
    if (!artSees(pos, m.pos) || artInside(pos.x, pos.y, pos.z, 0.5)) {
      side = -side; want(pos);
      if (!artSees(pos, m.pos) || artInside(pos.x, pos.y, pos.z, 0.5)) {
        lift = 1.6; want(pos);
        if (!artSees(pos, m.pos) || artInside(pos.x, pos.y, pos.z, 0.5)) { ART.stats.rejected++; return null; }
      }
    }
    let blocked = 0, checkAt = 0, flipped = false, first = true;
    return {
      subject: m,
      update(s, u, t, dt) {
        // The marble's position is followed closely, the direction of travel
        // loosely: bounces stay in frame, corners swing through smoothly.
        if (m.pos.distanceToSquared(anchor) > 64) { anchor.copy(m.pos); first = true; } // lifted back onto the track
        anchor.lerp(m.pos, _aK(9, dt));
        _artTanAt(m.progress, _aA);
        fwd.lerp(_aA, _aK(2.1, dt)).normalize();
        want(_aP);
        const floor = ART.course.tableY + 0.8;
        if (_aP.y < floor) _aP.y = floor;
        if (first) { pos.copy(_aP); look.copy(m.pos); first = false; }
        pos.lerp(_aP, _aK(4.2, dt));
        _aD.copy(m.pos).addScaledVector(fwd, 0.5);
        look.lerp(_aD, _aK(8, dt));
        _aWant.pos.copy(pos);
        _aWant.look.copy(look);
        _aWant.focus.copy(m.pos);
        _aWant.fov = fov; _aWant.dof = 0.85; _aWant.rot = 0;
        // Keep the view open: swap sides once, then climb, then give up.
        if (t >= checkAt) {
          checkAt = t + 0.2;
          const bad = !artSees(pos, m.pos) || artInside(pos.x, pos.y, pos.z, 0.35);
          blocked = bad ? blocked + 0.2 : Math.max(0, blocked - 0.3);
          if (blocked > 0.7 && !flipped) {
            flipped = true;
            side = -side; want(_aP);
            if (!artSees(_aP, m.pos)) { side = -side; lift += 1.5; }
            blocked = 0.2;
          } else if (blocked > 1.3) { s.blocked = true; }
        }
      },
      done(s, t) { return m.finished || m.onPodium || s.blocked || (t > 3 && m.progress > 0.985); },
    };
  },

  // F — orbiting a helix of corners (or a paddle wheel) as the marbles wind down it.
  spiral(plan, rnd, comp) {
    const C = ART.course;
    const racing = _artRacing();
    const lead = racing.length ? racing[0].progress : -1;
    const pool = [];
    for (const sp of C.spirals) {
      // With marbles rolling, only a helix they are in or about to enter.
      const hot = lead >= 0 && lead > sp.t0 - ART.rate * 4 && racing[racing.length - 1].progress < sp.t1;
      if (lead >= 0 && !hot) continue;
      pool.push({ sp, w: hot ? 3 : 1 });
    }
    const fans = C.details.filter((d) => d.kind === 'fan' && (lead < 0 || (d.t != null && lead > d.t - ART.rate * 5 && lead < d.t + ART.rate * 2)));
    if (!pool.length && !fans.length) return null;
    const v = {};
    if (pool.length && (!fans.length || rnd() < 0.8)) {
      const sp = pool[Math.floor(rnd() * pool.length)].sp;
      const fov = 24 * comp.fov;
      const mid = new THREE.Vector3(sp.x, (sp.y0 + sp.y1) / 2 + 0.5, sp.z);
      const pts = [];
      for (let k = 0; k < 8; k++) {
        const a = (k / 8) * Math.PI * 2;
        pts.push([sp.x + Math.sin(a) * sp.r, sp.y0 - 0.5, sp.z + Math.cos(a) * sp.r], [sp.x + Math.sin(a) * sp.r, sp.y1 + 1.5, sp.z + Math.cos(a) * sp.r]);
      }
      const el0 = 30 + rnd() * 14;
      const az0 = rnd() * Math.PI * 2;
      const dist = Math.max(9, _artFit(pts, mid, az0, el0 * DEG, fov, 0.95)) * (0.9 + 0.1 * comp.back);
      const top = new THREE.Vector3(sp.x, sp.y1 + 0.4, sp.z), bot = new THREE.Vector3(sp.x, sp.y0 + 0.4, sp.z);
      if (!_artFindView(mid, dist, az0, [el0, el0 + 10, el0 + 20], [mid, top, bot], 0.6, v)) { ART.stats.rejected++; return null; }
      const sweep = (22 + rnd() * 16) * DEG * comp.orbit * (rnd() < 0.5 ? -1 : 1);
      const at = mid.clone(), foc = mid.clone();
      return {
        variant: 'helix',
        update(s, u, t, dt) {
          const e = _aEase(u);
          // Ride down the axis with whoever is inside.
          let n = 0, y = 0;
          _aA.set(0, 0, 0);
          for (const m of marbles) {
            if (m.finished || m.onPodium || !STATE.raceStarted || m.progress < sp.t0 - 0.004 || m.progress > sp.t1 + 0.004) continue;
            n++; y += m.pos.y; _aA.add(m.pos);
          }
          if (n) { _aB.set(sp.x, _aClamp(y / n, sp.y0, sp.y1) + 0.5, sp.z); at.lerp(_aB, _aK(1.1, dt)); foc.lerp(_aA.multiplyScalar(1 / n), _aK(3, dt)); }
          else foc.lerp(at, _aK(1.5, dt));
          _artSph(v.az + sweep * (e - 0.5), v.el, dist, _aWant.pos).add(at);
          _aWant.look.copy(at);
          _aWant.focus.copy(foc);
          _aWant.fov = fov; _aWant.dof = 0.55; _aWant.rot = 1;
        },
      };
    }
    const d = fans[Math.floor(rnd() * fans.length)];
    const fov = 24 * comp.fov, dist = 8.5 * comp.back;
    if (!_artFindView(d.p, dist, rnd() * Math.PI * 2, [26, 36, 48], [d.p], 1, v)) { ART.stats.rejected++; return null; }
    const sweep = (30 + rnd() * 20) * DEG * (rnd() < 0.5 ? -1 : 1);
    return {
      variant: 'wheel',
      update(s, u) {
        const e = _aEase(u);
        _artSph(v.az + sweep * (e - 0.5), v.el, dist, _aWant.pos).add(d.p);
        _aWant.look.copy(d.p);
        _aWant.focus.copy(d.p);
        _aWant.fov = fov; _aWant.dof = 0.8; _aWant.rot = 1;
      },
    };
  },

  // G — a close look at one small thing; a marble may pass through.
  detail(plan, rnd, comp) {
    const C = ART.course;
    if (ART.phase === 'finish' && podiumGroup && podiumGroup.visible) return ART_SHOTS._podium(plan, rnd, comp, 'detail');
    const racing = _artRacing();
    const lead = racing.length ? racing[0].progress : -1;
    const v = {};
    // Before the start: the marbles waiting at the gate, seen from down the track.
    if (!STATE.raceStarted && marbles.length && (ART.phase === 'countdown' || rnd() < 0.3)) {
      const aim = new THREE.Vector3();
      for (const m of marbles) aim.add(m.pos);
      aim.multiplyScalar(1 / marbles.length);
      // Down the channel and a little above its walls, so they frame the
      // marbles instead of hiding them.
      const az0 = Math.atan2(C.gateFwd.x, C.gateFwd.z) + (rnd() - 0.5) * 36 * DEG;
      const dist = (5.2 + rnd() * 1.6) * comp.back;
      if (_artFindView(aim, dist, az0, [21, 28, 36], [aim], 1, v)) {
        const slide = (0.5 + rnd() * 0.5) * (rnd() < 0.5 ? -1 : 1);
        const fov = 25 * comp.fov;
        const base = _artSph(v.az, v.el, dist, new THREE.Vector3()).add(aim);
        const right = new THREE.Vector3().subVectors(aim, base).cross(ART_UP).normalize();
        return {
          variant: 'gate',
          update(s, u) {
            const e = _aEase(u);
            _aWant.pos.copy(base).addScaledVector(right, slide * (e - 0.5)).lerp(aim, 0.05 * e);
            _aWant.look.copy(aim);
            _aWant.focus.copy(aim);
            _aWant.fov = fov; _aWant.dof = 0.82; _aWant.rot = 1;
          },
        };
      }
    }
    // Otherwise something on the course. With marbles rolling, something they
    // reach during the shot, so one rolls through the frame.
    const pool = [];
    for (const d of C.details) {
      if (d.kind === 'flag' && lead >= 0) continue;
      if (lead >= 0) {
        if (d.t == null) continue;
        const eta = _artEta(d.t, lead);
        if (eta < 1.8 || eta > plan.dur - 1.5) continue;
      }
      pool.push(d);
    }
    for (let k = 0; k < 6 && pool.length; k++) {
      const d = pool.splice(Math.floor(rnd() * pool.length), 1)[0];
      const fov = 25 * comp.fov;
      const dist = _aClamp(d.r / Math.tan(fov * DEG / 2) / 0.62, 7, 15) * (0.85 + 0.15 * comp.back);
      const see = [d.p.clone().setY(d.p.y - 0.3)];
      if (!_artFindView(d.p, dist, rnd() * Math.PI * 2, d.kind === 'flag' ? [6, 14, 22] : [16, 25, 35], see, 1, v, 1.4)) { ART.stats.rejected++; continue; }
      const base = _artSph(v.az, v.el, dist, new THREE.Vector3()).add(d.p);
      const right = new THREE.Vector3().subVectors(d.p, base).cross(ART_UP).normalize();
      const slide = dist * (0.07 + rnd() * 0.05) * (rnd() < 0.5 ? -1 : 1);
      return {
        variant: d.kind,
        update(s, u) {
          const e = _aEase(u);
          _aWant.pos.copy(base).addScaledVector(right, slide * (e - 0.5)).lerp(d.p, 0.04 * e);
          _aWant.look.copy(d.p);
          _aWant.focus.copy(d.p);
          _aWant.fov = fov; _aWant.dof = 0.88; _aWant.rot = 1;
        },
      };
    }
    return null;
  },
};

// With no course to read (still building, an odd seed): a slow turn about
// whatever is on the table, from the bounds the build measured.
function _artFallbackShot() {
  ART.stats.fallbacks++;
  const box = ART.world.isEmpty() ? null : ART.world;
  const c = box ? box.getCenter(new THREE.Vector3()) : cameraTarget.clone();
  const r = box ? box.getSize(new THREE.Vector3()).length() / 2 : 60;
  const fov = 26 * ArtDirector.compose(_artAspect()).fov;
  const dist = r / Math.sin(Math.min(fov, fov * _artAspect()) * DEG / 2) * 1.02;
  const az0 = camYaw * DEG;
  return {
    type: 'establish', variant: 'fallback', dur: 12,
    update(s, u) {
      _artSph(az0 + 20 * DEG * (u - 0.5), 24 * DEG, dist, _aWant.pos).add(c);
      _aWant.look.copy(c); _aWant.focus.copy(c);
      _aWant.fov = fov; _aWant.dof = 0.2; _aWant.rot = 1;
    },
  };
}

// ---- the director's seat ----------------------------------------------------
function _artPhase() {
  const now = performance.now();
  let fin = false;
  if (STATE.raceStarted) {
    if (!STATE.podiumShown && _artRacing().length) { ART.finAt = 0; return 'race'; }
    fin = true;
  } else if (finishOrder.length) fin = true;
  if (fin) {
    // The podium has the camera's attention for a while, then the whole
    // sculpture does again.
    if (!ART.finAt) ART.finAt = now;
    if (now - ART.finAt < 16000) return 'finish';
  } else ART.finAt = 0;
  if (ART.startAt && !STATE.raceStarted) {
    const s = (ART.startAt - now) / 1000;
    if (s < 9 && s > -6) return 'countdown'; // a gate a little late is still a countdown
  }
  return 'idle';
}
function _artAvailable() {
  const C = ART.course;
  const racing = _artRacing();
  const lead = racing.length ? racing[0].progress : -1;
  const hot = {}, av = {};
  if (!C) { for (const t of ArtDirector.SHOTS) av[t] = t === 'establish'; return { av, hot }; }
  av.macro = av.trackside = racing.length > 0 && lead < 0.95;
  av.lowangle = C.height > 8;
  let anySpiral = C.spirals.length > 0 || C.details.some((d) => d.kind === 'fan');
  if (lead >= 0) {
    anySpiral = false;
    for (const sp of C.spirals) if (lead > sp.t0 - ART.rate * 4 && racing[racing.length - 1].progress < sp.t1) { anySpiral = true; hot.spiral = true; }
    for (const d of C.details) if (d.kind === 'fan' && d.t != null && lead > d.t - ART.rate * 5 && lead < d.t + ART.rate * 2) { anySpiral = true; hot.spiral = true; }
    hot.detail = true; // a detail chosen mid-race is one the marbles reach
  }
  av.spiral = anySpiral;
  return { av, hot };
}
function artNextShot(why) {
  const comp = ArtDirector.compose(_artAspect());
  const rnd = ART.dir.rand;
  const { av, hot } = _artAvailable();
  let shot = null, plan = null;
  if (ART.course) {
    for (let tries = 0; tries < 5 && !shot; tries++) {
      plan = ART.dir.next({ phase: ART.phase, opts: ART.opts, available: av, hot, lock: ART.lock });
      let built = null;
      try { built = ART_SHOTS[plan.type](plan, rnd, comp); } catch (e) { console.warn('[art] shot failed:', plan.type, e && e.message); }
      if (built) { shot = built; shot.type = plan.type; shot.dur = plan.dur; shot.long = plan.long; shot.kind = plan.kind; }
      else { av[plan.type] = false; ART.dir.retract(); if (ART.lock) break; }
    }
  }
  if (!shot) shot = _artFallbackShot();
  // The gate shot runs through the release and a moment beyond.
  if (shot.variant === 'gate' && ART.startAt) {
    const s = (ART.startAt - performance.now()) / 1000;
    if (s > 0 && s < 12) shot.dur = Math.max(shot.dur, s + 3.2);
  }
  shot.fresh = true;
  ART.shot = shot;
  ART.t = 0;
  ART.n++;
  ART.stats.shots++;
  ART.stats.byType[shot.type] = (ART.stats.byType[shot.type] || 0) + 1;
  ART.last = { n: ART.n, type: shot.type, variant: shot.variant || null, dur: shot.dur, long: !!shot.long, why: why || 'time', phase: ART.phase };
  return shot;
}

// ---- cross-dissolve ----------------------------------------------------------
// A copy of the frame on screen is laid over the canvas and faded away while
// the new view plays underneath: between shots, between courses, and on the
// way in and out of the mode.
function _artHoldCanvas() {
  if (ART.hold) return ART.hold;
  const c = document.createElement('canvas');
  c.id = 'artHold';
  c.setAttribute('aria-hidden', 'true');
  c.style.cssText = 'position:fixed;inset:0;width:100%;height:100%;pointer-events:none;opacity:0;z-index:3;display:none;';
  const cv = renderer.domElement;
  if (cv.parentNode) cv.parentNode.insertBefore(c, cv.nextSibling); else document.body.appendChild(c);
  ART.hold = c;
  return c;
}
// Copy what is on the canvas right now (after repainting it, where the
// browser does not keep the last frame) and show the copy.
function artGrab() {
  if (window.__headlessNoGL || document.hidden) return false;
  try {
    const cv = renderer.domElement;
    if (!cv.width || !cv.height) return false;
    _artPaintNow();
    const c = _artHoldCanvas();
    const k = Math.min(1, 1920 / Math.max(cv.width, cv.height));
    const w = Math.max(1, Math.round(cv.width * k)), h = Math.max(1, Math.round(cv.height * k));
    if (c.width !== w || c.height !== h) { c.width = w; c.height = h; }
    const g = c.getContext('2d');
    g.clearRect(0, 0, w, h);
    g.drawImage(cv, 0, 0, w, h);
    c.style.transition = 'none';
    c.style.display = 'block';
    c.style.opacity = '1';
    ART.holdFade = 0;
    return true;
  } catch (e) { return false; }
}
// Fade the copy away over `ms`, starting once the new view has been drawn.
function artRelease(ms) {
  const c = ART.hold;
  if (!c || c.style.display === 'none') return;
  ART.holdFade = Math.max(1, ms | 0);
  ART.holdUntil = 2; // frames to wait
}
function _artHoldTick() {
  const c = ART.hold;
  if (!c || !ART.holdFade) return;
  if (ART.holdUntil > 0) { ART.holdUntil--; return; }
  const ms = ART.holdFade;
  ART.holdFade = 0;
  c.style.transition = `opacity ${ms}ms ease-in-out`;
  c.style.opacity = '0';
  clearTimeout(ART._holdTimer);
  ART._holdTimer = setTimeout(() => { if (c.style.opacity === '0') c.style.display = 'none'; }, ms + 120);
}
function _artDissolveMs() {
  return ART.opts.pace === 'relaxed' ? 1500 : ART.opts.pace === 'dynamic' ? 500 : 950;
}

// ---- lens, light, shadows ------------------------------------------------------
// Tighten the sun's shadow map around a close shot: the same texture then
// covers a small part of the course, so a marble's shadow has an edge.
function _artShadows(at, radius) {
  if (_lowQ || !renderer.shadowMap.enabled || ART.world.isEmpty()) return;
  const full = !radius;
  if (full && !ART.shadowR) return;
  if (!full && ART.shadowR && Math.abs(ART.shadowR - radius) < radius * 0.3 && ART.shadowAt.distanceTo(at) < radius * 0.45) return;
  const box = ART.world.clone();
  if (_tableBounds) box.expandByPoint(_aA.set(_tableBounds.minX, _tableBounds.topY - 1, _tableBounds.minZ)).expandByPoint(_aA.set(_tableBounds.maxX, _tableBounds.topY, _tableBounds.maxZ));
  fitShadowsToWorld(box);
  ART.shadowR = 0;
  if (full) return;
  // Keep the whole course between the light and the far plane (anything may
  // cast into the shot), but look only at the shot's surroundings.
  const cam = sun.shadow.camera;
  const view = _aM.lookAt(sun.position, sun.target.position, sun.up).invert();
  _aB.copy(at).sub(sun.position).applyMatrix4(view);
  // Snap to the shadow map's texels so the edges do not swim as it moves.
  const texel = (radius * 2) / sun.shadow.mapSize.x;
  const cx = Math.round(_aB.x / texel) * texel, cy = Math.round(_aB.y / texel) * texel;
  cam.left = cx - radius; cam.right = cx + radius; cam.bottom = cy - radius; cam.top = cy + radius;
  cam.updateProjectionMatrix();
  ART.shadowR = radius;
  ART.shadowAt.copy(at);
  _shadowsDirty = true;
}
function _artLook(on) {
  const s = ART.saved;
  if (!s) return;
  if (on) {
    // A touch warmer and a touch more reflection in the glass; nothing graded.
    ambient.color.set(0xffecc6);
    renderer.toneMappingExposure = s.exposure * 0.985;
  } else {
    ambient.color.copy(s.ambient);
    renderer.toneMappingExposure = s.exposure;
    scene.fog.near = s.fogNear; scene.fog.far = s.fogFar;
  }
  _envOn = null; // syncEnvironment re-applies the reflection strength
}
function _artSound() {
  const want = ART.opts.sound === 'natural';
  const was = _soundEnabled;
  _soundEnabled = want;
  // A browser only lets audio start on a gesture, so every call asks again:
  // the host calls this on each click or key while sound is wanted.
  if (want) { const ctx = _ensureAudio(); if (ctx && ctx.state === 'suspended') ctx.resume().catch(() => {}); }
  else if (was) _muteRolls();
}
// Rendering scale that follows the frame rate: steps down when frames run
// long, back up when there is room. Art Mode only; the quality tier is the
// visitor's (or the watchdog's) and is left alone.
const ART_SCALES = [1, 0.85, 0.7, 0.58];
function _artBaseDpr() {
  let maxDpr = Math.min(window.devicePixelRatio || 1, 2);
  if (_coarsePointer) maxDpr = Math.max(1, Math.min(maxDpr, Math.sqrt(2.6e6 / Math.max(1, window.innerWidth * window.innerHeight))));
  return _lowQ ? Math.min(maxDpr, 1) : maxDpr;
}
function _artAdapt(now, dt) {
  // A hitch (a course being built, a tab coming back) says nothing about the
  // steady rate, and neither does the construction intro: those frames are
  // simply not counted. ftN is seconds of ordinary frames since the last change.
  if (dt > 0.25 || !_worldBaked) return;
  ART.ft += (dt * 1000 - ART.ft) * Math.min(1, dt * 3);
  ART.ftN += dt;
  if (ART.ftN < 4 || now - ART.scaleAt < 6000) return;
  let i = ART_SCALES.indexOf(ART.scale);
  if (i < 0) i = 0;
  const was = i;
  if (ART.ft > 40 && i < ART_SCALES.length - 1) i++;
  else if (ART.ft < 19 && i > 0 && now - ART.scaleAt > 20000) i--;
  if (i === was) return;
  ART.scale = ART_SCALES[i];
  ART.scaleAt = now;
  ART.ftN = 0;
  renderer.setPixelRatio(_artBaseDpr() * ART.scale);
  renderer.setSize(window.innerWidth, window.innerHeight);
}

// ---- per frame ---------------------------------------------------------------
// Called from updateCamera() in place of the normal camera while Art Mode is on.
function artUpdate(dt) {
  const cam = ART.cam;
  const now = performance.now();
  // The podium scene has the stage (its own camera): nothing to direct.
  if (SHOW.kind === 'ceremony') { _artHoldTick(); return; }
  if (!ART.course && !_constructing && curve && artAnalyse() && ART.shot && ART.shot.variant === 'fallback') ART.shot.dur = Math.min(ART.shot.dur, ART.t + 0.3);
  // The pace of the race, for arrival estimates: leader's progress per second.
  const racing = _artRacing();
  if (racing.length && dt > 0) {
    const lead = racing[0].progress;
    if (ART.lastLead >= 0 && lead > ART.lastLead && lead - ART.lastLead < 0.05) ART.rate += ((lead - ART.lastLead) / dt - ART.rate) * _aK(0.5, dt);
    ART.rate = _aClamp(ART.rate, 0.004, 0.05);
    ART.lastLead = lead;
  } else ART.lastLead = -1;

  const phase = _artPhase();
  const a = _artAspect();
  let cut = null;
  if (phase !== ART.phase) {
    const was = ART.phase;
    ART.phase = phase;
    // The programme changed: let the current shot finish its thought, briefly.
    if (ART.shot && !ART.lock) {
      const keep = ART.shot.variant === 'gate' && phase === 'race';
      if (!keep) ART.shot.dur = Math.min(ART.shot.dur, Math.max(ART.t + 0.6, phase === 'countdown' ? 4 : 3));
      if (was === 'race' && phase === 'finish' && ART.shot.kind === 'action') ART.shot.dur = Math.min(ART.shot.dur, ART.t + 0.4);
    }
  }
  if (ART.aspect && Math.abs(a - ART.aspect) / ART.aspect > 0.04) cut = 'resize'; // recompose for the new frame
  ART.aspect = a;
  const s = ART.shot;
  if (!s) cut = cut || 'start';
  else if (!cut) {
    if (ART.t >= s.dur) cut = 'time';
    else if (s.done && s.done(s, ART.t)) { cut = s.blocked ? 'blocked' : 'done'; if (s.blocked) ART.stats.blockedCuts++; }
  }
  if (cut) {
    const dissolve = cut !== 'start';
    if (dissolve) artGrab();
    artNextShot(cut);
    if (dissolve) { artRelease(cut === 'resize' ? 350 : _artDissolveMs()); ART.stats.cuts++; }
  }
  const shot = ART.shot;
  ART.t += dt * ART.speed;
  _aWant.up.copy(ART_UP);
  shot.update(shot, _aClamp(ART.t / shot.dur, 0, 1), ART.t, dt * ART.speed);
  // Never under the table.
  const floor = ART.course ? ART.course.tableY + 0.6 : -Infinity;
  if (_aWant.pos.y < floor) _aWant.pos.y = floor;
  cam.position.copy(_aWant.pos);
  _aM.lookAt(_aWant.pos, _aWant.look, _aWant.up);
  _aQ.setFromRotationMatrix(_aM);
  if (shot.fresh || _aWant.rot >= 1) cam.quaternion.copy(_aQ);
  else cam.quaternion.slerp(_aQ, _aK(9, dt)); // tracking shots turn like an operator, not a gimbal
  const dist = _aWant.pos.distanceTo(_aWant.look);
  const reach = ART.course ? ART.course.radius : 80;
  if (Math.abs(cam.fov - _aWant.fov) > 1e-4 || Math.abs(cam.aspect - a) > 1e-5 || shot.fresh) { cam.fov = _aWant.fov; cam.aspect = a; }
  cam.near = _aClamp(dist * 0.05, 0.25, 12);
  cam.far = dist + reach * 4 + 200;
  cam.updateProjectionMatrix();
  cam.updateMatrixWorld(true);
  // Focus is pulled, never snapped — except across a cut.
  if (shot.fresh || !ART.focusSet) { ART.focus.copy(_aWant.focus); ART.dof = _aWant.dof; ART.focusSet = true; }
  else { ART.focus.lerp(_aWant.focus, _aK(3.2, dt)); ART.dof += (_aWant.dof - ART.dof) * _aK(2, dt); }
  // The same gentle haze behind the subject whatever the distance.
  scene.fog.near = dist + reach * 0.35;
  scene.fog.far = dist + reach * 2.8;
  // Sharper shadows for close work.
  if (dist < reach * 0.5) _artShadows(_aWant.look, _aClamp(dist * 2.2, 14, reach * 0.6));
  else _artShadows(null, 0);
  shot.fresh = false;
  _artHoldTick();
  _artAdapt(now, dt);
}

// ---- in and out ----------------------------------------------------------------
function artEnter(opts, how) {
  if (SIM_ONLY || window.__headlessNoGL) return false;
  const il = !!(how && how.interlude);
  ART.opts = ArtDirector.sanitize(Object.assign({}, ART.opts, opts || {}));
  if (ART.on) {
    if (il !== ART.interlude) {
      // Art Mode ↔ the interlude, without leaving the camera: only whose
      // sound setting applies changes hands.
      if (il) { if (ART.saved) _soundEnabled = ART.saved.sound; if (!_soundEnabled) _muteRolls(); }
      else if (ART.saved) ART.saved.sound = _soundEnabled;
      ART.interlude = il;
    }
    if (!il) _artSound();
    _syncLensStrips();
    return true;
  }
  ART.interlude = il;
  if (!ART.cam) ART.cam = new THREE.PerspectiveCamera(24, _artAspect(), 0.5, 2000);
  const grabbed = artGrab(); // the view being left, to dissolve from
  ART.saved = {
    fogNear: scene.fog.near, fogFar: scene.fog.far, sound: _soundEnabled,
    ambient: ambient.color.clone(), exposure: renderer.toneMappingExposure,
  };
  ART.resumeMode = currentCamMode() === 'split' ? 'overview' : currentCamMode();
  ART.resumeSplit = STATE.splitScreen;
  STATE.splitScreen = false;
  const sl = document.getElementById('splitLabels');
  if (sl) sl.style.display = 'none';
  STATE.actionCam = STATE.chaseCam = STATE.topCam = STATE.reverseCam = STATE.tracksideCam = STATE.closeCam = false;
  camera.up.set(0, 1, 0);
  ART.on = true;
  document.documentElement.classList.add('art');
  ART.dir = new ArtDirector.Director({ seed: ART.seed != null ? ART.seed : ((SEEDS.track ^ Date.now()) >>> 0) });
  ART.shot = null; ART.t = 0; ART.finAt = 0; ART.phase = _artPhase(); ART.focusSet = false; ART.aspect = 0;
  ART.scale = 1; ART.ftN = 0; ART.scaleAt = performance.now();
  if (!ART.course) artAnalyse();
  _artLook(true);
  if (!il) _artSound();
  _syncLensStrips();
  artUpdate(0);
  if (grabbed) artRelease(1200);
  _busyUntil = performance.now() + 800;
  return true;
}
function artExit() {
  if (!ART.on) return false;
  artGrab(); // the last art frame, to dissolve back from
  ART.on = false;
  document.documentElement.classList.remove('art');
  _artLook(false);
  _artShadows(null, 0);
  if (ART.scale !== 1) { ART.scale = 1; applyQuality(false); }
  if (ART.saved && !ART.interlude) _soundEnabled = ART.saved.sound; // the interlude never touched it
  if (!_soundEnabled) _muteRolls();
  ART.interlude = false;
  ART.shot = null;
  ART.saved = null;
  // Back to whichever camera the host has asked for in the meantime.
  STATE.splitScreen = !!ART.resumeSplit;
  const sl = document.getElementById('splitLabels');
  if (sl) sl.style.display = STATE.splitScreen ? 'block' : 'none';
  setCamMode(ART.resumeMode || 'overview');
  updateOrthoCamera();
  _syncLensStrips();
  _shadowsDirty = true;
  _busyUntil = performance.now() + 1200;
  artRelease(700);
  // Give the fade a clock: the normal loop does not tick the hold canvas.
  let n = 0;
  const tick = () => { _artHoldTick(); if (++n < 6) requestAnimationFrame(tick); };
  requestAnimationFrame(tick);
  return true;
}
// The interlude only: the visitor reached for the camera (a drag, a zoom, a
// camera key). The host is told, so it leaves the camera alone until the next
// gap; standing alone, the camera is simply handed back.
function artYield() {
  if (!(ART.on && ART.interlude)) return false;
  try { if (window.parent !== window && typeof window.parent.__artYield === 'function') window.parent.__artYield(); } catch (e) { /* not our viewer */ }
  if (ART.on && ART.interlude) artExit();
  return true;
}
// A new course is about to replace this one: keep the outgoing view on screen.
function artCourseLeaving() {
  if (!ART.on) return;
  artGrab();
  ART.shot = null;
  artBoxesBegin(); // the old course's boxes go with it, whatever happens next
}
// The new course stands (or its build failed and the old view must be let go).
function artCourseArrived() {
  if (!ART.on) return;
  ART.focusSet = false;
  ART.lastLead = -1;
  ART.shadowR = 0;
  ART.finAt = 0;
  // Reveal it with a wide shot. (A build that failed leaves nothing to
  // analyse: the fallback shot frames whatever is on the table.)
  artAnalyse();
  const lock = ART.lock;
  if (!lock) ART.lock = ART.n % 2 ? 'hero' : 'establish';
  ART.phase = _artPhase();
  artNextShot('course');
  ART.lock = lock;
  artUpdate(0);
  artRelease(1900);
}
// The stage is handed to (or back from) the championship podium scene.
function artStageChange() {
  if (!ART.on) return;
  artGrab();
  artRelease(1100);
  if (ART.shot) ART.shot.dur = Math.min(ART.shot.dur, ART.t + 0.1);
}

// What the host and the preview tool can do.
const artApi = {
  // enter(opts) is Art Mode; enter(opts, { interlude: true }) borrows the
  // camera between races and leaves the visitor's sound and blur alone.
  enter: (opts, how) => artEnter(opts, how),
  exit: () => artExit(),
  active: () => ART.on,
  interlude: () => ART.on && ART.interlude,
  set(opts) {
    ART.opts = ArtDirector.sanitize(Object.assign({}, ART.opts, opts || {}));
    if (ART.on) { if (!ART.interlude) _artSound(); _syncLensStrips(); }
    return Object.assign({}, ART.opts);
  },
  options: () => Object.assign({}, ART.opts),
  // The host knows when the next gate opens (ms from now); 0 clears it.
  cue(msFromNow) { ART.startAt = msFromNow > 0 ? performance.now() + msFromNow : 0; },
  // Cut now (after a tab comes back, say). With a type: cut to that shot.
  next(type) {
    if (!ART.on) return null;
    const lock = ART.lock;
    if (type) ART.lock = type;
    artGrab();
    artNextShot('asked');
    ART.lock = lock;
    artRelease(400);
    return ART.last;
  },
  // ---- preview tool ----
  lock(type) { ART.lock = type && ArtDirector.SHOTS.indexOf(type) >= 0 ? type : null; return ART.lock; },
  speed(k) { if (k != null) ART.speed = _aClamp(Number(k) || 1, 0.1, 8); return ART.speed; },
  seed(n) { ART.seed = n == null ? null : n >>> 0; if (ART.dir && n != null) ART.dir.reseed(ART.seed); return ART.seed; },
  state() {
    const cam = ART.cam;
    const m = ART.shot && ART.shot.subject;
    return {
      on: ART.on, interlude: ART.on && ART.interlude, opts: Object.assign({}, ART.opts), phase: ART.phase, lock: ART.lock, speed: ART.speed,
      shot: ART.last ? Object.assign({ t: +ART.t.toFixed(2) }, ART.last) : null,
      camera: cam && ART.on ? { pos: cam.position.toArray().map((v) => +v.toFixed(2)), fov: +cam.fov.toFixed(1), near: +cam.near.toFixed(2), focus: +cam.position.distanceTo(ART.focus).toFixed(2), dof: +ART.dof.toFixed(2) } : null,
      sight: cam && ART.on ? {
        inside: artInside(cam.position.x, cam.position.y, cam.position.z, 0.3),
        subject: m ? artSees(cam.position, m.pos) : null,
        focus: !artBlocked(cam.position.x, cam.position.y, cam.position.z, ART.focus.x, ART.focus.y + 0.3, ART.focus.z, 0.05),
        aboveTable: ART.course ? +(cam.position.y - ART.course.tableY).toFixed(2) : null,
      } : null,
      course: ART.course ? { key: ART.course.key, boxes: ART.bx.length / 6, spirals: ART.course.spirals.length, details: ART.course.details.length, height: +ART.course.height.toFixed(1), size: [+ART.course.sizeX.toFixed(1), +ART.course.sizeZ.toFixed(1)] } : null,
      stats: JSON.parse(JSON.stringify(ART.stats)),
      render: { scale: ART.scale, frameMs: +ART.ft.toFixed(1), tier: typeof _tierName === 'function' ? _tierName() : null, shadowR: ART.shadowR, holdShown: !!(ART.hold && ART.hold.style.display !== 'none') },
      rate: +ART.rate.toFixed(4),
    };
  },
};
