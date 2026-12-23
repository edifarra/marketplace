#!/usr/bin/env python3
"""Durable, local retention archive. No credentials or payloads on stdout."""
import argparse
import datetime
import fcntl
import hashlib
import json
import os
from pathlib import Path
import re
import secrets
import select
import sqlite3
import stat
import subprocess
import sys
import tempfile
import time
import uuid

DEFAULT_DB = "/var/backups/gestao-marketplace/historico/marketplace_archive.sqlite"
ROLE = "marketplace_retention_archive"
POOLER_HOST = "aws-1-us-east-2.pooler.supabase.com"
POOLER_USER = "postgres.ukfefrdaivqzxeeknmqr"
POOLER_MODE = "existing_admin_set_role"
SOURCES = [
    ("public", "marketplace_activities", "id"),
    ("public", "outgoing_marketplace_activities", "id"),
    ("public", "marketplace_activity_history", "id"),
    ("public", "outgoing_marketplace_activity_history", "id"),
    ("public", "pipeline_runs", "id"),
    ("public", "pipeline_logs", "id"),
    ("cron", "job_run_details", "runid"),
]
IDENT = re.compile(r"^[a-z][a-z0-9_]{0,62}$")
HEX = re.compile(r"^[0-9a-f]{64}$")


def sha(s):
    return hashlib.sha256(s.encode("utf-8")).hexdigest()


def ident(s):
    if not isinstance(s, str) or not IDENT.fullmatch(s):
        raise ValueError("Invalid source or rule identifier")
    return s


def sqlstr(s):
    # Only validated identifier, UUID or SHA strings enter interpolated SQL.
    return "'" + s.replace("'", "''") + "'"


def now():
    return datetime.datetime.now(datetime.timezone.utc).isoformat()


def table_name(schema, table):
    return "archive__" + ident(schema) + "__" + ident(table)


def prepare_dir(path):
    path.parent.mkdir(parents=True, exist_ok=True, mode=0o700)
    if path.parent.is_symlink() or path.is_symlink():
        raise ValueError("Archive must not be a symbolic link")
    if path.parent.stat().st_mode & 0o077:
        raise ValueError("Archive directory must have mode 0700")
    if path.exists() and path.stat().st_mode & 0o077:
        raise ValueError("Archive file must have mode 0600")


def connect(path):
    prepare_dir(path)
    db = sqlite3.connect(path, isolation_level=None, timeout=15)
    os.chmod(path, 0o600)
    db.execute("PRAGMA journal_mode=DELETE")
    db.execute("PRAGMA synchronous=FULL")
    db.execute("PRAGMA foreign_keys=ON")
    db.executescript("""
    CREATE TABLE IF NOT EXISTS archive_sources(
      source_schema TEXT NOT NULL, source_table TEXT NOT NULL,
      key_column TEXT NOT NULL, archive_table TEXT NOT NULL UNIQUE,
      PRIMARY KEY(source_schema,source_table));
    CREATE TABLE IF NOT EXISTS archive_batches(
      batch_id TEXT PRIMARY KEY, rule_key TEXT NOT NULL,
      archived_at TEXT NOT NULL, row_count INTEGER NOT NULL,
      manifest_sha256 TEXT NOT NULL, result_json TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS archive_entries(
      batch_id TEXT NOT NULL REFERENCES archive_batches(batch_id),
      seq INTEGER NOT NULL, archive_table TEXT NOT NULL,
      source_key TEXT NOT NULL, operation TEXT NOT NULL,
      payload_sha256 TEXT NOT NULL, PRIMARY KEY(batch_id,seq));
    CREATE INDEX IF NOT EXISTS archive_batches_date ON archive_batches(archived_at);
    """)
    return db


def ensure_source(db, schema, table, key):
    dest = table_name(schema, table)
    ident(key)
    existing = db.execute("SELECT key_column,archive_table FROM archive_sources WHERE source_schema=? AND source_table=?", (schema, table)).fetchone()
    if existing and existing != (key, dest):
        raise ValueError("Source key or destination changed; review required")
    db.execute("INSERT INTO archive_sources VALUES(?,?,?,?) ON CONFLICT(source_schema,source_table) DO NOTHING", (schema, table, key, dest))
    # Unique registry guards potential delimiter collisions.
    db.execute(f'''CREATE TABLE IF NOT EXISTS "{dest}" (
      source_key TEXT NOT NULL, operation TEXT NOT NULL,
      payload_sha256 TEXT NOT NULL, payload_json TEXT NOT NULL,
      archived_at TEXT NOT NULL, first_batch_id TEXT NOT NULL REFERENCES archive_batches(batch_id),
      PRIMARY KEY(source_key,operation,payload_sha256))''')
    db.execute(f'CREATE INDEX IF NOT EXISTS "{dest}__date" ON "{dest}"(archived_at)')
    db.execute(f'CREATE INDEX IF NOT EXISTS "{dest}__batch" ON "{dest}"(first_batch_id)')
    return dest


def validate(meta, rows):
    uuid.UUID(meta["batch_id"])
    ident(meta["rule_key"])
    if len(rows) != meta["rows"] or not HEX.fullmatch(meta["manifest_sha256"]):
        raise ValueError("Invalid count or manifest")
    lines = []
    for seq, r in enumerate(rows, 1):
        if r["seq"] != seq:
            raise ValueError("Noncontiguous archive sequence")
        for field in ("source_schema", "source_table", "key_column"):
            ident(r[field])
        if r["operation"] not in ("delete", "update"):
            raise ValueError("Unexpected operation")
        if sha(r["payload_json"]) != r["payload_sha256"]:
            raise ValueError("Payload SHA mismatch")
        # Parse with exact numerics for key checks, keep text verbatim.
        from decimal import Decimal
        payload = json.loads(r["payload_json"], parse_float=Decimal, parse_int=Decimal)
        key = json.loads(r["source_key"], parse_float=Decimal, parse_int=Decimal)
        if key is None or payload.get(r["key_column"]) != key:
            raise ValueError("Source identity mismatch")
        lines.append(f"{seq}:{r['source_schema']}.{r['source_table']}:{r['key_column']}:{r['source_key']}:{r['operation']}:{r['payload_sha256']}")
    if sha("\n".join(lines)) != meta["manifest_sha256"]:
        raise ValueError("Batch SHA mismatch")


def archive(db, meta, rows):
    validate(meta, rows)
    batch = meta["batch_id"]
    ts = now()
    db.execute("BEGIN IMMEDIATE")
    try:
        db.execute("INSERT INTO archive_batches VALUES(?,?,?,?,?,?)", (batch, meta["rule_key"], ts, len(rows), meta["manifest_sha256"], json.dumps(meta["result"], ensure_ascii=False)))
        for r in rows:
            dest = ensure_source(db, r["source_schema"], r["source_table"], r["key_column"])
            key = (r["source_key"], r["operation"], r["payload_sha256"])
            db.execute(f'INSERT INTO "{dest}" VALUES(?,?,?,?,?,?) ON CONFLICT(source_key,operation,payload_sha256) DO NOTHING', (*key, r["payload_json"], ts, batch))
            db.execute("INSERT INTO archive_entries VALUES(?,?,?,?,?,?)", (batch, r["seq"], dest, *key))
        db.execute("COMMIT")
    except BaseException:
        db.execute("ROLLBACK")
        raise
    # Re-read committed SQLite data; no PG acknowledgment before verification.
    verified = []
    entries = db.execute("SELECT seq,archive_table,source_key,operation,payload_sha256 FROM archive_entries WHERE batch_id=? ORDER BY seq", (batch,)).fetchall()
    for seq, dest, key, op, digest in entries:
        schema, table, key_col = db.execute("SELECT source_schema,source_table,key_column FROM archive_sources WHERE archive_table=?", (dest,)).fetchone()
        if dest != table_name(schema, table):
            raise ValueError("Unexpected archive path")
        payload, = db.execute(f'SELECT payload_json FROM "{dest}" WHERE source_key=? AND operation=? AND payload_sha256=?', (key, op, digest)).fetchone()
        verified.append(dict(seq=seq, source_schema=schema, source_table=table, key_column=key_col, source_key=key, operation=op, payload_sha256=digest, payload_json=payload))
    validate(meta, verified)


class Psql:
    """One TLS-verified connection per execution; rollback on any failure."""
    def __enter__(self):
        env = os.environ.copy()
        # No URI or password on command line. Protected libpq config only.
        for k in ("PGPASSWORD", "PGOPTIONS", "PGSERVICE", "PGSERVICEFILE", "PGHOSTADDR", "PGREQUIREAUTH", "PGSSLNEGOTIATION"):
            env.pop(k, None)
        pooler = env.get("MARKETPLACE_RETENTION_AUTH_MODE") == POOLER_MODE
        if pooler:
            if os.geteuid() != 0 or env.get("PGUSER") != POOLER_USER or env.get("PGHOST") != POOLER_HOST or env.get("PGPORT") != "5432":
                raise ValueError("Expected root-only existing session pooler")
        elif env.get("PGUSER") != ROLE:
            raise ValueError("Dedicated PGUSER required")
        if not env.get("PGHOST") or not env.get("PGPASSFILE") or not env.get("PGSSLROOTCERT") or env.get("PGDATABASE") != "postgres":
            raise ValueError("Protected PostgreSQL connection configuration required")
        pgpass = Path(env["PGPASSFILE"])
        ca = Path(env["PGSSLROOTCERT"])
        if pgpass.is_symlink() or not stat.S_ISREG(pgpass.stat().st_mode) or pgpass.stat().st_mode & 0o077:
            raise ValueError("PGPASSFILE must be private")
        if pooler and (pgpass.stat().st_uid != 0 or ca.is_symlink() or ca.stat().st_uid != 0 or ca.stat().st_mode & 0o022):
            raise ValueError("Pooler credentials and CA must remain root-owned")
        env.update(PGSSLMODE="verify-full", PGGSSENCMODE="disable", PGCONNECT_TIMEOUT="10", PGCLIENTENCODING="UTF8", PGAPPNAME="marketplace-retention-archive", LC_ALL="C")
        self.err = tempfile.TemporaryFile()
        self.proc = subprocess.Popen(["psql", "-X", "-qAt", "-w", "-v", "ON_ERROR_STOP=1"], env=env, stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=self.err)
        self.buf = b""
        try:
            # libpq verify-full must succeed before any SQL. Session pooler port 5432
            # keeps one server session; pg_stat_ssl refers to the backend leg, not
            # the verified VPS-to-pooler connection.
            if pooler:
                initial = self.one("SELECT json_build_object('role',current_user,'session_role',session_user)::text;")
                if initial != {"role":"postgres", "session_role":"postgres"}:
                    raise ValueError("Unexpected session pooler identity")
                self.query("SET ROLE marketplace_retention_archive;")
                status = self.one("SELECT json_build_object('role',current_user,'session_role',session_user,'login',(SELECT rolcanlogin FROM pg_roles WHERE rolname=current_user))::text;")
                if status != {"role":ROLE,"session_role":"postgres","login":False}:
                    raise ValueError("Expected dedicated NOLOGIN role after SET ROLE")
            else:
                status = self.one("SELECT json_build_object('role',current_user,'ssl',coalesce((SELECT ssl FROM pg_stat_ssl WHERE pid=pg_backend_pid()),false))::text;")
                if status != {"role": ROLE, "ssl": True}:
                    raise ValueError("Unexpected database role or TLS state")
            self.query("SET statement_timeout='120s'; SET idle_in_transaction_session_timeout='180s';")
            return self
        except BaseException:
            self.__exit__(None, None, None)
            raise

    def query(self, sql):
        marker = "end_" + secrets.token_hex(16)
        self.proc.stdin.write((sql + "\n\\echo " + marker + "\n").encode())
        self.proc.stdin.flush()
        result = []
        deadline = time.monotonic() + 150
        while True:
            if b"\n" in self.buf:
                line, self.buf = self.buf.split(b"\n", 1)
                if line == marker.encode():
                    return result
                result.append(line.decode("utf-8"))
                continue
            left = deadline - time.monotonic()
            if left <= 0 or not select.select([self.proc.stdout], [], [], left)[0]:
                raise TimeoutError("PostgreSQL response timeout")
            chunk = os.read(self.proc.stdout.fileno(), 65536)
            if not chunk:
                raise RuntimeError("PostgreSQL session ended; no further commit issued")
            self.buf += chunk

    def one(self, sql):
        lines = self.query(sql)
        if len(lines) != 1:
            raise RuntimeError("Expected exactly one PostgreSQL result")
        return json.loads(lines[0])

    def __exit__(self, *args):
        if self.proc.poll() is None:
            try:
                self.proc.stdin.close()
                self.proc.wait(timeout=3)
            except (subprocess.TimeoutExpired, BrokenPipeError):
                self.proc.kill()
                self.proc.wait()
        self.proc.stdout.close()
        self.err.close()


def run_batch(pg, db, rule, preview=False):
    rule_key = ident(rule["rule_key"])
    limit = min(int(rule["batch_limit"]), 10) if preview else int(rule["batch_limit"])
    if not 1 <= limit <= 2000:
        raise ValueError("Invalid registered limit")
    pg.query("BEGIN;")
    meta = pg.one(f"SELECT private.retention_archive_run({sqlstr(rule_key)},{limit})::text;")
    rows = [json.loads(s) for s in pg.query("SELECT row_to_json(r)::text FROM private.retention_archive_rows() r ORDER BY seq;")]
    if meta["rule_key"] != rule_key:
        raise ValueError("Unexpected rule")
    archive(db, meta, rows)
    if preview:
        pg.query("ROLLBACK;")
        return len(rows)
    # SQLite COMMIT and verification already happened; only now ACK then COMMIT.
    batch = str(uuid.UUID(meta["batch_id"]))
    digest = meta["manifest_sha256"]
    ack = pg.one(f"SELECT private.retention_archive_ack({sqlstr(batch)}::uuid,{len(rows)},{sqlstr(digest)})::text;")
    if ack != dict(acknowledged=True, batch_id=batch, rows=len(rows), manifest_sha256=digest):
        raise ValueError("ACK mismatch")
    pg.query("COMMIT;")
    return len(rows)


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("mode", choices=["init", "preflight", "preview", "run", "inspect"])
    parser.add_argument("--db", default=DEFAULT_DB)
    args = parser.parse_args()
    os.umask(0o077)
    path = Path(args.db).absolute()
    prepare_dir(path)
    with open(path.parent / ".retention.lock", "a") as lock:
        fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
        db = connect(path)
        try:
            for source in SOURCES:
                ensure_source(db, *source)
            if args.mode in ("init", "inspect"):
                counts = {}
                for schema, table, _ in db.execute("SELECT source_schema,source_table,key_column FROM archive_sources ORDER BY 1,2"):
                    dest = table_name(schema, table)
                    counts[schema+"."+table] = db.execute(f'SELECT count(*) FROM "{dest}"').fetchone()[0]
                print(json.dumps({"mode":args.mode,"integrity":db.execute("PRAGMA quick_check").fetchone()[0],"sources":counts}))
                return
            with Psql() as pg:
                plan = pg.one("SELECT private.retention_archive_plan()::text;")
                for source in plan["sources"]:
                    ensure_source(db, source["source_schema"], source["source_table"], source["key_column"])
                if args.mode == "preflight":
                    print(json.dumps({"mode":"preflight","active":plan["active"],"sources":len(plan["sources"]),"rules":len(plan["rules"]),"tls":True}))
                    return
                if args.mode == "preview":
                    if plan["active"]:
                        raise ValueError("Preview only before cutover")
                    with tempfile.TemporaryDirectory(prefix="retention-preview-", dir=path.parent) as tmp:
                        preview_db = connect(Path(tmp) / "preview.sqlite")
                        try:
                            for rule in plan["rules"]:
                                n = run_batch(pg, preview_db, rule, preview=True)
                                print(json.dumps({"mode":"preview","rule":rule["rule_key"],"verified_rows":n,"postgres_rolled_back":True}))
                        finally:
                            preview_db.close()
                    return
                if not plan["active"]:
                    print("ARCHIVE_NOT_ACTIVE: no retention executed")
                    return
                for rule in plan["rules"]:
                    for _ in range(min(int(rule["max_batches"]), 100)):
                        n = run_batch(pg,db,rule)
                        print(json.dumps({"mode":"run","rule":rule["rule_key"],"archived_rows":n,"committed":True}), flush=True)
                        if n == 0:
                            break
        finally:
            db.close()


if __name__ == "__main__":
    try:
        main()
    except Exception as e:
        # No raw DB exception text, credentials, message bodies or payloads.
        print("RETENTION_FAILED: " + type(e).__name__ + "; unconfirmed transactions are rolled back", file=sys.stderr)
        sys.exit(1)
