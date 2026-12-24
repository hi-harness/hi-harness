import argparse
import json
import subprocess
import sys
from collections import defaultdict
from pathlib import Path
import numpy as np

ARMS = [
    ("arm1_no_memory", "Arm 1: No-Memory"),
    ("arm2_full_context", "Arm 2: Full-Context"),
    ("arm3_bm25", "Arm 3: 官方 BM25"),
    ("arm4_raw_hybrid", "Arm 4: 纯原文索引(等预算)"),
    ("arm5_gen_nograph", "Arm 5: 原文+总结(图谱关, 等预算)"),
    ("arm6_gen_graph", "Arm 6: 原文+总结(图谱开, 等预算)"),
    ("arm7_product", "Arm 7: 产品默认配置"),
]


def paired_bootstrap_ci(scores_a, scores_b, n_boot=10000, seed=42):
    rng = np.random.default_rng(seed)
    diff = np.asarray(scores_a, dtype=float) - np.asarray(scores_b, dtype=float)
    idx = rng.integers(0, len(diff), size=(n_boot, len(diff)))
    means = diff[idx].mean(axis=1)
    lo, hi = np.percentile(means, [2.5, 97.5])
    p = float(2 * min((means <= 0).mean(), (means >= 0).mean()))
    return float(diff.mean()), float(lo), float(hi), min(1.0, p)


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--lme_dir", required=True)
    parser.add_argument("--ref", required=True)
    parser.add_argument("--run_dir", required=True)
    args = parser.parse_args()

    run_dir = Path(args.run_dir)
    hyp_dir = run_dir / "hyp"
    runs_data = json.loads((run_dir / "runs.json").read_text(encoding="utf-8"))
    all_records = runs_data["allArmRecords"]

    eval_labels = {}
    active_arms = [(k, lbl) for k, lbl in ARMS if all_records.get(k)]
    for arm_key, _ in active_arms:
        repeats = sorted({rec["repeat"] for rec in all_records[arm_key]})
        for r in repeats:
            hyp_file = hyp_dir / f"{arm_key}_r{r}.jsonl"
            res_file = hyp_dir / f"{arm_key}_r{r}.jsonl.eval-results-gpt-4o"
            if not res_file.exists():
                subprocess.run(
                    [sys.executable, "src/evaluation/evaluate_qa.py", "gpt-4o", str(hyp_file.resolve()), str(Path(args.ref).resolve())],
                    cwd=args.lme_dir,
                    check=True,
                )
            for line in res_file.read_text(encoding="utf-8").splitlines():
                if not line.strip():
                    continue
                row = json.loads(line)
                eval_labels[(arm_key, r, row["question_id"])] = bool(row["autoeval_label"]["label"])

    ref_items = json.loads(Path(args.ref).read_text(encoding="utf-8"))
    qids = [x["question_id"] for x in ref_items]
    q_meta = {x["question_id"]: x for x in ref_items}
    stratum_of = lambda qid: "abstention (*_abs)" if qid.endswith("_abs") else q_meta[qid]["question_type"]

    summary = {"reader_mode": runs_data.get("readerMode"), "arms": {}}
    arm_q_means = {}
    for arm_key, arm_label in active_arms:
        recs = all_records[arm_key]
        repeats = sorted({rec["repeat"] for rec in recs})
        q_scores = [float(np.mean([1.0 if eval_labels[(arm_key, r, qid)] else 0.0 for r in repeats])) for qid in qids]
        arm_q_means[arm_key] = q_scores
        by_stratum = defaultdict(list)
        for qid, sc in zip(qids, q_scores):
            by_stratum[stratum_of(qid)].append(sc)
        summary["arms"][arm_key] = {
            "label": arm_label,
            "acc_mean": float(np.mean(q_scores)),
            "injected_tokens_mean": float(np.mean([r["injected_tokens"] for r in recs])),
            "tool_calls_mean": float(np.mean([r.get("tool_calls", 0) for r in recs])),
            "t_retrieval_p50": float(np.percentile([r["t_retrieval_ms"] for r in recs], 50)),
            "t_e2e_p50": float(np.percentile([r["t_e2e_ms"] for r in recs], 50)),
            "by_stratum": {k: float(np.mean(v)) for k, v in by_stratum.items()},
        }
        s = summary["arms"][arm_key]
        print(f"{arm_label:30s} | Acc={s['acc_mean']*100:5.1f}% | InjTok={s['injected_tokens_mean']:7.0f} | Tools={s['tool_calls_mean']:4.1f} | E2E p50={s['t_e2e_p50']:5.0f}ms")

    (run_dir / "summary.json").write_text(json.dumps(summary, indent=2, ensure_ascii=False), encoding="utf-8")


if __name__ == "__main__":
    main()
