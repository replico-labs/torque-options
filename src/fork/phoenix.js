/**
 * Phoenix on a mainnet fork: the accounts, the one-off trader setup and the
 * orders. Shared by the fork setup script, the sync job, the keeper and the
 * offline LiteSVM test, so every path builds the same instructions.
 *
 * On mainnet a new trader is switched on by Phoenix's own authority. On the
 * fork we write our own key into the exchange's authority slots (in the fork's
 * copy of the global configuration only) and switch our trader on ourselves.
 * Nothing here can sign for, or change anything on, the real Phoenix.
 */
import { address, AccountRole, getAddressEncoder } from "@solana/kit";
import * as rise from "@ellipsis-labs/rise";

export const PHOENIX_API = "https://perp-api.phoenix.trade";
export const EMBER = "EMBERpYNE6ehWmXymZZS2skiFmCa9V5dp14e1iduM5qy";
export const HAWKEYE = "RiSeVw3ZjNfsaXPRb4mgaqYaEEt41pNNJoDvVh7pgQj";
export const USDC = "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v";
const TOKEN = "TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA";

/** Mainnet exchange keys and per-market accounts, from Phoenix's public API. */
export async function exchangeKeys(fetchJson = (u) => fetch(u).then((r) => r.json())) {
  const v = await fetchJson(`${PHOENIX_API}/v1/view/exchange`);
  const k = v.keys;
  const markets = {};
  for (const m of v.markets) markets[m.symbol] = { symbol: m.symbol, marketAddress: m.marketPubkey, splineCollection: m.splinePubkey, tickSize: m.tickSize, baseLotsDecimals: m.baseLotsDecimals, status: m.marketStatus, assetId: m.assetId };
  const program = rise.PHOENIX_PROGRAM_ADDRESS;
  return {
    phoenixProgramAddress: program,
    logAuthorityAddress: rise.PHOENIX_LOG_AUTHORITY_ADDRESS,
    globalConfigurationAddress: k.globalConfig,
    perpAssetMap: k.perpAssetMap,
    globalTraderIndex: k.globalTraderIndex,
    activeTraderBuffer: k.activeTraderBuffer,
    canonicalMint: k.canonicalMint,
    usdcMint: USDC,
    globalVault: k.globalVault,
    withdrawQueue: k.withdrawQueue,
    emberState: await rise.getEmberStateAddress(program),
    emberVault: await rise.getEmberVaultAddress(program),
    authorities: k.currentAuthorities,
    markets,
  };
}

/** Accounts the fork refreshes from mainnet: prices and the order books. Never
 * the trader index, the active-trader buffer or the global configuration,
 * which hold our own trader and authority. */
export function syncedAccounts(ex, symbols) {
  const out = [ex.perpAssetMap];
  for (const s of symbols) {
    const m = ex.markets[s];
    if (m) out.push(m.marketAddress, m.splineCollection);
  }
  return out;
}

// Global configuration: 8-byte discriminator, own key, then eight 32-byte
// authorities (root, risk, market, oracle, reserved, adl, cancel, backstop).
const AUTH_START = 40;
const AUTH_COUNT = 8;
/** The fork's global configuration with every authority set to `admin`, and
 * the acknowledged cluster-restart slot set to the fork's own (Phoenix halts
 * when the two differ, and a fork's LastRestartSlot sysvar is not mainnet's). */
export function withForkAuthority(data, admin, restartSlot) {
  const out = Buffer.from(data);
  const key = Buffer.from(getAddressEncoder().encode(address(admin)));
  for (let i = 0; i < AUTH_COUNT; i++) key.copy(out, AUTH_START + 32 * i);
  if (restartSlot !== undefined) {
    out.writeBigUInt64LE(BigInt(restartSlot), ACK_RESTART_OFFSET);
    // Guard against a layout change: the SDK must read back what we wrote.
    if (rise.getGlobalConfigurationDecoder().decode(new Uint8Array(out)).acknowledgedRestartSlot !== BigInt(restartSlot)) throw new Error("Phoenix's global configuration layout changed: acknowledgedRestartSlot is not at byte 1096");
  }
  return out;
}
// acknowledgedRestartSlot: after the pending authorities and the native-SOL
// metadata (located on mainnet's account and checked on every write above).
const ACK_RESTART_OFFSET = 1096;
/** The LastRestartSlot sysvar's value from its account data. */
export const restartSlotOf = (data) => (data && data.length >= 8 ? Buffer.from(data).readBigUInt64LE(0) : 0n);
export const LAST_RESTART_SYSVAR = "SysvarLastRestartS1ot1111111111111111111111";
export const authoritiesOf = (data) => Array.from({ length: AUTH_COUNT }, (_, i) => Buffer.from(data).subarray(AUTH_START + 32 * i, AUTH_START + 32 * (i + 1)));

/** Our trader's addresses (trader PDA index 0, subaccount 0). */
export async function traderAddresses(ex, authority) {
  const traderAccount = await rise.getPhoenixTraderSubaccountAddress({ authority, traderPdaIndex: 0, subaccountIndex: 0, phoenixProgramAddress: ex.phoenixProgramAddress });
  return {
    authority,
    traderAccount,
    usdcTokenAccount: await rise.getAssociatedTokenAccountAddress(authority, ex.usdcMint),
    phoenixTokenAccount: await rise.getAssociatedTokenAccountAddress(authority, ex.canonicalMint),
  };
}

const ro = (a) => ({ address: address(a), role: AccountRole.READONLY });
const rw = (a) => ({ address: address(a), role: AccountRole.WRITABLE });

/** Switch on every trading capability (signed by the fork's authority). The
 * layout is Phoenix's own, from the SDK's localnet setup. */
export function enableCapabilitiesIx(ex, admin, traderAccount) {
  return {
    programAddress: address(ex.phoenixProgramAddress),
    accounts: [
      ro(ex.phoenixProgramAddress),
      ro(ex.logAuthorityAddress),
      ro(ex.globalConfigurationAddress),
      { address: address(admin), role: AccountRole.READONLY_SIGNER },
      rw(admin),
      rw(traderAccount),
      ...ex.globalTraderIndex.map(rw),
      ...ex.activeTraderBuffer.map(rw),
    ],
    data: new Uint8Array(Buffer.from("cfaa11153523589706000000000101010301020104010501", "hex")),
  };
}

/** One-off: USDC -> Phoenix collateral, register, switch on, deposit. */
export function onboardIxs(ex, t, admin, usdcAtoms) {
  const amount = BigInt(usdcAtoms);
  return [
    rise.buildCreateAssociatedTokenAccountIdempotentSync({ payer: t.authority, ataAddress: t.phoenixTokenAccount, owner: t.authority, mint: ex.canonicalMint, tokenProgram: TOKEN }),
    rise.buildEmberDepositIxResolved({ exchange: ex, trader: t, amount }),
    rise.buildRegisterTraderIxResolved({ exchange: ex, trader: { payer: t.authority, authority: t.authority, traderAccount: t.traderAccount }, maxPositions: 128n, traderPdaIndex: 0, traderSubaccountIndex: 0 }),
    enableCapabilitiesIx(ex, admin, t.traderAccount),
    rise.buildDepositFundsIxResolved({ exchange: ex, trader: { authority: t.authority, traderAccount: t.traderAccount, traderTokenAccount: t.phoenixTokenAccount }, amount }),
  ];
}

/** An immediate-or-cancel order. side "sell" opens or adds to a short. */
export function marketOrderIx(ex, t, symbol, side, baseUnits, limitPriceUsd) {
  const m = ex.markets[symbol];
  if (!m) throw new Error(`no Phoenix market ${symbol}`);
  return rise.buildPlaceMarketOrderIxResolved({
    exchange: ex,
    market: { marketAddress: m.marketAddress, splineCollection: m.splineCollection },
    trader: { authority: t.authority, traderAccount: t.traderAccount },
    orderPacket: rise.buildMarketOrderPacketFromMarketParams(
      { side: side === "sell" ? rise.Side.Ask : rise.Side.Bid, priceLimitUsd: String(limitPriceUsd), baseUnits: String(baseUnits), minBaseUnitsToFill: "0" },
      { tickSize: m.tickSize, baseLotsDecimals: m.baseLotsDecimals }
    ),
  });
}

/** Positions of our trader, as signed base units per market symbol. */
export function positionsOf(traderData) {
  return rise.decodeTrader(new Uint8Array(traderData));
}
