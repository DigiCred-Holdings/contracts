// SPDX-License-Identifier: Apache-2.0
pragma solidity 0.8.24;

/// ^[a-z][a-z0-9]{2,15}$
library KanonVdrName {
    function isValid(string memory name) internal pure returns (bool) {
        bytes memory b = bytes(name);
        if (b.length < 3 || b.length > 16) return false;
        if (!_isLower(b[0])) return false;
        for (uint256 i = 1; i < b.length; i++) {
            if (!_isLower(b[i]) && !_isDigit(b[i])) return false;
        }
        return true;
    }

    function isReserved(string memory name) internal pure returns (bool) {
        bytes32 h = keccak256(bytes(name));
        return h == keccak256("org") || h == keccak256("user") || h == keccak256("kanon") || h == keccak256("did")
            || h == keccak256("schema") || h == keccak256("creddef") || h == keccak256("revreg");
    }

    function _isLower(bytes1 c) private pure returns (bool) {
        return c >= 0x61 && c <= 0x7a;
    }

    function _isDigit(bytes1 c) private pure returns (bool) {
        return c >= 0x30 && c <= 0x39;
    }
}
