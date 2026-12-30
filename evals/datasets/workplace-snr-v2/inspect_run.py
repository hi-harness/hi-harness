"""Expand source IDs to exact texts for one question or every query."""

import argparse
import json

from audit import HERE, lines, retrieval
from corpus import generate

if __name__ == "__main__":
    parser = argparse.ArgumentParser()
    parser.add_argument("--engine")
    parser.add_argument("--user", type=int)
    parser.add_argument("--tier", type=int)
    parser.add_argument("--task", type=int)
    parser.add_argument("--dest", type=str, default="results")
    args = parser.parse_args()
    plans = [generate(i) for i in range(20)]
    for cell in lines(HERE / args.dest / "retrieval.jsonl"):
        if any(
            getattr(args, k) not in (None, cell[k]) for k in ("engine", "user", "tier")
        ):
            continue
        plan, key = plans[cell["user"]]
        retrieval(cell, plan)
        events = {e["id"]: e for e in plan["streams"][str(cell["tier"])]}
        for i, run in enumerate(cell["runs"]):
            gold = key["truth"][i]
            if args.task not in (None, gold["task"]):
                continue
            print(
                json.dumps(
                    {
                        "engine": cell["engine"],
                        "user": cell["user"],
                        "tier": cell["tier"],
                        "q": i,
                        "question": plan["questions"][i],
                        "gold": gold,
                        "required": [events[x] for x in gold["required"]],
                        "retrieved": [events[x] for x in run["ids"]],
                        "ms": run["ms"],
                    },
                    ensure_ascii=False,
                )
            )
