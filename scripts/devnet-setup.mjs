#!/usr/bin/env node
/**
 * Sets up Torque Options on devnet, idempotently: a test USDC mint (we hold
 * the mint authority so the demo can hand out test dollars), the vault, the
 * SOL/BTC/ETH markets and a seed LP deposit. Public addresses go to
 * deploy/devnet.json (safe to commit); keys are read from the environment.
 *
 *   node scripts/devnet-setup.mjs [--seed 100000]
 *
 * Keys (JSON arrays or file paths): DEPLOYER_KEYPAIR (admin and payer),
 * QUOTE_SIGNER_KEYPAIR and ORACLE_SIGNER_KEYPAIR (only their public keys are used here).
 */
import "./load-env.mjs";
import { readFileSync, writeFileSync, existsSync, mkdirSync } from "node:fs";
import { homedir } from "node:os";
import { Connection, Keypair, PublicKey, Transaction, SystemProgram, sendAndConfirmTransaction } from "@solana/web3.js";
import {
  MINT_SIZE,
  TOKEN_PROGRAM_ID,
  createInitializeMint2Instruction,
  getOrCreateAssociatedTokenAccount,
  getAssociatedTokenAddressSync,
  createAssociatedTokenAccountIdempotentInstruction,
  mintTo,
} from "@solana/spl-token";
import * as P from "../src/program/client.js";
import { MARKETS } from "../src/markets.js";

const args = Object.fromEntries(process.argv.slice(2).reduce((acc, a, i, all) => (a.startsWith("--") ? [...acc, [a.slice(2), all[i + 1]]] : acc), []));
const RPC = process.env.SOLANA_DEVNET_RPC_URL || "https://api.devnet.solana.com";
const STATE = new URL("../deploy/devnet.json", import.meta.url);
const connection = new Connection(RPC, "confirmed");

function key(name, fallbackFile) {
  const v = process.env[name];
  const raw = v ? (v.trim().startsWith("[") ? v : readFileSync(v, "utf8")) : existsSync(fallbackFile) ? readFileSync(fallbackFile, "utf8") : null;
  if (!raw) throw new Error(`${name} is not set`);
  return Keypair.fromSecretKey(Uint8Array.from(JSON.parse(raw)));
}
const K = `${homedir()}/.config/torque-keys`;
const admin = key("DEPLOYER_KEYPAIR", `${K}/deployer.json`);
const quoteSigner = key("QUOTE_SIGNER_KEYPAIR", `${K}/quote-signer.json`).publicKey;
const oracleSigner = key("ORACLE_SIGNER_KEYPAIR", `${K}/oracle-signer.json`).publicKey;

const state = existsSync(STATE) ? JSON.parse(readFileSync(STATE, "utf8")) : {};
const save = () => {
  mkdirSync(new URL("../deploy/", import.meta.url), { recursive: true });
  writeFileSync(STATE, JSON.stringify(state, null, 2) + "\n");
};
const send = (ixs, signers = []) => sendAndConfirmTransaction(connection, new Transaction().add(...ixs), [admin, ...signers], { commitment: "confirmed" });
const exists = async (pk) => !!(await connection.getAccountInfo(new PublicKey(pk)));
const USDC = (x) => BigInt(Math.round(x * 1e6));

console.log(`Devnet setup as ${admin.publicKey.toBase58()} (program ${P.PROGRAM_ID.toBase58()})`);
if (!(await exists(P.PROGRAM_ID))) throw new Error("the program is not deployed on devnet yet");

// 1. Test USDC.
if (!state.usdcMint || !(await exists(state.usdcMint))) {
  const mint = Keypair.generate();
  await send(
    [
      SystemProgram.createAccount({ fromPubkey: admin.publicKey, newAccountPubkey: mint.publicKey, lamports: await connection.getMinimumBalanceForRentExemption(MINT_SIZE), space: MINT_SIZE, programId: TOKEN_PROGRAM_ID }),
      createInitializeMint2Instruction(mint.publicKey, 6, admin.publicKey, null),
    ],
    [mint]
  );
  state.usdcMint = mint.publicKey.toBase58();
  save();
  console.log(`  ✓ test USDC mint ${state.usdcMint}`);
} else console.log(`  · test USDC mint ${state.usdcMint}`);
const usdcMint = new PublicKey(state.usdcMint);
const vault = P.vaultPda(usdcMint);

// 2. Vault. Short sale cutoff and dispute window suit demo series that expire within the hour.
const config = { quoteSigner, oracleSigner, maxReservedBps: 5000, seriesCap: USDC(20_000), saleCutoffSecs: 300, disputeWindowSecs: 120 };
if (!(await exists(vault))) {
  await send([P.initVault({ admin: admin.publicKey, usdcMint, config })]);
  console.log(`  ✓ vault ${vault.toBase58()}`);
} else console.log(`  · vault ${vault.toBase58()}`);
Object.assign(state, {
  programId: P.PROGRAM_ID.toBase58(),
  vault: vault.toBase58(),
  usdcVault: P.usdcVaultPda(vault).toBase58(),
  shareMint: P.shareMintPda(vault).toBase58(),
  admin: admin.publicKey.toBase58(),
  quoteSigner: quoteSigner.toBase58(),
  oracleSigner: oracleSigner.toBase58(),
});
save();

// 3. Markets.
// Every market in src/markets.js, at its cap. Existing markets are left as they are
// (change a cap from the app's Admin page).
const caps = Object.fromEntries(Object.entries(MARKETS).map(([a, m]) => [a, m.cap]));
state.markets = state.markets ?? {};
for (const [asset, cap] of Object.entries(caps)) {
  const m = P.marketPda(vault, asset);
  if (!(await exists(m))) {
    await send([P.addMarket({ admin: admin.publicKey, vault, asset, reserveCap: USDC(cap) })]);
    console.log(`  ✓ market ${asset} (reserve cap ${cap.toLocaleString()} USDC)`);
  } else console.log(`  · market ${asset}`);
  state.markets[asset] = m.toBase58();
}
save();

// 4. Seed liquidity: the admin mints test USDC to itself and deposits it as the first LP.
const seed = Number(args.seed ?? 100_000);
const sharesAta = getAssociatedTokenAddressSync(P.shareMintPda(vault), admin.publicKey, true);
const vaultBalance = Number((await connection.getTokenAccountBalance(P.usdcVaultPda(vault))).value.amount) / 1e6;
if (vaultBalance < seed) {
  const usdcAta = await getOrCreateAssociatedTokenAccount(connection, admin, usdcMint, admin.publicKey);
  const need = seed - vaultBalance;
  // After faucet-setup.mjs the faucet key is the mint authority.
  const faucetFile = `${K}/faucet.json`;
  const minter = existsSync(faucetFile) ? Keypair.fromSecretKey(Uint8Array.from(JSON.parse(readFileSync(faucetFile, "utf8")))) : admin;
  await mintTo(connection, admin, usdcMint, usdcAta.address, minter, USDC(need));
  await send([
    createAssociatedTokenAccountIdempotentInstruction(admin.publicKey, sharesAta, admin.publicKey, P.shareMintPda(vault)),
    P.deposit({ user: admin.publicKey, usdcMint, userUsdc: usdcAta.address, userShares: sharesAta, amount: USDC(need) }),
  ]);
  console.log(`  ✓ seeded ${need.toLocaleString()} test USDC into the vault`);
} else console.log(`  · vault holds ${vaultBalance.toLocaleString()} USDC`);

const v = P.decodeVault((await connection.getAccountInfo(vault)).data);
console.log(`\nVault ${vault.toBase58()}: ${(Number((await connection.getTokenAccountBalance(P.usdcVaultPda(vault))).value.amount) / 1e6).toLocaleString()} USDC, reserved ${Number(v.totalReserved) / 1e6}, quote signer ${v.quoteSigner.toBase58()}, oracle ${v.oracleSigner.toBase58()}`);
console.log(`Saved public addresses to deploy/devnet.json`);
