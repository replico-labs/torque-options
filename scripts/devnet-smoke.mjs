#!/usr/bin/env node
/**
 * A real trade on devnet through the running pricer: a demo buyer gets test
 * USDC, asks the pricer for a signed quote and buys an option on chain.
 *
 *   node scripts/devnet-smoke.mjs [--pricer http://localhost:8787] [--asset SOL] [--kind put] [--qty 2] [--expiry-index 3]
 *
 * The demo buyer's key is kept in ~/.config/torque-keys/demo-buyer.json
 * (devnet only). The deployer funds it and mints its test USDC.
 * --expiry <unix seconds> picks any expiry (e.g. the next hour, to see settlement).
 */
import "./load-env.mjs";
import { readFileSync, writeFileSync, existsSync } from "node:fs";
import { homedir } from "node:os";
import { Connection, Keypair, PublicKey, SystemProgram, Transaction, sendAndConfirmTransaction } from "@solana/web3.js";
import { getOrCreateAssociatedTokenAccount, mintTo } from "@solana/spl-token";
import * as P from "../src/program/client.js";

const args = Object.fromEntries(process.argv.slice(2).reduce((acc, a, i, all) => (a.startsWith("--") ? [...acc, [a.slice(2), all[i + 1]]] : acc), []));
const PRICER = args.pricer || "http://localhost:8787";
const deploy = JSON.parse(readFileSync(new URL("../deploy/devnet.json", import.meta.url), "utf8"));
const connection = new Connection(process.env.SOLANA_DEVNET_RPC_URL || "https://api.devnet.solana.com", "confirmed");
const K = `${homedir()}/.config/torque-keys`;
const load = (f) => Keypair.fromSecretKey(Uint8Array.from(JSON.parse(readFileSync(f, "utf8"))));
const admin = process.env.DEPLOYER_KEYPAIR?.trim().startsWith("[") ? Keypair.fromSecretKey(Uint8Array.from(JSON.parse(process.env.DEPLOYER_KEYPAIR))) : load(`${K}/deployer.json`);
const buyerFile = `${K}/demo-buyer.json`;
if (!existsSync(buyerFile)) writeFileSync(buyerFile, JSON.stringify([...Keypair.generate().secretKey]), { mode: 0o600 });
const buyer = load(buyerFile);
const usdcMint = new PublicKey(deploy.usdcMint);

if ((await connection.getBalance(buyer.publicKey)) < 20_000_000)
  await sendAndConfirmTransaction(connection, new Transaction().add(SystemProgram.transfer({ fromPubkey: admin.publicKey, toPubkey: buyer.publicKey, lamports: 50_000_000 })), [admin]);
const buyerUsdc = await getOrCreateAssociatedTokenAccount(connection, admin, usdcMint, buyer.publicKey);
if (buyerUsdc.amount < 100_000_000n) await mintTo(connection, admin, usdcMint, buyerUsdc.address, admin, 1_000_000_000n);
console.log(`Demo buyer ${buyer.publicKey.toBase58()}: ${Number((await connection.getTokenAccountBalance(buyerUsdc.address)).value.amount) / 1e6} test USDC`);

const asset = (args.asset || "SOL").toUpperCase();
const kind = args.kind || "put";
const chain = await (await fetch(`${PRICER}/chain?asset=${asset}`)).json();
if (chain.error) throw new Error(chain.error);
const expiries = [...new Set(chain.rows.map((r) => r.expiry))];
const expiry = args.expiry ? Number(args.expiry) : expiries[Math.min(Number(args["expiry-index"] ?? 3), expiries.length - 1)];
const row = (chain.rows.some((r) => r.expiry === expiry) ? chain.rows.filter((r) => r.expiry === expiry) : chain.rows).reduce((a, b) => (Math.abs(b.strike - chain.spot) < Math.abs(a.strike - chain.spot) ? b : a));
const key = { asset, kind, strike: row.strike, cap: kind === "call" ? row.call.cap : 0, expiry };
console.log(`${asset} spot ${chain.spot}, vol ${(chain.vol * 100).toFixed(0)}%: buying ${args.qty || 2} ${kind} K=${key.strike}${key.cap ? ` cap ${key.cap}` : ""} expiring ${new Date(expiry * 1000).toISOString()}`);

const q = await (await fetch(`${PRICER}/quote`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ side: "buy", trader: buyer.publicKey.toBase58(), key, qty: Number(args.qty || 2) }) })).json();
if (q.error) throw new Error(q.error);
console.log(`Quote: ${q.perUnit.toFixed(4)} per unit, ${Number(q.quote.amount) / 1e6} USDC total (limit ${Number(q.quote.limit) / 1e6}), valid until ${new Date(Number(q.quote.validUntil) * 1000).toISOString()}`);

const onKey = { ...q.key, strike: BigInt(q.key.strike), cap: BigInt(q.key.cap), expiry: BigInt(q.key.expiry) };
const quote = Object.fromEntries(Object.entries(q.quote).map(([k, v]) => [k, BigInt(v)]));
const tx = new Transaction().add(
  P.ed25519Ix({ publicKey: new PublicKey(q.signer), message: Buffer.from(q.message, "base64"), signature: Buffer.from(q.signature, "base64") }),
  P.buy({ buyer: buyer.publicKey, usdcMint, buyerUsdc: buyerUsdc.address, key: onKey, quote })
);
const sig = await sendAndConfirmTransaction(connection, tx, [buyer], { commitment: "confirmed" });
const series = P.seriesPda(new PublicKey(deploy.vault), onKey);
const s = P.decodeSeries((await connection.getAccountInfo(series)).data);
const v = P.decodeVault((await connection.getAccountInfo(new PublicKey(deploy.vault))).data);
console.log(`Bought. Tx ${sig}\n  https://explorer.solana.com/tx/${sig}?cluster=devnet`);
console.log(`Series ${series.toBase58()}: open ${Number(s.openQty) / 1e6}, reserved ${Number(s.reserved) / 1e6} USDC; vault reserved ${Number(v.totalReserved) / 1e6} USDC`);
