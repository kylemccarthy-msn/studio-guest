// Guest page core: verify the desk's signed messages and turn them into what the page shows.
// No DOM. UMD: window.GuestCore in the page, module.exports under Node (tests/js/guest-core.test.js).
// Contract: docs/guest-experience/ARCHITECTURE.md section 4.
//
// ── API (what guest.js codes against) ────────────────────────────────────────────────────────
//
//   const s = GuestCore.createSession({ showKey, publicKey, streamId, now?, subtle? });
//     showKey    the link's #s= (the show this page is for)
//     publicKey  the link's #k= (raw P-256 public key, base64url, 65 bytes uncompressed)
//     streamId   this page's own VDO.Ninja stream id (the &push= it gave the iframe)
//     now        optional clock for tests (default Date.now); subtle: optional crypto.subtle
//
//   await s.accept(envelope, nowMs) -> { ok: boolean, reason: string }
//     envelope   what arrived as dataReceived.psnext_guest: { v: 1, body: "<json>", sig: "<b64url>" }
//                (a JSON string of it is accepted too). Anything else is "no news": the view
//                does not change. reason: 'ok' | 'bad_envelope' | 'no_key' | 'bad_signature' |
//                'bad_body' | 'wrong_show' | 'not_for_me' | 'replay' | 'old_boot' | 'bad_kind'
//                (a 'levels' message is checked like the others, with its own seq counter and
//                only within the boot a state or brand has established: 'old_boot' otherwise)
//   s.view(nowMs) -> viewModel (pure: the same inputs give the same answer)
//   s.setStreamId(id)  the page's stream id changed (normally never: &push is kept in sessionStorage)
//
//   viewModel = {
//     connected            a valid state has ever been accepted (false again after 'closed')
//     closed               the desk's last word was 'closed': it left this show's room for another
//                          show's (not a lost connection: the page waits for the host, never "restoring")
//     stale                no valid state in the last 5 s (or never, or closed). While stale: phase,
//                          elapsedMs, countdownRemainingMs and you.recording are null (no
//                          recording or saved claim); episode, people, brand stay (last known)
//     phase                'standby'|'starting'|'countdown'|'recording'|'stopping'|null
//     countdownRemainingMs during 'countdown': ms left until the take rolls (>= 0), else null
//     elapsedMs            the desk's clock: desk elapsed_ms + (now - received) while counting
//                          ('countdown', 'recording'); the frozen desk value in 'stopping';
//                          null otherwise. Never a guest-side recording clock.
//     canceled             countdown/starting went to standby/stopping without recording. Stays
//                          true until the next starting/countdown/recording. canceledAt: ms
//     nextEpisode          the episode id changed (a later episode is set up). Stays true until
//                          the next starting/countdown/recording. nextEpisodeAt: ms
//     episode              {id, show, number, title, topic, language} or null
//     people               [{name, role: 'host'|'guest', cx: number|null}] (empty while held). cx: the
//                          person's centre in the studio wide shot, a 0..1 fraction, null = unknown
//     levels               the studio people's levels, aligned index for index with people: dBFS
//                          (-90..0, 0.5 steps) or null (no board mic / unavailable); or null for the
//                          whole thing unless the view is fresh and admitted, the last 'levels'
//                          message is at most LEVELS_FRESH_MS (1 s) old, its ep is the current
//                          episode.id and its length is people.length. A 'levels' message never
//                          refreshes the state's freshness (stale is decided by 'state' alone)
//     you                  {admitted: boolean, recording: 'off'|'recording'|'saving'|'saved'|'check'|null}
//     brand                {name, language, color, logo, welcome, instructions} or null
//   }
//
// Lower-level, exported for tests: verifyEnvelope(envelope, publicKeyB64url, subtle) ->
// Promise<{ok, body?, reason}>, createTracker({showKey, streamId}), reduce(model, body, receivedMs),
// viewOf(model, nowMs), FRESH_MS, b64urlDecode; rejoinRecord(raw, room) (guest.js: back to the call after a refresh).
'use strict';
(function (root) {
  const FRESH_MS = 5000;
  const LEVELS_FRESH_MS = 1000;       // studio levels older than this are no levels (the page greys the meters)
  const MAX_LEVELS = 32;
  const MAX_BODY = 260000;            // the data channel carries at most 262144 bytes
  const PHASES = ['standby', 'starting', 'countdown', 'recording', 'stopping', 'closed'];   // 'closed': desk page only
  const RECORDING = ['off', 'recording', 'saving', 'saved', 'check'];

  function b64urlDecode(text) {
    const s = String(text || '').replace(/-/g, '+').replace(/_/g, '/');
    if (!/^[A-Za-z0-9+/]*={0,2}$/.test(s)) throw new Error('bad base64');
    const pad = s.length % 4 ? s + '='.repeat(4 - (s.length % 4)) : s;
    const bin = typeof atob === 'function' ? atob(pad) : Buffer.from(pad, 'base64').toString('binary');
    const out = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
    return out;
  }
  const defaultSubtle = () => (root.crypto && root.crypto.subtle) || null;
  const keyCache = new Map();          // public key text -> Promise<CryptoKey>
  function importPublic(publicKey, subtle) {
    if (!keyCache.has(publicKey)) {
      const p = Promise.resolve().then(() => subtle.importKey('raw', b64urlDecode(publicKey),
        { name: 'ECDSA', namedCurve: 'P-256' }, false, ['verify']));
      p.catch(() => keyCache.delete(publicKey));
      keyCache.set(publicKey, p);
    }
    return keyCache.get(publicKey);
  }

  // -> {ok, body, reason}. Never throws.
  async function verifyEnvelope(envelope, publicKey, subtle = defaultSubtle()) {
    let env = envelope;
    try { if (typeof env === 'string') env = JSON.parse(env); } catch (e) { return { ok: false, reason: 'bad_envelope' }; }
    if (!env || typeof env !== 'object' || env.v !== 1 || typeof env.body !== 'string'
        || typeof env.sig !== 'string' || env.body.length > MAX_BODY) return { ok: false, reason: 'bad_envelope' };
    if (!publicKey || !subtle) return { ok: false, reason: 'no_key' };
    let valid = false;
    try {
      const key = await importPublic(String(publicKey), subtle);
      const sig = b64urlDecode(env.sig);
      if (sig.length !== 64) return { ok: false, reason: 'bad_signature' };
      valid = await subtle.verify({ name: 'ECDSA', hash: 'SHA-256' }, key, sig, new TextEncoder().encode(env.body));
    } catch (e) { return { ok: false, reason: 'bad_signature' }; }
    if (!valid) return { ok: false, reason: 'bad_signature' };
    let body;
    try { body = JSON.parse(env.body); } catch (e) { return { ok: false, reason: 'bad_body' }; }
    if (!body || typeof body !== 'object') return { ok: false, reason: 'bad_body' };
    return { ok: true, body, reason: 'ok' };
  }

  // Ordering and addressing (after the signature checked out).
  function createTracker({ showKey, streamId }) {
    // seq: state and brand messages (one counter); lseq: 'levels' (its own counter, so a late or dropped one
    // of either kind never blocks the other: two timers sign and send on their own).
    const t = { showKey: String(showKey || ''), streamId: String(streamId || ''), boot: null, seq: -1, lseq: -1, issued: -Infinity };
    t.check = (body) => {
      if (!body || typeof body !== 'object') return 'bad_body';
      if (body.show !== t.showKey || !t.showKey) return 'wrong_show';
      if (body.to !== '*' && (!t.streamId || body.to !== t.streamId)) return 'not_for_me';
      if (body.kind !== 'state' && body.kind !== 'brand' && body.kind !== 'levels') return 'bad_kind';
      if (typeof body.boot !== 'string' || !body.boot || !Number.isInteger(body.seq)
          || typeof body.issued_ms !== 'number' || !isFinite(body.issued_ms)) return 'bad_body';
      if (body.kind === 'levels') {
        // Levels never open a boot (that is a state or brand's job) and never move the state's order.
        if (body.boot !== t.boot) return 'old_boot';
        return body.seq <= t.lseq ? 'replay' : 'ok';
      }
      if (body.boot === t.boot) { if (body.seq <= t.seq) return 'replay'; }
      else if (!(body.issued_ms > t.issued)) return 'old_boot';
      return 'ok';
    };
    t.take = (body) => {
      if (body.kind === 'levels') { t.lseq = body.seq; return; }
      if (body.boot !== t.boot) t.lseq = -1;          // a new desk boot counts its levels from the start
      t.boot = body.boot; t.seq = body.seq; t.issued = Math.max(t.issued, body.issued_ms);
    };
    return t;
  }

  // ── the model and its reducer ───────────────────────────────────────────────────────────
  const emptyModel = () => ({ state: null, stateAt: null, brand: null, prevPhase: null,
    canceledAt: null, nextEpisodeAt: null, levels: null });
  const str = (x) => (typeof x === 'string' && x ? x : null);
  const num = (x) => (typeof x === 'number' && isFinite(x) ? x : null);
  function cleanEpisode(e) {
    if (!e || typeof e !== 'object') return null;
    const people = Array.isArray(e.people) ? e.people.filter((p) => p && typeof p.name === 'string' && p.name)
      .map((p) => ({ name: p.name, role: p.role === 'host' ? 'host' : 'guest',
        cx: typeof p.cx === 'number' && isFinite(p.cx) && p.cx >= 0 && p.cx <= 1 ? p.cx : null })) : [];
    return { id: str(e.id), show: str(e.show), number: str(e.number) || (num(e.number) != null ? String(e.number) : null),
      title: str(e.title), topic: str(e.topic), language: e.language === 'en' || e.language === 'ja' ? e.language : null, people };
  }
  function cleanState(p) {
    p = p && typeof p === 'object' ? p : {};
    const d = p.desk && typeof p.desk === 'object' ? p.desk : {};
    const y = p.you && typeof p.you === 'object' ? p.you : {};
    return { episode: cleanEpisode(p.episode),
      desk: { phase: PHASES.includes(d.phase) ? d.phase : 'standby', elapsed_ms: num(d.elapsed_ms), countdown_ms: num(d.countdown_ms) },
      you: { admitted: y.admitted === true, recording: RECORDING.includes(y.recording) ? y.recording : 'off' } };
  }
  // One 'levels' payload: {ep, people: [number|null, ...]} -> {ep, people} or null. A level is a finite number
  // clamped to -90..0 dBFS; anything else is null (no measurement).
  function cleanLevels(p) {
    if (!p || typeof p !== 'object' || typeof p.ep !== 'string' || !p.ep || !Array.isArray(p.people)
        || p.people.length > MAX_LEVELS) return null;
    return { ep: p.ep, people: p.people.map((x) => (typeof x === 'number' && isFinite(x) ? Math.max(-90, Math.min(0, x)) : null)) };
  }
  function cleanBrand(b) {
    if (!b || typeof b !== 'object') return null;
    const texts = (x) => (x && typeof x === 'object' ? { ja: str(x.ja), en: str(x.en) } : null);
    const logo = typeof b.logo === 'string' && /^data:image\/(png|jpeg|webp);base64,[A-Za-z0-9+/=]+$/.test(b.logo) ? b.logo : null;
    return { name: str(b.name), language: b.language === 'en' || b.language === 'ja' ? b.language : null,
      color: typeof b.color === 'string' && /^#[0-9A-Fa-f]{6}$/.test(b.color) ? b.color : null,
      logo, welcome: texts(b.welcome), instructions: texts(b.instructions) };
  }
  // Pure: could the take have reached 'recording' in the sinceMs between the last countdown/starting
  // message (was) and now? A message gap that long (a stall, a missed second or ten) means the stop
  // that follows may end a real recording: then it is never called canceled. Unknown counts as reachable.
  function recordingReachable(was, sinceMs) {
    const d = was && was.desk;
    if (!d || !(sinceMs >= 0)) return true;
    const left = d.phase === 'countdown' ? (d.elapsed_ms != null ? -d.elapsed_ms : d.countdown_ms) : d.countdown_ms;
    return left == null || sinceMs >= Math.max(0, left);
  }
  // Pure: model + one accepted body -> the next model.
  function reduce(model, body, receivedMs) {
    const m = Object.assign(emptyModel(), model);
    if (body.kind === 'brand') { m.brand = cleanBrand(body.payload); return m; }
    if (body.kind === 'levels') {            // only the levels: the state, its clock and its freshness are untouched
      const l = cleanLevels(body.payload);
      if (l) m.levels = { ep: l.ep, people: l.people, at: receivedMs };
      return m;
    }
    const s = cleanState(body.payload);
    const was = m.state, phase = s.desk.phase;
    const before = was ? was.desk.phase : null;
    const rolling = phase === 'starting' || phase === 'countdown' || phase === 'recording';
    if (rolling) { m.canceledAt = null; m.nextEpisodeAt = null; }
    // Canceled only when no recording can have happened: 'stopping' says where it stopped (elapsed <= 0 or
    // none: inside the countdown); 'standby' says nothing, so the time since the last message must be too
    // short for the countdown to have ended.
    if ((before === 'countdown' || before === 'starting')
        && ((phase === 'stopping' && !(s.desk.elapsed_ms > 0))
          || (phase === 'standby' && !recordingReachable(was, receivedMs - m.stateAt)))) m.canceledAt = receivedMs;
    const oldId = was && was.episode && was.episode.id, newId = s.episode && s.episode.id;
    if (oldId && newId && oldId !== newId && !rolling) m.nextEpisodeAt = receivedMs;
    m.prevPhase = before; m.state = s; m.stateAt = receivedMs;
    return m;
  }
  function viewOf(model, nowMs) {
    const m = model || emptyModel(), s = m.state;
    const closed = !!(s && s.desk.phase === 'closed');
    const stale = closed || !s || m.stateAt == null || !(nowMs - m.stateAt <= FRESH_MS) || nowMs < m.stateAt - 1000;
    const since = s ? Math.max(0, nowMs - m.stateAt) : 0;
    const phase = stale ? null : s.desk.phase, e = s && s.desk.elapsed_ms;
    let elapsedMs = null, countdownRemainingMs = null;
    if (!stale && e != null) {
      if (phase === 'countdown' || phase === 'recording') elapsedMs = e + since;
      else if (phase === 'stopping') elapsedMs = e;
      if (phase === 'countdown') countdownRemainingMs = Math.max(0, -elapsedMs);
    }
    const ep = s && s.episode, lv = m.levels;
    const levelsOk = !!(!stale && s.you.admitted && ep && ep.id && lv && lv.ep === ep.id && lv.people.length === ep.people.length
      && nowMs - lv.at <= LEVELS_FRESH_MS && nowMs >= lv.at - 1000);
    return { connected: !!s && !closed, closed, stale, phase, countdownRemainingMs, elapsedMs,
      canceled: m.canceledAt != null, canceledAt: m.canceledAt,
      nextEpisode: m.nextEpisodeAt != null, nextEpisodeAt: m.nextEpisodeAt,
      episode: ep ? { id: ep.id, show: ep.show, number: ep.number, title: ep.title, topic: ep.topic, language: ep.language } : null,
      people: ep ? ep.people.map((p) => Object.assign({}, p)) : [],
      levels: levelsOk ? lv.people.slice() : null,
      you: { admitted: !!(s && s.you.admitted), recording: stale ? null : s.you.recording },
      brand: m.brand };
  }

  function createSession({ showKey, publicKey, streamId, now, subtle } = {}) {
    const tracker = createTracker({ showKey, streamId });
    const clock = now || Date.now;
    let model = emptyModel(), chain = Promise.resolve();
    // Messages are checked one at a time, in arrival order (a verify is async).
    function accept(envelope, nowMs) {
      const run = chain.then(async () => {
        const v = await verifyEnvelope(envelope, publicKey, subtle || defaultSubtle());
        if (!v.ok) return { ok: false, reason: v.reason };
        const why = tracker.check(v.body);
        if (why !== 'ok') return { ok: false, reason: why };
        tracker.take(v.body);
        model = reduce(model, v.body, nowMs == null ? clock() : nowMs);
        return { ok: true, reason: 'ok', kind: v.body.kind };
      }).catch(() => ({ ok: false, reason: 'bad_envelope' }));
      chain = run;
      return run;
    }
    return { accept, view: (nowMs) => viewOf(model, nowMs == null ? clock() : nowMs),
      setStreamId: (id) => { tracker.streamId = String(id || ''); } };
  }

  // The page's own "this tab had joined" record (sessionStorage: this tab only, gone when it closes). After a
  // refresh the page goes straight back to the call with the same name and devices, as the stock link's
  // &autostart did, instead of the device check (a refresh mid-take used to stop at the welcome screen until
  // the guest pressed Join again: found by devtools/guest_e2e.mjs). -> {name, cam, mic, spk, micPin, spkPin, audioOnly}
  // or null (nothing kept, another room, or not a record of ours). micPin/spkPin: the guest picked that microphone /
  // speaker themselves (else the page follows the computer's default; a record without them follows: devicePin).
  function rejoinRecord(raw, room) {
    let r;
    try { r = typeof raw === 'string' ? JSON.parse(raw) : raw; } catch (e) { return null; }
    if (!r || typeof r !== 'object' || !room || r.r !== room || typeof r.name !== 'string' || !r.name.trim()) return null;
    const label = (x) => (typeof x === 'string' ? x.slice(0, 200) : '');
    return { name: r.name.trim().slice(0, 40), cam: label(r.cam), mic: label(r.mic), spk: label(r.spk),
      micPin: r.micPin === true && !!label(r.mic), spkPin: r.spkPin === true && !!label(r.spk), audioOnly: r.audioOnly === true };
  }

  // ── the page's own capture, per screen (review 7d89794 C1, I1) ──
  // iPhone / iPad (iPadOS asks for the desktop site: MacIntel with touch points).
  function isIOS(ua, platform, maxTouchPoints) {
    return /iP(hone|ad|od)/.test(String(ua || '')) || (platform === 'MacIntel' && Number(maxTouchPoints) > 1);
  }
  // What this page may hold open itself: {video, audio}. The call frame opens the camera itself, and Chrome hands every
  // later consumer of a camera the format it was FIRST opened in: a preview of ours still open when the frame opened the
  // camera made the studio receive and record 1280x720 instead of 1920x1080 (measured: redesign/FEASIBILITY_VIDEO.md, "C1").
  // So our camera is the setup screen's only; from Join on, the guest's own picture is the (held) call frame itself. The
  // microphone may stay (a capture of ours open first changes nothing the studio receives: measured).
  // iOS / iPadOS: a later capture mutes or ends an earlier one (WebKit), so nothing of ours once the frame exists; the
  // meter is VDO's own activity value. Android is treated as desktop (Chrome shares captures the same way; not measured
  // on a device).
  function capturePlan(screen, ios) {
    if (screen === 'welcome') return { video: true, audio: true };
    if ((screen === 'waiting' || screen === 'call') && !ios) return { video: false, audio: true };
    return { video: false, audio: false };
  }
  // The pictures' viewer (NinjaSDK) must use the handshake server and password salt the call frame uses, or it finds no
  // one (review M11). VDO.Ninja's own rules: `&wss=` (else its default server), `&salt=` (else from the page's hostname,
  // vdo-src webrtc.js). -> {host, salt}
  function sdkEndpoint(guestPage, guestParams) {
    const p = {};
    (Array.isArray(guestParams) ? guestParams : []).forEach((kv) => { if (Array.isArray(kv) && typeof kv[0] === 'string') p[kv[0]] = kv[1]; });
    let host = 'wss://wss.vdo.ninja';
    if (typeof p.wss === 'string' && p.wss) host = /^wss:\/\//.test(p.wss) ? p.wss : 'wss://' + p.wss.replace(/^[a-z]+:\/\//i, '');
    let name = 'vdo.ninja';
    try { name = new URL(guestPage).hostname || name; } catch (e) { /* the default page */ }
    const two = name.split('.').slice(-2).join('.');
    let salt;
    if (name === 'vdo.ninja' || name === 'steveseguin.github.io' || name === 'localhost' || /^(\d{1,3}\.){3}\d{1,3}$/.test(name)) salt = 'vdo.ninja';
    else if (['vdo.ninja', 'rtc.ninja', 'versus.cam', 'socialstream.ninja'].indexOf(two) >= 0) salt = two;
    else salt = name;
    if (typeof p.salt === 'string' && p.salt) salt = p.salt;
    return { host, salt };
  }
  // Retrying the pictures' viewer while admitted (review M2): 3 s, doubling, at most one try a minute; never gives up.
  function sdkRetryDelay(tries) {
    const n = Math.max(1, Math.floor(Number(tries) || 1));
    return Math.min(60000, 3000 * Math.pow(2, Math.min(n - 1, 10)));
  }

  // ── following the computer's microphone and speaker (live test 2026-12-10) ──
  // A guest who leaves the choice alone FOLLOWS the computer: headphones plugged in or out move the call with them. Only a
  // device the guest picked themselves is pinned (by label: ids differ per origin). Why: the call frame used to be handed
  // the label it opened ("Default - MacBook Pro Microphone"); when the computer's default changes that label stops
  // existing, and a frame handed a label that matches no device opens NO microphone at all (measured: Chrome 158 with
  // VDO.Ninja, `&audiodevice=<a label no device has>`), so every later open of the frame came back silent.
  //
  // devices: an enumerateDevices()-like list [{kind, deviceId, label}]: the call frame's own (from {getDeviceList}, the
  // frame's ids). Chrome lists the system default as an entry of its own, deviceId 'default', label "Default - <name>";
  // Safari and Firefox list the default first.
  //
  //   inputsOf(devices, kind)       the entries VDO.Ninja numbers for changeAudioDevice, 1-based (duplicate ids dropped,
  //                                 as its own list does: vdo-src lib.js gotDevices2) -> [{index, deviceId, label}]
  //   systemDefault(devices, kind)  the system default {index, deviceId, label}, or null (none, or no labels yet)
  //   devicePin(chosenId, explicit, label) -> {follow, label}: follow, unless the guest picked a device that is not the
  //                                 'default' entry themselves
  //   frameDeviceParams(mic, spk, sinkSupported) -> [[key, value]] for the call frame's URL
  //   followPlan(devices, kind, pin, state) -> {action: 'none'|'switch', index?, deviceId?, label?, state}
  //   micRecoverDue(reason, nowMs, lastMs) -> boolean: the frame's microphone went; try again, but not too often
  function inputsOf(devices, kind) {
    const seen = new Set(), out = [];
    (Array.isArray(devices) ? devices : []).forEach((d) => {
      if (!d || d.kind !== kind) return;
      const id = typeof d.deviceId === 'string' ? d.deviceId : '';
      if (id && seen.has(id)) return;
      if (id) seen.add(id);
      out.push({ index: out.length + 1, deviceId: id, label: typeof d.label === 'string' ? d.label : '' });
    });
    return out;
  }
  function systemDefault(devices, kind) {
    const list = inputsOf(devices, kind);
    const d = list.find((x) => x.deviceId === 'default') || list[0];
    return d && d.label ? d : null;
  }
  function devicePin(chosenId, explicit, label) {
    const l = typeof label === 'string' ? label : '';
    const follow = !explicit || !chosenId || chosenId === 'default' || !l;
    return { follow, label: follow ? '' : l };
  }
  // Following: `audiodevice=default` (VDO opens the system default: its first entry, which is Chrome's 'default') and no
  // `outputdevice` (the browser's default output follows the computer by itself). Pinned: the label, as before.
  function frameDeviceParams(mic, spk, sinkSupported) {
    const out = [['audiodevice', mic && !mic.follow && mic.label ? mic.label : 'default']];
    if (sinkSupported && spk && !spk.follow && spk.label) out.push(['outputdevice', spk.label]);
    return out;
  }
  // One look at the device list after a change, for one kind. state: {defaultLabel, fallback} as returned last time
  // ({} the first time). Following: switch to the default when the computer's default is another device than last time
  // (the first look only notes it). Pinned: nothing while that device is there; gone -> the default (fallback, and
  // following the default from then on); back -> the guest's own device again. A speaker that follows needs nothing:
  // the browser's default output follows the computer.
  function followPlan(devices, kind, pin, state) {
    const st = { defaultLabel: (state && state.defaultLabel) || '', fallback: !!(state && state.fallback) };
    const list = inputsOf(devices, kind), def = systemDefault(devices, kind);
    const none = (s) => ({ action: 'none', state: s });
    if (!list.some((d) => d.label)) return none(st);       // no devices, or no labels (no permission): nothing is known
    const to = (d, s) => ({ action: 'switch', index: d.index, deviceId: d.deviceId, label: d.label, state: s });
    const seen = def ? def.label : '';
    if (pin && !pin.follow && pin.label) {
      const mine = list.find((d) => d.label === pin.label);
      if (mine) return st.fallback ? to(mine, { defaultLabel: seen, fallback: false }) : none({ defaultLabel: seen, fallback: false });
      if (!def) return none({ defaultLabel: '', fallback: st.fallback });
      if (!st.fallback || st.defaultLabel !== seen) return to(def, { defaultLabel: seen, fallback: true });
      return none({ defaultLabel: seen, fallback: true });
    }
    if (kind === 'audiooutput' || !def) return none({ defaultLabel: seen, fallback: false });
    if (st.defaultLabel && st.defaultLabel !== seen) return to(def, { defaultLabel: seen, fallback: false });
    return none({ defaultLabel: seen, fallback: false });
  }
  // reason 'ended': our own capture of the same microphone ended (the device went away); 'silent': the call's own level
  // of what it sends stayed at zero while our capture heard speech. At most one try per 4 s (ended) / 20 s (silent).
  function micRecoverDue(reason, nowMs, lastMs) {
    const gap = reason === 'ended' ? 4000 : 20000;
    return !(Number(lastMs) > 0) || Number(nowMs) - Number(lastMs) >= gap;
  }

  const api = { createSession, verifyEnvelope, createTracker, reduce, viewOf, emptyModel, b64urlDecode, rejoinRecord, isIOS, capturePlan, sdkEndpoint, sdkRetryDelay,
    inputsOf, systemDefault, devicePin, frameDeviceParams, followPlan, micRecoverDue, FRESH_MS, LEVELS_FRESH_MS, PHASES };
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  else root.GuestCore = api;
})(typeof globalThis !== 'undefined' ? globalThis : this);
