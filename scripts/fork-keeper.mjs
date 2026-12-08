#!/usr/bin/env node
/**
 * The Phoenix demo fork keeper. One loop, every minute:
 *
 *   1. setup  (only when needed) give the fork our authority, fund and
 *             register our hedging trader, switch it on;
 *   2. sync   copy Phoenix's live prices and order books from mainnet onto
 *             the fork, so trades there fill against today's real book;
 *   3. hedge  read the devnet vault's option book, work out its delta per
 *             market and trade the fork's Phoenix perps to offset it;
 *   4. report write deploy/status/fork.json (served by the pricer at /fork).
 *
 *   node scripts/fork-keeper.mjs [--once] [--interval 60] [--dry]
 *
 * Env: FORK_RPC_URL (the Surfpool fork), SOLANA_MAINNET_RPC_URL (read-only
 * source for the sync), SOLANA_DEVNET_RPC_URL (the vault), PRICER_URL.
 *
 * The fork is a labelled demo copy, not the real Phoenix: its keys live in
 * deploy/fork-keys and can sign for nothing anywhere else.
 */
import "./load-env.mjs";
import { mkdirSync, existsSync, readFileSync, writeFileSync } from "node:fs";
import { Connection, Keypair, PublicKey } from "@solana/web3.js";
import { createKeyPairSignerFromBytes } from "@solana/kit";
import bs58 from "bs58";
import { heartbeat } from "./status.mjs";
import * as P from "../src/program/client.js";
import { bookGreeks, toLots } from "../src/keeper/policy.js";
import { MARKETS } from "../src/markets.js";
import * as fork from "../src/fork/phoenix.js";
import { Surfnet } from "../src/fork/surfnet.js";

const args = Object.fromEntries(
  process.argv.slice(2).reduce((acc, a, i, all) => (a.startsWith("--") ? [...acc, [a.slice(2), all[i + 1]?.startsWith("--") || all[i + 1] === undefined ? "true" : all[i + 1]]] : acc), [])
);
const INTERVAL = Number(args.interval || 60) * 1000;
const DRY = args.dry === "true";
const FORK = process.env.FORK_RPC_URL || "http://127.0.0.1:8899";
const MAINNET = process.env.SOLANA_MAINNET_RPC_URL || "https://api.mainnet-beta.solana.com";
const DEVNET = process.env.SOLANA_DEVNET_RPC_URL || "https://api.devnet.solana.com";
const PRICER = process.env.PRICER_URL || "http://127.0.0.1:8787";
const COLLATERAL_USDC = BigInt(process.env.FORK_COLLATERAL_USDC || 250_000);
const KEYS = new URL("../deploy/fork-keys/", import.meta.url);
const LABEL = "Phoenix demo fork: a Surfpool copy of Phoenix mainnet, refreshed from mainnet every minute. Not the real Phoenix; no real funds.";

const deploy = JSON.parse(readFileSync(new URL("../deploy/devnet.json", import.meta.url), "utf8"));
const surf = new Surfnet(FORK);
const devnet = new Connection(DEVNET, "confirmed");

/** Fork-only keys: created once, kept in a volume, worthless off the fork. */
async function forkKey(name) {
  mkdirSync(KEYS, { recursive: true });
  const f = new URL(`${name}.json`, KEYS);
  if (!existsSync(f)) writeFileSync(f, JSON.stringify(Array.from(Keypair.generate().secretKey)), { mode: 0o600 });
  return createKeyPairSignerFromBytes(Uint8Array.from(JSON.parse(readFileSync(f, "utf8"))));
}

async function mainnetAccounts(keys) {
  const r = await fetch(MAINNET, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "getMultipleAccounts", params: [keys, { encoding: "base64" }] }) });
  const j = await r.json();
  if (j.error) throw new Error(`mainnet getMultipleAccounts: ${j.error.message}`);
  return j.result.value;
}

const admin = await forkKey("fork-admin");
const hedger = await forkKey("fork-hedger");
let ex = await fork.exchangeKeys();
const t = await fork.traderAddresses(ex, hedger.address);
// Keep the trade list across restarts (it lives in the status volume).
const prevStatus = (() => {
  try {
    return JSON.parse(readFileSync(new URL("../deploy/status/fork.json", import.meta.url), "utf8"));
  } catch {
    return {};
  }
})();
const trades = Array.isArray(prevStatus.trades) ? prevStatus.trades : [];
let lastSync = null;

// Our markets that have a Phoenix perp, keyed by our asset name.
const hedgeable = Object.entries(MARKETS)
  .map(([asset, m]) => ({ asset, symbol: m.phoenix }))
  .filter((x) => ex.markets[x.symbol]);

async function setup() {
  for (const k of [admin, hedger]) {
    const { value } = await surf.call("getBalance", [k.address]);
    if (value < 1e9) await surf.airdrop(k.address, 10e9);
  }
  const gc = await surf.account(ex.globalConfigurationAddress);
  if (!gc) throw new Error("the fork cannot load Phoenix's global configuration (is its mainnet RPC set?)");
  const restart = fork.restartSlotOf((await surf.account(fork.LAST_RESTART_SYSVAR))?.data);
  const patched = fork.withForkAuthority(gc.data, admin.address, restart);
  if (!patched.equals(gc.data)) {
    await surf.setAccount(ex.globalConfigurationAddress, { lamports: gc.lamports, owner: gc.owner, data: patched });
    console.log("  setup: fork authority set on the fork's global configuration");
  }
  if (await surf.account(t.traderAccount)) return false;
  const atoms = COLLATERAL_USDC * 1_000_000n;
  await surf.setTokenAccount(hedger.address, ex.usdcMint, atoms);
  const steps = ["collateral account", "USDC -> Phoenix collateral", "register trader", "switch trader on", "deposit"];
  const ixs = fork.onboardIxs(ex, t, admin.address, atoms);
  for (let i = 0; i < ixs.length; i++) {
    await surf.send([ixs[i]], hedger, [admin]);
    console.log(`  setup: ${steps[i]} ✓`);
  }
  return true;
}

async function sync() {
  const keys = fork.syncedAccounts(ex, hedgeable.map((h) => h.symbol));
  const live = await mainnetAccounts(keys);
  let n = 0;
  for (let i = 0; i < keys.length; i++) {
    const a = live[i];
    if (!a) continue;
    await surf.setAccount(keys[i], { lamports: a.lamports, owner: a.owner, data: Buffer.from(a.data[0], "base64") });
    n++;
  }
  lastSync = { at: Math.floor(Date.now() / 1000), accounts: n };
}

async function vaultSeries() {
  const vault = new PublicKey(deploy.vault);
  const list = await devnet.getProgramAccounts(P.PROGRAM_ID, {
    filters: [{ memcmp: { offset: 0, bytes: bs58.encode(P.accountDisc("Series")) } }, { memcmp: { offset: 8, bytes: vault.toBase58() } }],
  });
  return list.map((s) => P.decodeSeries(s.account.data));
}

async function hedge() {
  const [series, board, traderAcct] = await Promise.all([
    vaultSeries(),
    fetch(`${PRICER}/markets`).then((r) => r.json()),
    surf.account(t.traderAccount),
  ]);
  const trader = fork.positionsOf(traderAcct.data);
  const held = new Map(trader.positions.entries.map((e) => [Number(e.key), e.value]));
  const now = Math.floor(Date.now() / 1000);
  const rows = [];
  for (const h of hedgeable) {
    const m = ex.markets[h.symbol];
    const row = board.markets.find((x) => x.asset === h.asset);
    const mark = Number(row?.phoenix?.mark) || row?.spot || null;
    const pos = held.get(m.assetId);
    const lot = 10 ** -m.baseLotsDecimals;
    const base = pos ? Number(pos.baseLotPosition) * lot : 0;
    const vq = pos ? Number(pos.virtualQuoteLotPosition) / 1e6 : 0;
    const mine = series.filter((s) => s.asset === h.asset);
    if (!mine.length && !base) continue;
    let target = 0;
    let delta = 0;
    if (row?.spot && row?.vol) {
      delta = bookGreeks({ series: mine, spot: row.spot, vol: row.vol, now }).delta;
      target = toLots(-delta, lot);
    }
    const r = { asset: h.asset, symbol: h.symbol, optionDelta: delta, target, held: base, mark, entry: base ? Math.abs(vq / base) : null, upnl: mark && base ? base * mark + vq : 0 };
    const diff = toLots(target - base, lot);
    const band = Math.max(lot, 0.05 * Math.abs(target));
    if (mark && Math.abs(diff) >= band) {
      const side = diff > 0 ? "buy" : "sell";
      const size = Math.abs(diff).toFixed(m.baseLotsDecimals);
      const limit = (side === "buy" ? mark * 1.03 : mark * 0.97).toFixed(6);
      if (DRY) console.log(`  [dry] would ${side} ${size} ${h.symbol}-PERP`);
      else {
        try {
          const sig = await surf.send([fork.marketOrderIx(ex, t, h.symbol, side, size, limit)], hedger);
          trades.unshift({ at: now, asset: h.asset, symbol: h.symbol, side, size: Number(size), mark, sig });
          trades.length = Math.min(trades.length, 20);
          console.log(`  hedge: ${side} ${size} ${h.symbol}-PERP near ${mark} (${sig})`);
        } catch (e) {
          r.error = e.message.split("\n")[0];
          console.error(`  hedge ${h.symbol} failed: ${e.message}`);
        }
      }
    }
    rows.push(r);
  }
  const after = fork.positionsOf((await surf.account(t.traderAccount)).data);
  const afterHeld = new Map(after.positions.entries.map((e) => [Number(e.key), e.value]));
  for (const r of rows) {
    const m = ex.markets[r.symbol];
    const p = afterHeld.get(m.assetId);
    const lot = 10 ** -m.baseLotsDecimals;
    r.held = p ? Number(p.baseLotPosition) * lot : 0;
    const vq = p ? Number(p.virtualQuoteLotPosition) / 1e6 : 0;
    r.entry = r.held ? Math.abs(vq / r.held) : null;
    r.upnl = r.mark && r.held ? r.held * r.mark + vq : 0;
  }
  return { rows, collateral: Number(after.state.quoteLotCollateral) / 1e6, series: series.length };
}

async function once() {
  const fresh = await setup();
  if (fresh) ex = await fork.exchangeKeys();
  await sync();
  const h = await hedge();
  const slot = await surf.slot();
  const upnl = h.rows.reduce((a, r) => a + (r.upnl || 0), 0);
  console.log(`${new Date().toISOString()} fork slot ${slot}; synced ${lastSync.accounts} accounts; ${h.rows.length} market(s) hedged; collateral $${h.collateral.toFixed(2)}, uPnL $${upnl.toFixed(2)}`);
  heartbeat("fork", {
    ok: !h.rows.some((r) => r.error),
    label: LABEL,
    summary: `${h.rows.filter((r) => r.held).length} perp position(s), collateral $${h.collateral.toFixed(0)}, synced ${lastSync.accounts} accounts`,
    trader: t.traderAccount,
    authority: hedger.address,
    slot,
    collateral: h.collateral,
    upnl,
    positions: h.rows,
    trades,
    lastSync,
    vaultSeries: h.series,
    attention: h.rows.filter((r) => r.error).map((r) => ({ label: `fork hedge ${r.symbol}`, reason: r.error })),
  });
}

console.log(`Phoenix demo fork keeper: fork ${FORK}, hedger ${hedger.address}, trader ${t.traderAccount}${DRY ? " (dry run)" : ""}`);
do {
  try {
    await once();
  } catch (e) {
    console.error(`  step failed: ${e.message}`);
    heartbeat("fork", { ok: false, label: LABEL, summary: "step failed", error: e.message, trader: t.traderAccount, trades, lastSync, attention: [{ label: "fork keeper", reason: e.message }] });
  }
  if (args.once === "true") break;
  await new Promise((r) => setTimeout(r, INTERVAL));
} while (true);
