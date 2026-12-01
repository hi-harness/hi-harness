import json
from contextlib import closing
import sqlite3
import tempfile
import unittest
from pathlib import Path

from hh_store import discover_store


class StoreTests(unittest.TestCase):
    def test_metadata_is_scoped_and_excludes_secrets_and_messages(self):
        with tempfile.TemporaryDirectory() as root:
            path = Path(root) / "db" / "pa.sqlite"
            path.parent.mkdir()
            with closing(sqlite3.connect(path)) as db, db:
                db.executescript(
                    "CREATE TABLE records(tenant,account,agent,collection,id,value); CREATE TABLE accounts(tenant_id,account_id,password_hash);"
                )
                db.execute(
                    "INSERT INTO accounts VALUES(?,?,?)",
                    ("tenant", "one", "NEVER_PASSWORD"),
                )
                for owner in ["one", "two"]:
                    state = {
                        "conversations": [
                            {
                                "conversationId": "same-id",
                                "title": owner,
                                "purpose": "goal" if owner == "two" else "main",
                            }
                        ],
                        "messages": [{"text": "NEVER_MESSAGE"}],
                    }
                    db.execute(
                        "INSERT INTO records VALUES(?,?,?,?,?,?)",
                        (
                            "tenant",
                            owner,
                            "default",
                            "conversation_state_v1",
                            "main",
                            json.dumps(state),
                        ),
                    )
                    if owner == "one":
                        db.execute(
                            "INSERT INTO records VALUES(?,?,?,?,?,?)",
                            (
                                "tenant",
                                owner,
                                "default",
                                "conversation-control",
                                "main",
                                "{}",
                            ),
                        )
                        view = {**state["conversations"][0], "title": "Updated main"}
                        db.execute(
                            "INSERT INTO records VALUES(?,?,?,?,?,?)",
                            (
                                "tenant",
                                owner,
                                "default",
                                "conversation-views",
                                "same-id",
                                json.dumps(view),
                            ),
                        )
                    sessions = [
                        {
                            "sessionId": owner,
                            "nativeSessionId": "native-" + owner,
                            "kind": "codex",
                            "token": "NEVER_TOKEN",
                        }
                    ]
                    db.execute(
                        "INSERT INTO records VALUES(?,?,?,?,?,?)",
                        (
                            "tenant",
                            owner,
                            "default",
                            "conversation-runtime-sessions",
                            "same-id",
                            json.dumps(sessions),
                        ),
                    )
                run = {
                    "run": {
                        "conversationId": "same-id",
                        "trigger": {"text": "NEVER_TRIGGER"},
                    },
                    "session": {"nativeSessionId": "older", "kind": "codex"},
                }
                db.execute(
                    "INSERT INTO records VALUES(?,?,?,?,?,?)",
                    (
                        "tenant",
                        "one",
                        "default",
                        "conversation-run-details",
                        "run",
                        json.dumps(run),
                    ),
                )
            before = path.read_bytes()
            result = discover_store(root)
            self.assertTrue(result["available"])
            self.assertFalse(result["authenticated"])
            self.assertNotIn("NEVER_", json.dumps(result))
            self.assertEqual(
                [x["accountId"] for x in result["accounts"]], ["one", "two"]
            )
            [one], [two] = [x["agents"][0]["conversations"] for x in result["accounts"]]
            self.assertEqual([one["title"], two["title"]], ["Updated main", "two"])
            self.assertEqual(
                [x["nativeSessionId"] for x in one["nativeSessions"]],
                ["native-one", "older"],
            )
            self.assertEqual(
                [x["nativeSessionId"] for x in two["nativeSessions"]], ["native-two"]
            )
            self.assertEqual(before, path.read_bytes())

    def test_exclusive_lock_is_explicit_not_empty_success(self):
        with tempfile.TemporaryDirectory() as root:
            path = Path(root) / "db" / "pa.sqlite"
            path.parent.mkdir()
            db = sqlite3.connect(path)
            try:
                db.execute(
                    "CREATE TABLE records(tenant,account,agent,collection,id,value)"
                )
                db.execute("BEGIN EXCLUSIVE")
                result = discover_store(root)
                self.assertFalse(result["available"])
                self.assertTrue(result["warnings"])
                self.assertEqual(result["accounts"], [])
            finally:
                db.close()

    def test_missing_database_is_not_created(self):
        with tempfile.TemporaryDirectory() as root:
            self.assertFalse(discover_store(root)["available"])
            self.assertFalse((Path(root) / "db").exists())


if __name__ == "__main__":
    unittest.main()
