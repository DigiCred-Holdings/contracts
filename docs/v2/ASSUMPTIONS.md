# Kanon VDR v2: working assumptions

What v2 is built against, taken from the review of Kanon VDR Requirements v0.1 and the follow-ups with Dave. Each item is tagged:

- `final`: engineering decision, or already agreed with Dave.
- `pending Dave`: product call. We picked a default that is cheap to change, and we update when Dave decides.

Requirement ids (BC, GOV, ORC, ...) refer to the v0.1 doc.

## Rollout

| Decision | Tag |
|---|---|
| Clean slate. No migration of current orgs, DIDs, schemas, cred defs or credentials. Existing orgs are re-added and credentials reissued if needed. The old chain and `did:kanon:org:*` ids are retired. | final (Dave, 26 Nov 2026) |
| New chain from a new genesis. Validator set, deploy rules and admin roles are set up correctly from block 0. | final |
| The new chain gets a new chain id, never 55055 (the retired chain) or 55056 (dev), so nothing signed on the old chain replays on it. Its genesis enables Shanghai and Cancun at 0 and has a 100M block gas limit (`genesis/check-v2-genesis.sh` in the genesis repo checks a config). Deployer, governance and allowlist bootstrap keys are fresh, none used on 55055. `deploy.ts` refuses chain 55055 and a chain without Cancun. | pending Dave (the chain id) |
| The deployer allowlist at `0x...8888` is `KanonDeployAllowlist` behind a stock OZ `ERC1967Proxy`, predeployed in genesis. The bootstrap owner hands it to the Kanon timelock during `deployKanon`, so adding or removing a deployer and upgrading the allowlist are Kanon proposals (`scripts/v2/propose-deployers.ts`). The plugin trusts only the slot 1 mapping, so the genesis alloc must seed the slot 1 entries and the slot 2 list with exactly the same addresses: a mapping-only entry is a deployer that `getAllDeployers` and `verify-allowlist.ts` never show. `upgradeToAndCall` only checks that the new implementation has a `version()`, so before voting on an upgrade, members run `verify-allowlist.ts` against a build of the new implementation (an implementation without `upgradeToAndCall` freezes the allowlist for good). | final (Dave, 27 Nov 2026) |

## Identifiers

| Decision | Tag |
|---|---|
| Org DID: `did:kanon:<vdr>:org:<uuid>`. | final (agreed with Dave) |
| Schema, cred def and rev reg def are DID URLs under the owner DID: `<did>/anoncreds/v0/SCHEMA/<uuid>`, `<did>/anoncreds/v0/CLAIM_DEF/<uuid>`, `<did>/anoncreds/v0/REV_REG_DEF/<uuid>`. | final (agreed with Dave) |
| `<uuid>` is lowercase RFC 9562 version 4 text. Upper case and other versions are rejected, on chain and in every parser. | final |
| VDR name: `^[a-z][a-z0-9]{2,15}$`, never reused. Reserved: `org`, `user`, `kanon`, `did`, `schema`, `creddef`, `revreg`. | pending Dave (what the 100k and 10M numbers count) |
| One shared id grammar with test vectors (`sdk/test/vectors/identifiers.json`), used by the sdk, Credo and ACA-Py. | final |
| No holder (`user`) DIDs on chain. Only org DIDs. | pending Dave |
| One DID per org per VDR. The DID uuid is the org id. | final |

## Contracts

| Decision | Tag |
|---|---|
| One set of UUPS proxies per VDR (org, DID, schema, cred def, revocation, info). No factories. | pending Dave (shared vs per VDR) |
| ERC-7201 namespaced storage, OZ Upgradeable 5.x, `version()` on every contract. The one exception is `KanonDeployAllowlist`, which keeps plain slots 0 to 2 because the Besu plugin reads `allowedDeployers` at slot 1. That slot never moves in an upgrade. | final |
| No separate oracle contract. Org capabilities (`canRegisterDid`, `canCreateOwnSchemas`, `canIssue`) live on the org registry. The (schema, org) grants live on the schema registry. SC-006 and INF-005 go away. | final |
| Orgs are registered by VDR governance only. Governance sets the first admin and can replace a lost one. Only the org admin updates the org DID document, so a removed member loses control. | final |
| DID status is changed only by VDR governance (`setDidStatus`). The org admin has no `deactivateDid`. It keeps `updateDid` for key rotation while the DID is `PENDING` or `APPROVED` and the org is `APPROVED` or `SUSPENDED`, so after a key compromise the replaced admin rotates the keys while the org is still suspended. Clients return a clear "not supported, ask VDR governance" failure for deactivate. | pending Dave |
| A new DID starts `PENDING` and VDR governance approves it with `setDidStatus` (one proposal can batch many DIDs). This is the VDR setting `didApprovalRequired`, default true, changed by `GOVERNANCE_ROLE` with one event. False means a new DID is `APPROVED` at once. | pending Dave |
| A pending DID with a wrong document or key stays `PENDING` and the org admin fixes it with `updateDid`, then governance approves it. `canTransition` has no `PENDING` to `REVOKED` (requirements section 9.3), so governance can't reject a pending org or DID by mistake and burn its org id (`registerDid` refuses a revoked one for good). There is no withdraw or reject that lets the org register again. | pending Dave (should a rejected or withdrawn pending DID be re-registerable) |
| Members join by invite. The org admin invites (`addMember`) and the account accepts (`acceptMembership`), and an admin handover is two-step too (`transferAdmin` offers, `acceptAdmin` takes it), so no admin can bind someone else's address. A member can leave (`leaveOrg`). Only a PENDING or APPROVED org can invite, accept, offer or take the admin role. Every org status works for removing members. An admin change or any status other than APPROVED drops every pending invite and admin offer, so a suspended or replaced admin can't plant members for later. Members who already joined stay until the new admin removes them, so the key compromise runbook is: suspend the org, `replaceAdmin`, then the new admin replays `MemberAdded` and `MemberRemoved` events and removes every address it does not know. Suspending the org does not stop its past credentials verifying, so governance also sets every cred def an unknown address registered (`CredDefRegistered` events and their tx senders) to SUSPENDED or REVOKED, and if the CL private key may be exposed, every non-revocable cred def of the org too. Do not pause the org registry while removing a key: `removeMember` and `replaceAdmin` are `whenNotPaused`. | final (SUSPENDED rule and two-step handover added 27 Nov 2026, cred def step added 30 Nov 2026, tell Dave) |
| Records are keyed by (owner org id, uuid), so one org can't take another org's id. | final |
| One org per district. The district is the org and its schools share the district DID. Schools are not on chain. An address belongs to at most one org. | final (Dave, 27 Nov 2026) |
| States: `PENDING`, `APPROVED`, `SUSPENDED`, `REVOKED`, `ARCHIVED`. Suspended can come back. Revoked is final. Archived is final except that governance can still revoke it, so an admin can't dodge a revocation by archiving first. An org admin may archive its cred def or org-owned schema only from APPROVED, so it can't lift a governance SUSPENDED by archiving. Revoked means distrust past credentials. Archived means no new ones, but past ones stay fine, so `authorization` counts an ARCHIVED layer as authorized. A REVOKED grant is the exception: it only stops new cred defs and never distrusts past credentials. | pending Dave |
| A SUSPENDED issuer keeps its past credentials valid. A suspended org or org DID can't register cred defs or insert leaves, no org can register a cred def under a suspended owner's schema, but `authorization` counts a SUSPENDED issuer org, issuer DID or schema owner org as authorized, and the org can still revoke. A SUSPENDED cred def or schema still fails `authorized`: that is governance pulling those credentials, not the issuer. Wallets warn holders about a suspended issuer (wallet work, not on chain). | final (Dave, 30 Nov 2026) |
| Each state is stored once. Effective trust comes from an `authorization` view that returns every layer (VDR, issuer org, issuer org DID, schema, schema owner org, grant, cred def). The grant is reported only and is not part of `authorized`. | final (Dave, 27 Nov 2026) |
| The issuer org DID is an `authorization` layer. `authorized` needs it `APPROVED`, `SUSPENDED` or `ARCHIVED`, like the issuer org. `registerCredDef` and KNR-2 `insertLeaves` need the issuer DID `APPROVED`. | pending Dave |
| Two kinds of schema: `GOVERNED` (owned by the VDR governance org, registered by a VDR proposal) and `ORG_OWNED` (registered by an org with `canCreateOwnSchemas`, flagged to verifiers). The governance org owns only GOVERNED schemas, and it can be suspended but never REVOKED or ARCHIVED. Attribute names are printable ASCII. | pending Dave |
| VDR governance approves which orgs can create cred defs from a governed schema. The owner org's admin grants its own org-owned schemas while the owner org is APPROVED, and governance can always revoke. The owner admin can't lift a grant suspension that governance put in place (it can still revoke that grant). | pending Dave |
| No separate schema to issuer to cred def association record (SCH-003/004, CDF-005). The grant holds the approval date. The explorer builds per schema lists from events. A grant only gates `registerCredDef`. Revoking or suspending it never affects issued credentials. | final (Dave, 27 Nov 2026) |
| Cred def stores the full AnonCreds `value` on chain plus its keccak hash. `type` is always `CL`. `schemaVersion` and `revocationAddress` are dropped. The issuer comes from the caller's org, never from the submitted JSON. | final (Dave ok'd CDF-002, 27 Nov 2026) |
| Revocation is KNR-2 (`docs/v2/REVOCATION.md`), one registry per cred def, the cred def points to it, no accumulators or tails files, issuers revoke in any status. | pending Dave (items in REVOCATION.md section 12) |
| Field size caps on every string and bytes field, since gas is free. Each cap must fit one transaction in the 100M block gas limit with 20% headroom. The cred def value cap is 96 KiB, which fits a CL value (never with a `revocation` key) for 125 short attribute names. | final |

## Governance

| Decision | Tag |
|---|---|
| OZ Governor (settings, simple counting, votes, quorum fraction, timelock control) with a non-transferable, self-delegating membership NFT. Delegation to any other address is refused, so a vote never moves to a non-member. One Governor and timelock for Kanon, one per VDR. Every proposal has a voting period, and its history comes from Governor events. There is no cancel: nobody holds `CANCELLER` on a timelock (`KanonTimelock` takes it back from the proposers OZ gives it to), and a passed change is undone only by a second proposal, so both stay on record. The proposer can still withdraw its own proposal while it is Pending. The proposal threshold is fixed at 1 (one vote per member, so 2 would stop every proposal and 0 lets non-members propose), and `updateTimelock` refuses an address with no code, so one passed proposal can't freeze a Governor. | final (Dave, 27 Nov 2026) |
| Vote parameters (delay, period, quorum fraction, timelock delay) are deploy config, not hard-coded. Quorum rounds up, so 51 percent of 3 members is 2 votes and of 5 members is 3. | final |
| Every Governor, Kanon and each VDR, has at least 3 voters and needs at least 2 FOR votes. These are constants in the contracts, not deploy config. A proposal passes when FOR reaches `max(2, quorum fraction of members)` and FOR is more than AGAINST. Only FOR counts toward quorum, so abstain never helps a proposal pass. `propose` reverts `GovernorTooFewMembers` with fewer than 3 members, a proposal whose snapshot has fewer than 3 members is Defeated, and a membership `burn` that would leave fewer than 3 reverts `TooFewMembers`. So with 3 members a member is replaced by one proposal that mints the new member and then burns the old one. `deployGovernance`, `deployKanon` and `deployVdr` refuse fewer than 3 distinct members, and the `proposeAndExecute` helpers refuse fewer than 2 distinct voters. | final (Dave, 30 Nov 2026) |
| Kanon governance (`deployKanon`, `deploy-local`) starts with 3 members at quorum 50 percent, so 2 of the 3 pass a proposal. `deploy-local` uses Hardhat accounts 1 to 3 for both Kanon and the VDR. Members are added and replaced by proposal once the group is named. | pending Dave (who the members are) |
| The bootstrap key that runs `deployKanon` stays an allowed deployer after it hands the allowlist to the Kanon timelock, so `deployVdr` and later creates still work. Kanon governance removes it when it wants to (`propose-deployers.ts` with `KANON_ALLOWLIST_ACTION=remove`), and can move allowlist ownership to another account (`KANON_ALLOWLIST_ACTION=transfer-owner`). No contract change: the Kanon timelock already owns the allowlist. After a transfer to an account other than the Kanon timelock, allowlist changes no longer go through governance and `verify-allowlist.ts` reports the foreign owner. | final (Dave, 30 Nov 2026) |
| Kanon timelock holds `DEFAULT_ADMIN`, `UPGRADER` and `CONFIG` on every contract and `REGISTRAR` on the resolver registry. The VDR timelock holds `GOVERNANCE` on its own VDR contracts. A separate pauser address (a Safe in production) holds only `PAUSER`. The pauser can delay queued VDR changes and Kanon resolver proposals by pausing, but it can't cancel them. The deployer ends with no roles, and never holds one on a timelock or membership: `deployGovernance` predicts the addresses from its nonce, the membership mints its members in its constructor and is owned by the timelock from the start, and the timelock is built with the Governor as its only proposer and no admin but itself. So there is no window to schedule a timelock call that survives the handover. The membership can't be renounced and moves to a new owner only when that owner accepts. | final |
| The resolver registry is the trust anchor. A VDR exists only once a Kanon proposal registers it. The resolver entry's info address is write-once, and the info proxy's registries and implementation change only through Kanon `CONFIG` and `UPGRADER`. `registerVdr` claims the info address and every registry and governance address it reports for that name (`claimedBy`), and refuses an address another VDR claimed, so two names never share a contract (SC-010). It can't see a later `setRegistries` or `setGovernance` repoint, so members re-run `verify-vdr.ts` before voting on those. `registerVdr` can't check who controls a stack (a hostile contract can answer `hasRole` however it likes), so before voting Kanon members run `scripts/v2/verify-vdr.ts` on the proposed info address. It checks that all 6 contracts are proxies running the audited build and that the Kanon timelock is the only `DEFAULT_ADMIN`, `UPGRADER` and `CONFIG` holder. It also vets the VDR timelock from `info.governance()`: no `CANCELLER` holder, `PROPOSER` held only by the VDR Governor, `EXECUTOR` only the zero address, `DEFAULT_ADMIN` only the timelock itself, and every operation it ever scheduled came from a Governor queue (a call scheduled by an earlier proposer survives the role cleanup and anyone can execute it later). The timelock must run the audited `KanonTimelock` build (its role events are only trusted then) with a non-zero `getMinDelay()`. The Governor must run the audited `KanonGovernor` build and point at that timelock and membership. The membership must run the audited `KanonMembership` build, be owned by the VDR timelock with no pending owner and have at least 3 members, since the 3 voter and 2 vote minimums only hold with one vote per member. | final |
| Clients start from `{chainId, rpcUrls, resolverRegistryAddress}` and never from a configured address book. | final |

## Chain and ops

| Decision | Tag |
|---|---|
| The deploy permissioning plugin is ported to Besu `TransactionValidatorService` so every validator enforces it, including on block import. | final |
| Validator changes go through Kanon governance. The set grows 4, 7, 10, and no single org runs enough validators to stall the chain. | final |
| The public RPC is split into a read-only, rate-limited gateway and a separate permissioned write endpoint. | final |
| One ACA-Py process signs for a district's key. The KNR-2 batcher lock and nonce handling are per process, so the issuer agent runs as one replica (CrMS `traction-agent` does today). A second writer is still mostly safe, because the batcher never turns a revoked record active and revokes the late index, but a crash of that writer inside its receipt wait can leave a revoked leaf live. | final |
| Clients reach RPC over `https`, or plain `http` only on loopback or a private network with an explicit flag. | final |
| Contracts CI: compile, tests, coverage gate, solhint, Slither, OZ upgrade validation. At each release the json files of its `artifacts/build-info` (clean compile) are committed under `upgrade-refs/<release>/`, and the upgrade validation then compares every storage layout with it. An upgrade proposal must use an implementation built from a commit that passes it. | final |

## Open questions for Dave

1. Who the Kanon and VDR governance members are.
2. Who approves a district to issue from a state schema.
3. Governed vs org-owned schemas.
4. Holder DIDs on chain.
5. The state list and what each state means for credentials already issued.
6. What the 100k per country and 10M numbers count.
7. Explorer and governance transparency sections.
8. One contract set per VDR, or one shared set keyed by VDR name.
9. DID status only by governance, new DIDs pending approval, and the DID layer in `authorization`.
10. Whether a rejected pending DID can be registered again, and whether the org can withdraw its own pending DID.
11. The KNR-2 items in `REVOCATION.md` section 12.

## Answered by Dave

- Governance members and thresholds (was open question 1): at least 3 voters and at least 2 FOR votes, for Kanon and every VDR. The bootstrap deployer can be removed, or allowlist ownership moved to another account, when Kanon governance wants that (30 Nov 2026).
