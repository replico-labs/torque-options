import { test } from "node:test";
import assert from "node:assert/strict";
import { backtest } from "../src/backtest.js";
import { comparePerpVsPut } from "../src/compare.js";

const close = (a, b, tol, msg) => assert.ok(Math.abs(a - b) <= tol, `${msg}: ${a} vs ${b} (tol ${tol})`);
const day = 86400000;
const series = (ps) => ps.map((price, i) => ({ t: i * day, price }));
const base = { holding: 10, horizonDays: 7, leverage: 3, maxLeverage: 25, maintenanceBps: 5000, takerFee: 0.00035 };

test("a full hedge with no costs is flat whatever the price does", () => {
  const prices = series([100, 90, 80, 70, 75, 80, 85, 60, 70, 65, 60, 55, 50, 52, 54]);
  const r = backtest({ ...base, prices, takerFee: 0 });
  assert.equal(r.summary.count, 2);
  for (const w of r.windows) close(w.hedgedPnl, 0, 1e-9, "hedged");
  close(r.windows[0].unhedgedPnl, 10 * (60 - 100), 1e-9, "unhedged week 1");
});

test("costs: fees both ways, funding received by the short", () => {
  const prices = series([100, 100, 100, 100, 100, 100, 100, 100]);
  const r = backtest({ ...base, prices, slippageBps: 2, fundingPerHour: 0.00001 });
  const w = r.windows[0];
  const notional = 1000;
  close(w.cost, notional * 0.00035 * 2 + notional * 0.0002 * 2 - notional * 0.00001 * 168, 1e-9, "cost");
  close(w.hedgedPnl, -w.cost, 1e-9, "hedged = -cost on a flat week");
});

test("a rally past the liquidation price loses the collateral and leaves the holding open", () => {
  // At 3x, liquidation is about 31% up. Day 3 closes 40% up.
  const prices = series([100, 105, 120, 140, 130, 125, 120, 118]);
  const r = backtest({ ...base, prices, takerFee: 0 });
  const w = r.windows[0];
  assert.equal(w.liquidated, true);
  close(w.hedgedPnl, 10 * (118 - 100) - 1000 / 3, 1e-9, "spot gain minus lost collateral");
  assert.equal(r.summary.liquidations, 1);
});

test("hedging cuts the spread of weekly outcomes", () => {
  const ps = [100];
  for (let i = 0; i < 140; i++) ps.push(ps.at(-1) * (1 + 0.04 * Math.sin(i * 1.7)));
  const r = backtest({ ...base, prices: series(ps), leverage: 2 });
  assert.ok(r.summary.sdHedged < r.summary.sdUnhedged / 5);
  assert.ok(r.limits.length >= 3);
});

test("perp vs put: at-the-money put payoffs at expiry", () => {
  const perp = { size: 10, hedgeRatio: 1, collateral: 333, totalCost: 5, liquidationPrice: 131 };
  const c = comparePerpVsPut({ S: 100, holding: 10, days: 30, vol: 0.6, perp });
  const at = (m) => c.scenarios.find((s) => s.move === m);
  // Down 30%: put pays K - P, so loss is just the premium.
  close(at(-0.3).putProtected, -c.put.premium, 1e-9, "put floor");
  close(at(-0.3).perpHedged, -5, 1e-9, "perp: only costs");
  // Up 20%: put keeps the upside less premium; perp gives it up.
  close(at(0.2).putProtected, 200 - c.put.premium, 1e-9, "put upside");
  close(at(0.2).perpHedged, -5, 1e-9, "perp upside given up");
  // Up 40%: past the perp's liquidation price.
  assert.equal(at(0.4).perpLiquidated, true);
  close(at(0.4).perpHedged, 400 - 333 - 5, 1e-9, "perp liquidated");
  close(c.put.maxLoss, c.put.premium, 1e-9, "ATM max loss is the premium");
});
