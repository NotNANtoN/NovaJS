#!/usr/bin/env bash
# Quick read-only health, deploy-version, and live ffa_mega bot roster checker
# for the deployed NovaJS Linode instance.
#
# Reads non-secret connection config from local .env (gitignored):
#   NOVAJS_LIVE_HOST=root@<linode-ip>
#   NOVAJS_LIVE_URL=http://<linode-ip>
#   NOVAJS_LIVE_CONTAINER=novajs-novajs-1
#
# Usage:
#   ./scripts/check_live_linode.sh
#   bun run live:status

set -euo pipefail

SCRIPT_DIR="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)"
REPO_ROOT="$(cd -- "$SCRIPT_DIR/.." && pwd)"

if [[ -f "$REPO_ROOT/.env" ]]; then
  set -a
  # shellcheck disable=SC1091
  source "$REPO_ROOT/.env"
  set +a
fi

LIVE_HOST="${NOVAJS_LIVE_HOST:-}"
LIVE_URL="${NOVAJS_LIVE_URL:-}"
LIVE_CONTAINER="${NOVAJS_LIVE_CONTAINER:-novajs-novajs-1}"

if [[ -z "$LIVE_HOST" ]]; then
  echo "ERROR: NOVAJS_LIVE_HOST is not set. Add NOVAJS_LIVE_HOST=root@<ip> to $REPO_ROOT/.env" >&2
  exit 1
fi

echo "=== 1. GitHub Actions Latest Deploy ==="
if command -v gh >/dev/null 2>&1; then
  gh run list -R NotNANtoN/NovaJS --limit 3 --json databaseId,displayTitle,status,conclusion,createdAt \
    --template '{{range .}}  {{.conclusion}}{{"\t"}}{{.status}}{{"\t"}}{{.createdAt}}{{"\t"}}{{.displayTitle}}{{"\n"}}{{end}}' 2>/dev/null || echo "  (gh unavailable)"
else
  echo "  (gh CLI not installed)"
fi

echo ""
echo "=== 2. Public Readiness Endpoint ==="
if [[ -n "$LIVE_URL" ]]; then
  HTTP_CODE="$(curl -sS -o /dev/null -w "%{http_code}" --connect-timeout 5 --max-time 10 "${LIVE_URL%/}/__novajs_health" || echo "ERR")"
  echo "  ${LIVE_URL%/}/__novajs_health -> HTTP $HTTP_CODE"
fi

echo ""
echo "=== 3. Container, Image & Live ffa_mega Bot Balance ($LIVE_HOST) ==="
ssh -o BatchMode=yes -o ConnectTimeout=8 "$LIVE_HOST" "LIVE_CONTAINER='$LIVE_CONTAINER' bash -s" << 'REMOTE_EOF'
set -euo pipefail
docker ps --format "  {{.Names}}  |  {{.Status}}  |  image={{.Image}}"
IMG_DIGEST="$(docker inspect "$LIVE_CONTAINER" --format '{{.Image}}' 2>/dev/null || echo unknown)"
IMG_CREATED="$(docker inspect "$IMG_DIGEST" --format '{{.Created}}' 2>/dev/null || echo unknown)"
BUILD_COMMIT="$(docker inspect "$IMG_DIGEST" --format '{{range .Config.Env}}{{println .}}{{end}}' 2>/dev/null | grep -E '^BUILD_COMMIT=' || true)"
echo "  Active image: ${IMG_DIGEST:0:19}  created=$IMG_CREATED  $BUILD_COMMIT"

echo ""
echo "--- Recent Live Combat Telemetry (last 3 ticks) ---"
docker logs --tail 200 "$LIVE_CONTAINER" 2>&1 | grep '\[TELEMETRY\]' | tail -n 3 | sed 's/^/  /'

echo ""
echo "--- Persistent ffa_mega Bot Roster (arena_state.sqlite) ---"
python3 - << 'PYEOF'
import json, sqlite3, time
p = "/var/lib/docker/volumes/novajs_player_data/_data/arena_state.sqlite"
con = sqlite3.connect(f"file:{p}?mode=ro", uri=True)
row = con.execute("SELECT updated_at, payload_json FROM arena_realms WHERE realm='ffa_mega'").fetchone()
if not row:
    print("  (no ffa_mega row found)")
    raise SystemExit(0)
updated_at, payload = row
d = json.loads(payload)
roster = d.get("roster") or []
age = max(0.0, time.time() - updated_at / 1000.0)
tiers = [int(b.get("tier", 0)) for b in roster]
t_apex = sum(1 for t in tiers if t >= 4)
t_mid = sum(1 for t in tiers if 1 <= t <= 3)
t_shut = sum(1 for t in tiers if t == 0)
avg_t = sum(tiers) / max(1, len(tiers))
pods = sum(1 for b in roster if (b.get("ownedOutfits") or {}).get("nova:188", 0) > 0)
print(f"  Snapshot age: {age:.1f}s | Bots: {len(roster)} | avgTier: {avg_t:.2f} | T4+ Apex: {t_apex} | T1-3 Mid: {t_mid} | T0 Shuttle: {t_shut} | EscapePods: {pods}")
print(f"  {'Bot':9s} {'Tier':4s} {'Ship':10s} {'Credits':>10s} {'Kills':>6s} {'Outf':>5s} {'Pod':>4s}")
print("  " + "-" * 54)
for b in sorted(roster, key=lambda x: (-x.get("tier", 0), -x.get("gatheredCredits", 0))):
    bid = str(b.get("botId", "?"))
    tier = int(b.get("tier", 0))
    ship = str(b.get("shipId") or "shuttle")
    cr = float(b.get("gatheredCredits", 0)) / 1e3
    kills = int(b.get("kills", 0))
    outf = b.get("ownedOutfits") or {}
    pod = "YES" if outf.get("nova:188", 0) > 0 else "-"
    print(f"  {bid:9s} T{tier:<3d} {ship:10s} {cr:9.1f}k {kills:6d} {len(outf):5d} {pod:>4s}")
PYEOF
REMOTE_EOF
