#!/usr/bin/env python3
"""Isolated model calls for this synthetic evaluation. Never log CLI diagnostics or credentials."""

import hashlib
import json
import os
import subprocess
import sys
import tempfile
import time
import uuid
from pathlib import Path

LUNA = "gpt-6-luna"
ASTRA = "gpt-6.3-astra"
ROOT = Path(__file__).resolve().parent
EFFORT = "medium"


def sha(text):
    return hashlib.sha256(text.encode()).hexdigest()


def write(path, data):
    path.parent.mkdir(parents=True, exist_ok=True)
    tmp = path.with_suffix("." + uuid.uuid4().hex)
    tmp.write_text(json.dumps(data, ensure_ascii=False) + "\n", encoding="utf8")
    tmp.replace(path)


def relevance_prompt(query, candidates):
    template = ROOT.parents[3] / "packages/prompts/templates/memory/relevance-decision.v1.2.md"
    relevance = json.loads(template.read_text())
    fields = {"query": query, "candidates": candidates}
    return "\n".join(
        [
            relevance["instructions"],
            "",
            "判断标准：",
            "- 值得想起：" + relevance["criteria"]["record"],
            "- 不值得想起：" + relevance["criteria"]["trash"],
            "",
            '仅输出合法 JSON：{"assessments":[{"id":"<candidate id>","confidence":0.0}]}，不要输出任何额外解释。',
            "",
            json.dumps(fields, ensure_ascii=False, indent=2),
        ]
    )


def execute(args, prompt, stage, *, scope=None, timeout=480):
    model = args[args.index("--model") + 1]
    if model != (ASTRA if stage == "judge" else LUNA):
        raise ValueError("unexpected model")
    run = Path(os.environ["RUN_DIR"]).resolve()
    cell = scope or os.environ["CELL"]
    stamp = time.time_ns()
    row = dict(cell=cell, stage=stage, model=model, effort=EFFORT, input=sha(prompt))
    receipt = run / "calls" / cell / f"{stamp}-{uuid.uuid4().hex}.json"
    details = {}
    if "--output-schema" in args:
        row["schema"] = sha(Path(args[args.index("--output-schema") + 1]).read_text())
    for arg in args:
        if arg.startswith("model_instructions_file="):
            row["instructions"] = sha(Path(json.loads(arg.split("=", 1)[1])).read_text())
    # Keep complete application inputs in private runs. Export only receipts,
    # synthetic outputs and the shared reader/judge payload reconstruction.
    if stage not in ("reader", "judge"):
        native = {"prompt": prompt}
        if "schema" in row:
            native["schema"] = Path(args[args.index("--output-schema") + 1]).read_text()
        if "instructions" in row:
            field = next(a for a in args if a.startswith("model_instructions_file="))
            native["instructions"] = Path(json.loads(field.split("=", 1)[1])).read_text()
        write(run / "prompts" / cell / receipt.name, native)
    start = time.monotonic()
    try:
        # HH supplies its own schema and instructions. Preserve them byte for byte.
        cmd = ["codex", "exec", "--ephemeral", "-c", f'model_reasoning_effort="{EFFORT}"', *args]
        env = {
            k: v for k, v in os.environ.items() if not k.startswith("CODEX_") or k == "CODEX_HOME"
        }
        result = subprocess.run(
            cmd, input=prompt, capture_output=True, text=True, timeout=timeout, env=env
        )
        # A transport error can precede a completed event with usage. Keep the
        # attempt rejected, but retain the reported tokens even on CLI failure.
        events = []
        malformed = False
        for line in result.stdout.splitlines():
            if not line.strip():
                continue
            try:
                event = json.loads(line)
            except json.JSONDecodeError:
                malformed = True
                continue
            if not isinstance(event, dict):
                malformed = True
                continue
            if event.get("type") == "turn.completed" and event.get("usage"):
                details = event["usage"]
            events.append(event)
        if result.returncode:
            # Do not publish the CLI's raw stderr or any native identifiers.
            diag = (result.stderr + result.stdout).lower()
            category = next(
                (
                    s
                    for s in (
                        "usage limit",
                        "rate limit",
                        "unsupported model",
                        "not supported",
                        "login required",
                        "invalid schema",
                        "unexpected argument",
                        "unauthorized",
                        "unknown feature",
                        "stream disconnected",
                        "out of credits",
                    )
                    if s in diag
                ),
                "inference failed",
            )
            raise RuntimeError(category)
        if malformed:
            raise RuntimeError("malformed event")
        final = None
        for event in events:
            if event["type"] in ("error", "turn.failed"):
                raise RuntimeError("failed turn")
            item = event.get("item", {})
            if item and item["type"] not in ("agent_message", "reasoning"):
                raise RuntimeError("unexpected tool type " + item["type"])
            if event["type"] == "item.completed" and item.get("type") == "agent_message":
                final = item.get("text")
        if not final:
            raise RuntimeError("empty answer")
        row.update(output=sha(final), ok=True)
        if stage not in ("reader", "judge"):
            row["response"] = final
        return result.stdout, final
    except Exception as e:
        row.update(ok=False, error=str(e) if isinstance(e, RuntimeError) else type(e).__name__)
        raise RuntimeError(row["error"]) from None
    finally:
        row["usage"] = {
            k: details.get(k) for k in ("input_tokens", "cached_input_tokens", "output_tokens")
        }
        row["ms"] = round((time.monotonic() - start) * 1000)
        write(receipt, row)


def infer(stage, prompt, schema=None, scope=None):
    with tempfile.TemporaryDirectory(prefix="snr-call-") as cwd:
        args = [
            "--ignore-user-config",
            "--skip-git-repo-check",
            "--sandbox",
            "read-only",
            "--json",
            "--color",
            "never",
            "--cd",
            cwd,
            "--model",
            ASTRA if stage == "judge" else LUNA,
            "-c",
            'developer_instructions=""',
            "-c",
            "project_doc_max_bytes=0",
            "-c",
            'approval_policy="never"',
            "-c",
            "suppress_unstable_features_warning=true",
            "-c",
            'web_search="disabled"',
            "--enable",
            "skip_host_skill_discovery",
        ]
        for name in (
            "apps",
            "memories",
            "multi_agent",
            "shell_tool",
            "unified_exec",
            "hooks",
            "computer_use",
            "browser_use",
            "view_image",
        ):
            args.extend(["--disable", name])
        if schema:
            file = Path(cwd) / "schema.json"
            file.write_text(json.dumps(schema, ensure_ascii=False))
            args.extend(["--output-schema", str(file)])
        return execute([*args, "-"], prompt, stage, scope=scope)[1]


if __name__ == "__main__":
    stage = sys.argv[1]
    if stage == "exec":
        print(execute(sys.argv[2:], sys.stdin.read(), "organize", timeout=560)[0], end="")
    else:
        req = json.load(sys.stdin)
        prompt = relevance_prompt(**req["prompt"]) if stage == "relevance" else req["prompt"]
        print(infer(stage, prompt, req.get("schema")), end="")
