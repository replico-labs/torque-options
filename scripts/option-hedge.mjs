#!/usr/bin/env node
/**
 * Delta hedge for an option position on Phoenix, from live Phoenix data.
 *   node scripts/option-hedge.mjs --side written --kind put --strike 68 --days 7 --qty 100 [--cap 95] [--vol 0.7] [--leverage 3] [--asset SOL]
 * Reads only; signs nothing.
 */
import { Phoenix } from "../src/clients/phoenix.js";
import { hedgeOption } from "../src/optionHedge.js";

const a = {};
const argv = process.argv.slice(2);
for (let i = 0; i < argv.length; i += 2) a[argv[i].replace(/^--/, "")] = argv[i + 1];
const asset = (a.asset || "SOL").toUpperCase();
const phx = new Phoenix();
const [params, book] = await Promise.all([phx.params(asset), phx.orderbook(asset)]);
const spot = params.mark;
const position = {
  side: a.side || "written",
  kind: a.kind || "put",
  strike: Number(a.strike || Math.round(spot)),
  cap: Number(a.cap || 0),
  days: Number(a.days || 7),
  qty: Number(a.qty || 100),
};
const h = hedgeOption({ position, spot, vol: Number(a.vol || 0.7), leverage: Number(a.leverage || 3), params, book });
const f = (x, d = 2) => (Number.isFinite(x) ? x.toFixed(d) : "n/a");

console.log(`${position.side} ${position.qty} ${asset} ${position.kind} K=${position.strike}${position.cap ? ` cap=${position.cap}` : ""}, ${position.days}d, spot ${spot}`);
console.log(`  delta ${f(h.greeks.delta)} ${asset}, gamma ${f(h.greeks.gamma, 3)} per $1, vega ${f(h.greeks.vega)} USD per vol point, theta ${f(h.greeks.thetaPerDay)} USD/day`);
if (h.side === "none") {
  console.log(`  ${h.note}`);
  process.exit(0);
}
console.log(`  hedge: ${h.side} ${h.size} ${asset}-PERP at ~${f(h.entry)}, collateral ${f(h.collateral)} USD at ${h.leverage}x`);
console.log(`  fees ${f(h.fees)} USD, funding over ${position.days}d ${f(h.fundingPnl)} USD, liquidation ${f(h.liquidationPrice)}`);
console.log(`  re-hedge after about a ${f(h.rehedgeEvery.pct * 100, 1)}% move`);
console.log(`  ${h.residual.note}`);
for (const w of h.warnings) console.log(`  ! ${w}`);
