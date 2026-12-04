import { useState } from "react";
import { useWallet } from "../lib/wallet.jsx";
import { useData, useNow, usePoll } from "../lib/store.jsx";
import { api } from "../lib/api.js";
import { setPausedIxs, updateMarketIxs, sendIxs, plain } from "../lib/tx.js";
import { explorer } from "../lib/config.js";
import { usd, pct, short, hhmm, until } from "../lib/format.js";
import { Skel } from "../components/Bits.jsx";

/** How long without a heartbeat before a service counts as stopped. */
const STALE = { pricer: 120, settler: 300, keeper: 300 };
const LABEL = { pricer: "Pricer (quotes)", settler: "Settler", keeper: "Hedge keeper" };

/** Internal: vault and market switches, the services' health and the signing keys. */
export default function Admin() {
  const wallet = useWallet();
  const now = useNow(5000);
  const { vault, onchainMarkets, toast, refreshAll } = useData();
  const status = usePoll(api.status, 15_000);
  const [caps, setCaps] = useState({});
  const v = vault.data;
  const isAdmin = Boolean(v && wallet.publicKey && v.raw.admin.equals(wallet.publicKey));

  const send = async (label, ixs) => {
    const t = toast({ kind: "pending", title: label, body: "Confirm in your wallet" });
    try {
      const sig = await sendIxs({ wallet, ixs });
      t.update({ kind: "ok", title: `${label}: done`, body: null, link: explorer("tx", sig) });
      refreshAll();
    } catch (e) {
      t.update({ kind: "error", title: `${label} failed`, body: plain(e) });
    }
  };
  const lock = !isAdmin ? "Connect the vault's admin wallet to change this" : undefined;

  const services = ["pricer", "settler", "keeper"].map((name) => {
    const s = status.data?.services.find((x) => x.name === name);
    if (!status.data) return { name, state: status.error ? { cls: "neg", text: name === "pricer" ? "✕ Offline" : "? Unknown: the pricer is offline" } : null };
    if (!s) return { name, state: { cls: "", text: "○ Not reported yet" } };
    const age = status.data.now - s.at;
    let state;
    if (age > (STALE[name] ?? 300)) state = { cls: "neg", text: `✕ Stopped · last seen ${until(s.at, now)}` };
    else if (!s.ok) state = { cls: "neg", text: `! Step failed: ${s.error}` };
    else if (s.attention?.length) state = { cls: "warn", text: `! Needs a human: ${s.attention[0].reason}` };
    else state = { cls: "ok", text: "✓ OK" };
    return { name, s, state };
  });

  return (
    <main className="page" style={{ maxWidth: 1000 }}>
      <div className="between">
        <h1 className="h2">Admin</h1>
        <span className="chip warn">Internal</span>
      </div>
      {!wallet.publicKey ? (
        <div className="notice info"><span>Read only. Connect the vault's admin wallet to pause, unpause or change caps.</span></div>
      ) : !isAdmin && v ? (
        <div className="notice warn"><span>This wallet is not the vault's admin ({short(v.raw.admin.toBase58())}). Read only.</span></div>
      ) : null}

      <div className="tablewrap">
        <table>
          <thead><tr><th>Target</th><th>State</th><th className="num">In use</th><th>Cap (USDC)</th><th>Action</th></tr></thead>
          <tbody>
            {!v ? (
              <tr><td colSpan="5"><Skel h={24} /></td></tr>
            ) : (
              <tr>
                <td><b>Vault</b></td>
                <td>{v.paused ? <span className="chip warn">‖ Paused</span> : <span className="chip ok">● Live</span>}</td>
                <td className="num">{usd(v.reserved, 0)} reserved</td>
                <td className="mono">{pct(v.maxReserved, 0)} of balance · {usd(v.seriesCap, 0)} per option</td>
                <td>
                  <button className={`btn small ${v.paused ? "" : "danger"}`} disabled={!isAdmin} title={lock} onClick={() => send(v.paused ? "Unpause vault" : "Pause vault", setPausedIxs({ admin: wallet.publicKey, paused: !v.paused }))}>
                    {v.paused ? "Unpause vault" : "Pause vault"}
                  </button>
                </td>
              </tr>
            )}
            {(onchainMarkets.data ?? []).map((m) => {
              const draft = caps[m.asset] ?? String(m.cap);
              const valid = /^\d+(\.\d+)?$/.test(draft);
              return (
                <tr key={m.asset}>
                  <td><b>{m.asset}</b></td>
                  <td>{m.enabled ? <span className="chip ok">● Live</span> : <span className="chip warn">‖ Paused</span>}</td>
                  <td className="num">{usd(m.reserved, 0)}</td>
                  <td>
                    <div className="row" style={{ gap: 6, flexWrap: "nowrap" }}>
                      <input className="input sm" style={{ width: 130 }} aria-label={`${m.asset} cap`} value={draft} onChange={(e) => setCaps({ ...caps, [m.asset]: e.target.value })} disabled={!isAdmin} />
                      {draft !== String(m.cap) && (
                        <button className="btn small primary" disabled={!isAdmin || !valid} onClick={() => send(`Set ${m.asset} cap to ${usd(Number(draft), 0)}`, updateMarketIxs({ admin: wallet.publicKey, asset: m.asset, enabled: m.enabled, cap: draft }))}>
                          Save
                        </button>
                      )}
                    </div>
                  </td>
                  <td>
                    <button className="btn small" disabled={!isAdmin} title={lock} onClick={() => send(`${m.enabled ? "Pause" : "Unpause"} ${m.asset}`, updateMarketIxs({ admin: wallet.publicKey, asset: m.asset, enabled: !m.enabled, cap: String(m.cap) }))}>
                      {m.enabled ? "Pause" : "Unpause"}
                    </button>
                  </td>
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>

      <div className="tablewrap">
        <table>
          <thead><tr><th>Service</th><th>Last run</th><th>Status</th><th>Detail</th></tr></thead>
          <tbody>
            {services.map(({ name, s, state }) => (
              <tr key={name}>
                <td><b>{LABEL[name]}</b>{s && "sending" in s ? <div className="small mu">{s.sending ? "sending" : "dry run"}</div> : null}</td>
                <td className="mono">{s ? `${hhmm(s.at)} UTC` : "—"}</td>
                <td>{state ? <span className={`chip ${state.cls}`} style={{ whiteSpace: "normal" }}>{state.text}</span> : <Skel h={20} w={120} />}</td>
                <td className="small mu">
                  {s?.summary}
                  {s?.attention?.slice(0, 3).map((a, i) => (
                    <div key={i} className="warn">{a.label}: {a.reason}</div>
                  ))}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>

      <div className="card">
        <span className="label">Keys</span>
        {!v ? (
          <Skel h={80} />
        ) : (
          [
            ["Admin", v.raw.admin],
            ["Quote signer", v.raw.quoteSigner],
            ["Oracle signer", v.raw.oracleSigner],
            ["Hedger", v.hedgeLive ? v.raw.hedger : null],
          ].map(([k, pk]) => (
            <div key={k} className="kv">
              <span>{k}</span>
              {pk ? (
                <a className="mono" href={explorer("address", pk.toBase58())} target="_blank" rel="noreferrer">{short(pk.toBase58())} ↗</a>
              ) : (
                <span className="mu">not set (hedge not live on devnet)</span>
              )}
            </div>
          ))
        )}
        <span className="small mu">Dispute window {v ? `${v.disputeWindowSecs}s` : "—"} · sales close {v ? `${v.saleCutoffSecs}s` : "—"} before expiry · hedge cap {v ? pct(v.maxHedge, 0) : "—"} of the pool.</span>
      </div>
    </main>
  );
}
