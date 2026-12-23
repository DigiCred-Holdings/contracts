# Kanon v2 deploy: dev 55056, then prod 55055

This is how the v2 contracts go onto a real chain with `scripts/v2/deploy-network.ts`. Do the dev chain first, then prod. Each chain first gets Besu 26.11.3 and its Shanghai and Cancun fork, then the deploy, then a few governance proposals by the members.

The final code ran every step below on local copies of both chains on 10 Dec 2026 (section 6). Section 6 also lists what did not run on Besu. Nothing here needs speed: the script checks everything before it sends a transaction, and a stopped deploy picks up where it stopped.

## 1. Inputs

Nothing gets deployed while any of these is missing. The configs hold a placeholder like `"<pending: VDR name>"` for each one, and the checks refuse while one is left.

Product decisions:

- [ ] Kanon members, 3 or more addresses, for 55056 and for 55055. For each member: how they sign (a cast keystore or a Ledger), and on 55055 how they reach a node that takes writes (below)
- [ ] For each VDR: its name, its members (3 or more), the governance org name, the https governance endpoint, the metadata URI (may be empty) and the revocation grace in seconds (0 to 60, `docs/v2/REVOCATION.md` section 12 item 1)
- [ ] Which keys the governance org DID lists (`governanceDidKeys`, 16 at most)
- [ ] Voting settings for Kanon and each VDR: voting delay and voting period in blocks, quorum percent (20 to 100, usually 50), timelock delay in seconds. See the table below
- [ ] The pauser Safe: its signers and threshold (2 or more on 55055)
- [ ] The trusted setup contributors (three independent ones) and the drand round for the beacon. Prod waits for this ceremony (section 4.1)
- [ ] The fork time `T` for 55056 and for 55055

Members vote by hand, so the settings must leave them time. A Governor and its timelock can never be fixed after the deploy, and on 55055 the Kanon timelock owns the allowlist from handover step 4 on. If members can not pass a proposal in time, no deployer can ever be added again. A setting can be changed later by a proposal. Suggested starting points:

| Setting | Why | 55055 (5 s blocks) | 55056 (2 s blocks) |
|---|---|---|---|
| votingDelay | members run the check before voting opens | 720 blocks, 1 hour | 1800 blocks, 1 hour |
| votingPeriod | every member can vote in time | 8,640 blocks, 12 hours | 21,600 blocks, 12 hours |
| timelockDelay | anyone can react to a passed proposal | 86,400 s, 1 day | 3600 s, 1 hour |

The highest allowed are 120,960 blocks (7 days at 5 s, 2.8 days at 2 s) and a 7 day timelock. With the 55055 column one proposal takes about 1 day and 13 hours. 55055 needs three in a row after the deploy: the practice proposal, `registerVdr` and the governance org DID (the deployer removal runs next to `registerVdr`), so about 5 days.

From ops:

- [ ] Is `0xFEB5f8f56f2BfA7299B309446BE7CE07C5F11849` still in use? If yes, move it from `removeAfterDeploy` to `keepDeployers` in `kanon-55055.json`
- [ ] Who holds the `0xFEB5...1849` key. It deploys the 55055 pauser Safe in 4.3, unless the v1 owner adds a one-off key for that
- [ ] Who holds the v1 allowlist owner key `0x7be8C5F39992F0070Ac5712e650F6DF3F639376D`. It signs 4.4 and handover step 4 on 55055
- [ ] A fresh deploy key per network, never used on that chain before

Write access on 55055. `rpc.digicred.services` is the read gateway: it serves every `cast call` and the `verify-vdr.ts` and `MODE=verify` lines the script prints, but refuses `eth_sendRawTransaction`. The write endpoint is off (`rpc_write_hostname` is empty in the genesis repo's `ansible/group_vars/rpc.yml`). Every write the script prints is a `cast send` line. Each `propose`, `castVote`, `queue` and `execute` and the v1 owner's sends need one of:

- SSM access and the node SSH key, for their own tunnel to `rpc-1` as in 4.2.
- Sign offline and let the operator send: replace `cast send` with `cast mktx` in the printed line (same arguments, `--rpc-url https://rpc.digicred.services` works for the nonce and gas), give the operator the printed raw transaction, and the operator runs `cast publish --rpc-url http://127.0.0.1:18545 <raw tx>`.
- The write endpoint, turned on with their IP ranges and a token before 4.9.

Scripts that send through hardhat, like `propose-deployers.ts` with `KANON_PROPOSE=1` after the deploy, need a tunnel: the `kanon-55055` hardhat network sends no bearer token.

On 55056 `https://dev-rpc.digicred.services` takes writes.

## 2. The script

```sh
KANON_NETWORK_CONFIG=deploy/v2/networks/<network>.json MODE=<plan|deploy|verify> npx hardhat run scripts/v2/deploy-network.ts --network <network>
```

`<network>` is `kanon-55056` or `kanon-55055`. Each reads its node from `KANON_<chain id>_RPC_URL` (default `http://127.0.0.1:18546` for 55056 and `http://127.0.0.1:18545` for 55055, the tunnels below) and its keys from `KANON_<chain id>_KEYS`.

- `plan` runs every check and prints what deploy would send: each contract with its constructor or initializer arguments, then the member proposals that follow. It sends nothing and needs no key: without one it reads the chain as the config's `deployKey`.
- `deploy` runs the same checks and sends nothing unless all pass. Then it deploys the verifier, `deployKanon` and `deployVdr` for each VDR, runs `verify`, and prints the member steps as commands.
- `verify` runs `verify-kanon`, `verify-allowlist` and `verify-vdr` on the addresses in the deployment file, and compares the file, the members and the settings with the chain and the config. It prints PASS, PENDING or FAIL for each row and exits 1 on any FAIL. Then it prints the member steps that are due and not done yet. While a row is FAIL it prints no member step at all.

Deploy from one commit. For 55055 it also holds the trusted setup verifier (4.1). Commit the filled config on it too. Push it and tag it before 3.7 and 4.7, so members check out the build they vote on. On a production network the `source` check refuses any tracked file that differs from the commit. On dev it lists them and goes on. The deployment file records the commit and the build-info id of every contract.

The checks: the config parses, has only checksummed addresses and no placeholder left, `--network` matches it, the chain id and the block 0 hash are the pinned ones (local test chains also use 55056, the hash tells them apart), the source as above, Cancun runs, the deploy key may deploy, nothing of the deploy key waits in the pool, at least 3 distinct members everywhere and never the deploy key, the pauser is a Safe 1.4.1 (the build `deploy-safe.mjs` deploys) with exactly the configured signers and threshold and no module, guard or foreign fallback handler, voting settings inside `GOVERNANCE_POLICY`, the verifier (below), a deployment file with no finished deploy and every record of a stopped one backed by the chain, and no OpenZeppelin manifest from another chain with the same id. While the config has a placeholder or a problem, only the two config rows run, since every other check reads its values. The Cancun check is a create from the deploy key, which the plugin refuses until the key is on the allowlist, so until then it shows PENDING.

The verifier check ties the labels to the key. The build's `VKEY_HASH` must be the config's `verifierVkeyHash` and the `vkeyHash` of `circom/v2/manifest.json`, that hash must be the keccak256 of the `vkey.json` the manifest names, and the build's key points must be the ones in that `vkey.json`. A production network refuses `IS_DEV` and the dev setup's hash `0xa84663dd...27f9`. `verify-vdr.ts` runs the same check on a member's checkout and prints the deployed `VKEY_HASH` to compare with the ceremony transcript.

The deployment file is `deployments/v2/<network>.json`. It has the fields `deploy-local.ts` writes (`chainId`, `resolverRegistry`, `kanon`, `vdrs` and so on), so clients read it the same way, plus every contract's tx hash and block, the implementation behind each proxy (`implementations`, with its tx hash), the `pauser`, the config hash, the source commit, the build-info ids, `deployAllowlistHandover`, and `firstBlock` with its hash, the latest block when the deploy started. Each contract's tx is written to it before it goes out (planned nonce and address), right after (tx hash) and once it is mined (block). The implementation txs go through the OpenZeppelin manifest (`.openzeppelin/unknown-<chain id>.json`), and the file lists them at the end. `KANON_DEPLOYMENT_FILE` puts it somewhere else, for rehearsals. The printed commands carry it. While a deploy runs it holds `<file>.lock`, so a second deploy on the same file refuses to start.

The verify reads logs from `firstBlock` on, 5000 blocks per call. The member check `verify-vdr.ts` takes the same block as `KANON_VET_FROM_BLOCK`, which the printed command sets. Every contract it vets must show its constructor at or after that block, so a block later than the deploy fails the check, never passes it. With it, the member check made 271 RPC calls in the rehearsal. The read gateway allows 20 a second per IP, and hardhat waits and retries on its 429: through a local copy of the gateway it took 13 s. Without `KANON_VET_FROM_BLOCK`, `verify-kanon.ts` and `verify-vdr.ts` read from block 0, about 520 calls per log read on 55055.

How long each part takes:

| Part | Dev 55056 (2 s blocks) | Prod 55055 (5 s blocks) |
|---|---|---|
| Besu 26.11.3 | a few minutes, one host | genesis runbook step 1 |
| Fork | a restart of seconds, then wait for `T` | genesis runbook steps 2 to 4 |
| `MODE=plan` | under a minute | under a minute |
| `MODE=deploy` | about 1 minute (rehearsal, with a stop and a resume) | about 2 minutes (the same) |
| `MODE=verify` | seconds after the deploy. Each later day adds 43,200 blocks, about 9 calls per log read | seconds after the deploy. Each later day adds 17,280 blocks, about 4 calls per log read |
| Each member proposal | (votingDelay + votingPeriod) x 2 s + timelockDelay, plus the time members take | (votingDelay + votingPeriod) x 5 s + timelockDelay, the same |

## 3. Dev, chain 55056

QA tests on this chain. Tell them before 3.1 and 3.2. A snapshot of the data volume is the only way back from both.

### 3.1 Besu 26.11.3 on the dev box

Take a snapshot first, with the `snap` helper of the genesis runbook (`kanon-vdr-besu-genesis/docs/besu-26-upgrade-and-cancun-fork.md`, Snapshots), and go on only when it is `completed`:

```sh
snap us-west-2 kanon-dev-data pre-besu26
aws ec2 describe-snapshots --region us-west-2 --snapshot-ids <id> --query 'Snapshots[0].State'
```

On the box, save the files the play rewrites, as in the runbook's "Checks on the live chain": `sudo mkdir /data/besu/pre-besu26 && sudo cp -p /data/besu/config/config.toml /data/besu/config/genesis.json /data/besu/docker-compose.yml /data/besu/pre-besu26/`, and `sudo cp -p /data/besu/config/Caddyfile /data/besu/pre-besu26/`. Note `sudo sha256sum /data/besu/pre-besu26/*`.

Then follow "Optional: do pass 1 on the dev box first" in the runbook: one validator, so no `Xbft` flag and no pass 2. `dev/ansible/files/genesis.json` and the node key come from the box, never from `dev/README.md` step 1. The inventory is not in git: copy `dev/ansible/inventory/hosts.ssm.yml.example` to `hosts.ssm.yml` and set `besu_p2p_host` to the box's public IP (`terraform output dev_public_ip` in `dev/terraform`). The besu role stops when `p2p-host` is not an IPv4 address. From `dev/ansible`:

```sh
play() { ansible-playbook site.yml -i inventory/hosts.ssm.yml --vault-password-file ~/.kanon-vault-pass --diff "$@"; }
play --limit dev-1 --check --start-at-task 'Create Besu directories'
```

Read the dry run (the runbook says what it must show). Then, on its own:

```sh
play --limit dev-1
```

Check on the box: `sudo docker inspect -f '{{.Config.Image}} {{.State.Status}} restarts={{.RestartCount}}' besu` shows `hyperledger/besu:26.11.3 running restarts=0`, the logs show `BONSAI version 3 to BONSAI version 4`, and `eth_blockNumber` moves again. Rehearsal: the node made a block 3 s after it started on 26.11.3. Before `T` the way back is the runbook's "Rollback, Before T" with the files saved above.

### 3.2 The dev fork

Take a `pre-fork` snapshot first (`snap us-west-2 kanon-dev-data pre-fork`, wait for `completed`). Pick `T` in unix seconds, a few hours ahead at least so QA knows. From `dev/ansible`, keep the London copy outside the repo. It is the rollback before `T`:

```sh
T=<unix seconds>
G=files/genesis.json
cp "$G" ~/kanon-55056-genesis-london.json
[ "$T" -gt $(( $(date +%s) + 3600 )) ] && echo "T is more than an hour ahead"
perl -0pi -e 's/("londonBlock" : 0,\n)/$1    "shanghaiTime" : '"$T"',\n    "cancunTime" : '"$T"',\n/' "$G"
diff <(jq -S 'del(.config.shanghaiTime, .config.cancunTime)' ~/kanon-55056-genesis-london.json) <(jq -S 'del(.config.shanghaiTime, .config.cancunTime)' "$G") && echo "nothing else changed"
jq -e --argjson t "$T" '.config.shanghaiTime == $t and .config.cancunTime == $t' "$G"
```

It must print `T is more than an hour ahead`, `nothing else changed` and `true`, and nothing else. If not, `cp ~/kanon-55056-genesis-london.json "$G"` and start again. Only then, on its own:

```sh
play --limit dev-1
```

`Install genesis file` restarts Besu. Then on the box `sudo docker logs besu 2>&1 | grep milestones | tail -1` shows `[London:0, Cancun:<T>]`, and block 0 keeps its hash. After `T`, `rpc eth_getBlockByNumber '["latest",false]'` on the box (the `rpc` helper of the runbook) shows a `withdrawalsRoot`. Rehearsal: blocks again 7 s after the restart, the first block after `T` on time with the empty `withdrawalsRoot`.

`dev/ansible/files/genesis.json` is not in git, so record `T` in the genesis repo, in one commit: the two lines in `dev/genesis/qbft-config.json` (`perl -0pi -e 's/("londonBlock": 0,\n)/$1      "shanghaiTime": '"$T"',\n      "cancunTime": '"$T"',\n/' ../genesis/qbft-config.json`), and new text for the lines of `dev/README.md` and `genesis/README.md` that say the dev chain stays London. Block 0 keeps its hash with the two lines, so the node data stays valid.

To undo before `T`: `cp ~/kanon-55056-genesis-london.json "$G"`, `play --limit dev-1`, check that the milestones line shows `[London:0]` again, and revert that commit. After `T` the genesis can not go back, only the `pre-fork` snapshot (runbook, Rollback, After T), which drops every block after it.

### 3.3 Tunnel and keys

```sh
ssh -N -L 18546:127.0.0.1:8545 -i ~/.ssh/id_ed25519 \
  -o ProxyCommand="aws ssm start-session --target %h --document-name AWS-StartSSHSession --parameters portNumber=%p --region us-west-2" \
  "ubuntu@<dev-1 instance id>"
```

`https://dev-rpc.digicred.services` takes writes too, so `KANON_55056_RPC_URL=https://dev-rpc.digicred.services` also works. Make the deploy key, and note its address: `cast wallet new ~/.foundry/keystores kanon-v2-deploy-55056`.

### 3.4 Pauser Safe

Run `safe/deploy-safe.mjs` of the genesis repo (`npm install` in `safe/` first) from any other folder, since it writes `safe-<chain id>.json` into the current one. On dev any key may deploy, but not the deploy key, which stays fresh (section 1). Ignore the `Next:` line it ends with. It names the v1 steps.

The genesis repo commits no lock file for `safe/`, so a fresh `npm install` takes the newest `@safe-global/safe-contracts` that `^1.4.1` allows. The pauser check takes only the 1.4.1 build, so `npm ls @safe-global/safe-contracts` in `safe/` must show `1.4.1` before you deploy the Safe.

```sh
mkdir -p ~/kanon-safe-55056 && cd ~/kanon-safe-55056
BESU_DEPLOYER_KEY=$(cast wallet private-key --account <a dev key>) SAFE_OWNERS=<signer 1>,<signer 2>,<signer 3> SAFE_THRESHOLD=2 \
  KANON_RPC_URL=http://127.0.0.1:18546 node <genesis repo>/safe/deploy-safe.mjs
```

### 3.5 Fill the config

Fill every placeholder in `deploy/v2/networks/kanon-55056.json` (each field is in `deploy/v2/networks/README.md`). `genesisHash` is `cast block 0 --field hash --rpc-url http://127.0.0.1:18546`, `deployKey` the address from 3.3, `pauser` the Safe from 3.4 and `pauserOwners` and `pauserThreshold` the ones it was made with. `verifierVkeyHash` stays the dev hash. Commit the config on the deploy commit (section 2). Once it pins the dev box's genesis hash, `deploy-local.ts` refuses that chain, also through `besu-dev-local`. A rehearsal on a local chain fills a copy outside the repo instead (section 6).

### 3.6 Plan

```sh
export KANON_55056_RPC_URL=http://127.0.0.1:18546
KANON_NETWORK_CONFIG=deploy/v2/networks/kanon-55056.json MODE=plan npx hardhat run scripts/v2/deploy-network.ts --network kanon-55056
```

Every row must say PASS and the last line `plan: every check passed`. Before `T` only the Cancun row fails (`lacks Cancun`). With a placeholder left it shows only the two config rows. Read the steps it lists against the config, and each member finds their own address in it.

### 3.7 Deploy

From the tagged deploy commit:

```sh
KANON_55056_KEYS=$(cast wallet private-key --account kanon-v2-deploy-55056) \
KANON_NETWORK_CONFIG=deploy/v2/networks/kanon-55056.json MODE=deploy \
  npx hardhat run scripts/v2/deploy-network.ts --network kanon-55056 2>&1 | tee deploy-55056.log
```

One VDR is 22 transactions (15 contracts and 7 implementations), each waits for its block. Rehearsal: about a minute, with a stop and a resume. Keep the log, it ends with the member steps.

### 3.8 Check

The verify table at the end of the deploy must be all PASS (dev has no allowlist). Run it again any time with `MODE=verify`. `verify-kanon.ts` and `verify-vdr.ts` expect no allowlist on 55056 either.

### 3.9 Keep the record

Commit `deployments/v2/kanon-55056.json` and push it before the member steps, so members can check the addresses they vote on. The deployment file does not change after the deploy. `.openzeppelin/unknown-55056.json` is gitignored: local test chains also use 55056, and OpenZeppelin would read it for them and stop their deploys. Keep a copy next to the deploy log. A resume needs it (section 5).

### 3.10 Member steps

Run what the deploy printed, in order: `registerVdr` (a Kanon proposal), then the governance org DID (a VDR proposal, `docs/v2/OPERATIONS.md` section 7). The DID steps are printed only once `registerVdr` is executed: run `MODE=verify` again then. Until `registerVdr` is executed, nothing may touch the new stack: no VDR proposal, no pause test with the Safe, no other call. The members' check requires a fresh stack before `registerVdr`, so any such write fails it for good, and the fix is a new deploy.

Before voting on `registerVdr` each member runs the printed `verify-vdr.ts` line in a checkout of the deploy commit, with `RPC` set to a node of the chain. It needs no config or deployment file. Each command names the account that runs it as `<keystore of 0x...>`: put that member's cast keystore there (or use `--ledger`). `MODE=verify` shows which steps are done and prints only what is left, also of a proposal already on chain. Rehearsal: about 1 minute per proposal with 1 block delay, 10 block periods and a 30 s timelock.

## 4. Prod, chain 55055

Start only when the dev deploy is done, and when steps 1 to 4 of the genesis runbook are done: all six nodes on 26.11.3 and `T` passed. The plugin jar must be the build of genesis commit 48ccb4f or later (sha256 `4098c65de1f01a639b239d12f96e600a1f8e4bfc7d59e51a6784c04149da9633` from the build the rehearsal used, which can be handed over). Another JDK can give another hash. What matters is one jar everywhere: `sudo sha256sum /data/besu/plugins/*.jar` prints the same single line on all six hosts. The runbook's `fb3595cf` build predates the block import fix of 2eb3258.

### 4.1 Trusted setup verifier

Not in this repo yet (`docs/v2/REVOCATION.md` section 4, Production): the Hermez `powersOfTau28_hez_final_14.ptau`, at least 3 contributors on separate machines, a drand beacon, a published transcript. No v2 script runs this ceremony yet: `circom/v2/build.sh` and `tools.ts finalize` write only the dev build. The ceremony's commit puts its verifier into `contracts/v2/verifiers/KanonNrVerifierV2.sol` with `IS_DEV = false` and the ceremony's `VKEY_HASH`, its `vkey.json` into `circom/v2/`, and `circom/v2/manifest.json` with `"dev": false`, that `vkeyHash` and that file name. The `VKEY_HASH` from the transcript goes into `verifierVkeyHash` in `kanon-55055.json`. The plan refuses 55055 until all of these agree (section 2).

Still open, to decide before prod: that path holds one verifier. With the ceremony one in it, the tests that use the dev proof fail (`test/v2/KanonRevocationRegistry.test.ts`, `test/v2/DeployNetwork.test.ts`, `test/v2/circuit/KanonNonRevV2.test.ts`), and the verify of the dev chain fails on its dev verifier. Either both builds live side by side, or dev moves to the ceremony verifier too.

Wallets also need these before they can prove against 55055. The deploy itself does not:

- An sdk release whose `KANON_PINNED_CIRCUITS` (`sdk/src/v2/revocation/circuits.ts`, from `tools.ts pin`) has the ceremony circuit. Wallets refuse a `VKEY_HASH` they do not pin. `tools.ts pin` writes one circuit, so make sure the table keeps the dev one for 55056.
- The ceremony zkey and wasm on the https artifact host the wallets read (`artifactBaseUrl`). Wallets check both against the pinned sha256.

### 4.2 Tunnel and keys

```sh
ssh -N -L 18545:127.0.0.1:8545 -i ~/.ssh/id_ed25519 \
  -o ProxyCommand="aws ssm start-session --target %h --document-name AWS-StartSSHSession --parameters portNumber=%p --region us-east-2" \
  "ubuntu@<rpc-1 instance id>"
export KANON_55055_RPC_URL=http://127.0.0.1:18545
cast wallet new ~/.foundry/keystores kanon-v2-deploy-55055
```

That is `rpc-1`, whose RPC is local only. The public endpoint is read only.

### 4.3 Pauser Safe

`deploy-safe.mjs` as in 3.4, with the agreed signers and threshold, `KANON_RPC_URL=http://127.0.0.1:18545` (it defaults to the public endpoint), and again from a folder outside `safe/`, or it overwrites `safe/safe-55055.json`, the record of the v1 Safe. Its three creates need an allowlisted key, but never the deploy key, which stays fresh: `0xFEB5...1849`, or a one-off key that the v1 owner adds as in 4.4 and that goes into `removeAfterDeploy`.

### 4.4 The v1 owner adds the deploy key (`docs/v2/OPERATIONS.md` section 8, step 1)

```sh
cast send --rpc-url http://127.0.0.1:18545 --legacy --gas-price 0 --account <keystore of 0x7be8...376D> \
  0x0000000000000000000000000000000000008888 'addDeployer(address)' <deploy key>
cast call --rpc-url http://127.0.0.1:18545 0x0000000000000000000000000000000000008888 'canDeploy(address)(bool)' <deploy key>   # true
```

### 4.5 Fill the config

Fill `deploy/v2/networks/kanon-55055.json` and commit it on the deploy commit. `genesisHash` is already pinned. `verifierVkeyHash` is the ceremony's (4.1).

### 4.6 Plan

```sh
KANON_NETWORK_CONFIG=deploy/v2/networks/kanon-55055.json MODE=plan npx hardhat run scripts/v2/deploy-network.ts --network kanon-55055
```

All PASS. It says the v1 allowlist stays as it is (`deployAllowlistHandover pending`). Before 4.4 the deploy permission row fails and the Cancun row is PENDING. From a checkout with any uncommitted change the source row fails. Each Kanon member finds their own address in the plan.

### 4.7 Deploy

From the tagged deploy commit:

```sh
KANON_55055_KEYS=$(cast wallet private-key --account kanon-v2-deploy-55055) \
KANON_NETWORK_CONFIG=deploy/v2/networks/kanon-55055.json MODE=deploy \
  npx hardhat run scripts/v2/deploy-network.ts --network kanon-55055 2>&1 | tee deploy-55055.log
```

Rehearsal: 22 transactions in about 2 minutes, with a stop and a resume. The verify table at the end shows one row as PENDING, `deploy allowlist`, until the v1 owner hands it over in the steps below. Every other row must be PASS. It reads logs from the deploy's `firstBlock` on, so it takes seconds, not a scan of the 2.6 million blocks before it. If the deploy finished but its verify got cut off, run `MODE=verify` again.

### 4.8 Keep the record

Commit and push `deployments/v2/kanon-55055.json` before the member steps, as on dev. `.openzeppelin/unknown-55055.json` is gitignored for the same reason as on dev.

Then the release step of `docs/v2/ASSUMPTIONS.md` (Chain and ops): from a clean checkout of the deploy commit, `npx hardhat clean && npx hardhat compile`, check that every `buildInfo` id of the deployment file has its `artifacts/build-info/<id>.json`, copy those json files into `upgrade-refs/2.0.0/` and commit them. Without it `propose-upgrade.ts` refuses every upgrade on 55055.

### 4.9 Member steps

The deploy prints them in this order, each once it is due. Each is also in `docs/v2/OPERATIONS.md` section 8. A member without write access (section 1) runs the `cast call` and verify lines on the read gateway and hands the operator signed transactions for the rest.

1. and 2. Done (4.4 and 4.7).
3. `getMinDelay()` of the Kanon timelock prints the configured delay, `MODE=verify` shows only the allowlist row as PENDING, and each Kanon member finds their own address in the plan. `verify-kanon.ts` prints exactly one FAIL, the owner line (set `KANON_VET_FROM_BLOCK` to `firstBlock`, or it reads from block 0). Then the Kanon members pass the printed practice proposal with the real settings: a call of the Kanon timelock to its own `getMinDelay()`, which changes nothing. It proves the members and their settings work before the allowlist depends on them.
4. Printed once the practice proposal is Executed: the v1 owner runs `transferOwnership(<Kanon timelock>)` on `0x...8888`. One step with no accept: check the address against `kanon.timelock` in the deployment file first. This is the one step that can not be undone.
5. From then on deployers change only through Kanon proposals.
6. A Kanon proposal removes the deploy key and `removeAfterDeploy`. The script prints it as `cast` lines. It is the proposal `propose-deployers.ts` builds, which prints it for review without `KANON_PROPOSE=1`. Only after step 4, and only when `archive-1` runs the jar of section 4. After it nobody but `keepDeployers` can deploy: any later create (an upgrade's implementation, another VDR, a Safe) first needs a Kanon proposal that adds a deployer (`KANON_ALLOWLIST_ACTION=add`). Verify fails on any deployer the config does not list.
7. `getAllDeployers()` and `canDeploy` on every node, then `MODE=verify`: all PASS.

`registerVdr` and the governance org DID go as on dev (3.10). `registerVdr` is printed after step 4, since the member check fails on the allowlist owner until then, and it can run next to step 6. Rehearsal with 1 block delay, 6 block periods and a 30 s timelock: each proposal took about 90 s.

## 5. Resume or abort

- A deploy stopped (Ctrl-C, a closed laptop, a dropped tunnel, an error): fix the cause and run the same `MODE=deploy` command again, with the same config, from the same checkout. It checks every record of the file on chain first, takes over a tx it sent that got mined, and sends again only what never got mined. It refuses a changed config, another commit or another build, so change nothing in between.
- Resume from the checkout that started the deploy. From another checkout or machine, copy its OpenZeppelin manifest (`.openzeppelin/unknown-<chain id>.json`) over first. Without it the resume deploys the implementations of the proxies still to come once more. That works, but an implementation the first run deployed for them stays unused.
- While a tx of the deploy key is still in the pool, the preflight refuses (the `deploy key nonce` row), also right after a stop: wait a block or two and run again. Never use the deploy key for anything else during the deploy.
- A deploy holds `deployments/v2/<network>.json.lock` with its process id. A second deploy refuses to start while that process lives. After Ctrl-C the file stays, and the next run takes it over once the process is gone. `hardhat run` runs the script in a child process: if you kill the parent by process id, the child goes on and keeps the lock, so check `pgrep -fl deploy-network.ts`.
- Abort before the first transaction: nothing to undo.
- Abort after some contracts went out: nothing trusts them until Kanon registers the VDR, and they hold no role over anything else. Leave them. To start over, move the deployment file away (keep it as a record) and deploy again, which makes a fresh set. On 55055 the deploy key stays on the allowlist until step 6.
- A FAIL row in verify: the script prints no member step. Do not register that VDR and do not hand the allowlist over. Find the cause first.
- A VDR stack that something touched before `registerVdr` executed can not be registered. On 55055 after step 6 a new stack needs a deployer added by a Kanon proposal first, and the script deploys a whole new set, Kanon root included.

## 6. Rehearsal, 10 Dec 2026

To rehearse on a local chain, fill a copy of `deploy/v2/networks/<network>.json` outside the repo and pass it with `KANON_NETWORK_CONFIG`, and keep the deployment file outside too with `KANON_DEPLOYMENT_FILE`. A filled config in `deploy/v2/networks` pins the local chain's genesis hash, and then `deploy-local.ts` in that checkout refuses that chain. Point `KANON_<chain id>_RPC_URL` and the RPC URL of every command taken from above (`deploy-safe.mjs` in 3.4, the `genesisHash` in 3.5) at the local node. Otherwise they use `127.0.0.1:18546` or `127.0.0.1:18545`, the tunnels of 3.3 and 4.2 to the real chains. The deploy also leaves the chain's OpenZeppelin manifest in the checkout, `.openzeppelin/unknown-<chain id>.json`. Move it away before the next deploy from that checkout on another chain with the same id (a second rehearsal, or the real chain), or the preflight fails on its `OpenZeppelin manifest` row.

The final code ran on local copies of both chains on Besu 26.11.3 in Docker, from an uncommitted tree with the same code as this branch. The hardhat suite passed on that tree.

- Dev: the dev genesis on 25.12.0 with London state, upgraded in place to 26.11.3, forked with the 3.2 checks and a restart, `T` passed with the empty `withdrawalsRoot`. Pauser Safe from `deploy-safe.mjs` (2 of 3, its code hashes the pinned ones). Plan on the template showed only the config rows, plan before `T` failed only on Cancun, plan after `T` passed. The deploy was stopped with Ctrl-C while a tx was in the pool. A second deploy started meanwhile was refused by the lock, and the resume finished the first. Verify all PASS, and the printout held the DID back. `registerVdr` and then the DID ran from the printed commands. 22 creates by the deploy key, each a contract of the file or an implementation behind one. A second deploy, and `deploy-local.ts` on `kanon-55056` and on `besu-dev-local` with the pinned hash, were refused with nothing sent.
- Prod: a mirror of 55055 with four validators and an rpc node: the committed genesis config with a throwaway allowlist owner and validator keys (so its own genesis hash), the 4098c65d jar, London history (an old deployer and a v1 Safe), the fork by a rolling restart. A stand-in three contributor ceremony stood in for 4.1. Plans: the dev build was refused on the verifier (the config's hash, the dev hash and `IS_DEV`), the stand-in tree on its uncommitted changes, and before 4.4 the deploy permission row failed. The stand-in can not be committed, so plan and deploy then ran through a small harness that passes `run()` a clean source status. Every `MODE=verify` and member line ran as printed. The deploy was stopped while a tx was in the pool, a second deploy was refused by the lock, the resume first refused the pending tx, then finished. Verify showed only the allowlist PENDING. Step 3 (`verify-kanon.ts` with one FAIL), the practice proposal, step 4 (printed only after it), `registerVdr`, step 6 and the DID ran from the printed commands. Step 6 ran again with the final `cast` printout after a Kanon proposal added the old deployer back. Final verify all PASS, no deployer left on any node, and the plugin refused creates from both removed keys. A late `KANON_VET_FROM_BLOCK` failed the member check.
- Read gateway: rpc-filter of the genesis repo, built locally with the prod rate limit, in front of the mirror. `verify-vdr.ts` with `KANON_VET_FROM_BLOCK` passed through it in 13 s and `MODE=verify` in 16 s, `cast send` was refused, and a `cast mktx` signed through it went in with `cast publish` on the node.

Not rehearsed: Ansible against the real boxes and the snapshots, the real ceremony and its commit, a deploy from a clean tagged commit (the source check passed only in the tests and through the harness), Ledger signing, the write endpoint, signing with the pauser Safe, the real voting settings, more than one VDR in one config and a resume from another machine (the tests cover these code paths), and the release step of 4.8.
