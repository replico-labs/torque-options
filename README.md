# Torque: options to hedge anything listed on Solana

**Protect what you hold without selling it, or get paid to take the other side.**

Torque sells and buys simple options, puts and capped calls, on assets traded on Solana: native coins like SOL, long-tail tokens, tokenized stocks and commodities. Everything settles in USDC. The vault behind it hedges its own risk on [Phoenix](https://phoenix.trade) perps, so liquidity providers earn premiums without betting on the price.

> **Status:** hackathon build. Live on Solana devnet with SOL, BTC and ETH markets and live CoinGecko prices. The vault's Phoenix hedge is tested against Phoenix's real programs; it goes live on devnet when Phoenix is deployed there.

---

## The idea in one minute

Say you hold 100 SOL at $69 and worry about a drop next week. Today you can:
- **sell**, and give up any upside;
- **short a perp**, which needs margin, pays funding and can be liquidated in a sharp move.

With Torque you **buy a put**. It's insurance: pay a small premium now, and if SOL ends the week below your strike, you're paid the difference in USDC. Your SOL never moves.

Someone has to sell that insurance. Torque has two kinds of sellers:
- **writers:** individuals who choose a specific option to sell;
- **the vault:** a pool funded by liquidity providers (LPs), which sells to anyone and hedges itself.

```mermaid
flowchart LR
    B["Buyers<br/>want protection"] -- pay premium --> V
    V -- pay out if the price moves against them --> B
    W["Writers<br/>want yield"] -- "sell options, lock collateral" --> V
    V -- pay premium --> W
    L["LPs<br/>want yield"] -- deposit USDC --> V
    V -- "premiums, net of payouts" --> L
    V["Torque vault"] -- "hedges its own risk" --> P["Phoenix perps"]
```

## Why it matters to each side

### Buyers: protection without selling
- **Know your worst case up front.** The premium is the most you can lose, with no margin calls and no liquidation.
- **Keep your asset**, including its upside and anything you earn with it (staking, lending).
- **Any listed asset:** a long-tail token, a tokenized stock or gold, not just SOL and BTC.
- **A matching perp hedge, if you want one.** Torque shows the Phoenix perp trade that offsets your option's price sensitivity (its *delta*), its cost and its liquidation price.

### Writers: yield on capital you already have
- **Get paid the premium up front**, the moment you write.
- **Fully collateralised, no margin:**
  - A put is backed by the strike in USDC.
  - A capped call is backed by the cap minus the strike, its maximum payout.
  - Your collateral sits in escrow, separate from LP funds.
- **A built-in stop-loss.** If the market moves against you, buy the option back (*cover*) any time before expiry, all or part. You can close the matching share of your Phoenix perp hedge at the same moment.
- **What's at risk:** if the option ends in the money, part or all of your collateral pays the buyer. The premium is your pay for taking that risk.

### LPs: earn the premium, hedge out the direction
- **Deposit USDC, get vault shares.** The vault sells options to buyers, and every premium flows into the pool.
- **Delta-hedged automatically.** A keeper trades Phoenix perps so the vault isn't betting on price direction. What remains is mostly the option seller's edge: the premium collected, minus what moves actually cost.
- **Losses are bounded by design:**
  - The worst case of every option sold is always reserved.
  - Exposure is capped per option, per market and for the whole vault.
  - Hedge margin is capped as a share of the pool.

## How the system works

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

**4. The vault's hedge on Phoenix (on Solana).** The vault has its own Phoenix trading account, owned by the vault itself and not by any person. Only the Torque program can sign for it, and it limits who can do what:

| Who | Can | Cannot |
|---|---|---|
| Keeper key | place and cancel orders; top up margin into the vault's own Phoenix account | withdraw, or send funds anywhere else |
| Admin | also withdraw margin back to the vault | point the vault at any program other than Phoenix |
| Anyone else | nothing | |

Margin sent to Phoenix is capped as a share of the pool.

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

**Live on devnet today:** SOL, BTC and ETH.

## Live on devnet

| | Address |
|---|---|
| Program | `FFrRdbCZNDkMH2RyEanQvYCXPE4LGqrJ2uwozkHse1dw` |
| Vault | `8d9zZAoG9U9Qrn2Zwv2A4oaCrDStWQdToLF87FGxDX1d` |
| Test USDC | `DqgiobKJQYosHJFypJkT17sghtSjYjcuAbYA684Kry8n` |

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
```

Behind an HTTPS proxy, run with `NODE_USE_ENV_PROXY=1`.

### The web app (`app/`)

Protect, market chain, trade panel (buy, sell back, write, cover), portfolio and claims, settlement detail, Earn and the vault, with wallet connect through the Wallet Standard (Phantom, Solflare, Backpack). It reads the program on devnet and gets prices and signed quotes from the pricer.

```bash
node scripts/pricer.mjs                          # the app needs the pricer on :8787
cd app && npm install && npm run dev             # http://localhost:5173
```

`VITE_PRICER_URL` and `VITE_RPC_URL` point it elsewhere. On devnet the wallet menu has "Get test USDC" (the pricer's faucet).

## How CoinGecko is used

- `/simple/price`: spot price for quotes and for the hedge keeper.
- `/coins/{id}/market_chart`: recent volatility for pricing and hedging, and the history for backtests. It will also give the settlement average.
- `/coins/solana/contract/{mint}`: confirms which token a Solana mint is.
- `/derivatives/exchanges/phoenix`: Phoenix funding and open interest, as a cross-check.

Data provided by CoinGecko.

## How Phoenix is used

- **Hedge sizing for users:** Phoenix's markets, order books, funding and margin tiers.
- **The vault's own hedge:** the Torque program calls Phoenix directly (CPI) to place orders and move margin. This is tested end to end against Phoenix's mainnet programs in LiteSVM: register, deposit, short, close, withdraw, and the keeper's full cycle.

## Trust and limits

- **The oracle and quote keys are trusted.** The oracle key signs settlement prices and the quote key signs prices. Both are checked against public data, and settlement has a dispute window, but users still rely on these keys.
- **The vault values hedge margin at what it sent**, not at the hedge's live profit or loss. Deposits and withdrawals while a hedge is open use a slightly stale value.
- **Hedging isn't perfect.** Fast moves, gaps and trading fees all cost the vault; the premium is what pays for them.
- **Near expiry, at the money,** the hedge needs frequent trades.
- **Stocks and commodities** can gap when their markets reopen, and perp prices can drift from the token's price.
- **Phoenix's order book depth** limits how large a hedge can be.
- **Not audited, and not financial advice.**

## Credits

Phoenix SDK: `@ellipsis-labs/rise`, MIT licence, Ellipsis Labs.
