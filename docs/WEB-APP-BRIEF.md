# Torque web app: design brief

For the design agent. Your Torque brand guide decides the look: colours, type, logo, tone, illustration. This brief covers what the app does, who uses it, the screens, the data on each screen and the states each one must handle. Every screen in it maps to something that already works on devnet.

---

## 1. The product in one paragraph

Torque sells options that protect any asset traded on Solana: SOL and other native coins, long-tail tokens, tokenized stocks and commodities. A **put** pays out if the price ends below a level the user picks. A **capped call** pays out if the price rises, up to a cap. Everything is paid in USDC. A shared vault, funded by liquidity providers (LPs), sells these options and hedges its own risk on Phoenix perps. Individual **writers** can also sell options for yield, with their collateral locked.

**Tone:** insurance, not casino. Calm, clear and numeric. Lead with the worst case and the payout. Avoid gambling language.

## 2. Who uses it

| Persona | Wants | Main question the UI must answer |
|---|---|---|
| **Buyer (hedger)** | Protection for something they hold | "If SOL drops to X, what do I get, and what does it cost me now?" |
| **Writer** | Yield on USDC they already have | "What do I earn, what can I lose, and how do I get out early?" |
| **LP** | Passive yield from the vault | "What is my share worth, what is the vault exposed to, and is it hedged?" |

Most visitors arrive as buyers. Writing and LP sit one level deeper.

## 3. Words to use (and to avoid)

| Use | Instead of |
|---|---|
| Protection / put | Short volatility, gamma |
| Pays you $X if SOL ends below $Y | Intrinsic value |
| Strike, protected price | K |
| Expiry, "ends Fri 11 Dec, 08:00 UTC" | Unix time |
| Premium, cost | Option price |
| Max payout / max loss | Notional |
| Cover (buy back) | Close short |
| Settlement price: the average over 1 hour | Mark |

Explain jargon once in a tooltip or "?" beside it: delta, implied volatility, cap, dispute window.

## 4. Global elements

- **Top bar:** logo; nav (Protect, Earn, Vault, Portfolio); network badge ("Devnet" in a warning colour on devnet); wallet button.
- **Wallet connect:** Phantom, Solflare, Backpack and other Wallet Standard wallets.
  - Connected, it shows the short address and USDC balance.
  - The menu has: copy address; view on explorer; disconnect.
  - On devnet, a "Get test USDC" action (faucet).
- **Asset picker:** a reusable searchable list with icon, symbol, name and category chip (Crypto, Stock, Commodity), spot price and 24h change.
  - Live now: SOL, BTC, ETH.
  - Shape it for 100+ assets.
- **Transaction toasts:** sign in wallet → sending → confirmed (explorer link) / failed (plain-language reason, retry).
- **Quote timer:** every price is a signed quote valid for 30 seconds.
  - Show a small countdown ring.
  - At zero, it refreshes silently; if the price changed, highlight the change.
- **Footer:** "Data provided by CoinGecko" (required attribution), "Hedged on Phoenix", docs, risk disclosure, "Not audited".

## 5. Screens

### 5.1 Landing / Protect (home)
- **Hero:** "Protect what you hold without selling it."
- **Inline protection calculator** (the main conversion element):
  - asset picker and amount held ("I hold 100 SOL");
  - a protection-level slider showing the strike as a price and as % below spot (e.g. 90% = $62.10);
  - duration chips: 1 hour, 4 hours, 1 week, 2 weeks, 1 month (they map to listed expiries);
  - output: the cost in USDC and as a % of the holding; "pays up to $X if SOL ends below $Y"; and the CTA "Protect".
- **Three cards:** Buyers / Writers / LPs, one line each with a link (copy is in README "Why it matters to each side").
- **"How it works" strip:** 3–4 steps with simple illustrations (quote → buy → vault hedges on Phoenix → settle and claim).
- **Trust strip:**
  - every option's worst case reserved;
  - settlement averaged over an hour and cross-checked with Phoenix;
  - the vault's hedge visible on chain.

### 5.2 Market page (option chain), e.g. /market/SOL
- **Header:**
  - asset, spot, 24h change and a small price chart (1D / 1W / 1M);
  - the realised volatility used for pricing ("SOL has moved 62%/year lately");
  - the Phoenix perp link and funding rate.
- **Expiry tabs:** hourly expiries (+1h, +2h, +4h) and weekly Fridays 08:00 UTC (next three). Show the time left ("in 3d 4h").
- **Two modes:**
  - **Simple:** a payoff chart with a draggable strike and cards for 5 suggested strikes.
  - **Pro:** the classic chain table.
- **Chain table columns:** Strike | Put: Bid, Ask, Δ | Call (cap): Bid, Ask, Cap, Δ | Open interest.
  - Highlight the at-the-money row; shade in-the-money cells.
  - Ask = what you pay to buy; Bid = what you receive to write/sell.
- **Strike range:** 70%–130% of spot; up to 35 days out.
- **Row selection** opens the trade panel (5.3) on the right on desktop, or as a bottom sheet on mobile.
- **States:**
  - market paused ("Trading paused for SOL");
  - market cap reached ("The vault can't sell more SOL puts right now"; buying from writers can still work later);
  - inside the sale cutoff (no new sales within 5 minutes of expiry; greyed out with an explanation);
  - pricer offline.

### 5.3 Trade panel (one component, four actions)
**Tabs:** Buy | Sell back (for holders) | Write | Cover (for writers).

**Common to all four:**
- the option summary ("SOL Put · Strike $65 · Ends Fri 11 Dec 08:00 UTC");
- a quantity input in units of the asset, with a USD equivalent;
- the quote with countdown (5.4 Global);
- a slippage/limit setting, collapsed by default (the price limit the program enforces);
- a payoff mini-chart: P&L at expiry against the asset price, with breakeven marked;
- the CTA and a fee/route breakdown.

**Buy:**
- shows the premium; max loss = premium; max payout (put: strike × qty; call: (cap − strike) × qty); breakeven.
- **"Also hedge with a perp" (optional, collapsible):**
  - the Phoenix perp size that offsets the option's delta;
  - its margin, its liquidation price and the funding per day;
  - a link to execute on Phoenix.

**Sell back:** what the vault pays now; the P&L against the premium paid.

**Write:**
- the premium received now;
- the collateral locked (put: strike × qty USDC; call: (cap − strike) × qty);
- the max loss (collateral − premium);
- the yield in % and annualised, with a clear warning of what happens if the option ends in the money;
- "Pair with a perp hedge": the suggested Phoenix short/long that turns cover into a stop-loss.

**Cover:**
- the cost to buy back all or part;
- the collateral released;
- the P&L;
- a hint: "Close the same share of your Phoenix hedge."

**Errors** (map from program errors to plain words):
- quote expired;
- price moved beyond your limit;
- not enough USDC;
- market capped;
- vault capacity reached;
- sale cutoff;
- paused.

### 5.4 Portfolio, /portfolio
**Summary bar:**
- the value of open options (at bid);
- collateral locked;
- claimable now;
- the total premium paid / received.

**Tabs:**
- **Protection (bought):** asset, type, strike, expiry/countdown, qty, premium paid, current value, P&L, status. Actions: Sell back, Add, Claim.
- **Written:** asset, type, strike, expiry, qty, collateral, premium received, cost to cover, P&L. Actions: Cover, Hedge suggestion.
- **History:** settled positions with the settlement price, the payout, and links to the transactions.

**Status pills along an option's life:**
- Open;
- Selling closed (inside the cutoff);
- Expired, being priced (inside the averaging window, ±30 min around expiry);
- Settled, claims open in mm:ss (dispute window);
- Claimable $X;
- Claimed;
- Expired worthless.

**Writers:** collateral is returned automatically after settlement (the keeper sends it). Show "Returned to your wallet" with a transaction link, and a manual "Claim" fallback if it hasn't happened.

**Empty state:** "You have no protection yet." CTA: Protect.

### 5.5 Settlement detail (modal or page, from any settled position)
Transparency is a selling point; make this page beautiful.
- A timeline: expiry, the averaging window (60 min), settled at, the dispute window, claims open.
- **Price chart over the window:**
  - CoinGecko 5-minute points as dots; dropped outliers drawn hollow;
  - the average as a horizontal line;
  - the Phoenix mark price as a second line, with the % difference ("0.12% apart, limit 2%").
- The result: settlement price, the payout per unit and your payout.
- The oracle signer address and the transaction link.

### 5.6 Earn: write options, /earn
- A browsable list of "yield offers":
  - asset, type, strike, expiry;
  - premium per unit, yield on collateral (period and annualised);
  - the probability of ending in the money (from delta, labelled as an estimate).
- Filters: asset, put/call, expiry, minimum distance from spot.
- Sort: highest yield, safest.
- Each offer opens the trade panel on the Write tab.
- An explainer card: "How writing works: get paid now, collateral locked, cover anytime."

### 5.7 Vault (LP), /vault
- **Deposit / Withdraw panel:**
  - amount in USDC; the shares you receive; the share price;
  - your position (shares, value, P&L since deposit);
  - **Withdraw** shows the available liquidity: only free USDC can leave (balance − reserved). If a withdrawal exceeds it: "Up to $X can be withdrawn now; the rest is reserved for open options."
- **Vault stats:**
  - TVL (NAV);
  - share price history chart;
  - premiums earned;
  - payouts made;
  - utilisation (reserved / balance, with the max 50% line);
  - free liquidity.
- **Exposure by market:** a bar per asset showing reserved vs cap (SOL 12k / 30k).
- **Net delta per asset:** what the vault is effectively long or short.
- **The live hedge on Phoenix** (the key trust element):
  - per asset: the perp position vs the target, the hedge band and the last rebalance time;
  - the margin posted vs the cap (max % of the pool);
  - the keeper's recent actions feed ("Shorted 2.5 SOL at 69.12", "Topped up margin 500 USDC");
  - a link to the vault's Phoenix account.
  - **Devnet state:** "Phoenix is not on devnet yet; the hedge is tested against Phoenix's mainnet programs." Design an honest "Coming to devnet" variant.
- **Risk section:** the worst case reserved; caps per series, per market and for the vault; the trust assumptions (oracle and quote keys); not audited.

### 5.8 Hedge planner (optional, secondary)
For someone holding an asset who wants a perp hedge instead of, or alongside, a put:
- input: the holding;
- output: the Phoenix short size, margin, liquidation price and funding cost;
- a backtest comparison of "unhedged vs perp vs put" over past weeks.

This already exists as a script, so it can be a later page.

### 5.9 Admin (internal, low priority, plain styling is fine)
- pause/unpause the vault or a market;
- market caps;
- keeper and settler status (last run, holds needing a human, e.g. "sources 2.9% apart");
- quote/oracle signer addresses.

## 6. Key user flows

1. **First protection:**
   - Landing calculator → Connect wallet (only when Protect is pressed) → the trade panel, prefilled;
   - approve in the wallet → success: "You're protected until Fri 08:00 UTC";
   - links: view in Portfolio, add a perp hedge.
2. **Claim:**
   - the Portfolio pill "Claimable $75" → Claim → a confirmed toast;
   - the settlement detail is one tap away.
3. **Write and stop-loss:**
   - Earn → Write a put → the suggested perp hedge;
   - later, the price moves → Portfolio: the cost to cover rising, shown in red → Cover 50% → the hint to close half the perp.
4. **LP:**
   - Vault → Deposit → shares shown → watch the hedge panel and share price;
   - Withdraw, limited to free liquidity.

## 7. Data available (for realistic mocks)

| Data | Source | Refresh |
|---|---|---|
| Spot, 24h change, price history, volatility | CoinGecko via the pricer | ~30 s |
| Option chain: bid/ask/delta per strike and expiry | Pricer `GET /chain?asset=SOL` | 30 s |
| Signed quote for a trade | Pricer `POST /quote` | per request, valid 30 s |
| Vault: balance, reserved, shares, caps, hedge margin posted | On-chain Vault account | live |
| Market: reserved vs cap, enabled | On-chain Market account | live |
| Series: open qty, written qty, settled, settlement price, window | On-chain Series account | live |
| User's bought options (qty, premium paid) | On-chain Position accounts | live |
| User's written options (qty, collateral, premium received) | On-chain Written accounts | live |
| Phoenix perp positions, funding, book depth | Phoenix API | live |
| Settlement inputs (CoinGecko points, Phoenix candles) | Settler log / API | at settlement |

**Example numbers for mocks:**
- SOL spot $69.20; vol 62%;
- 1-week put, strike $65: fair value ≈ $0.78, ask ≈ $0.92, bid ≈ $0.65, delta −0.22;
- the vault holds 100,000 USDC with 12,400 reserved (12%);
- settled example: SOL put strike 68, settled at $69.28 → expired worthless; strike 100 put settled at 92.5 → pays $7.50 per unit.

## 8. Layout and responsive notes
- Desktop first for the chain and vault; the Protect calculator and Portfolio must be excellent on mobile.
- The trade panel is a right-hand column on desktop and a bottom sheet on mobile.
- Numbers use tabular figures; prices to 2–4 decimals depending on the asset (long-tails need more).
- Colour must not be the only signal for ITM/OTM or profit/loss; add a sign or icon.
- Accessibility: WCAG AA contrast; full keyboard support in the chain table.

## 9. Components checklist
- Wallet button and menu
- Asset picker
- Network badge
- Quote countdown ring
- Option summary chip
- Payoff chart (interactive strike)
- Chain table
- Expiry tabs
- Trade panel (4 tabs)
- Perp-hedge suggestion card
- Position row with status pill
- Settlement timeline and window chart
- Vault stats tiles
- Utilisation gauge
- Exposure bars
- Hedge position card
- Keeper activity feed
- Transaction toasts
- Empty, loading, error and paused states
- Risk disclosure modal (shown once before the first trade)

## 10. Deliverables wanted from the design agent
1. Brand application: tokens (colour, type, spacing, radii, elevation) in light and dark. A dark default is likely for a trading app; your brand guide decides.
2. Hi-fi screens:
   - Landing/Protect
   - Market (Simple and Pro)
   - Trade panel (all 4 tabs and the error states)
   - Portfolio (all status pills)
   - Settlement detail
   - Earn
   - Vault (including the "hedge coming to devnet" variant)
   - Mobile versions of Landing, Trade and Portfolio
3. A component sheet covering the checklist in §9.
4. A clickable prototype of flow 1 (first protection) and flow 2 (claim).
