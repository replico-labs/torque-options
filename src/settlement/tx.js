/**
 * Settlement transactions: the oracle-signed settle (anyone may send it; the
 * Ed25519 instruction carries the oracle's signature over the price and
 * window) and the claim_written crank that returns writers' collateral.
 */
import { PublicKey } from "@solana/web3.js";
import { getAssociatedTokenAddressSync } from "@solana/spl-token";
import * as P from "../program/client.js";

/** On-chain series key from a decoded Series. */
export const keyOf = (s) => ({ asset: s.asset, kind: s.kind, strike: s.strike, cap: s.cap, expiry: s.expiry });

/** [ed25519 verify, settle] for one series. `oracleSecret` signs; `caller` pays. */
export function settleIxs({ usdcMint, series, priceE6, window, oracleSecret, oraclePublic, caller }) {
  const vault = P.vaultPda(new PublicKey(usdcMint));
  const key = keyOf(series);
  const addr = P.seriesPda(vault, key);
  const message = P.settleMessage({ vault, series: addr, price: priceE6, windowStart: BigInt(window.start), windowEnd: BigInt(window.end) });
  return [
    P.ed25519Ix({ publicKey: oraclePublic, message, signature: P.sign(oracleSecret, message) }),
    P.settle({ caller, usdcMint: new PublicKey(usdcMint), key, price: priceE6, windowStart: BigInt(window.start), windowEnd: BigInt(window.end) }),
  ];
}

/** claim_written for a writer, paid to their USDC associated token account. */
export function claimWrittenIx({ usdcMint, series, writer, caller }) {
  const mint = new PublicKey(usdcMint);
  return P.claimWritten({ caller, writer: new PublicKey(writer), usdcMint: mint, writerUsdc: getAssociatedTokenAddressSync(mint, new PublicKey(writer), true), key: keyOf(series) });
}
