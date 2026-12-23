# KNR-2 cross-stack e2e on Besu

Runs `docs/v2/REVOCATION.md` section 11 step 6 on a real local Besu QBFT chain. Nothing here runs under `npm test`.

What it starts:

- one Besu QBFT validator from `kanon-vdr-besu-genesis` (Besu version from `besuPluginApiVersion` in its `plugins/deploy-permissioning/gradle.properties`, `chain.sh` turns on Shanghai and Cancun at 0 and a 100M gas limit on a copy of `dev/genesis/qbft-config.json`, 5 s blocks, deploy permissioning plugin required, only Hardhat account 0 may deploy), container `kanon-v2-e2e-besu` on `127.0.0.1:8660`
- the v2 contracts through `scripts/v2/deploy-local.ts --network besu-dev-local` (Kanon governance registers the VDR in the resolver as part of it)
- five ACA-Py 1.6 agents with the `did_kanon` plugin: `school-a`, `school-b`, `school-c` (issuers, one org each), `verifier` and `verifier-lag` (read only)
- two JSON-RPC proxies (`credo-6/tests/e2e-v2/rpc-proxy.mjs`): `8662` serves a head 8 blocks old, `8663` passes through and can pin the head for one client path
- one Node process (`credo-6/tests/e2e-v2/besu.e2e.ts`, vitest) with three Credo 0.6 holders (in memory Askar) and three Credo verifiers

Every agent talks DIDComm v1 over local HTTP. Issuance is issue-credential v2 with the `anoncreds` format, proofs are present-proof v2 with the `anoncreds` format.

## Run

```sh
export KANON_ACAPY_VENV=/path/to/venv     # acapy-agent 1.6 and did_kanon (pip install -e aca-py-did-kanon)
export KANON_E2E_WORK=$(mktemp -d)       # logs, keys, wallets, deployment.json, report.json
PATH=/dir/with/solc-0.8.24:$PATH contracts/test/e2e-v2/run.sh
```

Needs docker, `jq`, `cast`, `python3`, node 22, `npm install` in `contracts`, `pnpm install` in `credo-ts-kanon/packages/credo-6`, the dev circuit in `contracts/build/circom/v2` (`circom/v2/build.sh`), and the plugin JAR. `chain.sh` builds it with gradle (needs JDK 25) when it is missing or older than `plugins/deploy-permissioning/gradle.properties` in the genesis checkout. Or set `KANON_PLUGIN_JAR` to a jar, and `KANON_BESU_IMAGE` too if that jar is for a different Besu version than the genesis checkout. The run takes about 20 minutes, most of it governance proposals waiting for 5 s blocks.

Options: `KANON_E2E_REUSE_CHAIN=1` reuses a chain and `deployment.json` already in `KANON_E2E_WORK`, `KANON_E2E_KEEP_CHAIN=1` leaves the Besu container running, `KANON_E2E_BLOCK_SECONDS`, `KANON_E2E_LAG_BLOCKS`. `chain.sh down` removes the container.

Ports: Besu 8660, proxies 8662 and 8663, ACA-Py inbound and admin 8670 to 8679, Credo inbound 8680 to 8685, webhook sink 8686.

## Scenarios

The driver writes `report.json` with a pass, fail, not run or info status per scenario and the metrics.

| Id | What |
|---|---|
| S01 | Kanon governance registered the VDR in the resolver, Kanon has 3 members, quorum 50 percent and needs 2 FOR votes |
| S02 | VDR governance registers schools A, B, C, a governed schema, and grants it to A and B, in one proposal |
| S03 | each school registers its DID through ACA-Py, it starts `PENDING` |
| S04 | `registerCredDef` is refused while the DID is `PENDING` |
| S05 | governance approves the three DIDs in one proposal |
| S06 | A and B create `kanon_revocable` cred defs, the cred def points to its registry |
| S07 | school C (no grant) is refused at cred def registration |
| S08 | ACA-Py issues to Credo holders over DIDComm, holders activate |
| S09 | (a) every credential verifies on the ACA-Py and the Credo verifier |
| S10 | (d) a proof request without `kanon_nonrev` is rejected |
| S11 | (f) a stock wallet credential is `unbound` and rejected |
| S12 | (h) two presentations of one credential share no holder value, only the root |
| S13 | (g) an RPC whose head is more than 30 s old gives `kanon_rev_rpc` |
| S14 | (b) A revokes Alice, a stale root proof passes inside grace and fails after, Bob still passes |
| S15 | (c) revoked Alice with Bob's relayed SNARK is rejected, Alice's secret on Bob's leaf fails witness generation |
| S15b | informational: the relay with identical revealed facts passes (REVOCATION.md section 8 residual) |
| S16 | suspended school B fails VER-001 and still revokes |
| S17 | (e) archived school B still revokes, ARCHIVED counts for VER-001 |
| S18 | holders never send a transaction |
| S19 | sync time at 10k leaves |
| S20 | (i) revoked Alice proves she was not revoked at the issue second and at the second before the revoke, on both verifiers |
| S21 | (j) auto accept answers a later request for now and leaves the dated one waiting, then Bob accepts it by hand |
| S22 | (k) the holder refuses the revoke second, a later date, a date before the issue and, by default, now. Both verifiers refuse to ask about a future date |
| S23 | (l) Alice shares her revoked credential anyway, both verifiers give verified=false with `kanon_revoked` |
| S24 | (m) a dated value replayed for another date or for now fails on both verifiers, and passes for its own date |

How the attacks are staged:

- Stale root: Alice's RPC path on the `8663` proxy is pinned to the block before the revoke, so her wallet proves against the old root with the new nonce.
- Thread 10: Alice's agent wraps its holder service. It relays the verifier's request to Bob's wallet (a direct format service call, which is the relay in REVOCATION.md section 8), then sends its own CL proof with Bob's `kanon_nonrev` over DIDComm.
- Share anyway: Alice's proof format turns auto accept off for that exchange, and she picks the credential with `shareRevoked`.
- Dated replay: the verifier reuses the nonce of the first request, so the date is the only thing that differs.
- Stock wallet: Carol's agent puts the unwrapped Credo holder service back, so the request carries Credo's random entropy and no SNARK.
