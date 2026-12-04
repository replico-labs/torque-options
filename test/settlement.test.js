import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { Keypair, PublicKey, SystemProgram } from "@solana/web3.js";
import { MINT_SIZE, ACCOUNT_SIZE, TOKEN_PROGRAM_ID, createInitializeMint2Instruction, createInitializeAccount3Instruction, createMintToInstruction, getAssociatedTokenAddressSync, createAssociatedTokenAccountIdempotentInstruction } from "@solana/spl-token";
import { LiteSVM, FailedTransactionMetadata } from "litesvm";
import {
  address,
  createKeyPairSignerFromBytes,
  createTransactionMessage,
  setTransactionMessageFeePayerSigner,
  setTransactionMessageLifetimeUsingBlockhash,
  appendTransactionMessageInstructions,
  signTransactionMessageWithSigners,
  AccountRole,
} from "@solana/kit";
import { averagePrice, decide, windowFor, toE6, DEFAULTS } from "../src/settlement/settle.js";
import { settleIxs, claimWrittenIx } from "../src/settlement/tx.js";
import { signedQuote } from "../src/pricer/pricer.js";
import * as P from "../src/program/client.js";

const EXP = 1_800_003_600;
const W = windowFor(EXP);
const every5min = (price = () => 100) => Array.from({ length: 13 }, (_, i) => ({ t: W.start + i * 300, price: price(i) }));
const close = (a, b, tol, m) => assert.ok(Math.abs(a - b) <= tol, `${m}: ${a} vs ${b}`);

test("the window is the hedge keeper's: 30 minutes either side of expiry", () => {
  assert.deepEqual(W, { start: EXP - 1800, end: EXP + 1800 });
});

test("average over the window, ignoring prices outside it", () => {
  const pts = [{ t: W.start - 300, price: 1 }, ...every5min((i) => 100 + i), { t: W.end + 300, price: 1 }];
  const a = averagePrice(pts, W);
  assert.ok(a.ok);
  assert.equal(a.n, 13);
  close(a.price, 106, 1e-9, "mean of 100..112");
});

test("a real trend is kept: a 12% move inside the window is not mistaken for outliers", () => {
  const a = averagePrice(every5min((i) => 100 + 2 * i), W);
  assert.equal(a.dropped, 0);
  close(a.price, 112, 1e-9, "mean of 100..124");
});

test("outliers are dropped; thin or gappy data is refused", () => {
  const spiky = every5min((i) => (i === 6 ? 150 : 100));
  const a = averagePrice(spiky, W);
  assert.equal(a.dropped, 1);
  close(a.price, 100, 1e-9, "spike ignored");
  assert.match(averagePrice(every5min().slice(0, 4), W).reason, /only 4/);
  const gap = every5min().filter((p) => p.t < W.start + 600 || p.t > W.start + 2400);
  assert.match(averagePrice(gap, W).reason, /gap/);
});

test("decide: wait for the window, hold when sources disagree, else settle", () => {
  const s = { expiry: BigInt(EXP), settled: false, openQty: 1_000_000n, writtenQty: 0n };
  assert.equal(decide({ series: s, now: W.end + 10, points: every5min() }).action, "wait", "data needs time to land");
  const now = W.end + DEFAULTS.settleDelaySecs;
  assert.equal(decide({ series: s, now, points: every5min(), reference: 100.5 }).action, "settle");
  const off = decide({ series: s, now, points: every5min(), reference: 103 });
  assert.equal(off.action, "hold");
  assert.match(off.reason, /2\.91% apart/);
  assert.equal(decide({ series: { ...s, settled: true }, now, points: [] }).action, "skip");
  assert.equal(decide({ series: { ...s, openQty: 0n }, now, points: [] }).action, "skip");
});

// ---- on chain ----
const SO = new URL("../target/deploy/torque_options.so", import.meta.url).pathname;
const skip = !existsSync(SO) && "build the program first";

test("settle with the oracle's signature, then the buyer claims and the writer gets the rest of the collateral", { skip }, async () => {
  const vm = new LiteSVM();
  vm.addProgramFromFile(address(P.PROGRAM_ID.toBase58()), SO);
  const setTime = (t) => {
    const c = vm.getClock();
    c.unixTimestamp = BigInt(t);
    vm.setClock(c);
  };
  const T0 = EXP - 7 * 86_400;
  setTime(T0);
  const signers = new Map();
  const reg = async (kp, fund = true) => {
    signers.set(kp.publicKey.toBase58(), await createKeyPairSignerFromBytes(kp.secretKey));
    if (fund) vm.airdrop(address(kp.publicKey.toBase58()), 10_000_000_000n);
    return kp;
  };
  const role = (m) => (m.isSigner ? (m.isWritable ? AccountRole.WRITABLE_SIGNER : AccountRole.READONLY_SIGNER) : m.isWritable ? AccountRole.WRITABLE : AccountRole.READONLY);
  const send = async (ixs, payer) => {
    const kits = ixs.map((ix) => ({
      programAddress: address(ix.programId.toBase58()),
      accounts: ix.keys.map((k) => {
        const a = { address: address(k.pubkey.toBase58()), role: role(k) };
        const s = k.isSigner && signers.get(k.pubkey.toBase58());
        return s ? { ...a, signer: s } : a;
      }),
      data: new Uint8Array(ix.data),
    }));
    const msg = appendTransactionMessageInstructions(kits, setTransactionMessageLifetimeUsingBlockhash({ blockhash: vm.latestBlockhash(), lastValidBlockHeight: 10_000_000n }, setTransactionMessageFeePayerSigner(signers.get(payer.publicKey.toBase58()), createTransactionMessage({ version: 0 }))));
    const res = vm.sendTransaction(await signTransactionMessageWithSigners(msg));
    vm.expireBlockhash();
    return res instanceof FailedTransactionMetadata ? `${res.err().toString()} | ${res.meta().logs().slice(-4).join(" | ")}` : null;
  };
  const ok = async (ixs, payer, what) => assert.equal(await send(ixs, payer), null, what);
  const bal = (pk) => Buffer.from(vm.getAccount(address(pk.toBase58())).data).readBigUInt64LE(64);

  const [admin, quoter, oracle, buyer, writer, mint] = [0, 1, 2, 3, 4, 5].map(() => Keypair.generate());
  for (const k of [admin, oracle, buyer, writer]) await reg(k);
  await reg(mint, false);
  const rent = (n) => Number(vm.minimumBalanceForRentExemption(BigInt(n)));
  await ok([SystemProgram.createAccount({ fromPubkey: admin.publicKey, newAccountPubkey: mint.publicKey, lamports: rent(MINT_SIZE), space: MINT_SIZE, programId: TOKEN_PROGRAM_ID }), createInitializeMint2Instruction(mint.publicKey, 6, admin.publicKey, null)], admin, "mint");
  const usdcMint = mint.publicKey;
  const vault = P.vaultPda(usdcMint);
  await ok([P.initVault({ admin: admin.publicKey, usdcMint, config: { quoteSigner: quoter.publicKey, oracleSigner: oracle.publicKey, maxReservedBps: 5000, seriesCap: 20_000_000_000n, saleCutoffSecs: 300, disputeWindowSecs: 120 } }), P.addMarket({ admin: admin.publicKey, vault, asset: "SOL", reserveCap: 30_000_000_000n })], admin, "vault");
  // Everyone uses associated token accounts (the crank pays writers there).
  const ata = (owner, m = usdcMint) => getAssociatedTokenAddressSync(m, owner, true);
  await ok([admin, buyer, writer].map((o) => createAssociatedTokenAccountIdempotentInstruction(admin.publicKey, ata(o.publicKey), o.publicKey, usdcMint)).concat([createAssociatedTokenAccountIdempotentInstruction(admin.publicKey, ata(admin.publicKey, P.shareMintPda(vault)), admin.publicKey, P.shareMintPda(vault))]), admin, "token accounts");
  await ok([createMintToInstruction(usdcMint, ata(admin.publicKey), admin.publicKey, 50_000_000_000n), createMintToInstruction(usdcMint, ata(buyer.publicKey), admin.publicKey, 1_000_000_000n), createMintToInstruction(usdcMint, ata(writer.publicKey), admin.publicKey, 2_000_000_000n)], admin, "fund");
  await ok([P.deposit({ user: admin.publicKey, usdcMint, userUsdc: ata(admin.publicKey), userShares: ata(admin.publicKey, P.shareMintPda(vault)), amount: 50_000_000_000n })], admin, "LP");

  // A buyer buys 10 puts and a writer writes 5, strike 100.
  const key = { asset: "SOL", kind: "put", strike: 100, cap: 0, expiry: EXP };
  const q = (side, who, qty) => signedQuote({ side, vault, trader: who.publicKey, key, qty, spot: 100, vol: 0.6, now: T0, signerSecret: quoter.secretKey, signerPublic: quoter.publicKey });
  const sig = (x) => P.ed25519Ix({ publicKey: quoter.publicKey, message: Buffer.from(x.message, "base64"), signature: Buffer.from(x.signature, "base64") });
  const b = q("buy", buyer, 10);
  await ok([sig(b), P.buy({ buyer: buyer.publicKey, usdcMint, buyerUsdc: ata(buyer.publicKey), key: b.key, quote: b.quote })], buyer, "buy");
  const w = q("write", writer, 5);
  await ok([sig(w), P.write({ writer: writer.publicKey, usdcMint, writerUsdc: ata(writer.publicKey), key: w.key, quote: w.quote })], writer, "write");
  const seriesAddr = P.seriesPda(vault, b.key);
  const series = () => P.decodeSeries(vm.getAccount(address(seriesAddr.toBase58())).data);

  // The window has closed; the average came out at 92.5: each put pays 7.5.
  setTime(W.end + 200);
  const price = toE6(92.5);
  const bad = Keypair.generate();
  const forged = settleIxs({ usdcMint, series: series(), priceE6: price, window: W, oracleSecret: bad.secretKey, oraclePublic: bad.publicKey, caller: buyer.publicKey });
  assert.match(await send(forged, buyer), /WrongSigner|0x1773/, "only the oracle key settles");
  const early = settleIxs({ usdcMint, series: series(), priceE6: price, window: { start: W.start, end: W.end + 1000 }, oracleSecret: oracle.secretKey, oraclePublic: oracle.publicKey, caller: oracle.publicKey });
  assert.match(await send(early, oracle), /BadWindow/, "the window must have closed");
  await ok(settleIxs({ usdcMint, series: series(), priceE6: price, window: W, oracleSecret: oracle.secretKey, oraclePublic: oracle.publicKey, caller: oracle.publicKey }), oracle, "settle");
  assert.equal(series().settled, true);
  assert.equal(series().settlePrice, price);

  // Claims wait for the dispute window.
  const claim = P.claim({ owner: buyer.publicKey, usdcMint, ownerUsdc: ata(buyer.publicKey), key: b.key });
  assert.match(await send([claim], buyer), /DisputeWindow/);
  setTime(W.end + 200 + 121);
  const before = bal(ata(buyer.publicKey));
  await ok([claim], buyer, "buyer claims");
  assert.equal(bal(ata(buyer.publicKey)) - before, 75_000_000n, "10 x 7.5 USDC");

  // The crank (the oracle key here) returns the writer's collateral less what they owe: 5 x (100 - 7.5).
  const wBefore = bal(ata(writer.publicKey));
  await ok([claimWrittenIx({ usdcMint, series: series(), writer: writer.publicKey, caller: oracle.publicKey })], oracle, "claim_written crank");
  assert.equal(bal(ata(writer.publicKey)) - wBefore, 462_500_000n, "500 collateral - 37.5 owed");
  assert.equal(P.decodeVault(vm.getAccount(address(vault.toBase58())).data).totalReserved, 0n, "nothing reserved any more");
});
