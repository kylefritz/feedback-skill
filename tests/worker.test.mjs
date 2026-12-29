// worker.js, and comments-api.js mounted in a site's own Worker: what they accept, refuse and store,
// against a fake D1 and, for the tables sites already have, a real SQLite.
//   node --test tests/worker.test.mjs
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { handleComments } from '../example/comments-api.js';
import worker from '../example/worker.js';
import { PAGES, MAX_IMAGE } from '../example/rules.js';

function fakeDB(rows = []) {
  const db = { calls: [] };
  db.prepare = sql => ({
    bind: (...args) => {
      db.calls.push({ sql, args });
      return { run: async () => ({}), all: async () => ({ results: rows }), first: async () => rows[0] || null };
    },
  });
  return db;
}
const env = (db = fakeDB()) => ({ DB: db, ALLOWED_ORIGINS: 'https://notes.example.com', ASSETS: { fetch: () => new Response('asset') } });
const good = {
  page: 'desk', body: 'Make the desk walnut', link: 'https://notes.example.com/#cam=1,1,1,0,0,0',
  view: '1,1,1,0,0,0', viewport: '390x844', pins: [{ x: 0.1234567, y: 0.7, z: 0, id: 'desk', label: 'Desk' }],
  strokes: 1, image: 'data:image/jpeg;base64,/9j/AAAA', author: 'Sam',
};
const post = (body, e = env()) => worker.fetch(new Request('https://notes.example.com/api/comments', {
  method: 'POST', headers: { 'content-type': 'application/json' }, body: typeof body === 'string' ? body : JSON.stringify(body) }), e);

test('the whitelist is the catalog', () => {
  assert.deepEqual([...PAGES].sort(), ['desk', 'landing']);
});

test('stores a good note, with pins numbered and rounded', async () => {
  const db = fakeDB(), r = await post(good, env(db));
  assert.equal(r.status, 201);
  const { id } = await r.json();
  assert.match(id, /^c_[a-z0-9]+$/);
  const [{ sql, args }] = db.calls;
  assert.match(sql, /INSERT INTO comments/);
  assert.equal(args[2], 'desk');
  assert.equal(args[3], 'Sam');
  assert.deepEqual(JSON.parse(args[8]), [{ n: 1, x: 0.123, y: 0.7, z: 0, id: 'desk', label: 'Desk' }]);
  assert.equal(args[9], 1);
  assert.equal(args[10], good.image);
});

test('a 2D note: page pixels, a selector, no z', async () => {
  const db = fakeDB();
  const r = await post({ ...good, page: 'landing', view: '0,640', pins: [{ x: 120, y: 900, z: null, id: '[data-comment-id="hero"]' }] }, env(db));
  assert.equal(r.status, 201);
  assert.deepEqual(JSON.parse(db.calls[0].args[8]), [{ n: 1, x: 120, y: 900, z: null, id: '[data-comment-id="hero"]', label: null }]);
});

test('the honeypot answers ok and stores nothing', async () => {
  const db = fakeDB(), r = await post({ ...good, website: 'http://spam' }, env(db));
  assert.equal(r.status, 200);
  assert.equal(db.calls.length, 0);
});

test('refuses what it should', async () => {
  for (const [why, body] of [
    ['unknown page', { ...good, page: 'admin' }],
    ['empty note', { ...good, body: '  ', pins: [], strokes: 0 }],
    ['no view', { ...good, view: '' }],
    ['foreign link', { ...good, link: 'https://evil.example/' }],
    ['not a URL', { ...good, link: 'javascript:alert(1)' }],
    ['not JSON', '{nope'],
    ['null', 'null'],
  ]) {
    const db = fakeDB(), r = await post(body, env(db));
    assert.equal(r.status, 400, why);
    assert.equal(db.calls.length, 0, why);
  }
});

test('caps sizes: text trimmed, pins capped, oversized or non-JPEG image dropped', async () => {
  const db = fakeDB();
  const pins = Array.from({ length: 100 }, (_, i) => ({ x: i, y: 0, z: 0 }));
  await post({ ...good, body: 'x'.repeat(10_000), pins, image: 'data:image/png;base64,AAAA' }, env(db));
  const { args } = db.calls[0];
  assert.equal(args[4].length, 4000);
  assert.equal(JSON.parse(args[8]).length, 40);
  assert.equal(args[10], null);
  const db2 = fakeDB();
  await post({ ...good, image: 'data:image/jpeg;base64,' + 'A'.repeat(MAX_IMAGE) }, env(db2));
  assert.equal(db2.calls[0].args[10], null);
});

test('refuses a body over the size cap', async () => {
  const r = await worker.fetch(new Request('https://notes.example.com/api/comments', {
    method: 'POST', headers: { 'content-length': String(MAX_IMAGE + 300_000) }, body: '{}' }), env());
  assert.equal(r.status, 413);
});

test('lists a page without pictures, and serves a picture', async () => {
  const row = { id: 'c_1', pins: '[]', has_image: 1, status: 'done', reply: 'Walnut now.' };
  let r = await worker.fetch(new Request('https://notes.example.com/api/comments?page=desk'), env(fakeDB([row])));
  const { comments } = await r.json();
  assert.equal(comments[0].has_image, true);
  assert.deepEqual(comments[0].pins, []);
  r = await worker.fetch(new Request('https://notes.example.com/api/comments?page=nope'), env());
  assert.equal(r.status, 400);
  r = await worker.fetch(new Request('https://notes.example.com/api/comments/c_1.jpg'), env(fakeDB([{ image: 'data:image/jpeg;base64,/9j/' }])));
  assert.equal(r.headers.get('content-type'), 'image/jpeg');
  assert.deepEqual([...new Uint8Array(await r.arrayBuffer())], [0xff, 0xd8, 0xff]);
});

test('other paths go to the static assets', async () => {
  const r = await worker.fetch(new Request('https://notes.example.com/index.html'), env());
  assert.equal(await r.text(), 'asset');
});

test('behind Access, the author is the signed-in email, not the typed name', async () => {
  const db = fakeDB(), e = { ...env(db), AUTHOR_FROM_ACCESS: '1' };
  const r = await worker.fetch(new Request('https://notes.example.com/api/comments', {
    method: 'POST', body: JSON.stringify(good),
    headers: { 'content-type': 'application/json', 'cf-access-authenticated-user-email': 'sam@example.com' } }), e);
  assert.equal(r.status, 201);
  assert.equal(db.calls[0].args[3], 'sam@example.com');
});

test('/api/me says who is signed in, and nobody when Access authors are off', async () => {
  const req = () => new Request('https://notes.example.com/api/me', { headers: { 'cf-access-authenticated-user-email': 'sam@example.com' } });
  assert.deepEqual(await (await worker.fetch(req(), { ...env(), AUTHOR_FROM_ACCESS: '1' })).json(), { email: 'sam@example.com' });
  assert.deepEqual(await (await worker.fetch(req(), env())).json(), { email: null });
});

// ---- comments-api.js, mounted in a Worker that has its own pages and its own sign-in

const HOST = 'https://notes.example.com';
const mounted = (path, { init, env: e = env(), ...o } = {}) => handleComments(new Request(HOST + path, init), e, { pages: PAGES, ...o });
const send = (note, o = {}) => mounted('/api/comments', { ...o, init: { method: 'POST', headers: { 'content-type': 'application/json', ...o.headers }, body: JSON.stringify(note) } });

test('mounted: anything that is not a comments address is left to the site', async () => {
  for (const path of ['/', '/api/visits', '/api/comments/nope', '/api/comments/c_1.png', '/api/commentsx']) assert.equal(await mounted(path), null, path);
  assert.equal((await mounted('/api/comments', { init: { method: 'DELETE' } })).status, 405);
});

test('mounted with a sign-in: the author is who the site says, whatever the note or a header claims', async () => {
  const db = fakeDB();
  const r = await send({ ...good, author: 'Someone Else' }, { env: env(db), author: 'sam@example.com', headers: { 'cf-access-authenticated-user-email': 'eve@example.com' } });
  assert.equal(r.status, 201);
  assert.equal(db.calls[0].args[3], 'sam@example.com');
  assert.deepEqual(await (await mounted('/api/me', { author: 'sam@example.com' })).json(), { email: 'sam@example.com' });
  assert.deepEqual(await (await mounted('/api/me')).json(), { email: null });
});

test('signed in, the hidden field is ignored: a browser that fills it in must not lose the note', async () => {
  const db = fakeDB(), r = await send({ ...good, website: 'filled in by the browser' }, { env: env(db), author: 'sam@example.com' });
  assert.equal(r.status, 201);
  assert.equal(db.calls.length, 1);
});

test('no browser or cache keeps a picture or a list of notes', async () => {
  const e = env(fakeDB([{ id: 'c_1', pins: '[]', image: 'data:image/jpeg;base64,/9j/' }]));
  for (const author of [undefined, 'sam@example.com']) {
    assert.equal((await mounted('/api/comments/c_1.jpg', { env: e, author })).headers.get('cache-control'), 'private, no-store');
    assert.match((await mounted('/api/comments?page=desk', { env: e, author })).headers.get('cache-control'), /no-store/);
  }
  const r = await worker.fetch(new Request(`${HOST}/api/comments/c_1.jpg`), { ...e, AUTHOR_FROM_ACCESS: '1' });
  assert.equal(r.headers.get('cache-control'), 'private, no-store');
});

test('another site cannot post a note with a visitor’s sign-in', async () => {
  for (const headers of [{ 'sec-fetch-site': 'cross-site' }, { 'sec-fetch-site': 'same-site' }, { origin: 'https://elsewhere.example.org' }]) {
    const db = fakeDB(), r = await send(good, { env: env(db), author: 'sam@example.com', headers });
    assert.equal(r.status, 403, JSON.stringify(headers));
    assert.equal(db.calls.length, 0);
  }
  for (const headers of [{ 'sec-fetch-site': 'same-origin' }, { origin: HOST }, {}]) assert.equal((await send(good, { headers })).status, 201, JSON.stringify(headers));
});

test('a long view and its link are kept whole, and a site can set its own caps', async () => {
  const view = 'option=value&'.repeat(150) + 'cam=1,2,3,4,5,6', db = fakeDB(); // a 3D page's whole state; the camera is last
  assert.equal((await send({ ...good, view, link: `${HOST}/?${view}` }, { env: env(db) })).status, 201);
  assert.deepEqual([db.calls[0].args[6], db.calls[0].args[5]], [view, `${HOST}/?${view}`]);
  const db2 = fakeDB();
  await send({ ...good, body: 'x'.repeat(100), pins: [{ x: 1, y: 1 }, { x: 2, y: 2 }] }, { env: env(db2), limits: { body: 10, pins: 1 } });
  assert.deepEqual([db2.calls[0].args[4].length, JSON.parse(db2.calls[0].args[8]).length], [10, 1]);
});

test('a link may point at the site itself without ALLOWED_ORIGINS, and nowhere else', async () => {
  const e = { ...env(), ALLOWED_ORIGINS: undefined };
  assert.equal((await send(good, { env: e })).status, 201);
  assert.equal((await send({ ...good, link: 'https://elsewhere.example.org/' }, { env: e })).status, 400);
});

// ---- on real SQLite, with the tables sites already have

const migration = name => readFileSync(new URL(`../${name}`, import.meta.url), 'utf8');
const CURRENT = migration('example/migrations/0001_comments.sql'), VOICE = migration('example/migrations/0002_voice.sql');

/** D1's calls on a real SQLite. */
function sqlite(...sql) {
  const db = new DatabaseSync(':memory:');
  for (const s of sql) db.exec(s);
  return { db, prepare: q => ({ bind: (...a) => ({
    run: async () => db.prepare(q).run(...a), all: async () => ({ results: db.prepare(q).all(...a) }), first: async () => db.prepare(q).get(...a) ?? null }) }) };
}
const bucket = () => ({ files: new Map(), async put(k, v) { this.files.set(k, v); }, async delete(k) { this.files.delete(k); }, async get(k) { return this.files.has(k) ? { body: this.files.get(k) } : null; } });
const plain = o => ({ ...o }); // node:sqlite rows have no prototype
const listed = async (DB, more = {}) => (await (await mounted('/api/comments?page=desk', { env: { ...env(DB), ...more } })).json()).comments;

async function recording() {
  const bytes = new Uint8Array(400); bytes.set([0, 0, 0, 24, 0x66, 0x74, 0x79, 0x70]);
  const f = new FormData();
  f.append('note', JSON.stringify({ ...good, body: 'said' })); f.append('seconds', '3'); f.append('audio', new Blob([bytes], { type: 'audio/mp4' }), 'voice');
  const r = new Request(HOST, { method: 'POST', body: f }), body = await r.arrayBuffer();
  return { method: 'POST', body, headers: { 'content-type': r.headers.get('content-type'), 'content-length': String(body.byteLength) } };
}

test('a table from before voice notes works as it is; the migration only adds to it', async () => {
  const DB = sqlite(CURRENT, `CREATE TABLE visits (at TEXT, who TEXT); INSERT INTO visits VALUES ('2026-01-01', 'sam');
    INSERT INTO comments (id, created, page, author, body, link, view, pins, strokes, status, reply)
    VALUES ('c_old', '2026-01-01T00:00:00Z', 'desk', 'Sam', 'An old note', '${HOST}/', '1,2,3,4,5,6', '[{"n":1,"x":1,"y":2,"z":3,"id":"desk","label":"Desk"}]', 2, 'done', 'Walnut now')`);
  const old = plain(DB.db.prepare("SELECT * FROM comments WHERE id = 'c_old'").get());
  assert.equal((await send(good, { env: env(DB) })).status, 201, 'a note goes in before the migration');
  assert.deepEqual((await listed(DB)).map(c => [c.body, c.status, c.audio]), [[good.body, 'open', null], ['An old note', 'done', null]]);

  DB.db.exec(VOICE);
  const now = plain(DB.db.prepare("SELECT * FROM comments WHERE id = 'c_old'").get());
  for (const k of Object.keys(old)) assert.equal(now[k], old[k], `${k} is as it was`);
  assert.deepEqual(plain(DB.db.prepare('SELECT * FROM visits').get()), { at: '2026-01-01', who: 'sam' }, 'and so are the site’s other tables');
  assert.equal((await send(good, { env: env(DB) })).status, 201, 'still no bucket');
  const more = { VOICE: bucket() };
  assert.equal((await mounted('/api/comments', { env: { ...env(DB), ...more }, author: 'sam@example.com', init: await recording() })).status, 201);
  const notes = await listed(DB, more);
  assert.equal(notes.length, 4);
  assert.deepEqual(notes.find(c => c.body === 'said').audio, { type: 'audio/mp4', seconds: 3 });
  assert.equal(notes.find(c => c.id === 'c_old').reply, 'Walnut now');
});

test('3d-model-skill’s table: its columns stay, get written too, and its notes show', async () => {
  const DB = sqlite(`CREATE TABLE comments (id TEXT PRIMARY KEY, created TEXT NOT NULL, model TEXT NOT NULL, author TEXT, body TEXT NOT NULL DEFAULT '',
      link TEXT NOT NULL, show TEXT NOT NULL, cam TEXT NOT NULL, pins TEXT NOT NULL DEFAULT '[]', strokes INTEGER NOT NULL DEFAULT 0, image TEXT,
      status TEXT NOT NULL DEFAULT 'open', reply TEXT, replied TEXT);
    CREATE INDEX comments_model ON comments (model, created);
    INSERT INTO comments (id, created, model, body, link, show, cam) VALUES ('c_old', '2026-01-01T00:00:00Z', 'desk', 'An old note', '${HOST}/', 'existing', '1,2,3,4,5,6')`);
  const old = plain(DB.db.prepare('SELECT * FROM comments').get());
  DB.db.exec(migration('docs/3d-model-skill-table.sql'));
  const now = plain(DB.db.prepare('SELECT * FROM comments').get());
  for (const k of Object.keys(old)) assert.equal(now[k], old[k], `${k} is as it was`);
  await assert.rejects(send(good, { env: env(DB) }), /NOT NULL/, 'its own columns can’t be left out');
  const also = n => ({ model: n.page, show: 'proposed', cam: n.view });
  assert.equal((await send(good, { env: env(DB), also })).status, 201);
  assert.deepEqual((await listed(DB)).map(c => [c.body, c.view]), [[good.body, good.view], ['An old note', '1,2,3,4,5,6']]);
});

// ---- what a sender controls, and must not be taken on trust

test('a note sent in pieces, with no length, is refused once it is too big, and not read to the end', async () => {
  let pulled = 0;
  const body = new ReadableStream({ pull(c) { if (pulled++ < 100) c.enqueue(new TextEncoder().encode('x'.repeat(100_000))); else c.close(); } }, { highWaterMark: 0 });
  const r = new Request(`${HOST}/api/comments`, { method: 'POST', headers: { 'content-type': 'application/json' }, body, duplex: 'half' });
  assert.equal(r.headers.get('content-length'), null);
  assert.equal((await handleComments(r, env(), { pages: PAGES })).status, 413);
  assert.ok(pulled < 30, `read ${pulled} pieces of 100`); // the cap is 1.7 MB, 17 pieces
  // one that fits is stored as before
  const db = fakeDB(), text = JSON.stringify(good);
  const whole = new ReadableStream({ start(c) { c.enqueue(new TextEncoder().encode(text)); c.close(); } });
  assert.equal((await handleComments(new Request(`${HOST}/api/comments`, { method: 'POST', body: whole, duplex: 'half' }), env(db), { pages: PAGES })).status, 201);
  assert.equal(db.calls[0].args[10], good.image);
});

test('a picture is a JPEG in base64 or it is not kept, and it is served as a picture and nothing else', async () => {
  for (const image of ['data:image/jpeg;base64,<script>alert(1)</script>', 'data:image/jpeg;base64,AAAA', 'data:image/jpeg;base64,/9j/not base64!', 'data:image/jpeg;base64,']) {
    const db = fakeDB();
    assert.equal((await send({ ...good, image }, { env: env(db) })).status, 201, image);
    assert.equal(db.calls[0].args[10], null, image);
  }
  const r = await mounted('/api/comments/c_1.jpg', { env: env(fakeDB([{ image: 'data:image/jpeg;base64,/9j/' }])) });
  assert.equal(r.headers.get('x-content-type-options'), 'nosniff');
  // a row from before this check can hold anything: it is "not found", not a failed request
  assert.equal((await mounted('/api/comments/c_1.jpg', { env: env(fakeDB([{ image: 'data:image/jpeg;base64,<b>' }])) })).status, 404);
});

test('a viewport that is not text is not kept: the database would refuse the whole note', async () => {
  const db = fakeDB();
  assert.equal((await send({ ...good, viewport: ['390x844'] }, { env: env(db) })).status, 201);
  assert.equal(db.calls[0].args[7], null);
});
