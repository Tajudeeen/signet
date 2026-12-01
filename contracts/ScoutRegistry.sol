// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import "@openzeppelin/contracts/access/Ownable.sol";
import "@openzeppelin/contracts/utils/ReentrancyGuard.sol";
import "./interfaces/IQorePQC.sol";

/**
 * @title ScoutRegistry
 * @notice Manages oracle Scouts, their ML-DSA-87 post-quantum key bindings,
 *         staked bonds, slashing, and fee rewards.
 */
contract ScoutRegistry is Ownable, ReentrancyGuard {
    uint8 public constant ML_DSA_87_ALG_ID = 1;
    uint256 public constant MAX_ACTIVE_SCOUTS = 7;

    IQorePQCKeyStatus public immutable pqcKeyStatusPrecompile;
    uint256 public minBond;
    address public priceFeed;

    struct ScoutInfo {
        bool active;
        uint256 bond;
        uint256 rewards;
        bytes32 pqPubkeyHash;
        uint256 registeredAt;
        uint256 slashCount;
    }

    mapping(address => ScoutInfo) public scouts;
    address[] public activeScoutList;

    error InsufficientBond(uint256 sent, uint256 required);
    error PQCKeyNotRegistered(address account);
    error InvalidPQCAlgorithm(uint8 algorithmId);
    error AlreadyRegistered();
    error NotRegistered();
    error MaxScoutsReached();
    error OnlyPriceFeed();
    error ZeroAddress();
    error NothingToWithdraw();

    event ScoutRegistered(address indexed scout, uint256 bond, bytes32 pqPubkeyHash);
    event ScoutDeregistered(address indexed scout, uint256 returnedBond);
    event ScoutSlashed(address indexed scout, uint256 amount, address indexed recipient, string reason);
    event RewardCredited(address indexed scout, uint256 amount);
    event RewardWithdrawn(address indexed scout, uint256 amount);
    event PriceFeedUpdated(address indexed newPriceFeed);

    modifier onlyPriceFeed() {
        if (msg.sender != priceFeed) revert OnlyPriceFeed();
        _;
    }

    constructor(address _pqcKeyStatusPrecompile, uint256 _minBond) Ownable(msg.sender) {
        if (_pqcKeyStatusPrecompile == address(0)) revert ZeroAddress();
        pqcKeyStatusPrecompile = IQorePQCKeyStatus(_pqcKeyStatusPrecompile);
        minBond = _minBond;
    }

    function setPriceFeed(address _priceFeed) external onlyOwner {
        if (_priceFeed == address(0)) revert ZeroAddress();
        priceFeed = _priceFeed;
        emit PriceFeedUpdated(_priceFeed);
    }

    /**
     * @notice Register as an oracle Scout. Caller must have an active ML-DSA-87 key
     *         registered in QoreChain's pqcKeyStatus precompile and stake >= minBond.
     */
    function registerScout() external payable nonReentrant {
        if (scouts[msg.sender].active) revert AlreadyRegistered();
        if (activeScoutList.length >= MAX_ACTIVE_SCOUTS) revert MaxScoutsReached();
        if (msg.value < minBond) revert InsufficientBond(msg.value, minBond);

        (bool registered, uint8 algorithmId, bytes memory pubkey) =
            pqcKeyStatusPrecompile.pqcKeyStatus(msg.sender);

        if (!registered || pubkey.length == 0) revert PQCKeyNotRegistered(msg.sender);
        if (algorithmId != ML_DSA_87_ALG_ID) revert InvalidPQCAlgorithm(algorithmId);

        bytes32 pubkeyHash = keccak256(pubkey);
        scouts[msg.sender] = ScoutInfo({
            active: true,
            bond: msg.value,
            rewards: scouts[msg.sender].rewards,
            pqPubkeyHash: pubkeyHash,
            registeredAt: block.timestamp,
            slashCount: scouts[msg.sender].slashCount
        });
        activeScoutList.push(msg.sender);

        emit ScoutRegistered(msg.sender, msg.value, pubkeyHash);
    }

    /**
     * @notice Top up bond if partially slashed or to increase stake.
     */
    function addBond() external payable nonReentrant {
        if (!scouts[msg.sender].active) revert NotRegistered();
        scouts[msg.sender].bond += msg.value;
    }

    /**
     * @notice Deregister and reclaim remaining bond.
     */
    function deregisterScout() external nonReentrant {
        ScoutInfo storage info = scouts[msg.sender];
        if (!info.active) revert NotRegistered();

        uint256 bondToReturn = info.bond;
        info.active = false;
        info.bond = 0;

        for (uint256 i = 0; i < activeScoutList.length; i++) {
            if (activeScoutList[i] == msg.sender) {
                activeScoutList[i] = activeScoutList[activeScoutList.length - 1];
                activeScoutList.pop();
                break;
            }
        }

        if (bondToReturn > 0) {
            (bool ok, ) = payable(msg.sender).call{value: bondToReturn}("");
            require(ok, "Transfer failed");
        }

        emit ScoutDeregistered(msg.sender, bondToReturn);
    }

    /**
     * @notice Slash a dishonest Scout's bond and send reward to the watchtower/recipient.
     */
    function slashScout(
        address scout,
        uint256 amount,
        address recipient,
        string calldata reason
    ) external onlyPriceFeed nonReentrant returns (uint256 slashedAmount) {
        ScoutInfo storage info = scouts[scout];
        slashedAmount = amount > info.bond ? info.bond : amount;
        if (slashedAmount == 0) return 0;

        info.bond -= slashedAmount;
        info.slashCount += 1;

        if (info.bond < minBond && info.active) {
            info.active = false;
            for (uint256 i = 0; i < activeScoutList.length; i++) {
                if (activeScoutList[i] == scout) {
                    activeScoutList[i] = activeScoutList[activeScoutList.length - 1];
                    activeScoutList.pop();
                    break;
                }
            }
        }

        if (recipient != address(0)) {
            (bool ok, ) = payable(recipient).call{value: slashedAmount}("");
            require(ok, "Slash transfer failed");
        }

        emit ScoutSlashed(scout, slashedAmount, recipient, reason);
    }

    /**
     * @notice Credit fee rewards to a Scout for participating in a valid round.
     */
    function creditReward(address scout) external payable onlyPriceFeed {
        if (msg.value == 0) return;
        scouts[scout].rewards += msg.value;
        emit RewardCredited(scout, msg.value);
    }

    function withdrawRewards() external nonReentrant {
        uint256 amount = scouts[msg.sender].rewards;
        if (amount == 0) revert NothingToWithdraw();
        scouts[msg.sender].rewards = 0;
        (bool ok, ) = payable(msg.sender).call{value: amount}("");
        require(ok, "Reward transfer failed");
        emit RewardWithdrawn(msg.sender, amount);
    }

    function isActiveScout(address scout) external view returns (bool) {
        return scouts[scout].active && scouts[scout].bond >= minBond;
    }

    function getActiveScouts() external view returns (address[] memory) {
        return activeScoutList;
    }

    function getActiveScoutCount() external view returns (uint256) {
        return activeScoutList.length;
    }
}
