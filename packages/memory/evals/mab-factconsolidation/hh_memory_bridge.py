"""Python stdio client for the Node @hh/memory MemoryAgentBench bridge."""

import json
import os
import subprocess
from pathlib import Path

SENTINEL = "@@HH_MEM@@ "
DEFAULT_BRIDGE_PATH = Path(__file__).resolve().parent / "mab_bridge.mjs"


class HHMemoryBridge:
    """Owns the Node subprocess running @hh/memory + SQLite + local-onnx embedding."""

    def __init__(
        self,
        context_id="default",
        pre_recall_mode="hybrid",
        pre_recall_limit=12,
        timestamp_mode="logical_day",
        disable_age_weight=True,
        batch_size=12,
        messages_per_batch=4,
        embedding_mode="local-onnx",
        llm_mode=None,
        llm_model=None,
        llm_endpoint=None,
        llm_api_key=None,
        store_dir=None,
    ):
        bridge_path = Path(os.environ.get("HH_MEMORY_BRIDGE", str(DEFAULT_BRIDGE_PATH))).resolve()
        # hi-harness repo root is 5 levels above packages/memory/evals/mab-factconsolidation/mab_bridge.mjs
        repo_root = Path(os.environ.get("HH_HARNESS_ROOT", str(bridge_path.parents[4]))).resolve()
        self.proc = subprocess.Popen(
            ["node", str(bridge_path)],
            cwd=str(repo_root),
            stdin=subprocess.PIPE,
            stdout=subprocess.PIPE,
            stderr=subprocess.PIPE,
            text=True,
            encoding="utf-8",
            bufsize=1,
        )
        init_payload = {
            "op": "init",
            "contextId": context_id,
            "preRecallMode": pre_recall_mode,
            "preRecallLimit": pre_recall_limit,
            "timestampMode": timestamp_mode,
            "disableAgeWeight": disable_age_weight,
            "batchSize": batch_size,
            "messagesPerBatch": messages_per_batch,
            "embeddingMode": embedding_mode,
        }
        if llm_mode is not None:
            init_payload["llmMode"] = llm_mode
        if llm_model is not None:
            init_payload["llmModel"] = llm_model
        if llm_endpoint is not None:
            init_payload["llmEndpoint"] = llm_endpoint
        if llm_api_key is not None:
            init_payload["llmApiKey"] = llm_api_key
        if store_dir is not None:
            init_payload["storeDir"] = str(store_dir)
        self.init_info = self._call(init_payload)

    def _call(self, payload):
        assert self.proc.stdin is not None and self.proc.stdout is not None
        self.proc.stdin.write(json.dumps(payload, ensure_ascii=False) + "\n")
        self.proc.stdin.flush()
        while True:
            line = self.proc.stdout.readline()
            if not line:
                code = self.proc.poll()
                stderr_tail = self.proc.stderr.read() if self.proc.stderr else ""
                raise RuntimeError(f"hh_memory bridge exited unexpectedly (code={code}): {stderr_tail[-500:]}")
            if not line.startswith(SENTINEL):
                continue
            res = json.loads(line[len(SENTINEL) :].strip())
            if not res.get("ok"):
                raise RuntimeError(f"hh_memory bridge error: {res.get('error')}")
            return res

    def add(self, chunk):
        return self._call({"op": "memorize", "chunk": chunk})

    def flush(self):
        return self._call({"op": "flush"})

    def query(self, text, k=10, order="chronological", query_id="q"):
        return self._call(
            {"op": "query", "query": text, "topK": k, "order": order, "queryId": query_id}
        )

    def stats(self):
        return self._call({"op": "stats"})

    def close(self):
        try:
            if self.proc.poll() is None:
                self._call({"op": "close"})
        except Exception:
            pass
        try:
            if self.proc.stdin:
                self.proc.stdin.close()
            self.proc.wait(timeout=15)
        except Exception:
            self.proc.kill()
