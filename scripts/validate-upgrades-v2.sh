#!/usr/bin/env sh
# Validates the v2 UUPS implementations. Without a reference only unsafe patterns are checked. At each release, copy
# the json files of that release's artifacts/build-info (after a clean compile) into upgrade-refs/<release>/ and commit
# them. From then on every contract's storage layout is also compared with that release, and a reordered or retyped
# field fails.
# KANON_UPGRADE_REF picks the release (default: the last directory in upgrade-refs, by version order).
set -eu
REFS="${KANON_UPGRADE_REFS_DIR:-upgrade-refs}"
REF="${KANON_UPGRADE_REF:-}"
if [ -z "$REF" ] && [ -d "$REFS" ]; then
  REF="$(ls "$REFS" | sort -t. -k1,1V -k2,2n -k3,3n | tail -n 1)"
fi
if [ -n "$REF" ] && [ ! -d "$REFS/$REF" ]; then
  echo "no build-info at $REFS/$REF" >&2
  exit 1
fi
[ -n "$REF" ] && echo "comparing storage layouts with $REFS/$REF" || echo "no upgrade reference yet, checking unsafe patterns only"
for c in \
  registries/KanonOrgRegistry.sol:KanonOrgRegistry \
  registries/KanonDidRegistry.sol:KanonDidRegistry \
  registries/KanonSchemaRegistry.sol:KanonSchemaRegistry \
  registries/KanonCredDefRegistry.sol:KanonCredDefRegistry \
  registries/KanonRevocationRegistry.sol:KanonRevocationRegistry \
  resolver/KanonResolverRegistry.sol:KanonResolverRegistry \
  resolver/KanonVdrInfo.sol:KanonVdrInfo; do
  if [ -n "$REF" ]; then
    npx @openzeppelin/upgrades-core validate artifacts/build-info --contract "contracts/v2/$c" \
      --reference "$REF:contracts/v2/$c" --referenceBuildInfoDirs "$REFS/$REF" --requireReference
  else
    npx @openzeppelin/upgrades-core validate artifacts/build-info --contract "contracts/v2/$c"
  fi
done
