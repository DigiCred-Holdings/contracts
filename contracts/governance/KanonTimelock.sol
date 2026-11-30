// SPDX-License-Identifier: Apache-2.0
pragma solidity 0.8.24;

import {TimelockController} from "@openzeppelin/contracts/governance/TimelockController.sol";

/// @title KanonTimelock
/// @notice Thin wrapper around OZ TimelockController for kanonv2 governance.
/// @dev Use as the holder of DEFAULT_ADMIN_ROLE / UPGRADER_ROLE / GOVERNANCE_ROLE
///      on every registry. A Safe multisig proposes; the timelock enforces the delay;
///      then the action executes.
///
/// Recommended configuration (configurable at construction):
///   - minDelay: 48 hours for production upgrades
///   - proposers: [Safe multisig address]
///   - executors: [Safe multisig address] or [address(0)] for permissionless execution
///   - admin: address(0) for timelock to manage itself (no super-admin)
contract KanonTimelock is TimelockController {
    uint256 public constant MAX_DELAY = 7 days;

    mapping(bytes32 role => uint256) private _holders;

    error TimelockDelayTooLong(uint256 delay, uint256 maximum);
    /// With no proposer or no executor left, no proposal can ever run again, not even one that restores the role.
    error TimelockLastHolder(bytes32 role);

    constructor(
        uint256 minDelay,
        address[] memory proposers,
        address[] memory executors,
        address admin
    ) TimelockController(minDelay, proposers, executors, admin) {
        if (minDelay > MAX_DELAY) revert TimelockDelayTooLong(minDelay, MAX_DELAY);
        // OZ also makes every proposer a canceller. v2 has no cancel of a queued proposal (GOV-019).
        for (uint256 i = 0; i < proposers.length; ++i) {
            _revokeRole(CANCELLER_ROLE, proposers[i]);
        }
    }

    function updateDelay(uint256 newDelay) public override {
        if (newDelay > MAX_DELAY) revert TimelockDelayTooLong(newDelay, MAX_DELAY);
        super.updateDelay(newDelay);
    }

    function _grantRole(bytes32 role, address account) internal override returns (bool granted) {
        granted = super._grantRole(role, account);
        if (granted) ++_holders[role];
    }

    function _revokeRole(bytes32 role, address account) internal override returns (bool revoked) {
        revoked = super._revokeRole(role, account);
        if (!revoked) return false;
        if (--_holders[role] == 0 && (role == PROPOSER_ROLE || role == EXECUTOR_ROLE)) revert TimelockLastHolder(role);
    }
}
