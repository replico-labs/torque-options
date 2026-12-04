import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { walk, depthWithin, mid } from "../src/orderbook.js";
import { marketParams, tierFor } from "../src/market.js";
import { sizeHedge, drift } from "../src/hedge.js";

const close = (a, b, tol, msg) => assert.ok(Math.abs(a - b) <= tol, `${msg}: ${a} vs ${b} (tol ${tol})`);
const fixture = (f) => JSON.parse(readFileSync(new URL(`./fixtures/${f}`, import.meta.url)));

const book = {
  bids: [
    [99.9, 5],
    [99.8, 5],
    [99.0, 100],
  ],
  asks: [
    [100.1, 5],
    [100.2, 5],
  ],
};

// A synthetic market: 25x max, maintenance 50% of initial (2% of notional), 3.5 bps taker.
const params = {
  symbol: "TEST",
  status: "active",
  takerFee: 0.00035,
  makerFee: 0.00005,
  lotSize: 0.01,
  tiers: [{ maxLeverage: 25, maxSize: 1e6 }],
  maintenanceBps: 5000,
  upnlBps: 10000,
  openInterestCap: 1e6,
  fundingIntervalHours: 1,
  mark: 100,
  oracle: 100,
  openInterest: 10000,
  dayVolumeUsd: 1e6,
  fundingPerHour: 0.00001, // 0.001% an hour
  fundingPerYear: 0.0876,
};

test("walking the book: average price, slippage, completeness", () => {
  const w = walk(book, "sell", 8);
  close(w.avgPrice, (5 * 99.9 + 3 * 99.8) / 8, 1e-12, "avg");
  close(w.slippageBps, ((100 - w.avgPrice) / 100) * 1e4, 1e-9, "bps vs mid");
  assert.equal(w.complete, true);
  assert.equal(walk(book, "buy", 20).complete, false);
  close(mid(book), 100, 1e-12, "mid");
  close(depthWithin(book, "sell", 15), 5, 1e-12, "depth within 15 bps");
  close(depthWithin(book, "sell", 25), 10, 1e-12, "depth within 25 bps");
});

test("hedge size rounds down to a lot and never exceeds the holding", () => {
  const h = sizeHedge({ holding: 10.019, leverage: 5, horizonDays: 7, params, book });
  close(h.size, 10.01, 1e-12, "size");
  assert.ok(h.size <= 10.019);
  const half = sizeHedge({ holding: 10, hedgeRatio: 0.5, leverage: 5, horizonDays: 7, params, book });
  close(half.size, 5, 1e-12, "half hedge");
});

test("hedge costs: fees, slippage, funding", () => {
  const h = sizeHedge({ holding: 10, leverage: 5, horizonDays: 7, params, book });
  const avg = (5 * 99.9 + 5 * 99.8) / 10;
  close(h.entry, avg, 1e-12, "entry");
  close(h.notional, 10 * avg, 1e-9, "notional");
  close(h.fees, 2 * 10 * avg * 0.00035, 1e-9, "fees open + close");
  close(h.slippage, 2 * 10 * (100 - avg), 1e-9, "slippage both ways");
  close(h.fundingPnl, 10 * avg * 0.00001 * 168, 1e-9, "short receives positive funding");
  close(h.totalCost, h.fees + h.slippage - h.fundingPnl, 1e-9, "total");
  close(h.collateral, (10 * avg) / 5, 1e-9, "collateral");
});

test("liquidation price matches the closed form for an isolated short", () => {
  // Short n at E with collateral C; maintenance ratio m = 0.5 / 25 = 2%.
  // Liquidates when C + n(E - P) = n P m, so P = (C + nE) / (n (1 + m)).
  const h = sizeHedge({ holding: 10, leverage: 5, horizonDays: 7, params, book });
  const n = 10;
  const E = h.entry;
  const C = h.collateral;
  close(h.liquidationPrice, (C + n * E) / (n * 1.02), 1e-6, "liq price");
  close(h.liquidationDistance, (h.liquidationPrice - 100) / 100, 1e-12, "distance");
  // At 5x the hedge survives roughly a 19% rise; at 20x only ~3%.
  close(h.liquidationDistance, 0.175, 0.01, "5x distance");
  const tight = sizeHedge({ holding: 10, leverage: 20, horizonDays: 7, params, book });
  assert.ok(tight.liquidationDistance < 0.05);
  assert.ok(tight.warnings.some((w) => w.includes("Liquidation")));
});

test("refuses leverage above the market's tier and sizes below a lot", () => {
  assert.throws(() => sizeHedge({ holding: 10, leverage: 30, horizonDays: 7, params, book }), RangeError);
  assert.throws(() => sizeHedge({ holding: 0.001, leverage: 2, horizonDays: 7, params, book }), RangeError);
});

test("warns when the book cannot take the hedge", () => {
  const h = sizeHedge({ holding: 500, leverage: 2, horizonDays: 7, params, book });
  assert.ok(Number.isNaN(h.entry));
  assert.ok(h.warnings.some((w) => w.includes("cannot fill")));
});

test("drift flags a re-hedge outside the band", () => {
  const d = drift({ holding: 120, perpShort: 100, band: 0.1 });
  assert.equal(d.rehedge, true);
  close(d.adjust, -20, 1e-12, "sell 20 more");
  assert.equal(drift({ holding: 105, perpShort: 100, band: 0.1 }).rehedge, false);
});

test("real Phoenix SOL market (fixture from 2026-12-03) parses into sane units", () => {
  const m = fixture("phoenix-markets.json").find((x) => x.symbol === "SOL");
  const s = fixture("phoenix-stats.json").markets.find((x) => x.symbol === "SOL");
  const p = marketParams(m, s);
  assert.equal(p.coinGeckoId, "solana");
  close(p.lotSize, 0.01, 1e-12, "lot");
  close(p.takerFee, 0.00035, 1e-12, "taker");
  assert.equal(tierFor(p, 100).maxLeverage, 25);
  // annualised funding is the hourly rate x 8760, both now fractions
  close(p.fundingPerYear, p.fundingPerHour * 24 * 365, 1e-6, "funding units");
  assert.ok(Math.abs(p.fundingPerYear) < 5, "annual funding as a fraction, not percent");

  const ob = fixture("phoenix-orderbook-SOL.json");
  const h = sizeHedge({ holding: 100, leverage: 3, horizonDays: 7, params: p, book: ob });
  assert.ok(h.entry > 0 && h.slippageBps < 50);
  assert.ok(h.liquidationDistance > 0.25 && h.liquidationDistance < 0.35, `3x distance ${h.liquidationDistance}`);
});
