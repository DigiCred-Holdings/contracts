// SPDX-License-Identifier: Apache-2.0
pragma solidity 0.8.24;

import {KanonTypes} from "../lib/KanonTypes.sol";
import {KanonRegistryBase} from "../lib/KanonRegistryBase.sol";
import {IKanonOrgRegistry} from "../interfaces/IKanonOrgRegistry.sol";
import {IKanonDidRegistry} from "../interfaces/IKanonDidRegistry.sol";
import {IKanonCredDefRegistry} from "../interfaces/IKanonCredDefRegistry.sol";
import {IKanonNrVerifier} from "../interfaces/IKanonNrVerifier.sol";
import {IPoseidonT4} from "../interfaces/IPoseidonT4.sol";
import {IKanonRevocationRegistry} from "../interfaces/IKanonRevocationRegistry.sol";

/// KNR-2 depth 24 Poseidon tree per cred def, docs/v2/REVOCATION.md section 2.3.
contract KanonRevocationRegistry is KanonRegistryBase, IKanonRevocationRegistry {
    /// The undated registry used kanon.v2.KanonRevocationRegistry. Its tree can't be read as dated entries, so this one
    /// never shares its storage.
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
        // key (level << 32) | index, level 0 holds entry hashes. 0 reads as the zero subtree of that level.
        mapping(bytes32 => mapping(uint256 => uint256)) nodes;
        mapping(bytes32 => mapping(uint256 => Entry)) entries;
        // never cleared on revoke, so a revoked leaf can't come back
        mapping(bytes32 => mapping(uint256 => uint32)) leafIndexPlusOne;
        mapping(bytes32 => mapping(uint256 => uint64)) rootEpochPlusOne;
        // start time of every epoch after 0, so each root keeps graceSeconds after the revoke that ended its epoch
        mapping(bytes32 => mapping(uint64 => uint64)) epochStartedAt;
        // start time plus the grace in force then, so a later grace raise can't reopen roots it already closed
        mapping(bytes32 => mapping(uint64 => uint64)) epochGraceEndsAt;
    }

    // keccak256(abi.encode(uint256(keccak256("kanon.v2.KanonRevocationRegistry.dated")) - 1)) & ~bytes32(uint256(0xff))
    bytes32 private constant STORAGE_SLOT = 0xab7a48ed124c9da8dfbea957fdbc2e2cac6832e65d2f4a2682c27886efe61e00;

    /// BN254 scalar field, the circom and snarkjs field.
    uint256 internal constant P = 21888242871839275222246405745257275088548364400416034343698204186575808495617;
    /// BN254 base field. Proof words are curve coordinates, so they are bounded by Q, not P.
    uint256 internal constant Q = 21888242871839275222246405745257275088696311157297823662689037894645226208583;
    uint8 public constant DEPTH = 24;
    uint256 public constant NODE_TAG = 2;
    uint256 public constant ENTRY_TAG = 6;
    /// revokedAt of an entry that is not revoked.
    uint64 public constant LIVE = type(uint64).max;
    /// asOf of verifyNonRevocation. Every recorded revocation time is below it, so only a LIVE entry passes.
    uint64 public constant NOW = type(uint64).max - 1;
    uint256 public constant MAX_INSERT = 128;
    uint256 public constant MAX_REVOKE = 32;
    uint64 public constant MAX_GRACE_SECONDS = 600;
    uint256 public constant CHUNK_BITS = 8;
    /// Gas left before the Groth16 call. A valid proof needs about 260k there, and below that the precompiles fail
    /// as a false return, which would read as PROOF_INVALID.
    uint256 public constant MIN_VERIFY_GAS = 400_000;
    uint256 private constant CAPACITY = 1 << 24;
    uint256 private constant CHUNK_COUNT = 1 << 16;
    uint32 private constant DATED_CIRCUIT = 2;

    /// @custom:oz-upgrades-unsafe-allow constructor
    constructor() {
        _disableInitializers();
    }

    function initialize(
        Roles calldata roles,
        IKanonOrgRegistry orgs,
        IKanonDidRegistry dids,
        IKanonCredDefRegistry credDefs,
        IPoseidonT4 hasher,
        IKanonNrVerifier verifier,
        uint64 graceSeconds_
    ) external initializer {
        __KanonRegistryBase_init(roles);
        if (
            address(orgs) == address(0) || address(dids) == address(0) || address(credDefs) == address(0)
                || address(hasher) == address(0)
        ) revert ZeroAddress();
        if (graceSeconds_ > MAX_GRACE_SECONDS) revert InvalidGraceSeconds(graceSeconds_);
        RevocationStorage storage s = _s();
        s.orgs = orgs;
        s.dids = dids;
        s.credDefs = credDefs;
        s.hasher = hasher;
        for (uint256 i = 1; i <= DEPTH; ++i) {
            s.zeros[i] = hasher.hash([NODE_TAG, s.zeros[i - 1], s.zeros[i - 1]]);
        }
        s.graceSeconds = graceSeconds_;
        emit GraceSecondsSet(0, graceSeconds_);
        _setVerifier(s, DATED_CIRCUIT, verifier);
        s.activeCircuit = DATED_CIRCUIT;
        emit ActiveCircuitSet(0, DATED_CIRCUIT);
    }

    function insertLeaves(bytes16 issuerOrgId, bytes16 credDefId, uint256[] calldata leaves)
        external
        whenNotPaused
        returns (uint32 firstIndex)
    {
        RevocationStorage storage s = _s();
        _requireIssuer(s, issuerOrgId, credDefId);
        uint256 n = leaves.length;
        if (n == 0) revert EmptyBatch();
        if (n > MAX_INSERT) revert BatchTooLarge(n, MAX_INSERT);
        bytes32 key = KanonTypes.key(issuerOrgId, credDefId);
        Registry storage reg = s.regs[key];
        if (!reg.exists) _create(s, reg, key, issuerOrgId, credDefId);
        firstIndex = reg.nextIndex;
        if (uint256(firstIndex) + n > CAPACITY) revert RegistryFull(firstIndex, n);

        mapping(uint256 => uint256) storage nodes = s.nodes[key];
        mapping(uint256 => Entry) storage entries = s.entries[key];
        mapping(uint256 => uint32) storage seen = s.leafIndexPlusOne[key];
        uint256[] memory dirty = new uint256[](n);
        for (uint256 i = 0; i < n; ++i) {
            uint256 leaf = leaves[i];
            if (leaf == 0 || leaf >= P) revert InvalidLeaf(leaf);
            uint32 prior = seen[leaf];
            if (prior != 0) revert DuplicateLeaf(leaf, prior - 1);
            uint32 index = firstIndex + uint32(i);
            seen[leaf] = index + 1;
            Entry memory entry = Entry(leaf, uint64(block.timestamp), LIVE);
            entries[index] = entry;
            nodes[index] = _entryHash(s.hasher, entry);
            dirty[i] = index;
            emit LeafInserted(key, index, leaf);
        }
        reg.nextIndex = firstIndex + uint32(n);
        _commit(s, reg, key, dirty, n);
    }

    function revoke(bytes16 issuerOrgId, bytes16 credDefId, uint32[] calldata indices) external returns (uint32 changed) {
        RevocationStorage storage s = _s();
        if (!s.orgs.isMember(issuerOrgId, msg.sender) && !hasRole(GOVERNANCE_ROLE, msg.sender)) {
            revert NotOrgMember(issuerOrgId, msg.sender);
        }
        uint256 n = indices.length;
        if (n == 0) revert EmptyBatch();
        if (n > MAX_REVOKE) revert BatchTooLarge(n, MAX_REVOKE);
        bytes32 key = KanonTypes.key(issuerOrgId, credDefId);
        Registry storage reg = s.regs[key];
        uint32 next = reg.nextIndex;

        mapping(uint256 => uint256) storage nodes = s.nodes[key];
        mapping(uint256 => Entry) storage entries = s.entries[key];
        uint256[] memory dirty = new uint256[](n);
        for (uint256 i = 0; i < n; ++i) {
            uint32 index = indices[i];
            if (index >= next) revert IndexOutOfRange(index, next);
            if (entries[index].revokedAt != LIVE) continue;
            entries[index].revokedAt = uint64(block.timestamp);
            nodes[index] = _entryHash(s.hasher, entries[index]);
            _insertSorted(dirty, changed, index);
            ++changed;
            emit LeafRevoked(key, index);
        }
        if (changed == 0) return 0;
        reg.revEpoch += 1;
        reg.revEpochStartedAt = uint64(block.timestamp);
        s.epochStartedAt[key][reg.revEpoch] = uint64(block.timestamp);
        s.epochGraceEndsAt[key][reg.revEpoch] = uint64(block.timestamp) + s.graceSeconds;
        reg.revokedCount += changed;
        _commit(s, reg, key, dirty, changed);
    }

    function verifyNonRevocation(bytes16 issuerOrgId, bytes16 credDefId, NonRevocationProof calldata p)
        external
        view
        returns (VerifyResult)
    {
        return _verify(issuerOrgId, credDefId, NOW, p);
    }

    function verifyNonRevocationAt(bytes16 issuerOrgId, bytes16 credDefId, uint64 asOf, NonRevocationProof calldata p)
        external
        view
        returns (VerifyResult)
    {
        // slither-disable-next-line timestamp
        if (asOf == 0 || asOf >= block.timestamp) return VerifyResult.INVALID_AS_OF;
        return _verify(issuerOrgId, credDefId, asOf, p);
    }

    function isRootAcceptable(bytes16 issuerOrgId, bytes16 credDefId, uint256 root) external view returns (bool) {
        RevocationStorage storage s = _s();
        bytes32 key = KanonTypes.key(issuerOrgId, credDefId);
        return _acceptable(s, s.regs[key], key, root, NOW);
    }

    function registryOf(bytes16 issuerOrgId, bytes16 credDefId) external view returns (Registry memory) {
        return _s().regs[KanonTypes.key(issuerOrgId, credDefId)];
    }

    function entryAt(bytes16 issuerOrgId, bytes16 credDefId, uint32 index) external view returns (Entry memory) {
        return _s().entries[KanonTypes.key(issuerOrgId, credDefId)][index];
    }

    function leafIndexOf(bytes16 issuerOrgId, bytes16 credDefId, uint256 leaf) external view returns (bool found, uint32 index) {
        uint32 plusOne = _s().leafIndexPlusOne[KanonTypes.key(issuerOrgId, credDefId)][leaf];
        return plusOne == 0 ? (false, 0) : (true, plusOne - 1);
    }

    function nodeAt(bytes16 issuerOrgId, bytes16 credDefId, uint8 level, uint32 index) external view returns (uint256) {
        if (level > DEPTH) revert InvalidLevel(level);
        RevocationStorage storage s = _s();
        bytes32 key = KanonTypes.key(issuerOrgId, credDefId);
        if (level == DEPTH && index == 0) return _rootOf(s, s.regs[key]);
        return _read(s.nodes[key], level, index, s.zeros[level]);
    }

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
        )
    {
        if (chunkIndex >= CHUNK_COUNT) revert IndexOutOfRange(chunkIndex, uint32(CHUNK_COUNT));
        RevocationStorage storage s = _s();
        bytes32 key = KanonTypes.key(issuerOrgId, credDefId);
        mapping(uint256 => uint256) storage nodes = s.nodes[key];
        uint256 base = uint256(chunkIndex) << CHUNK_BITS;
        for (uint256 i = 0; i < 256; ++i) {
            Entry memory entry = s.entries[key][base + i];
            leaves[i] = entry.leaf;
            times[i] = _times(entry);
        }
        for (uint256 level = CHUNK_BITS; level < DEPTH; ++level) {
            // slither-disable-next-line incorrect-exp
            uint256 sibling = (uint256(chunkIndex) >> (level - CHUNK_BITS)) ^ 1;
            upperSiblings[level - CHUNK_BITS] = _read(nodes, level, sibling, s.zeros[level]);
        }
        Registry storage reg = s.regs[key];
        return (leaves, times, upperSiblings, _rootOf(s, reg), reg.revEpoch, reg.nextIndex);
    }

    function credDefFelt(bytes16 issuerOrgId, bytes16 credDefId) external pure returns (uint256) {
        return _credDefFelt(KanonTypes.key(issuerOrgId, credDefId));
    }

    function zeroRoot() external view returns (uint256) {
        return _s().zeros[DEPTH];
    }

    function dependencies() external view returns (address orgs, address dids, address credDefs, address hasher) {
        RevocationStorage storage s = _s();
        return (address(s.orgs), address(s.dids), address(s.credDefs), address(s.hasher));
    }

    function graceSeconds() external view returns (uint64) {
        return _s().graceSeconds;
    }

    function activeCircuit() external view returns (uint32) {
        return _s().activeCircuit;
    }

    function verifierOf(uint32 circuit) external view returns (address) {
        return address(_s().verifiers[circuit]);
    }

    function setGraceSeconds(uint64 seconds_) external onlyRole(CONFIG_ROLE) {
        if (seconds_ > MAX_GRACE_SECONDS) revert InvalidGraceSeconds(seconds_);
        RevocationStorage storage s = _s();
        uint64 from = s.graceSeconds;
        s.graceSeconds = seconds_;
        emit GraceSecondsSet(from, seconds_);
    }

    function setVerifier(uint32 circuit, IKanonNrVerifier verifier) external onlyRole(CONFIG_ROLE) {
        _setVerifier(_s(), circuit, verifier);
    }

    function setActiveCircuit(uint32 circuit) external onlyRole(CONFIG_ROLE) {
        RevocationStorage storage s = _s();
        if (address(s.verifiers[circuit]) == address(0)) revert UnknownCircuit(circuit);
        uint32 from = s.activeCircuit;
        s.activeCircuit = circuit;
        emit ActiveCircuitSet(from, circuit);
    }

    function _verify(bytes16 issuerOrgId, bytes16 credDefId, uint64 asOf, NonRevocationProof calldata p)
        private
        view
        returns (VerifyResult)
    {
        RevocationStorage storage s = _s();
        // slither-disable-next-line unused-return
        (, bytes16 revRegId) = s.credDefs.revocationOf(issuerOrgId, credDefId);
        if (revRegId == bytes16(0)) return VerifyResult.NOT_REVOCABLE;
        bytes32 key = KanonTypes.key(issuerOrgId, credDefId);
        Registry storage reg = s.regs[key];
        if (!reg.exists) return VerifyResult.NO_REGISTRY;
        if (!_inField(p)) return VerifyResult.INPUT_OUT_OF_FIELD;
        if (!_acceptable(s, reg, key, p.root, asOf)) return VerifyResult.ROOT_NOT_ACCEPTED;
        IKanonNrVerifier verifier = s.verifiers[reg.circuit];
        if (address(verifier) == address(0)) return VerifyResult.NO_VERIFIER;
        uint256[7] memory pub =
            [p.root, _credDefFelt(key), p.nonce, p.revealDigest, p.presentationTag, p.tagSalt, uint256(asOf)];
        uint256[8] calldata w = p.proof;
        // an invalid curve point also burns all forwarded gas, so gas left after the call can't tell OOG apart
        uint256 left = gasleft();
        if (left < MIN_VERIFY_GAS) revert InsufficientVerifyGas(left, MIN_VERIFY_GAS);
        try verifier.verifyProof([w[0], w[1]], [[w[2], w[3]], [w[4], w[5]]], [w[6], w[7]], pub) returns (bool ok) {
            return ok ? VerifyResult.OK : VerifyResult.PROOF_INVALID;
        } catch {
            return VerifyResult.PROOF_INVALID;
        }
    }

    function _requireIssuer(RevocationStorage storage s, bytes16 issuerOrgId, bytes16 credDefId) private view {
        if (!s.orgs.isMember(issuerOrgId, msg.sender)) revert NotOrgMember(issuerOrgId, msg.sender);
        if (s.orgs.statusOf(issuerOrgId) != KanonTypes.Status.APPROVED) revert OrgNotApproved(issuerOrgId);
        if (!s.orgs.capabilitiesOf(issuerOrgId).canIssue) revert MissingCapability(issuerOrgId);
        // slither-disable-next-line unused-return
        (KanonTypes.Status didStatus,) = s.dids.stateOf(issuerOrgId);
        if (didStatus != KanonTypes.Status.APPROVED) revert DidNotApproved(issuerOrgId);
        (KanonTypes.Status status, bytes16 revRegId) = s.credDefs.revocationOf(issuerOrgId, credDefId);
        if (revRegId == bytes16(0)) revert NotRevocable(issuerOrgId, credDefId);
        if (status != KanonTypes.Status.APPROVED) revert CredDefNotApproved(issuerOrgId, credDefId);
    }

    function _create(RevocationStorage storage s, Registry storage reg, bytes32 key, bytes16 issuerOrgId, bytes16 credDefId)
        private
    {
        uint256 root = s.zeros[DEPTH];
        reg.exists = true;
        reg.circuit = s.activeCircuit;
        reg.createdAt = uint64(block.timestamp);
        reg.root = root;
        s.rootEpochPlusOne[key][root] = 1;
        emit RevocationRegistryCreated(key, issuerOrgId, credDefId, reg.circuit);
    }

    function _commit(RevocationStorage storage s, Registry storage reg, bytes32 key, uint256[] memory dirty, uint256 count)
        private
    {
        uint256 root = _rebuild(s, key, dirty, count);
        reg.root = root;
        s.rootEpochPlusOne[key][root] = reg.revEpoch + 1;
        emit RootUpdated(key, root, reg.revEpoch, reg.nextIndex, reg.revokedCount);
    }

    /// `idx[0..count)` are the changed leaf indices, ascending and unique. Each level hashes every touched parent
    /// once, so a contiguous batch of n costs about 2n + 24 hashes.
    function _rebuild(RevocationStorage storage s, bytes32 key, uint256[] memory idx, uint256 count)
        private
        returns (uint256 root)
    {
        mapping(uint256 => uint256) storage nodes = s.nodes[key];
        IPoseidonT4 hasher = s.hasher;
        for (uint256 level = 0; level < DEPTH; ++level) {
            uint256 zero = s.zeros[level];
            uint256 out = 0;
            for (uint256 i = 0; i < count; ++i) {
                uint256 parent = idx[i] >> 1;
                if (out != 0 && idx[out - 1] == parent) continue;
                uint256 left = _read(nodes, level, parent << 1, zero);
                uint256 right = _read(nodes, level, (parent << 1) | 1, zero);
                uint256 h = hasher.hash([NODE_TAG, left, right]);
                idx[out++] = parent;
                if (level + 1 == DEPTH) root = h;
                else nodes[((level + 1) << 32) | parent] = h;
            }
            count = out;
        }
    }

    function _acceptable(RevocationStorage storage s, Registry storage reg, bytes32 key, uint256 root, uint64 asOf)
        private
        view
        returns (bool)
    {
        uint64 e = s.rootEpochPlusOne[key][root];
        if (e == 0) return false;
        uint64 epoch = e - 1;
        if (epoch == reg.revEpoch) return true;
        // an older root does not know the revoke that ended its epoch, so it only speaks for times before it
        // slither-disable-next-line timestamp
        if (asOf != NOW && asOf >= s.epochStartedAt[key][epoch + 1]) return false;
        // epoch < revEpoch here, and start times only grow, so a leaf revoked at t is live in no accepted root after t + grace.
        // A grace cut applies at once, a raise only to later revokes.
        uint256 endsAt = uint256(s.epochStartedAt[key][epoch + 1]) + s.graceSeconds;
        uint256 endsAtRevoke = s.epochGraceEndsAt[key][epoch + 1];
        // slither-disable-next-line timestamp
        return block.timestamp <= (endsAtRevoke < endsAt ? endsAtRevoke : endsAt);
    }

    function _setVerifier(RevocationStorage storage s, uint32 circuit, IKanonNrVerifier verifier) private {
        if (address(verifier) == address(0)) revert ZeroAddress();
        if (address(s.verifiers[circuit]) != address(0)) revert VerifierAlreadySet(circuit);
        bytes32 vkeyHash = verifier.VKEY_HASH();
        bool isDev = verifier.IS_DEV();
        if (isDev && !_devChain()) revert DevVerifierNotAllowed(circuit, block.chainid);
        s.verifiers[circuit] = verifier;
        emit VerifierSet(circuit, address(verifier), vkeyHash, isDev);
    }

    /// Chains where a single party trusted setup verifier may be used. Matches DEV_CHAIN_IDS in scripts/v2/lib.ts.
    function _devChain() internal view virtual returns (bool) {
        return block.chainid == 31337 || block.chainid == 55056;
    }

    function _inField(NonRevocationProof calldata p) private pure returns (bool) {
        if (p.root >= P || p.nonce >= P || p.revealDigest >= P || p.presentationTag >= P || p.tagSalt >= P) return false;
        for (uint256 i = 0; i < 8; ++i) {
            if (p.proof[i] >= Q) return false;
        }
        return true;
    }

    function _entryHash(IPoseidonT4 hasher, Entry memory entry) private view returns (uint256) {
        return hasher.hash([ENTRY_TAG, entry.leaf, _times(entry)]);
    }

    function _times(Entry memory entry) private pure returns (uint256) {
        return uint256(entry.issuedAt) | (uint256(entry.revokedAt) << 64);
    }

    function _insertSorted(uint256[] memory arr, uint256 len, uint256 value) private pure {
        uint256 j = len;
        while (j > 0 && arr[j - 1] > value) {
            arr[j] = arr[j - 1];
            --j;
        }
        arr[j] = value;
    }

    function _rootOf(RevocationStorage storage s, Registry storage reg) private view returns (uint256) {
        return reg.exists ? reg.root : s.zeros[DEPTH];
    }

    function _read(mapping(uint256 => uint256) storage nodes, uint256 level, uint256 index, uint256 zero)
        private
        view
        returns (uint256)
    {
        uint256 v = nodes[(level << 32) | index];
        return v == 0 ? zero : v;
    }

    function _credDefFelt(bytes32 key) private pure returns (uint256) {
        return uint256(key) % P;
    }

    function _s() private pure returns (RevocationStorage storage s) {
        assembly {
            s.slot := STORAGE_SLOT
        }
    }
}
