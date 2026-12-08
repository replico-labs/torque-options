/**
 * The markets Torque lists. Each one must also be listed on-chain (add_market,
 * scripts/devnet-setup.mjs) with its reserve cap before anything can trade.
 *
 *   name         display name
 *   group        "crypto" or "stocks" (the app groups the picker by it)
 *   coinGeckoId  crypto and gold: spot, volatility history and the settlement
 *                price come from CoinGecko, cross-checked against Phoenix's mark
 *   scale        CoinGecko price x scale = the market's price (Phoenix's k-
 *                markets quote 1,000 tokens: kBONK = 1,000 BONK)
 *   coinGeckoId null (stocks): CoinGecko lists none of these, so spot,
 *                volatility and settlement use Phoenix's mark price, checked
 *                against Phoenix's traded prices (one venue; labelled as such)
 *   phoenix      the Phoenix perp used for hedging and the cross-check
 *   volFloor     the pricer never quotes below this annualised vol
 *   strikeBand   strikes allowed as a share of spot, [low, high]
 *   callCap      capped calls stop paying at strike x callCap
 *   cap          on-chain reserve cap in USDC (sized to Phoenix's liquidity)
 *   qtyStep      the app's quantity step (roughly $5-$50 a step)
 *
 * Phoenix's market metadata gives the coinGeckoId for its crypto markets
 * (checked 2026-12-05); none for stocks.
 */
const crypto = (name, coinGeckoId, o) => ({ name, group: "crypto", coinGeckoId, scale: 1, strikeBand: [0.7, 1.3], callCap: 1.5, ...o });
const stock = (name, o) => ({ name, group: "stocks", coinGeckoId: null, scale: 1, strikeBand: [0.8, 1.2], callCap: 1.25, qtyStep: 0.1, ...o });

export const MARKETS = {
  BTC: crypto("Bitcoin", "bitcoin", { phoenix: "BTC", volFloor: 0.35, strikeBand: [0.75, 1.25], callCap: 1.4, cap: 30_000, qtyStep: 0.01 }),
  ETH: crypto("Ethereum", "ethereum", { phoenix: "ETH", volFloor: 0.45, cap: 30_000, qtyStep: 0.1 }),
  SOL: crypto("Solana", "solana", { phoenix: "SOL", volFloor: 0.45, cap: 30_000, qtyStep: 1 }),
  ZEC: crypto("Zcash", "zcash", { phoenix: "ZEC", volFloor: 0.7, cap: 10_000, qtyStep: 0.1 }),
  GOLD: crypto("Gold", "tether-gold", { phoenix: "GOLD", volFloor: 0.12, strikeBand: [0.9, 1.1], callCap: 1.15, cap: 5_000, qtyStep: 0.01 }),
  DOGE: crypto("Dogecoin", "dogecoin", { phoenix: "DOGE", volFloor: 0.6, cap: 5_000, qtyStep: 100 }),
  LTC: crypto("Litecoin", "litecoin", { phoenix: "LTC", volFloor: 0.5, cap: 3_000, qtyStep: 1 }),
  XRP: crypto("XRP", "ripple", { phoenix: "XRP", volFloor: 0.5, cap: 2_000, qtyStep: 10 }),
  kPEPE: crypto("Pepe (x1,000)", "pepe", { phoenix: "kPEPE", scale: 1000, volFloor: 0.8, strikeBand: [0.6, 1.4], callCap: 2, cap: 2_000, qtyStep: 10_000 }),
  kSHIB: crypto("Shiba Inu (x1,000)", "shiba-inu", { phoenix: "kSHIB", scale: 1000, volFloor: 0.7, strikeBand: [0.6, 1.4], callCap: 2, cap: 1_000, qtyStep: 10_000 }),
  kBONK: crypto("Bonk (x1,000)", "bonk", { phoenix: "kBONK", scale: 1000, volFloor: 0.8, strikeBand: [0.6, 1.4], callCap: 2, cap: 1_000, qtyStep: 10_000 }),
  METADAO: crypto("MetaDAO", "meta-2-2", { phoenix: "METADAO", volFloor: 1, strikeBand: [0.6, 1.4], callCap: 2, cap: 500, qtyStep: 10 }),

  ANT: stock("Anthropic", { phoenix: "ANT", volFloor: 0.5, cap: 10_000 }),
  MSTR: stock("Strategy", { phoenix: "MSTR", volFloor: 0.7, strikeBand: [0.7, 1.3], callCap: 1.5, cap: 10_000, qtyStep: 1 }),
  NVDA: stock("Nvidia", { phoenix: "NVDA", volFloor: 0.4, cap: 10_000, qtyStep: 1 }),
  SPCX: stock("SpaceX", { phoenix: "SPCX", volFloor: 0.5, cap: 3_000 }),
  MU: stock("Micron", { phoenix: "MU", volFloor: 0.5, cap: 3_000 }),
  AMD: stock("AMD", { phoenix: "AMD", volFloor: 0.45, cap: 2_000 }),
  TSLA: stock("Tesla", { phoenix: "TSLA", volFloor: 0.5, cap: 2_000 }),
  GOOGL: stock("Alphabet", { phoenix: "GOOGL", volFloor: 0.3, cap: 2_000 }),
  META: stock("Meta", { phoenix: "META", volFloor: 0.35, cap: 1_000 }),
  MSFT: stock("Microsoft", { phoenix: "MSFT", volFloor: 0.25, cap: 1_000 }),
  AMZN: stock("Amazon", { phoenix: "AMZN", volFloor: 0.3, cap: 1_000 }),
};

/** The listed symbol for `symbol`, matched without regard to case (kBONK, KBONK). */
export const symbolOf = (symbol) => Object.keys(MARKETS).find((k) => k.toLowerCase() === String(symbol).toLowerCase()) ?? null;

export const market = (symbol) => {
  const s = symbolOf(symbol);
  if (!s) throw new Error(`${symbol} is not a listed market. Listed: ${Object.keys(MARKETS).join(", ")}`);
  return { symbol: s, ...MARKETS[s] };
};
