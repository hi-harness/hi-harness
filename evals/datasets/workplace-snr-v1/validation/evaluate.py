"""Paired V1 reader and judge. Use one immutable recall snapshot per system."""

import argparse
import json
import os
import re
import time
from concurrent.futures import ThreadPoolExecutor, as_completed
from pathlib import Path

from inference import ROOT, infer, sha, write

ENGINES = ("hh", "mem0", "linger")
ROUNDS = 5
READER, JUDGE = re.findall(
    r"\x60{3}text\n(.*?)\x60{3}", (ROOT.parent / "prompt-audit.md").read_text(), re.S
)
QUESTIONS = json.loads((ROOT / "questions.json").read_text())
GRADING = json.loads((ROOT / "grading.json").read_text())
CORE = {
    r["id"]: f"[{r['time']}] [chat / user] {r['text']}"
    for r in map(json.loads, (ROOT / "stream-30.jsonl").read_text().splitlines())
}


def payload(prefix, **fields):
    return prefix + json.dumps(fields, ensure_ascii=False, indent=2)


def reader_input(q, context):
    return payload(
        READER, question=QUESTIONS[q], recalled_memory_context=context or "(无检索到的记忆)"
    )


def judge_input(q, answer):
    spec = GRADING[q]
    return payload(
        JUDGE,
        question=QUESTIONS[q],
        rubric=spec["rubric"],
        reference_source_turns=[CORE[k] for k in spec["required"]],
        all_core_stream_turns=list(CORE.values()),
        model_answer=answer,
    )


def decode(stage, q, raw):
    match = re.search(r"\{.*\}", raw, re.S)
    obj = json.loads(match.group() if match else raw)
    if not isinstance(obj, dict):
        raise ValueError("non-object reply")
    if stage == "reader":
        if not isinstance(obj.get("answer"), str) or not obj["answer"].strip():
            raise ValueError("missing answer")
        return obj
    scores = obj.get("item_scores")
    if (
        not isinstance(scores, list)
        or len(scores) != len(GRADING[q]["rubric"])
        or any(type(x) is not int or x not in (0, 1) for x in [*scores, obj.get("contradiction")])
        or not isinstance(obj.get("reason"), str)
    ):
        raise ValueError("invalid judgment")
    return obj


def passed(obj):
    return int(all(obj["item_scores"]) and not obj["contradiction"])


def cell_id(engine, tier, q, trial):
    return f"{engine}-{tier}/q{q + 1:02d}-r{trial}"


def call(path, cell, q, stage, prompt):
    if path.exists():
        row = json.loads(path.read_text())
        if row["input"] != sha(prompt):
            raise ValueError(f"changed {stage} input for {cell}, use a new RUN_DIR")
        return decode(stage, q, row["raw"])
    for attempt in range(3):
        try:
            raw = infer(stage, prompt, scope=cell)
            data = decode(stage, q, raw)
            write(path, dict(input=sha(prompt), raw=raw))
            return data
        except (RuntimeError, ValueError) as error:
            if attempt == 2 or str(error) in (
                "usage limit",
                "out of credits",
                "unauthorized",
                "login required",
            ):
                raise
            print("Retry", cell, stage, type(error).__name__, flush=True)
            time.sleep(2**attempt)


def score(run, tier, engine, trial, q, context):
    cell = cell_id(engine, tier, q, trial)
    dest = run / "answers" / cell
    reader = call(dest / "reader.json", cell, q, "reader", reader_input(q, context))
    judgment = call(dest / "judge.json", cell, q, "judge", judge_input(q, reader["answer"]))
    return engine, passed(judgment)


def evaluate(run, tier, engines, rounds, workers):
    snapshots = {}
    for engine in engines:
        data = json.loads((run / f"{engine}-{tier}.json").read_text())
        if (data["engine"], data["tier"], len(data["recall"])) != (engine, tier, len(QUESTIONS)):
            raise ValueError("wrong snapshot")
        snapshots[engine] = data["recall"]
    # Rotate which system goes first within each question and round.
    with ThreadPoolExecutor(max_workers=workers) as pool:
        for trial in range(1, rounds + 1):
            futures = []
            for q in range(len(QUESTIONS)):
                start = (q + trial - 1) % len(engines)
                for engine in engines[start:] + engines[:start]:
                    futures.append(
                        pool.submit(
                            score, run, tier, engine, trial, q, snapshots[engine][q]["context"]
                        )
                    )
            counts = {engine: 0 for engine in engines}
            try:
                for i, f in enumerate(as_completed(futures), 1):
                    engine, ok = f.result()
                    counts[engine] += ok
                    if i % 6 == 0:
                        print("Round", trial, "judged", i, "of", len(futures), flush=True)
            except BaseException:
                for f in futures:
                    f.cancel()
                raise
            print("Round", trial, "strict passes out of", len(QUESTIONS), counts, flush=True)


if __name__ == "__main__":
    p = argparse.ArgumentParser()
    p.add_argument("tier", type=int, choices=[30, 200, 1000])
    p.add_argument("--rounds", type=int, choices=range(1, ROUNDS + 1), default=ROUNDS)
    p.add_argument("--workers", type=int, choices=range(1, 5), default=4)
    a = p.parse_args()
    evaluate(Path(os.environ["RUN_DIR"]).resolve(), a.tier, ENGINES, a.rounds, a.workers)
