import argparse
import json
import random
from collections import defaultdict
from pathlib import Path
import numpy as np
from rank_bm25 import BM25Okapi


def dcg(relevances, k):
    relevances = np.asarray(relevances, dtype=float)[:k]
    if relevances.size:
        return float(relevances[0] + np.sum(relevances[1:] / np.log2(np.arange(2, relevances.size + 1))))
    return 0.0


def ndcg(rankings, correct_docs, corpus_ids, k=10):
    relevances = [1 if doc_id in correct_docs else 0 for doc_id in corpus_ids]
    sorted_relevances = [relevances[idx] for idx in rankings[:k]]
    ideal_relevance = sorted(relevances, reverse=True)
    ideal_dcg = dcg(ideal_relevance, k)
    actual_dcg = dcg(sorted_relevances, k)
    return 0.0 if ideal_dcg == 0 else actual_dcg / ideal_dcg


def evaluate_retrieval(rankings, correct_docs, corpus_ids, k=10):
    recalled_docs = set(corpus_ids[idx] for idx in rankings[:k])
    recall_any = float(any(doc in recalled_docs for doc in correct_docs))
    recall_all = float(all(doc in recalled_docs for doc in correct_docs))
    return recall_any, recall_all, ndcg(rankings, correct_docs, corpus_ids, k)


def eval_bm25_entry(entry, include_assistant=True):
    if entry["question_id"].endswith("_abs"):
        return None
    corpus, corpus_ids = [], []
    for sess_id, sess in zip(entry["haystack_session_ids"], entry["haystack_sessions"]):
        if include_assistant:
            text = "\n".join(f"{t['role']}: {t['content']}" for t in sess)
            has_ans = any(t.get("has_answer") for t in sess)
        else:
            text = " ".join(t["content"] for t in sess if t["role"] == "user")
            has_ans = any(t.get("has_answer") for t in sess if t["role"] == "user")
        corpus.append(text)
        corpus_ids.append(sess_id.replace("answer", "noans") if ("answer" in sess_id and not has_ans) else sess_id)

    correct_docs = sorted(set(cid for cid in corpus_ids if "answer" in cid))
    if not correct_docs:
        return None
    bm25 = BM25Okapi([doc.split(" ") for doc in corpus])
    rankings = np.argsort(bm25.get_scores(entry["question"].split(" ")))[::-1]
    metrics = {}
    for k in [1, 3, 5, 10]:
        r_any, r_all, n_any = evaluate_retrieval(rankings, correct_docs, corpus_ids, k=k)
        metrics[f"recall_any@{k}"] = r_any
        metrics[f"recall_all@{k}"] = r_all
        metrics[f"ndcg_any@{k}"] = n_any
    return {"metrics": metrics, "correct_docs": correct_docs, "top10_ids": [corpus_ids[i] for i in rankings[:10]]}


def compute_allocation(n):
    if n == 10:
        return {
            "single-session-user": 1,
            "single-session-assistant": 1,
            "single-session-preference": 1,
            "multi-session": 2,
            "temporal-reasoning": 2,
            "knowledge-update": 2,
            "abstention": 1,
        }
    if n == 60:
        return {
            "single-session-user": 7,
            "single-session-assistant": 7,
            "single-session-preference": 5,
            "multi-session": 12,
            "temporal-reasoning": 12,
            "knowledge-update": 8,
            "abstention": 9,
        }
    # General stratified allocation (>=1 per stratum, ~10-15% abstention)
    n_abs = max(1, round(n * 0.1))
    rem = n - n_abs
    weights = {
        "temporal-reasoning": 127,
        "multi-session": 121,
        "knowledge-update": 72,
        "single-session-user": 64,
        "single-session-assistant": 56,
        "single-session-preference": 30,
    }
    total_w = sum(weights.values())
    alloc = {k: max(1, int(rem * w / total_w)) for k, w in weights.items()}
    while sum(alloc.values()) < rem:
        for k in sorted(weights, key=lambda x: weights[x], reverse=True):
            if sum(alloc.values()) >= rem:
                break
            alloc[k] += 1
    alloc["abstention"] = n_abs
    return alloc


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--in_file", required=True)
    parser.add_argument("--n", type=int, default=10)
    parser.add_argument("--seed", type=int, default=42)
    parser.add_argument("--out_dir", required=True)
    args = parser.parse_args()

    out_dir = Path(args.out_dir)
    out_dir.mkdir(parents=True, exist_ok=True)
    data = json.loads(Path(args.in_file).read_text(encoding="utf-8"))

    strata = defaultdict(list)
    abs_items = []
    for x in data:
        if x["question_id"].endswith("_abs"):
            abs_items.append(x)
        else:
            strata[x["question_type"]].append(x)

    rng = random.Random(args.seed)
    alloc = compute_allocation(args.n)
    picked = []
    for qt, k in alloc.items():
        pool = sorted(abs_items if qt == "abstention" else strata[qt], key=lambda x: x["question_id"])
        picked.extend(rng.sample(pool, k))

    ids_meta = {
        "seed": args.seed,
        "n": args.n,
        "allocation": alloc,
        "question_ids": [x["question_id"] for x in picked],
    }
    (out_dir / f"probe{args.n}_ids.json").write_text(json.dumps(ids_meta, indent=2), encoding="utf-8")
    (out_dir / f"probe{args.n}_data.json").write_text(json.dumps(picked, ensure_ascii=False), encoding="utf-8")

    bm25_out = {}
    for x in picked:
        bm25_out[x["question_id"]] = {
            "official_user_only": eval_bm25_entry(x, include_assistant=False),
            "all_roles": eval_bm25_entry(x, include_assistant=True),
        }
    (out_dir / f"probe{args.n}_bm25.json").write_text(json.dumps(bm25_out, indent=2), encoding="utf-8")
    print(f"Wrote probe{args.n}_ids.json, probe{args.n}_data.json, probe{args.n}_bm25.json to {out_dir}")


if __name__ == "__main__":
    main()
