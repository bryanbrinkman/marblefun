// Victory celebrations in the viewer: the qualifier winner's card, the
// semifinal winner's card with the finalists, and the championship ceremony.
//
// A classic script loaded before viewer.js; it uses the viewer's globals
// (model, followId, api(), el(), …) only from inside functions that run once
// the viewer is up. The rules it follows — how long, what may be said about a
// wildcard, what a late screen plays — are in celebration-model.js, tested in
// test/celebration.test.js.
//
// Nothing here touches a result or the schedule. A celebration is an overlay:
// it is shortened or dropped to fit before the next race, and a race starting
// on this screen ends whatever is still showing.
'use strict';

const CM = window.CelebrationModel;
// Preview tools exist only on a developer's own machine.
const CEL_DEV = /^(localhost|127\.0\.0\.1|\[::1\]|.*\.local)$/.test(location.hostname);

const celReducedMotion = () => !!(window.matchMedia && window.matchMedia('(prefers-reduced-motion: reduce)').matches);
function celPresent() {
  try {
    const a = api();
    return a && a.present ? a.present : null;
  } catch {
    return null;
  }
}
function celCan3d() {
  const p = celPresent();
  try {
    return rendererState === 'ready' && !!p && p.can();
  } catch {
    return false;
  }
}
// Sounds are made by the game's own audio (and only with sound switched on).
// Art Mode (art-mode.js) is the picture alone: no cards, no celebration sounds.
const celArtOn = () => document.documentElement.classList.contains('art-on');
function celSfx(name, o) {
  if (celArtOn()) return;
  try {
    const p = celPresent();
    if (p) p.sfx(name, o);
  } catch {}
}

// ---- what this screen has already shown, and championships witnessed --------
// Kept on the device, per tournament (number + the tournament's published
// commitment, so tournament 1 after a data reset is not the old tournament 1).
// A tournament run in the browser alone has no lasting identity: memory only.
const _celMem = { seen: [], witnessed: [] };
function celRead(key) {
  try {
    const v = JSON.parse(localStorage.getItem(key) || 'null');
    return Array.isArray(v) ? v : [];
  } catch {
    return [];
  }
}
function celWrite(key, v) {
  try { localStorage.setItem(key, JSON.stringify(v)); } catch {}
}
function celTourKey() {
  if (model.tournamentId == null) return null;
  return mode === 'server' ? `${model.tournamentId}:${String(model.commit || '').slice(0, 10)}` : `local:${model.tournamentId}`;
}
function celSeen(tag) {
  const k = celTourKey() + ':' + tag;
  return mode === 'server' ? CM.hasSeen(celRead('mrCelebSeen'), k) : _celMem.seen.includes(k);
}
function celMarkSeen(tag) {
  const k = celTourKey() + ':' + tag;
  if (mode === 'server') celWrite('mrCelebSeen', CM.addSeen(celRead('mrCelebSeen'), k));
  else _celMem.seen = CM.addSeen(_celMem.seen, k);
}
function celWitnessed() {
  return mode === 'server' ? celRead('mrWitnessed') : _celMem.witnessed;
}

// ---- marbles as the cards show them ----------------------------------------
function celMarble(id, name, color) {
  const sk = (marbleManifest && (marbleManifest[id] || marbleManifest[String(id)])) || null;
  return {
    id,
    name: name || marbleNameOf(id),
    num: numOf(id),
    color: color || marbleColor(id),
    img: (sk && sk.img) || null,
    img2x: (sk && (sk.img2x || sk.img)) || null,
    skin: sk && (sk.img || sk.glb) ? { img: sk.img, glb: sk.glb } : null,
  };
}
function celBallHtml(m, cls = '') {
  return `<span class="cel-ball ${cls}" style="--c:${esc(m.color)}">${m.img ? `<img src="${esc(m.img2x || m.img)}" alt="" decoding="async" onerror="this.remove()">` : ''}</span>`;
}
const CEL_CROWN =
  '<svg class="cel-crown" viewBox="0 0 64 44" aria-hidden="true"><defs><linearGradient id="celGold" x1="0" y1="0" x2="0" y2="1"><stop offset="0" stop-color="#ffe9a3"/><stop offset="0.55" stop-color="#f4bd3a"/><stop offset="1" stop-color="#c98a14"/></linearGradient></defs>' +
  '<path d="M6 36 3 11l14 11L32 4l15 18 14-11-3 25z" fill="url(#celGold)" stroke="#8a5a0c" stroke-width="2" stroke-linejoin="round"/>' +
  '<rect x="6" y="35" width="52" height="7" rx="2" fill="url(#celGold)" stroke="#8a5a0c" stroke-width="2"/>' +
  '<circle cx="32" cy="4.5" r="3.4" fill="#fff3c7" stroke="#8a5a0c" stroke-width="1.5"/><circle cx="3.5" cy="11" r="3" fill="#fff3c7" stroke="#8a5a0c" stroke-width="1.5"/><circle cx="60.5" cy="11" r="3" fill="#fff3c7" stroke="#8a5a0c" stroke-width="1.5"/>' +
  '<circle cx="32" cy="27" r="3.2" fill="#e04632"/><circle cx="19" cy="29" r="2.2" fill="#2e8fcf"/><circle cx="45" cy="29" r="2.2" fill="#2e8fcf"/></svg>';

// The marble's own colours, read off its artwork (for confetti that matches).
const _celPal = new Map();
function celPaletteNow(m) {
  return CM.confettiPalette((_celPal.get(m.id) || []).concat([m.color]));
}
function celWarmPalette(m) {
  if (!m || !m.img || _celPal.has(m.id)) return;
  _celPal.set(m.id, []);
  const im = new Image();
  im.decoding = 'async';
  im.onload = () => {
    try {
      const n = 28;
      const c = document.createElement('canvas');
      c.width = n; c.height = n;
      const g = c.getContext('2d', { willReadFrequently: true });
      g.drawImage(im, 0, 0, n, n);
      const px = g.getImageData(0, 0, n, n).data;
      const bins = Array.from({ length: 12 }, () => ({ w: 0, r: 0, g: 0, b: 0 }));
      for (let y = 0; y < n; y++)
        for (let x = 0; x < n; x++) {
          const dx = x - n / 2 + 0.5, dy = y - n / 2 + 0.5;
          if (dx * dx + dy * dy > (n * 0.4) * (n * 0.4)) continue; // the marble, not the margin
          const i = (y * n + x) * 4;
          if (px[i + 3] < 200) continue;
          const r = px[i] / 255, gg = px[i + 1] / 255, b = px[i + 2] / 255;
          const mx = Math.max(r, gg, b), mn = Math.min(r, gg, b), l = (mx + mn) / 2, d = mx - mn;
          if (d < 0.14 || l < 0.16 || l > 0.9) continue; // greys, near-black and glare say nothing
          const s = d / (1 - Math.abs(2 * l - 1));
          let h = mx === r ? ((gg - b) / d) % 6 : mx === gg ? (b - r) / d + 2 : (r - gg) / d + 4;
          h = (h * 60 + 360) % 360;
          const bin = bins[Math.floor(h / 30) % 12];
          const w = s * s;
          bin.w += w; bin.r += r * w; bin.g += gg * w; bin.b += b * w;
        }
      const hex = (v) => Math.round(Math.max(0, Math.min(1, v)) * 255).toString(16).padStart(2, '0');
      const top = bins.filter((q) => q.w > 0.6).sort((a, q) => q.w - a.w).slice(0, 3);
      _celPal.set(m.id, top.map((q) => '#' + hex(q.r / q.w) + hex(q.g / q.w) + hex(q.b / q.w)));
    } catch {}
  };
  im.src = m.img;
}
// Called as a race takes the stage, so its marbles' colours are known by the finish.
function celWarm(race) {
  if (!race || !race.roster) return;
  for (const s of race.roster) celWarmPalette(celMarble(s.marbleId, s.marbleName, s.color));
}

// ---- 2D confetti (the cards; the podium scene has its own) ------------------
function celConfetti(canvas, { colors, bursts, lifeMs = 2400 }) {
  if (!canvas || celReducedMotion()) return () => {};
  const ctx = canvas.getContext('2d');
  const dpr = Math.min(window.devicePixelRatio || 1, 2);
  const W = canvas.clientWidth, H = canvas.clientHeight;
  canvas.width = Math.round(W * dpr);
  canvas.height = Math.round(H * dpr);
  const parts = [];
  const add = (b, now) => {
    for (let i = 0; i < b.n; i++) {
      const a = (b.angle == null ? -Math.PI / 2 : b.angle) + (Math.random() - 0.5) * (b.spread == null ? 1.5 : b.spread);
      const v = (b.power || 9) * (0.45 + Math.random() * 0.75);
      parts.push({ x: b.x, y: b.y, vx: Math.cos(a) * v, vy: Math.sin(a) * v, w: 5 + Math.random() * 5, h: 3 + Math.random() * 4, rot: Math.random() * 6.28, vr: (Math.random() - 0.5) * 0.5, ph: Math.random() * 6.28, c: colors[(Math.random() * colors.length) | 0], born: now, life: lifeMs * (0.7 + Math.random() * 0.5) });
    }
  };
  let raf = 0, last = performance.now(), stopped = false;
  const pending = bursts.map((b) => ({ ...b, at: last + (b.delay || 0) }));
  const tick = (now) => {
    if (stopped) return;
    const dt = Math.min(2.5, (now - last) / 16.67);
    last = now;
    for (let i = pending.length - 1; i >= 0; i--) if (now >= pending[i].at) add(pending.splice(i, 1)[0], now);
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.clearRect(0, 0, W, H);
    for (let i = parts.length - 1; i >= 0; i--) {
      const p = parts[i];
      const age = (now - p.born) / p.life;
      if (age >= 1 || p.y > H + 20) { parts.splice(i, 1); continue; }
      p.vx *= Math.pow(0.975, dt); p.vy = p.vy * Math.pow(0.985, dt) + 0.2 * dt;
      p.x += (p.vx + Math.sin(now / 240 + p.ph) * 0.7) * dt; p.y += p.vy * dt; p.rot += p.vr * dt;
      ctx.save();
      ctx.globalAlpha = age > 0.75 ? (1 - age) / 0.25 : 1;
      ctx.translate(p.x, p.y);
      ctx.rotate(p.rot);
      ctx.scale(1, Math.cos(now / 130 + p.ph)); // the flutter of a flat piece turning over
      ctx.fillStyle = p.c;
      ctx.fillRect(-p.w / 2, -p.h / 2, p.w, p.h);
      ctx.restore();
    }
    if (parts.length || pending.length) raf = requestAnimationFrame(tick);
    else ctx.clearRect(0, 0, W, H);
  };
  raf = requestAnimationFrame(tick);
  return () => {
    stopped = true;
    cancelAnimationFrame(raf);
    ctx.setTransform(1, 0, 0, 1, 0, 0);
    ctx.clearRect(0, 0, canvas.width, canvas.height);
    canvas.width = canvas.height = 1; // give the backing store back
  };
}

// =============================================================================
// LEVELS 1 AND 2 — the winner's card after a qualifier or a semifinal
// =============================================================================
function celSemis() {
  const r = model.rounds.find((x) => x.key === 'semis');
  return r ? r.races.map((q) => ({ index: q.indexInRound, result: q.result || null })) : [];
}
function celFinalRoster() {
  const f = model.racesByKey.get('final:0');
  return f && f.roster ? f.roster.map((s) => s.marbleId) : null;
}
// Everything a result card says, from the authoritative result and bracket.
function celResultVm({ race, favId = followId, remain = remainingCount(), semis = null, finalRoster = undefined, preview = false }) {
  const level = CM.levelFor(race);
  const res = race.result;
  const w = res[0];
  const winner = celMarble(w.marbleId, w.marbleName, w.color);
  const vm = { level, key: race.key, preview, winner, mine: favId != null && favId === winner.id, remain, raceName: raceShort(race), fav: null, runnerUp: null, finalists: null };
  const sv = semis || (level === 2 ? celSemis() : null);
  const roster = finalRoster === undefined ? celFinalRoster() : finalRoster;
  if (level === 2) {
    vm.semis = sv;
    vm.finalists = CM.finalists(sv, roster).map((f) => ({ ...f, m: f.marbleId != null ? celMarble(f.marbleId, f.name) : null }));
    const ru = res[1];
    if (ru) {
      const st = CM.wildcardStatus(ru.marbleId, sv, roster);
      vm.runnerUp = { m: celMarble(ru.marbleId, ru.marbleName, ru.color), time: CM.fmtTime(ru.timeSec), state: st.state, line: st.line, mine: favId === ru.marbleId };
    }
  }
  // The favorite ran here and did not win: its real placing, and whether it is out.
  const row = favId != null && favId !== winner.id ? res.find((x) => x.marbleId === favId) : null;
  if (row) {
    const rank = row.rank || res.indexOf(row) + 1;
    const wc = level === 2 && rank === 2 ? CM.wildcardStatus(favId, sv, roster) : null;
    const stillIn = !!wc && (wc.state === 'leading' || wc.state === 'pending' || wc.state === 'confirmed');
    vm.fav = {
      m: celMarble(favId, row.marbleName, row.color),
      rank,
      out: !stillIn,
      title: `Your ${CM.tagOf(favId, row.marbleName)} finished ${ordinal(rank)}${row.timeSec == null ? ' (did not finish)' : ''}`,
      line: stillIn ? wc.line : CM.consolation({ rank, dnf: row.timeSec == null, level, wildcard: wc ? wc.state : null }),
    };
  } else if (level === 2 && favId != null && favId !== winner.id) {
    // The favorite was runner-up in another semifinal: this result moves its
    // chance at the wildcard, so the card says where that stands.
    // …and only while it was still in the running before this race: once it
    // is out, later cards do not repeat it.
    const wc = CM.wildcardStatus(favId, sv, roster);
    const before = CM.wildcardStatus(favId, sv.map((q) => (q.index === race.indexInRound ? { ...q, result: null } : q)), null);
    if (wc.state !== 'none' && (before.state === 'leading' || before.state === 'pending')) {
      const stillIn = wc.state === 'leading' || wc.state === 'pending' || wc.state === 'confirmed';
      const name = marbleNameOf(favId);
      vm.fav = {
        m: celMarble(favId, name),
        rank: 2,
        out: !stillIn,
        title: wc.state === 'confirmed' ? `Your ${CM.tagOf(favId, name)} is in the final` : stillIn ? `Your ${CM.tagOf(favId, name)} is still in it` : `Your ${CM.tagOf(favId, name)} is out`,
        line: stillIn ? wc.line : CM.consolation({ rank: 2, dnf: false, level, wildcard: wc.state }),
      };
    }
  }
  return vm;
}
function celFavHtml(f) {
  if (!f) return '';
  return (
    `<div class="cel-fav${f.out ? ' out' : ''}">${celBallHtml(f.m, 'sm')}<div class="cel-fav-t"><b>${esc(f.title)}</b><small>${esc(f.line)}</small></div>` +
    (f.out ? `<button class="btn sm primary" data-cel="cheer">Cheer for another racer</button>` : '') +
    `</div>`
  );
}
function celL1Html(vm) {
  const w = vm.winner;
  return (
    `<div class="cel-main"><div class="cel-art">${celBallHtml(w)}${CEL_CROWN}</div>` +
    `<div class="cel-txt">` +
    (vm.mine ? `<div class="cel-yours">Your marble advances!</div>` : '') +
    `<div class="cel-kicker">Qualifier winner<span>${esc(vm.raceName)}</span></div>` +
    `<div class="cel-name"><b>#${w.num}</b> ${esc(w.name)}</div>` +
    `<div class="cel-sub">Advances to the semifinals</div>` +
    `<div class="cel-count"><b>${vm.remain}</b> marbles remain</div>` +
    `</div></div>` +
    celFavHtml(vm.fav) +
    `<button class="cel-x" data-cel="skip" aria-label="Skip celebration" title="Skip celebration">✕</button>`
  );
}
function celFinalistsHtml(vm, intro = true) {
  return vm.finalists
    .map((f) => {
      if (f.confirmed && f.m) return `<li class="in${f.kind === 'wildcard' ? ' wc' : ''}${intro && f.m.id === vm.winner.id ? ' new' : ''}">${celBallHtml(f.m, 'xs')}<span><b>#${f.m.num}</b> ${esc(f.m.name)}</span>${f.kind === 'wildcard' ? '<i>wildcard</i>' : ''}</li>`;
      return `<li class="tbd"><span class="cel-dot" aria-hidden="true"></span><span>${f.kind === 'wildcard' ? esc(f.note || 'Fastest runner-up') : `Winner of Semifinal ${f.semi}`}</span></li>`;
    })
    .join('');
}
function celRunnerUpHtml(vm) {
  const r = vm.runnerUp;
  if (!r || (vm.fav && vm.fav.m.id === r.m.id)) return ''; // the favorite's own strip says it
  return `<div class="cel-ru ${r.state}"><span>Runner-up <b>#${r.m.num} ${esc(r.m.name)}</b> · ${esc(r.time)}</span><small>${esc(r.line)}</small></div>`;
}
function celL2Html(vm) {
  const w = vm.winner;
  return (
    `<div class="cel-main"><div class="cel-winwrap"><div class="cel-win" id="celWin">${w.img ? `<img src="${esc(w.img2x || w.img)}" alt="" decoding="async" onerror="this.remove()">` : `<span class="cel-ball" style="--c:${esc(w.color)}"></span>`}</div><div class="cel-ring" aria-hidden="true"></div><div class="cel-badge"><span aria-hidden="true">★</span> Finalist</div></div>` +
    `<div class="cel-txt">` +
    (vm.mine ? `<div class="cel-yours">Your marble is in the final!</div>` : '') +
    `<div class="cel-kicker">${esc(vm.raceName)} winner</div>` +
    `<div class="cel-head">Through to the final</div>` +
    `<div class="cel-name"><b>#${w.num}</b> ${esc(w.name)}</div>` +
    `<div class="cel-fin"><div class="cel-fin-h">The final so far</div><ul id="celFin">${celFinalistsHtml(vm)}</ul></div>` +
    `<div id="celRu">${celRunnerUpHtml(vm)}</div>` +
    `</div></div>` +
    `<div id="celFavSlot">${celFavHtml(vm.fav)}</div>` +
    `<button class="cel-x" data-cel="skip" aria-label="Skip celebration" title="Skip celebration">✕</button>`
  );
}

let _cel = null; // the result card on screen
let _celPending = 0; // …or about to be
let _celPendingVm = null;
function celResultActive() {
  return !!_cel;
}
// The 3D marble in the semifinal card's window: where on the page it goes.
function celWinRect() {
  const win = el('celWin');
  if (!win) return null;
  const a = win.getBoundingClientRect();
  const f = gameFrame.getBoundingClientRect();
  return { x: a.left - f.left, y: a.top - f.top, w: a.width, h: a.height };
}
function celSyncRect() {
  if (!_cel || !_cel.spot) return;
  const p = celPresent();
  const r = celWinRect();
  try { if (p && r) p.setRect(r); } catch {}
}
function celShowResult(vm, plan) {
  celEndResult(true);
  const box = el('cel'), card = el('celCard');
  if (!box || !card) return;
  const motion = plan.motion && !celReducedMotion();
  card.className = `cel-card l${vm.level}${vm.mine ? ' mine' : ''}${motion ? '' : ' still'}${vm.fav ? ' has-fav' : ''}`;
  card.innerHTML = vm.level === 1 ? celL1Html(vm) : celL2Html(vm);
  box.dataset.level = String(vm.level);
  // A first-time visitor's intro sits where the small card goes: step below it.
  box.classList.toggle('low', vm.level === 1 && !!el('pickHero') && !el('pickHero').hidden);
  box.hidden = false;
  void box.offsetWidth; // start the entrance from its first frame
  box.classList.add('show');
  _cel = { vm, spot: false, stopConfetti: null, timer: 0, extended: false, endAt: Date.now() + plan.durationMs };
  _cel.timer = setTimeout(() => celEndResult(), plan.durationMs);
  const w = vm.winner;
  if (vm.level === 2) hideMoment();
  if (vm.level === 2 && vm.fav && vm.fav.out && !vm.preview) markMomentSeen('wc-out');
  const say = vm.level === 1 ? `${CM.tagOf(w.id, w.name)} wins ${vm.raceName} and advances to the semifinals. ${vm.remain} marbles remain.` : `${CM.tagOf(w.id, w.name)} wins ${vm.raceName} and is through to the final.`;
  announce((vm.mine ? (vm.level === 1 ? 'Your marble advances! ' : 'Your marble is in the final! ') : '') + say + (vm.fav ? ` ${vm.fav.title}. ${vm.fav.line}` : ''));
  if (vm.level === 2 && motion && celCan3d() && !replaying) {
    // The winner itself, turning in the card's window (the artwork underneath
    // stays as the picture when there is no 3D to draw it).
    const p = celPresent();
    const r = celWinRect();
    let ok = false;
    try { ok = !!(r && p.start('spotlight', { marble: { color: w.color, skin: w.skin }, rect: r, mine: vm.mine })); } catch {}
    if (ok) {
      _cel.spot = true;
      card.classList.add('has-3d');
      // The card is still easing into place: keep the 3D window on it until it has settled.
      const c = _cel, until = performance.now() + 600;
      const follow = () => {
        if (_cel !== c) return;
        celSyncRect();
        if (performance.now() < until) requestAnimationFrame(follow);
      };
      requestAnimationFrame(follow);
    }
  }
  if (motion) {
    const cr = card.getBoundingClientRect();
    const n = (vm.level === 1 ? 34 : 70) * (vm.mine ? 1.5 : 1);
    const cv = el('celConfetti');
    _cel.stopConfetti = celConfetti(cv, {
      colors: celPaletteNow(w),
      lifeMs: vm.level === 1 ? 1900 : 2600,
      bursts:
        vm.level === 1
          ? [{ x: cr.left + 60, y: cr.top + 30, n, power: 8, spread: 2.2, delay: 260 }]
          : [
              { x: cr.left + 12, y: cr.top + 40, n: n / 2, power: 11, angle: -Math.PI * 0.62, spread: 1.1, delay: 380 },
              { x: cr.right - 12, y: cr.top + 40, n: n / 2, power: 11, angle: -Math.PI * 0.38, spread: 1.1, delay: 380 },
              ...(vm.mine ? [{ x: cr.left + cr.width / 2, y: cr.top + 10, n: 40, power: 12, spread: 2.6, delay: 1500 }] : []),
            ],
    });
  }
  celSfx(vm.level === 1 ? 'chime' : 'fanfareShort');
  if (motion) setTimeout(() => { if (_cel && _cel.vm === vm) celSfx('confetti'); }, vm.level === 1 ? 260 : 380);
  renderPreRace();
}
// The bracket moved while the card is up (the final was drawn): say so on it.
// Is a semifinal card telling (or about to tell) the favorite's wildcard story?
function celCardTellsWildcard() {
  if (_cel) return _cel.vm.level === 2 && !_cel.vm.preview && !!_cel.vm.fav;
  return !!(_celPending && _celPendingVm && _celPendingVm.level === 2 && !_celPendingVm.preview);
}
// True when a semifinal card is on screen or about to be (it carries the news).
function celRefreshResult() {
  if (!_cel) return !!(_celPending && _celPendingVm && _celPendingVm.level === 2 && !_celPendingVm.preview);
  if (_cel.vm.level !== 2 || _cel.vm.preview) return false;
  const race = model.racesByKey.get(_cel.vm.key);
  if (!race || !race.result) return false;
  const vm = celResultVm({ race });
  celApplyResultUpdate(vm);
  // News for the favorite deserves the time to be read (never past the gate).
  if (vm.fav) {
    const b = celBudgetMs();
    const until = Math.min(Date.now() + 6000, b == null ? Infinity : Date.now() + b - CM.GATE_MARGIN_MS);
    if (until > _cel.endAt) {
      _cel.endAt = until;
      clearTimeout(_cel.timer);
      _cel.timer = setTimeout(() => celEndResult(), until - Date.now());
    }
  }
  return true;
}
function celApplyResultUpdate(vm) {
  if (!_cel) return;
  const was = JSON.stringify([_cel.vm.finalists, _cel.vm.runnerUp, _cel.vm.fav]);
  if (JSON.stringify([vm.finalists, vm.runnerUp, vm.fav]) === was) return;
  const before = _cel.vm.finalists.find((f) => f.kind === 'wildcard');
  _cel.vm = Object.assign(_cel.vm, { finalists: vm.finalists, runnerUp: vm.runnerUp, fav: vm.fav });
  const fin = el('celFin'), ru = el('celRu'), fs = el('celFavSlot');
  if (fin) fin.innerHTML = celFinalistsHtml(_cel.vm, false);
  if (ru) ru.innerHTML = celRunnerUpHtml(_cel.vm);
  if (fs) fs.innerHTML = celFavHtml(_cel.vm.fav);
  if (_cel.vm.fav && _cel.vm.fav.out && !_cel.vm.preview) markMomentSeen('wc-out');
  const now = vm.finalists.find((f) => f.kind === 'wildcard');
  if (now && now.confirmed && !(before && before.confirmed)) {
    const li = fin && fin.querySelector('li.wc');
    if (li) li.classList.add('new', 'now');
    celSfx('chime');
    announce(`${CM.tagOf(now.m.id, now.m.name)} takes the wildcard place in the final.`);
  }
  celSyncRect();
}
function celEndResult(now = false) {
  clearTimeout(_celPending);
  _celPending = 0;
  _celPendingVm = null;
  const c = _cel;
  if (!c) return;
  _cel = null;
  if (c.vm.preview) celPreviewOver();
  clearTimeout(c.timer);
  if (c.stopConfetti) c.stopConfetti();
  if (c.spot) { try { const p = celPresent(); if (p && p.active() === 'spotlight') p.stop(); } catch {} }
  const box = el('cel');
  box.classList.remove('show');
  if (now) box.hidden = true;
  else setTimeout(() => { if (!_cel) box.hidden = true; }, 320);
  renderPreRace();
}
// How long this screen has before the next race needs the stage.
function celBudgetMs() {
  const cur = currentRace();
  // (A race already on the stage is not a start to make room for.)
  if (cur && !cur.result && cur.scheduledStart && !startedRaces.has(cur.key)) return toLocal(cur.scheduledStart) - Date.now();
  return null;
}
// The next start became known (or moved): nothing may outstay it.
function celRebudget() {
  const b = celBudgetMs();
  if (_cel && b != null) {
    const leave = Date.now() + Math.max(0, b - CM.GATE_MARGIN_MS);
    if (leave < _cel.endAt) {
      _cel.endAt = leave;
      clearTimeout(_cel.timer);
      _cel.timer = setTimeout(() => celEndResult(), Math.max(0, leave - Date.now()));
    }
  }
  cerRebudget();
}
// A result just came in on this screen.
function celOnResult(race) {
  const level = CM.levelFor(race);
  if (!level || !race.result || !race.result[0]) return;
  if (level === 3) return cerBegin('live');
  const tag = 'result:' + race.key;
  if (celSeen(tag)) return;
  celMarkSeen(tag);
  if (replaying) return; // watching a replay: the live result is on the board, not over the replay
  if (celArtOn()) return; // Art Mode: no result cards
  const vm = celResultVm({ race });
  celQueueResult(vm);
}
function celQueueResult(vm) {
  celWarmPalette(vm.winner);
  // A card that carries the favorite's own result stays long enough to be read.
  const plan = CM.cardPlan({ level: vm.level, mine: vm.mine, budgetMs: celBudgetMs(), reducedMotion: celReducedMotion(), wantMs: vm.fav ? (vm.fav.out ? 10000 : 8000) : null });
  if (!plan.show) {
    // No room for the card: a favorite's result is still said, in a line.
    if (vm.fav) showToast(`${vm.fav.title} — ${vm.fav.line}`, vm.fav.m.color, vm.fav.m.id, 3200);
    return;
  }
  const favLine = (v) => { if (v.fav) showToast(`${v.fav.title} — ${v.fav.line}`, v.fav.m.color, v.fav.m.id, 3200); };
  clearTimeout(_celPending);
  _celPendingVm = vm;
  _celPending = setTimeout(() => {
    _celPending = 0;
    _celPendingVm = null;
    // The bracket may have moved during the pause (the final drawn): say what is true now.
    if (!vm.preview) {
      const race = model.racesByKey.get(vm.key);
      if (race && race.result && race.result[0]) vm = celResultVm({ race });
    }
    // Re-check the room now: the next race may have been announced meanwhile.
    const b = celBudgetMs();
    let p = plan;
    if (b != null) {
      p = CM.cardPlan({ level: vm.level, mine: vm.mine, budgetMs: b + plan.delayMs, reducedMotion: celReducedMotion(), wantMs: vm.fav ? (vm.fav.out ? 10000 : 8000) : null });
      if (!p.show) return favLine(vm);
      p = { ...p, durationMs: Math.min(p.durationMs, b - CM.GATE_MARGIN_MS) };
      if (p.durationMs < CM.CARD[vm.level].minMs) return favLine(vm);
    }
    celShowResult(vm, p);
  }, plan.delayMs);
}
{
  const card = document.getElementById('celCard'); // (the viewer's el() is not loaded yet)
  if (card) {
    card.addEventListener('click', (e) => {
      const b = e.target.closest('[data-cel]');
      if (!b) return;
      const act = b.dataset.cel;
      const preview = _cel && _cel.vm.preview;
      celEndResult();
      if (act === 'cheer' && !preview) openPicker({ tab: 'alive', cheer: true });
    });
    // Reaching for the card keeps it there a little longer — never past the gate.
    const hold = () => {
      if (!_cel || _cel.extended) return;
      _cel.extended = true;
      const b = celBudgetMs();
      const until = Math.min(Date.now() + 6000, b == null ? Infinity : Date.now() + b - CM.GATE_MARGIN_MS);
      if (until > _cel.endAt) {
        _cel.endAt = until;
        clearTimeout(_cel.timer);
        _cel.timer = setTimeout(() => celEndResult(), until - Date.now());
      }
    };
    card.addEventListener('pointerenter', hold);
    card.addEventListener('focusin', hold);
  }
  window.addEventListener('resize', celSyncRect);
}

// =============================================================================
// LEVEL 3 — the championship ceremony
// =============================================================================
// Two parts on one clock (CM.CUES): the podium scene in the game's
// presentation stage, with captions here; then the title card. A screen that
// cannot or should not show the scene (no 3D, reduced motion, too late, too
// little time) gets the title card alone.
let _cer = null;
let _cerPending = 0;
let _cerLiveRevealAt = 0;
function cerActive() {
  return !!_cer;
}
// A result card or the ceremony has the stage, or is about to (each waits a
// beat after the finish before it comes up).
function celStageBusy() {
  return !!(_cel || _celPending || _cer || _cerPending);
}
function cerFinal() {
  return model.racesByKey.get('final:0') || null;
}
// When the stage is needed again, as far as this screen can know.
function cerNextAt() {
  if (model.nextAt) return model.nextAt;
  const cur = currentRace();
  if (cur && !cur.result && cur.scheduledStart && cur.roundKey !== 'final') return toLocal(cur.scheduledStart);
  return null;
}
function cerVm({ final = cerFinal(), favId = followId, tournamentId = model.tournamentId, champion = model.champion, road = null, career = undefined, preview = false, witnessed = null } = {}) {
  const res = final.result;
  const order = res.map((r, i) => ({ rank: r.rank || i + 1, m: celMarble(r.marbleId, r.marbleName, r.color), time: CM.fmtTime(r.timeSec), dnf: r.timeSec == null }));
  const champ = order[0].m;
  const confirmed = !!(champion && champion.id === champ.id);
  const mine = favId != null && favId === champ.id;
  const steps = (road || roadFor(champ.id)).map((p) => ({
    label: raceShort(p.race),
    place: p.rank ? ordinal(p.rank) : '—',
    time: p.timeSec == null ? 'DNF' : Number(p.timeSec).toFixed(2) + ' s',
    note: p.race.roundKey === 'semis' && p.rank === 2 ? 'wildcard' : '',
  }));
  // Lifetime record, counting this title once (see CM.lifetimeTitles).
  let stats = null;
  const c = career === undefined ? (_careersState === 'ok' && _careers ? _careers.get(champ.id) || { races: 0, wins: 0, titles: 0 } : null) : career;
  if (c) {
    const fresh = career !== undefined || (model.completedAt != null && _careersDataAt >= model.completedAt);
    const titles = CM.lifetimeTitles({ titles: c.titles || 0, dataAt: fresh ? 1 : 0, completedAt: fresh ? 0 : 1 });
    // Figures from before this tournament: its races are not in them yet.
    const s = UI.careerStats(c);
    stats = { titles, fresh, wins: fresh ? s.wins : null, races: fresh ? s.races : null, winPct: fresh ? s.winPct : null };
  }
  let fav = null;
  if (favId != null && !mine) {
    const row = res.find((x) => x.marbleId === favId);
    const name = marbleNameOf(favId);
    if (row) {
      const rank = row.rank || res.indexOf(row) + 1;
      fav = { m: celMarble(favId, name, row.color), title: `Your ${CM.tagOf(favId, name)} finished ${ordinal(rank)} in the final`, line: CM.consolation({ rank, dnf: row.timeSec == null, level: 3 }) };
    } else {
      const e = eliminationInfo(favId);
      fav = { m: celMarble(favId, name), title: e ? `Your ${CM.tagOf(favId, name)} went out in ${raceShort(e.race)}${e.rank ? ` (${ordinal(e.rank)})` : ''}` : `Your ${CM.tagOf(favId, name)} did not get a race this time`, line: 'It is back next tournament.' };
    }
  }
  const seenWins = mine ? (witnessed != null ? witnessed : CM.witnessedCount(celWitnessed(), champ.id)) : 0;
  return { preview, tournamentId, order, champ, confirmed, mine, steps, stats, fav, seenWins, final };
}
function cerCardHtml(vm) {
  const c = vm.champ, s = vm.stats;
  const stat = (v, label) => `<div class="cer-stat"><b>${v == null ? '…' : v}</b><span>${label}</span></div>`;
  const titles = s ? CM.titlesLine(s.titles) : '';
  return (
    `<div class="cer-kicker" id="cerKicker">Tournament #${esc(vm.tournamentId)}</div>` +
    (vm.mine ? `<div class="cer-yours">Your marble is the champion!</div>` : '') +
    `<h2 class="cer-title" id="cerTitle">${vm.confirmed ? 'World champion' : 'Winner of the final'}</h2>` +
    `<div class="cer-hero"><div class="cer-art">${celBallHtml(c, 'xl')}${CEL_CROWN}<span class="cer-rays" aria-hidden="true"></span></div>` +
    `<div class="cer-who"><div class="cer-num">#${c.num}</div><div class="cer-name">${esc(c.name)}</div>` +
    (titles ? `<div class="cer-titles"><span aria-hidden="true">🏆</span> ${esc(titles)}</div>` : '') +
    `</div></div>` +
    `<div class="cer-cols">` +
    `<section class="cer-sec"><h3>Finishing order</h3><ol class="cer-order">` +
    vm.order.map((r) => `<li class="${r.rank === 1 ? 'first' : ''}${vm.fav && vm.fav.m.id === r.m.id ? ' yours' : ''}"><span class="cer-pos">${r.rank}</span>${celBallHtml(r.m, 'xs')}<span class="cer-on"><b>#${r.m.num}</b> ${esc(r.m.name)}</span><span class="cer-time">${r.dnf ? 'DNF' : esc(r.time)}</span></li>`).join('') +
    `</ol></section>` +
    `<section class="cer-sec"><h3>Road to victory</h3><ol class="cer-road">` +
    vm.steps.map((p) => `<li><span class="cer-rl">${esc(p.label)}</span><b>${esc(p.place)}${p.note ? ` <i>${esc(p.note)}</i>` : ''}</b><span class="cer-time">${esc(p.time)}</span></li>`).join('') +
    `</ol>` +
    (s
      ? `<h3 class="cer-h2">${vm.mine ? 'Its record now' : 'Career'}</h3><div class="cer-stats${vm.mine ? ' mine' : ''}">${stat(s.titles, s.titles === 1 ? 'title' : 'titles')}${stat(s.wins, 'race wins')}${stat(s.races, 'races')}${stat(s.winPct == null ? null : s.winPct + '%', 'win rate')}</div>`
      : '') +
    `</section></div>` +
    (vm.mine && vm.seenWins > 0 ? `<div class="cer-witness">Saved on this device — you have now watched it win ${vm.seenWins} championship${vm.seenWins === 1 ? '' : 's'}.</div>` : '') +
    (vm.fav ? `<div class="cel-fav cer-fav">${celBallHtml(vm.fav.m, 'sm')}<div class="cel-fav-t"><b>${esc(vm.fav.title)}</b><small>${esc(vm.fav.line)}</small></div></div>` : '') +
    `<div class="cer-actions">` +
    `<button class="btn primary" data-cer="share">Share victory</button>` +
    (cerReplayable(vm) ? `<button class="btn" data-cer="replay">Watch replay</button>` : '') +
    `<a class="btn" data-cer="profile" href="/gallery#${c.id}" target="_blank" rel="noopener">View champion profile</a>` +
    `<button class="btn quiet" data-cer="skip">${vm.preview ? 'Close preview' : 'Skip celebration'}</button>` +
    `</div>`
  );
}
function cerReplayable(vm) {
  if (vm.preview) return false;
  return UI.replayRequest({ mode, rendererState, race: vm.final, msToLive: Infinity }).action !== 'unavailable';
}
const CER_CAPTIONS = (vm) => {
  const o = vm.order, C = CM.CUES;
  const who = (r) => (r ? `<b>#${r.m.num}</b> ${esc(r.m.name)}` : '');
  return [
    { from: C.reveal + 0.15, to: C.third, k: `Tournament #${esc(vm.tournamentId)}`, t: 'The podium' },
    { from: C.third, to: C.second, k: 'Third place', t: who(o[2]), c: o[2] && o[2].m.color },
    { from: C.second, to: C.first, k: 'Second place', t: who(o[1]), c: o[1] && o[1].m.color },
    { from: C.first, to: C.trophy, k: 'First place', t: who(o[0]), c: o[0].m.color },
    { from: C.trophy, to: C.card, k: vm.mine ? 'Your marble is the champion!' : 'Champion', t: who(o[0]), c: '#ffcf5c', big: true },
  ].filter((x) => x.t);
};
// Start the ceremony for this screen, if it has not had it and there is room.
//   'live' — this screen watched the final finish: begins after the usual pause.
//   'late' — the result was already in when this screen caught up (a new
//            visitor, a reconnect): joins where everyone else is by now.
function cerBegin(source, preview = null) {
  if (_cer || _cerPending) return;
  const final = preview ? preview.final : cerFinal();
  if (!final || !final.result || !final.result[0]) return;
  if (!preview) {
    if (celSeen('final')) return;
    if (source === 'live') {
      _cerLiveRevealAt = Date.now();
      _cerPending = setTimeout(() => { _cerPending = 0; cerStart('live', null); }, CM.CEREMONY.delayMs);
      return;
    }
    // A screen that has only just opened: its 3D view is still loading. If
    // the podium scene would still be playing, wait for the view and join it
    // there (each look re-checks the time left; too late, and it is the card).
    if (rendererState !== 'ready' && rendererState !== 'failed' && !celReducedMotion() && !replaying) {
      const plan = CM.ceremonyPlan({ nowMs: Date.now(), revealAtMs: final.revealedAt ? toLocal(final.revealedAt) : null, nextAtMs: cerNextAt(), seen: false, reducedMotion: false, can3d: true });
      if (plan.mode === 'stage') {
        _cerPending = setTimeout(() => { _cerPending = 0; cerBegin('late'); }, 300);
        return;
      }
    }
  }
  cerStart(source, preview);
}
function cerStart(source, preview) {
  if (_cer) return;
  const final = preview ? preview.final : cerFinal();
  if (!final || !final.result) return;
  const now = Date.now();
  const revealAt = preview ? now - CM.CEREMONY.delayMs - (preview.offsetSec || 0) * 1000 : source === 'live' ? _cerLiveRevealAt : final.revealedAt ? toLocal(final.revealedAt) : null;
  const nextAt = preview ? (preview.roomMs != null ? now + preview.roomMs : null) : cerNextAt();
  const plan = CM.ceremonyPlan({ nowMs: now, revealAtMs: revealAt, nextAtMs: nextAt, seen: false, reducedMotion: celReducedMotion() || !!(preview && preview.reduced), can3d: celCan3d() && !replaying && !(preview && preview.cardOnly) });
  if (plan.mode === 'none') return;
  if (!preview) celMarkSeen('final'); // from here on a refresh or a reconnect does not replay it
  celEndResult(true);
  hideMoment();
  const vm = preview ? cerVm(preview.vm) : cerVm();
  for (const r of vm.order) celWarmPalette(r.m);
  const box = el('cer');
  _cer = { vm, plan, preview: !!preview, source, stage: plan.mode === 'stage', offset: plan.mode === 'stage' ? plan.offsetSec : 0, speed: plan.speed || 1, startedAt: performance.now(), stageOn: false, stageOver: false, cardOn: false, raf: 0, holdTimer: 0, stopConfetti: null, caption: -1, joined: !!plan.joined };
  document.body.classList.add('cer-on');
  box.hidden = false;
  box.className = 'cer' + (vm.mine ? ' mine' : '') + (_cer.stage ? ' staging' : ' card-only');
  el('cerCard').hidden = true;
  el('cerCaption').classList.remove('show');
  el('cerCurtain').style.opacity = _cer.stage ? (_cer.joined ? '1' : '0') : '';
  void box.offsetWidth;
  box.classList.add('show');
  renderPreRace();
  cerWitness();
  if (_cer.stage) _cer.raf = requestAnimationFrame(cerTick);
  else cerShowCard();
  cerRebudget();
}
function cerClock() {
  return _cer.offset + ((performance.now() - _cer.startedAt) / 1000) * _cer.speed;
}
function cerTick() {
  const c = _cer;
  if (!c) return;
  const C = CM.CUES;
  const p = celPresent();
  // Once the scene is on, its own clock is the clock (one clock, no drift).
  let t = cerClock();
  if (c.stageOn && !c.stageOver) {
    let pt = null;
    try { pt = p && p.active() === 'ceremony' ? p.time() : null; } catch {}
    if (pt == null) {
      // The scene is gone (a race took the stage, or the frame reloaded).
      c.stageOver = true;
      if (!c.cardOn) cerShowCard();
    } else t = pt;
  }
  const seg = (a, b) => Math.max(0, Math.min(1, (t - a) / (b - a)));
  // The curtain: down over the finish line, up on the podium.
  const curtain = el('cerCurtain');
  if (c.joined) curtain.style.opacity = String(1 - Math.max(0, Math.min(1, (performance.now() - c.startedAt - 150) / 450)));
  else curtain.style.opacity = String(Math.min(seg(0, 0.6), 1 - seg(C.reveal, C.reveal + 0.85)));
  if (!c.stageOn && !c.stageOver && (c.joined || t >= C.scene)) {
    const v = c.vm;
    let ok = false;
    try {
      ok = !!p.start('ceremony', {
        podium: v.order.slice(0, 3).map((r) => ({ rank: r.rank, color: r.m.color, skin: r.m.skin })),
        palette: CM.ceremonyPalette((_celPal.get(v.champ.id) || []).concat([v.champ.color])),
        mine: v.mine,
        t,
        speed: c.speed,
      });
    } catch {}
    if (ok) c.stageOn = true;
    else {
      // No scene after all: straight to the title card.
      c.stageOver = true;
      c.stage = false;
      el('cer').classList.remove('staging');
      el('cer').classList.add('card-only');
      curtain.style.opacity = '';
      cerShowCard();
      return;
    }
  }
  // Captions.
  if (!c.cardOn) {
    const caps = c.caps || (c.caps = CER_CAPTIONS(c.vm));
    const i = caps.findIndex((x) => t >= x.from && t < x.to);
    if (i !== c.caption) {
      c.caption = i;
      const cap = el('cerCaption');
      if (i < 0) cap.classList.remove('show');
      else {
        const x = caps[i];
        cap.innerHTML = `<span class="cer-cap-k">${x.k}</span><span class="cer-cap-t">${x.t}</span>`;
        cap.style.setProperty('--cap', x.c || '#ffcf5c');
        cap.classList.toggle('big', !!x.big);
        cap.classList.remove('show');
        void cap.offsetWidth;
        cap.classList.add('show');
        announce(`${x.k}: ${x.t.replace(/<[^>]+>/g, '')}`);
      }
    }
  }
  if (!c.cardOn && t >= C.card) cerShowCard();
  if (c.stageOn && !c.stageOver && t >= C.end) cerReleaseStage();
  if (c.stageOver && c.cardOn) return; // nothing left to animate from here
  c.raf = requestAnimationFrame(cerTick);
}
// The podium scene is done: give the stage (and its GPU memory) back.
function cerReleaseStage() {
  const c = _cer;
  if (!c || c.stageOver) return;
  c.stageOver = true;
  el('cer').classList.add('solid');
  setTimeout(() => {
    try { const p = celPresent(); if (p && p.active() === 'ceremony') p.stop(); } catch {}
  }, 450); // after the card's backdrop has closed over it
}
function cerShowCard() {
  const c = _cer;
  if (!c || c.cardOn) return;
  c.cardOn = true;
  const card = el('cerCard');
  card.innerHTML = cerCardHtml(c.vm);
  card.hidden = false;
  el('cerCaption').classList.remove('show');
  el('cer').classList.add('carded');
  announce(`Tournament ${c.vm.tournamentId}. ${c.vm.mine ? 'Your marble is the champion! ' : ''}${c.vm.confirmed ? 'World champion' : 'Winner of the final'}: ${CM.tagOf(c.vm.champ.id, c.vm.champ.name)}.`);
  if (!c.stage) {
    // Card alone: its own small flourish (none with reduced motion).
    celSfx('fanfareShort');
    const cv = el('cerConfetti');
    const W = window.innerWidth;
    c.stopConfetti = celConfetti(cv, {
      colors: CM.ceremonyPalette((_celPal.get(c.vm.champ.id) || []).concat([c.vm.champ.color])),
      lifeMs: 3200,
      bursts: [
        { x: W * 0.12, y: window.innerHeight * 0.55, n: c.vm.mine ? 90 : 60, power: 15, angle: -Math.PI * 0.36, spread: 0.9, delay: 250 },
        { x: W * 0.88, y: window.innerHeight * 0.55, n: c.vm.mine ? 90 : 60, power: 15, angle: -Math.PI * 0.64, spread: 0.9, delay: 250 },
      ],
    });
    if (!celReducedMotion()) setTimeout(() => { if (_cer === c) celSfx('confetti'); }, 250);
  }
}
// The champion became official, or its record arrived: bring the card up to date.
function cerRefresh() {
  const c = _cer;
  if (!c || c.preview) return;
  const final = cerFinal();
  if (!final || !final.result) return;
  c.vm = cerVm();
  cerWitness();
  if (!c.cardOn) return;
  const card = el('cerCard');
  const focused = document.activeElement && card.contains(document.activeElement) ? document.activeElement.dataset.cer : null;
  const top = card.scrollTop;
  card.innerHTML = cerCardHtml(c.vm);
  card.scrollTop = top;
  if (focused) {
    const b = card.querySelector(`[data-cer="${focused}"]`);
    if (b) try { b.focus({ preventScroll: true }); } catch {}
  }
}
// The favorite is champion, officially: keep a record of having seen it.
function cerWitness() {
  const c = _cer;
  if (!c || c.preview || !c.vm.mine || !c.vm.confirmed) return;
  const entry = { key: celTourKey(), tournamentId: model.tournamentId, marbleId: c.vm.champ.id, name: c.vm.champ.name, at: Date.now() };
  const r = CM.addWitness(celWitnessed(), entry);
  if (r.added) {
    if (mode === 'server') celWrite('mrWitnessed', r.list);
    else _celMem.witnessed = r.list;
    c.vm.seenWins = CM.witnessedCount(r.list, c.vm.champ.id);
  }
}
// The stage is needed at a known time: the ceremony is gone before then.
function cerRebudget() {
  const c = _cer;
  if (!c || c.preview) return;
  const nextAt = cerNextAt();
  clearTimeout(c.holdTimer);
  if (nextAt == null) return;
  const ms = nextAt - Date.now() - CM.CEREMONY.leaveMs;
  if (ms <= 0) return cerEnd('time');
  c.holdTimer = setTimeout(() => cerEnd('time'), ms);
  // Not enough time left for the rest of the podium scene: go to the card now.
  if (c.stage && !c.cardOn) {
    const stageLeft = ((CM.CUES.card - cerClock()) * 1000) / c.speed;
    if (stageLeft + CM.CEREMONY.minCardMs > ms) cerShowCard();
  }
}
function cerEnd(why) {
  clearTimeout(_cerPending);
  _cerPending = 0;
  const c = _cer;
  if (!c) return;
  _cer = null;
  if (c.preview) celPreviewOver();
  cancelAnimationFrame(c.raf);
  clearTimeout(c.holdTimer);
  if (c.stopConfetti) c.stopConfetti();
  try { const p = celPresent(); if (p && p.active() === 'ceremony') p.stop(); } catch {}
  const box = el('cer');
  box.classList.remove('show');
  document.body.classList.remove('cer-on');
  const done = () => { if (!_cer) { box.hidden = true; el('cerCard').innerHTML = ''; } };
  if (why === 'race' || why === 'new') done();
  else setTimeout(done, 380);
  renderPreRace();
}
// The title card again, on request (it is never replayed on its own).
function cerReopenCard() {
  if (_cer || !model.champion) return;
  const final = cerFinal();
  if (!final || !final.result) return;
  const vm = cerVm();
  _cer = { vm, plan: { mode: 'card' }, preview: false, source: 'manual', stage: false, offset: 0, speed: 1, startedAt: performance.now(), stageOn: false, stageOver: true, cardOn: false, raf: 0, holdTimer: 0, stopConfetti: null, caption: -1, joined: false, quiet: true };
  document.body.classList.add('cer-on');
  const box = el('cer');
  box.hidden = false;
  box.className = 'cer card-only quiet' + (vm.mine ? ' mine' : '');
  void box.offsetWidth;
  box.classList.add('show');
  _cer.cardOn = true;
  const card = el('cerCard');
  card.innerHTML = cerCardHtml(vm);
  card.hidden = false;
  box.classList.add('carded');
  renderPreRace();
  cerRebudget();
  try { card.querySelector('[data-cer="skip"]').focus({ preventScroll: true }); } catch {}
}
// Anything that must give the stage back at once.
function celStopAll(why) {
  celEndResult(true);
  cerEnd(why);
}
// Is a celebration covering the stage (so the between-races card should wait)?
function celCoversStage() {
  return !!_cer || (!!_cel && _cel.vm.level === 2);
}

// ---- share victory: a 1080×1350 picture -------------------------------------
function celLoadImage(src) {
  return new Promise((resolve) => {
    if (!src) return resolve(null);
    const im = new Image();
    im.onload = () => resolve(im);
    im.onerror = () => resolve(null);
    im.src = src;
  });
}
async function celShareCanvas(vm) {
  const W = 1080, H = 1350;
  const cv = document.createElement('canvas');
  cv.width = W; cv.height = H;
  const g = cv.getContext('2d');
  const sans = '"Avenir Next", "Segoe UI", system-ui, -apple-system, "Helvetica Neue", Arial, sans-serif';
  // Stage: warm dark, a pool of light, table-top grain.
  const bg = g.createLinearGradient(0, 0, 0, H);
  bg.addColorStop(0, '#1b120c'); bg.addColorStop(0.55, '#2a1a10'); bg.addColorStop(1, '#120c08');
  g.fillStyle = bg; g.fillRect(0, 0, W, H);
  const pool = g.createRadialGradient(W / 2, 600, 40, W / 2, 600, 660);
  pool.addColorStop(0, 'rgba(255,190,96,0.42)'); pool.addColorStop(0.5, 'rgba(255,160,70,0.14)'); pool.addColorStop(1, 'rgba(255,160,70,0)');
  g.fillStyle = pool; g.fillRect(0, 0, W, H);
  g.globalAlpha = 0.07; g.strokeStyle = '#ffd9a0'; g.lineWidth = 2;
  for (let i = 0; i < 46; i++) {
    const y = 20 + i * 30 + Math.sin(i * 1.7) * 6;
    g.beginPath(); g.moveTo(-20, y);
    g.bezierCurveTo(W * 0.3, y + 14 * Math.sin(i * 0.9), W * 0.7, y - 12 * Math.cos(i * 1.3), W + 20, y + 6);
    g.stroke();
  }
  g.globalAlpha = 1;
  // Confetti in the marble's colours.
  const pal = CM.ceremonyPalette((_celPal.get(vm.champ.id) || []).concat([vm.champ.color]));
  for (let i = 0; i < 90; i++) {
    const r = (k) => { const x = Math.sin((i + 1) * 12.9898 + k * 78.233) * 43758.5453; return x - Math.floor(x); };
    const x = r(1) * W, y = 310 + r(2) * 690;
    if (Math.hypot(x - W / 2, y - 620) < 290 || (y > 850 && Math.abs(x - W / 2) < 330)) continue; // clear of the marble and its name
    g.save(); g.translate(x, y); g.rotate(r(3) * 6.28); g.globalAlpha = 0.55 + r(4) * 0.4;
    g.fillStyle = pal[Math.floor(r(5) * pal.length) % pal.length];
    g.fillRect(-11, -7 * (0.4 + r(6) * 0.6), 22, 14 * (0.4 + r(6) * 0.6));
    g.restore();
  }
  g.textAlign = 'center';
  // Header.
  g.fillStyle = '#f2e3c6'; g.font = `800 34px ${sans}`;
  if ('letterSpacing' in g) g.letterSpacing = '8px';
  g.fillText('MARBLERUN.FUN', W / 2, 92);
  g.fillStyle = '#ffcf5c'; g.font = `800 40px ${sans}`;
  g.fillText(`TOURNAMENT #${vm.tournamentId}`, W / 2, 168);
  if ('letterSpacing' in g) g.letterSpacing = '4px';
  g.fillStyle = '#fff6e0'; g.font = `900 92px ${sans}`;
  g.fillText(vm.confirmed ? 'WORLD CHAMPION' : 'WINNER OF THE FINAL', W / 2, 268, W - 90);
  if ('letterSpacing' in g) g.letterSpacing = '0px';
  // The marble, in a gold ring, crowned.
  const cx = W / 2, cy = 622, R = 198;
  g.save();
  g.shadowColor = 'rgba(0,0,0,0.6)'; g.shadowBlur = 50; g.shadowOffsetY = 24;
  const ring = g.createLinearGradient(cx - R, cy - R, cx + R, cy + R);
  ring.addColorStop(0, '#ffe9a3'); ring.addColorStop(0.5, '#f4bd3a'); ring.addColorStop(1, '#b97a10');
  g.fillStyle = ring; g.beginPath(); g.arc(cx, cy, R + 16, 0, Math.PI * 2); g.fill();
  g.restore();
  g.save();
  g.beginPath(); g.arc(cx, cy, R, 0, Math.PI * 2); g.clip();
  const ball = g.createRadialGradient(cx - R * 0.35, cy - R * 0.4, R * 0.1, cx, cy, R);
  ball.addColorStop(0, '#ffffff'); ball.addColorStop(0.25, vm.champ.color); ball.addColorStop(1, '#1a1208');
  g.fillStyle = ball; g.fillRect(cx - R, cy - R, R * 2, R * 2);
  const art = await celLoadImage(vm.champ.img2x || vm.champ.img);
  if (art) {
    const z = 1.34; // the artwork has a margin round the marble (the same zoom as the site's round avatars)
    g.drawImage(art, cx - R * z, cy - R * z, R * 2 * z, R * 2 * z);
  }
  g.restore();
  // Crown.
  g.save();
  g.translate(cx, cy - R - 58); g.rotate(-0.06);
  const cg = g.createLinearGradient(0, -70, 0, 60);
  cg.addColorStop(0, '#ffe9a3'); cg.addColorStop(0.55, '#f4bd3a'); cg.addColorStop(1, '#c98a14');
  g.fillStyle = cg; g.strokeStyle = '#7a4d08'; g.lineWidth = 6; g.lineJoin = 'round';
  g.beginPath();
  g.moveTo(-104, 52); g.lineTo(-116, -40); g.lineTo(-58, 6); g.lineTo(0, -70); g.lineTo(58, 6); g.lineTo(116, -40); g.lineTo(104, 52); g.closePath();
  g.fill(); g.stroke();
  g.fillStyle = '#fff3c7';
  for (const [x, y] of [[-116, -40], [0, -70], [116, -40]]) { g.beginPath(); g.arc(x, y, 12, 0, Math.PI * 2); g.fill(); g.stroke(); }
  g.fillStyle = '#e04632'; g.beginPath(); g.arc(0, 18, 12, 0, Math.PI * 2); g.fill();
  g.restore();
  // Name.
  g.fillStyle = '#ffcf5c'; g.font = `900 64px ${sans}`;
  g.fillText(`#${vm.champ.num}`, W / 2, 906);
  g.fillStyle = '#ffffff'; g.font = `900 96px ${sans}`;
  g.fillText(vm.champ.name, W / 2, 996, W - 100);
  // Career figures.
  const s = vm.stats;
  const cells = [];
  if (s) {
    cells.push([String(s.titles), s.titles === 1 ? 'TITLE' : 'TITLES']);
    if (s.wins != null) cells.push([String(s.wins), 'RACE WINS'], [String(s.races), 'RACES'], [s.winPct + '%', 'WIN RATE']);
  }
  if (cells.length) {
    const cw = Math.min(230, (W - 120) / cells.length), x0 = W / 2 - (cw * cells.length) / 2;
    cells.forEach(([v, label], i) => {
      const x = x0 + cw * i + cw / 2;
      g.fillStyle = 'rgba(255,255,255,0.07)';
      g.beginPath(); g.roundRect ? g.roundRect(x - cw / 2 + 8, 1036, cw - 16, 118, 16) : g.rect(x - cw / 2 + 8, 1036, cw - 16, 118); g.fill();
      g.fillStyle = '#ffcf5c'; g.font = `900 58px ${sans}`; g.fillText(v, x, 1102);
      g.fillStyle = '#d8c7a6'; g.font = `800 20px ${sans}`; g.fillText(label, x, 1134);
    });
  }
  // Road to victory.
  g.fillStyle = '#f2e3c6'; g.font = `700 30px ${sans}`;
  const road = vm.steps.map((p) => `${p.label} ${p.place}${p.note ? ' (' + p.note + ')' : ''}`).join('  ›  ');
  g.fillText(road, W / 2, 1218, W - 90);
  g.fillStyle = '#b9a788'; g.font = `700 26px ${sans}`;
  g.fillText('100 marbles · 25 races · one champion  —  marblerun.fun', W / 2, 1290, W - 90);
  return cv;
}
async function celShare(vm, btn) {
  const label = btn ? btn.textContent : '';
  const say = (t) => { if (btn) { btn.textContent = t; setTimeout(() => { if (document.contains(btn)) btn.textContent = label; }, 2600); } announce(t); };
  if (btn) btn.disabled = true;
  try {
    const cv = await celShareCanvas(vm);
    const blob = await new Promise((r) => cv.toBlob(r, 'image/png'));
    if (!blob) throw new Error('no image');
    const name = `marblerun-tournament-${vm.tournamentId}-champion-${vm.champ.num}.png`;
    const text = CM.shareText({ id: vm.champ.id, name: vm.champ.name, tournamentId: vm.tournamentId, mine: vm.mine });
    let file = null;
    try { file = new File([blob], name, { type: 'image/png' }); } catch {}
    if (file && navigator.canShare && navigator.canShare({ files: [file] })) {
      try {
        await navigator.share({ files: [file], title: 'MarbleRun.fun', text });
        return say('Shared');
      } catch (e) {
        if (e && e.name === 'AbortError') return; // the share sheet was closed: nothing to do
      }
    }
    // No share sheet for pictures here: save it instead.
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url; a.download = name;
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 4000);
    window.__celLastShare = { name, bytes: blob.size, width: cv.width, height: cv.height };
    say('Picture saved');
  } catch {
    say('Could not make the picture');
  } finally {
    if (btn) btn.disabled = false;
  }
}
{
  const box = document.getElementById('cer');
  if (box)
    box.addEventListener('click', (e) => {
      const b = e.target.closest('[data-cer]');
      if (!b || !_cer) return;
      const act = b.dataset.cer;
      const c = _cer;
      if (act === 'skip') cerEnd('skip');
      else if (act === 'share') celShare(c.vm, b);
      else if (act === 'replay') {
        cerEnd('skip');
        startReplayOf(c.vm.final);
      }
      // 'profile' is a link: it opens the gallery in a new tab and the card stays.
    });
}

// =============================================================================
// DEVELOPMENT PREVIEW — every celebration, without waiting for a tournament
// =============================================================================
// On a developer's machine only (localhost): add ?celebrate to the address
// for a small panel, or call __celebrate('qualifier' | 'semifinal' |
// 'championship', { mine, out, wildcard, cardOnly, reduced, offsetSec, roomMs }).
// Previews use the real marbles and artwork with made-up results, are marked
// PREVIEW, and never touch the tournament, the favorite or anything saved.
function celPreview(kind, o = {}) {
  if (!CEL_DEV) return false;
  celStopAll('skip');
  const pool = model.marbles && model.marbles.length ? model.marbles : Array.from({ length: 100 }, (_, i) => ({ id: i + 1, name: 'Marble ' + (i + 1) }));
  const lanes = ['#e04632', '#2e8fcf', '#4caf3a', '#f2a830', '#9b59d0'];
  const pick = (seed) => pool[(seed * 37 + 11) % pool.length];
  const fav = followId != null ? pool.find((m) => m.id === followId) || pick(4) : pick(4);
  const five = (base, first) => {
    const out = [];
    if (first) out.push(first);
    for (let i = 0; out.length < 5; i++) { const m = pick(base + i); if (m.id !== fav.id && !out.some((x) => x.id === m.id)) out.push(m); }
    return out;
  };
  const mkRace = (roundKey, index, ms, t0 = 38.4) => ({
    key: `preview:${roundKey}:${index}`, roundKey, indexInRound: index,
    roster: ms.map((m, slot) => ({ slot, marbleId: m.id, marbleName: m.name, color: lanes[slot] })),
    result: ms.map((m, i) => ({ marbleId: m.id, marbleName: m.name, rank: i + 1, timeSec: t0 + i * 0.83, slot: i, color: lanes[i] })),
  });
  const tag = el('celPreviewTag');
  if (tag) tag.hidden = false;
  if (kind === 'qualifier') {
    const ms = o.out ? five(20).slice(0, 2).concat([fav], five(40).slice(0, 2)) : five(20, o.mine ? fav : null);
    const race = mkRace('heats', 6, ms);
    const vm = celResultVm({ race, favId: o.mine || o.out ? fav.id : null, remain: 76, preview: true });
    celQueueResultNow(vm, o);
    return true;
  }
  if (kind === 'semifinal') {
    const s1 = mkRace('semis', 0, five(50), 40.1), s2 = mkRace('semis', 1, five(60), 39.2), s3 = mkRace('semis', 2, five(70), 41.0);
    const last = o.out ? five(80).slice(0, 2).concat([fav], five(90).slice(0, 2)) : five(80, o.mine ? fav : null);
    const s4 = mkRace('semis', 3, last, 38.6);
    const done = o.wildcard ? [s1, s2, s3, s4] : [s1, s2];
    const race = o.wildcard ? s4 : s2;
    if (!o.wildcard && (o.mine || o.out)) {
      // The favorite in the race being shown.
      const ms = o.out ? five(60).slice(0, 1).concat([fav], five(64).slice(0, 3)) : five(60, fav);
      Object.assign(s2, mkRace('semis', 1, ms, 39.2));
    }
    const semis = [s1, s2, s3, s4].map((r, i) => ({ index: i, result: done.includes(r) ? r.result : null }));
    const favId = o.mine || o.out ? fav.id : null;
    const vm = celResultVm({ race, favId, remain: o.wildcard ? 5 : 13, semis, finalRoster: null, preview: true });
    celQueueResultNow(vm, o);
    if (o.wildcard) {
      // The final is "drawn" a little later, as it is live: the wildcard is named only then.
      const wc = CM.wildcardRace(semis).leaderId;
      const roster = [s1, s2, s3, s4].map((r) => r.result[0].marbleId).concat([wc]);
      setTimeout(() => { if (_cel && _cel.vm === vm) celApplyResultUpdate(celResultVm({ race, favId, remain: 5, semis, finalRoster: roster, preview: true })); }, o.drawMs || 3200);
    }
    return true;
  }
  if (kind === 'championship') {
    const ms = o.out ? five(30).slice(0, 2).concat([fav], five(34).slice(0, 2)) : five(30, o.mine ? fav : null);
    const final = mkRace('final', 0, ms, 37.9);
    const champ = ms[0];
    const road = [
      { race: { roundKey: 'heats', indexInRound: 6 }, rank: 1, timeSec: 39.12 },
      { race: { roundKey: 'semis', indexInRound: 1 }, rank: o.viaWildcard ? 2 : 1, timeSec: 38.47 },
      { race: { roundKey: 'final', indexInRound: 0 }, rank: 1, timeSec: 37.9 },
    ];
    cerBegin('preview', {
      final, offsetSec: o.offsetSec || 0, roomMs: o.roomMs == null ? null : o.roomMs, cardOnly: !!o.cardOnly, reduced: !!o.reduced,
      vm: { final, favId: o.mine || o.out ? fav.id : null, tournamentId: model.tournamentId != null ? model.tournamentId : 1, champion: { id: champ.id, name: champ.name }, road, career: { races: 41, wins: 12, podiums: 22, titles: o.titles == null ? 3 : o.titles }, preview: true, witnessed: o.mine ? 2 : 0 },
    });
    return true;
  }
  return false;
}
function celPreviewOver() {
  const t = el('celPreviewTag');
  if (t) t.hidden = true;
}
// A preview has no schedule to respect: its card runs its full length at once.
function celQueueResultNow(vm, o) {
  celWarmPalette(vm.winner);
  const plan = CM.cardPlan({ level: vm.level, mine: vm.mine, budgetMs: o.roomMs == null ? null : o.roomMs, reducedMotion: celReducedMotion() || !!o.reduced, wantMs: o.holdMs || (vm.fav ? (vm.fav.out ? 10000 : 8000) : null) });
  if (!plan.show) { showToast('Preview: no room for this card in ' + o.roomMs + ' ms — it is skipped', null, null); return; }
  setTimeout(() => celShowResult(vm, plan), 250); // let the artwork's colours be read first
}
if (CEL_DEV) {
  window.__celebrate = celPreview;
  if (new URLSearchParams(location.search).has('celebrate')) {
    const panel = document.createElement('div');
    panel.className = 'cel-dev';
    panel.id = 'celDev';
    const B = (label, kind, o) => `<button data-k="${kind}" data-o='${JSON.stringify(o || {})}'>${label}</button>`;
    panel.innerHTML =
      `<button data-k="fold" class="cel-dev-h">🎉 Celebration preview</button>` +
      `<div>${B('Qualifier', 'qualifier')}${B('… favorite wins', 'qualifier', { mine: true })}${B('… favorite out', 'qualifier', { out: true })}</div>` +
      `<div>${B('Semifinal', 'semifinal')}${B('… favorite wins', 'semifinal', { mine: true })}${B('… wildcard confirmed', 'semifinal', { wildcard: true })}${B('… favorite 2nd', 'semifinal', { out: true })}</div>` +
      `<div>${B('Championship', 'championship')}${B('… favorite wins', 'championship', { mine: true })}${B('… favorite 3rd', 'championship', { out: true })}${B('… card only', 'championship', { cardOnly: true })}${B('… joined late', 'championship', { offsetSec: 4.2 })}${B('… 12 s of room', 'championship', { roomMs: 12000 })}</div>` +
      `<div><button data-k="stop">Stop</button></div>`;
    panel.addEventListener('click', (e) => {
      const b = e.target.closest('button');
      if (!b) return;
      if (b.dataset.k === 'fold') return panel.classList.toggle('open');
      panel.classList.remove('open');
      if (b.dataset.k === 'stop') { celPreviewOver(); return celStopAll('skip'); }
      celPreview(b.dataset.k, JSON.parse(b.dataset.o || '{}'));
    });
    document.body.appendChild(panel);
  }
}
