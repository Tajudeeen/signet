// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import "@openzeppelin/contracts/access/Ownable.sol";
import "@openzeppelin/contracts/utils/ReentrancyGuard.sol";
import "./interfaces/IQorePQC.sol";
import "./ScoutRegistry.sol";

/**
 * @title PriceFeed
 * @notice Post-quantum sealed price oracle for fETH, fBTC, and fUSD on QoreChain.
 *         Enforces ML-KEM-1024 sealed submissions, commit-reveal integrity,
 *         ML-DSA-87 signature verification via pqcVerify (0x...0a01),
 *         and permissionless Watchtower median fraud proofs with bond slashing.
 */
contract PriceFeed is Ownable, ReentrancyGuard {
    enum RoundState {
        NONE,
        OPEN,
        CHALLENGE,
        FINALIZED
    }

    struct Round {
        uint256 roundId;
        bytes32 assetId;
        RoundState state;
        uint64 sealEnd;
        uint64 revealEnd;
        uint64 challengeEnd;
        bytes mlKemRoundPubKey;
        uint256 postedMedian;
        address poster;
        bool pqVerified;
        bool challenged;
        uint256 rewardPool;
    }

    struct Report {
        bytes32 commitment;
        bytes sealedPayload; // ML-KEM-1024 encrypted price report
        uint256 revealedPrice;
        bool submitted;
        bool revealed;
    }

    struct VerifiedPrice {
        uint256 price; // 8 decimals (e.g., 3000_00000000 = $3,000.00)
        uint256 updatedAt;
        uint256 roundId;
        bool pqVerified;
    }

    IQorePQCVerify public immutable pqcVerifyPrecompile;
    ScoutRegistry public immutable scoutRegistry;

    uint64 public sealDuration = 60;       // 60s default for fast testnet/demo rounds
    uint64 public revealDuration = 60;     // 60s reveal window
    uint64 public challengeDuration = 90;  // 90s watchtower challenge window
    uint256 public freshnessWindow = 900;  // 15 minutes max price age
    uint256 public minReportsForMedian = 3;
    uint256 public slashAmount = 0.5 ether;

    // Asset IDs
    bytes32 public constant ASSET_FETH = keccak256("fETH");
    bytes32 public constant ASSET_FBTC = keccak256("fBTC");
    bytes32 public constant ASSET_FUSD = keccak256("fUSD");

    mapping(bytes32 => bool) public supportedAssets;
    mapping(bytes32 => uint256) public currentRoundId;
    mapping(bytes32 => mapping(uint256 => Round)) public rounds;
    mapping(bytes32 => mapping(uint256 => mapping(address => Report))) public reports;
    mapping(bytes32 => mapping(uint256 => address[])) public roundParticipants;
    mapping(bytes32 => mapping(uint256 => uint256[])) private _revealedPrices;
    mapping(bytes32 => VerifiedPrice) public latestPrices;

    // Q-Day Drill & Watchtower on-chain telemetry
    uint256 public forgedPostsRejected;
    uint256 public challengesWon;
    uint256 public totalBondSlashed;

    error UnsupportedAsset(bytes32 assetId);
    error NotActiveScout(address caller);
    error InvalidRoundState(RoundState current, RoundState expected);
    error WindowClosed();
    error WindowStillOpen();
    error AlreadySubmitted();
    error AlreadyRevealed();
    error NotSubmitted();
    error CommitmentMismatch();
    error InsufficientReports(uint256 count, uint256 required);
    error PQCSignatureInvalid(address signer);
    error ChallengeInvalidMedianCorrect();
    error PriceNotVerified(bytes32 assetId);
    error PriceStale(bytes32 assetId, uint256 updatedAt, uint256 nowTs);
    error ZeroPrice();

    event RoundStarted(bytes32 indexed assetId, uint256 indexed roundId, uint64 sealEnd, uint64 revealEnd);
    event SealedReportSubmitted(bytes32 indexed assetId, uint256 indexed roundId, address indexed scout, bytes32 commitment);
    event ReportRevealed(bytes32 indexed assetId, uint256 indexed roundId, address indexed scout, uint256 price);
    event PricePosted(bytes32 indexed assetId, uint256 indexed roundId, uint256 medianPrice, address indexed poster);
    event MedianCorrected(bytes32 indexed assetId, uint256 indexed roundId, uint256 wrongPrice, uint256 truePrice, address indexed watchtower, uint256 slashed);
    event RoundFinalized(bytes32 indexed assetId, uint256 indexed roundId, uint256 finalPrice);
    event ForgedPostRejected(bytes32 indexed assetId, uint256 indexed roundId, address indexed attacker, address claimedSigner, uint256 totalRejected);

    constructor(address _pqcVerifyPrecompile, address _scoutRegistry) Ownable(msg.sender) {
        pqcVerifyPrecompile = IQorePQCVerify(_pqcVerifyPrecompile);
        scoutRegistry = ScoutRegistry(_scoutRegistry);

        supportedAssets[ASSET_FETH] = true;
        supportedAssets[ASSET_FBTC] = true;
        supportedAssets[ASSET_FUSD] = true;
    }

    function setTimings(
        uint64 _sealDuration,
        uint64 _revealDuration,
        uint64 _challengeDuration,
        uint256 _freshnessWindow
    ) external onlyOwner {
        sealDuration = _sealDuration;
        revealDuration = _revealDuration;
        challengeDuration = _challengeDuration;
        freshnessWindow = _freshnessWindow;
    }

    function setMinReports(uint256 _minReports) external onlyOwner {
        require(_minReports >= 1, "Min 1");
        minReportsForMedian = _minReports;
    }

    function startRound(
        bytes32 assetId,
        bytes calldata mlKemRoundPubKey
    ) external payable returns (uint256 roundId) {
        if (!supportedAssets[assetId]) revert UnsupportedAsset(assetId);

        roundId = ++currentRoundId[assetId];
        uint64 sealEnd = uint64(block.timestamp) + sealDuration;
        uint64 revealEnd = sealEnd + revealDuration;

        rounds[assetId][roundId] = Round({
            roundId: roundId,
            assetId: assetId,
            state: RoundState.OPEN,
            sealEnd: sealEnd,
            revealEnd: revealEnd,
            challengeEnd: 0,
            mlKemRoundPubKey: mlKemRoundPubKey,
            postedMedian: 0,
            poster: address(0),
            pqVerified: false,
            challenged: false,
            rewardPool: msg.value
        });

        emit RoundStarted(assetId, roundId, sealEnd, revealEnd);
    }

    /**
     * @notice Registered Scout submits an ML-KEM-1024 sealed price payload and commitment.
     */
    function submitSealedReport(
        bytes32 assetId,
        uint256 roundId,
        bytes calldata mlKemCiphertext,
        bytes32 commitment
    ) external {
        if (!scoutRegistry.isActiveScout(msg.sender)) revert NotActiveScout(msg.sender);
        Round storage r = rounds[assetId][roundId];
        if (r.state != RoundState.OPEN) revert InvalidRoundState(r.state, RoundState.OPEN);
        if (block.timestamp > r.sealEnd) revert WindowClosed();

        Report storage rep = reports[assetId][roundId][msg.sender];
        if (rep.submitted) revert AlreadySubmitted();

        rep.commitment = commitment;
        rep.sealedPayload = mlKemCiphertext;
        rep.submitted = true;
        roundParticipants[assetId][roundId].push(msg.sender);

        emit SealedReportSubmitted(assetId, roundId, msg.sender, commitment);
    }

    /**
     * @notice Scout reveals their price and salt after the sealing phase closes.
     */
    function revealReport(
        bytes32 assetId,
        uint256 roundId,
        uint256 price,
        bytes32 salt
    ) external {
        if (price == 0) revert ZeroPrice();
        Round storage r = rounds[assetId][roundId];
        if (r.state != RoundState.OPEN) revert InvalidRoundState(r.state, RoundState.OPEN);
        if (block.timestamp <= r.sealEnd) revert WindowStillOpen();
        if (block.timestamp > r.revealEnd) revert WindowClosed();

        Report storage rep = reports[assetId][roundId][msg.sender];
        if (!rep.submitted) revert NotSubmitted();
        if (rep.revealed) revert AlreadyRevealed();

        bytes32 expected = keccak256(abi.encode(roundId, assetId, price, salt, msg.sender));
        if (expected != rep.commitment) revert CommitmentMismatch();

        rep.revealedPrice = price;
        rep.revealed = true;
        _revealedPrices[assetId][roundId].push(price);

        emit ReportRevealed(assetId, roundId, msg.sender, price);
    }

    /**
     * @notice Posts the median price for a round, gated by on-chain ML-DSA-87 verification
     *         via QoreChain's pqcVerify precompile (0x...0a01).
     */
    function postFinalPrice(
        bytes32 assetId,
        uint256 roundId,
        uint256 postedMedian,
        address signer,
        bytes calldata pqSignature
    ) external {
        Round storage r = rounds[assetId][roundId];
        if (r.state != RoundState.OPEN) revert InvalidRoundState(r.state, RoundState.OPEN);
        if (block.timestamp <= r.revealEnd) revert WindowStillOpen();
        if (postedMedian == 0) revert ZeroPrice();
        if (!scoutRegistry.isActiveScout(signer)) revert NotActiveScout(signer);

        uint256 count = _revealedPrices[assetId][roundId].length;
        if (count < minReportsForMedian) revert InsufficientReports(count, minReportsForMedian);

        bytes memory message = abi.encodePacked(assetId, roundId, postedMedian);
        bool valid = pqcVerifyPrecompile.pqcVerify(signer, message, pqSignature);
        if (!valid) revert PQCSignatureInvalid(signer);

        r.postedMedian = postedMedian;
        r.poster = signer;
        r.pqVerified = true;
        r.state = RoundState.CHALLENGE;
        r.challengeEnd = uint64(block.timestamp) + challengeDuration;

        emit PricePosted(assetId, roundId, postedMedian, signer);
    }

    /**
     * @notice Q-Day Drill helper: tests an incoming classical/forged signature against pqcVerify
     *         and records the rejected attack on-chain without altering any price state.
     */
    function attemptAttackAndRecord(
        bytes32 assetId,
        uint256 roundId,
        uint256 fakePrice,
        address claimedSigner,
        bytes calldata forgedSignature
    ) external returns (bool accepted) {
        bytes memory message = abi.encodePacked(assetId, roundId, fakePrice);
        bool valid = pqcVerifyPrecompile.pqcVerify(claimedSigner, message, forgedSignature);
        if (!valid) {
            forgedPostsRejected += 1;
            emit ForgedPostRejected(assetId, roundId, msg.sender, claimedSigner, forgedPostsRejected);
            return false;
        }
        return true;
    }

    /**
     * @notice Permissionless Watchtower fraud proof: recomputes the true median from
     *         revealed on-chain reports. If postedMedian is wrong, corrects it and slashes poster.
     */
    function challengeMedian(bytes32 assetId, uint256 roundId) external nonReentrant {
        Round storage r = rounds[assetId][roundId];
        if (r.state != RoundState.CHALLENGE) revert InvalidRoundState(r.state, RoundState.CHALLENGE);
        if (block.timestamp > r.challengeEnd) revert WindowClosed();

        uint256 trueMedian = computeMedian(assetId, roundId);
        if (trueMedian == r.postedMedian) revert ChallengeInvalidMedianCorrect();

        uint256 wrongPrice = r.postedMedian;
        r.postedMedian = trueMedian;
        r.challenged = true;

        uint256 slashed = scoutRegistry.slashScout(
            r.poster,
            slashAmount,
            msg.sender,
            "Incorrect median posted"
        );

        challengesWon += 1;
        totalBondSlashed += slashed;

        emit MedianCorrected(assetId, roundId, wrongPrice, trueMedian, msg.sender, slashed);
    }

    /**
     * @notice Finalizes a round after the challenge window closes and distributes rewards.
     */
    function finalizeRound(bytes32 assetId, uint256 roundId) external nonReentrant {
        Round storage r = rounds[assetId][roundId];
        if (r.state != RoundState.CHALLENGE) revert InvalidRoundState(r.state, RoundState.CHALLENGE);
        if (block.timestamp <= r.challengeEnd) revert WindowStillOpen();

        r.state = RoundState.FINALIZED;
        latestPrices[assetId] = VerifiedPrice({
            price: r.postedMedian,
            updatedAt: block.timestamp,
            roundId: roundId,
            pqVerified: r.pqVerified
        });

        // Distribute reward pool equally among Scouts who revealed
        if (r.rewardPool > 0) {
            address[] memory participants = roundParticipants[assetId][roundId];
            uint256 revealedCount = 0;
            for (uint256 i = 0; i < participants.length; i++) {
                if (reports[assetId][roundId][participants[i]].revealed) {
                    revealedCount++;
                }
            }
            if (revealedCount > 0) {
                uint256 share = r.rewardPool / revealedCount;
                for (uint256 i = 0; i < participants.length; i++) {
                    if (reports[assetId][roundId][participants[i]].revealed) {
                        scoutRegistry.creditReward{value: share}(participants[i]);
                    }
                }
            }
        }

        emit RoundFinalized(assetId, roundId, r.postedMedian);
    }

    /**
     * @notice Returns the latest PQ-verified and fresh price for ScoutLend or external dApps.
     */
    function getVerifiedPrice(bytes32 assetId) external view returns (uint256 price, uint256 updatedAt) {
        VerifiedPrice memory vp = latestPrices[assetId];
        if (!vp.pqVerified || vp.price == 0) revert PriceNotVerified(assetId);
        if (block.timestamp - vp.updatedAt > freshnessWindow) {
            revert PriceStale(assetId, vp.updatedAt, block.timestamp);
        }
        return (vp.price, vp.updatedAt);
    }

    function computeMedian(bytes32 assetId, uint256 roundId) public view returns (uint256) {
        uint256[] memory prices = _revealedPrices[assetId][roundId];
        uint256 len = prices.length;
        require(len > 0, "No revealed prices");

        // Insertion sort (len <= 7 Scouts)
        for (uint256 i = 1; i < len; i++) {
            uint256 key = prices[i];
            uint256 j = i;
            while (j > 0 && prices[j - 1] > key) {
                prices[j] = prices[j - 1];
                j--;
            }
            prices[j] = key;
        }

        if (len % 2 == 1) {
            return prices[len / 2];
        } else {
            return (prices[len / 2 - 1] + prices[len / 2]) / 2;
        }
    }

    function getRevealedPrices(bytes32 assetId, uint256 roundId) external view returns (uint256[] memory) {
        return _revealedPrices[assetId][roundId];
    }
}
