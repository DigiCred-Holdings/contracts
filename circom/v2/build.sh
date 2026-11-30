#!/usr/bin/env bash
# KNR-2 dev build: docs/v2/REVOCATION.md section 4 "Trusted setup". The setup entropy is random and
# not kept, so this zkey is NOT production-secure and the verifier ships with IS_DEV = true.
#
#   bash circom/v2/build.sh            compile, dev setup, export verifier, manifest, dev proof fixture
#   SDK_VECTORS=path bash circom/v2/build.sh   write the fixture into that vectors file (default ../sdk/...)
#   SDK_CIRCUITS=path bash circom/v2/build.sh  write the pinned circuit table there (default ../sdk/src/v2/revocation/circuits.ts)
#
# Every run makes a new zkey, so the verifier, vkey, manifest and fixture all change together.
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/../.." && pwd)"
SRC="$ROOT/circom/v2/kanon_nonrev_v2.circom"
OUT="$ROOT/build/circom/v2"
NAME=kanon_nonrev_v2
CIRCOM="npx -y circom2@0.2.23"
SNARKJS="$ROOT/node_modules/.bin/snarkjs"
BEACON=8c2a0f0a3b7a2f7e5d1b2c9e4f6a8d0c1e3b5a7f9d2c4e6a8b0d1f3e5a7c9b2d
SDK_VECTORS="${SDK_VECTORS:-$ROOT/../sdk/test/vectors/revocation-v2.json}"
SDK_CIRCUITS="${SDK_CIRCUITS:-$ROOT/../sdk/src/v2/revocation/circuits.ts}"
export NODE_OPTIONS=--max-old-space-size=4096

cd "$ROOT"
rm -rf "$OUT"
mkdir -p "$OUT" "$ROOT/contracts/v2/verifiers"

echo "[1/7] compile"
# The circuit includes ../node_modules/circomlib, so -l circom resolves it to the repo's node_modules.
$CIRCOM "$SRC" --r1cs --wasm --O2 -l "$ROOT/circom" -o "$OUT"

echo "[2/7] powers of tau 2^14 (dev)"
"$SNARKJS" powersoftau new bn128 14 "$OUT/pot14_DEV_0.ptau"
"$SNARKJS" powersoftau contribute "$OUT/pot14_DEV_0.ptau" "$OUT/pot14_DEV_1.ptau" \
  --name="kanon dev" -e="$(openssl rand -hex 32)" >/dev/null
"$SNARKJS" powersoftau prepare phase2 "$OUT/pot14_DEV_1.ptau" "$OUT/pot14_DEV.ptau"

echo "[3/7] groth16 setup, contribution, beacon (dev)"
"$SNARKJS" groth16 setup "$OUT/$NAME.r1cs" "$OUT/pot14_DEV.ptau" "$OUT/${NAME}_DEV_0.zkey"
"$SNARKJS" zkey contribute "$OUT/${NAME}_DEV_0.zkey" "$OUT/${NAME}_DEV_1.zkey" \
  --name="kanon dev" -e="$(openssl rand -hex 32)" >/dev/null
"$SNARKJS" zkey beacon "$OUT/${NAME}_DEV_1.zkey" "$OUT/${NAME}_DEV.zkey" "$BEACON" 10 -n="kanon dev beacon"
rm -f "$OUT/pot14_DEV_0.ptau" "$OUT/pot14_DEV_1.ptau" "$OUT/${NAME}_DEV_0.zkey" "$OUT/${NAME}_DEV_1.zkey"
"$SNARKJS" zkey verify "$OUT/$NAME.r1cs" "$OUT/pot14_DEV.ptau" "$OUT/${NAME}_DEV.zkey"

echo "[4/7] export vkey and Solidity verifier"
"$SNARKJS" zkey export verificationkey "$OUT/${NAME}_DEV.zkey" "$OUT/${NAME}_DEV.vkey.json"
"$SNARKJS" zkey export solidityverifier "$OUT/${NAME}_DEV.zkey" "$OUT/Groth16Verifier.sol"

echo "[5/7] finalize verifier and manifest"
npx ts-node "$ROOT/circom/v2/tools.ts" finalize "$OUT"

echo "[6/7] pin the circuit in the sdk"
if [ -d "$(dirname "$SDK_CIRCUITS")" ]; then
  npx ts-node "$ROOT/circom/v2/tools.ts" pin "$OUT" "$SDK_CIRCUITS"
else
  echo "skipped: $(dirname "$SDK_CIRCUITS") not found, so the sdk still pins the previous circuit and wallets refuse this one"
fi

echo "[7/7] dev proof fixture"
if [ -f "$SDK_VECTORS" ]; then
  npx ts-node "$ROOT/circom/v2/tools.ts" fixture "$OUT" "$SDK_VECTORS"
else
  echo "skipped: $SDK_VECTORS not found, so devProof in the sdk vectors is now stale"
fi

echo "done. artifacts in build/circom/v2, verifier in contracts/v2/verifiers/KanonNrVerifierV2.sol"
