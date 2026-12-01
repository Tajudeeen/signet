// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import "@openzeppelin/contracts/token/ERC20/extensions/IERC20Metadata.sol";
import "@openzeppelin/contracts/token/ERC20/utils/SafeERC20.sol";
import "@openzeppelin/contracts/utils/ReentrancyGuard.sol";
import "@openzeppelin/contracts/access/Ownable.sol";
import "./PriceFeed.sol";

/**
 * @title ScoutLend
 * @notice Minimal over-collateralized lending market for fETH, fBTC, and fUSD.
 *         Hard-requires PriceFeed.getVerifiedPrice() (ML-DSA-87 verified & fresh)
 *         for all borrowing, collateral withdrawals, health factors, and liquidations.
 */
contract ScoutLend is Ownable, ReentrancyGuard {
    using SafeERC20 for IERC20;

    uint256 public constant BPS_DENOMINATOR = 10_000;
    uint256 public constant LTV_BPS = 7_500;                // 75% max borrow
    uint256 public constant LIQUIDATION_THRESHOLD_BPS = 8_000; // 80% liquidation threshold
    uint256 public constant LIQUIDATION_BONUS_BPS = 500;    // 5% liquidator bonus
    uint256 public constant PRICE_DECIMALS = 1e8;

    PriceFeed public immutable priceFeed;
    IERC20 public immutable fUSD;
    bytes32 public constant ASSET_FUSD = keccak256("fUSD");

    struct CollateralConfig {
        IERC20 token;
        uint8 decimals;
        bool enabled;
    }

    mapping(bytes32 => CollateralConfig) public collateralAssets;
    bytes32[] public collateralAssetIds;

    // user => assetId => collateral amount
    mapping(address => mapping(bytes32 => uint256)) public collateralBalances;
    // user => fUSD debt
    mapping(address => uint256) public debtBalances;
    uint256 public totalDebt;
    uint256 public totalLiquiditySupplied;

    error AssetNotSupported(bytes32 assetId);
    error ZeroAmount();
    error InsufficientLiquidity();
    error HealthFactorTooLow(uint256 healthFactorBps);
    error PositionHealthy(uint256 healthFactorBps);
    error InsufficientCollateral();
    error RepayExceedsDebt();

    event CollateralDeposited(address indexed user, bytes32 indexed assetId, uint256 amount);
    event CollateralWithdrawn(address indexed user, bytes32 indexed assetId, uint256 amount);
    event Borrowed(address indexed user, uint256 amount, uint256 fEthOrBtcPriceCheck);
    event Repaid(address indexed user, uint256 amount);
    event Liquidated(
        address indexed borrower,
        address indexed liquidator,
        bytes32 indexed collateralAssetId,
        uint256 debtRepaid,
        uint256 collateralSeized
    );
    event LiquiditySupplied(address indexed supplier, uint256 amount);

    constructor(
        address _priceFeed,
        address _fETH,
        address _fBTC,
        address _fUSD
    ) Ownable(msg.sender) {
        priceFeed = PriceFeed(_priceFeed);
        fUSD = IERC20(_fUSD);

        _addCollateralAsset(keccak256("fETH"), _fETH);
        _addCollateralAsset(keccak256("fBTC"), _fBTC);
    }

    function _addCollateralAsset(bytes32 assetId, address tokenAddr) internal {
        uint8 dec = IERC20Metadata(tokenAddr).decimals();
        collateralAssets[assetId] = CollateralConfig({
            token: IERC20(tokenAddr),
            decimals: dec,
            enabled: true
        });
        collateralAssetIds.push(assetId);
    }

    function supplyLiquidity(uint256 amount) external nonReentrant {
        if (amount == 0) revert ZeroAmount();
        fUSD.safeTransferFrom(msg.sender, address(this), amount);
        totalLiquiditySupplied += amount;
        emit LiquiditySupplied(msg.sender, amount);
    }

    function depositCollateral(bytes32 assetId, uint256 amount) external nonReentrant {
        if (amount == 0) revert ZeroAmount();
        CollateralConfig memory cfg = collateralAssets[assetId];
        if (!cfg.enabled) revert AssetNotSupported(assetId);

        cfg.token.safeTransferFrom(msg.sender, address(this), amount);
        collateralBalances[msg.sender][assetId] += amount;

        emit CollateralDeposited(msg.sender, assetId, amount);
    }

    function withdrawCollateral(bytes32 assetId, uint256 amount) external nonReentrant {
        if (amount == 0) revert ZeroAmount();
        CollateralConfig memory cfg = collateralAssets[assetId];
        if (!cfg.enabled) revert AssetNotSupported(assetId);
        if (collateralBalances[msg.sender][assetId] < amount) revert InsufficientCollateral();

        collateralBalances[msg.sender][assetId] -= amount;

        if (debtBalances[msg.sender] > 0) {
            uint256 hf = getHealthFactorBps(msg.sender);
            if (hf < BPS_DENOMINATOR) revert HealthFactorTooLow(hf);
        }

        cfg.token.safeTransfer(msg.sender, amount);
        emit CollateralWithdrawn(msg.sender, assetId, amount);
    }

    function borrow(uint256 amount) external nonReentrant {
        if (amount == 0) revert ZeroAmount();
        if (fUSD.balanceOf(address(this)) < amount) revert InsufficientLiquidity();

        // Enforce fresh PQ-verified fUSD price
        (uint256 fusdPrice, ) = priceFeed.getVerifiedPrice(ASSET_FUSD);

        debtBalances[msg.sender] += amount;
        totalDebt += amount;

        uint256 maxBorrowUsd18 = _getMaxBorrowUsd18(msg.sender);
        uint256 debtUsd18 = (debtBalances[msg.sender] * fusdPrice) / PRICE_DECIMALS;

        if (debtUsd18 > maxBorrowUsd18) {
            uint256 hf = getHealthFactorBps(msg.sender);
            revert HealthFactorTooLow(hf);
        }

        fUSD.safeTransfer(msg.sender, amount);
        emit Borrowed(msg.sender, amount, fusdPrice);
    }

    function repay(uint256 amount) external nonReentrant {
        if (amount == 0) revert ZeroAmount();
        uint256 debt = debtBalances[msg.sender];
        if (amount > debt) revert RepayExceedsDebt();

        fUSD.safeTransferFrom(msg.sender, address(this), amount);
        debtBalances[msg.sender] -= amount;
        totalDebt -= amount;

        emit Repaid(msg.sender, amount);
    }

    function liquidate(
        address borrower,
        bytes32 collateralAssetId,
        uint256 repayAmount
    ) external nonReentrant {
        if (repayAmount == 0) revert ZeroAmount();
        CollateralConfig memory cfg = collateralAssets[collateralAssetId];
        if (!cfg.enabled) revert AssetNotSupported(collateralAssetId);

        uint256 hf = getHealthFactorBps(borrower);
        if (hf >= BPS_DENOMINATOR) revert PositionHealthy(hf);

        uint256 debt = debtBalances[borrower];
        uint256 actualRepay = repayAmount > debt ? debt : repayAmount;

        (uint256 fusdPrice, ) = priceFeed.getVerifiedPrice(ASSET_FUSD);
        (uint256 colPrice, ) = priceFeed.getVerifiedPrice(collateralAssetId);

        // repayUsd18 = actualRepay * fusdPrice / 1e8 (since fUSD has 18 decimals)
        uint256 repayUsd18 = (actualRepay * fusdPrice) / PRICE_DECIMALS;
        uint256 seizeUsd18 = (repayUsd18 * (BPS_DENOMINATOR + LIQUIDATION_BONUS_BPS)) / BPS_DENOMINATOR;

        // convert seizeUsd18 to collateral token decimals
        uint256 seizeAmount = (seizeUsd18 * PRICE_DECIMALS * (10 ** cfg.decimals)) / (colPrice * 1e18);
        uint256 userCol = collateralBalances[borrower][collateralAssetId];
        if (seizeAmount > userCol) {
            seizeAmount = userCol;
        }

        fUSD.safeTransferFrom(msg.sender, address(this), actualRepay);
        debtBalances[borrower] -= actualRepay;
        totalDebt -= actualRepay;
        collateralBalances[borrower][collateralAssetId] -= seizeAmount;
        cfg.token.safeTransfer(msg.sender, seizeAmount);

        emit Liquidated(borrower, msg.sender, collateralAssetId, actualRepay, seizeAmount);
    }

    function getCollateralValueUsd18(address user) public view returns (uint256 totalUsd18) {
        for (uint256 i = 0; i < collateralAssetIds.length; i++) {
            bytes32 assetId = collateralAssetIds[i];
            uint256 bal = collateralBalances[user][assetId];
            if (bal > 0) {
                CollateralConfig memory cfg = collateralAssets[assetId];
                (uint256 price, ) = priceFeed.getVerifiedPrice(assetId);
                totalUsd18 += (bal * price * 1e18) / ((10 ** cfg.decimals) * PRICE_DECIMALS);
            }
        }
    }

    function _getMaxBorrowUsd18(address user) internal view returns (uint256) {
        return (getCollateralValueUsd18(user) * LTV_BPS) / BPS_DENOMINATOR;
    }

    /**
     * @notice Returns health factor in BPS (10_000 = 1.00). Below 10_000 is liquidatable.
     */
    function getHealthFactorBps(address user) public view returns (uint256) {
        uint256 debt = debtBalances[user];
        if (debt == 0) return type(uint256).max;

        (uint256 fusdPrice, ) = priceFeed.getVerifiedPrice(ASSET_FUSD);
        uint256 debtUsd18 = (debt * fusdPrice) / PRICE_DECIMALS;
        uint256 colUsd18 = getCollateralValueUsd18(user);
        uint256 liquidationCapacity = (colUsd18 * LIQUIDATION_THRESHOLD_BPS) / BPS_DENOMINATOR;

        return (liquidationCapacity * BPS_DENOMINATOR) / debtUsd18;
    }
}
