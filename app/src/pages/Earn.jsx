import { useMemo, useState } from "react";
import { useData, useNow, usePoll } from "../lib/store.jsx";
import { usePortfolio } from "../lib/hooks.js";
import { api } from "../lib/api.js";
import { ASSETS } from "../lib/config.js";
import { usd, price, pct, when } from "../lib/format.js";
import { Skel, Sheet } from "../components/Bits.jsx";
import { TradePanel } from "../components/TradePanel.jsx";

const KIND = { put: "Put", call: "Capped call" };

export default function Earn() {
  const now = useNow(10_000);
  const pf = usePortfolio();
  const chains = usePoll(async () => Promise.all(Object.keys(ASSETS).map((a) => api.chain(a).catch(() => null))), 30_000);
  const [asset, setAsset] = useState("All");
  const [type, setType] = useState("all");
  const [exp, setExp] = useState("any");
  const [dist, setDist] = useState(0);
  const [sort, setSort] = useState("yield");
  const [pick, setPick] = useState(null);

  const offers = useMemo(() => {
    const out = [];
    for (const c of chains.data ?? []) {
      if (!c) continue;
      for (const r of c.rows) {
        for (const kind of ["put", "call"]) {
          const q = kind === "put" ? r.put : r.call;
          const coll = kind === "put" ? r.strike : r.call.cap - r.strike;
          if (!(q.bid > 0) || !(coll > 0)) continue;
          const days = (r.expiry - now) / 86400;
          const y = q.bid / coll;
          out.push({ asset: c.asset, kind, strike: r.strike, cap: kind === "call" ? r.call.cap : 0, expiry: r.expiry, spot: c.spot, from: r.strike / c.spot - 1, bid: q.bid, row: q, coll, y, ann: y * (365 / Math.max(days, 1 / 24)), itm: Math.abs(q.delta), days });
        }
      }
    }
    return out;
  }, [chains.data, now]);
  const weekly = [...new Set(offers.filter((o) => o.days > 2).map((o) => o.expiry))].sort();
  const list = offers
    .filter((o) => (asset === "All" || o.asset === asset) && (type === "all" || o.kind === type) && (exp === "any" || o.expiry === Number(exp)) && Math.abs(o.from) >= dist && o.days > 0.5)
    .filter((o) => (o.kind === "put" ? o.strike <= o.spot : o.strike >= o.spot))
    .sort((a, b) => (sort === "yield" ? b.y - a.y : a.itm - b.itm))
    .slice(0, 30);

  return (
    <main className="page">
      <div className="col" style={{ gap: 6 }}>
        <h1 className="h2">Earn: write options</h1>
        <div className="notice">
          <div className="col" style={{ gap: 4 }}>
            <b>How writing works: get paid now, collateral locked, cover anytime.</b>
            <span className="small mu">
              You lock USDC and receive the premium at once. If the option ends in the money, the payout comes from your collateral, so you can lose most of it. Covering early costs the current price, which may be more than you received.
            </span>
          </div>
        </div>
      </div>

      <div className="row" style={{ gap: 16, alignItems: "flex-end" }}>
        <Filter label="Asset" value={asset} set={setAsset} opts={[["All", "All"], ...Object.keys(ASSETS).map((a) => [a, a])]} />
        <Filter label="Type" value={type} set={setType} opts={[["all", "Put and call"], ["put", "Put"], ["call", "Capped call"]]} />
        <Filter label="Expiry" value={exp} set={setExp} opts={[["any", "Any"], ...weekly.map((e) => [String(e), when(e, { time: false })])]} />
        <Filter label="Minimum distance from spot" value={dist} set={setDist} opts={[[0, "Any"], [0.05, "5%"], [0.1, "10%"], [0.2, "20%"]]} />
        <div className="seg" role="group" aria-label="Sort" style={{ marginLeft: "auto" }}>
          <button aria-pressed={sort === "yield"} onClick={() => setSort("yield")}>Highest yield</button>
          <button aria-pressed={sort === "safe"} onClick={() => setSort("safe")}>Safest</button>
        </div>
      </div>

      {!chains.data ? (
        <Skel h={300} />
      ) : (
        <div className="tablewrap">
          <table>
            <thead>
              <tr>
                <th>Offer</th><th>Expiry</th><th className="num">From spot</th><th className="num">Premium / unit</th><th className="num">Collateral / unit</th><th className="num">Yield (period)</th><th className="num">Annualised</th><th className="num">In the money (est.)</th><th />
              </tr>
            </thead>
            <tbody>
              {list.map((o) => (
                <tr key={`${o.asset}${o.kind}${o.strike}${o.expiry}`}>
                  <td><b>{o.asset} {KIND[o.kind]}{o.kind === "call" ? <span className="mu"> (cap {price(o.cap)})</span> : null} {price(o.strike)}</b></td>
                  <td className="mono" style={{ whiteSpace: "nowrap" }}>{when(o.expiry, { time: o.days < 2 })}</td>
                  <td className="num">{pct(Math.abs(o.from), 1)}</td>
                  <td className="num">{usd(o.bid, o.bid < 1 ? 4 : 2)}</td>
                  <td className="num">{usd(o.coll)}</td>
                  <td className="num">{pct(o.y, 2)}</td>
                  <td className="num">≈ {pct(o.ann, 0)}</td>
                  <td className="num">≈ {pct(o.itm, 0)}</td>
                  <td><button className="btn small primary" onClick={() => setPick(o)}>Write</button></td>
                </tr>
              ))}
              {!list.length && <tr><td colSpan="9" className="mu">No offers match these filters.</td></tr>}
            </tbody>
          </table>
          <div className="small mu" style={{ padding: "10px 12px" }}>"In the money" is estimated from delta. Annualised figures are simple projections, not a promise.</div>
        </div>
      )}

      {pick && (
        <Sheet label="Trade" onClose={() => setPick(null)}>
            <TradePanel
              series={{ asset: pick.asset, kind: pick.kind, strike: pick.strike, cap: pick.cap, expiry: pick.expiry }}
              row={pick.row}
              wrote={pf.data?.written.find((w) => w.series.asset === pick.asset && w.series.kind === pick.kind && w.series.strike === pick.strike && w.series.expiry === pick.expiry) ?? null}
              initialTab="write"
              initialQty={1}
              onDone={() => (setPick(null), pf.reload())}
            />
        </Sheet>
      )}
    </main>
  );
}

const Filter = ({ label, value, set, opts }) => (
  <div className="field">
    <span className="lab">{label}</span>
    <div className="seg" role="group" aria-label={label}>
      {opts.map(([v, l]) => (
        <button key={String(v)} aria-pressed={String(value) === String(v)} onClick={() => set(v)}>{l}</button>
      ))}
    </div>
  </div>
);
