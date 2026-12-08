/**
 * Prices for every listed market from one place. Crypto and gold come from
 * CoinGecko (times the market's scale); stocks, which CoinGecko does not list,
 * from Phoenix's mark price. Points are [{ t, price }], t in unix seconds,
 * oldest first.
 */
import { market } from "./markets.js";

const DAY = 86_400;

export class Prices {
  constructor({ cg, phoenix }) {
    this.cg = cg;
    this.phoenix = phoenix;
  }

  /** The source a market's prices and settlement come from. */
  static source(asset) {
    return market(asset).coinGeckoId ? "coingecko" : "phoenix";
  }

  /** { [asset]: { usd, change24h } } (change24h in percent) for the given assets, in two requests at most. */
  async spots(assets) {
    const ms = assets.map((a) => market(a));
    const ids = [...new Set(ms.filter((m) => m.coinGeckoId).map((m) => m.coinGeckoId))];
    // Each source can fail on its own: a CoinGecko outage leaves the stocks priced, and the reverse.
    const [cg, stats] = await Promise.all([
      ids.length ? this.cg.simplePrice(ids).catch(() => ({})) : {},
      ms.some((m) => !m.coinGeckoId) ? this.phoenix.stats().catch(() => []) : [],
    ]);
    const out = {};
    for (const m of ms) {
      if (m.coinGeckoId) {
        const p = cg[m.coinGeckoId];
        if (p?.usd != null) out[m.symbol] = { usd: p.usd * m.scale, change24h: p.usd_24h_change ?? null };
      } else {
        const s = stats.find((x) => x.symbol === m.phoenix);
        if (s?.mark_price) out[m.symbol] = { usd: s.mark_price, change24h: s.prev_day_mark_price ? (s.mark_price / s.prev_day_mark_price - 1) * 100 : null };
      }
    }
    return out;
  }

  async spot(asset) {
    const s = (await this.spots([asset]))[market(asset).symbol];
    if (!s) throw new Error(`no price for ${asset}`);
    return s.usd;
  }

  /** One close per UTC day for the last `days` days. */
  async daily(asset, days) {
    const m = market(asset);
    if (m.coinGeckoId) return (await this.cg.dailyPrices(m.coinGeckoId, days)).map((p) => ({ t: p.t, price: p.price * m.scale }));
    const now = Math.floor(Date.now() / 1000);
    return (await this.phoenix.candles(m.phoenix, now - (days + 1) * DAY, now, "1d")).map((c) => ({ t: c.t, price: c.mark }));
  }

  /** Prices between two unix times. Phoenix: 1-minute candles up to 40 hours, hourly beyond. */
  async range(asset, from, to) {
    const m = market(asset);
    if (m.coinGeckoId) return (await this.cg.rangePrices(m.coinGeckoId, from, to)).map((p) => ({ t: p.t, price: p.price * m.scale }));
    const tf = to - from <= 40 * 3600 ? "1m" : "1h";
    return (await this.phoenix.candles(m.phoenix, from, to, tf)).map((c) => ({ t: c.t, price: c.mark }));
  }
}
