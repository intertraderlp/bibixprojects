#!/bin/bash
# ── videovue.net deploy (NameHero cPanel) ────────────────────────────────────
# Run from the cPanel terminal:
#   cd ~/bibixprojects && git fetch origin main && git show FETCH_HEAD:videovue-proxy/deploy.sh > /tmp/vv.sh && bash /tmp/vv.sh
# To deploy a branch that is not merged yet, name it (fetch it the same way):
#   cd ~/bibixprojects && git fetch origin my-branch && git show FETCH_HEAD:videovue-proxy/deploy.sh > /tmp/vv.sh && bash /tmp/vv.sh my-branch
#
# What it does: resets the checkout to origin/<branch> (default main), restarts the videovue.net
# Node app (the proxy + static site), restarts the Bibix lsnode worker so the
# updated watch page is served, then smoke-checks videovue.net.
# No build step: the site and the watch page are plain files.

set -uo pipefail
ROOT="$HOME/bibixprojects"
BRANCH="${1:-main}"
say() { echo "[$(date '+%H:%M:%S')] $*"; }

# 1. Code
cd "$ROOT" || { say "FAIL: $ROOT not found"; exit 1; }
BEFORE=$(git rev-parse --short HEAD)
git fetch -q origin "$BRANCH" || { say "FAIL: git fetch $BRANCH"; exit 1; }
git reset -q --hard FETCH_HEAD || { say "FAIL: git reset"; exit 1; }
say "code ($BRANCH): $BEFORE -> $(git rev-parse --short HEAD) ($(git log -1 --format=%s | cut -c1-70))"
[ -f "$ROOT/videovue-proxy/site/index.html" ] || { say "FAIL: videovue-proxy/site missing after reset"; exit 1; }

# 1b. Backend dependencies (sharp for photo sets, geoip-country for banner targeting, …)
if command -v npm >/dev/null 2>&1; then
  (cd "$ROOT/backend" && npm install --omit=dev --no-audit --no-fund --loglevel=error >/dev/null 2>&1) && say "backend npm install OK" || say "WARNING: backend npm install failed — run it by hand: cd ~/bibixprojects/backend && npm install"
else
  say "WARNING: npm not on PATH — run: cd ~/bibixprojects/backend && npm install"
fi

# 2. Restart the videovue.net app (stateless, safe to restart). On this LiteSpeed
#    host `cloudlinux-selector restart` reports success without replacing the
#    running lsnode worker, so kill the worker outright (as for Bibix below);
#    LiteSpeed starts a fresh one on the next request.
PPIDS=$(pgrep -f "bibixprojects/videovue-proxy" || true)
if [ -n "$PPIDS" ]; then kill -9 $PPIDS 2>/dev/null || true; say "videovue.net worker killed: $(echo $PPIDS | tr '\n' ' ')"; else say "videovue.net: no worker running (starts on first request)"; fi
if command -v cloudlinux-selector >/dev/null 2>&1; then
  cloudlinux-selector restart --json --interpreter nodejs --domain videovue.net --app-root bibixprojects/videovue-proxy >/dev/null 2>&1 || true
fi
mkdir -p "$ROOT/videovue-proxy/tmp" && touch "$ROOT/videovue-proxy/tmp/restart.txt"

# 3. Restart Bibix (serves the watch page) — single-instance kill, as prod-deploy.sh does
PIDS=$(pgrep -f "lsnode:$HOME/bibixprojects/backend" || true)
if [ -n "$PIDS" ]; then kill -9 $PIDS 2>/dev/null || true; say "bibix lsnode killed: $(echo $PIDS | tr '\n' ' ')"; else say "bibix: no lsnode worker running (starts on first request)"; fi
for i in $(seq 1 12); do
  sleep 3
  OUT=$(curl -s --max-time 8 https://bibix.ailabstech.com/api/health 2>/dev/null || true)
  if echo "$OUT" | grep -q '"status":"ok"'; then say "bibix UP: $OUT"; break; fi
  [ "$i" = 12 ] && say "WARNING: bibix did not answer in time — check ~/bibixprojects/backend/stderr.log"
done

# 4. Smoke checks on videovue.net
sleep 2
code() { curl -s -o /dev/null -w '%{http_code}' --max-time 10 "$1" 2>/dev/null; }
say "home:            HTTP $(code https://videovue.net/)  (200 expected)"
say "features:        HTTP $(code https://videovue.net/features)  (200 expected)"
say "content policy:  HTTP $(code https://videovue.net/content-policy)  (200 expected)"
say "sitemap:         HTTP $(code https://videovue.net/sitemap.xml)  (200 expected)"
say "spanish home:    HTTP $(code https://videovue.net/es/)  (200 expected)"
say "arabic faq:      HTTP $(code https://videovue.net/ar/faq)  (200 expected)"
say "ads.txt:         HTTP $(code https://videovue.net/ads.txt)  (200 expected — 404 means the OLD proxy worker is still running)"
say "watch page:      HTTP $(code https://videovue.net/watch/test-link-check)  (404 expected; proves the proxy still forwards)"
curl -s -H 'Cache-Control: no-cache' --max-time 10 https://videovue.net/ 2>/dev/null | grep -q 'For adult creators' && say "home page content OK" || say "WARNING: home page does not look like the new site (old app still running? hard-refresh / check .htaccess)"
say "done"
