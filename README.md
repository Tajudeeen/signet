# Signet

**Post-Quantum Sealed Price Oracle & PQC-Gated Lending Market (`ScoutLend`) on QoreChain**

> Classical key compromise cannot forge prices or drain the market.

## Architecture

```
  Scouts (3-7) ──[ML-KEM-1024 Sealed Report]──▶ PriceFeed (EVM)
       │                                              │
       │  ML-DSA-87 Key Binding                       │ pqcVerify (0x...0a01)
       ▼                                              ▼
  ScoutRegistry ◀────[Slash on Fraud]────── Watchtower (Permissionless)
                                                      │
                                                      ▼
                                            ScoutLend (fETH/fBTC/fUSD)
                                      [Only accepts PQ-verified fresh prices]
```

## Core Contracts

| Contract | Purpose |
| --- | --- |
| `ScoutRegistry.sol` | Registers Scouts with on-chain `pqcKeyStatus` (`0x...0a02`) ML-DSA-87 verification, manages bonds, slashing, and fee rewards. |
| `PriceFeed.sol` | Runs ML-KEM-1024 commit-reveal rounds for `fETH`, `fBTC`, `fUSD`, verifies final medians via `pqcVerify` (`0x...0a01`), enforces challenge windows, and records Q-Day Drill metrics. |
| `ScoutLend.sol` | Over-collateralized lending market (75% LTV, 80% liquidation threshold) that hard-requires `PriceFeed.getVerifiedPrice()`. |
| `MockQorePQC.sol` | Local Hardhat simulator for `pqcVerify` & `pqcKeyStatus` when running off-chain/local tests. |

## Threat Model & Q-Day Drill

1. **Classical Key Compromise**: Even if an attacker steals a Scout's `secp256k1` private key, `PriceFeed.postFinalPrice()` requires a valid ML-DSA-87 signature verified by QoreChain's `pqcVerify` precompile (`0x0000000000000000000000000000000000000a01`).
2. **Front-Running / Copycatting**: Reports are sealed with ML-KEM-1024 (`QoreSeal` pattern) and committed on-chain before reveal.
3. **Dishonest Median**: Any Watchtower can call `challengeMedian(assetId, roundId)` during the challenge window. The contract deterministically recomputes the true median from revealed reports, auto-corrects the price, and slashes the dishonest poster's bond.
4. **Lending Solvency**: `ScoutLend` refuses stale or unverified prices, preventing $1 crash liquidations.

## Quickstart

### 1. Compile & Run Tests (Local Hardhat)

```bash
npm install --legacy-peer-deps
npx hardhat compile
npx hardhat test
```

### 2. Deploy to QoreChain Diana Testnet (`chainId: 9800`)

```bash
cp .env.example .env
# Set DEPLOYER_PRIVATE_KEY and USE_NATIVE_PQC_PRECOMPILES=true
npx hardhat run scripts/deploy.ts --network diana
```

### 3. Run Watchtower & Q-Day Drill

```bash
npx hardhat run offchain/watchtower.ts --network localhost
npx hardhat run offchain/qday-drill.ts --network localhost
```

### 4. Launch Frontend Dashboard

```bash
cd frontend
npm install
npm run dev
```

## License

MIT

# signet
