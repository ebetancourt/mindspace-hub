#!/bin/sh
# The browser reaches the internet only (ADR 0005: network isolation is the SSRF guard). Its egress to
# private, loopback-range, link-local (cloud metadata) and CGNAT addresses is refused, so a page can't
# reach Postgres, Redis, the API, the Docker host or 169.254.169.254. Then it drops root and NET_ADMIN.
# IPv4 only: docker-compose.yml turns IPv6 off in this container.
set -eu
iptables -A OUTPUT -o lo -d 127.0.0.11 -j ACCEPT                          # Docker's DNS
iptables -A OUTPUT -o lo -m owner --uid-owner 0 -j ACCEPT                 # the healthcheck (root); Chromium runs as pwuser
iptables -A OUTPUT -m conntrack --ctstate ESTABLISHED,RELATED -j ACCEPT   # replies to the API's connections
for net in 0.0.0.0/8 10.0.0.0/8 100.64.0.0/10 127.0.0.0/8 169.254.0.0/16 172.16.0.0/12 192.168.0.0/16 198.18.0.0/15; do
  iptables -A OUTPUT -d "$net" -j REJECT
done
exec setpriv --reuid=pwuser --regid=pwuser --init-groups --bounding-set=-all \
  playwright run-server --port 3000 --host 0.0.0.0
