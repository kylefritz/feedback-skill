# /// script
# requires-python = ">=3.11"
# dependencies = ["playwright>=1.47"]
# ///
"""Leave a voice note the way a person does, on a desktop and a phone, with Chromium's fake microphone.

    make dev-voice                                       # in another terminal: the example, with playback on
    uv run tools/check_voice.py http://127.0.0.1:8791/ [--shots out/voice] [--webm] [--say speech.wav]

Record, pause, resume, stop, listen, lose the connection, send, reload, play. Then the things that go
wrong: the microphone refused, a browser that can't record, the page hidden, the panel closed, the time
limit, a discard. It writes notes, so it refuses to run on anything but localhost.

--say plays a WAV into the fake microphone instead of its beeps, and drops pins while it plays: then
`comments.py --local show ID` should print the words with [1] and [2] in them. What it can't show is a real iPhone: Chromium stands in for one, with an iPhone's screen.
"""

import argparse
import re
import sys
import time
from pathlib import Path
from urllib.parse import urlsplit

from playwright.sync_api import sync_playwright

OPEN, PANEL = ".fb-button", ".fb-panel"
SEND, TEXT = ".fb-send", ".fb-panel textarea"
NOTES = ".fb-list"
WATCH = """
window.__mics = []; window.__keys = [];
addEventListener("keydown", e => window.__keys.push(e.key));   // where a viewer's shortcuts listen
const real = navigator.mediaDevices?.getUserMedia?.bind(navigator.mediaDevices);
if (real) navigator.mediaDevices.getUserMedia = async c => { const s = await real(c); window.__mics.push(...s.getTracks()); return s; };
"""
MICS_ON = "() => window.__mics.filter(t => t.readyState === 'live').length"

failures = []


def check(ok, msg):
    print(("ok   " if ok else "FAIL ") + msg)
    if not ok:
        failures.append(msg)


def secs(text):
    m, s = re.search(r"(\d+):(\d\d)", text).groups()
    return int(m) * 60 + int(s)


class Panel:
    def __init__(self, browser, base, name, shots, mic=True, init="", limits=None, **ctx):
        self.name, self.shots, self.base = name, shots, base
        self.ctx = browser.new_context(**ctx)
        if mic:
            self.ctx.grant_permissions(["microphone"], origin="{0.scheme}://{0.netloc}".format(urlsplit(base)))
        self.page = self.ctx.new_page()
        self.errors = []
        self.page.on("pageerror", lambda e: self.errors.append(str(e)))
        self.page.on("dialog", lambda d: d.accept())  # "leave this page?" while a recording is unsent
        self.page.add_init_script(WATCH + init)
        if limits:
            def shorter(route):
                r = route.fetch()
                route.fulfill(response=r, json={**r.json(), "voice": limits})
            self.page.route(re.compile(r"/api/comments\?"), shorter)
        self.load()

    def load(self):
        self.page.goto(self.base)
        self.page.locator(OPEN).first.wait_for(state="visible", timeout=90_000)
        self.page.locator(OPEN).first.click()
        self.page.locator(PANEL).first.wait_for(state="visible")

    def b(self, name):
        return self.page.locator(f".vn [data-vn={name}]")

    def state(self, want):
        self.page.locator(f".vn[data-state={want}]").wait_for(timeout=10_000)

    def time(self):
        return secs(self.page.locator(".vn-live .vn-time").inner_text())

    def says(self):
        return self.page.locator(".vn-say").inner_text()

    def shot(self, what):
        if self.shots:
            self.page.screenshot(path=str(self.shots / f"{self.name}-{what}.png"))

    def in_view(self, what, sel, when):
        """Whole, on the screen, and not under something else."""
        ok = self.page.evaluate("""s => { const b = document.querySelector(s).getBoundingClientRect();
            return b.bottom <= innerHeight && document.elementFromPoint(b.x + b.width / 2, b.bottom - 3)?.matches(s); }""", sel)
        check(ok, f"{self.name}: {what} is in view {when}")

    def send_in_view(self, when):
        self.in_view("Send", SEND, when)

    def done(self):
        check(not self.errors, f"{self.name}: no page errors {self.errors or ''}")
        self.ctx.close()


def leave_a_note(browser, base, name, shots, **ctx):
    p = Panel(browser, base, name, shots, **ctx)
    page = p.page
    words = f"voice check {name} {page.evaluate('Date.now() + Math.random()')}"
    p.b("record").wait_for(state="visible")
    p.send_in_view("before recording")
    p.in_view("Record", ".vn-record", "before recording")
    p.shot("1-ready-to-record")
    p.b("record").focus()
    page.keyboard.press("Enter")
    p.state("recording")
    page.evaluate("() => { window.__keys = []; }")
    page.wait_for_timeout(1300)
    for k in ("w", "ArrowUp", "f", "g", "1"):
        page.keyboard.press(k)
    check(page.evaluate("() => !!document.activeElement.closest('.vn')"), f"{name}: the keyboard stays in the recorder")
    check(page.evaluate("() => window.__keys.length") == 0, f"{name}: the viewer's shortcuts never hear a key pressed in the recorder")
    page.wait_for_timeout(1000)
    check(p.time() >= 2, f"{name}: the timer runs ({p.time()} s)")
    p.shot("2-recording")
    p.send_in_view("while recording")
    p.in_view("who can listen", ".fb-heard", "while recording")
    p.in_view("Stop", ".vn [data-vn=stop]", "while recording")
    dot = page.locator(".fb-pin")
    canvas = page.viewport_size
    page.locator("[data-tool=point]").click()  # both tools start off
    page.mouse.click(canvas["width"] * 0.3, canvas["height"] * 0.42)
    check(dot.count() == 1, f"{name}: a pin drops while recording")
    p.b("pause").click()
    p.state("paused")
    at = p.time()
    page.wait_for_timeout(1600)
    check(p.time() == at, f"{name}: paused, the timer holds at {at} s")
    p.shot("3-paused")
    p.send_in_view("while paused")
    p.b("resume").click()
    resumed = time.monotonic()
    p.state("recording")
    page.wait_for_timeout(1500)
    p.b("stop").click()
    p.state("ready")
    after = time.monotonic() - resumed
    check(page.evaluate(MICS_ON) == 0, f"{name}: the microphone is off once it stops")
    length = secs(page.locator(".vn .vn-player .vn-time").inner_text())
    check(at + 1 <= length <= at + after + 1, f"{name}: the pause isn't in the recording ({at} s, a pause, {after:.1f} s: {length} s)")
    play = page.locator(".vn .vn-play")
    play.click()
    page.wait_for_function("() => Number(document.querySelector('.vn .vn-seek').value) > 0.4", timeout=8000)
    check(play.get_attribute("aria-label") == "Pause", f"{name}: it plays back before sending")
    play.click()
    page.locator(TEXT).first.fill(words)
    p.shot("4-listen-first")
    p.send_in_view("with a recording to listen to")

    page.route("**/api/comments", lambda r: r.abort())
    page.locator(SEND).first.click()
    page.wait_for_function("() => document.querySelector('.vn-say').textContent.includes('Not sent yet')")
    check(p.b("discard").is_visible() and page.locator(TEXT).first.input_value() == words, f"{name}: a failed send keeps the recording and the text")
    p.shot("5-not-sent")
    page.unroute("**/api/comments")
    with page.expect_response(lambda r: r.request.method == "POST" and r.url.endswith("/api/comments")) as sent:
        page.locator(SEND).first.click()
    check(sent.value.status == 201, f"{name}: the retry is stored ({sent.value.status})")
    said = page.evaluate("async () => (await (await fetch('api/comments?page=desk')).json()).comments.find(c => c.body === '%s').pins[0].t" % words)
    check(said is not None and 2 <= said <= at + 1, f"{name}: the pin says when it was dropped ({said} s)")
    p.state("idle")

    p.load()
    notes = page.locator(NOTES).first
    page.wait_for_function("s => /\\(\\d+\\)/.test(document.querySelector(s).textContent)", arg=NOTES)
    if not notes.evaluate("e => e.open"):
        notes.locator("summary").click()
    mine = notes.locator("li", has_text=words)
    check(mine.locator(".vn-player").count() == 1, f"{name}: after a reload the note has a player")
    mine.scroll_into_view_if_needed()
    with page.expect_response(lambda r: r.url.endswith("/audio")) as heard:
        mine.locator(".vn-play").click()
    note_id = heard.value.url.split("/")[-2]
    check(heard.value.status in (200, 206), f"{name}: the sound comes from the Worker ({heard.value.status}, {heard.value.headers['content-type']})")
    page.wait_for_function("t => [...document.querySelectorAll('li')].some(l => l.textContent.includes(t) && Number(l.querySelector('.vn-seek').value) > 0.4)", arg=words, timeout=8000)
    mine.locator(".vn-play").click()
    page.wait_for_timeout(300)
    where = [mine.locator(".vn-seek").input_value() for _ in range(2) if not page.wait_for_timeout(400)]
    check(mine.locator(".vn-play").get_attribute("aria-label") == "Play" and where[0] == where[1] != "0", f"{name}: and pauses, part way ({where[1]} s)")
    mine.locator(".vn-seek").evaluate("e => { e.value = 2.5; e.dispatchEvent(new Event('input')); }")
    page.wait_for_timeout(500)
    at = float(mine.locator(".vn-seek").input_value())
    check(abs(at - 2.5) < 0.3, f"{name}: it can be moved along ({at} s)")
    p.shot("6-played-later")

    parts = page.evaluate("""async u => { const g = r => fetch(u, {headers: r ? {range: r} : {}, cache: 'no-store'}).then(async x => [x.status, x.headers.get('content-range'), (await x.arrayBuffer()).byteLength]);
        return [await g(), await g('bytes=0-1'), await g('bytes=99999999-')]; }""", f"api/comments/{note_id}/audio")
    size = parts[0][2]
    check(parts[0][0] == 200 and parts[1] == [206, f"bytes 0-1/{size}", 2] and parts[2][0] == 416, f"{name}: ranges from the real bucket {parts}")
    box = page.evaluate("""s => { const p = document.querySelector(s); return [p.scrollWidth - p.clientWidth, [...p.querySelectorAll('.vn [data-vn], .vn-play')].filter(b => b.offsetParent).map(b => b.getBoundingClientRect().height)]; }""", PANEL)
    check(box[0] <= 0 and min(box[1]) >= 44, f"{name}: nothing runs off the panel, and buttons are at least 44 px tall")
    p.done()
    return note_id


def send_while_recording(browser, base, shots):
    """Two takes, pins in both: only the pins of the take that is sent keep their times."""
    p = Panel(browser, base, "take", shots, viewport={"width": 1280, "height": 850})
    page = p.page
    words = f"two takes {page.evaluate('Date.now() + Math.random()')}"
    page.locator(TEXT).first.fill(words)
    p.b("record").click()
    p.state("recording")
    page.locator("[data-tool=point]").click()  # both tools start off
    page.mouse.click(400, 420)
    page.wait_for_timeout(900)
    p.b("stop").click()
    p.state("ready")
    p.b("again").click()
    p.state("recording")
    page.wait_for_timeout(900)
    page.mouse.click(500, 420)
    with page.expect_response(lambda r: r.request.method == "POST") as sent:
        page.locator(SEND).first.click()
    check(sent.value.status == 201, "Send while recording: it stops and sends, in one tap")
    pins = page.evaluate("async () => (await (await fetch('api/comments?page=desk')).json()).comments.find(c => c.body === '%s').pins" % words)
    check("t" not in pins[0] and pins[1].get("t", 0) > 0.5, f"a pin from a thrown-away take has no time ({pins[0].get('t')}, {pins[1].get('t')})")
    check(page.evaluate(MICS_ON) == 0, "Send while recording: the microphone is off")
    p.done()


def speak(browser, base, shots):
    """Talk (--say) and point: a pin at 2 s and one at 5 s."""
    p = Panel(browser, base + "#cam=1.4,1.45,1.6,0,0.76,0", "speak", shots, viewport={"width": 390, "height": 844}, device_scale_factor=2, is_mobile=True, has_touch=True)
    page = p.page
    p.b("record").click()
    p.state("recording")
    page.locator("[data-tool=point]").click()  # both tools start off
    page.wait_for_timeout(2000)
    page.mouse.click(195, 422)
    page.wait_for_timeout(3000)
    page.mouse.click(275, 265)
    page.wait_for_timeout(600)
    p.shot("recording")
    page.wait_for_timeout(2400)
    with page.expect_response(lambda r: r.request.method == "POST") as sent:
        page.locator(SEND).first.click()
    check(sent.value.status == 201, "speech: sent")
    # from the list: reading the body of a multipart POST's own response hangs Playwright
    note = page.evaluate("async () => (await (await fetch('api/comments?page=desk')).json()).comments[0]")
    check([x["id"] for x in note["pins"]] == ["desk", "monitor"], f"speech: a pin on the desk, then one on the monitor {note['pins']}")
    p.done()
    return note["id"]


def when_it_goes_wrong(browser, base, shots):
    size = {"viewport": {"width": 390, "height": 844}}
    p = Panel(browser, base, "refused", shots, mic=False, **size)
    p.b("record").click()
    p.page.wait_for_function("() => document.querySelector('.vn-say').textContent.includes('blocked')")
    check(p.b("record").is_visible(), "microphone refused: it says so, and Record is still there")
    p.shot("microphone")
    p.done()

    p = Panel(browser, base, "unsupported", shots, init="delete window.MediaRecorder;", **size)
    check(not p.b("record").is_visible() and "can’t record" in p.says(), "a browser that can't record: it says so, and text still works")
    p.done()

    p = Panel(browser, base, "limit", shots, limits={"max_seconds": 2, "max_bytes": 10_000_000}, **size)
    p.b("record").click()
    p.state("ready")
    check("longest" in p.says() and p.page.evaluate(MICS_ON) == 0, f"time limit: it stops by itself ({p.says()})")
    p.b("discard").click()
    p.state("idle")
    check(p.page.locator(".vn .vn-player").count() == 0, "discard: the recording is gone")
    p.done()

    p = Panel(browser, base, "size", shots, limits={"max_seconds": 300, "max_bytes": 110_000}, **size)
    p.b("record").click()
    p.state("ready")
    check("largest" in p.says(), "size limit: it stops by itself")
    p.done()

    p = Panel(browser, base, "hidden", shots, **size)
    p.b("record").click()
    p.state("recording")
    p.page.wait_for_timeout(900)
    p.page.evaluate("() => { Object.defineProperty(document, 'hidden', {value: true, configurable: true}); document.dispatchEvent(new Event('visibilitychange')); }")
    p.state("paused")
    check("hidden" in p.says(), "page hidden: recording pauses and says why")
    p.page.keyboard.press("Escape")
    p.page.locator(".vn[data-state=ready]").wait_for(state="attached", timeout=10_000)
    check(not p.page.locator(PANEL).first.is_visible() and p.page.evaluate(MICS_ON) == 0, "panel closed while recording: the microphone goes off")
    p.page.locator(OPEN).first.click()
    check(p.b("discard").is_visible(), "opened again: the recording is still there")
    p.b("again").click()
    p.state("recording")
    p.page.evaluate("() => window.__mics.at(-1).dispatchEvent(new Event('ended'))")
    p.page.wait_for_timeout(700)
    p.b("stop").click()
    p.state("ready")
    check(p.page.evaluate(MICS_ON) == 0, "record again: replaces the first, microphone off after")
    p.done()


def main():
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("url")
    ap.add_argument("--shots", type=Path)
    ap.add_argument("--say", type=Path, help="a WAV of someone talking, for the fake microphone")
    ap.add_argument("--webm", action="store_true", help="as a browser that can't make MP4 (Firefox, Chrome without AAC)")
    a = ap.parse_args()
    if urlsplit(a.url).hostname not in ("localhost", "127.0.0.1"):
        sys.exit("this leaves notes: run it on a local `wrangler dev`, never on a live site")
    if a.shots:
        a.shots.mkdir(parents=True, exist_ok=True)
    init = "const can = MediaRecorder.isTypeSupported; MediaRecorder.isTypeSupported = t => !t.includes('mp4') && can.call(MediaRecorder, t);" if a.webm else ""
    with sync_playwright() as pw:
        # the full Chromium: the headless shell Playwright picks by default has no microphone at all
        voice = [f"--use-file-for-fake-audio-capture={a.say.resolve()}%noloop"] if a.say else []
        browser = pw.chromium.launch(channel="chromium", args=[*voice, "--use-fake-device-for-media-stream", "--autoplay-policy=no-user-gesture-required", "--use-angle=swiftshader", "--enable-unsafe-swiftshader"])
        if a.say:
            print("say:", speak(browser, a.url, a.shots))
            browser.close()
            sys.exit(bool(failures))
        ids = [leave_a_note(browser, a.url, "desktop", a.shots, init=init, viewport={"width": 1280, "height": 850}),
               leave_a_note(browser, a.url, "phone", a.shots, init=init, **pw.devices["iPhone 13"])]
        send_while_recording(browser, a.url, a.shots)
        when_it_goes_wrong(browser, a.url, a.shots)
        browser.close()
    print("notes left:", *ids)
    print(f"{len(failures)} failed" if failures else "all good")
    sys.exit(bool(failures))


if __name__ == "__main__":
    main()
