// SPDX-License-Identifier: Apache-2.0
pragma solidity 0.8.24;

import {KanonTypes} from "../lib/KanonTypes.sol";
import {KanonRegistryBase} from "../lib/KanonRegistryBase.sol";
import {IKanonOrgRegistry} from "../interfaces/IKanonOrgRegistry.sol";
import {IKanonSchemaRegistry} from "../interfaces/IKanonSchemaRegistry.sol";

contract KanonSchemaRegistry is KanonRegistryBase, IKanonSchemaRegistry {
    /// @custom:storage-location erc7201:kanon.v2.KanonSchemaRegistry
    struct SchemaStorage {
        IKanonOrgRegistry orgs;
        mapping(bytes32 => Schema) schemas;
        mapping(bytes32 => mapping(bytes16 => Grant)) grants;
        mapping(bytes32 => mapping(bytes16 => bool)) grantSuspendedByGovernance;
        mapping(bytes32 => bool) suspendedFromArchived;
    }

    // keccak256(abi.encode(uint256(keccak256("kanon.v2.KanonSchemaRegistry")) - 1)) & ~bytes32(uint256(0xff))
    bytes32 private constant STORAGE_SLOT = 0xbc763e6bce16bac952a8fe33ad2d5e5d11133d6cd74b5b0b55b35b00bf13d200;

    uint256 private constant MAX_TEXT = 256;
    uint256 private constant MAX_ATTRS = 125;

    /// @custom:oz-upgrades-unsafe-allow constructor
    constructor() {
        _disableInitializers();
    }

    function initialize(Roles calldata roles, IKanonOrgRegistry orgs) external initializer {
        __KanonRegistryBase_init(roles);
        if (address(orgs) == address(0)) revert ZeroAddress();
        _s().orgs = orgs;
    }

    function registerGovernedSchema(bytes16 schemaId, string calldata name, string calldata version, string[] calldata attrNames)
        external
        whenNotPaused
        onlyRole(GOVERNANCE_ROLE)
    {
        _register(_s().orgs.governanceOrgId(), schemaId, SchemaKind.GOVERNED, name, version, attrNames);
    }

    function registerOrgSchema(
        bytes16 orgId,
        bytes16 schemaId,
        string calldata name,
        string calldata version,
        string[] calldata attrNames
    ) external whenNotPaused {
        IKanonOrgRegistry orgs = _s().orgs;
        // governed and org-owned schemas share the (governanceOrgId, uuid) key space
        if (orgId == orgs.governanceOrgId()) revert GovernanceOrgUsesGovernedSchemas(orgId);
        if (!orgs.isMember(orgId, msg.sender)) revert NotOrgMember(orgId, msg.sender);
        if (orgs.statusOf(orgId) != KanonTypes.Status.APPROVED) revert OrgNotApproved(orgId);
        if (!orgs.capabilitiesOf(orgId).canCreateOwnSchemas) revert MissingCapability(orgId);
        _register(orgId, schemaId, SchemaKind.ORG_OWNED, name, version, attrNames);
    }

    function setSchemaStatus(bytes16 ownerOrgId, bytes16 schemaId, KanonTypes.Status to) external whenNotPaused {
        SchemaStorage storage s = _s();
        Schema storage schema = _existing(s, ownerOrgId, schemaId);
        bool byGovernance = hasRole(GOVERNANCE_ROLE, msg.sender);
        if (!byGovernance) {
            bool ownerArchive = schema.kind == SchemaKind.ORG_OWNED && to == KanonTypes.Status.ARCHIVED
                && s.orgs.isAdmin(ownerOrgId, msg.sender);
            if (!ownerArchive) revert NotAuthorized(msg.sender);
        }
        KanonTypes.Status from = schema.status;
        // an owner admin may only archive an APPROVED schema, never lift a governance SUSPENDED
        if (!byGovernance && from != KanonTypes.Status.APPROVED) revert KanonTypes.InvalidTransition(from, to);
        bytes32 k = KanonTypes.key(ownerOrgId, schemaId);
        KanonTypes.requireRecordTransition(from, to, byGovernance, s.suspendedFromArchived[k]);
        s.suspendedFromArchived[k] = from == KanonTypes.Status.ARCHIVED && to == KanonTypes.Status.SUSPENDED;
        schema.status = to;
        schema.changedAt = uint64(block.timestamp);
        emit SchemaStatusChanged(ownerOrgId, schemaId, from, to);
    }

    function setGrant(bytes16 ownerOrgId, bytes16 schemaId, bytes16 granteeOrgId, KanonTypes.Status to) external whenNotPaused {
        SchemaStorage storage s = _s();
        Schema storage schema = _existing(s, ownerOrgId, schemaId);
        bool byGovernance = _requireGrantor(s, schema, ownerOrgId);
        if (!s.orgs.exists(granteeOrgId)) revert GranteeNotFound(granteeOrgId);
        if (granteeOrgId == ownerOrgId) revert SelfGrant();
        if (to != KanonTypes.Status.APPROVED && to != KanonTypes.Status.SUSPENDED && to != KanonTypes.Status.REVOKED) {
            revert InvalidGrantStatus(to);
        }

        bytes32 k = KanonTypes.key(ownerOrgId, schemaId);
        Grant storage grant = s.grants[k][granteeOrgId];
        KanonTypes.Status from = grant.status;
        // SCH-011: the owner grants its ORG_OWNED schema, governance only suspends, revokes and lifts its own suspension
        bool suspendedByGovernance = s.grantSuspendedByGovernance[k][granteeOrgId];
        if (byGovernance && schema.kind == SchemaKind.ORG_OWNED && to == KanonTypes.Status.APPROVED && !suspendedByGovernance) {
            revert NotAuthorized(msg.sender);
        }
        uint64 now_ = uint64(block.timestamp);
        if (from == KanonTypes.Status.NONE) {
            if (to != KanonTypes.Status.APPROVED) revert KanonTypes.InvalidTransition(from, to);
            if (schema.status != KanonTypes.Status.APPROVED) revert SchemaNotApproved(ownerOrgId, schemaId);
            grant.grantedAt = now_;
        } else {
            // an owner admin may never lift a governance SUSPENDED, like setSchemaStatus and setCredDefStatus
            if (!byGovernance && to == KanonTypes.Status.APPROVED && suspendedByGovernance) {
                revert KanonTypes.InvalidTransition(from, to);
            }
            // governance takes over an owner suspension, so the owner can no longer lift it
            bool takeover = byGovernance && from == KanonTypes.Status.SUSPENDED && to == KanonTypes.Status.SUSPENDED
                && !suspendedByGovernance;
            if (!takeover) KanonTypes.requireTransition(from, to);
        }
        s.grantSuspendedByGovernance[k][granteeOrgId] = byGovernance && to == KanonTypes.Status.SUSPENDED;
        grant.status = to;
        grant.changedAt = now_;
        grant.grantedBy = msg.sender;
        emit GrantChanged(ownerOrgId, schemaId, granteeOrgId, from, to, msg.sender);
    }

    function dependencies() external view returns (address orgs) {
        return address(_s().orgs);
    }

    function getSchema(bytes16 ownerOrgId, bytes16 schemaId) external view returns (Schema memory) {
        return _existing(_s(), ownerOrgId, schemaId);
    }

    function exists(bytes16 ownerOrgId, bytes16 schemaId) external view returns (bool) {
        return _s().schemas[KanonTypes.key(ownerOrgId, schemaId)].status != KanonTypes.Status.NONE;
    }

    function getGrant(bytes16 ownerOrgId, bytes16 schemaId, bytes16 granteeOrgId) external view returns (Grant memory) {
        return _s().grants[KanonTypes.key(ownerOrgId, schemaId)][granteeOrgId];
    }

    function grantStatusOf(bytes16 ownerOrgId, bytes16 schemaId, bytes16 granteeOrgId)
        external
        view
        returns (KanonTypes.Status)
    {
        SchemaStorage storage s = _s();
        bytes32 k = KanonTypes.key(ownerOrgId, schemaId);
        Schema storage schema = s.schemas[k];
        if (
            granteeOrgId == ownerOrgId && schema.kind == SchemaKind.ORG_OWNED && schema.status != KanonTypes.Status.NONE
        ) return KanonTypes.Status.APPROVED;
        return s.grants[k][granteeOrgId].status;
    }

    function _register(
        bytes16 ownerOrgId,
        bytes16 schemaId,
        SchemaKind kind,
        string calldata name,
        string calldata version,
        string[] calldata attrNames
    ) private {
        KanonTypes.requireUuidV4(schemaId);
        Schema storage schema = _s().schemas[KanonTypes.key(ownerOrgId, schemaId)];
        if (schema.status != KanonTypes.Status.NONE) revert SchemaExists(ownerOrgId, schemaId);
        if (!_validLength(bytes(name).length)) revert InvalidName();
        if (!_validLength(bytes(version).length)) revert InvalidVersion();
        _validateAttrs(attrNames);

        uint64 now_ = uint64(block.timestamp);
        schema.ownerOrgId = ownerOrgId;
        schema.kind = kind;
        schema.status = KanonTypes.Status.APPROVED;
        schema.name = name;
        schema.version = version;
        schema.attrNames = attrNames;
        schema.createdAt = now_;
        schema.changedAt = now_;
        emit SchemaRegistered(ownerOrgId, schemaId, kind, name, version);
    }

    function _requireGrantor(SchemaStorage storage s, Schema storage schema, bytes16 ownerOrgId) private view returns (bool byGovernance) {
        if (hasRole(GOVERNANCE_ROLE, msg.sender)) return true;
        if (schema.kind != SchemaKind.ORG_OWNED || !s.orgs.isAdmin(ownerOrgId, msg.sender)) revert NotAuthorized(msg.sender);
        if (s.orgs.statusOf(ownerOrgId) != KanonTypes.Status.APPROVED) revert OrgNotApproved(ownerOrgId);
        return false;
    }

    function _validateAttrs(string[] calldata attrNames) private pure {
        uint256 count = attrNames.length;
        if (count == 0 || count > MAX_ATTRS) revert InvalidAttributes();
        bytes32[] memory hashes = new bytes32[](count);
        for (uint256 i = 0; i < count; ++i) {
            if (!_validLength(bytes(attrNames[i]).length)) revert InvalidAttributes();
            bytes32 h = _canonicalHash(bytes(attrNames[i]));
            for (uint256 j = 0; j < i; ++j) {
                if (hashes[j] == h) revert DuplicateAttribute(attrNames[i]);
            }
            hashes[i] = h;
        }
    }

    /// anoncreds-rs attr_common_view: spaces removed, lower case. Names are printable ASCII, so folding A-Z is the
    /// whole Unicode lower case and KNR-2 slot normalization gives the same names.
    function _canonicalHash(bytes calldata name) private pure returns (bytes32) {
        bytes memory out = new bytes(name.length);
        uint256 n = 0;
        for (uint256 i = 0; i < name.length; ++i) {
            bytes1 c = name[i];
            if (c < 0x20 || c > 0x7e) revert InvalidAttributes();
            if (c == 0x20) continue;
            if (c >= 0x41 && c <= 0x5a) c = bytes1(uint8(c) + 32);
            out[n++] = c;
        }
        assembly {
            mstore(out, n)
        }
        return keccak256(out);
    }

    function _validLength(uint256 len) private pure returns (bool) {
        return len != 0 && len <= MAX_TEXT;
    }

    function _existing(SchemaStorage storage s, bytes16 ownerOrgId, bytes16 schemaId) private view returns (Schema storage schema) {
        schema = s.schemas[KanonTypes.key(ownerOrgId, schemaId)];
        if (schema.status == KanonTypes.Status.NONE) revert SchemaNotFound(ownerOrgId, schemaId);
    }

    function _s() private pure returns (SchemaStorage storage s) {
        assembly {
            s.slot := STORAGE_SLOT
        }
    }
}
