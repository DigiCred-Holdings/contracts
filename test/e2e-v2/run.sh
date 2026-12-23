#!/usr/bin/env bash
# KNR-2 cross-stack e2e (docs/v2/REVOCATION.md section 11 step 6). See README.md in this folder.
set -euo pipefail

HERE="$(cd "$(dirname "$0")" && pwd)"
KANON="$(cd "$HERE/../../.." && pwd)"
CONTRACTS="$KANON/contracts"
CREDO6="$KANON/credo-ts-kanon/packages/credo-6"
PLUGIN="$KANON/aca-py-did-kanon"
export KANON_E2E_WORK="${KANON_E2E_WORK:-$(mktemp -d)}"
WORK="$KANON_E2E_WORK"
VENV="${KANON_ACAPY_VENV:?set KANON_ACAPY_VENV to a venv with acapy-agent 1.6 and did_kanon installed}"
BESU_PORT="${KANON_E2E_BESU_PORT:-8660}"
RPC="http://127.0.0.1:$BESU_PORT"
LAG_PORT=8662
PIN_PORT=8663
HOOK_PORT=8686
PIDS="$WORK/pids"

log() { echo "[$(date +%H:%M:%S)] $*"; }

teardown() {
  set +e
  if [ -f "$PIDS" ]; then
    while read -r pid; do kill "$pid" 2> /dev/null; done < "$PIDS"
    sleep 2
    while read -r pid; do kill -9 "$pid" 2> /dev/null; done < "$PIDS"
  fi
  [ "${KANON_E2E_KEEP_CHAIN:-0}" = 1 ] || "$HERE/chain.sh" down
}
trap teardown EXIT

rm -rf "$WORK/agents" && mkdir -p "$WORK/agents" && : > "$PIDS"

if [ "${KANON_E2E_REUSE_CHAIN:-0}" != 1 ]; then
  log "chain up"
  "$HERE/chain.sh" up
  log "deploy-local.ts on $RPC"
  (cd "$CONTRACTS" && KANON_DEV_RPC_URL="$RPC" npx hardhat run scripts/v2/deploy-local.ts --network besu-dev-local > "$WORK/deploy.log" 2>&1)
  # deploy-local writes into the repo; keep the repo clean and the run self-contained
  mv "$CONTRACTS/deployments/v2/55056.json" "$WORK/deployment.json"
  rmdir "$CONTRACTS/deployments/v2" 2> /dev/null || true
  mv "$CONTRACTS/.openzeppelin/unknown-55056.json" "$WORK/oz-unknown-55056.json" 2> /dev/null || true
fi

log "rpc proxies on $LAG_PORT (head lag) and $PIN_PORT (pinned head)"
node "$CREDO6/tests/e2e-v2/rpc-proxy.mjs" "$LAG_PORT" "$RPC" > "$WORK/proxy-lag.log" 2>&1 & echo $! >> "$PIDS"
node "$CREDO6/tests/e2e-v2/rpc-proxy.mjs" "$PIN_PORT" "$RPC" > "$WORK/proxy-pin.log" 2>&1 & echo $! >> "$PIDS"
sleep 1
curl -sf "http://127.0.0.1:$LAG_PORT/__lag?blocks=${KANON_E2E_LAG_BLOCKS:-8}" > /dev/null

log "ACA-Py agents"
"$VENV/bin/python" - "$WORK" "$RPC" "$LAG_PORT" "$HOOK_PORT" <<'PY'
import json, secrets, sys, uuid
from pathlib import Path
from eth_account import Account

work, rpc, lag_port, hook_port = Path(sys.argv[1]), sys.argv[2], sys.argv[3], sys.argv[4]
deployment = json.loads((work / "deployment.json").read_text())
agents = {
    "school-a": {"inbound": 8670, "admin": 8671, "issuer": True},
    "school-b": {"inbound": 8672, "admin": 8673, "issuer": True},
    "school-c": {"inbound": 8674, "admin": 8675, "issuer": True},
    "verifier": {"inbound": 8676, "admin": 8677, "issuer": False},
    "verifier-lag": {"inbound": 8678, "admin": 8679, "issuer": False, "rpc": f"http://127.0.0.1:{lag_port}"},
}
env = {"rpc": rpc, "deployment": str(work / "deployment.json"), "webhookPort": int(hook_port), "agents": {}}
for name, a in agents.items():
    d = work / "agents" / name
    (d / "home").mkdir(parents=True, exist_ok=True)
    cfg = {"chain_id": int(deployment["chainId"]), "rpc_urls": [a.get("rpc", rpc)],
           "resolver_registry": deployment["resolverRegistry"], "vdr": next(iter(deployment["vdrs"])),
           "ver001": "reject", "batch_interval_s": 5}
    entry = {"admin": f"http://127.0.0.1:{a['admin']}", "inbound": a["inbound"], "adminPort": a["admin"]}
    if a["issuer"]:
        account = Account.create()
        org = str(uuid.uuid4())
        cfg.update({"operator_key": "0x" + bytes(account.key).hex(), "org_id": org})
        entry.update({"orgUuid": org, "address": account.address})
    lines = ["did_kanon:"] + [f"  {k}: {json.dumps(v)}" for k, v in cfg.items()]
    (d / "plugin.yaml").write_text("\n".join(lines) + "\n")
    (d / "plugin.yaml").chmod(0o600)
    (d / "wallet.key").write_text(secrets.token_hex(16))
    (d / "wallet.key").chmod(0o600)
    env["agents"][name] = entry
(work / "env.json").write_text(json.dumps(env, indent=2) + "\n")
PY

start_acapy() {
  local name="$1" inbound="$2" admin="$3" d="$WORK/agents/$1"
  ACAPY_HOME="$d/home" "$VENV/bin/python" "$HERE/acapy_launch.py" start --label "$name" \
    --inbound-transport http 127.0.0.1 "$inbound" --outbound-transport http --endpoint "http://127.0.0.1:$inbound" \
    --admin 127.0.0.1 "$admin" --admin-insecure-mode \
    --wallet-type askar-anoncreds --wallet-name "$name" --wallet-key "$(cat "$d/wallet.key")" --auto-provision \
    --no-ledger --plugin did_kanon --plugin-config "$d/plugin.yaml" \
    --auto-accept-invites --auto-accept-requests --auto-verify-presentation --preserve-exchange-records \
    --webhook-url "http://127.0.0.1:$HOOK_PORT/$name" --log-level info > "$d/acapy.log" 2>&1 &
  echo $! >> "$PIDS"
}
start_acapy school-a 8670 8671
start_acapy school-b 8672 8673
start_acapy school-c 8674 8675
start_acapy verifier 8676 8677
start_acapy verifier-lag 8678 8679
for port in 8671 8673 8675 8677 8679; do
  for _ in $(seq 1 90); do curl -sf "http://127.0.0.1:$port/status/ready" > /dev/null && break; sleep 1; done
  curl -sf "http://127.0.0.1:$port/status/ready" > /dev/null || { log "ACA-Py on admin $port did not start"; exit 1; }
done

log "driver (credo-6 vitest)"
set +e
(cd "$CREDO6" && KANON_E2E_ENV="$WORK/env.json" npx vitest run --config tests/e2e-v2/vitest.config.ts 2>&1 | tee "$WORK/driver.log")
STATUS=$?
set -e
log "report: $WORK/report.json"
exit "$STATUS"
