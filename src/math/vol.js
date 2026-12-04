/**
 * Realised volatility from a price history.
 *
 * Uses close-to-close log returns and the sample standard deviation,
 * annualised by sqrt(periodsPerYear). Crypto trades every day, so daily
 * closes annualise with 365, not 252.
 */

/** Log returns of consecutive prices. Rejects non-positive prices. */
export function logReturns(prices) {
  const out = [];
  for (let i = 1; i < prices.length; i++) {
    const a = prices[i - 1];
    const b = prices[i];
    if (!(a > 0) || !(b > 0)) throw new RangeError(`logReturns: price at ${a > 0 ? i : i - 1} is not positive`);
    out.push(Math.log(b / a));
  }
  return out;
}

/** Sample standard deviation (n - 1). */
export function stdev(xs) {
  if (xs.length < 2) throw new RangeError("stdev: need at least 2 values");
  const mean = xs.reduce((s, x) => s + x, 0) / xs.length;
  const v = xs.reduce((s, x) => s + (x - mean) ** 2, 0) / (xs.length - 1);
  return Math.sqrt(v);
}

/** Annualised realised vol (fraction) from prices sampled `periodsPerYear` times a year. */
export function realizedVol(prices, periodsPerYear = 365) {
  if (prices.length < 3) throw new RangeError("realizedVol: need at least 3 prices");
  return stdev(logReturns(prices)) * Math.sqrt(periodsPerYear);
}

/**
 * Realised vol over the trailing `window` prices, for each point that has a
 * full window. Returns [{ index, vol }].
 */
export function rollingVol(prices, window, periodsPerYear = 365) {
  const out = [];
  for (let i = window - 1; i < prices.length; i++) {
    out.push({ index: i, vol: realizedVol(prices.slice(i - window + 1, i + 1), periodsPerYear) });
  }
  return out;
}
