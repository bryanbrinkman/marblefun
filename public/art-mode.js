// Art Mode, viewer side: the live tournament as an uninterrupted picture.
//
// The game directs its own camera (public/art-camera.js, rules in
// public/art-director.js). This file is everything around it:
//   · the ways in — the menu, the camera popover, the A key, ?art=1
//   · the clean stage — every piece of interface faded away (viewer.css,
//     html.art-on), result cards, toasts and celebration sounds held back
//   · the small panel that a click, a tap, Escape or A brings up for a few
//     seconds, and the pointer that hides itself
//   · settings: remembered on the device, overridden by the address for the
//     visit, and written back to the address so the page can be shared as is
//   · staying up unattended: re-entering after the game frame reloads, a lost
//     graphics context, a failed load, a tab that comes back, a screen that
//     should not sleep
// Nothing here touches the race, the tournament or its timing.
(function () {
  'use strict';
  const AD = window.ArtDirector;
  const root = document.documentElement;
  const $ = (id) => document.getElementById(id);
  const panel = $('artPanel');
  const catcher = $('artCatch');
  if (!AD || !panel || !catcher) return;

  const STORE = 'mrArt';
  const PANEL_MS = 6000;    // the panel leaves by itself after this long untouched
  const CURSOR_MS = 2500;   // and so does the pointer
  const ART_PARAMS = ['art', 'pace', 'camera', 'sound', 'blur', 'sig', 'signature', 'wake'];
  const S = {
    on: false, opts: null, panel: false, panelTimer: 0, hideTimer: 0, cursorTimer: 0,
    ownsFs: false, wake: null, wakeBusy: false, lostAt: 0, failedAt: 0, retries: 0, leaveTimer: 0,
  };

  const safe = (fn) => { try { return fn(); } catch (e) { return undefined; } };
  const game = () => { const a = safe(() => api()); return a && a.art ? a : null; };
  const fsElement = () => document.fullscreenElement || document.webkitFullscreenElement || null;
  const fsSupported = () => !!(root.requestFullscreen || root.webkitRequestFullscreen);

  // ---- settings ---------------------------------------------------------------
  function readSaved() {
    try { const v = JSON.parse(localStorage.getItem(STORE) || 'null'); return v && typeof v === 'object' ? v : {}; } catch (e) { return {}; }
  }
  function save() { try { localStorage.setItem(STORE, JSON.stringify(S.opts)); } catch (e) { /* private mode */ } }
  // The address with (or without) the Art Mode settings; anything else in it stays.
  function addressFor(on) {
    let rest = '';
    try {
      const q = new URLSearchParams(location.search);
      ART_PARAMS.forEach((k) => q.delete(k));
      rest = q.toString();
    } catch (e) { /* keep it plain */ }
    if (!on) return location.pathname + (rest ? '?' + rest : '') + location.hash;
    return location.pathname + AD.toQuery(S.opts) + (rest ? '&' + rest : '') + location.hash;
  }
  function writeAddress(on) { try { history.replaceState(history.state, '', addressFor(on)); } catch (e) { /* file:// and friends */ } }
  function shareLink() { return location.origin + location.pathname + AD.toQuery(S.opts); }

  function setOpt(key, value) {
    S.opts = AD.sanitize(Object.assign({}, S.opts, { [key]: value }));
    save();
    if (S.on) writeAddress(true);
    pushToGame();
    syncPanel();
    syncSignature();
    syncWake();
  }

  // ---- the game ---------------------------------------------------------------
  // Put the game's camera in Art Mode (or hand it the current settings). Safe
  // to call at any time: before the frame is ready it simply does nothing, and
  // the heartbeat below calls it again.
  function pushToGame() {
    if (!S.on) return false;
    const a = game();
    if (!a || rendererState !== 'ready') return false;
    return !!safe(() => {
      // (A camera borrowed for the gap between races becomes Art Mode's.)
      if (a.art.active() && !(a.art.interlude && a.art.interlude())) a.art.set(S.opts);
      else if (!a.art.enter(S.opts)) return false;
      cue(a);
      return true;
    });
  }
  // When the next gate opens, so the camera can be at the start for it.
  function cue(a) {
    const cur = safe(() => currentRace());
    let ms = 0;
    if (cur && !cur.result && cur.scheduledStart && !startedRaces.has(cur.key)) ms = toLocal(cur.scheduledStart) - Date.now();
    safe(() => a.art.cue(ms > 0 ? ms : 0));
  }

  // ---- in and out -------------------------------------------------------------
  function enter(how) {
    if (S.on) return;
    if (rendererState === 'failed' && how !== 'url') {
      safe(() => showToast('Art Mode needs the 3D view', null, null, 2600));
      return;
    }
    // Everything that could be open closes first; a replay hands the stage back.
    safe(() => closeMenu());
    safe(() => closeCamPop());
    safe(() => { if (drawerOpen) closeDrawer(); });
    safe(() => { if (!$('pickerModal').hidden) closePicker(); });
    safe(() => { if (!$('howModal').hidden) closeHow(); });
    safe(() => { if (!$('moment').hidden) hideMoment(); });
    safe(() => { if (celResultActive()) celEndResult(true); });
    safe(() => { if (replaying) stopReplay(true); });
    if (document.activeElement && document.activeElement.blur) safe(() => document.activeElement.blur());
    S.on = true;
    S.lostAt = 0; S.failedAt = 0; S.retries = 0;
    clearTimeout(S.leaveTimer);
    root.classList.remove('art-leaving');
    root.classList.add('art-on');
    catcher.hidden = false;
    catcher.classList.remove('cursor');
    writeAddress(true);
    syncPanel();
    syncSignature();
    syncWake();
    pushToGame();
    // Asked for by hand: show where the controls are, once, briefly. Arriving
    // by link there is nothing on screen but the picture.
    if (how !== 'url') showPanel(4200);
    safe(() => announce('Art Mode on. Press A or Escape for its settings.'));
  }

  function exit() {
    if (!S.on) return;
    S.on = false;
    hidePanel(true);
    const a = game();
    // Leaving Art Mode by hand is asking for the normal view: the gap between
    // races keeps it too, until the next one.
    safe(() => { if (!isLiveNow()) _ilYield = true; });
    if (a) safe(() => a.art.exit());
    root.classList.remove('art-on');
    root.classList.add('art-leaving');
    clearTimeout(S.leaveTimer);
    S.leaveTimer = setTimeout(() => root.classList.remove('art-leaving'), 700);
    catcher.hidden = true;
    catcher.classList.remove('cursor');
    clearTimeout(S.cursorTimer);
    syncSignature();
    syncWake();
    writeAddress(false);
    // Fullscreen is left only if Art Mode was what asked for it.
    if (S.ownsFs && fsElement()) safe(() => (document.exitFullscreen || document.webkitExitFullscreen).call(document));
    S.ownsFs = false;
    // The normal page picks up exactly where it was: sound and quality
    // switches, the camera choice, the favorite's marker, every panel.
    safe(() => syncSettings());
    safe(() => syncCamUI());
    safe(() => renderAll());
    safe(() => { const r = followStageRace(); if (r) applyFollow(r); });
    setTimeout(() => { safe(() => syncSettings()); safe(() => syncCamUI()); }, 250);
    safe(() => announce('Art Mode off.'));
  }

  // ---- the panel --------------------------------------------------------------
  function syncPanel() {
    const o = S.opts;
    panel.querySelectorAll('.ap-seg').forEach((seg) => {
      seg.querySelectorAll('button').forEach((b) => b.setAttribute('aria-checked', o[seg.dataset.key] === b.dataset.v ? 'true' : 'false'));
    });
    panel.querySelectorAll('.ap-tog[data-key]').forEach((b) => b.setAttribute('aria-pressed', o[b.dataset.key] ? 'true' : 'false'));
    const fs = $('apFs');
    fs.hidden = !fsSupported();
    fs.setAttribute('aria-pressed', fsElement() ? 'true' : 'false');
    $('apWake').hidden = !('wakeLock' in navigator);
    const a = safe(() => api());
    const s = a && a.getSettings ? safe(() => a.getSettings()) : null;
    $('apQuality').setAttribute('aria-pressed', s && s.lowQ ? 'false' : 'true');
  }
  function armPanel(ms) {
    clearTimeout(S.panelTimer);
    S.panelTimer = setTimeout(() => hidePanel(), ms || PANEL_MS);
  }
  function showPanel(ms, focus) {
    if (!S.on) return;
    clearTimeout(S.hideTimer);
    syncPanel();
    panel.hidden = false;
    void panel.offsetWidth; // let the fade start from hidden
    panel.classList.add('show');
    S.panel = true;
    catcher.classList.add('cursor');
    clearTimeout(S.cursorTimer);
    armPanel(ms);
    if (focus) safe(() => panel.focus({ preventScroll: true }));
  }
  function hidePanel(now) {
    clearTimeout(S.panelTimer);
    clearTimeout(S.hideTimer);
    if (!S.panel && panel.hidden) return;
    S.panel = false;
    panel.classList.remove('show');
    if (panel.contains(document.activeElement)) safe(() => document.activeElement.blur());
    if (now) panel.hidden = true;
    else S.hideTimer = setTimeout(() => { if (!S.panel) panel.hidden = true; }, 320);
    if (S.on) wakeCursor(); // the pointer lingers a moment, then goes too
  }
  function wakeCursor() {
    catcher.classList.add('cursor');
    clearTimeout(S.cursorTimer);
    S.cursorTimer = setTimeout(() => { if (!S.panel) catcher.classList.remove('cursor'); }, CURSOR_MS);
  }

  function toggleFs() {
    const was = !!fsElement();
    safe(() => toggleFullscreen());
    if (!was && S.on) S.ownsFs = true;
    if (was) S.ownsFs = false;
  }

  // A gesture is also the moment audio is allowed to start.
  function gesture() { if (S.on && S.opts.sound === 'natural') pushToGame(); }

  panel.addEventListener('click', (e) => {
    const b = e.target.closest('button');
    if (!b || !panel.contains(b)) return;
    armPanel();
    const seg = b.closest('.ap-seg');
    if (seg) return setOpt(seg.dataset.key, b.dataset.v);
    if (b.dataset.key) return setOpt(b.dataset.key, !S.opts[b.dataset.key]);
    if (b.id === 'apFs') return toggleFs();
    if (b.id === 'apQuality') {
      const a = safe(() => api());
      if (a && a.pressControl) safe(() => a.pressControl('lqBtn'));
      setTimeout(syncPanel, 80);
      return;
    }
    if (b.id === 'apExit') return exit();
    if (b.id === 'apCopy') {
      const link = shareLink();
      const done = (ok) => {
        b.textContent = ok ? 'Link copied' : 'Copy failed';
        setTimeout(() => { b.textContent = 'Copy link'; }, 1800);
      };
      try { navigator.clipboard.writeText(link).then(() => done(true), () => done(false)); } catch (err) { done(false); }
    }
  });
  ['pointermove', 'pointerdown', 'keydown', 'focusin'].forEach((t) => panel.addEventListener(t, () => { if (S.panel) armPanel(); }, { passive: true }));

  // The picture itself: a click or a tap brings the panel (or sends it away);
  // moving a mouse only brings the pointer back for a moment.
  catcher.addEventListener('pointerdown', (e) => {
    if (!S.on) return;
    e.preventDefault();
    gesture();
    if (S.panel) hidePanel();
    else showPanel();
  });
  catcher.addEventListener('pointermove', (e) => { if (S.on && e.pointerType === 'mouse' && !S.panel) wakeCursor(); }, { passive: true });
  catcher.addEventListener('contextmenu', (e) => e.preventDefault());

  // ---- keys -------------------------------------------------------------------
  // A: in (from the normal page); in Art Mode it brings the panel, and with
  // the panel up it leaves. Escape: the panel, on and off. F: fullscreen.
  // Returns true when the key was Art Mode's.
  function key(k) {
    if (k === 'a' || k === 'A') {
      if (!S.on) {
        if (!$('pickerModal').hidden || !$('howModal').hidden) return false; // a dialog has the keyboard
        enter('key');
      } else if (S.panel) exit();
      else showPanel(0, true);
      return true;
    }
    if (!S.on) return false;
    gesture();
    if (k === 'Escape') { if (S.panel) hidePanel(); else showPanel(0, true); return true; }
    if (k === 'f' || k === 'F') { toggleFs(); return true; }
    return false;
  }
  document.addEventListener('keydown', (e) => {
    if (e.ctrlKey || e.metaKey || e.altKey || e.repeat) return;
    const t = e.target;
    if (t && (/^(input|textarea|select)$/i.test(t.tagName || '') || t.isContentEditable)) return;
    if (key(e.key)) { e.preventDefault(); e.stopImmediatePropagation(); }
  }, true);
  // Keys pressed while the race itself has the focus arrive from the game frame.
  window.__artKey = (k) => key(k);

  ['fullscreenchange', 'webkitfullscreenchange'].forEach((t) => document.addEventListener(t, () => {
    if (!fsElement()) S.ownsFs = false;
    if (S.on) syncPanel();
  }));

  // ---- the signature, and a screen that stays awake -----------------------------
  function syncSignature() { $('artSig').hidden = !(S.on && S.opts.signature); }
  function syncWake() {
    const want = S.on && S.opts.wake && 'wakeLock' in navigator && document.visibilityState === 'visible';
    if (!want) {
      if (S.wake) { const w = S.wake; S.wake = null; safe(() => w.release()); }
      return;
    }
    if (S.wake || S.wakeBusy) return;
    S.wakeBusy = true;
    let req;
    try { req = navigator.wakeLock.request('screen'); } catch (e) { S.wakeBusy = false; return; }
    req.then((lock) => {
      S.wakeBusy = false;
      S.wake = lock;
      lock.addEventListener('release', () => { if (S.wake === lock) S.wake = null; });
      syncWake(); // the answer may have come after Art Mode was left
    }, () => { S.wakeBusy = false; });
  }

  // ---- staying up ---------------------------------------------------------------
  document.addEventListener('visibilitychange', () => {
    if (!S.on) return;
    syncWake(); // the browser drops the lock while the tab is hidden
    if (document.visibilityState === 'visible') {
      // Back after a pause: a fresh shot instead of the tail of a stale one.
      if (pushToGame()) { const a = game(); if (a) safe(() => a.art.next()); }
    }
  });
  // One heartbeat for the whole mode; idle unless Art Mode is on.
  setInterval(() => {
    if (!S.on) return;
    const now = Date.now();
    if (rendererState === 'failed') {
      // The 3D view did not start. Try again a few times by itself (a
      // gallery screen has nobody to press the button), then give the page
      // back so the explanation and the results can be read.
      if (!S.failedAt) S.failedAt = now;
      else if (now - S.failedAt > 8000) {
        S.failedAt = 0;
        if (S.retries < 4) { S.retries++; safe(() => retryRenderer()); }
        else exit();
      }
      return;
    }
    S.failedAt = 0;
    if (rendererState !== 'ready') return;
    // A lost graphics context that does not come back: reload the game frame.
    const lost = !!safe(() => gameFrame.contentWindow.__glLost);
    if (lost) {
      if (!S.lostAt) S.lostAt = now;
      else if (now - S.lostAt > 5000) { S.lostAt = 0; safe(() => retryRenderer()); return; }
    } else S.lostAt = 0;
    // The frame is new (first load, a retry, a reconnect that rebuilt it) or
    // was reset: take the camera again. Otherwise just keep the start time fresh.
    const a = game();
    if (!a) return;
    if (!safe(() => a.art.active())) pushToGame();
    else { cue(a); if (S.retries && !lost) S.retries = 0; }
  }, 1000);

  // ---- ways in ------------------------------------------------------------------
  const mp = $('mpArt');
  if (mp) mp.addEventListener('click', (e) => { e.stopPropagation(); enter('menu'); });
  const cp = $('cpArt');
  if (cp) cp.addEventListener('click', (e) => { e.stopPropagation(); enter('menu'); });

  const asked = AD.parseParams(location.search);
  S.opts = AD.sanitize(Object.assign({}, readSaved(), asked.opts));
  syncPanel();
  if (asked.art) enter('url');
  else root.classList.remove('art-on'); // the head script only sets it for ?art=1

  // For the preview tool and for tests.
  window.artMode = {
    enter: () => enter('menu'), exit, active: () => S.on, options: () => Object.assign({}, S.opts),
    set: setOpt, link: shareLink, panel: () => S.panel,
  };
})();
