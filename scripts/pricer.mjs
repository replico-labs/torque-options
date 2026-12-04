#!/usr/bin/env node
/**
 * The pricer service: option chains and signed quotes over HTTP.
 *
 *   node scripts/pricer.mjs [--port 8787] [--state deploy/devnet.json]
 *
 *   GET  /health
 *   GET  /chain?asset=SOL           spot, vol and bid/ask for listed expiries x strikes
 *   POST /quote  { side, trader, key: { asset, kind, strike, cap, expiry }, qty, slippage? }
 *        -> a signed quote: the client puts an Ed25519 instruction (message,
 *           signature, signer) in front of the program call.
 *
 * Spot: CoinGecko (cached 15s). Vol: 30-day realised from CoinGecko daily
 * closes, floored per market (cached 1h). Utilisation and sale cutoff: read
 * from the vault on chain. Signs with QUOTE_SIGNER_KEYPAIR (never committed).
 */
import "./load-env.mjs";
import http from "node:http";
import { readFileSync, existsSync } from "node:fs";
import { homedir } from "node:os";
import { Connection, Keypair, PublicKey } from "@solana/web3.js";
import * as P from "../src/program/client.js";
import { quoteSeries, signedQuote } from "../src/pricer/pricer.js";
import { CoinGecko, ATTRIBUTION } from "../src/clients/coingecko.js";
import { realizedVol } from "../src/math/vol.js";
import { MARKETS, market } from "../src/markets.js";

const args = Object.fromEntries(process.argv.slice(2).reduce((acc, a, i, all) => (a.startsWith("--") ? [...acc, [a.slice(2), all[i + 1]]] : acc), []));
const PORT = Number(args.port || process.env.PORT || 8787);
const deploy = JSON.parse(readFileSync(args.state || new URL("../deploy/devnet.json", import.meta.url), "utf8"));
const connection = new Connection(process.env.SOLANA_DEVNET_RPC_URL || "https://api.devnet.solana.com", "confirmed");
const vault = new PublicKey(deploy.vault);

function keypair(name, file) {
  const v = process.env[name];
  const raw = v ? (v.trim().startsWith("[") ? v : readFileSync(v, "utf8")) : existsSync(file) ? readFileSync(file, "utf8") : null;
  if (!raw) throw new Error(`${name} is not set`);
  return Keypair.fromSecretKey(Uint8Array.from(JSON.parse(raw)));
}
const signer = keypair("QUOTE_SIGNER_KEYPAIR", `${homedir()}/.config/torque-keys/quote-signer.json`);
if (signer.publicKey.toBase58() !== deploy.quoteSigner) throw new Error(`QUOTE_SIGNER_KEYPAIR is ${signer.publicKey.toBase58()} but the vault expects ${deploy.quoteSigner}`);

const cg = new CoinGecko();
const cache = new Map();
async function cached(k, ms, f) {
  const c = cache.get(k);
  if (c && Date.now() - c.t < ms) return c.v;
  const v = await f();
  cache.set(k, { t: Date.now(), v });
  return v;
}
const spotOf = (asset) => cached(`spot:${asset}`, 15_000, async () => (await cg.simplePrice([market(asset).coinGeckoId]))[market(asset).coinGeckoId].usd);
const volOf = (asset) => cached(`vol:${asset}`, 3_600_000, async () => Math.max(realizedVol((await cg.dailyPrices(market(asset).coinGeckoId, 31)).map((p) => p.price)), market(asset).volFloor));
const vaultBook = () =>
  cached("vault", 10_000, async () => {
    const [info, bal] = await Promise.all([connection.getAccountInfo(vault), connection.getTokenAccountBalance(P.usdcVaultPda(vault))]);
    const v = P.decodeVault(info.data);
    const usdc = Number(bal.value.amount) / 1e6;
    const reserved = Number(v.totalReserved) / 1e6;
    const maxReserved = ((usdc + Number(v.hedgePosted) / 1e6) * v.maxReservedBps) / 10_000;
    return { utilisation: maxReserved > 0 ? reserved / maxReserved : 1, vegaShare: 0, saleCutoffSecs: Number(v.saleCutoffSecs), paused: v.paused };
  });

/** Listed expiries: the next hourly ones (demo) and the next Fridays 08:00 UTC. */
function expiries(now) {
  const hour = 3600;
  const hourly = [1, 2, 4].map((h) => Math.ceil(now / hour) * hour + h * hour);
  const d = new Date(now * 1000);
  const fri = Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate() + ((5 - d.getUTCDay() + 7) % 7 || 7), 8) / 1000;
  return [...hourly, fri, fri + 7 * 86_400, fri + 14 * 86_400];
}
/** Strikes on a round grid around spot. */
function strikes(spot, band) {
  const step = 10 ** Math.floor(Math.log10(spot)) / (spot / 10 ** Math.floor(Math.log10(spot)) < 3 ? 20 : 10);
  const out = [];
  for (let k = Math.ceil((spot * band[0]) / step) * step; k <= spot * band[1]; k += step) out.push(Number(k.toFixed(6)));
  return out.filter((_, i, a) => a.length <= 11 || i % Math.ceil(a.length / 11) === 0);
}

async function chain(asset) {
  const m = market(asset);
  const [spot, vol, book] = await Promise.all([spotOf(asset), volOf(asset), vaultBook()]);
  const now = Math.floor(Date.now() / 1000);
  const rows = [];
  for (const expiry of expiries(now).filter((e) => e - book.saleCutoffSecs > now)) {
    for (const strike of strikes(spot, m.strikeBand)) {
      const put = quoteSeries({ series: { kind: "put", strike, cap: 0, expiry }, spot, vol, now, book });
      const cap = Number((strike * m.callCap).toFixed(6));
      const call = quoteSeries({ series: { kind: "call", strike, cap, expiry }, spot, vol, now, book });
      rows.push({ expiry, strike, put: { bid: put.bid, ask: put.ask, delta: put.delta }, call: { cap, bid: call.bid, ask: call.ask, delta: call.delta } });
    }
  }
  return { asset, spot, vol, utilisation: book.utilisation, paused: book.paused, rows, source: ATTRIBUTION };
}

async function quote(body) {
  const { side, trader, key, qty, slippage } = body;
  const asset = String(key?.asset || "").toUpperCase();
  if (!MARKETS[asset]) throw new RangeError(`unknown asset ${key?.asset}`);
  const [spot, vol, book] = await Promise.all([spotOf(asset), volOf(asset), vaultBook()]);
  if (book.paused) throw new RangeError("the vault is paused");
  const q = signedQuote({
    side,
    vault,
    trader: new PublicKey(trader),
    key: { asset, kind: key.kind, strike: Number(key.strike), cap: Number(key.cap || 0), expiry: Number(key.expiry) },
    qty: Number(qty),
    spot,
    vol,
    now: Math.floor(Date.now() / 1000),
    book,
    saleCutoffSecs: book.saleCutoffSecs,
    slippage: slippage === undefined ? 0.01 : Number(slippage),
    signerSecret: signer.secretKey,
    signerPublic: signer.publicKey,
  });
  const big = (x) => (typeof x === "bigint" ? x.toString() : x);
  return JSON.parse(JSON.stringify({ ...q, spot, vol }, (_, v) => big(v)));
}

const send = (res, code, obj) => {
  res.writeHead(code, { "content-type": "application/json", "access-control-allow-origin": "*", "access-control-allow-headers": "content-type" });
  res.end(JSON.stringify(obj));
};
http
  .createServer(async (req, res) => {
    const url = new URL(req.url, "http://x");
    try {
      if (req.method === "OPTIONS") return send(res, 204, {});
      if (url.pathname === "/health") return send(res, 200, { ok: true, vault: deploy.vault, signer: deploy.quoteSigner });
      if (url.pathname === "/chain") return send(res, 200, await chain(url.searchParams.get("asset") || "SOL"));
      if (url.pathname === "/quote" && req.method === "POST") {
        let raw = "";
        for await (const c of req) raw += c;
        return send(res, 200, await quote(JSON.parse(raw)));
      }
      send(res, 404, { error: "not found" });
    } catch (e) {
      send(res, e instanceof RangeError || e instanceof SyntaxError ? 400 : 500, { error: e.message });
    }
  })
  .listen(PORT, () => console.log(`Pricer on :${PORT} for vault ${deploy.vault}, signing as ${deploy.quoteSigner}. ${ATTRIBUTION}.`));
