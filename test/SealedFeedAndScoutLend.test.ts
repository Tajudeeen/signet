import { expect } from "chai";
import { ethers } from "hardhat";
import { time } from "@nomicfoundation/hardhat-network-helpers";

describe("SealedFeed + ScoutLend (Post-Quantum Oracle & Lending Market)", function () {
  const ASSET_FETH = ethers.keccak256(ethers.toUtf8Bytes("fETH"));
  const ASSET_FBTC = ethers.keccak256(ethers.toUtf8Bytes("fBTC"));
  const ASSET_FUSD = ethers.keccak256(ethers.toUtf8Bytes("fUSD"));

  const MIN_BOND = ethers.parseEther("1.0");

  function makePqPubkey(seed: string): string {
    // 64-byte simulated ML-DSA-87 pubkey
    return ethers.concat([
      ethers.keccak256(ethers.toUtf8Bytes("PK1:" + seed)),
      ethers.keccak256(ethers.toUtf8Bytes("PK2:" + seed)),
    ]);
  }

  function signMlDsa87(
    account: string,
    pqPubkey: string,
    assetId: string,
    roundId: bigint | number,
    price: bigint | number
  ): string {
    const message = ethers.solidityPacked(
      ["bytes32", "uint256", "uint256"],
      [assetId, roundId, price]
    );
    const tag = ethers.keccak256(
      ethers.solidityPacked(
        ["string", "address", "bytes", "bytes"],
        ["ML-DSA-87", account, pqPubkey, message]
      )
    );
    // Pad to 64+ bytes (in production FIPS-204 ML-DSA-87 is 4627 bytes)
    return ethers.concat([tag, ethers.ZeroHash]);
  }

  function makeCommitment(
    roundId: bigint | number,
    assetId: string,
    price: bigint | number,
    salt: string,
    scout: string
  ): string {
    return ethers.keccak256(
      ethers.AbiCoder.defaultAbiCoder().encode(
        ["uint256", "bytes32", "uint256", "bytes32", "address"],
        [roundId, assetId, price, salt, scout]
      )
    );
  }

  async function deployFixture() {
    const [deployer, scout1, scout2, scout3, watchtower, borrower, attacker] =
      await ethers.getSigners();

    const MockQorePQC = await ethers.getContractFactory("MockQorePQC");
    const mockPqc = await MockQorePQC.deploy();

    const MockToken = await ethers.getContractFactory("MockToken");
    const fETH = await MockToken.deploy("Wrapped fETH", "fETH", 18);
    const fBTC = await MockToken.deploy("Wrapped fBTC", "fBTC", 8);
    const fUSD = await MockToken.deploy("Qore fUSD", "fUSD", 18);

    const ScoutRegistry = await ethers.getContractFactory("ScoutRegistry");
    const registry = await ScoutRegistry.deploy(await mockPqc.getAddress(), MIN_BOND);

    const PriceFeed = await ethers.getContractFactory("PriceFeed");
    const priceFeed = await PriceFeed.deploy(
      await mockPqc.getAddress(),
      await registry.getAddress()
    );
    await registry.setPriceFeed(await priceFeed.getAddress());

    const ScoutLend = await ethers.getContractFactory("ScoutLend");
    const scoutLend = await ScoutLend.deploy(
      await priceFeed.getAddress(),
      await fETH.getAddress(),
      await fBTC.getAddress(),
      await fUSD.getAddress()
    );

    // Register PQC keys for the 3 Scouts
    const pk1 = makePqPubkey("scout1");
    const pk2 = makePqPubkey("scout2");
    const pk3 = makePqPubkey("scout3");
    await mockPqc.registerPQCKey(scout1.address, pk1);
    await mockPqc.registerPQCKey(scout2.address, pk2);
    await mockPqc.registerPQCKey(scout3.address, pk3);

    await registry.connect(scout1).registerScout({ value: MIN_BOND });
    await registry.connect(scout2).registerScout({ value: MIN_BOND });
    await registry.connect(scout3).registerScout({ value: MIN_BOND });

    // Seed liquidity and borrower collateral
    await fUSD.mint(deployer.address, ethers.parseEther("500000"));
    await fUSD.approve(await scoutLend.getAddress(), ethers.parseEther("500000"));
    await scoutLend.supplyLiquidity(ethers.parseEther("500000"));

    await fETH.mint(borrower.address, ethers.parseEther("10"));
    await fUSD.mint(watchtower.address, ethers.parseEther("100000"));

    return {
      deployer,
      scout1,
      scout2,
      scout3,
      watchtower,
      borrower,
      attacker,
      pk1,
      pk2,
      pk3,
      mockPqc,
      fETH,
      fBTC,
      fUSD,
      registry,
      priceFeed,
      scoutLend,
    };
  }

  async function runVerifiedRound(
    priceFeed: any,
    scouts: any[],
    poster: any,
    posterPk: string,
    assetId: string,
    prices: bigint[]
  ) {
    const roundReward = ethers.parseEther("0.03");
    const tx = await priceFeed.startRound(assetId, ethers.toUtf8Bytes("ML-KEM-1024-ROUND-PK"), {
      value: roundReward,
    });
    await tx.wait();
    const roundId = await priceFeed.currentRoundId(assetId);

    const salts = scouts.map((_, idx) =>
      ethers.keccak256(ethers.toUtf8Bytes(`salt-${assetId}-${roundId}-${idx}`))
    );

    for (let i = 0; i < scouts.length; i++) {
      const commitment = makeCommitment(roundId, assetId, prices[i], salts[i], scouts[i].address);
      const sealedCiphertext = ethers.toUtf8Bytes(`ML-KEM-1024-CT:${prices[i].toString()}`);
      await priceFeed
        .connect(scouts[i])
        .submitSealedReport(assetId, roundId, sealedCiphertext, commitment);
    }

    await time.increase(61); // past sealDuration

    for (let i = 0; i < scouts.length; i++) {
      await priceFeed.connect(scouts[i]).revealReport(assetId, roundId, prices[i], salts[i]);
    }

    await time.increase(61); // past revealDuration

    const sorted = [...prices].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
    const median = sorted[Math.floor(sorted.length / 2)];
    const sig = signMlDsa87(poster.address, posterPk, assetId, roundId, median);
    await priceFeed.postFinalPrice(assetId, roundId, median, poster.address, sig);

    await time.increase(91); // past challengeDuration
    await priceFeed.finalizeRound(assetId, roundId);
    return { roundId, median };
  }

  it("rejects Scout registration without a registered ML-DSA-87 key", async function () {
    const { registry, attacker } = await deployFixture();
    await expect(
      registry.connect(attacker).registerScout({ value: MIN_BOND })
    ).to.be.revertedWithCustomError(registry, "PQCKeyNotRegistered");
  });

  it("completes sealed -> reveal -> median -> pqcVerify -> finalize and credits Scout fees", async function () {
    const { priceFeed, registry, scout1, scout2, scout3, pk1 } = await deployFixture();

    const p1 = 2990_00000000n;
    const p2 = 3000_00000000n;
    const p3 = 3020_00000000n;

    const { median } = await runVerifiedRound(
      priceFeed,
      [scout1, scout2, scout3],
      scout1,
      pk1,
      ASSET_FETH,
      [p1, p2, p3]
    );

    expect(median).to.equal(3000_00000000n);
    const [verifiedPrice] = await priceFeed.getVerifiedPrice(ASSET_FETH);
    expect(verifiedPrice).to.equal(3000_00000000n);

    const info1 = await registry.scouts(scout1.address);
    expect(info1.rewards).to.equal(ethers.parseEther("0.01"));

    await expect(registry.connect(scout1).withdrawRewards()).to.changeEtherBalance(
      scout1,
      ethers.parseEther("0.01")
    );
  });

  it("Watchtower catches wrong median, auto-corrects price, and slashes dishonest poster", async function () {
    const { priceFeed, registry, scout1, scout2, scout3, pk1, watchtower } = await deployFixture();

    await priceFeed.startRound(ASSET_FETH, ethers.toUtf8Bytes("ML-KEM-1024-PK"));
    const roundId = await priceFeed.currentRoundId(ASSET_FETH);

    const prices = [2990_00000000n, 3000_00000000n, 3010_00000000n];
    const scouts = [scout1, scout2, scout3];
    const salts = scouts.map((_, i) => ethers.keccak256(ethers.toUtf8Bytes(`bad-${i}`)));

    for (let i = 0; i < scouts.length; i++) {
      const c = makeCommitment(roundId, ASSET_FETH, prices[i], salts[i], scouts[i].address);
      await priceFeed
        .connect(scouts[i])
        .submitSealedReport(ASSET_FETH, roundId, ethers.toUtf8Bytes("sealed"), c);
    }
    await time.increase(61);
    for (let i = 0; i < scouts.length; i++) {
      await priceFeed.connect(scouts[i]).revealReport(ASSET_FETH, roundId, prices[i], salts[i]);
    }
    await time.increase(61);

    // Dishonest scout1 signs a manipulated median ($1,500 instead of $3,000)
    const fakeMedian = 1500_00000000n;
    const sig = signMlDsa87(scout1.address, pk1, ASSET_FETH, roundId, fakeMedian);
    await priceFeed.postFinalPrice(ASSET_FETH, roundId, fakeMedian, scout1.address, sig);

    // Watchtower challenges and gets rewarded from slashed bond
    await expect(
      priceFeed.connect(watchtower).challengeMedian(ASSET_FETH, roundId)
    ).to.changeEtherBalance(watchtower, ethers.parseEther("0.5"));

    const round = await priceFeed.rounds(ASSET_FETH, roundId);
    expect(round.postedMedian).to.equal(3000_00000000n);
    expect(round.challenged).to.equal(true);
    expect(await priceFeed.challengesWon()).to.equal(1n);
    expect(await priceFeed.totalBondSlashed()).to.equal(ethers.parseEther("0.5"));

    const info1 = await registry.scouts(scout1.address);
    expect(info1.bond).to.equal(ethers.parseEther("0.5"));
    expect(info1.active).to.equal(false); // below minBond after slash
  });

  it("gates ScoutLend borrowing and liquidation on verified fresh PQ prices", async function () {
    const { priceFeed, scoutLend, fETH, fUSD, scout1, scout2, scout3, pk1, borrower, watchtower } =
      await deployFixture();

    await fETH.connect(borrower).approve(await scoutLend.getAddress(), ethers.parseEther("2"));
    await scoutLend.connect(borrower).depositCollateral(ASSET_FETH, ethers.parseEther("2"));

    // Cannot borrow before verified PQ prices exist
    await expect(
      scoutLend.connect(borrower).borrow(ethers.parseEther("1000"))
    ).to.be.revertedWithCustomError(priceFeed, "PriceNotVerified");

    // Publish verified fETH ($3,000) and fUSD ($1)
    await runVerifiedRound(
      priceFeed,
      [scout1, scout2, scout3],
      scout1,
      pk1,
      ASSET_FETH,
      [2995_00000000n, 3000_00000000n, 3005_00000000n]
    );
    await runVerifiedRound(
      priceFeed,
      [scout1, scout2, scout3],
      scout1,
      pk1,
      ASSET_FUSD,
      [1_00000000n, 1_00000000n, 1_00000000n]
    );

    // 2 fETH = $6,000 collateral -> 75% LTV = $4,500 max borrow
    await scoutLend.connect(borrower).borrow(ethers.parseEther("4000"));
    expect(await fUSD.balanceOf(borrower.address)).to.equal(ethers.parseEther("4000"));

    // Exceeding LTV reverts
    await expect(
      scoutLend.connect(borrower).borrow(ethers.parseEther("600"))
    ).to.be.revertedWithCustomError(scoutLend, "HealthFactorTooLow");

    // Price drops to $2,000 -> collateral $4,000, liq threshold 80% = $3,200 < $4,000 debt -> liquidatable
    await runVerifiedRound(
      priceFeed,
      [scout1, scout2, scout3],
      scout1,
      pk1,
      ASSET_FETH,
      [2000_00000000n, 2000_00000000n, 2000_00000000n]
    );
    await runVerifiedRound(
      priceFeed,
      [scout1, scout2, scout3],
      scout1,
      pk1,
      ASSET_FUSD,
      [1_00000000n, 1_00000000n, 1_00000000n]
    );

    const hf = await scoutLend.getHealthFactorBps(borrower.address);
    expect(hf).to.be.lt(10_000n);

    await fUSD.connect(watchtower).approve(await scoutLend.getAddress(), ethers.parseEther("2000"));
    await scoutLend.connect(watchtower).liquidate(borrower.address, ASSET_FETH, ethers.parseEther("2000"));
    expect(await scoutLend.debtBalances(borrower.address)).to.equal(ethers.parseEther("2000"));
  });

  it("Q-Day Drill: refuses 9/9 forged classical-key price posts and keeps ScoutLend solvent", async function () {
    const { priceFeed, scoutLend, fETH, scout1, scout2, scout3, pk1, borrower, attacker } =
      await deployFixture();

    await runVerifiedRound(
      priceFeed,
      [scout1, scout2, scout3],
      scout1,
      pk1,
      ASSET_FETH,
      [3000_00000000n, 3000_00000000n, 3000_00000000n]
    );
    await runVerifiedRound(
      priceFeed,
      [scout1, scout2, scout3],
      scout1,
      pk1,
      ASSET_FUSD,
      [1_00000000n, 1_00000000n, 1_00000000n]
    );

    await fETH.connect(borrower).approve(await scoutLend.getAddress(), ethers.parseEther("1"));
    await scoutLend.connect(borrower).depositCollateral(ASSET_FETH, ethers.parseEther("1"));
    await scoutLend.connect(borrower).borrow(ethers.parseEther("1500"));

    // Start a new round and reveal reports, then attacker tries 9 forged classical-key posts ($1 fETH)
    await priceFeed.startRound(ASSET_FETH, ethers.toUtf8Bytes("ML-KEM-1024-PK"));
    const roundId = await priceFeed.currentRoundId(ASSET_FETH);
    const scouts = [scout1, scout2, scout3];
    for (let i = 0; i < scouts.length; i++) {
      const salt = ethers.keccak256(ethers.toUtf8Bytes(`drill-${i}`));
      const c = makeCommitment(roundId, ASSET_FETH, 3000_00000000n, salt, scouts[i].address);
      await priceFeed.connect(scouts[i]).submitSealedReport(ASSET_FETH, roundId, "0x1234", c);
    }
    await time.increase(61);
    for (let i = 0; i < scouts.length; i++) {
      const salt = ethers.keccak256(ethers.toUtf8Bytes(`drill-${i}`));
      await priceFeed.connect(scouts[i]).revealReport(ASSET_FETH, roundId, 3000_00000000n, salt);
    }
    await time.increase(61);

    const fakeCrashPrice = 1_00000000n; // $1.00 attack
    for (let attempt = 0; attempt < 9; attempt++) {
      const classicalSig = await attacker.signMessage(`fake-price-${attempt}`);
      await expect(
        priceFeed
          .connect(attacker)
          .postFinalPrice(ASSET_FETH, roundId, fakeCrashPrice, scout1.address, classicalSig)
      ).to.be.revertedWithCustomError(priceFeed, "PQCSignatureInvalid");

      await priceFeed
        .connect(attacker)
        .attemptAttackAndRecord(ASSET_FETH, roundId, fakeCrashPrice, scout1.address, classicalSig);
    }

    expect(await priceFeed.forgedPostsRejected()).to.equal(9n);
    const [currentPrice] = await priceFeed.getVerifiedPrice(ASSET_FETH);
    expect(currentPrice).to.equal(3000_00000000n);

    // Borrower position remains healthy and cannot be liquidated
    const hf = await scoutLend.getHealthFactorBps(borrower.address);
    expect(hf).to.equal(16_000n); // 1.60x
  });
});
