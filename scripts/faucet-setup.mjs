#!/usr/bin/env node
/**
 * Gives the devnet faucet its own key, so a server can run the faucet without
 * the deployer (admin) key. Run once on the machine that holds the deployer key:
 *
 *   node scripts/faucet-setup.mjs [--sol 3]
 *
 * - Creates ~/.config/torque-keys/faucet.json if it is missing (mode 600).
 * - Makes the faucet key the mint authority of the vault's test USDC
 *   (signed by the deployer, the current authority). Skipped if already done.
 * - Tops the faucet key up to --sol SOL from the deployer (each faucet request
 *   hands out 0.02 SOL for fees).
 *
 * Then copy faucet.json to the server's ~/torque-keys/ and restart the pricer.
 * Never commit faucet.json.
 */
import "./load-env.mjs";
import { readFileSync, writeFileSync, existsSync, mkdirSync } from "node:fs";
import { homedir } from "node:os";
import { Connection, Keypair, PublicKey, Transaction, SystemProgram, LAMPORTS_PER_SOL, sendAndConfirmTransaction } from "@solana/web3.js";
import { getMint, createSetAuthorityInstruction, AuthorityType } from "@solana/spl-token";

const args = Object.fromEntries(
  process.argv.slice(2).reduce((acc, a, i, all) => (a.startsWith("--") ? [...acc, [a.slice(2), all[i + 1]?.startsWith("--") || all[i + 1] === undefined ? "true" : all[i + 1]]] : acc), [])
);
const K = `${homedir()}/.config/torque-keys`;
const connection = new Connection(process.env.SOLANA_DEVNET_RPC_URL || "https://api.devnet.solana.com", "confirmed");
const deploy = JSON.parse(readFileSync(new URL("../deploy/devnet.json", import.meta.url), "utf8"));
const load = (raw) => Keypair.fromSecretKey(Uint8Array.from(JSON.parse(raw)));

const v = process.env.DEPLOYER_KEYPAIR;
const deployer = load(v ? (v.trim().startsWith("[") ? v : readFileSync(v, "utf8")) : readFileSync(`${K}/deployer.json`, "utf8"));

const faucetFile = `${K}/faucet.json`;
if (!existsSync(faucetFile)) {
  mkdirSync(K, { recursive: true });
  writeFileSync(faucetFile, JSON.stringify([...Keypair.generate().secretKey]), { mode: 0o600 });
  console.log(`Created ${faucetFile}`);
}
const faucet = load(readFileSync(faucetFile, "utf8"));
console.log(`Faucet key ${faucet.publicKey.toBase58()}`);

const mint = new PublicKey(deploy.usdcMint);
const info = await getMint(connection, mint);
if (info.mintAuthority?.equals(faucet.publicKey)) {
  console.log("Test USDC mint authority: already the faucet key");
} else if (info.mintAuthority?.equals(deployer.publicKey)) {
  const sig = await sendAndConfirmTransaction(connection, new Transaction().add(createSetAuthorityInstruction(mint, deployer.publicKey, AuthorityType.MintTokens, faucet.publicKey)), [deployer]);
  console.log(`Test USDC mint authority moved to the faucet key: ${sig}`);
} else {
  throw new Error(`The test USDC's mint authority is ${info.mintAuthority?.toBase58() ?? "none"}, not the deployer ${deployer.publicKey.toBase58()}`);
}

const target = Math.round(Number(args.sol ?? 3) * LAMPORTS_PER_SOL);
const have = await connection.getBalance(faucet.publicKey);
if (have < target) {
  const sig = await sendAndConfirmTransaction(connection, new Transaction().add(SystemProgram.transfer({ fromPubkey: deployer.publicKey, toPubkey: faucet.publicKey, lamports: target - have })), [deployer]);
  console.log(`Sent ${(target - have) / LAMPORTS_PER_SOL} SOL to the faucet key: ${sig}`);
} else {
  console.log(`Faucet key holds ${have / LAMPORTS_PER_SOL} SOL`);
}
console.log("Done. Copy faucet.json to the server's ~/torque-keys/ and restart the pricer.");
