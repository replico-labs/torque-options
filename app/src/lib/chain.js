/** Reads the vault, markets, series and the user's positions from devnet. */
import { Connection, PublicKey } from "@solana/web3.js";
import { getAssociatedTokenAddressSync, TOKEN_PROGRAM_ID as TOKEN_PROGRAM } from "@solana/spl-token";
import bs58 from "bs58";
import * as P from "../../../src/program/client.js";
import { RPC_URL, DEPLOY } from "./config.js";

export const connection = new Connection(RPC_URL, "confirmed");
export const vault = new PublicKey(DEPLOY.vault);
export const usdcMint = new PublicKey(DEPLOY.usdcMint);
export const shareMint = P.shareMintPda(vault);
export const ata = (owner, mint = usdcMint) => getAssociatedTokenAddressSync(mint, owner, true);
export { P };

const E6 = 1e6;
const n6 = (x) => Number(x) / E6;

const byDisc = (name, extra = []) => [{ memcmp: { offset: 0, bytes: bs58.encode(P.accountDisc(name)) } }, ...extra];
const at = (offset, key) => ({ memcmp: { offset, bytes: key.toBase58() } });
const programAccounts = (name, extra) => connection.getProgramAccounts(P.PROGRAM_ID, { filters: byDisc(name, extra) });

async function tokenBalance(addr) {
  try {
    return Number((await connection.getTokenAccountBalance(addr)).value.amount) / E6;
  } catch {
    return 0;
  }
}

/** The vault in USD numbers. */
export async function readVault() {
  const [info, balance, supply] = await Promise.all([connection.getAccountInfo(vault), tokenBalance(P.usdcVaultPda(vault)), connection.getTokenSupply(shareMint)]);
  const v = P.decodeVault(info.data);
  const reserved = n6(v.totalReserved);
  const hedgePosted = n6(v.hedgePosted);
  const shares = Number(supply.value.amount) / 10 ** supply.value.decimals;
  const nav = balance + hedgePosted - reserved;
  return {
    raw: v,
    balance,
    reserved,
    hedgePosted,
    nav,
    free: balance - reserved,
    shares,
    sharePrice: shares > 0 ? nav / shares : 1,
    shareDecimals: supply.value.decimals,
    utilisation: balance > 0 ? reserved / balance : 0,
    maxReserved: v.maxReservedBps / 10_000,
    seriesCap: n6(v.seriesCap),
    saleCutoffSecs: Number(v.saleCutoffSecs),
    disputeWindowSecs: Number(v.disputeWindowSecs),
    paused: v.paused,
    hedgeLive: !v.hedger.equals(PublicKey.default),
    maxHedge: v.maxHedgeBps / 10_000,
  };
}

export async function readMarkets() {
  return (await programAccounts("Market", [at(8, vault)])).map(({ pubkey, account }) => {
    const m = P.decodeMarket(account.data);
    return { address: pubkey.toBase58(), asset: m.asset, enabled: m.enabled, reserved: n6(m.reserved), cap: n6(m.reserveCap) };
  });
}

const seriesView = (address, s) => ({
  address,
  asset: s.asset,
  kind: s.kind,
  strike: n6(s.strike),
  cap: n6(s.cap),
  expiry: Number(s.expiry),
  openQty: n6(s.openQty),
  writtenQty: n6(s.writtenQty),
  reserved: n6(s.reserved),
  settled: s.settled,
  settlePrice: n6(s.settlePrice),
  settledAt: Number(s.settledAt),
  window: { start: Number(s.windowStart), end: Number(s.windowEnd) },
  key: { asset: s.asset, kind: s.kind, strike: s.strike, cap: s.cap, expiry: s.expiry },
});

export async function readSeries() {
  return (await programAccounts("Series", [at(8, vault)])).map(({ pubkey, account }) => seriesView(pubkey.toBase58(), P.decodeSeries(account.data)));
}

/** The user's bought options (Position) and written options (Written), joined with their series. */
export async function readPortfolio(owner) {
  const [positions, written, series] = await Promise.all([programAccounts("Position", [at(8, owner)]), programAccounts("Written", [at(8, owner)]), readSeries()]);
  const bySeries = new Map(series.map((s) => [s.address, s]));
  const bought = positions
    .map(({ pubkey, account }) => {
      const p = P.decodePosition(account.data);
      return { address: pubkey.toBase58(), series: bySeries.get(p.series.toBase58()), qty: n6(p.qty), premiumPaid: n6(p.premiumPaid) };
    })
    .filter((p) => p.series);
  const wrote = written
    .map(({ pubkey, account }) => {
      const w = P.decodeWritten(account.data);
      return { address: pubkey.toBase58(), series: bySeries.get(w.series.toBase58()), qty: n6(w.qty), collateral: n6(w.collateral), premiumReceived: n6(w.premiumReceived) };
    })
    .filter((w) => w.series);
  const lockedRaw = await programAccounts("Locked", [at(8, owner)]).catch(() => []);
  const locked = lockedRaw
    .map(({ pubkey, account }) => {
      const l = P.decodeLocked(account.data);
      return { address: pubkey.toBase58(), series: bySeries.get(l.series.toBase58()), qty: n6(l.qty), premiumReceived: n6(l.premiumReceived) };
    })
    .filter((l) => l.series);
  return { bought, written: wrote, locked };
}

/** A market's test token (for covered calls), or null if it has none yet. */
const mintCache = new Map();
export async function assetMint(asset) {
  if (mintCache.has(asset)) return mintCache.get(asset);
  const info = await connection.getAccountInfo(P.assetMintPda(vault, asset));
  const mint = info ? P.decodeAssetMint(info.data).mint : null;
  if (mint) mintCache.set(asset, mint);
  return mint;
}

/** Tokens of `mint` the owner holds (6 decimals). */
export const tokenBalanceOf = (owner, mint) => tokenBalance(ata(owner, mint));

/** Every market's test token, as mint -> asset (read once from the vault's AssetMint accounts). */
let tokenMints = null;
async function testTokenMints() {
  if (tokenMints) return tokenMints;
  const list = await connection.getProgramAccounts(P.PROGRAM_ID, { filters: byDisc("AssetMint", [{ memcmp: { offset: 8, bytes: vault.toBase58() } }]) });
  const map = new Map(list.map((x) => P.decodeAssetMint(x.account.data)).map((d) => [d.mint.toBase58(), d.asset]));
  if (map.size) tokenMints = map;
  return map;
}

/** Test tokens the owner holds, { BTC: 0.05, ... }, largest first. */
async function readTestTokens(owner) {
  try {
    const [mints, { value }] = await Promise.all([testTokenMints(), connection.getParsedTokenAccountsByOwner(owner, { programId: TOKEN_PROGRAM })]);
    const out = {};
    for (const a of value) {
      const info = a.account.data.parsed?.info;
      const asset = info && mints.get(info.mint);
      const n = Number(info?.tokenAmount?.uiAmount ?? 0);
      if (asset && n > 0) out[asset] = (out[asset] ?? 0) + n;
    }
    return out;
  } catch {
    return {};
  }
}

export async function readBalances(owner) {
  const [sol, usdc, shares, tokens] = await Promise.all([connection.getBalance(owner), tokenBalance(ata(owner)), tokenBalance(ata(owner, shareMint)), readTestTokens(owner)]);
  return { sol: sol / 1e9, usdc, shares, tokens };
}

/** Recent signatures touching an account (for "Tx ↗" links). */
export async function recentSignatures(address, limit = 10) {
  return connection.getSignaturesForAddress(new PublicKey(address), { limit });
}
