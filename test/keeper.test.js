import { test } from "node:test";
import assert from "node:assert/strict";
import { plan, unfixedShare, bookGreeks, bandFor, DEFAULTS } from "../src/keeper/policy.js";
import { positionGreeks } from "../src/optionHedge.js";

const close = (a, b, tol, msg) => assert.ok(Math.abs(a - b) <= tol, `${msg}: ${a} vs ${b}`);
const E6 = 1_000_000n;
const NOW = 1_800_000_000;
const DAY = 86_400;
const series = (o) => ({ kind: "put", strike: 150n * E6, cap: 0n, expiry: BigInt(NOW + 7 * DAY), openQty: 0n, writtenQty: 0n, settled: false, ...o });
const market = { lotSize: 0.01 };
const flat = { base: 0, collateral: 1000, virtualQuote: 0 };

test("unfixed share: 1 before the settlement window, falls linearly to 0 across it", () => {
  const exp = NOW + 3600;
  assert.equal(unfixedShare(exp, NOW), 1);
  assert.equal(unfixedShare(exp, exp - 1800), 1);
  close(unfixedShare(exp, exp), 0.5, 1e-12, "half way at expiry");
  assert.equal(unfixedShare(exp, exp + 1800), 0);
});

test("the vault sold puts: it is long delta, so the keeper sells perps to match", () => {
  const s = series({ openQty: 20n * E6 });
  const p = plan({ series: [s], perp: flat, spot: 150, vol: 0.6, now: NOW, market });
  const putDelta = positionGreeks({ kind: "put", strike: 150, days: 7, qty: 20, side: "written", spot: 150, vol: 0.6 }).delta;
  assert.ok(putDelta > 0);
  close(p.delta, putDelta, 1e-12, "book delta");
  close(p.target, -putDelta, 0.01, "target perp = -delta, in lots");
  assert.equal(p.trade.side, "sell");
  close(p.trade.size, Math.abs(p.target), 1e-9, "the whole gap");
  close(p.trade.limitPrice, 150 * 0.99, 1e-9, "1% worst price");
});

test("what writers sold to the vault nets against what buyers bought", () => {
  const s = series({ openQty: 20n * E6, writtenQty: 20n * E6 });
  const p = plan({ series: [s], perp: flat, spot: 150, vol: 0.6, now: NOW, market });
  assert.equal(p.target, 0);
  assert.equal(p.trade, null);
  // A capped call sold by the vault (short delta) partly offsets a sold put (long delta).
  const both = bookGreeks({ series: [series({ openQty: 10n * E6 }), series({ kind: "call", strike: 160n * E6, cap: 200n * E6, openQty: 10n * E6 })], spot: 150, vol: 0.6, now: NOW });
  assert.ok(both.lines[0].delta > 0 && both.lines[1].delta < 0);
  close(both.delta, both.lines[0].delta + both.lines[1].delta, 1e-12, "sum");
});

test("small drift inside the band is left alone; the band tightens near expiry", () => {
  const s = series({ openQty: 20n * E6 });
  const p0 = plan({ series: [s], perp: flat, spot: 150, vol: 0.6, now: NOW, market });
  const hedged = { ...flat, base: p0.target };
  const p1 = plan({ series: [s], perp: hedged, spot: 150.5, vol: 0.6, now: NOW, market });
  assert.equal(p1.trade, null, p1.notes.join("; "));
  const far = bandFor({ series: [s], now: NOW, cfg: DEFAULTS }).frac;
  const near = bandFor({ series: [s], now: NOW + 7 * DAY - 1800 - 3600, cfg: DEFAULTS }).frac;
  assert.ok(near < far, `${near} < ${far}`);
  assert.equal(far, DEFAULTS.bandFrac);
  // A big move is traded.
  const p2 = plan({ series: [s], perp: hedged, spot: 135, vol: 0.6, now: NOW, market });
  assert.equal(p2.trade.side, "sell", "put deeper in the money: more long delta to offset");
});

test("across the settlement window the hedge unwinds with the averaging, then closes", () => {
  const exp = NOW + 7 * DAY;
  const s = series({ openQty: 20n * E6 });
  const at = (t) => plan({ series: [s], perp: flat, spot: 140, vol: 0.6, now: t, market });
  const before = at(exp - 1800);
  const mid = at(exp);
  assert.ok(mid.inWindow);
  close(mid.lines[0].share, 0.5, 1e-12, "half the payout still unfixed at expiry");
  const full = positionGreeks({ kind: "put", strike: 150, days: 60 / DAY, qty: 20, side: "written", spot: 140, vol: 0.6 }).delta;
  close(mid.delta, 0.5 * full, 1e-9, "hedge half the delta");
  assert.ok(Math.abs(mid.target) < Math.abs(before.target));
  const after = plan({ series: [s], perp: { ...flat, base: -3 }, spot: 140, vol: 0.6, now: exp + 1800, market });
  assert.equal(after.target, 0);
  assert.deepEqual([after.trade.side, after.trade.size], ["buy", 3]);
  // A settled series is never hedged.
  assert.equal(plan({ series: [{ ...s, settled: true }], perp: flat, spot: 140, vol: 0.6, now: NOW, market }).target, 0);
});

test("big trades are sliced into the book", () => {
  const p = plan({ series: [series({ openQty: 200n * E6 })], perp: flat, spot: 150, vol: 0.6, now: NOW, market });
  assert.equal(p.trade.size, DEFAULTS.maxTradeBase);
  assert.ok(p.notes.some((n) => n.startsWith("sliced")));
});

test("margin: topped up to 3x before the hedge grows; with no headroom only reducing trades go", () => {
  const s = series({ openQty: 20n * E6 });
  const poor = { base: 0, collateral: 100, virtualQuote: 0 };
  const p = plan({ series: [s], perp: poor, spot: 150, vol: 0.6, now: NOW, market });
  const notional = Math.abs(p.target) * 150;
  close(p.topUp, notional / 3 - 100, 1e-5, "top up to notional / 3");
  const stuck = plan({ series: [s], perp: poor, spot: 150, vol: 0.6, now: NOW, market, margin: { headroom: 0 } });
  assert.equal(stuck.trade, null);
  assert.ok(stuck.notes.some((n) => /margin cap/.test(n)));
  // Short 10 SOL entered at 150 (virtual quote +1500), price now 170: equity 100 + 1500 - 1700 < 0.
  const losing = { base: -10, collateral: 100, virtualQuote: 1500 };
  const r = plan({ series: [], perp: losing, spot: 170, vol: 0.6, now: NOW, market, margin: { headroom: 0 } });
  assert.deepEqual([r.trade.side, r.trade.size], ["buy", 10], "closing is always allowed");
});

test("spare margin is flagged for the admin, respecting Phoenix's deposit cooldown", () => {
  const p = plan({ series: [], perp: { base: 0, collateral: 500, virtualQuote: 0 }, spot: 150, vol: 0.6, now: NOW, market, slot: 1100, lastDepositSlot: 1000 });
  assert.equal(p.requests[0].action, "withdrawMargin");
  assert.equal(p.requests[0].amount, 500);
  assert.equal(p.requests[0].ready, false);
  assert.equal(plan({ series: [], perp: { base: 0, collateral: 500, virtualQuote: 0 }, spot: 150, vol: 0.6, now: NOW, market, slot: 1200, lastDepositSlot: 1000 }).requests[0].ready, true);
});
