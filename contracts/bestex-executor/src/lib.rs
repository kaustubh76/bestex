//! # Bestex Executor (guarantees G3 + G4)
//!
//! Shared by every Bestex account. No admin, no upgrade key, holds no balances
//! between calls. Per account, the **owner** sets which pools ("venues") may
//! be used; the agent can only submit an [`Intent`].
//!
//! `convert(account, intent, proposal?)`:
//! 1. `account.require_auth()` — runs the account's `__check_auth` and, on the
//!    agent rule, the Bestex Policy's oracle floor (G2).
//! 2. deadline, strictly increasing nonce (replay guard).
//! 3. quotes **every** owner-set venue for the direct pair from on-chain
//!    reserves (Soroswap v1.0 math) → best and second-best.
//! 4. an untrusted proposal is re-quoted on-chain and used only if every pool
//!    is in the owner's venue set and it strictly beats the best venue.
//! 5. pulls `amount_in` via the owner's SEP-41 allowance (this contract is the
//!    direct invoker, hence the authorised spender), swaps, measures the
//!    received amount by balance delta, requires `received ≥ min_out`.
//! 6. emits a receipt: venue used, best/second-best quotes, oracle fair value
//!    (from the account's policy, same ledger), improvement and vs-fair in bps.
#![no_std]

#[cfg(test)]
mod test;

use bestex_types::{diff_bps, Intent, Proposal};
use soroban_sdk::{
    contract, contractclient, contracterror, contractevent, contractimpl, contracttype, panic_with_error, token,
    Address, Env, Executable, Symbol, Vec,
};

pub const MAX_VENUES: u32 = 8;
pub const MAX_HOPS: u32 = 3;

#[contracterror]
#[derive(Copy, Clone, Debug, Eq, PartialEq, PartialOrd, Ord)]
#[repr(u32)]
pub enum ExecutorError {
    Expired = 201,
    Replay = 202,
    NoVenue = 203,
    Slippage = 204,
    InvalidVenue = 205,
    InvalidIntent = 206,
    TooManyVenues = 207,
    NotConfigured = 208,
    Math = 209,
}

/// Why an untrusted proposal was ignored (logged, never fatal).
#[contracttype]
#[derive(Copy, Clone, Debug, Eq, PartialEq)]
#[repr(u32)]
pub enum ProposalVerdict {
    None = 0,
    Used = 1,
    Malformed = 2,
    NotInVenueSet = 3,
    NotBetter = 4,
}

/// A V2-style pool the owner allows, with its tokens read at configure time.
#[contracttype]
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Venue {
    pub label: Symbol,
    pub pool: Address,
    pub token_0: Address,
    pub token_1: Address,
}

#[contracttype]
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct VenueInput {
    pub label: Symbol,
    pub pool: Address,
}

/// Where the receipt's oracle fair value comes from (the account's own policy).
#[contracttype]
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct FairRef {
    pub policy: Address,
    pub rule_id: u32,
}

/// Optional oracle reference for receipts.
#[contracttype]
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum FairSource {
    None,
    Policy(FairRef),
}

#[contracttype]
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct AccountConfig {
    pub venues: Vec<Venue>,
    pub fair: FairSource,
}

#[contracttype]
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct VenueQuote {
    pub label: Symbol,
    pub pool: Address,
    pub out: i128,
}

/// Best-execution receipt, returned by `convert` and emitted in [`Converted`].
#[contracttype]
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Receipt {
    pub account: Address,
    pub nonce: u64,
    pub token_in: Address,
    pub token_out: Address,
    pub amount_in: i128,
    pub min_out: i128,
    pub received: i128,
    /// Venue label used, or `proposal`.
    pub venue: Symbol,
    pub best_out: i128,
    /// Second-best direct venue quote (0 if only one venue).
    pub second_out: i128,
    pub proposal_verdict: u32,
    pub proposal_out: i128,
    /// received vs second-best venue (or vs best venue when a proposal won), bps.
    pub improvement_bps: i128,
    /// Oracle fair value from the account's policy (0 if not configured).
    pub fair_out: i128,
    /// received vs fair_out, signed bps (0 if no fair value).
    pub vs_fair_bps: i128,
}

/// Emitted on every fill (topic: account) — the on-chain TCA tape.
#[contractevent(topics = ["receipt"])]
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Converted {
    #[topic]
    pub account: Address,
    pub receipt: Receipt,
}

#[contractevent(topics = ["configured"])]
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Configured {
    #[topic]
    pub account: Address,
    pub venues: u32,
}

#[contracttype]
enum DataKey {
    Config(Address),
    Nonce(Address),
}

#[allow(dead_code)] // only the generated client is used
#[contractclient(name = "PairClient")]
pub trait V2Pair {
    fn swap(e: Env, amount_0_out: i128, amount_1_out: i128, to: Address);
    fn get_reserves(e: Env) -> (i128, i128);
    fn token_0(e: Env) -> Address;
    fn token_1(e: Env) -> Address;
}

/// The subset of the Bestex Policy the executor reads for receipts.
#[contracttype]
#[derive(Clone, Debug)]
pub struct PolicyFairQuote {
    pub dev_bps: u32,
    pub fair_out: i128,
    pub floor_out: i128,
    pub fresh_sources: u32,
    pub rate: i128,
    pub readings: Vec<soroban_sdk::Val>,
}

#[allow(dead_code)]
#[contractclient(name = "FairClient")]
pub trait PolicyQuoteView {
    fn quote(
        e: Env,
        account: Address,
        rule_id: u32,
        token_in: Address,
        token_out: Address,
        amount_in: i128,
    ) -> Result<PolicyFairQuote, soroban_sdk::Error>;
}

/// Soroswap v1.0 `get_amount_out` (fee = ceil(3·in/1000)); identical to the
/// pair's K-check, so the quote is exactly what the pool pays.
pub fn amount_out(amount_in: i128, reserve_in: i128, reserve_out: i128) -> Option<i128> {
    if amount_in <= 0 || reserve_in <= 0 || reserve_out <= 0 {
        return None;
    }
    let fee = amount_in.checked_mul(3)?.checked_add(999)? / 1000;
    let net = amount_in.checked_sub(fee)?;
    net.checked_mul(reserve_out)?.checked_div(reserve_in.checked_add(net)?)
}

impl Venue {
    fn trades(&self, a: &Address, b: &Address) -> bool {
        (&self.token_0 == a && &self.token_1 == b) || (&self.token_0 == b && &self.token_1 == a)
    }

    /// Quote `amount_in` of `token_in` from live reserves.
    fn quote(&self, e: &Env, token_in: &Address, amount_in: i128) -> Option<i128> {
        let (r0, r1) = PairClient::new(e, &self.pool).try_get_reserves().ok()?.ok()?;
        if token_in == &self.token_0 {
            amount_out(amount_in, r0, r1)
        } else {
            amount_out(amount_in, r1, r0)
        }
    }
}

fn config(e: &Env, account: &Address) -> Option<AccountConfig> {
    e.storage().persistent().get(&DataKey::Config(account.clone()))
}

/// Validates a proposal against the venue set and re-quotes it on-chain.
fn evaluate_proposal(
    e: &Env,
    cfg: &AccountConfig,
    intent: &Intent,
    p: &Proposal,
) -> (ProposalVerdict, i128, Vec<Venue>) {
    let empty = Vec::new(e);
    let hops = p.pools.len();
    if hops == 0
        || hops > MAX_HOPS
        || p.path.len() != hops + 1
        || p.path.first() != Some(intent.token_in.clone())
        || p.path.last() != Some(intent.token_out.clone())
    {
        return (ProposalVerdict::Malformed, 0, empty);
    }
    let mut route: Vec<Venue> = Vec::new(e);
    let mut amount = intent.amount_in;
    for i in 0..hops {
        let pool = p.pools.get_unchecked(i);
        let (a, b) = (p.path.get_unchecked(i), p.path.get_unchecked(i + 1));
        let Some(v) = cfg.venues.iter().find(|v| v.pool == pool) else {
            return (ProposalVerdict::NotInVenueSet, 0, empty);
        };
        if !v.trades(&a, &b) {
            return (ProposalVerdict::Malformed, 0, empty);
        }
        match v.quote(e, &a, amount) {
            Some(out) => amount = out,
            None => return (ProposalVerdict::Malformed, 0, empty),
        }
        route.push_back(v);
    }
    (ProposalVerdict::Used, amount, route)
}

/// Pushes `amount_in` into the first pool (allowance pull) and chains V2 swaps;
/// the last hop pays `account`.
fn execute_route(e: &Env, account: &Address, path: &Vec<Address>, route: &Vec<Venue>, amount_in: i128) {
    let first = route.get_unchecked(0);
    token::TokenClient::new(e, &path.get_unchecked(0)).transfer_from(
        &e.current_contract_address(),
        account,
        &first.pool,
        &amount_in,
    );
    let mut amount = amount_in;
    for i in 0..route.len() {
        let v = route.get_unchecked(i);
        let tin = path.get_unchecked(i);
        let out = v.quote(e, &tin, amount).unwrap_or_else(|| panic_with_error!(e, ExecutorError::Math));
        let to = if i + 1 < route.len() { route.get_unchecked(i + 1).pool } else { account.clone() };
        let pair = PairClient::new(e, &v.pool);
        if tin == v.token_0 {
            pair.swap(&0, &out, &to);
        } else {
            pair.swap(&out, &0, &to);
        }
        amount = out;
    }
}

#[contract]
pub struct BestexExecutor;

#[contractimpl]
impl BestexExecutor {
    /// Owner-only (needs the account's own authorization, i.e. its owner rule;
    /// the Bestex Policy refuses this function on the agent rule).
    pub fn configure(e: Env, account: Address, venues: Vec<VenueInput>, fair: FairSource) {
        account.require_auth();
        if venues.len() > MAX_VENUES {
            panic_with_error!(&e, ExecutorError::TooManyVenues);
        }
        let mut out: Vec<Venue> = Vec::new(&e);
        for v in venues.iter() {
            if out.iter().any(|x| x.pool == v.pool) {
                panic_with_error!(&e, ExecutorError::InvalidVenue);
            }
            if !matches!(v.pool.executable(), Some(Executable::Wasm(_))) {
                panic_with_error!(&e, ExecutorError::InvalidVenue);
            }
            let pair = PairClient::new(&e, &v.pool);
            let (Ok(Ok(t0)), Ok(Ok(t1))) = (pair.try_token_0(), pair.try_token_1()) else {
                panic_with_error!(&e, ExecutorError::InvalidVenue)
            };
            out.push_back(Venue { label: v.label, pool: v.pool, token_0: t0, token_1: t1 });
        }
        let key = DataKey::Config(account.clone());
        e.storage().persistent().set(&key, &AccountConfig { venues: out.clone(), fair });
        let max = e.storage().max_ttl();
        e.storage().persistent().extend_ttl(&key, max, max);
        Configured { account, venues: out.len() }.publish(&e);
    }

    pub fn config(e: Env, account: Address) -> Option<AccountConfig> {
        config(&e, &account)
    }

    pub fn last_nonce(e: Env, account: Address) -> u64 {
        e.storage().persistent().get(&DataKey::Nonce(account)).unwrap_or(0)
    }

    /// On-chain quotes from every owner-set venue for the direct pair.
    pub fn quote(e: Env, account: Address, token_in: Address, token_out: Address, amount_in: i128) -> Vec<VenueQuote> {
        let mut out = Vec::new(&e);
        if let Some(cfg) = config(&e, &account) {
            for v in cfg.venues.iter().filter(|v| v.trades(&token_in, &token_out)) {
                if let Some(q) = v.quote(&e, &token_in, amount_in) {
                    out.push_back(VenueQuote { label: v.label.clone(), pool: v.pool.clone(), out: q });
                }
            }
        }
        out
    }

    pub fn convert(e: Env, account: Address, intent: Intent, proposal: Option<Proposal>) -> Receipt {
        account.require_auth();

        let now = e.ledger().timestamp();
        if now > intent.deadline {
            panic_with_error!(&e, ExecutorError::Expired);
        }
        if intent.amount_in <= 0 || intent.token_in == intent.token_out {
            panic_with_error!(&e, ExecutorError::InvalidIntent);
        }
        let nonce_key = DataKey::Nonce(account.clone());
        let last: u64 = e.storage().persistent().get(&nonce_key).unwrap_or(0);
        if intent.nonce <= last {
            panic_with_error!(&e, ExecutorError::Replay);
        }
        e.storage().persistent().set(&nonce_key, &intent.nonce);

        let cfg = config(&e, &account).unwrap_or_else(|| panic_with_error!(&e, ExecutorError::NotConfigured));

        // G3: quote every owner-set venue for the direct pair.
        let (mut best, mut best_out, mut second_out): (Option<Venue>, i128, i128) = (None, 0, 0);
        for v in cfg.venues.iter().filter(|v| v.trades(&intent.token_in, &intent.token_out)) {
            if let Some(q) = v.quote(&e, &intent.token_in, intent.amount_in) {
                if q > best_out {
                    second_out = best_out;
                    best_out = q;
                    best = Some(v);
                } else if q > second_out {
                    second_out = q;
                }
            }
        }
        let best = best.unwrap_or_else(|| panic_with_error!(&e, ExecutorError::NoVenue));

        // Untrusted proposal: used only if it is inside the venue set and strictly better.
        let (mut verdict, mut proposal_out, mut route) = (ProposalVerdict::None, 0i128, Vec::new(&e));
        let mut path: Vec<Address> = Vec::from_array(&e, [intent.token_in.clone(), intent.token_out.clone()]);
        if let Some(p) = proposal.as_ref() {
            let (v, out, r) = evaluate_proposal(&e, &cfg, &intent, p);
            verdict = v;
            proposal_out = out;
            if verdict == ProposalVerdict::Used {
                if out > best_out {
                    route = r;
                    path = p.path.clone();
                } else {
                    verdict = ProposalVerdict::NotBetter;
                }
            }
        }
        let use_proposal = verdict == ProposalVerdict::Used;
        if !use_proposal {
            route = Vec::from_array(&e, [best.clone()]);
        }

        let token_out = token::TokenClient::new(&e, &intent.token_out);
        let before = token_out.balance(&account);
        execute_route(&e, &account, &path, &route, intent.amount_in);
        let received = token_out.balance(&account) - before;
        if received < intent.min_out {
            panic_with_error!(&e, ExecutorError::Slippage);
        }

        // G4 receipt.
        let fair_out = match &cfg.fair {
            FairSource::Policy(f) => FairClient::new(&e, &f.policy)
                .try_quote(&account, &f.rule_id, &intent.token_in, &intent.token_out, &intent.amount_in)
                .ok()
                .and_then(|r| r.ok())
                .map(|q| q.fair_out)
                .unwrap_or(0),
            FairSource::None => 0,
        };
        let reference = if use_proposal { best_out } else { second_out };
        let receipt = Receipt {
            account,
            nonce: intent.nonce,
            token_in: intent.token_in,
            token_out: intent.token_out,
            amount_in: intent.amount_in,
            min_out: intent.min_out,
            received,
            venue: if use_proposal { Symbol::new(&e, "proposal") } else { best.label },
            best_out,
            second_out,
            proposal_verdict: verdict as u32,
            proposal_out,
            improvement_bps: if reference > 0 { diff_bps(received, reference).unwrap_or(0) } else { 0 },
            fair_out,
            vs_fair_bps: if fair_out > 0 { diff_bps(received, fair_out).unwrap_or(0) } else { 0 },
        };
        Converted { account: receipt.account.clone(), receipt: receipt.clone() }.publish(&e);
        receipt
    }
}
