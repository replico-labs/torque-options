# Torque Hedge: a delta-hedge assistant for Solana holders

Hedge the price risk of what you hold on Solana with a Phoenix perp short, without selling. The assistant sizes the hedge, prices what it costs (fees, slippage from the live book, funding) and shows how far away liquidation is. It then backtests the same hedge over the last year and compares it with buying a put.

> Status: work in progress (hackathon build, started 3 Dec 2026). The execute step (signing the Phoenix order from your wallet) is not built yet. Today the tool reads and computes only.

## What it does

1. **Exposure:** reads a wallet on Solana mainnet. It counts native SOL plus wSOL, cbBTC, WBTC (Wormhole) and WETH (Wormhole). Liquid-staking tokens are not counted yet.
2. **Hedge size and cost:** sizes a short on the matching Phoenix market, rounded down to the market's lot. It gives:
   - taker fees in and out
   - slippage from walking the live orderbook
   - funding at the current rate over your horizon
   - collateral at your leverage
   - the liquidation price, from Phoenix's own SDK formula
3. **Risk warnings:** shown when the size is large next to book depth or open interest, would pass the open-interest cap, or sits less than 15% from liquidation.
4. **Backtest (CoinGecko history):** runs back-to-back hedges over a year of daily prices and compares hedged with unhedged results: total, worst week, spread, and the number of liquidations.
5. **Perp vs put:** prices an at-the-money put with Black-Scholes at CoinGecko-derived realised vol, then shows both hedges' P&L across price moves.

## Run it

Node 20 or later.

```bash
npm install
cp .env.example .env    # then put your CoinGecko key in .env
npm test
node scripts/hedge.mjs --holding 120 --asset SOL --leverage 3 --days 7
node scripts/hedge.mjs --wallet <address> --asset SOL
```

Without `COINGECKO_API_KEY` the tool still sizes and prices the hedge from Phoenix, and skips the vol, backtest and put sections.

Behind an HTTPS proxy, run with `NODE_USE_ENV_PROXY=1` (Node 22.21 or later), because Node's built-in `fetch` ignores `HTTPS_PROXY`.

## How the CoinGecko API is used

- `/coins/{id}/market_chart` (daily, 365 days): realised vol (30 and 90 days), the backtest's price path, and the put's volatility input.
- `/coins/solana/contract/{mint}`: confirms what each tracked SPL mint is.
- `/derivatives/exchanges/phoenix`: Phoenix funding, open interest and basis as CoinGecko reports them, as a cross-check on Phoenix's own feed.

Data provided by CoinGecko.

## How Solana is used

- Wallet exposure is read from Solana mainnet (`getBalance`, `getParsedTokenAccountsByOwner`, for both the Token and Token-2022 programs).
- Hedges are sized for Phoenix, a perp exchange whose programs run on Solana mainnet. Market parameters and the orderbook come from Phoenix's API, and the liquidation price comes from Phoenix's SDK (`@ellipsis-labs/rise`).
- Planned: the user signs the Phoenix order from their own wallet.

## Units and checks

- Phoenix funding in `/v1/markets/stats/latest` is in **percent** (hourly and annualised). This was checked against `/v1/funding/{symbol}`, where `fundingAmountPerUnit / markPrice = fundingRate / 100`.
- Phoenix maintenance margin is `maintenanceBps` of the initial margin, and initial margin is `1 / maxLeverage`. The liquidation price comes from the SDK's `calculateLiquidationPriceUsd`.
- Funding sign: positive means longs pay shorts, so a short hedge receives it. This is the usual convention and has **not yet been confirmed** for Phoenix.
- Tests cover Black-Scholes (textbook values, put-call parity, Greeks against finite differences), realised vol, book walking, hedge costs, the closed-form liquidation price, the backtest and the put payoffs. Run them with `npm test`.

## Limits

- The backtest uses daily closes, which miss intraday highs, so it **understates** liquidations. Funding is the current rate held constant.
- The put is theoretical. This tool sells no puts, and a real seller would charge implied vol plus a spread.
- Phoenix is a small venue. Large hedges may not fit the book, and the tool warns when they don't.
- Not financial advice.

## Prior work (disclosure)

This project started on 3 Dec 2026, during the hackathon. It draws on code written before 1 Dec in the private project protean-bot (same authors):

- The approach to Phoenix (Phoenix's SDK `@ellipsis-labs/rise`, pinned and verified program addresses, and the register, deposit and trade flow tested in LiteSVM) comes from protean-bot's `src/solana/phoenix.js` and `scripts/test-phoenix-flow.mjs`. The execute step will adapt that client, and this section will list exactly what is copied.

Everything else here was built during the hackathon: the math, hedge sizing, orderbook, backtest, put comparison, clients and CLI.

Phoenix SDK: `@ellipsis-labs/rise`, MIT licence, Ellipsis Labs.
