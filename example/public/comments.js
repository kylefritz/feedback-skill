// comments.js: a Comment button for any web page. Plain JS, no framework, no build step. Copy it,
// don't edit it: what a page needs to say goes in the adapter below, and its looks in CSS variables.
//
// Someone writes a note and sends it. If they turn on Point at things, taps drop numbered pins;
// with the Pen on, they draw. Both start off, and pressing one again turns it off. The note goes
// to POST /api/comments (comments-api.js stores it in D1) with a JPEG of what they were looking
// at, pins and ink drawn in. A coding agent reads it with scripts/comments.py, acts on it and
// replies; the reply shows under "Earlier notes".
//
// The page tells this module how to find things, through an adapter:
//
//   mountComments({
//     page: 'desk',            // a name the server's catalog (pages.json) knows
//     target,                  // element whose taps become pins, or dots with the Pen (a 3D canvas; document for a 2D page)
//     pick(x, y),              // client px -> {x, y, z, id, label} | null: what's under a tap
//                              //   (extra fields stay in the browser for project(); not `dot`)
//     project(pin),            // -> [clientX, clientY] | null (off screen): where the pin is now
//     frame(),                 // -> canvas | null: the picture under the ink (WebGL: render first)
//     view(),                  // -> string: camera or scroll, stored and handed back to goTo
//     goTo(view),              // put the page back where a note was written
//     link(),                  // -> deep link to this view
//     hold(on),                // stop the camera: true while there is ink on screen, false once when it
//                              //   is gone (the panel itself stops taps, fields and scrolling)
//     button,                  // optional: your own Comment button (else one is added)
//     look,                    // optional: 'ring' (the default), 'quiet' (one small round button, for 3D views and
//                              //   pages full of controls) or 'print' (flat inks, hard borders). See comments.css
//     onEvent(name, data),     // optional, telemetry: open, send, send-failed and voice.js's own
//                              //   (voice-record, voice-play, ...). Counts, lengths and sizes, never
//                              //   words or sound
//     me,                      // optional: URL answering {email} when the site has sign-in
//                              //   (e.g. Cloudflare Access); the panel shows who is signed in
//                              //   instead of a name box, and the server stamps the author
//     headers,                 // optional: headers to send with each note, for a site whose API refuses a
//                              //   POST without its own one ({ 'x-app': '1' })
//   })
//
// The panel never blocks the page: it docks as a right-hand sidebar (var(--fb-dock-w): 340px, and
// more beside a phone's notch) on a wide screen and as a foldable bottom sheet, at most 40% of the
// height, on a phone.
// While it is open <body> has class fb-noting, so the page can move its own right-hand
// controls out of the sidebar's way; while a tool is on it has fb-marking too. With no tool on, the
// page works as it always does; with Point on, only taps on the target are taken; the Pen covers
// the page until it is turned off, and says so when a tap lands beside the target. One finger draws, or a
// stylus; a pinch leaves nothing. A drawing is on the screen, not on the things: until it is sent or undone
// it covers the page, which is `inert` behind it and doesn't scroll, so that nothing moves out from under
// it. With Point on, a tap still marks what is behind the drawing there.
//
// The words of a note being written stay in the browser (localStorage, per page and signed-in person) until
// the note is sent, so a reload, a closed tab or a send that failed doesn't lose them. Only the words: pins and
// drawing belong to the view they were made on, and a picture or a recording is never kept.
//
// Voice notes: where the server has a bucket for them, the panel can record, and only then does it
// fetch voice.js and voice.css (keep them beside this file). The recorder keeps going while people
// tap the page, and each pin remembers the second it was dropped, so "make this one walnut" can be
// matched to the pin it means.
//
// It returns {open, close, isOpen, isMarking, tick, refresh}. Skip the page's own tap handling while
// isMarking() (a tool or a drawing is on), not while isOpen(). Call tick() every frame in a 3D render
// loop so pins follow the camera; on a 2D page scrolling and resizing call it for you.
// domAdapter() below is a ready adapter for an ordinary page (pins on elements).

const DRAWN = 'Send or undo your drawing first: it would end up over the wrong spot.';
const PEN_ON = 'Pen is on. Press it again to use the page.';
const INK = '#ff5a36', PIN_PX = 26, TAP_SLOP_PX = 6, PINCH_MS = 250, PINCH_PX = 24, MAX_PICTURE_PX = 1600, MAX_IMAGE_CHARS = 1_400_000;

let files; // voice.js and its styles, once for the page
function voiceFiles() {
  return files ??= import('./voice.js').then(js => new Promise(ready => {
    const css = document.createElement('link');
    css.rel = 'stylesheet'; css.href = new URL('./voice.css', import.meta.url);
    css.onload = css.onerror = () => ready(js); // without its looks it still records
    document.head.append(css);
  }), e => { files = null; throw e; });
}

export function mountComments(o) {
  const api = o.api || './api/comments', key = o.storageKey || 'feedback-author';
  // tool: 'point', 'pen' or null (neither: the page works as usual)
  let open = false, tool = null, pins = [], strokes = [], undo = [], live = null, press = null, hand = null, held = false;
  let voice = null, recorder = null, players = []; // voice: voice.js, once it is here
  const isMarking = () => open && (tool !== null || strokes.length > 0);
  // the page's telemetry; if it throws, that must not cost anyone their note
  const tell = (name, data = {}) => { try { o.onEvent?.(name, data); } catch (e) { console.error(e); } };

  const root = document.createElement('div');
  root.className = 'fb';
  root.dataset.look = ['quiet', 'print'].includes(o.look) ? o.look : 'ring';
  root.innerHTML = `
<canvas class="fb-ink" aria-hidden="true"></canvas><div class="fb-pins" aria-hidden="true"></div>
<section class="fb-panel" hidden aria-label="Comment">
  <div class="fb-head"><b>Comment</b><button type="button" data-act="fold" aria-expanded="true" aria-label="Fold the comment panel">▾</button><button type="button" data-act="close" aria-label="Close">×</button></div>
  <div class="fb-row"><div class="fb-tools" role="group" aria-label="Mark"><button type="button" data-tool="point">Point at things</button><button type="button" data-tool="pen">Pen</button></div><button type="button" class="fb-plain" data-act="undo">Undo</button></div>
  <p class="fb-hint"></p>
  <textarea rows="3" maxlength="4000" placeholder="What should change, or what is this?"></textarea>
  <div class="fb-row"><input class="fb-author" maxlength="60" placeholder="Your name (optional)" autocomplete="name"><input class="fb-hp" name="website" tabindex="-1" autocomplete="off" aria-hidden="true"><button type="button" class="fb-plain" data-act="cancel">Cancel</button><button type="button" class="fb-send" data-act="send">Send</button></div>
  <details class="fb-list"><summary>Earlier notes</summary><ol></ol></details>
</section>
<div class="fb-toast" role="status" hidden></div>`;
  document.body.append(root);
  const $ = s => root.querySelector(s);
  const ink = $('.fb-ink'), g = ink.getContext('2d'), panel = $('.fb-panel'), layer = $('.fb-pins');
  const note = $('textarea'), author = $('.fb-author'), send = $('[data-act=send]');
  let button = o.button;
  if (!button) {
    button = document.createElement('button');
    button.type = 'button';
    button.className = 'fb-button';
    button.textContent = button.title = 'Comment';
    root.append(button);
  }
  try { author.value = localStorage.getItem(key) || ''; } catch {}
  // The words of a note being written are kept in this browser until it is sent, so a reload or a closed tab
  // doesn't lose them: for this page, and for whoever is signed in. Never the picture, the pins or a recording.
  let draft = null; // where they are kept, once it is known whose they are
  const keep = () => { if (draft) try { note.value.trim() ? localStorage.setItem(draft, note.value) : localStorage.removeItem(draft); } catch {} };
  const draftOf = who => {
    draft = `feedback-draft:${o.page}:${who}`;
    let saved = '';
    try { saved = localStorage.getItem(draft) || ''; } catch {}
    if (!note.value) note.value = saved;
    // They began to write before it was known who they are: the words from last time go above, unless these are
    // the same ones again.
    else if (saved && !note.value.startsWith(saved.trim())) {
      const above = `${saved.trimEnd()}\n`, from = note.selectionStart + above.length, to = note.selectionEnd + above.length;
      note.value = above + note.value;
      // The caret, or what they had marked, stays on their own words. If they have left the box, there is none to keep.
      if (document.activeElement === note) note.setSelectionRange(from, to);
    }
    keep();
  };
  note.addEventListener('input', keep);
  let signedIn = false;
  if (!o.me) draftOf('');
  else {
    fetch(o.me, { cache: 'no-store' }).then(r => (r.ok ? r.json() : null)).then(d => {
      draftOf(d?.email || '');
      if (!d?.email) return;
      signedIn = true; author.value = d.email; author.hidden = true;
      const who = document.createElement('span');
      who.className = 'fb-who'; who.textContent = d.email; who.title = 'Signed in';
      author.after(who);
    }).catch(() => draftOf(''));
  }

  function toast(msg) {
    const t = $('.fb-toast');
    t.textContent = msg; t.hidden = false;
    clearTimeout(toast.timer); toast.timer = setTimeout(() => { t.hidden = true; }, 2800);
  }

  // Ink lives in client pixels on a full-window canvas. It sits *under* the panel (CSS
  // z-index): above it, it would take the pen's taps on Send.
  // The canvas is sized and drawn from its own on-screen box, not innerWidth/innerHeight: on a
  // phone the fixed box and innerHeight differ while the address bar shows or hides, and the
  // strokes were stretched onto the taller box, landing below the finger.
  let box = { left: 0, top: 0, width: innerWidth, height: innerHeight };
  function sizeInk() {
    const b = ink.getBoundingClientRect();
    box = b.width && b.height ? b : { left: 0, top: 0, width: innerWidth, height: innerHeight };
    const r = Math.min(devicePixelRatio || 1, 2);
    ink.width = Math.round(box.width * r); ink.height = Math.round(box.height * r);
    drawInk();
  }
  // The pen, the pins and the picture all take the site's --fb-ink.
  const inkColor = () => getComputedStyle(root).getPropertyValue('--fb-ink').trim() || INK;
  function paint(ctx) {
    ctx.lineCap = ctx.lineJoin = 'round'; ctx.lineWidth = 4; ctx.strokeStyle = INK; ctx.strokeStyle = inkColor();
    for (const st of strokes) {
      ctx.beginPath();
      ctx.moveTo(...st[0]); ctx.lineTo(st[0][0] + 0.1, st[0][1]); // a line of no length doesn't show, and a dot is one
      for (const [x, y] of st) ctx.lineTo(x, y);
      ctx.stroke();
    }
  }
  function drawInk() {
    const r = ink.width / box.width;
    g.setTransform(1, 0, 0, 1, 0, 0); g.clearRect(0, 0, ink.width, ink.height);
    g.setTransform(r, 0, 0, r, -box.left * r, -box.top * r); // strokes are in client pixels
    paint(g);
  }

  // Behind a drawing the page is inert: a drop-down or a slider needs no click, only a press or a key.
  // What the page has made inert itself is left as it is.
  let frozen = [];
  function freeze(on) {
    if (on) frozen.push(...[...document.body.children].filter(el => !el.inert && !el.contains(root)));
    for (const el of frozen) el.inert = on;
    if (!on) frozen = [];
  }
  // The page as it would be without the drawing over it, for as long as it takes to look.
  function behind(look) {
    ink.style.pointerEvents = 'none'; freeze(false);
    try { return look(); } finally { ink.style.pointerEvents = ''; freeze(held); }
  }

  // The view holds still while there is ink on it: the ink is on the screen, not on the things. The
  // page hears "let go" once, not at every tap: it may be standing still for a reason of its own.
  function sync() {
    const was = held;
    held = open && (tool === 'pen' || strokes.length > 0);
    freeze(false);
    if (held || was) o.hold?.(held); // the page may close the panel here
    freeze(held);
    document.body.classList.toggle('fb-marking', isMarking());
    root.classList.toggle('fb-inking', open && tool === 'pen');
    root.classList.toggle('fb-inked', open && strokes.length > 0);
    const talking = recorder?.state() === 'recording';
    panel.classList.toggle('fb-recording', talking);
    $('.fb-hint').textContent = talking && tool !== 'pen' ? tool ? 'Tap things as you talk about them.' : 'To mark things as you talk, turn on Point at things.' : tool === 'pen'
      ? 'Draw on the view. Press Pen again to stop drawing and use the page.'
      : tool === 'point'
        ? strokes.length ? 'Tap things to number them. The view holds still while there is drawing on it.'
          : 'Tap things to number them. Drag or scroll to move around; pins stay put.'
        : strokes.length ? 'The view holds still while there is drawing on it. Send it, or Undo to free it.'
          : 'Write a note. To mark something, turn on Point at things or Pen.';
    root.querySelectorAll('[data-tool]').forEach(b => { const on = b.dataset.tool === tool; b.classList.toggle('on', on); b.setAttribute('aria-pressed', on); });
    $('[data-act=undo]').disabled = !undo.length;
  }

  function tick() {
    for (const p of pins) {
      const at = open ? o.project(p) : null;
      p.dot.hidden = !at;
      if (!at) continue;
      p.dot.style.left = at[0] + 'px'; p.dot.style.top = at[1] + 'px';
      // its point is on the spot, and the rest is up and to the right of it, or wherever there is room
      p.dot.classList.toggle('fb-left', at[0] > innerWidth - PIN_PX - 4);
      p.dot.classList.toggle('fb-down', at[1] < PIN_PX + 4);
    }
  }

  function addPin(x, y) {
    const hit = behind(() => o.pick(x, y));
    if (!hit) return;
    const el = document.createElement('div');
    el.className = 'fb-pin'; el.textContent = pins.length + 1; layer.append(el);
    pins.push({ ...hit, dot: el, said: recorder?.at() }); undo.push('pin');
    if (hit.label) toast(`${pins.length}: ${hit.label}`);
    tick(); sync();
  }

  function clear() { for (const p of pins) p.dot.remove(); pins = []; strokes = []; undo = []; drawInk(); }

  function fold(on) {
    panel.classList.toggle('fb-folded', on);
    const b = $('[data-act=fold]');
    b.textContent = on ? '▴' : '▾'; b.setAttribute('aria-expanded', String(!on));
  }

  // Voice notes: a recorder under the text, and the sound of each earlier note that has one.
  const quiet = () => { for (const p of players) p.stop(); };
  function recorderOn(limits) {
    if (recorder) return;
    let ready = false;
    recorder = voice.mountRecorder({ maxSeconds: limits.max_seconds, maxBytes: limits.max_bytes, onEvent: tell, onState: () => { if (ready) sync(); } });
    ready = true;
    note.after(recorder.el);
    panel.classList.add('fb-voice');
    const who = document.createElement('div');
    who.className = 'fb-heard';
    who.textContent = limits.playback !== false ? 'Anyone who can open this page can play a voice note.'
      : 'Only the site’s owner can play a voice note. Its words may show here as text.';
    recorder.el.after(who);
  }

  function setOpen(on) {
    if (on && !open) tell('open');
    open = on; panel.hidden = !on; button.hidden = on; fold(false);
    document.body.classList.toggle('fb-noting', on);
    tool = null; press = hand = null;
    if (on) { sizeInk(); refresh(); } else { recorder?.finish(); quiet(); clear(); } // a recording is kept, like the text
    sync(); tick();
  }

  // Taps (not drags: a drag still orbits or scrolls) on the target become pins. Over a drawing the ink
  // gets them, and what counts is what is behind it there.
  const inside = e => root.contains(e.target) || button.contains(e.target);
  const target = o.target || document;
  const onTarget = e => behind(() => target.contains(document.elementFromPoint(e.clientX, e.clientY)));
  const meant = e => (e.target === ink ? onTarget(e) : !inside(e));
  const strayed = (e, from) => Math.hypot(e.clientX - from.x, e.clientY - from.y) > TAP_SLOP_PX;
  for (const el of [target, ink]) {
    el.addEventListener('pointerdown', e => { press = open && tool === 'point' && e.isPrimary && meant(e) ? { x: e.clientX, y: e.clientY } : null; });
    el.addEventListener('pointerup', e => {
      if (!press) return;
      const moved = strayed(e, press);
      press = null;
      if (!moved) addPin(e.clientX, e.clientY);
    });
    el.addEventListener('pointercancel', () => { press = null; });
  }
  // While Point is on a tap marks a thing; it doesn't follow the link or press the button.
  // Only on the target: on a 3D page that is the canvas, so the page's menus keep working.
  document.addEventListener('click', e => {
    if (open && tool === 'point' && !inside(e) && target.contains(e.target)) { e.preventDefault(); e.stopPropagation(); }
  }, true);

  // The Pen draws anywhere. But a tap beside the target is no dot: somebody wants the page's own controls,
  // so say how to get to them. It is a drawing once it moves.
  // One thing draws at a time, and `hand` is the press it began with: the first finger on the ink, or a stylus.
  // What that finger began goes again when a stylus lands (it was the palm), and when a second finger does right
  // away, or before the first has gone anywhere (a thumb rolls a little): a pinch.
  const fingers = new Set(); // on the ink now
  const begun = e => e.timeStamp - hand.timeStamp > PINCH_MS && live?.some(([x, y]) => Math.hypot(x - hand.x, y - hand.y) > PINCH_PX);
  function draw() { live = [[hand.x, hand.y]]; strokes.push(live); undo.push('stroke'); drawInk(); sync(); }
  function drop() { if (live === strokes.at(-1)) { strokes.pop(); undo.pop(); drawInk(); sync(); } hand = null; }
  ink.addEventListener('pointerdown', e => {
    if (tool !== 'pen') { if (!press) toast(DRAWN); return; }
    const stylus = e.pointerType === 'pen';
    if (e.pointerType === 'touch') { if (e.isPrimary) fingers.clear(); fingers.add(e.pointerId); }
    if (hand?.pointerType === 'touch' && (stylus || (fingers.size > 1 && !begun(e)))) drop();
    if (!stylus && (fingers.size > 1 || hand?.pointerType === 'pen')) return;
    const b = ink.getBoundingClientRect();
    if (Math.abs(b.height - box.height) > 0.5 || Math.abs(b.top - box.top) > 0.5) sizeInk(); // the bar moved since
    ink.setPointerCapture(e.pointerId);
    hand = e; live = null;
    if (onTarget(e)) draw();
  });
  ink.addEventListener('pointermove', e => {
    if (e.pointerId !== hand?.pointerId) return;
    if (!live && strayed(e, hand)) draw();
    if (live) { live.push([e.clientX, e.clientY]); drawInk(); }
  });
  ink.addEventListener('pointerup', e => {
    fingers.delete(e.pointerId);
    if (e.pointerId !== hand?.pointerId) return;
    if (!live) toast(strokes.length ? DRAWN : PEN_ON);
    hand = null;
  });
  ink.addEventListener('pointercancel', e => { // a browser takes a palm back this way
    fingers.delete(e.pointerId);
    if (e.pointerId !== hand?.pointerId) return;
    if (!begun(e)) drop();
    hand = null;
  });

  root.querySelectorAll('[data-tool]').forEach(b => { b.onclick = () => { tool = tool === b.dataset.tool ? null : b.dataset.tool; press = hand = null; sync(); }; });
  $('[data-act=undo]').onclick = () => {
    const last = undo.pop();
    if (last === 'pin') pins.pop().dot.remove();
    else if (last === 'stroke') { strokes.pop(); drawInk(); }
    sync();
  };
  $('[data-act=cancel]').onclick = () => setOpen(false);
  $('[data-act=close]').onclick = () => setOpen(false);
  $('[data-act=fold]').onclick = () => fold(!panel.classList.contains('fb-folded'));
  button.addEventListener('click', () => setOpen(true));
  addEventListener('keydown', e => { if (e.key === 'Escape' && open) setOpen(false); });
  addEventListener('resize', () => { if (open) sizeInk(); tick(); });
  window.visualViewport?.addEventListener('resize', () => { if (open) sizeInk(); tick(); });
  addEventListener('scroll', tick, { capture: true, passive: true });

  // The picture: the page's frame where it sits on screen (white elsewhere), the ink on top,
  // the pins as numbered dots. At most 1600 px wide; pen marks exist only here.
  function snapshot(quality) {
    // the picture is exactly the ink's box, so the frame, the strokes and the pins line up
    sizeInk();
    const r = Math.min(devicePixelRatio || 1, 2), w = Math.round(Math.min(MAX_PICTURE_PX, box.width * r));
    const s = w / box.width, h = Math.round(box.height * s);
    const out = document.createElement('canvas'); out.width = w; out.height = h;
    const c = out.getContext('2d');
    c.fillStyle = '#fff'; c.fillRect(0, 0, w, h);
    const src = o.frame?.();
    if (src) {
      const b = src.isConnected ? src.getBoundingClientRect() : box;
      c.drawImage(src, (b.left - box.left) * s, (b.top - box.top) * s, b.width * s, b.height * s);
    }
    c.setTransform(s, 0, 0, s, -box.left * s, -box.top * s); paint(c); c.setTransform(1, 0, 0, 1, 0, 0);
    tick();
    for (const p of pins) {
      if (p.dot.hidden) continue;
      const x = (parseFloat(p.dot.style.left) - box.left) * s, y = (parseFloat(p.dot.style.top) - box.top) * s;
      const left = p.dot.classList.contains('fb-left'), down = p.dot.classList.contains('fb-down'), size = PIN_PX * s, r = size / 2;
      const px = left ? x - size : x, py = down ? y : y - size; // as in comments.css: a circle with one square corner, on the spot
      const shape = (grow, color) => {
        const k = r + grow, round = [!(down && !left), !(down && left), !(!down && left), down || left].map(on => on * k); // from the top left, clockwise
        c.fillStyle = color; c.beginPath();
        if (c.roundRect) c.roundRect(px - grow, py - grow, 2 * k, 2 * k, round);
        else c.arc(px + r, py + r, k, 0, 7);
        c.fill();
      };
      const on = getComputedStyle(p.dot).color;
      shape(2 * s, '#fff'); shape(0, INK); shape(0, inkColor());
      c.fillStyle = '#fff'; c.fillStyle = on; c.font = `600 ${13 * s}px system-ui, sans-serif`; c.textAlign = 'center'; c.textBaseline = 'middle';
      c.fillText(p.dot.textContent, px + r, py + r + 0.5);
    }
    return out.toDataURL('image/jpeg', quality);
  }
  function picture() { for (const q of [0.82, 0.65, 0.45]) { const img = snapshot(q); if (img.length <= MAX_IMAGE_CHARS) return img; } return null; }

  send.onclick = async () => {
    if (send.disabled) return;
    send.disabled = true;
    // Send while recording means "that's it, send it": stop, then send.
    if (['recording', 'paused'].includes(recorder?.state())) await recorder.finish();
    send.disabled = false;
    const typed = note.value, body = typed.trim(), clip = recorder?.clip();
    if (!body && !pins.length && !strokes.length && !clip) { toast(recorder ? 'Write a note, record one, tap something, or draw first' : 'Write a note, tap something, or draw first'); return; }
    // Two notes that came together can be longer than the box lets anyone type, and the server would cut off the end.
    if (body.length > note.maxLength) { toast(`That’s ${body.length - note.maxLength} characters too long for one note. Send part of it first.`); return; }
    const name = author.value.trim();
    if (!signedIn) try { localStorage.setItem(key, name); } catch {}
    const payload = {
      page: o.page, author: name, body, link: o.link(), view: o.view(), viewport: `${innerWidth}x${innerHeight}`,
      pins: pins.map(({ x, y, z, id, label, said }) => ({ x, y, z: z ?? null, id: id ?? null, label: label ?? null,
        ...(clip && said?.take === clip.take && { t: said.t }) })), // not from a recording they threw away
      strokes: strokes.length, image: picture(), website: $('.fb-hp').value,
    };
    send.disabled = true;
    try {
      const r = await fetch(api, clip ? { method: 'POST', headers: { ...o.headers }, body: voice.voiceForm(payload, clip) }
        : { method: 'POST', headers: { ...o.headers, 'content-type': 'application/json' }, body: JSON.stringify(payload) });
      if (!r.ok) throw Error((await r.json().catch(() => ({}))).error || r.status);
      tell('send', { pins: pins.length, strokes: strokes.length, seconds: clip?.seconds ?? 0 });
      // Keep the tool they were using. Resetting to Point turns their next circle into an orbit.
      if (clip) recorder.clear();
      // The box stays open while a note is on its way. Take out only what went: words added since stay, and
      // a note rewritten since stays whole, as there is no telling which of it was sent.
      const now = note.value;
      if (now === typed || now.trim() === body) note.value = '';
      else if (now.startsWith(typed)) note.value = now.slice(typed.length).trimStart();
      else if (now.endsWith(`\n${typed}`)) note.value = now.slice(0, -typed.length).trimEnd(); // last time's words came in above it
      keep(); clear(); sync(); toast('Sent. Thanks!'); refresh(true);
    } catch (e) {
      keep(); // words that got here without a key press (pasted by the browser, dictated) are kept too
      console.error(e); toast('That didn’t send. Try again in a moment.');
      tell('send-failed', { reason: e.message });
      if (clip) recorder.say('Not sent yet. Your recording is still here: press Send to try again.');
    }
    finally { send.disabled = false; }
  };

  // Earlier notes for this page, with the agent's replies.
  const by = c => c.author?.split('@')[0] || c.author || 'Someone'; // signed in, the author is an address
  const STATUS = { wontfix: 'leaving it' };
  const esc = s => String(s ?? '').replace(/[&<>"]/g, ch => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[ch]);
  async function refresh(openList) {
    const list = $('.fb-list'), ol = list.querySelector('ol'), summary = list.querySelector('summary');
    try {
      const r = await fetch(`${api}?page=${encodeURIComponent(o.page)}`, { cache: 'no-store' });
      if (!r.ok) throw Error(r.status);
      const { comments, voice: limits } = await r.json();
      if (limits) voice ??= await voiceFiles().catch(e => { console.error(e); return null; }); // text notes work without it
      if (limits && voice) recorderOn(limits);
      const plays = limits && voice && limits.playback !== false; // a server from before that setting says nothing
      quiet(); players = [];
      summary.textContent = `Earlier notes (${comments.length})`;
      if (openList) list.open = true;
      ol.innerHTML = comments.map(c => `<li>
<div class="fb-meta">${esc(by(c))} · ${new Date(c.created).toLocaleDateString(undefined, { month: 'short', day: 'numeric' })} · <span class="fb-status" data-status="${esc(c.status)}">${esc(STATUS[c.status] || c.status)}</span></div>
${esc(c.body) || (c.audio ? '' : '<i>(drawing only)</i>')}
${c.audio ? `<div data-voice="${esc(c.id)}">${plays ? '' : `<i>Voice note${voice ? `, ${voice.clock(c.audio.seconds)}` : ''}</i>`}</div>` : ''}${c.transcript ? `<div class="vn-words">“${esc(c.transcript)}”</div>` : ''}
${c.pins.length ? `<div class="fb-meta">${c.pins.map(p => `${p.n}: ${esc(p.label || 'a spot')}`).join(' · ')}</div>` : ''}
${c.reply ? `<div class="fb-reply">${esc(c.reply)}</div>` : ''}
<div class="fb-acts"><button type="button" data-view="${esc(c.view)}">Go there</button>${c.has_image ? `<a href="${api}/${esc(c.id)}.jpg" target="_blank" rel="noopener">Picture</a>` : ''}</div></li>`).join('') || '<li class="fb-meta">No notes yet.</li>';
      if (plays) ol.querySelectorAll('[data-voice]').forEach(at => {
        const c = comments.find(n => n.id === at.dataset.voice);
        const p = voice.mountPlayer({ src: `${api}/${c.id}/audio`, seconds: c.audio.seconds, label: `Voice note from ${by(c)}`, onEvent: tell });
        players.push(p); at.append(p.el);
      });
      ol.querySelectorAll('[data-view]').forEach(b => { b.onclick = () => {
        if (strokes.length) { toast(DRAWN); return; }
        o.goTo(b.dataset.view); tick();
      }; });
    } catch (e) { console.error(e); summary.textContent = 'Earlier notes (couldn’t load)'; }
  }

  sync();
  return { open: () => setOpen(true), close: () => setOpen(false), isOpen: () => open, isMarking, tick, refresh };
}

// An adapter for an ordinary page: a pin lands on the element under the tap and follows it
// if the layout moves. `id` is a CSS selector for it (data-comment-id beats id beats a path),
// `label` is data-comment-label plus the text tapped. x, y are page pixels; z is null.
// There's no picture of the DOM itself (frame is null, so the picture is the ink and pins on
// white): the agent opens `link` at the note's viewport size to see what was under them.
// Pass frame: () => canvas (html2canvas, say) if you want the page in the picture.
export function domAdapter({ within = document.body } = {}) {
  const m = location.hash.match(/[#&]y=(\d+)/);
  if (m) addEventListener('load', () => scrollTo(0, Number(m[1])));
  const snippet = el => (el.getAttribute('aria-label') || el.alt || el.textContent || '').replace(/\s+/g, ' ').trim().slice(0, 60);
  function selectorOf(el) {
    if (el.dataset.commentId) return `[data-comment-id="${el.dataset.commentId}"]`;
    if (el.id) return `#${CSS.escape(el.id)}`;
    const path = [];
    for (let e = el; e && e !== document.body && path.length < 5; e = e.parentElement) {
      if (e.id) { path.unshift(`#${CSS.escape(e.id)}`); break; }
      const same = [...(e.parentElement?.children || [])].filter(s => s.tagName === e.tagName);
      path.unshift(e.tagName.toLowerCase() + (same.length > 1 ? `:nth-of-type(${same.indexOf(e) + 1})` : ''));
    }
    return path.join(' > ');
  }
  return {
    target: document,
    pick(x, y) {
      const el = document.elementFromPoint(x, y);
      if (!el || !within.contains(el) || el === within) return null;
      const t = el.closest('[data-comment-id]') || el, b = t.getBoundingClientRect();
      const label = [t.dataset.commentLabel, snippet(el)].filter(Boolean).join(': ') || null;
      return { x: Math.round(x + scrollX), y: Math.round(y + scrollY), z: null, id: selectorOf(t), label,
        node: t, fx: (x - b.left) / (b.width || 1), fy: (y - b.top) / (b.height || 1) };
    },
    project(p) {
      if (p.node?.isConnected) { const b = p.node.getBoundingClientRect(); return [b.left + p.fx * b.width, b.top + p.fy * b.height]; }
      return [p.x - scrollX, p.y - scrollY];
    },
    frame: () => null,
    view: () => `${Math.round(scrollX)},${Math.round(scrollY)}`,
    goTo(v) { const [x, y] = String(v).split(',').map(Number); scrollTo(x || 0, y || 0); },
    link: () => `${location.origin}${location.pathname}${location.search}#y=${Math.round(scrollY)}`,
    hold() {}, // the panel keeps a plain page still by itself: this is for a page that adds to it
  };
}
