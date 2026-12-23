// SPDX-License-Identifier: Apache-2.0
pragma solidity 0.8.24;

/// poseidon-solidity 0.0.5 PoseidonT4, deployed once per chain. Matches circomlibjs poseidon with 3 inputs.
interface IPoseidonT4 {
    function hash(uint256[3] memory inputs) external pure returns (uint256);
}
