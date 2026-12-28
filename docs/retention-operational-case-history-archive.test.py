"""Receiver smoke test on a disposable SQLite file only; never uses a PG connection."""
import importlib.util
import json
import os
from pathlib import Path
import tempfile
import uuid

root = Path(__file__).resolve().parents[1]
script = Path(os.environ.get("GMUD_TEST_ARCHIVER_PATH", root / "scripts/retention-archive-vps.py"))
spec = importlib.util.spec_from_file_location("retention_receiver", script)
receiver = importlib.util.module_from_spec(spec)
spec.loader.exec_module(receiver)

items = [
    ("marketplace_activities", "update", {"id": str(uuid.uuid4()), "status": "processed", "locked_at": "2026-12-10T11:00:00Z", "raw_payload": {"order_id": "SYNTHETIC", "details": [1, 2, 3]}}),
    ("marketplace_case_observations", "update", {"id": str(uuid.uuid4()), "snapshot": {"current_actions": [{"code": "test"}], "refund_amount": "10.50", "return_milestones": []}}),
    ("marketplace_case_actions", "delete", {"id": str(uuid.uuid4()), "action_code": "test"}),
    ("marketplace_case_deadlines", "delete", {"id": str(uuid.uuid4()), "value": "2026-12-10"}),
]
rows = []
for ix,(name,op,payload) in enumerate(items,1):
    raw = json.dumps(payload,ensure_ascii=False)
    rows.append(dict(seq=ix,source_schema="public",source_table=name,key_column="id",
        source_key=json.dumps(payload["id"]),operation=op,payload_json=raw,payload_sha256=receiver.sha(raw)))
digest = receiver.sha("\n".join(f"{r['seq']}:{r['source_schema']}.{r['source_table']}:{r['key_column']}:{r['source_key']}:{r['operation']}:{r['payload_sha256']}" for r in rows))
meta=dict(batch_id=str(uuid.uuid4()),rule_key="retention_messages_7_30d",rows=len(rows),manifest_sha256=digest,result={"test":True})
with tempfile.TemporaryDirectory(prefix="gmud-retention-") as tmp:
    db=receiver.connect(Path(tmp)/"test.sqlite")
    receiver.archive(db,meta,rows)
    for r in rows:
        name=receiver.table_name(r["source_schema"],r["source_table"])
        found=db.execute(f'SELECT payload_json FROM "{name}" WHERE source_key=?',(r["source_key"],)).fetchone()
        assert found==(r["payload_json"],)
    # Retry with a new batch retains the original exact OLD payload once.
    receiver.archive(db,{**meta,"batch_id":str(uuid.uuid4())},rows)
    for r in rows:
        name=receiver.table_name(r["source_schema"],r["source_table"])
        assert db.execute(f'SELECT count(*) FROM "{name}"').fetchone()[0]==1
    assert db.execute("SELECT count(*) FROM archive_entries").fetchone()[0]==2*len(rows)
    try:
        receiver.archive(db,{**meta,"batch_id":str(uuid.uuid4()),"manifest_sha256":"0"*64},rows)
    except ValueError:
        pass
    else:
        raise AssertionError("Invalid manifest accepted")
    assert db.execute("SELECT count(*) FROM archive_batches").fetchone()[0]==2
    assert db.execute("PRAGMA quick_check").fetchone()[0]=="ok"
    db.close()
print("SQLITE_RECEIVER_OK: original payloads, source creation, duplicate replay, SHA rejection and integrity")
