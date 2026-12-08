use anchor_lang::prelude::*;

use crate::errors::OptionsError;

/// Units: USDC and prices both have 6 decimals; quantities are base units
/// with 6 decimals (1 SOL = 1_000_000). So qty * price / 1e6 is USDC base units.
pub const UNIT: u128 = 1_000_000;
pub const BPS: u128 = 10_000;

pub const KIND_PUT: u8 = 0;
pub const KIND_CALL: u8 = 1; // always capped: payout per unit is min(S, cap) - K
/// A covered call a holder writes to the vault against tokens they lock. It
/// pays in those tokens, never in USDC: at settlement price S above strike K
/// the vault takes qty * (S - K) / S of them, worth exactly the call's payout.
pub const KIND_COVERED_CALL: u8 = 2;

#[account]
#[derive(InitSpace)]
pub struct Vault {
    pub admin: Pubkey,
    /// Signs buy and sell-back quotes (the off-chain pricer).
    pub quote_signer: Pubkey,
    /// Signs settlement prices (the CoinGecko settlement keeper).
    pub oracle_signer: Pubkey,
    pub usdc_mint: Pubkey,
    pub usdc_vault: Pubkey,
    pub share_mint: Pubkey,
    /// Worst-case payout still owed across all series (USDC base units).
    pub total_reserved: u64,
    /// total_reserved may not exceed this share of the vault's USDC.
    pub max_reserved_bps: u16,
    /// Worst-case payout cap for any one series (USDC base units).
    pub series_cap: u64,
    /// No new sales within this many seconds of expiry.
    pub sale_cutoff_secs: i64,
    /// Seconds after settlement before claims open; the admin may re-settle
    /// (with a fresh oracle signature) inside it.
    pub dispute_window_secs: i64,
    pub paused: bool,
    pub bump: u8,
    pub usdc_vault_bump: u8,
    pub share_mint_bump: u8,
    /// Writers' collateral, kept apart from the LPs' USDC.
    pub escrow: Pubkey,
    pub escrow_bump: u8,
    /// Delta hedge on a perp venue (Phoenix). Set by init_hedge.
    pub hedger: Pubkey,
    pub phoenix_program: Pubkey,
    pub ember_program: Pubkey,
    /// Vault-owned USDC account the hedge margin moves through.
    pub hedge_usdc: Pubkey,
    pub hedge_usdc_bump: u8,
    /// USDC sent out for hedging, at cost (the hedge's P&L is not marked here).
    pub hedge_posted: u64,
    /// hedge_posted may not exceed this share of NAV.
    pub max_hedge_bps: u16,
}

impl Vault {
    /// What LP shares are worth: USDC held, plus margin posted for the hedge
    /// (at cost), minus the worst case still owed.
    pub fn nav(&self, usdc_balance: u64) -> u64 {
        usdc_balance.saturating_add(self.hedge_posted).saturating_sub(self.total_reserved)
    }

    /// USDC in the vault that no buyer is owed: what can actually leave now.
    pub fn free(&self, usdc_balance: u64) -> u64 {
        usdc_balance.saturating_sub(self.total_reserved)
    }
}

/// One listed underlying (SOL, BTC, ETH, ...). All markets share the vault's
/// USDC, but each has its own reserve cap and its own pause, so one
/// underlying cannot use up the whole vault.
#[account]
#[derive(InitSpace)]
pub struct Market {
    pub vault: Pubkey,
    pub asset: [u8; 8],
    pub enabled: bool,
    /// Worst case (actual after settlement) still owed on this market.
    pub reserved: u64,
    /// `reserved` may not exceed this (USDC base units).
    pub reserve_cap: u64,
    pub bump: u8,
}

#[account]
#[derive(InitSpace)]
pub struct Series {
    pub vault: Pubkey,
    pub asset: [u8; 8],
    pub kind: u8,
    pub strike: u64,
    /// Calls only: the payout stops at this price. 0 for puts.
    pub cap: u64,
    pub expiry: i64,
    pub open_qty: u64,
    /// Worst case owed on open_qty before settlement; actual owed after.
    pub reserved: u64,
    pub settled: bool,
    pub settle_price: u64,
    pub settled_at: i64,
    pub window_start: i64,
    pub window_end: i64,
    pub bump: u8,
    /// Units the vault bought from writers (the vault is long these).
    pub written_qty: u64,
}

impl Series {
    /// Most a unit can ever pay (USD, 6 decimals).
    pub fn max_payout_per_unit(&self) -> Result<u64> {
        match self.kind {
            KIND_PUT => Ok(self.strike),
            KIND_CALL => self.cap.checked_sub(self.strike).ok_or(error!(OptionsError::BadSeries)),
            _ => err!(OptionsError::BadSeries),
        }
    }

    /// What a unit pays at `price` (USD, 6 decimals).
    pub fn payout_per_unit(&self, price: u64) -> Result<u64> {
        match self.kind {
            KIND_PUT => Ok(self.strike.saturating_sub(price)),
            KIND_CALL => Ok(price.min(self.cap).saturating_sub(self.strike)),
            // Paid in the locked tokens (see claim_locked); nothing in USDC.
            KIND_COVERED_CALL => Ok(0),
            _ => err!(OptionsError::BadSeries),
        }
    }
}

#[account]
#[derive(InitSpace)]
pub struct Position {
    pub owner: Pubkey,
    pub series: Pubkey,
    pub qty: u64,
    pub premium_paid: u64,
    pub bump: u8,
}

/// An option a writer sold to the vault, fully collateralised in escrow.
#[account]
#[derive(InitSpace)]
pub struct Written {
    pub writer: Pubkey,
    pub series: Pubkey,
    pub qty: u64,
    pub collateral: u64,
    pub premium_received: u64,
    pub bump: u8,
}

/// The test token behind a market, and the two vault-owned token accounts
/// for it: tokens locked by covered-call writers, and tokens the vault has
/// received from settled covered calls.
#[account]
#[derive(InitSpace)]
pub struct AssetMint {
    pub vault: Pubkey,
    pub asset: [u8; 8],
    pub mint: Pubkey,
    pub locked: Pubkey,
    pub inventory: Pubkey,
    pub bump: u8,
    pub locked_bump: u8,
    pub inventory_bump: u8,
}

/// A covered call a holder wrote to the vault: `qty` tokens locked until
/// settlement, premium already paid.
#[account]
#[derive(InitSpace)]
pub struct Locked {
    pub writer: Pubkey,
    pub series: Pubkey,
    pub qty: u64,
    pub premium_received: u64,
    pub bump: u8,
}

/// Tokens a covered call owes the vault at `price`: qty * (price - strike) /
/// price, rounded up (the writer owes), never more than what is locked.
pub fn covered_owed(qty: u64, strike: u64, price: u64) -> Result<u64> {
    if price <= strike {
        return Ok(0);
    }
    let p = (qty as u128).checked_mul((price - strike) as u128).ok_or(error!(OptionsError::Overflow))?;
    let owed = u64::try_from(p.div_ceil(price as u128)).map_err(|_| error!(OptionsError::Overflow))?;
    Ok(owed.min(qty))
}

/// Exists only to make a quote nonce single-use: creating it twice fails.
#[account]
#[derive(InitSpace)]
pub struct NonceUsed {}

/// USDC for `qty` units at `per_unit` USD (both 6 decimals), rounded up when
/// the vault is owed or reserving, down when it pays.
pub fn usdc(qty: u64, per_unit: u64, round_up: bool) -> Result<u64> {
    let p = (qty as u128).checked_mul(per_unit as u128).ok_or(error!(OptionsError::Overflow))?;
    let v = if round_up { p.div_ceil(UNIT) } else { p / UNIT };
    u64::try_from(v).map_err(|_| error!(OptionsError::Overflow))
}
