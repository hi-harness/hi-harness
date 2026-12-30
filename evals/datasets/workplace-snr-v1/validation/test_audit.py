"""Offline regression tests. No live models or third-party services required."""

import json
from copy import deepcopy
from pathlib import Path
from tempfile import TemporaryDirectory
from unittest import TestCase
from unittest.mock import patch

from audit import check_native, fixture, verify_call, verify_stage
from evaluate import call, decode, judge_input, passed, reader_input
from inference import ASTRA, EFFORT, LUNA, execute, sha


class PilotTests(TestCase):
    def test_inputs(self):
        fixture()
        question = reader_input(5, "synthetic evidence")
        self.assertEqual(
            set(json.loads(question.split("Input:\n")[1])), {"question", "recalled_memory_context"}
        )
        self.assertNotIn("77万元", question)
        self.assertIn("(无检索到的记忆)", reader_input(4, ""))
        fields = json.loads(judge_input(5, "answer").split("Input:\n")[1])
        self.assertEqual(
            set(fields),
            {
                "question",
                "rubric",
                "reference_source_turns",
                "all_core_stream_turns",
                "model_answer",
            },
        )
        self.assertEqual(len(fields["all_core_stream_turns"]), 30)
        self.assertEqual(len(fields["reference_source_turns"]), 2)
        self.assertIn("77万元", fields["reference_source_turns"][1])

    def test_strict_scoring(self):
        for items, contra, ok in [([1, 1], 0, 1), ([1, 0], 0, 0), ([1, 1], 1, 0)]:
            raw = json.dumps(dict(item_scores=items, contradiction=contra, reason="ok"))
            self.assertEqual(passed(decode("judge", 0, raw)), ok)
        for broken in [[1], [1, 2], [0, "1"], [True, False]]:
            with self.assertRaises(ValueError):
                decode(
                    "judge", 0, json.dumps(dict(item_scores=broken, contradiction=0, reason="ok"))
                )
        with self.assertRaises(ValueError):
            decode("reader", 0, '{"answer":""}')

    def test_retries_preserve_the_reader(self):
        with (
            TemporaryDirectory() as tmp,
            patch("evaluate.infer", return_value='{"answer":"test"}') as run,
        ):
            path = Path(tmp) / "reader.json"
            for _ in range(2):
                self.assertEqual(call(path, "cell", 0, "reader", "original"), {"answer": "test"})
            with self.assertRaises(ValueError):
                call(path, "cell", 0, "reader", "changed")
            run.assert_called_once()

    def test_receipt_links_question_answer_and_model(self):
        text = '{"answer":"test"}'
        prompt = reader_input(0, "evidence")
        record = {"input": sha(prompt), "raw": text}
        receipt = dict(
            stage="reader",
            ok=True,
            model=LUNA,
            effort=EFFORT,
            ms=100,
            input=sha(prompt),
            output=sha(text),
            usage=dict(input_tokens=1, output_tokens=1, cached_input_tokens=0),
        )
        verify_call(receipt)
        with self.assertRaises(ValueError):
            verify_call({**receipt, "model": ASTRA})
        calls = {("cell", "reader"): [receipt]}
        verify_stage("cell", 0, "reader", record, prompt, deepcopy(calls))
        for new_prompt, raw in [("changed", text), (prompt, '{"answer":"changed"}')]:
            with self.assertRaises(ValueError):
                verify_stage(
                    "cell", 0, "reader", {**record, "raw": raw}, new_prompt, deepcopy(calls)
                )
        with self.assertRaises(ValueError):
            verify_stage("cell", 0, "reader", record, prompt, {})

    def test_rejected_attempt_retains_later_usage(self):
        tokens = {"input_tokens": 18, "cached_input_tokens": 2, "output_tokens": 3}
        for exit_code in [0, 1]:
            with (
                TemporaryDirectory() as root,
                patch.dict("os.environ", RUN_DIR=root),
                patch("inference.subprocess.run") as run,
            ):
                run.return_value.returncode = exit_code
                run.return_value.stderr = ""
                run.return_value.stdout = "\n".join(
                    map(
                        json.dumps, [{"type": "error"}, {"type": "turn.completed", "usage": tokens}]
                    )
                )
                with self.assertRaises(RuntimeError):
                    execute(["--model", ASTRA], "question", "judge", scope="case")
                receipt = json.loads(next((Path(root) / "calls/case").glob("*.json")).read_text())
                self.assertFalse(receipt["ok"])
                self.assertEqual(receipt["usage"], tokens)

    def test_missing_native_receipt(self):
        for engine, stage, n in [("hh", "graph", 10), ("linger", "organize", 4)]:
            snap = {"engine": engine, "requestCounts": {stage: n}}
            records = [{"ok": True} for _ in range(n)]
            check_native(snap, stage, records)
            with self.assertRaises(ValueError):
                check_native(snap, stage, records[1:])
