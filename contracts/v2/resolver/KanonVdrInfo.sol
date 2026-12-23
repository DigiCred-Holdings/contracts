// SPDX-License-Identifier: Apache-2.0
pragma solidity 0.8.24;

import {KanonRegistryBase} from "../lib/KanonRegistryBase.sol";
import {KanonVdrName} from "../lib/KanonVdrName.sol";
import {IKanonVdrInfo} from "../interfaces/IKanonVdrInfo.sol";
import {IKanonOrgRegistry} from "../interfaces/IKanonOrgRegistry.sol";

contract KanonVdrInfo is KanonRegistryBase, IKanonVdrInfo {
    uint256 public constant MAX_ENDPOINT_LENGTH = 512;

    error InvalidVdrName(string name);

    /// @custom:storage-location erc7201:kanon.v2.KanonVdrInfo
    struct VdrInfoStorage {
        string vdrName;
        Registries registries;
        Governance governance;
        string governanceEndpoint;
    }

    // keccak256(abi.encode(uint256(keccak256("kanon.v2.KanonVdrInfo")) - 1)) & ~bytes32(uint256(0xff))
    bytes32 private constant STORAGE_SLOT = 0xa6e78708223959afe077de85ac48419f9b6d09bb2b1f4b208e866ae30e425c00;

    /// @custom:oz-upgrades-unsafe-allow constructor
    constructor() {
        _disableInitializers();
    }

    function initialize(
        Roles calldata roles,
        string calldata name,
        Registries calldata registries_,
        Governance calldata governance_,
        string calldata endpoint
    ) external initializer {
        __KanonRegistryBase_init(roles);
        if (!KanonVdrName.isValid(name)) revert InvalidVdrName(name);
        _storage().vdrName = name;
        _setRegistries(registries_);
        _setGovernance(governance_);
        _setGovernanceEndpoint(endpoint);
    }

    function setRegistries(Registries calldata registries_) external onlyRole(CONFIG_ROLE) {
        _setRegistries(registries_);
    }

    function setGovernance(Governance calldata governance_) external onlyRole(CONFIG_ROLE) {
        _setGovernance(governance_);
    }

    function setGovernanceEndpoint(string calldata endpoint) external onlyRole(GOVERNANCE_ROLE) whenNotPaused {
        _setGovernanceEndpoint(endpoint);
    }

    function vdrName() external view returns (string memory) {
        return _storage().vdrName;
    }

    function registries() external view returns (Registries memory) {
        return _storage().registries;
    }

    function governance() external view returns (Governance memory) {
        return _storage().governance;
    }

    function governanceEndpoint() external view returns (string memory) {
        return _storage().governanceEndpoint;
    }

    function governanceOrgId() external view returns (bytes16) {
        return IKanonOrgRegistry(_storage().registries.orgRegistry).governanceOrgId();
    }

    function _setRegistries(Registries calldata r) private {
        if (r.orgRegistry == address(0)) revert ZeroAddress("orgRegistry");
        if (r.didRegistry == address(0)) revert ZeroAddress("didRegistry");
        if (r.schemaRegistry == address(0)) revert ZeroAddress("schemaRegistry");
        if (r.credDefRegistry == address(0)) revert ZeroAddress("credDefRegistry");
        if (r.revocationRegistry == address(0)) revert ZeroAddress("revocationRegistry");
        _storage().registries = r;
        emit RegistriesSet(r);
    }

    function _setGovernance(Governance calldata g) private {
        if (g.governor == address(0)) revert ZeroAddress("governor");
        if (g.timelock == address(0)) revert ZeroAddress("timelock");
        if (g.membership == address(0)) revert ZeroAddress("membership");
        _storage().governance = g;
        emit GovernanceSet(g);
    }

    function _setGovernanceEndpoint(string calldata endpoint) private {
        uint256 len = bytes(endpoint).length;
        if (len == 0 || len > MAX_ENDPOINT_LENGTH) revert InvalidEndpoint();
        _storage().governanceEndpoint = endpoint;
        emit GovernanceEndpointSet(endpoint);
    }

    function _storage() private pure returns (VdrInfoStorage storage $) {
        assembly {
            $.slot := STORAGE_SLOT
        }
    }
}
