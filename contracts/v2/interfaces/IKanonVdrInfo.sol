// SPDX-License-Identifier: Apache-2.0
pragma solidity 0.8.24;

interface IKanonVdrInfo {
    struct Registries {
        address orgRegistry;
        address didRegistry;
        address schemaRegistry;
        address credDefRegistry;
        address revocationRegistry;
    }

    struct Governance {
        address governor;
        address timelock;
        address membership;
    }

    error ZeroAddress(string field);
    error InvalidEndpoint();

    event RegistriesSet(Registries registries);
    event GovernanceSet(Governance governance);
    event GovernanceEndpointSet(string endpoint);

    /// CONFIG_ROLE (Kanon timelock).
    function setRegistries(Registries calldata registries) external;

    /// CONFIG_ROLE (Kanon timelock).
    function setGovernance(Governance calldata governance) external;

    /// GOVERNANCE_ROLE (VDR timelock).
    function setGovernanceEndpoint(string calldata endpoint) external;

    function vdrName() external view returns (string memory);
    function registries() external view returns (Registries memory);
    function governance() external view returns (Governance memory);
    function governanceEndpoint() external view returns (string memory);

    /// Read from the org registry.
    function governanceOrgId() external view returns (bytes16);
}
