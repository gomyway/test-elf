#!/usr/bin/env bash
# One-time guest setup (root). Expects /etc/test-elf-proxy/{proxy.env,firewall.env}
# and, for Claude, /etc/test-elf-proxy/anthropic.key to exist.
set -euo pipefail
id modelproxy >/dev/null 2>&1 || useradd --system --no-create-home --shell /usr/sbin/nologin modelproxy
install -d -o modelproxy -g modelproxy -m 0750 /var/log/test-elf-proxy
chown root:modelproxy /etc/test-elf-proxy /etc/test-elf-proxy/* && chmod 0750 /etc/test-elf-proxy && chmod 0640 /etc/test-elf-proxy/*
install -m 0755 "$(dirname "$0")/model-proxy.py" /usr/local/bin/test-elf-model-proxy
install -m 0755 "$(dirname "$0")/firewall.sh" /usr/local/sbin/test-elf-firewall
cat > /etc/systemd/system/test-elf-model-proxy.service <<'UNIT'
[Unit]
Description=Test Elf narrow model route
After=docker.service
Requires=docker.service
[Service]
User=modelproxy
EnvironmentFile=/etc/test-elf-proxy/proxy.env
ExecStart=/usr/bin/python3 /usr/local/bin/test-elf-model-proxy
Restart=always
[Install]
WantedBy=multi-user.target
UNIT
cat > /etc/systemd/system/test-elf-firewall.service <<'UNIT'
[Unit]
Description=Test Elf guest firewall
After=docker.service
Requires=docker.service
[Service]
Type=oneshot
ExecStart=/usr/local/sbin/test-elf-firewall
RemainAfterExit=yes
[Install]
WantedBy=multi-user.target
UNIT
systemctl daemon-reload
systemctl enable --now test-elf-firewall test-elf-model-proxy
systemctl restart test-elf-model-proxy
