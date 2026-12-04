/**
 * A Phoenix perp market's risk parameters, from its /v1/view/exchange/markets
 * entry and its /v1/markets/stats/latest entry, in plain units.
 *
 * Units checked against the live API on 2026-12-03:
 * - takerFee / makerFee are fractions (0.00035 = 3.5 bps).
 * - riskFactors.maintenanceBps is a share of initial margin (5000 = 50%), and
 *   initial margin is 1 / maxLeverage of notional; the SDK's
 *   calculateLiquidationPriceUsd uses maintenanceBps / 10000 / leverage.
 * - Funding rates in the stats feed are PERCENT: current_funding_rate is % per
 *   hourly interval (fundingIntervalSeconds 3600), annualized_funding_rate is
 *   % a year. Checked: /v1/funding/{symbol} fundingAmountPerUnit / markPrice
 *   equals fundingRate / 100.
 * - Funding sign: positive means longs pay shorts, the usual perp convention.
 *   [unverified] for Phoenix specifically.
 */

export function marketParams(marketEntry, statsEntry) {
  if (!marketEntry || !statsEntry) throw new Error("marketParams: need both the market entry and its stats entry");
  if (marketEntry.symbol !== statsEntry.symbol) throw new Error(`marketParams: ${marketEntry.symbol} vs ${statsEntry.symbol}`);
  const tiers = [...(marketEntry.leverageTiers ?? [])].sort((a, b) => a.maxSizeBaseLots - b.maxSizeBaseLots);
  const lotsPerUnit = 10 ** marketEntry.baseLotsDecimals;
  return {
    symbol: marketEntry.symbol,
    coinGeckoId: marketEntry.metadata?.coinGeckoId ?? null,
    status: marketEntry.marketStatus,
    takerFee: marketEntry.takerFee,
    makerFee: marketEntry.makerFee,
    lotSize: 1 / lotsPerUnit,
    tiers: tiers.map((t) => ({ maxLeverage: t.maxLeverage, maxSize: Number(t.maxSizeBaseLots) / lotsPerUnit })),
    maintenanceBps: marketEntry.riskFactors.maintenanceBps,
    upnlBps: marketEntry.riskFactors.upnlBps,
    openInterestCap: Number(marketEntry.openInterestCapBaseLots) / lotsPerUnit,
    fundingIntervalHours: marketEntry.fundingIntervalSeconds / 3600,
    mark: statsEntry.mark_price,
    oracle: statsEntry.oracle_price,
    openInterest: statsEntry.open_interest,
    dayVolumeUsd: statsEntry.day_volume_usd,
    /** Funding as a fraction per hour (the feed gives percent). */
    fundingPerHour: statsEntry.current_funding_rate / 100,
    fundingPerYear: statsEntry.annualized_funding_rate / 100,
  };
}

/** The leverage tier a position of `size` base units falls in (the first whose cap covers it). */
export function tierFor(params, size) {
  const t = params.tiers.find((x) => size <= x.maxSize + 1e-12);
  if (!t) throw new Error(`${params.symbol}: ${size} is above every leverage tier (max ${params.tiers.at(-1)?.maxSize})`);
  return t;
}
