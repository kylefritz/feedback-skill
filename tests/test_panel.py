"""comments.js in a real browser: tests/panel.html does what a person does and posts what happened.

    uv run --with pytest pytest -q tests/test_panel.py

Every case runs twice, in a desktop's window and in one the size of a phone's.
It needs Chrome or Chromium, and runs it without a window: $CHROME, one on PATH (GitHub's runners have
it), Playwright's, or the Mac app. Where there is none these are skipped, except in CI.
"""

import json
import os
import queue
import re
import shutil
import subprocess
import threading
from http.server import SimpleHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path

import pytest

ROOT = Path(__file__).resolve().parent.parent
PAGE = ROOT / "tests" / "panel.html"
CASES = re.findall(r"^test\('(.+?)',", PAGE.read_text(), re.M)


def browser() -> str | None:
    on_path = [shutil.which(n) for n in ("google-chrome", "chromium", "chromium-browser", "chrome")]
    playwright = [Path.home() / "Library/Caches/ms-playwright", Path.home() / ".cache/ms-playwright"]
    shells = sorted((str(p) for d in playwright for p in d.glob("chromium_headless_shell-*/*/*headless*shell")), reverse=True)
    mac = "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome"
    return next((p for p in [os.environ.get("CHROME"), *on_path, *shells, mac] if p and Path(p).exists()), None)


@pytest.fixture(scope="module", params=["desktop", "phone"])
def results(request, tmp_path_factory):
    exe = browser()
    if not exe:
        (pytest.fail if os.environ.get("CI") else pytest.skip)("no Chrome or Chromium here")
    got: queue.Queue = queue.Queue()

    class Site(SimpleHTTPRequestHandler):
        def translate_path(self, path):
            name = path.split("?")[0].lstrip("/")
            return str(PAGE if name == PAGE.name else ROOT / "example/public" / name)

        def do_GET(self):
            if self.path != "/phone":  # Chrome's own window can't be made this narrow everywhere, a frame can
                return super().do_GET()
            self.send_response(200)
            self.send_header("content-type", "text/html")
            self.end_headers()
            self.wfile.write(f'<iframe src="{PAGE.name}" style="border: 0; width: 390px; height: 760px">'.encode())

        def do_POST(self):
            got.put(json.loads(self.rfile.read(int(self.headers["content-length"]))))
            self.send_response(204)
            self.end_headers()

        def log_message(self, *a):
            pass

    start = "phone" if request.param == "phone" else PAGE.name
    site = ThreadingHTTPServer(("127.0.0.1", 0), Site)
    threading.Thread(target=site.serve_forever, daemon=True).start()
    chrome = subprocess.Popen(
        [exe, "--headless", "--no-sandbox", "--disable-gpu", "--no-first-run", "--window-size=1200,800",
         f"--user-data-dir={tmp_path_factory.mktemp('chrome')}", f"http://127.0.0.1:{site.server_port}/{start}"],
        stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL,
    )  # fmt: skip
    try:
        page = got.get(timeout=60)
        assert (page["width"] <= 700) == (request.param == "phone"), "the panel is a sheet on a phone, a sidebar elsewhere"
        yield page["results"]
    finally:
        chrome.terminate()
        chrome.wait(timeout=10)
        site.shutdown()


def test_every_case_ran_without_a_page_error(results):
    assert CASES and set(CASES) == set(results), results


@pytest.mark.parametrize("case", CASES)
def test_panel(results, case):
    assert results[case] == "ok"
