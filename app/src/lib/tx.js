/**
 * Builds Torque transactions for the connected wallet: get a signed quote,
 * put the Ed25519 check in front of the program call, have the wallet sign,
 * send and confirm.
 */
import { PublicKey, Transaction } from "@solana/web3.js";
import { createAssociatedTokenAccountIdempotentInstruction, getAssociatedTokenAddressSync } from "@solana/spl-token";
import { Buffer } from "buffer";
import { connection, usdcMint, shareMint, ata, P } from "./chain.js";
import { api } from "./api.js";

/** Program errors in plain words, by code (6000 + position in programs/torque_options/src/errors.rs). */
const CODES = {
  0: "Trading is paused.",
  5: "The quote expired. Get a fresh one and try again.",
  6: "Sales for this option are closed: it is too close to expiry.",
  7: "This option has expired.",
  10: "The price moved past your limit. Get a fresh quote.",
  11: "The price is outside the allowed range.",
  12: "The vault has reached its capacity. Try a smaller size.",
  13: "This option has reached its size cap. Try a smaller size.",
  14: "The vault doesn't have enough free liquidity for that right now.",
  15: "This option has not settled yet.",
  17: "Claims open when the dispute window ends.",
  20: "That is more than you hold.",
  22: "Enter an amount above zero.",
  23: "This market is not open for trading.",
  24: "The vault can't sell more of this market right now.",
};
const WORDS = [
  [/insufficient (funds|lamports)|custom program error: 0x1\b/i, "Not enough USDC (or SOL for fees) in your wallet. On devnet, use Get test USDC."],
  [/User rejected|rejected the request|declined|denied/i, "You cancelled in your wallet."],
  [/Blockhash not found|block height exceeded/i, "The network took too long. Try again."],
];
export function plain(e) {
  const text = `${e?.message ?? e} ${(e?.logs ?? e?.transactionLogs ?? []).join(" ")}`;
  const hex = text.match(/custom program error: (0x[0-9a-f]+)/i)?.[1] ?? text.match(/"Custom":(\d+)/)?.[1];
  if (hex) {
    const code = Number(hex) - 6000;
    if (CODES[code]) return CODES[code];
  }
  for (const [re, msg] of WORDS) if (re.test(text)) return msg;
  return String(e?.message ?? e).slice(0, 200);
}

/**
 * Sends instructions signed by the wallet. `onStage` gets "sign", "send",
 * "confirmed" (with the signature).
 */
export async function sendIxs({ wallet, ixs, onStage = () => {} }) {
  const payer = wallet.publicKey;
  const { blockhash, lastValidBlockHeight } = await connection.getLatestBlockhash("confirmed");
  const tx = new Transaction({ feePayer: payer, blockhash, lastValidBlockHeight }).add(...ixs);
  onStage("sign");
  const signed = await wallet.signTransaction(tx);
  onStage("send");
  const sig = await connection.sendRawTransaction(signed, { skipPreflight: false, preflightCommitment: "confirmed" });
  const res = await connection.confirmTransaction({ signature: sig, blockhash, lastValidBlockHeight }, "confirmed");
  if (res.value.err) throw new Error(`Transaction failed: ${JSON.stringify(res.value.err)}`);
  onStage("confirmed", sig);
  return sig;
}

/** A signed quote from the pricer, decoded for the program. */
export async function getQuote({ side, trader, key, qty, slippage = 0.01 }) {
  const q = await api.quote({ side, trader: trader.toBase58(), key: { asset: key.asset, kind: key.kind, strike: key.strike, cap: key.cap || 0, expiry: key.expiry }, qty, slippage });
  return {
    raw: q,
    perUnit: q.perUnit,
    amount: Number(q.quote.amount) / 1e6,
    limit: Number(q.quote.limit) / 1e6,
    validUntil: Number(q.quote.validUntil),
    onKey: { ...q.key, strike: BigInt(q.key.strike), cap: BigInt(q.key.cap), expiry: BigInt(q.key.expiry) },
    onQuote: Object.fromEntries(Object.entries(q.quote).map(([k, v]) => [k, BigInt(v)])),
    verify: P.ed25519Ix({ publicKey: new PublicKey(q.signer), message: Buffer.from(q.message, "base64"), signature: Buffer.from(q.signature, "base64") }),
  };
}

const ensureUsdc = (owner) => createAssociatedTokenAccountIdempotentInstruction(owner, ata(owner), owner, usdcMint);

/** The trade instructions for a quote. side: buy | sell | write | cover. */
export function tradeIxs({ side, owner, quote }) {
  const common = { usdcMint, key: quote.onKey, quote: quote.onQuote };
  const usdc = ata(owner);
  const ix = {
    buy: () => P.buy({ buyer: owner, buyerUsdc: usdc, ...common }),
    sell: () => P.sell({ owner, ownerUsdc: usdc, ...common }),
    write: () => P.write({ writer: owner, writerUsdc: usdc, ...common }),
    cover: () => P.cover({ writer: owner, writerUsdc: usdc, ...common }),
  }[side]();
  return [ensureUsdc(owner), quote.verify, ix];
}

/** Lock tokens and write a covered call to the vault (premium paid now). */
export function lockIxs({ owner, quote, mint }) {
  return [
    ensureUsdc(owner),
    quote.verify,
    P.lockAndWrite({ writer: owner, usdcMint, writerTokens: ata(owner, mint), writerUsdc: ata(owner), key: quote.onKey, quote: quote.onQuote }),
  ];
}
export const claimLockedIxs = ({ owner, series, mint }) => [
  createAssociatedTokenAccountIdempotentInstruction(owner, ata(owner, mint), owner, mint),
  P.claimLocked({ caller: owner, writer: owner, usdcMint, writerTokens: ata(owner, mint), key: series.key }),
];

export const claimIxs = ({ owner, series }) => [ensureUsdc(owner), P.claim({ owner, usdcMint, ownerUsdc: ata(owner), key: series.key })];
export const claimWrittenIxs = ({ owner, series }) => [ensureUsdc(owner), P.claimWritten({ caller: owner, writer: owner, usdcMint, writerUsdc: ata(owner), key: series.key })];

export function depositIxs({ owner, amount }) {
  const userShares = getAssociatedTokenAddressSync(shareMint, owner, true);
  return [
    createAssociatedTokenAccountIdempotentInstruction(owner, userShares, owner, shareMint),
    P.deposit({ user: owner, usdcMint, userUsdc: ata(owner), userShares, amount: BigInt(Math.round(amount * 1e6)) }),
  ];
}
export function withdrawIxs({ owner, shares, decimals = 6 }) {
  const userShares = getAssociatedTokenAddressSync(shareMint, owner, true);
  return [ensureUsdc(owner), P.withdraw({ user: owner, usdcMint, userUsdc: ata(owner), userShares, shares: BigInt(Math.floor(shares * 10 ** decimals)) })];
}

/** Admin: pause or unpause the whole vault (signed by the vault's admin key). */
export const setPausedIxs = ({ admin, paused }) => [P.setPaused({ admin, vault: P.vaultPda(usdcMint), paused })];
/** Admin: open or close a market and set its reserve cap (USDC). */
export const updateMarketIxs = ({ admin, asset, enabled, cap }) => [P.updateMarket({ admin, vault: P.vaultPda(usdcMint), asset, enabled, reserveCap: P.toE6(cap) })];
