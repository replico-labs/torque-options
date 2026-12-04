import { useMemo, useState } from "react";
import { Link } from "react-router-dom";
import { useData, usePoll } from "../lib/store.jsx";
import { useChain } from "../lib/hooks.js";
import { api } from "../lib/api.js";
import { PHOENIX_TRADE } from "../lib/config.js";
import { usd, price, pct, pnl, tone, when, num } from "../lib/format.js";
import { perpHedge, unit } from "../lib/options.js";
import { AssetPicker, Skel } from "../components/Bits.jsx";

const LEVERAGE = [2, 3, 5];
const PUT_LEVEL = 0.94;
const WEEK = 7 * 86400;

/**
 * Hedge planner: what a Phoenix short would take to offset a holding, next to
 * a put, and how each would have done over the past four weeks.
 */
export default function HedgePlanner() {
  const { marketOf } = useData();
  const [asset, setAsset] = useState("SOL");
  const [held, setHeld] = useState("100");
  const [lev, setLev] = useState(3);
  const m = marketOf(asset);
  const spot = m?.spot;
  const q = Math.max(Number(held) || 0, 0);
  const funding8hPct = m?.phoenix?.funding8hPct ?? 0;
  const perp = spot ? perpHedge({ delta: q, spot, leverage: lev, funding8hPct }) : null;

  // A live put to compare with: the listed weekly-ish expiry and the strike nearest 94% of spot.
  const chain = useChain(asset);
  const put = useMemo(() => {
    if (!chain.data || !spot) return null;
    const now = Date.now() / 1000;
    const exps = chain.expiries.filter((e) => e - now > 2 * 86400);
    const e = exps.find((x) => x - now >= 6 * 86400) ?? exps.at(-1);
    if (!e) return null;
    const rows = chain.rowsFor(e);
    const r = rows.reduce((a, b) => (Math.abs(b.strike - spot * PUT_LEVEL) < Math.abs(a.strike - spot * PUT_LEVEL) ? b : a), rows[0]);
    return r ? { expiry: e, strike: r.strike, ask: r.put.ask, days: (e - now) / 86400 } : null;
  }, [chain.data, chain.expiries, spot]);

  const hist = usePoll(() => api.history(asset, 30), 900_000, [asset]);
  const weeks = useMemo(() => {
    const pts = hist.data?.points;
    if (!pts?.length || !m) return null;
    const at = (t) => pts.reduce((a, b) => (Math.abs(b.t - t) < Math.abs(a.t - t) ? b : a)).price;
    const end = pts.at(-1).t;
    const out = [];
    for (let i = 4; i >= 1; i--) {
      const t1 = end - (i - 1) * WEEK,
        t0 = t1 - WEEK;
      if (t0 < pts[0].t - 3600) continue;
      const s0 = at(t0),
        s1 = at(t1);
      const unhedged = q * (s1 - s0);
      // The short gains what the holding loses. Shorts receive positive funding (today's rate, start notional).
      const fundingWeek = q * s0 * (funding8hPct / 100) * 3 * 7;
      const shortPerp = unhedged + q * (s0 - s1) + fundingWeek;
      const K = s0 * PUT_LEVEL;
      const premium = unit({ kind: "put", strike: K, spot: s0, vol: m.vol, days: 7 }).value * q;
      const withPut = unhedged - premium + q * Math.max(0, K - s1);
      out.push({ t0, move: s1 / s0 - 1, unhedged, shortPerp, withPut });
    }
    return out;
  }, [hist.data, q, funding8hPct, m]);

  const putCost = put ? put.ask * q : null;

  return (
    <main className="page" style={{ maxWidth: 1100 }}>
      <div className="col" style={{ gap: 6 }}>
        <h1 className="h2">Hedge planner</h1>
        <span className="mu">A perp can offset price moves instead of, or alongside, a put.</span>
      </div>

      <div className="row" style={{ gap: 16, alignItems: "stretch" }}>
        <div className="card" style={{ flex: "1 1 280px" }}>
          <div className="field">
            <span className="lab">Asset</span>
            <AssetPicker value={asset} onChange={setAsset} />
          </div>
          <div className="field">
            <label htmlFor="h">I hold ({asset})</label>
            <input id="h" className="input" type="number" min="0" step="any" value={held} onChange={(e) => setHeld(e.target.value)} />
            <span className="small mu mono">≈ {spot ? usd(spot * q) : "—"}</span>
          </div>
          <div className="field">
            <span className="lab">Leverage</span>
            <div className="seg" role="group" aria-label="Leverage">
              {LEVERAGE.map((l) => (
                <button key={l} aria-pressed={lev === l} onClick={() => setLev(l)}>{l}×</button>
              ))}
            </div>
          </div>
        </div>

        <div className="card" style={{ flex: "2 1 420px" }}>
          <span className="label">Short on Phoenix</span>
          {!perp ? (
            <Skel h={140} />
          ) : (
            <>
              <div className="kv"><span>Phoenix short</span><span>{num(q, q % 1 ? 2 : 0)} {asset}</span></div>
              <div className="kv"><span>Notional</span><span>{usd(perp.notional)}</span></div>
              <div className="kv"><span>Margin at {lev}×</span><span>{usd(perp.margin)}</span></div>
              <div className="kv"><span>Liquidation price (est.)</span><span>{price(perp.liq)}</span></div>
              <div className="kv">
                <span>Funding (est.)</span>
                <span className={tone(perp.fundingPerDay)}>{perp.fundingPerDay >= 0 ? "receive" : "pay"} {usd(Math.abs(perp.fundingPerDay))} / day</span>
              </div>
              <span className="small mu">Funding at Phoenix's current 8-hour rate ({m?.phoenix ? `${num(funding8hPct, 4)}%` : "unavailable"}); it changes every hour.</span>
              <div className="notice warn"><span>A short can be liquidated if {asset} rises. A put cannot.</span></div>
              <a className="btn small" style={{ alignSelf: "flex-start" }} href={PHOENIX_TRADE(m?.phoenix?.symbol ?? asset)} target="_blank" rel="noreferrer">Open on Phoenix ↗</a>
            </>
          )}
        </div>

        <div className="card" style={{ flex: "1 1 280px" }}>
          <span className="label">Or a put</span>
          {!put ? (
            <Skel h={140} />
          ) : (
            <>
              <div className="kv"><span>Strike</span><span>{price(put.strike)}</span></div>
              <div className="kv"><span>Ends</span><span>{when(put.expiry, { time: false })}</span></div>
              <div className="kv"><span>Cost · max loss</span><span>{usd(putCost)}</span></div>
              <div className="kv"><span>Margin, liquidation</span><span>None</span></div>
              <span className="small mu">Keeps the upside. Pays below {price(put.strike)}; above it you lose only the premium.</span>
              <Link className="btn small primary" style={{ alignSelf: "flex-start" }} to={`/market/${asset}?expiry=${put.expiry}&strike=${put.strike}&kind=put&qty=${q || 1}&tab=buy`}>
                Price this put
              </Link>
            </>
          )}
        </div>
      </div>

      <div className="col" style={{ gap: 6 }}>
        <h2 className="h3">Past four weeks compared</h2>
        <span className="small mu">
          {num(q, q % 1 ? 2 : 0)} {asset}, week by week from CoinGecko prices. The put is {pct(PUT_LEVEL, 0)} of the week's starting price, priced with today's volatility; funding at today's rate. Estimates, not results.
        </span>
      </div>
      {!weeks ? (
        hist.error ? <div className="notice warn">{hist.error.message}</div> : <Skel h={200} />
      ) : (
        <div className="tablewrap">
          <table>
            <thead>
              <tr><th>Week from</th><th className="num">{asset} move</th><th className="num">Unhedged</th><th className="num">Short perp</th><th className="num">Put at {pct(PUT_LEVEL, 0)}</th></tr>
            </thead>
            <tbody>
              {weeks.map((w) => (
                <tr key={w.t0}>
                  <td className="mono">{when(w.t0, { time: false })}</td>
                  <td className="num">{w.move >= 0 ? "+" : ""}{pct(w.move, 1)}</td>
                  <td className={`num ${tone(w.unhedged)}`}>{pnl(w.unhedged, 0)}</td>
                  <td className={`num ${tone(w.shortPerp)}`}>{pnl(w.shortPerp, 0)}</td>
                  <td className={`num ${tone(w.withPut)}`}>{pnl(w.withPut, 0)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
      <span className="small mu">
        The short locks today's price in both directions. The put gives up its premium but keeps the gains. The vault does the first for itself: it sells puts and offsets the risk on Phoenix.
      </span>
    </main>
  );
}
