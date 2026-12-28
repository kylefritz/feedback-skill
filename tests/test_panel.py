"""comments.js in a real browser: tests/panel.html does what a person does and posts what happened.

    uv run --with pytest pytest -q tests/test_panel.py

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


@pytest.fixture(scope="module")
def results(tmp_path_factory):
    exe = browser()
    if not exe:
        (pytest.fail if os.environ.get("CI") else pytest.skip)("no Chrome or Chromium here")
    got: queue.Queue = queue.Queue()

    class Site(SimpleHTTPRequestHandler):
        def translate_path(self, path):
            name = path.split("?")[0].lstrip("/")
            return str(PAGE if name == PAGE.name else ROOT / "example/public" / name)

        def do_POST(self):
            got.put(json.loads(self.rfile.read(int(self.headers["content-length"]))))
            self.send_response(204)
            self.end_headers()

        def log_message(self, *a):
            pass

    site = ThreadingHTTPServer(("127.0.0.1", 0), Site)
    threading.Thread(target=site.serve_forever, daemon=True).start()
    chrome = subprocess.Popen(
        [exe, "--headless", "--no-sandbox", "--disable-gpu", "--no-first-run", "--window-size=1200,800",
         f"--user-data-dir={tmp_path_factory.mktemp('chrome')}", f"http://127.0.0.1:{site.server_port}/{PAGE.name}"],
        stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL,
    )  # fmt: skip
    try:
        yield got.get(timeout=60)
    finally:
        chrome.terminate()
        chrome.wait(timeout=10)
        site.shutdown()


def test_every_case_ran_without_a_page_error(results):
    assert CASES and set(CASES) == set(results), results


@pytest.mark.parametrize("case", CASES)
def test_panel(results, case):
    assert results[case] == "ok"
