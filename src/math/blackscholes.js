/**
 * Black-Scholes for European calls and puts, with the Greeks in the units a
 * reader of the risk panel needs. No dividends; r is the continuously
 * compounded rate (0 by default: crypto has no single risk-free rate, and the
 * hedge comparison is about volatility, not carry).
 *
 *   S      spot (USD)
 *   K      strike (USD)
 *   T      time to expiry in years (days / 365: crypto trades every day)
 *   sigma  annualised volatility as a fraction (0.40 = 40%)
 */

const SQRT_2PI = Math.sqrt(2 * Math.PI);

/** Standard normal density. */
export const normPdf = (x) => Math.exp(-0.5 * x * x) / SQRT_2PI;

/**
 * Standard normal CDF via the complementary error function (W. J. Cody's
 * rational approximation as given in Numerical Recipes' erfc, |error| < 1.2e-7).
 */
export function normCdf(x) {
  const z = Math.abs(x) / Math.SQRT2;
  const t = 1 / (1 + 0.5 * z);
  const erfc =
    t *
    Math.exp(
      -z * z -
        1.26551223 +
        t * (1.00002368 + t * (0.37409196 + t * (0.09678418 + t * (-0.18628806 + t * (0.27886807 + t * (-1.13520398 + t * (1.48851587 + t * (-0.82215223 + t * 0.17087277))))))))
    );
  return x >= 0 ? 1 - 0.5 * erfc : 0.5 * erfc;
}

function check({ S, K, T, sigma }) {
  for (const [k, v] of Object.entries({ S, K, T, sigma })) {
    if (!Number.isFinite(v) || v <= 0) throw new RangeError(`Black-Scholes: ${k} must be a positive number, got ${v}`);
  }
}

/**
 * Price and Greeks of one option.
 * Returns { price, delta, gamma, vega, theta, d1, d2 } where
 *   delta  per $1 of spot
 *   gamma  change in delta per $1 of spot
 *   vega   USD per 1 vol point (sigma +0.01)
 *   theta  USD per calendar day (negative for a long option)
 */
export function bs({ type, S, K, T, sigma, r = 0 }) {
  if (type !== "call" && type !== "put") throw new RangeError(`Black-Scholes: type must be call or put, got ${type}`);
  check({ S, K, T, sigma });
  const sqrtT = Math.sqrt(T);
  const d1 = (Math.log(S / K) + (r + 0.5 * sigma * sigma) * T) / (sigma * sqrtT);
  const d2 = d1 - sigma * sqrtT;
  const disc = Math.exp(-r * T);
  const pdf1 = normPdf(d1);

  const price = type === "call" ? S * normCdf(d1) - K * disc * normCdf(d2) : K * disc * normCdf(-d2) - S * normCdf(-d1);
  const delta = type === "call" ? normCdf(d1) : normCdf(d1) - 1;
  const gamma = pdf1 / (S * sigma * sqrtT);
  const vega = (S * pdf1 * sqrtT) / 100;
  const thetaYear =
    type === "call"
      ? (-S * pdf1 * sigma) / (2 * sqrtT) - r * K * disc * normCdf(d2)
      : (-S * pdf1 * sigma) / (2 * sqrtT) + r * K * disc * normCdf(-d2);
  return { price, delta, gamma, vega, theta: thetaYear / 365, d1, d2 };
}

/** Days to a year fraction, on a 365-day crypto calendar. */
export const years = (days) => days / 365;
