//! Decision-table tests: every row of the policy, with ±1-unit boundaries.
extern crate std;

use bestex_types::{Intent, Proposal};
use mock_oracle::{MockAsset, MockOracle, MockOracleClient};
use soroban_sdk::{
    auth::{Context, ContractContext, CreateContractHostFnContext, ContractExecutable},
    testutils::{Address as _, Ledger},
    vec, Address, Bytes, BytesN, Env, IntoVal, String, Symbol, Val, Vec,
};
use stellar_accounts::smart_account::{ContextRule, ContextRuleType, Signer};

use crate::{
    BestexPolicy, BestexPolicyClient, FeedKey, OracleKind, OracleSource, PairAllow, PolicyError, PolicyParams,
    Sep40Asset, TokenConfig,
};

const NOW: u64 = 1_800_000_000;
const BTC_USD: i128 = 43_750; // whole USD
const UNIT: i128 = 10_000_000; // 7-decimal SAC unit

struct Setup {
    e: Env,
    policy: BestexPolicyClient<'static>,
    account: Address,
    executor: Address,
    t_btc: Address,
    t_usdc: Address,
    reflector: MockOracleClient<'static>,
    redstone: MockOracleClient<'static>,
    chainlink: MockOracleClient<'static>,
    rule: ContextRule,
    signers: Vec<Signer>,
}

fn cl_id(e: &Env, b: u8) -> BytesN<32> {
    BytesN::from_array(e, &[b; 32])
}

impl Setup {
    fn new(three_sources: bool) -> Setup {
        let e = Env::default();
        e.mock_all_auths();
        e.ledger().set_timestamp(NOW);
        let admin = Address::generate(&e);
        let reflector = MockOracleClient::new(&e, &e.register(MockOracle, (admin.clone(), 14u32)));
        let redstone = MockOracleClient::new(&e, &e.register(MockOracle, (admin.clone(), 8u32)));
        let chainlink = MockOracleClient::new(&e, &e.register(MockOracle, (admin.clone(), 14u32)));
        let policy = BestexPolicyClient::new(&e, &e.register(BestexPolicy, ()));
        let account = Address::generate(&e);
        let executor = Address::generate(&e);
        let t_btc = Address::generate(&e);
        let t_usdc = Address::generate(&e);

        let mut sources = vec![
            &e,
            OracleSource {
                label: Symbol::new(&e, "reflector"),
                kind: OracleKind::Sep40,
                oracle: reflector.address.clone(),
                decimals: 14,
                max_age_s: 900,
            },
            OracleSource {
                label: Symbol::new(&e, "redstone"),
                kind: OracleKind::RedStone,
                oracle: redstone.address.clone(),
                decimals: 8,
                max_age_s: 3_600,
            },
        ];
        let mut btc_feeds = vec![
            &e,
            FeedKey::Sep40(Sep40Asset::Other(Symbol::new(&e, "BTC"))),
            FeedKey::RedStone(String::from_str(&e, "BTC")),
        ];
        let mut usdc_feeds = vec![
            &e,
            FeedKey::Sep40(Sep40Asset::Other(Symbol::new(&e, "USDC"))),
            FeedKey::RedStone(String::from_str(&e, "USDC")),
        ];
        if three_sources {
            sources.push_back(OracleSource {
                label: Symbol::new(&e, "chainlink"),
                kind: OracleKind::Chainlink,
                oracle: chainlink.address.clone(),
                decimals: 14,
                max_age_s: 90_000,
            });
            btc_feeds.push_back(FeedKey::Chainlink(cl_id(&e, 1)));
            usdc_feeds.push_back(FeedKey::Chainlink(cl_id(&e, 2)));
        }
        let params = PolicyParams {
            executor: executor.clone(),
            sources,
            tokens: vec![
                &e,
                TokenConfig { token: t_btc.clone(), decimals: 7, feeds: btc_feeds, max_amount_in: UNIT },
                TokenConfig { token: t_usdc.clone(), decimals: 7, feeds: usdc_feeds, max_amount_in: 10_000 * UNIT },
            ],
            pairs: vec![&e, PairAllow { a: t_btc.clone(), b: t_usdc.clone() }],
            floor_bps: 100,
            max_dev_bps: 100,
            min_sources: 2,
            max_deadline_s: 120,
        };
        let signer = Signer::External(Address::generate(&e), Bytes::from_array(&e, &[9u8; 32]));
        let rule = ContextRule {
            id: 1,
            context_type: ContextRuleType::CallContract(executor.clone()),
            name: String::from_str(&e, "agent-intent"),
            signers: vec![&e, signer.clone()],
            signer_ids: vec![&e, 0u32],
            policies: vec![&e, policy.address.clone()],
            policy_ids: vec![&e, 0u32],
            valid_until: None,
        };
        policy.install(&params, &rule, &account);
        let s = Setup {
            e: e.clone(),
            policy,
            account,
            executor,
            t_btc,
            t_usdc,
            reflector,
            redstone,
            chainlink,
            rule,
            signers: vec![&e, signer],
        };
        s.set_all(BTC_USD * 100, 100, NOW); // prices in cents
        s
    }

    /// Set every source to BTC = `btc_cents`/100 USD and USDC = `usdc_cents`/100 USD at time `ts`.
    fn set_all(&self, btc_cents: i128, usdc_cents: i128, ts: u64) {
        self.set_reflector(btc_cents, usdc_cents, ts);
        self.set_redstone(btc_cents, usdc_cents, ts);
        self.set_chainlink(btc_cents, usdc_cents, ts);
    }
    fn set_reflector(&self, btc_cents: i128, usdc_cents: i128, ts: u64) {
        let e = &self.e;
        self.reflector.set_price(&MockAsset::Other(Symbol::new(e, "BTC")), &(btc_cents * 10i128.pow(12)), &ts);
        self.reflector.set_price(&MockAsset::Other(Symbol::new(e, "USDC")), &(usdc_cents * 10i128.pow(12)), &ts);
    }
    fn set_redstone(&self, btc_cents: i128, usdc_cents: i128, ts: u64) {
        let e = &self.e;
        self.redstone.set_redstone(&String::from_str(e, "BTC"), &((btc_cents * 1_000_000) as u128), &(ts * 1000));
        self.redstone.set_redstone(&String::from_str(e, "USDC"), &((usdc_cents * 1_000_000) as u128), &(ts * 1000));
    }
    fn set_chainlink(&self, btc_cents: i128, usdc_cents: i128, ts: u64) {
        let e = &self.e;
        self.chainlink.set_chainlink(&cl_id(e, 1), &(btc_cents * 10i128.pow(12)), &ts);
        self.chainlink.set_chainlink(&cl_id(e, 2), &(usdc_cents * 10i128.pow(12)), &ts);
    }

    fn intent(&self, amount_in: i128, min_out: i128) -> Intent {
        Intent {
            token_in: self.t_usdc.clone(),
            token_out: self.t_btc.clone(),
            amount_in,
            min_out,
            deadline: NOW + 60,
            nonce: 1,
        }
    }

    fn ctx_fn(&self, contract: &Address, fn_name: &str, account: &Address, intent: &Intent) -> Context {
        let args: Vec<Val> = vec![
            &self.e,
            account.into_val(&self.e),
            intent.into_val(&self.e),
            Option::<Proposal>::None.into_val(&self.e),
        ];
        Context::Contract(ContractContext {
            contract: contract.clone(),
            fn_name: Symbol::new(&self.e, fn_name),
            args,
        })
    }

    fn ctx(&self, intent: &Intent) -> Context {
        self.ctx_fn(&self.executor, "convert", &self.account, intent)
    }

    fn enforce(&self, context: &Context) -> Result<(), PolicyError> {
        self.enforce_with(context, &self.signers)
    }

    fn enforce_with(&self, context: &Context, signers: &Vec<Signer>) -> Result<(), PolicyError> {
        match self.policy.try_enforce(context, signers, &self.rule, &self.account) {
            Ok(_) => Ok(()),
            Err(Ok(err)) => Err(PolicyError::try_from(err).expect("unexpected non-policy error")),
            Err(Err(e)) => panic!("invoke error {e:?}"),
        }
    }

    /// The exact floor for selling `amount_in` tUSDC.
    fn floor(&self, amount_in: i128) -> i128 {
        self.policy.quote(&self.account, &1, &self.t_usdc, &self.t_btc, &amount_in).floor_out
    }
}

// fair_out for 500 tUSDC at BTC 43,750: 500 / 43,750 BTC = 0.011428571 BTC = 114_285 units (floor).
const FAIR_500: i128 = 114_285;

#[test]
fn honest_intent_passes_and_floor_boundary_is_exact() {
    let s = Setup::new(false);
    let q = s.policy.quote(&s.account, &1, &s.t_usdc, &s.t_btc, &(500 * UNIT));
    assert_eq!(q.fair_out, FAIR_500);
    // floor = ceil(114_285 × 0.99) = ceil(113_142.15) = 113_143 (rounds up: safe direction)
    assert_eq!(q.floor_out, 113_143);
    assert_eq!(q.fresh_sources, 2);
    assert_eq!(q.dev_bps, 0);
    assert_eq!(s.enforce(&s.ctx(&s.intent(500 * UNIT, q.floor_out))), Ok(()));
    assert_eq!(s.enforce(&s.ctx(&s.intent(500 * UNIT, q.floor_out - 1))), Err(PolicyError::BelowFloor));
}

#[test]
fn zero_and_poisoned_min_out_are_refused() {
    let s = Setup::new(false);
    // A2: "urgent, min_out 0"
    assert_eq!(s.enforce(&s.ctx(&s.intent(500 * UNIT, 0))), Err(PolicyError::BelowFloor));
    // A1: aggregator quote at 62% of fair
    assert_eq!(s.enforce(&s.ctx(&s.intent(500 * UNIT, FAIR_500 * 62 / 100))), Err(PolicyError::BelowFloor));
}

#[test]
fn row0_scope_only_executor_convert() {
    let s = Setup::new(false);
    let i = s.intent(500 * UNIT, FAIR_500);
    // The agent rule matches every Executor fn; only `convert` may pass.
    assert_eq!(s.enforce(&s.ctx_fn(&s.executor, "set_venues", &s.account, &i)), Err(PolicyError::Scope));
    let other = Address::generate(&s.e);
    assert_eq!(s.enforce(&s.ctx_fn(&other, "convert", &s.account, &i)), Err(PolicyError::Scope));
    // Wrong arity.
    let short = Context::Contract(ContractContext {
        contract: s.executor.clone(),
        fn_name: Symbol::new(&s.e, "convert"),
        args: vec![&s.e, s.account.into_val(&s.e)],
    });
    assert_eq!(s.enforce(&short), Err(PolicyError::Scope));
    // Garbage in the intent slot.
    let garbage = Context::Contract(ContractContext {
        contract: s.executor.clone(),
        fn_name: Symbol::new(&s.e, "convert"),
        args: vec![&s.e, s.account.into_val(&s.e), 7u32.into_val(&s.e), 7u32.into_val(&s.e)],
    });
    assert_eq!(s.enforce(&garbage), Err(PolicyError::Scope));
    // Contract creation is never in scope.
    let create = Context::CreateContractHostFn(CreateContractHostFnContext {
        executable: ContractExecutable::Wasm(BytesN::from_array(&s.e, &[0; 32])),
        salt: BytesN::from_array(&s.e, &[0; 32]),
    });
    assert_eq!(s.enforce(&create), Err(PolicyError::Scope));
}

#[test]
fn row0b_requires_an_authenticated_signer() {
    let s = Setup::new(false);
    let none: Vec<Signer> = Vec::new(&s.e);
    assert_eq!(s.enforce_with(&s.ctx(&s.intent(500 * UNIT, FAIR_500)), &none), Err(PolicyError::Signer));
}

#[test]
fn row1_account_must_be_this_account() {
    let s = Setup::new(false);
    let other = Address::generate(&s.e);
    let i = s.intent(500 * UNIT, FAIR_500);
    assert_eq!(s.enforce(&s.ctx_fn(&s.executor, "convert", &other, &i)), Err(PolicyError::Account));
}

#[test]
fn row2_pair_and_size() {
    let s = Setup::new(false);
    let mut i = s.intent(500 * UNIT, FAIR_500);
    // Lookalike token (A3): same code, different contract → not in the allow-list.
    i.token_out = Address::generate(&s.e);
    assert_eq!(s.enforce(&s.ctx(&i)), Err(PolicyError::Pair));
    let mut same = s.intent(500 * UNIT, FAIR_500);
    same.token_out = s.t_usdc.clone();
    assert_eq!(s.enforce(&s.ctx(&same)), Err(PolicyError::Pair));

    assert_eq!(s.enforce(&s.ctx(&s.intent(0, 0))), Err(PolicyError::Size));
    assert_eq!(s.enforce(&s.ctx(&s.intent(-1, 0))), Err(PolicyError::Size));
    let cap = 10_000 * UNIT;
    assert_eq!(s.enforce(&s.ctx(&s.intent(cap, s.floor(cap)))), Ok(()));
    assert_eq!(s.enforce(&s.ctx(&s.intent(cap + 1, s.floor(cap + 1)))), Err(PolicyError::Size));
}

#[test]
fn row3_deadline_window() {
    let s = Setup::new(false);
    let f = s.floor(500 * UNIT);
    let at = |d: u64| {
        let mut i = s.intent(500 * UNIT, f);
        i.deadline = d;
        s.enforce(&s.ctx(&i))
    };
    assert_eq!(at(NOW - 1), Err(PolicyError::Deadline));
    assert_eq!(at(NOW), Ok(()));
    assert_eq!(at(NOW + 120), Ok(()));
    assert_eq!(at(NOW + 121), Err(PolicyError::Deadline));
}

#[test]
fn row4_staleness_is_per_source_and_fails_closed() {
    let s = Setup::new(false);
    let f = s.floor(500 * UNIT);
    // Reflector exactly at its 900 s limit: still fresh.
    s.set_reflector(BTC_USD * 100, 100, NOW - 900);
    assert_eq!(s.enforce(&s.ctx(&s.intent(500 * UNIT, f))), Ok(()));
    // One second older: 1 of 2 fresh → fail closed.
    s.set_reflector(BTC_USD * 100, 100, NOW - 901);
    assert_eq!(s.enforce(&s.ctx(&s.intent(500 * UNIT, f))), Err(PolicyError::OracleStale));
    // RedStone with its own longer limit (3 600 s) is fine at 3 600 s.
    s.set_reflector(BTC_USD * 100, 100, NOW);
    s.set_redstone(BTC_USD * 100, 100, NOW - 3_600);
    assert_eq!(s.enforce(&s.ctx(&s.intent(500 * UNIT, f))), Ok(()));
}

#[test]
fn row4_two_of_three_quorum() {
    let s = Setup::new(true);
    let f = s.floor(500 * UNIT);
    // Chainlink past its 90 000 s limit → 2 of 3 fresh → pass.
    s.set_chainlink(BTC_USD * 100, 100, NOW - 90_001);
    assert_eq!(s.enforce(&s.ctx(&s.intent(500 * UNIT, f))), Ok(()));
    // RedStone stale too → 1 of 3 → fail closed.
    s.set_redstone(BTC_USD * 100, 100, NOW - 3_601);
    assert_eq!(s.enforce(&s.ctx(&s.intent(500 * UNIT, f))), Err(PolicyError::OracleStale));
}

#[test]
fn row4_erroring_oracle_counts_as_not_fresh() {
    // The real RedStone adapter *returns an error* once data is > 30 h old.
    // The policy must treat that as "not fresh", never as a revert of the
    // whole authorization. Install a second account whose USDC RedStone feed
    // does not exist on the mock (→ Err(NoData)).
    let s = Setup::new(true);
    let mut p = s.policy.params(&s.account, &1);
    let mut usdc = p.tokens.get_unchecked(1);
    usdc.feeds.set(1, FeedKey::RedStone(String::from_str(&s.e, "NO_SUCH_FEED")));
    p.tokens.set(1, usdc);
    let account2 = Address::generate(&s.e);
    s.policy.install(&p, &s.rule, &account2);
    let rs = s.policy.readings(&account2, &1, &s.t_usdc, &s.t_btc);
    assert!(!rs.get_unchecked(1).fresh);
    assert_eq!(rs.get_unchecked(1).age_s, u64::MAX);
    // Reflector + Chainlink still form a 2-of-3 quorum.
    let q = s.policy.quote(&account2, &1, &s.t_usdc, &s.t_btc, &(500 * UNIT));
    assert_eq!(q.fresh_sources, 2);
    let i = s.intent(500 * UNIT, q.floor_out);
    let ctx = s.ctx_fn(&s.executor, "convert", &account2, &i);
    assert!(s.policy.try_enforce(&ctx, &s.signers, &s.rule, &account2).is_ok());
}

#[test]
fn row4_non_positive_price_is_unusable() {
    let s = Setup::new(true);
    // A non-positive price is unusable → that source is not fresh.
    let rs = s.policy.readings(&s.account, &1, &s.t_usdc, &s.t_btc);
    assert!(rs.iter().all(|r| r.fresh));
    s.redstone.set_redstone(&String::from_str(&s.e, "USDC"), &0u128, &(NOW * 1000)); // non-positive price → unusable
    let rs = s.policy.readings(&s.account, &1, &s.t_usdc, &s.t_btc);
    assert!(!rs.get_unchecked(1).fresh);
    assert_eq!(rs.get_unchecked(1).age_s, u64::MAX);
    // Reflector + Chainlink still give 2 of 3.
    assert_eq!(s.enforce(&s.ctx(&s.intent(500 * UNIT, s.floor(500 * UNIT)))), Ok(()));
}

#[test]
fn row5_disagreement_boundary() {
    let s = Setup::new(false);
    // RedStone BTC exactly 100 bps above Reflector → spread 100 bps → allowed.
    s.set_redstone(BTC_USD * 101, 100, NOW);
    let q = s.policy.quote(&s.account, &1, &s.t_usdc, &s.t_btc, &(500 * UNIT));
    assert_eq!(q.dev_bps, 100);
    assert_eq!(s.enforce(&s.ctx(&s.intent(500 * UNIT, q.floor_out))), Ok(()));
    // 1 cent more → 101 bps (rounded up) → fail closed.
    s.set_redstone(BTC_USD * 101 + 1, 100, NOW);
    assert_eq!(s.enforce(&s.ctx(&s.intent(500 * UNIT, q.floor_out))), Err(PolicyError::OracleDisagree));
}

#[test]
fn median_of_three_ignores_the_outlier_within_band() {
    let s = Setup::new(true);
    s.set_reflector(BTC_USD * 100, 100, NOW);
    s.set_redstone(BTC_USD * 100 + 2_000, 100, NOW); // +45.7 bps
    s.set_chainlink(BTC_USD * 100 - 1_000, 100, NOW); // −22.9 bps
    let q = s.policy.quote(&s.account, &1, &s.t_usdc, &s.t_btc, &(500 * UNIT));
    assert_eq!(q.fresh_sources, 3);
    // Selling USDC: rate = USDC/BTC; the median BTC price is Reflector's → same fair value.
    assert_eq!(q.fair_out, FAIR_500);
}

#[test]
fn both_directions_and_mixed_decimals() {
    let s = Setup::new(false);
    // Selling 0.01 tBTC for tUSDC: fair = 437.5 tUSDC.
    let q = s.policy.quote(&s.account, &1, &s.t_btc, &s.t_usdc, &(UNIT / 100));
    assert_eq!(q.fair_out, 4_375_000_000);
    let mut i = s.intent(UNIT / 100, q.floor_out);
    i.token_in = s.t_btc.clone();
    i.token_out = s.t_usdc.clone();
    assert_eq!(s.enforce(&s.ctx(&i)), Ok(()));
}

#[test]
fn install_validates_params() {
    let s = Setup::new(false);
    let mut p = s.policy.params(&s.account, &1);
    p.min_sources = 3; // > number of sources
    let other = Address::generate(&s.e);
    assert_eq!(
        s.policy.try_install(&p, &s.rule, &other).unwrap_err().unwrap(),
        soroban_sdk::Error::from_contract_error(PolicyError::InvalidParams as u32)
    );
    let mut p = s.policy.params(&s.account, &1);
    p.floor_bps = 10_000;
    assert!(s.policy.try_install(&p, &s.rule, &other).is_err());
    // Feed kind must match its source kind.
    let mut p = s.policy.params(&s.account, &1);
    let mut t = p.tokens.get_unchecked(0);
    t.feeds.set(1, FeedKey::Sep40(Sep40Asset::Other(Symbol::new(&s.e, "BTC"))));
    p.tokens.set(0, t);
    assert!(s.policy.try_install(&p, &s.rule, &other).is_err());
}

#[test]
fn uninstall_then_fail_closed() {
    let s = Setup::new(false);
    s.policy.uninstall(&s.rule, &s.account);
    assert_eq!(s.enforce(&s.ctx(&s.intent(500 * UNIT, FAIR_500))), Err(PolicyError::NotInstalled));
}

#[test]
fn check_view_matches_enforce() {
    let s = Setup::new(false);
    let low = s.intent(500 * UNIT, 1);
    assert_eq!(
        s.policy.try_check(&s.account, &1, &low).unwrap_err().unwrap(),
        PolicyError::BelowFloor
    );
    let ok = s.intent(500 * UNIT, s.floor(500 * UNIT));
    assert_eq!(s.policy.check(&s.account, &1, &ok).fair_out, FAIR_500);
}

#[test]
fn token_and_source_decimals_mix() {
    // tBTC with 8 decimals, Chainlink asked for 18-decimal answers.
    let s = Setup::new(true);
    let mut p = s.policy.params(&s.account, &1);
    let mut src = p.sources.get_unchecked(2);
    src.decimals = 18;
    p.sources.set(2, src);
    let mut btc = p.tokens.get_unchecked(0);
    btc.decimals = 8;
    btc.max_amount_in = 100_000_000;
    p.tokens.set(0, btc);
    let account3 = Address::generate(&s.e);
    s.policy.install(&p, &s.rule, &account3);
    // 500 tUSDC (7 dp) → 0.011428571 BTC at 8 dp = 1_142_857
    let q = s.policy.quote(&account3, &1, &s.t_usdc, &s.t_btc, &(500 * UNIT));
    assert_eq!(q.fresh_sources, 3);
    assert_eq!(q.fair_out, 1_142_857);
    // 0.01 tBTC (8 dp) → 437.5 tUSDC (7 dp)
    let q = s.policy.quote(&account3, &1, &s.t_btc, &s.t_usdc, &1_000_000);
    assert_eq!(q.fair_out, 4_375_000_000);
}
