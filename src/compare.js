import { bs, years } from "./math/blackscholes.js";

/**
 * Perp hedge versus buying a put, for a holder of `holding` units at spot S.
 *
 * The put is a MODEL price: Black-Scholes at realised vol (plus an
 * optional markup for the implied-vol premium and dealer spread that a real
 * seller would charge). Torque's pricer quotes the real, tradable price with
 * its spread; this comparison shows the trade-off between the two hedges.
 *
 * Returns { put: { strike, premium, greeks }, perp: { cost }, scenarios: [...] }
 * where each scenario is the P&L at expiry for a terminal price.
 */
export function comparePerpVsPut({ S, holding, days, vol, volMarkup = 0, strikePct = 1, perp, moves = [-0.4, -0.3, -0.2, -0.1, -0.05, 0, 0.05, 0.1, 0.2, 0.3, 0.4] }) {
  const K = S * strikePct;
  const sigma = vol + volMarkup;
  const g = bs({ type: "put", S, K, T: years(days), sigma });
  const premium = g.price * holding;

  const scenarios = moves.map((m) => {
    const P = S * (1 + m);
    const spot = holding * (P - S);
    // The perp hedge loses its collateral if the price reaches liquidation.
    const liquidated = perp.liquidationPrice !== null && P >= perp.liquidationPrice;
    const perpLeg = liquidated ? -perp.collateral : -perp.size * (P - S);
    const putLeg = holding * Math.max(K - P, 0) - premium;
    return {
      move: m,
      price: P,
      unhedged: spot,
      perpHedged: spot + perpLeg - perp.totalCost,
      perpLiquidated: liquidated,
      putProtected: spot + putLeg,
    };
  });

  return {
    put: {
      strike: K,
      vol: sigma,
      premium,
      premiumPct: premium / (holding * S),
      // Position Greeks (holding x per-option)
      delta: g.delta * holding,
      gamma: g.gamma * holding,
      vega: g.vega * holding,
      thetaPerDay: g.theta * holding,
      maxLoss: holding * (S - K) + premium,
    },
    perp: { cost: perp.totalCost, costPct: perp.totalCost / (holding * S), upsideKept: 1 - perp.hedgeRatio },
    scenarios,
    notes: [
      `Put priced by Black-Scholes at ${(sigma * 100).toFixed(0)}% vol (realised ${(vol * 100).toFixed(0)}% + markup ${(volMarkup * 100).toFixed(0)}%). A model price: Torque's live quote adds its spread.`,
      "The perp hedge gives up the upside it hedges; the put keeps it and caps the loss at the premium plus the strike gap.",
    ],
  };
}
