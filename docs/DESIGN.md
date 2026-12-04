# Design decisions

A running record of product rules. Newest last.

1. **Dated options, not everlasting.** Weekly and monthly expiries, European, cash-settled in USDC on the underlying's spot price.
2. **One USDC vault, many markets.** Each market (SOL, BTC, ETH, ...) has its own reserve cap and pause. The vault-wide and per-series caps also apply.
3. **Worst case reserved, always.** Puts reserve the strike. Calls sold by the vault are capped (they pay min(S, cap) - K), so their worst case is finite.
4. **Settlement oracle: CoinGecko, signed by our oracle key.** Pyth and Switchboard were ruled out (cost, wound down). The price is a CoinGecko average over a window around expiry, cross-checked against Phoenix's oracle price. A dispute window comes before claims. The trust in the key is stated publicly.
5. **Anyone can write (sell) options for yield.** Fully collateralised: USDC for puts (cash-secured) and capped calls. Writers' collateral sits in a separate escrow, never in LP NAV. Covered calls (the underlying as collateral) are next.
6. **Writers can stop out.** A writer can buy back (cover) all or part of a written option before expiry, paid from their own escrowed collateral. It works up to expiry and while paused. The off-chain stop-loss plan pairs the cover with closing the matching share of their Phoenix perp hedge (cover first, then the perp).
7. **Perp hedges for everyone.** Any writer or buyer gets the Phoenix perp side and size that offsets their delta, with cost, liquidation price, re-hedge trigger and the risk left over (gamma, vega, gaps).
8. **No naked writing, no margin.** Gap risk makes liquidation unreliable.
9. **The vault hedges on Phoenix itself, on-chain.** The vault's own program address is its Phoenix trader authority; our program signs for it (CPI). Roles:
   - **Hedger key (keeper):** may only place and cancel Phoenix orders (an on-chain allowlist of five instructions) and move USDC between the vault and its hedge account.
   - **Admin:** may deposit to and withdraw from Phoenix and Ember, and approve Ember (delegate pinned to Ember's state address).
   - **Nobody** can point the vault at any other program.
   Margin out is capped at `max_hedge_bps` of NAV and counts in NAV at cost; LP withdrawals and payouts only use USDC actually in the vault. Closing the hedge writes off fees and losses (or books profit) into NAV. The Phoenix and Ember program ids are settings, so the same program works against mainnet or a devnet copy. Phoenix holds deposits for 150 slots before they can be withdrawn; the keeper plans unwinds around it.
10. **The hedge keeper (src/keeper).** Every step it reads the vault's series and its Phoenix account, then:
    - **Net delta:** buyers' positions are the vault's shorts, writers' are its longs. Settled series count zero.
    - **Target:** a perp position of minus that delta, in whole lots.
    - **Band:** it trades only when the gap is at least 10% of the hedge. The band narrows to 2% over the last two days before the settlement window, because gamma grows near expiry.
    - **Settlement window:** settlement averages the price over the window, so the hedge unwinds in step with the averaging and is flat at the end.
    - **Trade size:** at most 25 units per step, with a 1% worst price.
    - **Margin:** topped up to 3x leverage whenever it would exceed 5x. With no margin headroom left, only trades that shrink the position go.
    - **Spare margin:** flagged for the admin, respecting Phoenix's 150-slot deposit cooldown.
    The hedger key signs everything the keeper sends. On-chain it may trade, and deposit only along a pinned path: the vault's hedge account → a vault-owned collateral account → the vault's own Phoenix trader account. Only the admin withdraws.
11. **Settlement keeper (src/settlement, scripts/settler.mjs).**
    - **Window:** 30 minutes either side of expiry, the same window the hedge keeper unwinds across.
    - **Price:** the mean of CoinGecko's 5-minute prices in the window. A price far from its neighbours is dropped as a spike; a real trend is kept.
    - **Data quality:** it needs at least 6 prices and no gap longer than 15 minutes.
    - **Cross-check:** against the average of Phoenix's 1-minute mark prices. It signs only if the two agree within 2%. Otherwise it holds and says why, and a person decides. It never settles on one source alone.
    - **Collateral:** after the dispute window it returns writers' collateral (`claim_written`, which anyone may send). Buyers claim their own payouts.
