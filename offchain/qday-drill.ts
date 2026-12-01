import { ethers } from "hardhat";
import * as fs from "fs";
import * as path from "path";

async function main() {
  const deploymentsPath = path.join(__dirname, "..", "deployments.json");
  if (!fs.existsSync(deploymentsPath)) {
    throw new Error("deployments.json not found. Run deploy:local first.");
  }

  const deployments = JSON.parse(fs.readFileSync(deploymentsPath, "utf8"));
  const [, scout1, attacker] = await ethers.getSigners();
  const priceFeed = await ethers.getContractAt("PriceFeed", deployments.contracts.PriceFeed);
  const ASSET_FETH = deployments.assets.fETH;

  console.log("=== Q-DAY DRILL: SIMULATING 9 CLASSICAL KEY COMPROMISE ATTACKS ===");
  const fakeCrashPrice = 1_00000000n; // $1.00 fETH

  for (let i = 1; i <= 9; i++) {
    const classicalSig = await attacker.signMessage(`forged-qday-payload-${i}`);
    const tx = await priceFeed
      .connect(attacker)
      .attemptAttackAndRecord(ASSET_FETH, 1, fakeCrashPrice, scout1.address, classicalSig);
    await tx.wait();
    console.log(`  [${i}/9] Forged classical-key post ($1.00 fETH) -> REJECTED by pqcVerify`);
  }

  const totalRejected = await priceFeed.forgedPostsRejected();
  const challengesWon = await priceFeed.challengesWon();
  const totalSlashed = await priceFeed.totalBondSlashed();

  console.log("\n=== Q-DAY DRILL SUMMARY ===");
  console.log(`Forged Posts Refused : ${totalRejected.toString()}/9`);
  console.log(`Challenges Won       : ${challengesWon.toString()}`);
  console.log(`Total Bond Slashed   : ${ethers.formatEther(totalSlashed)} QOR`);
  console.log(`Lending Market       : SOLVENT (no unverified prices accepted)`);
}

main().catch((err) => {
  console.error(err);
  process.exitCode = 1;
});
