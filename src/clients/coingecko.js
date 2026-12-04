/**
 * CoinGecko Pro API client. Data provided by CoinGecko (https://www.coingecko.com).
 *
 * The key is read from COINGECKO_API_KEY and sent as x-cg-pro-api-key. It is
 * never logged or written anywhere. With no key the client refuses rather
 * than silently falling back to made-up numbers.
 */

export const ATTRIBUTION = "Data provided by CoinGecko";
export const BASE = process.env.COINGECKO_BASE_URL || "https://pro-api.coingecko.com/api/v3";

export class CoinGecko {
  constructor({ apiKey = process.env.COINGECKO_API_KEY, fetchImpl = fetch } = {}) {
    this.apiKey = apiKey;
    this.fetch = fetchImpl;
    this.calls = 0;
  }

  async get(path, query = {}) {
    if (!this.apiKey) throw new Error("COINGECKO_API_KEY is not set (see .env.example).");
    const url = new URL(BASE + path);
    for (const [k, v] of Object.entries(query)) if (v !== undefined) url.searchParams.set(k, String(v));
    this.calls++;
    const res = await this.fetch(url, { headers: { accept: "application/json", "x-cg-pro-api-key": this.apiKey } });
    if (!res.ok) {
      const body = await res.text().catch(() => "");
      throw new Error(`CoinGecko ${path}: HTTP ${res.status} ${body.slice(0, 200)}`);
    }
    return res.json();
  }

  /** { [id]: { usd, usd_24h_change, last_updated_at } } */
  simplePrice(ids) {
    return this.get("/simple/price", { ids: ids.join(","), vs_currencies: "usd", include_24hr_change: true, include_last_updated_at: true });
  }

  /** Daily closes for the last `days` days: [{ t, price }], oldest first. */
  async dailyPrices(id, days = 365) {
    const r = await this.get(`/coins/${encodeURIComponent(id)}/market_chart`, { vs_currency: "usd", days, interval: "daily" });
    return toDaily(r.prices);
  }

  /**
   * Prices between two unix times (seconds): [{ t, price }] with t in
   * seconds, oldest first. CoinGecko picks the granularity from the range
   * (about 5-minutely for ranges under a day).
   */
  async rangePrices(id, from, to) {
    const r = await this.get(`/coins/${encodeURIComponent(id)}/market_chart/range`, { vs_currency: "usd", from, to });
    return (r.prices ?? []).map(([ms, price]) => ({ t: Math.floor(ms / 1000), price }));
  }

  /** Coin data for a Solana token mint (used to confirm what a mint is). */
  tokenByMint(mint) {
    return this.get(`/coins/solana/contract/${encodeURIComponent(mint)}`);
  }

  /** Derivatives tickers for one exchange (e.g. "phoenix"): funding, open interest, basis. */
  derivativesExchange(id) {
    return this.get(`/derivatives/exchanges/${encodeURIComponent(id)}`, { include_tickers: "unexpired" });
  }
}

/**
 * CoinGecko's market_chart rows are [ms, price]; with interval=daily the last
 * row can be an intraday "now" point. Keep one price per UTC day (the last),
 * oldest first.
 */
export function toDaily(rows) {
  const byDay = new Map();
  for (const [t, price] of rows) {
    if (!(price > 0)) continue;
    byDay.set(Math.floor(t / 86400000), { t, price });
  }
  return [...byDay.values()].sort((a, b) => a.t - b.t);
}
