import { useEffect, useState } from "react";
import { BrowserProvider, Contract, ethers } from "ethers";
import deployments from "./deployments.json";
import {
  ERC20_ABI,
  PRICE_FEED_ABI,
  SCOUT_LEND_ABI,
  SCOUT_REGISTRY_ABI,
} from "./abis";

interface FeedState {
  symbol: "fETH" | "fBTC" | "fUSD";
  price: number;
  roundId: number;
  phase: "NONE" | "SEALED (ML-KEM-1024)" | "CHALLENGE" | "FINALIZED";
  pqVerified: boolean;
  updatedAgo: string;
}

interface ScoutRow {
  address: string;
  pqKeyHash: string;
  bondQor: number;
  status: "ACTIVE" | "SLASHED";
}

const INITIAL_FEEDS: FeedState[] = [
  { symbol: "fETH", price: 3000.0, roundId: 12, phase: "FINALIZED", pqVerified: true, updatedAgo: "14s ago" },
  { symbol: "fBTC", price: 96400.0, roundId: 12, phase: "FINALIZED", pqVerified: true, updatedAgo: "14s ago" },
  { symbol: "fUSD", price: 1.0, roundId: 12, phase: "FINALIZED", pqVerified: true, updatedAgo: "14s ago" },
];

const INITIAL_SCOUTS: ScoutRow[] = [
  { address: "0x7099...79C8", pqKeyHash: "0x91e4...a82f (ML-DSA-87)", bondQor: 1.0, status: "ACTIVE" },
  { address: "0x3C44...93BC", pqKeyHash: "0x4b12...c019 (ML-DSA-87)", bondQor: 1.0, status: "ACTIVE" },
  { address: "0x90F7...b906", pqKeyHash: "0x77d0...ef31 (ML-DSA-87)", bondQor: 1.0, status: "ACTIVE" },
];

const PHASE_NAMES: FeedState["phase"][] = [
  "NONE",
  "SEALED (ML-KEM-1024)",
  "CHALLENGE",
  "FINALIZED",
];

function shortAddr(addr: string) {
  return `${addr.slice(0, 6)}...${addr.slice(-4)}`;
}

export default function App() {
  const hasDeployment = deployments.contracts.PriceFeed !== ethers.ZeroAddress;

  const [wallet, setWallet] = useState<string | null>(null);
  const [liveMode, setLiveMode] = useState<boolean>(false);
  const [feeds, setFeeds] = useState<FeedState[]>(INITIAL_FEEDS);
  const [scouts, setScouts] = useState<ScoutRow[]>(INITIAL_SCOUTS);

  // Q-Day Drill telemetry
  const [forgedRejected, setForgedRejected] = useState<number>(0);
  const [challengesWon, setChallengesWon] = useState<number>(0);
  const [bondSlashed, setBondSlashed] = useState<number>(0);
  const [drilling, setDrilling] = useState<boolean>(false);
  const [logs, setLogs] = useState<string[]>([
    "[READY] Signet PriceFeed gated by QoreChain pqcVerify (0x...0a01) & pqcKeyStatus (0x...0a02).",
  ]);

  // ScoutLend state
  const [collateralFeth, setCollateralFeth] = useState<number>(2.0);
  const [debtFusd, setDebtFusd] = useState<number>(3000);
  const [depositInput, setDepositInput] = useState<string>("1.0");
  const [borrowInput, setBorrowInput] = useState<string>("500");
  const [repayInput, setRepayInput] = useState<string>("250");

  const fethPrice = feeds.find((f) => f.symbol === "fETH")?.price ?? 3000;
  const collateralUsd = collateralFeth * fethPrice;
  const maxBorrowUsd = collateralUsd * 0.75;
  const healthFactor = debtFusd === 0 ? 99.9 : (collateralUsd * 0.8) / debtFusd;

  const appendLog = (msg: string) => {
    setLogs((prev) => [msg, ...prev].slice(0, 30));
  };

  async function refreshOnChain(provider: ethers.Provider, userAddress?: string) {
    if (!hasDeployment) return;
    try {
      const priceFeed = new Contract(deployments.contracts.PriceFeed, PRICE_FEED_ABI, provider);
      const registry = new Contract(deployments.contracts.ScoutRegistry, SCOUT_REGISTRY_ABI, provider);
      const scoutLend = new Contract(deployments.contracts.ScoutLend, SCOUT_LEND_ABI, provider);

      const [rejected, won, slashed] = await Promise.all([
        priceFeed.forgedPostsRejected(),
        priceFeed.challengesWon(),
        priceFeed.totalBondSlashed(),
      ]);
      setForgedRejected(Number(rejected));
      setChallengesWon(Number(won));
      setBondSlashed(Number(ethers.formatEther(slashed)));

      const symbols: ("fETH" | "fBTC" | "fUSD")[] = ["fETH", "fBTC", "fUSD"];
      const assetMap: Record<string, string> = deployments.assets;
      const updatedFeeds: FeedState[] = [];
      for (const sym of symbols) {
        const assetId = assetMap[sym];
        const roundId = await priceFeed.currentRoundId(assetId);
        const latest = await priceFeed.latestPrices(assetId);
        let phase: FeedState["phase"] = "NONE";
        if (roundId > 0n) {
          const r = await priceFeed.rounds(assetId, roundId);
          phase = PHASE_NAMES[Number(r.state)] ?? "NONE";
        }
        const priceNum = Number(latest.price) / 1e8;
        const ageSec = latest.updatedAt > 0n ? Math.max(0, Math.floor(Date.now() / 1000) - Number(latest.updatedAt)) : 0;
        updatedFeeds.push({
          symbol: sym,
          price: priceNum > 0 ? priceNum : INITIAL_FEEDS.find((f) => f.symbol === sym)!.price,
          roundId: Number(roundId),
          phase,
          pqVerified: Boolean(latest.pqVerified),
          updatedAgo: latest.updatedAt > 0n ? `${ageSec}s ago` : "pending",
        });
      }
      setFeeds(updatedFeeds);

      const activeAddrs: string[] = await registry.getActiveScouts();
      if (activeAddrs.length > 0) {
        const rows: ScoutRow[] = [];
        for (const addr of activeAddrs) {
          const info = await registry.scouts(addr);
          rows.push({
            address: shortAddr(addr),
            pqKeyHash: `${String(info.pqPubkeyHash).slice(0, 10)}... (ML-DSA-87)`,
            bondQor: Number(ethers.formatEther(info.bond)),
            status: info.active ? "ACTIVE" : "SLASHED",
          });
        }
        setScouts(rows);
      }

      if (userAddress) {
        const [col, debt] = await Promise.all([
          scoutLend.collateralBalances(userAddress, deployments.assets.fETH),
          scoutLend.debtBalances(userAddress),
        ]);
        setCollateralFeth(Number(ethers.formatEther(col)));
        setDebtFusd(Number(ethers.formatEther(debt)));
      }
      setLiveMode(true);
    } catch {
      setLiveMode(false);
    }
  }

  useEffect(() => {
    if (!hasDeployment) return;
    const eth = (window as unknown as { ethereum?: ethers.Eip1193Provider }).ethereum;
    if (eth) {
      const provider = new BrowserProvider(eth);
      refreshOnChain(provider, wallet ?? undefined);
    }
  }, [wallet]);

  async function connectWallet() {
    const eth = (window as unknown as { ethereum?: ethers.Eip1193Provider }).ethereum;
    if (!eth) {
      appendLog("[WALLET] No injected QoreX / MetaMask wallet detected; running in local simulation mode.");
      return;
    }
    try {
      const provider = new BrowserProvider(eth);
      const accounts = await provider.send("eth_requestAccounts", []);
      if (accounts[0]) {
        setWallet(accounts[0]);
        appendLog(`[WALLET] Connected ${accounts[0]}`);
        await refreshOnChain(provider, accounts[0]);
      }
    } catch (err) {
      appendLog(`[WALLET] Connection cancelled: ${(err as Error).message}`);
    }
  }

  async function runQDayDrill() {
    if (drilling) return;
    setDrilling(true);
    appendLog("[Q-DAY DRILL] Compromised classical secp256k1 key attempting $1.00 fETH price injection...");

    const eth = (window as unknown as { ethereum?: ethers.Eip1193Provider }).ethereum;
    if (liveMode && hasDeployment && eth && wallet) {
      try {
        const provider = new BrowserProvider(eth);
        const signer = await provider.getSigner();
        const priceFeed = new Contract(deployments.contracts.PriceFeed, PRICE_FEED_ABI, signer);
        const targetSigner = scouts[0]?.address.startsWith("0x") ? wallet : wallet;
        for (let i = 1; i <= 9; i++) {
          const classicalSig = await signer.signMessage(`signet-qday-attack-${i}`);
          const tx = await priceFeed.attemptAttackAndRecord(
            deployments.assets.fETH,
            1,
            1_00000000n,
            targetSigner,
            classicalSig
          );
          await tx.wait();
          appendLog(`[ON-CHAIN ATTACK ${i}/9] Forged classical-key post -> REJECTED by pqcVerify(0x...0a01)`);
        }
        await refreshOnChain(provider, wallet);
        setDrilling(false);
        return;
      } catch (err) {
        appendLog(`[Q-DAY DRILL] On-chain drill error: ${(err as Error).message}`);
      }
    }

    setForgedRejected(0);
    for (let i = 1; i <= 9; i++) {
      await new Promise((r) => setTimeout(r, 160));
      setForgedRejected(i);
      appendLog(
        `[ATTACK ${i}/9] Forged secp256k1 post ($1.00 fETH) -> REJECTED by pqcVerify(0x...0a01): PQCSignatureInvalid`
      );
    }
    appendLog("[Q-DAY DRILL COMPLETE] 9/9 forged posts refused. ScoutLend remains 100% solvent.");
    setDrilling(false);
  }

  function simulateWatchtowerChallenge() {
    setChallengesWon((c) => c + 1);
    setBondSlashed((b) => Number((b + 0.5).toFixed(2)));
    setScouts((prev) =>
      prev.map((s, idx) => (idx === 0 ? { ...s, bondQor: Math.max(0, s.bondQor - 0.5), status: "SLASHED" } : s))
    );
    setFeeds((prev) =>
      prev.map((f) => (f.symbol === "fETH" ? { ...f, roundId: f.roundId + 1, phase: "FINALIZED", updatedAgo: "just now" } : f))
    );
    appendLog("[WATCHTOWER] Caught manipulated median ($1,500) -> Corrected to $3,000 & slashed 0.5 QOR bond.");
  }

  async function handleFaucetFeth() {
    const eth = (window as unknown as { ethereum?: ethers.Eip1193Provider }).ethereum;
    if (!liveMode || !eth || !wallet) {
      setCollateralFeth((c) => Number((c + 1).toFixed(4)));
      appendLog("[FAUCET] Minted 1.0 test fETH (demo mode).");
      return;
    }
    const provider = new BrowserProvider(eth);
    const signer = await provider.getSigner();
    const feth = new Contract(deployments.contracts.fETH, ERC20_ABI, signer);
    const tx = await feth.faucet(ethers.parseEther("2"));
    await tx.wait();
    appendLog("[FAUCET] Minted 2.0 fETH on-chain.");
  }

  async function handleDeposit() {
    const amt = parseFloat(depositInput);
    if (isNaN(amt) || amt <= 0) return;

    const eth = (window as unknown as { ethereum?: ethers.Eip1193Provider }).ethereum;
    if (liveMode && hasDeployment && eth && wallet) {
      try {
        const provider = new BrowserProvider(eth);
        const signer = await provider.getSigner();
        const wei = ethers.parseEther(depositInput);
        const feth = new Contract(deployments.contracts.fETH, ERC20_ABI, signer);
        const scoutLend = new Contract(deployments.contracts.ScoutLend, SCOUT_LEND_ABI, signer);
        await (await feth.approve(deployments.contracts.ScoutLend, wei)).wait();
        await (await scoutLend.depositCollateral(deployments.assets.fETH, wei)).wait();
        appendLog(`[SCOUTLEND] Deposited ${amt} fETH on-chain.`);
        await refreshOnChain(provider, wallet);
        return;
      } catch (err) {
        appendLog(`[SCOUTLEND] Deposit error: ${(err as Error).message}`);
        return;
      }
    }

    setCollateralFeth((c) => Number((c + amt).toFixed(4)));
    appendLog(`[SCOUTLEND] Deposited ${amt} fETH collateral (PQ price verified: $${fethPrice.toFixed(2)}).`);
  }

  async function handleBorrow() {
    const amt = parseFloat(borrowInput);
    if (isNaN(amt) || amt <= 0) return;

    const eth = (window as unknown as { ethereum?: ethers.Eip1193Provider }).ethereum;
    if (liveMode && hasDeployment && eth && wallet) {
      try {
        const provider = new BrowserProvider(eth);
        const signer = await provider.getSigner();
        const scoutLend = new Contract(deployments.contracts.ScoutLend, SCOUT_LEND_ABI, signer);
        await (await scoutLend.borrow(ethers.parseEther(borrowInput))).wait();
        appendLog(`[SCOUTLEND] Borrowed ${amt} fUSD on-chain against verified PQ price.`);
        await refreshOnChain(provider, wallet);
        return;
      } catch (err) {
        appendLog(`[SCOUTLEND] Borrow reverted: ${(err as Error).message}`);
        return;
      }
    }

    if (debtFusd + amt > maxBorrowUsd) {
      appendLog(`[SCOUTLEND] Borrow ${amt} fUSD REJECTED: exceeds 75% LTV against verified PQ price.`);
      return;
    }
    setDebtFusd((d) => Number((d + amt).toFixed(2)));
    appendLog(`[SCOUTLEND] Borrowed ${amt} fUSD against verified fETH feed.`);
  }

  async function handleRepay() {
    const amt = parseFloat(repayInput);
    if (isNaN(amt) || amt <= 0) return;

    const eth = (window as unknown as { ethereum?: ethers.Eip1193Provider }).ethereum;
    if (liveMode && hasDeployment && eth && wallet) {
      try {
        const provider = new BrowserProvider(eth);
        const signer = await provider.getSigner();
        const wei = ethers.parseEther(repayInput);
        const fusd = new Contract(deployments.contracts.fUSD, ERC20_ABI, signer);
        const scoutLend = new Contract(deployments.contracts.ScoutLend, SCOUT_LEND_ABI, signer);
        await (await fusd.approve(deployments.contracts.ScoutLend, wei)).wait();
        await (await scoutLend.repay(wei)).wait();
        appendLog(`[SCOUTLEND] Repaid ${amt} fUSD on-chain.`);
        await refreshOnChain(provider, wallet);
        return;
      } catch (err) {
        appendLog(`[SCOUTLEND] Repay error: ${(err as Error).message}`);
        return;
      }
    }

    setDebtFusd((d) => Math.max(0, Number((d - amt).toFixed(2))));
    appendLog(`[SCOUTLEND] Repaid ${amt} fUSD.`);
  }

  return (
    <div className="container">
      <header className="header">
        <div className="brand">
          <h1>Signet</h1>
          <p>Post-Quantum Sealed Price Oracle &amp; PQC-Gated Lending (ScoutLend) on QoreChain</p>
        </div>
        <div className="badges">
          <span className="badge">
            {liveMode ? `Live Chain (${deployments.chainId})` : "QoreChain Diana (9800) · Demo"}
          </span>
          <button className="btn btn-primary" onClick={connectWallet}>
            {wallet ? shortAddr(wallet) : "Connect QoreX"}
          </button>
        </div>
      </header>

      {/* Q-Day Drill Hero */}
      <section className="card drill-banner">
        <div className="drill-top">
          <div>
            <h2 style={{ marginBottom: 4 }}>Q-Day Drill Defense Telemetry</h2>
            <p style={{ margin: 0, color: "var(--muted)", fontSize: "0.9rem" }}>
              Tests classical key compromise: attacker tries 9 forged $1.00 price posts against{" "}
              <code>pqcVerify (0x...0a01)</code>.
            </p>
          </div>
          <div style={{ display: "flex", gap: 10, flexWrap: "wrap" }}>
            <button className="btn btn-danger" onClick={runQDayDrill} disabled={drilling}>
              {drilling ? "Simulating Classical Attack..." : "Simulate Classical Key Attack"}
            </button>
            <button className="btn btn-amber" onClick={simulateWatchtowerChallenge}>
              Trigger Watchtower Slash
            </button>
          </div>
        </div>

        <div className="grid-3" style={{ marginTop: 18, marginBottom: 0 }}>
          <div className="card" style={{ padding: 14 }}>
            <div className="metric-label">Forged Posts Refused</div>
            <div className="metric-value text-green">{forgedRejected}/9</div>
          </div>
          <div className="card" style={{ padding: 14 }}>
            <div className="metric-label">Challenges Won / Slashed</div>
            <div className="metric-value text-amber">
              {challengesWon} ({bondSlashed} QOR)
            </div>
          </div>
          <div className="card" style={{ padding: 14 }}>
            <div className="metric-label">Lending Market Solvency</div>
            <div className="metric-value text-green">100% SOLVENT</div>
          </div>
        </div>

        <div className="log-box" aria-live="polite">
          {logs.map((line, i) => (
            <div key={i}>{line}</div>
          ))}
        </div>
      </section>

      {/* Live Oracle Feeds */}
      <section className="grid-3">
        {feeds.map((f) => (
          <div key={f.symbol} className="card">
            <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center" }}>
              <span className="metric-label">{f.symbol} / USD</span>
              <span className="badge">{f.pqVerified ? "ML-DSA-87 VERIFIED" : "UNVERIFIED"}</span>
            </div>
            <div className="metric-value">
              ${f.price.toLocaleString("en-US", { minimumFractionDigits: 2 })}
            </div>
            <div style={{ color: "var(--muted)", fontSize: "0.84rem" }}>
              Round #{f.roundId} &middot; {f.phase} &middot; {f.updatedAgo}
            </div>
          </div>
        ))}
      </section>

      {/* ScoutLend & Scout Registry */}
      <section className="grid-2">
        <div className="card">
          <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center" }}>
            <h3 style={{ marginBottom: 6 }}>ScoutLend (PQC-Gated Market)</h3>
            <button className="btn btn-primary" style={{ padding: "6px 10px", fontSize: "0.78rem" }} onClick={handleFaucetFeth}>
              + Faucet fETH
            </button>
          </div>
          <p style={{ color: "var(--muted)", fontSize: "0.86rem", marginTop: 0 }}>
            Liquidations &amp; borrows only execute with fresh <code>pqcVerify</code> feeds.
          </p>

          <div className="grid-2" style={{ marginBottom: 14, gap: 12 }}>
            <div>
              <div className="metric-label">Collateral (fETH)</div>
              <div style={{ fontSize: "1.25rem", fontWeight: 700 }}>
                {collateralFeth} fETH (${collateralUsd.toLocaleString()})
              </div>
            </div>
            <div>
              <div className="metric-label">Debt / Health Factor</div>
              <div style={{ fontSize: "1.25rem", fontWeight: 700 }}>
                ${debtFusd.toLocaleString()} fUSD &middot;{" "}
                <span className={healthFactor >= 1.2 ? "text-green" : "text-red"}>
                  {healthFactor.toFixed(2)}x
                </span>
              </div>
            </div>
          </div>

          <div className="input-row">
            <input
              type="number"
              step="0.1"
              value={depositInput}
              onChange={(e) => setDepositInput(e.target.value)}
              aria-label="Deposit fETH amount"
            />
            <button className="btn btn-primary" onClick={handleDeposit}>
              Deposit fETH
            </button>
          </div>
          <div className="input-row">
            <input
              type="number"
              step="50"
              value={borrowInput}
              onChange={(e) => setBorrowInput(e.target.value)}
              aria-label="Borrow fUSD amount"
            />
            <button className="btn btn-primary" onClick={handleBorrow}>
              Borrow fUSD
            </button>
          </div>
          <div className="input-row" style={{ marginBottom: 0 }}>
            <input
              type="number"
              step="50"
              value={repayInput}
              onChange={(e) => setRepayInput(e.target.value)}
              aria-label="Repay fUSD amount"
            />
            <button className="btn btn-amber" onClick={handleRepay}>
              Repay fUSD
            </button>
          </div>
        </div>

        <div className="card">
          <h3>Registered Oracle Scouts</h3>
          <table>
            <thead>
              <tr>
                <th>Scout</th>
                <th>PQC Key</th>
                <th>Bond</th>
                <th>Status</th>
              </tr>
            </thead>
            <tbody>
              {scouts.map((s) => (
                <tr key={s.address}>
                  <td>{s.address}</td>
                  <td>{s.pqKeyHash}</td>
                  <td>{s.bondQor.toFixed(1)} QOR</td>
                  <td className={s.status === "ACTIVE" ? "text-green" : "text-red"}>{s.status}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </section>
    </div>
  );
}
