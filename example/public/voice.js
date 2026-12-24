// voice.js: record a voice note, and play one back. Plain JS, no framework, no build step.
//
//   mountRecorder({maxSeconds, maxBytes, onEvent})   the row for a comment panel: record, pause,
//        resume, stop, listen, record again, discard. Returns {el, state, at, clip, finish, clear, say}.
//        clip() is {blob, type, seconds, take} once there is something to send, else null.
//        at() is {take, t} while recording or paused: which recording, and how many seconds in.
//        Stamp a mark with it, and keep the stamp only if its take is the clip's.
//   mountPlayer({src, seconds, label, onEvent})      play, pause and seek one recording.
//        Returns {el, stop}. Nothing is fetched until someone presses play.
//
// The server half is voice-store.js (R2, behind the Worker). The skill's README has the rules.
// onEvent(name, data) is for telemetry: names, seconds and sizes, never sound.

// In order of preference. MP4 with AAC plays in every browser, and it is what an iPhone records.
// Opus in WebM is next: Chrome without an AAC encoder and Firefox make it, and Safari plays it.
export const FORMATS = ['audio/mp4;codecs=mp4a.40.2', 'audio/webm;codecs=opus', 'audio/mp4', 'audio/webm', 'audio/ogg;codecs=opus'];
const BITS = 64_000, SHORTEST = 0.5, SIZE_MARGIN = 100_000;   // the last chunk still has to fit under maxBytes

export const canRecord = () => !!(navigator.mediaDevices?.getUserMedia && window.MediaRecorder);
export const pickFormat = (ok = t => MediaRecorder.isTypeSupported(t)) => FORMATS.find(ok) || '';
export const clock = s => `${Math.floor(s / 60)}:${String(Math.floor(s % 60)).padStart(2, '0')}`;

// What went wrong with the microphone, in words that say what to do about it.
export function micProblem(name) {
  if (name === 'NotAllowedError' || name === 'SecurityError') return 'The microphone is blocked. Allow it for this site in your browser’s settings, then try again.';
  if (name === 'NotFoundError' || name === 'OverconstrainedError') return 'No microphone was found on this device.';
  if (name === 'NotReadableError' || name === 'AbortError') return 'The microphone is busy in another app. Close it there, then try again.';
  return 'Recording didn’t start. Try again, or write the note instead.';
}

// The page's own shortcuts must not fire from these controls. Escape and Tab still belong to the page.
const keepKeys = el => el.addEventListener('keydown', e => { if (e.key !== 'Escape' && e.key !== 'Tab') e.stopPropagation(); });

let sounding = null;   // one recording plays at a time

export function mountPlayer({src, seconds = 0, label = 'Voice note', onEvent}) {
  const el = document.createElement('div');
  el.className = 'vn-player';
  el.setAttribute('role', 'group');
  el.setAttribute('aria-label', label);
  el.innerHTML = '<button type="button" class="vn-play"></button><input type="range" class="vn-seek" min="0" step="0.1" value="0" aria-label="Position"><span class="vn-time"></span><span class="vn-bad" role="status"></span>';
  const [button, seek, time, bad] = el.children, audio = new Audio();
  audio.preload = 'none';
  audio.src = src;
  seek.max = Math.max(seconds, 0.1);
  let wanted = null;   // a position picked before the file's header has arrived
  const self = {el, stop() { audio.pause(); if (sounding === self) sounding = null; }};
  function show() {
    const on = !audio.paused, at = wanted ?? audio.currentTime;
    button.textContent = on ? '❚❚' : '▶';
    button.setAttribute('aria-label', on ? 'Pause' : 'Play');
    button.classList.toggle('on', on);
    seek.value = at;
    seek.setAttribute('aria-valuetext', `${clock(at)} of ${clock(seconds)}`);
    time.textContent = on || at > 0 ? `${clock(at)} / ${clock(seconds)}` : clock(seconds);
  }
  button.onclick = async () => {
    if (!audio.paused) return audio.pause();
    if (sounding && sounding !== self) sounding.stop();
    sounding = self;
    bad.textContent = '';
    if (audio.error) audio.load();   // it failed before: ask again
    try { await audio.play(); onEvent?.('voice-play', {seconds}); } catch (e) {
      if (e.name === 'AbortError') return;   // paused or taken away before it began
      bad.textContent = 'This recording didn’t play. Try again in a moment.';
      onEvent?.('voice-play-failed', {reason: e.name});
    }
  };
  seek.oninput = () => {
    if (audio.readyState) audio.currentTime = Number(seek.value);
    else { wanted = Number(seek.value); audio.preload = 'metadata'; audio.load(); }
    show();
  };
  audio.addEventListener('loadedmetadata', () => { if (wanted != null) { audio.currentTime = wanted; wanted = null; } });
  audio.addEventListener('ended', () => { audio.currentTime = 0; show(); });
  for (const ev of ['play', 'pause', 'timeupdate', 'seeked']) audio.addEventListener(ev, show);
  keepKeys(el);
  show();
  return self;
}

export function mountRecorder({maxSeconds = 300, maxBytes = 10_000_000, onEvent, onState} = {}) {
  const el = document.createElement('div');
  el.className = 'vn';
  el.setAttribute('role', 'group');
  el.setAttribute('aria-label', 'Voice note');
  el.innerHTML = `
<button type="button" class="vn-btn vn-record" data-vn="record"><i class="vn-dot" aria-hidden="true"></i>Record a voice note</button>
<span class="vn-live"><i class="vn-dot" aria-hidden="true"></i><span class="vn-time" role="timer"></span></span>
<button type="button" class="vn-btn" data-vn="pause">Pause</button>
<button type="button" class="vn-btn" data-vn="resume">Resume</button>
<button type="button" class="vn-btn" data-vn="stop">Stop</button>
<div class="vn-slot"></div>
<button type="button" class="vn-btn" data-vn="again">Record again</button>
<button type="button" class="vn-btn" data-vn="discard">Discard</button>
<p class="vn-say" role="status"></p>`;
  const $ = n => el.querySelector(`[data-vn=${n}]`);
  const SHOWN = {idle: ['record'], asking: ['record'], recording: ['pause', 'stop'], paused: ['resume', 'stop'], ready: ['again', 'discard']};
  let state = 'idle', ticket = 0, stream = null, rec = null, chunks = [], bytes = 0, banked = 0, since = null;
  let clip = null, player = null, url = null, ticking = 0, waiting = [], take = 0;

  const say = msg => { el.querySelector('.vn-say').textContent = msg; };
  const elapsed = () => (banked + (since == null ? 0 : performance.now() - since)) / 1000;
  const bank = () => { banked = elapsed() * 1000; since = null; };
  function showTime() { el.querySelector('.vn-time').textContent = `${clock(Math.min(elapsed(), maxSeconds))} / ${clock(maxSeconds)}`; }

  function set(next) {
    const held = el.contains(document.activeElement);
    state = next;
    onState?.(next);
    el.dataset.state = next;
    for (const b of el.querySelectorAll('[data-vn]')) b.hidden = !SHOWN[next].includes(b.dataset.vn);
    if (!window.MediaRecorder?.prototype.pause) $('pause').hidden = true;
    el.querySelector('.vn-live').hidden = next !== 'recording' && next !== 'paused';
    $('record').setAttribute('aria-disabled', next === 'asking');   // not disabled: that would drop the keyboard's place
    showTime();
    // the button that was pressed may be gone: keep the keyboard in the row, not back at the top of the page
    const at = document.activeElement;
    if (held && (at?.hidden || !el.contains(at))) {
      (next === 'ready' ? el.querySelector('.vn-play') : [...el.querySelectorAll('[data-vn]')].find(b => !b.hidden))?.focus();
    }
  }

  function release() {
    clearInterval(ticking);
    for (const t of stream?.getTracks() || []) t.stop();   // the browser's recording light goes out
    stream = null;
  }
  function forget() {
    player?.stop(); player?.el.remove(); player = null; clip = null;
    if (url) URL.revokeObjectURL(url);
    url = null;
  }

  async function start() {
    if (state === 'asking' || state === 'recording' || state === 'paused') return;
    if (!canRecord()) { say('This browser can’t record sound. Write the note instead.'); return; }
    player?.stop(); sounding?.stop();
    const mine = ++ticket, before = state;
    set('asking'); say('Allow the microphone to start recording.');
    let got;
    try {
      got = await navigator.mediaDevices.getUserMedia({audio: {channelCount: 1, echoCancellation: true, noiseSuppression: true, autoGainControl: true}});
      if (mine !== ticket) { got.getTracks().forEach(t => t.stop()); return; }   // closed while the browser was asking
      const mimeType = pickFormat();
      rec = new MediaRecorder(got, {...(mimeType && {mimeType}), audioBitsPerSecond: BITS});
    } catch (e) {
      got?.getTracks().forEach(t => t.stop());
      if (mine !== ticket) return;
      set(before); say(micProblem(e.name));   // an earlier recording is still there
      onEvent?.('voice-refused', {reason: e.name});
      return;
    }
    stream = got; forget();
    chunks = []; bytes = 0; banked = 0; since = null; take++;
    const r = rec;
    r.ondataavailable = e => {
      if (e.data.size) { chunks.push(e.data); bytes += e.data.size; }
      if (bytes > maxBytes - SIZE_MARGIN) finish('That’s the largest a recording can be.');
    };
    r.onstart = () => { since = performance.now(); };
    r.onerror = () => finish('Recording stopped early. What it caught is here.');
    // also reached on its own when the microphone goes away (unplugged, a phone call)
    r.onstop = () => built(r.mimeType);
    r.start(1000);   // a chunk a second, so the size is known while it runs
    ticking = setInterval(() => { showTime(); if (elapsed() >= maxSeconds) finish(`That’s the longest a recording can be (${clock(maxSeconds)}).`); }, 200);
    set('recording'); say('Recording.');
    onEvent?.('voice-record', {type: r.mimeType});
  }

  let why = '';
  function built(type) {
    bank();
    const seconds = Math.min(elapsed(), maxSeconds), blob = new Blob(chunks, {type});
    release(); rec = null; chunks = [];
    if (!blob.size || seconds < SHORTEST) { set('idle'); say('That was too short to keep. Try again.'); }
    else {
      clip = {blob, type: blob.type, seconds: Math.round(seconds * 10) / 10, take};
      url = URL.createObjectURL(blob);
      player = mountPlayer({src: url, seconds: clip.seconds, label: 'Your recording'});
      el.querySelector('.vn-slot').append(player.el);
      set('ready'); say(why || 'Listen to it, then press Send.');
      onEvent?.('voice-recorded', {seconds: clip.seconds, bytes: blob.size});
    }
    why = '';
    for (const done of waiting.splice(0)) done();
  }
  // Stop and keep it. Resolves when clip() is ready.
  function finish(reason = '') {
    if (state === 'asking') { ticket++; set(clip ? 'ready' : 'idle'); say(''); }
    if (!rec) return Promise.resolve();
    const done = new Promise(ok => waiting.push(ok));
    why ||= reason;
    bank();
    if (rec.state !== 'inactive') rec.stop();
    return done;
  }
  function pause(msg = 'Paused. The recording is kept.') {
    if (state !== 'recording' || rec?.state !== 'recording') return;
    if (!rec.pause) { finish(msg); return; }
    rec.pause(); bank(); set('paused'); say(msg);
  }
  function resume() {
    if (state !== 'paused' || rec?.state !== 'paused') return;
    rec.resume(); since = performance.now(); set('recording'); say('Recording.');
  }
  function clear(msg = '') {
    ticket++;
    if (rec) { rec.onstop = rec.ondataavailable = rec.onerror = null; if (rec.state !== 'inactive') rec.stop(); rec = null; }
    release(); forget();
    chunks = []; banked = 0; since = null; why = '';
    set('idle'); say(msg);
    for (const done of waiting.splice(0)) done();
  }

  $('record').onclick = $('again').onclick = start;
  $('pause').onclick = () => pause();
  $('resume').onclick = resume;
  $('stop').onclick = () => finish();
  $('discard').onclick = () => clear('Recording discarded.');
  // A phone stops giving sound to a hidden page, so the rest would be silence. Pause and say so.
  document.addEventListener('visibilitychange', () => { if (document.hidden) pause('Paused while the page was hidden. Press Resume to go on.'); });
  addEventListener('pagehide', () => { finish(); });
  addEventListener('beforeunload', e => { if (state === 'recording' || state === 'paused' || clip) e.preventDefault(); });
  keepKeys(el);
  set('idle');
  if (!canRecord()) { $('record').hidden = true; say('This browser can’t record sound. You can still write a note.'); }
  const at = () => (state === 'recording' || state === 'paused' ? {take, t: Math.round(Math.min(elapsed(), maxSeconds) * 10) / 10} : null);
  return {el, state: () => state, at, clip: () => clip, finish, clear, say};
}

// The body for POST /api/comments when there is a recording: the note as JSON, and the sound beside it.
// (Without one, a note is still posted as plain JSON.)
export function voiceForm(note, clip) {
  const f = new FormData();
  f.append('note', JSON.stringify(note));
  f.append('seconds', String(clip.seconds));
  f.append('audio', clip.blob, 'voice');
  return f;
}
