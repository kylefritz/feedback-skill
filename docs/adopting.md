# Adopting it, and upgrading an older copy

A site copies these files and doesn't edit them. What is particular to the site goes in its mount
call, its own CSS and its own Worker, so the next upgrade is a copy.

## The files

| Copy, don't edit | Where |
| --- | --- |
| `example/public/comments.js` | a folder the page can load |
| `example/public/comments.css` | beside it; the page links it |
| `example/public/voice.js` | beside it; fetched only where the server takes voice notes |
| `example/public/voice.css` | beside it; the same |
| `example/comments-api.js` | with your Worker's code, not in the public folder |
| `example/voice-store.js` | beside it |
| `scripts/comments.py` | your scripts folder |
| `scripts/transcribe.py` | beside it, for voice notes |
| `example/migrations/0001_comments.sql` | your migrations folder |
| `example/migrations/0002_voice.sql` | the same, under your next free number, for voice notes |

| Yours | What it says |
| --- | --- |
| `pages.json` | the pages that take notes |
| the `mountComments({...})` call | how to find things on this page (the options are at the top of `comments.js`) |
| CSS under `body.fb-noting` and `body.fb-marking` | how the page makes room |
| your Worker | who is signed in, and what else the site does |

A site with no Worker of its own starts from `example/worker.js`, `rules.js` and `wrangler.jsonc`,
and those are then the site's too.

## In your own Worker

```js
import catalog from './site/pages.json' with { type: 'json' };
import { handleComments } from './comments/comments-api.js';
const PAGES = new Set(catalog.pages.map(p => p.name));

// after your sign-in check:
const res = await handleComments(request, env, { pages: PAGES, author: user.email });
if (res) return res; // null: not a comments address, so carry on (and answer 404 for the rest of /api/)
```

- **Signed-in site:** pass `author`, from a token you have checked. It goes on the note whatever the
  note says, `/api/me` answers it (give the page `me: './api/me'`), and it may play recordings.
- **Public site:** leave `author` out. Notes keep the typed name, and only the site's owner can play
  a recording, unless `VOICE_PUBLIC` is `"1"`.
- **The database has another binding:** `handleComments(request, { ...env, DB: env.COMMENTS }, …)`,
  and `--binding COMMENTS` whenever you run `comments.py`, in the session hook too.
- **A sign-in that may only listen** (a script's, say): call it with an `author` for a `GET` or `HEAD`
  whose path ends in `/audio`, and for nothing else. Someone who listens on the page needs one for
  `GET /api/comments` too, or the panel shows them no player.
- **Caps** are `limits: { body, image, pins, view }`. A view may be 2,000 characters, and its link
  500 more.

Pictures go out `private, no-store` and posts from other sites are refused, on every site.

## On the page

- **Make room.** On a wide screen the panel is a sidebar `var(--fb-dock-w)` wide; on a phone, a sheet
  at the bottom, at most 40% of the height. An ordinary page moves over by itself. A full-window
  canvas doesn't: see `body.fb-noting` in `example/public/index.html`, and measure the canvas with a
  `ResizeObserver` (the window doesn't resize when the panel opens).
- **On a phone, a canvas that gets the room above the sheet** (instead of lying under it) changes size
  when the sheet does, and a drawing slides off what it marks. Give the sheet one height, and take its
  fold button away while there is a drawing:

  ```css
  @media (max-width: 700px) {
    .fb .fb-panel:not(.fb-folded) { height: 40dvh; }
    .fb:is(.fb-inking, .fb-inked) [data-act=fold] { display: none; }
  }
  ```

- **A menu or card of your own at the right, or along the bottom of a phone,** would open under the
  panel. Close the menu when Comment is pressed, and then:

  ```css
  /* a menu at the right: beside the panel, or in its place where there isn't room for both */
  @media (min-width: 1101px) { body.fb-noting .your-menu { right: var(--fb-dock-w); } }
  @media (max-width: 1100px) { body.fb-noting.your-menu-open .fb-panel { display: none; } }
  /* a card, on a phone: above the sheet, and out of the way while someone points or draws */
  @media (max-width: 700px) {
    body.fb-noting .your-card { bottom: calc(40dvh + 8px); }
    body.fb-marking .your-card { display: none; }
  }
  ```

- **Pick a look:** `look: 'quiet'` for a 3D view or a page full of controls, `'print'` for flat inks and hard
  borders; leave it out for the ring. Colors, the font (`--fb-font`) and the corners (`--fb-radius`) are
  properties of `.fb`, and yours win. The words on Send and on a pin turn black or white to suit your color.
- **Skip your own taps only while `isMarking()`**, and the same for whatever stops your keys or
  camera. With no tool and no drawing on, the page should work as if the panel weren't there.
- **Labels or buttons over a 3D canvas** take the tap before the model does. To let people pin what's
  under them, or put a dot there with the Pen: `body.fb-marking .your-label { pointer-events: none; }`.
- **`hold(on)` stops the camera while there is a drawing**, which is on the screen and not on the
  things: orbiting, and whatever moves by itself, like a tour. The rest is the panel's job: the drawing
  covers the page, which is `inert` behind it and doesn't scroll, so menus, links, fields and sliders
  wait until it is sent or undone. Only keys you listen for on the window or the document are still
  yours to stop, with `isMarking()`. `hold(false)` comes once, when the ink is gone. If the page has
  other reasons to stop the camera, letting go mustn't undo them:
  `hold: on => { controls.enabled = !on && !walking; }`.
- **Telemetry:** pass `onEvent(name, data)` and drop your own listeners on the Comment and Send
  buttons. `open`, `send` and `send-failed` come from the panel, `voice-…` from the recorder.
- **A copy without a server** (a static preview) can leave the button out:

  ```js
  fetch('./api/comments?page=desk').then(r => r.json()).then(d => d.comments && mountComments({ … })).catch(() => {});
  ```

## The table

`0001_comments.sql` hasn't changed since the first version, so an older table needs nothing.
`0002_voice.sql` adds five empty columns, and only a site that gets a voice bucket needs it: without
the bucket they are never named. Give the file your next free number, and apply it before you deploy.

**Another table.** One made by the 3d-model-skill viewer has `model`, `show` and `cam` instead of
`page`, `view` and `viewport`. `docs/3d-model-skill-table.sql` adds the missing columns and fills them
from the old ones, which stay. Those don't allow an empty value, so the Worker goes on writing them,
and the page's `view()` returns its camera:

```js
handleComments(request, env, { pages: PAGES, also: note => ({ model: note.page, show: 'existing', cam: note.view }) });
```

## Upgrading

Copy the files, then do what applies. Each line is one thing to look for in the old copy.

| If your copy | from | also do |
| --- | --- | --- |
| has no `isMarking` | before c14359e | 1, 2 |
| has no `.fb-head` (the panel floats, and doesn't fold) | before b37c5e5 | 1, 2, 3 |
| is given `voice:` in the mount call | a fork | 4 |
| has its own server file | before `comments-api.js` | 5 |
| uses `worker.js` as its server | any | 6 |

1. **`isOpen()` becomes `isMarking()`** in the page's tap handler, and in whatever stops its keys or
   camera while people comment. The old panel cancelled every click outside itself while it was open,
   so menus went dead; the new one takes only taps on the target, and only with Point on, until
   there is a drawing to protect.
2. **Undo what worked around that:** CSS that hid menus or panels under `body.fb-noting`. Keep the
   rules that make room. Point and Pen now start off, so a test or a help text that taps right after
   opening has to press Point first.
3. **Make room for the sidebar and the sheet** (above).
4. **Drop the `voice` option**, its import and the page's link to `voice.css`. The panel loads both
   from its own folder.
5. **Swap the server.** Delete the old file, mount `handleComments`, and answer 404 yourself for other
   `/api/` addresses if the old one did. `handleRecording(request, env)` becomes the "may only listen"
   line above. The rows are the same, so going back to the old file works too.
6. **Copy `comments-api.js` beside it.** Your `rules.js` still works. If it says `MAX_VIEW = 300`, a
   3D page with many options loses the end of a long view; the example now says 2000.

**Lists of files have to learn the new ones:** which files may be uploaded, what a build copies from
one folder to another, which changes make a publish step run, and what a formatter skips (it would
otherwise edit the copied scripts). New since the older copies: `voice.js`, `voice.css`,
`comments-api.js`, `voice-store.js` and `transcribe.py`.

Also different, in case something relies on it:

- The button and the panel look different (`look`, above) and use the page's font. The button says `Comment`,
  without a pencil sign. A pin's square corner is on the spot, where its middle was, and the picture shows it
  the same way. The pen draws in `--fb-ink`.
- `comments.css` no longer imports `voice.css`; `comments.js` adds it. It also stops the page scrolling
  under a drawing, which `domAdapter()` used to do in its `hold`. Take the two together.
- Earlier notes show `sam`, not `sam@example.com`, and `leaving it` for `wontfix`.
- "Go there" waits until a drawing is sent or undone.
- With Pen on, a tap beside the `target` doesn't leave a dot any more: the panel says how to get back to
  the page's own controls. A drag from there still draws. Without a `target`, a dot can go anywhere.
- With Pen on, one finger draws, or a stylus. A pinch leaves nothing, and neither does a palm beside the
  stylus.
- Pictures aren't cached any more, so opening one again fetches it again.
- The words of a note being written are kept in the browser's `localStorage` until it is sent, under
  `feedback-draft:<page>:<signed-in address>`, so a reload doesn't lose them. Only the words. Words typed
  while a note is on its way stay in the box when it has gone. Words typed before `me` has answered go under
  the ones kept from last time.
- In the list of notes, `voice` says whether recordings can be played (`playback`), and a recording
  has no `bytes`, which a fork's did.
- `comments.py show ID` downloads a recording and writes down its words, where a fork had `audio ID`.
  For `transcript ID --file words.txt`, use `transcript ID "$(cat words.txt)"`.

Then look at it: on a phone and a wide screen, open the panel and use a menu, turn Point on and pin
something, send it, and answer it with `comments.py`.
