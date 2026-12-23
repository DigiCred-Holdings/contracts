#!/usr/bin/env bash
# CI check of the KNR-2 circuit (REVOCATION.md section 4). Compiles the tracked source, which is deterministic, and
# fails unless the r1cs and wasm hash to the values in circom/v2/manifest.json. Then makes a throwaway groth16 setup
# (the dev zkey is not tracked) and runs test:circuit against it, so every soundness test runs on each change. It
# never writes the tracked verifier, vkey or manifest, the sdk, or the dev build in build/circom/v2.
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/../.." && pwd)"
OUT="${KANON_CIRCUIT_BUILD:-$ROOT/build/circom/v2/ci}"
NAME=kanon_nonrev_v2
CIRCOM="npx -y circom2@0.2.23"
SNARKJS="$ROOT/node_modules/.bin/snarkjs"
MANIFEST="$ROOT/circom/v2/manifest.json"
export NODE_OPTIONS=--max-old-space-size=4096

field() { node -e "process.stdout.write(require('$MANIFEST')['$1'])"; }
sha() { shasum -a 256 "$1" | cut -d' ' -f1; }
pin() {
  local got
  got="$(sha "$2")"
  [ "$got" = "$(field "$1")" ] || { echo "$2: sha256 $got, manifest $1 is $(field "$1")" >&2; exit 1; }
}

rm -rf "$OUT"
mkdir -p "$OUT"
cd "$ROOT"
$CIRCOM circom/v2/$NAME.circom --r1cs --wasm --O2 -l "$ROOT/circom" -o "$OUT"
pin circomSha256 "circom/v2/$NAME.circom"
pin r1csSha256 "$OUT/$NAME.r1cs"
pin wasmSha256 "$OUT/${NAME}_js/$NAME.wasm"

"$SNARKJS" powersoftau new bn128 14 "$OUT/pot_0.ptau" >/dev/null
"$SNARKJS" powersoftau contribute "$OUT/pot_0.ptau" "$OUT/pot_1.ptau" --name=ci -e="$(openssl rand -hex 32)" >/dev/null
"$SNARKJS" powersoftau prepare phase2 "$OUT/pot_1.ptau" "$OUT/pot.ptau" >/dev/null
"$SNARKJS" groth16 setup "$OUT/$NAME.r1cs" "$OUT/pot.ptau" "$OUT/$(node -e "process.stdout.write(require('$MANIFEST').files.zkey)")" >/dev/null
rm -f "$OUT"/pot_*.ptau "$OUT/pot.ptau"
cp "$MANIFEST" "$OUT/manifest.json"

KANON_CIRCUIT_BUILD="$OUT" KANON_CIRCUIT_THROWAWAY_ZKEY=1 npm run test:circuit
