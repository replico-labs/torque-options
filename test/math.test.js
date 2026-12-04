import { test } from "node:test";
import assert from "node:assert/strict";
import { bs, normCdf, years } from "../src/math/blackscholes.js";
import { realizedVol, logReturns } from "../src/math/vol.js";

const close = (a, b, tol, msg) => assert.ok(Math.abs(a - b) <= tol, `${msg}: ${a} vs ${b} (tol ${tol})`);

test("normCdf matches known values", () => {
  close(normCdf(0), 0.5, 1e-7, "N(0)");
  close(normCdf(1.96), 0.9750021, 1e-6, "N(1.96)");
  close(normCdf(-1), 0.1586553, 1e-6, "N(-1)");
});

test("Black-Scholes textbook case: S=K=100, T=1, sigma=20%, r=5%", () => {
  // Hull's standard example values.
  const c = bs({ type: "call", S: 100, K: 100, T: 1, sigma: 0.2, r: 0.05 });
  const p = bs({ type: "put", S: 100, K: 100, T: 1, sigma: 0.2, r: 0.05 });
  close(c.price, 10.4506, 1e-3, "call");
  close(p.price, 5.5735, 1e-3, "put");
  close(c.delta, 0.6368, 1e-3, "call delta");
});

test("put-call parity holds", () => {
  for (const [S, K, T, sigma, r] of [
    [100, 90, 0.1, 0.6, 0],
    [68, 75, 30 / 365, 0.8, 0.03],
  ]) {
    const c = bs({ type: "call", S, K, T, sigma, r }).price;
    const p = bs({ type: "put", S, K, T, sigma, r }).price;
    close(c - p, S - K * Math.exp(-r * T), 1e-6, "parity");
  }
});

test("the plan's Greeks table (S=100, vol 40%, ATM) is about right", () => {
  // From the plan, section 5: [days, price, gamma, vega]. The plan's "~7
  // weeks ~6.0" price is really about 52 days; at 49 days it is 5.84.
  const rows = [
    [7, 2.2, 0.07, 0.055],
    [30, 4.6, 0.035, 0.115],
    [49, 5.84, 0.027, 0.15],
    [1, 0.84, 0.19, 0.02], // the plan says ~1.1; it is 0.84
  ];
  for (const [days, price, gamma, vega] of rows) {
    const g = bs({ type: "call", S: 100, K: 100, T: years(days), sigma: 0.4 });
    close(g.price, price, 0.1, `${days}d price`);
    close(g.gamma, gamma, 0.006, `${days}d gamma`);
    close(g.vega, vega, 0.006, `${days}d vega`);
  }
});

test("Greeks agree with finite differences", () => {
  const base = { type: "put", S: 68, K: 65, T: 14 / 365, sigma: 0.7 };
  const g = bs(base);
  const h = 0.01;
  const dS = (bs({ ...base, S: base.S + h }).price - bs({ ...base, S: base.S - h }).price) / (2 * h);
  const gS = (bs({ ...base, S: base.S + h }).delta - bs({ ...base, S: base.S - h }).delta) / (2 * h);
  const dV = (bs({ ...base, sigma: base.sigma + 0.0001 }).price - bs({ ...base, sigma: base.sigma - 0.0001 }).price) / 0.0002 / 100;
  const dT = (bs({ ...base, T: base.T - 1 / 365 / 100 }).price - bs({ ...base, T: base.T + 1 / 365 / 100 }).price) / 2 * 100;
  close(g.delta, dS, 1e-5, "delta");
  close(g.gamma, gS, 1e-5, "gamma");
  close(g.vega, dV, 1e-5, "vega");
  close(g.theta, dT, 1e-4, "theta per day");
});

test("bad inputs are refused, not priced", () => {
  assert.throws(() => bs({ type: "call", S: 100, K: 100, T: 0, sigma: 0.4 }), RangeError);
  assert.throws(() => bs({ type: "straddle", S: 100, K: 100, T: 1, sigma: 0.4 }), RangeError);
  assert.throws(() => bs({ type: "put", S: NaN, K: 100, T: 1, sigma: 0.4 }), RangeError);
});

test("realised vol recovers a known daily volatility", () => {
  // Alternating +/- r log returns: sample stdev is r * sqrt(n/(n-1)).
  const r = 0.02;
  const prices = [100];
  for (let i = 0; i < 1000; i++) prices.push(prices.at(-1) * Math.exp(i % 2 ? -r : r));
  const n = 1000;
  close(realizedVol(prices), r * Math.sqrt(n / (n - 1)) * Math.sqrt(365), 1e-9, "annualised");
});

test("realised vol refuses bad prices", () => {
  assert.throws(() => logReturns([100, 0, 100]), RangeError);
  assert.throws(() => realizedVol([100, 101]), RangeError);
});
