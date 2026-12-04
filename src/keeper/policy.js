/**
 * The vault hedge keeper's decisions, as pure functions: what the vault's
 * option book is exposed to, what Phoenix perp position offsets it, whether
 * the gap is worth trading, and whether the margin needs topping up.
 * Nothing here touches a chain; src/keeper/keeper.js turns a plan into
 * transactions.
 *
 * Sign conventions: deltas and perp positions are in underlying units
 * (SOL), + long, - short, from the vault's side.
 */
import { positionGreeks } from "../optionHedge.js";

const E6 = 1e6;
const DAY = 86_400;

export const DEFAULTS = {
  /** Settlement averages the price over [expiry - before, expiry + after] (seconds). */
  settleWindow: { before: 1800, after: 1800 },
  /** Re-hedge when the gap is at least this share of the hedge... */
  bandFrac: 0.1,
  /** ...tightening linearly to `minBandFrac` over the last `tightenSecs` before the window. */
  minBandFrac: 0.02,
  tightenSecs: 2 * DAY,
  /** Never trade less than this many lots, and at most this much per step (slices into the book). */
  minLots: 1,
  maxTradeBase: 25,
  /** Worst price accepted, as a share away from the reference price. */
  maxSlippage: 0.01,
  /** Margin: keep equity at notional / targetLeverage; top up below notional / maxLeverage. */
  targetLeverage: 3,
  maxLeverage: 5,
  /** Phoenix holds deposits this many slots before they can be withdrawn. */
  depositCooldownSlots: 150,
};

/**
 * Share of a series' payout not yet fixed. Settlement uses the average price
 * over the window, so each second inside it fixes a slice of the payout: the
 * hedge unwinds in step, a TWAP matching the averaging. 1 before the window,
 * 0 after.
 */
export function unfixedShare(expiry, now, w = DEFAULTS.settleWindow) {
  const ws = expiry - w.before;
  const we = expiry + w.after;
  if (now <= ws) return 1;
  if (now >= we) return 0;
  return (we - now) / (we - ws);
}

/**
 * The vault's option book. Each series: the vault sold `openQty` (short) and
 * bought `writtenQty` from writers (long). Quantities and prices on-chain
 * have 6 decimals; decoded series can be passed straight in.
 *
 * Returns the vault's total delta and gamma and a line per series.
 */
export function bookGreeks({ series, spot, vol, now, settleWindow = DEFAULTS.settleWindow }) {
  let delta = 0;
  let gamma = 0;
  const lines = [];
  for (const s of series) {
    const net = (Number(s.writtenQty ?? 0n) - Number(s.openQty ?? 0n)) / E6; // + long, - short
    const expiry = Number(s.expiry);
    const share = s.settled ? 0 : unfixedShare(expiry, now, settleWindow);
    if (net === 0 || share === 0) {
      lines.push({ series: s, net, share, delta: 0, gamma: 0 });
      continue;
    }
    // Inside the window the option is close to expiry: price its remaining
    // slice with a floor of one minute so Black-Scholes stays finite.
    const days = Math.max(expiry - now, 60) / DAY;
    const g = positionGreeks({
      kind: s.kind,
      strike: Number(s.strike) / E6,
      cap: Number(s.cap ?? 0n) / E6,
      days,
      qty: Math.abs(net),
      side: net > 0 ? "bought" : "written",
      spot,
      vol,
    });
    delta += g.delta * share;
    gamma += g.gamma * share;
    lines.push({ series: s, net, share, delta: g.delta * share, gamma: g.gamma * share });
  }
  return { delta, gamma, lines };
}

/** Rounds a size to whole lots, toward zero. */
export const toLots = (x, lotSize) => Math.trunc(x / lotSize + (x >= 0 ? 1e-9 : -1e-9)) * lotSize;
const tidy = (x, lotSize) => Number(x.toFixed(Math.max(0, Math.round(-Math.log10(lotSize)))));

/**
 * Re-hedge band as a share of the hedge: bandFrac far from expiry, down to
 * minBandFrac at the start of the nearest settlement window (gamma grows
 * there, so drift is corrected sooner). Inside a window it is one lot: the
 * unwind follows the averaging schedule exactly.
 */
export function bandFor({ series, now, cfg }) {
  const live = series.filter((s) => !s.settled && Number(s.openQty ?? 0n) + Number(s.writtenQty ?? 0n) > 0 && unfixedShare(Number(s.expiry), now, cfg.settleWindow) > 0);
  if (!live.length) return { frac: 0, inWindow: false };
  const toWindow = Math.min(...live.map((s) => Number(s.expiry) - cfg.settleWindow.before - now));
  if (toWindow <= 0) return { frac: 0, inWindow: true };
  const t = Math.min(1, toWindow / cfg.tightenSecs);
  return { frac: cfg.minBandFrac + (cfg.bandFrac - cfg.minBandFrac) * t, inWindow: false };
}

/**
 * One keeper step.
 *
 *   series    the vault's series for this market (decoded Series accounts)
 *   perp      { base, collateral, virtualQuote } of the vault's Phoenix account
 *             (base in underlying units; the others in USDC)
 *   spot      reference price (the settlement source, CoinGecko)
 *   mark      Phoenix mark price (margin is valued on it)
 *   vol       annualised vol for the Greeks
 *   market    { lotSize }
 *   margin    { headroom }: USDC the vault may still send (cap and free USDC)
 *   slot, lastDepositSlot  for Phoenix's deposit cooldown
 *
 * Returns { target, current, gap, band, trade, topUp, notes, requests }:
 *   trade   { side: "buy"|"sell", size, limitPrice } or null
 *   topUp   USDC to move vault -> Phoenix before the trade, or 0
 *   requests  things only the admin can do (withdrawing spare margin)
 */
export function plan({ series, perp, spot, mark = spot, vol, now, market, margin = { headroom: Infinity }, slot = 0, lastDepositSlot = 0, cfg: override = {} }) {
  const cfg = { ...DEFAULTS, ...override, settleWindow: { ...DEFAULTS.settleWindow, ...(override.settleWindow ?? {}) } };
  const { lotSize } = market;
  const book = bookGreeks({ series, spot, vol, now, settleWindow: cfg.settleWindow });
  const target = tidy(toLots(-book.delta, lotSize), lotSize);
  const current = perp.base;
  const gap = tidy(target - current, lotSize);
  const { frac, inWindow } = bandFor({ series, now, cfg });
  const band = Math.max(cfg.minLots * lotSize, frac * Math.max(Math.abs(target), Math.abs(current)));
  const notes = [];
  const requests = [];

  let trade = null;
  const flatten = target === 0 && current !== 0; // nothing left to hedge: always close
  if (Math.abs(gap) >= band - 1e-9 || (flatten && Math.abs(gap) >= lotSize - 1e-9)) {
    const size = tidy(Math.min(Math.abs(gap), cfg.maxTradeBase), lotSize);
    const side = gap > 0 ? "buy" : "sell";
    const ref = mark;
    const limitPrice = side === "buy" ? ref * (1 + cfg.maxSlippage) : ref * (1 - cfg.maxSlippage);
    trade = { side, size, limitPrice };
    notes.push(`${inWindow ? "settlement window: unwinding with the average" : flatten ? "nothing left to hedge: closing" : `gap ${gap} >= band ${tidy(band, lotSize) || band.toFixed(4)}`}: ${side} ${size}`);
    if (size < Math.abs(gap)) notes.push(`sliced: ${size} of ${Math.abs(gap)} this step`);
  } else {
    notes.push(`gap ${gap} inside band ${band.toFixed(4)}: no trade`);
  }

  // Margin, for the position after this step's trade.
  const after = current + (trade ? (trade.side === "buy" ? trade.size : -trade.size) : 0);
  const equity = perp.collateral + perp.virtualQuote + perp.base * mark;
  const notional = Math.abs(after) * mark;
  let topUp = 0;
  if (notional > 0 && equity < notional / cfg.maxLeverage) {
    const want = notional / cfg.targetLeverage - equity;
    topUp = Math.min(Math.ceil(want * E6) / E6, margin.headroom);
    if (topUp < want) notes.push(`margin: needs ${want.toFixed(2)} USDC, cap allows ${topUp.toFixed(2)}`);
    if (topUp <= 0) {
      topUp = 0;
      // Without margin, only trades that shrink the position are safe.
      if (trade && Math.abs(after) > Math.abs(current)) {
        notes.push("margin cap reached: not increasing the hedge");
        trade = null;
      }
    }
  }
  if (topUp > 0) notes.push(`margin: equity ${equity.toFixed(2)} < notional/${cfg.maxLeverage}; top up ${topUp.toFixed(2)} USDC to reach ${cfg.targetLeverage}x`);

  // Spare margin goes home, but only the admin can withdraw, and not within Phoenix's cooldown.
  const spare = equity - (notional > 0 ? notional / cfg.targetLeverage : 0);
  if (spare > 1 && (notional === 0 || equity > (2 * notional) / cfg.targetLeverage)) {
    const ready = slot - lastDepositSlot > cfg.depositCooldownSlots;
    requests.push({ action: "withdrawMargin", amount: Math.floor(spare * E6) / E6, ready, note: ready ? "spare margin can return to the vault (admin)" : `spare margin, but Phoenix's deposit cooldown runs until slot ${lastDepositSlot + cfg.depositCooldownSlots + 1}` });
  }

  return { delta: book.delta, gamma: book.gamma, lines: book.lines, target, current, gap, band, inWindow, trade, topUp, equity, notes, requests };
}
