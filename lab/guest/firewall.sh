#!/usr/bin/env bash
# Guest firewall (run as root in the lab VM). Drops traffic to private
# networks from the guest and from its containers, except:
#   - DNS to the QEMU resolver,
#   - the model proxy user reaching OPENAI_UPSTREAM_HOST:PORT (optional),
#   - containers reaching the proxy on the Docker bridge gateway.
# Public internet (GitHub, npm, the Anthropic API) stays reachable.
set -euo pipefail
source /etc/test-elf-proxy/firewall.env  # OPENAI_UPSTREAM_HOST, OPENAI_UPSTREAM_PORT (may be empty)
PRIVATE="10.0.0.0/8 172.16.0.0/12 192.168.0.0/16 169.254.0.0/16 100.64.0.0/10"
PROXY_UID=$(id -u modelproxy)

iptables -N ELF-OUT 2>/dev/null || iptables -F ELF-OUT
iptables -A ELF-OUT -o lo -j RETURN
iptables -A ELF-OUT -o docker0 -j RETURN
iptables -A ELF-OUT -m conntrack --ctstate ESTABLISHED,RELATED -j RETURN
iptables -A ELF-OUT -d 10.0.2.3 -p udp --dport 53 -j RETURN
iptables -A ELF-OUT -d 10.0.2.3 -p tcp --dport 53 -j RETURN
if [ -n "${OPENAI_UPSTREAM_HOST:-}" ]; then
  iptables -A ELF-OUT -m owner --uid-owner "$PROXY_UID" -d "$OPENAI_UPSTREAM_HOST" -p tcp --dport "$OPENAI_UPSTREAM_PORT" -j RETURN
fi
for net in $PRIVATE; do iptables -A ELF-OUT -d "$net" -j REJECT; done
iptables -C OUTPUT -j ELF-OUT 2>/dev/null || iptables -I OUTPUT 1 -j ELF-OUT

# Containers -> anything private (forwarded traffic).
iptables -N DOCKER-USER 2>/dev/null || true
iptables -F DOCKER-USER
iptables -A DOCKER-USER -m conntrack --ctstate ESTABLISHED,RELATED -j RETURN
iptables -A DOCKER-USER -i docker0 -d 10.0.2.3 -p udp --dport 53 -j RETURN
iptables -A DOCKER-USER -i docker0 -d 10.0.2.3 -p tcp --dport 53 -j RETURN
for net in $PRIVATE; do iptables -A DOCKER-USER -i docker0 -d "$net" -j REJECT; done
iptables -A DOCKER-USER -j RETURN

# Containers -> the guest itself: only the proxy port.
iptables -N ELF-IN 2>/dev/null || iptables -F ELF-IN
iptables -A ELF-IN -m conntrack --ctstate ESTABLISHED,RELATED -j RETURN
iptables -A ELF-IN -p tcp --dport 8090 -j RETURN
iptables -A ELF-IN -j REJECT
iptables -C INPUT -i docker0 -j ELF-IN 2>/dev/null || iptables -I INPUT 1 -i docker0 -j ELF-IN
echo "firewall applied"
