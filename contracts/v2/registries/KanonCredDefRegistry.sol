// SPDX-License-Identifier: Apache-2.0
pragma solidity 0.8.24;

import {KanonTypes} from "../lib/KanonTypes.sol";
import {KanonRegistryBase} from "../lib/KanonRegistryBase.sol";
import {IKanonOrgRegistry} from "../interfaces/IKanonOrgRegistry.sol";
import {IKanonSchemaRegistry} from "../interfaces/IKanonSchemaRegistry.sol";
import {IKanonDidRegistry} from "../interfaces/IKanonDidRegistry.sol";
import {IKanonCredDefRegistry} from "../interfaces/IKanonCredDefRegistry.sol";

contract KanonCredDefRegistry is KanonRegistryBase, IKanonCredDefRegistry {
    /// @custom:storage-location erc7201:kanon.v2.KanonCredDefRegistry
    struct CredDefStorage {
        IKanonOrgRegistry orgs;
        IKanonSchemaRegistry schemas;
        mapping(bytes32 => CredDef) credDefs;
        IKanonDidRegistry dids;
        mapping(bytes32 => bytes16) credDefOfRevReg;
        mapping(bytes32 => bool) suspendedFromArchived;
    }

    // keccak256(abi.encode(uint256(keccak256("kanon.v2.KanonCredDefRegistry")) - 1)) & ~bytes32(uint256(0xff))
    bytes32 private constant STORAGE_SLOT = 0x3638bcc4a17fd8aec133073e9f3f46504cf2a5ba41cbebc3380f1c6248cab700;

    uint256 private constant MAX_TAG = 64;
    uint256 private constant MAX_VALUE = 98304;
    uint256 public constant MAX_REVOCABLE_ATTRS = 16;

    /// @custom:oz-upgrades-unsafe-allow constructor
    constructor() {
        _disableInitializers();
    }

    function initialize(Roles calldata roles, IKanonOrgRegistry orgs, IKanonSchemaRegistry schemas, IKanonDidRegistry dids)
        external
        initializer
    {
        __KanonRegistryBase_init(roles);
        if (address(orgs) == address(0) || address(schemas) == address(0) || address(dids) == address(0)) revert ZeroAddress();
        CredDefStorage storage s = _s();
        s.orgs = orgs;
        s.schemas = schemas;
        s.dids = dids;
    }

    function registerCredDef(
        bytes16 issuerOrgId,
        bytes16 credDefId,
        bytes16 schemaOwnerOrgId,
        bytes16 schemaId,
        string calldata tag,
        bytes calldata value,
        bytes16 revRegId
    ) external whenNotPaused {
        CredDefStorage storage s = _s();
        _requireIssuer(s, issuerOrgId);
        KanonTypes.requireUuidV4(credDefId);
        CredDef storage cd = s.credDefs[KanonTypes.key(issuerOrgId, credDefId)];
        if (cd.status != KanonTypes.Status.NONE) revert CredDefExists(issuerOrgId, credDefId);
        uint256 tagLen = bytes(tag).length;
        if (tagLen == 0 || tagLen > MAX_TAG) revert InvalidTag();
        if (value.length == 0 || value.length > MAX_VALUE) revert InvalidValue();
        (KanonTypes.Status schemaStatus,, uint256 attrCount) = _schemaState(s, schemaOwnerOrgId, schemaId);
        if (schemaStatus == KanonTypes.Status.NONE) revert SchemaNotFound(schemaOwnerOrgId, schemaId);
        if (schemaStatus != KanonTypes.Status.APPROVED) revert SchemaNotApproved(schemaOwnerOrgId, schemaId);
        if (s.orgs.statusOf(schemaOwnerOrgId) != KanonTypes.Status.APPROVED) revert OrgNotApproved(schemaOwnerOrgId);
        if (s.schemas.grantStatusOf(schemaOwnerOrgId, schemaId, issuerOrgId) != KanonTypes.Status.APPROVED) {
            revert GrantNotApproved(schemaOwnerOrgId, schemaId, issuerOrgId);
        }
        if (revRegId != bytes16(0)) _claimRevRegId(s, issuerOrgId, credDefId, revRegId, attrCount);

        bytes32 valueHash = keccak256(value);
        uint64 now_ = uint64(block.timestamp);
        cd.issuerOrgId = issuerOrgId;
        cd.schemaOwnerOrgId = schemaOwnerOrgId;
        cd.schemaId = schemaId;
        cd.status = KanonTypes.Status.APPROVED;
        cd.revRegId = revRegId;
        cd.tag = tag;
        cd.value = value;
        cd.valueHash = valueHash;
        cd.createdAt = now_;
        cd.changedAt = now_;
        emit CredDefRegistered(issuerOrgId, credDefId, schemaOwnerOrgId, schemaId, tag, valueHash, revRegId);
    }

    function setCredDefStatus(bytes16 issuerOrgId, bytes16 credDefId, KanonTypes.Status to) external whenNotPaused {
        CredDefStorage storage s = _s();
        CredDef storage cd = _existing(s, issuerOrgId, credDefId);
        bool byGovernance = hasRole(GOVERNANCE_ROLE, msg.sender);
        if (!byGovernance) {
            if (to != KanonTypes.Status.ARCHIVED || !s.orgs.isAdmin(issuerOrgId, msg.sender)) revert NotAuthorized(msg.sender);
        }
        KanonTypes.Status from = cd.status;
        // an admin may only archive an APPROVED cred def, never lift a governance SUSPENDED
        if (!byGovernance && from != KanonTypes.Status.APPROVED) revert KanonTypes.InvalidTransition(from, to);
        bytes32 k = KanonTypes.key(issuerOrgId, credDefId);
        KanonTypes.requireRecordTransition(from, to, byGovernance, s.suspendedFromArchived[k]);
        s.suspendedFromArchived[k] = from == KanonTypes.Status.ARCHIVED && to == KanonTypes.Status.SUSPENDED;
        cd.status = to;
        cd.changedAt = uint64(block.timestamp);
        emit CredDefStatusChanged(issuerOrgId, credDefId, from, to);
    }

    function getCredDef(bytes16 issuerOrgId, bytes16 credDefId) external view returns (CredDef memory) {
        return _existing(_s(), issuerOrgId, credDefId);
    }

    function exists(bytes16 issuerOrgId, bytes16 credDefId) external view returns (bool) {
        return _s().credDefs[KanonTypes.key(issuerOrgId, credDefId)].status != KanonTypes.Status.NONE;
    }

    function revocationOf(bytes16 issuerOrgId, bytes16 credDefId)
        external
        view
        returns (KanonTypes.Status status, bytes16 revRegId)
    {
        CredDef storage cd = _existing(_s(), issuerOrgId, credDefId);
        return (cd.status, cd.revRegId);
    }

    function credDefOfRevReg(bytes16 issuerOrgId, bytes16 revRegId) external view returns (bytes16) {
        return _s().credDefOfRevReg[KanonTypes.key(issuerOrgId, revRegId)];
    }

    function authorization(bytes16 issuerOrgId, bytes16 credDefId) external view returns (Authorization memory a) {
        CredDefStorage storage s = _s();
        CredDef storage cd = _existing(s, issuerOrgId, credDefId);
        a.credDef = cd.status;
        (a.did, a.issuerOrg) = s.dids.stateOf(issuerOrgId);
        (a.schema, a.schemaKind,) = _schemaState(s, cd.schemaOwnerOrgId, cd.schemaId);
        a.grant = s.schemas.grantStatusOf(cd.schemaOwnerOrgId, cd.schemaId, issuerOrgId);
        a.schemaOwnerOrg = s.orgs.statusOf(cd.schemaOwnerOrgId);
        a.authorized = KanonTypes.isTrusted(a.credDef) && KanonTypes.isTrustedIssuer(a.issuerOrg)
            && KanonTypes.isTrustedIssuer(a.did) && KanonTypes.isTrusted(a.schema) && KanonTypes.isTrustedIssuer(a.schemaOwnerOrg);
    }

    function dependencies() external view returns (address orgs, address schemas, address dids) {
        CredDefStorage storage s = _s();
        return (address(s.orgs), address(s.schemas), address(s.dids));
    }

    function signatureType() external pure returns (string memory) {
        return "CL";
    }

    function _requireIssuer(CredDefStorage storage s, bytes16 issuerOrgId) private view {
        if (!s.orgs.isMember(issuerOrgId, msg.sender)) revert NotOrgMember(issuerOrgId, msg.sender);
        if (s.orgs.statusOf(issuerOrgId) != KanonTypes.Status.APPROVED) revert OrgNotApproved(issuerOrgId);
        if (!s.orgs.capabilitiesOf(issuerOrgId).canIssue) revert MissingCapability(issuerOrgId);
        // slither-disable-next-line unused-return
        (KanonTypes.Status didStatus,) = s.dids.stateOf(issuerOrgId);
        if (didStatus != KanonTypes.Status.APPROVED) revert DidNotApproved(issuerOrgId);
    }

    function _claimRevRegId(
        CredDefStorage storage s,
        bytes16 issuerOrgId,
        bytes16 credDefId,
        bytes16 revRegId,
        uint256 attrCount
    ) private {
        KanonTypes.requireUuidV4(revRegId);
        bytes32 k = KanonTypes.key(issuerOrgId, revRegId);
        if (s.credDefOfRevReg[k] != bytes16(0)) revert RevRegIdTaken(issuerOrgId, revRegId);
        if (attrCount > MAX_REVOCABLE_ATTRS) revert TooManyAttributesForRevocation(attrCount, MAX_REVOCABLE_ATTRS);
        s.credDefOfRevReg[k] = credDefId;
    }

    function _schemaState(CredDefStorage storage s, bytes16 ownerOrgId, bytes16 schemaId)
        private
        view
        returns (KanonTypes.Status, IKanonSchemaRegistry.SchemaKind, uint256)
    {
        if (!s.schemas.exists(ownerOrgId, schemaId)) {
            return (KanonTypes.Status.NONE, IKanonSchemaRegistry.SchemaKind.GOVERNED, 0);
        }
        IKanonSchemaRegistry.Schema memory schema = s.schemas.getSchema(ownerOrgId, schemaId);
        return (schema.status, schema.kind, schema.attrNames.length);
    }

    function _existing(CredDefStorage storage s, bytes16 issuerOrgId, bytes16 credDefId)
        private
        view
        returns (CredDef storage cd)
    {
        cd = s.credDefs[KanonTypes.key(issuerOrgId, credDefId)];
        if (cd.status == KanonTypes.Status.NONE) revert CredDefNotFound(issuerOrgId, credDefId);
    }

    function _s() private pure returns (CredDefStorage storage s) {
        assembly {
            s.slot := STORAGE_SLOT
        }
    }
}
