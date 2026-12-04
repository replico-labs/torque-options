/**
 * The hedge keeper end to end, against Phoenix's mainnet binaries in
 * LiteSVM (see test/helpers/phoenix-world.js; skipped without them):
 * a buyer buys SOL puts from the vault; the keeper tops up margin and sells
 * SOL perps through the vault, ignores small moves, adds on a big one,
 * unwinds across the settlement window and ends flat. Every keeper
 * transaction is signed by the hedger key alone.
 */
import { test, before } from "node:test";
import assert from "node:assert/strict";
import { Keypair, PublicKey, SystemProgram } from "@solana/web3.js";
import { ACCOUNT_SIZE, TOKEN_PROGRAM_ID, createInitializeAccount3Instruction } from "@solana/spl-token";
import * as rise from "@ellipsis-labs/rise";
import * as P from "../src/program/client.js";
import { keeperContext, resolvePhoenix, step } from "../src/keeper/keeper.js";
import { phoenixWorld, skipReason as skip, IDS, exchange, fakeUsdc, marketOf } from "./helpers/phoenix-world.js";

const USDC = (x) => BigInt(Math.round(x * 1e6));
let w, admin, hedger, quoter, lp, buyer, buyerUsdc, usdcMint, vault, ctx, key, T0;
const close = (a, b, tol, msg) => assert.ok(Math.abs(a - b) <= tol, `${msg}: ${a} vs ${b}`);

function warp(unix) {
  const c = w.vm.getClock();
  c.unixTimestamp = BigInt(unix);
  w.vm.setClock(c);
}
/** Runs one keeper step and sends its transactions, hedger-signed. */
async function runStep(inputs) {
  const r = step(w.chain, ctx, { now: Number(w.vm.getClock().unixTimestamp), ...inputs });
  if (process.env.KEEPER_TRACE) console.log(`spot ${inputs.spot}: delta ${r.plan.delta.toFixed(2)} target ${r.plan.target} held ${r.plan.current} | ${r.plan.notes.join("; ")}`);
  for (const tx of r.txs) {
    for (const ix of tx.ixs) for (const k of ix.keys) if (k.isSigner) assert.equal(k.pubkey.toBase58(), hedger.publicKey.toBase58(), `${tx.what}: only the hedger signs`);
    await w.must(tx.ixs, tx.what, hedger);
  }
  return r;
}
const position = () => step(w.chain, ctx, { spot: 150, vol: 0.6, now: Number(w.vm.getClock().unixTimestamp) }).state.perp.base;

before(async () => {
  if (skip) return;
  w = await phoenixWorld();
  [admin, hedger, quoter, lp, buyer] = await Promise.all([0, 1, 2, 3, 4].map(() => w.addSigner(Keypair.generate())));
  usdcMint = new PublicKey(fakeUsdc);
  vault = P.vaultPda(usdcMint);
  const tokenAcct = async (owner, mint) => {
    const kp = await w.addSigner(Keypair.generate(), false);
    await w.must(
      [
        SystemProgram.createAccount({ fromPubkey: admin.publicKey, newAccountPubkey: kp.publicKey, lamports: Number(w.vm.minimumBalanceForRentExemption(BigInt(ACCOUNT_SIZE))), space: ACCOUNT_SIZE, programId: TOKEN_PROGRAM_ID }),
        createInitializeAccount3Instruction(kp.publicKey, mint, owner),
      ],
      "token account",
      admin
    );
    return kp.publicKey;
  };

  // The vault: 10,000 USDC from an LP, SOL listed, hedging on Phoenix with a 20% margin cap.
  await w.must([P.initVault({ admin: admin.publicKey, usdcMint, config: { quoteSigner: quoter.publicKey, oracleSigner: admin.publicKey, maxReservedBps: 8000, seriesCap: USDC(100_000), saleCutoffSecs: 600, disputeWindowSecs: 600 } })], "init vault", admin);
  await w.must([P.addMarket({ admin: admin.publicKey, vault, asset: "SOL", reserveCap: USDC(50_000) })], "list SOL", admin);
  const lpUsdc = await tokenAcct(lp.publicKey, usdcMint);
  const lpShares = await tokenAcct(lp.publicKey, P.shareMintPda(vault));
  await w.mintUsdc(lpUsdc, USDC(10_000));
  await w.must([P.deposit({ user: lp.publicKey, usdcMint, userUsdc: lpUsdc, userShares: lpShares, amount: USDC(10_000) })], "LP deposit", lp);
  await w.must([P.initHedge({ admin: admin.publicKey, usdcMint, hedger: hedger.publicKey, phoenixProgram: new PublicKey(IDS.phoenix_eternal), emberProgram: new PublicKey(IDS.phoenix_ember), maxHedgeBps: 2000 })], "init hedge", admin);

  ctx = await resolvePhoenix(keeperContext({ usdcMint, hedger: hedger.publicKey, exchange, market: marketOf("SOL") }));
  // One-time admin set-up on Phoenix: register the vault's trader account, activate it, create its collateral account.
  await w.must([rise.buildRegisterTraderIxResolved({ exchange, trader: { payer: w.payer.address, authority: vault.toBase58(), traderAccount: ctx.traderAccount }, maxPositions: 128n, traderPdaIndex: 0, traderSubaccountIndex: 0 })], "register");
  await w.must([w.activate(ctx.traderAccount)], "activate");
  const dep = rise.buildDepositIxsResolved({ exchange, feePayer: w.payer.address, trader: { authority: vault.toBase58(), traderAccount: ctx.traderAccount, usdcTokenAccount: ctx.hedgeUsdc.toBase58(), phoenixTokenAccount: ctx.phoenixAta }, amount: 1n });
  await w.must([dep.named.createPhoenixAta], "the vault's collateral account");

  // A buyer takes 20 SOL puts, strike 150, expiring in 3 hours.
  T0 = Number(w.vm.getClock().unixTimestamp);
  key = { asset: "SOL", kind: "put", strike: P.toE6("150"), cap: 0n, expiry: BigInt(T0 + 3 * 3600) };
  ctx.series = [P.seriesPda(vault, key)];
  buyerUsdc = await tokenAcct(buyer.publicKey, usdcMint);
  await w.mintUsdc(buyerUsdc, USDC(1_000));
  const quote = { qty: P.toE6("20"), amount: USDC(80), limit: USDC(80), validUntil: BigInt(T0 + 60), nonce: 1n };
  const message = P.quoteMessage({ side: "buy", vault, trader: buyer.publicKey, key, qty: quote.qty, amount: quote.amount, validUntil: quote.validUntil, nonce: quote.nonce });
  await w.must([P.ed25519Ix({ publicKey: quoter.publicKey, message, signature: P.sign(quoter.secretKey, message) }), P.buy({ buyer: buyer.publicKey, usdcMint, buyerUsdc, key, quote })], "buy 20 puts", buyer);
});

test("first step: the keeper tops up margin and shorts SOL perps to offset the sold puts", { skip }, async () => {
  const r = await runStep({ spot: 150, mark: 150, vol: 0.6 });
  assert.deepEqual(r.txs.map((t) => t.what.split(" ")[0]), ["top", "sell"], r.plan.notes.join("; "));
  assert.ok(r.plan.delta > 5 && r.plan.delta < 15, `vault delta from 20 short ATM puts: ${r.plan.delta}`);
  close(position(), r.plan.target, 1e-9, "Phoenix position = target");
  assert.ok(position() < 0);
  const s = step(w.chain, ctx, { spot: 150, vol: 0.6, now: T0 }).state;
  close(s.posted, r.plan.topUp, 1e-6, "margin posted, counted in NAV");
  assert.ok(s.perp.collateral > 0);
});

test("a small move is inside the band: no trade; near expiry the band is tight", { skip }, async () => {
  // 3 hours out, 20 at-the-money puts have gamma of about 5 SOL per $1: 2 cents moves delta ~0.1 SOL.
  const r = await runStep({ spot: 149.98, mark: 150, vol: 0.6 });
  assert.equal(r.txs.length, 0, r.plan.notes.join("; "));
  assert.ok(r.plan.gamma < -3, `vault is short gamma: ${r.plan.gamma}`);
  // 20 cents is already worth re-hedging this close to expiry (it would not be a week out).
  const p = step(w.chain, ctx, { spot: 149.8, mark: 150, vol: 0.6, now: T0 }).plan;
  assert.ok(p.trade, p.notes.join("; "));
});

test("a big drop makes the puts deeper: the keeper sells more", { skip }, async () => {
  const before = position();
  const r = await runStep({ spot: 141, mark: 150, vol: 0.6 });
  assert.ok(r.txs.some((t) => t.what.startsWith("sell")), r.plan.notes.join("; "));
  assert.ok(position() < before);
  close(position(), r.plan.target, 1e-9, "back on target");
});

test("in the settlement window the hedge unwinds with the averaging, and is flat after it", { skip }, async () => {
  const expiry = Number(key.expiry);
  warp(expiry); // half the window gone: half the payout fixed
  w.vm.warpToSlot(w.vm.getClock().slot + 200n);
  const full = position();
  const r = await runStep({ spot: 141, mark: 150, vol: 0.6 });
  assert.ok(r.plan.inWindow);
  assert.ok(r.txs.some((t) => t.what.startsWith("buy")), r.plan.notes.join("; "));
  assert.ok(Math.abs(position()) < Math.abs(full) && position() < 0, `partly unwound: ${position()} from ${full}`);

  warp(expiry + 1800);
  for (let i = 0; i < 3 && position() !== 0; i++) await runStep({ spot: 141, mark: 150, vol: 0.6 });
  assert.equal(position(), 0, "flat after the window");
  const after = step(w.chain, ctx, { spot: 141, vol: 0.6, now: expiry + 1800 });
  assert.equal(after.txs.length, 0);
  assert.equal(after.plan.requests[0]?.action, "withdrawMargin", "spare margin flagged for the admin");
});
