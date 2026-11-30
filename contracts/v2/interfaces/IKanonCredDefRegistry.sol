// SPDX-License-Identifier: Apache-2.0
pragma solidity 0.8.24;

import {KanonTypes} from "../lib/KanonTypes.sol";
import {IKanonSchemaRegistry} from "./IKanonSchemaRegistry.sol";

/// Cred def id text: did:kanon:<vdr>:org:<issuerOrgId>/anoncreds/v0/CLAIM_DEF/<credDefId>.
/// AnonCreds type is always CL. `value` is the UTF-8 JSON of the AnonCreds cred def `value` object.
interface IKanonCredDefRegistry {
    struct CredDef {
        bytes16 issuerOrgId;
        bytes16 schemaOwnerOrgId;
        bytes16 schemaId;
        KanonTypes.Status status;
        bytes16 revRegId;
        string tag;
        bytes value;
        bytes32 valueHash;
        uint64 createdAt;
        uint64 changedAt;
    }

    struct Authorization {
        KanonTypes.Status credDef;
        KanonTypes.Status issuerOrg;
        KanonTypes.Status did;
        KanonTypes.Status schema;
        KanonTypes.Status grant;
        KanonTypes.Status schemaOwnerOrg;
        IKanonSchemaRegistry.SchemaKind schemaKind;
        bool authorized;
    }

    error CredDefExists(bytes16 issuerOrgId, bytes16 credDefId);
    error CredDefNotFound(bytes16 issuerOrgId, bytes16 credDefId);
    error NotOrgMember(bytes16 orgId, address caller);
    error NotAuthorized(address caller);
    error OrgNotApproved(bytes16 orgId);
    error DidNotApproved(bytes16 orgId);
    error MissingCapability(bytes16 orgId);
    error SchemaNotFound(bytes16 ownerOrgId, bytes16 schemaId);
    error SchemaNotApproved(bytes16 ownerOrgId, bytes16 schemaId);
    error GrantNotApproved(bytes16 ownerOrgId, bytes16 schemaId, bytes16 issuerOrgId);
    error InvalidTag();
    error InvalidValue();
    error RevRegIdTaken(bytes16 issuerOrgId, bytes16 revRegId);
    error TooManyAttributesForRevocation(uint256 count, uint256 max);
    error ZeroAddress();

    event CredDefRegistered(
        bytes16 indexed issuerOrgId,
        bytes16 indexed credDefId,
        bytes16 schemaOwnerOrgId,
        bytes16 schemaId,
        string tag,
        bytes32 valueHash,
        bytes16 revRegId
    );
    event CredDefStatusChanged(bytes16 indexed issuerOrgId, bytes16 indexed credDefId, KanonTypes.Status from, KanonTypes.Status to);

    /// Member of `issuerOrgId`. Org APPROVED with canIssue, issuer DID APPROVED, schema APPROVED, grant APPROVED
    /// (or the issuer owns the ORG_OWNED schema). Status APPROVED.
    /// `revRegId` zero means not revocable. Otherwise it is a new uuid v4 for this issuer, the schema has at most
    /// MAX_REVOCABLE_ATTRS attributes, and it never changes (docs/v2/REVOCATION.md section 3).
    function registerCredDef(
        bytes16 issuerOrgId,
        bytes16 credDefId,
        bytes16 schemaOwnerOrgId,
        bytes16 schemaId,
        string calldata tag,
        bytes calldata value,
        bytes16 revRegId
    ) external;

    /// GOVERNANCE_ROLE for any transition, including ARCHIVED to REVOKED. The issuer org admin may also move its own
    /// APPROVED cred def to ARCHIVED, never a SUSPENDED one.
    function setCredDefStatus(bytes16 issuerOrgId, bytes16 credDefId, KanonTypes.Status to) external;

    function getCredDef(bytes16 issuerOrgId, bytes16 credDefId) external view returns (CredDef memory);
    function exists(bytes16 issuerOrgId, bytes16 credDefId) external view returns (bool);

    /// Cheap read for the revocation registry and clients. Reverts CredDefNotFound.
    function revocationOf(bytes16 issuerOrgId, bytes16 credDefId)
        external
        view
        returns (KanonTypes.Status status, bytes16 revRegId);

    /// Reverse lookup for resolving a REV_REG_DEF id. Zero when unknown.
    function credDefOfRevReg(bytes16 issuerOrgId, bytes16 revRegId) external view returns (bytes16 credDefId);

    /// Current state of every layer. `did` is the issuer org DID status (NONE when it has none). `schemaOwnerOrg` is
    /// the status of the schema owner org (the governance org for a GOVERNED schema). `authorized` is true when every
    /// layer is APPROVED or ARCHIVED, since ARCHIVED keeps past credentials valid. The issuer org, DID and schema owner
    /// org layers also pass when SUSPENDED: a suspended org issues nothing new but its past credentials stay valid.
    /// `grant` is reported only and is not part of `authorized`. The VDR layer is checked by clients through the resolver registry.
    function authorization(bytes16 issuerOrgId, bytes16 credDefId) external view returns (Authorization memory);

    function signatureType() external pure returns (string memory);

    /// The registries this one reads, set once at initialize.
    function dependencies() external view returns (address orgs, address schemas, address dids);
}
