// SPDX-License-Identifier: Apache-2.0
pragma solidity 0.8.24;

/// @title ISchemaCredDefOracle
/// @notice Per-schema allowlist ("oracle") of the organizations that a schema
///         owner has authorized to register credential definitions against
///         that schema. The schema's own issuing org is always implicitly
///         allowed and is NOT stored here.
/// @dev Entries are keyed `(schemaId, orgId)`. Only the admin of the schema's
///      issuing org (the "schema owner") may grant or revoke writers. Revoking
///      a writer blocks it from registering NEW credential definitions; it does
///      not retroactively deprecate cred-defs already written (those remain
///      owned by, and deprecatable by, the writer's own org).
interface ISchemaCredDefOracle {
    /// @param allowed    Whether `orgId` may currently write cred-defs against the schema.
    /// @param updatedAt  Block timestamp of the last `setWriter` for this entry (0 = never set).
    struct WriterEntry {
        bool allowed;
        uint64 updatedAt;
    }

    error ZeroOrg();
    error ZeroSchemaId();
    /// @dev Caller is not the admin of the schema's issuing org.
    error NotSchemaOwnerAdmin(bytes32 schemaId, address caller);
    /// @dev The schema's issuing org is always implicitly allowed — it must not
    ///      be added to (or removed from) the allowlist.
    error CannotSetOwnerOrg(bytes32 schemaId, bytes32 orgId);

    event WriterSet(
        bytes32 indexed schemaId,
        bytes32 indexed orgId,
        bool allowed,
        address indexed by
    );

    /// @notice Grant (`allowed = true`) or revoke (`allowed = false`) an org's
    ///         permission to register cred-defs against `schemaId`.
    /// @dev Callable only by the admin of the schema's issuing org.
    function setWriter(bytes32 schemaId, bytes32 orgId, bool allowed) external;

    /// @notice Raw allowlist lookup: has the schema owner explicitly allowed
    ///         `orgId`? Does NOT count the owner org itself (see `canWrite`).
    function isApprovedWriter(bytes32 schemaId, bytes32 orgId) external view returns (bool);

    /// @notice Effective permission: true if `orgId` is the schema's own issuing
    ///         org (always allowed) OR an explicitly-allowed writer.
    function canWrite(bytes32 schemaId, bytes32 orgId) external view returns (bool);

    /// @notice Full allowlist entry (allowed flag + last-updated timestamp).
    function getWriter(bytes32 schemaId, bytes32 orgId) external view returns (WriterEntry memory);
}
