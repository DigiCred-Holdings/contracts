// SPDX-License-Identifier: Apache-2.0
pragma solidity 0.8.24;

import {Governor} from "@openzeppelin/contracts/governance/Governor.sol";
import {GovernorSettings} from "@openzeppelin/contracts/governance/extensions/GovernorSettings.sol";
import {GovernorCountingSimple} from "@openzeppelin/contracts/governance/extensions/GovernorCountingSimple.sol";
import {GovernorVotes} from "@openzeppelin/contracts/governance/extensions/GovernorVotes.sol";
import {GovernorVotesQuorumFraction} from
    "@openzeppelin/contracts/governance/extensions/GovernorVotesQuorumFraction.sol";
import {GovernorTimelockControl} from "@openzeppelin/contracts/governance/extensions/GovernorTimelockControl.sol";
import {TimelockController} from "@openzeppelin/contracts/governance/TimelockController.sol";
import {IVotes} from "@openzeppelin/contracts/governance/utils/IVotes.sol";
import {Math} from "@openzeppelin/contracts/utils/math/Math.sol";

contract KanonGovernor is
    Governor,
    GovernorSettings,
    GovernorCountingSimple,
    GovernorVotes,
    GovernorVotesQuorumFraction,
    GovernorTimelockControl
{
    uint256 public constant MIN_MEMBERS = 3;
    uint256 public constant MIN_FOR_VOTES = 2;

    error GovernorTooFewMembers(uint256 members, uint256 minimum);
    error GovernorThresholdFixed(uint256 threshold);
    error GovernorTimelockWithoutCode(address timelock);

    constructor(
        string memory name_,
        IVotes token,
        TimelockController timelock,
        uint48 votingDelay_,
        uint32 votingPeriod_,
        uint256 quorumPercent
    )
        Governor(name_)
        GovernorSettings(votingDelay_, votingPeriod_, 1)
        GovernorVotes(token)
        GovernorVotesQuorumFraction(quorumPercent)
        GovernorTimelockControl(timelock)
    {}

    function state(uint256 proposalId)
        public
        view
        override(Governor, GovernorTimelockControl)
        returns (ProposalState)
    {
        return super.state(proposalId);
    }

    /// The fraction rounds up, so 51 percent of 3 members is 2 votes and not 1, and it never drops below MIN_FOR_VOTES.
    function quorum(uint256 timepoint)
        public
        view
        override(Governor, GovernorVotesQuorumFraction)
        returns (uint256)
    {
        return Math.max(
            MIN_FOR_VOTES,
            Math.mulDiv(
                token().getPastTotalSupply(timepoint), quorumNumerator(timepoint), quorumDenominator(), Math.Rounding.Ceil
            )
        );
    }

    /// Only FOR votes count toward quorum, so abstain never helps a proposal pass.
    function _quorumReached(uint256 proposalId)
        internal
        view
        override(Governor, GovernorCountingSimple)
        returns (bool)
    {
        uint256 snapshot = proposalSnapshot(proposalId);
        if (token().getPastTotalSupply(snapshot) < MIN_MEMBERS) return false;
        (, uint256 forVotes,) = proposalVotes(proposalId);
        return quorum(snapshot) <= forVotes;
    }

    /// The snapshot is still in the future here, so this checks the last mined block.
    function _propose(
        address[] memory targets,
        uint256[] memory values,
        bytes[] memory calldatas,
        string memory description,
        address proposer
    ) internal override returns (uint256) {
        uint256 members = token().getPastTotalSupply(clock() - 1);
        if (members < MIN_MEMBERS) revert GovernorTooFewMembers(members, MIN_MEMBERS);
        return super._propose(targets, values, calldatas, description, proposer);
    }

    /// Every member has exactly one vote, so any other threshold either lets non-members propose or nobody at all.
    function _setProposalThreshold(uint256 newProposalThreshold) internal override {
        if (newProposalThreshold != 1) revert GovernorThresholdFixed(newProposalThreshold);
        super._setProposalThreshold(newProposalThreshold);
    }

    function updateTimelock(TimelockController newTimelock) public override onlyGovernance {
        if (address(newTimelock).code.length == 0) revert GovernorTimelockWithoutCode(address(newTimelock));
        super.updateTimelock(newTimelock);
    }

    function proposalNeedsQueuing(uint256 proposalId)
        public
        view
        override(Governor, GovernorTimelockControl)
        returns (bool)
    {
        return super.proposalNeedsQueuing(proposalId);
    }

    function proposalThreshold() public view override(Governor, GovernorSettings) returns (uint256) {
        return super.proposalThreshold();
    }

    function _queueOperations(
        uint256 proposalId,
        address[] memory targets,
        uint256[] memory values,
        bytes[] memory calldatas,
        bytes32 descriptionHash
    ) internal override(Governor, GovernorTimelockControl) returns (uint48) {
        return super._queueOperations(proposalId, targets, values, calldatas, descriptionHash);
    }

    function _executeOperations(
        uint256 proposalId,
        address[] memory targets,
        uint256[] memory values,
        bytes[] memory calldatas,
        bytes32 descriptionHash
    ) internal override(Governor, GovernorTimelockControl) {
        super._executeOperations(proposalId, targets, values, calldatas, descriptionHash);
    }

    function _cancel(
        address[] memory targets,
        uint256[] memory values,
        bytes[] memory calldatas,
        bytes32 descriptionHash
    ) internal override(Governor, GovernorTimelockControl) returns (uint256) {
        return super._cancel(targets, values, calldatas, descriptionHash);
    }

    function _executor() internal view override(Governor, GovernorTimelockControl) returns (address) {
        return super._executor();
    }
}
