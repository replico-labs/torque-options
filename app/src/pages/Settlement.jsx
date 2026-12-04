import { Link, useParams } from "react-router-dom";
import { useWallet } from "../lib/wallet.jsx";
import { useData, useNow, usePoll } from "../lib/store.jsx";
import { useAllSeries, usePortfolio } from "../lib/hooks.js";
import { api } from "../lib/api.js";
import { claimIxs, sendIxs, plain } from "../lib/tx.js";
import { explorer } from "../lib/config.js";
import { usd, price, pct, hhmm, when, mmss, short, qty as fq } from "../lib/format.js";
import { payoff } from "../lib/options.js";
import { Skel, statusOf, Pill } from "../components/Bits.jsx";

const KIND = { put: "Put", call: "Capped call" };

export default function Settlement() {
  const { series: addr } = useParams();
  const now = useNow();
  const wallet = useWallet();
  const { vault, toast, refreshAll } = useData();
  const all = useAllSeries();
  const rec = usePoll(() => api.settlement(addr), 60_000, [addr]);
  const pf = usePortfolio();
  const s = all.data?.find((x) => x.address === addr);
  if (all.loading && !s) return <main className="page"><Skel h={400} /></main>;
  if (!s) return <main className="page"><div className="notice warn">No option series at {short(addr)}.</div></main>;

  const dispute = vault.data?.disputeWindowSecs ?? rec.data?.disputeWindowSecs ?? 120;
  const mine = pf.data?.bought.find((p) => p.series.address === addr);
  const per = s.settled ? payoff(s, s.settlePrice) : 0;
  const payout = mine ? per * mine.qty : 0;
  const st = mine ? statusOf({ series: s, qty: mine.qty, now, disputeWindowSecs: dispute, saleCutoffSecs: 300, payout }) : null;
  const opens = s.settledAt + dispute;
  const r = rec.data;

  const claim = async () => {
    const t = toast({ kind: "pending", title: `Claim ${usd(payout)}`, body: "Confirm in your wallet" });
    try {
      const sig = await sendIxs({ wallet, ixs: claimIxs({ owner: wallet.publicKey, series: s }) });
      t.update({ kind: "ok", title: `Claimed ${usd(payout)}`, body: null, link: explorer("tx", sig) });
      pf.reload();
      refreshAll();
    } catch (e) {
      t.update({ kind: "error", title: "Claim failed", body: plain(e) });
    }
  };

  return (
    <main className="page" style={{ maxWidth: 1100 }}>
      <Link to="/portfolio">← Portfolio</Link>
      <div className="between">
        <div className="col" style={{ gap: 4 }}>
          <h1 className="h2">How this option settled</h1>
          <span className="mu">
            {s.asset} {KIND[s.kind]} · Strike {price(s.strike)}
            {s.kind === "call" ? ` · Cap ${price(s.cap)}` : ""} · Ended {when(s.expiry)}
          </span>
        </div>
        {st && <Pill s={st} />}
      </div>

      {!s.settled ? (
        <div className="notice info">
          <p>
            {now < s.expiry
              ? `This option ends ${when(s.expiry)}. Its price will be the average over ${hhmm(s.expiry - 1800)}–${hhmm(s.expiry + 1800)} UTC.`
              : `Being priced: the settlement price is the average over ${hhmm(s.expiry - 1800)}–${hhmm(s.expiry + 1800)} UTC. It is signed a few minutes after the window closes.`}
          </p>
        </div>
      ) : (
        <>
          <div className="card">
            <ol className="grid g4" style={{ listStyle: "none", padding: 0, margin: 0, gridTemplateColumns: "repeat(auto-fit,minmax(150px,1fr))" }}>
              {[
                ["Expiry", hhmm(s.expiry)],
                ["Averaging window", `${hhmm(s.window.start)}–${hhmm(s.window.end)} (${Math.round((s.window.end - s.window.start) / 60)} min)`],
                ["Settled at", hhmm(s.settledAt)],
                ["Dispute window", `${hhmm(s.settledAt)}–${hhmm(opens)}`],
                ["Claims open", now < opens ? `${hhmm(opens)} · in ${mmss(opens - now)}` : hhmm(opens)],
              ].map(([k, v], i) => (
                <li key={k} className="col" style={{ gap: 2, borderTop: `2px solid ${i < 4 || now >= opens ? "var(--acf)" : "var(--line)"}`, paddingTop: 8 }}>
                  <span className="label">{k}</span>
                  <span className="mono">{v} UTC</span>
                </li>
              ))}
            </ol>
          </div>

          <div className="card">
            <div className="between">
              <b className="h3">The hour that set the price</b>
              {r && (
                <span className={`chip ${r.deviation <= r.maxDeviation ? "ok" : "neg"}`}>
                  {r.deviation <= r.maxDeviation ? "✓" : "!"} {pct(r.deviation, 2)} apart · limit {pct(r.maxDeviation, 0)}
                </span>
              )}
            </div>
            {r ? <WindowChart r={r} /> : rec.loading ? <Skel h={260} /> : <span className="mu small">The price inputs for this settlement were not recorded. The signed price and transaction are on chain.</span>}
            <div className="row small mu" style={{ gap: 18 }}>
              <span><span className="ac">●</span> CoinGecko 5-minute point</span>
              <span>○ Dropped outlier</span>
              <span><span className="ac">━</span> Average (settlement price)</span>
              <span><span className="info">┅</span> Phoenix mark price</span>
            </div>
          </div>

          <div className="grid g3">
            <div className="card tight stat"><span className="label">Settlement price</span><span className="v">{price(s.settlePrice)}</span><span className="small mu">{r ? `average of ${r.n} points${r.dropped ? `, ${r.dropped} dropped` : ""}` : ""}</span></div>
            <div className="card tight stat"><span className="label">Payout per {s.asset}</span><span className="v">{usd(per)}</span><span className="small mu">{s.kind === "put" ? `${price(s.strike)} − settlement` : `min(settlement, cap) − ${price(s.strike)}`}</span></div>
            <div className="card tight stat"><span className="label">Your payout</span><span className="v ac">{mine ? usd(payout) : "—"}</span><span className="small mu">{mine ? `${fq(mine.qty)} ${s.asset}` : "You hold none of this option"}</span></div>
          </div>

          <div className="card tight">
            <div className="kv"><span>Oracle signer</span><span>{r ? <a href={explorer("address", r.oracle)} target="_blank" rel="noreferrer">{short(r.oracle)} ↗</a> : "—"}</span></div>
            <div className="kv"><span>Settlement transaction</span><span>{r ? <a href={explorer("tx", r.signature)} target="_blank" rel="noreferrer">{short(r.signature)} ↗</a> : "—"}</span></div>
            <div className="kv"><span>Option series</span><span><a href={explorer("address", s.address)} target="_blank" rel="noreferrer">{short(s.address)} ↗</a></span></div>
          </div>

          {st?.key === "claimable" && (
            <button className="btn primary" style={{ minHeight: 52, alignSelf: "flex-start", padding: "0 32px" }} onClick={claim}>
              Claim {usd(payout)}
            </button>
          )}
        </>
      )}
    </main>
  );
}

function WindowChart({ r }) {
  const w = 900,
    h = 280,
    pl = 64,
    pr = 16,
    pt = 16,
    pb = 30;
  const pts = r.coingecko;
  const ph = r.phoenix?.points ?? [];
  const all = [...pts.map((p) => p.price), ...ph.map((p) => p.mark), r.price];
  const lo = Math.min(...all),
    hi = Math.max(...all);
  const padY = (hi - lo) * 0.15 || hi * 0.002;
  const X = (t) => pl + ((t - r.window.start) / (r.window.end - r.window.start)) * (w - pl - pr);
  const Y = (v) => pt + (1 - (v - (lo - padY)) / (hi - lo + 2 * padY)) * (h - pt - pb);
  const phPath = ph.map((p, i) => `${i ? "L" : "M"}${X(p.t).toFixed(1)},${Y(p.mark).toFixed(1)}`).join("");
  const ticks = [0, 0.25, 0.5, 0.75, 1].map((f) => r.window.start + f * (r.window.end - r.window.start));
  return (
    <svg viewBox={`0 0 ${w} ${h}`} width="100%" role="img" aria-label={`CoinGecko prices over the window averaged ${price(r.price)}; Phoenix averaged ${price(r.phoenix.average)}.`}>
      {[lo, (lo + hi) / 2, hi].map((v) => (
        <g key={v}>
          <line x1={pl} x2={w - pr} y1={Y(v)} y2={Y(v)} stroke="var(--line)" />
          <text x={pl - 8} y={Y(v) + 4} textAnchor="end" fontSize="11" fill="var(--mu)">{price(v)}</text>
        </g>
      ))}
      {ticks.map((t) => (
        <text key={t} x={X(t)} y={h - 8} textAnchor="middle" fontSize="11" fill="var(--mu)">{hhmm(t)}</text>
      ))}
      <line x1={X(r.expiry)} x2={X(r.expiry)} y1={pt} y2={h - pb} stroke="var(--mu)" strokeDasharray="2 4" />
      <text x={X(r.expiry) + 4} y={pt + 10} fontSize="11" fill="var(--mu)">expiry</text>
      {phPath && <path d={phPath} fill="none" stroke="var(--info)" strokeWidth="1.5" strokeDasharray="5 4" />}
      <line x1={pl} x2={w - pr} y1={Y(r.price)} y2={Y(r.price)} stroke="var(--ac)" strokeWidth="2" />
      <text x={w - pr} y={Y(r.price) - 6} textAnchor="end" fontSize="12" fill="var(--ac)">average {price(r.price)}</text>
      {pts.map((p) => (
        <circle key={p.t} cx={X(p.t)} cy={Y(p.price)} r="5" fill={p.dropped ? "var(--bg)" : "var(--ac)"} stroke={p.dropped ? "var(--neg)" : "var(--bg)"} strokeWidth="2">
          <title>{`${hhmm(p.t)} UTC: ${price(p.price)}${p.dropped ? " (dropped as an outlier)" : ""}`}</title>
        </circle>
      ))}
    </svg>
  );
}
