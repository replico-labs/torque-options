import { calculateLiquidationPriceUsd } from "@ellipsis-labs/rise";

/**
 * "What would hedging have cost or saved you?" on a daily price history.
 *
 * The history is cut into back-to-back windows of `horizonDays`. In each
 * window the user holds `holding` and, if hedged, opens a short perp of
 * holding x hedgeRatio at the window's first close and closes it at its last.
 *
 * Per window:
 *   unhedgedPnl = holding x (P_end - P_start)
 *   perpPnl     = -size x (P_end - P_start) + funding - fees - slippage
 *   hedgedPnl   = unhedgedPnl + perpPnl
 *
 * Liquidation: if any daily close in the window reaches the hedge's
 * liquidation price, the perp is treated as closed there and the whole posted
 * collateral is lost (a conservative stand-in for the liquidation penalty),
 * and the holding is unhedged for the rest of the window.
 *
 * LIMITS, stated in the output: daily closes miss intraday highs, so this
 * UNDERSTATES liquidations; funding is a constant rate, not history.
 *
 * inputs
 *   prices          [{ t (ms), price }] daily, oldest first
 *   holding         base units
 *   hedgeRatio      0..1
 *   horizonDays     window length in days (7 = weekly re-hedge)
 *   leverage        user leverage (collateral = notional / leverage)
 *   maxLeverage     market tier max leverage (sets maintenance with maintenanceBps)
 *   maintenanceBps  e.g. 5000
 *   takerFee        fraction
 *   slippageBps     per side, from the live book
 *   fundingPerHour  fraction; positive = the short receives
 */
export function backtest({ prices, holding, hedgeRatio = 1, horizonDays = 7, leverage, maxLeverage, maintenanceBps, takerFee, slippageBps = 0, fundingPerHour = 0 }) {
  if (prices.length < horizonDays + 1) throw new RangeError(`backtest: need more than ${horizonDays} daily prices`);
  const size = holding * hedgeRatio;
  const windows = [];
  for (let i = 0; i + horizonDays < prices.length; i += horizonDays) {
    const slice = prices.slice(i, i + horizonDays + 1);
    const p0 = slice[0].price;
    const p1 = slice.at(-1).price;
    const notional = size * p0;
    const collateral = notional / leverage;
    const liq = calculateLiquidationPriceUsd({
      positionSize: -size,
      entryPriceUsd: p0,
      leverage: maxLeverage,
      maintenanceMarginBps: maintenanceBps,
      collateralUsd: collateral,
    });
    const hitIdx = liq === null ? -1 : slice.findIndex((x, k) => k > 0 && x.price >= liq);
    const liquidated = hitIdx > 0;
    const daysHeld = liquidated ? hitIdx : horizonDays;

    const fees = notional * takerFee * (liquidated ? 1 : 2);
    const slip = notional * (slippageBps / 1e4) * (liquidated ? 1 : 2);
    const funding = notional * fundingPerHour * 24 * daysHeld;
    const unhedgedPnl = holding * (p1 - p0);
    const perpPnl = liquidated ? -collateral - fees - slip + funding : -size * (p1 - p0) + funding - fees - slip;

    windows.push({
      start: slice[0].t,
      end: slice.at(-1).t,
      p0,
      p1,
      move: p1 / p0 - 1,
      high: Math.max(...slice.map((x) => x.price)),
      liquidationPrice: liq,
      liquidated,
      unhedgedPnl,
      hedgedPnl: unhedgedPnl + perpPnl,
      cost: fees + slip - funding,
    });
  }

  const sd = (xs) => {
    const m = xs.reduce((s, x) => s + x, 0) / xs.length;
    return Math.sqrt(xs.reduce((s, x) => s + (x - m) ** 2, 0) / Math.max(1, xs.length - 1));
  };
  const u = windows.map((w) => w.unhedgedPnl);
  const h = windows.map((w) => w.hedgedPnl);
  const worst = [...windows].sort((a, b) => a.unhedgedPnl - b.unhedgedPnl).slice(0, 5);
  return {
    windows,
    summary: {
      count: windows.length,
      totalUnhedged: u.reduce((s, x) => s + x, 0),
      totalHedged: h.reduce((s, x) => s + x, 0),
      totalCost: windows.reduce((s, w) => s + w.cost, 0),
      worstUnhedged: Math.min(...u),
      worstHedged: Math.min(...h),
      sdUnhedged: sd(u),
      sdHedged: sd(h),
      liquidations: windows.filter((w) => w.liquidated).length,
    },
    worst,
    limits: [
      "Daily closes miss intraday highs, so liquidations are understated.",
      "Funding is the current rate held constant, not its history.",
      "A liquidated hedge is assumed to lose all posted collateral.",
    ],
  };
}
