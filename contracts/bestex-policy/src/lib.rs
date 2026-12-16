//! # Bestex Policy (guarantee G2)
//!
//! An OpenZeppelin smart-account policy, installed on the agent's
//! `CallContract(Executor)` rule. It runs inside `__check_auth`, before any
//! token moves, and refuses an intent unless:
//!
//! | # | check                                                         | error            |
//! |---|---------------------------------------------------------------|------------------|
//! | 0 | context is `Contract(executor, "convert", [account, intent, _])` | `Scope`          |
//! | 0b| at least one rule signer authenticated                        | `Signer`         |
//! | 1 | `account` == this smart account                               | `Account`        |
//! | 2 | pair allowed (by contract address); 0 < amount_in ≤ cap        | `Pair` / `Size`  |
//! | 3 | now ≤ deadline ≤ now + max_deadline_s                         | `Deadline`       |
//! | 4 | ≥ `min_sources` sources fresh for both assets                  | `OracleStale`    |
//! | 5 | spread of fresh cross rates ≤ `max_dev_bps`                    | `OracleDisagree` |
//! | 6 | `min_out ≥ ceil(fair_out × (1 − floor_bps))`                   | `BelowFloor`     |
//!
//! Row 0 is load-bearing: an OZ `CallContract(executor)` rule matches *every*
//! Executor function, including the owner-only `set_venues`.
//!
//! `enforce` writes nothing and emits nothing. Rounding always favours the
//! account (floor rounds up, spread rounds up).
#![no_std]

mod oracle;
pub mod params;
#[cfg(test)]
mod test;

use bestex_types::{mul_div_ceil, mul_div_floor, pow10, Intent, BPS, PRICE_SCALE};
use soroban_sdk::{
    auth::{Context, ContractContext},
    contract, contracterror, contractimpl, contracttype, panic_with_error, Address, Env, Symbol,
    TryFromVal, Vec,
};
use stellar_accounts::{
    policies::Policy,
    smart_account::{ContextRule, Signer},
};

pub use params::{FeedKey, OracleKind, OracleSource, PairAllow, PolicyParams, Sep40Asset, TokenConfig};

#[contracterror]
#[derive(Copy, Clone, Debug, Eq, PartialEq, PartialOrd, Ord)]
#[repr(u32)]
pub enum PolicyError {
    Scope = 101,
    Signer = 102,
    Account = 103,
    Pair = 104,
    Size = 105,
    Deadline = 106,
    OracleStale = 107,
    OracleDisagree = 108,
    BelowFloor = 109,
    NotInstalled = 110,
    InvalidParams = 111,
    Math = 112,
}

#[contracttype]
enum DataKey {
    Params(Address, u32),
}

/// One oracle's view of the pair, for UIs and explanations.
#[contracttype]
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct SourceReading {
    pub label: Symbol,
    pub fresh: bool,
    /// token_out per token_in (whole units), 14 decimals; 0 if unavailable.
    pub rate: i128,
    pub price_in: i128,
    pub price_out: i128,
    /// Age of the older of the two prices; `u64::MAX` if unavailable.
    pub age_s: u64,
}

#[contracttype]
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct FairQuote {
    /// Oracle fair value of `amount_in`, in `token_out` base units (floor).
    pub fair_out: i128,
    /// Smallest `min_out` the policy accepts.
    pub floor_out: i128,
    /// Median fresh cross rate (14 decimals).
    pub rate: i128,
    pub fresh_sources: u32,
    pub dev_bps: u32,
    pub readings: Vec<SourceReading>,
}

#[contract]
pub struct BestexPolicy;

fn load(e: &Env, account: &Address, rule_id: u32) -> Result<PolicyParams, PolicyError> {
    e.storage()
        .persistent()
        .get(&DataKey::Params(account.clone(), rule_id))
        .ok_or(PolicyError::NotInstalled)
}

fn readings(e: &Env, p: &PolicyParams, tin: &TokenConfig, tout: &TokenConfig) -> Vec<SourceReading> {
    let now = e.ledger().timestamp();
    let mut out = Vec::new(e);
    for i in 0..p.sources.len() {
        let src = p.sources.get_unchecked(i);
        let a = oracle::read(e, &src, &tin.feeds.get_unchecked(i));
        let b = oracle::read(e, &src, &tout.feeds.get_unchecked(i));
        let r = match (a, b) {
            (Some(a), Some(b)) => {
                let age = now.saturating_sub(a.ts.min(b.ts));
                let rate = mul_div_floor(a.price, PRICE_SCALE, b.price);
                SourceReading {
                    label: src.label.clone(),
                    fresh: age <= src.max_age_s && rate.is_some(),
                    rate: rate.unwrap_or(0),
                    price_in: a.price,
                    price_out: b.price,
                    age_s: age,
                }
            }
            _ => SourceReading {
                label: src.label.clone(),
                fresh: false,
                rate: 0,
                price_in: a.map(|x| x.price).unwrap_or(0),
                price_out: b.map(|x| x.price).unwrap_or(0),
                age_s: u64::MAX,
            },
        };
        out.push_back(r);
    }
    out
}

fn fair(
    p: &PolicyParams,
    tin: &TokenConfig,
    tout: &TokenConfig,
    amount_in: i128,
    rs: Vec<SourceReading>,
) -> Result<FairQuote, PolicyError> {
    // Fresh cross rates, sorted ascending (n ≤ 3: insertion sort).
    let mut rates: [i128; 3] = [0; 3];
    let mut n = 0usize;
    for r in rs.iter() {
        if r.fresh {
            let mut j = n;
            while j > 0 && rates[j - 1] > r.rate {
                rates[j] = rates[j - 1];
                j -= 1;
            }
            rates[j] = r.rate;
            n += 1;
        }
    }
    if (n as u32) < p.min_sources {
        return Err(PolicyError::OracleStale);
    }
    let (lo, hi) = (rates[0], rates[n - 1]);
    let dev = mul_div_ceil(hi - lo, BPS, lo).ok_or(PolicyError::Math)?;
    if dev > p.max_dev_bps as i128 {
        return Err(PolicyError::OracleDisagree);
    }
    let rate = if n % 2 == 1 { rates[n / 2] } else { (rates[n / 2 - 1] + rates[n / 2]) / 2 };

    // fair_out = amount_in × rate / 1e14, re-scaled from token_in to token_out decimals,
    // multiplying before dividing to keep precision.
    let fair_out = if tout.decimals >= tin.decimals {
        let up = pow10(tout.decimals - tin.decimals).ok_or(PolicyError::Math)?;
        mul_div_floor(amount_in.checked_mul(up).ok_or(PolicyError::Math)?, rate, PRICE_SCALE)
    } else {
        let down = pow10(tin.decimals - tout.decimals).ok_or(PolicyError::Math)?;
        mul_div_floor(amount_in, rate, PRICE_SCALE.checked_mul(down).ok_or(PolicyError::Math)?)
    }
    .ok_or(PolicyError::Math)?;
    let floor_out = mul_div_ceil(fair_out, BPS - p.floor_bps as i128, BPS).ok_or(PolicyError::Math)?;

    Ok(FairQuote { fair_out, floor_out, rate, fresh_sources: n as u32, dev_bps: dev as u32, readings: rs })
}

/// Rows 2–6 of the decision table (everything that depends on the intent).
fn check_intent(e: &Env, p: &PolicyParams, intent: &Intent) -> Result<FairQuote, PolicyError> {
    if intent.token_in == intent.token_out || !p.pair_allowed(&intent.token_in, &intent.token_out) {
        return Err(PolicyError::Pair);
    }
    let tin = p.token(&intent.token_in).ok_or(PolicyError::Pair)?;
    let tout = p.token(&intent.token_out).ok_or(PolicyError::Pair)?;
    if intent.amount_in <= 0 || intent.amount_in > tin.max_amount_in {
        return Err(PolicyError::Size);
    }
    let now = e.ledger().timestamp();
    if intent.deadline < now || intent.deadline > now.saturating_add(p.max_deadline_s) {
        return Err(PolicyError::Deadline);
    }
    let q = fair(p, &tin, &tout, intent.amount_in, readings(e, p, &tin, &tout))?;
    if intent.min_out < q.floor_out {
        return Err(PolicyError::BelowFloor);
    }
    Ok(q)
}

fn decide(
    e: &Env,
    context: &Context,
    authenticated_signers: &Vec<Signer>,
    rule_id: u32,
    smart_account: &Address,
) -> Result<FairQuote, PolicyError> {
    let p = load(e, smart_account, rule_id)?;
    let Context::Contract(ContractContext { contract, fn_name, args }) = context else {
        return Err(PolicyError::Scope);
    };
    if *contract != p.executor || *fn_name != Symbol::new(e, "convert") || args.len() != 3 {
        return Err(PolicyError::Scope);
    }
    if authenticated_signers.is_empty() {
        return Err(PolicyError::Signer);
    }
    let account = Address::try_from_val(e, &args.get_unchecked(0)).map_err(|_| PolicyError::Scope)?;
    if account != *smart_account {
        return Err(PolicyError::Account);
    }
    let intent = Intent::try_from_val(e, &args.get_unchecked(1)).map_err(|_| PolicyError::Scope)?;
    check_intent(e, &p, &intent)
}

#[contractimpl]
impl Policy for BestexPolicy {
    type AccountParams = PolicyParams;

    fn enforce(
        e: &Env,
        context: Context,
        authenticated_signers: Vec<Signer>,
        context_rule: ContextRule,
        smart_account: Address,
    ) {
        if let Err(err) = decide(e, &context, &authenticated_signers, context_rule.id, &smart_account) {
            panic_with_error!(e, err);
        }
    }

    fn install(e: &Env, params: PolicyParams, context_rule: ContextRule, smart_account: Address) {
        smart_account.require_auth();
        if let Err(err) = params.validate(e) {
            panic_with_error!(e, err);
        }
        let key = DataKey::Params(smart_account, context_rule.id);
        e.storage().persistent().set(&key, &params);
        let max = e.storage().max_ttl();
        e.storage().persistent().extend_ttl(&key, max, max);
    }

    fn uninstall(e: &Env, context_rule: ContextRule, smart_account: Address) {
        smart_account.require_auth();
        e.storage().persistent().remove(&DataKey::Params(smart_account, context_rule.id));
    }
}

#[contractimpl]
impl BestexPolicy {
    /// The installed parameters for `(account, rule_id)`.
    pub fn params(e: Env, account: Address, rule_id: u32) -> Result<PolicyParams, PolicyError> {
        load(&e, &account, rule_id)
    }

    /// Same oracle math `enforce` uses: fair value and the minimum acceptable
    /// `min_out` for converting `amount_in`. Errors exactly like `enforce`.
    pub fn quote(
        e: Env,
        account: Address,
        rule_id: u32,
        token_in: Address,
        token_out: Address,
        amount_in: i128,
    ) -> Result<FairQuote, PolicyError> {
        let p = load(&e, &account, rule_id)?;
        if !p.pair_allowed(&token_in, &token_out) {
            return Err(PolicyError::Pair);
        }
        let tin = p.token(&token_in).ok_or(PolicyError::Pair)?;
        let tout = p.token(&token_out).ok_or(PolicyError::Pair)?;
        fair(&p, &tin, &tout, amount_in, readings(&e, &p, &tin, &tout))
    }

    /// Per-source readings that never fail on oracle problems (for dashboards).
    pub fn readings(
        e: Env,
        account: Address,
        rule_id: u32,
        token_in: Address,
        token_out: Address,
    ) -> Result<Vec<SourceReading>, PolicyError> {
        let p = load(&e, &account, rule_id)?;
        let tin = p.token(&token_in).ok_or(PolicyError::Pair)?;
        let tout = p.token(&token_out).ok_or(PolicyError::Pair)?;
        Ok(readings(&e, &p, &tin, &tout))
    }

    /// Dry-run of rows 2–6 for an intent (no signatures needed). Lets agents
    /// and the SDK explain a refusal before ever submitting.
    pub fn check(e: Env, account: Address, rule_id: u32, intent: Intent) -> Result<FairQuote, PolicyError> {
        let p = load(&e, &account, rule_id)?;
        check_intent(&e, &p, &intent)
    }
}
