import { useEffect, useRef, useState } from "react";
import { ASSETS, GROUPS } from "../lib/config.js";
import { change, price, mmss, until, hhmm } from "../lib/format.js";
import { useData } from "../lib/store.jsx";
import { payoff } from "../lib/options.js";

export const Avatar = ({ asset }) => <span className="av" aria-hidden="true">{asset}</span>;

/** Searchable asset list with spot and 24h change. */
export function AssetPicker({ value, onChange, compact = false }) {
  const { markets } = useData();
  const [open, setOpen] = useState(false);
  const [q, setQ] = useState("");
  const ref = useRef();
  useEffect(() => {
    const f = (e) => ref.current && !ref.current.contains(e.target) && setOpen(false);
    document.addEventListener("click", f);
    return () => document.removeEventListener("click", f);
  }, []);
  const m = markets.data?.find((x) => x.asset === value);
  const list = (markets.data ?? []).filter((x) => `${x.asset} ${ASSETS[x.asset]?.name ?? ""}`.toLowerCase().includes(q.toLowerCase()));
  return (
    <div ref={ref} style={{ position: "relative" }}>
      <button type="button" aria-haspopup="listbox" aria-expanded={open} onClick={() => setOpen(!open)} className="walletrow" style={{ width: "100%", minHeight: compact ? 44 : 52, padding: "0 12px" }}>
        <Avatar asset={value} />
        <span style={{ flex: 1 }}>
          <b>{compact ? value : ASSETS[value]?.name ?? value}</b>
          {m && (
            <>
              <br />
              <span className="mono small mu">
                {price(m.spot)} <span className={m.change24h >= 0 ? "pos" : "neg"}>{change(m.change24h)}</span>
              </span>
            </>
          )}
        </span>
        <span aria-hidden="true">▾</span>
      </button>
      {open && (
        <div className="menu" role="listbox" style={{ left: 0, right: "auto", minWidth: 300, maxHeight: 440, overflowY: "auto", flexDirection: "column", flexWrap: "nowrap" }}>
          <input className="input sm" placeholder="Search assets" value={q} onChange={(e) => setQ(e.target.value)} aria-label="Search assets" autoFocus style={{ marginBottom: 6 }} />
          {GROUPS.map(([g, label]) => {
            const rows = list.filter((x) => (x.group ?? ASSETS[x.asset]?.group) === g);
            return rows.length ? (
              <div key={g} style={{ display: "contents" }}>
                <div className="label" style={{ padding: "8px 12px 4px" }}>{label}</div>
                {rows.map((x) => (
            <button
              key={x.asset}
              role="option"
              aria-selected={x.asset === value}
              onClick={() => {
                onChange(x.asset);
                setOpen(false);
              }}
              style={{ display: "flex", alignItems: "center", gap: 10 }}
            >
              <Avatar asset={x.asset} />
              <span style={{ flex: 1 }}>
                <b>{x.asset}</b> <span className="mu">{ASSETS[x.asset]?.name}</span>
                {x.source === "phoenix" && <span className="chip" style={{ marginLeft: 6 }} title="Priced and settled on Phoenix's mark price">Phoenix price</span>}
              </span>
              <span className="mono small">
                {price(x.spot)}
                <br />
                <span className={x.change24h >= 0 ? "pos" : "neg"}>{change(x.change24h)}</span>
              </span>
            </button>
                ))}
              </div>
            ) : null;
          })}
        </div>
      )}
    </div>
  );
}

/** The quote countdown ring: every quote holds for 30 seconds. */
export function QuoteTimer({ validUntil, now, total = 30, loading }) {
  const left = validUntil ? Math.max(0, validUntil - now) : 0;
  const r = 8,
    c = 2 * Math.PI * r;
  return (
    <span className="ring" aria-live="off">
      <svg width="20" height="20" viewBox="0 0 20 20" aria-hidden="true">
        <circle cx="10" cy="10" r={r} fill="none" stroke="var(--line)" strokeWidth="2.5" />
        <circle cx="10" cy="10" r={r} fill="none" stroke="var(--acf)" strokeWidth="2.5" strokeDasharray={c} strokeDashoffset={c * (1 - left / total)} transform="rotate(-90 10 10)" />
      </svg>
      {loading ? "Refreshing quote…" : validUntil ? `Quote holds ${left}s` : "Estimate"}
    </span>
  );
}

/** Status of an option along its life (Portfolio pills). */
export function statusOf({ series, qty, now, disputeWindowSecs, saleCutoffSecs, payout }) {
  if (series.settled) {
    const opens = series.settledAt + disputeWindowSecs;
    if (now < opens) return { key: "dispute", icon: "⏱", text: `Settled, claims open in ${mmss(opens - now)}`, cls: "info" };
    if (qty === 0) return { key: "claimed", icon: "✓", text: "Claimed", cls: "" };
    if (payout > 0) return { key: "claimable", icon: "★", text: `Claimable ${price(payout)}`, cls: "ok" };
    return { key: "worthless", icon: "○", text: "Expired worthless", cls: "" };
  }
  if (now >= series.expiry) return { key: "pricing", icon: "⋯", text: "Expired, being priced", cls: "warn" };
  if (now >= series.expiry - saleCutoffSecs) return { key: "closed", icon: "◐", text: "Selling closed", cls: "warn" };
  return { key: "open", icon: "●", text: "Open", cls: "ok" };
}
export const Pill = ({ s }) => (
  <span className={`chip ${s.cls}`}>
    {s.icon} {s.text}
  </span>
);

/** P&L at expiry against the asset price, for `qty` units bought (side +1) or written (−1). */
export function PayoffChart({ series, premium, qty, side = 1, spot, height = 200, onStrike, strikeRange }) {
  const ref = useRef();
  const w = 640,
    h = height,
    pad = 28;
  const lo = Math.min(spot, series.strike) * 0.75,
    hi = Math.max(spot, series.cap || series.strike) * 1.2;
  const xs = Array.from({ length: 121 }, (_, i) => lo + ((hi - lo) * i) / 120);
  const ys = xs.map((p) => side * (payoff(series, p) * qty - premium));
  const ymin = Math.min(...ys, 0),
    ymax = Math.max(...ys, 0);
  const X = (p) => pad + ((p - lo) / (hi - lo)) * (w - 2 * pad);
  const Y = (v) => h - pad - ((v - ymin) / (ymax - ymin || 1)) * (h - 2 * pad);
  const path = xs.map((p, i) => `${i ? "L" : "M"}${X(p).toFixed(1)},${Y(ys[i]).toFixed(1)}`).join("");
  const perUnit = qty > 0 ? premium / qty : 0;
  const be = series.kind === "put" ? series.strike - perUnit : series.strike + perUnit;
  const drag = (e) => {
    if (!onStrike) return;
    const rect = ref.current.getBoundingClientRect();
    const p = lo + (((e.clientX - rect.left) / rect.width) * w - pad) / (w - 2 * pad) * (hi - lo);
    onStrike(Math.min(strikeRange[1], Math.max(strikeRange[0], p)));
  };
  return (
    <svg
      ref={ref}
      viewBox={`0 0 ${w} ${h}`}
      width="100%"
      role="img"
      aria-label={`Profit and loss at expiry. Strike ${price(series.strike)}, breakeven ${price(be)}.`}
      onPointerDown={(e) => onStrike && (e.currentTarget.setPointerCapture(e.pointerId), drag(e))}
      onPointerMove={(e) => e.buttons && drag(e)}
      style={{ touchAction: "none", cursor: onStrike ? "ew-resize" : "default" }}
    >
      <line x1={pad} x2={w - pad} y1={Y(0)} y2={Y(0)} stroke="var(--line)" />
      <path d={path} fill="none" stroke="var(--ac)" strokeWidth="2.5" />
      <line x1={X(spot)} x2={X(spot)} y1={pad / 2} y2={h - pad} stroke="var(--mu)" strokeDasharray="3 4" />
      <text x={X(spot) + 4} y={pad - 2} fontSize="11" fill="var(--mu)">spot {price(spot)}</text>
      <line x1={X(series.strike)} x2={X(series.strike)} y1={pad / 2} y2={h - pad} stroke="var(--acf)" strokeWidth={onStrike ? 3 : 1.5} />
      <text x={X(series.strike) + 4} y={h - pad + 16} fontSize="11" fill="var(--tx)">strike {price(series.strike)}</text>
      {be > lo && be < hi && <circle cx={X(be)} cy={Y(0)} r="4" fill="var(--bg)" stroke="var(--tx)" strokeWidth="1.5" />}
      <text x={pad} y={Y(ymax) - 4 < 10 ? 12 : Y(ymax) - 4} fontSize="11" fill="var(--ac)">▲ +{price(ymax)}</text>
      {ymin < 0 && <text x={w - pad} y={Y(ymin) + 14 > h ? h - 2 : Y(ymin) + 14} textAnchor="end" fontSize="11" fill="var(--neg)">▼ {price(ymin)}</text>}
    </svg>
  );
}

/** A small price line chart from [{t, price}]. */
export function PriceChart({ points, height = 120, marks = [] }) {
  if (!points?.length) return <div className="skeleton" style={{ height }} />;
  const w = 640,
    h = height,
    pad = 6;
  const t0 = points[0].t,
    t1 = points.at(-1).t;
  const ps = points.map((p) => p.price);
  const lo = Math.min(...ps),
    hi = Math.max(...ps);
  const X = (t) => pad + ((t - t0) / (t1 - t0 || 1)) * (w - 2 * pad);
  const Y = (v) => h - pad - ((v - lo) / (hi - lo || 1)) * (h - 2 * pad);
  const d = points.map((p, i) => `${i ? "L" : "M"}${X(p.t).toFixed(1)},${Y(p.price).toFixed(1)}`).join("");
  const up = ps.at(-1) >= ps[0];
  return (
    <svg viewBox={`0 0 ${w} ${h}`} width="100%" role="img" aria-label={`Price from ${price(ps[0])} to ${price(ps.at(-1))}, low ${price(lo)}, high ${price(hi)}`}>
      <path d={d} fill="none" stroke={up ? "var(--ac)" : "var(--neg)"} strokeWidth="2" />
      {marks.map((m) => (
        <line key={m.label} x1={pad} x2={w - pad} y1={Y(m.price)} y2={Y(m.price)} stroke="var(--mu)" strokeDasharray="3 4" />
      ))}
    </svg>
  );
}

export const Skel = ({ h = 16, w = "100%" }) => <div className="skeleton" style={{ height: h, width: w }} />;

export function useExpiryText(t, now) {
  return `${hhmm(t)} UTC · ${until(t, now)}`;
}

/** A dialog: centred on desktop, a bottom sheet with a grip on phones. */
export function Sheet({ label, onClose, children, width = 460 }) {
  useEffect(() => {
    const f = (e) => e.key === "Escape" && onClose();
    document.addEventListener("keydown", f);
    return () => document.removeEventListener("keydown", f);
  }, [onClose]);
  return (
    <div className="overlay" role="dialog" aria-modal="true" aria-label={label} onClick={onClose}>
      <div className="sheetbox" style={{ width: "100%", maxWidth: width, maxHeight: "92vh", overflow: "auto" }} onClick={(e) => e.stopPropagation()}>
        <div className="sheet-grip only-sm" aria-hidden="true"><span /></div>
        {children}
        <button className="btn block" style={{ marginTop: 8 }} onClick={onClose}>Close</button>
      </div>
    </div>
  );
}
