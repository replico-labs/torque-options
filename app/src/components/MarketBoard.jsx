import { Link } from "react-router-dom";
import { useData } from "../lib/store.jsx";
import { ASSETS, GROUPS } from "../lib/config.js";
import { price, change, pct, usd } from "../lib/format.js";
import { unit } from "../lib/options.js";
import { Avatar, Skel } from "./Bits.jsx";

/**
 * An estimate of what covering protection pays this week: a put about 10%
 * below today's price, 7 days out, at fair value for the market's volatility,
 * as a share of the USDC it locks. The live quote on the market page is firm.
 */
const weekYield = (m) => {
  if (!(m?.spot > 0) || !(m?.vol > 0)) return null;
  const strike = m.spot * 0.9;
  return unit({ kind: "put", strike, spot: m.spot, vol: m.vol, days: 7 }).value / strike;
};

/** Live markets as a table. `only` limits it to some symbols; `grouped` adds Crypto / Stocks headings. */
export default function MarketBoard({ only, grouped = false }) {
  const { markets } = useData();
  const rows = (markets.data ?? []).filter((m) => !only || only.includes(m.asset));
  if (only) rows.sort((a, b) => only.indexOf(a.asset) - only.indexOf(b.asset));
  const sections = grouped ? GROUPS.map(([g, label]) => [label, rows.filter((m) => (m.group ?? ASSETS[m.asset]?.group) === g)]) : [[null, rows]];

  if (!markets.data) return markets.error ? <div className="notice warn"><span>Prices are unavailable right now. Try again in a minute.</span></div> : <Skel h={260} />;
  return (
    <div className="tablewrap">
      <table>
        <thead>
          <tr>
            <th>Market</th>
            <th className="num">Price</th>
            <th className="num">24h</th>
            <th className="num hide-sm" title="A put about 10% below today's price, ending in a week, as a share of the USDC it locks. Estimate; the market page gives firm quotes.">Earn this week (est.)</th>
            <th className="num hide-sm">Phoenix volume 24h</th>
            <th />
          </tr>
        </thead>
        <tbody>
          {sections.map(([label, list]) => [
            label && list.length ? (
              <tr key={`h-${label}`}><td colSpan="6" className="label" style={{ paddingTop: 18 }}>{label}</td></tr>
            ) : null,
            ...list.map((m) => {
              const y = weekYield(m);
              return (
                <tr key={m.asset}>
                  <td>
                    <Link to={`/market/${m.asset}`} className="row" style={{ gap: 10, flexWrap: "nowrap", color: "inherit", textDecoration: "none" }}>
                      <Avatar asset={m.asset} />
                      <span><b>{m.asset}</b> <span className="mu small">{m.name ?? ASSETS[m.asset]?.name}</span></span>
                    </Link>
                  </td>
                  <td className="num mono">{price(m.spot)}</td>
                  <td className={`num mono ${m.change24h >= 0 ? "pos" : "neg"}`}>{change(m.change24h)}</td>
                  <td className="num mono pos hide-sm">{y != null ? `≈ ${pct(y, 2)}` : "—"}</td>
                  <td className="num mono hide-sm">{m.phoenix?.dayVolumeUsd != null ? usd(m.phoenix.dayVolumeUsd, 0) : "—"}</td>
                  <td className="num"><Link className="btn small" to={`/market/${m.asset}`}>Open</Link></td>
                </tr>
              );
            }),
          ])}
        </tbody>
      </table>
    </div>
  );
}
