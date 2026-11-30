// SPDX-License-Identifier: Apache-2.0
pragma solidity 0.8.24;

import {IKanonNrVerifier} from "../interfaces/IKanonNrVerifier.sol";

/// Accepts exactly one (proof, public inputs) tuple set by the test, so any tampered word is rejected.
contract MockKanonNrVerifier is IKanonNrVerifier {
    // solhint-disable-next-line immutable-vars-naming
    bytes32 public immutable override VKEY_HASH;
    // solhint-disable-next-line immutable-vars-naming
    bool public immutable override IS_DEV;
    bytes32 public accepted;
    bool public reverts;

    error MockRevert();

    constructor(bytes32 vkeyHash, bool isDev) {
        VKEY_HASH = vkeyHash;
        IS_DEV = isDev;
    }

    function accept(uint256[8] calldata proof, uint256[6] calldata pub) external {
        accepted = keccak256(abi.encode(proof, pub));
    }

    function setReverts(bool value) external {
        reverts = value;
    }

    function verifyProof(
        uint256[2] calldata a,
        uint256[2][2] calldata b,
        uint256[2] calldata c,
        uint256[6] calldata pub
    ) external view returns (bool) {
        if (reverts) revert MockRevert();
        uint256[8] memory proof = [a[0], a[1], b[0][0], b[0][1], b[1][0], b[1][1], c[0], c[1]];
        return keccak256(abi.encode(proof, pub)) == accepted;
    }
}
