/**
 * Phoenix orderbook maths. A book is { bids: [[price, size]...], asks: [...] }
 * with sizes in base units, best price first (as /v1/view/orderbook returns).
 */

export const mid = (book) => (book.bids[0][0] + book.asks[0][0]) / 2;

/**
 * Walks one side of the book for a market order of `size` base units.
 * side "sell" takes bids, "buy" takes asks.
 * Returns { filled, avgPrice, worstPrice, slippageBps (vs mid, always >= 0), complete }.
 */
export function walk(book, side, size) {
  if (!(size > 0)) throw new RangeError(`walk: size must be positive, got ${size}`);
  const levels = side === "sell" ? book.bids : side === "buy" ? book.asks : null;
  if (!levels) throw new RangeError(`walk: side must be buy or sell, got ${side}`);
  let left = size;
  let cost = 0;
  let worst = null;
  for (const [price, qty] of levels) {
    if (left <= 0) break;
    const take = Math.min(left, qty);
    cost += take * price;
    left -= take;
    worst = price;
  }
  const filled = size - left;
  const avgPrice = filled > 0 ? cost / filled : NaN;
  const m = mid(book);
  const slippageBps = filled > 0 ? (Math.abs(avgPrice - m) / m) * 1e4 : NaN;
  return { filled, avgPrice, worstPrice: worst, slippageBps, complete: left <= 1e-12 };
}

/** Base units resting on `side` within `bps` of mid. */
export function depthWithin(book, side, bps) {
  const m = mid(book);
  const levels = side === "sell" ? book.bids : book.asks;
  const limit = side === "sell" ? m * (1 - bps / 1e4) : m * (1 + bps / 1e4);
  return levels.filter(([p]) => (side === "sell" ? p >= limit : p <= limit)).reduce((s, [, q]) => s + q, 0);
}
