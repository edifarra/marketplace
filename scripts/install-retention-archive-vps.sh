#!/usr/bin/env bash
set -euo pipefail
umask 077
[[ $(id -u) == 0 ]] || { echo "Run as root"; exit 1; }
cd "$(dirname "$0")"
command -v python3 >/dev/null
command -v psql >/dev/null
command -v systemctl >/dev/null
install -d -m 0700 /opt/marketplace-retention /etc/marketplace-retention /var/backups/gestao-marketplace/historico
install -m 0700 retention-archive-vps.py /opt/marketplace-retention/retention-archive-vps.py
install -m 0700 configure-retention-connection.sh /opt/marketplace-retention/configure-retention-connection.sh
cat > /etc/systemd/system/marketplace-retention-archive.service <<'UNIT'
[Unit]
Description=Marketplace.Tech - retenção com arquivo local
After=network-online.target
Wants=network-online.target

[Service]
Type=oneshot
User=root
UMask=0077
EnvironmentFile=/etc/marketplace-retention/connection.env
ExecStart=/usr/bin/python3 /opt/marketplace-retention/retention-archive-vps.py run
TimeoutStartSec=3600
NoNewPrivileges=true
ProtectSystem=strict
ProtectHome=true
PrivateTmp=true
PrivateDevices=true
ReadWritePaths=/var/backups/gestao-marketplace/historico
UNIT
cat > /etc/systemd/system/marketplace-retention-archive.timer <<'UNIT'
[Unit]
Description=Marketplace.Tech - agenda diária de retenção

[Timer]
OnCalendar=*-*-* 03:10:00 America/Sao_Paulo
Persistent=true
Unit=marketplace-retention-archive.service

[Install]
WantedBy=timers.target
UNIT
systemd-analyze verify /etc/systemd/system/marketplace-retention-archive.service /etc/systemd/system/marketplace-retention-archive.timer
systemctl daemon-reload
python3 /opt/marketplace-retention/retention-archive-vps.py init
echo "VPS_ARCHIVE_INITIALIZED; scheduler not activated; no Supabase changes"
