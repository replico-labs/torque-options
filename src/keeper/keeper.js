/**
 * The vault hedge keeper: reads the vault, its series and its Phoenix
 * account, runs the policy (src/keeper/policy.js) and builds the
 * transactions, each signed by the hedger key:
 *   1. margin top-up: hedge_fund, then Ember deposit and Phoenix deposit
 *      through hedge_cpi (the program pins them to the vault's own accounts)
 *   2. the perp trade: a Phoenix market order through hedge_cpi, with a
 *      worst-price limit.
 * Withdrawing spare margin is returned as a request for the admin.
 *
 * Chain access is passed in, so the same code runs against an RPC node or
 * LiteSVM:
 *   chain.getAccount(address: string) -> Uint8Array | Buffer | null
 *   chain.slot() -> number
 */
import { PublicKey } from "@solana/web3.js";
import * as rise from "@ellipsis-labs/rise";
import * as P from "../program/client.js";
import { plan as makePlan } from "./policy.js";

const E6 = 1e6;
const isSignerRole = (r) => r === 2 || r === 3; // kit AccountRole: READONLY_SIGNER 2, WRITABLE_SIGNER 3
const isWritableRole = (r) => r === 1 || r === 3;

/** A Phoenix SDK (kit) instruction as the {programId, keys, data} hedgeCpi wraps. */
export const toInner = (ix) => ({
  programId: new PublicKey(ix.programAddress),
  keys: ix.accounts.map((a) => ({ pubkey: new PublicKey(a.address), isSigner: isSignerRole(a.role), isWritable: isWritableRole(a.role) })),
  data: Buffer.from(ix.data),
});

/**
 * Everything the keeper needs to know about the deployment.
 *   usdcMint   the vault's USDC mint
 *   hedger     the hedger public key (signs everything the keeper sends)
 *   exchange   Phoenix exchange addresses, as the SDK's *Resolved builders take them
 *   market     { symbol, asset, orderbook, spline, assetId, baseLotDecimals, tickSize }
 *   series     addresses of this market's series accounts (the runtime finds them)
 */
export function keeperContext({ usdcMint, hedger, exchange, market, series = [] }) {
  const mint = new PublicKey(usdcMint);
  const vault = P.vaultPda(mint);
  return {
    usdcMint: mint,
    hedger: new PublicKey(hedger),
    vault,
    hedgeUsdc: P.hedgeUsdcPda(vault),
    usdcVault: P.usdcVaultPda(vault),
    exchange,
    market: { ...market, lotSize: 10 ** -market.baseLotDecimals },
    series,
    traderAccount: null,
    phoenixAta: null,
  };
}

/** Fills in the vault's derived Phoenix addresses (async in the SDK). */
export async function resolvePhoenix(ctx) {
  ctx.traderAccount = await rise.deriveTraderAddresses(ctx.vault.toBase58(), 0, 0).traderAccount();
  ctx.phoenixAta = await rise.getPhoenixTraderTokenAccountAddress(ctx.vault.toBase58(), ctx.exchange.canonicalMint);
  return ctx;
}

const tokenAmount = (buf) => (buf ? Number(Buffer.from(buf).readBigUInt64LE(64)) / E6 : 0);

/** The vault's state as the policy needs it. */
export function readState(chain, ctx) {
  const v = P.decodeVault(chain.getAccount(ctx.vault.toBase58()));
  const usdc = tokenAmount(chain.getAccount(ctx.usdcVault.toBase58()));
  const hedgeUsdc = tokenAmount(chain.getAccount(ctx.hedgeUsdc.toBase58()));
  const posted = Number(v.hedgePosted) / E6;
  const reserved = Number(v.totalReserved) / E6;
  const free = Math.max(0, usdc - reserved);
  const nav = usdc + posted - reserved;
  // hedge_fund may add up to the cap, from free USDC; USDC already in the hedge account can go straight in.
  const fundable = Math.max(0, Math.min(free, (nav * v.maxHedgeBps) / 10_000 - posted));
  const series = ctx.series
    .map((a) => chain.getAccount(String(a)))
    .filter(Boolean)
    .map((d) => P.decodeSeries(d))
    .filter((s) => s.asset === ctx.market.asset);

  const raw = chain.getAccount(ctx.traderAccount);
  let perp = { base: 0, collateral: 0, virtualQuote: 0 };
  let lastDepositSlot = 0;
  if (raw) {
    const t = rise.decodeTrader(new Uint8Array(raw));
    const e = t.positions.entries.find((x) => String(x.key) === String(ctx.market.assetId));
    perp = {
      base: e ? Number(e.value.baseLotPosition) / 10 ** ctx.market.baseLotDecimals : 0,
      collateral: Number(t.state.quoteLotCollateral) / E6,
      virtualQuote: e ? Number(e.value.virtualQuoteLotPosition) / E6 : 0,
    };
    lastDepositSlot = Number(t.lastDepositSlot);
  }
  return { vault: v, usdc, hedgeUsdc, posted, nav, free, fundable, series, perp, lastDepositSlot, registered: !!raw };
}

/** Wraps a Phoenix/Ember SDK instruction in hedge_cpi, signed by the hedger. */
const viaVault = (ctx, ix) => P.hedgeCpi({ signer: ctx.hedger, usdcMint: ctx.usdcMint, inner: toInner(ix) });

const e6 = (usd) => BigInt(Math.round(usd * E6));

/** Margin top-up: vault -> hedge account (if needed) -> Ember -> Phoenix. */
export function topUpIxs(ctx, state, amountUsd) {
  const amount = e6(amountUsd);
  const ixs = [];
  const short = amount - e6(state.hedgeUsdc);
  if (short > 0n) ixs.push(P.hedgeFund({ signer: ctx.hedger, usdcMint: ctx.usdcMint, amount: short }));
  const dep = rise.buildDepositIxsResolved({
    exchange: ctx.exchange,
    feePayer: ctx.hedger.toBase58(),
    trader: { authority: ctx.vault.toBase58(), traderAccount: ctx.traderAccount, usdcTokenAccount: ctx.hedgeUsdc.toBase58(), phoenixTokenAccount: ctx.phoenixAta },
    amount,
  });
  ixs.push(viaVault(ctx, dep.named.emberDeposit), viaVault(ctx, dep.named.depositFunds));
  return ixs;
}

/** The perp trade, as an immediate market order with a worst-price limit (partial fills allowed). */
export function tradeIx(ctx, trade) {
  const order = rise.buildPlaceMarketOrderIxResolved({
    exchange: ctx.exchange,
    market: { marketAddress: ctx.market.orderbook, splineCollection: ctx.market.spline },
    trader: { authority: ctx.vault.toBase58(), traderAccount: ctx.traderAccount },
    orderPacket: rise.buildMarketOrderPacketFromMarketParams(
      { side: trade.side === "buy" ? rise.Side.Bid : rise.Side.Ask, priceLimitUsd: trade.limitPrice.toFixed(6), baseUnits: String(trade.size), minBaseUnitsToFill: String(ctx.market.lotSize) },
      { tickSize: ctx.market.tickSize, baseLotsDecimals: ctx.market.baseLotDecimals }
    ),
  });
  return viaVault(ctx, order);
}

/**
 * One keeper step: state -> plan -> transactions (each an instruction list).
 *   inputs { spot, mark, vol, now }  (now in unix seconds)
 */
export function step(chain, ctx, inputs, cfg = {}) {
  const state = readState(chain, ctx);
  if (!state.registered) throw new Error("the vault has no Phoenix trader account yet (admin: register and activate it)");
  const p = makePlan({
    series: state.series,
    perp: state.perp,
    spot: inputs.spot,
    mark: inputs.mark ?? inputs.spot,
    vol: inputs.vol,
    now: inputs.now,
    market: ctx.market,
    margin: { headroom: state.fundable + state.hedgeUsdc },
    slot: chain.slot(),
    lastDepositSlot: state.lastDepositSlot,
    cfg,
  });
  const txs = [];
  if (p.topUp > 0) txs.push({ what: `top up ${p.topUp.toFixed(2)} USDC`, ixs: topUpIxs(ctx, state, p.topUp) });
  if (p.trade) txs.push({ what: `${p.trade.side} ${p.trade.size} ${ctx.market.symbol} perp (limit ${p.trade.limitPrice.toFixed(2)})`, ixs: [tradeIx(ctx, p.trade)] });
  return { state, plan: p, txs };
}
