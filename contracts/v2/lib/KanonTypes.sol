// SPDX-License-Identifier: Apache-2.0
pragma solidity 0.8.24;

library KanonTypes {
    enum Status {
        NONE,
        PENDING,
        APPROVED,
        SUSPENDED,
        REVOKED,
        ARCHIVED
    }

    error InvalidTransition(Status from, Status to);
    error InvalidUuid(bytes16 uuid);

    /// PENDING -> APPROVED (requirements section 9.3 has no reject step yet, DD-023)
    /// APPROVED -> SUSPENDED | REVOKED | ARCHIVED
    /// SUSPENDED -> APPROVED | REVOKED | ARCHIVED
    /// REVOKED is final. ARCHIVED is final except that governance may still move it to REVOKED, and for a cred def or
    /// schema also to SUSPENDED (requireRecordTransition).
    function canTransition(Status from, Status to) internal pure returns (bool) {
        if (from == Status.PENDING) return to == Status.APPROVED;
        if (from == Status.APPROVED) return to == Status.SUSPENDED || to == Status.REVOKED || to == Status.ARCHIVED;
        if (from == Status.SUSPENDED) return to == Status.APPROVED || to == Status.REVOKED || to == Status.ARCHIVED;
        return false;
    }

    function requireTransition(Status from, Status to) internal pure {
        if (!canTransition(from, to)) revert InvalidTransition(from, to);
    }

    function requireTransition(Status from, Status to, bool byGovernance) internal pure {
        if (byGovernance && from == Status.ARCHIVED && to == Status.REVOKED) return;
        requireTransition(from, to);
    }

    /// Cred defs and schemas (AUTH-006): governance may suspend an ARCHIVED record, so an admin who archives first can't
    /// dodge a queued suspension, and lifting that suspension returns it to ARCHIVED, never APPROVED.
    function requireRecordTransition(Status from, Status to, bool byGovernance, bool suspendedFromArchived) internal pure {
        if (byGovernance && from == Status.ARCHIVED && to == Status.SUSPENDED) return;
        if (suspendedFromArchived && to == Status.APPROVED) revert InvalidTransition(from, to);
        requireTransition(from, to, byGovernance);
    }

    /// ARCHIVED stops new use but keeps past credentials valid, so it still counts for verification.
    function isTrusted(Status s) internal pure returns (bool) {
        return s == Status.APPROVED || s == Status.ARCHIVED;
    }

    /// For org and DID layers. A SUSPENDED issuer can't issue but its past credentials stay valid (Dave, 30 Nov 2026).
    function isTrustedIssuer(Status s) internal pure returns (bool) {
        return s == Status.SUSPENDED || isTrusted(s);
    }

    /// RFC 9562 version 4: version nibble 0x4, variant bits 0b10.
    function isUuidV4(bytes16 uuid) internal pure returns (bool) {
        return uint8(uuid[6]) >> 4 == 4 && uint8(uuid[8]) >> 6 == 2;
    }

    function requireUuidV4(bytes16 uuid) internal pure {
        if (!isUuidV4(uuid)) revert InvalidUuid(uuid);
    }

    function key(bytes16 ownerOrgId, bytes16 id) internal pure returns (bytes32) {
        return keccak256(abi.encode(ownerOrgId, id));
    }
}
