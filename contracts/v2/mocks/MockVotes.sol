// SPDX-License-Identifier: Apache-2.0
pragma solidity 0.8.24;

import {ERC721} from "@openzeppelin/contracts/token/ERC721/ERC721.sol";
import {ERC721Votes} from "@openzeppelin/contracts/token/ERC721/extensions/ERC721Votes.sol";
import {EIP712} from "@openzeppelin/contracts/utils/cryptography/EIP712.sol";

/// Votes token without the KanonMembership burn floor, so a test can shrink a Governor's electorate below MIN_MEMBERS.
contract MockVotes is ERC721, EIP712, ERC721Votes {
    constructor() ERC721("Mock Votes", "MV") EIP712("Mock Votes", "1") {}

    function mint(address to, uint256 tokenId) external {
        _mint(to, tokenId);
        _delegate(to, to);
    }

    function burn(uint256 tokenId) external {
        _burn(tokenId);
    }

    function _update(address to, uint256 tokenId, address auth)
        internal
        override(ERC721, ERC721Votes)
        returns (address)
    {
        return super._update(to, tokenId, auth);
    }

    function _increaseBalance(address account, uint128 amount) internal override(ERC721, ERC721Votes) {
        super._increaseBalance(account, amount);
    }
}
