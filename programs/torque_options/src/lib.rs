//! Torque Options: dated, cash-settled European options sold by a USDC vault.
//!
//! - LPs deposit USDC for shares. NAV = USDC held - worst-case payout still
//!   owed, so nobody can leave ahead of losses the vault already carries.
//! - Buyers pay a premium quoted and signed off-chain by the pricer (Black-
//!   Scholes on CoinGecko volatility plus a premium for the vault's net
//!   exposure). The program checks the signature, the quote's expiry and a
//!   single-use nonce, reserves the worst-case payout and enforces the caps.
//! - Puts pay K - S. Calls are capped (pay min(S, cap) - K) so the worst case
//!   can always be reserved in full.
//! - At expiry the settlement keeper signs a CoinGecko price averaged over a
//!   window around expiry. Claims open after a dispute window in which the
//!   admin can re-settle with a fresh oracle signature.
//!
//! Trust: quotes and settlement prices are only as honest as the two signing
//! keys the vault names. This is stated, not hidden (see README).

use anchor_lang::prelude::*;
use anchor_lang::solana_program::instruction::{AccountMeta, Instruction};
use anchor_lang::solana_program::program::invoke_signed;
use anchor_lang::solana_program::sysvar::instructions::ID as IX_SYSVAR_ID;
use anchor_spl::token::{self, Burn, Mint, MintTo, Token, TokenAccount, Transfer};

pub mod errors;
pub mod sig;
pub mod state;

use errors::OptionsError;
use sig::*;
use state::*;

declare_id!("FFrRdbCZNDkMH2RyEanQvYCXPE4LGqrJ2uwozkHse1dw");

#[derive(AnchorSerialize, AnchorDeserialize, Clone, Copy)]
pub struct Config {
    pub quote_signer: Pubkey,
    pub oracle_signer: Pubkey,
    pub max_reserved_bps: u16,
    pub series_cap: u64,
    pub sale_cutoff_secs: i64,
    pub dispute_window_secs: i64,
}

#[derive(AnchorSerialize, AnchorDeserialize, Clone, Copy)]
pub struct SeriesKey {
    pub asset: [u8; 8],
    pub kind: u8,
    pub strike: u64,
    pub cap: u64,
    pub expiry: i64,
}

#[derive(AnchorSerialize, AnchorDeserialize, Clone, Copy)]
pub struct Quote {
    pub qty: u64,
    /// Premium (buy) or bid (sell-back), USDC base units.
    pub amount: u64,
    /// Buy: the most the buyer will pay. Sell: the least the seller takes.
    pub limit: u64,
    pub valid_until: i64,
    pub nonce: u64,
}

fn apply_config(v: &mut Vault, c: &Config) -> Result<()> {
    require!(c.max_reserved_bps > 0 && c.max_reserved_bps as u128 <= BPS, OptionsError::BadSeries);
    require!(c.sale_cutoff_secs >= 0 && c.dispute_window_secs >= 0, OptionsError::BadSeries);
    v.quote_signer = c.quote_signer;
    v.oracle_signer = c.oracle_signer;
    v.max_reserved_bps = c.max_reserved_bps;
    v.series_cap = c.series_cap;
    v.sale_cutoff_secs = c.sale_cutoff_secs;
    v.dispute_window_secs = c.dispute_window_secs;
    Ok(())
}

/// Re-states a series' reserve from its open quantity and moves the market's
/// and the vault's totals by the difference.
fn rereserve(vault: &mut Vault, market: &mut Market, series: &mut Series, per_unit: u64) -> Result<()> {
    let new = usdc(series.open_qty, per_unit, true)?;
    let shift = |total: u64| total.checked_sub(series.reserved).and_then(|t| t.checked_add(new)).ok_or(error!(OptionsError::Overflow));
    vault.total_reserved = shift(vault.total_reserved)?;
    market.reserved = shift(market.reserved)?;
    series.reserved = new;
    Ok(())
}

#[program]
pub mod torque_options {
    use super::*;

    pub fn init_vault(ctx: Context<InitVault>, config: Config) -> Result<()> {
        let v = &mut ctx.accounts.vault;
        v.admin = ctx.accounts.admin.key();
        v.usdc_mint = ctx.accounts.usdc_mint.key();
        v.usdc_vault = ctx.accounts.usdc_vault.key();
        v.share_mint = ctx.accounts.share_mint.key();
        v.total_reserved = 0;
        v.paused = false;
        v.bump = ctx.bumps.vault;
        v.usdc_vault_bump = ctx.bumps.usdc_vault;
        v.share_mint_bump = ctx.bumps.share_mint;
        v.escrow = ctx.accounts.escrow.key();
        v.escrow_bump = ctx.bumps.escrow;
        apply_config(v, &config)
    }

    pub fn update_config(ctx: Context<Admin>, config: Config) -> Result<()> {
        apply_config(&mut ctx.accounts.vault, &config)
    }

    /// Lists a new underlying with its own reserve cap.
    pub fn add_market(ctx: Context<AddMarket>, asset: [u8; 8], reserve_cap: u64) -> Result<()> {
        require!(asset != [0u8; 8], OptionsError::BadSeries);
        let m = &mut ctx.accounts.market;
        m.vault = ctx.accounts.vault.key();
        m.asset = asset;
        m.enabled = true;
        m.reserved = 0;
        m.reserve_cap = reserve_cap;
        m.bump = ctx.bumps.market;
        Ok(())
    }

    /// Pauses or resumes one market and sets its cap. Exits (sell-back,
    /// settlement, claims) stay open on a paused market.
    pub fn update_market(ctx: Context<UpdateMarket>, enabled: bool, reserve_cap: u64) -> Result<()> {
        let m = &mut ctx.accounts.market;
        m.enabled = enabled;
        m.reserve_cap = reserve_cap;
        Ok(())
    }

    pub fn set_paused(ctx: Context<Admin>, paused: bool) -> Result<()> {
        ctx.accounts.vault.paused = paused;
        Ok(())
    }

    /// LP deposit: shares at NAV (USDC held - reserved worst case).
    pub fn deposit(ctx: Context<Lp>, amount: u64) -> Result<()> {
        require!(amount > 0, OptionsError::ZeroAmount);
        require!(!ctx.accounts.vault.paused, OptionsError::Paused);
        let supply = ctx.accounts.share_mint.supply;
        let nav = ctx.accounts.vault.nav(ctx.accounts.usdc_vault.amount);
        let shares = if supply == 0 {
            amount
        } else {
            require!(nav > 0, OptionsError::InsufficientLiquidity);
            u64::try_from((amount as u128) * (supply as u128) / (nav as u128)).map_err(|_| error!(OptionsError::Overflow))?
        };
        require!(shares > 0, OptionsError::ZeroAmount);

        token::transfer(
            CpiContext::new(
                ctx.accounts.token_program.to_account_info(),
                Transfer { from: ctx.accounts.user_usdc.to_account_info(), to: ctx.accounts.usdc_vault.to_account_info(), authority: ctx.accounts.user.to_account_info() },
            ),
            amount,
        )?;
        let mint_key = ctx.accounts.vault.usdc_mint;
        let seeds: &[&[u8]] = &[b"vault", mint_key.as_ref(), &[ctx.accounts.vault.bump]];
        token::mint_to(
            CpiContext::new_with_signer(
                ctx.accounts.token_program.to_account_info(),
                MintTo { mint: ctx.accounts.share_mint.to_account_info(), to: ctx.accounts.user_shares.to_account_info(), authority: ctx.accounts.vault.to_account_info() },
                &[seeds],
            ),
            shares,
        )
    }

    /// LP withdrawal at NAV; only free (unreserved) USDC can leave.
    pub fn withdraw(ctx: Context<Lp>, shares: u64) -> Result<()> {
        require!(shares > 0, OptionsError::ZeroAmount);
        let supply = ctx.accounts.share_mint.supply;
        let nav = ctx.accounts.vault.nav(ctx.accounts.usdc_vault.amount);
        let amount = u64::try_from((shares as u128) * (nav as u128) / (supply as u128)).map_err(|_| error!(OptionsError::Overflow))?;
        require!(amount > 0, OptionsError::ZeroAmount);
        // Margin out on the hedge counts in NAV but cannot be paid out until returned.
        require!(amount <= ctx.accounts.vault.free(ctx.accounts.usdc_vault.amount), OptionsError::InsufficientLiquidity);

        token::burn(
            CpiContext::new(
                ctx.accounts.token_program.to_account_info(),
                Burn { mint: ctx.accounts.share_mint.to_account_info(), from: ctx.accounts.user_shares.to_account_info(), authority: ctx.accounts.user.to_account_info() },
            ),
            shares,
        )?;
        let mint_key = ctx.accounts.vault.usdc_mint;
        let seeds: &[&[u8]] = &[b"vault", mint_key.as_ref(), &[ctx.accounts.vault.bump]];
        token::transfer(
            CpiContext::new_with_signer(
                ctx.accounts.token_program.to_account_info(),
                Transfer { from: ctx.accounts.usdc_vault.to_account_info(), to: ctx.accounts.user_usdc.to_account_info(), authority: ctx.accounts.vault.to_account_info() },
                &[seeds],
            ),
            amount,
        )
    }

    /// Buy `qty` of a series at a signed premium.
    pub fn buy(ctx: Context<Buy>, key: SeriesKey, quote: Quote) -> Result<()> {
        let now = Clock::get()?.unix_timestamp;
        let vault = &mut ctx.accounts.vault;
        require!(!vault.paused, OptionsError::Paused);
        let market = &mut ctx.accounts.market;
        require!(market.enabled, OptionsError::MarketClosed);
        require!(key.strike > 0, OptionsError::BadSeries);
        match key.kind {
            KIND_PUT => require!(key.cap == 0, OptionsError::BadSeries),
            KIND_CALL => require!(key.cap > key.strike, OptionsError::BadSeries),
            _ => return err!(OptionsError::BadSeries),
        }
        require!(now < key.expiry.saturating_sub(vault.sale_cutoff_secs), OptionsError::SalesClosed);
        require!(now <= quote.valid_until, OptionsError::QuoteExpired);
        require!(quote.qty > 0 && quote.amount > 0, OptionsError::ZeroAmount);
        require!(quote.amount <= quote.limit, OptionsError::Slippage);

        let msg = quote_message(TAG_BUY, &vault.key(), &ctx.accounts.buyer.key(), &key.asset, key.kind, key.strike, key.cap, key.expiry, quote.qty, quote.amount, quote.valid_until, quote.nonce);
        verify_previous_ed25519(&ctx.accounts.ix_sysvar, &vault.quote_signer, &msg)?;

        let series = &mut ctx.accounts.series;
        if series.vault == Pubkey::default() {
            series.vault = vault.key();
            series.asset = key.asset;
            series.kind = key.kind;
            series.strike = key.strike;
            series.cap = key.cap;
            series.expiry = key.expiry;
            series.bump = ctx.bumps.series;
        }
        require!(!series.settled, OptionsError::AlreadySettled);
        let max_pay = series.max_payout_per_unit()?;
        // A premium above the worst-case payout is never fair.
        require!(quote.amount <= usdc(quote.qty, max_pay, false)?, OptionsError::PriceOutOfBounds);

        series.open_qty = series.open_qty.checked_add(quote.qty).ok_or(error!(OptionsError::Overflow))?;
        rereserve(vault, market, series, max_pay)?;
        require!(series.reserved <= vault.series_cap, OptionsError::SeriesCap);
        require!(market.reserved <= market.reserve_cap, OptionsError::MarketCap);
        let balance_after = ctx.accounts.usdc_vault.amount.checked_add(quote.amount).ok_or(error!(OptionsError::Overflow))?;
        require!(
            (vault.total_reserved as u128) * BPS <= (balance_after as u128) * (vault.max_reserved_bps as u128),
            OptionsError::VaultCap
        );

        let pos = &mut ctx.accounts.position;
        if pos.owner == Pubkey::default() {
            pos.owner = ctx.accounts.buyer.key();
            pos.series = series.key();
            pos.bump = ctx.bumps.position;
        }
        pos.qty = pos.qty.checked_add(quote.qty).ok_or(error!(OptionsError::Overflow))?;
        pos.premium_paid = pos.premium_paid.checked_add(quote.amount).ok_or(error!(OptionsError::Overflow))?;

        token::transfer(
            CpiContext::new(
                ctx.accounts.token_program.to_account_info(),
                Transfer { from: ctx.accounts.buyer_usdc.to_account_info(), to: ctx.accounts.usdc_vault.to_account_info(), authority: ctx.accounts.buyer.to_account_info() },
            ),
            quote.amount,
        )
    }

    /// Sell `qty` back to the vault at a signed bid, before the sale cutoff.
    pub fn sell(ctx: Context<Sell>, quote: Quote) -> Result<()> {
        let now = Clock::get()?.unix_timestamp;
        let vault = &mut ctx.accounts.vault;
        let series = &mut ctx.accounts.series;
        require!(!series.settled, OptionsError::AlreadySettled);
        require!(now < series.expiry.saturating_sub(vault.sale_cutoff_secs), OptionsError::SalesClosed);
        require!(now <= quote.valid_until, OptionsError::QuoteExpired);
        require!(quote.qty > 0, OptionsError::ZeroAmount);
        require!(quote.qty <= ctx.accounts.position.qty, OptionsError::BadQuantity);
        require!(quote.amount >= quote.limit, OptionsError::Slippage);

        let msg = quote_message(TAG_SELL, &vault.key(), &ctx.accounts.owner.key(), &series.asset, series.kind, series.strike, series.cap, series.expiry, quote.qty, quote.amount, quote.valid_until, quote.nonce);
        verify_previous_ed25519(&ctx.accounts.ix_sysvar, &vault.quote_signer, &msg)?;

        let max_pay = series.max_payout_per_unit()?;
        require!(quote.amount <= usdc(quote.qty, max_pay, false)?, OptionsError::PriceOutOfBounds);
        series.open_qty -= quote.qty;
        rereserve(vault, &mut ctx.accounts.market, series, max_pay)?;
        ctx.accounts.position.qty -= quote.qty;

        if quote.amount > 0 {
            let mint_key = vault.usdc_mint;
            let seeds: &[&[u8]] = &[b"vault", mint_key.as_ref(), &[vault.bump]];
            token::transfer(
                CpiContext::new_with_signer(
                    ctx.accounts.token_program.to_account_info(),
                    Transfer { from: ctx.accounts.usdc_vault.to_account_info(), to: ctx.accounts.owner_usdc.to_account_info(), authority: vault.to_account_info() },
                    &[seeds],
                ),
                quote.amount,
            )?;
        }
        Ok(())
    }

    /// Posts the oracle-signed settlement price. The first settlement is open
    /// to anyone holding the signed price; re-settling inside the dispute
    /// window needs the admin as well as a fresh oracle signature.
    pub fn settle(ctx: Context<Settle>, price: u64, window_start: i64, window_end: i64) -> Result<()> {
        let now = Clock::get()?.unix_timestamp;
        let vault = &mut ctx.accounts.vault;
        let series = &mut ctx.accounts.series;
        require!(now >= series.expiry, OptionsError::NotExpired);
        require!(window_start <= series.expiry && series.expiry <= window_end && window_end <= now, OptionsError::BadWindow);
        require!(price > 0, OptionsError::PriceOutOfBounds);
        if series.settled {
            require_keys_eq!(ctx.accounts.caller.key(), vault.admin, OptionsError::AlreadySettled);
            require!(now < series.settled_at.saturating_add(vault.dispute_window_secs), OptionsError::DisputeClosed);
        }

        let msg = settle_message(&vault.key(), &series.key(), price, window_start, window_end);
        verify_previous_ed25519(&ctx.accounts.ix_sysvar, &vault.oracle_signer, &msg)?;

        let per_unit = series.payout_per_unit(price)?;
        rereserve(vault, &mut ctx.accounts.market, series, per_unit)?;
        series.settled = true;
        series.settle_price = price;
        series.settled_at = now;
        series.window_start = window_start;
        series.window_end = window_end;
        Ok(())
    }

    /// Pays a settled position and closes it.
    pub fn claim(ctx: Context<Claim>) -> Result<()> {
        let now = Clock::get()?.unix_timestamp;
        let vault = &mut ctx.accounts.vault;
        let series = &mut ctx.accounts.series;
        require!(series.settled, OptionsError::NotSettled);
        require!(now >= series.settled_at.saturating_add(vault.dispute_window_secs), OptionsError::DisputeWindow);

        let per_unit = series.payout_per_unit(series.settle_price)?;
        let qty = ctx.accounts.position.qty;
        let payout = usdc(qty, per_unit, false)?;
        series.open_qty -= qty;
        rereserve(vault, &mut ctx.accounts.market, series, per_unit)?;

        if payout > 0 {
            let mint_key = vault.usdc_mint;
            let seeds: &[&[u8]] = &[b"vault", mint_key.as_ref(), &[vault.bump]];
            token::transfer(
                CpiContext::new_with_signer(
                    ctx.accounts.token_program.to_account_info(),
                    Transfer { from: ctx.accounts.usdc_vault.to_account_info(), to: ctx.accounts.owner_usdc.to_account_info(), authority: vault.to_account_info() },
                    &[seeds],
                ),
                payout,
            )?;
        }
        Ok(())
    }

    /// Write (sell) `qty` of a series to the vault at a signed premium. The
    /// writer locks the full worst case in escrow and is paid the premium now.
    pub fn write(ctx: Context<Write>, key: SeriesKey, quote: Quote) -> Result<()> {
        let now = Clock::get()?.unix_timestamp;
        let vault = &ctx.accounts.vault;
        require!(!vault.paused, OptionsError::Paused);
        require!(ctx.accounts.market.enabled, OptionsError::MarketClosed);
        require!(key.strike > 0, OptionsError::BadSeries);
        match key.kind {
            KIND_PUT => require!(key.cap == 0, OptionsError::BadSeries),
            KIND_CALL => require!(key.cap > key.strike, OptionsError::BadSeries),
            _ => return err!(OptionsError::BadSeries),
        }
        require!(now < key.expiry.saturating_sub(vault.sale_cutoff_secs), OptionsError::SalesClosed);
        require!(now <= quote.valid_until, OptionsError::QuoteExpired);
        require!(quote.qty > 0 && quote.amount > 0, OptionsError::ZeroAmount);
        require!(quote.amount >= quote.limit, OptionsError::Slippage);

        let msg = quote_message(TAG_WRITE, &vault.key(), &ctx.accounts.writer.key(), &key.asset, key.kind, key.strike, key.cap, key.expiry, quote.qty, quote.amount, quote.valid_until, quote.nonce);
        verify_previous_ed25519(&ctx.accounts.ix_sysvar, &vault.quote_signer, &msg)?;

        let series = &mut ctx.accounts.series;
        if series.vault == Pubkey::default() {
            series.vault = vault.key();
            series.asset = key.asset;
            series.kind = key.kind;
            series.strike = key.strike;
            series.cap = key.cap;
            series.expiry = key.expiry;
            series.bump = ctx.bumps.series;
        }
        require!(!series.settled, OptionsError::AlreadySettled);
        let max_pay = series.max_payout_per_unit()?;
        let collateral = usdc(quote.qty, max_pay, true)?;
        // The vault never pays more than the option could be worth, and only
        // from USDC no buyer is owed.
        require!(quote.amount <= usdc(quote.qty, max_pay, false)?, OptionsError::PriceOutOfBounds);
        require!(quote.amount <= vault.free(ctx.accounts.usdc_vault.amount), OptionsError::InsufficientLiquidity);
        series.written_qty = series.written_qty.checked_add(quote.qty).ok_or(error!(OptionsError::Overflow))?;

        let w = &mut ctx.accounts.written;
        if w.writer == Pubkey::default() {
            w.writer = ctx.accounts.writer.key();
            w.series = series.key();
            w.bump = ctx.bumps.written;
        }
        w.qty = w.qty.checked_add(quote.qty).ok_or(error!(OptionsError::Overflow))?;
        w.collateral = w.collateral.checked_add(collateral).ok_or(error!(OptionsError::Overflow))?;
        w.premium_received = w.premium_received.checked_add(quote.amount).ok_or(error!(OptionsError::Overflow))?;

        token::transfer(
            CpiContext::new(
                ctx.accounts.token_program.to_account_info(),
                Transfer { from: ctx.accounts.writer_usdc.to_account_info(), to: ctx.accounts.escrow.to_account_info(), authority: ctx.accounts.writer.to_account_info() },
            ),
            collateral,
        )?;
        let mint_key = vault.usdc_mint;
        let seeds: &[&[u8]] = &[b"vault", mint_key.as_ref(), &[vault.bump]];
        token::transfer(
            CpiContext::new_with_signer(
                ctx.accounts.token_program.to_account_info(),
                Transfer { from: ctx.accounts.usdc_vault.to_account_info(), to: ctx.accounts.writer_usdc.to_account_info(), authority: ctx.accounts.vault.to_account_info() },
                &[seeds],
            ),
            quote.amount,
        )
    }

    /// Sets up the vault's delta hedge on Phoenix: the hedger key (a keeper
    /// that may only trade), the Phoenix and Ember program ids (configurable,
    /// so the same code works against mainnet ids or a devnet copy) and the
    /// margin cap. Creates the vault-owned USDC account margin moves through.
    pub fn init_hedge(ctx: Context<InitHedge>, hedger: Pubkey, phoenix_program: Pubkey, ember_program: Pubkey, max_hedge_bps: u16) -> Result<()> {
        require!(max_hedge_bps as u128 <= BPS, OptionsError::BadSeries);
        let v = &mut ctx.accounts.vault;
        v.hedger = hedger;
        v.phoenix_program = phoenix_program;
        v.ember_program = ember_program;
        v.max_hedge_bps = max_hedge_bps;
        v.hedge_usdc = ctx.accounts.hedge_usdc.key();
        v.hedge_usdc_bump = ctx.bumps.hedge_usdc;
        Ok(())
    }

    pub fn set_hedge(ctx: Context<Admin>, hedger: Pubkey, max_hedge_bps: u16) -> Result<()> {
        require!(max_hedge_bps as u128 <= BPS, OptionsError::BadSeries);
        ctx.accounts.vault.hedger = hedger;
        ctx.accounts.vault.max_hedge_bps = max_hedge_bps;
        Ok(())
    }

    /// Moves USDC from the vault to the hedge account (then into Phoenix with
    /// hedge_cpi). Only free USDC, and only up to the margin cap.
    pub fn hedge_fund(ctx: Context<HedgeMove>, amount: u64) -> Result<()> {
        let vault = &mut ctx.accounts.vault;
        let who = ctx.accounts.signer.key();
        require!(who == vault.admin || who == vault.hedger, OptionsError::NotHedger);
        require!(amount > 0, OptionsError::ZeroAmount);
        require!(amount <= vault.free(ctx.accounts.usdc_vault.amount), OptionsError::InsufficientLiquidity);
        let nav = vault.nav(ctx.accounts.usdc_vault.amount);
        vault.hedge_posted = vault.hedge_posted.checked_add(amount).ok_or(error!(OptionsError::Overflow))?;
        require!((vault.hedge_posted as u128) * BPS <= (nav as u128) * (vault.max_hedge_bps as u128), OptionsError::HedgeCap);
        let mint_key = vault.usdc_mint;
        let seeds: &[&[u8]] = &[b"vault", mint_key.as_ref(), &[vault.bump]];
        token::transfer(
            CpiContext::new_with_signer(
                ctx.accounts.token_program.to_account_info(),
                Transfer { from: ctx.accounts.usdc_vault.to_account_info(), to: ctx.accounts.hedge_usdc.to_account_info(), authority: vault.to_account_info() },
                &[seeds],
            ),
            amount,
        )
    }

    /// Brings hedge USDC back into the vault (after withdrawing it from
    /// Phoenix). `close` (admin only, once the Phoenix account is flat and
    /// emptied) must move everything and writes off whatever was not
    /// returned: fees and hedge losses then show in NAV. Returning more than
    /// was posted (a hedge profit) raises NAV the same way.
    pub fn hedge_return(ctx: Context<HedgeMove>, amount: u64, close: bool) -> Result<()> {
        let vault = &mut ctx.accounts.vault;
        let who = ctx.accounts.signer.key();
        require!(who == vault.admin || who == vault.hedger, OptionsError::NotHedger);
        require!(amount > 0, OptionsError::ZeroAmount);
        if close {
            require_keys_eq!(who, vault.admin, OptionsError::NotHedger);
            require!(amount == ctx.accounts.hedge_usdc.amount, OptionsError::BadQuantity);
            vault.hedge_posted = 0;
        } else {
            vault.hedge_posted = vault.hedge_posted.saturating_sub(amount);
        }
        let mint_key = vault.usdc_mint;
        let seeds: &[&[u8]] = &[b"vault", mint_key.as_ref(), &[vault.bump]];
        token::transfer(
            CpiContext::new_with_signer(
                ctx.accounts.token_program.to_account_info(),
                Transfer { from: ctx.accounts.hedge_usdc.to_account_info(), to: ctx.accounts.usdc_vault.to_account_info(), authority: vault.to_account_info() },
                &[seeds],
            ),
            amount,
        )
    }

    /// Lets Ember take `amount` of the vault's Phoenix collateral, the step
    /// before Ember swaps it back to USDC on the way out of Phoenix. Admin
    /// only, and the delegate can only be Ember's own state account.
    pub fn hedge_approve(ctx: Context<HedgeApprove>, amount: u64) -> Result<()> {
        let vault = &ctx.accounts.vault;
        let (ember_state, _) = Pubkey::find_program_address(&[vault.phoenix_program.as_ref(), b"state"], &vault.ember_program);
        require_keys_eq!(ctx.accounts.delegate.key(), ember_state, OptionsError::HedgeTarget);
        let mint_key = vault.usdc_mint;
        let seeds: &[&[u8]] = &[b"vault", mint_key.as_ref(), &[vault.bump]];
        token::approve(
            CpiContext::new_with_signer(
                ctx.accounts.token_program.to_account_info(),
                token::Approve { to: ctx.accounts.source.to_account_info(), delegate: ctx.accounts.delegate.to_account_info(), authority: vault.to_account_info() },
                &[seeds],
            ),
            amount,
        )
    }

    /// Calls Phoenix (or Ember) with the vault as the signing authority.
    /// remaining_accounts = [target program, ...the instruction's accounts].
    /// The hedger key may place and cancel orders and top up margin along a
    /// pinned path (vault hedge account -> a vault-owned collateral account
    /// -> the vault's own Phoenix trader account). Withdrawing and anything
    /// else need the admin. Loss is bounded by the margin posted (hedge_fund's cap).
    pub fn hedge_cpi<'info>(ctx: Context<'_, '_, 'info, 'info, HedgeCpi<'info>>, data: Vec<u8>) -> Result<()> {
        let vault = &ctx.accounts.vault;
        let who = ctx.accounts.signer.key();
        let is_admin = who == vault.admin;
        require!(is_admin || who == vault.hedger, OptionsError::NotHedger);
        let (target, rest) = ctx.remaining_accounts.split_first().ok_or(error!(OptionsError::HedgeTarget))?;
        let target_key = target.key();
        require!(target_key == vault.phoenix_program || target_key == vault.ember_program, OptionsError::HedgeTarget);
        if !is_admin {
            require!(data.len() >= 8, OptionsError::HedgeNotAllowed);
            let d: [u8; 8] = data[..8].try_into().unwrap();
            // sha256("global:<name>")[..8].
            const ORDERS: [[u8; 8]; 5] = [
                [0x5a, 0x76, 0xc0, 0xfc, 0xc0, 0x63, 0x27, 0x91], // place_market_order
                [0x6c, 0xb0, 0x21, 0xba, 0x92, 0xe5, 0x01, 0xc5], // place_limit_order
                [0xea, 0xcc, 0x7e, 0x5e, 0xde, 0x16, 0x8d, 0x18], // cancel_orders_by_id
                [0x62, 0xbf, 0x4b, 0xdc, 0x73, 0x28, 0x47, 0xed], // cancel_all
                [0x1a, 0xd1, 0xf4, 0xfd, 0x3b, 0xaf, 0xe3, 0x36], // cancel_up_to
            ];
            const EMBER_DEPOSIT: [u8; 8] = [0xf2, 0x23, 0xc6, 0x89, 0x52, 0xe1, 0xf2, 0xb6]; // Ember: deposit
            const DEPOSIT_FUNDS: [u8; 8] = [0xca, 0x27, 0x34, 0xd3, 0x35, 0x14, 0xfa, 0x58]; // Phoenix: deposit_funds
            let vault_key = vault.key();
            if target_key == vault.phoenix_program && ORDERS.contains(&d) {
                // Trading: Phoenix itself only lets the vault trade its own trader accounts.
            } else if target_key == vault.ember_program && d == EMBER_DEPOSIT {
                // Margin top-up, step 1: USDC from the vault's hedge account to
                // a collateral account the vault owns. Nothing can leave the vault.
                require!(rest.len() >= 6, OptionsError::HedgeNotAllowed);
                require_keys_eq!(rest[0].key(), vault_key, OptionsError::HedgeNotAllowed);
                require_keys_eq!(rest[4].key(), vault.hedge_usdc, OptionsError::HedgeNotAllowed);
                require!(token_owner(&rest[5])? == vault_key, OptionsError::HedgeNotAllowed);
            } else if target_key == vault.phoenix_program && d == DEPOSIT_FUNDS {
                // Step 2: from that collateral account into the vault's own Phoenix trader account.
                require!(rest.len() >= 6, OptionsError::HedgeNotAllowed);
                require_keys_eq!(rest[3].key(), vault_key, OptionsError::HedgeNotAllowed);
                require!(token_owner(&rest[4])? == vault_key, OptionsError::HedgeNotAllowed);
                let (own_trader, _) = Pubkey::find_program_address(&[b"trader", vault_key.as_ref(), &[0], &[0]], &vault.phoenix_program);
                require_keys_eq!(rest[5].key(), own_trader, OptionsError::HedgeNotAllowed);
            } else {
                return err!(OptionsError::HedgeNotAllowed);
            }
        }

        let vault_key = vault.key();
        let metas: Vec<AccountMeta> = rest
            .iter()
            .map(|a| AccountMeta { pubkey: a.key(), is_signer: a.is_signer || a.key() == vault_key, is_writable: a.is_writable })
            .collect();
        let mut infos: Vec<AccountInfo> = rest.to_vec();
        infos.push(ctx.accounts.vault.to_account_info());
        infos.push(target.clone());
        let mint_key = vault.usdc_mint;
        let seeds: &[&[u8]] = &[b"vault", mint_key.as_ref(), &[vault.bump]];
        invoke_signed(&Instruction { program_id: target_key, accounts: metas, data }, &infos, &[seeds])?;
        Ok(())
    }

    /// Buy back (cover) `qty` of what the writer wrote, at a signed ask: the
    /// writer's stop-loss. Paid out of the writer's own escrowed collateral
    /// (the ask to the vault, the rest of the released share back to them),
    /// so it cannot fail for want of USDC in their wallet. Allowed until
    /// expiry, not just until the sale cutoff, and while paused: closing
    /// only ever reduces risk.
    pub fn cover(ctx: Context<Cover>, quote: Quote) -> Result<()> {
        let now = Clock::get()?.unix_timestamp;
        let vault = &ctx.accounts.vault;
        let series = &mut ctx.accounts.series;
        require!(!series.settled, OptionsError::AlreadySettled);
        require!(now < series.expiry, OptionsError::Expired);
        require!(now <= quote.valid_until, OptionsError::QuoteExpired);
        require!(quote.qty > 0, OptionsError::ZeroAmount);
        require!(quote.amount <= quote.limit, OptionsError::Slippage);
        let w = &mut ctx.accounts.written;
        require!(quote.qty <= w.qty, OptionsError::BadQuantity);

        let msg = quote_message(TAG_COVER, &vault.key(), &ctx.accounts.writer.key(), &series.asset, series.kind, series.strike, series.cap, series.expiry, quote.qty, quote.amount, quote.valid_until, quote.nonce);
        verify_previous_ed25519(&ctx.accounts.ix_sysvar, &vault.quote_signer, &msg)?;

        let max_pay = series.max_payout_per_unit()?;
        require!(quote.amount <= usdc(quote.qty, max_pay, false)?, OptionsError::PriceOutOfBounds);
        // Release the covered share of the collateral, rounded down so what
        // stays always covers the rest.
        let release = u64::try_from((w.collateral as u128) * (quote.qty as u128) / (w.qty as u128)).map_err(|_| error!(OptionsError::Overflow))?;
        require!(quote.amount <= release, OptionsError::PriceOutOfBounds);
        w.qty -= quote.qty;
        w.collateral -= release;
        series.written_qty -= quote.qty;

        let mint_key = vault.usdc_mint;
        let seeds: &[&[u8]] = &[b"vault", mint_key.as_ref(), &[vault.bump]];
        let tp = ctx.accounts.token_program.to_account_info();
        let escrow = ctx.accounts.escrow.to_account_info();
        let authority = ctx.accounts.vault.to_account_info();
        for (to, amount) in [(ctx.accounts.usdc_vault.to_account_info(), quote.amount), (ctx.accounts.writer_usdc.to_account_info(), release - quote.amount)] {
            if amount > 0 {
                token::transfer(CpiContext::new_with_signer(tp.clone(), Transfer { from: escrow.clone(), to, authority: authority.clone() }, &[seeds]), amount)?;
            }
        }
        Ok(())
    }

    /// After settlement and the dispute window: what the written options are
    /// worth goes from escrow to the vault, the rest back to the writer.
    /// Anyone can call it (a writer who owes cannot hold the vault's money
    /// hostage by never claiming); funds only ever go to the vault and to the
    /// writer's own USDC account.
    pub fn claim_written(ctx: Context<ClaimWritten>) -> Result<()> {
        let now = Clock::get()?.unix_timestamp;
        let vault = &ctx.accounts.vault;
        let series = &mut ctx.accounts.series;
        require!(series.settled, OptionsError::NotSettled);
        require!(now >= series.settled_at.saturating_add(vault.dispute_window_secs), OptionsError::DisputeWindow);

        let w = &ctx.accounts.written;
        // Rounded up: the writer owes, so dust goes to the vault.
        let owed = usdc(w.qty, series.payout_per_unit(series.settle_price)?, true)?.min(w.collateral);
        let back = w.collateral - owed;
        series.written_qty -= w.qty;

        let mint_key = vault.usdc_mint;
        let seeds: &[&[u8]] = &[b"vault", mint_key.as_ref(), &[vault.bump]];
        let tp = ctx.accounts.token_program.to_account_info();
        let escrow = ctx.accounts.escrow.to_account_info();
        let authority = ctx.accounts.vault.to_account_info();
        for (to, amount) in [(ctx.accounts.usdc_vault.to_account_info(), owed), (ctx.accounts.writer_usdc.to_account_info(), back)] {
            if amount > 0 {
                token::transfer(CpiContext::new_with_signer(tp.clone(), Transfer { from: escrow.clone(), to, authority: authority.clone() }, &[seeds]), amount)?;
            }
        }
        Ok(())
    }

    /// Links a market to its token for covered calls, and creates the vault's
    /// two token accounts for it (locked tokens, and tokens received).
    pub fn set_asset_mint(ctx: Context<SetAssetMint>, asset: [u8; 8]) -> Result<()> {
        let a = &mut ctx.accounts.asset_mint;
        a.vault = ctx.accounts.vault.key();
        a.asset = asset;
        a.mint = ctx.accounts.mint.key();
        a.locked = ctx.accounts.locked.key();
        a.inventory = ctx.accounts.inventory.key();
        a.bump = ctx.bumps.asset_mint;
        a.locked_bump = ctx.bumps.locked;
        a.inventory_bump = ctx.bumps.inventory;
        Ok(())
    }

    /// Lock tokens and write a covered call to the vault at a signed premium,
    /// paid now in USDC. The locked tokens are the whole collateral: the call
    /// is settled in them, so the vault takes no USDC risk on it.
    pub fn lock_and_write(ctx: Context<LockAndWrite>, key: SeriesKey, quote: Quote) -> Result<()> {
        let now = Clock::get()?.unix_timestamp;
        let vault = &ctx.accounts.vault;
        require!(!vault.paused, OptionsError::Paused);
        require!(ctx.accounts.market.enabled, OptionsError::MarketClosed);
        require!(key.kind == KIND_COVERED_CALL && key.cap == 0 && key.strike > 0, OptionsError::BadSeries);
        require!(now < key.expiry.saturating_sub(vault.sale_cutoff_secs), OptionsError::SalesClosed);
        require!(now <= quote.valid_until, OptionsError::QuoteExpired);
        require!(quote.qty > 0 && quote.amount > 0, OptionsError::ZeroAmount);
        require!(quote.amount >= quote.limit, OptionsError::Slippage);

        let msg = quote_message(TAG_LOCK, &vault.key(), &ctx.accounts.writer.key(), &key.asset, key.kind, key.strike, key.cap, key.expiry, quote.qty, quote.amount, quote.valid_until, quote.nonce);
        verify_previous_ed25519(&ctx.accounts.ix_sysvar, &vault.quote_signer, &msg)?;

        // A call struck above spot is worth less than the strike; the quote is
        // signed, this is a backstop. Paid only from USDC no buyer is owed.
        require!(quote.amount <= usdc(quote.qty, key.strike, false)?, OptionsError::PriceOutOfBounds);
        require!(quote.amount <= vault.free(ctx.accounts.usdc_vault.amount), OptionsError::InsufficientLiquidity);

        let series = &mut ctx.accounts.series;
        if series.vault == Pubkey::default() {
            series.vault = vault.key();
            series.asset = key.asset;
            series.kind = key.kind;
            series.strike = key.strike;
            series.cap = key.cap;
            series.expiry = key.expiry;
            series.bump = ctx.bumps.series;
        }
        require!(!series.settled, OptionsError::AlreadySettled);
        series.written_qty = series.written_qty.checked_add(quote.qty).ok_or(error!(OptionsError::Overflow))?;

        let l = &mut ctx.accounts.locked_position;
        if l.writer == Pubkey::default() {
            l.writer = ctx.accounts.writer.key();
            l.series = series.key();
            l.bump = ctx.bumps.locked_position;
        }
        l.qty = l.qty.checked_add(quote.qty).ok_or(error!(OptionsError::Overflow))?;
        l.premium_received = l.premium_received.checked_add(quote.amount).ok_or(error!(OptionsError::Overflow))?;

        token::transfer(
            CpiContext::new(
                ctx.accounts.token_program.to_account_info(),
                Transfer { from: ctx.accounts.writer_tokens.to_account_info(), to: ctx.accounts.locked.to_account_info(), authority: ctx.accounts.writer.to_account_info() },
            ),
            quote.qty,
        )?;
        let mint_key = vault.usdc_mint;
        let seeds: &[&[u8]] = &[b"vault", mint_key.as_ref(), &[vault.bump]];
        token::transfer(
            CpiContext::new_with_signer(
                ctx.accounts.token_program.to_account_info(),
                Transfer { from: ctx.accounts.usdc_vault.to_account_info(), to: ctx.accounts.writer_usdc.to_account_info(), authority: ctx.accounts.vault.to_account_info() },
                &[seeds],
            ),
            quote.amount,
        )
    }

    /// After settlement and the dispute window: the tokens the covered call
    /// owes go to the vault, the rest back to the writer. Anyone can call it;
    /// tokens only ever go to the vault and to the writer's own account.
    pub fn claim_locked(ctx: Context<ClaimLocked>) -> Result<()> {
        let now = Clock::get()?.unix_timestamp;
        let vault = &ctx.accounts.vault;
        let series = &mut ctx.accounts.series;
        require!(series.kind == KIND_COVERED_CALL, OptionsError::BadSeries);
        require!(series.settled, OptionsError::NotSettled);
        require!(now >= series.settled_at.saturating_add(vault.dispute_window_secs), OptionsError::DisputeWindow);

        let l = &ctx.accounts.locked_position;
        let owed = covered_owed(l.qty, series.strike, series.settle_price)?;
        let back = l.qty - owed;
        series.written_qty -= l.qty;

        let mint_key = vault.usdc_mint;
        let seeds: &[&[u8]] = &[b"vault", mint_key.as_ref(), &[vault.bump]];
        let tp = ctx.accounts.token_program.to_account_info();
        let from = ctx.accounts.locked.to_account_info();
        let authority = ctx.accounts.vault.to_account_info();
        for (to, amount) in [(ctx.accounts.inventory.to_account_info(), owed), (ctx.accounts.writer_tokens.to_account_info(), back)] {
            if amount > 0 {
                token::transfer(CpiContext::new_with_signer(tp.clone(), Transfer { from: from.clone(), to, authority: authority.clone() }, &[seeds]), amount)?;
            }
        }
        Ok(())
    }
}

#[derive(Accounts)]
#[instruction(asset: [u8; 8])]
pub struct SetAssetMint<'info> {
    #[account(mut)]
    pub admin: Signer<'info>,
    #[account(has_one = admin)]
    pub vault: Box<Account<'info, Vault>>,
    #[account(has_one = vault, seeds = [b"market", vault.key().as_ref(), &asset], bump = market.bump)]
    pub market: Box<Account<'info, Market>>,
    pub mint: Box<Account<'info, Mint>>,
    #[account(init, payer = admin, space = 8 + AssetMint::INIT_SPACE, seeds = [b"asset_mint", vault.key().as_ref(), &asset], bump)]
    pub asset_mint: Box<Account<'info, AssetMint>>,
    #[account(init, payer = admin, token::mint = mint, token::authority = vault, seeds = [b"locked", vault.key().as_ref(), &asset], bump)]
    pub locked: Box<Account<'info, TokenAccount>>,
    #[account(init, payer = admin, token::mint = mint, token::authority = vault, seeds = [b"inventory", vault.key().as_ref(), &asset], bump)]
    pub inventory: Box<Account<'info, TokenAccount>>,
    pub token_program: Program<'info, Token>,
    pub system_program: Program<'info, System>,
}

#[derive(Accounts)]
#[instruction(key: SeriesKey, quote: Quote)]
pub struct LockAndWrite<'info> {
    #[account(mut)]
    pub writer: Signer<'info>,
    #[account(has_one = usdc_vault)]
    pub vault: Box<Account<'info, Vault>>,
    #[account(has_one = vault, seeds = [b"market", vault.key().as_ref(), &key.asset], bump = market.bump)]
    pub market: Box<Account<'info, Market>>,
    #[account(has_one = vault, has_one = locked, seeds = [b"asset_mint", vault.key().as_ref(), &key.asset], bump = asset_mint.bump)]
    pub asset_mint: Box<Account<'info, AssetMint>>,
    #[account(
        init_if_needed, payer = writer, space = 8 + Series::INIT_SPACE,
        seeds = [b"series", vault.key().as_ref(), &key.asset, &[key.kind], &key.strike.to_le_bytes(), &key.cap.to_le_bytes(), &key.expiry.to_le_bytes()],
        bump
    )]
    pub series: Box<Account<'info, Series>>,
    #[account(
        init_if_needed, payer = writer, space = 8 + Locked::INIT_SPACE,
        seeds = [b"locked_pos", series.key().as_ref(), writer.key().as_ref()],
        bump
    )]
    pub locked_position: Box<Account<'info, Locked>>,
    #[account(init, payer = writer, space = 8 + NonceUsed::INIT_SPACE, seeds = [b"nonce", vault.key().as_ref(), &quote.nonce.to_le_bytes()], bump)]
    pub nonce: Box<Account<'info, NonceUsed>>,
    #[account(mut, token::mint = asset_mint.mint, token::authority = writer)]
    pub writer_tokens: Box<Account<'info, TokenAccount>>,
    #[account(mut, token::mint = vault.usdc_mint, token::authority = writer)]
    pub writer_usdc: Box<Account<'info, TokenAccount>>,
    #[account(mut)]
    pub locked: Box<Account<'info, TokenAccount>>,
    #[account(mut)]
    pub usdc_vault: Box<Account<'info, TokenAccount>>,
    /// CHECK: the instructions sysvar, checked by address.
    #[account(address = IX_SYSVAR_ID)]
    pub ix_sysvar: AccountInfo<'info>,
    pub token_program: Program<'info, Token>,
    pub system_program: Program<'info, System>,
}

#[derive(Accounts)]
pub struct ClaimLocked<'info> {
    pub caller: Signer<'info>,
    /// CHECK: the writer on record; receives the closed account's rent.
    #[account(mut)]
    pub writer: UncheckedAccount<'info>,
    pub vault: Box<Account<'info, Vault>>,
    #[account(mut, has_one = vault)]
    pub series: Box<Account<'info, Series>>,
    #[account(has_one = vault, has_one = locked, has_one = inventory, seeds = [b"asset_mint", vault.key().as_ref(), &series.asset], bump = asset_mint.bump)]
    pub asset_mint: Box<Account<'info, AssetMint>>,
    #[account(mut, close = writer, has_one = writer, has_one = series, seeds = [b"locked_pos", series.key().as_ref(), writer.key().as_ref()], bump = locked_position.bump)]
    pub locked_position: Box<Account<'info, Locked>>,
    #[account(mut, token::mint = asset_mint.mint, token::authority = writer)]
    pub writer_tokens: Box<Account<'info, TokenAccount>>,
    #[account(mut)]
    pub locked: Box<Account<'info, TokenAccount>>,
    #[account(mut)]
    pub inventory: Box<Account<'info, TokenAccount>>,
    pub token_program: Program<'info, Token>,
}

#[derive(Accounts)]
pub struct InitVault<'info> {
    #[account(mut)]
    pub admin: Signer<'info>,
    pub usdc_mint: Account<'info, Mint>,
    #[account(init, payer = admin, space = 8 + Vault::INIT_SPACE, seeds = [b"vault", usdc_mint.key().as_ref()], bump)]
    pub vault: Account<'info, Vault>,
    #[account(init, payer = admin, seeds = [b"usdc", vault.key().as_ref()], bump, token::mint = usdc_mint, token::authority = vault)]
    pub usdc_vault: Account<'info, TokenAccount>,
    #[account(init, payer = admin, seeds = [b"shares", vault.key().as_ref()], bump, mint::decimals = 6, mint::authority = vault)]
    pub share_mint: Account<'info, Mint>,
    #[account(init, payer = admin, seeds = [b"escrow", vault.key().as_ref()], bump, token::mint = usdc_mint, token::authority = vault)]
    pub escrow: Account<'info, TokenAccount>,
    pub token_program: Program<'info, Token>,
    pub system_program: Program<'info, System>,
}

#[derive(Accounts)]
#[instruction(asset: [u8; 8])]
pub struct AddMarket<'info> {
    #[account(mut)]
    pub admin: Signer<'info>,
    #[account(has_one = admin)]
    pub vault: Account<'info, Vault>,
    #[account(init, payer = admin, space = 8 + Market::INIT_SPACE, seeds = [b"market", vault.key().as_ref(), &asset], bump)]
    pub market: Account<'info, Market>,
    pub system_program: Program<'info, System>,
}

#[derive(Accounts)]
pub struct UpdateMarket<'info> {
    pub admin: Signer<'info>,
    #[account(has_one = admin)]
    pub vault: Account<'info, Vault>,
    #[account(mut, has_one = vault)]
    pub market: Account<'info, Market>,
}

#[derive(Accounts)]
pub struct Admin<'info> {
    pub admin: Signer<'info>,
    #[account(mut, has_one = admin)]
    pub vault: Account<'info, Vault>,
}

#[derive(Accounts)]
pub struct Lp<'info> {
    pub user: Signer<'info>,
    #[account(has_one = usdc_vault, has_one = share_mint)]
    pub vault: Account<'info, Vault>,
    #[account(mut)]
    pub usdc_vault: Account<'info, TokenAccount>,
    #[account(mut)]
    pub share_mint: Account<'info, Mint>,
    #[account(mut, token::mint = vault.usdc_mint, token::authority = user)]
    pub user_usdc: Account<'info, TokenAccount>,
    #[account(mut, token::mint = share_mint, token::authority = user)]
    pub user_shares: Account<'info, TokenAccount>,
    pub token_program: Program<'info, Token>,
}

#[derive(Accounts)]
#[instruction(key: SeriesKey, quote: Quote)]
pub struct Buy<'info> {
    #[account(mut)]
    pub buyer: Signer<'info>,
    #[account(mut, has_one = usdc_vault)]
    pub vault: Account<'info, Vault>,
    #[account(mut, has_one = vault, seeds = [b"market", vault.key().as_ref(), &key.asset], bump = market.bump)]
    pub market: Account<'info, Market>,
    #[account(
        init_if_needed, payer = buyer, space = 8 + Series::INIT_SPACE,
        seeds = [b"series", vault.key().as_ref(), &key.asset, &[key.kind], &key.strike.to_le_bytes(), &key.cap.to_le_bytes(), &key.expiry.to_le_bytes()],
        bump
    )]
    pub series: Account<'info, Series>,
    #[account(
        init_if_needed, payer = buyer, space = 8 + Position::INIT_SPACE,
        seeds = [b"position", series.key().as_ref(), buyer.key().as_ref()],
        bump
    )]
    pub position: Account<'info, Position>,
    #[account(init, payer = buyer, space = 8 + NonceUsed::INIT_SPACE, seeds = [b"nonce", vault.key().as_ref(), &quote.nonce.to_le_bytes()], bump)]
    pub nonce: Account<'info, NonceUsed>,
    #[account(mut, token::mint = vault.usdc_mint, token::authority = buyer)]
    pub buyer_usdc: Account<'info, TokenAccount>,
    #[account(mut)]
    pub usdc_vault: Account<'info, TokenAccount>,
    /// CHECK: the instructions sysvar, checked by address.
    #[account(address = IX_SYSVAR_ID)]
    pub ix_sysvar: AccountInfo<'info>,
    pub token_program: Program<'info, Token>,
    pub system_program: Program<'info, System>,
}

#[derive(Accounts)]
#[instruction(quote: Quote)]
pub struct Sell<'info> {
    #[account(mut)]
    pub owner: Signer<'info>,
    #[account(mut, has_one = usdc_vault)]
    pub vault: Account<'info, Vault>,
    #[account(mut, has_one = vault)]
    pub series: Account<'info, Series>,
    #[account(mut, has_one = vault, seeds = [b"market", vault.key().as_ref(), &series.asset], bump = market.bump)]
    pub market: Account<'info, Market>,
    #[account(mut, has_one = owner, has_one = series, seeds = [b"position", series.key().as_ref(), owner.key().as_ref()], bump = position.bump)]
    pub position: Account<'info, Position>,
    #[account(init, payer = owner, space = 8 + NonceUsed::INIT_SPACE, seeds = [b"nonce", vault.key().as_ref(), &quote.nonce.to_le_bytes()], bump)]
    pub nonce: Account<'info, NonceUsed>,
    #[account(mut, token::mint = vault.usdc_mint, token::authority = owner)]
    pub owner_usdc: Account<'info, TokenAccount>,
    #[account(mut)]
    pub usdc_vault: Account<'info, TokenAccount>,
    /// CHECK: the instructions sysvar, checked by address.
    #[account(address = IX_SYSVAR_ID)]
    pub ix_sysvar: AccountInfo<'info>,
    pub token_program: Program<'info, Token>,
    pub system_program: Program<'info, System>,
}

#[derive(Accounts)]
pub struct Settle<'info> {
    pub caller: Signer<'info>,
    #[account(mut)]
    pub vault: Account<'info, Vault>,
    #[account(mut, has_one = vault)]
    pub series: Account<'info, Series>,
    #[account(mut, has_one = vault, seeds = [b"market", vault.key().as_ref(), &series.asset], bump = market.bump)]
    pub market: Account<'info, Market>,
    /// CHECK: the instructions sysvar, checked by address.
    #[account(address = IX_SYSVAR_ID)]
    pub ix_sysvar: AccountInfo<'info>,
}

#[derive(Accounts)]
pub struct Claim<'info> {
    #[account(mut)]
    pub owner: Signer<'info>,
    #[account(mut, has_one = usdc_vault)]
    pub vault: Account<'info, Vault>,
    #[account(mut, has_one = vault)]
    pub series: Account<'info, Series>,
    #[account(mut, has_one = vault, seeds = [b"market", vault.key().as_ref(), &series.asset], bump = market.bump)]
    pub market: Account<'info, Market>,
    #[account(mut, close = owner, has_one = owner, has_one = series, seeds = [b"position", series.key().as_ref(), owner.key().as_ref()], bump = position.bump)]
    pub position: Account<'info, Position>,
    #[account(mut, token::mint = vault.usdc_mint, token::authority = owner)]
    pub owner_usdc: Account<'info, TokenAccount>,
    #[account(mut)]
    pub usdc_vault: Account<'info, TokenAccount>,
    pub token_program: Program<'info, Token>,
}

#[derive(Accounts)]
#[instruction(key: SeriesKey, quote: Quote)]
pub struct Write<'info> {
    #[account(mut)]
    pub writer: Signer<'info>,
    #[account(has_one = usdc_vault, has_one = escrow)]
    pub vault: Account<'info, Vault>,
    #[account(has_one = vault, seeds = [b"market", vault.key().as_ref(), &key.asset], bump = market.bump)]
    pub market: Account<'info, Market>,
    #[account(
        init_if_needed, payer = writer, space = 8 + Series::INIT_SPACE,
        seeds = [b"series", vault.key().as_ref(), &key.asset, &[key.kind], &key.strike.to_le_bytes(), &key.cap.to_le_bytes(), &key.expiry.to_le_bytes()],
        bump
    )]
    pub series: Account<'info, Series>,
    #[account(
        init_if_needed, payer = writer, space = 8 + Written::INIT_SPACE,
        seeds = [b"written", series.key().as_ref(), writer.key().as_ref()],
        bump
    )]
    pub written: Account<'info, Written>,
    #[account(init, payer = writer, space = 8 + NonceUsed::INIT_SPACE, seeds = [b"nonce", vault.key().as_ref(), &quote.nonce.to_le_bytes()], bump)]
    pub nonce: Account<'info, NonceUsed>,
    #[account(mut, token::mint = vault.usdc_mint, token::authority = writer)]
    pub writer_usdc: Account<'info, TokenAccount>,
    #[account(mut)]
    pub usdc_vault: Account<'info, TokenAccount>,
    #[account(mut)]
    pub escrow: Account<'info, TokenAccount>,
    /// CHECK: the instructions sysvar, checked by address.
    #[account(address = IX_SYSVAR_ID)]
    pub ix_sysvar: AccountInfo<'info>,
    pub token_program: Program<'info, Token>,
    pub system_program: Program<'info, System>,
}

#[derive(Accounts)]
pub struct ClaimWritten<'info> {
    pub caller: Signer<'info>,
    /// CHECK: the writer on record; receives the closed account's rent.
    #[account(mut)]
    pub writer: UncheckedAccount<'info>,
    #[account(has_one = usdc_vault, has_one = escrow)]
    pub vault: Account<'info, Vault>,
    #[account(mut, has_one = vault)]
    pub series: Account<'info, Series>,
    #[account(mut, close = writer, has_one = writer, has_one = series, seeds = [b"written", series.key().as_ref(), writer.key().as_ref()], bump = written.bump)]
    pub written: Account<'info, Written>,
    #[account(mut, token::mint = vault.usdc_mint, token::authority = writer)]
    pub writer_usdc: Account<'info, TokenAccount>,
    #[account(mut)]
    pub usdc_vault: Account<'info, TokenAccount>,
    #[account(mut)]
    pub escrow: Account<'info, TokenAccount>,
    pub token_program: Program<'info, Token>,
}

#[derive(Accounts)]
#[instruction(quote: Quote)]
pub struct Cover<'info> {
    #[account(mut)]
    pub writer: Signer<'info>,
    #[account(has_one = usdc_vault, has_one = escrow)]
    pub vault: Account<'info, Vault>,
    #[account(mut, has_one = vault)]
    pub series: Account<'info, Series>,
    #[account(mut, has_one = writer, has_one = series, seeds = [b"written", series.key().as_ref(), writer.key().as_ref()], bump = written.bump)]
    pub written: Account<'info, Written>,
    #[account(init, payer = writer, space = 8 + NonceUsed::INIT_SPACE, seeds = [b"nonce", vault.key().as_ref(), &quote.nonce.to_le_bytes()], bump)]
    pub nonce: Account<'info, NonceUsed>,
    #[account(mut, token::mint = vault.usdc_mint, token::authority = writer)]
    pub writer_usdc: Account<'info, TokenAccount>,
    #[account(mut)]
    pub usdc_vault: Account<'info, TokenAccount>,
    #[account(mut)]
    pub escrow: Account<'info, TokenAccount>,
    /// CHECK: the instructions sysvar, checked by address.
    #[account(address = IX_SYSVAR_ID)]
    pub ix_sysvar: AccountInfo<'info>,
    pub token_program: Program<'info, Token>,
    pub system_program: Program<'info, System>,
}

#[derive(Accounts)]
pub struct InitHedge<'info> {
    #[account(mut)]
    pub admin: Signer<'info>,
    #[account(mut, has_one = admin)]
    pub vault: Account<'info, Vault>,
    #[account(address = vault.usdc_mint)]
    pub usdc_mint: Account<'info, Mint>,
    #[account(init, payer = admin, seeds = [b"hedge_usdc", vault.key().as_ref()], bump, token::mint = usdc_mint, token::authority = vault)]
    pub hedge_usdc: Account<'info, TokenAccount>,
    pub token_program: Program<'info, Token>,
    pub system_program: Program<'info, System>,
}

#[derive(Accounts)]
pub struct HedgeMove<'info> {
    pub signer: Signer<'info>,
    #[account(mut, has_one = usdc_vault, has_one = hedge_usdc)]
    pub vault: Account<'info, Vault>,
    #[account(mut)]
    pub usdc_vault: Account<'info, TokenAccount>,
    #[account(mut)]
    pub hedge_usdc: Account<'info, TokenAccount>,
    pub token_program: Program<'info, Token>,
}

#[derive(Accounts)]
pub struct HedgeCpi<'info> {
    pub signer: Signer<'info>,
    pub vault: Account<'info, Vault>,
}

#[derive(Accounts)]
pub struct HedgeApprove<'info> {
    pub admin: Signer<'info>,
    #[account(has_one = admin)]
    pub vault: Account<'info, Vault>,
    /// The vault's Phoenix collateral token account.
    #[account(mut, token::authority = vault)]
    pub source: Account<'info, TokenAccount>,
    /// CHECK: must be Ember's state PDA (checked in the handler).
    pub delegate: UncheckedAccount<'info>,
    pub token_program: Program<'info, Token>,
}

/// The owner field of an SPL token account (fails for anything else).
fn token_owner(a: &AccountInfo) -> Result<Pubkey> {
    require_keys_eq!(*a.owner, anchor_spl::token::ID, OptionsError::HedgeNotAllowed);
    let data = a.try_borrow_data()?;
    require!(data.len() >= 64, OptionsError::HedgeNotAllowed);
    Ok(Pubkey::new_from_array(data[32..64].try_into().unwrap()))
}
