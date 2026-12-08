import { useEffect, useMemo, useRef, useState } from "react";
import { Link } from "react-router-dom";
import { useWallet } from "../lib/wallet.jsx";
import { useData, useNow, usePoll } from "../lib/store.jsx";
import { getQuote, lockIxs, sendIxs, plain } from "../lib/tx.js";
import { assetMint, tokenBalanceOf } from "../lib/chain.js";
import { api } from "../lib/api.js";
import { explorer, NETWORK } from "../lib/config.js";
import { usd, price, pct, when, span, num } from "../lib/format.js";
import { unit } from "../lib/options.js";
import { Skel } from "./Bits.jsx";
import { ConnectModal } from "./Shell.jsx";
import { RiskGate } from "./Risk.jsx";

/**
 * Lock your tokens, earn now: a covered call written to the vault.
 *   asset, expiry, rows (the chain's strikes for that expiry), spot
 */
export function LockPanel({ asset, expiry, rows, spot, tabs = null, toggle = null, mode = "open", locked = [], onReturn, dispute = 120 }) {
  const wallet = useWallet();
  const { marketOf, vault, toast, refreshAll } = useData();
  const now = useNow();
  const m = marketOf(asset);
  const v = vault.data;
  const [q, setQ] = useState("1");
  const [strike, setStrike] = useState(null);
  const [quote, setQuote] = useState(null);
  const [qErr, setQErr] = useState(null);
  const [loading, setLoading] = useState(false);
  const [busy, setBusy] = useState(false);
  const [connect, setConnect] = useState(false);
  const [gate, setGate] = useState(false);
  const seq = useRef(0);

  const mint = usePoll(() => assetMint(asset), 300_000, [asset]);
  const bal = usePoll(() => (wallet.publicKey && mint.data ? tokenBalanceOf(wallet.publicKey, mint.data) : 0), 20_000, [wallet.publicKey?.toBase58(), mint.data?.toBase58()]);
  const held = bal.data ?? 0;

  // "Sell above" choices: strikes at or above spot, nearest first.
  // Only strikes with a bid: a covered call is worth at least the capped call at the same strike.
  const choices = useMemo(() => (spot ? rows.filter((r) => r.strike >= spot && r.call.bid > 0).sort((a, b) => a.strike - b.strike).slice(0, 5) : []), [rows, spot]);
  useEffect(() => {
    if (choices.length && !choices.some((r) => r.strike === strike)) setStrike(choices[Math.min(1, choices.length - 1)].strike);
  }, [choices.map((c) => c.strike).join(","), expiry]); // eslint-disable-line react-hooks/exhaustive-deps

  const amount = Math.max(0, Number(q) || 0);
  const series = strike && { asset, kind: "covered", strike, cap: 0, expiry };
  const days = (expiry - now) / 86400;
  const fair = series && spot && m ? unit({ ...series, spot, vol: m.vol, days }).value : null;
  const closed = v ? now >= expiry - v.saleCutoffSecs : false;

  const valid = quote && quote.validUntil - now > 2;
  const need = wallet.publicKey && series && amount > 0 && !closed && mint.data;
  const keyStr = `${amount}|${strike}|${expiry}|${asset}|${wallet.publicKey?.toBase58()}`;
  useEffect(() => {
    setQuote(null);
    setQErr(null);
  }, [keyStr]);
  useEffect(() => {
    if (!need || valid || loading || busy) return;
    const id = ++seq.current;
    setLoading(true);
    getQuote({ side: "lock", trader: wallet.publicKey, key: series, qty: amount })
      .then((r) => id === seq.current && (setQuote(r), setQErr(null)))
      .catch((e) => id === seq.current && (setQErr(e.message), setQuote(null)))
      .finally(() => id === seq.current && setLoading(false));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [need, valid, keyStr, busy, now]);

  const earn = quote?.amount ?? null;
  const yieldPct = earn != null && spot && amount ? earn / (spot * amount) : null;
  const problem = (() => {
    if (mint.data === null && !mint.loading) return `${asset} has no test token yet.`;
    if (closed) return `Locking closes ${span(v?.saleCutoffSecs ?? 300)} before expiry. Pick a later date.`;
    if (v?.paused) return "Trading is paused.";
    if (!(amount > 0)) return "Enter how much to lock.";
    if (wallet.publicKey && amount > held + 1e-9) return `You have ${num(held, held < 1 ? 4 : 2)} test ${asset}.`;
    return null;
  })();

  async function getTokens() {
    if (!wallet.publicKey) return setConnect(true);
    const t = toast({ kind: "pending", title: `Getting test ${asset}…` });
    try {
      const r = await api.faucet(wallet.publicKey.toBase58(), asset);
      const n = r.tokens?.[asset];
      t.update({ kind: "ok", title: n ? `${num(n, n < 1 ? 4 : 2)} test ${asset} sent` : "Test USDC sent", link: explorer("tx", r.signatures.at(-1)) });
      bal.reload();
      refreshAll();
    } catch (e) {
      t.update({ kind: "error", title: "Faucet", body: e.message });
    }
  }

  async function execute() {
    if (!wallet.publicKey) return setConnect(true);
    if (!localStorage.getItem("torque.risk")) return setGate(true);
    setBusy(true);
    const label = `Lock ${num(amount, amount % 1 ? 4 : 0)} ${asset}, sell above ${price(strike)}`;
    const t = toast({ kind: "pending", title: label, body: "Confirm in your wallet" });
    try {
      let qq = quote;
      if (!qq || qq.validUntil - Math.floor(Date.now() / 1000) < 4) qq = await getQuote({ side: "lock", trader: wallet.publicKey, key: series, qty: amount });
      const sig = await sendIxs({ wallet, ixs: lockIxs({ owner: wallet.publicKey, quote: qq, mint: mint.data }), onStage: (s) => s === "send" && t.update({ body: "Sending…" }) });
      t.update({ kind: "ok", title: `Earned ${usd(qq.amount)}. Your ${asset} is locked until ${when(expiry)}`, body: null, link: explorer("tx", sig) });
      setQuote(null);
      bal.reload();
      refreshAll();
    } catch (e) {
      t.update({ kind: "error", title: `${label} failed`, body: plain(e) });
    } finally {
      setBusy(false);
    }
  }

  const up = strike ? strike * 1.1 : null;
  const keepAtUp = up && strike ? amount * (strike / up) : null;

  return (
    <div className="split">
      <div className="card">
        <b className="h3">Lock your {asset} and earn now</b>
        <span className="mu">
          You get paid USDC today for agreeing to sell your {asset} if its price ends above the price you pick. If it ends at or below that price, all your {asset} comes back to you. If it ends above, you keep everything up to your price: the vault takes only the part of your {asset} worth the gain above it.
        </span>
        <span className="label">Sell above</span>
        <div className="grid g4" style={{ gridTemplateColumns: "repeat(auto-fit,minmax(120px,1fr))" }}>
          {choices.map((r) => {
            const f = spot && m ? unit({ kind: "covered", strike: r.strike, spot, vol: m.vol, days }).value : null;
            return (
              <button key={r.strike} className="card tight" aria-pressed={r.strike === strike} onClick={() => setStrike(r.strike)} style={{ textAlign: "left", borderColor: r.strike === strike ? "var(--acf)" : undefined, background: r.strike === strike ? "var(--tint)" : undefined }}>
                <b className="fig">{price(r.strike)}</b>
                <span className="mono small mu">{spot ? `+${pct(r.strike / spot - 1, 1)} from now` : ""}</span>
                <span className="mono small">{f != null ? `worth ~${usd(f, f < 1 ? 4 : 2)} / ${asset}` : ""}</span>
              </button>
            );
          })}
          {!choices.length && <Skel h={80} />}
        </div>
        {strike && spot && (
          <div className="col" style={{ gap: 6 }}>
            <span className="label">What happens on {when(expiry)}</span>
            <div className="kv"><span>{asset} ends at or below {price(strike)}</span><span>All {num(amount, amount % 1 ? 4 : 0)} {asset} back to you</span></div>
            <div className="kv"><span>{asset} ends at {price(up)} (+10% above your price)</span><span>You get {num(keepAtUp, 4)} {asset} back, worth {usd(keepAtUp * up)}, the same as selling all of it at your price</span></div>
            <div className="kv"><span>Either way</span><span>You keep the USDC you earn today</span></div>
          </div>
        )}
        <span className="small mu">Settled at an average price around expiry, from CoinGecko for crypto and Phoenix for stocks. <Link to="/risk">Risks →</Link></span>
      </div>

      <div className="side col" style={{ position: "sticky", top: 80, gap: 10 }}>
        {tabs}
        <div className="card">
          {toggle}
          {mode === "close" ? (
            <MyLocks asset={asset} locked={locked} now={now} dispute={dispute} onReturn={onReturn} connected={Boolean(wallet.publicKey)} onConnect={() => setConnect(true)} />
          ) : (
          <>
          <div className="kv"><span>Your test {asset}</span><span className="mono">{wallet.publicKey ? num(held, held < 1 ? 4 : 2) : "—"}</span></div>
          {NETWORK === "devnet" && wallet.publicKey && held < amount && (
            <button className="btn small" onClick={getTokens}>Get test {asset}</button>
          )}
          <label className="label" htmlFor="lockq">Amount to lock ({asset})</label>
          <input id="lockq" className="input" type="number" min="0" step="any" value={q} onChange={(e) => setQ(e.target.value)} />
          {spot && <span className="small mu">≈ {usd(spot * amount, 0)} at today's price</span>}
          <div className="kv"><span>Sell above</span><span className="mono">{strike ? price(strike) : "—"}</span></div>
          <div className="kv"><span>Locked until</span><span className="mono">{when(expiry)} · in {span(expiry - now)}</span></div>
          <div className="kv">
            <span>You earn now</span>
            <span className="fig">{earn != null ? usd(earn) : loading ? "…" : fair != null ? `~${usd(fair * amount * 0.4)}` : "—"}</span>
          </div>
          {yieldPct != null && <span className="small mu">{pct(yieldPct, 2)} of the value you lock, in {span(expiry - now)}</span>}
          {qErr && <span className="small neg">{qErr}</span>}
          {problem && wallet.publicKey && <span className="small neg">{problem}</span>}
          <button className="btn primary" disabled={busy || (wallet.publicKey && (!!problem || !quote))} onClick={execute}>
            {!wallet.publicKey ? "Connect wallet" : busy ? "Locking…" : earn != null ? `Lock ${num(amount, amount % 1 ? 4 : 0)} ${asset} · earn ${usd(earn)}` : "Getting a price…"}
          </button>
          <span className="small mu">Your {asset} stays locked until expiry. It is returned automatically after settlement.</span>
          </>
          )}
        </div>
      </div>
      {connect && <ConnectModal onClose={() => setConnect(false)} />}
      {gate && <RiskGate onClose={() => setGate(false)} onAccept={() => (localStorage.setItem("torque.risk", "1"), setGate(false), execute())} />}
    </div>
  );
}

/** Close: this asset's locks, what comes back, and a manual return once settled. */
function MyLocks({ asset, locked, now, dispute, onReturn, connected, onConnect }) {
  if (!connected)
    return (
      <>
        <span className="mu">Connect your wallet to see your locked {asset}.</span>
        <button className="btn primary" onClick={onConnect}>Connect wallet</button>
      </>
    );
  if (!locked.length) return <span className="mu">You haven't locked any {asset}. Switch to Open to lock some and earn now.</span>;
  return (
    <div className="col" style={{ gap: 12 }}>
      {locked.map((l) => {
        const s = l.series;
        const back = s.settled ? (s.settlePrice > s.strike ? l.qty * (s.strike / s.settlePrice) : l.qty) : null;
        const ready = s.settled && now >= s.settledAt + dispute;
        return (
          <div key={l.address} className="col" style={{ gap: 4, paddingBottom: 10, borderBottom: "1px solid var(--line, #222)" }}>
            <div className="kv"><span><b>{num(l.qty, l.qty < 1 ? 4 : 2)} {asset}</b></span><span className="mono pos">earned {usd(l.premiumReceived)}</span></div>
            <div className="kv"><span>Sell above</span><span className="mono">{price(s.strike)}</span></div>
            <div className="kv"><span>Until</span><span className="mono">{when(s.expiry)}</span></div>
            <span className="small mu">
              {!s.settled
                ? now < s.expiry ? `Locked · ends in ${span(s.expiry - now)}` : "Settling…"
                : s.settlePrice > s.strike
                  ? `Ended at ${price(s.settlePrice)}: ${num(back, 4)} ${asset} back`
                  : `Ended at ${price(s.settlePrice)}: all ${num(l.qty, 4)} ${asset} back`}
            </span>
            {ready && <button className="btn small primary" onClick={() => onReturn(l)}>Return my {asset}</button>}
          </div>
        );
      })}
      <span className="small mu">Tokens come back automatically after settlement. Use the button only if they have not arrived.</span>
    </div>
  );
}
