# Chromium for browser sessions (ADR 0005): `playwright run-server`, which the API and worker drive over
# BROWSER_WS_URL. The version must match playwright-core in apps/server/package.json.
FROM mcr.microsoft.com/playwright:v1.65.0-noble
RUN apt-get update && apt-get install -y --no-install-recommends iptables && rm -rf /var/lib/apt/lists/* \
  && npm install -g playwright@1.65.0
COPY entrypoint.sh /entrypoint.sh
ENTRYPOINT ["/entrypoint.sh"]
