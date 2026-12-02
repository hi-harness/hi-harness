import json
import unittest

from native_store import scrub
from observer import normalize_records


class ObserverTests(unittest.TestCase):
    def test_private(self):
        d = scrub(
            {
                "access_token": "abc",
                "items": [
                    {"type": "reasoning", "text": "private"},
                    {"type": "message", "text": "Bearer abcd"},
                ],
            }
        )
        self.assertNotIn("private", json.dumps(d))
        self.assertNotIn("abcd", json.dumps(d))
        self.assertEqual(d["access_token"], "[REDACTED]")


class LiveDiscoveryTests(unittest.TestCase):
    def test_runtime_origin_boundary(self):
        from live import valid_config

        base = {
            "url": "http://127.0.0.1:4317",
            "agentId": "default",
            "token": "synthetic",
        }
        self.assertTrue(valid_config(base))
        for url in [
            "https://example.com",
            "http://127.0.0.1:4317/other",
            "http://evil@127.0.0.1:4317",
            "http://127.0.0.1:4317/?x=1",
        ]:
            self.assertFalse(valid_config({**base, "url": url}))

    def test_cross_conversation_and_thread_rejected(self):
        from live import Discovery

        class Fake(Discovery):
            def binding(self, _):
                return {
                    "config": {"agentId": "default"},
                    "public": {"dataRoot": "/tmp"},
                }

            def select(self, *_):
                return {"conversations": {"items": [{"conversationId": "owned"}]}}

            def get(self, *_):
                return {
                    "kind": "codex",
                    "nativeSessionId": "owned-thread",
                    "sessions": [],
                }

        f = Fake()
        with self.assertRaisesRegex(ValueError, "请选择"):
            f.conversation("instance", "another")
        with self.assertRaisesRegex(ValueError, "不属于"):
            f.conversation("instance", "owned", native="another-thread")


class ProvenanceTests(unittest.TestCase):
    def test_snapshot_dedup_keeps_legitimate_repeated_text(self):
        from observer import native_threads, unique_native

        a = {
            "kind": "user",
            "threadId": "a",
            "turnId": "turn",
            "raw": {"id": "one"},
            "text": "repeat",
            "evidence": "native-record",
            "source": "native-history-1.json",
        }
        b = {**a, "raw": {"id": "two"}}
        events = [
            a,
            a,
            b,
            {**a, "threadId": "b"},
            {**a, "evidence": "hh-compiled-candidate", "source": "compiled.jsonl"},
        ]
        groups = native_threads({"events": events})
        self.assertEqual(set(groups), {"a", "b"})
        self.assertEqual(len(unique_native(groups["a"])), 2)


class WireRequestTests(unittest.TestCase):
    def test_response_not_counted_as_sent_input(self):
        rows = [
            {
                "kind": "request",
                "process": 1,
                "id": 2,
                "method": "thread/start",
                "params": {"baseInstructions": "system"},
            },
            {
                "kind": "response",
                "process": 1,
                "id": 2,
                "method": "thread/start",
                "result": {"thread": {"id": "owned"}},
            },
            {
                "kind": "request",
                "method": "turn/start",
                "params": {
                    "threadId": "owned",
                    "input": [{"type": "text", "text": "hi"}],
                },
            },
            {"kind": "response", "method": "turn/start", "result": {}},
        ]
        rows.append({"kind": "tool-result", "process": 1, "id": 2, "result": {}})
        _, events, _ = normalize_records(rows, "native-wire.jsonl")
        self.assertEqual(
            len([x for x in events if x["evidence"] == "hh-wire-input"]), 2
        )
        self.assertEqual(events[0]["threadId"], "owned")


class ResponseUsageTests(unittest.TestCase):
    def test_response_usage_id_dedup_without_call_body_claim(self):
        from observer import unique_native

        payload = {
            "response_id": "resp-synthetic-1",
            "thread_id": "thread-synthetic",
            "turn_id": "turn-synthetic",
            "usage": {"input_tokens": 100, "output_tokens": 10, "total_tokens": 110},
            "turn_token_usage": {"total_tokens": 110},
        }
        row = {
            "type": "token_usage_record",
            "timestamp": "2026-11-06T12:00:01Z",
            "payload": payload,
        }
        _, events, _ = normalize_records(
            [
                row,
                row,
                {
                    **row,
                    "payload": {
                        **payload,
                        "response_id": "resp-synthetic-2",
                        "usage": {
                            "input_tokens": 120,
                            "output_tokens": 15,
                            "total_tokens": 135,
                        },
                        "turn_token_usage": {"total_tokens": 245},
                    },
                },
            ],
            "selected-rollout.jsonl",
        )
        self.assertEqual(len(unique_native(events)), 2)
        self.assertEqual(events[0]["kind"], "llm_response")
        self.assertIn("usage_this_response", events[0]["text"])
        self.assertIn("reference_only", events[0]["text"])
