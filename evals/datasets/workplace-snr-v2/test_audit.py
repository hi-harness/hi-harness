import unittest
from copy import deepcopy

from audit import HERE, lines, load, retrieval, score, unique
from corpus import generate, validate


class AuditTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.cells = {
            (r["engine"], r["user"], r["tier"]): r
            for r in lines(HERE / "results/retrieval.jsonl")
        }
        cls.answers = lines(HERE / "results/answers.jsonl")

    def test_nesting_and_length(self):
        p, g = generate(0)
        p["streams"]["1000"][0]["text"] += "x" * 100
        with self.assertRaises(AssertionError):
            validate(p, g)

    def test_incomplete(self):
        for rows in ([], [{"u": 0}] * 2):
            with self.assertRaises(ValueError):
                unique(rows, ["u"], {(0,)})

    def test_stale_plan_and_wrong_tier(self):
        p, _ = generate(0)
        cell = deepcopy(self.cells["hh", 0, 30])
        with self.assertRaises(ValueError):
            retrieval(cell, generate(1)[0])
        extra = next(e for e in p["streams"]["1000"] if e not in p["streams"]["30"])
        cell["runs"][0]["ids"] = [extra["id"]]
        with self.assertRaises(ValueError):
            retrieval(cell, p)

    def test_leaked_answer_or_tampered_judge(self):
        for stage in ("reader", "judge"):
            row = deepcopy(
                next(r for r in self.answers if r.get("judge", {}).get("parsed"))
            )
            if stage == "reader":
                row["reader"]["prompt"] += "hint"
            else:
                row["judge"]["parsed"]["pass"] = not row["judge"]["parsed"]["pass"]
            with self.assertRaises(ValueError):
                score(
                    row, *generate(row["user"]), self.cells, load(HERE / "prompts.json")
                )
