/**
 * Wallet exposure on Solana: native SOL plus SPL tokens that track SOL, BTC
 * or ETH one-for-one.
 *
 * Mints were checked on mainnet on 2026-12-03 as live SPL mints with the
 * decimals below. Which asset each wraps is from memory; the CLI confirms
 * it against CoinGecko's contract lookup when a key is set.
 *
 * Liquid-staking tokens (mSOL, jitoSOL, ...) are NOT counted: they are worth
 * more than 1 SOL each and need their exchange rate. Stated in the output.
 */
import { Connection, PublicKey } from "@solana/web3.js";

export const RPC_URL = process.env.SOLANA_RPC_URL || "https://api.mainnet-beta.solana.com";

export const TRACKED = {
  So11111111111111111111111111111111111111112: { asset: "SOL", label: "wSOL", decimals: 9 },
  cbbtcf3aa214zXHbiAZQwf4122FBYbraNdFqgw4iMij: { asset: "BTC", label: "cbBTC", decimals: 8 },
  "3NZ9JMVBmGAqocybic2c7LQCJScmgsAZ6vQqTDzcqmJh": { asset: "BTC", label: "WBTC (Wormhole)", decimals: 8 },
  "7vfCXTUXx5WJV5JADk17DUJ4ksgau7utNKj4b963voxs": { asset: "ETH", label: "WETH (Wormhole)", decimals: 8 },
};

const TOKEN_PROGRAMS = ["TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA", "TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb"];

/** Net exposure in base units per asset: { SOL: { total, sources: [{ label, amount }] }, ... } */
export async function walletExposure(owner, { connection = new Connection(RPC_URL, "confirmed") } = {}) {
  const pk = new PublicKey(owner);
  const out = {};
  const add = (asset, label, amount) => {
    if (!(amount > 0)) return;
    out[asset] ??= { total: 0, sources: [] };
    out[asset].total += amount;
    out[asset].sources.push({ label, amount });
  };

  add("SOL", "SOL", (await connection.getBalance(pk)) / 1e9);
  for (const programId of TOKEN_PROGRAMS) {
    const r = await connection.getParsedTokenAccountsByOwner(pk, { programId: new PublicKey(programId) });
    for (const { account } of r.value) {
      const info = account.data.parsed.info;
      const t = TRACKED[info.mint];
      if (t) add(t.asset, t.label, Number(info.tokenAmount.uiAmountString));
    }
  }
  return out;
}
