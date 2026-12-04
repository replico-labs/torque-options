import { calculateLiquidationPriceUsd } from "@ellipsis-labs/rise";
import { walk, depthWithin, mid } from "./orderbook.js";
import { tierFor } from "./market.js";

/**
 * Sizes a short-perp hedge for a long spot holding and prices what it costs.
 *
 * inputs
 *   holding     base units held (e.g. 120 SOL)
 *   hedgeRatio  share of the holding to hedge, 0..1 (1 = fully delta-neutral)
 *   leverage    leverage the user posts collateral at (collateral = notional / leverage)
 *   horizonDays how long the hedge is held, for the funding estimate
 *   params      marketParams(...) of the Phoenix market
 *   book        the market's orderbook, for slippage and depth
 *
 * All USD figures are positive costs unless named "...Pnl". Funding is an
 * estimate: the current hourly rate held for the whole horizon.
 */
export function sizeHedge({ holding, hedgeRatio = 1, leverage, horizonDays, params, book }) {
  if (!(holding > 0)) throw new RangeError("sizeHedge: holding must be positive");
  if (!(hedgeRatio > 0 && hedgeRatio <= 1)) throw new RangeError("sizeHedge: hedgeRatio must be in (0, 1]");
  if (!(horizonDays > 0)) throw new RangeError("sizeHedge: horizonDays must be positive");

  // Round DOWN to the market's lot so the hedge never exceeds the holding.
  const lots = Math.floor((holding * hedgeRatio) / params.lotSize + 1e-9);
  const size = Number((lots * params.lotSize).toFixed(Math.max(0, Math.round(-Math.log10(params.lotSize)))));
  if (size <= 0) throw new RangeError(`sizeHedge: ${holding * hedgeRatio} is below one ${params.symbol} lot (${params.lotSize})`);

  const tier = tierFor(params, size);
  if (!(leverage > 0 && leverage <= tier.maxLeverage)) {
    throw new RangeError(`sizeHedge: leverage must be in (0, ${tier.maxLeverage}] for this size on ${params.symbol}`);
  }

  const fill = walk(book, "sell", size);
  const entry = fill.complete ? fill.avgPrice : NaN;
  const notional = size * (Number.isFinite(entry) ? entry : params.mark);
  const collateral = notional / leverage;

  // Costs to open and later close at the taker fee. Slippage on the close is
  // assumed equal to the open's (the book is roughly symmetric); stated.
  const feeOpen = notional * params.takerFee;
  const feeClose = notional * params.takerFee;
  const slippage = fill.complete ? size * Math.abs(mid(book) - entry) * 2 : NaN;

  // Positive funding: longs pay shorts, so the short hedge RECEIVES it.
  const hours = horizonDays * 24;
  const fundingPnl = notional * params.fundingPerHour * hours;

  const liq = calculateLiquidationPriceUsd({
    positionSize: -size,
    entryPriceUsd: Number.isFinite(entry) ? entry : params.mark,
    leverage: tier.maxLeverage,
    maintenanceMarginBps: params.maintenanceBps,
    upnlRiskFactorBps: params.upnlBps,
    collateralUsd: collateral,
  });
  const liqDistance = liq === null ? null : (liq - params.mark) / params.mark;

  const depth1pct = depthWithin(book, "sell", 100);
  const warnings = [];
  if (!fill.complete) warnings.push(`The visible book cannot fill ${size} ${params.symbol}: only ${fill.filled.toFixed(4)} on the bid side.`);
  if (size > 0.25 * depth1pct) warnings.push(`The hedge is ${((size / depth1pct) * 100).toFixed(0)}% of the bids within 1% of mid: expect real price impact.`);
  if (size > 0.1 * params.openInterest) warnings.push(`The hedge is ${((size / params.openInterest) * 100).toFixed(0)}% of ${params.symbol} open interest on Phoenix.`);
  if (params.openInterest + size > params.openInterestCap) warnings.push(`The hedge would take ${params.symbol} open interest past Phoenix's cap.`);
  if (liqDistance !== null && liqDistance < 0.15) warnings.push(`Liquidation is only ${(liqDistance * 100).toFixed(1)}% above the mark: a gap up closes the hedge and leaves the holding open.`);
  if (params.status !== "active") warnings.push(`${params.symbol} market status is ${params.status}.`);

  return {
    symbol: params.symbol,
    side: "short",
    size,
    lots,
    hedgeRatio: size / holding,
    entry,
    mark: params.mark,
    notional,
    leverage,
    maxLeverage: tier.maxLeverage,
    collateral,
    fees: feeOpen + feeClose,
    slippage,
    slippageBps: fill.slippageBps,
    fundingPnl,
    fundingPerYear: params.fundingPerYear,
    totalCost: feeOpen + feeClose + (Number.isFinite(slippage) ? slippage : 0) - fundingPnl,
    liquidationPrice: liq,
    liquidationDistance: liqDistance,
    depthWithin1pct: depth1pct,
    warnings,
  };
}

/**
 * Delta drift: how far the hedge has moved from the target as the holding
 * changes. Returns { netDelta, driftRatio, rehedge, adjust } in base units;
 * `adjust` is the perp size change (negative = sell more) to get back to target.
 */
export function drift({ holding, perpShort, hedgeRatio = 1, band = 0.1 }) {
  const target = holding * hedgeRatio;
  const netDelta = holding - perpShort;
  const driftRatio = target > 0 ? (perpShort - target) / target : 0;
  return { netDelta, driftRatio, rehedge: Math.abs(driftRatio) > band, adjust: perpShort - target };
}
