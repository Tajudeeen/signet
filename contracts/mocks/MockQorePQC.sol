// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import "../interfaces/IQorePQC.sol";

/**
 * @title MockQorePQC
 * @notice Local Hardhat simulator for QoreChain's native pqcVerify (0x...0a01)
 *         and pqcKeyStatus (0x...0a02) precompiles.
 *         Enforces registered ML-DSA-87 keys (algorithmId = 1) and deterministic
 *         domain-separated PQC signatures so classical-only ECDSA keys or forged
 *         payloads are strictly rejected.
 */
contract MockQorePQC is IQorePQCVerify, IQorePQCKeyStatus {
    uint8 public constant ML_DSA_87_ALG_ID = 1;
    uint256 public constant MIN_PQ_SIG_LENGTH = 64; // Accepts full 4627-byte or compact test PQ sigs >= 64 bytes

    struct KeyRecord {
        bool registered;
        uint8 algorithmId;
        bytes pubkey;
    }

    mapping(address => KeyRecord) private _keys;

    event PQCKeyRegistered(address indexed account, uint8 algorithmId, bytes32 pubkeyHash);

    function registerPQCKey(address account, bytes calldata pubkey) external {
        require(pubkey.length >= 32, "MockQorePQC: pubkey too short");
        _keys[account] = KeyRecord({
            registered: true,
            algorithmId: ML_DSA_87_ALG_ID,
            pubkey: pubkey
        });
        emit PQCKeyRegistered(account, ML_DSA_87_ALG_ID, keccak256(pubkey));
    }

    function pqcKeyStatus(
        address account
    ) external view override returns (bool registered, uint8 algorithmId, bytes memory pubkey) {
        KeyRecord memory rec = _keys[account];
        return (rec.registered, rec.algorithmId, rec.pubkey);
    }

    /**
     * @notice Verifies a simulated ML-DSA-87 signature.
     *         In local tests, a valid PQ signature is constructed as:
     *         abi.encodePacked(keccak256(abi.encodePacked("ML-DSA-87", account, rec.pubkey, message)), padding...)
     *         with total length >= MIN_PQ_SIG_LENGTH.
     *         Any classical ECDSA (65-byte without PQ domain tag) or forged signature returns false.
     */
    function pqcVerify(
        address account,
        bytes calldata message,
        bytes calldata signature
    ) external view override returns (bool isValid) {
        KeyRecord memory rec = _keys[account];
        if (!rec.registered || rec.algorithmId != ML_DSA_87_ALG_ID) {
            return false;
        }
        if (signature.length < MIN_PQ_SIG_LENGTH) {
            return false;
        }

        bytes32 expectedTag = keccak256(
            abi.encodePacked("ML-DSA-87", account, rec.pubkey, message)
        );
        bytes32 providedTag;
        assembly {
            providedTag := calldataload(signature.offset)
        }
        return providedTag == expectedTag;
    }
}
