// SPDX-License-Identifier: Apache-2.0
pragma solidity 0.8.24;

import {KanonTypes} from "../lib/KanonTypes.sol";

interface IKanonOrgRegistry {
    struct Capabilities {
        bool canRegisterDid;
        bool canCreateOwnSchemas;
        bool canIssue;
    }

    struct Org {
        address admin;
        KanonTypes.Status status;
        Capabilities caps;
        string name;
        uint64 createdAt;
        uint64 changedAt;
    }

    error OrgExists(bytes16 orgId);
    error OrgNotFound(bytes16 orgId);
    error OrgNotApproved(bytes16 orgId);
    error NotOrgAdmin(bytes16 orgId, address caller);
    error InvalidInitialStatus(KanonTypes.Status status);
    error ZeroAdmin();
    error SameAdmin();
    error AdminIsMemberOfAnotherOrg(address admin);
    error InvalidName();
    error MemberExists(bytes16 orgId, address member);
    error MemberNotFound(bytes16 orgId, address member);
    error AccountInAnotherOrg(address account, bytes16 orgId);
    error OrgClosed(bytes16 orgId);
    error ZeroMember();
    error InviteNotFound(bytes16 orgId, address account);
    error AdminCannotLeave(bytes16 orgId);
    error GovernanceOrgNotClosable(bytes16 orgId);
    error NotPendingAdmin(bytes16 orgId, address caller);
    error NoPendingAdmin(bytes16 orgId);
    error NextAdminAlreadyCommitted(bytes16 orgId);
    error NextAdminMismatch(bytes16 orgId, address caller);
    error ZeroDigest();
    error PreRotationActive(bytes16 orgId);
    error GovernanceOrgNoPreRotation(bytes16 orgId);

    event OrgRegistered(bytes16 indexed orgId, address indexed admin, string name, KanonTypes.Status status, Capabilities caps);
    event OrgStatusChanged(bytes16 indexed orgId, KanonTypes.Status from, KanonTypes.Status to);
    event OrgCapabilitiesChanged(bytes16 indexed orgId, Capabilities caps);
    event OrgAdminChanged(bytes16 indexed orgId, address indexed oldAdmin, address indexed newAdmin, bool byGovernance);
    event NextAdminCommitted(bytes16 indexed orgId, bytes32 digest);
    event AdminRotated(bytes16 indexed orgId, address indexed oldAdmin, address indexed newAdmin, bytes32 newNextDigest);
    event NextAdminCleared(bytes16 indexed orgId);
    event MemberInvited(bytes16 indexed orgId, address indexed member);
    event InviteCancelled(bytes16 indexed orgId, address indexed member);
    event MemberAdded(bytes16 indexed orgId, address indexed member);
    event MemberRemoved(bytes16 indexed orgId, address indexed member);
    event AdminTransferStarted(bytes16 indexed orgId, address indexed admin, address indexed pendingAdmin);
    event AdminTransferCancelled(bytes16 indexed orgId, address indexed pendingAdmin);
    /// Every pending invite and admin offer of the org was dropped (admin change, or a status other than APPROVED).
    event PendingCleared(bytes16 indexed orgId, uint64 inviteEpoch);

    /// GOVERNANCE_ROLE. `status` must be PENDING or APPROVED.
    function registerOrg(bytes16 orgId, address admin, string calldata name, Capabilities calldata caps, KanonTypes.Status status)
        external;

    /// GOVERNANCE_ROLE. Follows KanonTypes.canTransition, and may also move an ARCHIVED org to REVOKED.
    /// The governance org can be SUSPENDED and APPROVED again, never REVOKED or ARCHIVED.
    /// Any status other than APPROVED drops every pending invite and admin offer.
    function setOrgStatus(bytes16 orgId, KanonTypes.Status to) external;

    /// GOVERNANCE_ROLE.
    function setCapabilities(bytes16 orgId, Capabilities calldata caps) external;

    /// GOVERNANCE_ROLE. Recovery when the admin key is lost or compromised, in any org status and while paused. Like every admin
    /// change it drops pending invites and admin offers. It also clears a committed next admin.
    function replaceAdmin(bytes16 orgId, address newAdmin) external;

    /// Org admin only, while the org is PENDING or APPROVED (OrgClosed otherwise). Offers the admin role to
    /// `newAdmin`, which takes it with acceptAdmin. A new offer replaces the old one.
    function transferAdmin(bytes16 orgId, address newAdmin) external;

    /// The pending admin, while the org is PENDING or APPROVED and the account is in no other org.
    function acceptAdmin(bytes16 orgId) external;

    /// Org admin only, org PENDING or APPROVED, no digest set, never the governance org. Blocks transferAdmin and
    /// acceptAdmin until replaceAdmin.
    function commitNextAdmin(bytes16 orgId, bytes32 digest) external;

    /// The committed next admin takes the org in any status, and commits the admin after it.
    function rotateAdmin(bytes16 orgId, bytes32 salt, bytes32 newNextDigest) external;

    /// Org admin only. Withdraws the pending admin offer.
    function cancelAdminTransfer(bytes16 orgId) external;

    /// Org admin only, while the org is PENDING or APPROVED (OrgClosed otherwise). Invites `member`, who joins with
    /// acceptMembership. An account belongs to at most one org per VDR.
    function addMember(bytes16 orgId, address member) external;

    /// The invited account, while the org is PENDING or APPROVED and the invite is still live.
    function acceptMembership(bytes16 orgId) external;

    /// Org admin only, in any org status. Removes a member or cancels a pending invite.
    function removeMember(bytes16 orgId, address member) external;

    /// Any member except the admin leaves its org.
    function leaveOrg() external;

    /// True only for a live invite (made since the last admin change or suspension).
    function isInvited(bytes16 orgId, address account) external view returns (bool);
    /// Zero when no admin transfer is pending.
    function pendingAdminOf(bytes16 orgId) external view returns (address);
    /// keccak256(abi.encode(block.chainid, address(this), orgId, nextAdmin, salt)), zero when none is committed.
    function nextAdminDigestOf(bytes16 orgId) external view returns (bytes32);

    function getOrg(bytes16 orgId) external view returns (Org memory);
    function exists(bytes16 orgId) external view returns (bool);
    function statusOf(bytes16 orgId) external view returns (KanonTypes.Status);
    function capabilitiesOf(bytes16 orgId) external view returns (Capabilities memory);

    /// The admin counts as a member.
    function isMember(bytes16 orgId, address account) external view returns (bool);
    function isAdmin(bytes16 orgId, address account) external view returns (bool);

    /// Zero when the account is in no org.
    function orgOf(address account) external view returns (bytes16);

    /// The VDR governance org. Its admin is the VDR timelock. Created in initialize.
    function governanceOrgId() external view returns (bytes16);
}
