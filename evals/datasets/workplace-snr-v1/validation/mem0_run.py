"""Use Mem0's native extraction, update, entity and search paths with an isolated Qdrant."""

import importlib.metadata
import json
import os
import sys
import tempfile
from pathlib import Path
from time import monotonic

from inference import ROOT, write


def run(tier):
    if importlib.metadata.version("mem0ai") != "2.2.1":
        raise RuntimeError("Use the pinned Mem0 distribution")
    queries = json.loads((ROOT / "questions.json").read_text())
    rows = list(map(json.loads, (ROOT / f"stream-{tier}.jsonl").read_text().splitlines()))
    assert len(rows) == tier and len(queries) == 18
    with tempfile.TemporaryDirectory(prefix="snr-mem0-") as tmp:
        os.environ["HOME"] = tmp
        os.environ["MEM0_DIR"] = tmp
        from mem0 import Memory

        service = {
            "api_key": os.environ["BRIDGE_AUTH"],
            "openai_base_url": os.environ["BRIDGE_URL"],
        }
        memory = Memory.from_config(
            {
                "llm": {
                    "provider": "openai",
                    "config": {**service, "model": "gpt-6-luna", "temperature": 0.0},
                },
                "embedder": {
                    "provider": "openai",
                    "config": {**service, "model": "towing/gte-small-zh", "embedding_dims": 512},
                },
                "vector_store": {
                    "provider": "qdrant",
                    "config": {
                        "path": tmp + "/qdrant",
                        "on_disk": True,
                        "embedding_model_dims": 512,
                    },
                },
                "history_db_path": tmp + "/history.db",
            }
        )
        start = monotonic()
        user = "eval_user"
        ops = []
        try:
            for index in range(0, tier, 10):
                batch = rows[index : index + 10]
                messages = [
                    {"role": "user", "content": f"[{r['time']}] [chat / user] {r['text']}"}
                    for r in batch
                ]
                result = memory.add(
                    messages,
                    user_id=user,
                    infer=True,
                    metadata={"batch_end_turn": index + len(batch), "timestamp": batch[-1]["time"]},
                )
                ops.append(len(result["results"]))
                print("Mem0", tier, index + len(batch), ops[-1], flush=True)
            stored = memory.get_all(filters={"user_id": user}, top_k=10000)["results"]
            assert 0 < len(stored) < 10000
            build = {
                "ms": round(1000 * (monotonic() - start)),
                "active": len(stored),
                "operations": ops,
            }
            recall = []
            for q in queries:
                start = monotonic()
                items = memory.search(q, filters={"user_id": user}, top_k=5)["results"]
                latency = round((monotonic() - start) * 1000, 2)
                assert len(items) <= 5
                context = "\n".join(f"[{i}] {x['memory']}" for i, x in enumerate(items, 1))
                recall.append({"context": context, "count": len(items), "ms": latency})
            write(
                Path(os.environ["RUN_DIR"]) / f"mem0-{tier}.json",
                {"engine": "mem0", "tier": tier, "build": build, "recall": recall},
            )
        finally:
            memory.vector_store.client.close()


if __name__ == "__main__":
    run(int(sys.argv[1]))
