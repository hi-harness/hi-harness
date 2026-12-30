"""Pack or independently replay all measured cells. No model dependencies."""

import argparse
import json
import math
from collections import defaultdict
from pathlib import Path
from statistics import median

from corpus import TIERS, encode, generate, sha

HERE = Path(__file__).parent
ENGINES = ("hh", "mem0", "linger")
ARMS = (*ENGINES, "empty", "oracle")


def check(ok, detail):
    if not ok:
        raise ValueError(str(detail))


def load(file):
    return json.loads(file.read_text())


def measured(item):
    t = item["ms"]
    check(math.isfinite(t) and t >= 0 and item["llmCalls"] == 0, item)
    return t


def retrieval(row, plan):
    n = row["tier"]
    check(
        row["inputHash"] == sha(plan)
        and row["build"]["events"] == n
        and len(row["runs"]) == 18,
        "stale input or incomplete cell",
    )
    measured(row["build"])
    allowed = {r["id"] for r in plan["streams"][str(n)]}
    for run in row["runs"]:
        ids = run["ids"]
        check(len(ids) == len(set(ids)) <= 5 and set(ids) <= allowed, "invalid hits")
        measured(run)


def validate_call(call, payload, template):
    expected = template + json.dumps(payload, ensure_ascii=False, separators=(",", ":"))
    check(call["prompt"] == expected, "prompt drift")
    check(math.isfinite(call["ms"]) and call["ms"] >= 0, "invalid time")
    if call.get("error") == "call_failed":
        check("parsed" not in call, "failed response")
        return None
    try:
        output = json.loads(
            call["text"]
            .strip()
            .removeprefix("```json")
            .removeprefix("```")
            .removesuffix("```")
        )
    except ValueError:
        check(
            call.get("error") == "invalid_json" and "parsed" not in call,
            "parse mismatch",
        )
        return None
    check(output == call.get("parsed"), "response mismatch")
    return output if isinstance(output, dict) else None


def score(row, plan, gold, cells, prompts):
    engine, user, n, q = [row[k] for k in ("engine", "user", "tier", "q")]
    key = gold["truth"][q]
    ids = (
        []
        if engine == "empty"
        else key["required"]
        if engine == "oracle"
        else cells[engine, user, n]["runs"][q]["ids"]
    )
    check(ids == row["ids"] and row["model"] == "gpt-6-luna", "wrong QA conditions")
    lookup = {
        e["id"]: {"time": e["time"], "text": e["text"]} for e in plan["streams"][str(n)]
    }
    question = plan["questions"][q]
    records = [dict(record=i, **lookup[x]) for i, x in enumerate(ids, 1)]
    if "previousReader" in row:
        prev = row["previousReader"]
        check(prev.get("error") == "call_failed", "invalid retry")
        validate_call(
            prev, {"question": question, "records": records}, prompts["reader"]
        )
    a = validate_call(
        row["reader"], {"question": question, "records": records}, prompts["reader"]
    )
    if (
        not a
        or not isinstance(a.get("answer"), str)
        or not isinstance(a.get("citations"), list)
        or not all(type(i) is int and 1 <= i <= len(ids) for i in a["citations"])
    ):
        check("judge" not in row, "unexpected judgment")
        return None, None
    facts = [lookup[x] for x in key["required"]]
    j = validate_call(
        row["judge"],
        {
            "question": question,
            "reference": key["answer"],
            "facts": facts,
            "answer": a["answer"],
        },
        prompts["judge"],
    )
    citations = {ids[i - 1] for i in a["citations"]}
    return (j["pass"] if j and type(j.get("pass")) is bool else None), citations == set(
        key["required"]
    )


def lines(file):
    return [json.loads(line) for line in file.read_text().splitlines()]


def unique(rows, keys, expected):
    index = {tuple(row[k] for k in keys): row for row in rows}
    check(
        len(index) == len(rows) and index.keys() == expected,
        "missing, duplicate or extra results",
    )
    return index


def summarize(rows, answers, scope, repeats):
    plans = [generate(i) for i in range(20)]
    prompts = load(HERE / "prompts.json")
    cells = unique(
        rows,
        ["engine", "user", "tier"],
        {(e, u, t) for e in ENGINES for u in range(20) for t in TIERS},
    )
    groups = defaultdict(list)
    per_task = defaultdict(int)
    decisive = defaultdict(int)
    expected = set()
    for (e, u, t), cell in cells.items():
        plan, gold = plans[u]
        retrieval(cell, plan)
        counts = []
        for q, (key, run) in enumerate(zip(gold["truth"], cell["runs"])):
            if scope == "all" or (u < 3 and t == 1000 and key["task"] == [0, 4, 17][u]):
                expected.update(
                    (scope, arm, u, t, q, i)
                    for arm in ARMS
                    for i in range(1, repeats + 1)
                )
            if key["required"]:
                counts.append(set(key["required"]) <= set(run["ids"]))
                per_task[e, t, key["task"]] += counts[-1]
                if key["task"] in (0, 2):
                    source = key["required"][1 if key["task"] == 0 else 0]
                    decisive[e, t, key["task"]] += source in run["ids"]
        groups[e, t].append(
            (sum(counts), cell["build"]["ms"], [r["ms"] for r in cell["runs"]])
        )
    qa = unique(answers, ["scope", "engine", "user", "tier", "q", "trial"], expected)
    out = [
        "# Raw retrieval diagnostics",
        "",
        "Each cell has 20 timelines, 320 answerable queries and 360 timed searches. Full coverage requires every designated source in the first five results. Times are milliseconds on a shared host.",
        "",
        "|Component|Events|Full coverage|Median build|Median search|p95 search|",
        "|---|---:|---:|---:|---:|---:|",
    ]
    for e in ENGINES:
        for t in TIERS:
            totals, builds, times = zip(*groups[e, t])
            times = sorted(x for series in times for x in series)
            out.append(
                f"|{e}|{t}|{sum(totals)}/320 ({sum(totals) / 320:.1%})|{median(builds):.1f}|{median(times):.2f}|{times[math.ceil(0.95 * len(times)) - 1]:.2f}|"
            )
    out += [
        "",
        f"## Reader and judge ({scope})",
        "",
        "The judge sees no engine name. Citation equality is a separate mechanical check. A correct update can cite only the latest event and miss this stricter check.",
        "",
        "|User|Task|Tier|Trial|Arm|Judge pass|Exact source set|",
        "|---|---|---|---|---|---|---|",
    ]
    details = [
        "## Full coverage by task",
        "",
        "Each task has 20 instances per tier. Task numbers follow corpus.py.",
        "",
        "|Task|" + "|".join(f"{e} {t}" for e in ENGINES for t in TIERS) + "|",
        "|---|" + "---:|" * 9,
    ]
    for k in range(16):
        details.append(
            f"|{k}|"
            + "|".join(str(per_task[e, t, k]) for e in ENGINES for t in TIERS)
            + "|"
        )
    details += [
        "",
        "## Decisive source in the first five",
        "",
        "Each count is out of 20. The latest budget alone resolves task 0. The user's own role alone resolves task 2.",
        "",
        "|Component|Events|Latest budget|Own role|",
        "|---|---:|---:|---:|",
    ]
    for e in ENGINES:
        for t in TIERS:
            details.append(f"|{e}|{t}|{decisive[e, t, 0]}|{decisive[e, t, 2]}|")
    calls = defaultdict(list)
    for (_, arm, u, t, q, i), row in sorted(qa.items(), key=lambda p: p[0][2:]):
        plan, gold = plans[u]
        verdict, cited = score(row, plan, gold, cells, prompts)
        show = {True: "yes", False: "no", None: "unknown"}
        out.append(
            f"|{u}|{gold['truth'][q]['task']}|{t}|{i}|{arm}|{show[verdict]}|{show[cited]}|"
        )
        for name in ("reader", "judge", "previousReader"):
            if name in row:
                calls[name].append(row[name])
    out += [
        "",
        "## Model usage",
        "",
        "Missing usage is excluded from token sums. Elapsed time includes failed calls.",
        "",
        "|Stage|Calls|With usage|Input tokens|Cached input|Output tokens|Total call seconds|",
        "|---|---:|---:|---:|---:|---:|---:|",
    ]
    for name, group in calls.items():
        usage = [r["usage"] for r in group if r.get("usage")]
        fields = [
            sum(r.get(k, 0) for r in usage)
            for k in ("inputTokens", "cachedInputTokens", "outputTokens")
        ]
        out.append(
            "|"
            + "|".join(
                map(
                    str,
                    [
                        name,
                        len(group),
                        len(usage),
                        *fields,
                        round(sum(r["ms"] for r in group) / 1000, 2),
                    ],
                )
            )
            + "|"
        )
    out += ["", *details]
    return (
        "\n".join(
            (
                "<!-- prettier-ignore -->\n"
                if x.startswith("|") and not out[i - 1]
                else ""
            )
            + x
            for i, x in enumerate(out)
        )
        + "\n"
    )


if __name__ == "__main__":
    parser = argparse.ArgumentParser()
    parser.add_argument("--pack", type=Path)
    parser.add_argument("--dest", type=Path, default=HERE / "results")
    parser.add_argument("--scope", choices=["pilot", "all"], default="pilot")
    parser.add_argument("--repeats", type=int, choices=range(1, 6), default=1)
    args = parser.parse_args()
    dest = args.dest
    if args.pack:
        rows = [
            load(args.pack / f"{e}.{u}.{t}.json")
            for e in ENGINES
            for u in range(20)
            for t in TIERS
        ]
        answers = [load(f) for f in sorted(args.pack.glob(f"qa.{args.scope}.*.json"))]
    else:
        rows = lines(dest / "retrieval.jsonl")
        answers = lines(dest / "answers.jsonl")
    report = summarize(rows, answers, args.scope, args.repeats)
    if args.pack:
        dest.mkdir(exist_ok=True, parents=True)
        for name, data in [("retrieval", rows), ("answers", answers)]:
            (dest / f"{name}.jsonl").write_text("".join(encode(x) + "\n" for x in data))
        (dest / "report.md").write_text(report)
    else:
        check(report == (dest / "report.md").read_text(), "report drift")
    print(report)
