// voice-store.js: the server half of voice notes (voice.js is the browser half). comments-api.js uses it.
// Recordings live in a private R2 bucket, bound as VOICE. Nobody reaches the bucket itself: every
// upload and every play goes through the Worker, so whatever guards /api/ guards the sound too.
//
//   voiceLimits(env, play)        {max_seconds, max_bytes, playback}, or null when there is no bucket.
//                                 Send it with the list of notes; the page shows its recorder only then.
//   canPlay(env)                  may people on the page play recordings? Only behind a sign-in, or when
//                                 the site says so: otherwise a public page is a free host for anyone's
//                                 audio. The owner always can, with scripts/comments.py. A Worker that
//                                 checks its own sign-in passes `play` to voiceLimits and serveVoice,
//                                 to both or neither: one alone shows players that don't play.
//   fromElsewhere(request)        did another site send this? Its forms go out with the visitor's cookies.
//   isUpload(request)             is this POST a note with a recording? (multipart, not JSON)
//   readUpload(request, env, n)   {note, audio} checked, or {error, status}. n: most bytes of note JSON
//   saveVoice(env, id, audio)     put it in the bucket -> its key
//   dropVoice(env, key)           take it out again (the note's row couldn't be written)
//   serveVoice(request, env, row, play)  the sound, with Range (Safari won't play without it)
//
// The bucket is private, but the endpoints are only as private as the Worker makes them.
export const MAX_SECONDS = 300, MAX_BYTES = 10_000_000;

const KINDS = {   // what a browser records, the extension it is kept under, and how the bytes must begin
  'audio/mp4': {ext: 'm4a', starts: b => String.fromCharCode(...b.subarray(4, 8)) === 'ftyp'},
  'audio/webm': {ext: 'webm', starts: b => b[0] === 0x1a && b[1] === 0x45 && b[2] === 0xdf && b[3] === 0xa3},
  'audio/ogg': {ext: 'ogg', starts: b => String.fromCharCode(...b.subarray(0, 4)) === 'OggS'},
};

export const canPlay = env => env.AUTHOR_FROM_ACCESS === '1' || env.VOICE_PUBLIC === '1';
export const voiceLimits = (env, play = canPlay(env)) => (env.VOICE ? {max_seconds: MAX_SECONDS, max_bytes: MAX_BYTES, playback: play} : null);
export const isUpload = request => /^multipart\/form-data\b/i.test(request.headers.get('content-type') || '');

// The type as it will be stored and served: a known container, the codec if it is a plain one, and
// bytes that really begin like that container. Anything else is null.
export function audioKind(type, bytes) {
  const m = /^(audio\/[a-z0-9]+)\s*(?:;\s*codecs="?([\w.-]{1,30})"?)?\s*$/i.exec(type || '');
  const base = m?.[1].toLowerCase(), kind = Object.hasOwn(KINDS, base ?? '') ? KINDS[base] : null;
  if (!kind || !kind.starts(bytes)) return null;
  return {type: m[2] ? `${base};codecs=${m[2].toLowerCase()}` : base, ext: kind.ext};
}

// A form, or JSON sent as plain text, needs no preflight, so another site could post one with the
// visitor's sign-in cookie. Browsers say where a request came from; one that says "elsewhere" is refused.
export function fromElsewhere(request) {
  const site = request.headers.get('sec-fetch-site');
  if (site) return site !== 'same-origin' && site !== 'none';
  const origin = request.headers.get('origin');
  return !!origin && origin !== new URL(request.url).origin;
}

export async function readUpload(request, env, maxNote) {
  const no = (error, status) => ({error, status});
  if (!env.VOICE) return no('voice notes are off', 501);
  if (fromElsewhere(request)) return no('send it from this site', 403);
  const length = Number(request.headers.get('content-length'));
  if (!length) return no('no length', 411);   // checked before anything is read into memory
  if (length > MAX_BYTES + maxNote + 10_000) return no('too big', 413);
  // Optional rate limit (wrangler.jsonc: ratelimits), per address: recordings are the big uploads here.
  if (env.VOICE_RATE && !(await env.VOICE_RATE.limit({key: request.headers.get('cf-connecting-ip') || 'none'})).success) return no('too many recordings, try again in a minute', 429);
  let form, note;
  try { form = await request.formData(); } catch { return no('not a form', 400); }
  const raw = form.get('note'), file = form.get('audio'), seconds = Number(form.get('seconds'));
  if (typeof raw !== 'string') return no('no note', 400);
  if (raw.length > maxNote) return no('too big', 413);
  try { note = JSON.parse(raw); } catch { return no('not JSON', 400); }
  if (!file || typeof file === 'string' || !file.size) return no('no recording', 400);
  if (file.size > MAX_BYTES) return no('recording too big', 413);
  // The page's own clock: a server can't time a recording without decoding it. A little over is rounding.
  if (!(seconds > 0 && seconds <= MAX_SECONDS + 5)) return no('recording too long', 400);
  const bytes = new Uint8Array(await file.arrayBuffer()), kind = audioKind(file.type, bytes);
  if (!kind) return no('not a recording this can keep', 415);
  return {note, audio: {bytes, ...kind, seconds: Math.round(seconds * 10) / 10}};
}

// The key is made here from the note's id, never from anything the page sent.
export async function saveVoice(env, id, audio) {
  const key = `voice/${id}.${audio.ext}`;
  await env.VOICE.put(key, audio.bytes, {httpMetadata: {contentType: audio.type}});
  return key;
}
export const dropVoice = (env, key) => env.VOICE.delete(key).catch(e => console.error('voice left behind', key, String(e)));

// One byte range: {offset, length}, 'bad' when it can't be met, or null for the whole file
// (no Range, a form this doesn't read, or several ranges at once, which HTTP lets a server ignore).
export function rangeOf(header, size) {
  const m = /^bytes=(\d*)-(\d*)$/.exec((header || '').trim());
  if (!m || (!m[1] && !m[2])) return null;
  if (!m[1]) { const n = Math.min(Number(m[2]), size); return n ? {offset: size - n, length: n} : 'bad'; }
  const from = Number(m[1]), to = m[2] ? Math.min(Number(m[2]), size - 1) : size - 1;
  if (m[2] && Number(m[2]) < from) return null;
  return from < size ? {offset: from, length: to - from + 1} : 'bad';
}

// row: the note's {id, audio_key, audio_type, audio_bytes}
export async function serveVoice(request, env, row, play = canPlay(env)) {
  const plain = (s, status, headers) => new Response(s, {status, headers: {'cache-control': 'no-store', ...headers}});
  if (request.method !== 'GET' && request.method !== 'HEAD') return plain('method', 405, {allow: 'GET, HEAD'});
  if (!env.VOICE || !play || !row?.audio_key) return plain('not found', 404);
  const size = row.audio_bytes, range = request.headers.has('if-range') ? null : rangeOf(request.headers.get('range'), size);
  if (range === 'bad') return plain('no such range', 416, {'content-range': `bytes */${size}`});
  const headers = {
    'content-type': row.audio_type, 'x-content-type-options': 'nosniff', 'accept-ranges': 'bytes',
    'content-disposition': `inline; filename="${row.audio_key.split('/').pop()}"`,
    'cache-control': 'private, max-age=3600', 'content-length': String(range ? range.length : size),
    ...(range && {'content-range': `bytes ${range.offset}-${range.offset + range.length - 1}/${size}`}),
  };
  const status = range ? 206 : 200;
  if (request.method === 'HEAD') return new Response(null, {status, headers});
  const file = await env.VOICE.get(row.audio_key, range ? {range} : undefined);
  if (!file) { console.error('voice missing from the bucket', row.audio_key); return plain('not found', 404); }
  return new Response(file.body, {status, headers});
}
