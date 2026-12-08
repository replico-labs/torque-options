import { useMemo, useState } from "react";
import { Link } from "react-router-dom";
import { useWallet } from "../lib/wallet.jsx";
import { useData, useNow, usePoll } from "../lib/store.jsx";
import { usePortfolio, sideOf, useMedia, PHONE } from "../lib/hooks.js";
import { api } from "../lib/api.js";
import { claimIxs, claimWrittenIxs, claimLockedIxs, sendIxs, plain } from "../lib/tx.js";
import { assetMint } from "../lib/chain.js";
import { explorer } from "../lib/config.js";
import { usd, price, pnl, tone, when, until, span, qty as fq } from "../lib/format.js";
import { payoff } from "../lib/options.js";
import { statusOf, Pill, Skel, Sheet } from "../components/Bits.jsx";
import { TradePanel } from "../components/TradePanel.jsx";
import HedgeTool from "../components/HedgeTool.jsx";
import { LockedTab } from "../components/Locked.jsx";

/** Portfolio's "Hedge a holding" section (also shown without a wallet). */
const HedgeSection = () => (
  <details className="card" id="hedge">
    <summary><span className="h3">Hedge a holding</span><span className="small mu" style={{ marginLeft: "auto" }}>Phoenix perp or a put</span></summary>
    <HedgeTool />
  </details>
);
import { ConnectModal } from "../components/Shell.jsx";

const KIND = { put: "Put", call: "Capped call" };
const Opt = ({ s, sub }) => (
  <div className="col" style={{ gap: 0 }}>
    <b>
      {s.asset} {KIND[s.kind]} {price(s.strike)}
      {s.kind === "call" ? <span className="mu"> cap {price(s.cap)}</span> : null}
    </b>
    <span className="mono small mu">{sub}</span>
  </div>
);

export default function Portfolio() {
  const wallet = useWallet();
  const now = useNow();
  const { vault, marketOf, toast, refreshAll } = useData();
  const pf = usePortfolio();
  const assets = useMemo(() => [...new Set([...(pf.data?.bought ?? []), ...(pf.data?.written ?? [])].map((p) => p.series.asset))], [pf.data]);
  const chains = usePoll(async () => Object.fromEntries(await Promise.all(assets.map(async (a) => [a, await api.chain(a).catch(() => null)]))), 30_000, [assets.join()]);
  const [tab, setTab] = useState("bought");
  const [trade, setTrade] = useState(null);
  const [connect, setConnect] = useState(false);
  const phone = useMedia(PHONE);
  const v = vault.data;
  const dispute = v?.disputeWindowSecs ?? 120;
  const cutoff = v?.saleCutoffSecs ?? 300;

  if (!wallet.publicKey)
    return (
      <main className="page">
        <h1 className="h2">Portfolio</h1>
        <div className="card empty">
          <b className="h3">Connect a wallet to see your options.</b>
          <button className="btn primary" onClick={() => setConnect(true)}>Connect wallet</button>
        </div>
        <HedgeSection />
        {connect && <ConnectModal onClose={() => setConnect(false)} />}
      </main>
    );

  const valueOf = (s, side) => {
    const q = sideOf(chains.data?.[s.asset], s, marketOf(s.asset), now);
    return q ? (side === "bid" ? q.bid : q.ask) : null;
  };
  const bought = (pf.data?.bought ?? [])
    .map((p) => {
      const s = p.series;
      const payout = s.settled ? payoff(s, s.settlePrice) * p.qty : 0;
      const st = statusOf({ series: s, qty: p.qty, now, disputeWindowSecs: dispute, saleCutoffSecs: cutoff, payout });
      const value = s.settled ? payout : now >= s.expiry ? null : (valueOf(s, "bid") ?? 0) * p.qty;
      return { ...p, st, payout, value, pl: value == null ? null : value - p.premiumPaid };
    })
    .sort((a, b) => b.series.expiry - a.series.expiry);
  const written = (pf.data?.written ?? [])
    .map((w) => {
      const s = w.series;
      const owed = s.settled ? payoff(s, s.settlePrice) * w.qty : 0;
      const cover = !s.settled && now < s.expiry ? (valueOf(s, "ask") ?? 0) * w.qty : null;
      let st;
      if (s.settled && w.qty === 0) st = { icon: "✓", text: "Returned to your wallet", cls: "ok", key: "returned" };
      else if (s.settled && now >= s.settledAt + dispute) st = { icon: "!", text: "Not returned yet", cls: "warn", key: "unreturned" };
      else st = statusOf({ series: s, qty: w.qty, now, disputeWindowSecs: dispute, saleCutoffSecs: cutoff, payout: 0 });
      const pl = s.settled ? w.premiumReceived - owed : cover != null ? w.premiumReceived - cover : null;
      return { ...w, st, owed, cover, pl };
    })
    .sort((a, b) => b.series.expiry - a.series.expiry);

  const openValue = bought.filter((p) => !p.series.settled && p.value != null).reduce((a, p) => a + p.value, 0);
  const locked = written.filter((w) => w.qty > 0).reduce((a, w) => a + w.collateral, 0);
  const claimable = bought.filter((p) => p.st.key === "claimable");
  const paid = bought.reduce((a, p) => a + p.premiumPaid, 0);
  const received = written.reduce((a, w) => a + w.premiumReceived, 0);

  const send = async (label, ixs) => {
    const t = toast({ kind: "pending", title: label, body: "Confirm in your wallet" });
    try {
      const sig = await sendIxs({ wallet, ixs });
      t.update({ kind: "ok", title: `${label}: done`, body: null, link: explorer("tx", sig) });
      pf.reload();
      refreshAll();
    } catch (e) {
      t.update({ kind: "error", title: `${label} failed`, body: plain(e) });
    }
  };
  const claim = (p) => send(`Claim ${usd(p.payout)}`, claimIxs({ owner: wallet.publicKey, series: p.series }));
  const claimW = (w) => send(`Claim ${usd(w.collateral - w.owed)} collateral`, claimWrittenIxs({ owner: wallet.publicKey, series: w.series }));
  const sub = (s) => `${when(s.expiry, { utc: false })} · ${s.settled ? "settled" : until(s.expiry, now)}`;
  const claimAll = () => {
    const batch = claimable.slice(0, 4);
    const total = batch.reduce((a, p) => a + p.payout, 0);
    send(`Claim ${usd(total)}`, batch.flatMap((p, i) => claimIxs({ owner: wallet.publicKey, series: p.series }).slice(i ? 1 : 0)));
  };
  const claimTotal = claimable.reduce((a, p) => a + p.payout, 0);

  return (
    <main className="page">
      <h1 className="h2">Portfolio</h1>
      {phone && claimable.length > 0 && (
        <div className="card" style={{ borderColor: "var(--ac)", padding: 16 }}>
          <span className="label">Claimable now</span>
          <span className="fig ac" style={{ fontSize: 34 }}>{usd(claimTotal)}</span>
          <button className="btn primary" onClick={claimAll}>Claim {usd(claimable.slice(0, 4).reduce((a, p) => a + p.payout, 0))}</button>
          <Link className="small" style={{ textAlign: "center" }} to={`/settlement/${claimable[0].series.address}`}>See how it settled</Link>
        </div>
      )}
      <div className="grid g4" style={phone ? { gridTemplateColumns: "repeat(2,minmax(0,1fr))", gap: 8 } : undefined}>
        <div className="card tight stat"><span className="label">Open options (at bid)</span><span className="v">{usd(openValue)}</span></div>
        <div className="card tight stat"><span className="label">Collateral locked</span><span className="v">{usd(locked)}</span></div>
        {!phone && <div className="card tight stat"><span className="label">Claimable now</span><span className="v ac">{usd(claimable.reduce((a, p) => a + p.payout, 0))}</span><span className="small mu">{claimable.length} position{claimable.length === 1 ? "" : "s"}</span></div>}
        {phone ? (
          <>
            <div className="card tight stat"><span className="label">Paid</span><span className="v">{usd(paid)}</span></div>
            <div className="card tight stat"><span className="label">Received</span><span className="v">{usd(received)}</span></div>
          </>
        ) : (
          <div className="card tight stat"><span className="label">Premium paid / received</span><span className="v">{usd(paid)} / {usd(received)}</span></div>
        )}
      </div>

      <div className="seg" role="tablist" aria-label="Positions">
        {[["bought", phone ? "Protection" : "Protection (bought)"], ["written", "Written"], ["locked", phone ? "Locked" : "Locked tokens"], ["history", "History"]].map(([k, l]) => (
          <button key={k} role="tab" aria-selected={tab === k} aria-pressed={tab === k} onClick={() => setTab(k)}>{l}</button>
        ))}
      </div>

      {pf.loading && !pf.data ? (
        <Skel h={200} />
      ) : tab === "bought" ? (
        bought.filter((p) => p.qty > 0 || !p.series.settled).length === 0 ? (
          <Empty />
        ) : phone ? (
          <div className="col" style={{ gap: 8 }}>
            {bought.filter((p) => p.qty > 0).map((p) => (
              <PosCard key={p.address} s={p.series} sub={sub(p.series)} st={p.st}
                rows={p.series.settled
                  ? [["Payout", usd(p.payout)], ["Settled at", price(p.series.settlePrice)]]
                  : p.value == null
                  ? [["Premium paid", usd(p.premiumPaid)]]
                  : [["Qty", fq(p.qty)], ["Value now", usd(p.value)], ["P&L", <span key="pl" className={tone(p.pl)}>{pnl(p.pl)}</span>]]}
                actions={
                  p.st.key === "open" ? (
                    <div className="grid" style={{ gridTemplateColumns: "1fr 1fr", gap: 8 }}>
                      <button className="btn" onClick={() => setTrade({ p, tab: "sell" })}>Sell back</button>
                      <button className="btn" onClick={() => setTrade({ p, tab: "buy" })}>Add</button>
                    </div>
                  ) : p.st.key === "claimable" ? (
                    <button className="btn primary block" onClick={() => claim(p)}>Claim {usd(p.payout)}</button>
                  ) : p.series.settled ? (
                    <Link className="small" to={`/settlement/${p.series.address}`}>How it settled →</Link>
                  ) : null
                }
              />
            ))}
          </div>
        ) : (
          <div className="tablewrap">
            <table>
              <thead><tr><th>Option</th><th className="num">Qty</th><th className="num">Paid</th><th className="num">Value now</th><th className="num">P&amp;L</th><th>Status</th><th>Actions</th></tr></thead>
              <tbody>
                {bought.filter((p) => p.qty > 0).map((p) => (
                  <tr key={p.address}>
                    <td><Opt s={p.series} sub={sub(p.series)} /></td>
                    <td className="num">{fq(p.qty)}</td>
                    <td className="num">{usd(p.premiumPaid)}</td>
                    <td className="num">{p.value == null ? "—" : usd(p.value)}</td>
                    <td className={`num ${tone(p.pl)}`}>{p.pl == null ? "—" : pnl(p.pl)}</td>
                    <td><Pill s={p.st} /></td>
                    <td>
                      <div className="row" style={{ gap: 6 }}>
                        {p.st.key === "open" && <button className="btn small" onClick={() => setTrade({ p, tab: "sell" })}>Sell back</button>}
                        {p.st.key === "open" && <button className="btn small" onClick={() => setTrade({ p, tab: "buy" })}>Add</button>}
                        {p.st.key === "closed" && <button className="btn small" disabled title="Sales close 5 minutes before expiry">Sell back</button>}
                        {p.st.key === "claimable" && <button className="btn small primary" onClick={() => claim(p)}>Claim</button>}
                        {p.series.settled && <Link className="btn small" to={`/settlement/${p.series.address}`}>Settlement</Link>}
                      </div>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )
      ) : tab === "locked" ? (
        <LockedTab items={pf.data?.locked ?? []} now={now} dispute={dispute} onClaim={async (l) => send(`Return your ${l.series.asset}`, claimLockedIxs({ owner: wallet.publicKey, series: l.series, mint: await assetMint(l.series.asset) }))} />
      ) : tab === "written" ? (
        <>
          <span className="small mu">Collateral is returned automatically after settlement. Claim by hand only if it has not arrived.</span>
          {written.length === 0 ? (
            <div className="card empty"><b>You haven't written any options.</b><Link className="btn primary" to="/markets">See markets</Link></div>
          ) : phone ? (
            <div className="col" style={{ gap: 8 }}>
              {written.map((w) => (
                <PosCard key={w.address} s={w.series} sub={sub(w.series)} st={w.st}
                  rows={[["Collateral", usd(w.collateral, 0)], ["Received", usd(w.premiumReceived)], ...(w.cover != null ? [["Cost to cover", usd(w.cover)]] : []), ["P&L", w.pl == null ? "—" : <span key="pl" className={tone(w.pl)}>{pnl(w.pl)}</span>]]}
                  actions={
                    w.qty > 0 && !w.series.settled && now < w.series.expiry ? (
                      <button className="btn block" onClick={() => setTrade({ w, tab: "cover" })}>Cover</button>
                    ) : w.st.key === "unreturned" ? (
                      <button className="btn primary block" onClick={() => claimW(w)}>Claim {usd(w.collateral - w.owed, 0)}</button>
                    ) : w.series.settled ? (
                      <Link className="small" to={`/settlement/${w.series.address}`}>How it settled →</Link>
                    ) : null
                  }
                />
              ))}
            </div>
          ) : (
            <div className="tablewrap">
              <table>
                <thead><tr><th>Option</th><th className="num">Qty</th><th className="num">Collateral</th><th className="num">Received</th><th className="num">Cost to cover</th><th className="num">P&amp;L</th><th>Status</th><th>Actions</th></tr></thead>
                <tbody>
                  {written.map((w) => (
                    <tr key={w.address}>
                      <td><Opt s={w.series} sub={sub(w.series)} /></td>
                      <td className="num">{fq(w.qty)}</td>
                      <td className="num">{usd(w.collateral, 0)}</td>
                      <td className="num">{usd(w.premiumReceived)}</td>
                      <td className="num">{w.cover == null ? "—" : usd(w.cover)}</td>
                      <td className={`num ${tone(w.pl)}`}>{w.pl == null ? "—" : pnl(w.pl)}</td>
                      <td><Pill s={w.st} /></td>
                      <td>
                        <div className="row" style={{ gap: 6 }}>
                          {w.qty > 0 && !w.series.settled && now < w.series.expiry && <button className="btn small" onClick={() => setTrade({ w, tab: "cover" })}>Cover</button>}
                          {w.qty > 0 && !w.series.settled && now < w.series.expiry && <Link className="btn small" to={`/market/${w.series.asset}?expiry=${w.series.expiry}&strike=${w.series.strike}&kind=${w.series.kind}&tab=write`}>Hedge suggestion</Link>}
                          {w.st.key === "unreturned" && <button className="btn small primary" onClick={() => claimW(w)}>Claim {usd(w.collateral - w.owed, 0)}</button>}
                          {w.series.settled && <Link className="btn small" to={`/settlement/${w.series.address}`}>Settlement</Link>}
                        </div>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </>
      ) : (
        <History phone={phone} items={[...bought.map((p) => ({ ...p, side: "bought" })), ...written.map((w) => ({ ...w, side: "written" }))].filter((x) => x.series.settled)} />
      )}

      {trade && (
        <Sheet label="Trade" onClose={() => setTrade(null)}>
            <TradePanel
              series={(trade.p ?? trade.w).series}
              row={sideOf(chains.data?.[(trade.p ?? trade.w).series.asset], (trade.p ?? trade.w).series, marketOf((trade.p ?? trade.w).series.asset), now)}
              held={trade.p?.qty ?? 0}
              paid={trade.p?.premiumPaid ?? 0}
              wrote={trade.w ?? null}
              initialTab={trade.tab}
              initialQty={trade.tab === "sell" ? trade.p.qty : 1}
              onDone={() => (setTrade(null), pf.reload())}
            />
        </Sheet>
      )}
      <HedgeSection />
    </main>
  );
}

function History({ items, phone }) {
  if (!items.length) return <div className="card empty"><b>No settled options yet.</b></div>;
  if (phone)
    return (
      <div className="col" style={{ gap: 8 }}>
        {items.map((x) => {
          const per = payoff(x.series, x.series.settlePrice);
          return (
            <PosCard key={x.address} s={x.series} sub={`${when(x.series.expiry, { utc: false })} · ${x.side}`} st={per > 0 ? { icon: "★", text: "Paid out", cls: "ok" } : { icon: "○", text: "Expired worthless", cls: "" }}
              rows={[["Settled at", price(x.series.settlePrice)], ["Payout", per > 0 ? `${usd(per)} per unit` : usd(0)]]}
              actions={<Link className="small" to={`/settlement/${x.series.address}`}>How it settled →</Link>}
            />
          );
        })}
      </div>
    );
  return (
    <div className="tablewrap">
      <table>
        <thead><tr><th>Option</th><th className="num">Settlement price</th><th className="num">Payout</th><th>Detail</th></tr></thead>
        <tbody>
          {items.map((x) => {
            const per = payoff(x.series, x.series.settlePrice);
            return (
              <tr key={x.address}>
                <td><Opt s={x.series} sub={`${when(x.series.expiry)} · ${x.side}`} /></td>
                <td className="num">{price(x.series.settlePrice)}</td>
                <td className="num">{per > 0 ? `${usd(per)} per unit` : `${usd(0)} · expired worthless`}</td>
                <td><Link to={`/settlement/${x.series.address}`}>How it settled →</Link></td>
              </tr>
            );
          })}
        </tbody>
      </table>
    </div>
  );
}

const Empty = () => (
  <div className="card empty">
    <b className="h3">You have no protection yet.</b>
    <span className="mu">Open a market, pick a price you want to protect and see the cost first.</span>
    <Link className="btn primary" to="/markets">See markets →</Link>
  </div>
);

/** One position as a card (phones). */
function PosCard({ s, sub, st, rows, actions }) {
  return (
    <div className="card" style={{ padding: 14, gap: 8 }}>
      <div className="between" style={{ alignItems: "flex-start" }}>
        <div>
          <b>{s.asset} {KIND[s.kind]}</b> <span className="mono">{price(s.strike)}</span>
          {s.kind === "call" ? <span className="mu small"> cap {price(s.cap)}</span> : null}
          <br />
          <span className="small mu">{sub}</span>
        </div>
        <Pill s={st} />
      </div>
      {rows.map(([k, v]) => (
        <div key={k} className="kv"><span>{k}</span><span>{v}</span></div>
      ))}
      {actions}
    </div>
  );
}
