// Voice notes on the server: comments-api.js and voice-store.js with a stand-in database and bucket. What is
// taken, what is refused, who may listen, that a failure leaves nothing behind, and Range.
//   node --test tests/voice.test.mjs
import test from 'node:test';
import assert from 'node:assert/strict';
import { handleComments } from '../example/comments-api.js';
import worker from '../example/worker.js';
import { audioKind, MAX_BYTES, MAX_SECONDS, rangeOf, serveVoice, voiceLimits } from '../example/voice-store.js';
import { clock, FORMATS, micProblem, pickFormat } from '../example/public/voice.js';

const MP4 = new Uint8Array(1000); MP4.set([0, 0, 0, 24, 0x66, 0x74, 0x79, 0x70]);
const WEBM = new Uint8Array(1000); WEBM.set([0x1a, 0x45, 0xdf, 0xa3]);
const HOST = 'https://notes.example.com';
const note = { page: 'desk', body: '', link: `${HOST}/#cam=1`, view: '1,2,3,4,5,6', pins: [], strokes: 0 };

function site({ dbDown = false, bucketDown = false, bucket = true, vars = { VOICE_PUBLIC: '1' } } = {}) {
  const rows = [], files = new Map(), sql = [];
  const env = {
    ALLOWED_ORIGINS: HOST, ...vars,
    DB: { prepare: s => (sql.push(s), { bind: (...a) => ({
      async run() {
        if (dbDown) throw new Error('D1 down');
        const names = /\(([^)]*)\)\s*VALUES/.exec(s)[1].split(',').map(n => n.trim());
        rows.push(Object.fromEntries(names.map((n, i) => [n, a[i]])));
      },
      async all() { return { results: rows.map(({ image, audio_key, ...r }) => ({ ...r, has_image: image ? 1 : 0 })) }; },
      async first() { return rows.find(r => r.id === a[0]) ?? null; },
    }) }) },
    ...(bucket && { VOICE: {
      async put(k, v, o) { if (bucketDown) throw new Error('R2 down'); files.set(k, { v, o }); },
      async delete(k) { files.delete(k); },
      async get(k, o) { const f = files.get(k); return f && { body: o?.range ? f.v.slice(o.range.offset, o.range.offset + o.range.length) : f.v }; },
    } }),
  };
  const go = (path, init) => worker.fetch(new Request(HOST + path, init), env);
  const as = (author, path, init) => handleComments(new Request(HOST + path, init), env, { pages: new Set(['desk']), author });
  async function send({ c = note, bytes = MP4, type = FORMATS[0], seconds = 12.34, headers = {}, length } = {}) {
    const f = new FormData();
    f.append('note', typeof c === 'string' ? c : JSON.stringify(c));
    if (seconds != null) f.append('seconds', String(seconds));
    if (bytes) f.append('audio', new Blob([bytes], { type }), '../../evil.html');
    const r = new Request(HOST, { method: 'POST', body: f }), body = await r.arrayBuffer();
    return go('/api/comments', { method: 'POST', body, headers: { 'content-type': r.headers.get('content-type'), 'content-length': String(length ?? body.byteLength), ...headers } });
  }
  return { rows, files, sql, go, as, send };
}
const quietly = async fn => { const e = console.error; console.error = () => {}; try { return await fn(); } finally { console.error = e; } };

test('a recording alone is a note: the sound in the bucket, the facts in the row', async () => {
  const s = site(), r = await s.send();
  assert.equal(r.status, 201);
  const { id } = await r.json(), [row] = s.rows;
  assert.equal(row.audio_key, `voice/${id}.m4a`, 'the key comes from the id, not from the file name sent');
  assert.deepEqual([row.audio_type, row.audio_bytes, row.audio_seconds], ['audio/mp4;codecs=mp4a.40.2', 1000, 12.3]);
  const list = await (await s.go('/api/comments?page=desk')).json();
  assert.deepEqual(list.voice, { max_seconds: MAX_SECONDS, max_bytes: MAX_BYTES, playback: true });
  assert.deepEqual(list.comments[0].audio, { type: row.audio_type, seconds: 12.3 });
  assert.ok(!JSON.stringify(list).includes('audio_key'), 'the key stays on the server');
});

test('a pin keeps the second it was dropped, only with a recording and only a sane one', async () => {
  const pins = [{ x: 1, y: 1, z: 1, t: 4.21 }, { x: 1, y: 1, z: 1 }, { x: 1, y: 1, z: 1, t: -1 }, { x: 1, y: 1, z: 1, t: 1e9 }, { x: 1, y: 1, z: 1, t: 'now' }];
  const s = site();
  await s.send({ c: { ...note, pins } });
  assert.deepEqual(JSON.parse(s.rows[0].pins).map(p => p.t), [4.21, undefined, undefined, undefined, undefined]);
  await s.go('/api/comments', { method: 'POST', body: JSON.stringify({ ...note, pins }) });
  assert.ok(!s.rows[1].pins.includes('"t"'));
});

test('a public page keeps recordings to its owner unless it says otherwise', async () => {
  for (const [vars, playback] of [[{}, false], [{ VOICE_PUBLIC: '1' }, true], [{ AUTHOR_FROM_ACCESS: '1' }, true]]) {
    const s = site({ vars }), { id } = await (await s.send()).json();
    assert.equal((await (await s.go('/api/comments?page=desk')).json()).voice.playback, playback);
    assert.equal((await s.go(`/api/comments/${id}/audio`)).status, playback ? 200 : 404, JSON.stringify(vars));
  }
});

test('a Worker with its own sign-in says who may listen', async () => {
  const env = { VOICE: { get: async () => ({ body: MP4 }) } }, row = { audio_key: 'voice/c_1.m4a', audio_type: 'audio/mp4', audio_bytes: 1000 };
  const get = play => serveVoice(new Request(HOST), env, row, play);
  assert.deepEqual([voiceLimits(env).playback, (await get()).status], [false, 404]);
  assert.deepEqual([voiceLimits(env, true).playback, (await get(true)).status], [true, 200]);
  assert.equal((await serveVoice(new Request(HOST), { ...env, VOICE_PUBLIC: '1' }, row, false)).status, 404);
});

test('mounted: someone signed in may listen, and nobody else', async () => {
  const s = site({ vars: {} }), { id } = await (await s.send()).json();
  for (const [author, playback, status] of [['sam@example.com', true, 200], [null, false, 404]]) {
    assert.equal((await (await s.as(author, '/api/comments?page=desk')).json()).voice.playback, playback);
    const r = await s.as(author, `/api/comments/${id}/audio`);
    assert.equal(r.status, status, String(author));
    assert.match(r.headers.get('cache-control'), /^private|^no-store/);
  }
});

test('refused, and nothing is stored', async () => {
  for (const [why, status, opts] of [
    ['not audio', 415, { type: 'text/html' }],
    ['a page that says it is audio', 415, { bytes: new TextEncoder().encode('<script>alert(1)</script>') }],
    ['WebM that says it is MP4', 415, { bytes: WEBM }],
    ['no file', 400, { bytes: null }],
    ['an empty file', 400, { bytes: new Uint8Array(0) }],
    ['no length of time', 400, { seconds: null }],
    ['too long', 400, { seconds: MAX_SECONDS + 60 }],
    ['too big, by its header', 413, { length: MAX_BYTES * 2 }],
    ['too big', 413, { bytes: (() => { const b = new Uint8Array(MAX_BYTES + 1); b.set(MP4); return b; })() }],
    ['no Content-Length', 411, { length: '' }],
    ['a note that is not JSON', 400, { c: '{' }],
    ['a note that is null', 400, { c: 'null' }],
    ['a page it does not know', 400, { c: { ...note, page: 'other' } }],
    ['a link to another site', 400, { c: { ...note, link: 'https://elsewhere.example.org/' } }],
    ['posted from another site', 403, { headers: { 'sec-fetch-site': 'cross-site' } }],
    ['another origin, an older browser', 403, { headers: { origin: 'https://elsewhere.example.org' } }],
  ]) {
    const s = site(), r = await s.send(opts);
    assert.equal(r.status, status, why);
    assert.deepEqual([s.rows.length, s.files.size], [0, 0], `${why}: nothing kept`);
  }
  const s = site();
  assert.equal((await s.send({ c: { ...note, website: 'spam' } })).status, 200);
  assert.equal(s.files.size, 0, 'the honeypot keeps no sound either');
});

test('over the rate limit, a recording is refused before it is read', async () => {
  const keys = [], s = site({ vars: { VOICE_RATE: { limit: async ({ key }) => (keys.push(key), { success: false }) } } });
  assert.equal((await s.send({ headers: { 'cf-connecting-ip': '192.0.2.7' } })).status, 429);
  assert.deepEqual([keys, s.files.size], [['192.0.2.7'], 0]);
});

test('a site without voice notes never names their columns, so it needs no new migration', async () => {
  const s = site({ bucket: false });
  assert.equal((await s.send()).status, 501);
  assert.equal((await s.go('/api/comments', { method: 'POST', body: JSON.stringify({ ...note, body: 'hi' }) })).status, 201);
  assert.equal((await (await s.go('/api/comments?page=desk')).json()).voice, null);
  assert.equal((await s.go('/api/comments/c_x/audio')).status, 404);
  assert.ok(!s.sql.join().match(/audio_|transcript/));
});

test('a failure half way leaves nothing behind', () => quietly(async () => {
  const a = site({ dbDown: true });
  await assert.rejects(a.send(), /D1 down/);
  assert.equal(a.files.size, 0, 'the row failed, so the sound is taken out');
  const b = site({ bucketDown: true });
  assert.equal((await b.send()).status, 503);
  assert.equal(b.rows.length, 0, 'the sound failed, so there is no row');
}));

test('playing: whole, in ranges, and what is not there', async () => {
  const s = site(), { id } = await (await s.send()).json(), at = `/api/comments/${id}/audio`;
  const get = range => s.go(at, { headers: range ? { range } : {} });
  const whole = await get();
  assert.deepEqual([whole.status, whole.headers.get('x-content-type-options'), whole.headers.get('content-length')], [200, 'nosniff', '1000']);
  const two = await get('bytes=0-1'); // Safari asks this first
  assert.deepEqual([two.status, two.headers.get('content-range'), (await two.arrayBuffer()).byteLength], [206, 'bytes 0-1/1000', 2]);
  assert.equal((await get('bytes=1000-')).status, 416);
  assert.equal((await s.go(at, { method: 'DELETE' })).status, 405);
  assert.equal((await s.go('/api/comments/c_nothere/audio')).status, 404);
});

test('ranges, types, formats and the clock', () => {
  for (const [h, want] of [[null, null], ['bytes=0-', { offset: 0, length: 10 }], ['bytes=8-99', { offset: 8, length: 2 }],
    ['bytes=-3', { offset: 7, length: 3 }], ['bytes=-0', 'bad'], ['bytes=10-', 'bad'], ['bytes=4-2', null], ['bytes=0-1,3-4', null]])
    assert.deepEqual(rangeOf(h, 10), want, String(h));
  assert.deepEqual(audioKind('audio/webm; codecs="opus"', WEBM), { type: 'audio/webm;codecs=opus', ext: 'webm' });
  for (const t of ['', null, 'audio/constructor', 'audio/mp4;codecs=a\r\nx: y']) assert.equal(audioKind(t, MP4), null, String(t));
  assert.equal(pickFormat(() => true), 'audio/mp4;codecs=mp4a.40.2', 'the one every browser plays');
  assert.equal(pickFormat(t => t.includes('webm')), 'audio/webm;codecs=opus');
  assert.deepEqual([0, 9.9, 60, 300].map(clock), ['0:00', '0:09', '1:00', '5:00']);
  assert.match(micProblem('NotAllowedError'), /blocked/);
});
