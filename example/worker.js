// Static assets, plus comments under /api/ (wrangler.jsonc: run_worker_first ["/api/*"]). The
// comments themselves are comments-api.js. A site with a Worker of its own mounts that instead of
// using this file.
//
// This endpoint is public: no login. If real spam shows up, put Turnstile or Cloudflare Access in
// front of /api/*. A Worker's main module may only export handlers, so nothing else is exported here.
import { PAGES, MAX_BODY, MAX_IMAGE, MAX_PINS, MAX_VIEW } from './rules.js';
import { handleComments } from './comments-api.js';

// Behind Cloudflare Access (AUTHOR_FROM_ACCESS = "1"), the author is the email Access signed
// in, not a typed name. Access sets this header on every request it lets through; trust it
// only when Access covers the whole hostname and workers.dev / preview URLs are off (or verify
// the Cf-Access-Jwt-Assertion token instead, as a stricter site should).
const signedIn = (request, env) =>
  env.AUTHOR_FROM_ACCESS === '1' ? (request.headers.get('cf-access-authenticated-user-email') || '').trim().slice(0, 200) || null : null;

export default {
  async fetch(request, env) {
    const res = await handleComments(request, env, {
      pages: PAGES, author: signedIn(request, env), limits: { body: MAX_BODY, image: MAX_IMAGE, pins: MAX_PINS, view: MAX_VIEW } });
    if (res) return res;
    if (new URL(request.url).pathname.startsWith('/api/')) return Response.json({ error: 'not found' }, { status: 404, headers: { 'cache-control': 'no-store' } });
    return env.ASSETS.fetch(request);
  },
};
