# Kanon v2 revocation build spec (KNR-2)

Status: build spec, 27 Nov 2026. It replaces the native AnonCreds `CL_ACCUM` revocation that is in the v2 working tree today. Items tagged `pending Dave` have a default that is one constant or one config value away from changing.

Scheme name: KNR-2, Kanon non-revocation v2. It is a hardened rebuild of Vinay's v1 Mode B (`contracts/state/MerkleStateRegistry.sol`, `circom/src/non_revocation.circom` on `origin/main`). It uses no cryptographic accumulator and no tails files.

## 1. Decision summary

- AnonCreds cred defs are always registered without a `revocation` key. ACA-Py and wallets never create a `CL_ACCUM` rev reg, a tails file or a status list. Stock `anoncreds-rs` sees a non-revocable credential.
- Each revocable cred def has exactly one revocation registry. The cred def record stores its `revRegId`, set in the same `registerCredDef` call and never changed (Dave: "cred def point to the revocation registry", "one rev reg per cred def").
- The registry is a depth 24 Poseidon Merkle tree held fully in contract storage. The contract computes every root itself. The issuer inserts one leaf per credential and revokes by leaf index. The tree keeps each leaf with the block time it was inserted and, once revoked, the block time of the revoke. The issuer never sends a root, a path or a date.
- The leaf commits to the cred def, the credential's AnonCreds `encoded` attribute values, and a holder commitment `Poseidon(3, linkSecretLo, linkSecretHi, blind)`. The holder sends only the commitment to the issuer, inside the AnonCreds credential request `entropy` field.
- At presentation the Kanon wallet module makes a Groth16 proof that it knows the opening of a live leaf under an acceptable root, that the leaf's attributes give exactly the reveal mask, revealed values and predicate results of the CL proof, and a per-presentation tag tied to its link secret, the verifier's nonce and a holder salt.
- The same proof answers "not revoked now" or "no revocation recorded as of one past moment". The verifier's own saved request says which. A failed check for now never falls back to a past moment.
- The verifier recomputes the reveal digest from the CL proof itself and checks the SNARK with one read-only `eth_call` to `verifyNonRevocation`, or `verifyNonRevocationAt` for a past moment. The check is mandatory for every revocable `did:kanon` cred def. It is not opt-in.
- Freshness is by revocation epoch. Inserts never make a root stale. A root stays accepted until `graceSeconds` (default 60) after the first revoke that follows it, and later revokes never shorten that. So a revoked leaf is live in no accepted root `graceSeconds` after its own revoke block. The verifier also refuses an RPC whose head is more than 30 s old.
- Issuers can revoke in any org or cred def status, and while the contracts are paused (Dave: suspended or archived issuers must still revoke). An org that is not APPROVED can't insert leaves, so a SUSPENDED or ARCHIVED district keeps revoking but issues no new revocable credentials, and its past credentials keep verifying (Dave, 30 Nov 2026). The district is the org, so a closed school changes nothing on chain. Wallets only read RPC.
- Mode A, v1 Mode B contracts, `kanonCredId`, `kanonZkSig`, the issuer BabyJubjub key and the EdDSA check are gone.

Measured with `bash circom/v2/build.sh` (see `circom/v2/manifest.json`): the circuit in section 4 compiles to 10,272 constraints and 10,307 wires (circom2 0.2.23, `--O2`), with 7 public and 68 private inputs, so it fits a 2^14 ptau. The dev zkey is 8.98 MB and the wasm 6.82 MB. snarkjs 0.7.6 under Node proves in 355 to 440 ms on an Apple silicon dev laptop. Using A's link secret on B's leaf fails at witness generation, and changing the public salt makes `groth16.verify` return false (`npm run test:circuit`). The gas table in section 2 was an early bench with a linked PoseidonT4. The deployed hasher is checked by the `gas` tests in `test/v2/KanonRevocationRegistry.test.ts` (`KANON_GAS_LOG=1` prints the numbers).

## 2. On-chain contracts

Solidity 0.8.24, OZ upgradeable 5.6.1, UUPS on `KanonRegistryBase` (`contracts/v2/lib/KanonRegistryBase.sol`), ERC-7201 storage. Roles are unchanged: `DEFAULT_ADMIN`, `UPGRADER` and `CONFIG` to the Kanon timelock, `GOVERNANCE` to the VDR timelock, `PAUSER` to the pauser Safe.

### 2.1 Hasher

- `poseidon-solidity` 0.0.5 becomes a direct, pinned dependency of the contracts repo (today it is only transitive through `@zk-kit/imt.sol`).
- `PoseidonT4` is deployed once per chain as its own contract and called through an interface held in storage. It is not linked. Linking a library with a `public` function needs `unsafeAllowLinkedLibraries` in OZ upgrades validation, and vendoring it as an internal library breaks the 24 KB limit (`allowUnlimitedContractSize: false` in `hardhat.config.ts`).
- `PoseidonT4` is about 32 KB under viaIR, so it gets a hardhat compiler override with `viaIR: false`.
- Its `hash` is `pure`, so a plain `STATICCALL` works (library call protection only applies to state-changing functions). A test pins `IPoseidonT4.hash([2, 0, 0])` against circomlibjs.

```solidity
// contracts/v2/interfaces/IPoseidonT4.sol
interface IPoseidonT4 {
    function hash(uint256[3] memory inputs) external pure returns (uint256);
}
```

### 2.2 Verifier

`KanonNrVerifierV2` is the snarkjs Groth16 verifier for the circuit in section 4, with two constants appended by the build script. Not upgradeable.

```solidity
// contracts/v2/interfaces/IKanonNrVerifier.sol
interface IKanonNrVerifier {
    function verifyProof(
        uint256[2] calldata a,
        uint256[2][2] calldata b,
        uint256[2] calldata c,
        uint256[7] calldata pub
    ) external view returns (bool);

    /// keccak256 of the verification_key.json bytes the contract was generated from.
    function VKEY_HASH() external view returns (bytes32);

    /// True for any zkey that did not come from the production ceremony.
    function IS_DEV() external view returns (bool);
}
```

### 2.3 KanonRevocationRegistry

Full rewrite of `contracts/v2/registries/KanonRevocationRegistry.sol` and `contracts/v2/interfaces/IKanonRevocationRegistry.sol`.

```solidity
// SPDX-License-Identifier: Apache-2.0
pragma solidity 0.8.24;

import {IKanonNrVerifier} from "./IKanonNrVerifier.sol";

/// KNR-2, docs/v2/REVOCATION.md section 2.3.
/// Rev reg id text: did:kanon:<vdr>:org:<issuerOrgId>/anoncreds/v0/REV_REG_DEF/<revRegId>.
/// The tree for a cred def is keyed by credDefKey = KanonTypes.key(issuerOrgId, credDefId).
interface IKanonRevocationRegistry {
    struct Registry {
        bool exists;
        uint32 circuit;
        uint32 nextIndex;
        uint32 revokedCount;
        uint64 revEpoch;
        uint64 revEpochStartedAt;
        uint64 createdAt;
        uint256 root;
    }

    /// Times are unix seconds of the insert and revoke blocks. revokedAt is LIVE until the leaf is revoked.
    /// Level 0 of the tree holds Poseidon(ENTRY_TAG, leaf, issuedAt + revokedAt * 2^64).
    struct Entry {
        uint256 leaf;
        uint64 issuedAt;
        uint64 revokedAt;
    }

    /// proof is [a0, a1, b00, b01, b10, b11, c0, c1] in Solidity calldata order, as snarkjs
    /// exportSolidityCallData prints it (b coordinates already swapped).
    struct NonRevocationProof {
        uint256[8] proof;
        uint256 root;
        uint256 nonce;
        uint256 revealDigest;
        uint256 presentationTag;
        uint256 tagSalt;
    }

    enum VerifyResult {
        OK,
        NOT_REVOCABLE,
        NO_REGISTRY,
        INPUT_OUT_OF_FIELD,
        ROOT_NOT_ACCEPTED,
        NO_VERIFIER,
        PROOF_INVALID,
        INVALID_AS_OF
    }

    error NotOrgMember(bytes16 orgId, address caller);
    error OrgNotApproved(bytes16 orgId);
    error MissingCapability(bytes16 orgId);
    error DidNotApproved(bytes16 orgId);
    error CredDefNotFound(bytes16 issuerOrgId, bytes16 credDefId);
    error CredDefNotApproved(bytes16 issuerOrgId, bytes16 credDefId);
    error NotRevocable(bytes16 issuerOrgId, bytes16 credDefId);
    error EmptyBatch();
    error BatchTooLarge(uint256 got, uint256 max);
    error InvalidLeaf(uint256 leaf);
    error DuplicateLeaf(uint256 leaf, uint32 index);
    error RegistryFull(uint32 nextIndex, uint256 adding);
    error IndexOutOfRange(uint32 index, uint32 nextIndex);
    error InvalidLevel(uint8 level);
    error InvalidGraceSeconds(uint64 value);
    error ZeroAddress();
    error VerifierAlreadySet(uint32 circuit);
    error UnknownCircuit(uint32 circuit);
    error DevVerifierNotAllowed(uint32 circuit, uint256 chainId);
    error InsufficientVerifyGas(uint256 gasLeft, uint256 needed);

    event RevocationRegistryCreated(
        bytes32 indexed credDefKey, bytes16 indexed issuerOrgId, bytes16 indexed credDefId, uint32 circuit
    );
    event LeafInserted(bytes32 indexed credDefKey, uint32 indexed index, uint256 leaf);
    event LeafRevoked(bytes32 indexed credDefKey, uint32 indexed index);
    event RootUpdated(bytes32 indexed credDefKey, uint256 root, uint64 revEpoch, uint32 nextIndex, uint32 revokedCount);
    event GraceSecondsSet(uint64 from, uint64 to);
    event VerifierSet(uint32 indexed circuit, address verifier, bytes32 vkeyHash, bool isDev);
    event ActiveCircuitSet(uint32 from, uint32 to);

    /// whenNotPaused. Caller is a member of issuerOrgId. Org APPROVED with canIssue, issuer DID APPROVED. Cred def
    /// APPROVED with revRegId != 0. 1..MAX_INSERT leaves, each 0 < leaf < p and never seen before in this tree.
    /// Creates the registry on first use (pins circuit = activeCircuit). Returns the index of leaves[0].
    function insertLeaves(bytes16 issuerOrgId, bytes16 credDefId, uint256[] calldata leaves)
        external
        returns (uint32 firstIndex);

    /// NOT pause gated. Caller is a member of issuerOrgId (any org, DID or cred def status) or holds
    /// GOVERNANCE_ROLE. 1..MAX_REVOKE indices, each < nextIndex. Already revoked indices are skipped and keep their
    /// first date. The date is always the block time, the caller can't pick it.
    /// If at least one leaf changed: revEpoch++, revEpochStartedAt = block.timestamp. Returns the number changed.
    function revoke(bytes16 issuerOrgId, bytes16 credDefId, uint32[] calldata indices) external returns (uint32 changed);

    /// Not revoked now: the proof must hold for NOW, which only a LIVE entry does.
    /// credDefFelt is computed here, never taken from the caller. Cred def, org and DID status are VER-001's job.
    /// Reverts InsufficientVerifyGas when the call has too little gas for the Groth16 check, so an under-funded
    /// eth_call is an RPC failure and never PROOF_INVALID.
    function verifyNonRevocation(bytes16 issuerOrgId, bytes16 credDefId, NonRevocationProof calldata p)
        external
        view
        returns (VerifyResult);

    /// No revocation recorded as of `asOf` (issuedAt <= asOf < revokedAt). INVALID_AS_OF unless
    /// 0 < asOf < block.timestamp, so a block that can still revoke for that second never gets an answer. A root of an
    /// older epoch is accepted within the grace and only when asOf is before the revoke that ended its epoch.
    function verifyNonRevocationAt(bytes16 issuerOrgId, bytes16 credDefId, uint64 asOf, NonRevocationProof calldata p)
        external
        view
        returns (VerifyResult);

    /// The root rule of verifyNonRevocation.
    function isRootAcceptable(bytes16 issuerOrgId, bytes16 credDefId, uint256 root) external view returns (bool);
    function registryOf(bytes16 issuerOrgId, bytes16 credDefId) external view returns (Registry memory);
    /// For issuers. It shows the RPC which index the caller cares about, so holders read dates from chunk().
    function entryAt(bytes16 issuerOrgId, bytes16 credDefId, uint32 index) external view returns (Entry memory);
    /// Where `leaf` was inserted, also after it was revoked. Lets an issuer recover an index after a lost receipt
    /// while inserts are refused (paused, SUSPENDED).
    function leafIndexOf(bytes16 issuerOrgId, bytes16 credDefId, uint256 leaf) external view returns (bool found, uint32 index);

    /// Level 0 is the entry hashes, level DEPTH is the root. Unset nodes read as the zero subtree hash of their level.
    function nodeAt(bytes16 issuerOrgId, bytes16 credDefId, uint8 level, uint32 index) external view returns (uint256);

    /// Entries [chunkIndex * 256, chunkIndex * 256 + 255] as `leaves` and `times` (issuedAt + revokedAt * 2^64), both 0
    /// where nothing was inserted, and the 16 siblings above the chunk (levels 8..23),
    /// read in one call so they are consistent with `root`.
    function chunk(bytes16 issuerOrgId, bytes16 credDefId, uint32 chunkIndex)
        external
        view
        returns (
            uint256[256] memory leaves,
            uint256[256] memory times,
            uint256[16] memory upperSiblings,
            uint256 root,
            uint64 revEpoch,
            uint32 nextIndex
        );

    function credDefFelt(bytes16 issuerOrgId, bytes16 credDefId) external pure returns (uint256);
    function zeroRoot() external view returns (uint256);
    /// The registries and hasher this one reads, set once at initialize.
    function dependencies() external view returns (address orgs, address dids, address credDefs, address hasher);
    function graceSeconds() external view returns (uint64);
    function activeCircuit() external view returns (uint32);
    function verifierOf(uint32 circuit) external view returns (address);

    /// CONFIG_ROLE. 0..MAX_GRACE_SECONDS.
    function setGraceSeconds(uint64 seconds_) external;

    /// CONFIG_ROLE. Write-once per circuit. A verifier with IS_DEV() true is refused outside chains 31337 and 55056,
    /// here and in initialize.
    function setVerifier(uint32 circuit, IKanonNrVerifier verifier) external;

    /// CONFIG_ROLE. The circuit must have a verifier. Only registries created afterwards use it.
    function setActiveCircuit(uint32 circuit) external;
}
```

Implementation:

```solidity
contract KanonRevocationRegistry is KanonRegistryBase, IKanonRevocationRegistry {
    /// @custom:storage-location erc7201:kanon.v2.KanonRevocationRegistry.dated
    struct RevocationStorage {
        IKanonOrgRegistry orgs;
        IKanonDidRegistry dids;
        IKanonCredDefRegistry credDefs;
        IPoseidonT4 hasher;
        uint64 graceSeconds;
        uint32 activeCircuit;
        mapping(uint32 => IKanonNrVerifier) verifiers;
        uint256[25] zeros;
        mapping(bytes32 => Registry) regs;
        mapping(bytes32 => mapping(uint256 => uint256)) nodes;       // (level << 32) | index, level 0 = entry hashes, 0 = zero subtree
        mapping(bytes32 => mapping(uint256 => Entry)) entries;
        mapping(bytes32 => mapping(uint256 => uint32)) leafIndexPlusOne;
        mapping(bytes32 => mapping(uint256 => uint64)) rootEpochPlusOne;
        mapping(bytes32 => mapping(uint64 => uint64)) epochStartedAt;  // revoke time that started each epoch > 0
        mapping(bytes32 => mapping(uint64 => uint64)) epochGraceEndsAt; // that revoke time plus the graceSeconds then
    }

    uint256 internal constant P = 21888242871839275222246405745257275088548364400416034343698204186575808495617;
    uint8 public constant DEPTH = 24;
    uint256 public constant NODE_TAG = 2;
    uint256 public constant ENTRY_TAG = 6;
    uint64 public constant LIVE = type(uint64).max;      // revokedAt of an entry that is not revoked
    uint64 public constant NOW = type(uint64).max - 1;   // asOf of verifyNonRevocation
    uint256 public constant MAX_INSERT = 128;
    uint256 public constant MAX_REVOKE = 32;
    uint64 public constant MAX_GRACE_SECONDS = 600;
    uint256 public constant CHUNK_BITS = 8;
    uint256 public constant MIN_VERIFY_GAS = 400_000;

    function initialize(
        Roles calldata roles,
        IKanonOrgRegistry orgs,
        IKanonDidRegistry dids,
        IKanonCredDefRegistry credDefs,
        IPoseidonT4 hasher,
        IKanonNrVerifier verifier,
        uint64 graceSeconds_
    ) external initializer;
}
```

`P` is the BN254 scalar field order (the circom and snarkjs field). The contract and every client use this one constant, and the vectors pin it.

Entries and dates:

- Level 0 of the tree holds `entry = Poseidon(ENTRY_TAG, leaf, issuedAt + revokedAt * 2^64)`, both times in unix seconds below 2^64. An index nobody inserted holds 0.
- `issuedAt` is the block time of the `insertLeaves`. `revokedAt` is `LIVE` (2^64 - 1) until the block time of the `revoke` replaces it. The contract takes both from the block, so an issuer can't backdate or postdate either one. The recorded time is the date that counts (final, Dave, 16 Dec 2026). If a licence stops being valid on 5 June and the revoke is recorded on 8 June, the holder can still prove "no revocation recorded" for 6 June.
- An entry answers for a moment `asOf` when `issuedAt <= asOf < revokedAt`. The issue second passes, the revoke second fails. An entry inserted and revoked in one block passes for no moment.
- `NOW` (2^64 - 2) is the `asOf` of `verifyNonRevocation`. Only a `LIVE` entry is above it.
- `verifyNonRevocationAt(asOf)` needs `0 < asOf < block.timestamp`, otherwise `INVALID_AS_OF`. The head's own second is refused, so no block that can still record a revoke for that second is ever used to answer for it.
- The dates come from `chunk()`, which a wallet reads anyway. `entryAt` is for issuers, since it shows the RPC the exact index.
- This is a fresh deploy only. A registry from before the dates keeps leaves where this one keeps entry hashes, so reading it in place would make every old credential unprovable and every revoke of one a silent no-op. The storage namespace is therefore a new one (`kanon.v2.KanonRevocationRegistry.dated`): the storage layout check fails against a release without dates, `propose-upgrade.ts` refuses a proxy whose registry has no `LIVE()`, and a proxy upgraded anyway reverts on every insert, revoke and check.

Rules:

- `initialize` sets `zeros[0] = 0`, `zeros[i] = hasher.hash([NODE_TAG, zeros[i-1], zeros[i-1]])`, `verifiers[2] = verifier`, `activeCircuit = 2` (circuit 1 was the one without dates and is never registered here), `graceSeconds = graceSeconds_` (deploy default 60). Passing the first verifier in `initialize` means no timelock proposal is needed before the first revocable cred def, since `scripts/v2/deploy.ts` grants `CONFIG` straight to the Kanon timelock.
- `zeroRoot()` returns `zeros[24]`. The vector file pins it (KNR-2 scratch: 4246502362692190979724870399051092888131299617337206362676313193849720805667).
- `insertLeaves` reads `credDefs.revocationOf(issuerOrgId, credDefId)` (section 3), never `getCredDef`, which would copy the whole 96 KiB `value` into memory. On first use it writes `regs[key] = {exists: true, circuit: activeCircuit, createdAt: now, root: zeros[24]}`, sets `rootEpochPlusOne[zeros[24]] = 1` and emits `RevocationRegistryCreated`. Entries go to slots `nextIndex..nextIndex+n-1` and parents are rebuilt level by level, so a batch costs about `3n + 24` hashes. Then `rootEpochPlusOne[root] = revEpoch + 1`, one `LeafInserted` per leaf and one `RootUpdated`.
- `DuplicateLeaf` uses `leafIndexPlusOne`, which is never cleared on revoke. A batcher retry after a lost receipt reverts instead of adding a second copy, and a revoked leaf can never be re-inserted.
- `revoke` writes the block time into each entry that is still `LIVE`, recomputes its path from stored siblings and writes the touched nodes. An index that is already revoked is skipped and keeps its first date. After the batch, if `changed > 0`: `revEpoch += 1`, `revEpochStartedAt = block.timestamp`, `epochStartedAt[key][revEpoch] = block.timestamp`, `revokedCount += changed`, `rootEpochPlusOne[root] = revEpoch + 1`, one `LeafRevoked` per changed index and one `RootUpdated`.
- `isRootAcceptable`: `e = rootEpochPlusOne[key][root]`, false when `e == 0`. With `epoch = e - 1`, true when `epoch == revEpoch`, or when `block.timestamp <= min(epochGraceEndsAt[key][epoch + 1], epochStartedAt[key][epoch + 1] + graceSeconds)`. `revoke` writes both for the epoch it starts. Start times only grow, so a leaf revoked at time t is live in no accepted root after `t + graceSeconds`, and a burst of revokes (a bulk revoke split into `MAX_REVOKE` chunks, or one revoke per block) never cuts the grace of an older root.
- The root rule for a past moment is tighter. The root of the current epoch is always fine, because it holds every date. An older root is accepted only within the same grace and only when `asOf < epochStartedAt[key][epoch + 1]`, the time of the revoke that ended its epoch. That root does not know about that revoke, so without this rule a credential revoked at t could be shown as fine for a moment after t during the grace.
- `verifyNonRevocationAt` first gives `INVALID_AS_OF` unless `0 < asOf < block.timestamp`, and then runs the same steps as `verifyNonRevocation` with the rule above and `asOf` as the last public input.
- `verifyNonRevocation`, in order: `revocationOf` gives `revRegId == 0` then `NOT_REVOCABLE`. `!regs[key].exists` then `NO_REGISTRY`. Any of `root, nonce, revealDigest, presentationTag, tagSalt` or the 8 proof words `>= P` then `INPUT_OUT_OF_FIELD`. `!isRootAcceptable` then `ROOT_NOT_ACCEPTED`. `verifiers[reg.circuit] == 0` then `NO_VERIFIER`. Then, if `gasleft() < MIN_VERIFY_GAS`, revert `InsufficientVerifyGas`, because below that the pairing precompile fails as a false return and a valid proof would read as `PROOF_INVALID`. Then `try verifier.verifyProof(a, b, c, [root, credDefFelt, nonce, revealDigest, presentationTag, tagSalt, NOW])`. False or a revert gives `PROOF_INVALID`. Cred def and org status are not checked here, because VER-001 does that.
- `credDefFelt(org, credDef) = uint256(KanonTypes.key(org, credDef)) % P`.
- `setVerifier` (and `initialize`) requires a non-zero address, `VerifierAlreadySet` if one exists, refuses `IS_DEV() == true` with `DevVerifierNotAllowed` unless the chain id is 31337 or 55056, and emits the verifier's `VKEY_HASH()` and `IS_DEV()`. `IS_DEV` is self-reported, so this only stops an honest mistake, not a hostile CONFIG proposal (the same timelock can upgrade the registry). Existing trees keep their pinned circuit, so a circuit change never strands holders. The Credo integration tests rotate the circuit, issue on both and verify one presentation that mixes them.
- Not pause gated: `revoke` and all views. Pause gated: `insertLeaves`. That is the single `whenNotPaused` modifier, so moving it is a one-line change (`pending Dave`).
- Capacity is 2^24 = 16,777,216 leaves per cred def (final, Dave, 30 Nov 2026). Reaching it means a new cred def.

Gas (hardhat Cancun, deployed hasher, `KANON_GAS_LOG=1`, with the dates):

| Operation | Gas |
|---|---|
| insert 128 leaves into an empty list | 37,880,782 (296k per leaf) |
| revoke 32 indices spread over the whole list | 61,091,273 |
| revoke 32 indices in one chunk | 13,381,338 |
| `chunk()` as `eth_call`, 128 leaves in the chunk | 1,438,052 |

The chain is zero gas. Batch sizes are set so one transaction fits a 100M gas budget with 20 percent headroom (`ASSUMPTIONS.md`), not the 55055 block limit, which is higher. So tests assert `MAX_INSERT` and `MAX_REVOKE` batches stay under 80M with the deployed hasher. If the external call overhead pushes `MAX_REVOKE = 32` over, lower the constant. Verifiers pay nothing because `verifyNonRevocation` is only used through `eth_call`.

## 3. How the cred def points to the registry

Changes to `contracts/v2/interfaces/IKanonCredDefRegistry.sol` and `KanonCredDefRegistry.sol`:

```solidity
struct CredDef {
    bytes16 issuerOrgId;
    bytes16 schemaOwnerOrgId;
    bytes16 schemaId;
    KanonTypes.Status status;
    bytes16 revRegId;          // replaces bool supportsRevocation. Zero means not revocable. Immutable.
    string tag;
    bytes value;
    bytes32 valueHash;
    uint64 createdAt;
    uint64 changedAt;
}

error RevRegIdTaken(bytes16 issuerOrgId, bytes16 revRegId);
error TooManyAttributesForRevocation(uint256 count, uint256 max);

event CredDefRegistered(
    bytes16 indexed issuerOrgId,
    bytes16 indexed credDefId,
    bytes16 schemaOwnerOrgId,
    bytes16 schemaId,
    string tag,
    bytes32 valueHash,
    bytes16 revRegId
);

uint256 public constant MAX_REVOCABLE_ATTRS = 16;

function registerCredDef(
    bytes16 issuerOrgId,
    bytes16 credDefId,
    bytes16 schemaOwnerOrgId,
    bytes16 schemaId,
    string calldata tag,
    bytes calldata value,
    bytes16 revRegId
) external;

/// Cheap read for the revocation registry and clients. Reverts CredDefNotFound.
function revocationOf(bytes16 issuerOrgId, bytes16 credDefId)
    external
    view
    returns (KanonTypes.Status status, bytes16 revRegId);

/// Reverse lookup for resolving a REV_REG_DEF id. Zero when unknown.
function credDefOfRevReg(bytes16 issuerOrgId, bytes16 revRegId) external view returns (bytes16 credDefId);
```

- When `revRegId != 0`: `requireUuidV4(revRegId)`, `RevRegIdTaken` if `credDefOfRevReg[key(issuerOrgId, revRegId)]` is set, and the schema's `attrNames.length` must be at most `MAX_REVOCABLE_ATTRS` (`pending Dave`). The schema is already read in `registerCredDef` through `_schemaState`, so that read also returns the count.
- No call into the revocation registry and no setter. The tree is created lazily by the first `insertLeaves`, keyed by `key(issuerOrgId, credDefId)`, so there is exactly one per cred def by construction, no deploy cycle and no second write. The deploy order in `scripts/v2/deploy.ts` (cred defs, then revocation) stays.
- The registry address is the VDR's `KanonVdrInfo.revocationRegistry`, found from the resolver registry trust anchor. Clients never take it from a presentation or a config file.
- The rev reg id has its own uuid and stays in the agreed grammar `<issuerDid>/anoncreds/v0/REV_REG_DEF/<revRegId>` (`pending Dave`: reuse the cred def uuid instead).

Resolution (CLIENT-SPEC):

- `credentialDefinitionMetadata.kanon.revocation` = `{ revRegId: <full id>, type: "KANON_NONREV_V2", registry: <address>, circuit, depth: 24, graceSeconds }`, or absent when `revRegId == 0`.
- The CL `value` never has a `revocation` key. The registrar refuses to register a value that has one, whatever `revRegId` is.
- Resolving a `REV_REG_DEF` id through the Kanon API (not the AnonCreds registry interface) returns `{ issuerId, credDefId, revocDefType: "KANON_NONREV_V2", value: { root, revEpoch, revEpochStartedAt, nextIndex, revokedCount, graceSeconds, circuit } }`.
- The AnonCreds registry methods `getRevocationRegistryDefinition`, `getRevocationStatusList`, `registerRevocationRegistryDefinition` and `registerRevocationStatusList` return a clear "not supported, did:kanon uses KANON_NONREV_V2" failure. Stock AnonCreds code never calls them because the cred def is non-revocable.

Breaking changes, flagged: the `CredDef` struct, `registerCredDef` signature, `CredDefRegistered` event and ABI. `supportsRevocation` is gone everywhere. No credential schema change and no reserved attributes.

## 4. Circuit

File: `contracts/circom/v2/kanon_nonrev_v2.circom`. Template `KanonNonRevocationV2(depth = 24, nAttr = 16, nPred = 2)`. Source of truth: that file, sha256 `d5ee08ff262e3376efdd54b48903f364017f703b0fcee0cf0cc4641fe7076136` (`circomSha256` in `circom/v2/manifest.json`).

Public inputs, declared in this order (snarkjs public signal order follows declaration order, and a test pins it):

| # | Signal | Meaning |
|---|---|---|
| 0 | `root` | tree root the proof is against |
| 1 | `credDefFelt` | `uint256(key(org, credDef)) mod p`, computed by the contract |
| 2 | `nonce` | the AnonCreds proof request nonce as an integer |
| 3 | `revealDigest` | binds the CL statement (mask, revealed values, predicates) |
| 4 | `presentationTag` | same for every Kanon SNARK in one presentation |
| 5 | `tagSalt` | random, chosen by the holder per presentation |
| 6 | `asOf` | the moment asked about in unix seconds, or `NOW` (2^64 - 2). The contract sets it |

Private inputs: `lsLo`, `lsHi` (the AnonCreds link secret split into 128-bit limbs), `blind`, `issuedAt`, `revokedAt`, `attrs[16]`, `revealMask[16]`, `predIndex[2]`, `predOp[2]`, `predThr[2]`, `leafIndex`, `pathElements[24]`.

Domain tags: `LEAF_TAG = 1`, `NODE_TAG = 2`, `HOLDER_TAG = 3`, `PTAG_TAG = 4`, `REVEAL_TAG = 5`, `ENTRY_TAG = 6`.

Constraints:

1. `Num2Bits(128)` on `lsLo` and on `lsHi`.
2. `holderCommit = Poseidon(HOLDER_TAG, lsLo, lsHi, blind)`.
3. `attrHash = Poseidon16(attrs)`. `leaf = Poseidon(LEAF_TAG, credDefFelt, attrHash, holderCommit)`.
4. Dates: `Num2Bits(64)` on `issuedAt`, `revokedAt` and `asOf`, then `issuedAt <= asOf` and `asOf < revokedAt`. `entry = Poseidon(ENTRY_TAG, leaf, issuedAt + revokedAt * 2^64)`. The range checks come first, so the packed word opens only one way and the comparisons can't wrap.
5. Membership of `entry`: `Num2Bits(24)(leafIndex)`, each level `Poseidon(NODE_TAG, left, right)` with left and right chosen by the index bit. The result must equal `root`.
6. Each `revealMask[i]` is boolean. `masked[i] = revealMask[i] * attrs[i]`. `maskNum = Bits2Num(16)(revealMask)`.
7. Each predicate slot: `op` in {0 none, 1 GE, 2 LE} (forced by `isLe * (isLe - 1) === 0` with `isLe = op - active`). The selected attribute uses the exactly-one-match selector (`hits === 1`, so `predIndex` must be in 0..15). For an active slot, the selected value and `thr` are range-checked with `Num2Bits(32)` and compared with `LessThan(32)`. GE fails when `x < thr`, LE fails when `x > thr`. A predicate on a hashed (non-integer) attribute cannot pass the range check.
8. `revealDigest === Poseidon(REVEAL_TAG, maskNum, Poseidon16(masked), Poseidon6(predIndex[0], predOp[0], predThr[0], predIndex[1], predOp[1], predThr[1]))`.
9. `presentationTag === Poseidon(PTAG_TAG, lsLo, lsHi, nonce, tagSalt)`.

Dropped from v1 `NonRevocation(26,16,1)`: the EdDSA-BabyJubjub issuer signature and key (only the issuer's own transactions write the tree, so membership already shows the issuer added the leaf), `credId`, the single `(disclosedIndex, disclosedValue)` pair and the dummy `challenge * challenge` constraint.

Encoding rule, shared by issuer, holder, verifier and the vectors:

- Attribute names on chain are printable ASCII (0x20 to 0x7e, `KanonSchemaRegistry` refuses anything else), so on-chain dedupe, AnonCreds `attr_common_view` and the slot rule below give the same names, and a schema can't register with names that collide only after Unicode case folding or tab, LF or CR stripping. Clients keep the full rule for any input.
- Slots: the schema `attrNames`, lower cased (Unicode default lower case) and then stripped of ASCII space, tab, LF and CR only, sorted ascending by Unicode code point (Python `sorted()`, not JS `<`, which compares UTF-16 code units), padded with 0 to 16. Other whitespace (U+00A0, U+FEFF, U+001C, U+0085 and so on) is kept.
- `felt(encoded)`: `encoded` must be a canonical decimal, `^-?(0|[1-9][0-9]*)$` and not `-0`. Anything else (`007`, `+7`, `-0`, spaces) is unbindable. When it is an i32, `felt = encoded + 2^31` (so 0 <= felt < 2^32). Otherwise `felt = encoded mod p`, and a result below 2^32 is unbindable, so a non-i32 value never collides with an i32 one (`2147483648` is refused). Standard ACA-Py and Credo encoders never produce a refused value. Everyone starts from the CL `encoded` value, which the CL proof already checks. The vectors carry `feltInvalid` and `slots.orderCases`.
- Predicates map as `>= t` to `(GE, t + 2^31)`, `> t` to `(GE, t + 1 + 2^31)`, `<= t` to `(LE, t + 2^31)`, `< t` to `(LE, t - 1 + 2^31)`. A threshold outside `[0, 2^32)` after mapping is unbindable (section 7).
- Predicate triples are sorted ascending by `(slot, op, thr)` and padded with `(0, 0, 0)`.
- `maskNum` bit i is slot i.

Measured (this spec, circom2 0.2.23, `--O2`, snarkjs 0.7.6): 10,272 constraints, 10,307 wires, 7 public, 68 private, zkey 8,979,269 bytes, wasm 6,817,751 bytes, prove 355 to 440 ms in Node 22. The phone witness graph (circom-witnesscalc `build-circuit` v0.1.1) gives the same witness as the wasm, but it doesn't check the constraints: for a false statement it still returns a witness and the proof made from it fails `groth16.verify`. So a wallet checks the dates first and verifies its own proof before sending it. v1 is 26,803 constraints.

### Trusted setup

Local dev (`contracts/circom/v2/build.sh`, labelled dev everywhere):

1. `npx circom2@0.2.23 circom/v2/kanon_nonrev_v2.circom --r1cs --wasm --O2 -o build/circom/v2`.
2. `snarkjs powersoftau new bn128 14`, one `contribute` with random entropy, `prepare phase2` (seconds at 2^14).
3. `snarkjs groth16 setup`, one `zkey contribute`, `zkey beacon` with a fixed hash.
4. Export `vkey.json` and the Solidity verifier. Append `VKEY_HASH = keccak256(vkey.json)` and `IS_DEV = true`. Artifacts are named `kanon_nonrev_v2_DEV.zkey` and so on, with `manifest.json {vkeyHash, zkeySha256, wasmSha256, dev: true}`.
5. `scripts/v2/deploy.ts` refuses a verifier with `IS_DEV() == true` unless the chain id is 31337 or listed in a `DEV_CHAIN_IDS` constant, and `deploy-local.ts` refuses a non dev chain before it deploys anything. The production chain 55055 is never in it. The registry itself refuses a dev verifier off those chains (section 2.3).

Production (not in the one-day build):

- Phase 1: Hermez/PSE `powersOfTau28_hez_final_14.ptau`, checked with `snarkjs powersoftau verify` and its published hash.
- Phase 2: at least 3 independent contributors on separate machines (DigiCred, Ajna/Vinay, and one more chosen by Dave), then a beacon from a drand round announced in advance (reuse `circom/scripts/drand-beacon.js@origin/main`). Publish the transcript. CI runs `snarkjs zkey verify` and recompiles the r1cs with pinned circom and compares the hash.
- The committed v1 `nr_final.zkey` is the dev ceremony (`ceremony.sh:19` says "NOT production-secure") and is not reused.
- Wallets never trust hashes from the artifact host. The sdk ships a pinned table (`sdk/src/v2/revocation/circuits.ts`, written by `build.sh`) of `{vkeyHash, zkeySha256, wasmSha256, vkey}`. The wallet looks up the tree's on-chain `VKEY_HASH` there, refuses a hash it does not pin, and checks the downloaded zkey and wasm sha256 against that entry. A downloaded `manifest.json` is ignored.
- Before a proof leaves the wallet, the prover runs `groth16.verify` with the pinned `vkey` (whose keccak256 is `VKEY_HASH`) and refuses to send a proof that fails. A hostile zkey (for example a zero `delta_1`) can leak private inputs through a proof that does not verify, so the vkey is never exported from the downloaded zkey.
- `artifactBaseUrl` must be `https` (plain `http` only for localhost).

## 5. Issuer flow

The issuer is ACA-Py via CrMS and Traction, plugin `did_kanon/v2_0/revocation/`. A Credo issuer (tests only) uses the same SDK `KanonRevocationIssuer`.

1. Cred def.
   - CrMS creates the cred def with AnonCreds `support_revocation=false` and `options.kanon_revocable=true`.
   - The plugin refuses when the schema has more than 16 attributes. It generates a uuid v4 `revRegId` and calls `registerCredDef(..., revRegId)`. One transaction.
   - `support_revocation=true` on a `did:kanon` cred def is refused with an error that names `kanon_revocable`.
2. Capture the holder commitment. The listener subscribes to the cred-ex v2 state `request-received` and reads the event payload, not a later re-read, because auto-remove may delete the record at `done`.
   - From `cred_request.entropy` it takes `C` matching `^kanon:hc1:[0-9a-f]{64}$` with `0 < C < p`.
   - It stores `KanonLeafRecord {cred_ex_id, connection_id, cred_def_id, commitment, state: committed}`.
   - Without the prefix (a stock wallet), it stores `state: unbound` and emits webhook `kanon::revocation::unbound`. That credential can never pass a Kanon verifier (fail closed). Issuance itself is not blocked.
   - The cred def is the one in the issuer's offer, which is what ACA-Py issues under. A request whose `cred_def_id` differs is refused before issuance (`kanon::revocation::failed`), because anoncreds-rs signs under the offer whatever the request says.
   - Every chain read the leaf needs (`revocationOf`, the schema attribute names) is done before the credential is built. If the RPC fails, or that step raises anything else, issuance is refused with the exchange still at `request-received` and the plugin emits `kanon::revocation::failed`, so a credential never goes out without a leaf record. A non JSON or malformed RPC answer counts as a failed endpoint and the next `rpc_urls` entry is tried.
3. Build the leaf. On `credential-issued`, it takes the issued `values[*].encoded` from the event payload, applies the section 4 encoding, and computes `leaf = Poseidon(1, credDefFelt, Poseidon16(felts), C)`. It queues the leaf (`state: queued`).
4. Batcher. One asyncio task per profile and cred def, single writer. One ACA-Py process owns a signer key, since the lock and nonce handling are per process.
   - Before an `insertLeaves` is sent, each record in it is stored with `insert_unconfirmed = true`. The flag is cleared when the index is known, or when the insert was refused before the send or reverted on chain. A crash, a cancel or an RPC error after the send leaves the flag, and every RPC error after the send is a `KanonError` (`-32603` on the receipt poll is retried).
   - An error never ends the task. It backs off and retries while leaves are queued.
   - After a restart, queued leaves are picked up at startup for the base wallet, on a tenant's first plugin call, or by `POST /did-kanon/v2/revocation/flush`. A `committed` record whose credential went out before the leaf was built is rebuilt from the stored exchange.
   - It flushes every `batch_interval_s` (default 5) or at `MAX_INSERT` (128) queued leaves, through `insertLeaves`.
   - From the receipt's `LeafInserted` events it writes `index` and `state: active`, then emits `kanon::revocation::registered {cred_ex_id, index, tx}`.
   - On `DuplicateLeaf` it reads the existing index and marks the record active.
   - It re-reads the record before it stores the result. A record that was revoked meanwhile (by another writer, or while the receipt was outstanding) stays revoked, and the new index is revoked at once.
5. Revoke. `POST /did-kanon/v2/revocation/revoke {cred_ex_ids[]}` or `{cred_def_id, indices[]}`.
   - It sends `revoke` in chunks of `MAX_REVOKE` at once (no batching delay) and stores `state: revoked` with the tx hash.
   - It works while the org, the cred def or the contracts are SUSPENDED, ARCHIVED, REVOKED or paused.
   - A queued leaf may already be on chain. Revoke looks every queued leaf up with `leafIndexOf` and revokes the index it finds. A flagged leaf that is not there yet may sit in a pending insert, so revoke inserts just that leaf: on `DuplicateLeaf` it takes the index, on success it takes the new index, and either way it then sends `revoke`. An unflagged queued leaf that is not on chain, and a `committed` or `unbound` record, are marked revoked without a transaction.
   - When the client refuses that insert (VDR inactive, no key), the record is stored `revoked` with `insert_unconfirmed` kept and `error` "insert unconfirmed and writes refused, retry the revoke", and every other record in the call is still revoked. `insertLeaves` does not check the VDR, so a pending insert can still land, and a retry resolves it. The batcher never inserts a revoked record.
   - A revoke of an already revoked record checks `entryAt(index)` and sends `revoke` again if its `revokedAt` is `LIVE`.
   - Retries are safe because `revoke` skips entries that are already revoked, so a retry never moves the date.
   - The recorded date is the block time of this transaction. There is no way to send another date, so the issuer revokes as soon as it decides to.
6. Reissue. `POST /did-kanon/v2/revocation/reissue {cred_ex_id}` revokes the old index before the new offer goes out. This narrows the self-mixing residual (section 8).
7. Status. `GET /did-kanon/v2/revocation/{cred_ex_id}` returns `{index, leaf, state, txs, issuedAt, revokedAt}`, with `revokedAt` null while the entry is live. `GET /did-kanon/v2/revocation/registry/{cred_def_id}` returns `registryOf`.
8. CrMS follow-up (digicred-crms, separate PR): the cred def flag, the revoke button calls the plugin route by `cred_ex_id` instead of ACA-Py `/revocation/revoke`, and proof requests go through the prepare helper (section 7).

The issuer writes only with its existing org member key. No BabyJubjub key, no tails server, no off-chain tree.

## 6. Holder flow

The holder is a Credo wallet with the Kanon module (`packages/credo-5` and `packages/credo-6`). It only reads RPC and never signs a chain transaction.

1. Credential request. `KanonWrappedAnonCredsHolderService.createCredentialRequest`:
   - When the resolved cred def has `metadata.kanon.revocation`, it reads the link secret value from `AnonCredsLinkSecretRecord`, checks it is below 2^256 and splits it into `lsLo` and `lsHi`. It draws a 31-byte `blind` and computes `C = Poseidon(3, lsLo, lsHi, blind)`.
   - It calls `anoncreds` `CredentialRequest.create` itself with `entropy = "kanon:hc1:" + hex64(C)`. Credo generates entropy internally (`AnonCredsRsHolderService.js:216` in `@credo-ts/anoncreds` 0.5.19, `.mjs:204` in 0.6.3), so the wrapper copies the link secret lookup and the `create` call for each Credo version. It does not just wrap.
   - It stores a `GenericRecord` `{credDefId, blind, linkSecretId, commitment, requestNonce: credentialRequestMetadata.nonce, startBlock: latest - 10}`, which is included in wallet export.
   - For other cred defs it delegates to the inner service.
2. Store. The wrapped `storeCredential` matches the record by request nonce and links it to the credential id in credential metadata `_kanon/revocation`. It then computes the leaf from the stored `encoded` values.
3. Activate. It scans `LeafInserted` filtered only by the `credDefKey` topic, from `startBlock` forward in pages of 5000 blocks (the live RPC cap), until it finds its leaf and gets the index. It checks the leaf in `chunk(index >> 8)`, not `entryAt(index)`, so the RPC never sees the exact index. The checkpoint only moves up to the head the scan really reached. Until then the credential shows "activating". If nothing appears after 1 hour, it shows "revocation registration failed" and keeps the error for support, but it keeps scanning new blocks, so a leaf mined late (a chain stall, an issuer backlog) still activates. Only a credential that never got a leaf (`credDefMismatch`, `unsupportedCredential`) is final. Deleting the credential deletes this record.
4. Sync. On app open, on a timer (default 10 min) and before every proof, it reads `registryOf` and `chunk(index >> 8)` at one `blockTag`, computes the 256 entry hashes from `leaves` and `times`, rebuilds the path, and checks the path gives the returned root. Its own slot gives `issuedAt` and `revokedAt`. A `revokedAt` other than `LIVE` means the credential shows as revoked, with that time. The wallet keeps a revoked credential, because it can still answer for a past moment. Revoked is not final in the wallet: an explicit sync and the next proof read it again, so one wrong RPC answer cannot brick a live credential (the verifier decides on its own read anyway). A stored index whose chunk slot holds another leaf (`leafMismatch`) is dropped, and activation runs again from the request's start block. If the RPC head is more than `MAX_HEAD_LAG_SECONDS` (30) old, the sync fails with `staleHead` and keeps the stored state, so the wallet shows "Kanon RPC behind" instead of a proof the verifier rejects as `kanon_rev_stale`. This catches a lagging RPC, not a lying one.
5. Selection. `KanonAnonCredsProofFormatService` extends `AnonCredsProofFormatService` and is registered in `V2ProofProtocol({ proofFormats })`.
   - `getCredentialsForRequest` and `selectCredentialsForRequest` strip the `kanon_nonrev` referent before calling super, then add `selfAttestedAttributes.kanon_nonrev = "pending"`. This avoids the throw in auto-selection (`AnonCredsProofFormatService.js:197-198` in 0.5.19) and hides the field from wallet UIs.
   - `acceptProposal` adds the referent, because the stock one copies the holder's proposal, which never has it. `shouldAutoRespondToProposal` and `shouldAutoRespondToRequest` compare proposal and request without it.
   - Only the `anoncreds` proof format is supported for revocable Kanon credentials.
6. Prove. The wrapped `createProof` runs for every selected credential whose cred def is Kanon revocable:
   - The referents are the attribute and predicate referents this credential answers. The mask comes from its revealed referents, and the predicate triples from its predicate referents. More than 2 predicates means refuse with a clear error.
   - `nonce = BigInt(proofRequest.nonce)`. One `tagSalt` (31 random bytes) is shared by every entry. `presentationTag = Poseidon(4, lsLo, lsHi, nonce, tagSalt)`.
   - It proves through an injectable `KanonProver`. Node uses snarkjs. React Native uses a native rapidsnark plus witness calculator adapter, because Hermes has no WebAssembly. Artifacts are downloaded on demand (at most 64 MiB each) and checked by sha256 against the sdk's pinned circuit for the on-chain `VKEY_HASH` (section 4). Every proof is verified locally with the pinned vkey before it is sent. `SnarkjsKanonProver` does it itself. Credo wraps any other configured prover with the same public signal check and a `proofVerifier` the integrator must pass, since snarkjs needs WebAssembly, which Hermes lacks.
   - Each credential is proved with the prover for its own tree's circuit, so one presentation can mix trees on different circuits or VDRs. Every entry shares the one `tagSalt` and `presentationTag`.
   - `asOf` is `NOW`, or the moment the request names (section 7). One `asOf` covers every revocable credential in the presentation. For a past moment the wallet refuses when the moment is not before the time of the block it synced at, when the credential was issued after it, or when it was revoked at or before it. A revoked credential answers for an earlier moment from the current tree, so no archive node is needed.
   - It writes `kanon_nonrev = base64url(JSON {v: 2, tagSalt, presentationTag, entries: [{credDefId, referents: [...sorted, deduplicated], root, proof: [8 decimal strings]}]})`, then calls the inner `createProof`. The value carries no date, because the verifier uses its own.
   - A holder may share a revoked credential on a request for now after a clear warning that the check will fail. The entry of that credential is then `{credDefId, referents, revoked: true}` with no `root` and no `proof`. The verifier gets the AnonCreds attributes and a failed check with the reason `kanon_revoked`. The wallet never does this on its own, and never on a request for a past moment.
   - A request for a past moment is never answered automatically. The wallet shows who asks, the exact time with its time zone, and a warning when the same verifier asked before.
   - It refuses to reveal the `kanon_nonrev` value for any other referent name.
7. If the request has no `kanon_nonrev` referent, the wallet presents CL only. A Kanon verifier rejects it, a stock verifier accepts it (section 8).

## 7. Verifier flow

Credo: extend `KanonWrappedAnonCredsVerifierService` (`packages/credo-*/src/anoncreds/services`). ACA-Py: extend `install_verifier_hook` in `did_kanon/v2_0/anoncreds/verifier.py`. Neither needs a prover, zkey or vkey. Poseidon is needed only for `revealDigest` (circomlibjs in TS, the v1 `zk/poseidon.py` port in Python).

Proof requests: helpers add `requested_attributes.kanon_nonrev = {name: "kanon_nonrev"}` with no restrictions. Credo: `KanonApi.prepareProofRequest` and the format service `createRequest`. ACA-Py: `POST /did-kanon/v2/proof-request/prepare` and a Python helper CrMS calls.

Asking about a past moment:

- `{name: "kanon_nonrev"}` means now. `{name: "kanon_nonrev_at:<unix seconds>"}` means that moment, under the same referent key `kanon_nonrev`. The number matches `[1-9][0-9]{0,11}`. Exactly one such attribute, with no restrictions and no other keys. Any other shape is refused by both sides.
- One moment per request, no ranges, and it covers every revocable credential in the presentation. The proof covers one second, not a day, so the request, the wallet and the result show the exact time with its time zone.
- Zero, the present and the future are refused when the request is made. The verifier never turns a request for now into a past moment or back.
- The AnonCreds `non_revoked` field is not used. A Kanon request whose `non_revoked.to` lies in the past is refused, because ACA-Py drops that field for did:kanon and the answer would silently be about now.
- The moment comes from the verifier's own saved request, never from the presentation and never from the holder's proposal.
- A past-moment request should restrict by `cred_def_id` and reveal a value only one holder has, like a licence number. The SNARK and the AnonCreds proof are not tied together by the maths (section 8), so a holder with an older revoked credential of the same type could pair its CL proof with the SNARK of a newer one.
- Everything else about the issuer (VER-001) is checked as of today.
- The result reads "no revocation recorded as of <time>", never "valid". A past-moment request where no revocable credential was checked fails with `kanon_rev_missing`.

Order:

1. The inner AnonCreds verify passes.
2. VER-001 (`CLIENT-SPEC.md` "Verifier check"): one latest block per presentation, refused when older than `MAX_HEAD_LAG_SECONDS`, then authorization, VDR active and the `schema_id` binding at that block. VER-002 reuses that block and endpoint.
3. VER-002, for every `identifiers[i]` whose cred def is `did:kanon` with `revRegId != 0`, read fresh through `revocationOf`. This runs whatever the request declared, which removes the v1 opt-in (`KanonWrappedAnonCredsVerifierService.ts:96-101,151-175@credo origin/main`).
   - a. The request must contain the `kanon_nonrev` referent and the proof must carry its value. Otherwise `kanon_rev_missing`. A referent in any other shape than the two above gives `kanon_rev_request`.
   - b. Parse the wire. Anything but `v: 2` gives `kanon_rev_missing`. The entry for sub-proof i is the one whose `referents`, as a set of unique keys, equals the set of referents with `sub_proof_index == i` in `requested_proof`. No match, or more than one, gives `kanon_rev_missing`. An entry with `revoked: true` skips the next steps and gives `kanon_revoked` on a request for now, and `kanon_rev_missing` on a request for a past moment.
   - c. Compute `revealDigest` yourself from `requested_proof.revealed_attrs` and `revealed_attr_groups` `encoded` values for sub-proof i, and from the proof request predicates mapped to slots. Never use a holder-supplied digest. More than 2 predicates, an unknown attribute name or a threshold out of range gives `kanon_rev_unbindable`.
   - d. All entries must share the top-level `tagSalt` and `presentationTag`. Otherwise `kanon_rev_binding`.
   - e. Use the VER-001 block. If `now - block.timestamp > MAX_HEAD_LAG_SECONDS` (30), reject with `kanon_rev_rpc`.
   - f. For now, `eth_call verifyNonRevocation(issuerOrgId, credDefId, {proof, root, nonce: BigInt(request.nonce), revealDigest, presentationTag, tagSalt})` at that block number. For a past moment, `verifyNonRevocationAt(issuerOrgId, credDefId, asOf, {...})` with `asOf` from the saved request. Both with at least 1,000,000 gas (the call reverts `InsufficientVerifyGas` below `MIN_VERIFY_GAS` before the Groth16 check). A revert or RPC error gives `kanon_rev_rpc`. `ROOT_NOT_ACCEPTED` gives `kanon_rev_stale`. `INVALID_AS_OF` gives `kanon_rev_as_of`. Any other non-OK result gives `kanon_rev_invalid`.
   - g. On `ROOT_NOT_ACCEPTED` or `INVALID_AS_OF` only, wait up to `STALE_RETRY_MS` (6 s, a block plus margin) for a newer head, apply step e to it, and run step f again for every entry at that one newer block. The holder may have synced on a node a few blocks ahead of the verifier's, after an insert the verifier's node has not seen. Still the same result, or no newer head in time, gives `kanon_rev_stale` or `kanon_rev_as_of`. Never retry at an older block. The contract still decides at a real, fresh, newer block, so the retry cannot widen the revoke window.
4. Failure handling reuses the VER-001 mode (`authorizationCheck` in Credo, the ver001 mode in ACA-Py). The default is reject. `warn` is for tests only. There is no separate switch for VER-002. ACA-Py adds `kanon_ver002::<reason>::<cred_def_id>` notes like VER-001.
5. `kanon_revoked` always means `verified = false`, in `warn` mode too. It is the reason to show only when the AnonCreds proof, VER-001 and every other entry passed. Any other failure comes first, because then the attributes are not proven either.

Freshness policy:

- A proof's root is accepted when it is from the current revocation epoch, or when the revoke that ended its epoch was at most `graceSeconds` ago (default 60, CONFIG range 0 to 600, `pending Dave`).
- Inserts do not bump the epoch, so new issuance never breaks an honest holder's in-flight proof once the verifier's node has the holder's sync block. This was the v1 ring's flaw, and it is also why we reject KMNR's root-age window. A verifier node a few blocks behind does not know a root from a newer insert yet, which step g covers.
- A revoke applies to every proof checked at a verifier head more than `graceSeconds` after the revoke block, because `isRootAcceptable` compares with that head's `block.timestamp`. On a healthy node that is about `graceSeconds` plus one block (5 s) of wall-clock time. A verifier may check at a head up to `MAX_HEAD_LAG_SECONDS` (30) old (step e), so the worst case is `graceSeconds + MAX_HEAD_LAG_SECONDS` plus one block, 95 s at the defaults. It no longer waits for 15 more updates and has a real time bound.
- More revokes inside the grace window (a bulk revoke sent as several `MAX_REVOKE` chunks, several revokes in one block, or one revoke per block from a member key) don't cut an older root's grace. Each root keeps its full `graceSeconds` from the first revoke after it. Nothing retries a `kanon_rev_stale` on its own, so a holder whose proof is older than that needs a new proof request.
- Each revoke stores its grace end (`epochGraceEndsAt`), so raising `graceSeconds` (CONFIG through the Kanon timelock, at most 600) only applies to later revokes and never brings back a root that was already rejected. Lowering it applies at once, also to windows that are still open.
- If nothing is revoked, a root stays valid, which is true.
- A revoked entry keeps its date forever and indices are never reused, so no root that had the leaf live can be accepted again. A root value never recurs, because a revoke writes a dated entry and not an empty slot.
- A check for a past moment uses the current tree, which has every date. An older root is accepted only within the grace and only for moments before the revoke that ended its epoch. During the grace a check for now can still pass for a credential that was just revoked, and a later check for that same second then says it was revoked. Both are right by their own rule.
- The nonce lives in the proof, so an old proof never fits a new request. The head-lag check stops a stale or partitioned RPC from serving state from before a revoke.

## 8. Holder binding and residual risks

What stops revoked holder A from passing with B's material (the confirmed v1 attack):

- B's leaf commits to `Poseidon(3, B.lsLo, B.lsHi, B.blind)`. The issuer and the chain see only the commitment. B's values, index, leaf, commitment, the whole issuer database and all chain data are not enough. Measured: A's link secret on B's leaf fails at witness generation.
- The secret is the real AnonCreds link secret. Lending it means lending the whole wallet identity, which is the AnonCreds deterrent. Mode B v2's separate random secret would make lending cheap.
- Statement equality: the SNARK commits to the reveal mask, every revealed value and up to 2 predicates, and the verifier recomputes the digest from the CL proof. B's SNARK only fits A's CL proof if B's credential states exactly the same revealed facts and passes the same predicates. This replaces v1's single `.some()` match (`KanonWrappedAnonCredsVerifierService.ts:249-266`) and covers predicate-only requests too.
- One tag per presentation, so A cannot mix a borrowed SNARK with proofs made with A's own link secret for other credentials.
- `nonce` is a public input, so a proof cannot be replayed to another request.
- `credDefFelt` is computed in the contract. That removes the v1 DID-URL to `bytes32` bug class.

What cannot be closed without forking `anoncreds-rs` (tell Dave plainly):

- The SNARK cannot prove its `ls` equals the link secret inside the CL proof. Stock `anoncreds-rs` hashes only the verifier nonce into the CL challenge and picks the link-secret blinding itself. A sound bridge needs a fork that takes a chosen blinding and hashes an extra BabyJubjub commitment into the challenge (cross-group equality), plus its Node and React Native wrappers. That is phase 2 research.
- Collusion: a non-revoked B with the same revealed facts gives A its link secret and blind. This is the same as AnonCreds credential sharing.
- Relay, no collusion needed: A, acting as a verifier, sends an honest B the request it got from V (same nonce, referents, predicates and `kanon_nonrev`). B's wallet proves it like any request, and A pairs B's `kanon_nonrev` with A's own CL proof. This passes whenever both credentials state the same revealed facts and predicate results, because neither the SNARK nor the wallet binds the proof to a verifier identity. It is the same power as relaying a whole AnonCreds presentation. Predicate-only requests, and requests that reveal only values many holders share, are relayable. Mitigation: verifiers reveal at least one holder-specific attribute of the revocable credential (name, student id) and check it against the subject.
- A modified wallet can commit a throwaway secret instead of its link secret, so lending that secret costs less. The issuer cannot check it.
- Self-mixing: a holder with a revoked and a live credential of the same cred def (same link secret) can pair the revoked CL proof with the live SNARK when revealed values and predicate results match. Unrevealed attributes are not bound. Mitigation: `reissue` revokes the old credential first, and verifiers reveal what they rely on.
- Empty statement: a request that reveals nothing and asks no predicate of the revocable credential leaves binding to the link secret and tag only.
- Device compromise of B.
- A malicious issuer can always add leaves. Trust in the issuer is unchanged.
- Revocability belongs to the cred def id, not to the CL key. A rogue or compromised member key of the issuer org (no CL private key needed) can undo a revocation in two ways: insert a fresh leaf for the revoked holder in the same registry, or register a second cred def under the org DID with the same `value` and `revRegId = 0`. A credential relabelled to that alias passes the CL check and VER-001, and VER-002 skips it as not revocable. It can also mint credentials under a fresh non-revocable cred def. None of this needs more than the member key, so the real control is org admin and governance oversight of member keys. Relying parties that need revocation must restrict revocable credentials by `cred_def_id` (or check the presented `cred_def_id` is the one they expect), not only by `schema_id` and `issuer_id`. CrMS proof request templates for revocable `did:kanon` credentials should set a `cred_def_id` restriction.
- The same alias works across orgs. `registerCredDef` does not check that a `value` is new, so a second approved org with `canIssue`, an approved DID and a grant on the same schema can register org A's exact `value` with `revRegId = 0`. A revoked credential from org A, relabelled to org B's cred def id, then passes the CL check and VER-001, and VER-002 skips it. It needs no key of org A, only an org B that helps. A uniqueness check on `valueHash` would not stop it, because the same key written as different JSON has another hash. An `issuer_id` restriction stops the cross-org case and a `cred_def_id` restriction stops both. A request that restricts only by `schema_id` gets no revocation guarantee.
- Archive and suspend only stop revocable issuance. A non-revocable cred def registered before its org was ARCHIVED or SUSPENDED makes no chain write at issuance, and VER-001 trusts an ARCHIVED or SUSPENDED issuer, so the org's key can keep issuing under it. The control is governance setting the cred def to SUSPENDED or REVOKED, or the org to REVOKED. The incident runbook suspends those cred defs together with the org (`OPERATIONS.md` section 4 step 1).
- Stolen keys are out of scope for machine trust (Dave, 27 Nov 2026). The runbook is `OPERATIONS.md` section 4, which also covers leaves and alias cred defs planted with the admin key itself. Do not pause the org registry while removing a key, since `removeMember` and `setOrgStatus` are `whenNotPaused` (`replaceAdmin` is not).
- Stock verifiers (no Kanon module) do no revocation check (fail open). Every non-accumulator scheme on a non-revocable CL cred def has this. Relying-party docs must say it.

## 9. Privacy

- The verifier sees the root (shared by every holder of the cred def that synced at the same block), the cred def, its own nonce, a digest of what the CL proof already reveals, the salt and the tag. No leaf, index, commitment or per-credential constant.
- The tag is `Poseidon(ls, nonce, salt)` with a fresh holder salt. A verifier, or a group of verifiers, that reuses one fixed nonce still gets a different tag every time, which fixes the tracking id in KNR-2 as first proposed.
- Mode A's revealed `kanonCredId` and fixed-index status lists (Bitstring Status List, Token Status List) are not used.
- The issuer knows each credential's commitment and index, as it knows the credential. It learns nothing at presentation, because verification is `eth_call` only. Issuer and verifier together cannot match a presentation to a leaf, because the SNARK hides the index and the tag needs the link secret.
- The RPC operator sees the verifier's `eth_call` in full: the cred def, the time, the root, the nonce, the tag and a complete SNARK, and `revealDigest`, which has no salt. The attribute encoding and the schema `attrNames` are public, so an operator can test guesses of the revealed values and predicate thresholds against `revealDigest` (a dictionary search, or matching against a holder roster the operator already has, such as the issuer's). It can also pair a logged SNARK with a CL proof for the same nonce and revealed facts, which matters only for a verifier that reuses a nonce. Until VER-002 verifies the Groth16 proof locally and asks the chain only `isRootAcceptable`, verifiers that care must use their own RPC node (or one they trust) and a fresh nonce for every request.
- The RPC operator also sees the wallet's reads. A chunk read hides the holder only among the filled leaves of that chunk: at most 256, and `nextIndex - 256 * chunkIndex` for the last chunk, which is where every new credential sits (a registry with 6 leaves gives k = 6). Activation checks its leaf through the chunk too. The activation log scan is filtered by cred def only, but its start block shows roughly when the wallet got the credential. The wallet syncs right before every proof (section 6 step 4), so an operator that serves both the wallet and the verifier can link the wallet's chunk read to the verifier's `verifyNonRevocation` call a second later at the same block and root, and with the issuer's records name the holder. Reusing the last timer sync at proof time would narrow this, but any revoke in the registry since that sync would then fail the proof as stale (`pending Dave`, as would reading a decoy chunk next to the real one). The mitigation today is wallets and verifiers using their own RPC node or one not run by the issuer platform.
- The root names the block the holder synced at, so the holder's RPC operator can link a presented root to its read logs. Every root of the current epoch stays acceptable, so a hostile holder RPC can also hand each wallet session a different in-epoch block and tag it that way. The holder RPC is trusted for privacy (it already sees IP, cred def, chunk index and sync time). The head-lag check in section 6 step 4 does not change this. The mitigation is the wallet's own or a trusted RPC node.
- Public chain data shows, per entry and without a name, the index, the issue time and the revoke time, so also the counts per cred def (accepted, Dave, 16 Dec 2026). The insert and revoke events of every earlier version showed the same times. Keeping them in state only makes them easier to read. Indy in its default mode (`ISSUANCE_BY_DEFAULT`) also publishes each revocation by index with its time, but it does not publish issue times one by one. Kanon does, so this is more than an Indy status list shows.
- A proof for a past moment does not show the entry, its dates or whether it is revoked now. It does show that its dates include that moment. A verifier that gets answers from the same person for many moments can narrow them down to one entry, in about 8 to 13 questions in a simulation and fewer for a small issuer. So a wallet shows who asks and for which moment, never shares a past-date proof automatically, and warns when the same verifier asks again.
- A revoked credential that the holder shares anyway (section 6) tells the verifier that it is revoked, together with the revealed attributes. The wallet says so before it shares.
- The leaf hides attribute values because the random `blind` sits inside the commitment.

## 10. What gets removed from the current v2

Contracts repo:

- `IKanonRevocationRegistry` and `KanonRevocationRegistry`: `RevRegDef`, `StatusList`, `registerRevRegDef`, `publishStatusList`, `setRevRegStatus`, `getRevRegDef`, `exists`, `revRegsOf`, `revRegCount`, `revRegAt`, `statusListCount`, `statusListAt`, `statusListAtOrBefore`, `MAX_CRED_NUM`, `MAX_ACCUMULATOR`, `_validateList`, the `revRegsByCredDef` list and the related errors and events.
- `IKanonCredDefRegistry.CredDef.supportsRevocation` and its event field (replaced by `revRegId`).
- `docs/v2/ASSUMPTIONS.md:45-46`: replace with "Revocation is KNR-2 (`docs/v2/REVOCATION.md`), one registry per cred def, the cred def points to it, no accumulators or tails files, issuers revoke in any status. pending Dave (items in REVOCATION.md section 12)".
- `docs/v2/CLIENT-SPEC.md`: the cred def `supportsRevocation` rule, the `REV_REG_DEF` and status list sections (lines 56-69) are replaced by section 3 here, VER-002 is added after VER-001, and "What v2 removes" (line 80) is reworded so it no longer says all of Mode B is removed.

SDK (`sdk/src/v2`): CL_ACCUM rev reg def and status list encoding in `anoncreds.ts` (about lines 316-416), the rev reg and status list reads and writes in `client.ts`, and the old ABI. Regenerate ABIs with `scripts/sync-v2-abis.mjs`.

Credo (`packages/credo-5` and `packages/credo-6`): delete `KanonInitialAccumulators.ts`. In `KanonAnonCredsRegistry.ts`, the rev reg def and status list register and resolve paths (about lines 147-232) return "not supported".

ACA-Py (`did_kanon/v2_0`): rev reg def and status list support in `anoncreds/registry.py` (about lines 183-303) and `client.py` (about lines 221-267, 367-420), the matching errors in `errors.py`, and the `CL_ACCUM` code in `verifier.py:97-100`.

## 11. Build plan

Order: step 0 first. Then 1 and 2 in parallel (2 uses a mock verifier until 1 lands). Then 3, 4 and 5 in parallel. 6 last. Everything runs locally without the live chain.

0. Spec freeze and vectors (sdk, about 1 h, blocks the rest). Add `sdk/test/vectors/revocation-v2.json`, generated with circomlibjs 0.1.7, containing:
   - p, the tags, the zero hashes and `zeroRoot` at depth 24
   - `credDefFelt` from a fixed `(org, credDef)`
   - normalized and sorted slots, `felt` for i32, negative i32 and hashed values
   - the predicate mapping for all four operators
   - `holderCommit`, `leaf` and the entropy string
   - roots and chunks with dates after a script of 5 inserts, 2 revokes and 1 insert at fixed block times, entry hashes, a proof request and presentation for a past moment
   - `revealDigest`, `presentationTag` with salt, and the wire encoding
   - two dev proof fixtures with their public signals, one for now and one for a past moment

   Rewrite `ASSUMPTIONS.md:45-46` and the CLIENT-SPEC sections. Test: `npm test` in sdk.

1. Circuit (contracts repo, about 1.5 h). Add `circom/v2/kanon_nonrev_v2.circom` (copy the scratch file), `circom/v2/build.sh` (section 4 dev setup), and the export of `contracts/v2/verifiers/KanonNrVerifierV2.sol` with `VKEY_HASH` and `IS_DEV`. Add `test/v2/circuit/KanonNonRevV2.test.ts` (snarkjs, mocha) with these cases:
   - honest proof verifies, and B still proves after A is revoked
   - **binding attack:** A's link secret with B's leaf and path fails witness generation, and B's attributes plus A's secret fail
   - wrong `revealDigest`, mask bit outside 16, predicate on a hashed attribute and false predicate all fail
   - wrong tag, swapped salt and swapped nonce fail
   - a revoked entry opens for `issuedAt <= asOf < revokedAt` only, never for `NOW`, and no other pair of dates opens the same entry
   - public signal order is pinned
   - CI asserts 10,272 constraints and the r1cs hash
   - run circomspect if it is available from the official Trail of Bits release

2. Contracts (contracts repo, about 3 h).
   - Add `IPoseidonT4.sol`, `IKanonNrVerifier.sol` and the hardhat override for `poseidon-solidity/PoseidonT4.sol` (`viaIR: false`).
   - Rewrite `IKanonRevocationRegistry.sol` and `KanonRevocationRegistry.sol`. Change `IKanonCredDefRegistry.sol` and `KanonCredDefRegistry.sol` (`revRegId`, `revocationOf`, `credDefOfRevReg`, the 16-attribute check).
   - Update `scripts/v2/deploy.ts`, `deploy-local.ts` and `lib.ts`: deploy PoseidonT4 and the verifier before the registries, pass both to `initialize`, and add the `IS_DEV` guard.

   Tests in `test/v2/KanonRevocationRegistry.test.ts` and `KanonCredDefRegistry.test.ts`:
   - Hasher parity with the vectors. The on-chain root equals the JS tree after a random sequence of inserts and revokes (property test).
   - **Junk root:** there is no function that takes a root, and `isRootAcceptable` is false for random values, for a root never produced, and for an out-of-field root.
   - **Stale root:** a root from before an insert stays accepted. A root from before a revoke is accepted until `graceSeconds` and rejected one second after (`evm_increaseTime`). A second revoke 5 s later, or in the same block, does not cut the older root's grace. `graceSeconds = 0` rejects at the next block. A pre-revoke root is still rejected 30 days later with no updates (the v1 regression).
   - **Revoke path:** revoke takes only indices. Revoking index i records the block time in `entryAt(i)` and the root equals the JS tree. Revoking twice is a no-op that keeps the first date, with no epoch bump. Revoke works while the org is SUSPENDED, ARCHIVED or REVOKED, the cred def is SUSPENDED or ARCHIVED, and the contract is paused. It also works for GOVERNANCE. A non-member is rejected. An out-of-range index reverts.
   - Inserts: blocked when paused, when the org is not APPROVED or lacks `canIssue`, when the cred def is not APPROVED, and when `revRegId == 0`. `DuplicateLeaf` fires on a retry and on re-inserting a revoked leaf. Leaf range checks, capacity and `BatchTooLarge` are covered.
   - Cred def: `revRegId` immutability, uniqueness, `credDefOfRevReg`, more than 16 attributes rejected, the event field.
   - `verifyNonRevocation` with the step 1 fixture returns OK, and each of the 7 public inputs and the proof words tampered gives `PROOF_INVALID`. Also covered: `NOT_REVOCABLE`, `NO_REGISTRY`, `INPUT_OUT_OF_FIELD` and the wrong cred def. Circuit pinning: after `setActiveCircuit(3)`, an old tree still uses verifier 2. `setVerifier` is write-once.
   - **Past moments:** `INVALID_AS_OF` edges, the tighter root rule, random histories (several writes per block) against a plain list of dates, and real proofs in `test/v2/KanonRevocationDates.test.ts`, which runs where the dev zkey was built.
   - Gas: `MAX_INSERT` inserts and `MAX_REVOKE` revokes each under 80M.
   - Run `npm run test:v2`, `lint:v2`, `validate:upgrades:v2`, `coverage:v2` and Slither.

3. SDK (`sdk/src/v2/revocation/`, about 3 h): `constants.ts`, `encoding.ts`, `poseidon.ts` (circomlibjs), `tree.ts` (tree from `chunk()` output and path), `issuer.ts` (insert queue and revoke chunking), `holder.ts` (commitment, entropy, activation scan with 5000-block paging, sync at one blockTag), `prover.ts` (`KanonProver` interface plus snarkjs implementation, injectable file loader), `verifier.ts` (digest from a CL presentation, head lag check, `verifyNonRevocation` call and reason mapping) and `wire.ts`.
   - Tests: the vectors, plus an e2e on a hardhat node: register, insert, prove, verify OK, revoke, still OK inside grace, `ROOT_NOT_ACCEPTED` after `evm_increaseTime`.
   - **Binding attack:** a SNARK built from B's values with A's link secret cannot be produced, and B's own SNARK does not fit a CL statement with different revealed values.

4. Credo (credo-5 and credo-6 in parallel, about 3 h each).
   - `KanonWrappedAnonCredsHolderService` (`createCredentialRequest` reimplemented with Kanon entropy, `storeCredential` link, `createProof` injection), `KanonAnonCredsProofFormatService` (selection fix), `KanonRevocationSyncService` (activation and chunk sync, GenericRecord checkpoint), VER-002 in `KanonWrappedAnonCredsVerifierService`, `prepareProofRequest`, and `KanonModuleConfig.revocation {prover, artifactBaseUrl}`.
   - Delete `KanonInitialAccumulators.ts` and the CL_ACCUM registry paths.
   - Write first: a test that `anoncreds-rs` accepts a `kanon:hc1:` entropy string and that the issuer can create a credential from that request.
   - Jest unit tests with a mocked `KanonClientService`. Integration test with in-memory Askar issuer, holder and verifier agents, real anoncreds-rs and a hardhat node:
     - issue, activate, prove, verify
     - **binding attack:** revoked A's CL proof plus a SNARK from B's values is rejected with `kanon_rev_binding` or `kanon_rev_invalid`
     - B's real SNARK attached to A's CL proof with different revealed values is rejected
     - **stale root:** a proof against a pre-revoke root is rejected after grace
     - **opt-in check:** a proof request without `kanon_nonrev`, a presentation without the value, and a presentation missing the entry for one sub-proof are all rejected
     - auto-selection works with the referent present
     - the holder sends no `eth_sendRawTransaction` (spy on the provider)

5. ACA-Py (`did_kanon/v2_0/revocation/`, about 3 h).
   - Port `poseidon.py` and its constants from v1 `zk/` and check them against the vectors. Add `encoding.py`, `records.py` (`KanonLeafRecord`), `listener.py` (`request-received` and `credential-issued`), `batcher.py`, the routes (revoke, reissue, status, registry, proof-request prepare) and VER-002 inside `install_verifier_hook`.
   - `registry.py` refuses `support_revocation=true` and passes `revRegId` when `kanon_revocable`. Delete the status list code.
   - Write first: a test that `cred_request.entropy` is present in the `request-received` event payload with auto-remove on.
   - pytest with a mocked chain for the listener, batcher and VER-002 reason codes. Integration against a hardhat node running `deploy-local.ts`:
     - **revoke path:** revoke by `cred_ex_id`, then `entryAt(index).revokedAt` is the revoke block's time
     - revoke while the org is SUSPENDED and the contracts paused
     - a retry after a lost receipt
     - **opt-in check:** VER-002 rejects a presentation without the referent

6. Cross-stack e2e (about 2 h). Run a local Besu from `kanon-vdr-besu-genesis` (5 s blocks) with `deploy-local.ts`, an ACA-Py issuer with the plugin, a Credo holder in Node, and ACA-Py and Credo verifiers. Scenarios:
   - (a) issue, activate, verify on both verifiers
   - (b) revoke A: A rejected once grace has passed, B still OK
   - (c) the findings attack (Thread 10) rejected
   - (d) a request without the referent rejected
   - (e) revoke while the org is SUSPENDED and ARCHIVED works
   - (f) a stock-wallet credential (no prefix) is `unbound` and rejected
   - (g) an RPC whose head is more than 30 s behind is rejected
   - (h) two presentations of the same credential share no public value except the root
   - Record prove time, activation latency, sync time at 10k leaves, gas and artifact sizes in the PR.

7. Not in the one-day build: the production ceremony, the React Native native prover adapter, the CrMS changes, and wallet app UI (activating, revoked and failed states).

## 12. Pending Dave

Each item has a default in the code. Changing it means editing one constant or config value, unless noted otherwise.

1. Grace period after a revoke: 60 s (`graceSeconds`, CONFIG, range 0 to 600). In plain words: a revoked credential stops passing within about a minute, and at most about a minute and a half at a verifier whose node is 30 s behind (section 7).
2. Revoke while the contracts are paused for an emergency: allowed (the `whenNotPaused` modifier is left off `revoke`).
3. Revoke by a REVOKED org: allowed, any member of the org can always revoke. GOVERNANCE (a VDR vote) can also revoke for an issuer that lost its keys: allowed (one condition in `revoke`).
4. Stock AnonCreds wallets cannot present revocable Kanon credentials to our verifiers, and stock verifiers do no revocation check. A Credo verifier with `KanonAnonCredsProofFormatService` adds `kanon_nonrev` to every AnonCreds request it sends, so stock wallets also fail auto-selection when no `did:kanon` credential is requested. Adding it only when a restriction names a `did:kanon` id is a small change. For plain wallets the proposal is non-revocable cred defs with a `valid_until` attribute and an expiry predicate (24 h or less, the EUDI ARF model). Default: not built, documented only.
5. Remaining risk: a non-revoked holder who hands over their wallet secret, or a modified wallet, can help a revoked holder. Same bar as AnonCreds. Closing it needs a fork of `anoncreds-rs` later.
6. Revocable credentials are limited to 16 attributes (`MAX_REVOCABLE_ATTRS`) and 2 predicates per credential per proof. A bigger limit means a new circuit and ceremony.
7. Decided by Dave, 16 Dec 2026: the issue time and revoke time of every entry are public on chain (not who, section 9), and the recorded block time is the date that counts for a past moment. There are no issuer-set dates, so whoever revokes does it as soon as possible.
8. Rev reg id: its own uuid (`<issuerDid>/anoncreds/v0/REV_REG_DEF/<uuid>`). The alternative is reusing the cred def uuid.
9. Production trusted setup contributors besides DigiCred and Ajna, and a public drand beacon.
10. Which mobile wallet ships the Kanon module, and whether it is React Native. That decides the native prover work and confirms the assumption every design depends on.
11. Re-issue: should re-issuing always revoke the old credential first? Default: the `reissue` route does it, and plain re-issue does not.
12. After a wallet restore with a new link secret, the old credential cannot be proven and needs re-issue. Default: re-issue through the issuer, no automatic flow.
