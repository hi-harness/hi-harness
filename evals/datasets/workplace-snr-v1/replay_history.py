"""Validate the archived V1 score table using only its original per-item decisions."""

import json
from pathlib import Path
from statistics import mean, stdev

ROOT = Path(__file__).resolve().parent


def lines(path):
    return [json.loads(x) for x in (ROOT / path).read_text().splitlines()]


def main():
    cells = json.loads((ROOT / "results.json").read_text())["workplaceSnr5Repeats"]["tiers"]
    rows = lines("historical-scores.jsonl")
    index = {(r["tier"], r["system"], r["trial"], r["case"]): r for r in rows}
    if len(index) != len(rows) or len(rows) != 3 * 3 * 18 * 5:
        raise ValueError("Expected exactly 810 distinct historical judgments")
    for tier in [30, 200, 1000]:
        probes = lines(f"tier_{tier}/probes.jsonl")
        if len(probes) != 18 or len({p["case_id"] for p in probes}) != 18:
            raise ValueError("Expected 18 distinct probes")
        for engine in ["hi_harness", "mem0", "linger"]:
            strict = []
            rubric = []
            for trial in range(1, 6):
                scores = []
                passes = 0
                for q in probes:
                    row = index[tier, engine, trial, q["case_id"]]
                    items = row["items"]
                    if len(items) != len(q["rubric"]) or any(
                        type(x) is not int or x not in (0, 1)
                        for x in [*items, row["contradiction"]]
                    ):
                        raise ValueError(f"Invalid archived judgment {row}")
                    passes += int(all(items) and not row["contradiction"])
                    scores.append(round(sum(items) / len(items), 4))
                # V1 rounded each trial's percentage before computing mean and sample SD.
                strict.append(round(100 * passes / 18, 2))
                rubric.append(round(100 * sum(scores) / 18, 2))
            saved = cells[f"tier_{tier}"][engine]
            for label, series in [("strictPass", strict), ("rubric", rubric)]:
                for stat, fn in [("Mean", mean), ("Std", stdev)]:
                    key = label + stat + "Pct"
                    if round(fn(series), 2) != saved[key]:
                        raise ValueError(
                            f"Mismatch in {tier} {engine} {key}: {round(fn(series), 2)} vs {saved[key]}"
                        )
            print(f"{tier:4d} {engine:12s} {mean(strict):5.2f}% ± {stdev(strict):.2f} pp")


if __name__ == "__main__":
    main()
