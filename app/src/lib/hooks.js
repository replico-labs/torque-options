import { useEffect, useMemo, useState } from "react";
import { api } from "./api.js";
import { readPortfolio, readSeries } from "./chain.js";
import { usePoll } from "./store.jsx";
import { useWallet } from "./wallet.jsx";
import { unit } from "./options.js";

/** The pricer's option chain for an asset, grouped by expiry. */
export function useChain(asset) {
  const r = usePoll(() => api.chain(asset), 30_000, [asset]);
  const expiries = useMemo(() => [...new Set((r.data?.rows ?? []).map((x) => x.expiry))].sort((a, b) => a - b), [r.data]);
  const rowsFor = (expiry) => (r.data?.rows ?? []).filter((x) => x.expiry === expiry);
  return { ...r, expiries, rowsFor };
}

export function usePortfolio() {
  const { publicKey } = useWallet();
  return usePoll(() => (publicKey ? readPortfolio(publicKey) : null), 20_000, [publicKey?.toBase58()]);
}

export const useAllSeries = () => usePoll(readSeries, 30_000);

/** The chain row for a series, if the pricer lists it. */
export function rowFor(chainData, s) {
  return chainData?.rows?.find((r) => r.expiry === s.expiry && Math.abs(r.strike - s.strike) < 1e-6 && (s.kind === "put" || Math.abs(r.call.cap - s.cap) < 1e-6));
}
/** Bid/ask/delta for a series: the listed row, else the model price (no spread). */
export function sideOf(chainData, s, market, now) {
  const r = rowFor(chainData, s);
  if (r) return { ...(s.kind === "put" ? r.put : r.call), row: r };
  if (!market) return null;
  const u = unit({ ...s, spot: market.spot, vol: market.vol, days: (s.expiry - now) / 86400 });
  return { bid: u.value, ask: u.value, delta: u.delta, row: null, model: true };
}

/** True while the viewport matches a media query (e.g. phone width). */
export function useMedia(query) {
  const [on, setOn] = useState(() => typeof matchMedia !== "undefined" && matchMedia(query).matches);
  useEffect(() => {
    const m = matchMedia(query);
    const f = () => setOn(m.matches);
    f();
    m.addEventListener("change", f);
    return () => m.removeEventListener("change", f);
  }, [query]);
  return on;
}
export const PHONE = "(max-width: 700px)";
