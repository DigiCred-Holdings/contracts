// SPDX-License-Identifier: Apache-2.0
pragma solidity 0.8.24;

import {KanonTypes} from "../lib/KanonTypes.sol";
import {KanonRegistryBase} from "../lib/KanonRegistryBase.sol";
import {IKanonOrgRegistry} from "../interfaces/IKanonOrgRegistry.sol";

contract KanonOrgRegistry is KanonRegistryBase, IKanonOrgRegistry {
    /// @custom:storage-location erc7201:kanon.v2.KanonOrgRegistry
    struct OrgStorage {
        mapping(bytes16 => Org) orgs;
        mapping(address => bytes16) orgOf;
        bytes16 governanceOrgId;
        // inviteEpoch + 1 at invite time. An invite is live only while that still matches, so an admin change or a
        // suspension drops every pending invite at once.
        mapping(bytes16 => mapping(address => uint64)) invites;
        mapping(bytes16 => uint64) inviteEpoch;
        mapping(bytes16 => address) pendingAdmin;
        mapping(bytes16 => bytes32) nextAdminDigest;
    }

    // keccak256(abi.encode(uint256(keccak256("kanon.v2.KanonOrgRegistry")) - 1)) & ~bytes32(uint256(0xff))
    bytes32 private constant STORAGE_SLOT = 0x4daa810e50b41eeba1d04e998bc02c4b7276eadb6b3b31218a48d60f7dfffa00;

    uint256 private constant MAX_NAME = 128;

    /// @custom:oz-upgrades-unsafe-allow constructor
    constructor() {
        _disableInitializers();
    }

    function initialize(Roles calldata roles, bytes16 governanceOrgId_, string calldata governanceOrgName)
        external
        initializer
    {
        __KanonRegistryBase_init(roles);
        _register(governanceOrgId_, roles.governance, governanceOrgName, Capabilities(true, true, true), KanonTypes.Status.APPROVED);
        _s().governanceOrgId = governanceOrgId_;
    }

    function registerOrg(bytes16 orgId, address admin, string calldata name, Capabilities calldata caps, KanonTypes.Status status)
        external
        whenNotPaused
        onlyRole(GOVERNANCE_ROLE)
    {
        if (status != KanonTypes.Status.PENDING && status != KanonTypes.Status.APPROVED) revert InvalidInitialStatus(status);
        _register(orgId, admin, name, caps, status);
    }

    function setOrgStatus(bytes16 orgId, KanonTypes.Status to) external whenNotPaused onlyRole(GOVERNANCE_ROLE) {
        Org storage org = _existing(orgId);
        // governanceOrgId never changes, so a final state would strand every governed schema
        if (orgId == _s().governanceOrgId && (to == KanonTypes.Status.REVOKED || to == KanonTypes.Status.ARCHIVED)) {
            revert GovernanceOrgNotClosable(orgId);
        }
        KanonTypes.Status from = org.status;
        KanonTypes.requireTransition(from, to, true);
        org.status = to;
        org.changedAt = uint64(block.timestamp);
        emit OrgStatusChanged(orgId, from, to);
        if (to != KanonTypes.Status.APPROVED) _dropPending(_s(), orgId);
    }

    function setCapabilities(bytes16 orgId, Capabilities calldata caps) external whenNotPaused onlyRole(GOVERNANCE_ROLE) {
        Org storage org = _existing(orgId);
        org.caps = caps;
        org.changedAt = uint64(block.timestamp);
        emit OrgCapabilitiesChanged(orgId, caps);
    }

    function replaceAdmin(bytes16 orgId, address newAdmin) external whenNotPaused onlyRole(GOVERNANCE_ROLE) {
        _existing(orgId);
        _changeAdmin(orgId, newAdmin, true);
        OrgStorage storage s = _s();
        if (s.nextAdminDigest[orgId] != bytes32(0)) {
            delete s.nextAdminDigest[orgId];
            emit NextAdminCleared(orgId);
        }
    }

    function transferAdmin(bytes16 orgId, address newAdmin) external whenNotPaused {
        _onlyAdmin(orgId);
        _requireActive(orgId);
        OrgStorage storage s = _s();
        if (s.nextAdminDigest[orgId] != bytes32(0)) revert PreRotationActive(orgId);
        address admin = s.orgs[orgId].admin;
        if (newAdmin == address(0)) revert ZeroAdmin();
        if (newAdmin == admin) revert SameAdmin();
        bytes16 current = s.orgOf[newAdmin];
        if (current != bytes16(0) && current != orgId) revert AdminIsMemberOfAnotherOrg(newAdmin);
        s.pendingAdmin[orgId] = newAdmin;
        emit AdminTransferStarted(orgId, admin, newAdmin);
    }

    function acceptAdmin(bytes16 orgId) external whenNotPaused {
        OrgStorage storage s = _s();
        if (msg.sender == address(0) || s.pendingAdmin[orgId] != msg.sender) revert NotPendingAdmin(orgId, msg.sender);
        _requireActive(orgId);
        if (s.nextAdminDigest[orgId] != bytes32(0)) revert PreRotationActive(orgId);
        _changeAdmin(orgId, msg.sender, false);
    }

    function commitNextAdmin(bytes16 orgId, bytes32 digest) external whenNotPaused {
        _onlyAdmin(orgId);
        _requireActive(orgId);
        if (digest == bytes32(0)) revert ZeroDigest();
        OrgStorage storage s = _s();
        // a digest would let a proposal hand the governance org to an address no voter saw
        if (orgId == s.governanceOrgId) revert GovernanceOrgNoPreRotation(orgId);
        if (s.nextAdminDigest[orgId] != bytes32(0)) revert NextAdminAlreadyCommitted(orgId);
        s.nextAdminDigest[orgId] = digest;
        emit NextAdminCommitted(orgId, digest);
    }

    /// KERI pre-rotation: only the committed key itself can reveal it, so a stolen current key can't front-run this.
    function rotateAdmin(bytes16 orgId, bytes32 salt, bytes32 newNextDigest) external whenNotPaused {
        OrgStorage storage s = _s();
        if (s.nextAdminDigest[orgId] != keccak256(abi.encode(block.chainid, address(this), orgId, msg.sender, salt))) {
            revert NextAdminMismatch(orgId, msg.sender);
        }
        if (newNextDigest == bytes32(0)) revert ZeroDigest();
        address oldAdmin = s.orgs[orgId].admin;
        _changeAdmin(orgId, msg.sender, false);
        s.nextAdminDigest[orgId] = newNextDigest;
        emit AdminRotated(orgId, oldAdmin, msg.sender, newNextDigest);
    }

    function cancelAdminTransfer(bytes16 orgId) external whenNotPaused {
        _onlyAdmin(orgId);
        OrgStorage storage s = _s();
        address pending = s.pendingAdmin[orgId];
        if (pending == address(0)) revert NoPendingAdmin(orgId);
        delete s.pendingAdmin[orgId];
        emit AdminTransferCancelled(orgId, pending);
    }

    function addMember(bytes16 orgId, address member) external whenNotPaused {
        _onlyAdmin(orgId);
        if (member == address(0)) revert ZeroMember();
        _requireActive(orgId);
        OrgStorage storage s = _s();
        _requireFree(s, orgId, member);
        s.invites[orgId][member] = s.inviteEpoch[orgId] + 1;
        emit MemberInvited(orgId, member);
    }

    function acceptMembership(bytes16 orgId) external whenNotPaused {
        OrgStorage storage s = _s();
        if (!_invited(s, orgId, msg.sender)) revert InviteNotFound(orgId, msg.sender);
        _requireActive(orgId);
        _requireFree(s, orgId, msg.sender);
        delete s.invites[orgId][msg.sender];
        s.orgOf[msg.sender] = orgId;
        emit MemberAdded(orgId, msg.sender);
    }

    function removeMember(bytes16 orgId, address member) external whenNotPaused {
        _onlyAdmin(orgId);
        OrgStorage storage s = _s();
        if (s.orgOf[member] == orgId && s.orgs[orgId].admin != member) {
            delete s.orgOf[member];
            emit MemberRemoved(orgId, member);
        } else if (_invited(s, orgId, member)) {
            delete s.invites[orgId][member];
            emit InviteCancelled(orgId, member);
        } else {
            revert MemberNotFound(orgId, member);
        }
        _dropOffer(s, orgId, member);
    }

    function leaveOrg() external whenNotPaused {
        OrgStorage storage s = _s();
        bytes16 orgId = s.orgOf[msg.sender];
        if (orgId == bytes16(0)) revert MemberNotFound(orgId, msg.sender);
        if (s.orgs[orgId].admin == msg.sender) revert AdminCannotLeave(orgId);
        delete s.orgOf[msg.sender];
        emit MemberRemoved(orgId, msg.sender);
        _dropOffer(s, orgId, msg.sender);
    }

    function getOrg(bytes16 orgId) external view returns (Org memory) {
        return _existing(orgId);
    }

    function exists(bytes16 orgId) external view returns (bool) {
        return _s().orgs[orgId].status != KanonTypes.Status.NONE;
    }

    function statusOf(bytes16 orgId) external view returns (KanonTypes.Status) {
        return _s().orgs[orgId].status;
    }

    function capabilitiesOf(bytes16 orgId) external view returns (Capabilities memory) {
        return _s().orgs[orgId].caps;
    }

    function isMember(bytes16 orgId, address account) external view returns (bool) {
        return orgId != bytes16(0) && _s().orgOf[account] == orgId;
    }

    function isAdmin(bytes16 orgId, address account) external view returns (bool) {
        address admin = _s().orgs[orgId].admin;
        return admin != address(0) && admin == account;
    }

    function isInvited(bytes16 orgId, address account) external view returns (bool) {
        return _invited(_s(), orgId, account);
    }

    function pendingAdminOf(bytes16 orgId) external view returns (address) {
        return _s().pendingAdmin[orgId];
    }

    function nextAdminDigestOf(bytes16 orgId) external view returns (bytes32) {
        return _s().nextAdminDigest[orgId];
    }

    function orgOf(address account) external view returns (bytes16) {
        return _s().orgOf[account];
    }

    function governanceOrgId() external view returns (bytes16) {
        return _s().governanceOrgId;
    }

    function _register(bytes16 orgId, address admin, string calldata name, Capabilities memory caps, KanonTypes.Status status)
        private
    {
        KanonTypes.requireUuidV4(orgId);
        OrgStorage storage s = _s();
        if (s.orgs[orgId].status != KanonTypes.Status.NONE) revert OrgExists(orgId);
        if (admin == address(0)) revert ZeroAdmin();
        if (s.orgOf[admin] != bytes16(0)) revert AdminIsMemberOfAnotherOrg(admin);
        uint256 len = bytes(name).length;
        if (len == 0 || len > MAX_NAME) revert InvalidName();

        uint64 now_ = uint64(block.timestamp);
        s.orgs[orgId] = Org(admin, status, caps, name, now_, now_);
        s.orgOf[admin] = orgId;
        emit OrgRegistered(orgId, admin, name, status, caps);
    }

    function _changeAdmin(bytes16 orgId, address newAdmin, bool byGovernance) private {
        OrgStorage storage s = _s();
        Org storage org = s.orgs[orgId];
        address oldAdmin = org.admin;
        if (newAdmin == address(0)) revert ZeroAdmin();
        if (newAdmin == oldAdmin) revert SameAdmin();
        bytes16 current = s.orgOf[newAdmin];
        if (current != bytes16(0) && current != orgId) revert AdminIsMemberOfAnotherOrg(newAdmin);

        delete s.orgOf[oldAdmin];
        s.orgOf[newAdmin] = orgId;
        org.admin = newAdmin;
        org.changedAt = uint64(block.timestamp);
        emit OrgAdminChanged(orgId, oldAdmin, newAdmin, byGovernance);
        _dropPending(s, orgId);
    }

    /// The old admin's open invites and admin offer must not outlive a handover or a suspension.
    function _dropPending(OrgStorage storage s, bytes16 orgId) private {
        uint64 epoch = ++s.inviteEpoch[orgId];
        delete s.pendingAdmin[orgId];
        emit PendingCleared(orgId, epoch);
    }

    /// ORG-010: an account cut off from the org must not keep a way back in as admin.
    function _dropOffer(OrgStorage storage s, bytes16 orgId, address account) private {
        if (s.pendingAdmin[orgId] != account) return;
        delete s.pendingAdmin[orgId];
        emit AdminTransferCancelled(orgId, account);
    }

    function _invited(OrgStorage storage s, bytes16 orgId, address account) private view returns (bool) {
        uint64 plusOne = s.invites[orgId][account];
        return plusOne != 0 && plusOne == s.inviteEpoch[orgId] + 1;
    }

    function _existing(bytes16 orgId) private view returns (Org storage org) {
        org = _s().orgs[orgId];
        if (org.status == KanonTypes.Status.NONE) revert OrgNotFound(orgId);
    }

    function _requireActive(bytes16 orgId) private view {
        KanonTypes.Status status = _s().orgs[orgId].status;
        if (status != KanonTypes.Status.PENDING && status != KanonTypes.Status.APPROVED) revert OrgClosed(orgId);
    }

    function _requireFree(OrgStorage storage s, bytes16 orgId, address account) private view {
        bytes16 current = s.orgOf[account];
        if (current == orgId) revert MemberExists(orgId, account);
        if (current != bytes16(0)) revert AccountInAnotherOrg(account, current);
    }

    function _onlyAdmin(bytes16 orgId) private view {
        address admin = _s().orgs[orgId].admin;
        if (admin == address(0) || admin != msg.sender) revert NotOrgAdmin(orgId, msg.sender);
    }

    function _s() private pure returns (OrgStorage storage s) {
        assembly {
            s.slot := STORAGE_SLOT
        }
    }
}
