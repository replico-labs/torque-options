/**
 * Wallet connect through the Wallet Standard: Phantom, Solflare, Backpack and
 * any other wallet that registers itself. Transactions are signed by the
 * wallet and sent by the app.
 */
import { createContext, useContext, useEffect, useMemo, useState, useCallback } from "react";
import { getWallets } from "@wallet-standard/app";
import { PublicKey } from "@solana/web3.js";
import { CHAIN } from "./config.js";

const Ctx = createContext(null);
const LAST = "torque.wallet";
const usable = (w) => w.features["standard:connect"] && w.features["solana:signTransaction"] && w.chains.some((c) => c.startsWith("solana:"));

export function WalletProvider({ children }) {
  const [wallets, setWallets] = useState([]);
  const [wallet, setWallet] = useState(null);
  const [account, setAccount] = useState(null);

  useEffect(() => {
    const api = getWallets();
    const refresh = () => setWallets(api.get().filter(usable));
    refresh();
    const offs = [api.on("register", refresh), api.on("unregister", refresh)];
    return () => offs.forEach((off) => off());
  }, []);

  const connect = useCallback(async (w, silent = false) => {
    const { accounts } = await w.features["standard:connect"].connect(silent ? { silent: true } : undefined);
    const a = accounts.find((x) => x.chains?.some((c) => c.startsWith("solana:"))) ?? accounts[0];
    if (!a) throw new Error("The wallet returned no account");
    setWallet(w);
    setAccount(a);
    localStorage.setItem(LAST, w.name);
  }, []);

  // Reconnect silently to the last wallet used.
  useEffect(() => {
    const name = localStorage.getItem(LAST);
    const w = name && wallets.find((x) => x.name === name);
    if (w && !wallet) connect(w, true).catch(() => {});
  }, [wallets, wallet, connect]);

  useEffect(() => {
    if (!wallet?.features["standard:events"]) return;
    return wallet.features["standard:events"].on("change", ({ accounts }) => {
      if (accounts) setAccount(accounts[0] ?? null);
    });
  }, [wallet]);

  const disconnect = useCallback(async () => {
    await wallet?.features["standard:disconnect"]?.disconnect().catch(() => {});
    localStorage.removeItem(LAST);
    setWallet(null);
    setAccount(null);
  }, [wallet]);

  /** Sign a web3.js Transaction; returns the signed wire bytes. */
  const signTransaction = useCallback(
    async (tx) => {
      const bytes = tx.serialize({ requireAllSignatures: false, verifySignatures: false });
      const [out] = await wallet.features["solana:signTransaction"].signTransaction({ account, transaction: bytes, chain: CHAIN });
      return out.signedTransaction;
    },
    [wallet, account]
  );

  const value = useMemo(
    () => ({ wallets, wallet, account, publicKey: account ? new PublicKey(account.address) : null, connect, disconnect, signTransaction }),
    [wallets, wallet, account, connect, disconnect, signTransaction]
  );
  return <Ctx.Provider value={value}>{children}</Ctx.Provider>;
}

export const useWallet = () => useContext(Ctx);
