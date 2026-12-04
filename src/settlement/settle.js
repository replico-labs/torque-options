/**
 * Settlement decisions, as pure functions: the averaging window, a cleaned
 * average of CoinGecko prices inside it, data-quality checks and the
 * cross-check against a second source (Phoenix). The runtime
 * (scripts/settler.mjs) fetches data, signs and sends.
 *
 * The window is the same one the hedge keeper unwinds across
 * (src/keeper/policy.js), so the vault's hedge is flat when the price is fixed.
 */
import { DEFAULTS as KEEPER } from "../keeper/policy.js";

export const DEFAULTS = {
  window: KEEPER.settleWindow, // { before, after } seconds around expiry
  /** At least this many prices inside the window... */
  minPoints: 6,
  /** ...with no gap longer than this (seconds). */
  maxGapSecs: 900,
  /** Prices further than this from their neighbours' median are dropped as outliers. */
  outlierShare: 0.05,
  /** Refuse to sign if the second source disagrees by more than this. */
  maxDeviation: 0.02,
  /** Wait this long after the window closes, for the data to land. */
  settleDelaySecs: 120,
};

export const windowFor = (expiry, cfg = DEFAULTS) => ({ start: expiry - cfg.window.before, end: expiry + cfg.window.after });

const median = (xs) => {
  const s = [...xs].sort((a, b) => a - b);
  const m = s.length >> 1;
  return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2;
};

/**
 * The settlement average over [start, end]: the mean of the prices inside
 * it after dropping outliers. Returns { ok, price, n, dropped, maxGap, points (each marked dropped or not) } or
 * { ok: false, reason }.
 */
export function averagePrice(points, { start, end }, cfg = DEFAULTS) {
  const inside = points.filter((p) => p.t >= start && p.t <= end && Number.isFinite(p.price) && p.price > 0).sort((a, b) => a.t - b.t);
  if (inside.length < cfg.minPoints) return { ok: false, reason: `only ${inside.length} prices in the window (need ${cfg.minPoints})` };
  const edges = [start, ...inside.map((p) => p.t), end];
  let maxGap = 0;
  for (let i = 1; i < edges.length; i++) maxGap = Math.max(maxGap, edges[i] - edges[i - 1]);
  if (maxGap > cfg.maxGapSecs) return { ok: false, reason: `a ${maxGap}s gap in the data (max ${cfg.maxGapSecs}s)` };
  // A price is an outlier when it is far from its neighbours (the two on each
  // side): an isolated spike is dropped, while a real trend, where
  // neighbours move together, is kept.
  const marked = inside.map((p, i) => {
    const near = inside.slice(Math.max(0, i - 2), i).concat(inside.slice(i + 1, i + 3)).map((q) => q.price);
    return { ...p, dropped: Math.abs(p.price / median(near) - 1) > cfg.outlierShare };
  });
  const kept = marked.filter((p) => !p.dropped);
  if (kept.length < cfg.minPoints) return { ok: false, reason: `too many outliers (${inside.length - kept.length} of ${inside.length})` };
  const price = kept.reduce((a, p) => a + p.price, 0) / kept.length;
  return { ok: true, price, n: kept.length, dropped: inside.length - kept.length, maxGap, points: marked };
}

/** USD to the program's 6-decimal integer. */
export const toE6 = (usd) => BigInt(Math.round(usd * 1e6));

/**
 * What to do with one series now.
 *   series     decoded Series (expiry etc. as on chain)
 *   points     CoinGecko prices covering the window
 *   reference  a second price for the window from another source, or null
 * Returns { action: "wait" | "skip" | "hold" | "settle", reason, window, average }
 *   hold = do not sign; a person must look (sources disagree, bad data).
 */
export function decide({ series, now, points, reference = null, cfg = DEFAULTS }) {
  const expiry = Number(series.expiry);
  const w = windowFor(expiry, cfg);
  if (series.settled) return { action: "skip", reason: "already settled", window: w };
  if (Number(series.openQty) + Number(series.writtenQty ?? 0n) === 0) return { action: "skip", reason: "nothing open", window: w };
  if (now < w.end + cfg.settleDelaySecs) return { action: "wait", reason: `window closes at ${new Date(w.end * 1000).toISOString()}`, window: w };
  const avg = averagePrice(points ?? [], w, cfg);
  if (!avg.ok) return { action: "hold", reason: `CoinGecko data: ${avg.reason}`, window: w };
  if (reference != null) {
    const dev = Math.abs(avg.price / reference - 1);
    if (dev > cfg.maxDeviation) return { action: "hold", reason: `CoinGecko ${avg.price.toFixed(4)} vs second source ${reference.toFixed(4)}: ${(dev * 100).toFixed(2)}% apart`, window: w, average: avg };
  }
  return { action: "settle", reason: `average of ${avg.n} prices${avg.dropped ? `, ${avg.dropped} outliers dropped` : ""}${reference != null ? `, within ${(cfg.maxDeviation * 100).toFixed(0)}% of the second source` : ", no second source"}`, window: w, average: avg };
}
