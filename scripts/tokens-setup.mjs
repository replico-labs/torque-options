#!/usr/bin/env node
/**
 * Test tokens for covered calls: one devnet token per market (6 decimals,
 * 1 token = one unit of the market, so kBONK is 1,000 BONK), minted by the
 * faucet key, and linked to its market in the vault (set_asset_mint). Run on
 * the machine that holds the deployer (admin) key and faucet.json:
 *
 *   node scripts/tokens-setup.mjs [--only BTC,SOL,ETH]
 *
 * Idempotent: a market already linked is skipped. Nothing is written to disk;
 * the app, pricer and faucet read each market's token from the vault.
 */
import "./load-env.mjs";
import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { Connection, Keypair, PublicKey, Transaction, SystemProgram, sendAndConfirmTransaction } from "@solana/web3.js";
import { MINT_SIZE, TOKEN_PROGRAM_ID, createInitializeMint2Instruction } from "@solana/spl-token";
import * as P from "../src/program/client.js";
import { MARKETS } from "../src/markets.js";

const args = Object.fromEntries(
  process.argv.slice(2).reduce((acc, a, i, all) => (a.startsWith("--") ? [...acc, [a.slice(2), all[i + 1]?.startsWith("--") || all[i + 1] === undefined ? "true" : all[i + 1]]] : acc), [])
);
const K = `${homedir()}/.config/torque-keys`;
const connection = new Connection(process.env.SOLANA_DEVNET_RPC_URL || "https://api.devnet.solana.com", "confirmed");
const deploy = JSON.parse(readFileSync(new URL("../deploy/devnet.json", import.meta.url), "utf8"));
const load = (raw) => Keypair.fromSecretKey(Uint8Array.from(JSON.parse(raw)));
const v = process.env.DEPLOYER_KEYPAIR;
const deployer = load(v ? (v.trim().startsWith("[") ? v : readFileSync(v, "utf8")) : readFileSync(`${K}/deployer.json`, "utf8"));
const faucet = load(readFileSync(`${K}/faucet.json`, "utf8"));
const usdcMint = new PublicKey(deploy.usdcMint);
const vault = P.vaultPda(usdcMint);

const only = args.only ? args.only.split(",").map((s) => s.trim()) : Object.keys(MARKETS);
const assets = Object.keys(MARKETS).filter((a) => only.some((o) => o.toUpperCase() === a.toUpperCase()));
const rent = await connection.getMinimumBalanceForRentExemption(MINT_SIZE);
const pause = (ms) => new Promise((r) => setTimeout(r, ms));

console.log(`Vault ${vault.toBase58()}; admin ${deployer.publicKey.toBase58()}; token mint authority (faucet) ${faucet.publicKey.toBase58()}`);
for (const asset of assets) {
  const linkAddr = P.assetMintPda(vault, asset);
  const existing = await connection.getAccountInfo(linkAddr);
  if (existing) {
    console.log(`  ${asset.padEnd(8)} already linked to ${P.decodeAssetMint(existing.data).mint.toBase58()}`);
    continue;
  }
  if (!(await connection.getAccountInfo(P.marketPda(vault, asset)))) {
    console.log(`  ${asset.padEnd(8)} skipped: no market in the vault (run devnet-setup first)`);
    continue;
  }
  const mint = Keypair.generate();
  const tx = new Transaction().add(
    SystemProgram.createAccount({ fromPubkey: deployer.publicKey, newAccountPubkey: mint.publicKey, lamports: rent, space: MINT_SIZE, programId: TOKEN_PROGRAM_ID }),
    createInitializeMint2Instruction(mint.publicKey, 6, faucet.publicKey, null),
    P.setAssetMint({ admin: deployer.publicKey, usdcMint, asset, mint: mint.publicKey })
  );
  for (let attempt = 1; ; attempt++) {
    try {
      const sig = await sendAndConfirmTransaction(connection, tx, [deployer, mint]);
      console.log(`  ${asset.padEnd(8)} token ${mint.publicKey.toBase58()} (${sig.slice(0, 12)}…)`);
      break;
    } catch (e) {
      if (attempt >= 4 || !/429|Too Many|timeout|blockhash/i.test(e.message)) {
        console.log(`  ${asset.padEnd(8)} FAILED: ${e.message.split("\n")[0]}`);
        break;
      }
      await pause(2000 * attempt);
    }
  }
  await pause(400);
}
console.log("Done. Re-run any time; linked markets are skipped.");
