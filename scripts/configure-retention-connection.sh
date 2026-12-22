#!/usr/bin/env bash
set -euo pipefail
umask 077
[[ $(id -u) == 0 ]] || exit 1
dir=/etc/marketplace-retention
read -rp 'Host direto do PostgreSQL [db.ukfefrdaivqzxeeknmqr.supabase.co]: ' host
host=${host:-db.ukfefrdaivqzxeeknmqr.supabase.co}
[[ "$host" == db.ukfefrdaivqzxeeknmqr.supabase.co ]] || { echo 'Host não corresponde ao projeto homologado'; exit 1; }
read -rp 'Caminho absoluto do certificado CA oficial do Supabase já validado: ' ca
[[ "$ca" == /* && -s "$ca" ]] || exit 1
openssl x509 -in "$ca" -noout -checkend 0 >/dev/null
read -rsp 'Senha do role marketplace_retention_archive (não do postgres): ' pass
echo
[[ -n "$pass" ]] || exit 1
[[ "$pass" != *$'\n'* && "$pass" != *$'\r'* ]] || exit 1
if [[ "$ca" != "$dir/supabase-ca.crt" ]]; then
  install -m 0600 "$ca" "$dir/supabase-ca.crt"
fi
escaped=${pass//\\/\\\\}
escaped=${escaped//:/\\:}
printf '%s:5432:postgres:marketplace_retention_archive:%s\n' "$host" "$escaped" > "$dir/pgpass"
unset pass escaped
chmod 0600 "$dir/pgpass"
cat > "$dir/connection.env" <<EOF
PGHOST=$host
PGPORT=5432
PGDATABASE=postgres
PGUSER=marketplace_retention_archive
PGPASSFILE=$dir/pgpass
PGSSLROOTCERT=$dir/supabase-ca.crt
EOF
chmod 0600 "$dir/connection.env"
set -a
source "$dir/connection.env"
set +a
python3 /opt/marketplace-retention/retention-archive-vps.py preflight
