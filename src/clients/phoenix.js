/**
 * Phoenix perps reads over its public REST API (no key needed).
 *
 * Routes are the ones Phoenix's own SDK (@ellipsis-labs/rise, MIT) calls.
 * Order building (the execute step) is not written yet; it will adapt
 * protean-bot's Phoenix client (see README, "Prior work").
 */
import { marketParams } from "../market.js";

export const API_URL = process.env.PHOENIX_API_URL || "https://perp-api.phoenix.trade";

export class Phoenix {
  constructor({ apiUrl = API_URL, fetchImpl = fetch } = {}) {
    this.apiUrl = apiUrl;
    this.fetch = fetchImpl;
  }

  async get(path) {
    const res = await this.fetch(this.apiUrl + path, { headers: { accept: "application/json" } });
    if (!res.ok) throw new Error(`Phoenix ${path}: HTTP ${res.status}`);
    return res.json();
  }

  markets() {
    return this.get("/v1/view/exchange/markets");
  }

  async stats() {
    return (await this.get("/v1/markets/stats/latest")).markets;
  }

  orderbook(symbol) {
    return this.get(`/v1/view/orderbook/${encodeURIComponent(symbol)}`);
  }

  /** marketParams for `symbol`, from one markets call and one stats call. */
  async params(symbol) {
    const [ms, ss] = await Promise.all([this.markets(), this.stats()]);
    const m = ms.find((x) => x.symbol === symbol);
    const s = ss.find((x) => x.symbol === symbol);
    if (!m || !s) throw new Error(`Phoenix has no ${symbol} market`);
    return marketParams(m, s);
  }
}
