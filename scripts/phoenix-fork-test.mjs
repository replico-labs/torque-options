#!/usr/bin/env node
/**
 * Offline rehearsal of the fork's trader setup, against today's real Phoenix
 * accounts: copies them from mainnet into LiteSVM (read-only RPC calls),
 * loads Phoenix's mainnet binaries at their mainnet ids, gives the fork our
 * authority, then deposits, registers, switches the trader on and shorts.
 *
 *   PHOENIX_SO_DIR=... node scripts/phoenix-fork-test.mjs [SYMBOL] [UNITS]
 *
 * Sends nothing to any network.
 */
import { readFileSync } from "node:fs";
import { LiteSVM, FailedTransactionMetadata } from "litesvm";
import {
  address,
  lamports,
  generateKeyPairSigner,
  createTransactionMessage,
  setTransactionMessageFeePayerSigner,
  setTransactionMessageLifetimeUsingBlockhash,
  appendTransactionMessageInstructions,
  signTransactionMessageWithSigners,
  getAddressEncoder,
} from "@solana/kit";
import * as fork from "../src/fork/phoenix.js";

const SO = process.env.PHOENIX_SO_DIR;
const SYMBOL = (process.argv[2] || "SOL").toUpperCase();
const UNITS = process.argv[3] || "1";
const RPC = process.env.SOLANA_MAINNET_RPC_URL || "https://api.mainnet-beta.solana.com";
const ETERNAL = "EtrnLzgbS7nMMy5fbD42kXiUzGg8XQzJ972Xtk1cjWih";
if (!SO) {
  console.error("Set PHOENIX_SO_DIR");
  process.exit(2);
}

const vm = new LiteSVM();
for (const [id, f] of [[fork.EMBER, "phoenix_ember"], [ETERNAL, "phoenix_eternal"], [fork.HAWKEYE, "phoenix_hawkeye"]]) vm.addProgram(address(id), new Uint8Array(readFileSync(`${SO}/${f}.so`)));
const programs = new Set([fork.EMBER, fork.HAWKEYE, ETERNAL]);

async function rpc(method, params) {
  const r = await fetch(RPC, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }) });
  const j = await r.json();
  if (j.error) throw new Error(`${method}: ${JSON.stringify(j.error)}`);
  return j.result;
}
const loaded = new Set();
/** Copy any mainnet account an instruction names that LiteSVM lacks (what Surfpool does lazily). */
async function ensure(keys) {
  const want = [...new Set(keys.map(String))].filter((k) => !loaded.has(k) && !programs.has(k) && !vm.getAccount(address(k)).exists);
  for (let i = 0; i < want.length; i += 100) {
    const batch = want.slice(i, i + 100);
    const { value } = await rpc("getMultipleAccounts", [batch, { encoding: "base64" }]);
    value.forEach((a, j) => {
      loaded.add(batch[j]);
      if (!a || a.executable) return;
      const data = new Uint8Array(Buffer.from(a.data[0], "base64"));
      vm.setAccount({ address: address(batch[j]), lamports: lamports(BigInt(a.lamports)), data, programAddress: address(a.owner), executable: false, space: BigInt(data.length) });
    });
  }
}
async function send(ixs, feePayer, signers = []) {
  await ensure(ixs.flatMap((ix) => [ix.programAddress, ...ix.accounts.map((a) => a.address)]));
  const byKey = new Map([feePayer, ...signers].map((s) => [s.address, s]));
  const attached = ixs.map((ix) => ({ ...ix, accounts: ix.accounts.map((a) => (byKey.has(a.address) && a.role & 2 ? { ...a, signer: byKey.get(a.address) } : a)) }));
  const msg = appendTransactionMessageInstructions(
    attached,
    setTransactionMessageLifetimeUsingBlockhash({ blockhash: vm.latestBlockhash(), lastValidBlockHeight: 10_000_000n }, setTransactionMessageFeePayerSigner(feePayer, createTransactionMessage({ version: 0 })))
  );
  const res = vm.sendTransaction(await signTransactionMessageWithSigners(msg));
  vm.expireBlockhash();
  if (res instanceof FailedTransactionMetadata) throw new Error(`${res.err().toString()}\n  ${res.meta().logs().slice(-12).join("\n  ")}`);
  return res.logs();
}

const ex = await fork.exchangeKeys();
const admin = await generateKeyPairSigner();
const me = await generateKeyPairSigner();
for (const k of [admin, me]) vm.airdrop(k.address, lamports(100_000_000_000n));
const t = await fork.traderAddresses(ex, me.address);
console.log(`exchange ${ex.globalConfigurationAddress}; ${Object.keys(ex.markets).length} markets; trader ${t.traderAccount}`);

// 1. The fork's authority.
await ensure([ex.globalConfigurationAddress, ex.usdcMint, ex.canonicalMint]);
const gc = vm.getAccount(address(ex.globalConfigurationAddress));
vm.setAccount({ address: address(ex.globalConfigurationAddress), ...gc, data: new Uint8Array(fork.withForkAuthority(gc.data, admin.address, fork.restartSlotOf(vm.getAccount(address(fork.LAST_RESTART_SYSVAR)).data))) });
console.log("  ✓ fork authority set");

// 2. Test USDC in our wallet (on Surfpool: surfnet_setTokenAccount).
const usdcAtoms = 50_000n * 1_000_000n;
const ta = Buffer.alloc(165);
Buffer.from(getAddressEncoder().encode(address(ex.usdcMint))).copy(ta, 0);
Buffer.from(getAddressEncoder().encode(me.address)).copy(ta, 32);
ta.writeBigUInt64LE(usdcAtoms, 64);
ta[108] = 1;
vm.setAccount({ address: address(t.usdcTokenAccount), lamports: lamports(2_039_280n), data: new Uint8Array(ta), programAddress: address("TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA"), executable: false, space: 165n });

// 3. Onboard, one instruction at a time so a failure names its step.
const names = ["create collateral account", "USDC -> Phoenix collateral (Ember)", "register trader", "switch trader on (fork authority)", "deposit collateral"];
const ixs = fork.onboardIxs(ex, t, admin.address, usdcAtoms);
for (let i = 0; i < ixs.length; i++) {
  try {
    await send([ixs[i]], me, [admin]);
    console.log(`  ✓ ${names[i]}`);
  } catch (e) {
    console.log(`  ✗ ${names[i]}\n  ${e.message}`);
    process.exit(1);
  }
}

// 4. A short against the real book.
const stats = await (await fetch(`${fork.PHOENIX_API}/v1/markets/stats/latest`)).json();
const row = Array.isArray(stats) ? stats.find((s) => s.symbol === SYMBOL) : stats[SYMBOL];
const mark = Number(row?.mark_price) || null;
const limit = mark ? (mark * 0.95).toFixed(2) : "0.01";
try {
  await send([fork.marketOrderIx(ex, t, SYMBOL, "sell", UNITS, limit)], me);
  console.log(`  ✓ sold ${UNITS} ${SYMBOL}-PERP (limit $${limit}, mark ${mark ?? "?"})`);
  const tr = fork.positionsOf(vm.getAccount(address(t.traderAccount)).data);
  console.log(JSON.stringify(tr, (k, v) => (typeof v === "bigint" ? v.toString() : v)).slice(0, 1500));
} catch (e) {
  console.log(`  ✗ market order\n  ${e.message}`);
  process.exit(1);
}
console.log("\nPASSED: a fresh trader can be switched on and trade on a copy of mainnet Phoenix.");
