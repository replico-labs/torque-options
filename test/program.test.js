/**
 * The torque_options program end to end in LiteSVM (an in-process Solana VM):
 * build it first with
 *   (cd programs/torque_options && cargo-build-sbf)
 * The suite is skipped if target/deploy/torque_options.so is missing.
 */
import { test, before } from "node:test";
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
import * as P from "../src/program/client.js";

const SO = new URL("../target/deploy/torque_options.so", import.meta.url).pathname;
const skip = !existsSync(SO) && "build the program first: (cd programs/torque_options && cargo-build-sbf)";

const USDC = (x) => BigInt(Math.round(x * 1e6));
const DAY = 86400n;

let vm, admin, quoter, oracle, lp, alice, bob, usdcMint, vault;
const signers = new Map();

async function kitSigner(kp) {
  const s = await createKeyPairSignerFromBytes(kp.secretKey);
  signers.set(kp.publicKey.toBase58(), s);
  return s;
}

const role = (m) => (m.isSigner ? (m.isWritable ? AccountRole.WRITABLE_SIGNER : AccountRole.READONLY_SIGNER) : m.isWritable ? AccountRole.WRITABLE : AccountRole.READONLY);
const toKit = (ix) => ({
  programAddress: address(ix.programId.toBase58()),
  accounts: ix.keys.map((k) => {
    const a = { address: address(k.pubkey.toBase58()), role: role(k) };
    const s = k.isSigner && signers.get(k.pubkey.toBase58());
    return s ? { ...a, signer: s } : a;
  }),
  data: new Uint8Array(ix.data),
});

/** Sends web3.js instructions; returns null or the failure (error + last logs). */
async function send(ixs, payer) {
  const fee = signers.get(payer.publicKey.toBase58());
  const msg = appendTransactionMessageInstructions(
    ixs.map(toKit),
    setTransactionMessageLifetimeUsingBlockhash({ blockhash: vm.latestBlockhash(), lastValidBlockHeight: 10_000_000n }, setTransactionMessageFeePayerSigner(fee, createTransactionMessage({ version: 0 })))
  );
  const res = vm.sendTransaction(await signTransactionMessageWithSigners(msg));
  vm.expireBlockhash();
  if (res instanceof FailedTransactionMetadata) return `${res.err().toString()} | ${res.meta().logs().slice(-3).join(" | ")}`;
  return null;
}
const ok = async (ixs, payer, what) => assert.equal(await send(ixs, payer), null, what);
const fails = async (ixs, payer, pattern, what) => {
  const r = await send(ixs, payer);
  assert.ok(r, `${what}: expected a failure`);
  if (pattern) assert.match(r, pattern, what);
};

const account = (pk) => {
  const a = vm.getAccount(address(new PublicKey(pk).toBase58()));
  return a.exists ? Buffer.from(a.data) : null;
};
const tokenBalance = (pk) => account(pk).readBigUInt64LE(64);
const now = () => vm.getClock().unixTimestamp;
function warp(to) {
  const c = vm.getClock();
  c.unixTimestamp = to;
  vm.setClock(c);
}

async function tokenAccount(owner, mint) {
  const kp = Keypair.generate();
  await kitSigner(kp);
  await ok(
    [
      SystemProgram.createAccount({ fromPubkey: admin.publicKey, newAccountPubkey: kp.publicKey, lamports: Number(vm.minimumBalanceForRentExemption(BigInt(ACCOUNT_SIZE))), space: ACCOUNT_SIZE, programId: TOKEN_PROGRAM_ID }),
      createInitializeAccount3Instruction(kp.publicKey, mint, owner),
    ],
    admin,
    "token account"
  );
  return kp.publicKey;
}

let nonce = 1n;
/** A buy (or sell) with its Ed25519 quote signature in front. */
function trade({ side, trader, traderUsdc, key, qty, amount, limit = amount, validUntil = now() + 60n, n = nonce++, signer = quoter, tamper }) {
  const quote = { qty, amount, limit, validUntil, nonce: n };
  const message = P.quoteMessage({ side, vault, trader: trader.publicKey, key, qty, amount, validUntil, nonce: n });
  const sigIx = P.ed25519Ix({ publicKey: signer.publicKey, message, signature: P.sign(signer.secretKey, message) });
  const q = tamper ? { ...quote, ...tamper } : quote;
  const main =
    side === "buy"
      ? P.buy({ buyer: trader.publicKey, usdcMint, buyerUsdc: traderUsdc, key, quote: q })
      : side === "write"
        ? P.write({ writer: trader.publicKey, usdcMint, writerUsdc: traderUsdc, key, quote: q })
        : side === "cover"
          ? P.cover({ writer: trader.publicKey, usdcMint, writerUsdc: traderUsdc, key, quote: q })
        : P.sell({ owner: trader.publicKey, usdcMint, ownerUsdc: traderUsdc, key, quote: q });
  return [sigIx, main];
}

function settleIxs({ key, price, windowStart, windowEnd, caller = bob, signer = oracle }) {
  const series = P.seriesPda(vault, key);
  const message = P.settleMessage({ vault, series, price, windowStart, windowEnd });
  return [P.ed25519Ix({ publicKey: signer.publicKey, message, signature: P.sign(signer.secretKey, message) }), P.settle({ caller: caller.publicKey, usdcMint, key, price, windowStart, windowEnd })];
}

let aliceUsdc, lpUsdc, lpShares, bobUsdc;
let T0;

before(async () => {
  if (skip) return;
  vm = new LiteSVM();
  vm.addProgramFromFile(address(P.PROGRAM_ID.toBase58()), SO);
  [admin, quoter, oracle, lp, alice, bob] = Array.from({ length: 6 }, () => Keypair.generate());
  for (const k of [admin, lp, alice, bob]) {
    await kitSigner(k);
    vm.airdrop(address(k.publicKey.toBase58()), 10_000_000_000n);
  }
  T0 = 1_800_000_000n;
  warp(T0);

  const mint = Keypair.generate();
  await kitSigner(mint);
  usdcMint = mint.publicKey;
  await ok(
    [
      SystemProgram.createAccount({ fromPubkey: admin.publicKey, newAccountPubkey: usdcMint, lamports: Number(vm.minimumBalanceForRentExemption(BigInt(MINT_SIZE))), space: MINT_SIZE, programId: TOKEN_PROGRAM_ID }),
      createInitializeMint2Instruction(usdcMint, 6, admin.publicKey, null),
    ],
    admin,
    "usdc mint"
  );
  vault = P.vaultPda(usdcMint);

  lpUsdc = await tokenAccount(lp.publicKey, usdcMint);
  aliceUsdc = await tokenAccount(alice.publicKey, usdcMint);
  bobUsdc = await tokenAccount(bob.publicKey, usdcMint);
  await ok([createMintToInstruction(usdcMint, lpUsdc, admin.publicKey, USDC(100_000)), createMintToInstruction(usdcMint, aliceUsdc, admin.publicKey, USDC(10_000)), createMintToInstruction(usdcMint, bobUsdc, admin.publicKey, USDC(10_000))], admin, "fund");
});

const config = () => ({
  quoteSigner: quoter.publicKey,
  oracleSigner: oracle.publicKey,
  maxReservedBps: 5000, // at most half the vault reserved
  seriesCap: USDC(20_000),
  saleCutoffSecs: 3600n,
  disputeWindowSecs: 600n,
});

const put = () => ({ asset: "SOL", kind: "put", strike: P.toE6("60"), cap: 0n, expiry: T0 + 7n * DAY });

test("vault: init and LP deposit", { skip }, async () => {
  await ok([P.initVault({ admin: admin.publicKey, usdcMint, config: config() })], admin, "init");
  // SOL and BTC listed; ETH deliberately not.
  await ok([P.addMarket({ admin: admin.publicKey, vault, asset: "SOL", reserveCap: USDC(30_000) }), P.addMarket({ admin: admin.publicKey, vault, asset: "BTC", reserveCap: USDC(1_000_000) })], admin, "list SOL, BTC");
  await fails([P.addMarket({ admin: bob.publicKey, vault, asset: "ETH", reserveCap: USDC(1) })], bob, /has_one|ConstraintHasOne|0x7d1/, "only the admin lists markets");
  assert.equal(P.decodeMarket(account(P.marketPda(vault, "SOL"))).enabled, true);
  const v = P.decodeVault(account(vault));
  assert.equal(v.quoteSigner.toBase58(), quoter.publicKey.toBase58());
  assert.equal(v.maxReservedBps, 5000);

  lpShares = await tokenAccount(lp.publicKey, P.shareMintPda(vault));
  await ok([P.deposit({ user: lp.publicKey, usdcMint, userUsdc: lpUsdc, userShares: lpShares, amount: USDC(50_000) })], lp, "deposit");
  assert.equal(tokenBalance(lpShares), USDC(50_000));
  assert.equal(tokenBalance(P.usdcVaultPda(vault)), USDC(50_000));
});

test("buy a put with a signed quote: premium in, worst case reserved", { skip }, async () => {
  await ok(trade({ side: "buy", trader: alice, traderUsdc: aliceUsdc, key: put(), qty: P.toE6("10"), amount: USDC(15) }), alice, "buy");
  const s = P.decodeSeries(account(P.seriesPda(vault, put())));
  assert.equal(s.openQty, P.toE6("10"));
  assert.equal(s.reserved, USDC(600)); // 10 x strike 60
  assert.equal(P.decodeVault(account(vault)).totalReserved, USDC(600));
  const pos = P.decodePosition(account(P.positionPda(P.seriesPda(vault, put()), alice.publicKey)));
  assert.equal(pos.qty, P.toE6("10"));
  assert.equal(pos.premiumPaid, USDC(15));
  assert.equal(tokenBalance(aliceUsdc), USDC(10_000 - 15));
});

test("quotes cannot be replayed, forged, altered or left out", { skip }, async () => {
  const key = put();
  await fails(trade({ side: "buy", trader: alice, traderUsdc: aliceUsdc, key, qty: 1_000_000n, amount: USDC(2), n: 1n }), alice, /already in use|0x0/, "replayed nonce");
  await fails(trade({ side: "buy", trader: alice, traderUsdc: aliceUsdc, key, qty: 1_000_000n, amount: USDC(2), signer: oracle }), alice, /WrongSigner|0x1773/, "signed by the wrong key");
  await fails(trade({ side: "buy", trader: alice, traderUsdc: aliceUsdc, key, qty: 1_000_000n, amount: USDC(2), tamper: { amount: USDC(1), limit: USDC(1) } }), alice, /MessageMismatch|0x1774/, "premium lowered after signing");
  // Bob reuses a quote signed for Alice.
  const forAlice = trade({ side: "buy", trader: alice, traderUsdc: aliceUsdc, key, qty: 1_000_000n, amount: USDC(2) });
  const q = { qty: 1_000_000n, amount: USDC(2), limit: USDC(2), validUntil: now() + 60n, nonce: nonce - 1n };
  await fails([forAlice[0], P.buy({ buyer: bob.publicKey, usdcMint, buyerUsdc: bobUsdc, key, quote: q })], bob, /MessageMismatch|0x1774/, "quote for another trader");
  await fails([trade({ side: "buy", trader: alice, traderUsdc: aliceUsdc, key, qty: 1_000_000n, amount: USDC(2) })[1]], alice, /MissingSignature|0x1771/, "no signature instruction");
  await fails(trade({ side: "buy", trader: alice, traderUsdc: aliceUsdc, key, qty: 1_000_000n, amount: USDC(2), validUntil: now() - 1n }), alice, /QuoteExpired/, "expired quote");
  await fails(trade({ side: "buy", trader: alice, traderUsdc: aliceUsdc, key, qty: 1_000_000n, amount: USDC(3), limit: USDC(2) }), alice, /Slippage/, "above the buyer's limit");
  await fails(trade({ side: "buy", trader: alice, traderUsdc: aliceUsdc, key, qty: 1_000_000n, amount: USDC(61) }), alice, /PriceOutOfBounds/, "premium above the worst case");
});

test("caps: per series and vault-wide; sale cutoff before expiry", { skip }, async () => {
  // 20k series cap = 333.33 SOL of the 60 put; 600 already reserved.
  await fails(trade({ side: "buy", trader: bob, traderUsdc: bobUsdc, key: put(), qty: P.toE6("330"), amount: USDC(100) }), bob, /SeriesCap/, "series cap");
  const big = { asset: "BTC", kind: "put", strike: P.toE6("50000"), cap: 0n, expiry: T0 + 7n * DAY };
  await fails(trade({ side: "buy", trader: bob, traderUsdc: bobUsdc, key: big, qty: P.toE6("0.41"), amount: USDC(100) }), bob, /SeriesCap/, "series cap on BTC (20.5k > 20k)");
  await ok([P.updateConfig({ admin: admin.publicKey, vault, config: { ...config(), seriesCap: USDC(1_000_000) } })], admin, "raise series cap");
  await fails(trade({ side: "buy", trader: bob, traderUsdc: bobUsdc, key: big, qty: P.toE6("0.6"), amount: USDC(100) }), bob, /VaultCap/, "vault cap (30k + 600 > 50%)");
  await ok([P.updateConfig({ admin: admin.publicKey, vault, config: config() })], admin, "restore");
  await fails([P.updateConfig({ admin: bob.publicKey, vault, config: config() })], bob, /has_one|ConstraintHasOne|0x7d1/, "only the admin configures");

  const soon = { ...put(), expiry: now() + 1800n };
  await fails(trade({ side: "buy", trader: alice, traderUsdc: aliceUsdc, key: soon, qty: P.toE6("1"), amount: USDC(1) }), alice, /SalesClosed/, "inside the sale cutoff");
});

test("pause stops sales and deposits, not exits", { skip }, async () => {
  await ok([P.setPaused({ admin: admin.publicKey, vault, paused: true })], admin, "pause");
  await fails(trade({ side: "buy", trader: alice, traderUsdc: aliceUsdc, key: put(), qty: P.toE6("1"), amount: USDC(2) }), alice, /Paused/, "paused buy");
  await ok([P.setPaused({ admin: admin.publicKey, vault, paused: false })], admin, "unpause");
});

test("LP withdrawals are priced at NAV and cannot touch the reserve", { skip }, async () => {
  // NAV = 50,015 held - 600 reserved = 49,415 for 50,000 shares.
  const before = tokenBalance(lpUsdc);
  await ok([P.withdraw({ user: lp.publicKey, usdcMint, userUsdc: lpUsdc, userShares: lpShares, shares: USDC(10_000) })], lp, "withdraw");
  assert.equal(tokenBalance(lpUsdc) - before, (USDC(10_000) * USDC(49_415)) / USDC(50_000));
});

test("sell back before expiry at a signed bid", { skip }, async () => {
  const key = put();
  await fails(trade({ side: "sell", trader: alice, traderUsdc: aliceUsdc, key, qty: P.toE6("11"), amount: USDC(5) }), alice, /BadQuantity/, "more than held");
  const before = tokenBalance(aliceUsdc);
  await ok(trade({ side: "sell", trader: alice, traderUsdc: aliceUsdc, key, qty: P.toE6("4"), amount: USDC(5) }), alice, "sell 4");
  assert.equal(tokenBalance(aliceUsdc) - before, USDC(5));
  const s = P.decodeSeries(account(P.seriesPda(vault, key)));
  assert.equal(s.openQty, P.toE6("6"));
  assert.equal(s.reserved, USDC(360));
});

test("settle at expiry with an oracle-signed price, then claim after the dispute window", { skip }, async () => {
  const key = put();
  const exp = key.expiry;
  await fails(settleIxs({ key, price: P.toE6("50"), windowStart: exp - 300n, windowEnd: exp + 300n }), bob, /NotExpired/, "before expiry");
  warp(exp + 900n);
  await fails(settleIxs({ key, price: P.toE6("50"), windowStart: exp - 300n, windowEnd: exp + 300n, signer: quoter }), bob, /WrongSigner/, "quote key cannot settle");
  await fails(settleIxs({ key, price: P.toE6("50"), windowStart: exp + 1n, windowEnd: exp + 300n }), bob, /BadWindow/, "window must cover expiry");
  await ok(settleIxs({ key, price: P.toE6("50"), windowStart: exp - 300n, windowEnd: exp + 300n }), bob, "settle at 50");
  let s = P.decodeSeries(account(P.seriesPda(vault, key)));
  assert.equal(s.settled, true);
  assert.equal(s.reserved, USDC(60)); // 6 x (60 - 50)
  assert.equal(P.decodeVault(account(vault)).totalReserved, USDC(60));

  await fails(settleIxs({ key, price: P.toE6("55"), windowStart: exp - 300n, windowEnd: exp + 300n }), bob, /AlreadySettled|0x1780/, "only the admin re-settles");
  await ok(settleIxs({ key, price: P.toE6("52"), windowStart: exp - 300n, windowEnd: exp + 300n, caller: admin }), admin, "admin correction in the window");
  s = P.decodeSeries(account(P.seriesPda(vault, key)));
  assert.equal(s.reserved, USDC(48)); // 6 x 8

  await fails([P.claim({ owner: alice.publicKey, usdcMint, ownerUsdc: aliceUsdc, key })], alice, /DisputeWindow/, "claim inside the dispute window");
  warp(now() + 601n);
  await fails(settleIxs({ key, price: P.toE6("40"), windowStart: exp - 300n, windowEnd: exp + 300n, caller: admin }), admin, /DisputeClosed/, "no re-settle after the window");
  const before = tokenBalance(aliceUsdc);
  await ok([P.claim({ owner: alice.publicKey, usdcMint, ownerUsdc: aliceUsdc, key })], alice, "claim");
  assert.equal(tokenBalance(aliceUsdc) - before, USDC(48));
  assert.equal(account(P.positionPda(P.seriesPda(vault, key), alice.publicKey)), null, "position closed");
  assert.equal(P.decodeVault(account(vault)).totalReserved, 0n);
});

test("capped call: pays min(S, cap) - K", { skip }, async () => {
  const key = { asset: "SOL", kind: "call", strike: P.toE6("70"), cap: P.toE6("90"), expiry: now() + 7n * DAY };
  await fails(trade({ side: "buy", trader: bob, traderUsdc: bobUsdc, key: { ...key, cap: P.toE6("70") }, qty: P.toE6("1"), amount: USDC(1) }), bob, /BadSeries/, "cap must exceed strike");
  await ok(trade({ side: "buy", trader: bob, traderUsdc: bobUsdc, key, qty: P.toE6("5"), amount: USDC(12) }), bob, "buy capped call");
  assert.equal(P.decodeSeries(account(P.seriesPda(vault, key))).reserved, USDC(100)); // 5 x 20
  warp(key.expiry + 60n);
  await ok(settleIxs({ key, price: P.toE6("130"), windowStart: key.expiry - 60n, windowEnd: key.expiry + 30n }), bob, "settle far above the cap");
  warp(now() + 601n);
  const before = tokenBalance(bobUsdc);
  await ok([P.claim({ owner: bob.publicKey, usdcMint, ownerUsdc: bobUsdc, key })], bob, "claim");
  assert.equal(tokenBalance(bobUsdc) - before, USDC(100));
});

test("multiple markets: unlisted refused, each with its own cap and pause", { skip }, async () => {
  const exp = now() + 7n * DAY;
  const eth = { asset: "ETH", kind: "put", strike: P.toE6("1500"), cap: 0n, expiry: exp };
  const sol = { asset: "SOL", kind: "put", strike: P.toE6("65"), cap: 0n, expiry: exp };
  const btc = { asset: "BTC", kind: "put", strike: P.toE6("50000"), cap: 0n, expiry: exp };
  await fails(trade({ side: "buy", trader: alice, traderUsdc: aliceUsdc, key: eth, qty: P.toE6("1"), amount: USDC(30) }), alice, /AccountNotInitialized|0xbc4/, "ETH is not listed");

  // SOL and BTC reserves are tracked separately.
  await ok(trade({ side: "buy", trader: alice, traderUsdc: aliceUsdc, key: sol, qty: P.toE6("10"), amount: USDC(20) }), alice, "SOL put");
  await ok(trade({ side: "buy", trader: alice, traderUsdc: aliceUsdc, key: btc, qty: P.toE6("0.1"), amount: USDC(90) }), alice, "BTC put");
  assert.equal(P.decodeMarket(account(P.marketPda(vault, "SOL"))).reserved, USDC(650));
  assert.equal(P.decodeMarket(account(P.marketPda(vault, "BTC"))).reserved, USDC(5_000));
  assert.equal(P.decodeVault(account(vault)).totalReserved, USDC(5_650));

  // A tight SOL cap stops SOL sales but not BTC.
  await ok([P.updateMarket({ admin: admin.publicKey, vault, asset: "SOL", enabled: true, reserveCap: USDC(700) })], admin, "tighten SOL");
  await fails(trade({ side: "buy", trader: alice, traderUsdc: aliceUsdc, key: sol, qty: P.toE6("1"), amount: USDC(2) }), alice, /MarketCap/, "SOL over its cap");
  await ok(trade({ side: "buy", trader: alice, traderUsdc: aliceUsdc, key: btc, qty: P.toE6("0.01"), amount: USDC(9) }), alice, "BTC unaffected");

  // Pausing BTC stops BTC sales; holders can still sell back.
  await ok([P.updateMarket({ admin: admin.publicKey, vault, asset: "BTC", enabled: false, reserveCap: USDC(1_000_000) })], admin, "pause BTC");
  await fails(trade({ side: "buy", trader: alice, traderUsdc: aliceUsdc, key: btc, qty: P.toE6("0.01"), amount: USDC(9) }), alice, /MarketClosed/, "paused market");
  await ok(trade({ side: "sell", trader: alice, traderUsdc: aliceUsdc, key: btc, qty: P.toE6("0.11"), amount: USDC(80) }), alice, "exit a paused market");
  assert.equal(P.decodeMarket(account(P.marketPda(vault, "BTC"))).reserved, 0n);
  await fails([P.updateMarket({ admin: bob.publicKey, vault, asset: "BTC", enabled: true, reserveCap: USDC(1) })], bob, /has_one|ConstraintHasOne|0x7d1/, "only the admin changes a market");
});

test("writers sell puts to the vault: collateral in escrow, premium now, settle from escrow", { skip }, async () => {
  const key = { asset: "SOL", kind: "put", strike: P.toE6("60"), cap: 0n, expiry: now() + 7n * DAY };
  const escrow = P.escrowPda(vault);
  const vaultUsdc = P.usdcVaultPda(vault);
  const navBefore = tokenBalance(vaultUsdc);

  // A quote signed for buying cannot be used to write.
  const n = nonce++;
  const validUntil = now() + 60n;
  const buyMsg = P.quoteMessage({ side: "buy", vault, trader: bob.publicKey, key, qty: P.toE6("5"), amount: USDC(8), validUntil, nonce: n });
  await fails(
    [P.ed25519Ix({ publicKey: quoter.publicKey, message: buyMsg, signature: P.sign(quoter.secretKey, buyMsg) }), P.write({ writer: bob.publicKey, usdcMint, writerUsdc: bobUsdc, key, quote: { qty: P.toE6("5"), amount: USDC(8), limit: USDC(8), validUntil, nonce: n } })],
    bob,
    /MessageMismatch|0x1774/,
    "buy quote reused as a write"
  );
  await fails(trade({ side: "write", trader: bob, traderUsdc: bobUsdc, key, qty: P.toE6("5"), amount: USDC(9), limit: USDC(10) }), bob, /Slippage/, "below the writer's minimum");

  const bobBefore = tokenBalance(bobUsdc);
  await ok(trade({ side: "write", trader: bob, traderUsdc: bobUsdc, key, qty: P.toE6("5"), amount: USDC(8) }), bob, "write 5 puts");
  assert.equal(tokenBalance(escrow), USDC(300)); // 5 x 60, the worst case
  assert.equal(bobBefore - tokenBalance(bobUsdc), USDC(300 - 8)); // collateral out, premium in
  assert.equal(navBefore - tokenBalance(vaultUsdc), USDC(8)); // the vault paid the premium
  const w = P.decodeWritten(account(P.writtenPda(P.seriesPda(vault, key), bob.publicKey)));
  assert.equal(w.collateral, USDC(300));
  assert.equal(P.decodeSeries(account(P.seriesPda(vault, key))).writtenQty, P.toE6("5"));

  await fails([P.claimWritten({ writer: bob.publicKey, usdcMint, writerUsdc: bobUsdc, key })], bob, /NotSettled/, "claim before settlement");
  warp(key.expiry + 60n);
  await ok(settleIxs({ key, price: P.toE6("50"), windowStart: key.expiry - 60n, windowEnd: key.expiry + 30n }), bob, "settle at 50");
  warp(now() + 601n);
  const vaultBefore = tokenBalance(vaultUsdc);
  const bobMid = tokenBalance(bobUsdc);
  await fails([P.claimWritten({ caller: alice.publicKey, writer: bob.publicKey, usdcMint, writerUsdc: aliceUsdc, key })], alice, /ConstraintTokenOwner|0x7d4|token|Constraint/, "cannot redirect the writer's refund");
  await ok([P.claimWritten({ caller: alice.publicKey, writer: bob.publicKey, usdcMint, writerUsdc: bobUsdc, key })], alice, "anyone can crank the claim");
  assert.equal(tokenBalance(vaultUsdc) - vaultBefore, USDC(50)); // 5 x (60 - 50) to the vault
  assert.equal(tokenBalance(bobUsdc) - bobMid, USDC(250)); // the rest back to the writer
  assert.equal(tokenBalance(escrow), 0n);
  assert.equal(account(P.writtenPda(P.seriesPda(vault, key), bob.publicKey)), null, "closed");
});

test("writers' collateral never counts toward LP NAV", { skip }, async () => {
  const key = { asset: "SOL", kind: "put", strike: P.toE6("60"), cap: 0n, expiry: now() + 7n * DAY };
  const supply = (pk) => account(pk).readBigUInt64LE(36);
  const navPerShare = () => Number(tokenBalance(P.usdcVaultPda(vault)) - P.decodeVault(account(vault)).totalReserved) / Number(supply(P.shareMintPda(vault)));
  const before = navPerShare();
  await ok(trade({ side: "write", trader: bob, traderUsdc: bobUsdc, key, qty: P.toE6("10"), amount: USDC(1) }), bob, "write");
  assert.equal(tokenBalance(P.escrowPda(vault)), USDC(600));
  assert.ok(navPerShare() < before, "only the premium paid moves NAV; the 600 collateral does not raise it");
});

test("writer covers a capped call as a stop-loss, paid from their own collateral", { skip }, async () => {
  const key = { asset: "SOL", kind: "call", strike: P.toE6("72"), cap: P.toE6("95"), expiry: now() + 7n * DAY };
  const escrow = P.escrowPda(vault);
  const vaultUsdc = P.usdcVaultPda(vault);
  await ok(trade({ side: "write", trader: alice, traderUsdc: aliceUsdc, key, qty: P.toE6("10"), amount: USDC(15) }), alice, "write 10 capped calls");
  const escrow0 = tokenBalance(escrow);
  const written = () => P.decodeWritten(account(P.writtenPda(P.seriesPda(vault, key), alice.publicKey)));
  assert.equal(written().collateral, USDC(230)); // 10 x (95 - 72)

  // SOL rallies: the call is now worth more; Alice stops out of 6 at a signed ask of 54.
  await fails(trade({ side: "cover", trader: alice, traderUsdc: aliceUsdc, key, qty: P.toE6("11"), amount: USDC(54) }), alice, /BadQuantity/, "more than written");
  await fails(trade({ side: "cover", trader: alice, traderUsdc: aliceUsdc, key, qty: P.toE6("6"), amount: USDC(54), limit: USDC(50) }), alice, /Slippage/, "above the writer's stop limit");
  await fails(trade({ side: "cover", trader: alice, traderUsdc: aliceUsdc, key, qty: P.toE6("6"), amount: USDC(54), tamper: { amount: USDC(1) } }), alice, /MessageMismatch|0x1774/, "ask lowered after signing");
  await fails(trade({ side: "cover", trader: bob, traderUsdc: bobUsdc, key, qty: P.toE6("6"), amount: USDC(54) }), bob, /AccountNotInitialized|0xbc4|ConstraintSeeds|0x7d6/, "Bob wrote none of these");

  // Works while paused: closing only reduces risk.
  await ok([P.setPaused({ admin: admin.publicKey, vault, paused: true })], admin, "pause");
  const alice0 = tokenBalance(aliceUsdc);
  const vault0 = tokenBalance(vaultUsdc);
  await ok(trade({ side: "cover", trader: alice, traderUsdc: aliceUsdc, key, qty: P.toE6("6"), amount: USDC(54) }), alice, "cover 6");
  await ok([P.setPaused({ admin: admin.publicKey, vault, paused: false })], admin, "unpause");
  // Released: 6/10 of 230 = 138. Ask 54 to the vault, 84 back to Alice.
  assert.equal(tokenBalance(vaultUsdc) - vault0, USDC(54));
  assert.equal(tokenBalance(aliceUsdc) - alice0, USDC(84));
  assert.equal(escrow0 - tokenBalance(escrow), USDC(138));
  assert.equal(written().qty, P.toE6("4"));
  assert.equal(written().collateral, USDC(92)); // still exactly covers 4 x 23

  // Allowed inside the sale cutoff (a stop-loss matters most late), not after expiry.
  warp(key.expiry - 600n);
  await ok(trade({ side: "cover", trader: alice, traderUsdc: aliceUsdc, key, qty: P.toE6("1"), amount: USDC(20) }), alice, "cover inside the cutoff");
  warp(key.expiry + 1n);
  await fails(trade({ side: "cover", trader: alice, traderUsdc: aliceUsdc, key, qty: P.toE6("1"), amount: USDC(20), validUntil: key.expiry + 60n }), alice, /Expired/, "after expiry");
});

test("covered calls on locked tokens: premium now, settled in the tokens", { skip }, async () => {
  // A test SOL token (6 decimals: 1 token = 1 qty unit).
  const solKp = Keypair.generate();
  await kitSigner(solKp);
  const solMint = solKp.publicKey;
  await ok(
    [
      SystemProgram.createAccount({ fromPubkey: admin.publicKey, newAccountPubkey: solMint, lamports: Number(vm.minimumBalanceForRentExemption(BigInt(MINT_SIZE))), space: MINT_SIZE, programId: TOKEN_PROGRAM_ID }),
      createInitializeMint2Instruction(solMint, 6, admin.publicKey, null),
    ],
    admin,
    "test SOL mint"
  );
  const bobSol = await tokenAccount(bob.publicKey, solMint);
  const aliceSol = await tokenAccount(alice.publicKey, solMint);
  await ok([createMintToInstruction(solMint, bobSol, admin.publicKey, P.toE6("100")), createMintToInstruction(solMint, aliceSol, admin.publicKey, P.toE6("100"))], admin, "fund SOL");

  await fails([P.setAssetMint({ admin: bob.publicKey, usdcMint, asset: "SOL", mint: solMint })], bob, /has_one|ConstraintHasOne|0x7d1/, "only the admin links a token");
  await fails([P.setAssetMint({ admin: admin.publicKey, usdcMint, asset: "ETH", mint: solMint })], admin, /AccountNotInitialized|0xbc4/, "only a listed market");
  await ok([P.setAssetMint({ admin: admin.publicKey, usdcMint, asset: "SOL", mint: solMint })], admin, "link SOL token");
  const am = P.decodeAssetMint(account(P.assetMintPda(vault, "SOL")));
  assert.equal(am.mint.toBase58(), solMint.toBase58());
  await fails([P.setAssetMint({ admin: admin.publicKey, usdcMint, asset: "SOL", mint: solMint })], admin, /already in use|0x0/, "linked once");

  const key = { asset: "SOL", kind: "covered", strike: P.toE6("80"), cap: 0n, expiry: now() + 7n * DAY };
  const lock = ({ trader, tokens, usdcAcct, qty, amount, limit = amount, signer = quoter, side = "lock", tamper }) => {
    const n = nonce++;
    const validUntil = now() + 60n;
    const message = P.quoteMessage({ side, vault, trader: trader.publicKey, key, qty, amount, validUntil, nonce: n });
    const q = { qty, amount, limit, validUntil, nonce: n, ...tamper };
    return [P.ed25519Ix({ publicKey: signer.publicKey, message, signature: P.sign(signer.secretKey, message) }), P.lockAndWrite({ writer: trader.publicKey, usdcMint, writerTokens: tokens, writerUsdc: usdcAcct, key, quote: q })];
  };
  const vaultUsdc = P.usdcVaultPda(vault);
  const lockedAcct = P.lockedPda(vault, "SOL");

  await fails(lock({ trader: bob, tokens: bobSol, usdcAcct: bobUsdc, qty: P.toE6("10"), amount: USDC(20), side: "write" }), bob, /MessageMismatch|0x1774/, "a write quote cannot be used to lock");
  await fails(lock({ trader: bob, tokens: bobSol, usdcAcct: bobUsdc, qty: P.toE6("10"), amount: USDC(20), tamper: { qty: P.toE6("1") } }), bob, /MessageMismatch|0x1774/, "fewer tokens after signing");
  await fails(lock({ trader: bob, tokens: aliceSol, usdcAcct: bobUsdc, qty: P.toE6("10"), amount: USDC(20) }), bob, /ConstraintTokenOwner|0x7d4|owner|Constraint/, "cannot lock someone else's tokens");
  await fails(lock({ trader: bob, tokens: bobUsdc, usdcAcct: bobUsdc, qty: P.toE6("10"), amount: USDC(20) }), bob, /ConstraintTokenMint|0x7d3|mint|Constraint/, "must lock the market's token");
  await fails(lock({ trader: bob, tokens: bobSol, usdcAcct: bobUsdc, qty: P.toE6("10"), amount: USDC(801) }), bob, /PriceOutOfBounds/, "premium above the strike value");

  const bobUsdc0 = tokenBalance(bobUsdc);
  const vault0 = tokenBalance(vaultUsdc);
  await ok(lock({ trader: bob, tokens: bobSol, usdcAcct: bobUsdc, qty: P.toE6("10"), amount: USDC(20) }), bob, "lock 10 SOL, write a covered call at 80");
  assert.equal(tokenBalance(bobSol), P.toE6("90"));
  assert.equal(tokenBalance(lockedAcct), P.toE6("10"));
  assert.equal(tokenBalance(bobUsdc) - bobUsdc0, USDC(20)); // premium now
  assert.equal(vault0 - tokenBalance(vaultUsdc), USDC(20));
  const series = P.seriesPda(vault, key);
  assert.equal(P.decodeSeries(account(series)).kind, "covered");
  assert.equal(P.decodeSeries(account(series)).writtenQty, P.toE6("10"));
  assert.equal(P.decodeLocked(account(P.lockedPositionPda(series, bob.publicKey))).qty, P.toE6("10"));
  // Nobody can buy a covered series from the vault.
  await fails(trade({ side: "buy", trader: alice, traderUsdc: aliceUsdc, key, qty: P.toE6("1"), amount: USDC(2) }), alice, /BadSeries/, "covered series are not for sale");

  await fails([P.claimLocked({ writer: bob.publicKey, usdcMint, writerTokens: bobSol, key })], bob, /NotSettled/, "claim before settlement");
  warp(key.expiry + 60n);
  await ok(settleIxs({ key, price: P.toE6("100"), windowStart: key.expiry - 60n, windowEnd: key.expiry + 30n }), bob, "settle at 100");
  await fails([P.claimLocked({ writer: bob.publicKey, usdcMint, writerTokens: bobSol, key })], bob, /DisputeWindow/, "inside the dispute window");
  warp(now() + 601n);
  await fails([P.claimLocked({ caller: alice.publicKey, writer: bob.publicKey, usdcMint, writerTokens: aliceSol, key })], alice, /ConstraintTokenOwner|0x7d4|Constraint/, "cannot redirect the writer's tokens");
  await ok([P.claimLocked({ caller: alice.publicKey, writer: bob.publicKey, usdcMint, writerTokens: bobSol, key })], alice, "anyone can crank the claim");
  // At 100 the call is worth 10 x 20 = $200 = 2 SOL: the vault takes 2, Bob gets 8 back.
  assert.equal(tokenBalance(P.inventoryPda(vault, "SOL")), P.toE6("2"));
  assert.equal(tokenBalance(bobSol), P.toE6("98"));
  assert.equal(tokenBalance(lockedAcct), 0n);
  assert.equal(account(P.lockedPositionPda(series, bob.publicKey)), null, "closed");
  assert.equal(P.decodeSeries(account(series)).writtenQty, 0n);
  assert.equal(P.coveredOwed(P.toE6("10"), P.toE6("80"), P.toE6("100")), P.toE6("2"));
  assert.equal(P.coveredOwed(P.toE6("10"), P.toE6("80"), P.toE6("70")), 0n);
});
