// SPDX-License-Identifier: Apache-2.0
pragma solidity 0.8.24;

/// Groth16 verifier for the KNR-2 circuit (docs/v2/REVOCATION.md section 2.2).
interface IKanonNrVerifier {
    function verifyProof(
        uint256[2] calldata a,
        uint256[2][2] calldata b,
        uint256[2] calldata c,
        uint256[6] calldata pub
    ) external view returns (bool);

    /// keccak256 of the verification_key.json bytes the contract was generated from.
    // solhint-disable-next-line func-name-mixedcase
    function VKEY_HASH() external view returns (bytes32);

    /// True for any zkey that did not come from the production ceremony.
    // solhint-disable-next-line func-name-mixedcase
    function IS_DEV() external view returns (bool);
}
