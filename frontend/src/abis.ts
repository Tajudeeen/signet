export const PRICE_FEED_ABI = [
  "function currentRoundId(bytes32 assetId) view returns (uint256)",
  "function rounds(bytes32 assetId, uint256 roundId) view returns (uint256 roundId_, bytes32 assetId_, uint8 state, uint64 sealEnd, uint64 revealEnd, uint64 challengeEnd, bytes mlKemRoundPubKey, uint256 postedMedian, address poster, bool pqVerified, bool challenged, uint256 rewardPool)",
  "function latestPrices(bytes32 assetId) view returns (uint256 price, uint256 updatedAt, uint256 roundId, bool pqVerified)",
  "function getVerifiedPrice(bytes32 assetId) view returns (uint256 price, uint256 updatedAt)",
  "function forgedPostsRejected() view returns (uint256)",
  "function challengesWon() view returns (uint256)",
  "function totalBondSlashed() view returns (uint256)",
  "function attemptAttackAndRecord(bytes32 assetId, uint256 roundId, uint256 fakePrice, address claimedSigner, bytes forgedSignature) returns (bool)",
  "function challengeMedian(bytes32 assetId, uint256 roundId)",
  "function finalizeRound(bytes32 assetId, uint256 roundId)",
  "event ForgedPostRejected(bytes32 indexed assetId, uint256 indexed roundId, address indexed attacker, address claimedSigner, uint256 totalRejected)",
  "event MedianCorrected(bytes32 indexed assetId, uint256 indexed roundId, uint256 wrongPrice, uint256 truePrice, address indexed watchtower, uint256 slashed)"
] as const;

export const SCOUT_REGISTRY_ABI = [
  "function getActiveScouts() view returns (address[])",
  "function getActiveScoutCount() view returns (uint256)",
  "function scouts(address scout) view returns (bool active, uint256 bond, uint256 rewards, bytes32 pqPubkeyHash, uint256 registeredAt, uint256 slashCount)",
  "function registerScout() payable",
  "function withdrawRewards()"
] as const;

export const SCOUT_LEND_ABI = [
  "function collateralBalances(address user, bytes32 assetId) view returns (uint256)",
  "function debtBalances(address user) view returns (uint256)",
  "function getCollateralValueUsd18(address user) view returns (uint256)",
  "function getHealthFactorBps(address user) view returns (uint256)",
  "function depositCollateral(bytes32 assetId, uint256 amount)",
  "function withdrawCollateral(bytes32 assetId, uint256 amount)",
  "function borrow(uint256 amount)",
  "function repay(uint256 amount)"
] as const;

export const ERC20_ABI = [
  "function balanceOf(address owner) view returns (uint256)",
  "function approve(address spender, uint256 amount) returns (bool)",
  "function allowance(address owner, address spender) view returns (uint256)",
  "function faucet(uint256 amount)"
] as const;
