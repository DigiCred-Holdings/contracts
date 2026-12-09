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
- `OrgAdminChanged`: with `byGovernance=true` expected only from the VDR timelock. With `byGovernance=false` it is an org-initiated handover (`transferAdmin`, then `acceptAdmin` by the new admin, `/did-kanon/v2/org/admin` and `/did-kanon/v2/org/admin/accept` in the ACA-Py plugin), or a `rotateAdmin` by the committed next admin (`AdminRotated` in the same transaction). Not a governance bypass, but confirm each one with the issuer: a thief with the admin key can hand the org to itself and lock the issuer out (section 4).
- `NextAdminCommitted`: confirm each one with the issuer. On an org with no commitment, a thief with the admin key can commit its own next admin, which blocks `transferAdmin` and leaves only governance `replaceAdmin` to take the org back (section 4). `NextAdminCleared` comes only from `replaceAdmin`.

Per issuer, also watch `LeafInserted` and `LeafRevoked` volume against what the issuer platform sent. A burst it did not send is a stolen key (section 4).

## 3. Governance keys

**Replace a lost or leaving member.** One proposal on that Governor with two calls on its membership: `mint(newMember)` then `burn(oldTokenId)`. A burn that leaves fewer than 3 members reverts, so the order matters. The proposal needs 2 FOR votes, which the remaining members give. Run `verify-kanon.ts` or `verify-vdr.ts` afterwards and check the printed member list.

**Move a membership to a new timelock.** `transferOwnership(newTimelock)` is two-step: the new owner has to call `acceptOwnership`, which for a timelock is a proposal on the new Governor. Until then `verify-vdr.ts` reports the pending owner. `renounceOwnership` always reverts.

**Rotate the pauser.** One Kanon proposal: on every registry, info and the resolver, `grantRole(PAUSER_ROLE, newPauser)` and `revokeRole(PAUSER_ROLE, oldPauser)`. The Kanon timelock is `DEFAULT_ADMIN` everywhere. Re-run both verify scripts with the new pauser address.

**Remove the bootstrap deployer.** `propose-deployers.ts` with `KANON_ALLOWLIST_ACTION=remove`, after the last top-level create that needs it. Then `verify-kanon.ts`. The bootstrap never held a role on a timelock or membership (`deployGovernance`), so the allowlist is the only thing to clean up.

## 4. Issuer key compromise

In CrMS each tenant has one Kanon key, held by the multitenant agent. That key is the org admin, signs every write, and sits next to the tenant's CL private keys. So a thief acts from the known admin address, and looking only for unknown member addresses finds nothing. Stolen keys are out of scope for machine trust (ORG-012), and this is the response.

When committing a next admin (`commitNextAdmin`, see `docs/v2/CLIENT-SPEC.md`), use a different cold key for every org, since an address is in at most one org per VDR and a key committed for two orgs can rotate only one of them. Never commit an address that is or may become a member, the current admin included, because `removeMember` and `leaveOrg` don't drop a commitment, and a commitment to the current admin can't rotate (`SameAdmin`), so only governance `replaceAdmin` can change the admin. Right after `commitNextAdmin` or `rotateAdmin`, recompute the digest offline and compare it with `nextAdminDigestOf(orgId)`: a wrongly encoded digest is accepted, and then only `replaceAdmin` can take the org back.

If the org committed a next admin (`nextAdminDigestOf(orgId)` is not zero), the issuer takes the admin role back with no governance vote. An operator signs `rotateAdmin(orgId, salt, newNextDigest)` offline with the cold next admin key, and the same transaction commits a fresh cold key as the next one. The thief can't stop it: the current admin can't change or clear the digest, `transferAdmin` and `acceptAdmin` revert while it is set, and only the committed key can send the rotation, so a salt seen in the mempool is no use to anyone else. Like `replaceAdmin` it drops the old key's membership, invites and admin offer, and it works in any org status. Do not pause the org registry, because that blocks `rotateAdmin`. The rotation leaves members alone, so a member the thief planted keeps registering cred defs and schemas and inserting leaves while the org is APPROVED, and keeps revoking in any status. Right after the rotation the new admin removes every member it does not know (`removeMember`). If members were added in the exposure window or the CL keys may be exposed (always in CrMS), also send a VDR proposal with `setOrgStatus(orgId, SUSPENDED)` alone (no `replaceAdmin`) and keep the org suspended until triage is done. Then go on with steps 2 to 5, with the rotated key as the new admin. Step 1 stays the fallback when no next admin was committed, when the cold key is lost or exposed too, and when the commitment is the thief's own (a `NextAdminCommitted` the issuer did not send).

1. One VDR proposal with both calls: `setOrgStatus(orgId, SUSPENDED)` and `replaceAdmin(orgId, freshKey)`. Together, so the old key never has a block in which it is admin of a suspended org (the admin can still rewrite the DID document then). Suspension stops `registerCredDef` and `insertLeaves`, and `replaceAdmin` drops the old admin's membership, so it can no longer revoke either. It also clears any committed next admin. Do not pause the org registry: `replaceAdmin` and `removeMember` are `whenNotPaused`.
2. Fix the exposure window. It starts at the earliest time the key could have leaked and ends at the block of step 1 or of `rotateAdmin`, or at the block of the last `removeMember` below when that is later, because a member the thief planted keeps its rights until it is removed. Then triage every transaction in that window sent by the compromised address or by a member the new admin removed:
   - `MemberAdded` and `MemberRemoved`: the new admin removes every member it does not know (`removeMember`).
   - `AdminTransferStarted` and `OrgAdminChanged` with `byGovernance=false`: a handover the issuer did not ask for means the thief moved the admin role. `replaceAdmin` in step 1 takes it back.
   - `NextAdminCommitted`: a commitment the issuer did not make is the thief's next key. Only `replaceAdmin` in step 1 clears it.
   - `LeafInserted` in each of the org's revocable cred defs: compare the indices with the issuer's own records (CrMS `KanonLeafRecord`) and revoke every index with no matching record. A planted leaf is a fully valid revocable credential when the thief also has the CL key.
   - `CredDefRegistered`: set every cred def registered in the window to REVOKED (SUSPENDED while still investigating). An alias cred def with the same CL `value` and no revocation passes wherever a relying party pins only `schema_id` and issuer.
   - `DidUpdated`: the new admin restores the DID document with fresh keys (`updateDid` works while the org is SUSPENDED).
   - `LeafRevoked`: revocation is final (REV-012). List the indices the thief revoked and plan reissue for those holders.
3. If the agent or the CL private keys may be exposed, set every cred def of the org, revocable and non-revocable, to SUSPENDED or REVOKED and reissue under new cred defs with new keys.
4. The new admin rotates the DID document keys (`updateDid`), while the org is still suspended if it was suspended. Once triage is done, a VDR proposal sets a suspended org back to APPROVED. After step 1 the new admin then commits a fresh cold next admin (`commitNextAdmin` needs the org PENDING or APPROVED).
5. Relying parties that accept revocable `did:kanon` credentials restrict by `cred_def_id`, not only `schema_id` and issuer (REVOCATION.md section 8).

After a rotation the rotated key is the admin, and a digest stays set until governance `replaceAdmin` (`newNextDigest` can't be zero), so `transferAdmin` can't hand the admin role back to an agent key. The default for a CrMS tenant (pending Dave): the rotated key stays admin and offline, and adds a new agent key as a member. The agent issues and revokes, and the rare admin writes (`updateDid`, `setGrant`, archiving, member changes) are signed offline. The way back to an agent admin is a VDR proposal `replaceAdmin(orgId, newAgentKey)`, then the agent commits a fresh cold key.

## 5. An issuer that lost its keys

Governance `replaceAdmin`s the org to a new key. That also clears a committed next admin, so a lost cold key is fixed the same way, and the new admin then commits a fresh one. Until the issuer is back, VDR governance can revoke on its behalf (REVOCATION.md section 12 item 3) and can suspend or revoke its cred defs. Holders whose credentials are revoked need reissue under the new key.

## 6. Revocation batcher

The ACA-Py batcher and its recovery after a crash or a lost receipt are in `REVOCATION.md` section 5. One agent process signs for a district key (`ASSUMPTIONS.md`, Chain and ops).

## 7. Governance org DID

Right after Kanon registers a VDR (requirements section 16.1 step 7), one VDR proposal with two calls on its DID registry registers the governance org DID: `registerDid(governanceOrgId, doc)` then `setDidStatus(governanceOrgId, APPROVED)` (drop the second call when `didApprovalRequired` is false). `registerGovernanceDid` in `scripts/v2/deploy.ts` builds it, and `deploy-local.ts` runs it. Governed schemas name this DID as `issuerId`, so until then it resolves `notFound`. `verify-vdr.ts` prints its status.
