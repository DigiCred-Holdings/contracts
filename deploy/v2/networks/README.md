# Network configs for the v2 deploy

One JSON file per network, read by `scripts/v2/deploy-network.ts`:

```sh
KANON_NETWORK_CONFIG=deploy/v2/networks/kanon-55055.json MODE=plan npx hardhat run scripts/v2/deploy-network.ts --network kanon-55055
```

`docs/v2/DEPLOY.md` is the runbook. This file explains each field.

A value in angle brackets, like `"<pending: VDR name>"`, is a placeholder. The preflight lists every one that is left and refuses to deploy until none is. It also refuses fields it does not know, so a typo in a field name stops the run instead of being ignored.

Every address must be in its checksummed (EIP-55, mixed case) form, as `cast to-check-sum-address` prints it. An all lowercase address carries no checksum, so a typo in it would pass every check.

The config hash (keccak256 of the config with its keys sorted) goes into the deployment file. A stopped deploy resumes only with the same config, and verify fails once the config changes after the deploy. So fill in every field, `metadataURI` and `graceSeconds` included, before the deploy, and commit the config on the deploy commit (`docs/v2/DEPLOY.md` section 2).

## Top level

| Field | Meaning |
|---|---|
| `network` | The hardhat network, `kanon-55055` or `kanon-55056`. `--network` must be the same. It also names the deployment file, `deployments/v2/<network>.json`. |
| `chainId` | The chain id the node must report. |
| `genesisHash` | Hash of block 0. Local test chains also use 55056, so the chain id alone does not tell the real dev chain apart. The hash does, and `deploy-local.ts` refuses a chain whose hash a config here pins. 55055: `0x8a536a66896e8b3b808df368d01f9c84963188b404e415c2580b00eda77b3f56`, the same before and after the fork (Besu 26.11.3 started on `ansible/files/genesis.json` of the genesis repo, with and without the two fork lines, gives this hash). 55056: read it from the dev box with `cast block 0 --field hash --rpc-url http://127.0.0.1:18546` through the tunnel. |
| `production` | `true` on 55055. Then the source must be a clean commit, the verifier the trusted setup one, and the pauser Safe threshold 2 or more. A chain that is not in `DEV_CHAIN_IDS` (`scripts/v2/lib.ts`: 31337 and 55056) must say `true`. |
| `deployKey` | Address of the fresh deploy key. It must be the first key in `KANON_<chain id>_KEYS`, must be able to deploy (on the allowlist where the chain has one), and must not be a member anywhere. `MODE=plan` works without the key loaded and reads the chain as this address. |
| `pauser` | The pauser Safe. It gets `PAUSER` on the resolver and on every registry and info contract. Deploy it with `safe/deploy-safe.mjs` in the genesis repo. The checks require the SafeProxy and SafeL2 of `@safe-global/safe-contracts` 1.4.1 (the builds that script deploys, pinned by code hash in `scripts/v2/pauser-safe.ts`), no module, no guard, and no fallback handler but the stock one. |
| `pauserOwners` | The Safe's signers. `getOwners()` must return exactly these, in any order. |
| `pauserThreshold` | Signatures the Safe needs, from 1 to the number of signers, 2 or more when `production` is `true`. `getThreshold()` must return it. |
| `devVerifier` | `true` lets a dev network take the dev KNR-2 verifier (`IS_DEV() == true`). Must be `false` when `production` is `true`. |
| `verifierVkeyHash` | The `VKEY_HASH` the KNR-2 verifier must have: the keccak256 of the verification key's `vkey.json`. 55056 takes the dev setup's `0x5ffefe758dfc7e4cb68a6a11cd8c6b8cedb3a40afb9548f89af638fa68522dfa`. 55055 takes the trusted setup ceremony's, from its published transcript, and refuses the dev one. The build, `circom/v2/manifest.json` and the deployed verifier must all have it. |
| `kanon` | The Kanon root governance. Fields below. |
| `vdrs` | The VDRs, deployed in this order. At least one. |
| `removeAfterDeploy` | Other deployers that the Kanon proposal of handover step 6 (`docs/v2/OPERATIONS.md` section 8) removes together with the deploy key, like a one-off key that deployed the pauser Safe. 55055 lists `0xFEB5f8f56f2BfA7299B309446BE7CE07C5F11849`. Keep it empty on a chain without an allowlist. |
| `keepDeployers` | Deployers that stay after step 6, like `0xFEB5...1849` if it is still in use. Verify fails on any deployer that is not the deploy key or in one of these two lists. |

## Governance fields

In `kanon` and in each VDR. The bounds are `GOVERNANCE_POLICY` in `scripts/v2/verify-vdr.ts`, the ones `docs/v2/ASSUMPTIONS.md` writes down, so a deploy never makes something `verify-vdr.ts` refuses. Members vote by hand: `docs/v2/DEPLOY.md` section 1 has suggested values.

| Field | Meaning | Allowed |
|---|---|---|
| `members` | Holders of the membership NFT, one vote each | at least 3 distinct non-zero addresses, never the deploy key |
| `votingDelay` | Blocks from a proposal until voting opens | 0 to 120,960 |
| `votingPeriod` | Blocks voting stays open | 1 to 120,960 |
| `quorumPercent` | FOR votes needed, as a percent of the members, rounded up and never below 2 votes | 50 to 66 |
| `timelockDelay` | Seconds from queue to execute | 1 to 604,800 (7 days) |

Blocks are 5 s on 55055 and 2 s on 55056. Kanon starts at quorum 50 percent (`docs/v2/ASSUMPTIONS.md`, Governance), so 2 of 3 members pass a proposal.

## VDR fields

| Field | Meaning |
|---|---|
| `name` | `^[a-z][a-z0-9]{2,15}$`, never `org`, `user`, `kanon`, `did`, `schema`, `creddef` or `revreg`, and never reused. |
| `governanceOrgId` | The governance org's uuid v4, lowercase, as `0x` and 32 hex digits. Make one with `python3 -c 'import uuid; print("0x" + uuid.uuid4().hex)'`. |
| `governanceOrgName` | 1 to 128 bytes. |
| `endpoint` | The governance endpoint `KanonVdrInfo` stores. An https URL of at most 512 bytes. |
| `metadataURI` | What `registerVdr` stores for the VDR. May be empty, at most 512 bytes. |
| `graceSeconds` | How long a root stays valid after a revoke. 0 to 60, the policy maximum and the default (pending, `docs/v2/REVOCATION.md` section 12 item 1). |
| `governanceDidKeys` | Compressed secp256k1 public keys (33 bytes, `0x02` or `0x03` first) that the governance org DID lists as `board-1`, `board-2` and so on, in no verification relationship, the way `deploy-local.ts` does it. 1 to 16 keys (`KanonDidRegistry` refuses more). For a key in a cast keystore, run this from the contracts checkout: `node -e 'const {SigningKey}=require("ethers"); console.log(SigningKey.computePublicKey("0x04"+process.argv[1].slice(2), true))' "$(cast wallet public-key --account <keystore>)"`. |
| `members`, `votingDelay`, `votingPeriod`, `quorumPercent`, `timelockDelay` | The VDR's own governance, as above. |
