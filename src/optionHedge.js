import { bs, years } from "./math/blackscholes.js";
import { walk, depthWithin } from "./orderbook.js";
import { tierFor } from "./market.js";
import { calculateLiquidationPriceUsd } from "@ellipsis-labs/rise";

/**
 * Greeks of an option position as the holder sees them.
 *   kind  "put" | "call" (calls are capped: long call K, short call cap)
 *   side  "bought" | "written"
 *   qty   underlying units
 * Delta is in underlying units; gamma in units per $1; vega in USD per vol
 * point; theta in USD per day.
 */
export function positionGreeks({ kind, strike, cap = 0, days, qty, side, spot, vol }) {
  const T = years(days);
  const leg = (type, K) => bs({ type, S: spot, K, T, sigma: vol });
  let g;
  if (kind === "put") g = leg("put", strike);
  else if (kind === "call") {
    if (!(cap > strike)) throw new RangeError("capped call: cap must exceed strike");
    const a = leg("call", strike);
    const b = leg("call", cap);
    g = { price: a.price - b.price, delta: a.delta - b.delta, gamma: a.gamma - b.gamma, vega: a.vega - b.vega, theta: a.theta - b.theta };
  } else if (kind === "covered") g = leg("call", strike); // a covered call: a plain (uncapped) call, settled in the locked tokens
  else throw new RangeError(`kind must be put, call or covered, got ${kind}`);
  const sign = side === "written" ? -1 : side === "bought" ? 1 : NaN;
  if (Number.isNaN(sign)) throw new RangeError(`side must be bought or written, got ${side}`);
  return {
    value: sign * g.price * qty,
    delta: sign * g.delta * qty,
    gamma: sign * g.gamma * qty,
    vega: sign * g.vega * qty,
    thetaPerDay: sign * g.theta * qty,
  };
}

/**
 * The Phoenix perp trade that makes an option position delta-neutral, with
 * its cost, liquidation price and what risk remains.
 *
 *   position   { kind, strike, cap, days, qty, side }
 *   spot, vol  current price and the vol used to price the option
 *   leverage   collateral = notional / leverage on Phoenix
 *   params     marketParams(...) for the Phoenix market
 *   book       its orderbook
 *   band       re-hedge when delta drifts by this share of the hedge (default 20%)
 */
export function hedgeOption({ position, spot, vol, leverage, params, book, band = 0.2 }) {
  const g = positionGreeks({ ...position, spot, vol });
  const want = -g.delta; // perp units: + long, - short
  const lots = Math.floor(Math.abs(want) / params.lotSize + 1e-9);
  const size = Number((lots * params.lotSize).toFixed(Math.max(0, Math.round(-Math.log10(params.lotSize)))));
  const side = want >= 0 ? "long" : "short";
  if (size <= 0) {
    return { greeks: g, side: "none", size: 0, note: `Delta ${g.delta.toFixed(4)} is below one ${params.symbol} lot (${params.lotSize}): nothing to hedge.` };
  }
  const tier = tierFor(params, size);
  if (!(leverage > 0 && leverage <= tier.maxLeverage)) throw new RangeError(`leverage must be in (0, ${tier.maxLeverage}]`);

  const fill = walk(book, side === "short" ? "sell" : "buy", size);
  const entry = fill.complete ? fill.avgPrice : params.mark;
  const notional = size * entry;
  const collateral = notional / leverage;
  const hours = position.days * 24;
  // Positive funding: longs pay shorts.
  const fundingPnl = (side === "short" ? 1 : -1) * notional * params.fundingPerHour * hours;
  const liq = calculateLiquidationPriceUsd({
    positionSize: side === "short" ? -size : size,
    entryPriceUsd: entry,
    leverage: tier.maxLeverage,
    maintenanceMarginBps: params.maintenanceBps,
    upnlRiskFactorBps: params.upnlBps,
    collateralUsd: collateral,
  });

  // Price move that shifts delta by `band` of the hedge: |d delta| = |gamma| x dS.
  const rehedgeMove = g.gamma !== 0 ? (band * size) / Math.abs(g.gamma) : Infinity;

  const warnings = [];
  if (!fill.complete) warnings.push(`The visible book cannot fill ${size} ${params.symbol}.`);
  if (size > 0.25 * depthWithin(book, side === "short" ? "sell" : "buy", 100)) warnings.push("Large next to book depth within 1%: expect price impact.");
  if (liq !== null && Math.abs(liq - params.mark) / params.mark < 0.15) warnings.push(`Perp liquidation at ${liq.toFixed(2)} is within 15% of the mark.`);

  return {
    greeks: g,
    side,
    size,
    entry,
    notional,
    leverage,
    collateral,
    fees: 2 * notional * params.takerFee,
    slippageBps: fill.slippageBps,
    fundingPnl,
    liquidationPrice: liq,
    rehedgeEvery: { usd: rehedgeMove, pct: rehedgeMove / spot },
    residual: {
      gamma: g.gamma,
      vegaPerVolPoint: g.vega,
      note:
        g.gamma < 0
          ? "Short gamma: each re-hedge sells after falls and buys after rises, which costs money in choppy markets. A gap skips the re-hedge entirely."
          : "Long gamma: re-hedging locks in gains from price swings; time decay is the cost.",
    },
    warnings,
  };
}

/**
 * Stop-loss for a written option and its perp hedge: when to close, and the
 * two trades that close it together.
 *
 *   written  { kind, strike, cap, days, qty, premiumPerUnit }  (days left)
 *   hedge    { side: "short" | "long" | "none", size }          (the open perp)
 *   rule     { maxLossMultiple }  stop when the option costs this many times
 *            the premium received to buy back (e.g. 2 = lost the premium once
 *            over), and/or { spotAbove } / { spotBelow } price levels
 *   coverQty how much to close (default: all)
 *
 * Order: cover the option first (its signed quote can expire or be refused),
 * then reduce the perp by the same share. The perp market order is the leg
 * least likely to fail, and the brief gap leaves the perp's direction open,
 * which is the direction that has just been paying.
 */
export function stopLossPlan({ written, hedge, spot, vol, rule, coverQty = written.qty }) {
  if (!(coverQty > 0 && coverQty <= written.qty)) throw new RangeError("coverQty must be in (0, qty]");
  const g = positionGreeks({ kind: written.kind, strike: written.strike, cap: written.cap, days: written.days, qty: 1, side: "bought", spot, vol });
  const markPerUnit = g.value;
  const reasons = [];
  if (rule.maxLossMultiple && markPerUnit >= rule.maxLossMultiple * written.premiumPerUnit)
    reasons.push(`buy-back cost ${markPerUnit.toFixed(2)} is ${(markPerUnit / written.premiumPerUnit).toFixed(1)}x the premium received`);
  if (rule.spotAbove && spot >= rule.spotAbove) reasons.push(`spot ${spot} at or above ${rule.spotAbove}`);
  if (rule.spotBelow && spot <= rule.spotBelow) reasons.push(`spot ${spot} at or below ${rule.spotBelow}`);

  const share = coverQty / written.qty;
  const perpClose = hedge && hedge.side !== "none" && hedge.size > 0 ? { venue: "phoenix", action: hedge.side === "short" ? "buy" : "sell", size: hedge.size * share, reduceOnly: true } : null;
  return {
    triggered: reasons.length > 0,
    reasons,
    markPerUnit,
    optionPnl: (written.premiumPerUnit - markPerUnit) * coverQty,
    actions: [{ venue: "torque", action: "cover", qty: coverQty, estimatedAsk: markPerUnit * coverQty }, ...(perpClose ? [perpClose] : [])],
  };
}
