# /// script
# requires-python = ">=3.11,<3.14"
# dependencies = ["faster-whisper==1.2.1", "av>=15,<18"]  # 1.2.1 breaks on newer av
# ///
"""The words in a recording, with the second each was said, as JSON on stdout:
[{"word": "walnut", "start": 1.2, "end": 1.6}, ...]

    uv run scripts/transcribe.py note.m4a [--hint "Desk, oak top; Monitor"]

Whisper, on this machine: no account, no key, and the recording goes nowhere. Runs on a Mac, Linux or
Windows CPU, and reads m4a, webm and ogg without ffmpeg. The model downloads on first use; pick
another with $WHISPER_MODEL (tiny, base, small, medium, large-v3-turbo). --hint is names it should
expect to hear. comments.py runs this for you; set $TRANSCRIBE to use something else instead.
"""

import argparse
import json
import os

from faster_whisper import WhisperModel

ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
ap.add_argument("file")
ap.add_argument("--hint", default="")
a = ap.parse_args()

model = WhisperModel(os.environ.get("WHISPER_MODEL", "small"), device="cpu", compute_type="int8")
# vad_filter: without it, Whisper makes up words for silence.
segments, _ = model.transcribe(a.file, word_timestamps=True, vad_filter=True, hotwords=a.hint or None)
print(json.dumps([
    {"word": w.word.strip(), "start": round(float(w.start), 2), "end": round(float(w.end), 2)}
    for s in segments for w in s.words or []
]))  # fmt: skip
