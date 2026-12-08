#!/usr/bin/env node
/**
 * The settlement keeper.
 *
 *   node scripts/settler.mjs [--send] [--once] [--interval 60] [--state deploy/devnet.json]
 *
 * Every step, for each of the vault's series:
 *   - after its window closes: averages CoinGecko prices over the window
 *     (5-minutely), cross-checks against the average of Phoenix's mark price
 *     (1-minute candles), and if they agree within 2% signs the price with
 *     the oracle key and settles. If the data is thin or the sources
 *     disagree it HOLDS and says why: nothing is signed.
 *   - after the dispute window: returns writers' collateral (claim_written,
 *     which anyone may send; funds only go to the vault and the writer).
 * Buyers claim their own payouts.
 *
 * Dry run unless --send. Signs with ORACLE_SIGNER_KEYPAIR (never committed),
 * which also pays the fees.
 */
import "./load-env.mjs";
import { heartbeat } from "./status.mjs";
import { readFileSync, writeFileSync, mkdirSync, existsSync } from "node:fs";
import { homedir } from "node:os";
import bs58 from "bs58";
import { Connection, Keypair, PublicKey, Transaction, sendAndConfirmTransaction } from "@solana/web3.js";
import * as P from "../src/program/client.js";
import { decide, toE6 } from "../src/settlement/settle.js";
import { settleIxs, claimWrittenIx } from "../src/settlement/tx.js";
import { getAssociatedTokenAddressSync } from "@solana/spl-token";
import { CoinGecko, ATTRIBUTION } from "../src/clients/coingecko.js";
import { Phoenix } from "../src/clients/phoenix.js";
import { MARKETS, symbolOf } from "../src/markets.js";
import { Prices } from "../src/prices.js";

const args = Object.fromEntries(
  process.argv.slice(2).reduce((acc, a, i, all) => (a.startsWith("--") ? [...acc, [a.slice(2), all[i + 1]?.startsWith("--") || all[i + 1] === undefined ? "true" : all[i + 1]]] : acc), [])
);
const SEND = args.send === "true";
const deploy = JSON.parse(readFileSync(args.state || new URL("../deploy/devnet.json", import.meta.url), "utf8"));
const connection = new Connection(process.env.SOLANA_DEVNET_RPC_URL || "https://api.devnet.solana.com", "confirmed");
const vault = new PublicKey(deploy.vault);
const cg = new CoinGecko();
const phoenix = new Phoenix();
const prices = new Prices({ cg, phoenix });

function keypair(name, file) {
  const v = process.env[name];
  const raw = v ? (v.trim().startsWith("[") ? v : readFileSync(v, "utf8")) : existsSync(file) ? readFileSync(file, "utf8") : null;
  if (!raw) throw new Error(`${name} is not set`);
  return Keypair.fromSecretKey(Uint8Array.from(JSON.parse(raw)));
}
const oracle = keypair("ORACLE_SIGNER_KEYPAIR", `${homedir()}/.config/torque-keys/oracle-signer.json`);
if (oracle.publicKey.toBase58() !== deploy.oracleSigner) throw new Error(`ORACLE_SIGNER_KEYPAIR is ${oracle.publicKey.toBase58()} but the vault expects ${deploy.oracleSigner}`);

const accounts = async (name, offset, value) =>
  connection.getProgramAccounts(P.PROGRAM_ID, { filters: [{ memcmp: { offset: 0, bytes: bs58.encode(P.accountDisc(name)) } }, { memcmp: { offset, bytes: value } }] });
const send = async (what, ixs) => {
  if (!SEND) return console.log(`    [dry run] would send: ${what}`);
  const sig = await sendAndConfirmTransaction(connection, new Transaction().add(...ixs), [oracle], { commitment: "confirmed" });
  console.log(`    sent: ${what}\n      https://explorer.solana.com/tx/${sig}?cluster=devnet`);
  return sig;
};
// A public record of each settlement, for the app's settlement page (served by the pricer).
const RECORDS = new URL("../deploy/settlements/", import.meta.url);
function record(address, s, d, candles, reference, signature, dispute, primarySource) {
  mkdirSync(RECORDS, { recursive: true });
  const r = {
    series: address.toBase58(),
    asset: s.asset,
    kind: s.kind,
    strike: Number(s.strike) / 1e6,
    cap: Number(s.cap) / 1e6,
    expiry: Number(s.expiry),
    window: d.window,
    price: Number(toE6(d.average.price)) / 1e6,
    n: d.average.n,
    dropped: d.average.dropped,
    // primarySource "coingecko": points are CoinGecko prices, checked against Phoenix's mark.
    // primarySource "phoenix" (stocks): points are Phoenix's mark, checked against Phoenix's traded prices.
    primarySource,
    coingecko: d.average.points.map((p) => ({ t: p.t, price: p.price, dropped: p.dropped })),
    phoenix: { average: reference, points: candles.map((c) => ({ t: c.t, mark: primarySource === "phoenix" ? c.close : c.mark })) },
    deviation: Math.abs(d.average.price / reference - 1),
    maxDeviation: 0.02,
    oracle: oracle.publicKey.toBase58(),
    settledAt: Math.floor(Date.now() / 1000),
    disputeWindowSecs: dispute,
    signature,
    source: ATTRIBUTION,
  };
  writeFileSync(new URL(`${r.series}.json`, RECORDS), JSON.stringify(r));
}

async function once() {
  const now = Math.floor(Date.now() / 1000);
  const v = P.decodeVault((await connection.getAccountInfo(vault)).data);
  const dispute = Number(v.disputeWindowSecs);
  const series = (await accounts("Series", 8, vault.toBase58())).map((a) => ({ address: a.pubkey, s: P.decodeSeries(a.account.data) }));
  let waiting = 0;
  const attention = [];
  let settledNow = 0;
  for (const { address, s } of series) {
    const label = `${s.asset} ${s.kind} K=${Number(s.strike) / 1e6}${s.kind === "call" ? ` cap ${Number(s.cap) / 1e6}` : ""} exp ${new Date(Number(s.expiry) * 1000).toISOString().slice(0, 16)}`;

    if (s.settled) {
      // Writers' collateral, once the dispute window is over.
      if (s.kind === "covered" && Number(s.writtenQty) > 0 && now >= Number(s.settledAt) + dispute) {
        // Covered calls: owed tokens to the vault, the rest back to each writer.
        const mint = P.decodeAssetMint((await connection.getAccountInfo(P.assetMintPda(vault, s.asset))).data).mint;
        for (const l of await accounts("Locked", 8 + 32, address.toBase58())) {
          const d = P.decodeLocked(l.account.data);
          console.log(`  ${label}: returning writer ${d.writer.toBase58()}'s locked tokens`);
          await send("claim_locked", [P.claimLocked({ caller: oracle.publicKey, writer: d.writer, usdcMint: new PublicKey(deploy.usdcMint), writerTokens: getAssociatedTokenAddressSync(mint, d.writer, true), key: s })]);
        }
        continue;
      }
      if (Number(s.writtenQty) > 0 && now >= Number(s.settledAt) + dispute) {
        const written = await accounts("Written", 8 + 32, address.toBase58());
        for (const w of written) {
          const d = P.decodeWritten(w.account.data);
          if (d.qty === 0n) continue;
          console.log(`  ${label}: returning writer ${d.writer.toBase58()}'s collateral`);
          await send("claim_written", [claimWrittenIx({ usdcMint: deploy.usdcMint, series: s, writer: d.writer, caller: oracle.publicKey })]);
        }
      }
      continue;
    }
    const sym = symbolOf(s.asset);
    const m = sym ? MARKETS[sym] : null;
    let points = [];
    let reference = null;
    let candles = [];
    const pre = decide({ series: s, now, points: [] });
    if (pre.action === "wait") {
      waiting++;
      continue;
    }
    if (pre.action === "skip") continue;
    if (!m) {
      console.log(`  ${label}: HOLD - ${s.asset} is not a configured market`);
      attention.push({ series: address.toBase58(), label, reason: `${s.asset} is not a configured market` });
      continue;
    }
    const w = pre.window;
    const primarySource = Prices.source(sym);
    try {
      candles = (await phoenix.candles(m.phoenix, w.start - 600, w.end + 600)).filter((x) => x.t >= w.start - 600 && x.t < w.end + 600);
    } catch (e) {
      console.log(`  ${label}: Phoenix candles unavailable (${e.message})`);
    }
    const inWindow = candles.filter((x) => x.t >= w.start && x.t < w.end);
    if (primarySource === "coingecko") {
      // CoinGecko (times the market's scale), checked against Phoenix's mark.
      points = await prices.range(sym, w.start - 600, w.end + 600);
      if (inWindow.length >= 30) reference = inWindow.reduce((a, x) => a + x.mark, 0) / inWindow.length;
    } else {
      // Stocks: Phoenix's mark, checked against Phoenix's traded prices (one venue).
      points = candles.map((c) => ({ t: c.t, price: c.mark }));
      if (inWindow.length >= 30) reference = inWindow.reduce((a, x) => a + x.close, 0) / inWindow.length;
    }
    const d = decide({ series: s, now, points, reference });
    if (d.action === "settle" && reference == null) {
      console.log(`  ${label}: HOLD - no second source to cross-check`);
      attention.push({ series: address.toBase58(), label, reason: "no second source to cross-check (Phoenix candles missing)" });
      continue;
    }
    if (d.action !== "settle") {
      console.log(`  ${label}: ${d.action.toUpperCase()} - ${d.reason}`);
      if (d.action === "hold") attention.push({ series: address.toBase58(), label, reason: d.reason });
      continue;
    }
    const price = d.average.price;
    const per = s.kind === "covered" ? Math.max(0, price - Number(s.strike) / 1e6) : s.kind === "put" ? Math.max(0, Number(s.strike) / 1e6 - price) : Math.max(0, Math.min(price, Number(s.cap) / 1e6) - Number(s.strike) / 1e6);
    console.log(`  ${label}: settle at ${price.toFixed(4)} (${d.reason}; Phoenix mark ${reference.toFixed(4)}); pays ${per.toFixed(4)} per unit`);
    const sig = await send(`settle ${label}`, settleIxs({ usdcMint: deploy.usdcMint, series: s, priceE6: toE6(price), window: d.window, oracleSecret: oracle.secretKey, oraclePublic: oracle.publicKey, caller: oracle.publicKey }));
    if (sig) (record(address, s, d, inWindow, reference, sig, dispute, primarySource), settledNow++);
  }
  console.log(`${new Date().toISOString()} ${series.length} series checked, ${waiting} not yet due.`);
  heartbeat("settler", { ok: true, sending: SEND, signer: oracle.publicKey.toBase58(), summary: `${series.length} series checked, ${waiting} not yet due${settledNow ? `, ${settledNow} settled` : ""}`, attention });
}

console.log(`Settlement keeper for vault ${deploy.vault} (${SEND ? "SENDING as oracle " + oracle.publicKey.toBase58() : "dry run"}). ${ATTRIBUTION}.`);
do {
  try {
    await once();
  } catch (e) {
    console.error(`  step failed: ${e.message}`);
    heartbeat("settler", { ok: false, sending: SEND, signer: oracle.publicKey.toBase58(), summary: "step failed", error: e.message, attention: [] });
  }
  if (args.once === "true") break;
  await new Promise((r) => setTimeout(r, Number(args.interval || 60) * 1000));
} while (true);
