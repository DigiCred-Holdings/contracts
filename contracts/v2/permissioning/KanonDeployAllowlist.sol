// SPDX-License-Identifier: Apache-2.0
pragma solidity 0.8.24;

import {ERC1967Utils} from "@openzeppelin/contracts/proxy/ERC1967/ERC1967Utils.sol";
// Compiled here so the genesis build and the tests use this repo's ERC1967Proxy runtime.
// solhint-disable-next-line no-unused-import
import {ERC1967Proxy} from "@openzeppelin/contracts/proxy/ERC1967/ERC1967Proxy.sol";

interface IKanonVersioned {
    function version() external view returns (string memory);
}

/// Predeployed at 0x...8888 behind an ERC1967Proxy. The Besu plugin reads `allowedDeployers` at slot 1, so slots 0 to 2
/// never move in an upgrade. Not OZ UUPSUpgradeable, because its immutable `__self` is zero in predeployed code.
contract KanonDeployAllowlist {
    address public owner;
    mapping(address => bool) public allowedDeployers;
    address[] private deployersList;

    event DeployerAdded(address indexed deployer);
    event DeployerRemoved(address indexed deployer);
    event OwnershipTransferred(address indexed previousOwner, address indexed newOwner);

    error NotOwner(address caller);
    error NotProxy();
    error ZeroAddress();
    error NotDeployer(address account);
    error MissingVersion(address implementation);

    modifier onlyOwner() {
        if (msg.sender != owner) revert NotOwner(msg.sender);
        _;
    }

    // The implementation's own slot is empty, so this refuses calls made to it directly.
    modifier onlyProxy() {
        if (ERC1967Utils.getImplementation() == address(0)) revert NotProxy();
        _;
    }

    function version() external pure returns (string memory) {
        return "2.0.0";
    }

    function canDeploy(address account) external view returns (bool) {
        return allowedDeployers[account];
    }

    function getAllDeployers() external view returns (address[] memory) {
        return deployersList;
    }

    function addDeployer(address deployer) external onlyOwner {
        if (deployer == address(0)) revert ZeroAddress();
        if (allowedDeployers[deployer]) return;
        allowedDeployers[deployer] = true;
        deployersList.push(deployer);
        emit DeployerAdded(deployer);
    }

    function removeDeployer(address deployer) external onlyOwner {
        if (!allowedDeployers[deployer]) revert NotDeployer(deployer);
        allowedDeployers[deployer] = false;
        uint256 length = deployersList.length;
        for (uint256 i = 0; i < length; ++i) {
            if (deployersList[i] == deployer) {
                deployersList[i] = deployersList[length - 1];
                deployersList.pop();
                break;
            }
        }
        emit DeployerRemoved(deployer);
    }

    function transferOwnership(address newOwner) external onlyOwner {
        if (newOwner == address(0)) revert ZeroAddress();
        emit OwnershipTransferred(owner, newOwner);
        owner = newOwner;
    }

    function upgradeToAndCall(address newImplementation, bytes calldata data) external onlyProxy onlyOwner {
        if (newImplementation.code.length == 0) revert MissingVersion(newImplementation);
        try IKanonVersioned(newImplementation).version() returns (string memory v) {
            if (bytes(v).length == 0) revert MissingVersion(newImplementation);
        } catch {
            revert MissingVersion(newImplementation);
        }
        ERC1967Utils.upgradeToAndCall(newImplementation, data);
    }
}
