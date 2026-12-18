// Pictures of printable parts without a graphics card: a small depth-buffered
// painter for the kit cards and the assembly-step drawings (print page).
//
// It draws the very triangles that are exported, lit flat like a diagram in
// an instruction booklet, with an ink line wherever depth or facing changes.
// Because it needs no WebGL, the download package gets its step drawings even
// in a browser whose 3D preview is unavailable. Pure functions (the browser
// puts the pixels on a canvas; the tests read them directly).
(function (root, factory) {
  const api = factory();
  if (typeof module === 'object' && module.exports) module.exports = api;
  else root.KitDraw = api;
})(typeof self !== 'undefined' ? self : this, function () {
  'use strict';

  // Colours, shared with the WebGL preview so the two agree.
  const hex = (h) => [(h >> 16) & 255, (h >> 8) & 255, h & 255];
  const TOY = [0xe04632, 0x2e8fcf, 0x4caf3a, 0xf2a830, 0x9b59d0, 0xe87fae].map(hex);       // the artwork's paint colours
  const WOOD = [0xf0d9b2, 0xe2c18f, 0xcfa26e, 0xe9cda0, 0xd9b27e, 0xc0905e].map(hex);       // its tower-block tones
  const FLOOR = hex(0xd6b683), PEG = hex(0xc89968), BASE = hex(0xb58c5e), INK = hex(0x5d3a26);
  const PRINT = hex(0xd7dbe0), PRINT_PEG = hex(0xc3c9d1);
  // Colour of one triangle. style: 'art' | 'print'. partIndex picks the paint colour.
  function triColor(style, zone, band, partIndex) {
    if (style === 'print') return zone === 4 ? PRINT_PEG : zone === 5 ? hex(0x9aa3ad) : PRINT;
    switch (zone) {
      case 0: return BASE;
      case 1: return WOOD[(band + partIndex * 2) % WOOD.length];
      case 2: return FLOOR;
      case 3: return TOY[partIndex % TOY.length];
      case 4: return PEG;
      default: return INK;
    }
  }

  // items: [{ mesh, color(t) → [r,g,b] | color: [r,g,b], dim }]
  // opts:  { w, h, yaw, pitch (degrees), ss (supersample), bg [r,g,b] | null,
  //          margin, fit: { mn, mx } (frame these bounds instead of the items'), ink }
  // Returns { data (RGBA, w×h), w, h, project(x, y, z) → [px, py] }.
  function render(items, opts) {
    const w = opts.w, h = opts.h, ss = opts.ss || 2, W = w * ss, H = h * ss;
    const yaw = (opts.yaw === undefined ? -35 : opts.yaw) * Math.PI / 180, pitch = (opts.pitch === undefined ? 32 : opts.pitch) * Math.PI / 180;
    // camera basis: looking down at the model from (yaw, pitch); z is up in the model
    const cy = Math.cos(yaw), sy = Math.sin(yaw), cp = Math.cos(pitch), sp = Math.sin(pitch);
    const right = [cy, sy, 0], up = [-sy * sp, cy * sp, cp], fwd = [sy * cp, -cy * cp, sp]; // fwd points from the model to the eye
    const mn = [Infinity, Infinity], mx = [-Infinity, -Infinity];
    const grow = (x, y, z) => {
      const u = x * right[0] + y * right[1], v = x * up[0] + y * up[1] + z * up[2];
      if (u < mn[0]) mn[0] = u; if (u > mx[0]) mx[0] = u; if (v < mn[1]) mn[1] = v; if (v > mx[1]) mx[1] = v;
    };
    if (opts.fit) {
      const a = opts.fit.mn, b = opts.fit.mx;
      for (let i = 0; i < 8; i++) grow(i & 1 ? b[0] : a[0], i & 2 ? b[1] : a[1], i & 4 ? b[2] : a[2]);
    } else {
      for (const it of items) { const p = it.mesh.pos; for (let i = 0; i < p.length; i += 3) grow(p[i], p[i + 1], p[i + 2]); }
    }
    const margin = (opts.margin === undefined ? 0.06 : opts.margin) * Math.min(W, H);
    const scale = Math.min((W - 2 * margin) / Math.max(1e-6, mx[0] - mn[0]), (H - 2 * margin) / Math.max(1e-6, mx[1] - mn[1]));
    const ox = W / 2 - scale * (mn[0] + mx[0]) / 2, oy = H / 2 + scale * (mn[1] + mx[1]) / 2;
    const proj = (x, y, z) => [ox + scale * (x * right[0] + y * right[1]), oy - scale * (x * up[0] + y * up[1] + z * up[2]), x * fwd[0] + y * fwd[1] + z * fwd[2]];

    const depth = new Float32Array(W * H).fill(-Infinity);
    const col = new Uint8Array(W * H * 3);
    const face = new Int32Array(W * H).fill(-1); // a code for the facing, to ink creases
    const L1 = norm([0.35, -0.5, 0.8]), L2 = norm([-0.6, 0.3, 0.4]);
    let faceBase = 0;
    for (const it of items) {
      const p = it.mesh.pos, ix = it.mesh.idx;
      for (let t = 0; t < ix.length; t += 3) {
        const a = ix[t] * 3, b = ix[t + 1] * 3, c = ix[t + 2] * 3;
        const ux = p[b] - p[a], uy = p[b + 1] - p[a + 1], uz = p[b + 2] - p[a + 2];
        const vx = p[c] - p[a], vy = p[c + 1] - p[a + 1], vz = p[c + 2] - p[a + 2];
        let nx = uy * vz - uz * vy, ny = uz * vx - ux * vz, nz = ux * vy - uy * vx;
        const nl = Math.hypot(nx, ny, nz);
        if (nl < 1e-12) continue;
        nx /= nl; ny /= nl; nz /= nl;
        if (nx * fwd[0] + ny * fwd[1] + nz * fwd[2] <= 0) continue; // facing away
        const A = proj(p[a], p[a + 1], p[a + 2]), B = proj(p[b], p[b + 1], p[b + 2]), C = proj(p[c], p[c + 1], p[c + 2]);
        const base = it.color.call ? it.color(t / 3) : it.color;
        const lit = 0.5 + 0.42 * Math.max(0, nx * L1[0] + ny * L1[1] + nz * L1[2]) + 0.16 * Math.max(0, nx * L2[0] + ny * L2[1] + nz * L2[2]);
        const k = it.dim ? 0.35 : 1; // dimmed items fade toward the paper
        const r = base[0] * lit, g = base[1] * lit, bl = base[2] * lit;
        const cr = Math.min(255, k * r + (1 - k) * 236), cg = Math.min(255, k * g + (1 - k) * 230), cb = Math.min(255, k * bl + (1 - k) * 221);
        const code = faceBase + (Math.round(nx * 6) + 7) * 225 + (Math.round(ny * 6) + 7) * 15 + (Math.round(nz * 6) + 7);
        // rasterise
        const x0 = Math.max(0, Math.floor(Math.min(A[0], B[0], C[0]))), x1 = Math.min(W - 1, Math.ceil(Math.max(A[0], B[0], C[0])));
        const y0 = Math.max(0, Math.floor(Math.min(A[1], B[1], C[1]))), y1 = Math.min(H - 1, Math.ceil(Math.max(A[1], B[1], C[1])));
        const den = (B[1] - C[1]) * (A[0] - C[0]) + (C[0] - B[0]) * (A[1] - C[1]);
        if (Math.abs(den) < 1e-12) continue;
        for (let y = y0; y <= y1; y++) {
          for (let x = x0; x <= x1; x++) {
            const px = x + 0.5, py = y + 0.5;
            const w0 = ((B[1] - C[1]) * (px - C[0]) + (C[0] - B[0]) * (py - C[1])) / den;
            const w1 = ((C[1] - A[1]) * (px - C[0]) + (A[0] - C[0]) * (py - C[1])) / den;
            const w2 = 1 - w0 - w1;
            if (w0 < -1e-4 || w1 < -1e-4 || w2 < -1e-4) continue;
            const d = w0 * A[2] + w1 * B[2] + w2 * C[2];
            const i = y * W + x;
            if (d <= depth[i]) continue;
            depth[i] = d; face[i] = it.dim ? -2 - faceBase : code;
            col[i * 3] = cr; col[i * 3 + 1] = cg; col[i * 3 + 2] = cb;
          }
        }
      }
      faceBase += 4000;
    }
    // ink: a line where the depth jumps or the facing changes
    const ink = opts.ink === undefined ? 0.55 : opts.ink;
    const edge = new Uint8Array(W * H);
    const jump = 1.2 / scale * ss * 2 + 0.6;
    for (let y = 0; y < H - 1; y++) {
      for (let x = 0; x < W - 1; x++) {
        const i = y * W + x;
        for (const j of [i + 1, i + W]) {
          if (face[i] === face[j]) { if (face[i] === -1 || Math.abs(depth[i] - depth[j]) < jump) continue; }
          else if (face[i] < -1 && face[j] < -1) continue; // no creases inside dimmed parts
          edge[depth[i] > depth[j] || face[j] === -1 ? i : j] = 1;
        }
      }
    }
    // downsample onto the paper
    const bg = opts.bg === null ? null : opts.bg || [251, 248, 242];
    const out = new Uint8ClampedArray(w * h * 4);
    for (let y = 0; y < h; y++) {
      for (let x = 0; x < w; x++) {
        let r = 0, g = 0, b = 0, cov = 0;
        for (let dy = 0; dy < ss; dy++) {
          for (let dx = 0; dx < ss; dx++) {
            const i = (y * ss + dy) * W + (x * ss + dx);
            if (face[i] === -1 && !edge[i]) continue;
            cov++;
            const e = edge[i] ? (face[i] < -1 ? ink * 0.35 : ink) : 0;
            if (face[i] === -1) { r += 70 * e + 236 * (1 - e); g += 50 * e + 230 * (1 - e); b += 34 * e + 221 * (1 - e); continue; }
            r += col[i * 3] * (1 - e) + 58 * e; g += col[i * 3 + 1] * (1 - e) + 40 * e; b += col[i * 3 + 2] * (1 - e) + 23 * e;
          }
        }
        const n = ss * ss, o = (y * w + x) * 4, miss = n - cov;
        if (bg) {
          out[o] = (r + miss * bg[0]) / n; out[o + 1] = (g + miss * bg[1]) / n; out[o + 2] = (b + miss * bg[2]) / n; out[o + 3] = 255;
        } else {
          out[o] = cov ? r / cov : 0; out[o + 1] = cov ? g / cov : 0; out[o + 2] = cov ? b / cov : 0; out[o + 3] = 255 * cov / n;
        }
      }
    }
    return { data: out, w, h, project: (x, y, z) => { const q = proj(x, y, z); return [q[0] / ss, q[1] / ss]; } };
  }
  function norm(v) { const l = Math.hypot(v[0], v[1], v[2]); return [v[0] / l, v[1] / l, v[2] / l]; }

  // A sphere as a mesh (for the marble in drawings).
  function sphere(cx, cy, cz, r, seg) {
    seg = seg || 14;
    const pos = [], idx = [];
    for (let i = 0; i <= seg; i++) {
      const th = Math.PI * i / seg;
      for (let j = 0; j < seg * 2; j++) {
        const ph = Math.PI * j / seg;
        pos.push(cx + r * Math.sin(th) * Math.cos(ph), cy + r * Math.sin(th) * Math.sin(ph), cz + r * Math.cos(th));
      }
    }
    const n = seg * 2;
    for (let i = 0; i < seg; i++) {
      for (let j = 0; j < n; j++) {
        const a = i * n + j, b = i * n + (j + 1) % n, c = (i + 1) * n + j, d = (i + 1) * n + (j + 1) % n;
        if (i > 0) idx.push(a, c, b);
        if (i < seg - 1) idx.push(b, c, d);
      }
    }
    return { pos: Float64Array.from(pos), idx: Uint32Array.from(idx) };
  }

  return { render, triColor, sphere, TOY, WOOD };
});
