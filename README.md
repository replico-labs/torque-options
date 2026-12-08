# Torque Markets

**Options on anything listed on Solana (tokens, stocks, commodities): protect what you hold without selling it, or lock your tokens and earn yield now.**

**Live app: [torquemarkets.xyz](https://torquemarkets.xyz)** (Solana devnet, test money only)

> **Status:** hackathon build, not audited. Live on Solana devnet with 23 markets (crypto, meme coins, US stocks and gold), live CoinGecko prices and a live hedge on Phoenix's real programs (on a hosted mainnet fork, explained below).

---

## What is Torque?

Torque is an options protocol for assets traded on Solana: native coins like SOL, long-tail and meme tokens, gold, and tokenized US stocks. It runs across 23 markets.

**Large holders** (treasuries, prop AMMs, market makers) buy puts to protect a position without selling it. The premium is their worst case: no margin, no liquidation, and their tokens never move.

**Retail holders who want yield** use Lock & earn. They lock tokens, pick a price they'd be happy to sell above, and are paid USDC up front. If the price ends below theirs, everything comes back. If it ends above, they keep everything up to their price.

**Traders** can buy options, or write (sell) them against USDC collateral and get paid the moment they write.

**Liquidity providers (LPs)** deposit USDC into a shared vault that takes the other side of every trade, and earn the premiums. The program reserves the worst case of every option sold, so the vault can never owe more than it holds.

**The vault hedges itself on Phoenix perps.** A keeper keeps it neutral to price direction, so LPs earn the seller's edge rather than betting on the market. Prices come from CoinGecko data through signed quotes. Settlement uses an average price around expiry, followed by a dispute window.

**What's live today:** the program, a web app and 23 markets on Solana devnet. The vault's hedge trades Phoenix's real programs on a hosted mainnet fork that copies Phoenix's live order books every minute.

## The problem it solves

About $70 billion of assets sit on Solana (our estimate, Dec 2026), but a holder who wants to earn on them or protect them from a drop has two bad choices:

- **Sell**, and give up the upside.
- **Short a perp**, which needs margin, pays funding every hour, and can be liquidated in one sharp move.

For long-tail tokens, tokenized stocks and gold there's no options market at all, and for many of these assets selling into a rise is the only way to earn anything. Torque gives holders a third choice: options that are simple, fully collateralised and settled in USDC.

## A quick example: Lock & earn

You hold 10 SOL. You lock them in Torque and choose to sell above $68. You're paid USDC right away. At expiry:

| SOL ends at | You get back | Worth |
|---|---|---|
| $68 or below | all 10 SOL | whatever 10 SOL is worth |
| $74.80 | 9.09 SOL | $680 |
| $90.00 | 7.56 SOL | $680 |

Above your price you always end with what you agreed to sell at, $680, **plus** the USDC you were paid. The vault takes only the share of your tokens worth the gain above your price.

This ran for real on devnet: on 8 Dec 2026 a 1 SOL lock above $59.50 settled at $59.81, and the program automatically returned 0.994897 SOL to the wallet.

## Try it (about 2 minutes)

1. Open **[torquemarkets.xyz](https://torquemarkets.xyz)**, switch your wallet (Phantom, Solflare or Backpack) to **devnet**, and connect.
2. Wallet menu → **Get test USDC and tokens**: devnet SOL for fees, 1,000 test USDC, and test BTC, SOL and ETH.
3. **Markets** → pick an asset. At the top, choose **Call** or **Put**:
   - **Call → Lock & earn:** lock test tokens, pick a price to sell above, get USDC now.
   - **Call or Put → Buy:** buy an option. Your worst case is what you pay.
   - **Call or Put → Sell:** write an option against USDC and get paid up front.
   - Inside the trade panel, **Open** starts a position and **Close** ends one (sell back, cover, or see your locks).
4. **Portfolio:** your options, writes and locked tokens. After expiry, claim payouts here.
5. **Vault:** deposit USDC as an LP, and watch the vault's live hedge on Phoenix.

Hourly expiries (+1h, +2h, +4h) are listed so you can see a full cycle, from trade to settlement and payout, in one sitting.

## Words used in this README

| Word | Meaning |
|---|---|
| **Option** | A contract that pays out depending on an asset's price at a set date (the **expiry**). |
| **Put** | Pays you if the price ends **below** a set price (the **strike**). Works like insurance against a drop. |
| **Capped call** | Pays you if the price ends **above** the strike, up to a maximum (the **cap**). |
| **Premium** | The price of an option, paid up front. For a buyer it's the most they can lose. |
| **Write** | To sell an option: you're paid the premium now and lock collateral to cover what you might owe. |
| **Cover** | To buy back an option you wrote, ending your obligation early. |
| **LP** | Liquidity provider: someone who deposits USDC into the vault and earns its premiums. |
| **Perp** | A perpetual future: a leveraged bet on price with no expiry. Torque's vault uses them on Phoenix to hedge. |
| **Hedge / delta-neutral** | Taking an offsetting position so that price moves up or down don't change the vault's value. |
| **Settlement** | Fixing the final price at expiry and paying everyone out. |

## Who it's for

### Holders who want protection: buy a put
- **Know your worst case up front.** The premium is the most you can lose, with no margin calls and no liquidation.
- **Keep your asset**, including its upside and anything you earn with it (staking, lending).
- **Any listed asset:** a long-tail token, a tokenized stock or gold, not just SOL and BTC.

### Holders who want yield: Lock & earn
- **Lock tokens you hold** and pick a price to sell above. You're paid USDC immediately.
- **Ends at or below your price:** all your tokens come back.
- **Ends above:** you keep everything up to your price. The vault takes only `qty × (price − strike) / price` tokens, rounded up.
- **Nothing to liquidate:** the tokens themselves are the collateral, held by the program until settlement and then returned automatically.

### Traders: buy and sell options
- **Buy** calls or puts for upside or protection, and sell them back before expiry.
- **Write** options and get paid the premium the moment you write. They're fully collateralised, with no margin: a put is backed by the strike in USDC, a capped call by the cap minus the strike. Your collateral sits in escrow, separate from LP funds.
- **Built-in stop-loss:** buy back (cover) what you wrote any time before expiry.

### LPs: earn the premiums
- **Deposit USDC, get vault shares.** The vault takes the other side of trades, and premiums flow into the pool.
- **Hedged automatically.** A keeper trades Phoenix perps so the vault isn't betting on price direction.
- **Losses are bounded by design:** the worst case of every option sold is always reserved; exposure is capped per option, per market and for the whole vault; hedge margin is capped as a share of the pool.

```mermaid
flowchart LR
    B["Buyers<br/>want protection or upside"] -- pay premium --> V
    V -- pay out if the option finishes in the money --> B
    W["Writers and Lock & earn<br/>want yield"] -- "sell options, lock collateral" --> V
    V -- pay premium --> W
    L["LPs<br/>want yield"] -- deposit USDC --> V
    V -- "premiums, net of payouts" --> L
    V["Torque vault"] -- "hedges its own risk" --> P["Phoenix perps"]
```

## Business model

- **Spread:** the vault sells options slightly above fair value and buys slightly below. That edge, after hedging costs, goes to LPs.
- **Protocol fee (planned for mainnet):** 0.5% of every premium, to the Torque treasury.
- **Withdrawal fee (planned for mainnet):** 1% of LP withdrawals, to the Torque treasury.

Neither fee is charged on devnet today.

## How the system works (technical)

```mermaid
flowchart TB
    U["Buyers and writers"]
    L["LPs"]
    subgraph offchain ["Off-chain services"]
        PR["Pricer<br/>prices and signs quotes"]
        OR["Settlement oracle<br/>signs the expiry price"]
        K["Hedge keeper<br/>keeps the vault delta-neutral"]
    end
    CG[("CoinGecko<br/>prices and history")]
    subgraph solana ["Solana"]
        TP["Torque program<br/>vault, markets, options"]
        PX["Phoenix perps"]
    end
    U -- "1. get a signed quote" --> PR
    U -- "2. trade with it" --> TP
    L -- "deposit / withdraw USDC" --> TP
    CG --> offchain
    OR -- "settlement price" --> TP
    K -- "hedge orders, through the vault" --> TP
    TP -- "vault trades as itself" --> PX
```

### The components

**1. Torque program (on Solana).** The rules everyone can verify. It holds the money and enforces:
- **Vault:** one USDC pool shared by all markets. LPs get shares; a share's value is the pool minus what it may still owe.
- **Markets:** one per asset (SOL, BTC, a stock token, gold...), each with its own exposure cap and pause switch.
- **Options:**
  - Each option series is an asset, a type, a strike and an expiry. Options are European and pay out in USDC.
  - A **put** pays `strike − price` if the price ends below the strike.
  - A **capped call** pays `min(price, cap) − strike`. The cap keeps the worst case finite, so it can be reserved in full.
- **Worst case reserved:** whenever an option is sold, its maximum payout is set aside. The vault can never promise more than it holds.
- **Escrow:** writers' collateral is kept apart from LP money.

**2. Pricer (off-chain service).** It decides prices, and the program checks its signature:
- **Fair value:** the Black-Scholes model, using how much the asset has been moving lately (30-day realised volatility from CoinGecko), with a minimum per market.
- **Spread:**
  - The vault sells slightly above fair value and buys slightly below.
  - The spread widens as the vault fills up.
  - Prices lean against the side the vault already holds.
- **Signed quotes:**
  - Every quote names the trader, size, price, expiry time and a one-time number.
  - The program checks the signature, rejects reuse, and enforces the trader's own price limit.

**3. Settlement oracle (off-chain, signed on-chain).** It decides what an option pays:
- **The price:** the CoinGecko average over a window around expiry, not a single moment, so one spike can't decide the payout. It's cross-checked against Phoenix's price.
- **Signed, then a dispute window:** the oracle key signs the price on-chain. A short dispute window follows before claims open.

**4. The vault's hedge on Phoenix (on Solana; on devnet, the demo fork).** The vault has its own Phoenix trading account, owned by the vault itself and not by any person. Only the Torque program can sign for it, and it limits who can do what:

| Who | Can | Cannot |
|---|---|---|
| Keeper key | place and cancel orders; top up margin into the vault's own Phoenix account | withdraw, or send funds anywhere else |
| Admin | also withdraw margin back to the vault | point the vault at any program other than Phoenix |
| Anyone else | nothing | |

Margin sent to Phoenix is capped as a share of the pool.

**The Phoenix demo fork.** Phoenix runs only on mainnet. To show the hedge working live rather than only in tests, we host a [Surfpool](https://surfpool.run) fork of Solana mainnet:
- Phoenix's real programs run on it, loaded from mainnet.
- Every minute a keeper copies Phoenix's live order books, splines and prices from mainnet onto the fork, so orders fill against today's real liquidity.
- On the fork only, we write our own key into Phoenix's authority slots so our hedging trader can be registered and switched on. Nothing on the real Phoenix is touched, and the fork's keys can sign for nothing elsewhere.
- The keeper reads the devnet vault's options, works out its delta per market and trades the matching Phoenix perps on the fork. The Vault page shows the positions, collateral, unrealised P&L and trades.
- The fork restarts daily from a fresh copy of mainnet; the keeper sets itself up again on its own.

On mainnet the same hedge runs through the Torque program's own CPI into Phoenix (tested in LiteSVM, below) with no fork and no patched authority.

**5. Hedge keeper (off-chain service).** It keeps the vault neutral to price direction:

```mermaid
flowchart LR
    A["Read the vault's options<br/>and its Phoenix position"] --> D["Net delta:<br/>how many units of the asset<br/>the vault is effectively long or short"]
    D --> G{"Gap to the perp position<br/>bigger than the band?"}
    G -- no --> A
    G -- yes --> M{"Enough margin?"}
    M -- no --> T["Top up margin"] --> O
    M -- yes --> O["Trade the gap on Phoenix<br/>in slices, with a price limit"]
    O --> A
```

How it decides:
- **Band:** it trades only when the gap is worth it. The band tightens as expiry approaches, because sensitivity grows there.
- **Unwind with settlement:** inside the settlement window, the payout is being fixed bit by bit by the averaging, so the hedge unwinds in step and is flat when the window closes.
- **Margin first:** it tops up margin before a hedge grows. If the margin cap is reached, it only makes trades that shrink the hedge.

### The life of an option

```mermaid
sequenceDiagram
    participant U as Buyer
    participant PR as Pricer
    participant TP as Torque program
    participant K as Hedge keeper
    participant PX as Phoenix
    participant OR as Oracle
    U->>PR: quote for 10 SOL puts, strike 65, 1 week
    PR-->>U: signed price
    U->>TP: buy (signed quote attached)
    TP->>TP: check signature, take premium, reserve the worst case
    K->>TP: read the vault's new exposure
    K->>PX: short SOL perp through the vault
    Note over K,PX: re-hedges as price moves,<br/>unwinds before settlement
    OR->>TP: signed average price over the window
    Note over TP: dispute window
    U->>TP: claim payout in USDC (if in the money)
```

## Which assets can be listed

An asset needs two things:
1. **a CoinGecko price**, used to price and settle;
2. **a Phoenix perp**, used to hedge.

Phoenix lists over 100 perps:
- crypto, from majors to long-tails (FARTCOIN, kBONK, JUP, PUMP, ...)
- US stocks and ETFs (NVDA, TSLA, AAPL, SPY, QQQ, ...)
- commodities (GOLD, SILVER, oil, copper)
- FX pairs

Listing a market takes two steps:
- one admin call (`add_market`, with its own cap);
- a config line naming its CoinGecko id, minimum volatility and strike range.

**Live on devnet today (23):** BTC, ETH, SOL, ZEC, DOGE, LTC, XRP, kPEPE, kSHIB, kBONK, METADAO, ANT, GOLD, and the stocks MSTR, NVDA, SPCX, MU, AMD, TSLA, GOOGL, META, MSFT, AMZN.

## Live on devnet

| | Address |
|---|---|
| Program | `FFrRdbCZNDkMH2RyEanQvYCXPE4LGqrJ2uwozkHse1dw` |
| Vault | `GA5M6RPWuay2QFJsf6v4kSW6mvFmd5vDH7iQuxYGquYq` |
| Test USDC | `GkQFmxVmdkaRN84BAnxzN423smHeWL3HP2hJML6gb5Ay` |
| Pricer and status | `https://13-49-252-193.sslip.io/status` (also `/markets`, `/fork`) |

Test tokens for Lock & earn are linked to each market on-chain (`set_asset_mint`); the app, pricer and faucet read them from the vault.

All addresses are in `deploy/devnet.json`. Design decisions are recorded in `docs/DESIGN.md`.

## Run it

Node 22 or later. Copy `.env.example` to `.env` and fill it in. It holds keys: never commit it.

```bash
npm install
npm test                                        # unit tests and LiteSVM tests of the program
PHOENIX_SO_DIR=<dir> npm test                    # also runs the tests against Phoenix's programs
node scripts/pricer.mjs                          # option chains and signed quotes: GET /chain?asset=SOL, POST /quote
node scripts/devnet-smoke.mjs                    # buys an option on devnet through the pricer
node scripts/keeper.mjs --config keeper.json     # vault hedge keeper (dry run unless --send)
node scripts/option-hedge.mjs ...                # perp hedge for one option position
node scripts/hedge.mjs --holding 120 --asset SOL # perp hedge for a spot holding, with backtest and put comparison
node scripts/settler.mjs                         # settles expired series, then pays claims and returns locked tokens
node scripts/fork-keeper.mjs --once --dry        # the Phoenix demo fork keeper (needs FORK_RPC_URL)
node scripts/tokens-setup.mjs                    # devnet: one test token per market, linked to the vault
```

The hosted setup (pricer, settler, keepers, the Surfpool fork and HTTPS) is in `deploy/server/README.md`.

Behind an HTTPS proxy, run with `NODE_USE_ENV_PROXY=1`.

### The web app (`app/`)

Markets, a market page per asset (Call or Put; Lock & earn, Buy or Sell; Open or Close), portfolio and claims, settlement detail and the vault, with wallet connect through the Wallet Standard (Phantom, Solflare, Backpack). It reads the program on devnet and gets prices and signed quotes from the pricer.

```bash
node scripts/pricer.mjs                          # the app needs the pricer on :8787
cd app && npm install && npm run dev             # http://localhost:5173
```

`VITE_PRICER_URL` and `VITE_RPC_URL` point it elsewhere. On devnet the wallet menu has "Get test USDC" (the pricer's faucet).

## How Torque uses Solana

Everything that holds money or enforces a rule is a Solana program, written with Anchor and live on devnet across 23 markets.

- **The Torque program** holds the USDC vault, the markets, the option series and every position:
  - **Signed quotes:** it checks each signed quote with Solana's ed25519 signature check, rejects a quote that has already been used, and enforces the trader's own price limit.
  - **Worst case reserved:** when an option is sold, it sets aside the maximum payout, so the vault can never owe more than it holds.
  - **Writers' collateral:** it holds writers' USDC in escrow, apart from LP funds.
- **Lock & earn:** users' SPL tokens are locked in accounts owned by the program until settlement. At settlement the program sends the vault only the share above the user's chosen price and returns the rest, automatically. Anyone can trigger the return.
- **Settlement on-chain:** the oracle's averaged price is recorded by the program, a dispute window follows, and claims are paid in USDC straight from the vault.
- **Hedging on Phoenix (a Solana perps exchange):**
  - The program has its own Phoenix trading account and calls Phoenix directly, so only the program can trade it. That path is tested against Phoenix's mainnet programs in LiteSVM.
  - For the live demo, our keeper trades Phoenix's real programs on a hosted Solana mainnet fork (Surfpool) that copies Phoenix's live order books every minute.
- **The app** uses Solana wallets (Phantom, Solflare, Backpack) through the Wallet Standard. It reads positions straight from chain, and every trade is one wallet transaction.

## How CoinGecko is used

CoinGecko is Torque's price source for pricing options, settling them and hedging the vault.

- **Spot prices** (`/simple/price`): every quote the pricer signs starts from the live CoinGecko price, and the hedge keeper uses it to size the vault's Phoenix positions.
- **Volatility** (`/coins/{id}/market_chart`): daily history gives each market's 30-day realised volatility. That sets the option's fair value (Black-Scholes) and the hedge ratio. The same history drives the backtests that compare a put against a perp hedge.
- **Settlement** (`/coins/{id}/market_chart/range`): when a crypto option expires, the settler takes CoinGecko's 5-minute prices across a window around expiry and averages them, so one spike can't decide a payout. It cross-checks the average against Phoenix's mark price before signing it on-chain, and a dispute window follows. Stocks settle on Phoenix's mark, since their CoinGecko feed pauses outside market hours.
- **Token checks** (`/coins/solana/contract/{mint}`): confirms which asset a Solana mint really is before it's listed.
- **Phoenix cross-check** (`/derivatives/exchanges/phoenix`): Phoenix funding and open interest, shown next to each market.

The key stays on the server and is never shipped to the browser. The app shows "Data provided by CoinGecko".

## How Phoenix is used

- **Hedge sizing for users:** Phoenix's markets, order books, funding and margin tiers.
- **The vault's own hedge:** the Torque program calls Phoenix directly (CPI) to place orders and move margin. This is tested end to end against Phoenix's mainnet programs in LiteSVM: register, deposit, short, close, withdraw, and the keeper's full cycle.
- **Live on the demo fork:** onboarding (Ember USDC to PhUsd, register, enable, deposit) and market orders against real Phoenix programs and copied mainnet books. See *The Phoenix demo fork* above.
- **Prices:** Phoenix marks and funding are shown next to each market and used to settle stocks.

## Trust and limits

- **The oracle and quote keys are trusted.** The oracle key signs settlement prices and the quote key signs prices. Both are checked against public data, and settlement has a dispute window, but users still rely on these keys.
- **The vault values hedge margin at what it sent**, not at the hedge's live profit or loss. Deposits and withdrawals while a hedge is open use a slightly stale value.
- **Hedging isn't perfect.** Fast moves, gaps and trading fees all cost the vault; the premium is what pays for them.
- **Near expiry, at the money,** the hedge needs frequent trades.
- **Stocks and commodities** can gap when their markets reopen, and perp prices can drift from the token's price.
- **Phoenix's order book depth** limits how large a hedge can be.
- **The demo fork is not Phoenix.** It runs Phoenix's code on copied mainnet data with a patched authority. Fills there show what the hedge would do, not what mainnet would give; there's no other trader on the fork to take the other side once a level is consumed until the next sync.
- **Lock & earn gives up upside above your price,** in exchange for the USDC you're paid up front. On devnet the tokens are test tokens with no value.
- **Not audited, and not financial advice.**

## Roadmap

- **Mainnet:** audit, then launch with a small vault and per-market caps; hedge through the program's own Phoenix CPI.
- **Real tokens for Lock & earn:** wrapped SOL, cbBTC, tokenized stocks (xStocks) and gold, with the matching settlement feeds.
- **Decentralised settlement:** several price signers and an on-chain check against Phoenix's mark, instead of one oracle key.
- **More of Phoenix:** list every Phoenix perp that has a reliable CoinGecko price; size hedges to book depth.
- **Writers' auto-roll:** relock and rewrite each week at a chosen distance from the price.

## Credits

- Phoenix SDK: `@ellipsis-labs/rise`, MIT licence, Ellipsis Labs.
- Phoenix client code adapted from [protean-bot](https://github.com/replico-labs/protean-bot).
- [Surfpool](https://surfpool.run) for the mainnet fork; [LiteSVM](https://github.com/LiteSVM/litesvm) for program tests.
- Data provided by [CoinGecko](https://www.coingecko.com).
