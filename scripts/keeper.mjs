#!/usr/bin/env node
/**
 * The vault hedge keeper, against a live cluster.
 *
 *   node scripts/keeper.mjs --config keeper.json [--send] [--once] [--interval 30]
 *
 * Without --send it only prints what it would do (a dry run). With --send it
 * signs with the hedger key (HEDGER_KEYPAIR: the keypair as a JSON array, or a
 * path to a keypair file; never committed) and sends.
 *
 * keeper.json (no secrets):
 *   {
 *     "rpcUrl": "https://api.devnet.solana.com",
 *     "usdcMint": "<the vault's USDC mint>",
 *     "asset": "SOL",
 *     "exchange": { ...Phoenix exchange addresses, as the SDK's *Resolved builders take them },
 *     "market": { "orderbook", "spline", "assetId", "baseLotDecimals", "tickSize" },  // else from the Phoenix API
 *     "cfg": { ...overrides of src/keeper/policy.js DEFAULTS }
 *   }
 *
 * Each step reads: the vault, its series and its Phoenix account (one RPC
 * batch); spot from CoinGecko (the settlement source); 30-day realised vol
 * from CoinGecko (floored per market); the Phoenix mark price.
 */
import "./load-env.mjs";
import { heartbeat } from "./status.mjs";
import { readFileSync } from "node:fs";
import { Connection, Keypair, PublicKey, Transaction, ComputeBudgetProgram } from "@solana/web3.js";
import bs58 from "bs58";
import * as P from "../src/program/client.js";
import { keeperContext, resolvePhoenix, step } from "../src/keeper/keeper.js";
import { CoinGecko, ATTRIBUTION } from "../src/clients/coingecko.js";
import { Phoenix } from "../src/clients/phoenix.js";
import { realizedVol } from "../src/math/vol.js";
import { market as listed, symbolOf } from "../src/markets.js";
import { Prices } from "../src/prices.js";

const args = Object.fromEntries(
  process.argv.slice(2).reduce((acc, a, i, all) => (a.startsWith("--") ? [...acc, [a.slice(2), all[i + 1]?.startsWith("--") || all[i + 1] === undefined ? "true" : all[i + 1]]] : acc), [])
);
if (!args.config) {
  console.error("Pass --config keeper.json (see the header).");
  process.exit(2);
}
const conf = JSON.parse(readFileSync(args.config, "utf8"));
const SEND = args.send === "true";
const interval = Number(args.interval || 30) * 1000;
const asset = symbolOf(conf.asset || "SOL") ?? String(conf.asset);
const info = listed(asset);
const connection = new Connection(conf.rpcUrl || process.env.SOLANA_RPC_URL, "confirmed");
const cg = new CoinGecko();
const phoenix = new Phoenix();
const prices = new Prices({ cg, phoenix });

let hedger = null;
if (SEND) {
  const k = process.env.HEDGER_KEYPAIR;
  if (!k) throw new Error("--send needs HEDGER_KEYPAIR (the keypair as a JSON array, or a path to a keypair file)");
  hedger = Keypair.fromSecretKey(Uint8Array.from(JSON.parse(k.trim().startsWith("[") ? k : readFileSync(k, "utf8"))));
}

async function marketConfig() {
  if (conf.market) return { symbol: asset, asset, ...conf.market };
  const m = (await phoenix.markets()).find((x) => x.symbol === info.phoenix);
  if (!m) throw new Error(`Phoenix lists no ${info.phoenix} market`);
  return { symbol: asset, asset, orderbook: m.marketPubkey, spline: m.splinePubkey, assetId: m.assetId, baseLotDecimals: m.baseLotsDecimals, tickSize: m.tickSize };
}

const vaultAddr = P.vaultPda(new PublicKey(conf.usdcMint));
let vaultInfo;
try {
  vaultInfo = await connection.getAccountInfo(vaultAddr);
} catch (e) {
  console.error(`Cannot reach ${connection.rpcEndpoint}: ${e.message}`);
  process.exit(1);
}
if (!vaultInfo) {
  console.error(`No vault at ${vaultAddr.toBase58()} for USDC mint ${conf.usdcMint} on ${connection.rpcEndpoint}.`);
  process.exit(1);
}
const hedgerKey = hedger?.publicKey ?? P.decodeVault(vaultInfo.data).hedger;
const ctx = await resolvePhoenix(keeperContext({ usdcMint: conf.usdcMint, hedger: hedgerKey, exchange: conf.exchange, market: await marketConfig() }));

/** One RPC batch of everything a step reads, served synchronously to the keeper. */
async function snapshot() {
  const series = await connection.getProgramAccounts(P.PROGRAM_ID, {
    filters: [{ memcmp: { offset: 0, bytes: bs58.encode(P.accountDisc("Series")) } }, { memcmp: { offset: 8, bytes: ctx.vault.toBase58() } }],
    dataSlice: { offset: 0, length: 0 },
  });
  ctx.series = series.map((s) => s.pubkey.toBase58());
  const addrs = [ctx.vault, ctx.usdcVault, ctx.hedgeUsdc, new PublicKey(ctx.traderAccount), ...ctx.series.map((a) => new PublicKey(a))];
  const [infos, slot] = await Promise.all([connection.getMultipleAccountsInfo(addrs), connection.getSlot()]);
  const map = new Map(addrs.map((a, i) => [a.toBase58(), infos[i]?.data ?? null]));
  return { getAccount: (a) => map.get(String(a)) ?? null, slot: () => slot };
}

async function inputs() {
  const [spot, daily, params] = await Promise.all([prices.spot(asset), prices.daily(asset, 31), phoenix.params(info.phoenix).catch(() => null)]);
  const vol = Math.max(realizedVol(daily.map((p) => p.price)), info.volFloor);
  return { spot, vol, mark: params?.mark ?? spot, now: Math.floor(Date.now() / 1000) };
}

async function once() {
  const [chain, inp] = await Promise.all([snapshot(), inputs()]);
  const r = step(chain, ctx, inp, conf.cfg ?? {});
  const p = r.plan;
  console.log(
    `${new Date().toISOString()} ${asset} spot ${inp.spot} mark ${inp.mark.toFixed(2)} vol ${(inp.vol * 100).toFixed(0)}% | ${r.state.series.length} series, book delta ${p.delta.toFixed(3)}, target ${p.target}, held ${p.current}, equity ${p.equity.toFixed(2)}`
  );
  heartbeat("keeper", {
    ok: true,
    sending: SEND,
    signer: hedger?.publicKey.toBase58() ?? null,
    asset,
    summary: `book delta ${p.delta.toFixed(3)}, target ${p.target}, held ${p.current}, ${r.txs.length} action(s)`,
    attention: p.requests.map((q) => ({ label: `admin: ${q.action} ${q.amount} USDC`, reason: q.note })),
  });
  for (const n of p.notes) console.log(`  ${n}`);
  for (const q of p.requests) console.log(`  admin: ${q.action} ${q.amount} USDC (${q.note})`);
  for (const tx of r.txs) {
    if (!SEND) {
      console.log(`  [dry run] would send: ${tx.what}`);
      continue;
    }
    const t = new Transaction().add(ComputeBudgetProgram.setComputeUnitLimit({ units: 1_400_000 }), ...tx.ixs);
    t.feePayer = hedger.publicKey;
    t.recentBlockhash = (await connection.getLatestBlockhash()).blockhash;
    t.sign(hedger);
    const sig = await connection.sendRawTransaction(t.serialize());
    await connection.confirmTransaction(sig, "confirmed");
    console.log(`  sent: ${tx.what} (${sig})`);
  }
}

console.log(`Hedge keeper for vault ${ctx.vault.toBase58()} (${SEND ? "SENDING as " + hedger.publicKey.toBase58() : "dry run"}). ${ATTRIBUTION}.`);
do {
  try {
    await once();
  } catch (e) {
    console.error(`  step failed: ${e.message}`);
    heartbeat("keeper", { ok: false, sending: SEND, signer: hedger?.publicKey.toBase58() ?? null, asset, summary: "step failed", error: e.message, attention: [] });
  }
  if (args.once === "true") break;
  await new Promise((r) => setTimeout(r, interval));
} while (true);
