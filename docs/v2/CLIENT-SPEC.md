# Kanon v2 client spec

Binding behaviour for every v2 client: the sdk (`@ajna-inc/kanon-sdk/v2`), credo-ts-kanon (credo-5, credo-6) and aca-py-did-kanon. Contract behaviour is in `contracts/v2/interfaces/*.sol`. Identifier grammar and test vectors are in `sdk/src/v2/identifiers.ts` and `sdk/test/vectors/identifiers.json`.

## Configuration

```
{ chainId, rpcUrls: string[], resolverRegistryAddress, vdr, signer? }
```

- On connect, `eth_chainId` must equal `chainId`, otherwise fail.
- The RPC is the only trust root for VER-001 and VER-002 reads, and `rpcUrls` is failover, not a cross-check. Every url must be `https`, or `http` to `localhost`, `127.0.0.1` or `[::1]`. Plain `http` to another host needs an explicit opt-in (`allowInsecureRpc` in Credo) for a private network. Never log an rpc url beyond scheme, host and port, because hosted RPC urls carry API keys.
- Never accept a configured address book or registry addresses. Always go resolver registry -> `infoOf(vdr)` -> `KanonVdrInfo.registries()`.
- Reads work for any VDR named in an id, not only the configured one. Writes go to the configured `vdr` and require it to be active.
- Cache the info and registry addresses for at most 60 seconds. Never cache authorization state.
- Read-only mode needs no key.
- Every `rpcUrls` entry is `https`, or `http` to a loopback host. Plain `http` to any other host needs an explicit flag (`allow_insecure_rpc` in ACA-Py) for a private network, and a warning at startup. Every check trusts the RPC answer.

## DID resolution

`did:kanon:<vdr>:org:<uuid>` -> `KanonDidRegistry.getDid(uuidToBytes16(uuid))` in that VDR.

- Parse failure: `invalidDid`. VDR missing, DID missing: `notFound`. RPC or contract failure: `internalError`. Never report an RPC failure as `notFound`.
- A DID in any status resolves (it is not hidden), with state in metadata.
- DID document:
  - `@context`: `https://www.w3.org/ns/did/v1` plus the suite contexts used.
  - `id` and `controller`: the DID.
  - `verificationMethod[i]`: `id` `<did>#<fragment>`, `controller` the DID, and by `vmType`:
    - `Ed25519VerificationKey2020`: `publicKeyMultibase` = `z` + base58btc(0xed 0x01 + 32 byte key).
    - `EcdsaSecp256k1VerificationKey2019`: `publicKeyHex` of the 33 byte compressed key.
    - `Bls12381G2Key2020`: `publicKeyMultibase` = `z` + base58btc(0xeb 0x01 + 96 byte key).
    - `JsonWebKey2020`: `publicKeyJwk` = JSON.parse(utf8(publicKey)). Writers store only the public members (`kty`, `crv`, `x`, `y`, `n`, `e`, plus `kid`, `alg`, `use`, `key_ops`) and refuse a JWK that has `d`, `p`, `q`, `dp`, `dq`, `qi`, `oth` or `k`, because the document is public forever.
    - `Multikey`: `publicKeyMultibase` = utf8(publicKey) as stored.
    - The contract caps a `JsonWebKey2020` or `Multikey` `publicKey` at 4096 bytes, enough for an ML-DSA-87 key in either encoding. A document holds at most 16 verification methods and 16 services, and the largest one fits one transaction (about 59M gas with its `DidDocumentSet` event).
  - Relationship arrays reference `<did>#<fragment>`.
  - `service[i]`: `id` `<did>#<fragment>`, `type` serviceType, `serviceEndpoint` endpoint. Writers refuse an endpoint that is not an absolute RFC 3986 URI (DID Core 5.4). The contract checks only its length.
  - `alsoKnownAs`: the list from `alsoKnownAsOf(orgId)`, in stored order. Left out when it is empty. See "alsoKnownAs" below.
- Read `getDid`, `versionOf`, `stateOf` and `alsoKnownAsOf` at one block number, so the document and its `versionId` belong together.
- `didDocumentMetadata`:
  - `deactivated`: true when the DID status is ARCHIVED or REVOKED.
  - `created`, `updated`: ISO 8601 from the record.
  - `versionId`: `latestVersion` from `versionOf(orgId)` as a decimal string, left out when it is 0.
  - `kanon`: `{ vdr, vdrActive, didStatus, orgStatus }`, with statuses as the enum names (`APPROVED`, ...).

### DID document history

- `registerDid`, `updateDid` and `setAlsoKnownAs` emit `DidDocumentSet(bytes16 indexed orgId, uint64 version, uint64 previousChange, DidDocument doc)` with the full document as stored. `version` is 1 for `registerDid` and goes up by one on every `updateDid` and `setAlsoKnownAs`. `previousChange` is the block number of the `DidDocumentSet` before it, 0 for the first. `setDidStatus` never emits it. `DidRegistered` and `DidUpdated` are still emitted, and `getDid` and `DidRecord` are unchanged.
- `versionOf(orgId)` returns `(latestVersion, changed)`: the latest version and the block number of its `DidDocumentSet` (`changed`, as in ERC-1056), `(0, 0)` before `registerDid`.
- To rebuild older documents from logs (ERC-1056 style, works on pruned nodes that keep logs): read `versionOf`, then start at block `changed` and look for version `latestVersion`: fetch the `DidDocumentSet` logs for `orgId` in that block and take the one with that `version` (one block can hold several). Then follow its `previousChange` and look for `version - 1` there, until `previousChange` is 0.
- `DidDocumentSet` does not carry `alsoKnownAs`. The list of version N is in the `AlsoKnownAsSet` with the highest `version` at or below N, and is empty when there is none. That event is in the same transaction as the `DidDocumentSet` of its version, so the walk above finds it in the same block.

### alsoKnownAs

- `setAlsoKnownAs(bytes16 orgId, string[] uris)` replaces the whole list, and an empty list clears it. Same rules as `updateDid`: org admin only, org `APPROVED` or `SUSPENDED`, DID `PENDING` or `APPROVED`, not paused. `updateDid` and `setDidStatus` leave the list alone.
- At most 16 entries of 1 to 512 bytes, no duplicates (`TooManyEntries`, `EmptyField`, `FieldTooLarge`, `DuplicateAlsoKnownAs(string uri)`).
- It is a new document version: it sets `updatedAt`, raises `versionOf`, and emits `DidDocumentSet` with the stored document and then `AlsoKnownAsSet(bytes16 indexed orgId, uint64 version, string[] uris)`. It does not emit `DidUpdated`.
- Writers refuse an entry that is not an absolute RFC 3986 URI. The contract does not check this.
- `alsoKnownAsOf(bytes16 orgId)` has no revert of its own and returns an empty list when nothing is set. A registry from before this function reverts with empty data. So a client treats the list as empty only when the node reports an execution revert with empty data for this call and `getDid` succeeded at the same block on the same endpoint. A timeout, a transport error, any other JSON-RPC error, a revert with data or a result that does not decode is `internalError`. The empty revert rule only holds when the call has enough gas (1M or more covers the largest list), so clients must not set a lower gas.
- One side alone proves nothing. A reader treats a `did:web` and a `did:kanon` as the same organization only when it has resolved both and each document lists the other. Governance does not check the list. The link never merges keys: a credential is verified only against the document of its own issuer DID.

### DID status and registrar (pending Dave)

- Create: `registerDid(org, doc)`. The new DID is `PENDING` while the VDR setting `didApprovalRequired` is true (the default) and `APPROVED` at once when it is false. A `PENDING` DID resolves like any other, with `didStatus: PENDING`.
- Only VDR governance changes DID status, through `setDidStatus` (for example `PENDING` to `APPROVED`, one proposal can batch many). There is no `deactivateDid`. The governance org DID can be `SUSPENDED` but never `REVOKED` or `ARCHIVED` (`GovernanceOrgNotClosable`).
- Update: `updateDid(org, doc)` for key rotation, by the org admin, while the DID is `PENDING` or `APPROVED`. The status does not change, so approval vouches for the org behind the DID and not for its later keys or service endpoints. Whoever checks a VC or JWT against those keys trusts the org admin for them.
- Deactivate: always a clear failure, "not supported, DID status is changed by VDR governance". No transaction is sent.

## AnonCreds objects

Ids follow `<ownerDid>/anoncreds/v0/<TYPE>/<uuid>`. The registry record is looked up by (owner org from the DID, uuid). Every field that names an owner or a reference is taken from the chain record, never from client input or a cached body.

### Schema (`SCHEMA`)

- Resolve: `{ issuerId: <owner DID from record.ownerOrgId>, name, version, attrNames }`.
- `schemaMetadata.kanon`: `{ vdr, vdrActive, kind: GOVERNED | ORG_OWNED, status, ownerOrgStatus }`.
- Register: org-owned only, `registerOrgSchema(org, newUuid, ...)`. The submitted `issuerId` must equal the configured org DID, otherwise fail. Governed schemas are registered by VDR governance, so the client returns a clear failure saying so. The governance org can't register org-owned schemas (`GovernanceOrgUsesGovernedSchemas`).
- Attribute names are printable ASCII (0x20 to 0x7e). The contract refuses anything else with `InvalidAttributes`, and names that are equal after removing spaces and lower casing with `DuplicateAttribute`.

### Credential definition (`CLAIM_DEF`)

- Resolve: `{ issuerId: <DID of record.issuerOrgId>, schemaId: <id built from record.schemaOwnerOrgId + record.schemaId>, type: "CL", tag, value: JSON.parse(utf8(record.value)) }`.
- Check `keccak256(record.value) == record.valueHash`, otherwise `internalError`.
- `credentialDefinitionMetadata.kanon`: `{ vdr, vdrActive, authorization: { credDef, issuerOrg, did, schema, grant, schemaOwnerOrg, schemaKind, authorized }, revocation? }`. `authorization` comes from `KanonCredDefRegistry.authorization`. `did` is the issuer org DID status, and `authorized` needs it `APPROVED`, `SUSPENDED` or `ARCHIVED` like the issuer org. The issuer org, DID and schema owner org pass when `SUSPENDED`, because a suspended issuer's past credentials stay valid (Dave, 30 Nov 2026). The cred def and schema pass only when `APPROVED` or `ARCHIVED`. Governance can suspend an `ARCHIVED` cred def or schema (AUTH-006) and later return it to `ARCHIVED`, never to `APPROVED`, so an archived cred def never issues again but its `authorized` can change. `grant` is informational: it gates `registerCredDef` only and is not part of `authorized`.
- `revocation` is present only when `record.revRegId != 0`: `{ revRegId: <full REV_REG_DEF id>, type: "KANON_NONREV_V2", registry: <KanonVdrInfo.revocationRegistry>, circuit, depth: 24, graceSeconds }`.
- Register: `registerCredDef(org, newUuid, schemaOwner, schemaUuid, tag, utf8(JSON value), revRegId)`. `issuerId` must equal the configured org DID. The issuer org DID must be `APPROVED` (pending Dave). The schema owner org must be `APPROVED` too, so nothing new lands under a suspended owner's schema.
  - `revRegId` is a new uuid v4 when the caller asks for Kanon revocation (`kanon_revocable`), otherwise zero. It never changes after registration.
  - Refuse a value that has a `revocation` key, whatever `revRegId` is. Refuse a revocable cred def whose schema has more than 16 attributes.

### Revocation (KNR-2)

Full rules: `docs/v2/REVOCATION.md`. Encoding vectors: `sdk/test/vectors/revocation-v2.json`. There are no `CL_ACCUM` rev reg defs, status lists or tails files.

- One registry per cred def, keyed by `(issuerOrgId, credDefId)`, created by the first `insertLeaves`. The cred def's `revRegId` is the pointer, and `credDefOfRevReg(org, revRegId)` is the reverse lookup.
- The registry address is always `KanonVdrInfo.revocationRegistry` from the resolver registry, never from a presentation or a config file.
- Resolve a `REV_REG_DEF` id through the Kanon API (not the AnonCreds registry interface): `{ issuerId, credDefId, revocDefType: "KANON_NONREV_V2", value: { root, revEpoch, revEpochStartedAt, nextIndex, revokedCount, graceSeconds, circuit } }` from `registryOf`. Unknown `revRegId`: `notFound`.
- The AnonCreds registry methods `getRevocationRegistryDefinition`, `getRevocationStatusList`, `registerRevocationRegistryDefinition` and `registerRevocationStatusList` return a clear "not supported, did:kanon uses KANON_NONREV_V2" failure.
- The tree keeps each leaf with its insert and revoke block times (`REVOCATION.md` section 2.3). `chunk()` returns them as `times`, and a client hashes `Poseidon(6, leaf, times)` to get the level 0 nodes. Wallets read dates from `chunk()`, never from `entryAt`.
- Issuer writes: `insertLeaves(org, credDef, leaves)` takes at most 128 leaves and needs the contracts unpaused, the org `APPROVED` with `canIssue`, the issuer DID `APPROVED`, and the cred def `APPROVED` with `revRegId != 0`. `revoke(org, credDef, indices)` works in any org, DID or cred def status (including SUSPENDED and ARCHIVED) and while paused.
- Holders only read RPC and never sign a chain transaction. They put `kanon:hc1:<hex64 commitment>` in the credential request `entropy`.
- Holder sync refuses an RPC head more than 30 seconds old (`staleHead`) and keeps the stored root and state. This catches a lagging RPC, not a lying one.
- Holder state is advisory, the verifier decides. A wallet reads a revoked credential again on an explicit sync and before a proof, keeps scanning for a leaf after the activation timeout, and drops a stored index whose leaf the chain does not back. Only a credential that never got a leaf is final.
- With several `rpcUrls`, try them in order on every call. A url that failed, or whose head is more than 30 seconds old, goes to the back for a short cooldown (30 seconds in the sdk). Never stay on a fallback for good.

## Verifier check (VER-001)

After the AnonCreds proof check passes, for every `did:kanon` cred def referenced by the presentation:

1. Read the latest block once per presentation. If `now - block.timestamp > 30` seconds, fail. This applies to every `did:kanon` cred def, revocable or not, because governance can only stop an issuer through state a stale node does not have.
2. Run every VER-001 and VER-002 read at that block number, on the RPC endpoint that returned it, with no failover between those reads. A read that endpoint cannot answer fails. No cache.
3. The proof is valid only when `authorization.authorized` is true and the VDR is active.
4. For every `identifiers[i]` (and every W3C credential's `credentialSchema` from the format's credential metadata) whose `cred_def_id` or `schema_id` is `did:kanon`: both must be `did:kanon`, and `schema_id` must equal the id built from the cred def record's `schemaOwnerOrgId` and `schemaId` exactly. The CL signature does not cover `schema_id`, and anoncreds-rs checks `schema_id`, `schema_name` and `schema_version` restrictions against the holder's value, so without this check any credential with the same attribute names passes a governed-schema restriction.
5. A verifier hook that has no Kanon client for the current profile rejects any presentation with a `did:kanon` id.

- Ids from other methods are left alone.
- `authorization.did` is part of `authorized`, so a cred def whose issuer DID is not `APPROVED`, `SUSPENDED` or `ARCHIVED` fails.
- A `SUSPENDED` issuer org or issuer DID never fails a presentation on its own. It only blocks new cred defs and new KNR-2 leaves. Clients must not add their own status check on top of `authorized` that rejects it.
- `authorization.grant` is not a layer. A revoked or suspended grant never fails a presentation. Clients must not add it back.
- An unknown cred def makes `authorization`, `revocationOf` and `verifyNonRevocation` revert `CredDefNotFound`. That is a final reject, not an outage: report it as not found from the `authorization` read and never retry it, even where VER-002 adds `kanon_rev_rpc` for the same id.
- Reject by default. A config flag may relax it to a warning for tests only.
- Relying parties: a member key of the issuer org can register a second, non-revocable cred def under the same org DID (even with the same CL `value`), and VER-001 accepts it. Another approved org with a grant on the same schema can do the same with a copied `value`, so `schema_id` alone never gives a revocation guarantee. To rely on revocation, restrict revocable credentials by `cred_def_id` in the proof request, not only by `schema_id` and `issuer_id` (`REVOCATION.md` section 8).
- Relying parties SHOULD restrict by `cred_def_id` and reveal at least one holder-unique attribute, so a presentation can't be answered with another holder's matching facts.

## Verifier check (VER-002)

Runs after VER-001 for every `identifiers[i]` whose cred def is `did:kanon` with `revRegId != 0`, read through `revocationOf` at the VER-001 block. It runs whatever the proof request declared. Details are in `REVOCATION.md` section 7.

A W3C or DIF (`DataIntegrityProof`) presentation cannot carry `kanon_nonrev`, so every revocable `did:kanon` cred def in it fails with `kanon_rev_missing` after VER-001 runs. This is fail closed in both clients (Credo `refuseRevocableW3c`, ACA-Py wraps `verify_presentation_w3c`).

1. The request has the `kanon_nonrev` referent (`{ name: "kanon_nonrev" }` for now, or `{ name: "kanon_nonrev_at:<unix seconds>" }` for one past moment, no restrictions) and the proof carries its value. Otherwise `kanon_rev_missing`. Any other shape of the referent: `kanon_rev_request`. The moment is read from the saved request only.
2. Decode the wire (`base64url` JSON `{ v: 2, tagSalt, presentationTag, entries: [{ credDefId, referents, root, proof }] }`). The entry for sub-proof `i` is the one whose `referents`, as a set of unique keys, equals the set of referent keys with `sub_proof_index == i` (one key can be both a requested attribute and a predicate). Holders write the sorted, deduplicated list. No match or more than one: `kanon_rev_missing`. A holder that chose to share a revoked credential on a request for now sends `{ credDefId, referents, revoked: true }` instead: `kanon_revoked`, never verified, in any mode.
3. Compute `revealDigest` yourself from the revealed `encoded` values of sub-proof `i` and the proof request predicates mapped to slots. Never use a holder-supplied digest. More than 2 predicates, an unknown attribute or a threshold out of range: `kanon_rev_unbindable`.
4. Every entry shares the top-level `tagSalt` and `presentationTag`. Otherwise `kanon_rev_binding`.
5. Use the VER-001 block (a client running VER-002 alone reads the latest block). If it is more than 30 seconds old: `kanon_rev_rpc`.
6. `eth_call` `verifyNonRevocation(issuerOrgId, credDefId, { proof, root, nonce: BigInt(request.nonce), revealDigest, presentationTag, tagSalt })` at that block, or `verifyNonRevocationAt(issuerOrgId, credDefId, asOf, { ... })` for a past moment, with an explicit gas of at least 1,000,000. Below `MIN_VERIFY_GAS` (400,000 left before the Groth16 check) the call reverts `InsufficientVerifyGas`. A revert or RPC error: `kanon_rev_rpc`. `ROOT_NOT_ACCEPTED`: `kanon_rev_stale`. `INVALID_AS_OF`: `kanon_rev_as_of`. Any other non-OK result: `kanon_rev_invalid`. On these two only, wait up to 6 seconds for a newer head, apply step 5 to it and run step 6 again for every entry at that newer block, because the holder may have synced on a node ahead of yours. Never retry at an older block.

The step 6 call sends the whole SNARK and an unsalted `revealDigest` to the RPC, so the RPC operator can test guesses of the revealed values and predicates (`REVOCATION.md` section 9). Verifiers that care use their own RPC node, and every verifier uses a fresh nonce per request.

Failures use the VER-001 mode (reject by default, warn for tests only). There is no separate switch.

## Org admin and members

- `transferAdmin(org, newAdmin)` only offers the admin role. The new account takes it with `acceptAdmin(org)`, and the admin can withdraw the offer with `cancelAdminTransfer(org)`. `pendingAdminOf(org)` reads the offer.
- `addMember`, `acceptMembership`, `transferAdmin` and `acceptAdmin` need the org `PENDING` or `APPROVED`. `rotateAdmin`, `removeMember` and `leaveOrg` work in any status.
- Every admin change (`acceptAdmin`, `rotateAdmin`, governance `replaceAdmin`) and every org status other than `APPROVED` drops all pending invites and the admin offer (`PendingCleared`). `isInvited` is true only for a live invite.
- `removeMember` and `leaveOrg` also drop the admin offer when it names that account (`AdminTransferCancelled`), so a removed or departed member can't take the org with `acceptAdmin` (ORG-010). They leave a committed next admin alone, because the contract holds only its digest: a removed or departed member whose address is committed can still take the org with `rotateAdmin` until governance `replaceAdmin`. Never commit an address that is or may become a member.

### Admin pre-rotation

KERI style: the admin commits a hash of the next admin, and only that next admin can later take the org, with no governance vote (`OPERATIONS.md` section 4).

- Digest: `keccak256(abi.encode(uint256 chainId, address orgRegistry, bytes16 orgId, address nextAdmin, bytes32 salt))`, with the org registry proxy address from `KanonVdrInfo.registries()`. Check the encoding against `test/v2/vectors/pre-rotation-v2.json`. Compute it offline with a fresh random 32 byte salt and a fresh key that never sent a transaction. Never send the next admin address or the salt to an RPC before the rotation, because that reveals the commitment.
- Use a different next admin key for every org. An address is in at most one org per VDR, so after a key committed for two orgs rotates the first, `rotateAdmin` on the second reverts `AdminIsMemberOfAnotherOrg` and only governance `replaceAdmin` recovers it.
- `commitNextAdmin(orgId, digest)`: org admin only (`NotOrgAdmin`), org `PENDING` or `APPROVED` (`OrgClosed`), only while `nextAdminDigestOf(orgId)` is zero (`NextAdminAlreadyCommitted`). A zero digest reverts `ZeroDigest`. The governance org reverts `GovernanceOrgNoPreRotation(orgId)`, so every handover of it names the new admin in a proposal. Emits `NextAdminCommitted(orgId, digest)`. Commit soon after the org is registered: until then a thief with the admin key can commit its own next admin.
- The contract can't check what a digest commits to, so a wrongly encoded one is accepted and only governance `replaceAdmin` gets rid of it. Right after `commitNextAdmin` or `rotateAdmin`, recompute the digest offline and compare it with `nextAdminDigestOf(orgId)`.
- `rotateAdmin(orgId, salt, newNextDigest)`: sent by the committed next admin itself, since the contract rebuilds the digest from `msg.sender`. Any other sender, salt, org, chain or registry reverts `NextAdminMismatch(orgId, caller)`. It works in any org status. `newNextDigest` must be non-zero (`ZeroDigest`), and the next admin must not be the current admin (`SameAdmin`) and must be in no other org (`AdminIsMemberOfAnotherOrg`). It changes the admin like `acceptAdmin` (`OrgAdminChanged` with `byGovernance=false`, then `PendingCleared`, so the old admin loses its membership and every invite and admin offer drops), stores `newNextDigest` and emits `AdminRotated(orgId, oldAdmin, newAdmin, newNextDigest)`. `newNextDigest` must commit another fresh key, never the one being revealed.
- While a digest is set, `transferAdmin` and `acceptAdmin` revert `PreRotationActive(orgId)`, including for an offer made before the commit (`cancelAdminTransfer` still works), so the admin changes only through `rotateAdmin` or governance `replaceAdmin`. `rotateAdmin` always stores a new digest, so only `replaceAdmin` brings `transferAdmin` back.
- Only `rotateAdmin` (which stores `newNextDigest`) and governance `replaceAdmin` (which clears the digest and emits `NextAdminCleared(orgId)`) change a digest. The current admin can't change or clear it. After `replaceAdmin` the new admin can commit again. `setOrgStatus` leaves it alone.
- The next admin key is a cold key kept outside the agent wallet. Agents (ACA-Py, Credo) may send `commitNextAdmin` with the admin key but never hold the next admin key or sign `rotateAdmin`. An operator signs `rotateAdmin` offline with the cold key. After a rotation the cold key is the admin. By default (pending Dave) it stays admin and offline, and adds a new agent key as a member that issues and revokes. Governance `replaceAdmin` is the way back to an agent admin (`OPERATIONS.md` section 4).

## What v2 removes

Mode A (`AnonCredsStatusRegistry`, `kanonCredId`), the v1 Mode B contracts and circuit (`MerkleStateRegistry`, `NonRevocation(26,16,1)`, `kanonZkSig`, the issuer BabyJubjub key, the issuance tracker), native `CL_ACCUM` rev reg defs, status lists and tails files, the org admin `deactivateDid`, user DIDs, and the v1 ids `did:kanon:org:0x<64 hex>` and `did:kanon:user:*`. Delete them from the v2 clients. Groth16 and Poseidon stay only as KNR-2.
