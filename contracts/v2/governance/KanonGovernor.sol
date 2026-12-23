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
    /// 7 days of 5 s blocks.
    uint48 public constant MAX_VOTING_DELAY = 120_960;
    uint32 public constant MAX_VOTING_PERIOD = 120_960;
    uint256 public constant MIN_QUORUM_PERCENT = 20;
    /// Above 66 a Governor of 3 can't pass anything once one member key is lost, and at 100 no Governor can.
    uint256 public constant MAX_QUORUM_PERCENT = 100;

    error GovernorTooFewMembers(uint256 members, uint256 minimum);
    error GovernorThresholdFixed(uint256 threshold);
    error GovernorTimelockWithoutCode(address timelock);
    error GovernorTimelockNotProposer(address timelock);
    error GovernorVotingDelayTooLong(uint256 delay, uint256 maximum);
    error GovernorVotingPeriodTooLong(uint256 period, uint256 maximum);
    error GovernorQuorumTooLow(uint256 percent, uint256 minimum);
    error GovernorQuorumTooHigh(uint256 percent, uint256 maximum);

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

    function _setVotingDelay(uint48 newVotingDelay) internal override {
        if (newVotingDelay > MAX_VOTING_DELAY) revert GovernorVotingDelayTooLong(newVotingDelay, MAX_VOTING_DELAY);
        super._setVotingDelay(newVotingDelay);
    }

    function _setVotingPeriod(uint32 newVotingPeriod) internal override {
        if (newVotingPeriod > MAX_VOTING_PERIOD) revert GovernorVotingPeriodTooLong(newVotingPeriod, MAX_VOTING_PERIOD);
        super._setVotingPeriod(newVotingPeriod);
    }

    function _updateQuorumNumerator(uint256 newQuorumNumerator) internal override {
        if (newQuorumNumerator < MIN_QUORUM_PERCENT) revert GovernorQuorumTooLow(newQuorumNumerator, MIN_QUORUM_PERCENT);
        if (newQuorumNumerator > MAX_QUORUM_PERCENT) revert GovernorQuorumTooHigh(newQuorumNumerator, MAX_QUORUM_PERCENT);
        super._updateQuorumNumerator(newQuorumNumerator);
    }

    /// onlyGovernance comes from the parent. Repeating it here pops the governance call twice and always reverts.
    function updateTimelock(TimelockController newTimelock) public override {
        if (address(newTimelock).code.length == 0) revert GovernorTimelockWithoutCode(address(newTimelock));
        if (!newTimelock.hasRole(newTimelock.PROPOSER_ROLE(), address(this))) revert GovernorTimelockNotProposer(address(newTimelock));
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
