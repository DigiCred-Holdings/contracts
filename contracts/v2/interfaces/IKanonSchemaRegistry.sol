// SPDX-License-Identifier: Apache-2.0
pragma solidity 0.8.24;

import {KanonTypes} from "../lib/KanonTypes.sol";

/// Schema id text: did:kanon:<vdr>:org:<ownerOrgId>/anoncreds/v0/SCHEMA/<schemaId>.
/// Records are keyed by (ownerOrgId, schemaId).
/// Attribute names are printable ASCII (0x20 to 0x7e) and must be unique after removing spaces and folding to lower
/// case, as AnonCreds does.
interface IKanonSchemaRegistry {
    enum SchemaKind {
        GOVERNED,
        ORG_OWNED
    }

    struct Schema {
        bytes16 ownerOrgId;
        SchemaKind kind;
        KanonTypes.Status status;
        string name;
        string version;
        string[] attrNames;
        uint64 createdAt;
        uint64 changedAt;
    }

    struct Grant {
        KanonTypes.Status status;
        uint64 grantedAt;
        uint64 changedAt;
        address grantedBy;
    }

    error SchemaExists(bytes16 ownerOrgId, bytes16 schemaId);
    error SchemaNotFound(bytes16 ownerOrgId, bytes16 schemaId);
    error SchemaNotApproved(bytes16 ownerOrgId, bytes16 schemaId);
    error OrgNotApproved(bytes16 orgId);
    error NotOrgMember(bytes16 orgId, address caller);
    error NotOrgAdmin(bytes16 orgId, address caller);
    error MissingCapability(bytes16 orgId);
    error InvalidAttributes();
    error DuplicateAttribute(string name);
    error InvalidName();
    error InvalidVersion();
    error NotAuthorized(address caller);
    error InvalidGrantStatus(KanonTypes.Status status);
    error SelfGrant();
    error GranteeNotFound(bytes16 orgId);
    error GovernanceOrgUsesGovernedSchemas(bytes16 orgId);
    error ZeroAddress();

    event SchemaRegistered(bytes16 indexed ownerOrgId, bytes16 indexed schemaId, SchemaKind kind, string name, string version);
    event SchemaStatusChanged(bytes16 indexed ownerOrgId, bytes16 indexed schemaId, KanonTypes.Status from, KanonTypes.Status to);
    event GrantChanged(
        bytes16 indexed ownerOrgId,
        bytes16 indexed schemaId,
        bytes16 indexed granteeOrgId,
        KanonTypes.Status from,
        KanonTypes.Status to,
        address by
    );

    /// GOVERNANCE_ROLE. Owner is the governance org, kind GOVERNED, status APPROVED.
    function registerGovernedSchema(bytes16 schemaId, string calldata name, string calldata version, string[] calldata attrNames)
        external;

    /// Member of `orgId`. The org must be APPROVED with canCreateOwnSchemas and must not be the governance org.
    /// Kind ORG_OWNED, status APPROVED.
    function registerOrgSchema(
        bytes16 orgId,
        bytes16 schemaId,
        string calldata name,
        string calldata version,
        string[] calldata attrNames
    ) external;

    /// GOVERNANCE_ROLE for any transition, including ARCHIVED to REVOKED. The owner org admin may also move its
    /// APPROVED ORG_OWNED schema to ARCHIVED, never a SUSPENDED one.
    function setSchemaStatus(bytes16 ownerOrgId, bytes16 schemaId, KanonTypes.Status to) external;

    /// `to` is APPROVED, SUSPENDED or REVOKED. A missing grant may only be created as APPROVED.
    /// GOVERNED schema: GOVERNANCE_ROLE. ORG_OWNED schema: the owner org admin while the owner org is APPROVED, and
    /// GOVERNANCE_ROLE to suspend, revoke or lift a suspension it set itself, never to create or re-approve a grant.
    /// REVOKED is final for a grant. A grant only gates registering new cred defs and never affects verification.
    function setGrant(bytes16 ownerOrgId, bytes16 schemaId, bytes16 granteeOrgId, KanonTypes.Status to) external;

    function getSchema(bytes16 ownerOrgId, bytes16 schemaId) external view returns (Schema memory);
    function exists(bytes16 ownerOrgId, bytes16 schemaId) external view returns (bool);
    function getGrant(bytes16 ownerOrgId, bytes16 schemaId, bytes16 granteeOrgId) external view returns (Grant memory);

    /// APPROVED for the owner org of an ORG_OWNED schema without needing a grant record.
    function grantStatusOf(bytes16 ownerOrgId, bytes16 schemaId, bytes16 granteeOrgId)
        external
        view
        returns (KanonTypes.Status);

    /// The org registry this one reads, set once at initialize.
    function dependencies() external view returns (address orgs);
}
