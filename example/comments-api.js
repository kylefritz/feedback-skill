// comments-api.js: the server behind the Comment panel, for any Worker to mount. Copy it, don't edit it.
//
//   import { handleComments } from './comments-api.js';
//   const res = await handleComments(request, env, { pages: PAGES, author: user.email });
//   if (res) return res;        // null: not one of these addresses, so the site answers it
//
//   POST /api/comments            a note from the Comment panel (comments.js): JSON, or a form
//                                 with a voice recording
//   GET  /api/comments?page=NAME  notes for one page, newest first, without their pictures
//   GET  /api/comments/ID.jpg     the picture sent with a note
//   GET  /api/comments/ID/audio   its voice recording, where people may play them (voice-store.js)
//   GET  /api/me                  {email} of the signed-in person, or {email: null}
//
//   pages    a Set of the page names it takes notes for (the site's pages.json)
//   author   the signed-in person's email, from a token the site has checked. It goes on their notes and
//            lets them play recordings. Leave it out where nobody signs in: a note keeps the typed name.
//   limits   {body, image, pins, view}, to change a cap
//   also     row => ({column: value}): columns of the site's own that every new note must fill
//
// env: DB (D1, the table in migrations/), VOICE (a private R2 bucket; without one there are no voice
// notes, and their columns are never named), ALLOWED_ORIGINS (more places a note's link may point).
//
// Notes are read and answered from the repo with scripts/comments.py. Without a sign-in the endpoint
// is public, so it checks everything and keeps it small, and replies are public too.
import { MAX_SECONDS, canPlay, dropVoice, fromElsewhere, isUpload, readUpload, saveVoice, serveVoice, voiceLimits } from './voice-store.js';

const LIMITS = { body: 4000, image: 1_500_000, pins: 40, view: 2000 };

const json = (data, status = 200) => new Response(JSON.stringify(data), {
  status, headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' } });
const text = (s, n) => (typeof s === 'string' ? s.trim().slice(0, n) : '');
const num = v => (Number.isFinite(v) ? Math.round(v * 1000) / 1000 : null);

// A note's link must point back at this site, at another of its addresses (ALLOWED_ORIGINS,
// comma-separated), or at localhost for `wrangler dev`.
function linkOK(link, request, env) {
  try {
    const u = new URL(link);
    if (u.hostname === 'localhost' || u.hostname === '127.0.0.1' || u.origin === new URL(request.url).origin) return true;
    return (env.ALLOWED_ORIGINS || '').split(',').map(s => s.trim()).filter(Boolean).includes(u.origin);
  } catch { return false; }
}

// A JSON body as text, or null once it is over `max` bytes. Read piece by piece: a body sent in pieces has
// no Content-Length to check first, and would otherwise be read whole.
async function bodyText(request, max) {
  if (Number(request.headers.get('content-length') || 0) > max) return null;
  if (!request.body) return '';
  const reader = request.body.getReader(), parts = [];
  for (let size = 0; ;) {
    const { done, value } = await reader.read();
    if (done) return new Blob(parts).text();
    if ((size += value.byteLength) > max) return reader.cancel().then(() => null); // the rest is never read
    parts.push(value);
  }
}

// The picture as the panel sends it: a JPEG (base64 of FF D8 FF begins /9j/) and nothing but base64 after it.
const JPEG = /^data:image\/jpeg;base64,\/9j\/[A-Za-z0-9+/]*={0,2}$/;

async function create(request, env, { pages, author, max, also }) {
  if (fromElsewhere(request)) return json({ error: 'send it from this site' }, 403);
  let c, audio = null;
  if (isUpload(request)) {
    const up = await readUpload(request, env, max.image + 200_000);
    if (up.error) return json({ error: up.error }, up.status);
    ({ note: c, audio } = up);
  } else {
    const sent = await bodyText(request, max.image + 200_000);
    if (sent === null) return json({ error: 'too big' }, 413);
    try { c = JSON.parse(sent); } catch { return json({ error: 'not JSON' }, 400); }
  }
  if (!c || typeof c !== 'object') return json({ error: 'not JSON' }, 400);
  // honeypot: people never see this field. Not checked for someone signed in: they aren't a bot, and a
  // browser that fills it in for them would lose their note.
  if (c.website && !author) return json({ ok: true });
  if (!pages.has(c.page)) return json({ error: 'unknown page' }, 400);
  const body = text(c.body, max.body);
  const pins = (Array.isArray(c.pins) ? c.pins : []).slice(0, max.pins).map((p, i) => ({
    n: i + 1, x: num(p?.x), y: num(p?.y), z: num(p?.z), id: text(p?.id, 200) || null, label: text(p?.label, 200) || null,
    ...(audio && p?.t >= 0 && p.t <= MAX_SECONDS && { t: num(p.t) }) })); // dropped this many seconds into the recording
  const strokes = Math.max(0, Math.min(500, Number(c.strokes) | 0));
  const image = typeof c.image === 'string' && c.image.length <= max.image && JPEG.test(c.image) ? c.image : null;
  if (!body && !pins.length && !strokes && !audio) return json({ error: 'write a note, record one, tap something, or draw' }, 400);
  const view = text(c.view, max.view);
  if (!view) return json({ error: 'no view' }, 400);
  const viewport = typeof c.viewport === 'string' && /^\d{2,5}x\d{2,5}$/.test(c.viewport) ? c.viewport : null;
  const link = text(c.link, max.view + 500); // most links carry the view
  if (!linkOK(link, request, env)) return json({ error: 'bad link' }, 400);
  const id = 'c_' + Date.now().toString(36) + crypto.getRandomValues(new Uint32Array(1))[0].toString(36).slice(0, 4);
  // The sound first, then the row that points at it: a note never names a recording that isn't
  // there, and if the row can't be written the recording is taken out again.
  let key = null;
  if (audio) {
    try { key = await saveVoice(env, id, audio); } catch (e) {
      console.error('voice not stored', String(e));
      return json({ error: 'the recording could not be stored' }, 503);
    }
  }
  const row = { id, created: new Date().toISOString(), page: c.page, author: author || text(c.author, 60) || null,
    body, link, view, viewport, pins: JSON.stringify(pins), strokes, image,
    // named only when there is one, so a table without the voice columns still takes text notes
    ...(audio && { audio_key: key, audio_type: audio.type, audio_bytes: audio.bytes.length, audio_seconds: audio.seconds }) };
  Object.assign(row, also?.(row));
  const cols = Object.keys(row);
  try {
    await env.DB.prepare(`INSERT INTO comments (${cols.join(', ')}) VALUES (${cols.map(() => '?').join(', ')})`).bind(...Object.values(row)).run();
  } catch (e) {
    if (key) await dropVoice(env, key);
    throw e;
  }
  return json({ ok: true, id }, 201);
}

async function list(page, env, { pages, play }) {
  if (!pages.has(page)) return json({ error: 'unknown page' }, 400);
  const voice = voiceLimits(env, play); // null without a bucket, and then the page shows no recorder
  const { results } = await env.DB.prepare(
    `SELECT id, created, author, body, link, view, viewport, pins, strokes, image IS NOT NULL AS has_image,
            status, reply, replied${voice ? ', audio_type, audio_seconds, transcript' : ''}
       FROM comments WHERE page = ? ORDER BY created DESC LIMIT 100`).bind(page).all();
  return json({ voice, comments: results.map(({ audio_type, audio_seconds, ...r }) => ({ ...r, pins: JSON.parse(r.pins), has_image: !!r.has_image,
    audio: audio_type ? { type: audio_type, seconds: audio_seconds } : null })) });
}

// Kept by no browser and no cache, on every site: a picture can show anything its page can, and this
// can't tell a public page from one behind a gate it doesn't know about.
async function picture(id, env) {
  const row = await env.DB.prepare('SELECT image FROM comments WHERE id = ?').bind(id).first();
  let bytes;
  try { bytes = Uint8Array.from(atob(row?.image?.split(',')[1] || ''), ch => ch.charCodeAt(0)); } catch { /* a row from before pictures were checked */ }
  if (!bytes?.length) return new Response('not found', { status: 404 });
  return new Response(bytes, { headers: { 'content-type': 'image/jpeg', 'x-content-type-options': 'nosniff', 'cache-control': 'private, no-store' } });
}

export async function handleComments(request, env, { pages, author = null, limits, also }) {
  const url = new URL(request.url), play = !!author || canPlay(env);
  if (url.pathname === '/api/me' && request.method === 'GET') return json({ email: author });
  if (url.pathname === '/api/comments') {
    if (request.method === 'POST') return create(request, env, { pages, author, max: { ...LIMITS, ...limits }, also });
    if (request.method === 'GET') return list(url.searchParams.get('page'), env, { pages, play });
    return json({ error: 'method' }, 405);
  }
  const m = url.pathname.match(/^\/api\/comments\/(c_[a-z0-9]+)(\.jpg|\/audio)$/);
  if (m?.[2] === '.jpg' && request.method === 'GET') return picture(m[1], env);
  if (m?.[2] === '/audio') {
    const row = env.VOICE && await env.DB.prepare('SELECT audio_key, audio_type, audio_bytes FROM comments WHERE id = ?').bind(m[1]).first();
    return serveVoice(request, env, row, play);
  }
  return null;
}
