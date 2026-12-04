import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { Keypair, PublicKey, SystemProgram } from "@solana/web3.js";
import { MINT_SIZE, ACCOUNT_SIZE, TOKEN_PROGRAM_ID, createInitializeMint2Instruction, createInitializeAccount3Instruction, createMintToInstruction } from "@solana/spl-token";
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
import { quoteSeries, signedQuote, checkSeries, fairValue } from "../src/pricer/pricer.js";
import * as P from "../src/program/client.js";

const NOW = 1_800_000_000;
const DAY = 86_400;
const put = { kind: "put", strike: 60, cap: 0, expiry: NOW + 7 * DAY };
const call = { kind: "call", strike: 75, cap: 100, expiry: NOW + 7 * DAY };

test("bid < mid < ask; the ask never exceeds what the option can pay", () => {
  for (const s of [put, call]) {
    const q = quoteSeries({ series: s, spot: 69, vol: 0.7, now: NOW });
    assert.ok(q.bid < q.mid && q.mid < q.ask, `${s.kind}: ${q.bid} ${q.mid} ${q.ask}`);
    assert.ok(q.ask <= q.maxPay);
  }
  const deep = quoteSeries({ series: { kind: "call", strike: 40, cap: 45, expiry: NOW + 7 * DAY }, spot: 69, vol: 0.7, now: NOW });
  assert.ok(deep.ask <= 5 + 1e-12, "a deep capped call is worth at most its width");
});

test("deep in the money the spread doesn't collapse to zero", () => {
  const itm = quoteSeries({ series: { kind: "put", strike: 80, cap: 0, expiry: NOW + 7200 }, spot: 69, vol: 0.6, now: NOW });
  assert.ok(itm.ask - itm.bid >= 2 * 0.001 * 69 - 1e-9, `${itm.bid} / ${itm.ask}`);
});

test("the spread widens as the vault fills up", () => {
  const empty = quoteSeries({ series: put, spot: 69, vol: 0.7, now: NOW, book: { utilisation: 0 } });
  const full = quoteSeries({ series: put, spot: 69, vol: 0.7, now: NOW, book: { utilisation: 1 } });
  assert.ok(full.ask - full.bid > empty.ask - empty.bid);
});

test("a vault that is short vol leans its prices up (buyers pay more, writers are paid more)", () => {
  const flat = quoteSeries({ series: put, spot: 69, vol: 0.7, now: NOW, book: { vegaShare: 0 } });
  const short = quoteSeries({ series: put, spot: 69, vol: 0.7, now: NOW, book: { vegaShare: -0.01 } });
  assert.ok(short.ask > flat.ask && short.bid > flat.bid);
});

test("series checks: strike band, cutoff, caps; covering is allowed past the cutoff", () => {
  assert.match(checkSeries({ series: { ...put, strike: 30 }, spot: 69, now: NOW, side: "buy" }), /strike/);
  assert.match(checkSeries({ series: { ...call, cap: 70 }, spot: 69, now: NOW, side: "buy" }), /cap/);
  const late = { ...put, expiry: NOW + 100 };
  assert.match(checkSeries({ series: late, spot: 69, now: NOW, saleCutoffSecs: 300, side: "buy" }), /closed/);
  assert.equal(checkSeries({ series: late, spot: 69, now: NOW, saleCutoffSecs: 300, side: "cover" }), null);
  assert.equal(checkSeries({ series: { ...put, strike: 30 }, spot: 69, now: NOW, side: "sell" }), null, "selling back an existing position is fine");
});

test("signed quote: the vault rounds in its favour and the limit gives 1% slippage", () => {
  const signer = Keypair.generate();
  const vault = PublicKey.unique();
  const trader = PublicKey.unique();
  const key = { asset: "SOL", ...put };
  const buy = signedQuote({ side: "buy", vault, trader, key, qty: 10, spot: 69, vol: 0.7, now: NOW, signerSecret: signer.secretKey, signerPublic: signer.publicKey });
  const sell = signedQuote({ side: "sell", vault, trader, key, qty: 10, spot: 69, vol: 0.7, now: NOW, signerSecret: signer.secretKey, signerPublic: signer.publicKey });
  assert.ok(buy.quote.amount > sell.quote.amount);
  assert.ok(buy.quote.limit > buy.quote.amount && sell.quote.limit < sell.quote.amount);
  assert.equal(buy.quote.validUntil, BigInt(NOW + 30));
  assert.notEqual(buy.quote.nonce, sell.quote.nonce);
  assert.throws(() => signedQuote({ side: "buy", vault, trader, key: { ...key, strike: 20 }, qty: 1, spot: 69, vol: 0.7, now: NOW, signerSecret: signer.secretKey, signerPublic: signer.publicKey }), /strike/);
  close(fairValue({ ...put, days: 7, spot: 69, vol: 0.7 }).value, buy.pricing.mid, 1e-12);
});
const close = (a, b, tol) => assert.ok(Math.abs(a - b) <= tol, `${a} vs ${b}`);

// ---- the program accepts what the pricer signs ----
const SO = new URL("../target/deploy/torque_options.so", import.meta.url).pathname;
const skip = !existsSync(SO) && "build the program first";

test("the program accepts the pricer's signed buy and write quotes", { skip }, async () => {
  const vm = new LiteSVM();
  vm.addProgramFromFile(address(P.PROGRAM_ID.toBase58()), SO);
  const clock = vm.getClock();
  clock.unixTimestamp = BigInt(NOW);
  vm.setClock(clock);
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
    if (res instanceof FailedTransactionMetadata) throw new Error(`${res.err().toString()} | ${res.meta().logs().slice(-4).join(" | ")}`);
  };
  const [admin, quoter, alice, mint] = [Keypair.generate(), Keypair.generate(), Keypair.generate(), Keypair.generate()];
  await reg(admin);
  await reg(alice);
  await reg(mint, false);
  const rent = (n) => Number(vm.minimumBalanceForRentExemption(BigInt(n)));
  await send([SystemProgram.createAccount({ fromPubkey: admin.publicKey, newAccountPubkey: mint.publicKey, lamports: rent(MINT_SIZE), space: MINT_SIZE, programId: TOKEN_PROGRAM_ID }), createInitializeMint2Instruction(mint.publicKey, 6, admin.publicKey, null)], admin);
  const acct = async (owner, m) => {
    const kp = await reg(Keypair.generate(), false);
    await send([SystemProgram.createAccount({ fromPubkey: admin.publicKey, newAccountPubkey: kp.publicKey, lamports: rent(ACCOUNT_SIZE), space: ACCOUNT_SIZE, programId: TOKEN_PROGRAM_ID }), createInitializeAccount3Instruction(kp.publicKey, m, owner)], admin);
    return kp.publicKey;
  };
  const usdcMint = mint.publicKey;
  const vault = P.vaultPda(usdcMint);
  await send([P.initVault({ admin: admin.publicKey, usdcMint, config: { quoteSigner: quoter.publicKey, oracleSigner: admin.publicKey, maxReservedBps: 5000, seriesCap: 20_000_000_000n, saleCutoffSecs: 300, disputeWindowSecs: 120 } }), P.addMarket({ admin: admin.publicKey, vault, asset: "SOL", reserveCap: 30_000_000_000n })], admin);
  const adminUsdc = await acct(admin.publicKey, usdcMint);
  const adminShares = await acct(admin.publicKey, P.shareMintPda(vault));
  const aliceUsdc = await acct(alice.publicKey, usdcMint);
  await send([createMintToInstruction(usdcMint, adminUsdc, admin.publicKey, 50_000_000_000n), createMintToInstruction(usdcMint, aliceUsdc, admin.publicKey, 10_000_000_000n)], admin);
  await send([P.deposit({ user: admin.publicKey, usdcMint, userUsdc: adminUsdc, userShares: adminShares, amount: 50_000_000_000n })], admin);

  const key = { asset: "SOL", ...put };
  const ixFor = (q) => P.ed25519Ix({ publicKey: quoter.publicKey, message: Buffer.from(q.message, "base64"), signature: Buffer.from(q.signature, "base64") });
  const b = signedQuote({ side: "buy", vault, trader: alice.publicKey, key, qty: 10, spot: 69, vol: 0.7, now: NOW, signerSecret: quoter.secretKey, signerPublic: quoter.publicKey });
  await send([ixFor(b), P.buy({ buyer: alice.publicKey, usdcMint, buyerUsdc: aliceUsdc, key: b.key, quote: b.quote })], alice);
  assert.equal(P.decodeSeries(vm.getAccount(address(P.seriesPda(vault, b.key).toBase58())).data).openQty, 10_000_000n);
  const w = signedQuote({ side: "write", vault, trader: alice.publicKey, key, qty: 4, spot: 69, vol: 0.7, now: NOW, signerSecret: quoter.secretKey, signerPublic: quoter.publicKey });
  await send([ixFor(w), P.write({ writer: alice.publicKey, usdcMint, writerUsdc: aliceUsdc, key: w.key, quote: w.quote })], alice);
  assert.equal(P.decodeSeries(vm.getAccount(address(P.seriesPda(vault, w.key).toBase58())).data).writtenQty, 4_000_000n);
});
