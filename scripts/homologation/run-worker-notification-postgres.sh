#!/usr/bin/env bash
set -euo pipefail

# Run from the repository root with unshare -n. These firewall rules only affect that namespace.
test "$(readlink /proc/self/ns/net)" != "$(readlink /proc/1/ns/net)"
pg=${GMUD_PG_BIN:-/usr/lib/postgresql/16/bin}
share=${GMUD_PG_SHARE:-/usr/share/postgresql/16}
d=$(mktemp -d /tmp/gmud-notify-homolog.XXXXXXXX)
cleanup() {
  runuser -u nobody -- "$pg/pg_ctl" -D "$d/db" -m fast -w stop 2>/dev/null || true
  rm -rf -- "$d"
}
trap cleanup EXIT
chmod 0711 "$d"
install -d -m 0700 -o nobody -g nogroup "$d/db"
runuser -u nobody -- "$pg/initdb" -D "$d/db" -L "$share" --no-locale -A trust > "$d/init.log" 2>&1
openssl req -x509 -newkey rsa:2048 -nodes -days 2 -subj /CN=localhost -addext subjectAltName=DNS:localhost -keyout "$d/db/server.key" -out "$d/db/server.crt" 2>/dev/null
cp "$d/db/server.crt" "$d/ca.crt"
chown nobody:nogroup "$d/db/server.key" "$d/db/server.crt"
chmod 0600 "$d/db/server.key"
printf 'hostssl all all 127.0.0.1/32 scram-sha-256\n' > "$d/db/pg_hba.conf"
printf 'local all all trust\n' >> "$d/db/pg_hba.conf"
ip link set lo up
runuser -u nobody -- "$pg/pg_ctl" -D "$d/db" -l "$d/db/server.log" -o "-c ssl=on -h 127.0.0.1 -p 55471 -k $d/db" -w start
unset PGPASSWORD PGPASSFILE PGSERVICE PGSERVICEFILE PGHOSTADDR PGOPTIONS
export PGHOST="$d/db" PGPORT=55471 PGUSER=nobody PGDATABASE=postgres
export GMUD_LISTENER_CA="$d/ca.crt" GMUD_LISTENER_PASSWORD="$(openssl rand -hex 24)"
psql -Xq -v ON_ERROR_STOP=1 -v listener_password="$GMUD_LISTENER_PASSWORD" <<'SQL'
CREATE ROLE gmud_listener LOGIN NOINHERIT NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS CONNECTION LIMIT 1 PASSWORD :'listener_password';
GRANT CONNECT ON DATABASE postgres TO gmud_listener;
CREATE ROLE anon;
CREATE ROLE authenticated;
CREATE ROLE service_role;
REVOKE USAGE ON SCHEMA public FROM PUBLIC;
GRANT USAGE ON SCHEMA public TO service_role;
CREATE TABLE products(id uuid primary key);
CREATE TABLE config_marketplace_accounts(id uuid primary key);
CREATE TABLE marketplace_activities(id uuid primary key default gen_random_uuid(), marketplace text, status text, received_at timestamptz default now(), processing_error text, processed_at timestamptz, event_type text, raw_payload jsonb);
SQL
psql -Xq -v ON_ERROR_STOP=1 -f supabase/migrations/016_marketplace_activity_queue.sql -f supabase/migrations/037_outgoing_marketplace_activities.sql -f supabase/migrations/20261011222103_mercado_livre_picture_followup.sql
psql -Xq -v ON_ERROR_STOP=1 <<'SQL'
INSERT INTO marketplace_activities(marketplace,status) VALUES ('mercado_livre','queued');
INSERT INTO outgoing_marketplace_activities(destination,activity_type,sku) VALUES ('mercado_livre','stock_update','legacy');
SQL
psql -Xq -v ON_ERROR_STOP=1 -f supabase/migrations/20261218030142_marketplace_worker_queue_notifications.sql
tail -n +78 supabase/migrations/20261213184118_marketplace_worker_financial_refresh.sql | psql -Xq -v ON_ERROR_STOP=1
node --import tsx "./scripts/homologation/marketplace-worker-listener-postgres.mjs"
