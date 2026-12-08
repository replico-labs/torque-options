/**
 * The vault's pricer: Black-Scholes on CoinGecko vol, with a spread that
 * widens as the vault fills up and leans against the side it already holds
 * (a DPMM-style curve), then a signed quote the program accepts.
 *
 * The vault sells at its ask (a buyer buys; a writer covers) and buys at its
 * bid (a buyer sells back; a writer writes). Prices are per unit of the
 * underlying, in USD.
 */
import { randomBytes } from "node:crypto";
import { positionGreeks } from "../optionHedge.js";
import * as P from "../program/client.js";

export const DEFAULTS = {
  /** Vol points added to (ask) or taken off (bid) the reference vol. */
  baseSpreadVol: 0.05,
  /** Extra spread at full utilisation (reserved / max allowed). */
  utilSpreadVol: 0.15,
  /** Lean: per unit of the vault's net vega (as a share of NAV), shift both sides this many vol points. */
  skewVolPerVegaShare: 2,
  /** Each side at least this share of spot away from mid (vol spreads vanish deep in the money). */
  minHalfSpreadShareOfSpot: 0.001,
  /** Never quote a premium below this share of spot per unit (keeps far wings from going to zero). */
  minPremiumShareOfSpot: 0.0005,
  /** Quotes live this long (seconds). */
  validSecs: 30,
  /** Strikes allowed, as a share of spot, and the longest expiry. */
  strikeBand: [0.7, 1.3],
  maxDays: 35,
};

const SIDE = { buy: "ask", cover: "ask", sell: "bid", write: "bid", lock: "bid" };

/** Fair value per unit of a series (capped calls: call(K) - call(cap)). */
export function fairValue({ kind, strike, cap = 0, days, spot, vol }) {
  return positionGreeks({ kind, strike, cap, days: Math.max(days, 1 / 1440), qty: 1, side: "bought", spot, vol });
}

/**
 * Bid and ask per unit.
 *   series   { kind, strike, cap, expiry } in USD and unix seconds
 *   book     { utilisation (0..1), vegaShare: vault net vega / NAV, + long vol }
 */
export function quoteSeries({ series, spot, vol, now, book = { utilisation: 0, vegaShare: 0 }, cfg = DEFAULTS }) {
  const days = (series.expiry - now) / 86_400;
  // A covered call is worth less than the token it locks.
  const maxPay = series.kind === "put" ? series.strike : series.kind === "covered" ? spot : series.cap - series.strike;
  // Short vol (negative vega): raise both sides, so buyers pay more and writers are paid more.
  const lean = -cfg.skewVolPerVegaShare * (book.vegaShare ?? 0);
  const spread = cfg.baseSpreadVol + cfg.utilSpreadVol * Math.min(1, Math.max(0, book.utilisation ?? 0));
  const at = (v) => fairValue({ ...series, days, spot, vol: Math.max(0.05, v) });
  const mid = at(vol + lean);
  const floor = cfg.minPremiumShareOfSpot * spot;
  const half = cfg.minHalfSpreadShareOfSpot * spot;
  const ask = Math.min(maxPay, Math.max(floor, at(vol + lean + spread).value, mid.value + half));
  const bid = Math.max(0, Math.min(maxPay - half, at(vol + lean - spread).value, mid.value - half));
  return { bid, ask, mid: mid.value, delta: mid.delta, vega: mid.vega, days, volBid: vol + lean - spread, volAsk: vol + lean + spread, maxPay };
}

/** Why a series can't be quoted, or null. */
export function checkSeries({ series, spot, now, saleCutoffSecs = 0, side, cfg = DEFAULTS }) {
  if (!["put", "call", "covered"].includes(series.kind)) return "kind must be put, call or covered";
  // Covered calls are only bought from token holders (side "lock"), and only
  // struck at or above spot: you agree to sell above today's price.
  if ((series.kind === "covered") !== (side === "lock")) return series.kind === "covered" ? "covered calls are only written by locking tokens" : "locking tokens writes a covered call";
  if (series.kind === "covered" && (series.cap || series.strike < spot)) return "a covered call has no cap and a strike at or above spot";
  if (series.kind === "call" && !(series.cap > series.strike)) return "a call needs a cap above its strike";
  if (series.kind === "put" && series.cap) return "puts have no cap";
  if (series.expiry <= now) return "expired";
  // Covering (closing) is allowed up to expiry; opening and selling back stop at the cutoff.
  if (side !== "cover" && series.expiry - saleCutoffSecs <= now) return "sales for this series are closed";
  if ((series.expiry - now) / 86_400 > cfg.maxDays) return `expiries up to ${cfg.maxDays} days`;
  if (side === "buy" || side === "write" || side === "lock") {
    const k = series.strike / spot;
    if (k < cfg.strikeBand[0] || k > cfg.strikeBand[1]) return `strike must be ${cfg.strikeBand[0] * 100}%-${cfg.strikeBand[1] * 100}% of spot`;
  }
  return null;
}

const toE6 = (x) => BigInt(Math.round(x * 1e6));
const randomNonce = () => randomBytes(8).readBigUInt64LE(0) & ((1n << 63n) - 1n);

/**
 * A signed quote for `side` ("buy" | "sell" | "write" | "cover"), ready for
 * the client to put an Ed25519 instruction in front of the program call.
 *   trader     the wallet that will sign the trade
 *   key        { asset, kind, strike, cap, expiry } (USD, unix seconds)
 *   slippage   the trader's limit, as a share of the amount (default 1%)
 */
export function signedQuote({ side, vault, trader, key, qty, spot, vol, now, book, signerSecret, signerPublic, saleCutoffSecs = 0, slippage = 0.01, cfg = DEFAULTS }) {
  if (!SIDE[side]) throw new RangeError(`side must be buy, sell, write, cover or lock, got ${side}`);
  if (!(qty > 0)) throw new RangeError("qty must be positive");
  const series = { kind: key.kind, strike: key.strike, cap: key.cap ?? 0, expiry: key.expiry };
  const why = checkSeries({ series, spot, now, saleCutoffSecs, side, cfg });
  if (why) throw new RangeError(why);
  const q = quoteSeries({ series, spot, vol, now, book, cfg });
  const perUnit = SIDE[side] === "ask" ? q.ask : q.bid;
  if (!(perUnit > 0)) throw new RangeError("no bid for this series right now");
  const qtyE6 = toE6(qty);
  // The vault rounds in its own favour: up when it is paid, down when it pays.
  // Per-unit price kept to 12 decimals: for cheap units (kSHIB, kBONK) rounding it
  // to 6 first would be off by a large share of the premium.
  const raw = (qtyE6 * BigInt(Math.round(perUnit * 1e12))) / 1_000_000_000_000n;
  const amount = SIDE[side] === "ask" ? raw + 1n : raw;
  const limit = SIDE[side] === "ask" ? (amount * BigInt(Math.round((1 + slippage) * 1e6))) / 1_000_000n : (amount * BigInt(Math.round((1 - slippage) * 1e6))) / 1_000_000n;
  const onchainKey = { asset: key.asset, kind: key.kind, strike: toE6(key.strike), cap: toE6(key.cap ?? 0), expiry: BigInt(key.expiry) };
  const quote = { qty: qtyE6, amount, limit, validUntil: BigInt(now + cfg.validSecs), nonce: randomNonce() };
  const message = P.quoteMessage({ side, vault, trader, key: onchainKey, qty: quote.qty, amount: quote.amount, validUntil: quote.validUntil, nonce: quote.nonce });
  const signature = P.sign(signerSecret, message);
  return { side, key: onchainKey, quote, perUnit, pricing: q, message: message.toString("base64"), signature: signature.toString("base64"), signer: String(signerPublic) };
}
