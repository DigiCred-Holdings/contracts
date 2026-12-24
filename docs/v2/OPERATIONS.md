# Kanon VDR v2: operations runbook

Runbooks for the v2 contracts (NFR-004). Node install, storage, backups and validator onboarding are in the genesis repo (`kanon-vdr-besu-genesis/docs/installation.md`, `storage-and-scaling.md`, `add-external-validator-node.md`) and are not repeated here. `docs/OPERATIONS.md` at the repo root describes v1 only.

Every change below is a governance proposal. Kanon proposals go through the Kanon Governor and touch upgrades, `CONFIG`, roles, the resolver and the deploy allowlist. VDR proposals go through that VDR's Governor and touch its org, DID, schema, grant, cred def and revocation records. Descriptions end with `#proposer=<address>` (`withProposer` in `scripts/v2/lib.ts`).

## 1. Checks to run

| When | Script |
|---|---|
| After bootstrap, after removing the bootstrap deployer, after any Kanon role or allowlist change | `scripts/v2/verify-kanon.ts` (`KANON_VET_RESOLVER`, `KANON_VET_KANON_TIMELOCK`, `KANON_VET_PAUSER`) |
| Before voting on `registerVdr`, `setRegistries` or `setGovernance` | `scripts/v2/verify-vdr.ts` (adds `KANON_VET_INFO` and the VDR pauser, and runs the Kanon check first). Before `registerVdr` it also requires a fresh stack, so register the governance org DID and do every other VDR action after `registerVdr` |
| Before voting on an allowlist upgrade | `scripts/v2/verify-allowlist.ts` against a build of the new implementation |
| Before proposing a registry, resolver or info upgrade | `scripts/v2/propose-upgrade.ts` (`KANON_UPGRADE_RESOLVER` is the Kanon resolver, and the proxy must be it or the info or a registry of a VDR registered in it) |
| Before deploying any contract, and before voting to add a deployer | The deploy review in section 8 (`cast disassemble` and the source) |

`verify-kanon.ts` and `verify-vdr.ts` print every past upgrade of the resolver, info and registry proxies that a Kanon proposal executed (`upgraded to <implementation> by a Kanon proposal in tx <hash>`), and `verify-kanon.ts` prints every VDR the resolver registered (`registered VDR <name> at <info> by a Kanon proposal in tx <hash>`). Match each line with its proposal. Any other implementation change, registration or role change after a proxy constructor fails the check.

Both read logs from block 0 unless `KANON_VET_FROM_BLOCK` is set, to the `firstBlock` of the deployment file (`docs/v2/DEPLOY.md` section 2). Every contract they vet must show its constructor at or after that block, and a timelock role change after its constructor must come from the timelock itself. So a block later than the deploy fails them, never passes them.

## 2. Monitoring

Watch these events on every v2 contract and alert unless the emitting transaction ran nothing but a queued proposal of the expected governance: the transaction's own `to` and selector are `execute` or `executeBatch` on that timelock, or `execute` on its Governor, and a `CallExecuted` of that timelock targets the emitting contract. For `RoleGranted` and `RoleRevoked` the indexed `sender` must also be that timelock. A `CallExecuted` or `ProposalQueued` somewhere in the receipt proves nothing: the timelock's `execute` and the Governor's `queue` and `execute` are public, so any contract can wrap them with its own writes in one transaction. A legitimate execute sent through a contract wallet fails this rule too, so members send `execute` from an account.

- `RoleGranted`, `RoleRevoked` (every registry, info, resolver and both kinds of timelock)
- `Upgraded` (every proxy, including the allowlist at `0x...8888`)
- `CallScheduled` on a timelock whose id is not the operation of a proposal its Governor queued in the same transaction: `hashOperationBatch(targets, values, calldatas, 0, bytes20(governor) ^ descriptionHash)` from that proposal's `ProposalCreated`, for each `ProposalQueued` in the receipt. This is always an incident: it is how a leftover proposer plants a call that anyone can execute later, also inside the same transaction as a public `queue`.
- `VerifierSet`, `ActiveCircuitSet`, `GraceSecondsSet`, `RegistriesSet`, `GovernanceSet`
- `QuorumNumeratorUpdated`, `VotingDelaySet`, `VotingPeriodSet`, `TimelockChange` on a Governor and `MinDelayChange` on a timelock. Alert on these even when a proposal made the change: the contracts cap the settings but only the quorum has a minimum (20 percent), and `GOVERNANCE_POLICY` only flags a period of 0 blocks and a delay of 0 s. Alert on a quorum above 66 percent too: with 3 members one lost key then blocks every later proposal, and at 100 percent that is true for any number of members. A lower value shortens the notice every later proposal gives.
- `DeployerAdded`, `DeployerRemoved`, `OwnershipTransferred` on the allowlist, `OwnershipTransferStarted` and `OwnershipTransferred` on a membership
- `VdrRegistered`, `VdrActiveSet` on the resolver
- `Paused`, `Unpaused` (expected only from the pauser)
- `OrgStatusChanged`, `DidStatusChanged`, `CredDefStatusChanged`, `SchemaStatusChanged` (expected only from the VDR timelock, except an admin archiving its own record)
- `GrantChanged`: expected from the VDR timelock, or with `by` (the last field, the caller) equal to the admin of `ownerOrgId` at that block, which grants, suspends and revokes its own ORG_OWNED schema while the org is APPROVED (SCH-011). Alert on any other sender. Compare the owner-sent grants of each org with what the issuer platform sent, like `LeafInserted` below.
- `OrgAdminChanged`: with `byGovernance=true` expected only from the VDR timelock. With `byGovernance=false` it is an org-initiated handover (`transferAdmin`, then `acceptAdmin` by the new admin, `/did-kanon/v2/org/admin` and `/did-kanon/v2/org/admin/accept` in the ACA-Py plugin), or a `rotateAdmin` by the committed next admin (`AdminRotated` in the same transaction). Not a governance bypass, but confirm each one with the issuer: a thief with the admin key can hand the org to itself and lock the issuer out (section 4).
- `NextAdminCommitted`: confirm each one with the issuer. On an org with no commitment, a thief with the admin key can commit its own next admin, which blocks `transferAdmin` and leaves only governance `replaceAdmin` to take the org back (section 4). `NextAdminCleared` comes only from `replaceAdmin`.

Per issuer, also watch `LeafInserted` and `LeafRevoked` volume against what the issuer platform sent. A burst it did not send is a stolen key (section 4). Watch `DidUpdated` and `AlsoKnownAsSet` too and confirm each one with the issuer: an update replaces keys and service endpoints, `AlsoKnownAsSet` replaces the linked DIDs, and an `APPROVED` DID stays `APPROVED`.

## 3. Governance keys

**Replace a lost or leaving member.** One proposal on that Governor with two calls on its membership: `mint(newMember)` then `burn(oldTokenId)`. A burn that leaves fewer than 3 members reverts, so the order matters. The proposal needs 2 FOR votes, which the remaining members give. Run `verify-kanon.ts` or `verify-vdr.ts` afterwards and check the printed member list.

**Move a membership to a new timelock.** `transferOwnership(newTimelock)` is two-step: the new owner has to call `acceptOwnership`, which for a timelock is a proposal on the new Governor. Until then `verify-vdr.ts` reports the pending owner. `renounceOwnership` always reverts.

**Rotate the pauser.** One Kanon proposal: on every registry, info and the resolver, `grantRole(PAUSER_ROLE, newPauser)` and `revokeRole(PAUSER_ROLE, oldPauser)`. The Kanon timelock is `DEFAULT_ADMIN` everywhere. Re-run both verify scripts with the new pauser address.

**Remove the bootstrap deployer.** `propose-deployers.ts` with `KANON_ALLOWLIST_ACTION=remove`, after the last top-level create that needs it. Then `verify-kanon.ts`. The bootstrap never held a role on a timelock or membership (`deployGovernance`), so the allowlist is the only thing to clean up.

**Approve an organization on dev.** Two votes: one adds the org, one approves the DID it registers. `scripts/v2/approve-org.ts` runs each vote from start to end with the member keys in `KANON_55056_KEYS` (at least 2, comma separated, never in a file in this repo). It refuses production, where each member votes with their own key.

```sh
export KANON_55056_RPC_URL=https://dev-rpc.digicred.services KANON_VDR=wyotest
export KANON_55056_KEYS=<member key>,<member key>
# the signing address CrMS shows for the tenant. Prints the org id
ORG_ADDRESS=0x... ORG_NAME="Dev Clinic" npx hardhat run scripts/v2/approve-org.ts --network kanon-55056
# after the org is linked and its DID registered (PENDING)
ORG_ID=<org id> npx hardhat run scripts/v2/approve-org.ts --network kanon-55056
```

A vote takes about 7 minutes on `wyotest` and one on `citest`. Run one at a time, since the members share a nonce per key.

## 4. Issuer key compromise

In CrMS each tenant has one Kanon key, held by the multitenant agent. That key is the org admin, signs every write, and sits next to the tenant's CL private keys. So a thief acts from the known admin address, and looking only for unknown member addresses finds nothing. Stolen keys are out of scope for machine trust (ORG-012), and this is the response.

What one member key can do: any member of an org, not only the admin, can revoke every leaf of every cred def of that org, 32 per transaction at zero gas, in any org, DID or cred def status and while paused. Revocation is final (REV-012), so recovery is reissue for every holder. While the org is APPROVED it can also insert leaves and register cred defs and org-owned schemas. The admin cuts a member off with `removeMember`, which needs the org registry unpaused. So add only accounts that have to issue or revoke, and treat a member key like the admin key.

When committing a next admin (`commitNextAdmin`, see `docs/v2/CLIENT-SPEC.md`), use a different cold key for every org, since an address is in at most one org per VDR and a key committed for two orgs can rotate only one of them. Never commit an address that is or may become a member, the current admin included, because `removeMember` and `leaveOrg` don't drop a commitment, and a commitment to the current admin can't rotate (`SameAdmin`), so only governance `replaceAdmin` can change the admin. Right after `commitNextAdmin` or `rotateAdmin`, recompute the digest offline and compare it with `nextAdminDigestOf(orgId)`: a wrongly encoded digest is accepted, and then only `replaceAdmin` can take the org back.

If the org committed a next admin (`nextAdminDigestOf(orgId)` is not zero), the issuer takes the admin role back with no governance vote. An operator signs `rotateAdmin(orgId, salt, newNextDigest)` offline with the cold next admin key, and the same transaction commits a fresh cold key as the next one. The thief can't stop it: the current admin can't change or clear the digest, `transferAdmin` and `acceptAdmin` revert while it is set, and only the committed key can send the rotation, so a salt seen in the mempool is no use to anyone else. Like `replaceAdmin` it drops the old key's membership, invites and admin offer, and it works in any org status. Do not pause the org registry, because that blocks `rotateAdmin`. The rotation leaves members alone, so a member the thief planted keeps registering cred defs and schemas and inserting leaves while the org is APPROVED, and keeps revoking in any status. Right after the rotation the new admin removes every member it does not know (`removeMember`). If members were added in the exposure window or the CL keys may be exposed (always in CrMS), also send a VDR proposal with `setOrgStatus(orgId, SUSPENDED)` and the cred def suspensions of step 1 (no `replaceAdmin`) and keep the org suspended until triage is done. Then go on with steps 2 to 5, with the rotated key as the new admin. Step 1 stays the fallback when no next admin was committed, when the cold key is lost or exposed too, and when the commitment is the thief's own (a `NextAdminCommitted` the issuer did not send).

1. One VDR proposal with both calls: `setOrgStatus(orgId, SUSPENDED)` and `replaceAdmin(orgId, freshKey)`. Together, so the old key never has a block in which it is admin of a suspended org (the admin can still rewrite the DID document then). Suspension stops `registerCredDef` and `insertLeaves`, and `replaceAdmin` drops the old admin's membership, so it can no longer revoke either. It also clears any committed next admin. Do not pause the org registry: `setOrgStatus` and `removeMember` are `whenNotPaused`, so this proposal can't execute. If it is already paused, propose `replaceAdmin` alone, which works while paused, and suspend the org after the unpause.

   In the same proposal, call `setCredDefStatus(orgId, credDefId, SUSPENDED)` for every non-revocable cred def (`revRegId` zero) of the org that is APPROVED or ARCHIVED. Suspending the org does not stop these: issuing under them writes nothing on chain, and `authorization` still trusts a SUSPENDED org. This also fails the past credentials of those cred defs until a VDR proposal lifts it, so tell the relying parties. Leave out a cred def that is already SUSPENDED or REVOKED, because it reverts the whole proposal. One registered after the proposal was made is handled in step 2.
2. Fix the exposure window. It starts at the earliest time the key could have leaked and ends at the block of step 1 or of `rotateAdmin`, or at the block of the last `removeMember` below when that is later, because a member the thief planted keeps its rights until it is removed. Then triage every transaction in that window sent by the compromised address or by a member the new admin removed:
   - `MemberAdded` and `MemberRemoved`: the new admin removes every member it does not know (`removeMember`).
   - `AdminTransferStarted` and `OrgAdminChanged` with `byGovernance=false`: a handover the issuer did not ask for means the thief moved the admin role. `replaceAdmin` in step 1 takes it back.
   - `NextAdminCommitted`: a commitment the issuer did not make is the thief's next key. Only `replaceAdmin` in step 1 clears it.
   - `LeafInserted` in each of the org's revocable cred defs: compare the indices with the issuer's own records (CrMS `KanonLeafRecord`) and revoke every index with no matching record. A planted leaf is a fully valid revocable credential when the thief also has the CL key.
   - `CredDefRegistered`: set every cred def registered in the window to REVOKED (SUSPENDED while still investigating). An alias cred def with the same CL `value` and no revocation passes wherever a relying party pins only `schema_id` and issuer.
   - `DidUpdated`: the new admin restores the DID document with fresh keys (`updateDid` works while the org is SUSPENDED).
   - `AlsoKnownAsSet`: the new admin puts the right list back with `setAlsoKnownAs`. `updateDid` does not touch it.
   - `LeafRevoked`: revocation is final (REV-012). List the indices the thief revoked and plan reissue for those holders.
3. If the agent or the CL private keys may be exposed, set every cred def of the org, revocable and non-revocable, to SUSPENDED or REVOKED and reissue under new cred defs with new keys.
4. The new admin rotates the DID document keys (`updateDid`), while the org is still suspended if it was suspended. Once triage is done, a VDR proposal sets a suspended org back to APPROVED. The same proposal lifts the cred defs step 1 suspended, unless step 3 replaces them: to APPROVED, or to ARCHIVED for one that was ARCHIVED before, since APPROVED reverts the whole proposal there. After step 1 the new admin then commits a fresh cold next admin (`commitNextAdmin` needs the org PENDING or APPROVED).
5. Relying parties that accept revocable `did:kanon` credentials restrict by `cred_def_id`, not only `schema_id` and issuer (REVOCATION.md section 8).

After a rotation the rotated key is the admin, and a digest stays set until governance `replaceAdmin` (`newNextDigest` can't be zero), so `transferAdmin` can't hand the admin role back to an agent key. The default for a CrMS tenant (pending Dave): the rotated key stays admin and offline, and adds a new agent key as a member. The agent issues and revokes, and the rare admin writes (`updateDid`, `setGrant`, archiving, member changes) are signed offline. The way back to an agent admin is a VDR proposal `replaceAdmin(orgId, newAgentKey)`, then the agent commits a fresh cold key.

## 5. An issuer that lost its keys

Governance `replaceAdmin`s the org to a new key. That also clears a committed next admin, so a lost cold key is fixed the same way, and the new admin then commits a fresh one. Until the issuer is back, VDR governance can revoke on its behalf (REVOCATION.md section 12 item 3) and can suspend or revoke its cred defs. Holders whose credentials are revoked need reissue under the new key.

## 6. Revocation batcher

The ACA-Py batcher and its recovery after a crash or a lost receipt are in `REVOCATION.md` section 5. One agent process signs for a district key (`ASSUMPTIONS.md`, Chain and ops).

## 7. Governance org DID

Right after Kanon registers a VDR (requirements section 16.1 step 7), one VDR proposal with two calls on its DID registry registers the governance org DID: `registerDid(governanceOrgId, doc)` then `setDidStatus(governanceOrgId, APPROVED)` (drop the second call when `didApprovalRequired` is false). `registerGovernanceDid` in `scripts/v2/deploy.ts` builds it, and `deploy-local.ts` runs it. Governed schemas name this DID as `issuerId`, so until then it resolves `notFound`. `verify-vdr.ts` prints its status.

## 8. Deploy review

Only allowlisted accounts can send a deploy transaction. The deploy-permissioning plugin (`kanon-vdr-besu-genesis/plugins/deploy-permissioning`) rejects a transaction with no `to` unless its sender is on the allowlist at `0x...8888`. Every transaction with a `to` passes, so `CREATE` and `CREATE2` inside a call are never checked. A contract that an allowlisted account deploys, like a factory, can then create contracts for anyone who can call it. So we only deploy a contract once we have inspected what it creates (Dave, 7 Dec 2026).

Before deploying any contract, and before voting to add a deployer (for each contract that account will deploy):

1. Look for `CREATE` (`0xf0`) and `CREATE2` (`0xf5`) in the init code and the runtime code. `cast disassemble` skips PUSH data, so a `0xf0` byte inside a PUSH is not a hit. From the build you deploy (`npx hardhat compile`):

   ```sh
   A=artifacts/contracts/v2/registries/KanonOrgRegistry.sol/KanonOrgRegistry.json
   jq -r .bytecode "$A" | cast disassemble | grep -E ': CREATE2?$'
   jq -r .deployedBytecode "$A" | cast disassemble | grep -E ': CREATE2?$'
   ```

   For a contract already on chain, pipe `cast code <address>` (runtime) and `cast tx <creation tx> input` (init code) the same way. For a proxy, check the implementation too (`cast implementation <proxy>`). No hit means the contract creates nothing itself. A hit is not proof: the disassembler also decodes the data after the last instruction, like the metadata hash, and some v2 contracts hit there although v2 creates nothing. So a hit means read the source.
2. Read the source, imports included. Solidity creates contracts only with `new SomeContract(...)` or with `create` or `create2` in assembly, which is what OZ `Clones` and `Create2` use.
3. If it can create contracts, write down what it creates, who can trigger that (anyone, a role, or only the constructor) and whether the created code is fixed or caller-supplied. A clone or proxy whose implementation the caller picks counts as caller-supplied. Check fixed created code the same way. Caller-supplied code is a way around the allowlist, so it needs a Kanon governance decision before the deploy.

55055 also already has a public `SafeProxyFactory` from the v1 Safe setup (`0x36E78F76BE5DcEB848B054fa654B1A0c5CD89f9A`), so any account can create Safe proxies there that run any contract it names.

### Allowlist ownership on 55055

On 55055, `0x...8888` is the v1 `AccountPermissions` from the genesis. It is not a proxy, has no upgrade, and is owned by an EOA (`0x7be8C5F39992F0070Ac5712e650F6DF3F639376D` in the genesis). On 7 Dec 2026 its only deployer was `0xFEB5f8f56f2BfA7299B309446BE7CE07C5F11849`. It takes the same `addDeployer`, `removeDeployer` and `transferOwnership` calls as `KanonDeployAllowlist`. The v2 deploy hands it to Kanon governance in this order, rehearsed on a forked copy of 55055 on 7 Dec 2026. Two parts ran only on hardhat and anvil, not on that copy: removing `0xFEB5...1849` in step 6 and the `verify-kanon.ts` v1 mode in steps 3 and 7. Both ran on a mirror of 55055 on 10 Dec 2026 (`docs/v2/DEPLOY.md` section 6). The runbook below is `kanon-vdr-besu-genesis/docs/besu-26-upgrade-and-cancun-fork.md`.

`docs/v2/DEPLOY.md` is the deploy runbook for 55056 and 55055: `scripts/v2/deploy-network.ts` now runs step 2 and prints steps 3 to 7 as commands.

1. The v1 owner calls `addDeployer(<v2 deploy key>)`.
2. Deploy v2 through a node's RPC, since the write endpoint is off: `--network kanon-55055`, `KANON_55055_RPC_URL` on a tunnel to a node (runbook step 4 has one, on local port 18545, the default), and the deploy key alone in `KANON_55055_KEYS`. `scripts/v2/deploy-network.ts` runs this step (`docs/v2/DEPLOY.md` section 4). `deploy-local.ts` refuses 55055 because it always deploys the dev verifier. The script runs `deployKanon` and then `deployVdr` from `scripts/v2/deploy.ts`, with the production ceremony verifier (`REVOCATION.md` section 4). It writes the deployment file with `deployAllowlistHandover`. `registerVdr` and the governance org DID (section 7) are member proposals after that. `deployKanon` checks that the deploy key can deploy and leaves the allowlist alone (`deployAllowlistHandover` is `pending`).
3. Run `npx hardhat run scripts/v2/verify-kanon.ts --network kanon-55055` with `KANON_VET_KANON_TIMELOCK` set to the address step 4 will send (`kanon.timelock` in the deployment file, not a VDR timelock), `KANON_VET_RESOLVER` to `resolverRegistry` and `KANON_VET_PAUSER` to the Kanon pauser the deploy used. It must print exactly one `FAIL` line: `FAIL 0x0000000000000000000000000000000000008888: owner is <v1 owner>, expected the Kanon timelock <that address>`. Any other `FAIL` line means a wrong address or a wrong deploy, so stop. Then the Kanon members pass one harmless practice proposal with the real settings (`docs/v2/DEPLOY.md` 4.9), since after step 4 the allowlist depends on them.
4. The v1 owner calls `transferOwnership(<the address step 3 checked>)`. It is one step with no accept, so a typo loses the allowlist for good. Until this step `verify-kanon.ts` fails on the owner.
5. From then on deployers change only through Kanon proposals: `propose-deployers.ts` with a member key first in `KANON_55055_KEYS` (it proposes from signer 0), 2 FOR votes, queue, execute. It refuses `KANON_ALLOWLIST_ACTION=upgrade` here, because the v1 contract has no `upgradeToAndCall`.
6. A Kanon proposal removes the v2 deploy key and `0xFEB5...1849` (`KANON_ALLOWLIST_ACTION=remove` with both addresses), after the last create that needs the deploy key. Leave `0xFEB5...1849` out if it is still in use. Before that proposal the archive must run the plugin jar that runbook step 1 rolls out: the build of genesis commit 48ccb4f or later (the rehearsal's has sha256 `4098c65d...`, with the block import fix of 2eb3258), with the same sha256 on all six hosts. An older jar fails to replay creates by a removed deployer, so Blockscout traces of every v2 deploy are wrong from then on. After this proposal no account can deploy, so any later create (an upgrade's implementation, another VDR, a Safe) first needs a Kanon proposal that adds a deployer.
7. Check `getAllDeployers()` and `canDeploy` on every node, then run `verify-kanon.ts`. It accepts the v1 code by its hash instead of the proxy checks, and still checks the owner and `canDeploy`.

## 9. Broken revocation verifier

Use this when a deployed `KanonNrVerifierV2` accepts proofs it should refuse, or refuses valid ones. `setVerifier` is write-once per circuit and a registry keeps the circuit it was created with, so a new circuit with `setActiveCircuit` only helps registries created afterwards. Pausing does not help, because the check is a view. Existing registries are fixed only by a UUPS upgrade of `KanonRevocationRegistry`, which is a Kanon proposal.

1. If it accepts bad proofs, tell relying parties at once to stop accepting revocable `did:kanon` credentials, since every step below waits for a vote. Then send a VDR proposal that sets every affected cred def to SUSPENDED, so VER-001 refuses it, with the same exceptions as section 4 step 1. The affected ones are the `RevocationRegistryCreated` events with the broken circuit. Do not pause the cred def registry, because `setCredDefStatus` is `whenNotPaused`. If it refuses valid proofs, clients already fail closed, so go to step 2.
2. Write the new `KanonRevocationRegistry` implementation. The current code has no way to replace a verifier, so the new one needs a one-time `reinitializer` that sets the verifier of the broken circuit, keeps the checks of `setVerifier` (`onlyRole(CONFIG_ROLE)`, non-zero, no dev verifier off the dev chains) and emits `VerifierSet`. The role check matters most: a VDR deployed fresh from the new build has not used that reinitializer, so without it anyone could install a verifier there. Run it inside `upgradeToAndCall`, where the Kanon timelock is the caller and holds that role, and test both cases before the vote. `propose-upgrade.ts` sends `upgradeToAndCall` with empty data, so add the call there before using it.
3. If the verification key changes, first ship an sdk release that pins the new `VKEY_HASH` next to the old one, because wallets refuse one they do not know, and VDRs not upgraded yet still use the old one. A change to the leaf or entry format can't be fixed in place: the issuers need new cred defs and reissue.
4. Deploy the verifier and the implementation from an account on the allowlist, after the deploy review (section 8). Then pass the upgrade as a Kanon proposal, one per VDR, and run `verify-vdr.ts` from the new build.
5. Lift the suspensions with a VDR proposal, as in section 4 step 4. Relying parties check again what they accepted while the verifier was broken.
