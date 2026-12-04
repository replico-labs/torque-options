import { useMemo, useState } from "react";
import { useWallet } from "../lib/wallet.jsx";
import { useData, useNow } from "../lib/store.jsx";
import { useAllSeries } from "../lib/hooks.js";
import { depositIxs, withdrawIxs, sendIxs, plain } from "../lib/tx.js";
import { explorer, DEPLOY } from "../lib/config.js";
import { usd, pct, num, short, price } from "../lib/format.js";
import { unit } from "../lib/options.js";
import { Skel } from "../components/Bits.jsx";
import { ConnectModal } from "../components/Shell.jsx";

export default function Vault() {
  const now = useNow(30_000);
  const { vault, onchainMarkets, marketOf } = useData();
  const series = useAllSeries();
  const v = vault.data;

  // Net delta per asset: the vault is short what it sold (open) and long what writers sold it.
  const deltas = useMemo(() => {
    const out = {};
    for (const s of series.data ?? []) {
      if (s.settled || now >= s.expiry) continue;
      const m = marketOf(s.asset);
      if (!m) continue;
      const u = unit({ ...s, spot: m.spot, vol: m.vol, days: (s.expiry - now) / 86400 });
      out[s.asset] = (out[s.asset] ?? 0) + (s.writtenQty - s.openQty) * u.delta;
    }
    return out;
  }, [series.data, now, marketOf]);

  return (
    <main className="page">
      <div className="between">
        <h1 className="h2">Vault</h1>
        <a href={explorer("address", DEPLOY.vault)} target="_blank" rel="noreferrer" className="small">Vault {short(DEPLOY.vault)} on explorer ↗</a>
      </div>
      <div className="split">
        <div className="col" style={{ gap: 16 }}>
          {!v ? (
            <Skel h={120} />
          ) : (
            <div className="grid g4">
              <Stat label="TVL (NAV)" value={usd(v.nav, 0)} sub="balance + hedge margin − reserved" />
              <Stat label="Share price" value={usd(v.sharePrice, 4)} sub={`${num(v.shares, 0)} shares`} />
              <Stat label="Free liquidity" value={usd(v.free, 0)} sub={`balance ${usd(v.balance, 0)} − reserved ${usd(v.reserved, 0)}`} />
              <Stat label="Hedge margin posted" value={usd(v.hedgePosted, 0)} sub={v.hedgeLive ? `cap ${pct(v.maxHedge, 0)} of pool` : "hedge not live on devnet"} />
            </div>
          )}

          {v && (
            <div className="card">
              <div className="between">
                <span className="label">Utilisation (reserved / balance)</span>
                <span className="fig">{pct(v.utilisation, 1)} <span className="mu small">max {pct(v.maxReserved, 0)}</span></span>
              </div>
              <Gauge value={v.utilisation} max={v.maxReserved} />
            </div>
          )}

          <div className="grid g2">
            <div className="card">
              <span className="label">Reserved vs cap, by market</span>
              {(onchainMarkets.data ?? []).map((m) => (
                <div key={m.asset} className="col" style={{ gap: 4 }}>
                  <div className="between"><b>{m.asset}</b><span className="mono small">{usd(m.reserved / 1000, 1)}k / {usd(m.cap / 1000, 0)}k{!m.enabled && " · paused"}</span></div>
                  <Gauge value={m.reserved / m.cap} max={1} thin />
                </div>
              ))}
              {!onchainMarkets.data && <Skel h={80} />}
            </div>
            <div className="card">
              <span className="label">Net delta (what the vault is exposed to)</span>
              {Object.keys(deltas).length === 0 && <span className="mu small">No open options: the vault is flat.</span>}
              {Object.entries(deltas).map(([a, d]) => (
                <div key={a} className="kv"><span>{a}</span><span>{d >= 0 ? "Long" : "Short"} {num(Math.abs(d), Math.abs(d) < 1 ? 4 : 2)} {a}</span></div>
              ))}
              <span className="small mu">Selling puts leaves the vault long. The hedge aims to offset it.</span>
            </div>
          </div>

          <Hedge v={v} deltas={deltas} />

          <div className="card">
            <span className="label">Risk</span>
            {v && (
              <>
                <div className="kv"><span>Worst case reserved</span><span>{usd(v.reserved, 0)}</span></div>
                <div className="kv"><span>Cap per series</span><span>{usd(v.seriesCap, 0)}</span></div>
                <div className="kv"><span>Cap per market</span><span>{(onchainMarkets.data ?? []).map((m) => `${usd(m.cap, 0)} ${m.asset}`).join(" · ")}</span></div>
                <div className="kv"><span>Cap for the vault</span><span>{pct(v.maxReserved, 0)} of balance</span></div>
                <div className="kv"><span>Sales close before expiry</span><span>{Math.round(v.saleCutoffSecs / 60)} min</span></div>
                <div className="kv"><span>Dispute window</span><span>{Math.round(v.disputeWindowSecs / 60)} min</span></div>
              </>
            )}
            <span className="small mu">You trust the quote key and the oracle key to sign honest prices. LPs can lose money. Not audited.</span>
          </div>
        </div>
        <div style={{ position: "sticky", top: 80 }}>
          <LpPanel v={v} />
        </div>
      </div>
    </main>
  );
}

function Hedge({ v, deltas }) {
  if (!v) return null;
  if (!v.hedgeLive)
    return (
      <div className="card" style={{ borderColor: "var(--info)" }}>
        <div className="between">
          <b className="h3">The hedge on Phoenix</b>
          <span className="chip info">Coming to devnet</span>
        </div>
        <span className="mu">
          Phoenix is not on devnet yet. The vault's hedge is tested end to end against Phoenix's mainnet programs: register, deposit, short, close and withdraw, and the keeper's full cycle. This is the position it would hold now:
        </span>
        <div className="tablewrap">
          <table>
            <thead><tr><th>Asset</th><th className="num">Net delta</th><th className="num">Target perp position</th></tr></thead>
            <tbody>
              {Object.entries(deltas).map(([a, d]) => (
                <tr key={a}>
                  <td>{a}</td>
                  <td className="num">{d >= 0 ? "Long" : "Short"} {num(Math.abs(d), 4)}</td>
                  <td className="num">{-d >= 0 ? "Long" : "Short"} {num(Math.abs(d), 4)} {a}-PERP</td>
                </tr>
              ))}
              {Object.keys(deltas).length === 0 && <tr><td colSpan="3" className="mu">No open options, so no hedge.</td></tr>}
            </tbody>
          </table>
        </div>
        <span className="small mu">The keeper trades only when the gap is bigger than its band, tops up margin first, and unwinds over the settlement window.</span>
      </div>
    );
  return (
    <div className="card">
      <b className="h3">The live hedge on Phoenix</b>
      <div className="kv"><span>Margin posted vs cap</span><span>{usd(v.hedgePosted, 0)} / {usd(v.nav * v.maxHedge, 0)}</span></div>
      <span className="small mu">Positions are read from the vault's Phoenix account by the keeper.</span>
    </div>
  );
}

function LpPanel({ v }) {
  const wallet = useWallet();
  const { balances, toast, refreshAll } = useData();
  const [tab, setTab] = useState("deposit");
  const [amt, setAmt] = useState("1000");
  const [busy, setBusy] = useState(false);
  const [connect, setConnect] = useState(false);
  const b = balances.data;
  const a = Math.max(0, Number(amt) || 0);
  const sp = v?.sharePrice ?? 1;
  const myValue = b ? b.shares * sp : 0;
  // Withdraw is in USDC terms here; the program takes shares.
  const sharesFor = a / sp;
  const available = v ? Math.min(v.free, myValue) : 0;
  const over = tab === "withdraw" && v && a > v.free;

  const go = async () => {
    if (!wallet.publicKey) return setConnect(true);
    setBusy(true);
    const label = tab === "deposit" ? `Deposit ${usd(a)}` : `Withdraw ${usd(a)}`;
    const t = toast({ kind: "pending", title: label, body: "Confirm in your wallet" });
    try {
      const ixs = tab === "deposit" ? depositIxs({ owner: wallet.publicKey, amount: a }) : withdrawIxs({ owner: wallet.publicKey, shares: Math.min(sharesFor, b.shares), decimals: v.shareDecimals });
      const sig = await sendIxs({ wallet, ixs });
      t.update({ kind: "ok", title: `${label}: done`, body: null, link: explorer("tx", sig) });
      refreshAll();
    } catch (e) {
      t.update({ kind: "error", title: `${label} failed`, body: plain(e) });
    } finally {
      setBusy(false);
    }
  };

  const problem = !wallet.publicKey
    ? null
    : !(a > 0)
      ? "Enter an amount."
      : tab === "deposit" && b && a > b.usdc
        ? "Not enough USDC. On devnet, use Get test USDC in the wallet menu."
        : tab === "withdraw" && a > myValue + 1e-6
          ? `Your position is worth ${usd(myValue)}.`
          : null;

  return (
    <div className="card" style={{ padding: 0, gap: 0 }}>
      <div className="tabs" role="tablist" style={{ gridTemplateColumns: "1fr 1fr" }}>
        <button role="tab" aria-selected={tab === "deposit"} onClick={() => setTab("deposit")}>Deposit</button>
        <button role="tab" aria-selected={tab === "withdraw"} onClick={() => setTab("withdraw")}>Withdraw</button>
      </div>
      <div className="col" style={{ padding: 20, gap: 14 }}>
        <div className="field">
          <label htmlFor="lpa">Amount (USDC)</label>
          <input id="lpa" className="input" type="number" min="0" step="any" value={amt} onChange={(e) => setAmt(e.target.value)} />
          {tab === "withdraw" && wallet.publicKey && <button className="linkbtn small" style={{ alignSelf: "flex-start" }} onClick={() => setAmt(String(Math.floor(available * 100) / 100))}>Max {usd(available)}</button>}
        </div>
        <div className="kv"><span>{tab === "deposit" ? "Shares you receive" : "Shares you redeem"}</span><span>{num(sharesFor, 2)}</span></div>
        <div className="kv"><span>Share price</span><span>{usd(sp, 4)}</span></div>
        {tab === "withdraw" && v && (
          <>
            <div className="kv"><span>Available liquidity</span><span>{usd(v.free)}</span></div>
            {over && <div className="notice warn">Up to {usd(v.free)} can be withdrawn now; the rest is reserved for open options.</div>}
          </>
        )}
        {problem && <div className="notice warn">{problem}</div>}
        <button className="btn primary block" style={{ minHeight: 52 }} disabled={busy || (wallet.publicKey && (Boolean(problem) || over))} onClick={go}>
          {!wallet.publicKey ? "Connect wallet" : busy ? "Confirm in your wallet…" : tab === "deposit" ? `Deposit ${num(a, 0)} USDC` : `Withdraw ${usd(a)}`}
        </button>
        <div className="divider" />
        <span className="label">Your position</span>
        <div className="kv"><span>Shares</span><span>{b ? num(b.shares, 2) : "—"}</span></div>
        <div className="kv"><span>Value</span><span>{b ? usd(myValue) : "—"}</span></div>
        <span className="small mu">Returns are not guaranteed. The share price moves with premiums earned, payouts and hedge costs.</span>
      </div>
      {connect && <ConnectModal onClose={() => setConnect(false)} />}
    </div>
  );
}

const Stat = ({ label, value, sub }) => (
  <div className="card tight stat">
    <span className="label">{label}</span>
    <span className="v">{value}</span>
    {sub && <span className="small mu">{sub}</span>}
  </div>
);

function Gauge({ value, max, thin }) {
  const h = thin ? 8 : 14;
  const f = Math.min(1, Math.max(0, value));
  return (
    <div style={{ position: "relative", height: h, background: "var(--s2)", borderRadius: 2 }} role="meter" aria-valuemin={0} aria-valuemax={1} aria-valuenow={f}>
      <div style={{ width: `${f * 100}%`, height: "100%", background: value > max * 0.9 ? "var(--warn)" : "var(--acf)", borderRadius: 2 }} />
      {max < 1 && <div style={{ position: "absolute", left: `${max * 100}%`, top: -4, bottom: -4, width: 2, background: "var(--tx)" }} title={`max ${pct(max, 0)}`} />}
    </div>
  );
}
