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

`verify-kanon.ts` and `verify-vdr.ts` print every past upgrade of the resolver, info and registry proxies that a Kanon proposal executed (`upgraded to <implementation> by a Kanon proposal in tx <hash>`), and `verify-kanon.ts` prints every VDR the resolver registered (`registered VDR <name> at <info> by a Kanon proposal in tx <hash>`). Match each line with its proposal. Any other implementation change, registration or role change after a proxy constructor fails the check.

## 2. Monitoring

Watch these events on every v2 contract and alert unless the emitting transaction ran nothing but a queued proposal of the expected governance: the transaction's own `to` and selector are `execute` or `executeBatch` on that timelock, or `execute` on its Governor, and a `CallExecuted` of that timelock targets the emitting contract. For `RoleGranted` and `RoleRevoked` the indexed `sender` must also be that timelock. A `CallExecuted` or `ProposalQueued` somewhere in the receipt proves nothing: the timelock's `execute` and the Governor's `queue` and `execute` are public, so any contract can wrap them with its own writes in one transaction. A legitimate execute sent through a contract wallet fails this rule too, so members send `execute` from an account.

- `RoleGranted`, `RoleRevoked` (every registry, info, resolver and both kinds of timelock)
- `Upgraded` (every proxy, including the allowlist at `0x...8888`)
- `CallScheduled` on a timelock whose id is not the operation of a proposal its Governor queued in the same transaction: `hashOperationBatch(targets, values, calldatas, 0, bytes20(governor) ^ descriptionHash)` from that proposal's `ProposalCreated`, for each `ProposalQueued` in the receipt. This is always an incident: it is how a leftover proposer plants a call that anyone can execute later, also inside the same transaction as a public `queue`.
- `VerifierSet`, `ActiveCircuitSet`, `GraceSecondsSet`, `RegistriesSet`, `GovernanceSet`
- `DeployerAdded`, `DeployerRemoved`, `OwnershipTransferred` on the allowlist, `OwnershipTransferStarted` and `OwnershipTransferred` on a membership
- `VdrRegistered`, `VdrActiveSet` on the resolver
- `Paused`, `Unpaused` (expected only from the pauser)
- `OrgStatusChanged`, `DidStatusChanged`, `CredDefStatusChanged`, `SchemaStatusChanged` (expected only from the VDR timelock, except an admin archiving its own record)
- `GrantChanged`: expected from the VDR timelock, or with `by` (the last field, the caller) equal to the admin of `ownerOrgId` at that block, which grants, suspends and revokes its own ORG_OWNED schema while the org is APPROVED (SCH-011). Alert on any other sender. Compare the owner-sent grants of each org with what the issuer platform sent, like `LeafInserted` below.
- `OrgAdminChanged`: with `byGovernance=true` expected only from the VDR timelock. With `byGovernance=false` it is an org-initiated handover (`transferAdmin`, then `acceptAdmin` by the new admin, `/did-kanon/v2/org/admin` and `/did-kanon/v2/org/admin/accept` in the ACA-Py plugin). Not a governance bypass, but confirm each one with the issuer: a thief with the admin key can hand the org to itself and lock the issuer out (section 4).

Per issuer, also watch `LeafInserted` and `LeafRevoked` volume against what the issuer platform sent. A burst it did not send is a stolen key (section 4).

## 3. Governance keys

**Replace a lost or leaving member.** One proposal on that Governor with two calls on its membership: `mint(newMember)` then `burn(oldTokenId)`. A burn that leaves fewer than 3 members reverts, so the order matters. The proposal needs 2 FOR votes, which the remaining members give. Run `verify-kanon.ts` or `verify-vdr.ts` afterwards and check the printed member list.

**Move a membership to a new timelock.** `transferOwnership(newTimelock)` is two-step: the new owner has to call `acceptOwnership`, which for a timelock is a proposal on the new Governor. Until then `verify-vdr.ts` reports the pending owner. `renounceOwnership` always reverts.

**Rotate the pauser.** One Kanon proposal: on every registry, info and the resolver, `grantRole(PAUSER_ROLE, newPauser)` and `revokeRole(PAUSER_ROLE, oldPauser)`. The Kanon timelock is `DEFAULT_ADMIN` everywhere. Re-run both verify scripts with the new pauser address.

**Remove the bootstrap deployer.** `propose-deployers.ts` with `KANON_ALLOWLIST_ACTION=remove`, after the last top-level create that needs it. Then `verify-kanon.ts`. The bootstrap never held a role on a timelock or membership (`deployGovernance`), so the allowlist is the only thing to clean up.

## 4. Issuer key compromise

In CrMS each tenant has one Kanon key, held by the multitenant agent. That key is the org admin, signs every write, and sits next to the tenant's CL private keys. So a thief acts from the known admin address, and looking only for unknown member addresses finds nothing. Stolen keys are out of scope for machine trust (ORG-012), and this is the response.

1. One VDR proposal with both calls: `setOrgStatus(orgId, SUSPENDED)` and `replaceAdmin(orgId, freshKey)`. Together, so the old key never has a block in which it is admin of a suspended org (the admin can still rewrite the DID document then). Suspension stops `registerCredDef` and `insertLeaves`, and `replaceAdmin` drops the old admin's membership, so it can no longer revoke either. Do not pause the org registry: `replaceAdmin` and `removeMember` are `whenNotPaused`.
2. Fix the exposure window, from the earliest time the key could have leaked to the block of step 1. Then triage every transaction the compromised address sent in that window, not only those from unknown addresses:
   - `MemberAdded` and `MemberRemoved`: the new admin removes every member it does not know (`removeMember`).
   - `AdminTransferStarted` and `OrgAdminChanged` with `byGovernance=false`: a handover the issuer did not ask for means the thief moved the admin role. `replaceAdmin` in step 1 takes it back.
   - `LeafInserted` in each of the org's revocable cred defs: compare the indices with the issuer's own records (CrMS `KanonLeafRecord`) and revoke every index with no matching record. A planted leaf is a fully valid revocable credential when the thief also has the CL key.
   - `CredDefRegistered`: set every cred def registered in the window to REVOKED (SUSPENDED while still investigating). An alias cred def with the same CL `value` and no revocation passes wherever a relying party pins only `schema_id` and issuer.
   - `DidUpdated`: the new admin restores the DID document with fresh keys (`updateDid` works while the org is SUSPENDED).
   - `LeafRevoked`: revocation is final (REV-012). List the indices the thief revoked and plan reissue for those holders.
3. If the agent or the CL private keys may be exposed, set every cred def of the org, revocable and non-revocable, to SUSPENDED or REVOKED and reissue under new cred defs with new keys.
4. The new admin rotates the DID document keys (`updateDid`) while the org is still suspended. Then a VDR proposal sets the org back to APPROVED.
5. Relying parties that accept revocable `did:kanon` credentials restrict by `cred_def_id`, not only `schema_id` and issuer (REVOCATION.md section 8).

## 5. An issuer that lost its keys

Governance `replaceAdmin`s the org to a new key. Until the issuer is back, VDR governance can revoke on its behalf (REVOCATION.md section 12 item 3) and can suspend or revoke its cred defs. Holders whose credentials are revoked need reissue under the new key.

## 6. Revocation batcher

The ACA-Py batcher and its recovery after a crash or a lost receipt are in `REVOCATION.md` section 5. One agent process signs for a district key (`ASSUMPTIONS.md`, Chain and ops).

## 7. Governance org DID

Right after Kanon registers a VDR (requirements section 16.1 step 7), one VDR proposal with two calls on its DID registry registers the governance org DID: `registerDid(governanceOrgId, doc)` then `setDidStatus(governanceOrgId, APPROVED)` (drop the second call when `didApprovalRequired` is false). `registerGovernanceDid` in `scripts/v2/deploy.ts` builds it, and `deploy-local.ts` runs it. Governed schemas name this DID as `issuerId`, so until then it resolves `notFound`. `verify-vdr.ts` prints its status.
