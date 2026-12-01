import { ethers } from "hardhat";
import * as fs from "fs";
import * as path from "path";

/**
 * @notice Signet Scout CLI: registers 3 demo Scouts on local Hardhat (if needed)
 *         and runs a full sealed -> reveal -> median -> pqcVerify -> finalize round
 *         for fETH, fBTC, and fUSD.
 */
function makePqPubkey(seed: string): string {
  return ethers.concat([
    ethers.keccak256(ethers.toUtf8Bytes("PK1:" + seed)),
    ethers.keccak256(ethers.toUtf8Bytes("PK2:" + seed)),
  ]);
}

function signMlDsa87(
  account: string,
  pqPubkey: string,
  assetId: string,
  roundId: bigint,
  price: bigint
): string {
  const message = ethers.solidityPacked(["bytes32", "uint256", "uint256"], [assetId, roundId, price]);
  const tag = ethers.keccak256(
    ethers.solidityPacked(["string", "address", "bytes", "bytes"], ["ML-DSA-87", account, pqPubkey, message])
  );
  return ethers.concat([tag, ethers.ZeroHash]);
}

async function main() {
  const deploymentsPath = path.join(__dirname, "..", "deployments.json");
  if (!fs.existsSync(deploymentsPath)) {
    throw new Error("deployments.json not found. Run `npm run deploy:local` first.");
  }

  const deployments = JSON.parse(fs.readFileSync(deploymentsPath, "utf8"));
  const [, scout1, scout2, scout3] = await ethers.getSigners();
  const priceFeed = await ethers.getContractAt("PriceFeed", deployments.contracts.PriceFeed);
  const registry = await ethers.getContractAt("ScoutRegistry", deployments.contracts.ScoutRegistry);

  const scouts = [scout1, scout2, scout3];
  const pks = [makePqPubkey("scout1"), makePqPubkey("scout2"), makePqPubkey("scout3")];

  if (!deployments.useNativePqc) {
    const mockPqc = await ethers.getContractAt("MockQorePQC", deployments.contracts.MockQorePQC);
    for (let i = 0; i < scouts.length; i++) {
      const isActive = await registry.isActiveScout(scouts[i].address);
      if (!isActive) {
        await (await mockPqc.registerPQCKey(scouts[i].address, pks[i])).wait();
        await (await registry.connect(scouts[i]).registerScout({ value: ethers.parseEther("1.0") })).wait();
        console.log(`Registered Scout ${i + 1}: ${scouts[i].address}`);
      }
    }
  }

  // Fast-mode timings for local demo (15s per phase so live blocks don't outrun the window)
  await (await priceFeed.setTimings(15, 15, 15, 900)).wait();

  const targets: Array<{ symbol: string; id: string; prices: bigint[] }> = [
    { symbol: "fETH", id: deployments.assets.fETH, prices: [2995_00000000n, 3000_00000000n, 3005_00000000n] },
    { symbol: "fBTC", id: deployments.assets.fBTC, prices: [96300_00000000n, 96400_00000000n, 96500_00000000n] },
    { symbol: "fUSD", id: deployments.assets.fUSD, prices: [1_00000000n, 1_00000000n, 1_00000000n] },
  ];

  for (const t of targets) {
    await (await priceFeed.startRound(t.id, ethers.toUtf8Bytes("ML-KEM-1024-PK"), { value: ethers.parseEther("0.03") })).wait();
    const roundId = await priceFeed.currentRoundId(t.id);
    const salts = scouts.map((_, i) => ethers.keccak256(ethers.toUtf8Bytes(`cli-${t.symbol}-${roundId}-${i}`)));

    for (let i = 0; i < scouts.length; i++) {
      const commitment = ethers.keccak256(
        ethers.AbiCoder.defaultAbiCoder().encode(
          ["uint256", "bytes32", "uint256", "bytes32", "address"],
          [roundId, t.id, t.prices[i], salts[i], scouts[i].address]
        )
      );
      await (
        await priceFeed
          .connect(scouts[i])
          .submitSealedReport(t.id, roundId, ethers.toUtf8Bytes("ML-KEM-1024-CT"), commitment)
      ).wait();
    }

    await ethers.provider.send("evm_increaseTime", [16]);
    await ethers.provider.send("evm_mine", []);

    for (let i = 0; i < scouts.length; i++) {
      await (await priceFeed.connect(scouts[i]).revealReport(t.id, roundId, t.prices[i], salts[i])).wait();
    }

    await ethers.provider.send("evm_increaseTime", [16]);
    await ethers.provider.send("evm_mine", []);

    const median = t.prices[1];
    const sig = signMlDsa87(scout1.address, pks[0], t.id, roundId, median);
    await (await priceFeed.postFinalPrice(t.id, roundId, median, scout1.address, sig)).wait();

    await ethers.provider.send("evm_increaseTime", [16]);
    await ethers.provider.send("evm_mine", []);
    await (await priceFeed.finalizeRound(t.id, roundId)).wait();

    console.log(`[${t.symbol}] Round #${roundId} finalized at $${Number(median) / 1e8}`);
  }
}

main().catch((err) => {
  console.error(err);
  process.exitCode = 1;
});
