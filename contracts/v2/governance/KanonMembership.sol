// SPDX-License-Identifier: Apache-2.0
pragma solidity 0.8.24;

import {ERC721} from "@openzeppelin/contracts/token/ERC721/ERC721.sol";
import {ERC721Votes} from "@openzeppelin/contracts/token/ERC721/extensions/ERC721Votes.sol";
import {EIP712} from "@openzeppelin/contracts/utils/cryptography/EIP712.sol";
import {Ownable} from "@openzeppelin/contracts/access/Ownable.sol";
import {Ownable2Step} from "@openzeppelin/contracts/access/Ownable2Step.sol";

/// One non-transferable vote per member. The owner (the governing timelock) mints and burns. Delegation is self only,
/// so a vote never moves to a non-member, through delegate or a signed delegateBySig. A burn that would leave fewer
/// than MIN_MEMBERS members reverts, so a member is replaced by minting the new one first. The first members are
/// minted in the constructor, so the deployer never owns it. Ownership moves in two steps and can't be renounced.
contract KanonMembership is ERC721, EIP712, ERC721Votes, Ownable2Step {
    uint256 public constant MIN_MEMBERS = 3;

    uint256 private _nextTokenId = 1;

    error AlreadyMember(address account);
    error TooFewMembers(uint256 remaining, uint256 minimum);
    error NonTransferable();
    error SelfDelegationOnly();
    error RenounceDisabled();

    constructor(string memory name_, string memory symbol_, address initialOwner, address[] memory initialMembers)
        ERC721(name_, symbol_)
        EIP712(name_, "1")
        Ownable(initialOwner)
    {
        for (uint256 i = 0; i < initialMembers.length; ++i) {
            _mintMember(initialMembers[i]);
        }
    }

    function mint(address to) external onlyOwner returns (uint256 tokenId) {
        return _mintMember(to);
    }

    function renounceOwnership() public view override onlyOwner {
        revert RenounceDisabled();
    }

    function burn(uint256 tokenId) external onlyOwner {
        _burn(tokenId);
        uint256 remaining = _getTotalSupply();
        if (remaining < MIN_MEMBERS) revert TooFewMembers(remaining, MIN_MEMBERS);
    }

    function _update(address to, uint256 tokenId, address auth)
        internal
        override(ERC721, ERC721Votes)
        returns (address from)
    {
        from = _ownerOf(tokenId);
        if (from != address(0) && to != address(0)) revert NonTransferable();
        super._update(to, tokenId, auth);
        if (from == address(0) && delegates(to) != to) _delegate(to, to);
    }

    function _delegate(address account, address delegatee) internal override {
        if (delegatee != account) revert SelfDelegationOnly();
        super._delegate(account, delegatee);
    }

    function _mintMember(address to) private returns (uint256 tokenId) {
        if (balanceOf(to) != 0) revert AlreadyMember(to);
        tokenId = _nextTokenId++;
        _mint(to, tokenId);
    }

    function _increaseBalance(address account, uint128 amount) internal override(ERC721, ERC721Votes) {
        super._increaseBalance(account, amount);
    }
}
