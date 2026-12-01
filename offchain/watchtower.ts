import { ethers } from "hardhat";
import * as fs from "fs";
import * as path from "path";

const ASSETS = [
  { symbol: "fETH", id: ethers.keccak256(ethers.toUtf8Bytes("fETH")) },
  { symbol: "fBTC", id: ethers.keccak256(ethers.toUtf8Bytes("fBTC")) },
  { symbol: "fUSD", id: ethers.keccak256(ethers.toUtf8Bytes("fUSD")) },
];

async function main() {
  const deploymentsPath = path.join(__dirname, "..", "deployments.json");
  if (!fs.existsSync(deploymentsPath)) {
    throw new Error("deployments.json not found. Run deploy script first.");
  }

  const deployments = JSON.parse(fs.readFileSync(deploymentsPath, "utf8"));
  const [watchtower] = await ethers.getSigners();
  const priceFeed = await ethers.getContractAt("PriceFeed", deployments.contracts.PriceFeed);

  console.log(`Watchtower active: ${watchtower.address}`);
  console.log(`Monitoring PriceFeed: ${deployments.contracts.PriceFeed}`);

  for (const asset of ASSETS) {
    const roundId = await priceFeed.currentRoundId(asset.id);
    if (roundId === 0n) {
      console.log(`[${asset.symbol}] No rounds yet.`);
      continue;
    }

    const round = await priceFeed.rounds(asset.id, roundId);
    // RoundState.CHALLENGE == 2
    if (Number(round.state) === 2) {
      const trueMedian = await priceFeed.computeMedian(asset.id, roundId);
      if (trueMedian !== round.postedMedian) {
        console.log(
          `[${asset.symbol} #${roundId}] FRAUD DETECTED! Posted=${round.postedMedian} True=${trueMedian}`
        );
        const tx = await priceFeed.connect(watchtower).challengeMedian(asset.id, roundId);
        await tx.wait();
        console.log(`[${asset.symbol} #${roundId}] Median corrected & poster slashed!`);
      } else {
        console.log(`[${asset.symbol} #${roundId}] Challenge window OK (median=${trueMedian}).`);
      }
    } else {
      console.log(`[${asset.symbol} #${roundId}] State=${round.state}`);
    }
  }
}

main().catch((err) => {
  console.error(err);
  process.exitCode = 1;
});
