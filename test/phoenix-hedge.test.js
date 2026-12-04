/**
 * The vault hedges on Phoenix: torque_options calls Phoenix (CPI) with the
 * vault's own derived address as the Phoenix trader authority.
 *
 * Runs Phoenix's mainnet binaries in LiteSVM at their mainnet ids, replays
 * Phoenix's own localnet setup from the SDK fixture (exchange, SOL/BTC/ETH
 * markets, oracle prices, makers), then:
 *   the vault registers as a Phoenix trader, the admin moves USDC into it
 *   (vault -> hedge account -> Ember -> Phoenix, the vault signing), the
 *   hedger key sells SOL perps through our program, and every step the
 *   hedger is not allowed to take fails.
 *
 * Needs the binaries (see scripts/phoenix-relocate-test.mjs) and our build:
 *   PHOENIX_SO_DIR=/path/to/dir npm test
 * Skipped otherwise.
 */
import { test, before } from "node:test";
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { createRequire } from "node:module";
import { createHash } from "node:crypto";
import { Keypair, PublicKey } from "@solana/web3.js";
import { ACCOUNT_SIZE, TOKEN_PROGRAM_ID, createInitializeAccount3Instruction } from "@solana/spl-token";
import { SystemProgram } from "@solana/web3.js";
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
import * as rise from "@ellipsis-labs/rise";
import * as P from "../src/program/client.js";

const require = createRequire(import.meta.url);
const fixture = require("@ellipsis-labs/rise/test-fixtures/default-localnet.json");
const SO = new URL("../target/deploy/torque_options.so", import.meta.url).pathname;
const PHX = process.env.PHOENIX_SO_DIR;
const BINS = ["phoenix_eternal", "phoenix_ember", "phoenix_hawkeye"];
const skip =
  (!existsSync(SO) && "build the program first: (cd programs/torque_options && cargo-build-sbf)") ||
  ((!PHX || !BINS.every((b) => existsSync(`${PHX}/${b}.so`))) && "set PHOENIX_SO_DIR to the dumped Phoenix binaries");

const IDS = { phoenix_eternal: fixture.programs.phoenixEternal, phoenix_ember: fixture.programs.ember, phoenix_hawkeye: "RiSeVw3ZjNfsaXPRb4mgaqYaEEt41pNNJoDvVh7pgQj" };
const A = fixture.addresses;
const fakeUsdc = fixture.mints.find((m) => m.name === "fakeUsdc").pubkey;
const collateral = fixture.mints.find((m) => m.name === "phoenixCollateral").pubkey;
const sol = fixture.markets.find((m) => m.symbol === "SOL");
const exchange = {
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

let vm, payer, admin, hedger, stranger, lp, usdcMint, vault, hedgeUsdc, traderAcct, phxAta;
const signers = new Map();
const USDC = (x) => BigInt(Math.round(x * 1e6));

// ---- sending: kit instructions, or web3.js ones converted ----
const role = (m) => (m.isSigner ? (m.isWritable ? AccountRole.WRITABLE_SIGNER : AccountRole.READONLY_SIGNER) : m.isWritable ? AccountRole.WRITABLE : AccountRole.READONLY);
const isSignerRole = (r) => r === AccountRole.WRITABLE_SIGNER || r === AccountRole.READONLY_SIGNER;
const toKit = (ix) =>
  ix.programAddress
    ? ix
    : { programAddress: address(ix.programId.toBase58()), accounts: ix.keys.map((k) => ({ address: address(k.pubkey.toBase58()), role: role(k) })), data: new Uint8Array(ix.data) };
/** A kit instruction (from the Phoenix SDK) as the {programId, keys, data} our hedgeCpi builder wraps. */
const toInner = (ix) => ({
  programId: new PublicKey(ix.programAddress),
  keys: ix.accounts.map((a) => ({ pubkey: new PublicKey(a.address), isSigner: isSignerRole(a.role), isWritable: a.role === AccountRole.WRITABLE || a.role === AccountRole.WRITABLE_SIGNER })),
  data: Buffer.from(ix.data),
});
const COMPUTE = { programAddress: address("ComputeBudget111111111111111111111111111111"), accounts: [], data: Uint8Array.from([2, ...new Uint8Array(new Uint32Array([1_400_000]).buffer)]) };

async function send(ixs, feePayer = payer) {
  const kits = [COMPUTE, ...ixs.map(toKit)].map((ix) => ({ ...ix, accounts: ix.accounts.map((a) => (isSignerRole(a.role) && signers.get(a.address) ? { ...a, signer: signers.get(a.address) } : a)) }));
  const msg = appendTransactionMessageInstructions(
    kits,
    setTransactionMessageLifetimeUsingBlockhash({ blockhash: vm.latestBlockhash(), lastValidBlockHeight: 10_000_000n }, setTransactionMessageFeePayerSigner(feePayer, createTransactionMessage({ version: 0 })))
  );
  const res = vm.sendTransaction(await signTransactionMessageWithSigners(msg));
  vm.expireBlockhash();
  if (res instanceof FailedTransactionMetadata) return `${res.err().toString()} | ${res.meta().logs().join(" | ")}`;
  return null;
}
const ok = async (ixs, what, feePayer) => assert.equal(await send(ixs, feePayer), null, what);
const fails = async (ixs, pattern, what, feePayer) => {
  const r = await send(ixs, feePayer);
  assert.ok(r, `${what}: expected a failure`);
  assert.match(r, pattern, what);
};

const web3Signer = async (kp, fund = true) => {
  const s = await createKeyPairSignerFromBytes(kp.secretKey);
  signers.set(s.address, s);
  if (fund) vm.airdrop(s.address, lamports(10_000_000_000n));
  return kp;
};
const account = (pk) => {
  const a = vm.getAccount(address(String(pk)));
  return a.exists ? Buffer.from(a.data) : null;
};
const tokenBalance = (pk) => account(pk).readBigUInt64LE(64);
const vaultState = () => P.decodeVault(account(vault));
const trader = () => rise.decodeTrader(new Uint8Array(account(traderAcct)));
/** The vault's SOL perp position on Phoenix, in base lots (negative = short). */
const solPosition = () => {
  const e = trader().positions.entries.find((x) => String(x.key) === String(fixture.markets.indexOf(sol)) /* asset ids follow listing order: BTC 0, ETH 1, SOL 2 */);
  return e ? Number(e.value.baseLotPosition) : 0;
};
const fixtureIx = (txName, ixName) => fixture.setupTransactions.find((t) => t.name === txName).instructions.find((i) => i.name === ixName);
const json = (x) => JSON.stringify(x, (_, v) => (typeof v === "bigint" ? v.toString() : v));

/** Our hedge_cpi around a Phoenix SDK instruction, signed by `who`. */
const viaVault = (who, ix) => P.hedgeCpi({ signer: who.publicKey, usdcMint, inner: toInner(ix) });
const marketOrder = (side, size) =>
  rise.buildPlaceMarketOrderIxResolved({
    exchange,
    market: { marketAddress: sol.orderbook, splineCollection: sol.spline },
    trader: { authority: vault.toBase58(), traderAccount: traderAcct },
    orderPacket: rise.buildMarketOrderPacketFromMarketParams(
      { side, priceLimitUsd: side === rise.Side.Ask ? "1" : "100000", baseUnits: String(size), minBaseUnitsToFill: String(size) },
      { tickSize: sol.tickSizeInQuoteLotsPerBaseLot, baseLotsDecimals: sol.baseLotDecimals }
    ),
  });

before(async () => {
  if (skip) return;
  vm = new LiteSVM();
  for (const b of BINS) vm.addProgramFromFile(address(IDS[b]), `${PHX}/${b}.so`);
  vm.addProgramFromFile(address(P.PROGRAM_ID.toBase58()), SO);

  // Phoenix's own localnet, as its SDK fixture sets it up.
  for (const s of fixture.signers) {
    const k = await createKeyPairSignerFromPrivateKeyBytes(new Uint8Array(createHash("sha256").update(`${fixture.keypairBaseSeed}-${s.seed}`).digest()));
    signers.set(k.address, k);
    signers.set(s.seed, k);
    if (s.initialLamports) vm.airdrop(k.address, lamports(BigInt(s.initialLamports)));
  }
  payer = signers.get("payer");
  for (const tx of fixture.setupTransactions) {
    const fee = signers.get(tx.signerSeeds.includes("payer") ? "payer" : tx.signerSeeds[0]);
    for (const ix of tx.instructions) {
      const e = await send(
        [{ programAddress: address(ix.programId), accounts: ix.accounts.map((a) => ({ address: address(a.pubkey), role: role(a) })), data: new Uint8Array(Buffer.from(ix.dataBase64, "base64")) }],
        fee
      );
      if (e) throw new Error(`Phoenix fixture ${tx.name}:${ix.name}: ${e}`);
    }
  }

  // Our vault, on the fixture's USDC (the fixture payer is its mint authority).
  [admin, hedger, stranger, lp] = await Promise.all([0, 1, 2, 3].map(() => web3Signer(Keypair.generate())));
  usdcMint = new PublicKey(fakeUsdc);
  vault = P.vaultPda(usdcMint);
  hedgeUsdc = P.hedgeUsdcPda(vault);
  await ok(
    [P.initVault({ admin: admin.publicKey, usdcMint, config: { quoteSigner: admin.publicKey, oracleSigner: admin.publicKey, maxReservedBps: 8000, seriesCap: USDC(100_000), saleCutoffSecs: 3600, disputeWindowSecs: 3600 } })],
    "init vault"
  );
  const tokenAcct = async (owner, mint) => {
    const kp = await web3Signer(Keypair.generate(), false);
    await ok(
      [
        SystemProgram.createAccount({ fromPubkey: admin.publicKey, newAccountPubkey: kp.publicKey, lamports: Number(vm.minimumBalanceForRentExemption(BigInt(ACCOUNT_SIZE))), space: ACCOUNT_SIZE, programId: TOKEN_PROGRAM_ID }),
        createInitializeAccount3Instruction(kp.publicKey, mint, owner),
      ],
      "token account"
    );
    return kp.publicKey;
  };
  const lpUsdc = await tokenAcct(lp.publicKey, usdcMint);
  const lpShares = await tokenAcct(lp.publicKey, P.shareMintPda(vault));
  const mintTo = fixtureIx("seedTaker0Collateral", "mintTaker0FakeUsdc");
  const data = Buffer.from(mintTo.dataBase64, "base64");
  data.writeBigUInt64LE(USDC(10_000), 1);
  await ok([{ programAddress: address(mintTo.programId), accounts: [mintTo.accounts[0], { ...mintTo.accounts[1], pubkey: lpUsdc.toBase58() }, mintTo.accounts[2]].map((a) => ({ address: address(a.pubkey), role: role(a) })), data: new Uint8Array(data) }], "mint USDC to the LP");
  await ok([P.deposit({ user: lp.publicKey, usdcMint, userUsdc: lpUsdc, userShares: lpShares, amount: USDC(10_000) })], "LP deposits 10,000");

  traderAcct = await rise.deriveTraderAddresses(vault.toBase58(), 0, 0).traderAccount();
  phxAta = await rise.getPhoenixTraderTokenAccountAddress(vault.toBase58(), collateral);
});

test("init_hedge points the vault at Phoenix and Ember; only the admin can", { skip }, async () => {
  const args = { usdcMint, hedger: hedger.publicKey, phoenixProgram: new PublicKey(IDS.phoenix_eternal), emberProgram: new PublicKey(IDS.phoenix_ember), maxHedgeBps: 2000 };
  await fails([P.initHedge({ ...args, admin: stranger.publicKey })], /ConstraintHasOne|0x7d1/, "a stranger cannot");
  await ok([P.initHedge({ ...args, admin: admin.publicKey })], "admin sets up the hedge");
  const v = vaultState();
  assert.equal(v.hedger.toBase58(), hedger.publicKey.toBase58());
  assert.equal(v.phoenixProgram.toBase58(), IDS.phoenix_eternal);
  assert.equal(v.hedgeUsdc.toBase58(), hedgeUsdc.toBase58());
  assert.equal(v.maxHedgeBps, 2000);
});

test("hedge_fund moves USDC to the hedge account, counted in NAV, capped at 20% of NAV", { skip }, async () => {
  await fails([P.hedgeFund({ signer: stranger.publicKey, usdcMint, amount: USDC(100) })], /NotHedger|0x1789/, "a stranger cannot");
  await fails([P.hedgeFund({ signer: hedger.publicKey, usdcMint, amount: USDC(2_001) })], /HedgeCap|0x178c/, "above 20% of NAV");
  await ok([P.hedgeFund({ signer: hedger.publicKey, usdcMint, amount: USDC(1_500) })], "hedger funds 1,500");
  assert.equal(tokenBalance(hedgeUsdc), USDC(1_500));
  assert.equal(tokenBalance(P.usdcVaultPda(vault)), USDC(8_500));
  const v = vaultState();
  assert.equal(v.hedgePosted, USDC(1_500));
  // NAV unchanged: 8,500 held + 1,500 posted.
  assert.equal(8_500n * 1_000_000n + v.hedgePosted - v.totalReserved, USDC(10_000));
});

test("the vault registers on Phoenix; the keeper tops up margin, only into the vault's own accounts", { skip }, async () => {
  // Registering doesn't need the authority's signature; Phoenix's admin activates it (as for every trader).
  await ok([rise.buildRegisterTraderIxResolved({ exchange, trader: { payer: payer.address, authority: vault.toBase58(), traderAccount: traderAcct }, maxPositions: 128n, traderPdaIndex: 0, traderSubaccountIndex: 0 })], "register");
  const enable = fixtureIx("seedTaker0Collateral", "enableTaker0TraderCapabilities");
  const taker0 = fixture.actors.find((a) => a.name === "taker0").traderAccount;
  await ok([{ programAddress: address(enable.programId), accounts: enable.accounts.map((a) => ({ address: address(a.pubkey === taker0 ? traderAcct : a.pubkey), role: role(a) })), data: new Uint8Array(Buffer.from(enable.dataBase64, "base64")) }], "activate");

  const dep = rise.buildDepositIxsResolved({ exchange, feePayer: payer.address, trader: { authority: vault.toBase58(), traderAccount: traderAcct, usdcTokenAccount: hedgeUsdc.toBase58(), phoenixTokenAccount: phxAta }, amount: USDC(1_000) });
  await ok([dep.named.createPhoenixAta], "the vault's Phoenix collateral account (anyone may pay for it)");
  // The hedger (the keeper) may top up margin, but only into the vault's own accounts.
  const t0 = fixture.actors.find((a) => a.name === "taker0");
  const redirect = (ix, i, to) => ({ ...ix, accounts: ix.accounts.map((a, j) => (j === i ? { ...a, address: address(to) } : a)) });
  await fails([viaVault(hedger, redirect(dep.named.emberDeposit, 5, t0.phoenixTokenAccount))], /HedgeNotAllowed|0x178b/, "the hedger cannot send collateral to someone else's account");
  await ok([viaVault(hedger, dep.named.emberDeposit)], "hedger: Ember swaps the vault's USDC for Phoenix collateral, into the vault's own account");
  await fails([viaVault(hedger, redirect(dep.named.depositFunds, 5, t0.traderAccount))], /HedgeNotAllowed|0x178b/, "the hedger cannot deposit into someone else's Phoenix account");
  await ok([viaVault(hedger, dep.named.depositFunds)], "hedger: the collateral goes into the vault's Phoenix account");
  assert.equal(tokenBalance(hedgeUsdc), USDC(500));
  assert.equal(BigInt(trader().state.quoteLotCollateral), USDC(1_000), "Phoenix holds 1,000 for the vault");
});

test("the hedger opens a SOL perp hedge through the vault (CPI), and can only trade", { skip }, async () => {
  const before = json(trader());
  await ok([viaVault(hedger, marketOrder(rise.Side.Ask, 1))], "hedger sells 1 SOL perp as the vault");
  const after = trader();
  assert.notEqual(json(after), before);
  assert.equal(after.authority, vault.toBase58(), "the Phoenix account's authority is the vault's address");
  const lots = 10 ** sol.baseLotDecimals;
  assert.equal(solPosition(), -1 * lots, "short 1 SOL");
  assert.ok(BigInt(after.state.quoteLotCollateral) < USDC(1_000) && BigInt(after.state.quoteLotCollateral) > USDC(999), "collateral less the taker fee");

  // The hedger can't: call Phoenix directly as the vault (it can't sign), use another program, withdraw.
  await assert.rejects(send([marketOrder(rise.Side.Ask, 1)]), /missing signatures/, "no key exists for the vault's address: only our program can sign as it");
  await fails([P.hedgeCpi({ signer: stranger.publicKey, usdcMint, inner: toInner(marketOrder(rise.Side.Bid, 1)) })], /NotHedger|0x1789/, "a stranger cannot trade the vault");
  const transfer = { programId: TOKEN_PROGRAM_ID, keys: [{ pubkey: hedgeUsdc, isSigner: false, isWritable: true }, { pubkey: hedgeUsdc, isSigner: false, isWritable: true }, { pubkey: vault, isSigner: true, isWritable: false }], data: Buffer.from([3, ...Buffer.alloc(8)]) };
  await fails([P.hedgeCpi({ signer: admin.publicKey, usdcMint, inner: transfer })], /HedgeTarget|0x178a/, "not even the admin can point the vault at another program");
  const wd = rise.buildWithdrawIxsResolved({ exchange, feePayer: payer.address, trader: { authority: vault.toBase58(), traderAccount: traderAcct, usdcTokenAccount: hedgeUsdc.toBase58(), phoenixTokenAccount: phxAta }, amount: USDC(100) });
  await fails([viaVault(hedger, wd.named.withdrawFunds)], /HedgeNotAllowed|0x178b/, "the hedger cannot withdraw");
  await fails([viaVault(hedger, wd.named.emberWithdraw)], /HedgeNotAllowed|0x178b/, "the hedger cannot touch Ember");

  await ok([viaVault(hedger, marketOrder(rise.Side.Bid, 1))], "hedger buys it back (closes the hedge)");
  assert.equal(solPosition(), 0, "flat");
});

test("the admin brings the margin home: Phoenix -> Ember -> hedge account -> vault", { skip }, async () => {
  const left = BigInt(trader().state.quoteLotCollateral);
  const wd = rise.buildWithdrawIxsResolved({ exchange, feePayer: payer.address, trader: { authority: vault.toBase58(), traderAccount: traderAcct, usdcTokenAccount: hedgeUsdc.toBase58(), phoenixTokenAccount: phxAta }, amount: left });
  const approve = (who, delegate) => P.hedgeApprove({ admin: who.publicKey, usdcMint, source: new PublicKey(phxAta), delegate: new PublicKey(delegate), amount: left });
  await fails([approve(hedger, A.emberState)], /ConstraintHasOne|0x7d1/, "the hedger cannot approve");
  await fails([approve(admin, stranger.publicKey)], /HedgeTarget|0x178a/, "the delegate can only be Ember's state");
  // Phoenix holds deposits for 150 slots (about a minute) before they can leave: the keeper plans for it.
  await fails([viaVault(admin, wd.named.withdrawFunds)], /WithdrawDepositCooldownActive/, "not inside Phoenix's deposit cooldown");
  vm.warpToSlot(vm.getClock().slot + 151n);
  await ok([viaVault(admin, wd.named.withdrawFunds)], "admin: Phoenix releases the collateral to the vault's collateral account");
  await ok([approve(admin, A.emberState)], "admin: Ember may take it");
  await ok([viaVault(admin, wd.named.emberWithdraw)], "admin: Ember swaps it back to USDC into the hedge account");
  assert.equal(tokenBalance(hedgeUsdc), USDC(500) + left);
  const vaultUsdc = tokenBalance(P.usdcVaultPda(vault));
  await ok([P.hedgeReturn({ signer: hedger.publicKey, usdcMint, amount: USDC(500) })], "hedger returns 500 (the part never sent to Phoenix)");
  assert.equal(vaultState().hedgePosted, USDC(1_000));
  const back = tokenBalance(hedgeUsdc);
  await ok([P.hedgeReturn({ signer: hedger.publicKey, usdcMint, amount: back })], "hedger returns the rest");
  // At cost, the fees would still count as posted margin: only closing writes them off.
  assert.equal(vaultState().hedgePosted, USDC(1_000) - back, "the fees still look posted");
  assert.ok(vaultState().hedgePosted > 0n);
  await ok([P.hedgeFund({ signer: hedger.publicKey, usdcMint, amount: USDC(10) })], "(a little more out, so there's something to close)");
  await fails([P.hedgeReturn({ signer: hedger.publicKey, usdcMint, amount: USDC(10), close: true })], /NotHedger|0x1789/, "only the admin closes");
  await fails([P.hedgeReturn({ signer: admin.publicKey, usdcMint, amount: USDC(5), close: true })], /BadQuantity/, "closing moves everything");
  await ok([P.hedgeReturn({ signer: admin.publicKey, usdcMint, amount: USDC(10), close: true })], "admin closes the hedge");
  const v = vaultState();
  assert.equal(v.hedgePosted, 0n, "nothing posted any more");
  assert.equal(tokenBalance(hedgeUsdc), 0n);
  assert.equal(tokenBalance(P.usdcVaultPda(vault)), vaultUsdc + USDC(500) + left);
  assert.equal(left, back, "all of Phoenix's collateral came back as USDC (Ember swaps 1:1)");
  // The round trip (two taker fees and the bid/ask spread) cost exactly what the Phoenix account lost.
  const nav = tokenBalance(P.usdcVaultPda(vault)) - v.totalReserved;
  assert.equal(nav, USDC(10_000) - (USDC(1_000) - left), "NAV = 10,000 less the hedge's realised cost");
});
