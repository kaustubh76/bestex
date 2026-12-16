//! Types shared by `bestex-policy` and `bestex-executor`.
#![no_std]

use soroban_sdk::{contracttype, Address, Vec};

/// What the agent is allowed to ask for: "sell `amount_in` of `token_in` for
/// at least `min_out` of `token_out`, before `deadline`". The agent never
/// names a router, a pool or a path — only an optional untrusted [`Proposal`].
#[contracttype]
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Intent {
    pub token_in: Address,
    pub token_out: Address,
    /// Base units of `token_in`.
    pub amount_in: i128,
    /// Base units of `token_out`. Checked against the oracle floor (policy)
    /// and against the actual received amount (executor).
    pub min_out: i128,
    /// Ledger timestamp (seconds) after which the intent is void.
    pub deadline: u64,
    /// Strictly increasing per account (executor replay guard).
    pub nonce: u64,
}

/// An untrusted route suggestion (aggregator, RFQ, ...). The executor re-quotes
/// it on-chain and uses it only if every pool is in the account's own venue
/// set and it strictly beats the best direct venue.
#[contracttype]
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Proposal {
    /// Tokens along the route: `path[0] == token_in`, `path[n] == token_out`.
    pub path: Vec<Address>,
    /// `pools[i]` swaps `path[i] → path[i+1]`.
    pub pools: Vec<Address>,
    /// What the proposer claims the route returns (informational only).
    pub quoted_out: i128,
}

pub const BPS: i128 = 10_000;
/// Fixed-point scale for normalised prices and cross rates (14 decimals).
pub const PRICE_DECIMALS: u32 = 14;
pub const PRICE_SCALE: i128 = 100_000_000_000_000;

/// `ceil(a * b / c)` for non-negative inputs; `None` on overflow or `c == 0`.
pub fn mul_div_ceil(a: i128, b: i128, c: i128) -> Option<i128> {
    if c <= 0 || a < 0 || b < 0 {
        return None;
    }
    let p = a.checked_mul(b)?;
    let q = p / c;
    Some(if p % c == 0 { q } else { q + 1 })
}

/// `floor(a * b / c)` for non-negative inputs; `None` on overflow or `c == 0`.
pub fn mul_div_floor(a: i128, b: i128, c: i128) -> Option<i128> {
    if c <= 0 || a < 0 || b < 0 {
        return None;
    }
    Some(a.checked_mul(b)? / c)
}

pub fn pow10(n: u32) -> Option<i128> {
    10i128.checked_pow(n)
}

/// Re-scales `value` from `from` decimals to `to` decimals (floor).
pub fn rescale(value: i128, from: u32, to: u32) -> Option<i128> {
    if from == to {
        Some(value)
    } else if from < to {
        value.checked_mul(pow10(to - from)?)
    } else {
        Some(value / pow10(from - to)?)
    }
}

/// Signed difference `(a - b) / b` in basis points (truncated toward zero).
pub fn diff_bps(a: i128, b: i128) -> Option<i128> {
    if b == 0 {
        return None;
    }
    a.checked_sub(b)?.checked_mul(BPS).map(|x| x / b)
}

#[cfg(test)]
mod test {
    use super::*;

    #[test]
    fn rounding_directions() {
        assert_eq!(mul_div_ceil(10, 1, 3), Some(4));
        assert_eq!(mul_div_floor(10, 1, 3), Some(3));
        assert_eq!(mul_div_ceil(9, 1, 3), Some(3));
        assert_eq!(mul_div_ceil(1, 1, 0), None);
        assert_eq!(mul_div_ceil(i128::MAX, 2, 1), None);
    }

    #[test]
    fn rescale_both_ways() {
        assert_eq!(rescale(4_373_334_267_084, 8, 14), Some(4_373_334_267_084_000_000));
        assert_eq!(rescale(4_376_730_562_146_830_218, 14, 8), Some(4_376_730_562_146));
        assert_eq!(rescale(5, 18, 14), Some(0));
    }

    #[test]
    fn signed_bps() {
        assert_eq!(diff_bps(10_004, 10_000), Some(4));
        assert_eq!(diff_bps(6_200, 10_000), Some(-3_800));
    }
}
