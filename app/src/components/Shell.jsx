import { useEffect, useRef, useState } from "react";
import { NavLink, Link, useLocation } from "react-router-dom";
import { useWallet } from "../lib/wallet.jsx";
import { useData } from "../lib/store.jsx";
import { api } from "../lib/api.js";
import { explorer, NETWORK } from "../lib/config.js";
import { num, short } from "../lib/format.js";

export const Mark = ({ size = 30 }) => (
  <svg width={size} height={size} viewBox="0 0 100 100" aria-hidden="true" style={{ flex: "none" }}>
    <polygon points="8,26 44,6 44,56 8,76" fill="#8ff03c" />
    <polygon points="56,44 92,24 92,74 56,94" fill="#4fbe2a" />
  </svg>
);

const NAV = [
  ["/markets", "Markets"],
  ["/vault", "Vault"],
  ["/portfolio", "Portfolio"],
];

export function TopBar() {
  const [menu, setMenu] = useState(false);
  const loc = useLocation();
  useEffect(() => setMenu(false), [loc.pathname]);
  return (
    <header className="top">
      <Link to="/" className="brand" aria-label="Torque Markets home">
        <Mark />
        <span>
          <b>TORQUE</b>
          <small>MARKETS</small>
        </span>
      </Link>
      <nav className="nav" aria-label="Main">
        {NAV.map(([to, l]) => (
          <NavLink key={to} to={to} end={to === "/"} className={({ isActive }) => (isActive ? "on" : "")}>{l}</NavLink>
        ))}
      </nav>
      {NETWORK === "devnet" && <span className="chip warn" title="Test network: test USDC, no real money">▲ DEVNET</span>}
      <div className="wslot"><WalletButton /></div>
      <button type="button" className="btn burger" aria-label="Menu" aria-expanded={menu} aria-controls="mnav" onClick={() => setMenu(!menu)}>
        {menu ? "✕" : "☰"}
      </button>
      {menu && (
        <nav id="mnav" className="mnav" aria-label="Main">
          {NAV.map(([to, l]) => (
            <NavLink key={to} to={to} end={to === "/"} className={({ isActive }) => (isActive ? "on" : "")}>{l}</NavLink>
          ))}
          <div style={{ paddingTop: 14 }}><WalletButton /></div>
        </nav>
      )}
    </header>
  );
}

export function ConnectModal({ onClose }) {
  const { wallets, connect } = useWallet();
  const [error, setError] = useState(null);
  return (
    <div className="overlay" role="dialog" aria-modal="true" aria-labelledby="cw" onClick={onClose}>
      <div className="modal" onClick={(e) => e.stopPropagation()}>
        <div className="between">
          <h2 id="cw" className="h3">Connect a wallet</h2>
          <button className="btn small" onClick={onClose} aria-label="Close">✕</button>
        </div>
        {wallets.length === 0 ? (
          <div className="col">
            <p className="mu">No Solana wallet found in this browser. Install one, set it to devnet, then reload.</p>
            <div className="row">
              <a className="btn small" href="https://phantom.com" target="_blank" rel="noreferrer">Phantom ↗</a>
              <a className="btn small" href="https://solflare.com" target="_blank" rel="noreferrer">Solflare ↗</a>
              <a className="btn small" href="https://backpack.app" target="_blank" rel="noreferrer">Backpack ↗</a>
            </div>
          </div>
        ) : (
          wallets.map((w) => (
            <button
              key={w.name}
              className="walletrow"
              onClick={async () => {
                try {
                  await connect(w);
                  onClose();
                } catch (e) {
                  setError(e.message);
                }
              }}
            >
              <img src={w.icon} alt="" />
              {w.name}
            </button>
          ))
        )}
        {error && <div className="notice neg">{error}</div>}
        <p className="small mu">Torque is on {NETWORK}. Switch your wallet to {NETWORK} before you trade.</p>
      </div>
    </div>
  );
}

function WalletButton() {
  const { account, wallet, disconnect } = useWallet();
  const { balances, toast, refreshAll } = useData();
  const [open, setOpen] = useState(false);
  const [picker, setPicker] = useState(false);
  const ref = useRef();
  useEffect(() => {
    const f = (e) => ref.current && !ref.current.contains(e.target) && setOpen(false);
    document.addEventListener("click", f);
    return () => document.removeEventListener("click", f);
  }, []);
  if (!account)
    return (
      <>
        <button className="btn" style={{ minHeight: 40 }} onClick={() => setPicker(true)}>Connect wallet</button>
        {picker && <ConnectModal onClose={() => setPicker(false)} />}
      </>
    );
  const faucet = async () => {
    setOpen(false);
    const t = toast({ kind: "pending", title: "Getting test USDC and tokens…" });
    try {
      const r = await api.faucet(account.address);
      const toks = Object.entries(r.tokens ?? {}).map(([a, n]) => `${num(n, n < 1 ? 4 : 0)} ${a}`);
      t.update({ kind: "ok", title: `${num(r.usdc, 0)} test USDC${toks.length ? ` and ${toks.join(", ")}` : ""} sent`, link: explorer("tx", r.signatures.at(-1)) });
      refreshAll();
      // The RPC can lag the faucet by a few seconds: read again shortly after.
      setTimeout(refreshAll, 4000);
      setTimeout(refreshAll, 12000);
    } catch (e) {
      t.update({ kind: "error", title: "Faucet", body: e.message });
    }
  };
  return (
    <div ref={ref} style={{ position: "relative" }}>
      <button className="btn" style={{ minHeight: 40 }} aria-haspopup="menu" aria-expanded={open} onClick={() => setOpen(!open)}>
        <span className="mono hide-sm">{balances.data ? `${num(balances.data.usdc)} USDC` : "…"}</span>
        <span className="mu hide-sm">|</span>
        {wallet?.icon && <img src={wallet.icon} alt="" width="18" height="18" style={{ borderRadius: 4 }} />}
        <span className="mono">{short(account.address)}</span>
      </button>
      {open && (
        <div className="menu" role="menu">
          <div style={{ padding: "8px 12px" }} className="small mu">
            {balances.data && (
              <>
                <div className="mono">{num(balances.data.usdc)} USDC</div>
                <div className="mono">{num(balances.data.sol, 3)} SOL for fees</div>
                {Object.entries(balances.data.tokens ?? {}).sort((x, y) => x[0].localeCompare(y[0])).map(([a, n]) => (
                  <div key={a} className="mono">{num(n, n < 1 ? 4 : 2)} test {a}</div>
                ))}
              </>
            )}
          </div>
          {NETWORK === "devnet" && <button role="menuitem" onClick={faucet}>Get test USDC and tokens</button>}
          <button role="menuitem" onClick={() => (navigator.clipboard.writeText(account.address), setOpen(false))}>Copy address</button>
          <a role="menuitem" href={explorer("address", account.address)} target="_blank" rel="noreferrer">View on explorer ↗</a>
          <button role="menuitem" onClick={() => (disconnect(), setOpen(false))}>Disconnect</button>
        </div>
      )}
    </div>
  );
}

export function Footer() {
  return (
    <footer className="foot">
      <span>Data provided by CoinGecko · Hedged on Phoenix</span>
      <nav aria-label="Footer">
        <Link to="/markets">Markets</Link>
        <a href="https://github.com/replico-labs/torque-options#readme" target="_blank" rel="noreferrer">Docs</a>
        <Link to="/risk">Risk disclosure</Link>
        <span>Not audited</span>
      </nav>
    </footer>
  );
}

export function Toasts() {
  const { toasts, dismiss } = useData();
  return (
    <div className="toasts" aria-live="polite">
      {toasts.map((t) => (
        <div key={t.id} className="toast" role="status">
          <span aria-hidden="true" className={t.kind === "ok" ? "pos" : t.kind === "error" ? "neg" : "mu"}>
            {t.kind === "ok" ? "✓" : t.kind === "error" ? "!" : "◌"}
          </span>
          <div className="col" style={{ gap: 2 }}>
            <b>{t.title}</b>
            {t.body && <span className="small mu">{t.body}</span>}
            {t.link && (
              <a className="small" href={t.link} target="_blank" rel="noreferrer">View transaction ↗</a>
            )}
          </div>
          <button className="x" aria-label="Dismiss" onClick={() => dismiss(t.id)}>✕</button>
        </div>
      ))}
    </div>
  );
}
