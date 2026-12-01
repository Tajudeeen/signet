import { ethers } from "hardhat";
import * as fs from "fs";
import * as path from "path";

const NATIVE_PQC_VERIFY = "0x0000000000000000000000000000000000000a01";
const NATIVE_PQC_KEY_STATUS = "0x0000000000000000000000000000000000000a02";

async function main() {
  const [deployer] = await ethers.getSigners();
  const network = await ethers.provider.getNetwork();
  const useNativePqc = process.env.USE_NATIVE_PQC_PRECOMPILES === "true";

  console.log(`Deploying SealedFeed + ScoutLend to chainId ${network.chainId}...`);
  console.log(`Deployer: ${deployer.address}`);

  let pqcVerifyAddr = NATIVE_PQC_VERIFY;
  let pqcKeyStatusAddr = NATIVE_PQC_KEY_STATUS;
  let mockPqcAddr = ethers.ZeroAddress;

  if (!useNativePqc) {
    const MockQorePQC = await ethers.getContractFactory("MockQorePQC");
    const mockPqc = await MockQorePQC.deploy();
    await mockPqc.waitForDeployment();
    mockPqcAddr = await mockPqc.getAddress();
    pqcVerifyAddr = mockPqcAddr;
    pqcKeyStatusAddr = mockPqcAddr;
    console.log(`MockQorePQC deployed: ${mockPqcAddr}`);
  } else {
    console.log(`Using native QoreChain precompiles: verify=${pqcVerifyAddr}, keyStatus=${pqcKeyStatusAddr}`);
  }

  const MockToken = await ethers.getContractFactory("MockToken");
  const fETH = await MockToken.deploy("Wrapped fETH", "fETH", 18);
  await fETH.waitForDeployment();
  const fBTC = await MockToken.deploy("Wrapped fBTC", "fBTC", 8);
  await fBTC.waitForDeployment();
  const fUSD = await MockToken.deploy("Qore fUSD", "fUSD", 18);
  await fUSD.waitForDeployment();

  const minBond = ethers.parseEther("1.0");
  const ScoutRegistry = await ethers.getContractFactory("ScoutRegistry");
  const registry = await ScoutRegistry.deploy(pqcKeyStatusAddr, minBond);
  await registry.waitForDeployment();

  const PriceFeed = await ethers.getContractFactory("PriceFeed");
  const priceFeed = await PriceFeed.deploy(pqcVerifyAddr, await registry.getAddress());
  await priceFeed.waitForDeployment();

  await (await registry.setPriceFeed(await priceFeed.getAddress())).wait();

  const ScoutLend = await ethers.getContractFactory("ScoutLend");
  const scoutLend = await ScoutLend.deploy(
    await priceFeed.getAddress(),
    await fETH.getAddress(),
    await fBTC.getAddress(),
    await fUSD.getAddress()
  );
  await scoutLend.waitForDeployment();

  // Seed initial fUSD liquidity into ScoutLend
  const seedAmount = ethers.parseEther("500000");
  await (await fUSD.mint(deployer.address, seedAmount)).wait();
  await (await fUSD.approve(await scoutLend.getAddress(), seedAmount)).wait();
  await (await scoutLend.supplyLiquidity(seedAmount)).wait();

  const deployments = {
    chainId: Number(network.chainId),
    useNativePqc,
    contracts: {
      MockQorePQC: mockPqcAddr,
      pqcVerify: pqcVerifyAddr,
      pqcKeyStatus: pqcKeyStatusAddr,
      ScoutRegistry: await registry.getAddress(),
      PriceFeed: await priceFeed.getAddress(),
      ScoutLend: await scoutLend.getAddress(),
      fETH: await fETH.getAddress(),
      fBTC: await fBTC.getAddress(),
      fUSD: await fUSD.getAddress(),
    },
    assets: {
      fETH: ethers.keccak256(ethers.toUtf8Bytes("fETH")),
      fBTC: ethers.keccak256(ethers.toUtf8Bytes("fBTC")),
      fUSD: ethers.keccak256(ethers.toUtf8Bytes("fUSD")),
    },
  };

  const outPath = path.join(__dirname, "..", "deployments.json");
  const frontendOutPath = path.join(__dirname, "..", "frontend", "src", "deployments.json");
  fs.writeFileSync(outPath, JSON.stringify(deployments, null, 2));
  fs.writeFileSync(frontendOutPath, JSON.stringify(deployments, null, 2));
  console.log(`Saved deployment manifest to ${outPath} and ${frontendOutPath}`);
}

main().catch((err) => {
  console.error(err);
  process.exitCode = 1;
});
