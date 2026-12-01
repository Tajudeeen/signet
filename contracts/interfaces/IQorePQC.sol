// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

/**
 * @title IQorePQC
 * @notice Interface for QoreChain's native Post-Quantum Cryptography (PQC) EVM precompiles.
 *         On QoreChain Diana testnet:
 *         - pqcVerify    = 0x0000000000000000000000000000000000000a01
 *         - pqcKeyStatus = 0x0000000000000000000000000000000000000a02
 */
interface IQorePQCVerify {
    /**
     * @notice Verifies an ML-DSA-87 (FIPS 204) post-quantum signature on-chain.
     * @param account   Target QoreChain account address being authenticated.
     * @param message   Raw or hashed message bytes that were signed.
     * @param signature ML-DSA-87 signature blob (4627 bytes in FIPS 204).
     * @return isValid  True if the signature verifies against the account's registered PQC key.
     */
    function pqcVerify(
        address account,
        bytes calldata message,
        bytes calldata signature
    ) external view returns (bool isValid);
}

interface IQorePQCKeyStatus {
    /**
     * @notice Queries the post-quantum key registration status for an account.
     * @param account     The address to query.
     * @return registered True if a PQC key is registered and active.
     * @return algorithmId PQC algorithm identifier (1 = ML-DSA-87).
     * @return pubkey     Raw PQC public key bytes.
     */
    function pqcKeyStatus(
        address account
    ) external view returns (bool registered, uint8 algorithmId, bytes memory pubkey);
}
