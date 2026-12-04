import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { positionGreeks, hedgeOption } from "../src/optionHedge.js";
import { bs, years } from "../src/math/blackscholes.js";
import { marketParams } from "../src/market.js";

const close = (a, b, tol, msg) => assert.ok(Math.abs(a - b) <= tol, `${msg}: ${a} vs ${b}`);
const fixture = (f) => JSON.parse(readFileSync(new URL(`./fixtures/${f}`, import.meta.url)));
const sol = marketParams(fixture("phoenix-markets.json").find((x) => x.symbol === "SOL"), fixture("phoenix-stats.json").markets.find((x) => x.symbol === "SOL"));
const book = fixture("phoenix-orderbook-SOL.json");
const spot = sol.mark;

test("writer of a put is long delta; buyer is short delta; they mirror", () => {
  const p = { kind: "put", strike: spot * 0.9, days: 7, qty: 10 };
  const w = positionGreeks({ ...p, side: "written", spot, vol: 0.7 });
  const b = positionGreeks({ ...p, side: "bought", spot, vol: 0.7 });
  assert.ok(w.delta > 0 && b.delta < 0);
  close(w.delta, -b.delta, 1e-12, "mirror");
  assert.ok(w.gamma < 0, "writer is short gamma");
  assert.ok(w.thetaPerDay > 0, "writer earns time decay");
  close(w.delta, -10 * bs({ type: "put", S: spot, K: spot * 0.9, T: years(7), sigma: 0.7 }).delta, 1e-12, "x qty");
});

test("capped call delta is call(K) minus call(cap)", () => {
  const g = positionGreeks({ kind: "call", strike: 70, cap: 90, days: 30, qty: 1, side: "bought", spot: 68, vol: 0.6 });
  const T = years(30);
  close(g.delta, bs({ type: "call", S: 68, K: 70, T, sigma: 0.6 }).delta - bs({ type: "call", S: 68, K: 90, T, sigma: 0.6 }).delta, 1e-12, "delta");
  assert.ok(g.delta > 0 && g.delta < bs({ type: "call", S: 68, K: 70, T, sigma: 0.6 }).delta);
  assert.throws(() => positionGreeks({ kind: "call", strike: 70, cap: 70, days: 30, qty: 1, side: "bought", spot: 68, vol: 0.6 }), RangeError);
});

test("hedge a written put with a Phoenix short sized to the delta", () => {
  const h = hedgeOption({ position: { kind: "put", strike: spot, days: 7, qty: 100, side: "written" }, spot, vol: 0.7, leverage: 3, params: sol, book });
  assert.equal(h.side, "short");
  close(h.size, h.greeks.delta, sol.lotSize, "size = delta, rounded to a lot");
  assert.ok(h.size <= h.greeks.delta + 1e-9, "never over-hedges");
  assert.ok(h.liquidationPrice > spot);
  assert.ok(h.rehedgeEvery.pct > 0 && h.rehedgeEvery.pct < 0.2);
  assert.match(h.residual.note, /Short gamma/);
});

test("hedge a written capped call with a Phoenix long", () => {
  const h = hedgeOption({ position: { kind: "call", strike: spot * 1.05, cap: spot * 1.4, days: 30, qty: 50, side: "written" }, spot, vol: 0.7, leverage: 3, params: sol, book });
  assert.equal(h.side, "long");
  assert.ok(h.liquidationPrice < spot);
});

test("tiny positions are below one lot: no trade", () => {
  const h = hedgeOption({ position: { kind: "put", strike: spot * 0.5, days: 1, qty: 0.1, side: "written" }, spot, vol: 0.7, leverage: 3, params: sol, book });
  assert.equal(h.side, "none");
});

import { stopLossPlan } from "../src/optionHedge.js";

test("stop-loss: a rally triggers covering the written call and closing the long perp hedge", () => {
  const written = { kind: "call", strike: 72, cap: 95, days: 5, qty: 100, premiumPerUnit: 0.6 };
  const hedge = { side: "long", size: 27.28 };
  const calm = stopLossPlan({ written, hedge, spot: 67.6, vol: 0.7, rule: { maxLossMultiple: 2 } });
  assert.equal(calm.triggered, false);
  const rally = stopLossPlan({ written, hedge, spot: 76, vol: 0.7, rule: { maxLossMultiple: 2 } });
  assert.equal(rally.triggered, true);
  assert.deepEqual(rally.actions.map((a) => `${a.venue}:${a.action}`), ["torque:cover", "phoenix:sell"]);
  close(rally.actions[1].size, 27.28, 1e-9, "close the whole hedge");
  assert.ok(rally.optionPnl < 0);
});

test("stop-loss: partial cover closes the same share of the perp; price levels work", () => {
  const written = { kind: "put", strike: 68, days: 7, qty: 100, premiumPerUnit: 2 };
  const p = stopLossPlan({ written, hedge: { side: "short", size: 50 }, spot: 60, vol: 0.7, rule: { spotBelow: 62 }, coverQty: 40 });
  assert.equal(p.triggered, true);
  assert.equal(p.actions[1].action, "buy");
  close(p.actions[1].size, 20, 1e-9, "40% of the hedge");
  assert.throws(() => stopLossPlan({ written, hedge: null, spot: 60, vol: 0.7, rule: {}, coverQty: 101 }), RangeError);
});
