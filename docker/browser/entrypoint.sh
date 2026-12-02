#!/bin/sh
# The browser reaches the internet only (ADR 0005: network isolation is the SSRF guard). Its egress to
# private, loopback-range, link-local (cloud metadata) and CGNAT addresses is refused, so a page can't
# reach Postgres, Redis, the API, the Docker host or 169.254.169.254. Then it drops root and NET_ADMIN.
# ponytail: IPv4 only, because the compose network has no IPv6. Add ip6tables rules if it ever gets IPv6.
set -eu
iptables -A OUTPUT -o lo -j ACCEPT                                        # Docker's DNS at 127.0.0.11
iptables -A OUTPUT -m conntrack --ctstate ESTABLISHED,RELATED -j ACCEPT   # replies to the API's connections
for net in 0.0.0.0/8 10.0.0.0/8 100.64.0.0/10 127.0.0.0/8 169.254.0.0/16 172.16.0.0/12 192.168.0.0/16; do
  iptables -A OUTPUT -d "$net" -j REJECT
done
exec setpriv --reuid=pwuser --regid=pwuser --init-groups --bounding-set=-all \
  playwright run-server --port 3000 --host 0.0.0.0
