/** App-wide data: markets (pricer), the vault (chain), the user's balances, a clock and toasts. */
import { createContext, useCallback, useContext, useEffect, useRef, useState } from "react";
import { api } from "./api.js";
import { readVault, readMarkets, readBalances } from "./chain.js";
import { useWallet } from "./wallet.jsx";

const Ctx = createContext(null);

/** Poll an async function; returns { data, error, loading, reload }. */
export function usePoll(fn, ms, deps = []) {
  const [state, setState] = useState({ data: null, error: null, loading: true });
  const alive = useRef(true);
  const run = useCallback(async () => {
    try {
      const data = await fn();
      if (alive.current) setState({ data, error: null, loading: false });
    } catch (error) {
      if (alive.current) setState((s) => ({ ...s, error, loading: false }));
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, deps);
  useEffect(() => {
    alive.current = true;
    setState((s) => ({ ...s, loading: true }));
    run();
    const t = ms ? setInterval(run, ms) : null;
    return () => {
      alive.current = false;
      if (t) clearInterval(t);
    };
  }, [run, ms]);
  return { ...state, reload: run };
}

export function useNow(ms = 1000) {
  const [now, setNow] = useState(() => Math.floor(Date.now() / 1000));
  useEffect(() => {
    const t = setInterval(() => setNow(Math.floor(Date.now() / 1000)), ms);
    return () => clearInterval(t);
  }, [ms]);
  return now;
}

export function DataProvider({ children }) {
  const { publicKey } = useWallet();
  const markets = usePoll(async () => (await api.markets()).markets, 30_000);
  const vault = usePoll(readVault, 20_000);
  const onchainMarkets = usePoll(readMarkets, 30_000);
  const balances = usePoll(() => (publicKey ? readBalances(publicKey) : null), 20_000, [publicKey?.toBase58()]);
  const [toasts, setToasts] = useState([]);
  const toast = useCallback((t) => {
    const id = Math.random().toString(36).slice(2);
    setToasts((xs) => [...xs, { id, ...t }]);
    if (t.kind !== "pending") setTimeout(() => setToasts((xs) => xs.filter((x) => x.id !== id)), t.kind === "error" ? 12_000 : 8_000);
    return {
      update: (u) => {
        setToasts((xs) => xs.map((x) => (x.id === id ? { ...x, ...u } : x)));
        if (u.kind && u.kind !== "pending") setTimeout(() => setToasts((xs) => xs.filter((x) => x.id !== id)), u.kind === "error" ? 12_000 : 8_000);
      },
      close: () => setToasts((xs) => xs.filter((x) => x.id !== id)),
    };
  }, []);
  const dismiss = (id) => setToasts((xs) => xs.filter((x) => x.id !== id));
  const refreshAll = useCallback(() => {
    vault.reload();
    onchainMarkets.reload();
    balances.reload();
  }, [vault, onchainMarkets, balances]);
  const marketOf = (asset) => markets.data?.find((m) => m.asset === asset);
  return <Ctx.Provider value={{ markets, vault, onchainMarkets, balances, marketOf, toast, toasts, dismiss, refreshAll }}>{children}</Ctx.Provider>;
}

export const useData = () => useContext(Ctx);
