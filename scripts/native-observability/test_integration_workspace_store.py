import json
from contextlib import closing
import sqlite3
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

from workspace_store import discover_workspace_store


class WorkspaceTests(unittest.TestCase):
    def test_exact_directory_boundaries_and_no_body(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            home = root / "home"
            (home / ".codex").mkdir(parents=True)
            cwd = root / "hh"
            cwd.mkdir()
            data = cwd / "data"
            goals = data / "goals"
            (goals / "g").mkdir(parents=True)
            (goals / "g" / "goal.md").write_text("# Goal title\nNEVER_GOAL_BODY")
            (cwd / "hh.json").write_text(
                json.dumps(
                    {
                        "agent": {"config": {"workspaceRoot": "workspaces"}},
                        "runtimeConfigPath": "profiles.json",
                    }
                )
            )
            shared = cwd / "old-shared"
            (cwd / "profiles.json").write_text(
                json.dumps({"profiles": [{"kind": "codex", "cwd": str(shared)}]})
            )
            paths = [
                cwd / "workspaces" / "hash" / "main",
                goals / "g",
                shared,
                cwd / "workspaces-other" / "hash" / "main",
                cwd / "workspaces" / "hash" / "main" / "nested",
                shared / "nested",
            ]
            with closing(sqlite3.connect(home / ".codex/state_5.sqlite")) as db, db:
                db.execute(
                    "CREATE TABLE threads(id,cwd,title,created_at,updated_at,first_user_message)"
                )
                for n, path in enumerate(paths):
                    db.execute(
                        "INSERT INTO threads VALUES(?,?,?,?,?,?)",
                        (str(n), str(path), "metadata", n, n, "NEVER_BODY"),
                    )
            with patch("workspace_store.Path.home", return_value=home):
                result = discover_workspace_store(
                    {"worktree": str(cwd), "dataRoot": str(data)}
                )
            self.assertTrue(result["available"])
            self.assertFalse(result["authoritative"])
            convs = [
                c for a in result["accounts"][0]["agents"] for c in a["conversations"]
            ]
            self.assertEqual({x["purpose"] for x in convs}, {"main", "goal", "unknown"})
            self.assertEqual(
                {s["nativeSessionId"] for c in convs for s in c["nativeSessions"]},
                {"0", "1", "2"},
            )
            self.assertNotIn("NEVER_", json.dumps(result))
            self.assertEqual(
                next(c["title"] for c in convs if c["purpose"] == "goal"), "Goal title"
            )


class SeparateConfigTests(unittest.TestCase):
    def test_config_next_to_explicit_data_root_requires_matching_storage(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            profile = root / "profile"
            data = profile / "data"
            data.mkdir(parents=True)
            native = profile / "codex"
            native.mkdir()
            config = {
                "storage": {"dataRoot": "data"},
                "agent": {"config": {"workspaceRoot": "workspaces"}},
                "runtimeConfigPath": "profiles.json",
            }
            (profile / "hh.json").write_text(json.dumps(config))
            (profile / "profiles.json").write_text(
                json.dumps({"profiles": [{"kind": "codex", "codexHome": "codex"}]})
            )
            with closing(sqlite3.connect(native / "state_5.sqlite")) as db, db:
                db.execute("CREATE TABLE threads(id,cwd,title,created_at,updated_at)")
                db.execute(
                    "INSERT INTO threads VALUES(?,?,?,?,?)",
                    (
                        "owned",
                        str(profile / "workspaces" / "hash" / "main"),
                        "metadata",
                        1,
                        1,
                    ),
                )
            with patch("workspace_store.Path.home", return_value=root / "empty-home"):
                result = discover_workspace_store(
                    {"worktree": str(root / "other-cwd"), "dataRoot": str(data)}
                )
                self.assertEqual(
                    result["accounts"][0]["agents"][0]["conversations"][0][
                        "nativeSessions"
                    ][0]["nativeSessionId"],
                    "owned",
                )
                config["storage"]["dataRoot"] = "another-data"
                (profile / "hh.json").write_text(json.dumps(config))
                rejected = discover_workspace_store(
                    {"worktree": str(root / "other-cwd"), "dataRoot": str(data)}
                )
                self.assertEqual(rejected["accounts"], [])
