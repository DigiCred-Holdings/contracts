// SPDX-License-Identifier: Apache-2.0
pragma solidity 0.8.24;

/// Chain-wide trust anchor. Clients configure only {chainId, rpcUrls, resolverRegistryAddress}.
/// Roles: DEFAULT_ADMIN, UPGRADER, REGISTRAR go to the Kanon timelock. PAUSER to the pauser.
interface IKanonResolverRegistry {
    struct Vdr {
        address info;
        bool active;
        uint64 registeredAt;
        uint64 changedAt;
        string metadataURI;
    }

    error InvalidVdrName(string name);
    error ReservedVdrName(string name);
    error VdrExists(string name);
    error VdrNotFound(string name);
    error ZeroInfo();
    error InfoNameMismatch(string expected, string got);
    error InvalidMetadataURI();
    error IndexOutOfRange(uint256 index, uint256 length);

    event VdrRegistered(bytes32 indexed nameHash, string name, address indexed info, string metadataURI);
    event VdrActiveSet(bytes32 indexed nameHash, string name, bool active);
    event VdrMetadataSet(bytes32 indexed nameHash, string name, string metadataURI);

    /// REGISTRAR_ROLE. `info` is write-once and must report the same vdrName(). The VDR starts active.
    function registerVdr(string calldata name, address info, string calldata metadataURI) external;

    /// REGISTRAR_ROLE.
    function setActive(string calldata name, bool active) external;

    /// REGISTRAR_ROLE.
    function setMetadataURI(string calldata name, string calldata metadataURI) external;

    function getVdr(string calldata name) external view returns (Vdr memory);
    function exists(string calldata name) external view returns (bool);
    function isActive(string calldata name) external view returns (bool);

    /// Reverts VdrNotFound. Does not check `active`, callers must.
    function infoOf(string calldata name) external view returns (address);

    function vdrCount() external view returns (uint256);
    function nameAt(uint256 index) external view returns (string memory);

    /// ^[a-z][a-z0-9]{2,15}$
    function isValidName(string calldata name) external pure returns (bool);
    function isReservedName(string calldata name) external pure returns (bool);
}
