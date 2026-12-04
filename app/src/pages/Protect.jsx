import { useMemo, useState } from "react";
import { Link, useNavigate } from "react-router-dom";
import { useData, useNow } from "../lib/store.jsx";
import { useChain } from "../lib/hooks.js";
import { ASSETS } from "../lib/config.js";
import { usd, price, pct, when } from "../lib/format.js";
import { AssetPicker, Skel } from "../components/Bits.jsx";

/** Duration chips map to listed expiries (hourly ones for the demo, then weekly Fridays). */
const DURATIONS = [
  { label: "1 hour", pick: (xs, now) => xs.find((e) => e - now <= 2 * 3600) },
  { label: "4 hours", pick: (xs, now) => xs.find((e) => e - now > 3 * 3600 && e - now <= 6 * 3600) },
  { label: "1 week", pick: (xs, now) => xs.find((e) => e - now > 2 * 86400) },
  { label: "2 weeks", pick: (xs, now) => xs.filter((e) => e - now > 2 * 86400)[1] },
  { label: "3 weeks", pick: (xs, now) => xs.filter((e) => e - now > 2 * 86400)[2] },
];

export default function Protect() {
  const now = useNow(5000);
  const nav = useNavigate();
  const { marketOf } = useData();
  const [asset, setAsset] = useState("SOL");
  const [held, setHeld] = useState("100");
  const [level, setLevel] = useState(90);
  const [dur, setDur] = useState(2);
  const chain = useChain(asset);
  const m = marketOf(asset);
  const spot = chain.data?.spot ?? m?.spot;

  const choice = useMemo(() => {
    const expiry = DURATIONS[dur].pick(chain.expiries, now);
    if (!expiry || !spot) return { expiry };
    const rows = chain.rowsFor(expiry).filter((r) => r.strike <= spot * 1.0001);
    const target = (spot * level) / 100;
    const row = rows.reduce((a, b) => (Math.abs(b.strike - target) < Math.abs(a.strike - target) ? b : a), rows[0]);
    return { expiry, row };
  }, [chain.data, dur, level, spot, now]);

  const qty = Math.max(0, Number(held) || 0);
  const row = choice.row;
  const cost = row ? row.put.ask * qty : null;
  const strike = row?.strike;
  const ex = strike ? strike * 0.85 : null;

  return (
    <main>
      <section className="page">
        <div className="hero">
          <div className="col" style={{ flex: "1 1 420px", gap: 20 }}>
            <span className="label ac lede">Options on Solana · paid in USDC</span>
            <h1 className="h1">Protect what you hold without selling it.</h1>
            <p className="mu lede" style={{ fontSize: 18, maxWidth: "46ch" }}>
              Choose a price. If your asset ends below it, you are paid the difference in USDC. You always know the most it can cost.
            </p>
            <div className="row lede" style={{ gap: 8 }}>
              {Object.keys(ASSETS).map((a) => (
                <span key={a} className="chip">{a}</span>
              ))}
              <span className="chip">Stocks and commodities: not yet live</span>
            </div>
          </div>

          <div className="card" style={{ flex: "1 1 440px", maxWidth: 560, padding: 24, gap: 16 }}>
            <div className="between">
              <span className="label">Protection calculator</span>
              <span className="small mu">Estimate. You sign a firm quote at checkout.</span>
            </div>
            <div className="row" style={{ gap: 10, alignItems: "flex-start" }}>
              <div className="field" style={{ flex: "1 1 180px" }}>
                <span className="lab">Asset</span>
                <AssetPicker value={asset} onChange={setAsset} />
              </div>
              <div className="field" style={{ flex: "1 1 160px" }}>
                <label htmlFor="held">I hold ({asset})</label>
                <input id="held" className="input" type="number" min="0" step="any" value={held} onChange={(e) => setHeld(e.target.value)} />
                <span className="small mu mono">≈ {spot ? usd(spot * qty) : "—"}</span>
              </div>
            </div>
            <div className="col">
              <div className="between" style={{ alignItems: "baseline" }}>
                <label htmlFor="lvl" className="small mu">Protected price</label>
                <span>
                  <b className="fig" style={{ fontSize: 20 }}>{strike ? price(strike) : "—"}</b>{" "}
                  <span className="mono small mu">{strike && spot ? `${pct(1 - strike / spot, 1)} below today` : ""}</span>
                </span>
              </div>
              <input id="lvl" type="range" min="70" max="100" step="1" value={level} onChange={(e) => setLevel(Number(e.target.value))} aria-valuetext={strike ? price(strike) : undefined} />
            </div>
            <div className="col" style={{ gap: 6 }}>
              <span className="small mu">How long</span>
              <div className="row" style={{ gap: 6 }}>
                {DURATIONS.map((d, i) => {
                  const e = d.pick(chain.expiries, now);
                  return (
                    <button key={d.label} type="button" className="pill" aria-pressed={dur === i} disabled={!e} title={e ? `Ends ${when(e)}` : "Not listed right now"} onClick={() => setDur(i)}>
                      {d.label}
                    </button>
                  );
                })}
              </div>
              <span className="mono small mu">{choice.expiry ? `Ends ${when(choice.expiry)}` : ""}</span>
            </div>
            <div className="divider" />
            {chain.error && !chain.data ? (
              <div className="notice warn">{chain.error.message}</div>
            ) : !row ? (
              <div className="col"><Skel h={24} /><Skel h={40} w="50%" /></div>
            ) : (
              <div className="col" style={{ gap: 6 }}>
                <span style={{ fontSize: 18, fontWeight: 700 }}>
                  Pays up to <span className="mono ac">{usd(strike * qty)}</span> if {asset} ends below <span className="mono">{price(strike)}</span>
                </span>
                <span className="small mu">
                  For example, if {asset} ends at {price(ex)} you receive {usd((strike - ex) * qty)} in USDC. If it ends above {price(strike)}, you receive nothing and your cost is the premium.
                </span>
                <div className="between" style={{ alignItems: "flex-end", marginTop: 6 }}>
                  <div className="col" style={{ gap: 0 }}>
                    <span className="label">Cost · your max loss</span>
                    <span className="fig" style={{ fontSize: 30 }}>{usd(cost)}</span>
                    <span className="mono small mu">{spot && qty ? `${pct(cost / (spot * qty), 2)} of your holding` : ""}</span>
                  </div>
                  <button
                    className="btn primary"
                    style={{ minHeight: 52, padding: "0 28px", fontSize: 16 }}
                    disabled={!qty}
                    onClick={() => nav(`/market/${asset}?expiry=${choice.expiry}&strike=${strike}&kind=put&qty=${qty}&tab=buy`)}
                  >
                    Protect
                  </button>
                </div>
              </div>
            )}
          </div>
        </div>

        <div className="grid g3">
          <Card title="Buyers" body="Cap your downside on something you already hold." to="/" cta="Protect →" />
          <Card title="Writers" body="Get paid a premium now for USDC you lock as collateral." to="/earn" cta="See yield offers →" />
          <Card title="Liquidity providers" body="Fund the vault that sells protection. Returns are not guaranteed." to="/vault" cta="Open the vault →" />
        </div>
        <span className="small mu">
          Prefer a perp? <Link to="/hedge">Compare a Phoenix short with a put in the hedge planner →</Link>
        </span>

        <h2 className="h2" style={{ marginTop: 24 }}>How it works</h2>
        <div className="steps">
          {[
            ["Quote", "Pick a price to protect. A signed quote holds for 30 seconds."],
            ["Buy", "Pay the premium in USDC. That is the most you can lose."],
            ["Vault hedges", "The vault offsets its risk with perps on Phoenix."],
            ["Settle and claim", "The price is averaged over 1 hour. Claim any payout in USDC."],
          ].map(([t, b], i) => (
            <div key={t} className="card tight">
              <span className="step-n">Step {i + 1}</span>
              <b className="h3">{t}</b>
              <span className="mu">{b}</span>
            </div>
          ))}
        </div>

        <div className="grid g3" style={{ marginTop: 8 }}>
          {[
            ["Worst case reserved", "The maximum payout of every option the vault sells is set aside before the sale."],
            ["A fair settlement price", "Averaged over an hour and cross-checked with Phoenix."],
            ["A hedge you can see", "The vault's hedge position is visible on chain. On devnet this is coming soon."],
          ].map(([t, b]) => (
            <div key={t} className="col" style={{ gap: 4, borderTop: "1px solid var(--line)", paddingTop: 12 }}>
              <b>✓ {t}</b>
              <span className="small mu">{b}</span>
            </div>
          ))}
        </div>
      </section>
    </main>
  );
}

const Card = ({ title, body, to, cta }) => (
  <div className="card">
    <b className="h3">{title}</b>
    <span className="mu">{body}</span>
    <Link to={to} style={{ fontWeight: 700 }}>{cta}</Link>
  </div>
);
