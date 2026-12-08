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
 *   GET  /markets                   listed assets: spot, 24h change, vol, Phoenix mark and funding
 *   GET  /history?asset=SOL&days=7  price history for charts
 *   GET  /settlement?series=<addr>  how a series settled (written by the settler)
 *   POST /faucet { wallet }         devnet only: test USDC and a little SOL for fees
 *   GET  /tokens                    each market's test token mint (covered calls)
 *   GET  /fork                      the Phoenix demo fork: hedge positions and trades
 *   GET  /status                    the background services' last heartbeats (admin page)
 *
 * Spot: CoinGecko (cached 15s). Vol: 30-day realised from CoinGecko daily
 * closes, floored per market (cached 1h). Utilisation and sale cutoff: read
 * from the vault on chain. Signs with QUOTE_SIGNER_KEYPAIR (never committed).
 */
import "./load-env.mjs";
import { readStatuses } from "./status.mjs";
import http from "node:http";
import { readFileSync, existsSync } from "node:fs";
import { SystemProgram, Transaction, sendAndConfirmTransaction } from "@solana/web3.js";
import { getOrCreateAssociatedTokenAccount, mintTo } from "@solana/spl-token";
import { Phoenix } from "../src/clients/phoenix.js";
import { homedir } from "node:os";
import { Connection, Keypair, PublicKey } from "@solana/web3.js";
import * as P from "../src/program/client.js";
import { quoteSeries, signedQuote } from "../src/pricer/pricer.js";
import { CoinGecko, ATTRIBUTION } from "../src/clients/coingecko.js";
import { realizedVol } from "../src/math/vol.js";
import { MARKETS, market, symbolOf } from "../src/markets.js";
import { Prices } from "../src/prices.js";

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
const phoenix = new Phoenix();
const prices = new Prices({ cg, phoenix });
const SETTLEMENTS = new URL("../deploy/settlements/", import.meta.url);
// The faucet mints test USDC (devnet only, optional). It signs with the faucet
// key (FAUCET_KEYPAIR or faucet.json: the test USDC's mint authority, holding a
// little SOL), so a server needs no admin key; else with the deployer key.
const faucetKey = (() => {
  if (!String(connection.rpcEndpoint).includes("devnet")) return null;
  for (const [env, file] of [["FAUCET_KEYPAIR", "faucet.json"], ["DEPLOYER_KEYPAIR", "deployer.json"]]) {
    try {
      return keypair(env, `${homedir()}/.config/torque-keys/${file}`);
    } catch {}
  }
  return null;
})();
const lastFaucet = new Map();
const cache = new Map();
async function cached(k, ms, f) {
  const c = cache.get(k);
  if (c && Date.now() - c.t < ms) return c.v;
  const v = await f();
  cache.set(k, { t: Date.now(), v });
  return v;
}
const spotOf = (asset) => cached(`spot:${asset}`, 15_000, () => prices.spot(asset));
const volOf = (asset) => cached(`vol:${asset}`, 3_600_000, async () => Math.max(realizedVol((await prices.daily(asset, 31)).map((p) => p.price)), market(asset).volFloor));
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

/**
 * Strikes for an expiry under a day away (the hourly demo expiries): a fine
 * grid, about 0.5% of spot apart, within 3% of spot. With an hour left only
 * strikes close to spot are worth anything, so the coarse weekly grid would
 * leave nothing to lock or sell.
 */
function nearStrikes(spot) {
  const target = spot * 0.005;
  const p = 10 ** Math.floor(Math.log10(target));
  const step = [5, 2.5, 2, 1].map((x) => x * p).find((x) => x <= target) ?? p;
  const out = [];
  for (let k = Math.ceil((spot * 0.97) / step) * step; k <= spot * 1.03; k += step) out.push(Number(k.toFixed(6)));
  return out;
}

async function chain(name) {
  const m = market(name);
  const asset = m.symbol;
  const [spot, vol, book] = await Promise.all([spotOf(asset), volOf(asset), vaultBook()]);
  const now = Math.floor(Date.now() / 1000);
  const rows = [];
  for (const expiry of expiries(now).filter((e) => e - book.saleCutoffSecs > now)) {
    for (const strike of expiry - now < 86_400 ? nearStrikes(spot) : strikes(spot, m.strikeBand)) {
      const put = quoteSeries({ series: { kind: "put", strike, cap: 0, expiry }, spot, vol, now, book });
      const cap = Number((strike * m.callCap).toFixed(6));
      const call = quoteSeries({ series: { kind: "call", strike, cap, expiry }, spot, vol, now, book });
      rows.push({ expiry, strike, put: { bid: put.bid, ask: put.ask, delta: put.delta }, call: { cap, bid: call.bid, ask: call.ask, delta: call.delta } });
    }
  }
  return { asset, spot, vol, utilisation: book.utilisation, paused: book.paused, rows, priceSource: Prices.source(asset), source: ATTRIBUTION };
}

async function markets() {
  const assets = Object.keys(MARKETS);
  const [spots, stats] = await Promise.all([
    cached("spots", 15_000, () => prices.spots(assets)),
    cached("phoenix:stats", 30_000, () => phoenix.stats().catch(() => [])),
  ]);
  const rows = await Promise.all(
    assets.map(async (asset) => {
      const m = MARKETS[asset];
      const st = stats.find((x) => x.symbol === m.phoenix);
      return {
        asset,
        name: m.name,
        group: m.group,
        source: Prices.source(asset),
        coinGeckoId: m.coinGeckoId,
        spot: spots[asset]?.usd ?? null,
        change24h: spots[asset]?.change24h ?? null,
        vol: await volOf(asset).catch(() => null),
        strikeBand: m.strikeBand,
        phoenix: st ? { symbol: st.symbol, mark: st.mark_price, funding8hPct: st.eight_hour_funding_rate, openInterest: st.open_interest, dayVolumeUsd: st.day_volume_usd } : null,
      };
    })
  );
  return { markets: rows, source: ATTRIBUTION };
}

function history(asset, days) {
  const d = [1, 7, 30].includes(days) ? days : 7;
  const a = market(asset).symbol;
  return cached(`hist:${a}:${d}`, d === 1 ? 120_000 : 900_000, async () => {
    const now = Math.floor(Date.now() / 1000);
    return { asset: a, days: d, points: await prices.range(a, now - d * 86_400, now), source: ATTRIBUTION };
  });
}

function settlement(series) {
  const addr = new PublicKey(series).toBase58();
  const f = new URL(`${addr}.json`, SETTLEMENTS);
  if (!existsSync(f)) throw new RangeError("no settlement record for this series yet");
  return JSON.parse(readFileSync(f, "utf8"));
}

/** Each market's test token (for covered calls), read from the vault's links. */
async function tokenMints(assets) {
  const infos = await connection.getMultipleAccountsInfo(assets.map((a) => P.assetMintPda(vault, a)));
  const out = {};
  infos.forEach((info, i) => {
    if (info) out[assets[i]] = P.decodeAssetMint(info.data).mint;
  });
  return out;
}

/** About $5,000 of a token at today's price, to two significant figures. */
const tokenGrant = (spot) => {
  const units = 5000 / spot;
  const p = 10 ** (Math.floor(Math.log10(units)) - 1);
  return BigInt(Math.max(1, Math.round((Math.round(units / p) * p) * 1e6)));
};

async function faucet({ wallet, asset }) {
  if (!faucetKey) throw new RangeError("the faucet is off");
  const to = new PublicKey(wallet);
  const k = to.toBase58();
  if (Date.now() - (lastFaucet.get(k) ?? 0) < 10 * 60_000) throw new RangeError("one faucet request per wallet every 10 minutes");
  lastFaucet.set(k, Date.now());
  const mint = new PublicKey(deploy.usdcMint);
  const sigs = [];
  if ((await connection.getBalance(to)) < 50_000_000)
    sigs.push(await sendAndConfirmTransaction(connection, new Transaction().add(SystemProgram.transfer({ fromPubkey: faucetKey.publicKey, toPubkey: to, lamports: 50_000_000 })), [faucetKey]));
  const ata = await getOrCreateAssociatedTokenAccount(connection, faucetKey, mint, to);
  sigs.push(await mintTo(connection, faucetKey, mint, ata.address, faucetKey, 1_000_000_000n));
  // Test tokens to lock for covered calls: BTC, SOL, ETH, plus the market asked for.
  const want = [...new Set(["BTC", "SOL", "ETH", ...(asset && symbolOf(asset) ? [symbolOf(asset)] : [])])];
  const mints = await tokenMints(want).catch(() => ({}));
  const tokens = {};
  for (const a of Object.keys(mints)) {
    try {
      const spot = await spotOf(a);
      const amount = tokenGrant(spot);
      const t = await getOrCreateAssociatedTokenAccount(connection, faucetKey, mints[a], to);
      sigs.push(await mintTo(connection, faucetKey, mints[a], t.address, faucetKey, amount));
      tokens[a] = Number(amount) / 1e6;
    } catch (e) {
      console.error(`faucet: ${a} token not sent: ${e.message}`);
    }
  }
  return { ok: true, usdc: 1000, tokens, signatures: sigs };
}

const body = async (req) => {
  let raw = "";
  for await (const c of req) raw += c;
  return JSON.parse(raw || "{}");
};

async function quote(body) {
  const { side, trader, key, qty, slippage } = body;
  const asset = symbolOf(key?.asset || "");
  if (!asset) throw new RangeError(`unknown asset ${key?.asset}`);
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
      if (url.pathname === "/health") return send(res, 200, { ok: true, vault: deploy.vault, signer: deploy.quoteSigner, faucet: Boolean(faucetKey) });
      if (url.pathname === "/chain") return send(res, 200, await chain(url.searchParams.get("asset") || "SOL"));
      if (url.pathname === "/quote" && req.method === "POST") return send(res, 200, await quote(await body(req)));
      if (url.pathname === "/markets") return send(res, 200, await markets());
      if (url.pathname === "/history") return send(res, 200, await history(url.searchParams.get("asset") || "SOL", Number(url.searchParams.get("days") || 7)));
      if (url.pathname === "/settlement") return send(res, 200, settlement(url.searchParams.get("series")));
      if (url.pathname === "/tokens") return send(res, 200, Object.fromEntries(Object.entries(await cached("tokens", 300_000, () => tokenMints(Object.keys(MARKETS)))).map(([a, m]) => [a, m.toBase58()])));
      if (url.pathname === "/fork") return send(res, 200, readStatuses().find((x) => x.name === "fork") ?? { ok: false, summary: "the fork keeper has not reported yet" });
      if (url.pathname === "/status") return send(res, 200, { now: Math.floor(Date.now() / 1000), services: [{ name: "pricer", at: Math.floor(Date.now() / 1000), ok: true, signer: deploy.quoteSigner, summary: `quoting, faucet ${faucetKey ? "on" : "off"}`, attention: [] }, ...readStatuses()] });
      if (url.pathname === "/faucet" && req.method === "POST") return send(res, 200, await faucet(await body(req)));
      send(res, 404, { error: "not found" });
    } catch (e) {
      send(res, e instanceof RangeError || e instanceof SyntaxError ? 400 : 500, { error: e.message });
    }
  })
  .listen(PORT, () => console.log(`Pricer on :${PORT} for vault ${deploy.vault}, signing as ${deploy.quoteSigner}. ${ATTRIBUTION}.`));
