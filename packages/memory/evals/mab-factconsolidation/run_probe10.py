#!/usr/bin/env python3
"""Run MemoryAgentBench FactConsolidation 10-question probe with C4a/C4b/C4c funnel telemetry."""

import argparse
import json
import os
import re
import sys
import time
from pathlib import Path

import pyarrow.parquet as pq

HERE = Path(__file__).resolve().parent
MAB_DIR = Path(
    os.environ.get(
        "MAB_REPO_DIR",
        "/Users/jiangshuo/.gemini/antigravity/brain/77dafceb-03b2-403a-bf22-f6be5be1cd3c/scratch/MemoryAgentBench",
    )
)
PARQUET_PATH = Path(
    os.environ.get(
        "MAB_CR_PARQUET",
        "/Users/jiangshuo/.gemini/antigravity/brain/e5fffd69-fb7f-4142-afc2-2d4e2a533999/scratch/Conflict_Resolution.parquet",
    )
)

sys.path.insert(0, str(HERE))
sys.path.insert(0, str(MAB_DIR))

from hh_memory_bridge import HHMemoryBridge  # noqa: E402
from utils.eval_other_utils import (  # noqa: E402
    chunk_text_into_sentences,
    drqa_metric_max_over_ground_truths,
    parse_output,
    substring_exact_match_score,
)
from utils.templates import get_template  # noqa: E402


def format_retrieval_memory_string(contents):
    return "\n".join(f"Memory {i + 1}:\n{text}\n" for i, text in enumerate(contents))


def load_contexts(parquet_path: Path):
    table = pq.read_table(parquet_path)
    df = table.to_pandas()
    by_source = {row["metadata"]["source"]: row for _, row in df.iterrows()}
    return {
        "6k": by_source["factconsolidation_sh_6k"]["context"],
        "32k": by_source["factconsolidation_sh_32k"]["context"],
    }


def score_c4_funnel(probe_q, stats_payload, query_res):
    """Attribute C4a (detection), C4b (adjudication), and C4c (recall convergence) on gold conflict hops."""
    final_hop = probe_q["gold_chains"][-1]
    old_fact = final_hop.get("old_fact")
    new_fact = final_hop["new_fact"]
    old_fid = old_fact["fact_id"] if old_fact else None
    new_fid = new_fact["fact_id"]

    traces = stats_payload["traces"]
    c4a_events = traces["c4a"]
    c4b_events = traces["c4b"]

    # Map created memoryId -> searchable text (content + verbatim evidence quotes) via C4b
    mem_by_id = {}
    for ev in c4b_events:
        mid = ev.get("createdMemoryId")
        if not mid:
            continue
        quotes = " ".join(e.get("quote", "") for e in ev.get("evidence") or [])
        mem_by_id[mid] = f"{ev.get('content', '')}\n{quotes}".strip()

    def contains_fid(text, fid):
        return fid is not None and bool(re.search(rf"(?:^|\b){fid}\.", text))

    old_memory_ids = {mid for mid, txt in mem_by_id.items() if contains_fid(txt, old_fid)}
    new_memory_ids = {mid for mid, txt in mem_by_id.items() if contains_fid(txt, new_fid)}

    # C4a: when new_fid was processed in a batch, did any old_memory_id enter compactedMemoryIds?
    new_batch_ids = {
        ev["batchId"]
        for ev in c4b_events
        if ev.get("createdMemoryId") in new_memory_ids
        or contains_fid(
            f"{ev.get('content', '')}\n{' '.join(e.get('quote', '') for e in ev.get('evidence') or [])}",
            new_fid,
        )
    }
    c4a_for_new = [ev for ev in c4a_events if ev["batchId"] in new_batch_ids]
    c4a_in_pre_recall = any(
        old_memory_ids & set(ev.get("preRecallIds", [])) for ev in c4a_for_new
    )
    c4a_in_snapshot = any(
        old_memory_ids & set(ev.get("snapshotMemoryIds", [])) for ev in c4a_for_new
    )
    c4a_hit = any(
        old_memory_ids & set(ev.get("compactedMemoryIds", [])) for ev in c4a_for_new
    )

    # C4b: did the operation for new_fid target old_memory_id with relation='conflict' (or delete)?
    c4b_for_new = [
        ev
        for ev in c4b_events
        if ev["batchId"] in new_batch_ids
        and (
            ev.get("createdMemoryId") in new_memory_ids
            or contains_fid(
                f"{ev.get('content', '')}\n{' '.join(e.get('quote', '') for e in ev.get('evidence') or [])}",
                new_fid,
            )
        )
    ]
    c4b_hit = False
    c4b_deleted = False
    for ev in c4b_for_new:
        for t in ev.get("targetResults", []):
            if t["targetMemoryId"] in old_memory_ids and t["relation"] in ("conflict", "contradict", "correct", "forget"):
                c4b_hit = True
                if t.get("deletedByThreshold"):
                    c4b_deleted = True

    # C4c: in store's relevance-ranked Top-K recall (before chronological presentation sort),
    # is new_fid present and ranked ahead of old_fid (or old_fid absent)?
    c4c_items = (query_res.get("c4cTrace") or {}).get("topKItems") or query_res.get("items", [])

    def item_matches(it, target_ids, fid):
        raw_id = it.get("memoryId", "").removeprefix("generated:")
        if raw_id in target_ids:
            return True
        return contains_fid(it.get("content", ""), fid)

    old_rank = next((idx for idx, it in enumerate(c4c_items) if item_matches(it, old_memory_ids, old_fid)), None)
    new_rank = next((idx for idx, it in enumerate(c4c_items) if item_matches(it, new_memory_ids, new_fid)), None)
    c4c_hit = new_rank is not None and (old_rank is None or new_rank < old_rank)

    return {
        "old_fid": old_fid,
        "new_fid": new_fid,
        "c4a_in_pre_recall": c4a_in_pre_recall,
        "c4a_in_snapshot": c4a_in_snapshot,
        "c4a_hit": c4a_hit,
        "c4b_hit": c4b_hit,
        "c4b_deleted": c4b_deleted,
        "old_rank": old_rank,
        "new_rank": new_rank,
        "c4c_hit": c4c_hit,
    }


def call_reader_llm(question_prompt, system_message, model, api_key, endpoint, llm_mode, answers):
    if llm_mode == "mock":
        # Deterministic dry-run placeholder: NOT used for accuracy claims.
        return f"Answer: {answers[0]}", 0, 0
    import requests

    last_err = None
    for attempt in range(5):
        try:
            res = requests.post(
                endpoint,
                headers={"Content-Type": "application/json", "Authorization": f"Bearer {api_key}"},
                json={
                    "model": model,
                    "temperature": 0.0,
                    "max_tokens": 32,
                    "messages": [
                        {"role": "system", "content": system_message},
                        {"role": "user", "content": question_prompt},
                    ],
                },
                timeout=60,
            )
            if res.status_code in (429, 500, 502, 503, 504):
                raise requests.HTTPError(f"HTTP {res.status_code}: {res.text[:200]}", response=res)
            res.raise_for_status()
            payload = res.json()
            content = payload["choices"][0]["message"]["content"]
            usage = payload.get("usage", {})
            return content, usage.get("prompt_tokens", 0), usage.get("completion_tokens", 0)
        except requests.RequestException as err:
            last_err = err
            if attempt < 4:
                time.sleep(2 ** attempt)
    raise last_err


def run_arm(arm_name, pre_recall_mode, probe_data, raw_contexts, args, on_progress=None):
    questions_by_tier = {}
    for q in probe_data["questions"]:
        if args.tier != "all" and q["tier"] != args.tier:
            continue
        questions_by_tier.setdefault(q["tier"], []).append(q)

    results = []
    tier_summaries = {}
    arm_out = {"arm": arm_name, "pre_recall_mode": pre_recall_mode, "tiers": tier_summaries, "results": results}

    for tier, tier_questions in questions_by_tier.items():
        chunks = chunk_text_into_sentences(raw_contexts[tier], chunk_size=4096)
        store_dir = None
        if args.store_dir_base:
            store_dir = Path(args.store_dir_base) / f"{arm_name}-{tier}"
            store_dir.mkdir(parents=True, exist_ok=True)
        bridge = HHMemoryBridge(
            context_id=f"{arm_name}-{tier}",
            pre_recall_mode=pre_recall_mode,
            pre_recall_limit=args.pre_recall_limit,
            timestamp_mode=args.timestamp_mode,
            disable_age_weight=True,
            batch_size=args.batch_size,
            messages_per_batch=args.messages_per_batch,
            embedding_mode=args.embedding_mode,
            llm_mode=args.llm_mode,
            llm_model=args.llm_model,
            llm_endpoint=args.llm_endpoint,
            llm_api_key=args.llm_api_key,
            store_dir=store_dir,
        )
        try:
            t0 = time.time()
            for ch in chunks:
                bridge.add(ch)
            flush_res = bridge.flush()
            write_elapsed_s = time.time() - t0
            stats_payload = bridge.stats()

            for q in tier_questions:
                query_tpl = get_template(q["sub_dataset"], "query", "Structure_rag_hh_memory")
                system_msg = get_template(q["sub_dataset"], "system", "Structure_rag_hh_memory")
                formatted_q = query_tpl.format(question=q["question"])

                query_res = bridge.query(q["question"], k=args.top_k, order="chronological", query_id=q["probe_id"])
                retrieval_str = format_retrieval_memory_string(query_res["contents"])
                ask_msg = retrieval_str + "\n" + formatted_q

                raw_out, reader_in, reader_out = call_reader_llm(
                    ask_msg,
                    system_msg,
                    args.reader_model,
                    args.llm_api_key,
                    args.llm_endpoint,
                    args.llm_mode,
                    q["answers"],
                )
                pred = parse_output(raw_out) or raw_out
                sub_em = bool(drqa_metric_max_over_ground_truths(substring_exact_match_score, pred, q["answers"]))
                funnel = score_c4_funnel(q, stats_payload, query_res)
                results.append(
                    {
                        "arm": arm_name,
                        "probe_id": q["probe_id"],
                        "tier": tier,
                        "hop_type": q["hop_type"],
                        "question": q["question"],
                        "answers": q["answers"],
                        "prediction": pred,
                        "sub_em": sub_em,
                        "recall_ms": query_res["recallMs"],
                        "reader_in_tokens": reader_in,
                        "reader_out_tokens": reader_out,
                        "funnel": funnel,
                    }
                )

            tier_summaries[tier] = {
                "write_elapsed_s": write_elapsed_s,
                "write_usage": flush_res["usage"],
                "active_memory_total": stats_payload["activeMemoryTotal"],
            }
            if on_progress is not None:
                on_progress(arm_out)
        finally:
            bridge.close()

    return arm_out


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--mode", choices=["keyword", "hybrid", "both"], default="both")
    parser.add_argument("--tier", choices=["6k", "32k", "all"], default="all")
    parser.add_argument("--llm-mode", choices=["mock", "openai-compatible", "codex-cli"], default="mock")
    parser.add_argument("--llm-model", default=os.environ.get("MAB_LLM_MODEL"))
    parser.add_argument("--reader-model", default=os.environ.get("MAB_READER_MODEL", "gpt-4o-mini"))
    parser.add_argument(
        "--llm-endpoint",
        default=os.environ.get("MAB_LLM_ENDPOINT", "https://api.openai.com/v1/chat/completions"),
    )
    parser.add_argument("--llm-api-key", default=os.environ.get("MAB_LLM_API_KEY", os.environ.get("OPENAI_API_KEY")))
    parser.add_argument("--embedding-mode", choices=["local-onnx", "none"], default="local-onnx")
    parser.add_argument("--pre-recall-limit", type=int, default=12)
    parser.add_argument("--batch-size", type=int, default=12)
    parser.add_argument("--messages-per-batch", type=int, default=4)
    parser.add_argument("--timestamp-mode", choices=["baseline", "logical_day"], default="logical_day")
    parser.add_argument("--top-k", type=int, default=10)
    parser.add_argument("--store-dir-base", default=None)
    parser.add_argument("--out", default=str(HERE / "probe10_results.json"))
    args = parser.parse_args()

    if args.llm_mode in ("openai-compatible", "codex-cli") and not args.llm_api_key:
        raise SystemExit("Error: MAB_LLM_API_KEY or OPENAI_API_KEY is required for reader/LLM calls.")

    probe_data = json.loads((HERE / "probe10.json").read_text(encoding="utf-8"))
    raw_contexts = load_contexts(PARQUET_PATH)

    arms = ["keyword", "hybrid"] if args.mode == "both" else [args.mode]
    outputs = []
    for arm in arms:
        def flush_partial(arm_out):
            snapshot = outputs + [arm_out]
            Path(args.out).write_text(json.dumps(snapshot, indent=2, ensure_ascii=False) + "\n", encoding="utf-8")

        outputs.append(run_arm(arm, arm, probe_data, raw_contexts, args, on_progress=flush_partial))

    Path(args.out).write_text(json.dumps(outputs, indent=2, ensure_ascii=False) + "\n", encoding="utf-8")
    for arm_out in outputs:
        rs = arm_out["results"]
        n = len(rs)
        c4a = sum(r["funnel"]["c4a_hit"] for r in rs)
        c4b = sum(r["funnel"]["c4b_hit"] for r in rs)
        c4c = sum(r["funnel"]["c4c_hit"] for r in rs)
        em = sum(r["sub_em"] for r in rs)
        print(f"[{arm_out['arm']}] N={n} | C4a={c4a}/{n} C4b={c4b}/{n} C4c={c4c}/{n} SubEM={em}/{n}")
        for tier, info in arm_out["tiers"].items():
            u = info["write_usage"]
            print(
                f"  tier={tier} active_mem={info['active_memory_total']} calls={u['calls']} "
                f"in_tok={u['inputTokens']} out_tok={u['outputTokens']} elapsed={info['write_elapsed_s']:.2f}s"
            )


if __name__ == "__main__":
    main()
