import hashlib
import json
from contextlib import closing
import sqlite3
import tempfile
import unittest
from pathlib import Path

from native_store import catalog, read_native_thread
from observer import Inspector


class ObserverTests(unittest.TestCase):
    def test_selected_sqlite_readonly_and_paging(self):
        with tempfile.TemporaryDirectory() as root:
            h = Path(root)
            roll = h / "rollout.jsonl"
            roll.write_text(
                json.dumps(
                    {
                        "type": "session_meta",
                        "payload": {"id": "a", "base_instructions": {"text": "SYSTEM"}},
                    }
                )
                + "\n"
            )
            with closing(sqlite3.connect(h / "state_5.sqlite")) as c, c:
                c.executescript(
                    "CREATE TABLE threads(id TEXT,rollout_path TEXT,cwd TEXT,updated_at INTEGER,history_mode TEXT);CREATE TABLE thread_dynamic_tools(thread_id TEXT,position INTEGER,name TEXT,description TEXT,input_schema TEXT);"
                )
                c.execute(
                    "INSERT INTO threads VALUES(?,?,?,?,?)",
                    ("a", str(roll), root, 1, "paginated"),
                )
            with closing(sqlite3.connect(h / "thread_history_1.sqlite")) as c, c:
                c.executescript(
                    "CREATE TABLE thread_items(thread_id TEXT,turn_id TEXT,item_id TEXT,rollout_ordinal INTEGER,created_at_ms INTEGER,item_type TEXT,item_json TEXT);CREATE TABLE thread_turns(thread_id TEXT,turn_id TEXT,status TEXT,started_at INTEGER,completed_at INTEGER,duration_ms INTEGER,rollout_ordinal INTEGER);"
                )
                for i, (tid, typ, text) in enumerate(
                    [
                        ("a", "userMessage", "hi"),
                        ("a", "reasoning", "SECRET"),
                        ("b", "userMessage", "OTHER"),
                        ("a", "agentMessage", "hello"),
                    ]
                ):
                    c.execute(
                        "INSERT INTO thread_items VALUES(?,?,?,?,?,?,?)",
                        (
                            tid,
                            "turn",
                            str(i),
                            i,
                            1,
                            typ,
                            json.dumps({"type": typ, "text": text}),
                        ),
                    )
            files = list(h.iterdir())
            before = {p: hashlib.sha256(p.read_bytes()).hexdigest() for p in files}
            recent = Inspector(h, [], None).thread("a", None, 1)
            self.assertEqual(recent["page"]["offset"], 1)
            self.assertEqual(recent["records"][0]["payload"]["text"], "hello")
            d = read_native_thread(h, "a", limit=1)
            self.assertEqual(d["page"]["total"], 2)
            self.assertEqual(d["page"]["nextOffset"], 1)
            self.assertNotIn("SECRET", json.dumps(d))
            self.assertNotIn("OTHER", json.dumps(d))
            self.assertEqual(d["header"]["base_instructions"]["text"], "SYSTEM")
            self.assertFalse(catalog(h)["bodyRead"])
            self.assertEqual(
                before, {p: hashlib.sha256(p.read_bytes()).hexdigest() for p in files}
            )

    def test_path_boundary(self):
        with tempfile.TemporaryDirectory() as root:
            p = Path(root)
            (p / "auth.json").write_text("{}")
            i = Inspector(p, [], None)
            with self.assertRaises(ValueError):
                i.load(p / "auth.json")
            with self.assertRaises(ValueError):
                i.load(Path(__file__).resolve())
