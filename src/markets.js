/**
 * The markets Torque Options lists. Each one must also be listed on-chain
 * (add_market) with its own reserve cap before anything can trade.
 *
 *   coinGeckoId  prices, volatility history and the settlement price
 *   phoenix      the perp used to hedge the vault's delta (null: no perp)
 *   volFloor     the pricer never quotes below this annualised vol
 *   strikeBand   strikes allowed as a share of spot, [low, high]
 *   callCap      capped calls stop paying at spot x callCap
 *
 * Phoenix's market metadata carries a coinGeckoId for its crypto markets, so
 * a new crypto market needs only an entry here plus add_market on-chain.
 */
export const MARKETS = {
  SOL: { coinGeckoId: "solana", phoenix: "SOL", volFloor: 0.45, strikeBand: [0.7, 1.3], callCap: 1.5 },
  BTC: { coinGeckoId: "bitcoin", phoenix: "BTC", volFloor: 0.35, strikeBand: [0.75, 1.25], callCap: 1.4 },
  ETH: { coinGeckoId: "ethereum", phoenix: "ETH", volFloor: 0.45, strikeBand: [0.7, 1.3], callCap: 1.5 },
};

export const market = (symbol) => {
  const m = MARKETS[String(symbol).toUpperCase()];
  if (!m) throw new Error(`${symbol} is not a listed market. Listed: ${Object.keys(MARKETS).join(", ")}`);
  return { symbol: String(symbol).toUpperCase(), ...m };
};
