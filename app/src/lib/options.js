/** Option maths for the UI: value, delta, payoff, collateral. Uses the shared Black-Scholes code. */
import { bs } from "../../../src/math/blackscholes.js";

/** Value and delta of one unit. */
export function unit({ kind, strike, cap = 0, spot, vol, days }) {
  const T = Math.max(days, 1 / 1440) / 365;
  const leg = (type, K) => bs({ type, S: spot, K, T, sigma: Math.max(vol, 0.05) });
  if (kind === "put") {
    const p = leg("put", strike);
    return { value: p.price, delta: p.delta };
  }
  if (kind === "covered") {
    // A covered call is a plain call, settled in the locked tokens.
    const c = leg("call", strike);
    return { value: c.price, delta: c.delta };
  }
  const a = leg("call", strike);
  const b = leg("call", cap);
  return { value: a.price - b.price, delta: a.delta - b.delta };
}

/** What one unit pays at an expiry price. */
export const payoff = ({ kind, strike, cap = 0 }, px) => (kind === "put" ? Math.max(0, strike - px) : Math.max(0, Math.min(px, cap) - strike));
/** The most one unit can pay: the writer's collateral per unit. */
export const maxPay = ({ kind, strike, cap = 0 }) => (kind === "put" ? strike : cap - strike);
export const breakeven = ({ kind, strike }, premiumPerUnit) => (kind === "put" ? strike - premiumPerUnit : strike + premiumPerUnit);

/**
 * A Phoenix perp that offsets the option's delta: size, margin at a given
 * leverage, a simple liquidation estimate (maintenance ~ half of initial
 * margin) and funding per day from the 8-hour rate (in percent).
 */
export function perpHedge({ delta, spot, leverage = 5, funding8hPct = 0 }) {
  const size = -delta; // units of the asset; + long, − short
  const notional = Math.abs(size) * spot;
  const margin = notional / leverage;
  const mm = 0.5 / leverage;
  const liq = size > 0 ? spot * (1 - 1 / leverage + mm) : spot * (1 + 1 / leverage - mm);
  // Longs pay positive funding; shorts receive it.
  const fundingPerDay = -Math.sign(size) * notional * (funding8hPct / 100) * 3;
  return { size, notional, margin, liq, fundingPerDay, leverage };
}
