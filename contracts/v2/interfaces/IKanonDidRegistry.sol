// SPDX-License-Identifier: Apache-2.0
pragma solidity 0.8.24;

import {KanonTypes} from "../lib/KanonTypes.sol";

/// The DID of org `orgId` in VDR `vdr` is did:kanon:<vdr>:org:<orgId as uuid text>.
/// Its document is controlled by the org admin. Members can't change it. Only VDR governance changes its status.
interface IKanonDidRegistry {
    enum VmType {
        Ed25519VerificationKey2020,
        EcdsaSecp256k1VerificationKey2019,
        Bls12381G2Key2020,
        JsonWebKey2020,
        Multikey
    }

    struct VerificationMethod {
        bytes32 id;
        VmType vmType;
        bytes publicKey;
    }

    struct Service {
        bytes32 id;
        string serviceType;
        string endpoint;
    }

    /// `id` fields are the DID URL fragment as UTF-8, right padded with zeros (for example "key-1"). Fragments match
    /// [A-Za-z0-9._-]{1,32} and are unique across verification methods and services. A relationship lists a
    /// verification method at most once. Ed25519 keys are 32 bytes, secp256k1 keys 33 bytes compressed (0x02 or
    /// 0x03 prefix), BLS12-381 G2 keys 96 bytes.
    struct DidDocument {
        VerificationMethod[] verificationMethods;
        bytes32[] authentication;
        bytes32[] assertionMethod;
        bytes32[] keyAgreement;
        bytes32[] capabilityInvocation;
        bytes32[] capabilityDelegation;
        Service[] services;
    }

    /// PENDING: waiting for governance approval. APPROVED: active. SUSPENDED, REVOKED, ARCHIVED: set by governance.
    struct DidRecord {
        DidDocument doc;
        KanonTypes.Status status;
        uint64 createdAt;
        uint64 updatedAt;
    }

    error DidExists(bytes16 orgId);
    error DidNotFound(bytes16 orgId);
    error DidNotActive(bytes16 orgId);
    error NotOrgAdmin(bytes16 orgId, address caller);
    error OrgNotApproved(bytes16 orgId);
    error MissingCapability(bytes16 orgId);
    error TooManyEntries();
    error EmptyVerificationMethods();
    error DuplicateFragment(bytes32 id);
    error EmptyFragment();
    error UnknownVerificationMethod(bytes32 ref);
    error FieldTooLarge();
    error EmptyField();
    error InvalidFragment(bytes32 id);
    error InvalidPublicKey();
    error DuplicateAlsoKnownAs(string uri);
    error ZeroAddress();
    error GovernanceOrgNotClosable(bytes16 orgId);

    event DidRegistered(bytes16 indexed orgId, KanonTypes.Status status);
    event DidUpdated(bytes16 indexed orgId);
    /// Emitted by registerDid, updateDid and setAlsoKnownAs. previousChange is the block of the DidDocumentSet before it,
    /// zero for the first.
    event DidDocumentSet(bytes16 indexed orgId, uint64 version, uint64 previousChange, DidDocument doc);
    /// The full list from `version` on, until the next AlsoKnownAsSet. Follows the DidDocumentSet of the same version.
    event AlsoKnownAsSet(bytes16 indexed orgId, uint64 version, string[] uris);
    event DidStatusChanged(bytes16 indexed orgId, KanonTypes.Status from, KanonTypes.Status to, bool byGovernance);
    event DidApprovalRequiredSet(bool required);

    /// Org admin only. The org must be APPROVED with canRegisterDid. The DID starts PENDING while
    /// didApprovalRequired is true, otherwise APPROVED.
    function registerDid(bytes16 orgId, DidDocument calldata doc) external;

    /// Org admin only, for key rotation. The DID must be PENDING or APPROVED and the org APPROVED or SUSPENDED.
    function updateDid(bytes16 orgId, DidDocument calldata doc) external;

    /// Same rules as updateDid. Replaces the whole list, and an empty one clears it. At most 16 distinct entries of 1 to
    /// 512 bytes. The registry does not check that an entry is a URI or that it names this DID back, clients do.
    function setAlsoKnownAs(bytes16 orgId, string[] calldata uris) external;

    /// GOVERNANCE_ROLE. Follows KanonTypes.canTransition, and may also move an ARCHIVED DID to REVOKED.
    function setDidStatus(bytes16 orgId, KanonTypes.Status to) external;

    /// GOVERNANCE_ROLE. True (the initial value) makes new DIDs start PENDING.
    function setDidApprovalRequired(bool required) external;

    function didApprovalRequired() external view returns (bool);

    function getDid(bytes16 orgId) external view returns (DidRecord memory);
    function exists(bytes16 orgId) external view returns (bool);

    /// Version and block (ERC-1056 changed) of the latest DidDocumentSet, where the walk back through previousChange starts.
    function versionOf(bytes16 orgId) external view returns (uint64 latestVersion, uint64 changed);

    /// The DID document's alsoKnownAs. Has no revert of its own, empty when unset or when there is no DID.
    function alsoKnownAsOf(bytes16 orgId) external view returns (string[] memory);

    /// DID status and the owner org status, so resolvers can report both.
    function stateOf(bytes16 orgId) external view returns (KanonTypes.Status didStatus, KanonTypes.Status orgStatus);

    /// The org registry this one reads, set once at initialize.
    function dependencies() external view returns (address orgs);
}
