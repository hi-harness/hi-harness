"""Run the Linger adapter in a new private Unix-socket-only PostgreSQL cluster."""

import os
import re
import subprocess
import sys
import tempfile
from pathlib import Path

HERE = Path(__file__).resolve().parent


def memory_schema(root):
    text = (root / "apps/teamhub/migrations/00852_baseline.sql").read_text()
    statements = re.findall(
        r"^(?:CREATE SCHEMA memory_index;|(?:CREATE TABLE |ALTER TABLE ONLY |CREATE (?:UNIQUE )?INDEX \w+ ON )memory_index\.(?!tracking_items\b)[^;]+;)",
        text,
        re.M,
    )
    if sum(s.startswith("CREATE TABLE") for s in statements) != 7:
        raise ValueError("Unexpected Linger memory schema")
    return "\n".join(statements)


def main(tier):
    root = Path(os.environ["LINGER_ROOT"]).resolve()
    loader = root / "apps/node-services/node_modules/tsx/dist/loader.mjs"
    ddl = memory_schema(root)
    with tempfile.TemporaryDirectory(prefix="snr-", dir="/tmp") as work:
        env = {k: v for k, v in os.environ.items() if not k.startswith("PG")}
        env.update(
            PGHOST=work, PGUSER="snr", PGPORT="54831", PGDATABASE="postgres", CELL=f"linger-{tier}"
        )
        data = str(Path(work) / "data")

        def run(*args, **kwargs):
            subprocess.run(args, check=True, env=env, **kwargs)

        run(
            "initdb",
            "-D",
            data,
            "-U",
            "snr",
            "--auth-local=trust",
            "--auth-host=reject",
            "--no-locale",
            "-E",
            "UTF8",
            stdout=subprocess.DEVNULL,
        )
        run(
            "pg_ctl",
            "-D",
            data,
            "-l",
            work + "/server.log",
            "-o",
            f"-c listen_addresses='' -k {work} -p 54831",
            "-w",
            "start",
        )
        try:
            run("psql", "-X", "-v", "ON_ERROR_STOP=1", "-q", input=ddl, text=True)
            run(env["NODE_LINGER"], "--import", str(loader), str(HERE / "linger.mjs"), str(tier))
        finally:
            run("pg_ctl", "-D", data, "-m", "fast", "-w", "stop")


if __name__ == "__main__":
    main(int(sys.argv[1]))
