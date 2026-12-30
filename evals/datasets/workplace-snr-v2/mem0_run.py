"""Raw events, no generation. Use Mem0's public add/search operations."""

import json
import os
import sys
import tempfile
import time
from pathlib import Path

os.environ["MEM0_TELEMETRY"] = "False"
import numpy as np
import onnxruntime as ort
from mem0 import Memory
from tokenizers import Tokenizer

from corpus import TIERS, sha, write


class GTE:
    def __init__(self, root):
        opts = ort.SessionOptions()
        opts.intra_op_num_threads = 2
        self.model = ort.InferenceSession(
            str(root / "onnx/model_quantized.onnx"),
            opts,
            providers=["CPUExecutionProvider"],
        )
        self.tok = Tokenizer.from_file(str(root / "tokenizer.json"))
        self.tokens = 0

    def embed(self, text, memory_action=None):
        tokens = self.tok.encode(text).ids
        self.tokens += len(tokens)
        ids = np.array([tokens], dtype=np.int64)
        batch = {
            "input_ids": ids,
            "attention_mask": np.ones_like(ids),
            "token_type_ids": np.zeros_like(ids),
        }
        vector = self.model.run(
            None, {i.name: batch[i.name] for i in self.model.get_inputs()}
        )[0][0, 0]
        return (vector / np.linalg.norm(vector)).tolist()


def main(root, users):
    encoder = GTE(Path(os.environ["GTE"]))
    for user in users:
        plan = json.loads((root / f"{user}.input.json").read_text())
        for n in TIERS:
            dest = root / f"mem0.{user}.{n}.json"
            if dest.exists():
                continue
            rows = plan["streams"][str(n)]
            with tempfile.TemporaryDirectory() as tmp:
                # No remote provider calls. Mem0 requires an LLM configuration even with infer=False.
                t = time.perf_counter()
                memory = Memory.from_config(
                    {
                        "history_db_path": tmp + "/history.db",
                        "vector_store": {
                            "provider": "qdrant",
                            "config": {
                                "path": tmp + "/store",
                                "embedding_model_dims": 512,
                            },
                        },
                        "embedder": {
                            "provider": "openai",
                            "config": {
                                "api_key": "unused-local",
                                "embedding_dims": 512,
                            },
                        },
                        "llm": {
                            "provider": "openai",
                            "config": {
                                "api_key": "unused-local",
                                "openai_base_url": "http://127.0.0.1:1/v1",
                            },
                        },
                    }
                )
                memory.embedding_model = encoder
                encoder.tokens = 0
                refs = {}
                for row in rows:
                    added = memory.add(
                        row["time"] + " " + row["text"], user_id=str(user), infer=False
                    )["results"]
                    assert len(added) == 1
                    refs[added[0]["id"]] = row["id"]
                build = {
                    "ms": (time.perf_counter() - t) * 1000,
                    "embeddingTokens": encoder.tokens,
                    "events": len(refs),
                    "llmCalls": 0,
                }
                runs = []
                for question in plan["questions"]:
                    t = time.perf_counter()
                    encoder.tokens = 0
                    hits = memory.search(
                        question, filters={"user_id": str(user)}, top_k=5, rerank=False
                    )["results"]
                    runs.append(
                        {
                            "ids": [refs[h["id"]] for h in hits],
                            "ms": (time.perf_counter() - t) * 1000,
                            "embeddingTokens": encoder.tokens,
                            "llmCalls": 0,
                        }
                    )
                memory.vector_store.client.close()
                write(
                    dest,
                    {
                        "inputHash": sha(plan),
                        "engine": "mem0",
                        "user": user,
                        "tier": n,
                        "build": build,
                        "runs": runs,
                    },
                )
                print(user, n, round(build["ms"]), flush=True)


if __name__ == "__main__":
    main(Path(sys.argv[1]), map(int, sys.argv[2:]))
