#!/usr/bin/env python3
"""Root-only reuse of the exact, existing protected pgpass entry. No output of secrets."""
import argparse
import os
from pathlib import Path
import re
import shlex
import stat
import subprocess
import tempfile

HOST="aws-1-us-east-2.pooler.supabase.com"
PORT="5432"
DB="postgres"
USER="postgres.ukfefrdaivqzxeeknmqr"
DIR=Path("/etc/marketplace-retention")

def parse_pgpass(line):
    parts=[""]
    escaped=False
    for ch in line:
        if escaped:
            parts[-1]+=ch
            escaped=False
        elif ch=="\\":
            escaped=True
        elif ch==":" and len(parts)<5:
            parts.append("")
        else:
            parts[-1]+=ch
    if escaped or len(parts)!=5:
        return None
    return parts

def encode(s):
    return s.replace("\\","\\\\").replace(":","\\:")

def atomic_write(path, data):
    fd,name=tempfile.mkstemp(prefix=".retention-",dir=path.parent)
    try:
        with os.fdopen(fd,"wb") as f:
            f.write(data)
            f.flush()
            os.fsync(f.fileno())
        os.replace(name,path)
    finally:
        if os.path.exists(name):
            os.unlink(name)

def main():
    p=argparse.ArgumentParser()
    p.add_argument("--ca",required=True)
    p.add_argument("--pgpass",default="/root/.pgpass")
    a=p.parse_args()
    if os.geteuid()!=0:
        raise ValueError("Root required")
    os.umask(0o077)
    if DIR.is_symlink() or DIR.stat().st_uid!=0 or DIR.stat().st_mode & 0o077:
        raise ValueError("Protected retention configuration directory required")
    backup=Path("/usr/local/sbin/backup-supabase.sh")
    if backup.is_symlink() or backup.stat().st_uid!=0 or backup.stat().st_mode & 0o077:
        raise ValueError("Backup script must be root-only")
    # Parse this known literal without sourcing or executing the backup script.
    match=re.search(r"(?m)^\s*CONNECTION\s*=(.*)$",backup.read_text())
    if not match:
        raise ValueError("Backup connection not found")
    literal=shlex.split(match.group(1))
    if len(literal)!=1:
        raise ValueError("Backup connection not a literal")
    args=dict(term.split("=",1) for term in shlex.split(literal[0]))
    if any(args.get(k)!=v for k,v in {"host":HOST,"port":PORT,"dbname":DB,"user":USER}.items()):
        raise ValueError("Backup target differs")
    original=Path(a.pgpass)
    st=original.stat()
    if original.is_symlink() or st.st_uid!=0 or not stat.S_ISREG(st.st_mode) or st.st_mode&0o077:
        raise ValueError("Original pgpass must be root-owned and private")
    wanted=[HOST,PORT,DB,USER]
    password=None
    for line in original.read_text().splitlines():
        if not line or line.startswith("#"):
            continue
        parsed=parse_pgpass(line)
        if parsed and all(x==y or x=="*" for x,y in zip(parsed[:4],wanted)):
            password=parsed[4]
            break
    if not password:
        raise ValueError("No matching pgpass entry")
    ca=Path(a.ca)
    cert=ca.read_bytes()
    if len(cert)>1024*1024 or b"PRIVATE KEY" in cert or b"-----BEGIN CERTIFICATE-----" not in cert:
        raise ValueError("Expected official PEM certificate")
    subprocess.run(["openssl","x509","-in",str(ca),"-noout","-checkend","0"],check=True,stdout=subprocess.DEVNULL,stderr=subprocess.DEVNULL)
    atomic_write(DIR/"supabase-ca.crt",cert)
    atomic_write(DIR/"pgpass",(":".join(encode(s) for s in wanted+[password])+"\n").encode())
    values={"MARKETPLACE_RETENTION_AUTH_MODE":"existing_admin_set_role","PGHOST":HOST,"PGPORT":PORT,"PGDATABASE":DB,"PGUSER":USER,"PGPASSFILE":str(DIR/"pgpass"),"PGSSLROOTCERT":str(DIR/"supabase-ca.crt")}
    env={k:v for k,v in os.environ.items() if not k.startswith("PG")}
    env.update(values,PGSSLMODE="verify-full",PGGSSENCMODE="disable",PGCONNECT_TIMEOUT="10")
    # Test exact identity and NOLOGIN role before making configuration available.
    proc=subprocess.run(["psql","-X","-qAt","-w","-v","ON_ERROR_STOP=1","-c","SET ROLE marketplace_retention_archive; SELECT current_user,session_user,(SELECT rolcanlogin FROM pg_roles WHERE rolname=current_user);"],env=env,capture_output=True,text=True,timeout=30)
    if proc.returncode or proc.stdout.strip()!="marketplace_retention_archive|postgres|f":
        raise RuntimeError("Verified TLS / SET ROLE preflight failed; no scheduler activated")
    atomic_write(DIR/"connection.env","".join(f"{k}={v}\n" for k,v in values.items()).encode())
    print("POOLER_TLS_ROLE_OK; credentials protected; no retention activated")

if __name__=="__main__":
    try:
        main()
    except Exception as exc:
        print("POOLER_SETUP_FAILED:",type(exc).__name__,"; no secret printed; no scheduler activated")
        raise SystemExit(1)
