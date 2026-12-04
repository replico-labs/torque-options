use anchor_lang::prelude::*;

#[error_code]
pub enum OptionsError {
    #[msg("The vault is paused")]
    Paused,
    #[msg("Expected an Ed25519 signature instruction right before this one")]
    MissingSignature,
    #[msg("Malformed Ed25519 signature instruction")]
    BadSignature,
    #[msg("Signed by the wrong key")]
    WrongSigner,
    #[msg("Signed message does not match this instruction")]
    MessageMismatch,
    #[msg("Quote has expired")]
    QuoteExpired,
    #[msg("Sales for this series are closed")]
    SalesClosed,
    #[msg("Series has expired")]
    Expired,
    #[msg("Series has not expired yet")]
    NotExpired,
    #[msg("Invalid series parameters")]
    BadSeries,
    #[msg("Premium above the buyer's limit")]
    Slippage,
    #[msg("Price outside the allowed bounds")]
    PriceOutOfBounds,
    #[msg("Vault-wide exposure cap reached")]
    VaultCap,
    #[msg("Series exposure cap reached")]
    SeriesCap,
    #[msg("Not enough free liquidity")]
    InsufficientLiquidity,
    #[msg("Series is not settled")]
    NotSettled,
    #[msg("Series is already settled")]
    AlreadySettled,
    #[msg("Dispute window is still open")]
    DisputeWindow,
    #[msg("Dispute window has closed")]
    DisputeClosed,
    #[msg("Settlement window must cover the expiry")]
    BadWindow,
    #[msg("Quantity too large for the position")]
    BadQuantity,
    #[msg("Arithmetic overflow")]
    Overflow,
    #[msg("Zero amount")]
    ZeroAmount,
    #[msg("Market is not listed or is paused")]
    MarketClosed,
    #[msg("Market exposure cap reached")]
    MarketCap,
    #[msg("Not the admin or the hedger")]
    NotHedger,
    #[msg("Hedge calls may only target the configured Phoenix or Ember program")]
    HedgeTarget,
    #[msg("The hedger may only place and cancel orders")]
    HedgeNotAllowed,
    #[msg("Hedge margin cap reached")]
    HedgeCap,
}
