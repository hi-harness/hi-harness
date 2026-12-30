"""Export public synthetic observations or verify and summarize them offline."""

import argparse
import collections
import json
import math
import re
import statistics
from hashlib import sha256
from pathlib import Path

from evaluate import (
    CORE,
    ENGINES,
    GRADING,
    QUESTIONS,
    ROUNDS,
    cell_id,
    decode,
    judge_input,
    passed,
    reader_input,
)
from inference import ASTRA, EFFORT, LUNA, ROOT, relevance_prompt, sha

ARTIFACTS = ("retrieval.jsonl", "answers.jsonl", "calls.jsonl")


def check(condition, message):
    if not condition:
        raise ValueError(message)


def read(file):
    return json.loads(file.read_text())


def read_lines(file):
    return list(map(json.loads, file.read_text().splitlines()))


def serialize(obj):
    return json.dumps(obj, ensure_ascii=False, sort_keys=True, separators=(",", ":"))


def fixture():
    check(len(QUESTIONS) == len(set(QUESTIONS)) == len(GRADING) == 18, "invalid questions")
    check(
        len(CORE) == 30 and sorted(k for r in GRADING for k in r["required"]) == sorted(CORE),
        "incorrect evidence coverage",
    )
    check(sum(not g["required"] for g in GRADING) == 2, "expected two abstentions")
    previous = []
    sizes = set()
    for tier in (30, 200, 1000):
        rows = read_lines(ROOT / f"stream-{tier}.jsonl")
        ids = {r["id"] for r in rows}
        check(
            len(rows) == len(ids) == tier and len({r["text"] for r in rows}) == tier,
            "duplicate events",
        )
        check(
            all(set(r) == {"text", "time", "id"} for r in rows),
            "unexpected field in ingestion data",
        )
        check(rows == sorted(rows, key=lambda r: (r["time"], r["id"])), "non-chronological events")
        prior = {r["id"] for r in previous}
        check([r for r in rows if r["id"] in prior] == previous, "not a strict extension")
        added = {len(r["text"]) for r in rows if r["id"] not in prior}
        check(not sizes or sizes == added, "event length support changed")
        domains = collections.Counter(
            r["text"].split("，", 1)[0][-2:] for r in rows if r["id"] not in prior
        )
        work = sum(domains[x] for x in ("项目", "专组", "课题", "计划"))
        background = sum(domains[x] for x in ("剧社", "书社", "画社", "歌会", "舞团", "乐团"))
        check(
            (work, background) == {30: (30, 0), 200: (170, 0), 1000: (65, 735)}[tier],
            "incorrect tier composition",
        )
        previous = rows
        sizes = added


def collect(run, tier):
    retrieval = []
    answers = []
    receipts = []
    for engine in ENGINES:
        name = f"{engine}-{tier}"
        retrieval.append(read(run / (name + ".json")))
        receipts.extend(read(f) for f in sorted((run / "calls" / name).glob("*.json")))
        for trial in range(1, ROUNDS + 1):
            for q in range(len(QUESTIONS)):
                cell = cell_id(engine, tier, q, trial)
                result = run / "answers" / cell
                pair = {stage: read(result / (stage + ".json")) for stage in ["reader", "judge"]}
                answers.append(dict(cell=cell, **pair))
                receipts.extend(read(f) for f in sorted((run / "calls" / cell).glob("*.json")))
    return retrieval, answers, receipts


def latency(values):
    values = sorted(values)
    return {
        "p50": round(statistics.median(values), 2),
        "p95": values[math.ceil(len(values) * 0.95) - 1],
    }


def usage(calls):
    return {
        "attempts": len(calls),
        "failed": sum(not c["ok"] for c in calls),
        "ms": latency(c["ms"] for c in calls),
        "unreported": sum(any(v is None for v in c["usage"].values()) for c in calls),
        "observed": {
            k: sum(c["usage"][k] for c in calls if c["usage"][k] is not None)
            for k in ("input_tokens", "cached_input_tokens", "output_tokens")
        },
    }


def verify_call(c):
    stage = c["stage"]
    check(
        c["model"] == (ASTRA if stage == "judge" else LUNA) and c["effort"] == EFFORT,
        "unexpected model or effort",
    )
    check(type(c["ok"]) is bool and c["ms"] >= 0 and len(c["input"]) == 64, "bad receipt")
    if c["ok"]:
        check(
            all(
                type(c["usage"][k]) is int and c["usage"][k] >= 0
                for k in ("input_tokens", "cached_input_tokens", "output_tokens")
            ),
            "missing successful usage",
        )
        if stage not in ("reader", "judge"):
            check(sha(c["response"]) == c["output"], "changed native model output")
    else:
        check(bool(c.get("error")), "unexplained failure")


def verify_stage(cell, q, stage, record, prompt, calls):
    check(record["input"] == sha(prompt), f"changed {stage} input {cell}")
    attempts = calls.pop((cell, stage), [])
    check(
        attempts and all(a["input"] == record["input"] for a in attempts),
        "missing or mismatched receipt " + cell,
    )
    last = attempts[-1]
    check(last["ok"] and last["output"] == sha(record["raw"]), "changed output " + cell)
    return decode(stage, q, record["raw"])


def check_native(snap, stage, chain):
    check(chain and all(c["ok"] for c in chain), "missing or failed native call")
    if snap["engine"] == "linger" or stage in ("graph", "relevance"):
        check(
            len(chain) == snap["requestCounts"][stage],
            "missing or extra receipt for " + snap["engine"] + " " + stage,
        )


def verify_relevance(recall, chain):
    calls = iter(chain)
    for query, result in zip(QUESTIONS, recall, strict=True):
        items = result["candidates"]
        if not items:
            check(result["count"] == 0, "injection without candidates")
            continue
        c = next(calls)
        candidates = [{"id": str(i), "content": item["content"]} for i, item in enumerate(items)]
        check(
            c["input"] == sha(relevance_prompt(query, candidates)),
            "wrong relevance prompt or candidate order",
        )
        match = re.search(r"\{.*\}", c["response"], re.S)
        scores = json.loads(match.group())["assessments"] if match else []
        check(
            len(scores) == len(items)
            and {x["id"]: x["confidence"] for x in scores}
            == {str(i): x["confidence"] for i, x in enumerate(items)},
            "wrong relevance score",
        )
        check(all(0 <= x["confidence"] <= 1 for x in items), "out-of-range relevance")
        check(
            result["count"] <= sum(x["confidence"] >= 0.70 for x in items), "unexpected injection"
        )


def audit(tier, retrieval, answers, receipts):
    fixture()
    snaps = {r["engine"]: r for r in retrieval}
    check(
        len(snaps) == len(retrieval) == len(ENGINES) and set(snaps) == set(ENGINES),
        "wrong engine set",
    )
    records = {a["cell"]: a for a in answers}
    check(
        len(records) == len(answers) == len(ENGINES) * ROUNDS * len(QUESTIONS),
        "missing or duplicate results",
    )
    calls = collections.defaultdict(list)
    for c in receipts:
        verify_call(c)
        calls[c["cell"], c["stage"]].append(c)
    report = {}
    for eng in ENGINES:
        name = f"{eng}-{tier}"
        snap = snaps[eng]
        recall = snap["recall"]
        check(snap["tier"] == tier and len(recall) == len(QUESTIONS), "incorrect snapshot " + name)
        check(all(0 <= t["count"] <= 5 and t["ms"] >= 0 for t in recall), "invalid retrieval")
        build = snap["build"]
        if eng == "hh":
            check(
                build["readyDocuments"] > 0 and not build["failed"] and not build["skipped"],
                "graph incomplete",
            )
            check(
                all(
                    t["channels"][route]["state"] == "used"
                    for t in recall
                    for route in ("graph", "vector", "keyword")
                ),
                "missing channel",
            )
        elif eng == "linger":
            check(not build["failed"] and build["windows"] > 0, "incomplete windows")
        else:
            check(len(build["operations"]) == math.ceil(tier / 10), "missing batches")
        native = ["organize", "graph", "relevance"] if eng == "hh" else ["organize"]
        for stage in native:
            chain = calls.pop((name, stage), [])
            check_native(snap, stage, chain)
            if stage == "relevance":
                check(
                    len(chain) == sum(bool(t["candidates"]) for t in recall),
                    "incomplete relevance judgments",
                )
                verify_relevance(recall, chain)
            if stage == "organize" and eng in ("hh", "mem0"):
                batch = 10 if eng == "mem0" else {30: 10, 200: 20, 1000: 25}[tier]
                check(
                    len(chain) == math.ceil(tier / batch), "unexpected number of generation calls"
                )
        trials = []
        contradictions = 0
        item_sums = []
        for trial in range(1, ROUNDS + 1):
            row = []
            item_scores = []
            for q, t in enumerate(recall):
                cell = cell_id(eng, tier, q, trial)
                pair = records.pop(cell)
                reader = verify_stage(
                    cell, q, "reader", pair["reader"], reader_input(q, t["context"]), calls
                )
                judge = verify_stage(
                    cell, q, "judge", pair["judge"], judge_input(q, reader["answer"]), calls
                )
                row.append(passed(judge))
                contradictions += judge["contradiction"]
                item_scores.append(round(statistics.mean(judge["item_scores"]), 4))
            trials.append(row)
            item_sums.append(round(100 * sum(item_scores) / len(item_scores), 2))
        per_q = list(map(sum, zip(*trials)))
        strict = [round(100 * sum(row) / len(row), 2) for row in trials]
        totals = {
            label: usage(
                [c for c in receipts if c["cell"].split("/")[0] == name and c["stage"] == label]
            )
            for label in [*native, "reader", "judge"]
        }
        report[eng] = {
            "passesByRound": list(map(sum, trials)),
            "passesByQuestion": per_q,
            "strictMeanPct": round(statistics.mean(strict), 2),
            "strictStdPp": round(statistics.stdev(strict), 2),
            "rubricMeanPct": round(statistics.mean(item_sums), 2),
            "contradictions": contradictions,
            "answerablePasses": sum(n for n, g in zip(per_q, GRADING) if g["required"]),
            "correctAbstentions": sum(n for n, g in zip(per_q, GRADING) if not g["required"]),
            "buildMs": build["ms"],
            "searchMs": latency(t.get("searchMs", t["ms"]) for t in recall),
            "retrievalMs": latency(t["ms"] for t in recall),
            "meanChars": round(statistics.mean(len(t["context"]) for t in recall), 2),
            "calls": totals,
        }
        if eng == "linger":
            # Chunk metadata contains the one-based position in this tier.
            turns = {r["id"]: i for i, r in enumerate(read_lines(ROOT / f"stream-{tier}.jsonl"), 1)}
            missing = {}
            for q, (t, spec) in enumerate(zip(recall, GRADING, strict=True), 1):
                found = {int(n) for n in re.findall(r'"message_id":(\d+)', t["context"])}
                absent = [turns[k] for k in spec["required"] if turns[k] not in found]
                if absent:
                    missing[str(q)] = absent
            report[eng]["missingRawTurnsByQuestion"] = missing
        if eng == "hh":
            report[eng]["queriesWithGraphCandidates"] = sum(
                t["channels"]["graph"]["candidateCount"] > 0 for t in recall
            )
    check(not records and not calls, "orphan answers or receipts")
    return report


def hashes(dest):
    inputs = [ROOT / f"stream-{n}.jsonl" for n in (30, 200, 1000)] + [
        ROOT / "questions.json",
        ROOT / "grading.json",
        ROOT / "memory-model.json",
    ]
    return {
        f.name: sha256(f.read_bytes()).hexdigest()
        for f in inputs + [dest / name for name in ARTIFACTS]
    }


def main():
    p = argparse.ArgumentParser()
    p.add_argument("tier", type=int, choices=(30, 200, 1000))
    p.add_argument(
        "--export", type=Path, help="Read a completed private run and export into a new directory"
    )
    p.add_argument("--results", type=Path)
    args = p.parse_args()
    dest = args.results or ROOT / "results" / str(args.tier)
    if args.export:
        data = collect(args.export, args.tier)
        result = audit(args.tier, *data)
        dest.mkdir(parents=True, exist_ok=False)
        for file, records in zip(ARTIFACTS, data, strict=True):
            (dest / file).write_text("".join(serialize(r) + "\n" for r in records))
        (dest / "summary.json").write_text(
            json.dumps({"sha256": hashes(dest), "systems": result}, indent=2) + "\n"
        )
    else:
        saved = read(dest / "summary.json")
        check(saved["sha256"] == hashes(dest), "artifact or input checksum mismatch")
        result = audit(args.tier, *(read_lines(dest / f) for f in ARTIFACTS))
        check(result == saved["systems"], "summary mismatch")
    for engine, stats in result.items():
        print(engine, stats["passesByRound"], stats["strictMeanPct"], "±", stats["strictStdPp"])


if __name__ == "__main__":
    main()
