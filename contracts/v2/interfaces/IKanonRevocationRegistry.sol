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
