import unittest
from unittest.mock import patch

from live import Discovery


def agent(identity, native=False):
    return {
        "agentId": identity,
        "conversations": [
            {
                "conversationId": identity,
                "nativeSessions": [{"nativeSessionId": identity, "kind": "codex"}]
                if native
                else [],
            }
        ],
    }


class SelectionTests(unittest.TestCase):
    def discovery(self):
        d = Discovery()
        d.binding = lambda identifier: {"public": {"dataRoot": "/fixture"}}
        return d

    def test_defaults_to_account_and_agent_with_native_records(self):
        store = {
            "available": True,
            "accounts": [
                {"tenantId": "t", "accountId": "empty", "agents": [agent("default")]},
                {
                    "tenantId": "t",
                    "accountId": "active",
                    "agents": [agent("empty"), agent("active", True)],
                },
            ],
        }
        with patch("hh_store.discover_store", return_value=store):
            d = self.discovery()
            result = d.select("service")
            self.assertEqual(result["identity"]["accountId"], "active")
            self.assertEqual(result["agentId"], "active")
            empty_scope = next(
                a["id"] for a in result["accounts"] if a["accountId"] == "empty"
            )
            explicit = d.select("service", scope=empty_scope)
            self.assertEqual(explicit["identity"]["accountId"], "empty")
            self.assertEqual(explicit["agentId"], "default")

    def test_missing_native_mapping_uses_labeled_workspace_candidates(self):
        store = {
            "available": True,
            "accounts": [
                {"tenantId": "t", "accountId": "empty", "agents": [agent("default")]}
            ],
        }
        candidates = {
            "available": True,
            "source": "workspace-association",
            "accounts": [
                {
                    "tenantId": "unknown",
                    "accountId": "unknown",
                    "agents": [agent("found", True)],
                }
            ],
        }
        with (
            patch("hh_store.discover_store", return_value=store),
            patch("workspace_store.discover_workspace_store", return_value=candidates),
        ):
            result = self.discovery().select("service")
            self.assertEqual(result["source"], "workspace-association")
            self.assertFalse(result["authenticated"])
            self.assertEqual(result["agentId"], "found")
