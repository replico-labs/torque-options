import { useEffect, useMemo, useState } from "react";
import { useNavigate, useParams, useSearchParams } from "react-router-dom";
import { useData, useNow, usePoll } from "../lib/store.jsx";
import { useChain, usePortfolio, useMedia, PHONE } from "../lib/hooks.js";
import { api } from "../lib/api.js";
import { ASSETS, PHOENIX_TRADE } from "../lib/config.js";
import { usd, price, pct, change, when, span, expiryLabel, num } from "../lib/format.js";
import { AssetPicker, PayoffChart, PriceChart, Skel, Sheet } from "../components/Bits.jsx";
import { TradePanel } from "../components/TradePanel.jsx";

export default function Market() {
  const { asset: a = "SOL" } = useParams();
  const asset = ASSETS[a.toUpperCase()] ? a.toUpperCase() : "SOL";
  const [sp] = useSearchParams();
  const nav = useNavigate();
  const now = useNow(5000);
  const { marketOf, onchainMarkets, vault } = useData();
  const chain = useChain(asset);
  const portfolio = usePortfolio();
  const m = marketOf(asset);
  const spot = chain.data?.spot ?? m?.spot;
  const [days, setDays] = useState(1);
  const hist = usePoll(() => api.history(asset, days), 120_000, [asset, days]);
  const [mode, setMode] = useState("simple");
  const [expiry, setExpiry] = useState(Number(sp.get("expiry")) || null);
  const [kind, setKind] = useState(sp.get("kind") || "put");
  const [strike, setStrike] = useState(Number(sp.get("strike")) || null);
  const [tab, setTab] = useState(sp.get("tab") || "buy");
  const [qty] = useState(Number(sp.get("qty")) || 1);
  const phone = useMedia(PHONE);
  const [sheet, setSheet] = useState(() => Boolean(sp.get("tab")));

  // Default to the first weekly expiry and the strike nearest spot.
  useEffect(() => {
    if (!chain.expiries.length) return;
    if (!expiry || !chain.expiries.includes(expiry)) setExpiry(chain.expiries.find((e) => e - now > 2 * 86400) ?? chain.expiries[0]);
  }, [chain.expiries]); // eslint-disable-line react-hooks/exhaustive-deps
  const rows = expiry ? chain.rowsFor(expiry) : [];
  const atm = rows.length && spot ? rows.reduce((x, y) => (Math.abs(y.strike - spot) < Math.abs(x.strike - spot) ? y : x)) : null;
  useEffect(() => {
    if (rows.length && !rows.some((r) => r.strike === strike)) setStrike(atm?.strike ?? null);
  }, [expiry, rows.length]); // eslint-disable-line react-hooks/exhaustive-deps
  const row = rows.find((r) => r.strike === strike);
  const series = row && { asset, kind, strike: row.strike, cap: kind === "call" ? row.call.cap : 0, expiry };
  const pick = (r, k, t) => {
    setStrike(r.strike);
    setKind(k);
    if (t) setTab(t);
  };

  const onchain = onchainMarkets.data?.find((x) => x.asset === asset);
  const capped = onchain && onchain.reserved >= onchain.cap * 0.999;
  const paused = vault.data?.paused || (onchain && !onchain.enabled);
  const mine = useMemo(() => {
    if (!series || !portfolio.data) return {};
    const same = (s) => s.asset === series.asset && s.kind === series.kind && Math.abs(s.strike - series.strike) < 1e-6 && s.expiry === series.expiry && Math.abs(s.cap - series.cap) < 1e-6;
    const b = portfolio.data.bought.find((p) => same(p.series));
    const w = portfolio.data.written.find((p) => same(p.series));
    return { held: b?.qty ?? 0, paid: b?.premiumPaid ?? 0, wrote: w ?? null };
  }, [series?.strike, series?.kind, series?.expiry, portfolio.data]); // eslint-disable-line react-hooks/exhaustive-deps

  const suggestions = useMemo(() => {
    if (!rows.length || !spot) return [];
    const below = rows.filter((r) => (kind === "put" ? r.strike <= spot : r.strike >= spot));
    const sorted = below.sort((x, y) => Math.abs(x.strike - spot) - Math.abs(y.strike - spot));
    return sorted.slice(0, 5).sort((x, y) => x.strike - y.strike);
  }, [rows, spot, kind]);

  return (
    <main className="page">
      <div className="between" style={{ alignItems: "flex-start" }}>
        <div className="row" style={{ gap: 20, alignItems: "flex-start" }}>
          <div style={{ width: 220 }}>
            <AssetPicker value={asset} onChange={(x) => nav(`/market/${x}`)} compact />
          </div>
          <div className="col" style={{ gap: 2 }}>
            <span className="fig" style={{ fontSize: 34 }}>{spot ? price(spot) : "—"}</span>
            <span className={`mono small ${m?.change24h >= 0 ? "pos" : "neg"}`}>{change(m?.change24h)} 24h</span>
          </div>
        </div>
        <div className="col" style={{ gap: 4, alignItems: "flex-end" }}>
          {m?.phoenix && (
            <a href={PHOENIX_TRADE(m.phoenix.symbol)} target="_blank" rel="noreferrer" className="small">
              {asset} perp on Phoenix ↗ <span className="mono mu">funding {m.phoenix.funding8hPct >= 0 ? "+" : ""}{num(m.phoenix.funding8hPct, 3)}% / 8h</span>
            </a>
          )}
          <span className="small mu" title="30-day realised volatility from CoinGecko, with a floor per market">
            {asset} has moved {pct(chain.data?.vol ?? m?.vol, 0)}/year lately. Prices use this.
          </span>
        </div>
      </div>

      <div className="card tight">
        <div className="between">
          <span className="label">Price · {days === 1 ? "1 day" : days === 7 ? "1 week" : "1 month"}</span>
          <div className="seg" role="group" aria-label="Chart range">
            {[[1, "1D"], [7, "1W"], [30, "1M"]].map(([d, l]) => (
              <button key={d} aria-pressed={days === d} onClick={() => setDays(d)}>{l}</button>
            ))}
          </div>
        </div>
        <PriceChart points={hist.data?.points} height={110} />
      </div>

      {chain.error && !chain.data && <div className="notice warn">{chain.error.message}</div>}
      {paused && <div className="notice warn">Trading paused for {asset}.</div>}
      {capped && <div className="notice warn">The vault can't sell more {asset} options right now: this market has reached its cap. Writing and covering still work.</div>}

      <div className="between">
        <div className="row" role="tablist" aria-label="Expiry" style={{ gap: 6 }}>
          {chain.expiries.map((e) => (
            <button key={e} role="tab" aria-selected={e === expiry} className="pill" aria-pressed={e === expiry} onClick={() => setExpiry(e)} title={when(e)}>
              <b>{expiryLabel(e, now)}</b> <span className="mono small mu">in {span(e - now)}</span>
            </button>
          ))}
          {!chain.expiries.length && <Skel h={40} w={420} />}
        </div>
        <div className="row">
          <div className="seg" role="group" aria-label="Option type">
            <button aria-pressed={kind === "put"} onClick={() => setKind("put")}>Puts</button>
            <button aria-pressed={kind === "call"} onClick={() => setKind("call")}>Capped calls</button>
          </div>
          <div className="seg" role="group" aria-label="View">
            <button aria-pressed={mode === "simple"} onClick={() => setMode("simple")}>Simple</button>
            <button aria-pressed={mode === "pro"} onClick={() => setMode("pro")}>Pro</button>
          </div>
        </div>
      </div>
      <span className="small mu">Weekly expiries end Fridays 08:00 UTC. Hourly expiries are listed for the devnet demo.</span>

      <div className="split">
        <div className="col" style={{ gap: 16 }}>
          {mode === "simple" ? (
            <div className="card">
              <b className="h3">
                {kind === "put" ? `If ${asset} ends below ${series ? price(series.strike) : "…"}, you are paid the difference` : `If ${asset} ends above ${series ? price(series.strike) : "…"}, you are paid the difference, up to ${series ? price(series.cap) : "…"}`}
              </b>
              {series && spot && row ? (
                <>
                  <span className="label">P&amp;L at expiry · {num(qty, qty % 1 ? 2 : 0)} {asset}</span>
                  <PayoffChart
                    series={series}
                    premium={(kind === "put" ? row.put.ask : row.call.ask) * qty}
                    qty={qty}
                    spot={spot}
                    height={240}
                    strikeRange={[rows[0].strike, rows.at(-1).strike]}
                    onStrike={(p) => {
                      const r = rows.reduce((x, y) => (Math.abs(y.strike - p) < Math.abs(x.strike - p) ? y : x));
                      if (r.strike !== strike) setStrike(r.strike);
                    }}
                  />
                  <span className="small mu">Drag to move the protected price.</span>
                </>
              ) : (
                <Skel h={240} />
              )}
              <div className="grid g4" style={{ gridTemplateColumns: "repeat(auto-fit,minmax(120px,1fr))" }}>
                {suggestions.map((r) => {
                  const s = kind === "put" ? r.put : r.call;
                  return (
                    <button key={r.strike} className="card tight" aria-pressed={r.strike === strike} onClick={() => pick(r, kind)} style={{ textAlign: "left", borderColor: r.strike === strike ? "var(--acf)" : undefined, background: r.strike === strike ? "var(--tint)" : undefined }}>
                      <b className="fig">{price(r.strike)}</b>
                      <span className="mono small mu">{spot ? `${pct(r.strike / spot - 1, 1)} from spot` : ""}</span>
                      <span className="mono small">{usd(s.ask, s.ask < 1 ? 4 : 2)} / unit</span>
                    </button>
                  );
                })}
              </div>
            </div>
          ) : (
            <ChainTable rows={rows} spot={spot} strike={strike} kind={kind} onPick={pick} />
          )}
        </div>
        {!phone && (
          <div className="side" style={{ position: "sticky", top: 80 }}>
            {series ? (
              <TradePanel series={series} row={kind === "put" ? row.put : row.call} held={mine.held} paid={mine.paid} wrote={mine.wrote} initialTab={tab} initialQty={qty} showPayoff={mode === "pro"} />
            ) : (
              <div className="card"><Skel h={300} /></div>
            )}
          </div>
        )}
      </div>
      {phone && series && (
        <div className="tradebar">
          <div className="col" style={{ gap: 0, minWidth: 0 }}>
            <b>{asset} {kind === "put" ? "Put" : "Capped call"} {price(series.strike)}</b>
            <span className="mono small mu">{when(expiry, { time: expiry - now < 2 * 86400 })} · {usd((kind === "put" ? row.put : row.call).ask, 2)} / unit</span>
          </div>
          <button className="btn primary" onClick={() => setSheet(true)}>Trade</button>
        </div>
      )}
      {phone && sheet && series && (
        <Sheet label={`Trade ${asset} ${kind}`} onClose={() => setSheet(false)}>
          <TradePanel series={series} row={kind === "put" ? row.put : row.call} held={mine.held} paid={mine.paid} wrote={mine.wrote} initialTab={tab} initialQty={qty} showPayoff />
        </Sheet>
      )}
    </main>
  );
}

function ChainTable({ rows, spot, strike, kind, onPick }) {
  if (!rows.length) return <Skel h={400} />;
  const atm = rows.reduce((x, y) => (Math.abs(y.strike - spot) < Math.abs(x.strike - spot) ? y : x));
  const f = (x) => (x > 0 ? usd(x, x < 1 ? 4 : 2) : "—");
  const btn = (r, k, side, val) => (
    <button className="cell" aria-pressed={r.strike === strike && kind === k} onClick={() => onPick(r, k, side === "ask" ? "buy" : "write")} aria-label={`${side === "ask" ? "Buy" : "Write"} ${k} ${r.strike} at ${f(val)}`} disabled={!(val > 0)}>
      {f(val)}
    </button>
  );
  return (
    <div className="tablewrap">
      <table>
        <thead>
          <tr>
            <th colSpan="3" style={{ textAlign: "center" }}>Put</th>
            <th className="num">Strike</th>
            <th colSpan="4" style={{ textAlign: "center" }}>Capped call</th>
          </tr>
          <tr>
            <th className="num">Bid</th>
            <th className="num">Ask</th>
            <th className="num">Δ</th>
            <th className="num" />
            <th className="num">Bid</th>
            <th className="num">Ask</th>
            <th className="num">Cap</th>
            <th className="num">Δ</th>
          </tr>
        </thead>
        <tbody>
          {rows.map((r) => (
            <tr key={r.strike} className={r === atm ? "atm" : ""}>
              <td className={`num ${r.strike > spot ? "itm" : ""}`}>{btn(r, "put", "bid", r.put.bid)}</td>
              <td className={`num ${r.strike > spot ? "itm" : ""}`}>{btn(r, "put", "ask", r.put.ask)}</td>
              <td className={`num mu ${r.strike > spot ? "itm" : ""}`}>{num(r.put.delta + 0, 2).replace(/^−0\.00$/, "0.00")}</td>
              <td className="num"><b>{price(r.strike)}</b>{r === atm && <span className="chip ok" style={{ marginLeft: 6 }}>ATM</span>}</td>
              <td className={`num ${r.strike < spot ? "itm" : ""}`}>{btn(r, "call", "bid", r.call.bid)}</td>
              <td className={`num ${r.strike < spot ? "itm" : ""}`}>{btn(r, "call", "ask", r.call.ask)}</td>
              <td className={`num mu ${r.strike < spot ? "itm" : ""}`}>{price(r.call.cap)}</td>
              <td className={`num mu ${r.strike < spot ? "itm" : ""}`}>{num(r.call.delta, 2)}</td>
            </tr>
          ))}
        </tbody>
      </table>
      <div className="small mu" style={{ padding: "10px 12px" }}>
        Ask = what you pay to buy. Bid = what you receive to write or sell back. Shaded cells are in the money. Strikes run 70%–130% of spot.
      </div>
    </div>
  );
}
