#!/usr/bin/env bash
# Local Besu QBFT chain for the KNR-2 cross-stack e2e, from kanon-vdr-besu-genesis (README "Local chain for the v2 e2e").
# Usage: chain.sh up|down. Needs docker, jq, cast and python3 on PATH, and the contracts compiled.
set -euo pipefail

HERE="$(cd "$(dirname "$0")" && pwd)"
KANON="$(cd "$HERE/../../.." && pwd)"
GENESIS_REPO="${KANON_GENESIS_REPO:-$KANON/kanon-vdr-besu-genesis}"
PLUGIN="$GENESIS_REPO/plugins/deploy-permissioning"
WORK="${KANON_E2E_WORK:?set KANON_E2E_WORK to an empty scratch directory}"
PREFIX="${KANON_E2E_PREFIX:-kanon-v2-e2e}"
PORT="${KANON_E2E_BESU_PORT:-8660}"
BLOCK_SECONDS="${KANON_E2E_BLOCK_SECONDS:-5}"
DEPLOYER=0xf39Fd6e51aad88F6F4ce6aB8827279cffFb92266
JAR="${KANON_PLUGIN_JAR:-$PLUGIN/build/libs/deploy-permissioning-plugin-0.1.0.jar}"
W="$WORK/chain"

rpc() {
  curl -sf -X POST "http://127.0.0.1:$PORT" -H 'content-type: application/json' \
    --data "{\"jsonrpc\":\"2.0\",\"id\":1,\"method\":\"$1\",\"params\":${2:-[]}}"
}

up() {
  # a plugin jar only works on the Besu version it was built for, so the image follows the genesis checkout
  IMAGE="${KANON_BESU_IMAGE:-hyperledger/besu:$(sed -n 's/^besuPluginApiVersion=//p' "$PLUGIN/gradle.properties")}"
  [ -n "${KANON_PLUGIN_JAR:-}" ] || [ "$JAR" -nt "$PLUGIN/gradle.properties" ] || (cd "$PLUGIN" && ./gradlew test shadowJar)
  [ -f "$JAR" ] || { echo "no plugin jar at $JAR" >&2; exit 1; }
  rm -rf "$W" && mkdir -p "$W/data" "$W/plugins"
  # dev/genesis matches the live dev chain (London), the v2 contracts need Shanghai, Cancun and 100M gas
  jq --argjson s "$BLOCK_SECONDS" '.genesis.config.qbft.blockperiodseconds = $s
    | .genesis.config += {shanghaiTime: 0, cancunTime: 0} | .genesis.gasLimit = "0x5F5E100"' \
    "$GENESIS_REPO/dev/genesis/qbft-config.json" > "$W/qbft-config.json"
  echo "$DEPLOYER" > "$W/deployers.txt"
  QBFT_CONFIG="$W/qbft-config.json" SOLC_EVM_VERSION=cancun \
    "$GENESIS_REPO/genesis/contracts/build.sh" "$DEPLOYER" --deployers "$W/deployers.txt" > "$W/build.log"
  "$GENESIS_REPO/genesis/check-v2-genesis.sh" --built "$W/qbft-config.json"
  # Besu writes the files, then exits 1 with "Output directory already exists"
  docker run --rm --name "$PREFIX-genconf" -v "$W":/gen "$IMAGE" operator generate-blockchain-config \
    --config-file=/gen/qbft-config.json --to=/gen/networkFiles --private-key-file-name=key > "$W/genconf.log" 2>&1 \
    || test -f "$W/networkFiles/genesis.json"
  cp "$W"/networkFiles/keys/0x*/key "$W/data/key"
  cp "$JAR" "$W/plugins/"
  docker run -d --name "$PREFIX-besu" -p "127.0.0.1:$PORT:8545" \
    -v "$W/networkFiles/genesis.json":/config/genesis.json:ro -v "$W/data":/data \
    -v "$W/plugins":/opt/besu/plugins:ro "$IMAGE" \
    --genesis-file=/config/genesis.json --data-path=/data --min-gas-price=0 --discovery-enabled=false \
    --rpc-http-enabled --rpc-http-host=0.0.0.0 --rpc-http-api=ETH,NET,WEB3,QBFT,TXPOOL --host-allowlist='*' \
    --rpc-http-max-active-connections=400 \
    --plugin-permissioning-account-ingress-address=0x0000000000000000000000000000000000008888 \
    --plugin-permissioning-required --bonsai-parallel-tx-processing-enabled=false > /dev/null
  for _ in $(seq 1 90); do
    if rpc eth_blockNumber | jq -e '.result != "0x0"' > /dev/null 2>&1; then break; fi
    sleep 2
  done
  local chain_id can_deploy
  chain_id=$(cast chain-id --rpc-url "http://127.0.0.1:$PORT")
  can_deploy=$(cast call --rpc-url "http://127.0.0.1:$PORT" 0x0000000000000000000000000000000000008888 "canDeploy(address)(bool)" "$DEPLOYER")
  echo "besu up: chainId=$chain_id block=$(cast block-number --rpc-url "http://127.0.0.1:$PORT") canDeploy(account0)=$can_deploy"
  [ "$chain_id" = 55056 ] && [ "$can_deploy" = true ]
}

down() {
  docker logs "$PREFIX-besu" > "$WORK/besu.log" 2>&1 || true
  docker rm -f "$PREFIX-besu" "$PREFIX-genconf" > /dev/null 2>&1 || true
}

case "${1:-}" in
  up) up ;;
  down) down ;;
  *) echo "usage: chain.sh up|down" >&2; exit 2 ;;
esac
