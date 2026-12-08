/**
 * Client for the torque_options program: PDAs, instruction builders, the
 * signed-message formats (byte-for-byte the same as programs/.../sig.rs) and
 * account decoders. Builds @solana/web3.js instructions, which wallets sign.
 *
 * Anchor's wire format, written out so no IDL toolchain is needed:
 * instruction data = sha256("global:<name>")[0..8] ++ borsh args;
 * account data = sha256("account:<Name>")[0..8] ++ borsh fields.
 */
import { sha256 } from "@noble/hashes/sha2.js";
import { Buffer } from "buffer";
import { PublicKey, TransactionInstruction, SystemProgram, SYSVAR_INSTRUCTIONS_PUBKEY, Ed25519Program } from "@solana/web3.js";
import { TOKEN_PROGRAM_ID } from "@solana/spl-token";
import { ed25519 } from "@noble/curves/ed25519";

export const PROGRAM_ID = new PublicKey(globalThis.process?.env?.TORQUE_PROGRAM_ID || "FFrRdbCZNDkMH2RyEanQvYCXPE4LGqrJ2uwozkHse1dw");
export const KIND = { put: 0, call: 1, covered: 2 };
const KIND_NAME = ["put", "call", "covered"];
export const UNIT = 1_000_000n;

const sha = (s) => Buffer.from(sha256(typeof s === "string" ? new TextEncoder().encode(s) : s));
const disc = (name) => sha(`global:${name}`).subarray(0, 8);
export const accountDisc = (name) => sha(`account:${name}`).subarray(0, 8);

// ---- little-endian encoding -------------------------------------------------
const u8 = (v) => Buffer.from([v]);
const u16 = (v) => {
  const b = Buffer.alloc(2);
  b.writeUInt16LE(v);
  return b;
};
const u64 = (v) => {
  const b = Buffer.alloc(8);
  b.writeBigUInt64LE(BigInt(v));
  return b;
};
const i64 = (v) => {
  const b = Buffer.alloc(8);
  b.writeBigInt64LE(BigInt(v));
  return b;
};
const bool = (v) => u8(v ? 1 : 0);
const pk = (p) => new PublicKey(p).toBuffer();

/** An asset symbol as the program's 8-byte field ("SOL" -> SOL\0\0\0\0\0). */
export function assetBytes(symbol) {
  const b = Buffer.alloc(8);
  const s = Buffer.from(String(symbol).toUpperCase(), "ascii");
  if (s.length > 8) throw new RangeError(`asset symbol longer than 8 bytes: ${symbol}`);
  s.copy(b);
  return b;
}

// ---- PDAs ---------------------------------------------------------------------
const pda = (seeds) => PublicKey.findProgramAddressSync(seeds, PROGRAM_ID)[0];
export const vaultPda = (usdcMint) => pda([Buffer.from("vault"), pk(usdcMint)]);
export const usdcVaultPda = (vault) => pda([Buffer.from("usdc"), pk(vault)]);
export const shareMintPda = (vault) => pda([Buffer.from("shares"), pk(vault)]);
export const escrowPda = (vault) => pda([Buffer.from("escrow"), pk(vault)]);
export const marketPda = (vault, asset) => pda([Buffer.from("market"), pk(vault), assetBytes(asset)]);
export const seriesPda = (vault, key) =>
  pda([Buffer.from("series"), pk(vault), assetBytes(key.asset), u8(KIND[key.kind] ?? key.kind), u64(key.strike), u64(key.cap ?? 0), i64(key.expiry)]);
export const positionPda = (series, owner) => pda([Buffer.from("position"), pk(series), pk(owner)]);
export const writtenPda = (series, writer) => pda([Buffer.from("written"), pk(series), pk(writer)]);
export const noncePda = (vault, nonce) => pda([Buffer.from("nonce"), pk(vault), u64(nonce)]);
export const hedgeUsdcPda = (vault) => pda([Buffer.from("hedge_usdc"), pk(vault)]);
export const assetMintPda = (vault, asset) => pda([Buffer.from("asset_mint"), pk(vault), assetBytes(asset)]);
export const lockedPda = (vault, asset) => pda([Buffer.from("locked"), pk(vault), assetBytes(asset)]);
export const inventoryPda = (vault, asset) => pda([Buffer.from("inventory"), pk(vault), assetBytes(asset)]);
export const lockedPositionPda = (series, writer) => pda([Buffer.from("locked_pos"), pk(series), pk(writer)]);

// ---- argument encoders ----------------------------------------------------------
const encConfig = (c) =>
  Buffer.concat([pk(c.quoteSigner), pk(c.oracleSigner), u16(c.maxReservedBps), u64(c.seriesCap), i64(c.saleCutoffSecs), i64(c.disputeWindowSecs)]);
const encKey = (k) => Buffer.concat([assetBytes(k.asset), u8(KIND[k.kind] ?? k.kind), u64(k.strike), u64(k.cap ?? 0), i64(k.expiry)]);
const encQuote = (q) => Buffer.concat([u64(q.qty), u64(q.amount), u64(q.limit), i64(q.validUntil), u64(q.nonce)]);

const meta = (pubkey, isWritable = false, isSigner = false) => ({ pubkey: new PublicKey(pubkey), isWritable, isSigner });
const ix = (keys, data) => new TransactionInstruction({ programId: PROGRAM_ID, keys, data });

// ---- signed messages (must match sig.rs) -------------------------------------------
const TAG = { buy: "TQBUY001", sell: "TQSEL001", settle: "TQSET001", write: "TQWRT001", cover: "TQCOV001", lock: "TQLCK001" };

export function quoteMessage({ side, vault, trader, key, qty, amount, validUntil, nonce }) {
  return Buffer.concat([
    Buffer.from(TAG[side], "ascii"),
    PROGRAM_ID.toBuffer(),
    pk(vault),
    pk(trader),
    assetBytes(key.asset),
    u8(KIND[key.kind] ?? key.kind),
    u64(key.strike),
    u64(key.cap ?? 0),
    i64(key.expiry),
    u64(qty),
    u64(amount),
    i64(validUntil),
    u64(nonce),
  ]);
}

export function settleMessage({ vault, series, price, windowStart, windowEnd }) {
  return Buffer.concat([Buffer.from(TAG.settle, "ascii"), PROGRAM_ID.toBuffer(), pk(vault), pk(series), u64(price), i64(windowStart), i64(windowEnd)]);
}

/** Signs `message` with a 32-byte Ed25519 seed (or a 64-byte Solana secret key). */
export function sign(secret, message) {
  const seed = secret.length === 64 ? secret.subarray(0, 32) : secret;
  return Buffer.from(ed25519.sign(message, seed));
}

/** The Ed25519 verify instruction that must come right before buy/sell/settle. */
export const ed25519Ix = ({ publicKey, message, signature }) => Ed25519Program.createInstructionWithPublicKey({ publicKey: pk(publicKey), message, signature });

// ---- instructions ------------------------------------------------------------------
export function initVault({ admin, usdcMint, config }) {
  const vault = vaultPda(usdcMint);
  return ix(
    [meta(admin, true, true), meta(usdcMint), meta(vault, true), meta(usdcVaultPda(vault), true), meta(shareMintPda(vault), true), meta(escrowPda(vault), true), meta(TOKEN_PROGRAM_ID), meta(SystemProgram.programId)],
    Buffer.concat([disc("init_vault"), encConfig(config)])
  );
}

export function addMarket({ admin, vault, asset, reserveCap }) {
  return ix([meta(admin, true, true), meta(vault), meta(marketPda(vault, asset), true), meta(SystemProgram.programId)], Buffer.concat([disc("add_market"), assetBytes(asset), u64(reserveCap)]));
}
export function updateMarket({ admin, vault, asset, enabled, reserveCap }) {
  return ix([meta(admin, false, true), meta(vault), meta(marketPda(vault, asset), true)], Buffer.concat([disc("update_market"), bool(enabled), u64(reserveCap)]));
}

const adminIx = (name, args) => ({ admin, vault }) => ix([meta(admin, false, true), meta(vault, true)], Buffer.concat([disc(name), args]));
export const updateConfig = ({ admin, vault, config }) => adminIx("update_config", encConfig(config))({ admin, vault });
export const setPaused = ({ admin, vault, paused }) => adminIx("set_paused", bool(paused))({ admin, vault });

function lpIx(name, { user, usdcMint, userUsdc, userShares, amount }) {
  const vault = vaultPda(usdcMint);
  return ix(
    [meta(user, false, true), meta(vault), meta(usdcVaultPda(vault), true), meta(shareMintPda(vault), true), meta(userUsdc, true), meta(userShares, true), meta(TOKEN_PROGRAM_ID)],
    Buffer.concat([disc(name), u64(amount)])
  );
}
export const deposit = (a) => lpIx("deposit", a);
export const withdraw = (a) => lpIx("withdraw", { ...a, amount: a.shares });

export function buy({ buyer, usdcMint, buyerUsdc, key, quote }) {
  const vault = vaultPda(usdcMint);
  const series = seriesPda(vault, key);
  return ix(
    [
      meta(buyer, true, true),
      meta(vault, true),
      meta(marketPda(vault, key.asset), true),
      meta(series, true),
      meta(positionPda(series, buyer), true),
      meta(noncePda(vault, quote.nonce), true),
      meta(buyerUsdc, true),
      meta(usdcVaultPda(vault), true),
      meta(SYSVAR_INSTRUCTIONS_PUBKEY),
      meta(TOKEN_PROGRAM_ID),
      meta(SystemProgram.programId),
    ],
    Buffer.concat([disc("buy"), encKey(key), encQuote(quote)])
  );
}

export function sell({ owner, usdcMint, ownerUsdc, key, quote }) {
  const vault = vaultPda(usdcMint);
  const series = seriesPda(vault, key);
  return ix(
    [
      meta(owner, true, true),
      meta(vault, true),
      meta(series, true),
      meta(marketPda(vault, key.asset), true),
      meta(positionPda(series, owner), true),
      meta(noncePda(vault, quote.nonce), true),
      meta(ownerUsdc, true),
      meta(usdcVaultPda(vault), true),
      meta(SYSVAR_INSTRUCTIONS_PUBKEY),
      meta(TOKEN_PROGRAM_ID),
      meta(SystemProgram.programId),
    ],
    Buffer.concat([disc("sell"), encQuote(quote)])
  );
}

export function settle({ caller, usdcMint, key, price, windowStart, windowEnd }) {
  const vault = vaultPda(usdcMint);
  return ix([meta(caller, false, true), meta(vault, true), meta(seriesPda(vault, key), true), meta(marketPda(vault, key.asset), true), meta(SYSVAR_INSTRUCTIONS_PUBKEY)], Buffer.concat([disc("settle"), u64(price), i64(windowStart), i64(windowEnd)]));
}

export function claim({ owner, usdcMint, ownerUsdc, key }) {
  const vault = vaultPda(usdcMint);
  const series = seriesPda(vault, key);
  return ix(
    [meta(owner, true, true), meta(vault, true), meta(series, true), meta(marketPda(vault, key.asset), true), meta(positionPda(series, owner), true), meta(ownerUsdc, true), meta(usdcVaultPda(vault), true), meta(TOKEN_PROGRAM_ID)],
    disc("claim")
  );
}

/** Write (sell) options to the vault; the writer locks the worst case in escrow. */
export function write({ writer, usdcMint, writerUsdc, key, quote }) {
  const vault = vaultPda(usdcMint);
  const series = seriesPda(vault, key);
  return ix(
    [
      meta(writer, true, true),
      meta(vault),
      meta(marketPda(vault, key.asset)),
      meta(series, true),
      meta(writtenPda(series, writer), true),
      meta(noncePda(vault, quote.nonce), true),
      meta(writerUsdc, true),
      meta(usdcVaultPda(vault), true),
      meta(escrowPda(vault), true),
      meta(SYSVAR_INSTRUCTIONS_PUBKEY),
      meta(TOKEN_PROGRAM_ID),
      meta(SystemProgram.programId),
    ],
    Buffer.concat([disc("write"), encKey(key), encQuote(quote)])
  );
}

/** Writer buys back (covers) written options at a signed ask: the stop-loss. */
export function cover({ writer, usdcMint, writerUsdc, key, quote }) {
  const vault = vaultPda(usdcMint);
  const series = seriesPda(vault, key);
  return ix(
    [
      meta(writer, true, true),
      meta(vault),
      meta(series, true),
      meta(writtenPda(series, writer), true),
      meta(noncePda(vault, quote.nonce), true),
      meta(writerUsdc, true),
      meta(usdcVaultPda(vault), true),
      meta(escrowPda(vault), true),
      meta(SYSVAR_INSTRUCTIONS_PUBKEY),
      meta(TOKEN_PROGRAM_ID),
      meta(SystemProgram.programId),
    ],
    Buffer.concat([disc("cover"), encQuote(quote)])
  );
}

export function claimWritten({ caller, writer, usdcMint, writerUsdc, key }) {
  const vault = vaultPda(usdcMint);
  const series = seriesPda(vault, key);
  return ix(
    [meta(caller ?? writer, false, true), meta(writer, true), meta(vault), meta(series, true), meta(writtenPda(series, writer), true), meta(writerUsdc, true), meta(usdcVaultPda(vault), true), meta(escrowPda(vault), true), meta(TOKEN_PROGRAM_ID)],
    disc("claim_written")
  );
}

// ---- account decoders ---------------------------------------------------------------
class Reader {
  constructor(buf, name) {
    if (!accountDisc(name).equals(buf.subarray(0, 8))) throw new Error(`not a ${name} account`);
    this.b = buf;
    this.o = 8;
  }
  pk() {
    const v = new PublicKey(this.b.subarray(this.o, this.o + 32));
    this.o += 32;
    return v;
  }
  u8() {
    return this.b[this.o++];
  }
  u16() {
    const v = this.b.readUInt16LE(this.o);
    this.o += 2;
    return v;
  }
  u64() {
    const v = this.b.readBigUInt64LE(this.o);
    this.o += 8;
    return v;
  }
  i64() {
    const v = this.b.readBigInt64LE(this.o);
    this.o += 8;
    return v;
  }
  bytes(n) {
    const v = this.b.subarray(this.o, this.o + n);
    this.o += n;
    return v;
  }
}

// ---- the vault's Phoenix hedge --------------------------------------------------------
export function initHedge({ admin, usdcMint, hedger, phoenixProgram, emberProgram, maxHedgeBps }) {
  const vault = vaultPda(usdcMint);
  return ix(
    [meta(admin, true, true), meta(vault, true), meta(usdcMint), meta(hedgeUsdcPda(vault), true), meta(TOKEN_PROGRAM_ID), meta(SystemProgram.programId)],
    Buffer.concat([disc("init_hedge"), pk(hedger), pk(phoenixProgram), pk(emberProgram), u16(maxHedgeBps)])
  );
}
export const setHedge = ({ admin, vault, hedger, maxHedgeBps }) => adminIx("set_hedge", Buffer.concat([pk(hedger), u16(maxHedgeBps)]))({ admin, vault });

const hedgeMove = (name, args) => {
  const vault = vaultPda(args.usdcMint);
  return ix([meta(args.signer, false, true), meta(vault, true), meta(usdcVaultPda(vault), true), meta(hedgeUsdcPda(vault), true), meta(TOKEN_PROGRAM_ID)], Buffer.concat([disc(name), u64(args.amount), ...(name === "hedge_return" ? [bool(args.close)] : [])]));
};
/** Vault USDC -> the hedge account (admin or hedger; capped at max_hedge_bps of NAV). */
export const hedgeFund = (a) => hedgeMove("hedge_fund", a);
/** Hedge account -> vault USDC. `close` (admin): everything, and write off what didn't come back. */
export const hedgeReturn = (a) => hedgeMove("hedge_return", { close: false, ...a });

/** Admin: lets Ember's state take `amount` of the vault's Phoenix collateral (before an Ember withdraw). */
export function hedgeApprove({ admin, usdcMint, source, delegate, amount }) {
  const vault = vaultPda(usdcMint);
  return ix([meta(admin, false, true), meta(vault), meta(source, true), meta(delegate), meta(TOKEN_PROGRAM_ID)], Buffer.concat([disc("hedge_approve"), u64(amount)]));
}

/**
 * Wraps a Phoenix (or Ember) instruction so the vault PDA signs it. `inner`
 * is the instruction as it would be sent directly, with the vault as its
 * authority; the vault's signer flag is cleared here and set by the program.
 */
export function hedgeCpi({ signer, usdcMint, inner }) {
  const vault = vaultPda(usdcMint);
  const target = new PublicKey(inner.programId);
  const keys = [
    meta(signer, false, true),
    meta(vault),
    meta(target),
    ...inner.keys.map((k) => ({ pubkey: new PublicKey(k.pubkey), isWritable: !!k.isWritable, isSigner: new PublicKey(k.pubkey).equals(vault) ? false : !!k.isSigner })),
  ];
  const data = Buffer.from(inner.data);
  const len = Buffer.alloc(4);
  len.writeUInt32LE(data.length);
  return ix(keys, Buffer.concat([disc("hedge_cpi"), len, data]));
}

export function decodeVault(data) {
  const r = new Reader(Buffer.from(data), "Vault");
  return {
    admin: r.pk(),
    quoteSigner: r.pk(),
    oracleSigner: r.pk(),
    usdcMint: r.pk(),
    usdcVault: r.pk(),
    shareMint: r.pk(),
    totalReserved: r.u64(),
    maxReservedBps: r.u16(),
    seriesCap: r.u64(),
    saleCutoffSecs: r.i64(),
    disputeWindowSecs: r.i64(),
    paused: r.u8() === 1,
    ...(r.u8(), r.u8(), r.u8(), { escrow: r.pk() }),
    ...(r.u8(), {
      hedger: r.pk(),
      phoenixProgram: r.pk(),
      emberProgram: r.pk(),
      hedgeUsdc: r.pk(),
      hedgeUsdcBump: r.u8(),
      hedgePosted: r.u64(),
      maxHedgeBps: r.u16(),
    }),
  };
}

export function decodeMarket(data) {
  const r = new Reader(Buffer.from(data), "Market");
  return { vault: r.pk(), asset: r.bytes(8).toString("ascii").replace(/\0+$/, ""), enabled: r.u8() === 1, reserved: r.u64(), reserveCap: r.u64() };
}

export function decodeSeries(data) {
  const r = new Reader(Buffer.from(data), "Series");
  return {
    vault: r.pk(),
    asset: r.bytes(8).toString("ascii").replace(/\0+$/, ""),
    kind: KIND_NAME[r.u8()] ?? "unknown",
    strike: r.u64(),
    cap: r.u64(),
    expiry: r.i64(),
    openQty: r.u64(),
    reserved: r.u64(),
    settled: r.u8() === 1,
    settlePrice: r.u64(),
    settledAt: r.i64(),
    windowStart: r.i64(),
    windowEnd: r.i64(),
    ...(r.u8(), { writtenQty: r.u64() }),
  };
}

export function decodeWritten(data) {
  const r = new Reader(Buffer.from(data), "Written");
  return { writer: r.pk(), series: r.pk(), qty: r.u64(), collateral: r.u64(), premiumReceived: r.u64() };
}

export function decodePosition(data) {
  const r = new Reader(Buffer.from(data), "Position");
  return { owner: r.pk(), series: r.pk(), qty: r.u64(), premiumPaid: r.u64() };
}

// ---- covered calls on locked tokens ---------------------------------------------------

/** Admin: link a market to its token and create the vault's locked/inventory accounts. */
export function setAssetMint({ admin, usdcMint, asset, mint }) {
  const vault = vaultPda(usdcMint);
  return ix(
    [
      meta(admin, true, true),
      meta(vault),
      meta(marketPda(vault, asset)),
      meta(mint),
      meta(assetMintPda(vault, asset), true),
      meta(lockedPda(vault, asset), true),
      meta(inventoryPda(vault, asset), true),
      meta(TOKEN_PROGRAM_ID),
      meta(SystemProgram.programId),
    ],
    Buffer.concat([disc("set_asset_mint"), assetBytes(asset)])
  );
}

/** Lock `quote.qty` tokens and write a covered call to the vault; the premium is paid now. */
export function lockAndWrite({ writer, usdcMint, writerTokens, writerUsdc, key, quote }) {
  const vault = vaultPda(usdcMint);
  const k = { ...key, kind: "covered", cap: 0n };
  const series = seriesPda(vault, k);
  return ix(
    [
      meta(writer, true, true),
      meta(vault),
      meta(marketPda(vault, k.asset)),
      meta(assetMintPda(vault, k.asset)),
      meta(series, true),
      meta(lockedPositionPda(series, writer), true),
      meta(noncePda(vault, quote.nonce), true),
      meta(writerTokens, true),
      meta(writerUsdc, true),
      meta(lockedPda(vault, k.asset), true),
      meta(usdcVaultPda(vault), true),
      meta(SYSVAR_INSTRUCTIONS_PUBKEY),
      meta(TOKEN_PROGRAM_ID),
      meta(SystemProgram.programId),
    ],
    Buffer.concat([disc("lock_and_write"), encKey(k), encQuote(quote)])
  );
}

/** After settlement: owed tokens to the vault, the rest back to the writer. Anyone may call. */
export function claimLocked({ caller, writer, usdcMint, writerTokens, key }) {
  const vault = vaultPda(usdcMint);
  const k = { ...key, kind: "covered", cap: 0n };
  const series = seriesPda(vault, k);
  return ix(
    [
      meta(caller ?? writer, false, true),
      meta(writer, true),
      meta(vault),
      meta(series, true),
      meta(assetMintPda(vault, k.asset)),
      meta(lockedPositionPda(series, writer), true),
      meta(writerTokens, true),
      meta(lockedPda(vault, k.asset), true),
      meta(inventoryPda(vault, k.asset), true),
      meta(TOKEN_PROGRAM_ID),
    ],
    disc("claim_locked")
  );
}

export function decodeLocked(data) {
  const r = new Reader(Buffer.from(data), "Locked");
  return { writer: r.pk(), series: r.pk(), qty: r.u64(), premiumReceived: r.u64() };
}

export function decodeAssetMint(data) {
  const r = new Reader(Buffer.from(data), "AssetMint");
  return { vault: r.pk(), asset: r.bytes(8).toString("ascii").replace(/\0+$/, ""), mint: r.pk(), locked: r.pk(), inventory: r.pk() };
}

/** Tokens a settled covered call owes the vault (matches state.rs covered_owed). */
export function coveredOwed(qty, strike, price) {
  qty = BigInt(qty);
  strike = BigInt(strike);
  price = BigInt(price);
  if (price <= strike) return 0n;
  const owed = (qty * (price - strike) + price - 1n) / price;
  return owed < qty ? owed : qty;
}

/** USD with 6 decimals as bigint ("68.25" or 68.25 -> 68250000n). */
export function toE6(x) {
  const s = String(x);
  if (!/^\d+(\.\d+)?$/.test(s)) throw new RangeError(`toE6: expected a non-negative decimal, got ${s}`);
  const [w, f = ""] = s.split(".");
  return BigInt(w) * UNIT + BigInt((f + "000000").slice(0, 6));
}
