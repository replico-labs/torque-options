#!/usr/bin/env node
/**
 * The delta-hedge assistant from the command line.
 *
 *   node scripts/hedge.mjs --wallet <address> [--asset SOL] [--leverage 3] [--days 7] [--ratio 1]
 *   node scripts/hedge.mjs --holding 120 --asset SOL      (skip the wallet read)
 *
 * Reads: the wallet on Solana mainnet, the Phoenix market and orderbook, and
 * (with COINGECKO_API_KEY set) a year of daily prices from CoinGecko for the
 * vol, backtest and put comparison. Signs and sends nothing.
 */
import "./load-env.mjs";
import { Phoenix } from "../src/clients/phoenix.js";
import { CoinGecko, ATTRIBUTION } from "../src/clients/coingecko.js";
import { walletExposure } from "../src/clients/solana.js";
import { sizeHedge } from "../src/hedge.js";
import { realizedVol } from "../src/math/vol.js";
import { backtest } from "../src/backtest.js";
import { comparePerpVsPut } from "../src/compare.js";

const args = Object.fromEntries(
  process.argv.slice(2).reduce((acc, a, i, all) => (a.startsWith("--") ? [...acc, [a.slice(2), all[i + 1]?.startsWith("--") ? "true" : all[i + 1]]] : acc), [])
);
const asset = (args.asset || "SOL").toUpperCase();
const leverage = Number(args.leverage || 3);
const days = Number(args.days || 7);
const ratio = Number(args.ratio || 1);

const usd = (x) => (Number.isFinite(x) ? (x < 0 ? "-$" : "$") + Math.abs(x).toLocaleString("en-US", { maximumFractionDigits: 2, minimumFractionDigits: 2 }) : "n/a");
const pct = (x, d = 1) => (Number.isFinite(x) ? `${(x * 100).toFixed(d)}%` : "n/a");

let holding = args.holding ? Number(args.holding) : null;
if (holding === null) {
  if (!args.wallet) {
    console.error("Pass --wallet <address> or --holding <units>.");
    process.exit(2);
  }
  const exp = await walletExposure(args.wallet);
  console.log(`\nWallet ${args.wallet}`);
  for (const [a, e] of Object.entries(exp)) console.log(`  ${a.padEnd(4)} ${e.total.toFixed(6)}  (${e.sources.map((s) => `${s.label} ${s.amount}`).join(", ")})`);
  console.log("  Liquid-staking tokens are not counted.");
  holding = exp[asset]?.total ?? 0;
  if (!(holding > 0)) {
    console.log(`\nNo ${asset} exposure to hedge.`);
    process.exit(0);
  }
}

const phx = new Phoenix();
const [params, book] = await Promise.all([phx.params(asset), phx.orderbook(asset)]);
const h = sizeHedge({ holding, hedgeRatio: ratio, leverage, horizonDays: days, params, book });

console.log(`\nHedge ${holding} ${asset} with a Phoenix ${asset}-PERP short (${days}-day horizon)`);
console.log(`  Size            ${h.size} ${asset} short (${pct(h.hedgeRatio, 0)} of holding), entry ~${usd(h.entry)} vs mark ${usd(h.mark)}`);
console.log(`  Notional        ${usd(h.notional)} at ${leverage}x -> collateral ${usd(h.collateral)} (market max ${h.maxLeverage}x)`);
console.log(`  Fees            ${usd(h.fees)} (taker in and out)`);
console.log(`  Slippage        ${usd(h.slippage)} (${h.slippageBps.toFixed(1)} bps each way, from the live book)`);
console.log(`  Funding         ${h.fundingPnl >= 0 ? "receive" : "pay"} ${usd(Math.abs(h.fundingPnl))} over ${days}d at the current rate (${pct(h.fundingPerYear)} a year)`);
console.log(`  Net             ${h.totalCost >= 0 ? `costs ${usd(h.totalCost)}` : `earns ${usd(-h.totalCost)} (funding received exceeds fees and slippage)`}`);
console.log(`  Liquidation     ${usd(h.liquidationPrice)} (${pct(h.liquidationDistance)} above mark)`);
console.log(`  Book depth      ${h.depthWithin1pct.toFixed(2)} ${asset} of bids within 1% of mid`);
for (const w of h.warnings) console.log(`  ! ${w}`);

const cg = new CoinGecko();
if (!cg.apiKey) {
  console.log("\nCOINGECKO_API_KEY not set: skipping realised vol, backtest and the put comparison.");
  process.exit(0);
}

const id = params.coinGeckoId;
const prices = await cg.dailyPrices(id, 365);
const vol = realizedVol(prices.slice(-31).map((p) => p.price));
const vol90 = realizedVol(prices.slice(-91).map((p) => p.price));
console.log(`\nRealised vol (${ATTRIBUTION}): 30d ${pct(vol, 0)}, 90d ${pct(vol90, 0)}`);

const bt = backtest({
  prices,
  holding,
  hedgeRatio: h.hedgeRatio,
  horizonDays: days,
  leverage,
  maxLeverage: h.maxLeverage,
  maintenanceBps: params.maintenanceBps,
  takerFee: params.takerFee,
  slippageBps: h.slippageBps,
  fundingPerHour: params.fundingPerHour,
});
const s = bt.summary;
console.log(`\nBacktest: ${s.count} back-to-back ${days}-day hedges over the last year`);
console.log(`  Unhedged  total ${usd(s.totalUnhedged)}, worst ${usd(s.worstUnhedged)}, spread (sd) ${usd(s.sdUnhedged)}`);
console.log(`  Hedged    total ${usd(s.totalHedged)}, worst ${usd(s.worstHedged)}, spread (sd) ${usd(s.sdHedged)}`);
console.log(`  Hedging cost ${usd(s.totalCost)}; liquidations ${s.liquidations}`);
console.log("  Worst weeks unhedged:");
for (const w of bt.worst) console.log(`    ${new Date(w.start).toISOString().slice(0, 10)}  ${pct(w.move).padStart(7)}  unhedged ${usd(w.unhedgedPnl).padStart(12)}  hedged ${usd(w.hedgedPnl).padStart(10)}${w.liquidated ? "  LIQUIDATED" : ""}`);
for (const l of bt.limits) console.log(`  * ${l}`);

const spot = prices.at(-1).price;
const c = comparePerpVsPut({ S: spot, holding, days, vol, perp: h });
console.log(`\nPerp hedge vs an at-the-money ${days}-day put (theoretical)`);
console.log(`  Put premium ${usd(c.put.premium)} (${pct(c.put.premiumPct, 2)} of the holding); perp net cost ${usd(c.perp.cost)}`);
console.log("  Move     Unhedged      Perp hedge    Put");
for (const r of c.scenarios) console.log(`  ${pct(r.move, 0).padStart(5)}  ${usd(r.unhedged).padStart(12)}  ${usd(r.perpHedged).padStart(12)}${r.perpLiquidated ? "*" : " "}  ${usd(r.putProtected).padStart(12)}`);
console.log("  * perp liquidated before expiry");
for (const n of c.notes) console.log(`  ${n}`);
console.log(`\n${ATTRIBUTION}. CoinGecko calls this run: ${cg.calls}.`);
