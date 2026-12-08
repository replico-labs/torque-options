import { useEffect, useMemo, useRef, useState } from "react";
import { Link } from "react-router-dom";
import { useWallet } from "../lib/wallet.jsx";
import { useData, useNow } from "../lib/store.jsx";
import { getQuote, tradeIxs, sendIxs, plain } from "../lib/tx.js";
import { explorer, PHOENIX_TRADE } from "../lib/config.js";
import { usd, price, pct, pnl, tone, when, span, qty as fq, num } from "../lib/format.js";
import { unit, maxPay, breakeven, perpHedge } from "../lib/options.js";
import { QuoteTimer, PayoffChart } from "./Bits.jsx";
import { ConnectModal } from "./Shell.jsx";
import { RiskGate } from "./Risk.jsx";

const TABS = [
  ["buy", "Buy"],
  ["sell", "Sell back"],
  ["write", "Write"],
  ["cover", "Cover"],
];
const KIND = { put: "Put", call: "Capped call" };

/**
 * series   { asset, kind, strike, cap, expiry }
 * row      the pricer's chain row for this series (bid/ask/delta), for estimates
 * held     units of this series the user bought, `paid` their premium in total
 * wrote    { qty, collateral, premiumReceived } of this series the user wrote
 */
export function TradePanel({ series, row, held = 0, paid = 0, wrote = null, initialTab = "buy", initialQty = 1, onDone, showPayoff = true, hideTabs = false, toggle = null }) {
  const wallet = useWallet();
  const { marketOf, vault, toast, refreshAll } = useData();
  const now = useNow();
  const [tab, setTab] = useState(initialTab);
  const [q, setQ] = useState(String(initialQty));
  const [coverShare, setCoverShare] = useState(1);
  const [slippage, setSlippage] = useState(0.01);
  const [quote, setQuote] = useState(null);
  const [qErr, setQErr] = useState(null);
  const [loading, setLoading] = useState(false);
  const [busy, setBusy] = useState(false);
  const [connect, setConnect] = useState(false);
  const [gate, setGate] = useState(false);
  const seq = useRef(0);
  useEffect(() => setTab(initialTab), [initialTab]);
  useEffect(() => setQ(String(initialQty)), [initialQty]);

  const m = marketOf(series.asset);
  const spot = m?.spot;
  const v = vault.data;
  const cutoff = v ? series.expiry - v.saleCutoffSecs : series.expiry - 300;
  const closed = now >= cutoff;
  const expired = now >= series.expiry;
  const wroteQty = wrote?.qty ?? 0;
  const amount = tab === "cover" ? +(wroteQty * coverShare).toFixed(6) : Math.max(0, Number(q) || 0);
  const per = maxPay(series);
  const greeks = spot && m ? unit({ ...series, spot, vol: m.vol, days: (series.expiry - now) / 86400 }) : null;

  // Estimate from the chain until a firm quote arrives.
  const estPerUnit = row ? (tab === "buy" || tab === "cover" ? row.ask : row.bid) : null;
  const perUnit = quote?.perUnit ?? estPerUnit;
  const total = quote?.amount ?? (perUnit != null ? perUnit * amount : null);

  // Fetch a signed quote when connected; refresh as it expires.
  const valid = quote && quote.validUntil - now > 2;
  const need = wallet.publicKey && amount > 0 && !expired && (tab === "cover" || !closed);
  const keyStr = `${tab}|${amount}|${slippage}|${series.asset}|${series.kind}|${series.strike}|${series.cap}|${series.expiry}|${wallet.publicKey?.toBase58()}`;
  useEffect(() => {
    setQuote(null);
    setQErr(null);
  }, [keyStr]);
  useEffect(() => {
    if (!need || valid || loading || busy) return;
    const id = ++seq.current;
    setLoading(true);
    getQuote({ side: tab, trader: wallet.publicKey, key: series, qty: amount, slippage })
      .then((r) => id === seq.current && (setQuote(r), setQErr(null)))
      .catch((e) => id === seq.current && (setQErr(e.message), setQuote(null)))
      .finally(() => id === seq.current && setLoading(false));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [need, valid, keyStr, busy, now]);

  const usdcBal = useData().balances.data?.usdc ?? 0;
  const problem = (() => {
    if (expired) return "This option has expired.";
    if (closed && tab !== "cover") return `Sales close ${span(v?.saleCutoffSecs ?? 300)} before expiry. Covering is still open.`;
    if (v?.paused) return "Trading is paused.";
    if (tab === "sell" && amount > held + 1e-9) return held > 0 ? `You hold ${fq(held)} of this option.` : "You don't hold this option.";
    if (tab === "cover" && wroteQty <= 0) return "You haven't written this option.";
    if (!(amount > 0)) return "Enter a quantity.";
    if (wallet.publicKey && tab === "buy" && total != null && total > usdcBal) return "Not enough USDC. On devnet, use Get test USDC in the wallet menu.";
    if (wallet.publicKey && tab === "write" && per * amount > usdcBal + (total ?? 0)) return `Writing needs ${usd(per * amount)} of USDC as collateral.`;
    if (wallet.publicKey && tab === "cover" && total != null && total > usdcBal + wrote.collateral * coverShare) return "Not enough USDC to buy back.";
    return null;
  })();

  async function execute() {
    if (!wallet.publicKey) return setConnect(true);
    if (!localStorage.getItem("torque.risk")) return setGate(true);
    setBusy(true);
    const label = `${TABS.find((t) => t[0] === tab)[1]} ${fq(amount)} ${series.asset} ${KIND[series.kind].toLowerCase()} ${price(series.strike)}`;
    const t = toast({ kind: "pending", title: label, body: "Confirm in your wallet" });
    try {
      let qq = quote;
      if (!qq || qq.validUntil - Math.floor(Date.now() / 1000) < 4) qq = await getQuote({ side: tab, trader: wallet.publicKey, key: series, qty: amount, slippage });
      const sig = await sendIxs({
        wallet,
        ixs: tradeIxs({ side: tab, owner: wallet.publicKey, quote: qq }),
        onStage: (s) => s === "send" && t.update({ body: "Sending…" }),
      });
      t.update({ kind: "ok", title: tab === "buy" ? `You're protected until ${when(series.expiry)}` : `${label}: done`, body: null, link: explorer("tx", sig) });
      setQuote(null);
      refreshAll();
      onDone?.({ tab, sig });
    } catch (e) {
      t.update({ kind: "error", title: `${label} failed`, body: plain(e) });
    } finally {
      setBusy(false);
    }
  }

  const name = `${series.asset} ${KIND[series.kind]} · Strike ${price(series.strike)}${series.kind === "call" ? ` · Cap ${price(series.cap)}` : ""}`;
  const hedge = greeks && spot ? perpHedge({ delta: greeks.delta * amount * (tab === "write" ? -1 : 1), spot, funding8hPct: m?.phoenix?.funding8hPct ?? 0 }) : null;
  const days = Math.max((series.expiry - now) / 86400, 1 / 24);
  const premiumPaidShare = held > 0 ? paid / held : 0;

  return (
    <div className="card" style={{ padding: 0, gap: 0 }}>
      {hideTabs && toggle && <div style={{ padding: "16px 20px 0" }}>{toggle}</div>}
      {!hideTabs && <div className="tabs" role="tablist" aria-label="Trade">
        {TABS.map(([k, l]) => (
          <button key={k} role="tab" aria-selected={tab === k} onClick={() => setTab(k)}>
            {l}
          </button>
        ))}
      </div>}
      <div className="col" style={{ padding: 20, gap: 14 }}>
        <div className="col" style={{ gap: 2 }}>
          <b>{name}</b>
          <span className="small mu mono">
            Ends {when(series.expiry)} · {expired ? "expired" : `ends in ${span(series.expiry - now)}`}
          </span>
        </div>

        {tab === "cover" ? (
          <div className="col">
            <span className="small mu">You wrote {fq(wroteQty)} · covering {pct(coverShare, 0)}</span>
            <div className="row">
              {[0.25, 0.5, 1].map((s) => (
                <button key={s} className="pill" aria-pressed={coverShare === s} onClick={() => setCoverShare(s)}>
                  {pct(s, 0)}
                </button>
              ))}
            </div>
          </div>
        ) : (
          <div className="field">
            <label htmlFor="tq">Quantity ({series.asset})</label>
            <input id="tq" className="input" type="number" min="0" step="any" value={q} onChange={(e) => setQ(e.target.value)} />
            <span className="small mu mono">
              {tab === "write" ? `${usd(per * amount)} collateral needed` : tab === "sell" ? `You hold ${fq(held)} of this ${KIND[series.kind].toLowerCase()}` : spot ? `≈ ${usd(spot * amount)} of ${series.asset}` : ""}
            </span>
          </div>
        )}

        <div className="between" style={{ alignItems: "flex-end" }}>
          <div className="col" style={{ gap: 0 }}>
            <span className="label">{{ buy: "You pay", sell: "Vault pays you now", write: "You receive now", cover: "Cost to buy back" }[tab]}</span>
            <span className="fig" style={{ fontSize: 30 }}>{total != null ? usd(total) : "—"}</span>
            <span className="small mu mono">{perUnit != null ? `${usd(perUnit, perUnit < 1 ? 4 : 2)} per ${series.asset} · USDC` : ""}</span>
          </div>
          {need && <QuoteTimer validUntil={quote?.validUntil} now={now} loading={loading && !quote} />}
          {!wallet.publicKey && <span className="ring">Estimate · connect for a firm quote</span>}
        </div>

        {qErr && <div className="notice neg" role="alert">{qErr}</div>}

        <div className="col" style={{ gap: 6 }}>
          {tab === "buy" && total != null && (
            <>
              <div className="kv"><span>Max loss</span><span>{usd(total)}</span></div>
              <div className="kv"><span>Max payout</span><span>{usd(per * amount)}</span></div>
              <div className="kv"><span>Breakeven at expiry</span><span>{price(breakeven(series, perUnit ?? 0))}</span></div>
              <span className="small mu">
                {series.kind === "put" ? `Pays you if ${series.asset} ends below ${price(series.strike)}.` : `Pays you if ${series.asset} ends above ${price(series.strike)}, up to ${price(series.cap)}.`}
              </span>
            </>
          )}
          {tab === "sell" && total != null && (
            <>
              <div className="kv"><span>Protection after sale</span><span>{held - amount > 1e-9 ? `${fq(held - amount)} ${series.asset}` : "None"}</span></div>
              {premiumPaidShare > 0 && (
                <div className="kv"><span>P&amp;L if you sell now</span><span className={tone(total - premiumPaidShare * amount)}>{pnl(total - premiumPaidShare * amount)}</span></div>
              )}
            </>
          )}
          {tab === "write" && total != null && (
            <>
              <div className="kv"><span>Collateral locked</span><span>{usd(per * amount)}</span></div>
              <div className="kv"><span>Max loss</span><span>{usd(per * amount - total)}</span></div>
              <div className="kv"><span>Yield for {span(series.expiry - now)}</span><span>{pct(total / (per * amount || 1), 2)}</span></div>
              <div className="kv"><span>Annualised (simple, not a promise)</span><span>≈ {pct((total / (per * amount || 1)) * (365 / days), 0)}</span></div>
              {greeks && <div className="kv"><span>Chance of ending in the money (est.)</span><span>≈ {pct(Math.abs(greeks.delta), 0)}</span></div>}
              <div className="notice warn">
                <p className="small">
                  If {series.asset} ends {series.kind === "put" ? `below ${price(series.strike)}` : `above ${price(series.strike)}`}, you pay the difference from your collateral
                  {series.kind === "put" ? (
                    <> (at {price(series.strike * 0.85)} you pay {usd(series.strike * 0.15 * amount)} and keep the {usd(total)} premium).</>
                  ) : (
                    <>, up to {usd(per * amount)}.</>
                  )}
                </p>
              </div>
            </>
          )}
          {tab === "cover" && total != null && wrote && (
            <>
              <div className="kv"><span>Collateral released</span><span>{usd(wrote.collateral * coverShare)}</span></div>
              <div className="kv"><span>Premium received on this part</span><span>{usd(wrote.premiumReceived * coverShare)}</span></div>
              <div className="kv"><span>P&amp;L on this part</span><span className={tone(wrote.premiumReceived * coverShare - total)}>{pnl(wrote.premiumReceived * coverShare - total)}</span></div>
              <div className="kv"><span>Still locked</span><span>{usd(wrote.collateral * (1 - coverShare))}</span></div>
              <span className="small mu">Close the same share of your Phoenix hedge, if you have one.</span>
            </>
          )}
        </div>

        {showPayoff && spot && perUnit != null && amount > 0 && (tab === "buy" || tab === "write") && (
          <PayoffChart series={series} premium={perUnit * amount} qty={amount} side={tab === "buy" ? 1 : -1} spot={spot} height={170} />
        )}

        <details>
          <summary>
            <span>Price limit</span>
            <span className="mono small mu">{pct(slippage, 1)}</span>
          </summary>
          <div className="col" style={{ marginTop: 8 }}>
            <span className="small mu">
              {tab === "buy" || tab === "cover" ? "Most you will pay" : "Least you will accept"}
              {quote ? `: ${usd(quote.limit)}` : ""}. The program rejects the trade if the price moves past this.
            </span>
            <div className="row">
              {[0.005, 0.01, 0.02].map((s) => (
                <button key={s} className="pill" aria-pressed={slippage === s} onClick={() => setSlippage(s)}>
                  {pct(s, 1)}
                </button>
              ))}
            </div>
          </div>
        </details>

        {hedge && (tab === "buy" || tab === "write") && Math.abs(hedge.size) > 0 && (
          <details>
            <summary>
              <span>{tab === "buy" ? "Also hedge with a perp (optional)" : "Pair with a perp hedge"}</span>
            </summary>
            <div className="col" style={{ marginTop: 8, gap: 6 }}>
              <span className="small mu">{tab === "buy" ? "Offsets this option's delta." : "Turns your cover into a stop-loss."}</span>
              <div className="kv"><span>Phoenix position</span><span>{hedge.size > 0 ? "Long" : "Short"} {num(Math.abs(hedge.size), Math.abs(hedge.size) < 1 ? 4 : 2)} {series.asset}</span></div>
              <div className="kv"><span>Margin at {hedge.leverage}×</span><span>{usd(hedge.margin)}</span></div>
              <div className="kv"><span>Liquidation price (est.)</span><span>{price(hedge.liq)}</span></div>
              <div className="kv"><span>Funding per day (est.)</span><span>{hedge.fundingPerDay >= 0 ? `receive ${usd(hedge.fundingPerDay)}` : `pay ${usd(-hedge.fundingPerDay)}`}</span></div>
              <span className="small warn">A perp can lose more than the option premium. It is separate from your option.</span>
              <a className="btn small" href={PHOENIX_TRADE(m?.phoenix?.symbol ?? series.asset)} target="_blank" rel="noreferrer">Open on Phoenix ↗</a>
            </div>
          </details>
        )}

        <details>
          <summary><span>Fees and route</span></summary>
          <div className="col" style={{ marginTop: 8, gap: 6 }}>
            <div className="kv"><span>{tab === "buy" ? "Seller" : tab === "sell" ? "Buyer" : "Counterparty"}</span><span>Torque vault</span></div>
            <div className="kv"><span>Fee</span><span>Included in price</span></div>
            <div className="kv"><span>Network fee</span><span>≈ 0.00001 SOL</span></div>
          </div>
        </details>

        {problem && wallet.publicKey && <div className="notice warn" role="status">{problem}</div>}
        <button className="btn primary block" style={{ minHeight: 52, fontSize: 16 }} disabled={busy || (wallet.publicKey && (Boolean(problem) || !quote))} onClick={execute}>
          {!wallet.publicKey
            ? "Connect wallet"
            : busy
              ? "Confirm in your wallet…"
              : {
                  buy: `Protect · pay ${total != null ? usd(total) : "…"}`,
                  sell: `Sell back · receive ${total != null ? usd(total) : "…"}`,
                  write: `Write ${series.kind === "put" ? "put" : "call"} · lock ${usd(per * amount)}`,
                  cover: `Cover · pay ${total != null ? usd(total) : "…"}`,
                }[tab]}
        </button>
        {tab === "write" && <Link to="/risk" className="small">Risks of writing</Link>}
      </div>
      {connect && <ConnectModal onClose={() => setConnect(false)} />}
      {gate && (
        <RiskGate
          onAccept={() => {
            localStorage.setItem("torque.risk", "1");
            setGate(false);
            execute();
          }}
          onClose={() => setGate(false)}
        />
      )}
    </div>
  );
}
