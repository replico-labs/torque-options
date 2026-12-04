/**
 * A LiteSVM chain with Phoenix's mainnet binaries at their mainnet ids,
 * Phoenix's own localnet setup replayed from the SDK fixture (exchange,
 * BTC/ETH/SOL markets, oracle prices, makers), and our program loaded.
 *
 * PHOENIX_SO_DIR must hold phoenix_eternal.so, phoenix_ember.so and
 * phoenix_hawkeye.so (dumped from mainnet; never committed).
 */
import { existsSync } from "node:fs";
import { createRequire } from "node:module";
import { createHash } from "node:crypto";
import { LiteSVM, FailedTransactionMetadata } from "litesvm";
import {
  address,
  lamports,
  createKeyPairSignerFromBytes,
  createKeyPairSignerFromPrivateKeyBytes,
  createTransactionMessage,
  setTransactionMessageFeePayerSigner,
  setTransactionMessageLifetimeUsingBlockhash,
  appendTransactionMessageInstructions,
  signTransactionMessageWithSigners,
  AccountRole,
} from "@solana/kit";
import * as P from "../../src/program/client.js";

const require = createRequire(import.meta.url);
export const fixture = require("@ellipsis-labs/rise/test-fixtures/default-localnet.json");
const SO = new URL("../../target/deploy/torque_options.so", import.meta.url).pathname;
const PHX = process.env.PHOENIX_SO_DIR;
const BINS = ["phoenix_eternal", "phoenix_ember", "phoenix_hawkeye"];
export const skipReason =
  (!existsSync(SO) && "build the program first: (cd programs/torque_options && cargo-build-sbf)") ||
  ((!PHX || !BINS.every((b) => existsSync(`${PHX}/${b}.so`))) && "set PHOENIX_SO_DIR to the dumped Phoenix binaries");

export const IDS = { phoenix_eternal: fixture.programs.phoenixEternal, phoenix_ember: fixture.programs.ember, phoenix_hawkeye: "RiSeVw3ZjNfsaXPRb4mgaqYaEEt41pNNJoDvVh7pgQj" };
const A = fixture.addresses;
export const fakeUsdc = fixture.mints.find((m) => m.name === "fakeUsdc").pubkey;
export const collateral = fixture.mints.find((m) => m.name === "phoenixCollateral").pubkey;
export const exchange = {
  phoenixProgramAddress: IDS.phoenix_eternal,
  logAuthorityAddress: A.logAuthority,
  globalConfigurationAddress: A.globalConfig,
  perpAssetMap: A.perpAssetMap,
  globalTraderIndex: A.globalTraderIndex,
  activeTraderBuffer: A.activeTraderBuffer,
  canonicalMint: collateral,
  usdcMint: fakeUsdc,
  globalVault: A.globalVault,
  withdrawQueue: A.withdrawQueue,
  emberState: A.emberState,
  emberVault: A.emberVault,
};
/** A fixture market as keeperContext takes it (asset ids follow listing order: BTC 0, ETH 1, SOL 2). */
export function marketOf(symbol) {
  const m = fixture.markets.find((x) => x.symbol === symbol);
  return { symbol, asset: symbol, orderbook: m.orderbook, spline: m.spline, assetId: fixture.markets.indexOf(m), baseLotDecimals: m.baseLotDecimals, tickSize: m.tickSizeInQuoteLotsPerBaseLot };
}

export const role = (m) => (m.isSigner ? (m.isWritable ? AccountRole.WRITABLE_SIGNER : AccountRole.READONLY_SIGNER) : m.isWritable ? AccountRole.WRITABLE : AccountRole.READONLY);
const isSignerRole = (r) => r === AccountRole.WRITABLE_SIGNER || r === AccountRole.READONLY_SIGNER;
export const toKit = (ix) =>
  ix.programAddress
    ? ix
    : { programAddress: address(ix.programId.toBase58()), accounts: ix.keys.map((k) => ({ address: address(k.pubkey.toBase58()), role: role(k) })), data: new Uint8Array(ix.data) };
export const fixtureIx = (txName, ixName) => fixture.setupTransactions.find((t) => t.name === txName).instructions.find((i) => i.name === ixName);
export const fromFixture = (ix, swap = {}) => ({
  programAddress: address(ix.programId),
  accounts: ix.accounts.map((a) => ({ address: address(swap[a.pubkey] ?? a.pubkey), role: role(a) })),
  data: new Uint8Array(Buffer.from(ix.dataBase64, "base64")),
});
const COMPUTE = { programAddress: address("ComputeBudget111111111111111111111111111111"), accounts: [], data: Uint8Array.from([2, ...new Uint8Array(new Uint32Array([1_400_000]).buffer)]) };

export async function phoenixWorld() {
  const vm = new LiteSVM();
  for (const b of BINS) vm.addProgramFromFile(address(IDS[b]), `${PHX}/${b}.so`);
  vm.addProgramFromFile(address(P.PROGRAM_ID.toBase58()), SO);
  const signers = new Map();

  /** Sends kit or web3.js instructions; null on success, else the error and all logs. */
  async function send(ixs, feePayer) {
    const fee = typeof feePayer === "string" ? signers.get(feePayer) : feePayer?.address ? feePayer : signers.get(feePayer?.publicKey?.toBase58?.() ?? "payer");
    const kits = [COMPUTE, ...ixs.map(toKit)].map((ix) => ({ ...ix, accounts: ix.accounts.map((a) => (isSignerRole(a.role) && signers.get(a.address) ? { ...a, signer: signers.get(a.address) } : a)) }));
    const msg = appendTransactionMessageInstructions(
      kits,
      setTransactionMessageLifetimeUsingBlockhash({ blockhash: vm.latestBlockhash(), lastValidBlockHeight: 10_000_000n }, setTransactionMessageFeePayerSigner(fee, createTransactionMessage({ version: 0 })))
    );
    const res = vm.sendTransaction(await signTransactionMessageWithSigners(msg));
    vm.expireBlockhash();
    if (res instanceof FailedTransactionMetadata) return `${res.err().toString()} | ${res.meta().logs().join(" | ")}`;
    return null;
  }
  async function must(ixs, what, feePayer) {
    const e = await send(ixs, feePayer);
    if (e) throw new Error(`${what}: ${e}`);
  }
  /** Registers a web3.js Keypair as a signer (and funds it with SOL unless fund = false). */
  async function addSigner(kp, fund = true) {
    const s = await createKeyPairSignerFromBytes(kp.secretKey);
    signers.set(s.address, s);
    if (fund) vm.airdrop(s.address, lamports(10_000_000_000n));
    return kp;
  }

  for (const s of fixture.signers) {
    const k = await createKeyPairSignerFromPrivateKeyBytes(new Uint8Array(createHash("sha256").update(`${fixture.keypairBaseSeed}-${s.seed}`).digest()));
    signers.set(k.address, k);
    signers.set(s.seed, k);
    if (s.initialLamports) vm.airdrop(k.address, lamports(BigInt(s.initialLamports)));
  }
  const payer = signers.get("payer");
  for (const tx of fixture.setupTransactions) {
    const fee = signers.get(tx.signerSeeds.includes("payer") ? "payer" : tx.signerSeeds[0]);
    for (const ix of tx.instructions) await must([fromFixture(ix)], `Phoenix fixture ${tx.name}:${ix.name}`, fee);
  }

  const account = (pk) => {
    const a = vm.getAccount(address(String(pk)));
    return a.exists ? Buffer.from(a.data) : null;
  };
  /** Mints the fixture's USDC (the fixture payer is its mint authority). */
  async function mintUsdc(to, amount) {
    const ix = fixtureIx("seedTaker0Collateral", "mintTaker0FakeUsdc");
    const data = Buffer.from(ix.dataBase64, "base64");
    data.writeBigUInt64LE(BigInt(amount), 1);
    await must([{ programAddress: address(ix.programId), accounts: [ix.accounts[0], { ...ix.accounts[1], pubkey: String(to) }, ix.accounts[2]].map((a) => ({ address: address(a.pubkey), role: role(a) })), data: new Uint8Array(data) }], "mint USDC");
  }
  /** Phoenix's admin activates a trader account (as the fixture does for taker0). */
  const activate = (traderAccount) =>
    fromFixture(fixtureIx("seedTaker0Collateral", "enableTaker0TraderCapabilities"), { [fixture.actors.find((a) => a.name === "taker0").traderAccount]: traderAccount });

  return {
    vm,
    payer,
    signers,
    send,
    must,
    addSigner,
    account,
    mintUsdc,
    activate,
    chain: { getAccount: (a) => account(a), slot: () => Number(vm.getClock().slot) },
    tokenBalance: (pk) => account(pk).readBigUInt64LE(64),
  };
}
