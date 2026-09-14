// SPDX-License-Identifier: Apache-2.0
pragma solidity 0.8.24;

import {IKanonAddressBook} from "./IKanonAddressBook.sol";
import {IDIDRegistry} from "./IDIDRegistry.sol";
import {ISchemaRegistry} from "./ISchemaRegistry.sol";
import {ICredentialDefinitionRegistry} from "./ICredentialDefinitionRegistry.sol";

/// @title IKanonVDRResolver
/// @notice Global directory + resolution facade for kanon VDRs. Maps a VDR slug
///         to its address book (info contract), and resolves DIDs / schemas /
///         cred-defs across any registered VDR through a single entry point.
interface IKanonVDRResolver {
    struct Vdr {
        address addressBook;
        string slug;
        string name;
        string metadataURI;
        bool active;
        uint64 registeredAt;
        uint64 updatedAt;
    }

    error EmptySlug();
    error ZeroAddressBook();
    error VdrExists(string slug);
    error VdrNotFound(string slug);

    event VdrRegistered(bytes32 indexed vdrKey, string slug, address addressBook, string name);
    event VdrAddressBookUpdated(bytes32 indexed vdrKey, address oldAddressBook, address newAddressBook);
    event VdrActiveSet(bytes32 indexed vdrKey, bool active);
    event VdrMetadataUpdated(bytes32 indexed vdrKey, string name, string metadataURI);

    function registerVdr(
        string calldata slug,
        address addressBook,
        string calldata name,
        string calldata metadataURI
    ) external returns (bytes32 vdrKey);

    function setAddressBook(string calldata slug, address newAddressBook) external;
    function setActive(string calldata slug, bool active) external;
    function setMetadata(string calldata slug, string calldata name, string calldata metadataURI) external;

    function keyOf(string calldata slug) external pure returns (bytes32);
    function getVdr(string calldata slug) external view returns (Vdr memory);
    function exists(string calldata slug) external view returns (bool);
    function isActive(string calldata slug) external view returns (bool);
    function vdrCount() external view returns (uint256);
    function slugAt(uint256 index) external view returns (string memory);

    function addressBookOf(string calldata slug) external view returns (address);
    function registriesOf(string calldata slug) external view returns (IKanonAddressBook.Registries memory);
    function didRegistryOf(string calldata slug) external view returns (address);
    function schemaRegistryOf(string calldata slug) external view returns (address);
    function credentialDefinitionRegistryOf(string calldata slug) external view returns (address);
    function organizationRegistryOf(string calldata slug) external view returns (address);
    function anonCredsStatusRegistryOf(string calldata slug) external view returns (address);

    function resolveDid(string calldata slug, string calldata did)
        external
        view
        returns (IDIDRegistry.DIDDocument memory);

    function resolveSchema(string calldata slug, bytes32 schemaId)
        external
        view
        returns (ISchemaRegistry.Schema memory);

    function resolveCredentialDefinition(string calldata slug, bytes32 credDefId)
        external
        view
        returns (ICredentialDefinitionRegistry.CredentialDefinition memory);

    function isOrgApprovedAndActive(string calldata slug, bytes32 orgId) external view returns (bool);
    function isDidActive(string calldata slug, string calldata did) external view returns (bool);
    function isSchemaActive(string calldata slug, bytes32 schemaId) external view returns (bool);
    function isCredDefActive(string calldata slug, bytes32 credDefId) external view returns (bool);
}
