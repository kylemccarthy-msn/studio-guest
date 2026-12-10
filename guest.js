// The guest page: welcome (device check), waiting room, the call (VDO.Ninja in an iframe, our own
// chrome around it) and the ended screen. Static, no framework, no build step.
//
// Contract (docs/guest-experience/ARCHITECTURE.md): the link is  #s=<show>&r=<room>&p=<password>&k=<public key>.
// The room and password go to the iframe and, after admission only, to the video viewers in this page (see "the call
// stage"), and nowhere else; the hash is removed from the address bar at once
// (kept in sessionStorage so a refresh still works). Desk state arrives inside the call connection as
// {dataReceived: {psnext_guest: envelope}} and is verified by GuestCore before anything is shown.
(function () {
  'use strict';
  var GC = window.GuestCore, I18N = window.GuestI18n, GCOL = window.GuestColor, GL = window.GuestLayout;
  // iPhone / iPad Safari keeps ONE capturing document: a second getUserMedia would mute the call frame's microphone.
  // What our page may capture on each screen: GuestCore.capturePlan (pure, tested).
  var IOS = GC.isIOS(navigator.userAgent, navigator.platform, navigator.maxTouchPoints);
  var $ = function (id) { return document.getElementById(id); };
  var DEBUG = new URLSearchParams(location.search).get('debug') === '1';
  var DEFAULT_CALL = {
    guest_page: 'https://vdo.ninja/',
    guest_params: [['quality', '0'], ['proaudio', null], ['outboundaudiobitrate', '128'], ['hold', null]]
  };

  // ── storage (private browsing can throw) ──────────────────────────────────────────────────
  function ls(key, val) {
    try {
      if (val === undefined) return localStorage.getItem(key);
      if (val === null) localStorage.removeItem(key); else localStorage.setItem(key, val);
    } catch (e) { /* ignore */ }
    return null;
  }
  function ss(key, val) {
    try {
      if (val === undefined) return sessionStorage.getItem(key);
      if (val === null) sessionStorage.removeItem(key); else sessionStorage.setItem(key, val);
    } catch (e) { /* ignore */ }
    return null;
  }
  function jget(raw) { try { return raw ? JSON.parse(raw) : null; } catch (e) { return null; } }

  // ── state ─────────────────────────────────────────────────────────────────────────────────
  var S = {
    screen: 'boot', lang: 'en', link: null, call: DEFAULT_CALL,
    brandStatic: null, brandCached: null, brandLive: null,
    view: null,
    // devices (welcome)
    cam: 'pending', mic: 'pending', camId: '', micId: '', spkId: '', camLabel: '', micLabel: '', spkLabel: '',
    audioOnly: false, problem: null, heard: false, appliedRemembered: false,
    // call
    frame: null, frameOrigin: '', streamId: '', conn: 'connecting', joinedAt: 0, host: false,
    micMuted: false, camMuted: false, deskUuid: '', viewPref: 'wide',
    backNote: false, canceledShown: 0, nextShownAt: 0, nextLabelUntil: 0, countdownAnnounced: false, lastRecSaid: '',
    localLost: { cam: false, mic: false }, wantLocal: false,
    // The microphone and speaker FOLLOW the computer's default unless the guest picked one (GuestCore.devicePin);
    // follow: the last device-change look per kind (GuestCore.followPlan); micRecoverAt: the last re-open of the frame's mic.
    micPin: { follow: true, label: '' }, spkPin: { follow: true, label: '' }, follow: { mic: {}, spk: {} }, micRecoverAt: 0,
    core: null, events: [], devEvents: []
  };

  // ── i18n ──────────────────────────────────────────────────────────────────────────────────
  function t(key, vars) { return I18N.t(S.lang, key, vars); }
  function applyI18n() {
    document.documentElement.lang = S.lang;
    document.querySelectorAll('[data-i18n]').forEach(function (el) { el.textContent = t(el.dataset.i18n); });
    document.querySelectorAll('[data-i18n-attr]').forEach(function (el) {
      el.dataset.i18nAttr.split(';').forEach(function (pair) {
        var i = pair.indexOf(':'); el.setAttribute(pair.slice(0, i), t(pair.slice(i + 1)));
      });
    });
    document.querySelectorAll('.lang').forEach(function (b) { b.setAttribute('aria-pressed', String(b.dataset.lang === S.lang)); });
  }
  function pickLanguage() {
    var saved = ls('psn_lang');
    if (saved === 'ja' || saved === 'en') return saved;
    var b = brand();
    if (b.language === 'ja' || b.language === 'en') return b.language;
    return /^ja\b/i.test(navigator.language || '') ? 'ja' : 'en';
  }
  function setLang(l, persist) {
    S.lang = l; if (persist) ls('psn_lang', l);
    applyI18n(); renderAll();
  }

  // ── link ──────────────────────────────────────────────────────────────────────────────────
  function readLink() {
    var link = null;
    if (location.hash.length > 1) {
      var p = new URLSearchParams(location.hash.slice(1));
      link = { s: p.get('s') || '', r: p.get('r') || '', p: p.get('p') || '', k: p.get('k') || '' };
      ss('psn_link', JSON.stringify(link));
      try { history.replaceState(null, '', location.pathname + location.search); } catch (e) { /* ignore */ }
    } else link = jget(ss('psn_link'));
    return link && link.s && link.r && link.k && /^[A-Za-z0-9_-]{1,64}$/.test(link.s) ? link : null;
  }
  function streamIdFor(link) {
    var kept = jget(ss('psn_push'));
    if (kept && kept.r === link.r && /^[A-Za-z0-9]{8,40}$/.test(kept.id)) return kept.id;
    var a = new Uint8Array(9); crypto.getRandomValues(a);
    var id = 'g' + Array.prototype.map.call(a, function (b) { return (b % 36).toString(36); }).join('');
    ss('psn_push', JSON.stringify({ r: link.r, id: id }));
    return id;
  }

  // ── branding ──────────────────────────────────────────────────────────────────────────────
  var DEFAULT_COLOR = '#6FAA9F';
  function validColor(c) { return typeof c === 'string' && /^#[0-9a-fA-F]{6}$/.test(c); }
  function nonEmpty(x) { return typeof x === 'string' && x.trim() ? x : null; }
  function safeLogo(v, base) {
    if (typeof v !== 'string' || !v) return null;
    if (/^data:image\/(png|jpeg|webp);base64,[A-Za-z0-9+/=]+$/.test(v)) return v;
    if (/^[A-Za-z0-9._-]+$/.test(v) && v.indexOf('..') < 0) return (base || '') + v;
    return null;
  }
  function normBrand(b, logoBase) {
    if (!b || typeof b !== 'object') return null;
    var tx = function (x) { return x && typeof x === 'object' ? { ja: nonEmpty(x.ja), en: nonEmpty(x.en) } : { ja: null, en: null }; };
    return { name: nonEmpty(b.name), language: b.language === 'ja' || b.language === 'en' ? b.language : null,
      color: validColor(b.color) ? b.color : null, logo: safeLogo(b.logo, logoBase), welcome: tx(b.welcome), instructions: tx(b.instructions) };
  }
  // Live (signed) beats cached live beats the static file beats the neutral default, field by field.
  function brand() {
    var out = { name: null, language: null, color: null, logo: null, welcome: { ja: null, en: null }, instructions: { ja: null, en: null } };
    [S.brandStatic, S.brandCached, S.brandLive].forEach(function (b) {
      if (!b) return;
      ['name', 'language', 'color', 'logo'].forEach(function (k) { if (b[k]) out[k] = b[k]; });
      ['welcome', 'instructions'].forEach(function (k) { ['ja', 'en'].forEach(function (l) { if (b[k][l]) out[k][l] = b[k][l]; }); });
    });
    return out;
  }

  // The show colour becomes a handful of contrast-checked values (guest-color.js, pure); written onto :root.
  function applyColor(color) {
    var d = GCOL.derive(color, DEFAULT_COLOR), r = document.documentElement.style;
    Object.keys(d).forEach(function (k) { r.setProperty(k, d[k]); });
  }
  function renderBrand() {
    var b = brand();
    applyColor(b.color);
    var name = b.name || t('brand.default');
    document.title = name;
    document.querySelectorAll('[data-role="brandname"]').forEach(function (el) { el.textContent = name; });
    // No logo: nothing (the name stands alone). A logo that fails to load is dropped the same way.
    document.querySelectorAll('[data-role="logo"]').forEach(function (el) {
      var shown = el.firstChild && el.firstChild.getAttribute && el.firstChild.getAttribute('src');
      if (!b.logo) { el.textContent = ''; return; }
      if (shown === b.logo) return;
      el.textContent = '';
      var img = document.createElement('img'); img.alt = ''; img.src = b.logo;
      img.onerror = function () { el.textContent = ''; };
      el.appendChild(img);
    });
    $('welcome-title').textContent = b.name ? t('welcome.title', { show: b.name }) : t('welcome.title.plain');
    var w = b.welcome[S.lang] || '', ins = b.instructions[S.lang] || '';
    if ($('welcome-text').textContent !== w) $('welcome-text').textContent = w;
    if ($('instructions-text').textContent !== ins) $('instructions-text').textContent = ins;
    $('intro').hidden = !w && !ins;
  }

  // ── screens ───────────────────────────────────────────────────────────────────────────────
  function show(screen) {
    S.screen = screen; document.body.dataset.screen = screen;
    ['welcome', 'waiting', 'call', 'ended', 'invalid'].forEach(function (n) {
      var el = $('screen-' + n);
      if (n === 'call') { el.inert = screen !== 'call'; el.setAttribute('aria-hidden', String(screen !== 'call')); }
      else el.hidden = n !== screen;
    });
    // Setup: our own camera and microphone. Waiting room and call, on desktop: the microphone only (the level and the
    // "not reaching the studio" check); the picture is the call frame's own, laid over the preview box (placeWaitFrame)
    // and later the self tile. A camera of ours open when the frame opens it would set the format the studio records
    // (review C1). iOS: nothing of ours once the frame exists (I1). GuestCore.capturePlan.
    var plan = GC.capturePlan(screen, IOS);
    S.wantLocal = plan.audio || plan.video;
    if (!S.wantLocal) releaseLocal();
    else if (!plan.video) enterMicCapture();
    if (screen !== 'call') callStop();
    renderAll(); placeWaitFrame();
    window.scrollTo(0, 0);
    var h = $('main'); if (screen !== 'call') { try { h.focus({ preventScroll: true }); } catch (e) { /* ignore */ } }
    wakeLock(screen === 'waiting' || screen === 'call');
  }
  var wl = null;
  function wakeLock(on) {
    try {
      if (on && navigator.wakeLock && !wl) navigator.wakeLock.request('screen').then(function (s) { wl = s; s.addEventListener('release', function () { wl = null; }); }).catch(function () {});
      else if (!on && wl) { wl.release(); wl = null; }
    } catch (e) { /* ignore */ }
  }
  function say(text) { var el = $('sr-live'); el.textContent = ''; setTimeout(function () { el.textContent = text; }, 50); }

  function renderAll() {
    renderBrand(); renderWelcome(); renderWaiting(); renderCall();
  }

  // ── welcome + waiting: the guest's own devices, picture, meter, test tone ──────────────────
  // The setup screen's capture (camera and microphone; nothing is sent anywhere). At Join its camera is stopped BEFORE
  // the call frame is made (the frame must open the camera first: review C1) and the microphone keeps the meter going
  // (desktop); on iOS all of it stops (I1).
  var M = { stream: null, ctx: null, raf: 0, gen: 0, pendingTimer: 0, showPending: false, pending: false, level: 0, raw: 0, devices: [] };
  var SINK = typeof HTMLMediaElement !== 'undefined' && 'setSinkId' in HTMLMediaElement.prototype;
  function classify(e) {
    var n = (e && e.name) || '';
    if (n === 'NotAllowedError' || n === 'SecurityError' || n === 'PermissionDeniedError') return 'denied';
    if (n === 'NotFoundError' || n === 'OverconstrainedError' || n === 'DevicesNotFoundError') return 'missing';
    if (n === 'NotReadableError' || n === 'AbortError' || n === 'TrackStartError') return 'busy';
    return 'error';
  }
  var AUDIO_BASE = { echoCancellation: false, noiseSuppression: false, autoGainControl: false };
  function constraints(camId, micId) {
    var v = { width: { ideal: 1280 }, height: { ideal: 720 }, frameRate: { ideal: 30 } };
    if (camId) v.deviceId = { exact: camId };
    var a = Object.assign({}, AUDIO_BASE); if (micId) a.deviceId = { exact: micId };
    return { video: v, audio: a };
  }
  function gum(c) { return navigator.mediaDevices.getUserMedia(c); }
  function probe(c) {
    return gum(c).then(function (s) { s.getTracks().forEach(function (x) { x.stop(); }); return 'ok'; }, classify);
  }
  function stopTracks(s) { if (s) s.getTracks().forEach(function (x) { x.stop(); }); }

  async function acquire(camId, micId) {
    var c = constraints(camId, micId);
    try { return { stream: await gum(c), cam: 'ok', mic: 'ok' }; } catch (e) { /* classify below */ }
    if (camId || micId) {                      // a remembered device may be gone: try the defaults first
      try { return { stream: await gum(constraints('', '')), cam: 'ok', mic: 'ok', fellBack: true }; } catch (e) { /* fall through */ }
    }
    var cam = await probe({ video: true }), mic = await probe({ audio: AUDIO_BASE });
    if (cam === 'ok' && mic === 'ok') { cam = 'error'; mic = 'error'; }
    var stream = null;
    try {
      if (mic === 'ok') stream = await gum({ audio: constraints('', '').audio });
      else if (cam === 'ok') stream = await gum({ video: constraints('', '').video });
    } catch (e) { /* none */ }
    return { stream: stream, cam: cam, mic: mic };
  }

  function fillSelect(sel, kind, devices, wantId, wantLabel) {
    sel.textContent = '';
    var list = devices.filter(function (d) { return d.kind === kind; });
    var names = { videoinput: 'Camera', audioinput: 'Microphone', audiooutput: 'Speaker' };
    list.forEach(function (d, i) {
      var o = document.createElement('option'); o.value = d.deviceId; o.textContent = d.label || (names[kind] + ' ' + (i + 1)); sel.appendChild(o);
    });
    var pick = list.find(function (d) { return d.deviceId === wantId; }) || list.find(function (d) { return wantLabel && d.label === wantLabel; });
    if (pick) sel.value = pick.deviceId;
    return list.length;
  }
  // Remembered for the next visit: the camera, and a microphone / speaker only when the guest picked it (else the next
  // visit follows the computer too). A new key: the old one kept whatever was selected, the default included.
  function remembered() { return jget(ls('psn_devices2')) || {}; }
  function rememberDevices() {
    ls('psn_devices2', JSON.stringify({ cam: S.camLabel, mic: S.micPin.follow ? '' : S.micPin.label, spk: S.spkPin.follow ? '' : S.spkPin.label }));
    if (ss('psn_joined')) keepJoined();   // a device changed in the call is the one a refresh comes back with
  }
  function selectedLabel(sel) { var o = sel.selectedOptions && sel.selectedOptions[0]; return o ? o.textContent : ''; }
  function localTrack(kind) {
    var st = M.stream; if (!st) return null;
    return (kind === 'cam' ? st.getVideoTracks() : st.getAudioTracks())[0] || null;
  }
  function trackLive(tr) { return !!tr && tr.readyState === 'live' && !tr.muted; }
  // A device that vanishes (unplugged, permission taken back) ends its track: that is the one thing the waiting room flags.
  // A muted track is not flagged: another capture (a phone browser) can mute it while the call itself is fine.
  function watchTracks(stream) {
    stream.getTracks().forEach(function (tr) {
      var kind = tr.kind === 'video' ? 'cam' : 'mic';
      tr.addEventListener('ended', function () {
        if (M.stream !== stream) return;
        // Joined: our microphone and the call's are the same device. It went (unplugged, or the computer switched):
        // the call is moved to the microphone it should use now, and ours follows (recoverMic). "Lost" is said only when
        // no microphone is left at all (checkDevicesGone).
        if (kind === 'mic' && (S.screen === 'waiting' || S.screen === 'call')) { recoverMic('ended'); checkDevicesGone(); return; }
        S.localLost[kind] = true; renderWaiting();
      });
      tr.addEventListener('mute', function () { renderWaiting(); });
      tr.addEventListener('unmute', function () { renderWaiting(); });
    });
  }

  async function startPreview(fresh) {
    if (!GC.capturePlan(S.screen, IOS).video) return;   // a camera of ours only on the setup screen
    var gen = ++M.gen;
    stopPreview();
    S.problem = null; S.cam = 'pending'; S.mic = 'pending'; S.localLost = { cam: false, mic: false };
    M.showPending = false; M.pending = true; renderWelcome();
    clearTimeout(M.pendingTimer);
    M.pendingTimer = setTimeout(function () { if (M.gen === gen && S.cam === 'pending') { M.showPending = true; renderWelcome(); } }, 350);
    if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia || !window.isSecureContext && location.hostname !== 'localhost') {
      clearTimeout(M.pendingTimer); M.pending = false; S.cam = S.mic = 'unsupported'; S.problem = problemFor('unsupported', 'unsupported'); renderWelcome(); return;
    }
    if (fresh) { S.micPin = GC.devicePin('', false, ''); S.spkPin = GC.devicePin('', false, ''); }
    var r = await acquire(fresh ? '' : S.camId, fresh ? '' : S.micId);
    if (gen !== M.gen || !S.wantLocal) { stopTracks(r.stream); if (gen === M.gen) M.pending = false; return; }
    clearTimeout(M.pendingTimer); M.pending = false;
    if (S.screen !== 'welcome') { stopTracks(r.stream); if (S.wantLocal) startMicCapture(); return; }   // joined while this was still opening: the microphone only
    S.cam = r.cam; S.mic = r.mic; M.stream = r.stream;
    if (r.stream) watchTracks(r.stream);
    var vt = r.stream && r.stream.getVideoTracks()[0], at = r.stream && r.stream.getAudioTracks()[0];
    var video = $('preview');
    video.srcObject = vt ? new MediaStream([vt]) : null;
    if (vt) video.play().catch(function () {});
    var devices = [];
    try { devices = await navigator.mediaDevices.enumerateDevices(); } catch (e) { /* ignore */ }
    if (gen !== M.gen) return;
    M.devices = devices;
    S.camId = vt ? (vt.getSettings().deviceId || '') : ''; S.micId = at ? (at.getSettings().deviceId || '') : '';
    var mem = remembered();
    fillSelect($('cam'), 'videoinput', devices, S.camId, ''); fillSelect($('mic'), 'audioinput', devices, S.micId, '');
    fillSelect($('spk'), 'audiooutput', devices, S.spkId, mem.spk);
    $('cam').disabled = !vt; $('mic').disabled = !at;
    if (!vt) { $('cam').textContent = ''; var o = document.createElement('option'); o.textContent = '—'; $('cam').appendChild(o); }
    S.spkId = $('spk').value || '';
    // Switch once to the devices this guest chose last time (by label: ids differ per origin and visit).
    if (!S.appliedRemembered) {
      S.appliedRemembered = true;
      var cam = vt && mem.cam && selectOptionByLabel($('cam'), mem.cam), mic = at && mem.mic && selectOptionByLabel($('mic'), mem.mic);
      if (mic) S.micPin = GC.devicePin($('mic').value, true, selectedLabel($('mic')));          // picked on an earlier visit
      if (mem.spk && selectOptionByLabel($('spk'), mem.spk)) S.spkPin = GC.devicePin($('spk').value, true, selectedLabel($('spk')));
      if ((cam && $('cam').value !== S.camId) || (mic && $('mic').value !== S.micId)) {
        S.camId = vt ? $('cam').value : ''; S.micId = at ? $('mic').value : ''; return startPreview();
      }
    }
    S.camLabel = vt ? selectedLabel($('cam')) : ''; S.micLabel = at ? selectedLabel($('mic')) : ''; S.spkLabel = $('spk').value ? selectedLabel($('spk')) : '';
    S.audioOnly = !vt && !!at && r.cam === 'missing';
    S.problem = problemFor(r.cam, r.mic);
    if (at) startMeter(r.stream);
    renderWelcome(); renderWaiting();
  }
  function selectOptionByLabel(sel, label) {
    var o = Array.prototype.find.call(sel.options, function (x) { return x.textContent === label; });
    if (o) { sel.value = o.value; return true; } return false;
  }
  function problemFor(cam, mic) {
    if (cam === 'unsupported') return { info: false, key: 'err.unsupported', retry: false };
    if (mic === 'ok' && cam === 'ok') return null;
    if (mic === 'ok' && cam === 'missing') return { info: true, key: 'err.nocam', retry: true };
    if (mic === 'denied' && cam === 'denied') return { info: false, key: 'err.denied', retry: true };
    if (mic === 'denied') return { info: false, key: 'err.micdenied', retry: true };
    if (cam === 'denied') return { info: false, key: 'err.camdenied', retry: true };
    if (mic === 'missing') return { info: false, key: 'err.nomic', retry: true };
    if (mic === 'busy' || cam === 'busy') return { info: false, key: 'err.busy', retry: true };
    return { info: false, key: 'err.generic', retry: true };
  }
  function canJoin() { return (S.mic === 'ok') && (S.cam === 'ok' || S.audioOnly); }

  function stopPreview() {
    cancelAnimationFrame(M.raf); M.raf = 0;
    stopTracks(M.stream); M.stream = null;
    var v = $('preview'); if (v) v.srcObject = null;
    if (M.ctx) { try { M.ctx.close(); } catch (e) { /* ignore */ } M.ctx = null; }
    M.level = 0; paintMeter(0);
  }
  // Joined (desktop): the camera is the call frame's (its own preview is our picture from now on); the microphone
  // capture and its meter keep running, as measured in FEASIBILITY_AUDIO.md and FEASIBILITY_VIDEO.md "C1" (the sent stream
  // is unchanged). Runs synchronously from show(): the camera is stopped before loadFrame() makes the frame.
  function enterMicCapture() {
    if (M.stream && !M.pending) {
      M.stream.getVideoTracks().forEach(function (x) { x.stop(); M.stream.removeTrack(x); });
      var v = $('preview'); if (v) v.srcObject = null;
      if (M.stream.getAudioTracks().some(function (x) { return x.readyState === 'live'; })) return;
    }
    startMicCapture();          // also cancels a setup preview that is still opening (M.gen)
  }
  async function startMicCapture() {
    var gen = ++M.gen; stopPreview(); M.pending = true;
    var devices = []; try { devices = await navigator.mediaDevices.enumerateDevices(); } catch (e) { /* ignore */ }
    // following the computer: its default microphone (no device id), as the call frame does; picked: that one, by label
    var id = '', d = !S.micPin.follow && devices.find(function (x) { return x.kind === 'audioinput' && x.label && x.label === S.micPin.label; }); if (d) id = d.deviceId;
    var a = Object.assign({}, AUDIO_BASE); if (id) a.deviceId = { exact: id };
    var st = null;
    try { st = await gum({ audio: a }); } catch (e) { try { st = await gum({ audio: AUDIO_BASE }); } catch (e2) { st = null; } }
    if (gen !== M.gen) { stopTracks(st); return; }
    M.pending = false;
    if (!st || !S.wantLocal || !GC.capturePlan(S.screen, IOS).audio || S.screen === 'welcome') { stopTracks(st); return; }
    M.stream = st; S.localLost.mic = false; watchTracks(st); startMeter(st); renderWaiting();
  }
  // Admitted or gone: the call frame owns the devices now.
  function releaseLocal() { S.wantLocal = false; M.gen++; M.pending = false; clearTimeout(M.pendingTimer); stopPreview(); }

  // ── the meter: one component. Segments are coloured by their place on a -60..0 dBFS scale. ──
  var METERS = [];
  function buildMeters() {
    document.querySelectorAll('.meter[data-segments]').forEach(function (el) {
      var n = Number(el.dataset.segments) || 24, segs = [];
      for (var i = 0; i < n; i++) {
        var s = document.createElement('i'), db = -60 + 60 * (i + 1) / n;
        // iOS waiting room: VDO's activity value, not dBFS: green only (an honest meter never fakes a red)
        s.className = IOS && el.id === 'wait-meter' ? 'g' : db <= -18 ? 'g' : db <= -6 ? 'y' : 'r';
        el.appendChild(s); segs.push(s);
      }
      METERS.push({ el: el, segs: segs, lit: -1 });
    });
  }
  function paintMeter(f) {   // f: 0..1 of the scale
    METERS.forEach(function (m) {
      var n = Math.round(f * m.segs.length);
      if (n === m.lit) return; m.lit = n;
      for (var i = 0; i < m.segs.length; i++) m.segs[i].classList.toggle('on', i < n);
    });
  }
  function startMeter(stream) {
    var AC = window.AudioContext || window.webkitAudioContext; if (!AC) return;
    M.ctx = new AC(); if (M.ctx.state === 'suspended') M.ctx.resume().catch(function () {});
    var src = M.ctx.createMediaStreamSource(new MediaStream(stream.getAudioTracks()));
    var an = M.ctx.createAnalyser(); an.fftSize = 1024; src.connect(an);
    var buf = new Float32Array(an.fftSize), loudMs = 0, last = performance.now();
    S.heard = false;
    (function tick(now) {
      M.raf = requestAnimationFrame(tick);
      var dt = now - last; if (dt < 50) return;          // at most 20 updates a second
      last = now;
      an.getFloatTimeDomainData(buf);
      var sum = 0; for (var i = 0; i < buf.length; i++) sum += buf[i] * buf[i];
      var rms = Math.sqrt(sum / buf.length), db = 20 * Math.log10(rms || 1e-6);
      var f = Math.max(0, Math.min(1, (db + 60) / 60));
      M.raw = f;
      M.level = Math.max(f, M.level - dt / 300);          // falls the whole scale in 300 ms
      paintMeter(M.level);
      loudMs = f > 0.4 ? loudMs + dt : 0;
      if (loudMs >= 40 && !S.heard) { S.heard = true; setMeterText(); }
    })(last);
    setMeterText();
  }
  function setMeterText() {
    $('meter-text').textContent = S.mic !== 'ok' ? '' : S.heard ? t('meter.ok') : '';
  }

  function renderWelcome() {
    var p = S.problem, al = $('alert');
    al.hidden = !p;
    if (p) {
      al.classList.toggle('alert--warn', !!p.info);
      if (p.info) al.setAttribute('role', 'status'); else al.setAttribute('role', 'alert');
      $('alert-title').textContent = t(p.key + '.title'); $('alert-reason').textContent = t(p.key + '.body');
      $('retry').hidden = !p.retry;
    }
    // The picture frame: waiting for permission, or why there is no picture.
    var note = null;
    if (S.cam === 'pending') { if (M.showPending) note = { icon: '#i-cam', text: 'preview.waiting' }; }
    else if (S.cam !== 'ok') note = { icon: '#i-cam-off', text: S.audioOnly ? 'preview.nocam' : 'preview.off' };
    $('preview-note').hidden = !note;
    if (note) { $('preview-note').querySelector('use').setAttribute('href', note.icon); $('preview-note-title').textContent = t(note.text); }
    var micShown = S.mic === 'ok' || S.mic === 'pending';
    $('meter-row').hidden = !micShown; $('meter-row').classList.toggle('is-pending', S.mic === 'pending');
    setMeterText();
    var j = $('join');
    j.dataset.i18n = S.audioOnly ? 'join.audio' : 'join';
    j.textContent = t(j.dataset.i18n);
    j.disabled = S.cam === 'pending' || !canJoin();
    $('guide').toggleAttribute('hidden', $('guide-toggle').getAttribute('aria-checked') !== 'true' || S.cam !== 'ok');
    $('guide-toggle').hidden = S.cam !== 'ok';
    $('spk-field').hidden = !SINK || $('spk').options.length < 1;
    $('cam').closest('.field').hidden = S.cam !== 'ok' && S.cam !== 'pending';
    $('mic').closest('.field').hidden = S.mic !== 'ok' && S.mic !== 'pending';
  }

  // The test tone goes to the chosen speaker. The call frame has its own device ids, so the dialog finds ours by label.
  function sinkIdForLabel(label) {
    var d = M.devices.find(function (x) { return x.kind === 'audiooutput' && x.label && x.label === label; });
    return d ? d.deviceId : '';
  }
  async function playChime(btn, labelEl, sinkId) {
    if (btn.dataset.busy) return;
    btn.dataset.busy = '1'; labelEl.textContent = t('speaker.playing');
    try {
      var AC = window.AudioContext || window.webkitAudioContext; var ctx = new AC(); await ctx.resume();
      var dest = ctx.createMediaStreamDestination(), master = ctx.createGain(); master.gain.value = 0.5; master.connect(dest);
      [[523.25, 0], [659.25, 0.2], [783.99, 0.4]].forEach(function (n) {
        var o = ctx.createOscillator(), o2 = ctx.createOscillator(), g = ctx.createGain(), at = ctx.currentTime + n[1];
        o.type = 'sine'; o.frequency.value = n[0]; o2.type = 'sine'; o2.frequency.value = n[0] * 2;
        var g2 = ctx.createGain(); g2.gain.value = 0.18; o2.connect(g2); g2.connect(g); o.connect(g);
        g.gain.setValueAtTime(0.0001, at); g.gain.exponentialRampToValueAtTime(0.5, at + 0.03); g.gain.exponentialRampToValueAtTime(0.0001, at + 1.1);
        g.connect(master); o.start(at); o2.start(at); o.stop(at + 1.2); o2.stop(at + 1.2);
      });
      var a = new Audio(); a.srcObject = dest.stream;
      if (SINK && sinkId) { try { await a.setSinkId(sinkId); } catch (e) { /* use the default */ } }
      await a.play();
      await new Promise(function (r) { setTimeout(r, 1700); });
      a.pause(); a.srcObject = null; ctx.close();
    } catch (e) { /* a blocked tone is not worth an error */ }
    delete btn.dataset.busy; labelEl.textContent = t('speaker.test');
  }

  // ── the call frame ────────────────────────────────────────────────────────────────────────
  function frameUrl() {
    var call = S.call, page;
    try { page = new URL(call.guest_page || DEFAULT_CALL.guest_page); } catch (e) { page = new URL(DEFAULT_CALL.guest_page); }
    var own = { room: 1, password: 1, label: 1, push: 1, videodevice: 1, audiodevice: 1, outputdevice: 1, cleanoutput: 1, novideo: 1, iframetarget: 1, ln: 1, autostart: 1, webcam: 1 };
    var enc = encodeURIComponent, parts = ['room=' + enc(S.link.r), 'password=' + enc(S.link.p)];
    (call.guest_params || []).forEach(function (kv) {
      var k = String(kv[0]); if (own[k]) return;
      parts.push(kv[1] === null || kv[1] === undefined ? enc(k) : enc(k) + '=' + enc(String(kv[1])));
    });
    parts.push('label=' + enc($('name').value.trim()), 'push=' + enc(S.streamId), 'autostart');
    if (S.audioOnly) parts.push('videodevice=0'); else parts.push('webcam', 'videodevice=' + enc(S.camLabel));
    // the microphone and speaker: the computer's default unless the guest picked one (GuestCore.frameDeviceParams)
    GC.frameDeviceParams(S.micPin, S.spkPin, SINK).forEach(function (kv) { parts.push(enc(kv[0]) + '=' + enc(kv[1])); });
    parts.push('cleanoutput', 'novideo', 'iframetarget=' + enc(location.origin), 'ln=' + S.lang);   // novideo: this frame receives voices only; the pictures are the SDK viewers' (see "the call stage")   // labels, borders and meters are ours (the tile layer), not the frame's
    S.frameOrigin = page.origin;
    return page.origin + page.pathname + '?' + parts.join('&');
  }
  // Never called while a camera of ours is open (the callers show the waiting screen first: GuestCore.capturePlan).
  function loadFrame() {
    var stage = $('stage'); stage.textContent = '';
    var f = document.createElement('iframe');
    f.title = brand().name || 'Call'; f.allow = 'camera; microphone; autoplay; speaker-selection; fullscreen';
    f.setAttribute('allowfullscreen', '');
    S.conn = 'connecting'; S.host = false; S.micMuted = false; S.camMuted = false; S.backNote = false;
    S.joinedAt = Date.now();
    S.frameSrc = frameUrl();
    // Every load after the first is the frame reloading itself: the desk's send-back posts `reloading` first, but VDO's
    // own history reload (a Back gesture after a tap inside it: vdo-src lib.js onpopstate) posts nothing (review I2).
    // Either way the frame comes back held: our viewers go and the waiting room shows.
    var loads = 0;
    f.addEventListener('load', function () {
      if (S.frame !== f) return;
      loads++;
      frameLooks();
      if (loads > 1 && S.screen !== 'ended') frameReloaded();
    });
    f.src = S.frameSrc; stage.appendChild(f); S.frame = f;
    if (DEBUG) S.events.push('frame');
    renderWaiting(); placeWaitFrame();
  }
  // Sent at every frame load: the hold notice is not shown (our waiting room says it), and on iOS VDO's own level of
  // our microphone is the waiting room's meter (nothing of ours captures there).
  var HOLD_CSS = '#alertModal[data-modalid="123"],#alertModal[data-modalid="123"]+#modalBackdrop{display:none!important}';
  function frameLooks() {
    cmd({ style: HOLD_CSS + LOOK_CSS });
    sendSelfLayout();
    if (IOS) cmd({ getLoudness: true });
    S.follow = { mic: {}, spk: {} };   // a (re)loaded frame opened its devices from its URL: start over from what it sees
    firstLook(S.frame, 0);
  }
  // The first look notes the computer's defaults and moves a picked device that is gone (a refresh after the device
  // went). The frame names its devices only once it has opened its camera or microphone: asked again until it does.
  function firstLook(f, n) {
    if (S.frame !== f || n > 12) return;
    followDevices().then(function (seen) { if (!seen) setTimeout(function () { firstLook(f, n + 1); }, 2500); });
  }
  function frameReloaded() {
    S.conn = 'connecting'; S.micMuted = S.camMuted = false; S.deskUuid = ''; S.joinedAt = Date.now();
    callStop();
    if (S.screen !== 'waiting') show('waiting'); else { renderWaiting(); placeWaitFrame(); }
  }
  // The waiting room's picture of the guest is the held call frame itself (its own preview of the camera it opened;
  // nothing is sent before admission), laid over the preview box. The frame stays in the call screen (moving it in the
  // DOM would reload it): guest.css shows only the frame there, inert to the pointer.
  function placeWaitFrame() {
    var f = S.frame; if (!f) return;
    var on = S.screen === 'waiting' && !S.audioOnly && !S.localLost.cam;
    if (S.screen !== 'waiting') { if (f.classList.contains('is-wait')) { f.classList.remove('is-wait'); if (!f.classList.contains('is-self')) clearFrameBox(f); } return; }
    f.classList.toggle('is-wait', on);
    if (!on) { clearFrameBox(f); return; }
    var wr = $('wait-frame').getBoundingClientRect(), sr = $('stage').getBoundingClientRect();
    if (!wr.width || !wr.height) return;
    var e = f.style;
    e.left = (wr.left - sr.left) + 'px'; e.top = (wr.top - sr.top) + 'px'; e.width = wr.width + 'px'; e.height = wr.height + 'px';
  }
  function clearFrameBox(f) { var e = f.style; e.left = e.top = e.width = e.height = ''; }
  var placeQueued = false;
  function placeWaitFrameSoon() {
    if (placeQueued || S.screen !== 'waiting') return; placeQueued = true;
    requestAnimationFrame(function () { placeQueued = false; placeWaitFrame(); });
  }
  var cib = 0, waiters = {};
  function cmd(obj) { if (S.frame && S.frame.contentWindow) S.frame.contentWindow.postMessage(obj, S.frameOrigin); }
  function ask(obj, ms) {
    return new Promise(function (resolve) {
      var id = 'c' + (++cib); obj.cib = id; waiters[id] = resolve; cmd(obj);
      setTimeout(function () { if (waiters[id]) { delete waiters[id]; resolve(null); } }, ms || 4000);
    });
  }
  function onFrameMessage(e) {
    if (!S.frame || e.source !== S.frame.contentWindow || e.origin !== S.frameOrigin) return;
    var d = e.data; if (!d || typeof d !== 'object') return;
    // Left (the ended screen): the old frame is still hanging up; nothing it says starts anything again (review M1).
    if (S.screen === 'ended' && d.action !== 'hungup') return;
    if (d.action === 'loudness') { onLoudness(d); return; }
    if (d.cib && waiters[d.cib]) { waiters[d.cib](d); delete waiters[d.cib]; return; }
    if (d.dataReceived !== undefined) {
      var env = d.dataReceived && d.dataReceived.psnext_guest;
      if (env && S.core) S.core.accept(env, Date.now()).then(function (r) {
        if (DEBUG) S.events.push('state:' + r.reason);
        if (!r.ok) return;
        if (typeof d.UUID === 'string' && d.UUID !== S.deskUuid) { S.deskUuid = d.UUID; if (C.active) refreshStreams(); }
        if (r.kind !== 'levels') onDesk();   // levels (10 a second) are read by the call's own tick (review M3)
      });
      return;
    }
    var a = d.action; if (!a) return;
    if (DEBUG && S.events[S.events.length - 1] !== a) { S.events.push(a); if (S.events.length > 40) S.events.shift(); }
    switch (a) {
      case 'joining-room': S.conn = 'connecting'; sendSelfLayout(); break;
      case 'joined-room-complete': if (S.conn === 'connecting') S.conn = 'connected'; look(); sendSelfLayout(); break;
      case 'new-main-director': S.host = true; if (S.conn === 'connecting') S.conn = 'connected'; break;
      case 'transferred': look(); S.backNote = false; if (S.screen !== 'call') { show('call'); say(t('wait.title')); } callStart(); break;
      case 'reloading': S.backNote = true; S.conn = 'connecting'; S.micMuted = S.camMuted = false; S.deskUuid = ''; callStop(); show('waiting'); break;
      case 'hungup': ss('psn_joined', null); callStop(); if (S.screen !== 'ended') show('ended'); break;
      case 'mic-mute-state': if (typeof d.value === 'boolean') { S.micMuted = d.value; C.zeroFrom = performance.now(); renderCall(); } break;
      case 'video-mute-state': if (typeof d.value === 'boolean') { S.camMuted = d.value; renderCall(); } break;
    }
    if (a !== 'loudness') renderWaiting();
  }

  // The call view is VDO.Ninja's page: give it our dark background so no blue edge shows around the tiles.
  var LOOK_CSS = 'html,body,#main,#gridlayout{background:#16181A!important}video{border-radius:10px!important}';
  function look() { cmd({ style: LOOK_CSS }); }

  // ── desk state → what is shown ────────────────────────────────────────────────────────────
  var brandSeen = null, brandRef = null;
  function onDesk() {
    var v = S.view = S.core.view(Date.now());
    if (v.brand && v.brand !== brandRef) {        // a new brand message (the model keeps the same object until one comes)
      brandRef = v.brand;
      var key = JSON.stringify(v.brand);
      if (key !== brandSeen) {
        brandSeen = key; S.brandLive = normBrand(v.brand, ''); ls('psn_brand_' + S.link.s, JSON.stringify(v.brand));
        if (!ls('psn_lang')) { S.lang = pickLanguage(); applyI18n(); }
        renderAll();
      }
    }
    renderLive();
  }
  var lastLayoutAt = 0;
  function tick() {
    if (S.screen === 'waiting' && S.frame) {
      if (IOS && !ownLoudFresh(1000) && M.level) { M.level = 0; paintMeter(0); }
      var n = Date.now(); if (n - lastLayoutAt > 2000) { lastLayoutAt = n; sendSelfLayout(); placeWaitFrame(); }
    }
    if (!S.core || (S.screen !== 'waiting' && S.screen !== 'call')) return;
    S.view = S.core.view(Date.now()); renderLive();
  }
  function renderLive() { renderWaiting(); renderCall(); if (DEBUG) renderDebug(); }

  // m:ss, or h:mm:ss from the first hour
  function fmtTime(ms) {
    var n = Math.max(0, Math.floor(ms / 1000)), h = Math.floor(n / 3600), m = Math.floor(n % 3600 / 60), x = n % 60;
    var p = function (v) { return String(v).padStart(2, '0'); };
    return h ? h + ':' + p(m) + ':' + p(x) : m + ':' + p(x);
  }

  function setRow(id, state, reason, fix) {
    var row = $(id); if (row.dataset.state !== state) row.dataset.state = state;
    var r = row.querySelector('.row__reason'); if (r.textContent !== reason) r.textContent = reason;
    var f = row.querySelector('[data-fix]'); if (f) f.hidden = !fix;
  }
  function renderWaiting() {
    if (S.screen !== 'waiting') return;
    placeWaitFrameSoon();   // rows or language may have moved the preview box (re-placed on the next frame)
    var v = S.view, now = Date.now();
    // The picture is the held call frame laid over this box (placeWaitFrame); the note shows only when there is none.
    var noteText = S.audioOnly ? t('preview.nocam') : S.localLost.cam ? t('preview.off') : '';
    $('wait-note').hidden = !noteText; $('wait-note-title').textContent = noteText;
    $('wait-note').querySelector('use').setAttribute('href', '#i-cam-off');
    // The level: our microphone capture (desktop), or VDO's own activity value of what the frame captures (iOS).
    var mlive = IOS ? ownLoudFresh(3000) : trackLive(localTrack('mic')) && !S.localLost.mic;
    $('wait-meter-row').hidden = !mlive;
    // rows: Camera, Microphone, Connection
    if (S.audioOnly) setRow('row-cam', 'wait', t('wait.cam.none'), false);
    else if (S.localLost.cam) setRow('row-cam', 'bad', t('row.lost'), true);
    else setRow('row-cam', 'ok', '', false);
    if (S.localLost.mic) setRow('row-mic', 'bad', t('row.lost'), true); else setRow('row-mic', 'ok', '', false);
    var live = v && v.connected && !v.stale;
    var conn = live ? 'host' : (S.host && !(v && v.closed)) ? 'host' : S.conn;   // closed: the studio left this show's call
    var slow = conn === 'connecting' && now - S.joinedAt > 25000;
    var key = conn === 'host' ? 'conn.host' : conn === 'connected' ? 'conn.connected' : (slow ? 'conn.slow' : 'conn.connecting');
    setRow('chk-conn', conn === 'connecting' ? (slow ? 'warn' : 'wait') : 'ok', t(key), false);
    var desk = '';
    if (v && v.connected) {
      if (v.stale) desk = t('status.studio');
      else if (v.phase === 'recording' || v.phase === 'countdown') desk = t('desk.recording');
      else if (v.phase === 'starting') desk = t('desk.starting');
      else if (v.phase === 'stopping') desk = t('desk.stopping');
    }
    if ($('wait-desk').textContent !== desk) $('wait-desk').textContent = desk;
    $('wait-back').hidden = !S.backNote || !!(v && v.closed);   // not "let in again shortly" once the studio left
  }

  // The one status shown in the top bar: {cls, text, time, hint} or null. Never a recording or saved claim while stale.
  function statusChip(v) {
    var now = Date.now();
    if (navigator.onLine === false) return { cls: 'is-bad', text: t('status.offline'), hint: t('status.offline.hint') };
    if (v.stale) return v.connected ? { cls: 'is-warn', text: t('status.studio') } : null;
    var rec = v.you.recording, ph = v.phase;
    if (v.canceled && v.canceledAt && now - v.canceledAt < 6000 && (ph === 'standby' || ph === 'stopping')) return { cls: 'is-warn', text: t('rec.canceled') };
    if (ph === 'countdown') return { cls: 'is-warn is-count', text: t('rec.starting') };
    if (ph === 'starting') return { cls: 'is-warn', text: t('rec.starting') };
    if (ph === 'recording') return { cls: 'is-rec', text: t(rec === 'recording' ? 'rec.recording' : 'rec.studio'), time: v.elapsedMs != null ? fmtTime(v.elapsedMs) : '' };
    if (rec === 'saved') return { cls: 'is-saved', text: t('rec.saved') };
    if (rec === 'check') return { cls: 'is-warn', text: t('rec.check') };
    if (rec === 'saving') return { cls: 'is-warn', text: t('rec.saving') };
    if (ph === 'stopping') return { cls: 'is-warn', text: t('rec.stopping') };
    if (now < S.nextLabelUntil) return { cls: 'is-quiet', text: t('rec.next') };
    return null;
  }

  function renderCall() {
    var v = S.view || { connected: false, stale: true, phase: null, you: {}, people: [] };
    // One status at a time in the header: no internet > studio news stale > recording state > "connected".
    var pill = $('rec-pill'), p = S.screen === 'call' ? statusChip(v) : null;
    pill.hidden = !p;
    $('net').hidden = !!p;
    if (!p) { var nt = t('net.ok'); if ($('net-text').textContent !== nt) $('net-text').textContent = nt; }
    if (p) {
      pill.className = 'pill ' + p.cls;
      if ($('rec-text').textContent !== p.text) { $('rec-text').textContent = p.text; if (p.cls !== 'is-rec' || S.lastRecSaid !== p.text) say(p.text); S.lastRecSaid = p.text; }
      $('rec-time').textContent = p.time || '';
      $('rec-hint').textContent = p.hint || '';
    } else S.lastRecSaid = '';
    // countdown overlay
    var ov = $('overlay'), now = Date.now();
    if (S.screen === 'call' && !v.stale && v.phase === 'countdown' && v.countdownRemainingMs != null && v.countdownRemainingMs > 0) {
      var n = Math.ceil(v.countdownRemainingMs / 1000);
      ov.hidden = false; ov.classList.remove('is-cancel');
      $('ov-label').textContent = t('count.label'); $('ov-num').textContent = String(n);
      $('ov-num').hidden = false;
      if (!S.countdownAnnounced) { S.countdownAnnounced = true; say(t('count.aria', { n: n })); }
    } else if (S.screen === 'call' && v.canceled && v.canceledAt && now - v.canceledAt < 6000 && !v.stale) {
      ov.hidden = false; ov.classList.add('is-cancel'); $('ov-label').textContent = t('count.canceled'); $('ov-num').hidden = true;
      S.countdownAnnounced = false;
    } else { ov.hidden = true; if (v.phase !== 'countdown') S.countdownAnnounced = false; }
    // a new episode id: the status label says "Next recording" for 6 s (no title, no banner)
    if (S.screen === 'call' && v.nextEpisode && v.nextEpisodeAt && v.nextEpisodeAt !== S.nextShownAt) { S.nextShownAt = v.nextEpisodeAt; S.nextLabelUntil = now + 6000; }
    // controls
    var micOn = !S.micMuted, camOn = !S.camMuted, mic = $('ctl-mic'), cam = $('ctl-cam');
    mic.setAttribute('aria-pressed', String(!micOn));
    mic.setAttribute('aria-label', t(micOn ? 'ctl.mic.aria.on' : 'ctl.mic.aria.off')); mic.title = t(micOn ? 'ctl.mic.mute' : 'ctl.mic.unmute');
    $('ctl-mic-use').setAttribute('href', micOn ? '#i-mic' : '#i-mic-off');
    cam.hidden = S.audioOnly;
    cam.setAttribute('aria-pressed', String(!camOn));
    cam.setAttribute('aria-label', t(camOn ? 'ctl.cam.aria.on' : 'ctl.cam.aria.off')); cam.title = t(camOn ? 'ctl.cam.off' : 'ctl.cam.on');
    $('ctl-cam-use').setAttribute('href', camOn ? '#i-cam' : '#i-cam-off');
    renderView(); renderTiles(); fitBrandName();
  }


  // ── the call stage ────────────────────────────────────────────────────────────────────────
  // Video architecture (Kyle, 2026-12-10; docs/guest-experience/redesign/FEASIBILITY_VIDEO.md (b), "SDK hybrid"):
  //  - The VDO.Ninja iframe (`&novideo`) keeps the CALL: hold, admission, our microphone, every voice we hear, the
  //    recording. It draws only our own preview, and that iframe IS the self tile: moved and sized over its tile with
  //    CSS (never re-parented: that would reload it) and told by `layout` to fill itself with our own picture.
  //  - NinjaSDK (vendored, guest/vendor/) runs in THIS page as VIDEO-ONLY viewers of the studio and of every other
  //    guest. The studio is ONE connection and one MediaStream; the wide view and each person's close-up are just
  //    <video> elements on that stream (the close-ups are CSS crops), so switching views changes no connection.
  //  - SECURITY INVARIANT: the viewers exist only between the frame's `transferred` (admission) and its
  //    `reloading` / `hungup` / our leave / page hide. A held guest has no SDK, no socket and no peer connection of ours.
  //    (The hold is enforced only by an honest page: FEASIBILITY_VIDEO.md, "Held guest's viewers before admission".)
  //  - Borders, names, meters and the countdown are ours, in #tiles above the pictures.
  //
  // Observed with VDO.Ninja 2026-12-10 (headless Chrome, public handshake server), {getLoudness:true}:
  //   first message  {action:'loudness', mode:'snapshot', loudness:{<streamID>: false, ...}}   (ignored: not numbers)
  //   then ~10 Hz PER stream, one message each:
  //     {action:'loudness', mode:'update', loudness:{<streamID>: n}, value:n, UUID:<sender's uuid>}
  //   our own stream: same shape but no UUID. n is an integer, uncalibrated (see FEASIBILITY_AUDIO.md), 0 = silent.
  //   Every update also carries the request's `cib`, so loudness is handled BEFORE the cib waiters. (The video study's
  //   "bare array like [0,7]" was the `value` field read as if it were the whole message.)
  //   {getStreamInfo:true} -> {streamInfo:{<uuid>:{label, streamID, info:{director?}}}} (everyone but ourselves);
  //   The studio is the stream whose uuid is the one that delivers our signed state (dataReceived.UUID).
  var SDK_FILE = 'vendor/vdoninja-sdk-1.6.2.min.js';   // sha256 in guest/vendor/README.md
  var C = {
    active: false, gen: 0, sdk: null, sdkReady: false, sdkTries: 0, viewed: {}, streams: {}, res: {}, resWant: {},
    studioId: '', peers: [], loud: {}, tiles: {}, rects: null, phone: false, mode: 'wide', hostSig: '', v: null,
    ownNonZeroAt: 0, ownSeenAt: 0, capLoudAt: 0, zeroFrom: 0, warn: false,
    timer: 0, infoTimer: 0, infoAt: 0, infoBusy: false, lvl: {}, lastPaint: 0, selfSentAt: 0
  };
  var BACKEND = { individual: true };           // the studio close-ups come from the SDK viewer (one stream, CSS crops)

  // ── who is in the studio, and the view ──
  function studioHosts() {      // the studio's people, in seat order (the desk sends them left to right); idx = place in view.people
    var v = C.v || S.view, out = [];
    if (v && Array.isArray(v.people)) v.people.forEach(function (p, i) {
      if (p && p.role === 'host') out.push({ name: p.name, cx: typeof p.cx === 'number' ? p.cx : null, idx: i });
    });
    return out;
  }
  function individualAvailable() { return !!(BACKEND.individual && C.active && studioHosts().length >= 1 && C.streams[C.studioId]); }
  function viewMode() { return individualAvailable() && S.viewPref === 'grid' ? 'grid' : 'wide'; }

  function callStart() {
    if (C.active) return;
    C.active = true; C.gen++; C.loud = {}; C.studioId = ''; C.studioUuid = ''; C.peers = []; C.zeroFrom = performance.now(); C.ownNonZeroAt = 0; C.ownSeenAt = 0; C.capLoudAt = 0; C.lvl = {};
    C.sdkTries = 0; C.hostSig = ''; C.v = S.view;
    cmd({ getLoudness: true });                  // no cib: every loudness update would echo it
    sendSelfLayout();
    refreshStreams();
    startSdk(C.gen);
    C.timer = setInterval(callTick, 50);
    C.infoTimer = setInterval(function () { refreshStreams(); sendSelfLayout(); }, 2000);
    relayout(true);
  }
  function callStop() {
    stopSdk();
    if (!C.active && !Object.keys(C.tiles).length) return;
    C.active = false; clearInterval(C.timer); clearInterval(C.infoTimer);
    Object.keys(C.tiles).forEach(removeTile); C.tiles = {}; C.rects = null; C.mode = 'wide';
    placeSelf(null);
    setWarn(false); renderView();
  }

  // ── the SDK viewers (video only) ──
  function loadSdk() {
    if (window.VDONinjaSDK) return Promise.resolve();
    if (C.sdkLoading) return C.sdkLoading;
    C.sdkLoading = new Promise(function (resolve, reject) {
      var sc = document.createElement('script'); sc.src = SDK_FILE; sc.onload = resolve;
      sc.onerror = function () { C.sdkLoading = null; reject(new Error('sdk')); };
      document.head.appendChild(sc);
    });
    return C.sdkLoading;
  }
  function startSdk(gen) {
    if (!C.active || gen !== C.gen) return;
    loadSdk().then(function () {
      if (gen !== C.gen || !window.VDONinjaSDK) return null;
      var ep = GC.sdkEndpoint(S.call.guest_page, S.call.guest_params);   // the frame's own handshake server and salt (review M11)
      var vdo = C.sdk = new window.VDONinjaSDK({ host: ep.host, salt: ep.salt, password: S.link.p });
      vdo.addEventListener('track', function (e) {
        var d = e && e.detail !== undefined ? e.detail : e;
        if (gen !== C.gen || !d || !d.track || d.track.kind !== 'video' || typeof d.streamID !== 'string') return;
        var cur = C.streams[d.streamID];
        if (!cur || cur.getVideoTracks()[0] !== d.track) C.streams[d.streamID] = new MediaStream([d.track]);
        applyRes(d.streamID); relayout(true); renderView();
      });
      return vdo.connect().then(function () { if (gen !== C.gen) return null; return vdo.joinRoom({ room: S.link.r, password: S.link.p }); })
        .then(function () { if (gen !== C.gen) return; C.sdkReady = true; C.sdkTries = 0; syncViews(); renderTiles(); });
    }).catch(function () {
      if (gen !== C.gen) return;
      // the pictures wait as plain tiles saying so; the call goes on. Retried for as long as we are admitted (review M2).
      stopSdkOnly(); renderTiles();
      setTimeout(function () { startSdk(gen); }, GC.sdkRetryDelay(++C.sdkTries));
    });
  }
  function stopSdkOnly() {
    var v = C.sdk; C.sdk = null; C.sdkReady = false; C.viewed = {}; C.streams = {}; C.res = {};
    if (v) { try { v.disconnect(); } catch (e) { /* already gone */ } }
  }
  function stopSdk() { C.gen++; stopSdkOnly(); }
  function syncViews() {
    if (!C.sdk || !C.sdkReady) return;
    var want = [C.studioId].concat(C.peers.map(function (p) { return p.id; })).filter(Boolean);
    want.forEach(function (id) {
      if (C.viewed[id]) return; C.viewed[id] = 1;
      C.sdk.view(id, { audio: false, video: true }).then(function () { applyRes(id); }, function () { delete C.viewed[id]; });   // retried at the next refresh
    });
    Object.keys(C.viewed).forEach(function (id) {
      if (want.indexOf(id) >= 0) return;
      try { C.sdk.stopViewing(id); } catch (e) { /* ignore */ }
      delete C.viewed[id]; delete C.streams[id]; delete C.res[id];
    });
  }
  // The SDK asks every publisher for full size. Another guest's tile is small: ask for the tile's size (VDO's own
  // requestResolution on the viewer's data channel, the same internal the desk uses; FEASIBILITY_VIDEO.md Q4). The
  // studio is left alone (the desk already publishes the size we want: 1280x720).
  function applyRes(id) {
    var want = C.resWant[id]; if (!want || !C.sdk || !C.sdk.connections) return;
    var key = want.w + 'x' + want.h; if (C.res[id] === key) return;
    var sent = false;
    try {
      C.sdk.connections.forEach(function (c, uuid) {
        if (c && c.viewer && c.viewer.streamID === id) { C.sdk._sendDataInternal({ requestResolution: { w: want.w, h: want.h, s: true } }, uuid, null, 'viewer'); sent = true; }
      });
    } catch (e) { /* an internal: tolerated */ }
    if (sent) C.res[id] = key;
  }

  function refreshStreams() {
    if (!C.active || C.infoBusy) return;
    C.infoBusy = true;
    ask({ getStreamInfo: true }, 1500).then(function (r) {
      C.infoBusy = false;
      if (!C.active || !r || !r.streamInfo || typeof r.streamInfo !== 'object') return;
      var info = r.streamInfo, ids = [], changed = false;
      Object.keys(info).forEach(function (uuid) {
        var e = info[uuid]; if (!e || typeof e.streamID !== 'string') return;
        var id = e.streamID;
        if (S.deskUuid && uuid === S.deskUuid) {
          if (C.studioId !== id) { C.studioId = id; changed = true; }
          if (C.studioUuid !== uuid) {   // the desk page came back (a new uuid): view the studio again, as a returning guest (review M8)
            if (C.studioUuid && C.viewed[id]) { if (C.sdk) { try { C.sdk.stopViewing(id); } catch (e3) { /* ignore */ } } delete C.viewed[id]; delete C.streams[id]; delete C.res[id]; }
            C.studioUuid = uuid; changed = true;
          }
          return;
        }
        if (id === S.streamId) return;
        if (!S.deskUuid && e.info && e.info.director) return;      // the studio, before its first signed message names it
        ids.push(id);
        var p = C.peers.find(function (x) { return x.id === id; }), label = typeof e.label === 'string' ? e.label : '';
        if (!p) { C.peers.push({ id: id, label: label, uuid: uuid }); changed = true; }
        else {
          if (p.label !== label) { p.label = label; changed = true; }
          if (p.uuid !== uuid) {     // the guest came back (reloaded, sent back and admitted again): the old connection is dead, ask for a new picture
            p.uuid = uuid; changed = true;
            if (C.sdk) { try { C.sdk.stopViewing(id); } catch (e2) { /* ignore */ } }
            delete C.viewed[id]; delete C.streams[id]; delete C.res[id];
          }
        }
      });
      var keep = C.peers.filter(function (p) { return ids.indexOf(p.id) >= 0; });
      if (keep.length !== C.peers.length) { C.peers = keep; changed = true; }
      syncViews();
      if (changed) relayout(true);
    });
  }

  function onLoudness(d) {
    if (d.mode !== 'update' || !d.loudness || typeof d.loudness !== 'object') return;
    var now = performance.now();
    Object.keys(d.loudness).forEach(function (id) {
      var v = d.loudness[id]; if (typeof v !== 'number' || !isFinite(v)) return;
      C.loud[id] = { v: v, t: now };
      if (id === S.streamId) { C.ownSeenAt = now; if (v > 0) C.ownNonZeroAt = now; if (IOS && S.screen === 'waiting') paintOwnActivity(v, now); return; }
      if (d.UUID && S.deskUuid && d.UUID === S.deskUuid && C.studioId !== id) { C.studioId = id; syncViews(); relayout(true); return; }
      if (C.active && id !== C.studioId && !C.peers.some(function (p) { return p.id === id; }) && now - C.infoAt > 400) { C.infoAt = now; refreshStreams(); }
    });
  }

  // iOS waiting room: the meter is VDO's own (uncalibrated) level of the frame's capture, green only.
  function ownLoudFresh(ms) { var l = C.loud[S.streamId]; return !!l && performance.now() - l.t < ms; }
  function paintOwnActivity(v, now) {
    var wasShown = !$('wait-meter-row').hidden;
    M.level = Math.max(actFrac(v), M.level - (now - (M.actAt || now)) / 300); M.actAt = now;
    paintMeter(M.level);
    if (!wasShown) renderWaiting();
  }

  // ── tiles ──
  // keys: 'studio' (wide) | 'crop:<i>' (a studio person, individual) | 'p:<streamID>' (another guest) | 'self'
  // A guest the desk sent back to the waiting room stays in the call frame's list (held, sending nothing) until its
  // connection closes, and the list's `queued` flag is stale for guests admitted later. So a guest only gets a tile
  // once something of theirs reaches us: a loudness update (any value, ~10 Hz while their microphone is in the call)
  // or a picture. Nothing of theirs for 10 s and the tile goes again.
  function visiblePeers() {
    var now = performance.now();
    return C.peers.filter(function (p) {
      var l = C.loud[p.id], vt = C.streams[p.id] && C.streams[p.id].getVideoTracks()[0];
      return (vt && vt.readyState === 'live' && !vt.muted) || (l && now - l.t < 10000);   // a dead connection's last picture is not "there"
    });
  }
  function tileKeys(mode, hosts) {
    var keys = [];
    if (mode === 'grid') hosts.forEach(function (h, i) { keys.push('crop:' + i); }); else keys.push('studio');
    visiblePeers().forEach(function (p) { keys.push('p:' + p.id); });
    keys.push('self');
    return keys;
  }
  function streamIdOf(key) { return key === 'studio' || key.indexOf('crop:') === 0 ? C.studioId : key === 'self' ? S.streamId : key.slice(2); }
  function makeSegs(el, n) {
    el.textContent = '';
    var segs = [];
    for (var i = 0; i < n; i++) { var sg = document.createElement('i'); sg.className = 'g'; el.appendChild(sg); segs.push(sg); }
    return segs;
  }
  function ensureTile(key) {
    var tl = C.tiles[key]; if (tl) return tl;
    var el = document.createElement('div'); el.className = 'tile'; el.dataset.tile = key.split(':')[0];
    var plate = document.createElement('div'); plate.className = 'plate';
    var cam = document.createElementNS('http://www.w3.org/2000/svg', 'svg'); cam.setAttribute('class', 'icon tile__cam'); cam.setAttribute('aria-hidden', 'true');
    var cu = document.createElementNS('http://www.w3.org/2000/svg', 'use'); cu.setAttribute('href', '#i-cam-off'); cam.appendChild(cu);
    var mic = document.createElementNS('http://www.w3.org/2000/svg', 'svg'); mic.setAttribute('class', 'icon tile__mic'); mic.setAttribute('aria-hidden', 'true');
    var mu = document.createElementNS('http://www.w3.org/2000/svg', 'use'); mu.setAttribute('href', '#i-mic'); mic.appendChild(mu);
    var meter = document.createElement('div'); meter.className = 'meter';
    var label = document.createElement('span'); label.className = 'plate__label';
    plate.appendChild(cam); plate.appendChild(mic); plate.appendChild(meter); plate.appendChild(label); el.appendChild(plate);
    $('tiles').appendChild(el);
    tl = C.tiles[key] = { key: key, el: el, plate: plate, cam: cam, mic: mic, mu: mu, meter: meter, label: label, video: null, segs: [], n: 0, lit: -1, tint: '', mode: '' };
    return tl;
  }
  function removeTile(k) {
    var tl = C.tiles[k]; if (!tl) return;
    if (tl.video) { tl.video.srcObject = null; tl.video.remove(); }
    tl.el.remove();
  }
  // What a tile's meter can honestly show. 'db' = a real level in dBFS (our own capture; the desk's per-person levels),
  // 'activity' = VDO's uncalibrated value (green only), 'muted', or 'none' = no meter element at all.
  function tileMode(key) {
    if (key === 'self') {
      if (S.micMuted) return 'muted';
      if (!IOS && trackLive(localTrack('mic')) && !S.localLost.mic) return 'db';
      if (IOS) { var l = C.loud[S.streamId]; return l && performance.now() - l.t < 3000 ? 'activity' : 'none'; }
      return 'none';
    }
    if (key.indexOf('crop:') === 0) {
      var h = studioHosts()[+key.slice(5)], lv = C.v && C.v.levels;
      return h && Array.isArray(lv) && typeof lv[h.idx] === 'number' && isFinite(lv[h.idx]) ? 'db' : 'none';
    }
    return C.streams[streamIdOf(key)] || key !== 'studio' ? 'activity' : 'none';
  }
  function setTileMode(tl, mode, w) {   // w: the tile's width: a small tile gets a short meter so its name still fits
    var n = w >= 220 ? 14 : w >= 150 ? 8 : 6, tint = mode === 'db' ? 'db' : 'act';
    if (tl.n !== n || tl.tint !== tint) {
      tl.segs = makeSegs(tl.meter, n); tl.n = n; tl.tint = tint; tl.lit = -1;
      tl.segs.forEach(function (sg, i) { var d = -60 + 60 * (i + 1) / n; sg.className = tint === 'db' ? (d <= -18 ? 'g' : d <= -6 ? 'y' : 'r') : 'g'; });
    }
    tl.mode = mode;
    tl.meter.hidden = mode === 'muted' || mode === 'none';
    tl.mic.toggleAttribute('hidden', mode === 'none');
    tl.mu.setAttribute('href', mode === 'muted' ? '#i-mic-off' : '#i-mic');
    tl.plate.classList.toggle('is-muted', mode === 'muted');
  }
  function paintTile(tl, f) {
    var k = Math.round(f * tl.n); if (k === tl.lit) return; tl.lit = k;
    for (var i = 0; i < tl.segs.length; i++) tl.segs[i].classList.toggle('on', i < k);
  }

  // ── layout ──
  var relayoutQueued = false;
  function relayout(force) {
    if (!C.active) return;
    if (force) { relayoutNow(); return; }
    if (relayoutQueued) return; relayoutQueued = true;
    requestAnimationFrame(function () { relayoutQueued = false; relayoutNow(); });
  }
  function relayoutNow() {
    if (!C.active) return;
    var st = $('stage'), W = st.clientWidth, H = st.clientHeight; if (!W || !H) return;
    var phone = GL.isPhone(window.innerWidth, window.innerHeight), pad = phone ? GL.PAD_PHONE : GL.PAD;
    var hosts = studioHosts(), mode = viewMode(), keys = tileKeys(mode, hosts), rects = {}, o = { phone: phone };
    if (mode === 'grid') {   // sharper beats bigger: a tile is never drawn more than 1.25x the crop's own source pixels
      var sv = C.streams[C.studioId], vt = sv && sv.getVideoTracks()[0], vw = (vt && vt.getSettings && vt.getSettings().width) || 0;
      if (vw < 960) vw = 1280;          // the desk publishes 1280 wide; a link still ramping up does not shrink the grid
      o.maxTileW = Math.floor(1.25 * vw / Math.max(hosts.length, 2));
      var g = GL.layoutGrid(W - 2 * pad, H - 2 * pad, keys.length, o); keys.forEach(function (k, i) { rects[k] = g[i]; }); }
    else { var lay = GL.layoutWide(W - 2 * pad, H - 2 * pad, keys.length - 1, o); keys.forEach(function (k, i) { rects[k] = i === 0 ? lay.studio : lay.tiles[i - 1]; }); }
    Object.keys(C.tiles).forEach(function (k) { if (keys.indexOf(k) < 0) { removeTile(k); delete C.tiles[k]; delete C.lvl[k]; } });
    var centres = GL.cropCentres(hosts);
    var dpr = Math.min(2, window.devicePixelRatio || 1);
    keys.forEach(function (k) {
      var tl = ensureTile(k), r = rects[k], e = tl.el.style;
      e.left = (pad + r.x) + 'px'; e.top = (pad + r.y) + 'px'; e.width = r.w + 'px'; e.height = r.h + 'px';
      if (r.w < 150) tl.el.setAttribute('data-compact', ''); else tl.el.removeAttribute('data-compact');
      if (k === 'self') placeSelf({ x: pad + r.x, y: pad + r.y, w: r.w, h: r.h });
      else drawVideo(tl, k, r, hosts, centres);
      if (k.indexOf('p:') === 0) {   // another guest's picture only needs to be as big as its tile
        var w = Math.min(1280, Math.max(160, Math.round(r.w * dpr / 40) * 40)); C.resWant[k.slice(2)] = { w: w, h: Math.round(w * 9 / 16) }; applyRes(k.slice(2));
      }
    });
    C.rects = rects; C.phone = phone; C.mode = mode;
    renderTiles();
  }
  // The picture of one tile: the studio (contained: the wide is never cropped), a close-up (the same video drawn
  // larger inside the tile), another guest (covers). No stream yet = a plain tile with its name.
  function drawVideo(tl, key, r, hosts, centres) {
    var stream = C.streams[streamIdOf(key)];
    if (!stream) { if (tl.video) { tl.video.srcObject = null; tl.video.remove(); tl.video = null; } return; }
    if (!tl.video) {
      var v = document.createElement('video'); v.muted = true; v.autoplay = true; v.playsInline = true; v.setAttribute('playsinline', '');
      v.addEventListener('loadedmetadata', function () { relayout(false); });
      tl.el.insertBefore(v, tl.el.firstChild); tl.video = v;
    }
    var vd = tl.video;
    if (vd.srcObject !== stream) { vd.srcObject = stream; var pl = vd.play(); if (pl && pl.catch) pl.catch(function () { /* muted autoplay: retried by the next stream */ }); }
    var e = vd.style;
    if (key.indexOf('crop:') === 0) {
      var i = +key.slice(5), cr = GL.cropRect(r.w - 2, r.h - 2, vd.videoWidth || 1280, vd.videoHeight || 720, centres[i], hosts.length);
      vd.className = 'crop'; e.left = cr.left + 'px'; e.top = cr.top + 'px'; e.width = cr.width + 'px'; e.height = cr.height + 'px';
    } else {
      vd.className = key === 'studio' ? 'fit' : 'cover'; e.left = e.top = e.width = e.height = '';
    }
  }
  // The push iframe IS our own tile.
  function placeSelf(r) {
    var f = S.frame; if (!f) return;
    var e = f.style;
    if (!r) { e.left = e.top = e.width = e.height = ''; f.classList.remove('is-self'); return; }
    f.classList.add('is-self'); e.left = r.x + 'px'; e.top = r.y + 'px'; e.width = r.w + 'px'; e.height = r.h + 'px';
  }
  function sendSelfLayout() {
    if (!S.streamId) return;
    var l = {}; l[S.streamId] = { x: 0, y: 0, w: 100, h: 100, c: false };
    cmd({ layout: l });
  }
  // names, the camera-off look, the pending look: whatever is not the meter level
  function renderTiles() {
    if (!C.active || !C.rects) return;
    var hosts = studioHosts(), grid = C.mode === 'grid', many = visiblePeers().length >= 1 || grid;
    Object.keys(C.tiles).forEach(function (k) {
      var tl = C.tiles[k], hasPic = k === 'self' || !!C.streams[streamIdOf(k)];
      var camOff = k === 'self' && (S.camMuted || S.audioOnly);
      tl.el.classList.toggle('is-pending', !hasPic || camOff);
      tl.cam.toggleAttribute('hidden', !camOff);
      var text = '';
      if (k === 'self') text = S.micMuted ? t('tile.muted') : many ? t('tile.you') : '';
      else if (k.indexOf('crop:') === 0) { var h = hosts[+k.slice(5)]; text = h ? h.name : ''; }
      else if (k === 'studio') text = hasPic ? '' : C.sdkReady ? t('tile.studio') : t('conn.connecting');   // the pictures' viewer is (re)connecting
      else { var p = C.peers.find(function (x) { return 'p:' + x.id === k; }); text = many && p && p.label ? p.label : ''; }
      if (tl.label.textContent !== text) tl.label.textContent = text;
      tl.label.classList.toggle('is-keep', (!hasPic && k !== 'self') || (k === 'self' && S.micMuted) || k.indexOf('crop:') === 0);
      tl.label.hidden = !text;
      setTileMode(tl, tileMode(k), C.rects[k] ? C.rects[k].w : 280);
    });
  }
  // The meters, 20 times a second at most. A value older than 1 s (3 s for our own on iOS) is silence: all segments unlit.
  function actFrac(v) { return Math.max(0, Math.min(1, v / 50)); }
  function dbFrac(db) { return Math.max(0, Math.min(1, (db + 60) / 60)); }
  function callTick() {
    if (!C.active) return;
    var now = performance.now(), dt = Math.min(200, now - (C.lastPaint || now - 50)); C.lastPaint = now;
    C.v = S.core ? S.core.view(Date.now()) : S.view;
    var hosts = studioHosts(), sig = JSON.stringify([hosts.map(function (h) { return [h.name, h.cx]; }), visiblePeers().map(function (p) { return p.id; })]);
    if (sig !== C.hostSig) { C.hostSig = sig; relayout(true); renderView(); }
    var needRender = false;
    Object.keys(C.tiles).forEach(function (k) {
      var tl = C.tiles[k], f = 0, id = streamIdOf(k), m = tileMode(k);
      if (m !== tl.mode) needRender = true;
      if (k === 'self' && m === 'db') f = M.level;
      else if (k.indexOf('crop:') === 0) {
        var h = hosts[+k.slice(5)], lv = C.v && C.v.levels, db = h && Array.isArray(lv) && typeof lv[h.idx] === 'number' ? lv[h.idx] : null;
        f = Math.max(db === null ? 0 : dbFrac(db), (C.lvl[k] || 0) - dt / 300); C.lvl[k] = f; if (db === null) f = 0;
      } else if (id) {
        var l = C.loud[id], fresh = l && now - l.t < (k === 'self' ? 3000 : 1000), raw = fresh ? actFrac(l.v) : 0;
        f = Math.max(raw, (C.lvl[k] || 0) - dt / 300); C.lvl[k] = f; if (!fresh) f = 0;
      }
      paintTile(tl, f);
    });
    if (needRender) renderTiles();
    // our capture hears speech, the call's own measurement of what it sends stays at zero: the microphone is not in the call
    if (!IOS && !S.micMuted && trackLive(localTrack('mic')) && M.raw > 0.333) C.capLoudAt = now;
    var from = Math.max(C.ownNonZeroAt, C.zeroFrom);
    var warn = !IOS && !S.micMuted && trackLive(localTrack('mic')) && C.ownSeenAt > now - 2000 && now - from >= 3000 && C.capLoudAt > from;
    if (warn !== C.warn) { setWarn(warn); if (warn) say(t('warn.mic')); }
    if (warn) recoverMic('silent');      // and the call's microphone is opened again (at most every 20 s)
  }

  // The not-reaching warning: a bar under the header; the stage (and our tile layer) move down by its height while it is up.
  function setWarn(on) {
    C.warn = on; $('callwarn').hidden = !on; $('screen-call').classList.toggle('has-warn', on);
    relayout(false);
  }
  // The show name gives way before the status does: when it would be cut short it is hidden (the logo stays).
  function fitBrandName() {
    var el = document.querySelector('.callbar__show'); if (!el) return;
    var logo = document.querySelector('.callbar .logo'), tools = document.querySelector('.callbar__tools');
    var st = !$('rec-pill').hidden ? $('rec-pill') : $('net');
    el.hidden = false; if (logo) logo.hidden = false;
    if (el.scrollWidth > el.clientWidth + 1) el.hidden = true;
    // still no room for the status (a long time on a small phone): the logo goes too; the status is never the one cut
    if (logo && tools && st.getBoundingClientRect().right > tools.getBoundingClientRect().left + 1) logo.hidden = true;
  }

  // ── the view switcher: wide / individual. Shown once a studio person is known and the studio picture arrives. ──
  function renderView() {
    var sw = $('viewswitch'), mode = viewMode();
    sw.hidden = !individualAvailable();
    [['view-wide', 'wide'], ['view-grid', 'grid']].forEach(function (x) {
      var b = $(x[0]); b.setAttribute('aria-checked', String(mode === x[1])); b.tabIndex = mode === x[1] ? 0 : -1;
    });
  }
  function setView(mode, persist) {
    S.viewPref = mode === 'grid' ? 'grid' : 'wide';
    if (persist) ls('psn_view', S.viewPref);
    renderView(); relayout(true);
  }

  // ── call controls ─────────────────────────────────────────────────────────────────────────
  function toggleMic() { S.micMuted = !S.micMuted; C.zeroFrom = performance.now(); cmd({ mic: !S.micMuted }); renderCall(); }
  function toggleCam() { S.camMuted = !S.camMuted; cmd({ camera: !S.camMuted }); renderCall(); }
  function openDialog(d) { if (d.showModal) d.showModal(); else d.setAttribute('open', ''); }

  async function openSettings() {
    var dlg = $('dlg-settings'); openDialog(dlg);
    $('s-meter-row').hidden = !(trackLive(localTrack('mic')) && !S.localLost.mic);   // our own level, only while our own capture runs (waiting room)
    $('dlg-settings-loading').hidden = false; $('dlg-settings-loading').textContent = t('settings.loading');
    var r = await ask({ getDeviceList: true }, 5000);
    var list = (r && r.deviceList) || [];
    $('dlg-settings-loading').hidden = list.length > 0;
    $('dlg-settings-loading').textContent = t('settings.none');
    var cams = list.filter(function (d) { return d.kind === 'videoinput'; }), mics = GC.inputsOf(list, 'audioinput'), spks = GC.inputsOf(list, 'audiooutput');
    function fill(sel, items, valueOf, current, label) {
      sel.textContent = '';
      items.forEach(function (d, i) { var o = document.createElement('option'); o.value = String(valueOf(d, i)); o.dataset.id = d.deviceId || ''; o.textContent = d.label || (label + ' ' + (i + 1)); sel.appendChild(o); });
      var idx = items.findIndex(function (d) { return current && (d.label === current || d.label.indexOf(current) >= 0 || current.indexOf(d.label) >= 0); });
      if (idx >= 0) sel.selectedIndex = idx;
    }
    // A microphone / speaker that follows the computer shows the computer's default (Chrome's "Default - …" entry).
    var micDef = GC.systemDefault(list, 'audioinput'), spkDef = GC.systemDefault(list, 'audiooutput');
    fill($('s-cam'), cams, function (d, i) { return i; }, S.camLabel, 'Camera');
    fill($('s-mic'), mics, function (d) { return d.index; }, S.micPin.follow ? (micDef ? micDef.label : '') : S.micPin.label, 'Microphone');   // VDO's own numbering (GuestCore.inputsOf)
    fill($('s-spk'), spks, function (d) { return d.deviceId; }, S.spkPin.follow ? (spkDef ? spkDef.label : '') : S.spkPin.label, 'Speaker');
    $('s-cam').closest('.field').hidden = S.audioOnly || !cams.length;
    $('s-mic').closest('.field').hidden = !mics.length;
    $('s-spk-field').hidden = !SINK || !spks.length;
  }
  function wireSettings() {
    $('s-cam').onchange = function () { cmd({ changeVideoDevice: Number(this.value) }); S.camLabel = selectedLabel(this); S.localLost.cam = false; rememberDevices(); renderWaiting(); placeWaitFrame(); };
    // A pick here pins that device; picking the computer's default ("Default - …") follows the computer again.
    $('s-mic').onchange = function () {
      var o = this.selectedOptions[0]; cmd({ changeAudioDevice: Number(this.value) });
      S.micLabel = selectedLabel(this); S.micPin = GC.devicePin(o ? o.dataset.id : '', true, S.micLabel); S.follow.mic = {};
      S.localLost.mic = false; rememberDevices(); restartLocal(); renderWaiting();
    };
    $('s-spk').onchange = function () {
      var o = this.selectedOptions[0]; cmd({ changeAudioOutputDevice: this.value });
      S.spkLabel = selectedLabel(this); S.spkPin = GC.devicePin(o ? o.dataset.id : '', true, S.spkLabel); S.follow.spk = {}; rememberDevices();
    };
  }
  // A device changed in the waiting room or the call (the frame switches it itself): our level follows the microphone
  // (the computer's default, or the one picked, by label: ids differ per origin). Never a camera of ours (review C1), and
  // nothing at all on iOS (I1).
  function restartLocal() {
    if ((S.screen !== 'waiting' && S.screen !== 'call') || !S.wantLocal || !GC.capturePlan(S.screen, IOS).audio) return;
    C.zeroFrom = performance.now(); startMicCapture();
  }
  // Waiting room and call: no camera of ours to notice a camera that goes, so the device list is asked (by label). The
  // microphone is "lost" only when none is left: one that goes is replaced by the computer's default (followDevices).
  async function checkDevicesGone() {
    if ((S.screen !== 'waiting' && S.screen !== 'call') || !navigator.mediaDevices) return;
    var devices = []; try { devices = await navigator.mediaDevices.enumerateDevices(); } catch (e) { return; }
    var named = devices.filter(function (d) { return d.label; });
    if (!named.length) return;                     // no labels (no permission now): nothing can be said
    var has = function (kind, label) { return !label || named.some(function (d) { return d.kind === kind && d.label === label; }); };
    var camGone = !S.audioOnly && !has('videoinput', S.camLabel), micGone = !named.some(function (d) { return d.kind === 'audioinput'; });
    var changed = camGone !== S.localLost.cam || micGone !== S.localLost.mic;
    S.localLost.cam = camGone; S.localLost.mic = micGone;
    if (changed) { renderWaiting(); placeWaitFrame(); }
  }
  // Headphones in or out, a microphone unplugged: the call follows the computer (or comes back to the device the guest
  // picked), decided on the call frame's own device list (GuestCore.followPlan). iOS moves the sound itself (its one
  // capture follows the route), so the microphone is left alone there.
  var followBusy = false;
  async function followDevices() {
    if (!S.frame || (S.screen !== 'waiting' && S.screen !== 'call') || followBusy) return false;
    followBusy = true;
    try {
      var r = await ask({ getDeviceList: true }, 5000), list = r && Array.isArray(r.deviceList) ? r.deviceList : null;
      if (!list || !S.frame || !GC.systemDefault(list, 'audioinput')) return false;   // no named microphone yet
      if (!IOS) {
        var m = GC.followPlan(list, 'audioinput', S.micPin, S.follow.mic); S.follow.mic = m.state;
        if (m.action === 'switch') { cmd({ changeAudioDevice: m.index }); S.micLabel = m.label; S.micRecoverAt = Date.now(); restartLocal(); if (DEBUG) S.devEvents.push('mic:follow->' + m.index); }
      }
      var o = GC.followPlan(list, 'audiooutput', S.spkPin, S.follow.spk); S.follow.spk = o.state;
      if (o.action === 'switch' && SINK) { cmd({ changeAudioOutputDevice: o.deviceId }); S.spkLabel = o.label; if (DEBUG) S.devEvents.push('spk:follow'); }
      return true;
    } finally { followBusy = false; }
  }
  // The call's microphone went (our capture of the same device ended), or the call sends silence while our capture hears
  // the guest: open it again in the frame, on the device it should use now (the computer's default, or the picked one
  // while it is there). Not too often (GuestCore.micRecoverDue); our own capture follows.
  async function recoverMic(reason) {
    if (!S.frame || IOS || (S.screen !== 'waiting' && S.screen !== 'call') || S.micMuted) return;
    var now = Date.now(); if (!GC.micRecoverDue(reason, now, S.micRecoverAt)) return;
    S.micRecoverAt = now;
    var r = await ask({ getDeviceList: true }, 5000), list = r && Array.isArray(r.deviceList) ? r.deviceList : null;
    if (!list || !S.frame) return;
    var mics = GC.inputsOf(list, 'audioinput'), def = GC.systemDefault(list, 'audioinput');
    var mine = !S.micPin.follow && mics.find(function (d) { return d.label === S.micPin.label; }), to = mine || def;
    if (!to) return;
    if (DEBUG) S.devEvents.push('mic:' + reason + '->' + to.index);
    cmd({ changeAudioDevice: to.index }); S.micLabel = to.label;
    S.follow.mic = { defaultLabel: def ? def.label : '', fallback: !S.micPin.follow && !mine };
    restartLocal();
  }
  function askLeave() {
    var live = S.view && !S.view.stale && S.view.phase === 'recording';
    $('leave-live').hidden = !live; openDialog($('dlg-leave'));
  }
  function leave() { ss('psn_joined', null); cmd({ hangup: true }); callStop(); show('ended'); }
  // show('waiting') first: it stops our camera (GuestCore.capturePlan) before loadFrame() makes the frame that opens it.
  function rejoin() { keepJoined(); show('waiting'); loadFrame(); }
  // This tab joined: a refresh goes straight back to the call (GuestCore.rejoinRecord), not the device check.
  function keepJoined() {
    ss('psn_joined', JSON.stringify({ r: S.link.r, name: S.myName, cam: S.camLabel, mic: S.micPin.follow ? S.micLabel : S.micPin.label, spk: S.spkPin.follow ? S.spkLabel : S.spkPin.label,
      micPin: !S.micPin.follow, spkPin: !S.spkPin.follow, audioOnly: S.audioOnly }));
  }
  function startCall() {
    S.core = GC.createSession({ showKey: S.link.s, publicKey: S.link.k, streamId: S.streamId, now: function () { return Date.now(); } });
    S.view = null; brandSeen = null; brandRef = null;
    show('waiting'); loadFrame();
  }

  // ── join ──────────────────────────────────────────────────────────────────────────────────
  function onJoin(e) {
    e.preventDefault();
    var name = $('name').value.trim(), err = $('name-error');
    if (!name) {
      err.hidden = false; err.textContent = t('name.required'); $('name').setAttribute('aria-invalid', 'true'); $('name').focus(); return;
    }
    if (!canJoin()) return;
    ls('psn_name', name); S.myName = name; rememberDevices();
    keepJoined();
    startCall();
  }

  // ── debug overlay (?debug=1 only; never shows the room or password) ───────────────────────
  function renderDebug() {
    var el = $('debug'); el.hidden = false;
    var src = (S.frameSrc || '').replace(/(room|password)=[^&]*/g, '$1=…');
    el.textContent = JSON.stringify({ screen: S.screen, conn: S.conn, host: S.host, lang: S.lang, audioOnly: S.audioOnly, micMuted: S.micMuted, camMuted: S.camMuted, frame: src, events: S.events.slice(-12), devices: S.devEvents.slice(-12), view: S.view }, null, 1);
  }

  // ── boot ──────────────────────────────────────────────────────────────────────────────────
  function fetchJson(url) {
    return fetch(url, { cache: 'no-cache', credentials: 'omit' }).then(function (r) { return r.ok ? r.json() : null; }).catch(function () { return null; });
  }
  async function boot() {
    S.link = readLink();
    document.body.classList.toggle('is-touch', matchMedia('(pointer: coarse)').matches);
    buildMeters();
    // language buttons, early, so the invalid-link page can switch too
    document.querySelectorAll('.lang').forEach(function (b) { b.addEventListener('click', function () { setLang(b.dataset.lang, true); }); });
    if (!S.link) { S.lang = pickLanguage(); applyI18n(); show('invalid'); return; }
    S.streamId = streamIdFor(S.link);
    var cachedBrand = jget(ls('psn_brand_' + S.link.s)); S.brandCached = normBrand(cachedBrand, '');
    var res = await Promise.all([fetchJson('shows/' + S.link.s + '.json'), fetchJson('call.json')]);
    if (res[0]) S.brandStatic = normBrand(res[0], 'shows/');
    var c = res[1];
    if (c && typeof c === 'object') {
      S.call = { guest_page: typeof c.guest_page === 'string' && /^https:\/\//.test(c.guest_page) ? c.guest_page : DEFAULT_CALL.guest_page,
        guest_params: Array.isArray(c.guest_params) && c.guest_params.every(function (x) { return Array.isArray(x) && typeof x[0] === 'string'; }) ? c.guest_params : DEFAULT_CALL.guest_params };
    }
    S.lang = pickLanguage();
    $('name').value = ls('psn_name') || '';
    window.addEventListener('message', onFrameMessage);
    $('join-form').addEventListener('submit', onJoin);
    $('name').addEventListener('input', function () { $('name-error').hidden = true; this.removeAttribute('aria-invalid'); });
    $('cam').addEventListener('change', function () { S.camId = this.value; S.camLabel = selectedLabel(this); rememberDevices(); startPreview(); });
    // the guest's own pick pins that device; the "Default - …" entry (or leaving it alone) follows the computer
    $('mic').addEventListener('change', function () { S.micId = this.value; S.micLabel = selectedLabel(this); S.micPin = GC.devicePin(this.value, true, S.micLabel); rememberDevices(); startPreview(); });
    $('spk').addEventListener('change', function () { S.spkId = this.value; S.spkLabel = selectedLabel(this); S.spkPin = GC.devicePin(this.value, true, S.spkLabel); rememberDevices(); });
    $('spk-test').addEventListener('click', function () { playChime(this, $('spk-test-label'), $('spk').value); });
    $('s-spk-test').addEventListener('click', function () { playChime(this, $('s-spk-test-label'), sinkIdForLabel(selectedLabel($('s-spk')))); });
    $('retry').addEventListener('click', function () { startPreview(true); });
    $('guide-toggle').addEventListener('click', function () {
      this.setAttribute('aria-checked', String(this.getAttribute('aria-checked') !== 'true')); renderWelcome();
    });
    $('ctl-mic').addEventListener('click', toggleMic);
    $('ctl-cam').addEventListener('click', toggleCam);
    $('ctl-settings').addEventListener('click', openSettings);
    $('ctl-leave').addEventListener('click', askLeave);
    $('callwarn-fix').addEventListener('click', openSettings);
    S.viewPref = ls('psn_view') === 'grid' ? 'grid' : 'wide';
    $('view-wide').addEventListener('click', function () { setView('wide', true); });
    $('view-grid').addEventListener('click', function () { setView('grid', true); });
    $('viewswitch').addEventListener('keydown', function (ev) {
      if (ev.key !== 'ArrowLeft' && ev.key !== 'ArrowRight' && ev.key !== 'ArrowUp' && ev.key !== 'ArrowDown') return;
      ev.preventDefault(); var to = viewMode() === 'wide' ? 'grid' : 'wide'; setView(to, true); $(to === 'wide' ? 'view-wide' : 'view-grid').focus();
    });
    if (window.ResizeObserver) { new ResizeObserver(function () { relayout(false); }).observe($('stage')); new ResizeObserver(fitBrandName).observe($('callbar')); } else window.addEventListener('resize', function () { relayout(false); });
    window.addEventListener('pagehide', function () { callStop(); });
    // Back from the back/forward cache: the call frame, its viewers and our captures were torn down or frozen. Start
    // again as a refresh does (a joined tab goes back to the waiting room, held; review M7).
    window.addEventListener('pageshow', function (ev) { if (ev.persisted) location.reload(); });
    window.addEventListener('scroll', placeWaitFrameSoon, { passive: true });
    window.addEventListener('resize', placeWaitFrameSoon);
    if (window.ResizeObserver) new ResizeObserver(placeWaitFrameSoon).observe($('wait-frame'));
    window.addEventListener('orientationchange', function () { setTimeout(function () { relayout(false); }, 250); });
    $('dlg-leave').addEventListener('close', function () { if (this.returnValue === 'leave') leave(); this.returnValue = ''; });
    $('wait-leave').addEventListener('click', function () { leave(); });
    $('rejoin').addEventListener('click', rejoin);
    $('wait-equipment').addEventListener('click', openSettings);
    document.querySelectorAll('[data-fix]').forEach(function (b) { b.addEventListener('click', openSettings); });
    wireSettings();
    window.addEventListener('online', renderCall); window.addEventListener('offline', renderCall);
    if (navigator.mediaDevices && navigator.mediaDevices.addEventListener) navigator.mediaDevices.addEventListener('devicechange', function () {
      if (S.screen === 'welcome' && S.mic === 'ok') refreshDevices();
      else { checkDevicesGone(); followDevices(); }
    });
    var resume = function () { if (M.ctx && M.ctx.state === 'suspended') M.ctx.resume().catch(function () {}); };
    ['pointerdown', 'keydown', 'touchstart'].forEach(function (ev) { document.addEventListener(ev, resume, { passive: true }); });
    document.addEventListener('visibilitychange', function () { if (document.visibilityState === 'visible' && (S.screen === 'waiting' || S.screen === 'call')) wakeLock(true); });
    setInterval(tick, 250);
    setLang(S.lang, false);
    var back = GC.rejoinRecord(ss('psn_joined'), S.link.r);
    if (back) {                      // refreshed after joining: back to the call with the same name and devices
      $('name').value = back.name; S.myName = back.name;
      S.camLabel = back.cam; S.micLabel = back.mic; S.spkLabel = back.spk; S.audioOnly = back.audioOnly;
      S.micPin = GC.devicePin(back.micPin ? 'picked' : '', back.micPin, back.mic); S.spkPin = GC.devicePin(back.spkPin ? 'picked' : '', back.spkPin, back.spk);
      S.cam = back.audioOnly ? 'missing' : 'ok'; S.mic = 'ok';
      startCall();
      return;
    }
    show('welcome');
    startPreview();
  }
  async function refreshDevices() {
    try {
      var devices = await navigator.mediaDevices.enumerateDevices();
      fillSelect($('cam'), 'videoinput', devices, S.camId, ''); fillSelect($('mic'), 'audioinput', devices, S.micId, ''); fillSelect($('spk'), 'audiooutput', devices, S.spkId, S.spkLabel);
    } catch (e) { /* ignore */ }
  }
  boot();
})();
