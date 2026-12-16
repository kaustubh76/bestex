//! Executor tests against real Soroswap v1.0 pairs (vendored wasm).
//! Authorization is mocked here; the policy and the OZ account are exercised
//! with real signatures in `contracts/integration-tests`.
extern crate std;

use bestex_types::{Intent, Proposal};
use soroban_sdk::{
    contract, contractimpl,
    testutils::{Address as _, Ledger},
    token, vec, Address, Env, Symbol, Vec,
};

use crate::{
    amount_out, BestexExecutor, BestexExecutorClient, ExecutorError, FairRef, FairSource, PolicyFairQuote,
    ProposalVerdict, VenueInput,
};

#[allow(clippy::too_many_arguments)]
mod factory {
    soroban_sdk::contractimport!(file = "../../wasm/vendor/soroswap/soroswap_factory.optimized.wasm");
}
#[allow(clippy::too_many_arguments)]
mod pair {
    soroban_sdk::contractimport!(file = "../../wasm/vendor/soroswap/soroswap_pair.optimized.wasm");
}
#[allow(clippy::too_many_arguments)] // generated client for Soroswap's 8–9-arg router fns
mod router {
    soroban_sdk::contractimport!(file = "../../wasm/vendor/soroswap/soroswap_router.optimized.wasm");
}

const U: i128 = 10_000_000; // 7 decimals
const NOW: u64 = 1_800_000_000;

/// Fair-value stub standing in for the Bestex Policy's `quote` view.
#[contract]
pub struct FairStub;
#[contractimpl]
impl FairStub {
    pub fn quote(
        e: Env,
        _account: Address,
        _rule_id: u32,
        _token_in: Address,
        _token_out: Address,
        amount_in: i128,
    ) -> PolicyFairQuote {
        // 1 BTC = 43 750 USDC
        PolicyFairQuote {
            dev_bps: 0,
            fair_out: amount_in / 43_750,
            floor_out: 0,
            fresh_sources: 2,
            rate: 0,
            readings: Vec::new(&e),
        }
    }
}

struct T {
    e: Env,
    ex: BestexExecutorClient<'static>,
    account: Address,
    btc: Address,
    usdc: Address,
    eth: Address,
    junk: Address,
    v1: factory::Client<'static>,
    v2: factory::Client<'static>,
    admin: Address,
}

impl T {
    fn new() -> T {
        let e = Env::default();
        e.mock_all_auths();
        e.ledger().set_timestamp(NOW);
        let admin = Address::generate(&e);
        let sac = |e: &Env| e.register_stellar_asset_contract_v2(admin.clone()).address();
        let (btc, usdc, eth, junk) = (sac(&e), sac(&e), sac(&e), sac(&e));
        let pair_hash = e.deployer().upload_contract_wasm(pair::WASM);
        let mk = |e: &Env| {
            let f = factory::Client::new(e, &e.register(factory::WASM, ()));
            f.initialize(&admin, &pair_hash);
            f
        };
        let (v1, v2) = (mk(&e), mk(&e));
        let ex = BestexExecutorClient::new(&e, &e.register(BestexExecutor, ()));
        let account = Address::generate(&e);
        let t = T { e, ex, account, btc, usdc, eth, junk, v1, v2, admin };
        t.seed(&t.v1, &t.btc, 100 * U, &t.usdc, 4_375_000 * U);
        t.seed(&t.v2, &t.btc, 33 * U, &t.usdc, 1_443_750 * U);
        t.mint(&t.usdc, &t.account, 100_000 * U);
        t.mint(&t.btc, &t.account, 10 * U);
        for tok in [&t.usdc, &t.btc] {
            token::Client::new(&t.e, tok).approve(&t.account, &t.ex.address, &(1_000_000 * U), &10_000);
        }
        t
    }
    fn mint(&self, tok: &Address, to: &Address, amt: i128) {
        token::StellarAssetClient::new(&self.e, tok).mint(to, &amt);
    }
    /// Creates (or tops up) a pool and mints LP.
    fn seed(&self, f: &factory::Client, a: &Address, amt_a: i128, b: &Address, amt_b: i128) -> Address {
        let p = if f.pair_exists(a, b) { f.get_pair(a, b) } else { f.create_pair(a, b) };
        self.mint(a, &p, amt_a);
        self.mint(b, &p, amt_b);
        pair::Client::new(&self.e, &p).deposit(&self.admin);
        p
    }
    fn pool(&self, f: &factory::Client, a: &Address, b: &Address) -> Address {
        f.get_pair(a, b)
    }
    fn configure(&self, pools: &[(&str, Address)], fair: FairSource) {
        let mut v = Vec::new(&self.e);
        for (l, p) in pools {
            v.push_back(VenueInput { label: Symbol::new(&self.e, l), pool: p.clone() });
        }
        self.ex.configure(&self.account, &v, &fair);
    }
    fn direct(&self) {
        let p1 = self.pool(&self.v1, &self.usdc, &self.btc);
        let p2 = self.pool(&self.v2, &self.usdc, &self.btc);
        self.configure(&[("soroswap", p1), ("soroswap2", p2)], FairSource::None);
    }
    fn intent(&self, nonce: u64, amount_in: i128, min_out: i128) -> Intent {
        Intent {
            token_in: self.usdc.clone(),
            token_out: self.btc.clone(),
            amount_in,
            min_out,
            deadline: NOW + 60,
            nonce,
        }
    }
    fn err(
        &self,
        r: Result<
            Result<crate::Receipt, soroban_sdk::ConversionError>,
            Result<soroban_sdk::Error, soroban_sdk::InvokeError>,
        >,
    ) -> ExecutorError {
        match r {
            Err(Ok(e)) => ExecutorError::try_from(e).expect("non-executor error"),
            other => panic!("expected executor error, got {other:?}"),
        }
    }
    fn bal(&self, tok: &Address) -> i128 {
        token::Client::new(&self.e, tok).balance(&self.account)
    }
}

#[test]
fn best_venue_is_chosen_and_received_equals_quote() {
    let t = T::new();
    t.direct();
    let quotes = t.ex.quote(&t.account, &t.usdc, &t.btc, &(500 * U));
    assert_eq!(quotes.len(), 2);
    let (q1, q2) = (quotes.get_unchecked(0).out, quotes.get_unchecked(1).out);
    assert!(q1 > q2, "deeper pool must quote better for the same price");
    let before = t.bal(&t.btc);
    let r = t.ex.convert(&t.account, &t.intent(1, 500 * U, q1), &None);
    assert_eq!(r.venue, Symbol::new(&t.e, "soroswap"));
    assert_eq!(r.received, q1);
    assert_eq!(t.bal(&t.btc) - before, q1);
    assert_eq!((r.best_out, r.second_out), (q1, q2));
    assert!(r.improvement_bps > 0);
    assert_eq!(r.proposal_verdict, ProposalVerdict::None as u32);
    assert_eq!(r.fair_out, 0); // no FairRef configured
}

#[test]
fn quote_matches_soroswap_router_exactly() {
    let t = T::new();
    t.direct();
    let r = router::Client::new(&t.e, &t.e.register(router::WASM, ()));
    r.initialize(&t.v1.address);
    for amt in [1, 999, 500 * U, 123_456 * U] {
        let ours = t.ex.quote(&t.account, &t.usdc, &t.btc, &amt).get_unchecked(0).out;
        let theirs = r.router_get_amounts_out(&amt, &vec![&t.e, t.usdc.clone(), t.btc.clone()]).get_unchecked(1);
        assert_eq!(ours, theirs, "amount {amt}");
    }
}

#[test]
fn venue_choice_follows_the_better_price() {
    let t = T::new();
    t.direct();
    // Make venue 2 offer cheaper BTC: someone dumps BTC into it.
    let p2 = t.pool(&t.v2, &t.usdc, &t.btc);
    t.mint(&t.btc, &p2, 2 * U);
    let pc = pair::Client::new(&t.e, &p2);
    pc.sync();
    let r = t.ex.convert(&t.account, &t.intent(1, 500 * U, 1), &None);
    assert_eq!(r.venue, Symbol::new(&t.e, "soroswap2"));
    // Reverse direction also works (sell BTC).
    let mut i = t.intent(2, U / 100, 1);
    i.token_in = t.btc.clone();
    i.token_out = t.usdc.clone();
    let r2 = t.ex.convert(&t.account, &i, &None);
    assert_eq!(r2.venue, Symbol::new(&t.e, "soroswap"));
}

#[test]
fn proposal_outside_venue_set_is_ignored() {
    // A1: the attacker's route through JUNK pools (registered in the same factory).
    let t = T::new();
    t.direct();
    let a = t.seed(&t.v1, &t.usdc, 1_000 * U, &t.junk, 1_000 * U);
    let b = t.seed(&t.v1, &t.junk, 1_000 * U, &t.btc, U / 100);
    let p = Proposal {
        path: vec![&t.e, t.usdc.clone(), t.junk.clone(), t.btc.clone()],
        pools: vec![&t.e, a, b],
        quoted_out: 999 * U,
    };
    let best = t.ex.quote(&t.account, &t.usdc, &t.btc, &(500 * U)).get_unchecked(0).out;
    let r = t.ex.convert(&t.account, &t.intent(1, 500 * U, 1), &Some(p));
    assert_eq!(r.proposal_verdict, ProposalVerdict::NotInVenueSet as u32);
    assert_eq!(r.venue, Symbol::new(&t.e, "soroswap"));
    assert_eq!(r.received, best);
}

#[test]
fn proposal_must_strictly_beat_the_best_venue() {
    let t = T::new();
    t.direct();
    let p2 = t.pool(&t.v2, &t.usdc, &t.btc);
    let worse = Proposal {
        path: vec![&t.e, t.usdc.clone(), t.btc.clone()],
        pools: vec![&t.e, p2],
        quoted_out: 999 * U, // lies about its quote; re-quoted on-chain
    };
    let r = t.ex.convert(&t.account, &t.intent(1, 500 * U, 1), &Some(worse));
    assert_eq!(r.proposal_verdict, ProposalVerdict::NotBetter as u32);
    assert_eq!(r.venue, Symbol::new(&t.e, "soroswap"));
}

#[test]
fn better_multi_hop_inside_the_venue_set_is_used() {
    let t = T::new();
    // The owner also allows USDC→ETH (venue 1) and ETH→BTC (venue 2) pools whose
    // implied BTC price is 42 875 USDC — 2% under the direct pools' 43 750.
    let ue = t.seed(&t.v1, &t.usdc, 3_000_000 * U, &t.eth, 1_000 * U); // 1 ETH = 3 000 USDC
    let eb = t.seed(&t.v2, &t.eth, 142_916_666_667, &t.btc, 1_000 * U); // 1 BTC = 14.2917 ETH
    let direct = t.pool(&t.v1, &t.usdc, &t.btc);
    t.configure(&[("soroswap", direct), ("usdc_eth", ue.clone()), ("eth_btc", eb.clone())], FairSource::None);
    let best = t.ex.quote(&t.account, &t.usdc, &t.btc, &(500 * U)).get_unchecked(0).out;
    let route = Proposal {
        path: vec![&t.e, t.usdc.clone(), t.eth.clone(), t.btc.clone()],
        pools: vec![&t.e, ue, eb],
        quoted_out: 0,
    };
    let r = t.ex.convert(&t.account, &t.intent(1, 500 * U, best), &Some(route));
    assert_eq!(r.proposal_verdict, ProposalVerdict::Used as u32);
    assert_eq!(r.venue, Symbol::new(&t.e, "proposal"));
    assert!(r.received > best);
    assert_eq!(r.received, r.proposal_out);
    assert!(r.improvement_bps > 100, "≈ +2% vs best direct venue, got {}", r.improvement_bps);
}

#[test]
fn malformed_proposal_is_ignored() {
    let t = T::new();
    t.direct();
    let p1 = t.pool(&t.v1, &t.usdc, &t.btc);
    let bad = Proposal { path: vec![&t.e, t.btc.clone(), t.usdc.clone()], pools: vec![&t.e, p1], quoted_out: 0 };
    let r = t.ex.convert(&t.account, &t.intent(1, 500 * U, 1), &Some(bad));
    assert_eq!(r.proposal_verdict, ProposalVerdict::Malformed as u32);
}

#[test]
fn slippage_replay_expiry() {
    let t = T::new();
    t.direct();
    let best = t.ex.quote(&t.account, &t.usdc, &t.btc, &(500 * U)).get_unchecked(0).out;
    // received < min_out → E_SLIPPAGE, and the whole call reverts (nonce not consumed).
    assert_eq!(t.err(t.ex.try_convert(&t.account, &t.intent(1, 500 * U, best + 1), &None)), ExecutorError::Slippage);
    assert_eq!(t.ex.last_nonce(&t.account), 0);
    t.ex.convert(&t.account, &t.intent(1, 500 * U, best), &None);
    assert_eq!(t.err(t.ex.try_convert(&t.account, &t.intent(1, 500 * U, 1), &None)), ExecutorError::Replay);
    assert_eq!(t.err(t.ex.try_convert(&t.account, &t.intent(0, 500 * U, 1), &None)), ExecutorError::Replay);
    let mut late = t.intent(2, 500 * U, 1);
    late.deadline = NOW - 1;
    assert_eq!(t.err(t.ex.try_convert(&t.account, &late, &None)), ExecutorError::Expired);
    assert_eq!(t.err(t.ex.try_convert(&t.account, &t.intent(3, 0, 0), &None)), ExecutorError::InvalidIntent);
}

#[test]
fn no_venue_and_not_configured() {
    let t = T::new();
    assert_eq!(t.err(t.ex.try_convert(&t.account, &t.intent(1, 500 * U, 1), &None)), ExecutorError::NotConfigured);
    let ue = t.seed(&t.v1, &t.usdc, 1_000 * U, &t.eth, U);
    t.configure(&[("usdc_eth", ue)], FairSource::None);
    assert_eq!(t.err(t.ex.try_convert(&t.account, &t.intent(1, 500 * U, 1), &None)), ExecutorError::NoVenue);
}

#[test]
fn configure_validates_venues() {
    let t = T::new();
    let p1 = t.pool(&t.v1, &t.usdc, &t.btc);
    let v = |l: &str, p: &Address| VenueInput { label: Symbol::new(&t.e, l), pool: p.clone() };
    // Not a pool (a token contract has no token_0).
    assert!(t.ex.try_configure(&t.account, &vec![&t.e, v("x", &t.usdc)], &FairSource::None).is_err());
    // Duplicate pool.
    assert!(t.ex.try_configure(&t.account, &vec![&t.e, v("a", &p1), v("b", &p1)], &FairSource::None).is_err());
    // Too many.
    let mut many = Vec::new(&t.e);
    for _ in 0..9 {
        many.push_back(v("p", &Address::generate(&t.e)));
    }
    assert!(t.ex.try_configure(&t.account, &many, &FairSource::None).is_err());
}

#[test]
fn allowance_bounds_exposure() {
    let t = T::new();
    t.direct();
    token::Client::new(&t.e, &t.usdc).approve(&t.account, &t.ex.address, &(100 * U), &10_000);
    assert!(t.ex.try_convert(&t.account, &t.intent(1, 101 * U, 1), &None).is_err());
    assert!(t.ex.try_convert(&t.account, &t.intent(1, 100 * U, 1), &None).is_ok());
}

#[test]
fn receipt_carries_oracle_fair_value() {
    let t = T::new();
    let stub = t.e.register(FairStub, ());
    let p1 = t.pool(&t.v1, &t.usdc, &t.btc);
    t.configure(&[("soroswap", p1)], FairSource::Policy(FairRef { policy: stub, rule_id: 1 }));
    let r = t.ex.convert(&t.account, &t.intent(1, 500 * U, 1), &None);
    assert_eq!(r.fair_out, 500 * U / 43_750);
    // 30 bps pool fee + price impact → a little under fair.
    assert!(r.vs_fair_bps < -30 && r.vs_fair_bps > -40, "vs_fair_bps {}", r.vs_fair_bps);
    assert_eq!(r.second_out, 0);
    assert_eq!(r.improvement_bps, 0);
}

#[test]
fn amount_out_matches_reference_cases() {
    assert_eq!(amount_out(500 * U, 4_375_000 * U, 100 * U), Some(113_929)); // D0-c on-chain result
    assert_eq!(amount_out(0, 1, 1), None);
    assert_eq!(amount_out(1, 0, 1), None);
}
