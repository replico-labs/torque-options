#!/usr/bin/env node
/**
 * Can Phoenix's mainnet binaries run at OTHER program ids? (The question
 * behind self-hosting Phoenix on devnet.)
 *
 * Loads phoenix_eternal, phoenix_ember and phoenix_hawkeye (dumped from
 * mainnet) into LiteSVM, either at their mainnet ids (baseline) or at fresh
 * ids (relocated), then replays Phoenix's own localnet setup from the SDK
 * fixture - exchange, BTC/ETH/SOL markets, oracle prices, makers - with every
 * program-derived address re-derived for the new ids, and finally places a
 * market order against the makers.
 *
 *   for p in EtrnLzgbS7nMMy5fbD42kXiUzGg8XQzJ972Xtk1cjWih:phoenix_eternal EMBERpYNE6ehWmXymZZS2skiFmCa9V5dp14e1iduM5qy:phoenix_ember RiSeVw3ZjNfsaXPRb4mgaqYaEEt41pNNJoDvVh7pgQj:phoenix_hawkeye; do
 *     solana program dump -u mainnet-beta ${p%%:*} $PHOENIX_SO_DIR/${p##*:}.so; done
 *   PHOENIX_SO_DIR=... node scripts/phoenix-relocate-test.mjs [baseline|relocated]
 *
 * Nothing here touches any network.
 */
import { createRequire } from "module";
import { createHash } from "node:crypto";
import { LiteSVM, FailedTransactionMetadata } from "litesvm";
import {
  address,
  lamports,
  generateKeyPairSigner,
  createKeyPairSignerFromPrivateKeyBytes,
  createTransactionMessage,
  setTransactionMessageFeePayerSigner,
  setTransactionMessageLifetimeUsingBlockhash,
  appendTransactionMessageInstructions,
  signTransactionMessageWithSigners,
  AccountRole,
  getProgramDerivedAddress,
  getAddressEncoder,
  getAddressDecoder,
  isOffCurveAddress,
} from "@solana/kit";
import * as rise from "@ellipsis-labs/rise";

const require = createRequire(import.meta.url);
const fixture = require("@ellipsis-labs/rise/test-fixtures/default-localnet.json");
const SO = process.env.PHOENIX_SO_DIR;
const MODE = process.argv[2] || "relocated";
if (!SO) {
  console.error("Set PHOENIX_SO_DIR (see the header).");
  process.exit(2);
}

const enc = getAddressEncoder();
const dec = getAddressDecoder();
const OLD = { eternal: fixture.programs.phoenixEternal, ember: fixture.programs.ember, hawkeye: "RiSeVw3ZjNfsaXPRb4mgaqYaEEt41pNNJoDvVh7pgQj" };
// New ids are ground so that every fixed program-derived address keeps the
// bump it has on mainnet: the binaries compile some bumps in as constants.
const bumpOf = async (program, seeds) => (await getProgramDerivedAddress({ programAddress: address(program), seeds }))[1];
const b58e = (a) => getAddressEncoder().encode(address(a));
const MINTS = fixture.mints.map((m) => m.pubkey);
// The fixed accounts the exchange touches: log authority, global config,
// native-SOL authority, the collateral vault and the first arena of each
// trader index. (Further arenas appear only as the exchange grows; a real
// deployment would grind for those too.)
const COLLATERAL = fixture.mints.find((m) => m.name === "phoenixCollateral").pubkey;
const eternalSeeds = [["log"], ["global"], ["native_sol"], ["vault", b58e(COLLATERAL)], ["global_trader_index", new Uint8Array([0, 0])], ["active_trader_buffer", new Uint8Array([0, 0])]];
const emberSeeds = (eternal) => [[b58e(eternal), "state"], [b58e(eternal), "vault"]];
async function grind(seedList, oldProgram, tries = 200000) {
  const want = await Promise.all(seedList.map((sd) => bumpOf(oldProgram, sd)));
  for (let t = 1; t <= tries; t++) {
    const k = await generateKeyPairSigner();
    let ok = true;
    for (let i = 0; i < seedList.length && ok; i++) ok = (await bumpOf(k.address, seedList[i])) === want[i];
    if (ok) return { address: k.address, tries: t, bumps: want };
  }
  throw new Error(`no id with matching bumps in ${tries} tries`);
}
let NEW = OLD;
if (MODE !== "baseline") {
  const e = await grind(eternalSeeds, OLD.eternal);
  const oldEmberSeeds = emberSeeds(OLD.eternal);
  const want = await Promise.all(oldEmberSeeds.map((sd) => bumpOf(OLD.ember, sd)));
  let m;
  for (let t = 1; !m; t++) {
    const k = await generateKeyPairSigner();
    const got = await Promise.all(emberSeeds(e.address).map((sd) => bumpOf(k.address, sd)));
    if (got.every((b, i) => b === want[i])) m = { address: k.address, tries: t };
  }
  NEW = { eternal: e.address, ember: m.address, hawkeye: (await generateKeyPairSigner()).address };
  console.log(`Ground ids keeping mainnet bumps (eternal ${e.tries} tries, bumps ${e.bumps.join(",")}; ember ${m.tries} tries)`);
}
console.log(`Mode: ${MODE}\n  phoenix_eternal ${NEW.eternal}\n  phoenix_ember   ${NEW.ember}\n  phoenix_hawkeye ${NEW.hawkeye}`);

const vm = new LiteSVM();

// ---- signers (fixture keypairs are derived from seeds, not program ids) ----
const signers = new Map();
for (const s of fixture.signers) {
  const k = await createKeyPairSignerFromPrivateKeyBytes(new Uint8Array(createHash("sha256").update(`${fixture.keypairBaseSeed}-${s.seed}`).digest()));
  if (k.address !== s.pubkey) throw new Error(`fixture signer ${s.name} derives to ${k.address}, not ${s.pubkey}`);
  signers.set(s.seed, k);
  signers.set(k.address, k);
  if (s.initialLamports) vm.airdrop(k.address, lamports(BigInt(s.initialLamports)));
}
const payer = signers.get("payer");

// ---- old -> new address map for everything derived from the program ids ----
const map = new Map();
const pdaOf = async (program, seeds) => (await getProgramDerivedAddress({ programAddress: address(program), seeds }))[0];
async function both(seedsFor, program) {
  const o = await pdaOf(OLD[program], await seedsFor("old"));
  const n = await pdaOf(NEW[program], await seedsFor("new"));
  if (o !== n) map.set(o, n);
  return { o, n };
}
map.set(OLD.eternal, NEW.eternal);
map.set(OLD.ember, NEW.ember);
map.set(OLD.hawkeye, NEW.hawkeye);
const remap = (a) => map.get(a) ?? a;
const b58 = (a) => enc.encode(address(a));

for (const s of ["log", "global", "native_sol"]) await both(() => [s], "eternal");
// Arena header and arenas: [name, u16 little-endian index] (checked against the fixture's mainnet-id addresses).
for (const s of ["global_trader_index", "active_trader_buffer"]) for (let i = 0; i < 8; i++) await both(() => [s, new Uint8Array([i, 0])], "eternal");
const mints = fixture.mints.map((m) => m.pubkey);
for (const m of mints) await both(() => ["vault", b58(m)], "eternal");
for (const tag of ["state", "vault"]) await both((v) => [b58(v === "old" ? OLD.eternal : NEW.eternal), tag], "ember");
for (const m of fixture.markets) await both(() => ["spline", b58(m.orderbook)], "eternal");
const people = [...new Set([...fixture.signers.map((s) => s.pubkey), ...fixture.actors.map((a) => a.pubkey).filter(Boolean)])];
for (const p of people) {
  for (let sub = 0; sub < 4; sub++) {
    const { o, n } = await both(() => ["trader", b58(p), new Uint8Array([0]), new Uint8Array([sub])], "eternal");
    await both((v) => ["wallet", b58(v === "old" ? o : n)], "eternal");
  }
  await both(() => ["escrow", b58(p)], "eternal");
  for (const q of people) await both(() => ["permission", b58(p), b58(q)], "eternal");
}
// Associated token accounts owned by a remapped PDA move with it.
const ATA = "ATokenGPvbdGVxr1b2hvZbsiqW5xWH25efTNsLJA8knL";
const TOKEN = "TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA";
for (const [o, n] of [...map]) for (const m of mints) {
  const ao = await pdaOf(ATA, [b58(o), b58(TOKEN), b58(m)]);
  const an = await pdaOf(ATA, [b58(n), b58(TOKEN), b58(m)]);
  if (ao !== an) map.set(ao, an);
}

// Any off-curve (program-derived) address in the setup that the map misses
// is a seed pattern this script does not know: report it.
const known = new Set([...Object.values(fixture.programs), OLD.hawkeye, ...fixture.signers.map((s) => s.pubkey), "SysvarRent111111111111111111111111111111111", "SysvarC1ock11111111111111111111111111111111", "Sysvar1nstructions1111111111111111111111111"]);
const unmapped = new Set();
// (Token accounts owned by fixed keys are off-curve too but need no move.)
const fixedAtas = new Set();
for (const p of people) for (const m of mints) fixedAtas.add(await pdaOf(ATA, [b58(p), b58(TOKEN), b58(m)]));
for (const tx of fixture.setupTransactions)
  for (const ix of tx.instructions)
    for (const a of ix.accounts) if (!known.has(a.pubkey) && !map.has(a.pubkey) && !fixedAtas.has(a.pubkey) && isOffCurveAddress(address(a.pubkey))) unmapped.add(`${a.pubkey} (${tx.name}:${ix.name})`);
if (MODE !== "baseline") console.log(`Re-derived ${map.size} addresses; unmapped program-derived addresses: ${unmapped.size ? [...unmapped].join(", ") : "none"}`);

// Addresses inside instruction data move too (e.g. a market's spline or a program id).
function remapData(buf) {
  const b = Buffer.from(buf);
  if (MODE === "baseline") return b;
  for (const [o, n] of map) {
    const ob = Buffer.from(enc.encode(address(o)));
    const nb = Buffer.from(enc.encode(address(n)));
    let i = -1;
    while ((i = b.indexOf(ob, i + 1)) >= 0) nb.copy(b, i);
  }
  return b;
}

// "patched": every address in the old -> new map (the program ids and the
// addresses derived from them, such as the log authority) is replaced inside
// the binaries, both as contiguous bytes and as sBPF lddw 64-bit immediates
// (low 32 bits at +4, high 32 bits at +12). In memory only; nothing is
// written or published.
const { readFileSync } = await import("node:fs");
const patchReport = {};
function patch(bin, file) {
  let contiguous = 0;
  let immediates = 0;
  const pairs = [...map].map(([o, n]) => [Buffer.from(enc.encode(address(o))), Buffer.from(enc.encode(address(n)))]);
  for (const [ob, nb] of pairs) for (let i = bin.indexOf(ob); i >= 0; i = bin.indexOf(ob, i + 1)) {
    nb.copy(bin, i);
    contiguous++;
  }
  const words = new Map();
  for (const [ob, nb] of pairs) for (let k = 0; k < 4; k++) words.set(ob.readBigUInt64LE(k * 8), nb.readBigUInt64LE(k * 8));
  for (let i = 0; i + 16 <= bin.length; i += 8) {
    if (bin[i] !== 0x18) continue;
    const v = (BigInt(bin.readUInt32LE(i + 12)) << 32n) | BigInt(bin.readUInt32LE(i + 4));
    const nv = words.get(v);
    if (nv === undefined) continue;
    bin.writeUInt32LE(Number(nv & 0xffffffffn), i + 4);
    bin.writeUInt32LE(Number(nv >> 32n), i + 12);
    immediates++;
  }
  patchReport[file] = { contiguous, immediates };
}
for (const [name, file] of [["eternal", "phoenix_eternal"], ["ember", "phoenix_ember"], ["hawkeye", "phoenix_hawkeye"]]) {
  const bin = readFileSync(`${SO}/${file}.so`);
  if (MODE === "patched") patch(bin, file);
  vm.addProgram(address(NEW[name]), new Uint8Array(bin));
}
if (MODE === "patched") for (const [f, r] of Object.entries(patchReport)) console.log(`  patched ${f}: ${r.contiguous} contiguous addresses, ${r.immediates} immediate words`);

// ---- sending ----
const roleOf = (a) => (a.isSigner ? (a.isWritable ? AccountRole.WRITABLE_SIGNER : AccountRole.READONLY_SIGNER) : a.isWritable ? AccountRole.WRITABLE : AccountRole.READONLY);
const isSignerRole = (r) => r === AccountRole.WRITABLE_SIGNER || r === AccountRole.READONLY_SIGNER;
const kitIx = (ix) => ({
  programAddress: address(remap(ix.programId)),
  accounts: ix.accounts.map((a) => ({ address: address(remap(a.pubkey)), role: roleOf(a) })),
  data: new Uint8Array(remapData(Buffer.from(ix.dataBase64, "base64"))),
});
async function send(instructions, { feePayer = payer, extra = [] } = {}) {
  const known = new Map([...signers, ...extra.map((k) => [k.address, k])]);
  const attached = instructions.map((ix) => ({ ...ix, accounts: ix.accounts.map((a) => (isSignerRole(a.role) && known.get(a.address) ? { ...a, signer: known.get(a.address) } : a)) }));
  const msg = appendTransactionMessageInstructions(
    attached,
    setTransactionMessageLifetimeUsingBlockhash({ blockhash: vm.latestBlockhash(), lastValidBlockHeight: 10_000_000n }, setTransactionMessageFeePayerSigner(feePayer, createTransactionMessage({ version: 0 })))
  );
  const res = vm.sendTransaction(await signTransactionMessageWithSigners(msg));
  vm.expireBlockhash();
  if (res instanceof FailedTransactionMetadata) return `${res.err().toString()}\n      ${res.meta().logs().slice(-8).join("\n      ")}`;
  return null;
}

// ---- replay Phoenix's setup ----
let failures = 0;
let ran = 0;
for (const tx of fixture.setupTransactions) {
  const feePayer = signers.get(tx.signerSeeds.includes("payer") ? "payer" : tx.signerSeeds[0]);
  for (const ix of tx.instructions) {
    const e = await send([kitIx(ix)], { feePayer });
    if (e) {
      console.log(`  ✗ ${tx.name}:${ix.name}\n      ${e}`);
      failures++;
      break;
    }
    ran++;
  }
  if (failures) break;
}
if (!failures) console.log(`  ✓ all ${ran} setup instructions ran (exchange, BTC/ETH/SOL markets, oracle prices, makers, takers)`);

// ---- a market order against the makers ----
if (!failures) {
  const A = fixture.addresses;
  const fakeUsdc = fixture.mints.find((m) => m.name === "fakeUsdc").pubkey;
  const collateral = fixture.mints.find((m) => m.name === "phoenixCollateral").pubkey;
  const exchange = {
    phoenixProgramAddress: NEW.eternal,
    logAuthorityAddress: remap(A.logAuthority),
    globalConfigurationAddress: remap(A.globalConfig),
    perpAssetMap: A.perpAssetMap,
    globalTraderIndex: A.globalTraderIndex.map(remap),
    activeTraderBuffer: A.activeTraderBuffer.map(remap),
    canonicalMint: collateral,
    usdcMint: fakeUsdc,
    globalVault: remap(A.globalVault),
    withdrawQueue: A.withdrawQueue,
    emberState: remap(A.emberState),
    emberVault: remap(A.emberVault),
  };
  const taker = fixture.actors.find((a) => a.name === "taker0");
  const takerKey = signers.get(taker.pubkey);
  const sol = fixture.markets.find((m) => m.symbol === "SOL");
  const traderAcct = remap(taker.traderAccount);
  const before = rise.decodeTrader(new Uint8Array(vm.getAccount(address(traderAcct)).data));
  const order = rise.buildPlaceMarketOrderIxResolved({
    exchange,
    market: { marketAddress: sol.orderbook, splineCollection: remap(sol.spline) },
    trader: { authority: taker.pubkey, traderAccount: traderAcct },
    orderPacket: rise.buildMarketOrderPacketFromMarketParams(
      { side: rise.Side.Ask, priceLimitUsd: "1", baseUnits: "0.1", minBaseUnitsToFill: "0.1" },
      { tickSize: sol.tickSizeInQuoteLotsPerBaseLot, baseLotsDecimals: sol.baseLotDecimals }
    ),
  });
  // The builder derives some accounts itself; make sure it used the new ids.
  order.accounts = order.accounts.map((a) => ({ ...a, address: address(remap(a.address)) }));
  const e = await send([order], { feePayer: takerKey });
  const after = rise.decodeTrader(new Uint8Array(vm.getAccount(address(traderAcct)).data));
  if (e) {
    console.log(`  ✗ market order: ${e}`);
    failures++;
  } else {
    const changed = JSON.stringify(after.state, (_, v) => (typeof v === "bigint" ? v.toString() : v)) !== JSON.stringify(before.state, (_, v) => (typeof v === "bigint" ? v.toString() : v));
    console.log(`  ${changed ? "✓" : "✗"} taker0 sells 0.1 SOL into the makers' bids (trader state ${changed ? "changed: a fill" : "unchanged"})`);
    if (!changed) failures++;
  }
}

console.log(failures ? `\nFAILED (${MODE})` : `\nPASSED (${MODE}): Phoenix runs ${MODE === "baseline" ? "at its mainnet ids" : "at new program ids"}`);
process.exit(failures ? 1 : 0);
