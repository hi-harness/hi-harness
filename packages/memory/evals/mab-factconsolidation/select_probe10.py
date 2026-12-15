#!/usr/bin/env python3
"""Select and freeze 10 representative conflict questions from MemoryAgentBench FactConsolidation (SH/MH, 6K/32K)."""

import json
import os
import re
import sys
from pathlib import Path

import pyarrow.parquet as pq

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

sys.path.insert(0, str(MAB_DIR))
from utils.eval_other_utils import chunk_text_into_sentences  # noqa: E402

# Curated 10-question stratified probe across SH/MH and 6K/32K.
# Each entry pins exact sub_dataset + question_index + verified gold hop chain(s).
SELECTED_SPEC = [
    # --- 6K Context (455 facts, 2 chunks) ---
    {
        "probe_id": "fc_sh_6k_q0",
        "sub_dataset": "factconsolidation_sh_6k",
        "question_index": 0,
        "tier": "6k",
        "hop_type": "SH",
        "conflict_pattern": "cross_chunk_1hop",
        "gold_chains": [
            {"hop": 1, "old_fid": 223, "new_fid": 310, "relation": "sport_associated"}
        ],
    },
    {
        "probe_id": "fc_sh_6k_q2",
        "sub_dataset": "factconsolidation_sh_6k",
        "question_index": 2,
        "tier": "6k",
        "hop_type": "SH",
        "conflict_pattern": "same_chunk_1hop",
        "gold_chains": [
            {"hop": 1, "old_fid": 100, "new_fid": 186, "relation": "created_in_country"}
        ],
    },
    {
        "probe_id": "fc_sh_6k_q15",
        "sub_dataset": "factconsolidation_sh_6k",
        "question_index": 15,
        "tier": "6k",
        "hop_type": "SH",
        "conflict_pattern": "cross_chunk_long_span_prior_conflict",
        "gold_chains": [
            {"hop": 1, "old_fid": 41, "new_fid": 435, "relation": "located_in_continent"}
        ],
    },
    {
        "probe_id": "fc_mh_6k_q1",
        "sub_dataset": "factconsolidation_mh_6k",
        "question_index": 1,
        "tier": "6k",
        "hop_type": "MH",
        "conflict_pattern": "2hop_cross_chunk_leaf_conflict",
        "gold_chains": [
            {"hop": 1, "old_fid": None, "new_fid": 175, "relation": "married_to"},
            {"hop": 2, "old_fid": 125, "new_fid": 450, "relation": "died_in_city"},
        ],
    },
    {
        "probe_id": "fc_mh_6k_q0",
        "sub_dataset": "factconsolidation_mh_6k",
        "question_index": 0,
        "tier": "6k",
        "hop_type": "MH",
        "conflict_pattern": "3hop_cascading_all_hops_updated",
        "gold_chains": [
            {"hop": 1, "old_fid": 107, "new_fid": 146, "relation": "author"},
            {"hop": 2, "old_fid": 164, "new_fid": 335, "relation": "married_to"},
            {"hop": 3, "old_fid": 294, "new_fid": 322, "relation": "citizen_of"},
        ],
    },
    # --- 32K Context (2,310 facts, 9 chunks) ---
    {
        "probe_id": "fc_sh_32k_q1",
        "sub_dataset": "factconsolidation_sh_32k",
        "question_index": 1,
        "tier": "32k",
        "hop_type": "SH",
        "conflict_pattern": "cross_chunk_very_long_span_c0_to_c7",
        "gold_chains": [
            {"hop": 1, "old_fid": 221, "new_fid": 2153, "relation": "plays_position"}
        ],
    },
    {
        "probe_id": "fc_sh_32k_q5",
        "sub_dataset": "factconsolidation_sh_32k",
        "question_index": 5,
        "tier": "32k",
        "hop_type": "SH",
        "conflict_pattern": "cross_chunk_prior_conflict_c1_to_c2",
        "gold_chains": [
            {"hop": 1, "old_fid": 502, "new_fid": 819, "relation": "capital_of"}
        ],
    },
    {
        "probe_id": "fc_sh_32k_q17",
        "sub_dataset": "factconsolidation_sh_32k",
        "question_index": 17,
        "tier": "32k",
        "hop_type": "SH",
        "conflict_pattern": "cross_chunk_long_span_c1_to_c6",
        "gold_chains": [
            {"hop": 1, "old_fid": 591, "new_fid": 1896, "relation": "married_to"}
        ],
    },
    {
        "probe_id": "fc_mh_32k_q2",
        "sub_dataset": "factconsolidation_mh_32k",
        "question_index": 2,
        "tier": "32k",
        "hop_type": "MH",
        "conflict_pattern": "3hop_cascading_c0_to_c7",
        "gold_chains": [
            {"hop": 1, "old_fid": 212, "new_fid": 677, "relation": "religion"},
            {"hop": 2, "old_fid": 319, "new_fid": 1953, "relation": "founded_by"},
            {"hop": 3, "old_fid": 1822, "new_fid": 2127, "relation": "born_in_city"},
        ],
    },
    {
        "probe_id": "fc_mh_32k_q7",
        "sub_dataset": "factconsolidation_mh_32k",
        "question_index": 7,
        "tier": "32k",
        "hop_type": "MH",
        "conflict_pattern": "2hop_lexical_gap_c1_to_c7",
        "gold_chains": [
            {"hop": 1, "old_fid": 481, "new_fid": 1890, "relation": "citizen_of"},
            {"hop": 2, "old_fid": 1195, "new_fid": 2084, "relation": "head_of_state"},
        ],
    },
]


def parse_facts(context: str):
    chunks = chunk_text_into_sentences(context, chunk_size=4096)
    fact_to_chunk = {}
    for ci, ch in enumerate(chunks):
        for m in re.finditer(r"(?:^|\s)(\d+)\.\s", ch):
            fact_to_chunk[int(m.group(1))] = ci
    facts = {}
    for line in context.splitlines():
        m = re.match(r"^(\d+)\.\s+(.*)$", line.strip())
        if m:
            fid = int(m.group(1))
            facts[fid] = {
                "fact_id": fid,
                "text": line.strip(),
                "body": m.group(2).strip(),
                "chunk_index": fact_to_chunk.get(fid, -1),
            }
    return chunks, facts


def main():
    table = pq.read_table(PARQUET_PATH)
    df = table.to_pandas()
    by_source = {row["metadata"]["source"]: row for _, row in df.iterrows()}

    assert by_source["factconsolidation_sh_6k"]["context"] == by_source["factconsolidation_mh_6k"]["context"]
    assert by_source["factconsolidation_sh_32k"]["context"] == by_source["factconsolidation_mh_32k"]["context"]

    contexts = {}
    for tier, src in [("6k", "factconsolidation_sh_6k"), ("32k", "factconsolidation_sh_32k")]:
        raw_ctx = by_source[src]["context"]
        chunks, facts = parse_facts(raw_ctx)
        contexts[tier] = {
            "source_ref": src,
            "num_facts": len(facts),
            "num_chunks_4096": len(chunks),
            "char_length": len(raw_ctx),
            "facts": facts,
        }

    questions = []
    for spec in SELECTED_SPEC:
        row = by_source[spec["sub_dataset"]]
        qi = spec["question_index"]
        tier_facts = contexts[spec["tier"]]["facts"]
        question = str(row["questions"][qi])
        answers = [str(a) for a in row["answers"][qi]]
        qa_pair_id = str(row["metadata"]["qa_pair_ids"][qi])

        resolved_chains = []
        for hop in spec["gold_chains"]:
            old_info = tier_facts[hop["old_fid"]] if hop["old_fid"] is not None else None
            new_info = tier_facts[hop["new_fid"]]
            resolved_chains.append(
                {
                    "hop": hop["hop"],
                    "relation": hop["relation"],
                    "old_fact": old_info,
                    "new_fact": new_info,
                }
            )

        # Verify answer appears in final hop's new_fact
        final_new_text = resolved_chains[-1]["new_fact"]["text"].lower()
        assert any(a.lower() in final_new_text for a in answers), (
            f"Answer {answers} missing from final fact {final_new_text}"
        )

        questions.append(
            {
                "probe_id": spec["probe_id"],
                "sub_dataset": spec["sub_dataset"],
                "question_index": qi,
                "qa_pair_id": qa_pair_id,
                "tier": spec["tier"],
                "hop_type": spec["hop_type"],
                "conflict_pattern": spec["conflict_pattern"],
                "question": question,
                "answers": answers,
                "gold_chains": resolved_chains,
            }
        )

    out_path = Path(__file__).parent / "probe10.json"
    payload = {
        "schema_version": 1,
        "dataset": "ai-hyz/MemoryAgentBench",
        "split": "Conflict_Resolution",
        "contexts": {
            tier: {
                "source_ref": info["source_ref"],
                "num_facts": info["num_facts"],
                "num_chunks_4096": info["num_chunks_4096"],
                "char_length": info["char_length"],
            }
            for tier, info in contexts.items()
        },
        "questions": questions,
    }
    out_path.write_text(json.dumps(payload, indent=2, ensure_ascii=False) + "\n", encoding="utf-8")
    print(f"Wrote {len(questions)} probe questions to {out_path}")
    for q in questions:
        last_hop = q["gold_chains"][-1]
        old_s = (
            f"f{last_hop['old_fact']['fact_id']}(c{last_hop['old_fact']['chunk_index']})"
            if last_hop["old_fact"]
            else "none"
        )
        new_s = f"f{last_hop['new_fact']['fact_id']}(c{last_hop['new_fact']['chunk_index']})"
        print(f"  {q['probe_id']}: {old_s} -> {new_s} | {q['question']} => {q['answers']}")


if __name__ == "__main__":
    main()
