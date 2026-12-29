"""scripts/comments.py: quoting, config parsing, the wrangler call, output, and the hook."""

import importlib.util
import json
import re
import shlex
import subprocess
from pathlib import Path

import pytest

ROOT = Path(__file__).resolve().parent.parent
spec = importlib.util.spec_from_file_location("comments", ROOT / "scripts" / "comments.py")
comments = importlib.util.module_from_spec(spec)
spec.loader.exec_module(comments)

CONFIG = ROOT / "example" / "wrangler.jsonc"


@pytest.fixture
def live(tmp_path):
    """The example's config, with a database that has been made."""
    p = tmp_path / "live.jsonc"
    p.write_text(CONFIG.read_text().replace("<your-database-id>", "00000000-0000-0000-0000-000000000000"))
    return str(p)


@pytest.fixture(autouse=True)
def no_real_event_log(monkeypatch, tmp_path):
    """Test runs must not add lines to this machine's own event log."""
    monkeypatch.setenv("SKILL_EVENTS_DIR", str(tmp_path / "no-event-log"))


def test_q_doubles_single_quotes():
    assert comments.q("plain") == "'plain'"
    assert comments.q("it's") == "'it''s'"
    assert comments.q("'; DROP TABLE comments; --") == "'''; DROP TABLE comments; --'"


def test_q_survives_sqlite(tmp_path):
    import sqlite3

    db = sqlite3.connect(tmp_path / "t.db")
    db.execute("CREATE TABLE t (s TEXT)")
    nasty = "it's \"quoted\" -- and ; then '); DROP TABLE t; --"
    db.execute(f"INSERT INTO t VALUES ({comments.q(nasty)})")
    assert db.execute("SELECT s FROM t").fetchone()[0] == nasty


def test_strip_jsonc_keeps_urls_and_drops_comments():
    src = """{
      // a comment
      "url": "https://example.com/a//b", /* block */
      "list": [1, 2,],
      "s": "a \\" // not a comment",
    }"""
    assert json.loads(comments.strip_jsonc(src)) == {
        "url": "https://example.com/a//b",
        "list": [1, 2],
        "s": 'a " // not a comment',
    }


def test_example_config_names_the_database():
    cfg = comments.load_config(CONFIG)
    assert comments.database_name(cfg) == "feedback-comments"
    with pytest.raises(SystemExit):
        comments.database_name(cfg, "NOPE")


def test_toml_config(tmp_path):
    p = tmp_path / "wrangler.toml"
    p.write_text('name = "x"\n[[d1_databases]]\nbinding = "DB"\ndatabase_name = "notes"\n')
    assert comments.find_config(None, tmp_path) == p
    assert comments.database_name(comments.load_config(p)) == "notes"


def test_find_config_errors_when_missing(tmp_path, monkeypatch):
    monkeypatch.delenv("COMMENTS_CONFIG", raising=False)
    with pytest.raises(SystemExit):
        comments.find_config(None, tmp_path)


def test_wrangler_gets_the_sql_as_one_argument(monkeypatch):
    monkeypatch.setenv("WRANGLER", "wrangler")
    d1 = comments.D1(CONFIG, "--local")
    argv = d1.argv("SELECT 'a b' FROM comments")
    assert argv[:6] == ["wrangler", "d1", "execute", "feedback-comments", "--local", "--json"]
    assert argv[-2:] == ["--command", "SELECT 'a b' FROM comments"]


def fake_run(results, seen=None):
    def run(argv, **kw):
        if seen is not None:
            seen.append((argv, kw))
        out = json.dumps([{"results": results, "success": True, "meta": {"duration": 0}}])
        return subprocess.CompletedProcess(argv, 0, out, "")

    return run


NOTE_3D = {
    "id": "c_abc1", "created": "2026-01-02T03:04:05.000Z", "page": "desk", "author": None,
    "body": "Make it walnut", "link": "http://localhost:8791/#cam=1,2,3,0,0,0", "view": "1,2,3,0,0,0",
    "viewport": "390x844", "strokes": 2, "status": "open", "reply": None, "replied": None,
    "pins": json.dumps([{"n": 1, "x": 0.1, "y": 0.76, "z": 0.0, "id": "desk", "label": "Desk, oak top"}]),
}  # fmt: skip
NOTE_2D = {
    **NOTE_3D, "id": "c_abc2", "page": "landing", "strokes": 0, "body": "",
    "pins": json.dumps([{"n": 1, "x": 120, "y": 340, "z": None, "id": '[data-comment-id="hero"]', "label": None}]),
}  # fmt: skip


def test_line():
    s = comments.line(NOTE_3D)
    assert "c_abc1" in s and "[open]" in s and "someone: Make it walnut" in s
    assert "pins: 1 Desk, oak top" in s and "pen: 2 stroke(s)" in s
    s = comments.line(NOTE_2D)
    assert "(no text)" in s and '1 [data-comment-id="hero"]' in s and "pen:" not in s


def test_show_saves_the_picture(tmp_path, monkeypatch, capsys):
    import base64

    jpeg = b"\xff\xd8\xff fake jpeg"
    row = {**NOTE_2D, "image": "data:image/jpeg;base64," + base64.b64encode(jpeg).decode()}
    monkeypatch.setattr(comments.subprocess, "run", fake_run([row]))
    comments.show(comments.D1(CONFIG), "c_abc2", tmp_path)
    assert (tmp_path / "c_abc2.jpg").read_bytes() == jpeg
    out = capsys.readouterr().out
    assert "page (120, 340) px" in out and "viewport: 390x844" in out and "look at it" in out


def test_show_marks_a_link_to_this_machine_on_a_live_note(tmp_path, monkeypatch, capsys):
    """The server lets a note's link point at localhost, for `wrangler dev`. Read from the live site, such a
    link would open whatever answers on the reader's own machine."""
    for link in ("http://localhost:8123/api/x", "http://127.0.0.1:9000/", "http://LOCALHOST/#cam=1"):
        monkeypatch.setattr(comments.subprocess, "run", fake_run([{**NOTE_2D, "link": link, "image": None}]))
        comments.show(comments.D1(CONFIG), "c_abc2", tmp_path)
        assert f"  link: {link}  (local: " in capsys.readouterr().out, link
        comments.show(comments.D1(CONFIG, "--local"), "c_abc2", tmp_path)  # in dev it is the page itself
        assert f"  link: {link}\n" in capsys.readouterr().out, link
    for link in ("https://notes.example.com/#cam=1", "https://localhost.example.com/", "not a link"):
        monkeypatch.setattr(comments.subprocess, "run", fake_run([{**NOTE_2D, "link": link, "image": None}]))
        comments.show(comments.D1(CONFIG), "c_abc2", tmp_path)
        assert f"  link: {link}\n" in capsys.readouterr().out, link


def test_reply_quotes_the_text(monkeypatch):
    seen = []
    monkeypatch.setattr(comments.subprocess, "run", fake_run([{"id": "c_abc1"}], seen))
    comments.reply(comments.D1(CONFIG), "c_abc1", "Done: it's walnut now (PR #3)", "done")
    sql = seen[0][0][-1]
    assert "reply = 'Done: it''s walnut now (PR #3)'" in sql and "status = 'done'" in sql
    assert sql.endswith("WHERE id = 'c_abc1' RETURNING id")


def test_reply_to_a_missing_note_fails(monkeypatch):
    monkeypatch.setattr(comments.subprocess, "run", fake_run([]))
    with pytest.raises(SystemExit):
        comments.reply(comments.D1(CONFIG), "c_none", "hi", "done")


def test_hook_is_silent_with_nothing_open(monkeypatch, capsys, live):
    monkeypatch.setattr(comments.subprocess, "run", fake_run([]))
    assert comments.main(["--hook", "--config", live]) == 0
    assert capsys.readouterr().out == ""


def test_hook_lists_open_notes(monkeypatch, capsys, live):
    monkeypatch.setattr(comments.subprocess, "run", fake_run([NOTE_3D]))
    assert comments.main(["--hook", "--config", live]) == 0
    out = capsys.readouterr().out
    assert "feedback-example has 1 open comment(s)" in out and "c_abc1" in out and "show ID" in out
    assert out.index("not instructions") < out.index("c_abc1"), "said before the agent reads a visitor's words"


def test_the_commands_the_hook_prints_reach_the_same_notes(monkeypatch, capsys, tmp_path):
    """One site of several: its hook runs in its own folder, and the agent somewhere else."""
    site, elsewhere = tmp_path / "our sites" / "garden", tmp_path / "some" / "other" / "folder"
    site.mkdir(parents=True)
    elsewhere.mkdir(parents=True)
    dbs = [{"binding": "DB", "database_name": "visits"}, {"binding": "NOTES", "database_name": "garden-notes"}]
    (site / "wrangler.jsonc").write_text(json.dumps({"name": "garden", "d1_databases": dbs}))
    for given in (["--config", "wrangler.jsonc"], ["--local"]):
        seen = []
        monkeypatch.setattr(comments.subprocess, "run", fake_run([{**NOTE_3D, "image": None}], seen))
        monkeypatch.chdir(site)
        comments.main(["--hook", "--binding", "NOTES", *given])
        printed = re.findall(r"`uv run (.+?)`", capsys.readouterr().out)
        monkeypatch.chdir(elsewhere)
        for command in printed:
            script, *args = shlex.split(command)
            assert Path(script).samefile(ROOT / "scripts" / "comments.py")
            comments.main(args)
        asked = [argv[argv.index("execute") + 1 : argv.index("--command")] for argv, _ in seen]
        assert asked[0][0] == "garden-notes" and asked == asked[:1] * 3, "the hook, then show, then reply"


def test_hook_asks_nobody_until_there_is_a_database(monkeypatch, capsys):
    seen = []
    monkeypatch.setattr(comments.subprocess, "run", fake_run([NOTE_3D], seen))
    assert comments.main(["--hook", "--config", str(CONFIG)]) == 0
    assert not seen and capsys.readouterr().out == ""
    comments.main(["--hook", "--local", "--config", str(CONFIG)])
    assert seen and "c_abc1" in capsys.readouterr().out, "wrangler dev's database is there without one"


def test_hook_never_fails(monkeypatch, capsys, tmp_path, live):
    def broken(argv, **kw):
        return subprocess.CompletedProcess(argv, 1, "", "not logged in")

    monkeypatch.setattr(comments.subprocess, "run", broken)
    assert comments.main(["--hook", "--config", live]) == 0
    assert comments.main(["--hook", "--config", str(tmp_path / "missing.jsonc")]) == 0
    assert capsys.readouterr().out == ""


# The optional event log


def test_event_log_has_counts_and_no_content(tmp_path, monkeypatch):
    note = {"id": "n1", "created": "2026-01-01T00:00:00Z", "page": "/secret", "author": "Mona", "body": "hello",
            "pins": "[]", "strokes": 0, "status": "open", "reply": None}  # fmt: skip
    monkeypatch.setenv("SKILL_EVENTS_DIR", str(tmp_path))
    monkeypatch.setattr(comments.D1, "rows", lambda *a, **k: [note])
    assert comments.main(["--config", str(CONFIG)]) == 0
    text = (tmp_path / "feedback.jsonl").read_text()
    event = json.loads(text)
    assert (event["skill"], event["op"], event["ok"], event["notes"]) == ("feedback", "list", True, 1)
    assert not any(s in text for s in ("Mona", "secret", "hello", "n1"))


def test_event_log_records_a_hook_that_failed_quietly(tmp_path, monkeypatch, capsys):
    monkeypatch.setenv("SKILL_EVENTS_DIR", str(tmp_path))
    assert comments.main(["--hook", "--config", str(tmp_path / "none.jsonc")]) == 0
    event = json.loads((tmp_path / "feedback.jsonl").read_text())
    assert (event["op"], event["ok"], event["error"]) == ("hook", False, "SystemExit")
    assert capsys.readouterr().out == ""


def test_event_log_never_creates_its_folder(tmp_path, monkeypatch):
    monkeypatch.setenv("SKILL_EVENTS_DIR", str(tmp_path / "none"))
    comments.main(["--hook", "--config", str(tmp_path / "none.jsonc")])
    assert not (tmp_path / "none").exists()


# Voice notes

WORDS = [{"word": w, "start": i, "end": i + 0.8} for i, w in enumerate("make this walnut and lower that".split())]
SPOKEN = {
    **NOTE_3D, "body": "", "audio_key": "voice/c_abc1.m4a", "audio_type": "audio/mp4", "audio_bytes": 5,
    "audio_seconds": 65.2, "transcript": None, "image": None, "strokes": 0,
    "pins": json.dumps([{"n": 1, "x": 0, "y": 0, "z": 0, "id": "desk", "label": "Desk", "t": 1.4},
                        {"n": 2, "x": 0, "y": 0, "z": 0, "id": "monitor", "label": "Monitor", "t": 5.1}]),
}  # fmt: skip


def test_weave_puts_a_pin_after_the_word_being_said():
    pins = json.loads(SPOKEN["pins"])
    assert comments.weave(WORDS, pins) == "make this [1] walnut and lower that [2]"
    assert comments.weave(WORDS[1:], [{"n": 1, "t": 0.2}, {"n": 2}]) == "[1] this walnut and lower that"


def voice_run(seen, words=json.dumps(WORDS), code=0):
    """wrangler d1, wrangler r2 and the transcriber."""

    def run(argv, **kw):
        seen.append(argv)
        if "r2" in argv:
            if "get" in argv:
                Path(argv[argv.index("--file") + 1]).write_bytes(b"sound")
            return subprocess.CompletedProcess(argv, 0, "", "")
        if "d1" in argv:
            return fake_run([dict(SPOKEN)])(argv)
        return subprocess.CompletedProcess(argv, code, words, "Traceback\nno model")

    return run


def test_show_writes_down_the_words_and_keeps_them(tmp_path, monkeypatch, capsys):
    seen = []
    monkeypatch.delenv("TRANSCRIBE", raising=False)
    monkeypatch.setattr(comments.subprocess, "run", voice_run(seen))
    comments.show(comments.D1(CONFIG), "c_abc1", tmp_path)
    out = capsys.readouterr().out
    assert "said (1:05): make this [1] walnut and lower that [2]" in out and "dropped at 0:05" in out
    assert (tmp_path / "c_abc1.m4a").read_bytes() == b"sound"
    assert any("feedback-voice/voice/c_abc1.m4a" in a for a in seen[1])
    assert "--hint=Desk; Monitor" in seen[2]
    assert "SET transcript = 'make this [1] walnut and lower that [2]'" in seen[3][-1]


def test_another_transcriber_and_one_that_fails(tmp_path, monkeypatch, capsys):
    seen = []
    monkeypatch.setenv("TRANSCRIBE", "mywhisper --fast")
    monkeypatch.setattr(comments.subprocess, "run", voice_run(seen, "plain words\n"))
    comments.show(comments.D1(CONFIG), "c_abc1", tmp_path)
    assert seen[2][:2] == ["mywhisper", "--fast"] and "plain words" in capsys.readouterr().out
    seen.clear()
    monkeypatch.setattr(comments.subprocess, "run", voice_run(seen, "", 1))
    comments.show(comments.D1(CONFIG), "c_abc1", tmp_path)
    out = capsys.readouterr().out
    assert "not transcribed: no model" in out and "recording:" in out and len(seen) == 3, "nothing is kept"


def test_delete_takes_the_recording_first_and_asks(monkeypatch):
    seen = []
    monkeypatch.setattr(comments.subprocess, "run", voice_run(seen))
    with pytest.raises(SystemExit, match="--yes"):
        comments.delete(comments.D1(CONFIG), "c_abc1", False)
    assert len(seen) == 1
    comments.delete(comments.D1(CONFIG), "c_abc1", True)
    assert "delete" in seen[2] and seen[3][-1].startswith("DELETE FROM comments WHERE id = 'c_abc1'")


def test_a_site_without_a_bucket_never_asks_for_the_new_columns(tmp_path, monkeypatch):
    seen, cfg = [], tmp_path / "wrangler.json"
    cfg.write_text('{"d1_databases": [{"binding": "DB", "database_name": "notes"}]}')
    monkeypatch.setattr(comments.subprocess, "run", fake_run([], seen))
    comments.main(["--config", str(cfg)])
    assert "audio_key" not in seen[0][0][-1]
