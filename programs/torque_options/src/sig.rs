//! Signed quotes and settlement prices, checked through Solana's Ed25519
//! program: the transaction carries an Ed25519 verify instruction right
//! before ours, and we read it back from the instructions sysvar.
//!
//! Strict on purpose (this is where replay and substitution bugs live):
//! exactly one signature, every offset pointing into that same Ed25519
//! instruction (index u16::MAX), the signer must be the key the vault names,
//! and the signed bytes must equal the message we rebuild from the
//! instruction's own arguments. Replay is stopped by a nonce account the
//! instruction must create (see lib.rs), and every message carries the
//! program id, the vault and a domain tag.

use anchor_lang::prelude::*;
use anchor_lang::solana_program::sysvar::instructions::{load_current_index_checked, load_instruction_at_checked};

use crate::errors::OptionsError;

pub const ED25519_PROGRAM_ID: Pubkey = pubkey!("Ed25519SigVerify111111111111111111111111111");

pub const TAG_BUY: &[u8; 8] = b"TQBUY001";
pub const TAG_SELL: &[u8; 8] = b"TQSEL001";
pub const TAG_SETTLE: &[u8; 8] = b"TQSET001";
pub const TAG_WRITE: &[u8; 8] = b"TQWRT001";
pub const TAG_COVER: &[u8; 8] = b"TQCOV001";
pub const TAG_LOCK: &[u8; 8] = b"TQLCK001";

/// Checks that the instruction just before this one is an Ed25519 verify of
/// `message` by `signer`.
pub fn verify_previous_ed25519(ix_sysvar: &AccountInfo, signer: &Pubkey, message: &[u8]) -> Result<()> {
    let current = load_current_index_checked(ix_sysvar)? as usize;
    require!(current > 0, OptionsError::MissingSignature);
    let ix = load_instruction_at_checked(current - 1, ix_sysvar)?;
    require_keys_eq!(ix.program_id, ED25519_PROGRAM_ID, OptionsError::MissingSignature);
    require!(ix.accounts.is_empty(), OptionsError::BadSignature);

    let d = &ix.data;
    require!(d.len() >= 16, OptionsError::BadSignature);
    require!(d[0] == 1, OptionsError::BadSignature); // exactly one signature
    let u16_at = |i: usize| u16::from_le_bytes([d[i], d[i + 1]]);
    let sig_off = u16_at(2) as usize;
    let sig_ix = u16_at(4);
    let pk_off = u16_at(6) as usize;
    let pk_ix = u16_at(8);
    let msg_off = u16_at(10) as usize;
    let msg_len = u16_at(12) as usize;
    let msg_ix = u16_at(14);
    require!(sig_ix == u16::MAX && pk_ix == u16::MAX && msg_ix == u16::MAX, OptionsError::BadSignature);
    require!(sig_off.checked_add(64).map_or(false, |e| e <= d.len()), OptionsError::BadSignature);
    require!(pk_off.checked_add(32).map_or(false, |e| e <= d.len()), OptionsError::BadSignature);
    require!(msg_off.checked_add(msg_len).map_or(false, |e| e <= d.len()), OptionsError::BadSignature);

    require!(&d[pk_off..pk_off + 32] == signer.as_ref(), OptionsError::WrongSigner);
    require!(&d[msg_off..msg_off + msg_len] == message, OptionsError::MessageMismatch);
    Ok(())
}

/// The bytes a buy or sell-back quote signs. Every field the program acts on
/// is in here, so nothing can be changed after signing.
#[allow(clippy::too_many_arguments)]
pub fn quote_message(
    tag: &[u8; 8],
    vault: &Pubkey,
    trader: &Pubkey,
    asset: &[u8; 8],
    kind: u8,
    strike: u64,
    cap: u64,
    expiry: i64,
    qty: u64,
    amount: u64,
    valid_until: i64,
    nonce: u64,
) -> Vec<u8> {
    let mut m = Vec::with_capacity(8 + 32 * 3 + 8 + 1 + 8 * 7);
    m.extend_from_slice(tag);
    m.extend_from_slice(crate::ID.as_ref());
    m.extend_from_slice(vault.as_ref());
    m.extend_from_slice(trader.as_ref());
    m.extend_from_slice(asset);
    m.push(kind);
    m.extend_from_slice(&strike.to_le_bytes());
    m.extend_from_slice(&cap.to_le_bytes());
    m.extend_from_slice(&expiry.to_le_bytes());
    m.extend_from_slice(&qty.to_le_bytes());
    m.extend_from_slice(&amount.to_le_bytes());
    m.extend_from_slice(&valid_until.to_le_bytes());
    m.extend_from_slice(&nonce.to_le_bytes());
    m
}

/// The bytes a settlement price signs: the series it settles, the price and
/// the averaging window it was taken over.
pub fn settle_message(vault: &Pubkey, series: &Pubkey, price: u64, window_start: i64, window_end: i64) -> Vec<u8> {
    let mut m = Vec::with_capacity(8 + 32 * 3 + 8 * 3);
    m.extend_from_slice(TAG_SETTLE);
    m.extend_from_slice(crate::ID.as_ref());
    m.extend_from_slice(vault.as_ref());
    m.extend_from_slice(series.as_ref());
    m.extend_from_slice(&price.to_le_bytes());
    m.extend_from_slice(&window_start.to_le_bytes());
    m.extend_from_slice(&window_end.to_le_bytes());
    m
}
